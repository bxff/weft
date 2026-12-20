use super::*;

// Postcard tuples pin the historical wire layout independently of the
// decoder. The one-byte ordinals are from the cfc14857 Action enum.
const LIVE: &str = "01010101010101010101010101010101";
const WRITER: &str = "02020202020202020202020202020202";
type Route<'a> = (&'a str, &'a str, u8, &'a str);
type Change<'a> = (&'a str, Option<&'a [u8]>, &'a [u8]);

fn vault() -> Vault {
    Vault::new(&[1; 16], &[2; 32]).unwrap()
}

fn title<'a>(from: &'a str, to: &'a str) -> Option<Change<'a>> {
    Some((
        "title",
        (!from.is_empty()).then_some(from.as_bytes()),
        to.as_bytes(),
    ))
}

fn packet<'a>(route: Route<'_>, change: impl IntoIterator<Item = Change<'a>>) -> Vec<u8> {
    let fingerprint =
        |bytes: &[u8]| -> ([u8; 32], u32) { (Sha256::digest(bytes).into(), bytes.len() as u32) };
    let changes = change
        .into_iter()
        .map(|(key, before, after)| {
            // A reference restore carries only the target fingerprint.
            let insert = if route.2 == 3 { &[][..] } else { after };
            let target = Some(fingerprint(after));
            (key, (before.map(fingerprint), target, 0u32, 0u32, insert))
        })
        .collect::<Vec<_>>();
    postcard::to_allocvec(&(route, changes)).unwrap()
}

fn receive(log: &mut Importer, bytes: &[u8]) -> Result3<String> {
    let sealed = vault().seal(Kind::Revision, bytes)?;
    let id = Vault::id(&sealed);
    log.ingest(&id, &sealed, false)?;
    Ok(id)
}

fn add(log: &mut Importer, header: Route<'_>, change: Option<Change<'_>>) -> Result3<String> {
    receive(log, &packet(header, change))
}

pub(crate) fn assert_covered_glyph(
    [initial, gone, covered, next, partial, final_ink]: [&[u8]; 6],
    [old, edited, fixed]: [&[u8]; 3],
    restored: &[u8],
) -> Result3<ink::NativeCheckpoint> {
    use serde_json::Value;
    const INK: &str = "10000000-1111-4111-8111-111111111111/ink";
    const OVERLAY: &str = "10000000-1111-4111-8111-111111111111/overlay";
    let mut restored_input = Importer::new(vault());
    let live = add(
        &mut restored_input,
        (LIVE, ROOT, 0, ""),
        Some((INK, None, restored)),
    )?;
    let mut retired = restored.to_vec();
    ink::retire_lines(
        &mut retired,
        (41..=44).map(|clock| ([2; 16], clock)).collect(),
    )
    .unwrap();
    let pin = add(
        &mut restored_input,
        (LIVE, &live, 0, ""),
        Some((INK, Some(restored), &retired)),
    )?;
    let mut signed = Log::new(vault());
    restored_input.finish(0, |p| signed.receive(&p.save, &p.objects).map(|_| ()))?;
    let page = signed.read(&pin, INK, |_| Err(INVALID))?.unwrap();
    let checkpoint = signed.archived_binding_ink(&pin, INK)?;
    assert_eq!(page, checkpoint.page());
    restore::check_signed_glyph(
        gone,
        covered,
        old,
        edited,
        signed.archived_binding_ink(&live, INK)?,
        checkpoint.clone(),
    );
    for case in ["late owner", "old accepted", "moved", "detached"] {
        let mut input = Importer::new(vault());
        let root = add(&mut input, (LIVE, ROOT, 0, ""), Some((INK, None, initial)))?;
        let mut erased = initial.to_vec();
        ink::retire_lines(&mut erased, [([2; 16], 40)].into()).unwrap();
        let restore = if case == "old accepted" {
            root
        } else {
            let undo = add(
                &mut input,
                (LIVE, &root, 0, ""),
                Some((INK, Some(initial), &erased)),
            )?;
            add(
                &mut input,
                (LIVE, &undo, 3, &root),
                Some((INK, Some(&erased), initial)),
            )?
        };
        let bind = |input: &mut Importer, tip: &str| {
            add(input, (LIVE, tip, 0, ""), Some((OVERLAY, None, old)))
        };
        let label = if case == "late owner" {
            restore
        } else {
            bind(&mut input, &restore)?
        };
        let empty = add(
            &mut input,
            (LIVE, &label, 0, ""),
            Some((INK, Some(initial), gone)),
        )?;
        let mut overlap = add(
            &mut input,
            (LIVE, &empty, 0, ""),
            Some((INK, Some(gone), covered)),
        )?;
        if case == "late owner" {
            overlap = bind(&mut input, &overlap)?
        }
        if case != "detached" {
            let mut unsupported: Value = serde_json::from_slice(edited).unwrap();
            if case == "moved" {
                unsupported["shapes"][0]["x"] = 5.into();
            }
            let bytes = serde_json::to_vec(&unsupported).unwrap();
            let pin = add(
                &mut input,
                (LIVE, &overlap, 0, ""),
                Some((OVERLAY, Some(old), &bytes)),
            )?;
            let mut log = Log::new(vault());
            input.finish(0, |p| {
                log.receive(&p.save, &p.objects)?;
                Ok(())
            })?;
            let actual = log.read(&pin, OVERLAY, |_| Err(INVALID));
            if case == "old accepted" {
                let bytes = actual?.unwrap();
                let root: Value = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(root["shapes"][0]["state"], "live", "{root}");
                assert_eq!(
                    root["shapes"][0]["rendered"][1]["items"]
                        .as_array()
                        .unwrap()
                        .len(),
                    6
                );
            } else {
                assert!(actual.is_err(), "{case}");
            }
            continue;
        }
        let redraw = add(
            &mut input,
            (LIVE, &overlap, 0, ""),
            Some((OVERLAY, Some(old), edited)),
        )?;
        let mut presentation: Value = serde_json::from_slice(edited).unwrap();
        presentation["shapes"][0]["opacity"] = serde_json::json!(0.7);
        let styled = serde_json::to_vec(&presentation).unwrap();
        let style = add(
            &mut input,
            (LIVE, &redraw, 0, ""),
            Some((OVERLAY, Some(edited), &styled)),
        )?;
        let pen = add(
            &mut input,
            (LIVE, &style, 0, ""),
            Some((INK, Some(covered), next)),
        )?;
        let erased = add(
            &mut input,
            (LIVE, &pen, 0, ""),
            Some((INK, Some(next), partial)),
        )?;
        let rebound = receive(
            &mut input,
            &packet(
                (LIVE, &erased, 0, ""),
                [
                    (INK, Some(partial), final_ink),
                    (OVERLAY, Some(styled.as_slice()), fixed),
                ],
            ),
        )?;
        assert_eq!(input.read(&redraw, OVERLAY)?.unwrap(), edited);
        assert_eq!(input.read(&redraw, INK)?.unwrap(), covered);
        let mut log = Log::new(vault());
        input.finish(0, |p| {
            log.receive(&p.save, &p.objects)?;
            Ok(())
        })?;
        let read = |pin: &str| -> Result3<Value> {
            let bytes = log.read(pin, OVERLAY, |_| Err(INVALID))?.unwrap();
            Ok(serde_json::from_slice(&bytes).unwrap())
        };
        let update: Value = serde_json::from_slice(edited).unwrap();
        for pin in [&redraw, &style, &pen, &erased] {
            let overlay = read(pin)?;
            let shape = &overlay["shapes"][0];
            assert_eq!(shape["state"], "detached");
            assert_eq!(shape["props"], update["shapes"][0]["props"]);
            assert_eq!(shape["rendered"][1]["contentHash"], "");
            assert_eq!(
                shape["rendered"][1]["items"].as_array().unwrap().as_slice(),
                &update["shapes"][0]["rendered"][1]["items"]
                    .as_array()
                    .unwrap()[4..if pin == &erased { 5 } else { 6 }]
            );
            if pin != &redraw {
                assert_eq!(shape["opacity"], 0.7);
            }
        }
        assert_eq!(read(&rebound)?["shapes"][0]["state"], "live");
    }
    Ok(checkpoint)
}

