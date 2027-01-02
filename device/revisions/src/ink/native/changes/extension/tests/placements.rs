use super::*;

fn write(raw: &[u8]) -> Writer {
    Writer {
        data: raw.to_vec(),
        ..Default::default()
    }
}

fn register(w: &mut Writer, asset: u8, clock: u64, name: &str) {
    w.frame(&[0, 3, 3, 14], |w| {
        w.sub(0x1c, |w| {
            w.var(1);
            w.sub(0x0c, |w| {
                w.data.extend([asset; 16]);
                w.sub(0x1c, |w| {
                    w.key(0x1f, (2, clock));
                    w.sub(0x2c, |w| {
                        w.var(name.len() as u64);
                        w.data.push(1);
                        w.data.extend(name.as_bytes());
                    });
                });
                w.sub(0x2c, |w| {
                    w.key(0x1f, (2, clock));
                    w.sub(0x2c, |w| w.data.extend([17, 0]));
                });
            });
        });
    });
}

fn place(w: &mut Writer, asset: u8, clock: u64, left: Key) {
    // Real placement mesh, with an independent identity and insertion.
    let raw = crate::ink::native::tests::photo();
    let mut item = read(&raw).items[&(2, 15)];
    let Value::Image(p) = item.value else {
        unreachable!()
    };
    item.links.left = left;
    item.links.id = (2, clock);
    item.value = Value::Image(p.copy(item.links.id));
    let start = w.data.len();
    item.write(w);
    let at = start
        + w.data[start..]
            .windows(16)
            .position(|id| id == p.asset())
            .unwrap();
    w.data[at..at + 16].fill(asset);
}

fn seed(raw: &[u8], left: Key) -> (Vec<NativeChange>, NativeCheckpoint, Emission) {
    let edits = vec![
        native_changes(None, raw).unwrap(),
        append(raw, left, 30..=30),
    ];
    let (page, proof) = joined(&[&edits[0], &edits[1]]);
    assert!(proof.can_extend());
    (edits, page, proof)
}

fn step(
    edits: &mut Vec<NativeChange>,
    prior: NativeCheckpoint,
    proof: Emission,
    raw: &[u8],
    decoded_pens: usize,
) -> (NativeCheckpoint, Emission) {
    let delta = native_changes(Some(prior.page()), raw).unwrap();
    let disk = postcard::from_bytes(&postcard::to_allocvec(&prior).unwrap()).unwrap();
    let resumed = apply_borrowed(Some(&disk), &[&delta]).unwrap();
    edits.push(delta);
    let mut all = edits.iter().collect::<Vec<_>>();
    PEN_READS.set(0);
    let (page, proof) = proof.extend(prior, &all).expect("incremental join");
    assert_eq!(PEN_READS.get(), decoded_pens);
    let (full, fresh) = joined(&all);
    assert_eq!(page, full);
    assert_eq!(page, resumed);
    assert_eq!(proof.runs, fresh.runs);
    assert_eq!(
        proof.tail.as_ref().unwrap().remaining,
        MAX_RECORDS - read(page.page()).record_count()
    );
    all.reverse();
    assert_eq!(apply_borrowed(None, &all).unwrap(), page);
    (page, proof)
}

#[test]
fn a_replayed_erase_keeps_its_physical_anchor_without_claiming_a_live_pen() {
    let mut start = blank(&[[1; 16], [2; 16]]);
    stroke(&mut start, (2, 15), END, 2, false);
    let (mut edits, page, _) = seed(&start.data, (2, 15));
    let mut erased = page.page().to_vec();
    retire_lines(&mut erased, HashSet::from([([2; 16], 30)])).unwrap();
    edits.push(native_changes(Some(page.page()), &erased).unwrap());
    // Reconstruct from the complete history, without any remembered suffix.
    let (page, proof) = joined(&edits.iter().collect::<Vec<_>>());
    assert_eq!(page.max_clock(), 30);
    let mut next = write(page.page());
    stroke(&mut next, (2, 31), (2, 30), 1, false);
    let (_, pens) = proof.capture_pens(page.page(), &next.data).unwrap();
    assert!(pens.kept(([2; 16], 15)));
    assert!(!pens.placed(([2; 16], 30)));
    assert!(pens.added(([2; 16], 31)));
    let mut w = write(page.page());
    register(&mut w, 1, 31, "new.png");
    place(&mut w, 1, 32, (2, 30));
    let (page, proof) = step(&mut edits, page, proof, &w.data, 0);
    let mut after = write(page.page());
    stroke(&mut after, (2, 33), (2, 32), 2, false);
    step(&mut edits, page, proof, &after.data, 1);
}

