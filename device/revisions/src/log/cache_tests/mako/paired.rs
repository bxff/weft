use super::*;
use crate::overlay::appended_sheet;

fn second_paste() -> R<(Log, Batch)> {
    let mut log = Log::new(Vault::new(&[1; 16], &[2; 32])?);
    save(&mut log, &[(EDITED, MAKO)])?;
    paste(&mut log, 0)?;
    let batch = next_edit(&log, 1)?;
    Ok((log, batch))
}

#[test]
fn both_file_layouts_require_every_old_byte_and_only_consecutive_new_pens() -> R<()> {
    let (log, batch) = second_paste()?;
    let cache = log.cache.borrow();
    let proof = cache[EDITED].emitted.as_ref().unwrap();
    let (before, after) = &batch.entries[EDITED];
    let before = before.as_deref().unwrap();
    let after = after.as_deref().unwrap();
    let added = after.strip_prefix(before).unwrap();
    let mut frames = &before[HEADER.len()..];
    let mut at = 0;
    while !frames.is_empty() {
        let frame = read_block(&mut frames).unwrap();
        if frame.header[3] == 5 && frame.payload.starts_with(&[0x1f, 0, 11]) {
            at = before.len() - frames.len();
        }
    }
    assert!(at > HEADER.len() && before.len() - at > 1_000_000);
    let by_layer = [&before[..at], added, &before[at..]].concat();
    for (proposal, suffix) in [(after, before.len()), (by_layer.as_slice(), by_layer.len())] {
        assert!(proof.capture_pens(before, proposal).is_some());
        // Existing author declaration, old pen stamp and distant following layer.
        for offset in [HEADER.len() + 15, at - 1, suffix - 1] {
            let mut changed = proposal.to_vec();
            changed[offset] ^= 1;
            assert!(proof.capture_pens(before, &changed).is_none(), "{offset}");
        }
    }

    let mut rest = added;
    let first = read_block(&mut rest).unwrap();
    let one = &after[..after.len() - rest.len()];
    assert!(proof.capture_pens(before, one).is_some());
    let mut id = vec![1];
    write_var(&mut id, FIRST + 22);
    assert!(first.payload[4..].starts_with(&id) && one.ends_with(&id));
    for case in ["author", "gap", "version", "erase", "image registry"] {
        let mut changed = one.to_vec();
        match case {
            "author" | "gap" => {
                // Keep the pen self-stamped so only its identity breaks the proof.
                let mut other = id.clone();
                if case == "author" {
                    other[0] = 2;
                } else {
                    other[1] ^= 1;
                }
                for start in [before.len() + 8 + 4, one.len() - id.len()] {
                    changed[start..start + id.len()].copy_from_slice(&other);
                }
            }
            "version" => changed[before.len() + 5..before.len() + 7].copy_from_slice(&[3, 3]),
            "erase" => ink::retire_lines(&mut changed, [(AUTHOR, FIRST + 22)].into()).unwrap(),
            "image registry" => changed.extend([6, 0, 0, 0, 0, 3, 3, 14, 0x1c, 1, 0, 0, 0, 0]),
            _ => unreachable!(),
        }
        assert!(proof.capture_pens(before, &changed).is_none(), "{case}");
    }
    Ok(())
}