// Native movement fixtures exercise both the first and repeated drag
// through a signed v2 tablet-only save. A successor is never an erasure.
pub(crate) fn assert_no_archived_erase(before: &[u8], after: &[u8], overlay: &[u8]) {
    const INK: &str = "10000000-1111-4111-8111-111111111111/ink";
    const OVERLAY: &str = "10000000-1111-4111-8111-111111111111/overlay";
    let mut input = Importer::new(vault());
    let root = receive(
        &mut input,
        &packet(
            (LIVE, ROOT, 0, ""),
            [(INK, None, before), (OVERLAY, None, overlay)],
        ),
    )
    .unwrap();
    add(
        &mut input,
        (LIVE, &root, 0, ""),
        Some((INK, Some(before), after)),
    )
    .unwrap();
    let mut log = Log::new(vault());
    input
        .finish(0, |p| log.receive(&p.save, &p.objects).map(|_| ()))
        .unwrap();
    assert!(log
        .read(&root, OVERLAY, |_| Err(INVALID))
        .unwrap()
        .is_some());
    let page = log.read("", INK, |_| Err(INVALID)).unwrap().unwrap();
    assert_eq!(ink::live_lines(&page), ink::live_lines(after));
    assert!(log.read("", OVERLAY, |_| Err(INVALID)).is_err());
}

#[test]
fn archived_labels_share_only_erased_lines_and_one_is_redrawn_later() -> Result3<()> {
    archived_label_sequence(false)?;
    archived_label_sequence(true)
}

fn archived_label_sequence(multipart: bool) -> Result3<()> {
    use serde_json::{json, Value};
    const INK: &str = "10000000-1111-4111-8111-111111111111/ink";
    const OVERLAY: &str = "10000000-1111-4111-8111-111111111111/overlay";
    let raw = include_bytes!("../../../../fixtures/ferrari-bridge-real-page.rm");
    let mut pens: Vec<_> = ink::live_lines(raw).unwrap().into_keys().collect();
    pens.sort_unstable();
    let label = |name: &str, ids: &[usize], ts: u8| {
        let parts = ids
            .iter()
            .enumerate()
            .map(|(index, &i)| {
                let (author, clock) = pens[i];
                json!({"partKey":format!("glyph:{index}"),"contentHash":"original",
                "items":[{"authorUuid":ink::uuid_string(author),"clock":clock}]})
            })
            .collect::<Vec<_>>();
        json!({"shapeId":name,"kind":"text","props":{"text":name},"x":0,"y":1,"rotation":0,
            "state":"live","version":{"actor":"browser","ts":ts},"renderRevision":"abc","rendered":parts})
    };
    let first = label("abc", &[0, 1, 2], 1);
    let other = label("d", &[3], 1);
    let prior = json!({"shapes":[first,other]}).to_string();
    let second = label("ef", &[0, 4], 2);
    let stale = json!({"shapes":[first,other,second]}).to_string();
    let fixed = label("ef", &[4, 5], 3);
    let later = json!({"shapes":[first,other,fixed]}).to_string();
    let mut erased = raw.to_vec();
    ink::retire_lines(&mut erased, [pens[0], pens[1]].into()).unwrap();
    let mut edit = erased.clone();
    ink::retire_lines(&mut edit, [pens[6]].into()).unwrap();

    let mut input = Importer::new(vault());
    let initial = receive(
        &mut input,
        &packet(
            (LIVE, ROOT, 0, ""),
            [
                (INK, None, raw.as_slice()),
                (OVERLAY, None, prior.as_bytes()),
            ],
        ),
    )?;
    let fork = add(&mut input, (WRITER, &initial, 5, ""), None)?;
    let damaged = receive(
        &mut input,
        &packet(
            (LIVE, &initial, 0, ""),
            [
                (INK, Some(raw.as_slice()), erased.as_slice()),
                (OVERLAY, Some(prior.as_bytes()), stale.as_bytes()),
            ],
        ),
    )?;
    let pen = add(
        &mut input,
        (LIVE, &damaged, 0, ""),
        Some((INK, Some(&erased), &edit)),
    )?;
    let update = Some((OVERLAY, Some(stale.as_bytes()), later.as_bytes()));
    let repaired = if multipart {
        let part = add(&mut input, (LIVE, &pen, 6, ""), update)?;
        add(&mut input, (LIVE, &part, 0, &part), None)?
    } else {
        add(&mut input, (LIVE, &pen, 0, ""), update)?
    };
    let adopted = add(&mut input, (WRITER, &fork, 4, &repaired), None)?;
    assert_eq!(input.read(&damaged, OVERLAY)?.unwrap(), stale.as_bytes());
    let mut retry = Importer::new(vault());
    for (pin, sealed) in &input.packets {
        retry.ingest(pin, sealed, true)?;
    }
    let convert = |input: Importer| -> Result3<_> {
        let mut log = Log::new(vault());
        let mut commitments = vec![];
        input.finish(0, |p| {
            log.receive(&p.save, &p.objects)?;
            commitments.push(p.save.commitment);
            Ok(())
        })?;
        Ok((log, commitments))
    };
    let (mut log, commitments) = convert(input)?;
    let (replayed, repeated) = convert(retry)?;
    assert_eq!(commitments, repeated);
    for (pin, bytes) in [
        (&initial, raw.as_slice()),
        (&damaged, &erased),
        (&pen, &edit),
        (&repaired, &edit),
        (&adopted, &edit),
    ] {
        assert_eq!(
            Sha256::digest(log.read(pin, INK, |_| Err(INVALID))?.unwrap()),
            Sha256::digest(bytes)
        );
        assert_eq!(
            log.file_hash(pin, OVERLAY)?,
            replayed.file_hash(pin, OVERLAY)?
        );
    }
    let read = |pin: &str| -> Result3<Value> {
        let bytes = log.read(pin, OVERLAY, |_| Err(INVALID))?.unwrap();
        Ok(serde_json::from_slice(&bytes).unwrap())
    };
    assert_eq!(read(&initial)?["shapes"][0], first);
    assert_eq!(read(&adopted)?, read(&repaired)?);
    assert!(log.pending().is_empty());
    for pin in [&damaged, &pen, &repaired] {
        let current = read(pin)?;
        let shapes = current["shapes"].as_array().unwrap();
        assert_eq!(shapes.len(), 3);
        assert_eq!(shapes[0]["state"], "detached");
        assert_eq!(shapes[0]["props"], first["props"]);
        assert_eq!(shapes[0]["renderRevision"], "");
        for i in [0, 1] {
            assert_eq!(shapes[0]["rendered"][i]["items"], json!([]));
            assert_eq!(shapes[0]["rendered"][i]["contentHash"], "");
        }
        assert_eq!(shapes[0]["rendered"][2], first["rendered"][2]);
        assert_eq!(shapes[1], other);
        if pin == &repaired {
            assert_eq!(shapes[2], fixed);
        } else {
            assert_eq!(shapes[2]["state"], "detached");
            assert_eq!(shapes[2]["rendered"][0]["items"], json!([]));
            assert_eq!(shapes[2]["rendered"][1], second["rendered"][1]);
        }
    }

    // A new v3 edit still cannot submit the archived overlap. Rebuilding
    // explicitly mints fresh lines and leaves the other two labels alone.
    let before = log.read("", OVERLAY, |_| Err(INVALID))?.unwrap();
    let submit = |batch| {
        log.prepare(
            log::WriteContext::new(&[9; 32], 1, (0, 0), 4, 0),
            "edit",
            batch,
        )
    };
    let mut conflict = Batch::default();
    conflict.put(
        OVERLAY.into(),
        Some(before.clone()),
        Some(stale.into_bytes()),
    )?;
    assert!(submit(conflict).is_err());
    let mut desired = raw.to_vec();
    ink::retire_lines(&mut desired, [pens[2], pens[6]].into()).unwrap();
    let (rebuilt, ids) = ink::import_snapshot(&edit, &desired, [8; 16]).unwrap();
    let shape = label("abc", &[0, 1], 4);
    let redraw = json!({"shapes":[shape,other,fixed]}).to_string();
    let after = crate::overlay::restore_refs(redraw.as_bytes(), &ids).unwrap();
    let mut rebuild = Batch::default();
    rebuild.put(INK.into(), Some(edit), Some(rebuilt))?;
    rebuild.put(OVERLAY.into(), Some(before), Some(after.clone()))?;
    let save = submit(rebuild)?;
    log.receive(&save.save, &save.objects)?;
    let rebound = log.read("", OVERLAY, |_| Err(INVALID))?.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&rebound).unwrap()["shapes"],
        serde_json::from_slice::<Value>(&after).unwrap()["shapes"]
    );
    Ok(())
}