#[test]
fn an_inferred_last_position_stays_inferred_until_its_pen_arrives() {
    let mut raw = blank(&[[1; 16], [2; 16]]);
    stroke(&mut raw, (2, 14), END, 2, false);
    let mut erased = write(&raw.data);
    stroke(&mut erased, (2, 15), (2, 14), 0, true);
    let pair = rewrite(&erased.data, |p| p.items[&(2, 15)].links.deleted = 2);
    let mut edits = vec![
        native_changes(None, &raw.data).unwrap(),
        native_changes(Some(&raw.data), &pair).unwrap(),
        append(&raw.data, (2, 14), 15..=15),
    ];
    let (page, proof) = joined(&edits.iter().collect::<Vec<_>>());
    let implicit = ([2; 16], 16);
    assert_eq!(page.view.evidence.implicit, [implicit]);
    let mut next = write(page.page());
    stroke(&mut next, (2, 17), (2, 16), 1, false);
    let (page, _) = step(&mut edits, page, proof, &next.data, 1);
    assert_eq!(page.view.evidence.implicit, [implicit]);
    let disk = postcard::from_bytes(&postcard::to_allocvec(&page).unwrap()).unwrap();
    let late = append(&raw.data, (2, 14), 16..=16);
    let resumed = apply_borrowed(Some(&disk), &[&late]).unwrap();
    edits.push(late);
    let mut all = edits.iter().collect::<Vec<_>>();
    assert_eq!(resumed, apply_borrowed(None, &all).unwrap());
    all.reverse();
    assert_eq!(resumed, apply_borrowed(None, &all).unwrap());
    assert!(resumed.view.evidence.implicit.is_empty());
    let result = read(resumed.page());
    assert_eq!(result.items[&(2, 16)].links.left, (2, 14));
    assert_eq!(result.items[&(2, 16)].links.deleted, 1);
    assert_eq!(result.items[&(2, 17)].links.left, (2, 16));
}

#[test]
fn smaller_dictionary_can_reduce_the_run_budget_even_when_a_pen_was_added() {
    let mut raw = blank(&[[1; 16], [2; 16]]);
    for id in 1..=200 {
        register(&mut raw, id, 14, &format!("{id:064}.png"));
    }
    let mut edits = vec![
        native_changes(None, &raw.data).unwrap(),
        append(&raw.data, END, 16..=535),
    ];
    let (page, mut proof) = joined(&[&edits[0], &edits[1]]);
    // Spare capacity from previous edits may still be within the old
    // allowance, even when the current ownership is just one run.
    let budget = |page: &NativeCheckpoint| (page.page().len() / (8 * size_of::<PenRun>())).max(64);
    let before = budget(&page);
    assert_eq!(proof.runs.len(), 1);
    proof.runs.reserve_exact(before - 1);
    let mut w = write(page.page());
    for id in 1..=200 {
        register(&mut w, id, 15, &format!("{id}.png"));
    }
    stroke(&mut w, (2, 536), (2, 535), 2, false);
    let (next, proof) = step(&mut edits, page, proof, &w.data, 1);
    assert!(budget(&next) < before);
    assert!(proof.runs.capacity() <= budget(&next));
}

#[test]
fn mixed_placements_keep_exact_pen_ownership_across_following_retirements() {
    let raw = blank(&[[1; 16], [2; 16]]).data;
    let (mut edits, page, proof) = seed(&raw, END);
    let mut w = write(page.page());
    stroke(&mut w, (2, 31), (2, 30), 2, false);
    register(&mut w, 1, 32, "first.png");
    place(&mut w, 1, 33, (2, 31));
    stroke(&mut w, (2, 34), (2, 33), 3, false);
    place(&mut w, 1, 35, (2, 34));
    stroke(&mut w, (2, 36), (2, 35), 4, false);
    assert!(proof.capture_pens(page.page(), &w.data).is_none());
    let (page, proof) = step(&mut edits, page, proof, &w.data, 3);
    assert!(!crate::ink::images_bound(page.page(), &[]));
    assert!(crate::ink::images_bound(page.page(), &["first.png".into()]));
    // A new registration must resize the dictionary before the first
    // image without shifting the retirement window onto the wrong item.
    let mut w = write(page.page());
    register(&mut w, 2, 32, "second.png");
    let (page, proof) = step(&mut edits, page, proof, &w.data, 0);
    let mut w = write(page.page());
    retire_lines(&mut w.data, HashSet::from([([2; 16], 36)])).unwrap();
    stroke(&mut w, (2, 37), (2, 36), 2, false);
    let (captured, view) = proof.capture_pens(page.page(), &w.data).unwrap();
    assert_eq!(
        captured,
        native_changes(Some(page.page()), &w.data).unwrap()
    );
    for n in [30, 31, 34] {
        assert!(view.kept(([2; 16], n)));
    }
    for n in [32, 33, 35, 36] {
        assert!(!view.placed(([2; 16], n)));
    }
    assert!(view.retired(([2; 16], 36)) && view.added(([2; 16], 37)));
    let (page, proof) = step(&mut edits, page, proof, &w.data, 2);
    let mut w = write(page.page());
    place(&mut w, 2, 38, (2, 37));
    let (page, _) = step(&mut edits, page, proof, &w.data, 0);
    assert!(!crate::ink::images_bound(
        page.page(),
        &["first.png".into()]
    ));
    assert!(crate::ink::images_bound(
        page.page(),
        &["first.png".into(), "second.png".into()]
    ));
}