#[test]
fn paired_sheet_requires_old_rows_and_distinct_claims_in_their_own_runs() -> R<()> {
    let (log, batch) = second_paste()?;
    let (before, after) = &batch.entries[EDITED];
    let (_, old, added) = log.cache.borrow()[EDITED]
        .emitted
        .as_ref()
        .unwrap()
        .capture_pens(before.as_deref().unwrap(), after.as_deref().unwrap())
        .unwrap();
    let (prior, edited) = &batch.entries[SHEET];
    let prior = prior.as_deref().unwrap();
    let edited = edited.as_deref().unwrap();
    assert!(appended_sheet(prior, edited, old, added).is_some());
    for case in [
        "version",
        "pose",
        "props",
        "missing",
        "tombstone",
        "author",
        "future",
        "duplicate",
        "native target",
        "bad link",
    ] {
        let mut page: Value = serde_json::from_slice(edited).unwrap();
        let shapes = page["shapes"].as_array_mut().unwrap();
        let pen = shapes[0]["rendered"][0]["items"][0].clone();
        match case {
            "version" => shapes[0]["version"]["ts"] = json!(3),
            "pose" => shapes[0]["x"] = json!(4),
            "props" => shapes[0]["props"]["color"] = json!("red"),
            "missing" => {
                shapes.remove(0);
            }
            "tombstone" => page["tombstones"] = json!({"gone":{"ts":3,"actor":"writer"}}),
            "author" => {
                shapes[1]["rendered"][0]["items"][0]["authorUuid"] =
                    json!(ink::uuid_string([8; 16]))
            }
            "future" => shapes[1]["rendered"][0]["items"][0]["clock"] = json!(FIRST + 44),
            "duplicate" => shapes[1]["rendered"][0]["items"][0] = pen,
            "native target" => {
                shapes[1]["kind"] = json!("arrow");
                shapes[1]["inkTargets"] = json!([{"shapeId":"shape:ink","item":pen}]);
            }
            "bad link" => {
                shapes[1]["kind"] = json!("arrow");
                shapes[1]["props"]["weftArrowLinks"] = json!([{"toId":7}]);
            }
            _ => unreachable!(),
        }
        assert!(
            appended_sheet(prior, page.to_string().as_bytes(), old, added).is_none(),
            "{case}"
        );
    }
    Ok(())
}

#[test]
fn an_altered_native_predecessor_cannot_certify_its_own_matching_proposal() -> R<()> {
    let (log, mut batch) = second_paste()?;
    let (before, after) = batch.entries.get_mut(EDITED).unwrap();
    let pen = drawing_fixture::pen(0);
    let before = before.as_mut().unwrap();
    let point = before.windows(pen.len()).position(|w| w == pen).unwrap() + 30;
    // Both submitted pages agree on this earlier coordinate. The selected
    // signed parent does not. Matching the two supplied ranges is insufficient.
    before[point] ^= 1;
    after.as_mut().unwrap()[point] ^= 1;
    ink::PEN_READS.set(0);
    log.follow_lines(&mut batch, &log.index.have)?;
    assert!(ink::PEN_READS.get() > 3_287);
    Ok(())
}

#[test]
fn wrong_declared_layer_is_signed_identically_but_cannot_release_the_overlay() -> R<()> {
    let (mut log, mut batch) = second_paste()?;
    let sheet = batch.entries.get_mut(SHEET).unwrap().1.as_mut().unwrap();
    let mut value: Value = serde_json::from_slice(sheet).unwrap();
    value["shapes"][1]["layer"] = json!({"authorUuid":null,"clock":29});
    *sheet = value.to_string().into_bytes();
    let mut control = log.clone();
    control.cache.get_mut().get_mut(EDITED).unwrap().emitted = None;
    let ctx = WriteContext::new(&[7; 32], 3, log.clock(), 3, 0);
    let accelerated = log.prepare(ctx, "edit", batch.clone())?;
    let ordinary = control.prepare(ctx, "edit", batch)?;
    let body = |p: &Package| wire::encode(&p.save.open(&log.vault, &p.objects)?.1);
    assert_eq!(body(&accelerated)?, body(&ordinary)?);
    for (reader, packet) in [(&mut log, accelerated), (&mut control, ordinary)] {
        assert!(reader.receive(&packet.save, &packet.objects)?);
        assert!(reader.read("", EDITED, |_| Err(MISSING))?.is_some());
        assert_eq!(reader.read("", SHEET, |_| Err(MISSING)), Err(UNREADABLE));
        assert!(!reader.checked_current_overlay(SHEET));
        assert_eq!(reader.pending(), [SHEET]);
    }
    Ok(())
}