#[test]
fn archived_native_only_erases_replay_in_main_checkpoint_and_draft() -> Result3<()> {
    use serde_json::{json, Value};
    const INK: &str = "10000000-1111-4111-8111-111111111111/ink";
    const OVERLAY: &str = "10000000-1111-4111-8111-111111111111/overlay";
    let raw = include_bytes!("../../../../fixtures/ferrari-bridge-real-page.rm");
    let mut pens: Vec<_> = ink::live_lines(raw).unwrap().into_keys().collect();
    pens.sort_unstable();
    let shape = |name: &str, kind: &str, ids: &[usize]| {
        let parts = ids
            .iter()
            .enumerate()
            .map(|(i, &index)| {
                let (uuid, clock) = pens[index];
                json!({"partKey":format!("glyph:{i}"),"contentHash":"ink",
                "items":[{"authorUuid":ink::uuid_string(uuid),"clock":clock}]})
            })
            .collect::<Vec<_>>();
        json!({"shapeId":name,"kind":kind,"props":{"text":name},"x":0,"y":1,"rotation":0,
            "state":"live","version":{"actor":"browser","ts":1},"renderRevision":"abc","rendered":parts})
    };
    let mut shapes = json!({"shapes":[shape("abc","text",&[0,1,2]),
        shape("d","draw-native",&[3]),shape("e","text",&[4])]});
    let original = shapes.to_string();
    shapes["shapes"][2]["opacity"] = json!(0.6);
    let styled = shapes.to_string();
    let mut input = Importer::new(vault());
    let first = receive(
        &mut input,
        &packet(
            (LIVE, ROOT, 0, ""),
            [
                (INK, None, raw.as_slice()),
                (OVERLAY, None, original.as_bytes()),
            ],
        ),
    )?;
    let mut pages = vec![(first, raw.to_vec())];
    for index in [1, 2, 0, 3] {
        let (pin, prior) = pages.last().unwrap();
        let mut after = prior.clone();
        ink::retire_lines(&mut after, [pens[index]].into()).unwrap();
        let id = add(
            &mut input,
            (LIVE, pin, 0, ""),
            Some((INK, Some(prior), &after)),
        )?;
        pages.push((id, after));
    }
    let (last, current) = pages.last().unwrap();
    let style = add(
        &mut input,
        (LIVE, last, 0, ""),
        Some((OVERLAY, Some(original.as_bytes()), styled.as_bytes())),
    )?;
    let mut main = Log::new(vault());
    let mut signed = vec![];
    input.finish(0, |p| {
        main.receive(&p.save, &p.objects)?;
        signed.push(p);
        Ok(())
    })?;
    let read = |log: &Log, pin: &str| -> Result3<Value> {
        let sheet = log.read(pin, OVERLAY, |_| Err(INVALID))?.unwrap();
        Ok(serde_json::from_slice(&sheet).unwrap())
    };
    let expected = |ink: &[u8], sheet: &str| {
        let bytes = crate::overlay::reconcile_edit(raw, ink, sheet.as_bytes(), None).unwrap();
        serde_json::from_slice::<Value>(&bytes).unwrap()
    };
    for (pin, page) in &pages {
        if pin != &pages[0].0 {
            assert_eq!(main.changed(pin)?, [INK]);
        }
        assert_eq!(main.read(pin, INK, |_| Err(INVALID))?.unwrap(), *page);
        let view = read(&main, pin)?;
        let projected = expected(page, &original);
        assert_eq!(view["shapes"], projected["shapes"]);
        assert_eq!(
            view["tombstones"].get("abc"),
            projected["tombstones"].get("abc")
        );
    }
    let projected = expected(current, &styled);
    assert_eq!(read(&main, &style)?, projected);
    assert_eq!(read(&main, "")?, projected);
    let mut reversed = Log::new(vault());
    for p in signed.iter().rev() {
        reversed.receive(&p.save, &p.objects)?;
    }
    assert_eq!(read(&reversed, "")?, projected);
    // A normal writer cannot acquire migration authority by choosing
    // the import kind, a legacy alias and an arbitrary origin.
    let mut imitation = Log::new(vault());
    imitation.receive(&signed[0].save, &signed[0].objects)?;
    let mut unsigned = Batch::default();
    unsigned.import(&"8".repeat(64), [7; 32], [8; 32])?;
    unsigned.put(INK.into(), Some(raw.to_vec()), Some(pages[1].1.clone()))?;
    let forged = imitation.prepare(
        log::WriteContext::new(&[6; 32], 1, (0, 0), 7, 0),
        "import",
        unsigned,
    )?;
    imitation.receive(&forged.save, &forged.objects)?;
    assert!(read(&imitation, "").is_err());
    let mut invalid = main.clone();
    let mut bad = Batch::default();
    bad.resolve(
        OVERLAY.into(),
        Some(projected.to_string().into_bytes()),
        Some(styled.clone().into_bytes()),
    )?;
    let bad = invalid.prepare(
        log::WriteContext::new(&[5; 32], 1, (0, 0), 7, 0),
        "edit",
        bad,
    )?;
    invalid.receive(&bad.save, &bad.objects)?;
    assert!(read(&invalid, "").is_err());
    let (checkpoint, objects) = main.checkpoint(&[5; 32], 0)?;
    let mut resumed = Log::new(vault());
    resumed.resume(&checkpoint.id, &objects)?;
    assert_eq!(read(&resumed, "")?, projected);
    let mut draft = Log::new(Vault::new(&[4; 16], &[9; 32])?);
    let save = draft.prepare(
        log::WriteContext::new(&[6; 32], 1, (0, 0), 8, 0),
        "branch",
        main.fork(&style)?,
    )?;
    draft.receive(&save.save, &save.objects)?;
    draft.link(&main)?;
    for log in [&mut main, &mut draft] {
        assert_eq!(read(log, "")?, projected);
        let mut after = current.clone();
        ink::retire_lines(&mut after, [pens[6]].into()).unwrap();
        let mut batch = Batch::default();
        batch.put(INK.into(), Some(current.clone()), Some(after.clone()))?;
        let pen_edit = log.prepare(
            log::WriteContext::new(&[8; 32], 1, (0, 0), 9, 0),
            "edit",
            batch,
        )?;
        let mut opposite_order = log.clone();
        log.receive(&pen_edit.save, &pen_edit.objects)?;
        assert_eq!(read(log, "")?, projected);
        // Recreate the fully erased shape with a fresh native ID. The
        // predecessor carries the derived tombstone for this shape.
        let mut target = raw.to_vec();
        ink::retire_lines(&mut target, [pens[0], pens[1], pens[2], pens[6]].into()).unwrap();
        let (next, ids) = ink::import_snapshot(&after, &target, [9; 16]).unwrap();
        let mut recreated = projected.clone();
        let mut drawing = shape("d", "draw-native", &[3]);
        drawing["version"]["ts"] = 2.into();
        recreated["shapes"]
            .as_array_mut()
            .unwrap()
            .insert(0, drawing);
        let mut invalid = log.clone();
        let mut reusing = Batch::default();
        reusing.put(
            OVERLAY.into(),
            Some(projected.to_string().into_bytes()),
            Some(recreated.to_string().into_bytes()),
        )?;
        let bad = invalid.prepare(
            log::WriteContext::new(&[9; 32], 1, (0, 0), 10, 0),
            "edit",
            reusing,
        )?;
        invalid.receive(&bad.save, &bad.objects)?;
        assert!(read(&invalid, "").is_err());
        let rebound = crate::overlay::restore_refs(recreated.to_string().as_bytes(), &ids).unwrap();
        let mut redraw = Batch::default();
        redraw.put(INK.into(), Some(after.clone()), Some(next.clone()))?;
        redraw.put(
            OVERLAY.into(),
            Some(projected.to_string().into_bytes()),
            Some(rebound.clone()),
        )?;
        let save = log.prepare(
            log::WriteContext::new(&[9; 32], 1, (0, 0), 10, 0),
            "edit",
            redraw,
        )?;
        log.receive(&save.save, &save.objects)?;
        opposite_order.receive(&save.save, &save.objects)?;
        opposite_order.receive(&pen_edit.save, &pen_edit.objects)?;
        assert_eq!(log.state_hash()?, opposite_order.state_hash()?);
        let actual = log.read("", INK, |_| Err(INVALID))?.unwrap();
        assert_eq!(ink::live_lines(&actual), ink::live_lines(&next));
        let mut native = vec![ink::native_changes(None, raw).unwrap()];
        for edits in pages.windows(2) {
            native.push(ink::native_changes(Some(&edits[0].1), &edits[1].1).unwrap());
        }
        native.push(ink::native_changes(Some(current), &after).unwrap());
        native.push(ink::native_changes(Some(&after), &next).unwrap());
        let expected = ink::native_apply(None, &native).unwrap();
        assert_eq!(Sha256::digest(&actual), Sha256::digest(expected.page()));
        assert_eq!(
            actual,
            opposite_order.read("", INK, |_| Err(INVALID))?.unwrap()
        );
        assert_eq!(
            read(log, "")?,
            serde_json::from_slice::<Value>(&rebound).unwrap()
        );
    }
    Ok(())
}