#[test]
fn dictionary_follows_first_physical_placement_including_an_older_tombstone() {
    for tomb in [true, false] {
        let mut fields = Fields::default();
        fields.blank(&[[1; 16], [2; 16]], None);
        fields.layer((1., 14.), (0., 13.), false);
        let mut encoded = Fields::default();
        encode_page(&fields, &mut encoded).unwrap();
        let mut w = write(&encoded.bytes);
        if !tomb {
            register(&mut w, 1, 24, "old.png");
        }
        place(&mut w, 1, 25, END);
        let raw = rewrite(&w.data, |page| {
            let old = &mut page.items[&(2, 25)];
            if tomb {
                *old = old.erase(old.header);
            } else {
                old.parent = (1, 14);
            }
        });
        let (mut edits, page, proof) = seed(&raw, if tomb { (2, 25) } else { END });
        let mut w = write(page.page());
        register(&mut w, 2, 31, "new.png");
        place(&mut w, 2, 32, (2, 30));
        let (page, proof) = step(&mut edits, page, proof, &w.data, 0);
        let mut w = write(page.page());
        stroke(&mut w, (2, 33), (2, 32), 2, false);
        step(&mut edits, page, proof, &w.data, 1);
    }
}

#[test]
fn legacy_layer_crossing_blocks_first_dictionary_but_an_ordinary_erase_does_not() {
    for crossing in [true, false] {
        let mut fields = Fields::default();
        fields.blank(&[[1; 16], [2; 16]], None);
        fields.layer((1., if crossing { 15. } else { 20. }), (0., 13.), false);
        let mut encoded = Fields::default();
        encode_page(&fields, &mut encoded).unwrap();
        let mut w = write(&encoded.bytes);
        stroke(&mut w, (1, 14), END, 0, true);
        stroke(&mut w, (1, 19), (1, 18), 0, true);
        let raw = rewrite(&w.data, |p| p.items[&(1, 14)].links.deleted = 5);
        let (mut edits, page, proof) = seed(&raw, (1, 19));
        let mut w = write(page.page());
        register(&mut w, 1, 31, "image.png");
        place(&mut w, 1, 32, (2, 30));
        if crossing {
            edits.push(native_changes(Some(page.page()), &w.data).unwrap());
            let all = edits.iter().collect::<Vec<_>>();
            assert!(apply_borrowed(None, &all).is_none());
            assert!(proof.extend(page, &all).is_none());
        } else {
            step(&mut edits, page, proof, &w.data, 0);
        }
    }
}

#[test]
fn physical_registry_ties_are_local_and_independent_ties_still_conflict() {
    let raw = blank(&[[1; 16], [2; 16]]).data;
    let (mut edits, page, proof) = seed(&raw, END);
    let mut w = write(page.page());
    register(&mut w, 1, 31, "first.png");
    register(&mut w, 1, 31, "last.png");
    place(&mut w, 1, 32, (2, 30));
    let (page, proof) = step(&mut edits, page, proof, &w.data, 0);
    assert_eq!(crate::ink::images(page.page()).unwrap(), ["last.png"]);
    for (asset, stamp, name) in [
        (1, 31, "rival.png"),
        (2, 33, "LAST.PNG"),
        (2, 33, "../bad"),
        (0, 33, "zero.png"),
    ] {
        let mut w = write(page.page());
        register(&mut w, asset, stamp, name);
        let delta = native_changes(Some(page.page()), &w.data).unwrap();
        let mut all = edits.iter().collect::<Vec<_>>();
        all.push(&delta);
        assert!(apply_borrowed(None, &all).is_none(), "{name}");
        assert!(proof.clone().extend(page.clone(), &all).is_none(), "{name}");
    }
    // A successful rename advances the clock without adding an item.
    // A lower-ranked independent register cannot roll it back.
    let mut w = write(page.page());
    register(&mut w, 1, 33, "renamed.png");
    let (page, proof) = step(&mut edits, page, proof, &w.data, 0);
    let mut w = write(page.page());
    register(&mut w, 1, 31, "stale.png");
    stroke(&mut w, (2, 34), (2, 32), 2, false);
    let (page, _) = step(&mut edits, page, proof, &w.data, 1);
    assert_eq!(crate::ink::images(page.page()).unwrap(), ["renamed.png"]);
}