#[test]
fn erase_proof_requires_observed_ink_and_a_bound_predecessor() -> Result3<()> {
    use serde_json::json;
    const INK: &str = "10000000-1111-4111-8111-111111111111/ink";
    const OVERLAY: &str = "10000000-1111-4111-8111-111111111111/overlay";
    let raw = include_bytes!("../../../../fixtures/ferrari-bridge-real-page.rm");
    let id = ink::live_lines(raw).unwrap().into_keys().min().unwrap();
    let mut erased = raw.to_vec();
    ink::retire_lines(&mut erased, [id].into()).unwrap();
    let item = json!({"authorUuid":ink::uuid_string(id.0), "clock":id.1});
    let base = json!({"shapes":[{"shapeId":"a","kind":"draw-native","props":{},
        "state":"live","x":0,"y":0,"rotation":0,"version":{"ts":1,"actor":"x"},
        "renderRevision":"x","rendered":[{"partKey":"ink","contentHash":"abc","items":[item]}]}]});
    for case in [
        "observed",
        "erase omitted ink",
        "republished",
        "new incarnation",
        "different deletion stamp",
        "unseen republication source",
        "omitted original source",
        "unseen pen",
        "unseen shape",
        "prior conversion",
        "concurrent native",
        "native missing conversion",
        "native following conversion",
        "unobserved replacement",
        "unobserved conversion",
        "later conversion",
        "wrong layer",
        "loose member",
        "bound arrow",
    ] {
        let mut edits = Log::new(vault());
        let mut publish = |n: u8,
                           observed: &[log::Have],
                           key: &str,
                           before: Option<Vec<u8>>,
                           after: Vec<u8>|
         -> Result3<_> {
            let mut edit = Batch::default();
            let branch = [n; 32];
            let seed = derive(&vault(), "writer", &branch);
            edit.import(&hex::encode([n; 32]), branch, [n; 32])?;
            if n >= 9 {
                edit.resolve(key.to_owned(), before, Some(after))?;
            } else {
                edit.put(key.to_owned(), before, Some(after))?;
            }
            let p = edits.prepare_at(
                log::WriteContext::new(&seed, 1, (0, 0), u64::from(n), 0),
                "import",
                edit,
                observed,
            )?;
            edits.receive(&p.save, &p.objects)?;
            Ok(edits.have())
        };
        let mut sheet = base.clone();
        if case == "wrong layer" {
            sheet["shapes"][0]["layer"] = json!({"authorUuid":null,"clock":88});
        }
        if matches!(case, "loose member" | "bound arrow") {
            let mut linked = sheet["shapes"][0].clone();
            linked["shapeId"] = "b".into();
            linked["rendered"] = json!([]);
            if case == "loose member" {
                linked["kind"] = "group".into();
                linked["inkChildren"] = json!([{"shapeId":"ink","index":"a1","item":item}]);
            } else {
                linked["kind"] = "arrow".into();
                linked["props"] = json!({"weftArrowLinks":[{"toId":"a"}]});
            }
            sheet["shapes"].as_array_mut().unwrap().push(linked);
        }
        let mut initial = publish(1, &[], INK, None, raw.to_vec())?;
        let opaque = b"held native page";
        if matches!(
            case,
            "prior conversion"
                | "unobserved conversion"
                | "unobserved replacement"
                | "native missing conversion"
                | "native following conversion"
        ) {
            let held = publish(
                2,
                if case == "unobserved replacement" {
                    &[]
                } else {
                    &initial
                },
                INK,
                Some(raw.to_vec()),
                opaque.to_vec(),
            )?;
            initial = publish(
                3,
                if case == "unobserved conversion" {
                    &initial
                } else {
                    &held
                },
                INK,
                Some(opaque.to_vec()),
                raw.to_vec(),
            )?;
        }
        if matches!(
            case,
            "concurrent native" | "native missing conversion" | "native following conversion"
        ) {
            // Repeating the same immutable native data cannot establish
            // whether that input actually observed the conversion.
            initial = publish(
                4,
                if case == "native following conversion" {
                    &initial
                } else {
                    &[]
                },
                INK,
                None,
                raw.to_vec(),
            )?;
        }
        let mut before = publish(
            5,
            if case == "unseen pen" { &[] } else { &initial },
            OVERLAY,
            None,
            sheet.to_string().into_bytes(),
        )?;
        if case == "later conversion" {
            let held = publish(6, &before, INK, Some(raw.to_vec()), opaque.to_vec())?;
            before = publish(7, &held, INK, Some(opaque.to_vec()), raw.to_vec())?;
        }
        let binding_only = log::missing(&before, &initial)?;
        let after = publish(
            8,
            if case == "unseen shape" {
                &initial
            } else if case == "erase omitted ink" {
                &binding_only
            } else {
                &before
            },
            INK,
            Some(raw.to_vec()),
            erased.clone(),
        )?;
        if matches!(
            case,
            "republished"
                | "new incarnation"
                | "different deletion stamp"
                | "unseen republication source"
                | "omitted original source"
        ) {
            if case == "different deletion stamp" {
                // Prior and next agree with each other but neither
                // describes the lifetime of the original assignment.
                sheet["tombstones"] = json!({"a":{"ts":0,"actor":"x"}});
            }
            let old = sheet.to_string();
            sheet["shapes"][0]["opacity"] = json!(0.6);
            if case == "new incarnation" {
                sheet["shapes"][0]["version"]["ts"] = 2.into();
            }
            let repeated = publish(
                9,
                if case == "unseen republication source" {
                    &initial
                } else {
                    &after
                },
                OVERLAY,
                Some(old.into_bytes()),
                sheet.to_string().into_bytes(),
            )?;
            if case == "omitted original source" {
                // The last assignment saw the repeat and the erase,
                // but omitted the original binding itself.
                let seen = log::missing(&repeated, &binding_only)?;
                let bytes = sheet.to_string().into_bytes();
                publish(10, &seen, OVERLAY, Some(bytes.clone()), bytes)?;
            }
        }
        assert_eq!(edits.read("", INK, |_| Err(INVALID))?.unwrap(), erased);
        assert_eq!(
            edits.read("", OVERLAY, |_| Err(INVALID)).is_ok(),
            matches!(
                case,
                "observed"
                    | "republished"
                    | "prior conversion"
                    | "concurrent native"
                    | "native following conversion"
            ),
            "{case}"
        );
    }
    Ok(())
}

#[test]
fn forced_aliases_preserve_only_the_exact_positions_of_erased_strokes() -> Result3<()> {
    use serde_json::{json, Value};
    const INK: &str = "10000000-1111-4111-8111-111111111111/ink";
    const OVERLAY: &str = "10000000-1111-4111-8111-111111111111/overlay";
    let raw = include_bytes!("../../../../fixtures/ferrari-bridge-real-page.rm");
    let mut pens = ink::live_lines(raw)
        .unwrap()
        .into_keys()
        .collect::<Vec<_>>();
    pens.sort_unstable();
    let shape = |slots: [usize; 4]| {
        let parts = slots
            .into_iter()
            .enumerate()
            .map(|(i, slot)| {
                let (uuid, clock) = pens[slot];
                json!({"partKey":format!("glyph:{i}"),"contentHash":"original",
                "items":[{"authorUuid":ink::uuid_string(uuid),"clock":clock}]})
            })
            .collect::<Vec<_>>();
        json!({"shapes":[{"shapeId":"label","kind":"text","props":{"text":"abcd"},
            "state":"live","x":0,"y":0,"rotation":0,"version":{"ts":1,"actor":"x"},
            "renderRevision":"first","rendered":parts}]})
    };
    let mut pages = vec![raw.to_vec()];
    for gone in [&[0, 2, 3][..], &[1, 4, 5], &[6]] {
        let mut next = pages.last().unwrap().clone();
        ink::retire_lines(&mut next, gone.iter().map(|&i| pens[i]).collect()).unwrap();
        pages.push(next);
    }
    let save =
        |log: &mut Log, index: usize, prior: Option<&Value>, next: Option<&Value>| -> Result3<()> {
            let n = index as u8 + 1;
            let mut batch = Batch::default();
            let branch = [10; 32];
            let seed = derive(&vault(), "writer", &branch);
            batch.import(&hex::encode([n; 32]), branch, [n; 32])?;
            batch.put(
                INK.into(),
                index.checked_sub(1).map(|i| pages[i].clone()),
                Some(pages[index].clone()),
            )?;
            if let Some(after) = next {
                let bytes = Some(after.to_string().into_bytes());
                if let Some(before) = prior {
                    batch.resolve(OVERLAY.into(), Some(before.to_string().into_bytes()), bytes)?;
                } else {
                    batch.put(OVERLAY.into(), None, bytes)?;
                }
            }
            let pkg = log.prepare(
                log::WriteContext::new(&seed, n.into(), (0, 0), n.into(), 0),
                "import",
                batch,
            )?;
            log.receive(&pkg.save, &pkg.objects)?;
            Ok(())
        };
    let mut log = Log::new(vault());
    let first = shape([0, 1, 2, 3]);
    let second = shape([0, 1, 4, 5]);
    let third = shape([0, 1, 4, 6]);
    save(&mut log, 0, None, Some(&first))?;
    save(&mut log, 1, Some(&first), Some(&second))?;
    let read = |log: &Log| -> Result3<Value> {
        let page = log.read("", OVERLAY, |_| Err(INVALID))?.unwrap();
        Ok(serde_json::from_slice(&page).unwrap())
    };
    assert_eq!(read(&log)?["shapes"][0]["state"], "detached");
    let mut changed_part = third.clone();
    changed_part["shapes"][0]["rendered"][0]["partKey"] = "glyph:7".into();
    let mut changed_props = third.clone();
    changed_props["shapes"][0]["props"]["text"] = "dcba".into();
    let mut moved_item = third.clone();
    let item = moved_item["shapes"][0]["rendered"][0]["items"]
        .as_array_mut()
        .unwrap()
        .pop()
        .unwrap();
    moved_item["shapes"][0]["rendered"][1]["items"]
        .as_array_mut()
        .unwrap()
        .insert(0, item);
    for bad in [
        shape([1, 0, 4, 6]),
        shape([0, 1, 4, 3]),
        changed_part,
        changed_props,
        moved_item,
    ] {
        let mut broken = log.clone();
        save(&mut broken, 2, Some(&second), Some(&bad))?;
        assert!(read(&broken).is_err());
    }
    save(&mut log, 2, Some(&second), Some(&third))?;
    let partial = read(&log)?;
    let label = &partial["shapes"][0];
    assert_eq!(label["state"], "detached");
    assert_eq!(label["props"], first["shapes"][0]["props"]);
    assert_eq!(label["rendered"][0], third["shapes"][0]["rendered"][3]);
    assert_eq!(log.read("", INK, |_| Err(INVALID))?.unwrap(), pages[2]);
    save(&mut log, 3, None, None)?;
    assert_eq!(
        read(&log)?["tombstones"]["label"],
        first["shapes"][0]["version"]
    );
    Ok(())
}

#[test]
fn old_routes_are_checked_on_retries_and_compressed_packets_are_bounded() -> Result3<()> {
    let mut log = Importer::new(vault());
    let plain = packet((LIVE, ROOT, 0, ""), title("", "first"));
    let mut packed = vec![0];
    packed.extend(block::compress_prepend_size(&plain));
    let sealed = vault().seal(Kind::Revision, &packed)?;
    let id = Vault::id(&sealed);
    log.ingest_routed(&id, &sealed, LIVE, ROOT, false)?;
    assert!(log.ingest_routed(&id, &sealed, WRITER, ROOT, true).is_err());
    assert!(log.ingest_routed(&id, &sealed, LIVE, &id, true).is_err());
    log.ingest_routed(&id, &sealed, LIVE, ROOT, true)?;
    packed[1..5].copy_from_slice(&(LIMIT as u32).to_le_bytes());
    assert_eq!(receive(&mut log, &packed), Err(INVALID));
    let mut trailing = packet((LIVE, &id, 0, ""), title("first", "second"));
    trailing.push(0);
    assert_eq!(receive(&mut log, &trailing), Err(INVALID));
    let mut emitted = 0;
    log.finish(0, |_| {
        emitted += 1;
        Ok(())
    })?;
    assert_eq!(emitted, 1);
    Ok(())
}

#[test]
fn a_published_resolution_can_arrive_after_retirement_and_restore_by_reference() -> Result3<()> {
    let mut log = Importer::new(vault());
    let first = add(&mut log, (LIVE, ROOT, 0, ""), title("", "base"))?;
    let fork = add(&mut log, (WRITER, &first, 1, "Draft"), None)?;
    let draft = add(&mut log, (WRITER, &fork, 0, ""), title("base", "draft"))?;
    let live = add(&mut log, (LIVE, &first, 0, ""), title("base", "live"))?;
    let retired = add(&mut log, (WRITER, &draft, 10, ""), None)?;
    let late = add(&mut log, (WRITER, &retired, 0, ""), title("draft", "later"));
    assert_eq!(late, Err(STALE));
    let merge = (LIVE, live.as_str(), 2, draft.as_str());
    assert_eq!(add(&mut log, merge, None), Err(OVERLAP));
    let merged = add(&mut log, merge, title("live", "merged"))?;
    let restore = (LIVE, merged.as_str(), 3, first.as_str());
    assert_eq!(add(&mut log, restore, title("merged", "wrong")), Err(STALE));
    let restored = add(&mut log, restore, title("merged", "base"))?;
    let mut result = Log::new(vault());
    log.finish(0, |p| result.receive(&p.save, &p.objects).map(drop))?;
    for (id, title) in [(draft, "draft"), (merged, "merged"), (restored, "base")] {
        assert_eq!(
            result.read(&id, "title", |_| Err(INVALID))?.as_deref(),
            Some(title.as_bytes())
        );
    }
    Ok(())
}

#[test]
fn a_restored_overlay_without_deletion_stamps_can_be_adopted_or_published() -> Result3<()> {
    let key = "10000000-1111-4111-8111-111111111111/overlay";
    let empty = br#"{"shapes":[]}"#;
    let grouped = br#"{"shapes":[{"shapeId":"shape:a","kind":"group","props":{},"state":"live",
        "x":1,"y":2,"rotation":0,"renderRevision":"old","version":{"ts":1,"actor":"web"},"rendered":[]}]}"#;
    for adopt in [true, false] {
        let mut input = Importer::new(vault());
        let old = add(&mut input, (LIVE, ROOT, 0, ""), Some((key, None, empty)))?;
        let next = add(
            &mut input,
            (LIVE, &old, 0, ""),
            Some((key, Some(empty), grouped)),
        )?;
        let fork = add(&mut input, (WRITER, &next, 5, ""), None)?;
        let restore: Route = if adopt {
            (LIVE, &next, 3, &old)
        } else {
            (WRITER, &fork, 3, &old)
        };
        let back = add(&mut input, restore, Some((key, Some(grouped), empty)))?;
        let route: Route = if adopt {
            (WRITER, &fork, 4, &back)
        } else {
            (LIVE, &next, 2, &back)
        };
        let inherited = add(&mut input, route, None)?;
        let mut log = Log::new(vault());
        input.finish(0, |p| log.receive(&p.save, &p.objects).map(drop))?;
        for (pin, count) in [(&next[..], 1), (&back, 0), (&inherited, 0), ("", 0)] {
            let bytes = log.read(pin, key, |_| Err(INVALID))?.unwrap();
            assert_eq!(
                crate::overlay::Overlay::read(Some(&bytes))
                    .unwrap()
                    .shapes
                    .len(),
                count
            );
        }
    }
    Ok(())
}

#[test]
fn future_native_restores_keep_the_exact_pins_and_remain_pending() -> Result3<()> {
    let mut input = Importer::new(vault());
    let group = "10000000-1111-4111-8111-111111111111";
    let key = format!("{group}/ink");
    let mut future = ink::empty_page(group).unwrap();
    future[32] = b'8';
    future.resize(98_304, 7);
    let mut revised = future.clone();
    revised[75_000] = 8;
    let old = add(&mut input, (LIVE, ROOT, 0, ""), Some((&key, None, &future)))?;
    let next = add(
        &mut input,
        (LIVE, &old, 0, ""),
        Some((&key, Some(&future), &revised)),
    )?;
    let back = add(
        &mut input,
        (LIVE, &next, 3, &old),
        Some((&key, Some(&revised), &future)),
    )?;
    let last = add(&mut input, (LIVE, &back, 0, ""), title("", "independent"))?;
    let mut log = Log::new(vault());
    let mut objects = Objects::new();
    input.finish(0, |p| {
        log.receive(&p.save, &p.objects)?;
        objects.extend(p.objects);
        Ok(())
    })?;
    assert_eq!(log.pending(), std::slice::from_ref(&key));
    for (pin, expected) in [
        (&old, &future),
        (&next, &revised),
        (&back, &future),
        (&last, &future),
    ] {
        let bytes = log.read(pin, &key, |id| objects.get(id).cloned().ok_or(INVALID))?;
        assert_eq!(bytes.as_ref(), Some(expected));
    }
    assert_eq!(
        log.read("", "title", |_| Err(INVALID))?,
        Some(b"independent".to_vec())
    );
    Ok(())
}