#[test]
fn a_sparse_placement_does_not_allow_a_missing_asset_or_a_stale_origin() {
    let raw = blank(&[[1; 16], [2; 16]]).data;
    let (edits, page, proof) = seed(&raw, END);
    let mut w = write(page.page());
    register(&mut w, 1, 31, "image.png");
    place(&mut w, 1, 32, (2, 30));
    let delta = native_changes(Some(page.page()), &w.data).unwrap();
    for case in [
        "missing",
        "stale",
        "clock",
        "parent",
        "stamp",
        "author",
        "tomb",
        "truncated",
    ] {
        let mut bad = delta.clone();
        let bytes = &mut bad.records.bytes;
        match case {
            "author" => add_authors(bytes, vec![(3, [3; 16])]).unwrap(),
            "clock" => bad.records.evidence.clock -= 1,
            "truncated" => {
                bytes.pop();
            }
            _ => {
                *bytes = rewrite(bytes, |p| {
                    let item = &mut p.items[&(2, 32)];
                    match case {
                        "missing" => p.order.retain(|r| !matches!(r, Record::Images(_))),
                        "stale" => item.links.left = END,
                        "parent" => item.parent = ROOT,
                        "stamp" => {
                            let Value::Image(old) = item.value else {
                                unreachable!()
                            };
                            item.value = Value::Image(old.copy((2, 31)));
                        }
                        "tomb" => *item = item.erase(item.header),
                        _ => unreachable!(),
                    }
                });
            }
        }
        let all = [&edits[0], &edits[1], &bad];
        assert!(proof.clone().extend(page.clone(), &all).is_none(), "{case}");
        if matches!(case, "missing" | "truncated") {
            assert!(apply_borrowed(None, &all).is_none());
        }
    }
    // The consumed attempt never changes the signed inputs or prior page.
    let all = [&edits[0], &edits[1], &delta];
    assert_eq!(proof.extend(page, &all).unwrap().0, joined(&all).0);
}

#[test]
fn a_sibling_does_not_block_later_placement_and_erase_unless_terminal_pens_matter() {
    for backwards in [false, true] {
        let mut w = blank(&[[1; 16], [2; 16], [3; 16]]);
        if backwards {
            // The order::pen_bounds example. A terminal pen by writer
            // two sorts inside the interval from the anchor back to 14.
            stroke(&mut w, (1, 14), END, 0, true);
            stroke(&mut w, (3, 15), (1, 14), 0, true);
            stroke(&mut w, (1, 17), (3, 16), 0, true);
            stroke(&mut w, (2, 15), (1, 14), 1, false);
            w.data = rewrite(&w.data, |p| {
                p.items[&(3, 15)].links.deleted = 2;
                p.items[&(1, 17)].links.right = (1, 14);
            });
        }
        let previous = if backwards { (1, 17) } else { END };
        stroke(&mut w, (2, 20), previous, 1, false);
        stroke(&mut w, (1, 21), (2, 20), 1, false);
        let (mut edits, page, proof) = seed(&w.data, (2, 20));
        let scene = read(page.page());
        assert!(matches!(
            scene.order.last_chunk::<2>(),
            Some([Record::Item((1, 21)), Record::Item((2, 30))])
        ));
        assert_eq!(scene.items[&(2, 30)].links.left, (2, 20));
        let mut later = write(page.page());
        register(&mut later, 1, 31, "image.png");
        place(&mut later, 1, 32, (2, 30));
        stroke(&mut later, (2, 33), (2, 32), 1, false);
        if backwards {
            for (left, valid) in [((2, 30), true), ((2, 15), false)] {
                let raw = rewrite(&later.data, |p| p.items[&(2, 32)].links.left = left);
                let delta = native_changes(Some(page.page()), &raw).unwrap();
                let all = [&edits[0], &edits[1], &delta];
                assert_eq!(apply_borrowed(None, &all).is_some(), valid);
                assert!(proof.clone().extend(page.clone(), &all).is_none());
            }
        } else {
            let (page, proof) = step(&mut edits, page, proof, &later.data, 1);
            let mut erased = page.page().to_vec();
            retire_lines(&mut erased, HashSet::from([([2; 16], 33)])).unwrap();
            let (page, _) = step(&mut edits, page, proof, &erased, 1);
            assert_eq!(read(page.page()).items[&(2, 33)].links.deleted, 1);
        }
    }
}