#[test]
fn installed_editor_mirror_and_import_inherit_the_source_bytes() -> Result3<()> {
    for action in [5, 8, 9] {
        let mut log = Importer::new(vault());
        let first = add(&mut log, (LIVE, ROOT, 0, ""), title("", "base"))?;
        let fork = add(&mut log, (WRITER, &first, action, ""), None)?;
        let live = add(&mut log, (LIVE, &first, 0, ""), title("base", "live"))?;
        let adoption = add(&mut log, (WRITER, &fork, 4, &live), None)?;
        let next = (WRITER, adoption.as_str(), 0, "");
        assert_eq!(add(&mut log, next, title("base", "new")), Err(STALE));
        let edit = add(&mut log, next, title("live", "new"))?;
        let merge = add(&mut log, (LIVE, &live, 2, &edit), None)?;
        assert_eq!(
            log.read(&merge, "title")?.as_deref(),
            Some(b"new".as_slice())
        );
    }
    Ok(())
}

#[test]
fn old_source_placeholders_are_valid_but_orphan_pieces_remain_invalid() -> Result3<()> {
    let mut log = Importer::new(vault());
    let first = add(&mut log, (LIVE, ROOT, 0, ""), Some(("pdf", None, b"")))?;
    let next = (LIVE, first.as_str(), 0, "");
    assert_eq!(
        add(&mut log, next, Some(("pdf.1", None, b"piece"))),
        Err(INVALID)
    );
    let part = add(
        &mut log,
        (LIVE, &first, 6, ""),
        Some(("pdf.1", None, b"piece")),
    )?;
    assert_eq!(add(&mut log, (LIVE, &part, 0, &part), None), Err(INVALID));
    assert_eq!(log.finish(0, |_| Ok(())), Err(STALE));
    Ok(())
}

#[cfg(unix)]
#[test]
fn cached_v2_acknowledgements_never_skip_validation_or_confirm_v3_saves() {
    let vault = vault();
    let seal = |header, change| vault.seal(Kind::Revision, &packet(header, change)).unwrap();
    let first = seal((LIVE, ROOT, 0, ""), title("", "base"));
    let base = Vault::id(&first);
    let next = seal((LIVE, &base, 0, ""), title("base", "offline"));
    let tip = Vault::id(&next);
    let cache = |id: &str| {
        let bytes = postcard::to_allocvec(&[id].as_slice()).unwrap();
        vault.encrypt(Kind::Data, &bytes, "frontier/1").unwrap()
    };
    for frontier in [cache(&base), cache(&tip), b"incomplete".to_vec()] {
        let root = tempfile::tempdir().unwrap();
        let put = |name: &str, bytes: &[u8]| std::fs::write(root.path().join(name), bytes).unwrap();
        put(".pending-frontier", &frontier);
        put(&format!("{:016x}.{base}", 0), &first);
        let path = format!("{:016x}.{tip}", 1);
        put(&path, b"torn packet");
        assert!(crate::Journal::open(root.path(), vault.clone()).is_err());
        put(&path, &next);
        let journal = crate::Journal::open(root.path(), vault.clone()).unwrap();
        assert!(journal.archive_pending());
        assert!(!journal.is_confirmed(&base));
        assert!(journal.matches_entry(&base, "title", b"base"));
        assert!(journal.matches_entry(&tip, "title", b"offline"));
    }
}

#[test]
fn offline_v2_drafts_keep_receipts_and_must_predate_the_rotation() -> Result3<()> {
    let mut old = Importer::new(vault());
    let base = add(&mut old, (LIVE, ROOT, 0, ""), title("", "base"))?;
    let fork = add(&mut old, (WRITER, &base, 1, ""), None)?;
    let next = Vault::from_hex(
        LIVE,
        &format!(
            "{}.{}{}",
            "02".repeat(32),
            hex::encode(old.history().frontier_digest()),
            "03".repeat(32)
        ),
    )?;
    let rotate = next.seal(Kind::Revision, &packet((LIVE, &base, 7, ""), None))?;
    let draft = vault().seal(
        Kind::Revision,
        &packet((WRITER, &fork, 0, ""), title("base", "offline")),
    )?;
    let id = Vault::id(&draft);
    let cut = Vault::id(&rotate);
    let mut reader = Importer::new(next.clone());
    for (pin, sealed) in &old.packets {
        reader.ingest(pin, sealed, true)?;
    }
    // A private row cannot take the place of a missing authenticated rotation.
    assert_eq!(reader.queued(&id, &draft, WRITER, &fork), Err(STALE));
    assert_eq!(reader.queued(&cut, &rotate, LIVE, &base), Err(STALE));
    reader.ingest(&cut, &rotate, true)?;
    // Only the local queue can replay stale drafts, never the archive reader.
    assert_eq!(reader.ingest(&id, &draft, true), Err(STALE));
    assert_eq!(reader.queued(&id, &draft, WRITER, &base), Err(STALE));
    let late = vault().seal(Kind::Revision, &packet((WRITER, &fork, 4, &cut), None))?;
    assert_eq!(
        reader.queued(&Vault::id(&late), &late, WRITER, &fork),
        Err(STALE)
    );
    reader.queued(&id, &draft, WRITER, &fork)?;
    let mut log = Log::new(next);
    reader.finish(0, |p| log.receive(&p.save, &p.objects).map(drop))?;
    for (pin, expected) in [
        (&base[..], "base"),
        (&fork, "base"),
        (&cut, "base"),
        (&id, "offline"),
        ("", "offline"),
    ] {
        assert_eq!(
            log.read(pin, "title", |_| Err(INVALID))?.as_deref(),
            Some(expected.as_bytes())
        );
    }
    Ok(())
}

#[test]
fn v3_rotations_require_proven_cuts_and_recover_under_the_current_key() -> Result3<()> {
    let mut old = Importer::new(vault());
    let base = add(&mut old, (LIVE, ROOT, 0, ""), title("", "base"))?;
    let receipt = old.packets[&base].clone();
    let mut before = Log::new(vault());
    let mut rows = vec![];
    let mut saves = vec![];
    old.finish(0, |p| {
        rows.push((0, p.save.writer.clone(), p.save.seq));
        before.receive(&p.save, &p.objects)?;
        saves.push(p);
        Ok(())
    })?;
    let current = Vault::from_hex(
        LIVE,
        &format!("{}.{}{}", "02".repeat(32), before.tag(), "04".repeat(32)),
    )?;
    let mut log = Log::new(current);
    let mut wrong = Log::new(Vault::from_hex(
        LIVE,
        &format!("{}.{}{}", "02".repeat(32), "00".repeat(32), "04".repeat(32)),
    )?);
    for p in saves {
        log.receive(&p.save, &p.objects)?;
        wrong.receive(&p.save, &p.objects)?;
    }
    assert!(Importer::resumed(&wrong, 1, rows.clone()).is_err());
    assert!(Importer::resumed(&before, 1, rows.clone()).is_err());
    assert!(Importer::resumed(&log, 1, vec![]).is_err());
    assert!(Importer::resumed(&log, 2, rows.clone()).is_err());
    let mut invalid = rows.clone();
    invalid[0].2 += 1;
    assert!(Importer::resumed(&log, 1, invalid).is_err());
    assert!(Importer::resumed(&log, 1, rows.clone())?
        .finish(0, |_| Ok(()))
        .is_err());
    let mut reader = Importer::resumed(&log, 1, rows)?;
    reader.ingest(&base, &receipt, true)?;
    let fork = vault().seal(Kind::Revision, &packet((WRITER, &base, 1, ""), None))?;
    let parent = Vault::id(&fork);
    reader.queued(&parent, &fork, WRITER, &base)?;
    let draft = vault().seal(
        Kind::Revision,
        &packet((WRITER, &parent, 0, ""), title("base", "offline")),
    )?;
    let id = Vault::id(&draft);
    reader.queued(&id, &draft, WRITER, &parent)?;
    reader.finish(1, |p| {
        assert_eq!(p.save.generation, 1);
        if log.receive(&p.save, &p.objects)? {
            assert!(before.receive(&p.save, &p.objects).is_err());
        }
        Ok(())
    })?;
    assert!(log.contains(&id));
    assert_eq!(
        log.read("", "title", |_| Err(INVALID))?.as_deref(),
        Some("offline".as_bytes())
    );
    Ok(())
}

#[cfg(unix)]
#[test]
fn stale_index_belongs_to_both_ink_paths() -> Result3<()> {
    const KEY: &str = "10000000-1111-4111-8111-111111111111/ink";
    let raw = include_bytes!("../../../../fixtures/ferrari-poc-append-history.rm");
    let (first, base, later, last) = (&raw[..2450], &raw[..3437], &raw[..3878], &raw[..4193]);
    let mut j = Importer::new(vault());
    let a = add(&mut j, (LIVE, ROOT, 0, ""), Some((KEY, None, first)))?;
    let b = add(&mut j, (LIVE, &a, 0, ""), Some((KEY, Some(first), base)))?;
    let fork = add(&mut j, (WRITER, &b, 5, ""), None)?;
    let c = add(&mut j, (LIVE, &b, 0, ""), Some((KEY, Some(base), later)))?;
    let d = add(&mut j, (LIVE, &c, 0, ""), Some((KEY, Some(later), last)))?;
    let shared = BTreeSet::from([first, base].map(|v| hex::encode(Sha256::digest(v))));
    for (parent, source) in [(&fork, &d), (&d, &fork)] {
        assert_eq!(
            disk::common_ink_hashes(j.history(), parent, source, KEY),
            shared
        );
        assert!(disk::common_ink_hashes(j.history(), parent, source, "other/ink").is_empty());
    }
    let restore = add(&mut j, (LIVE, &d, 3, &a), Some((KEY, Some(last), first)))?;
    assert!(disk::common_ink_hashes(j.history(), &fork, &restore, KEY).is_empty());
    Ok(())
}