#[test]
fn signed_placement_keeps_concurrent_ink_and_asset_after_reverse_replay() -> Result<(), &'static str>
{
    use crate::log::{Batch, Log, WriteContext};
    const KEY: &str = "11111111-1111-4111-8111-111111111111/ink";
    let asset = KEY.replace("/ink", "/photo.png");
    let png = include_bytes!("../../../../../../../../fixtures/test-photo.png").to_vec();
    let vault = crate::Vault::new(&[1; 16], &[2; 32])?;
    let mut sender = Log::new(vault.clone());
    let mut saves = Vec::new();
    let read_ink = |log: &Log| log.read("", KEY, |_| Err("missing ink"));
    let base = blank(&[[1; 16], [2; 16]]).data;
    let mut w = write(&base);
    stroke(&mut w, (2, 30), END, 1, false);
    for (seq, data) in [(1, &base), (2, &w.data)] {
        let mut batch = Batch::default();
        batch.put(KEY.into(), read_ink(&sender)?, Some(data.clone()))?;
        if seq == 1 {
            batch.put(
                KEY.replace("/ink", "/overlay"),
                None,
                Some(br#"{"shapes":[]}"#.to_vec()),
            )?;
        }
        let ctx = WriteContext::new(&[7; 32], seq, sender.clock(), seq, 0);
        let first = sender.prepare(ctx, "edit", batch)?;
        sender.receive(&first.save, &first.objects)?;
        saves.push(first);
    }
    let old = read_ink(&sender)?.unwrap();
    let mut native = write(&old);
    stroke(&mut native, (1, 31), (2, 30), 3, false);
    let mut local = Batch::default();
    local.put(KEY.into(), Some(old.clone()), Some(native.data.clone()))?;
    let pen = sender.prepare(
        WriteContext::new(&[8; 32], 1, sender.clock(), 3, 0),
        "edit",
        local,
    )?;
    let mut browser = write(&old);
    register(&mut browser, 1, 31, "photo.png");
    place(&mut browser, 1, 32, (2, 30));
    stroke(&mut browser, (2, 33), (2, 32), 3, false);
    let mut paste = Batch::default();
    paste.put(KEY.into(), Some(old.clone()), Some(browser.data.clone()))?;
    paste.put(asset.clone(), None, Some(png.clone()))?;
    let packet = sender.prepare(
        WriteContext::new(&[7; 32], 3, sender.clock(), 4, 0),
        "edit",
        paste,
    )?;
    crate::ink::EXTENDED_PENS.set(0);
    sender.receive(&packet.save, &packet.objects)?;
    assert_eq!(read_ink(&sender)?.unwrap(), browser.data);
    // Only the new pen can be certified, never the two image clocks.
    assert_eq!(crate::ink::EXTENDED_PENS.get(), 1);
    sender.receive(&pen.save, &pen.objects)?;
    saves.extend([packet, pen]);
    let expected = native_apply(
        None,
        &[
            native_changes(None, &base).unwrap(),
            native_changes(Some(&base), &old).unwrap(),
            native_changes(Some(&old), &native.data).unwrap(),
            native_changes(Some(&old), &browser.data).unwrap(),
        ],
    )
    .unwrap();
    let mut other = Log::new(vault.clone());
    for save in saves.iter().rev() {
        assert!(other.receive(&save.save, &save.objects)?);
        assert!(!other.receive(&save.save, &save.objects)?);
    }
    let (index, objects) = sender.checkpoint(&[7; 32], 0)?;
    let mut restarted = Log::new(vault);
    restarted.resume(&index.id, &objects)?;
    for peer in [&sender, &other, &restarted] {
        assert_eq!(read_ink(peer)?.unwrap(), expected.page());
        assert_eq!(
            peer.read("", &asset, |_| Err("missing asset"))?.unwrap(),
            png
        );
        assert_eq!(peer.state_hash()?, sender.state_hash()?);
    }
    Ok(())
}