#[cfg(unix)]
#[test]
fn imported_photo_marker_keeps_signed_bytes_and_delivers_only_ink() -> std::io::Result<()> {
    use crate::{Journal, Provenance};
    let doc = "11111111-1111-4111-8111-111111111111";
    let page = "22222222-2222-4222-8222-222222222222";
    let ink = format!("{page}/ink");
    let content = format!(r#"{{"fileType":"notebook","pages":["{page}"]}}"#);
    let path = format!("{doc}/{page}/33333333-3333-4333-8333-333333333333.png.tombstone");
    let key = format!("native/{}", Vault::id(path.as_bytes()));
    let mut value = vec![1];
    value.extend((path.len() as u32).to_le_bytes());
    value.extend(Sha256::digest([]));
    value.extend(path.as_bytes());
    let raw = include_bytes!("../../../../fixtures/ferrari-poc-append-history.rm");
    let mut input = Importer::new(vault());
    let root = receive(
        &mut input,
        &packet(
            (LIVE, ROOT, 0, ""),
            [
                (ink.as_str(), None, &raw[..2450]),
                ("content", None, content.as_bytes()),
                ("document", None, doc.as_bytes()),
            ],
        ),
    )
    .unwrap();
    receive(
        &mut input,
        &packet(
            (LIVE, &root, 0, ""),
            [
                (ink.as_str(), Some(&raw[..2450]), &raw[..3437]),
                (&key, None, &value),
            ],
        ),
    )
    .unwrap();
    let dir = tempfile::tempdir()?;
    let mut j = Journal::open(dir.path(), vault())?;
    input
        .finish(0, |p| j.receive(&p.save, &p.objects).map_err(|_| INVALID))
        .unwrap();
    j.confirm(&j.inventory())?;
    let first = j.initial().unwrap().to_owned();
    j.attach(WRITER, Provenance::Editor, Some(&first))?;
    let signed = j.inventory().tag;
    let state = j.log().state_hash().unwrap();
    assert!(j.pending_keys().is_empty());
    let delivery = j.delivery(WRITER, false)?.unwrap();
    assert_eq!(delivery.keys, [ink.as_str()]);
    j.stage_delivery(&delivery)?;
    j.finish_delivery(&delivery, || Ok(()))?;
    drop(j);
    let j = Journal::open(dir.path(), vault())?;
    assert_eq!(j.inventory().tag, signed);
    assert_eq!(j.log().state_hash().unwrap(), state);
    assert_eq!(j.read("", &key)?, Some(value));
    let installed = j.read(&j.head(WRITER).unwrap(), &ink)?.unwrap();
    assert!(ink::live_lines(&installed).unwrap() == ink::live_lines(&raw[..3437]).unwrap());
    assert!(j.pending_keys().is_empty());
    Ok(())
}

#[cfg(all(unix, feature = "relay"))]
#[test]
fn interrupted_v2_install_keeps_the_physical_predecessor_across_restart() -> std::io::Result<()> {
    use crate::Journal;
    use std::{fs, io};

    let tmp = tempfile::tempdir()?;
    let key = "10000000-1111-4111-8111-111111111111/ink";
    // Three consecutive pen boundaries from an actual tablet recording.
    // The last stroke has the native default timestamp.
    let raw = include_bytes!("../../../../fixtures/ferrari-poc-append-history.rm");
    let (before, installed, after) = (&raw[..2450], &raw[..3437], &raw[..3878]);
    let seal = |bytes: Vec<u8>| vault().seal(Kind::Revision, &bytes).unwrap();
    let save = |i: usize, bytes| -> io::Result<String> {
        let sealed = seal(bytes);
        let id = Vault::id(&sealed);
        fs::write(tmp.path().join(format!("{i:016x}.{id}")), sealed)?;
        Ok(id)
    };
    let base = save(0, packet((LIVE, ROOT, 0, ""), [(key, None, before)]))?;
    let parent = save(1, packet((WRITER, &base, 5, ""), None))?;
    let source = save(
        2,
        packet((LIVE, &base, 0, ""), [(key, Some(before), installed)]),
    )?;
    let adoption = seal(packet((WRITER, &parent, 4, &source), None));
    let pending = tmp.path().join(".pending-delivery");
    fs::write(&pending, &adoption)?;

    let mut j = Journal::open(tmp.path(), vault())?;
    let d = j.delivery(WRITER, true)?.unwrap();
    assert_eq!(d.parent, parent);
    assert_eq!(d.source, source);
    assert!(j.original_ink(&d, key, after).is_err());
    j.migrated()?;
    j.confirm(&j.inventory())?;
    assert_eq!(
        j.continued_ink(&d, key, after).unwrap_err().kind(),
        io::ErrorKind::InvalidData
    );
    let signed = j.read(&source, key)?.unwrap();
    assert_ne!(signed.as_slice(), installed);
    // A cached v3 delivery alone cannot attest which v2 file was installed.
    fs::remove_file(&pending)?;
    assert!(j.original_ink(&d, key, after).is_err());
    fs::write(&pending, &adoption)?;
    // Confirmation can advance between probing the file and committing the install.
    let stale = j.original_ink(&d, key, after)?;
    let mut edit = Batch::default();
    edit.put("api/peer".into(), None, Some(b"peer".to_vec()))
        .unwrap();
    let peer = j
        .log()
        .prepare(
            log::WriteContext::new(&[11; 32], 1, (0, 0), 1, 0),
            "edit",
            edit,
        )
        .unwrap();
    j.receive(&peer.save, &peer.objects)?;
    j.confirm(&j.inventory())?;
    assert!(j.fully_confirmed());
    assert_eq!(
        j.finish_install(&d, Some(stale), || panic!("cleaned up a stale proof"))
            .unwrap_err()
            .kind(),
        io::ErrorKind::WouldBlock
    );
    let count = j.ids().len();
    assert_eq!(count, 4);
    let proof = j.original_ink(&d, key, after)?;
    assert_eq!(
        proof.predecessor_hashes(),
        [before, installed].map(|bytes| hex::encode(Sha256::digest(bytes)))
    );
    let interrupted = j.finish_install(&d, Some(proof), || {
        Err(io::Error::from(io::ErrorKind::Interrupted))
    });
    assert_eq!(interrupted.unwrap_err().kind(), io::ErrorKind::Interrupted);
    drop(j);

    let mut j = Journal::open(tmp.path(), vault())?;
    let committed = j.delivery(WRITER, true)?.unwrap();
    assert!(committed.committed);
    assert!(j.original_ink(&committed, key, after).is_err());
    assert_eq!(
        j.read(&j.head(WRITER).unwrap(), key)?.as_deref(),
        Some(installed)
    );
    let capture =
        |j: &mut Journal| j.capture(WRITER, [Ok((key.into(), after.to_vec()))], || Ok(()));
    assert!(capture(&mut j).is_err());
    j.finish_delivery(&committed, || Ok(()))?;
    assert_eq!(j.ids().len(), count);
    capture(&mut j)?;
    drop(j);

    let mut j = Journal::open(tmp.path(), vault())?;
    assert!(j.delivery(WRITER, true)?.is_none());
    capture(&mut j)?;
    assert_eq!(j.ids().len(), count + 1);
    assert!(j.pending_keys().is_empty());
    assert!(j.verify_entry("", "api/peer", b"peer")?);
    assert_eq!(j.read(&source, key)?, Some(signed));
    assert_eq!(
        j.read(&j.head(WRITER).unwrap(), key)?.as_deref(),
        Some(after)
    );
    let latest = j.ids().last().unwrap();
    let scope = j.log().scope();
    assert!(j.live_range(&scope, &source, latest));
    assert!(!j.live_range(&scope, &peer.save.commitment, latest));
    for pin in [latest.as_str(), ""] {
        let page = j.read(pin, key)?.unwrap();
        assert!(ink::live_lines(&page).unwrap() == ink::live_lines(after).unwrap());
    }
    assert_eq!(fs::read(pending)?, adoption);
    Ok(())
}

#[cfg(unix)]
#[test]
fn installed_v2_restore_tracks_an_offline_physical_erase_across_restart() -> std::io::Result<()> {
    use crate::Journal;
    use base64::{engine::general_purpose::STANDARD, Engine};
    let fixtures: BTreeMap<String, Vec<String>> =
        serde_json::from_str(include_str!("../../tests/fixtures/restore-v2.json"))?;
    let key = "10000000-1111-4111-8111-111111111111/ink";
    // The real v2 writer erased and then independently restored the same
    // mark on Main and Replica. Check both sides of the implicit merge.
    for n in [5, 6] {
        let tmp = tempfile::tempdir()?;
        let mut old = Importer::new(vault());
        let mut pins = vec![];
        let mut writer = String::new();
        for (i, packet) in fixtures["paired"].iter().take(n).enumerate() {
            let raw = STANDARD.decode(packet).unwrap();
            let id = Vault::id(&raw);
            if i == 4 {
                writer = old.route(&id, &raw).unwrap()[0].clone();
            }
            old.ingest(&id, &raw, false).unwrap();
            std::fs::write(tmp.path().join(format!("{i:016x}.{id}")), raw)?;
            pins.push(id);
        }
        let original = old.read(&pins[4], key).unwrap().unwrap();
        let erase = old.read(&pins[1], key).unwrap().unwrap();
        let mut j = Journal::open(tmp.path(), vault())?;
        assert_eq!(
            j.read(&j.head(&writer).unwrap(), key)?.as_ref(),
            Some(&original)
        );
        j.capture(&writer, [Ok((key.into(), original))], || Ok(()))?;
        assert_eq!(j.ids().len(), n);
        drop(j);
        let mut j = Journal::open(tmp.path(), vault())?;
        j.capture(&writer, [Ok((key.into(), erase.clone()))], || Ok(()))?;
        drop(j);
        let j = Journal::open(tmp.path(), vault())?;
        assert_eq!(j.ids().len(), n + 1);
        assert_eq!(j.read(&j.head(&writer).unwrap(), key)?, Some(erase));
        assert!(ink::live_lines(&j.read("", key)?.unwrap())
            .unwrap()
            .is_empty());
        assert_eq!(
            ink::live_lines(&j.read(&pins[4], key)?.unwrap())
                .unwrap()
                .len(),
            1
        );
        assert!(j.pending_keys().is_empty());
    }
    Ok(())
}

#[test]
fn archived_restores_keep_every_signed_commitment_and_exact_selection() -> Result3<()> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let fixtures: BTreeMap<String, Vec<String>> =
        serde_json::from_str(include_str!("../../tests/fixtures/restore-v2.json")).unwrap();
    let mut baseline = Sha256::new();
    let mut found_append = false;
    let mut found_checkpoint = false;
    for (name, packets) in fixtures {
        let mut input = Importer::new(vault());
        let mut pins = vec![];
        for packet in packets {
            let sealed = STANDARD.decode(packet).unwrap();
            let id = Vault::id(&sealed);
            input.ingest(&id, &sealed, false)?;
            pins.push(id);
        }
        let key = "10000000-1111-4111-8111-111111111111/ink";
        let mut raw = BTreeMap::new();
        for pin in &pins {
            let Some(bytes) = input.read(pin, key)? else {
                continue;
            };
            let entry = &input.original.entries[pin];
            if entry.header.action == Action::Edit
                && entry.files.get(key).is_some_and(|file| file.appended)
            {
                let parent = &entry.header.parent;
                let fp = input.original.version(parent, key).unwrap();
                let prior = input.read(parent, key)?.unwrap();
                assert_eq!(fp.verified_prefix(&bytes), Some(prior.as_slice()));
                assert!(fp.verified_prefix(&prior[1..]).is_none());
                assert!(fp.verified_prefix(&bytes[1..]).is_none());
                found_append = true;
            }
            raw.insert(pin, bytes);
        }
        *input.recent.borrow_mut() = Recent::default();
        let mut saves = vec![];
        input.finish(0, |package| {
            saves.push(package);
            Ok(())
        })?;
        baseline.update(&name);
        for package in &saves {
            baseline.update(&package.save.commitment);
        }
        // Delivery order must not change either the original identities
        // or the materialized selection reached through any old alias.
        let mut first = None;
        for _ in 0..2 {
            let mut log = Log::new(vault());
            for package in &saves {
                log.receive(&package.save, &package.objects)?;
            }
            let mut digest = Sha256::new();
            digest.update(log.state_hash()?);
            for pin in &pins {
                digest.update(pin);
                if let Some(bytes) = raw.get(pin) {
                    let (live, checkpoint) = log.read_archived(pin, key, bytes, &mut false)?;
                    if let Some(checkpoint) = checkpoint {
                        assert_eq!(live.as_deref(), Some(checkpoint.page()));
                        assert_eq!(checkpoint, log.archived_ink(pin, key)?);
                        found_checkpoint = true;
                    }
                }
                for key in log.keys(pin)? {
                    let bytes = log.read(pin, &key, |_| Err(INVALID))?.ok_or(INVALID)?;
                    digest.update(Vault::id(key.as_bytes()));
                    digest.update(Vault::id(&bytes));
                    digest.update(log.file_hash(pin, &key)?.ok_or(INVALID)?);
                }
            }
            let selected = digest.finalize();
            assert_eq!(*first.get_or_insert(selected), selected, "{name}");
            saves.reverse();
        }
        baseline.update(first.unwrap());
    }
    assert!(found_append && found_checkpoint);
    // Captured from f79ded19 before caching older selections.
    assert_eq!(
        hex::encode(baseline.finalize()),
        "b45984882fdd88338691e09554b46ea7bdd4b24862efdf5e7dc38e7d5e95df8f"
    );
    Ok(())
}

#[test]
fn verified_pieces_keep_large_bases_and_reject_unrelated_assignments() {
    let bytes = include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/mako-p1.rm"
    ));
    assert!(bytes.len() > 1 << 20);
    let fingerprint = hash(Some(bytes)).unwrap();
    let mut recent = Recent::default();
    let key = "page/ink";
    recent.insert("a", key, fingerprint, bytes);
    recent.insert("b", key, fingerprint, bytes);
    assert!(recent.get("other", key, fingerprint).is_none());
    assert!(recent.get("a", "other/ink", fingerprint).is_none());
    assert!(recent
        .get("a", key, hash(Some(&bytes[..1])).unwrap())
        .is_none());
    assert_eq!(
        recent.get("a", key, fingerprint).as_deref(),
        Some(bytes.as_slice())
    );
    for i in 0..LIMIT / bytes.len() - 1 {
        recent.insert(&i.to_string(), key, fingerprint, bytes);
    }
    assert!(recent.bytes <= LIMIT);
    assert!(recent.get("b", key, fingerprint).is_none());
    assert!(recent.get("a", key, fingerprint).is_some());
    let tiny = &bytes[..1];
    for i in 0..50 {
        recent.insert(&i.to_string(), key, hash(Some(tiny)).unwrap(), tiny);
    }
    assert_eq!(recent.pieces.len(), 32);
    assert_eq!(recent.bytes, 32);
}
