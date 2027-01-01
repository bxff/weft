use super::*;

// Locate a frame by its actual native parent, author and clock, including
// when the editor appends at EOF instead of the end of the root layer.
fn frame(bytes: &[u8], id: u64) -> std::ops::Range<usize> {
    let mut key = vec![0x1f, 0, 11, 0x2f, 1];
    write_var(&mut key, id);
    let mut body = &bytes[HEADER.len()..];
    loop {
        let start = bytes.len() - body.len();
        let record = read_block(&mut body).unwrap();
        if record.header[3] == 5 && record.payload.starts_with(&key) {
            return start..bytes.len() - body.len();
        }
    }
}

#[test]
fn a_recent_erase_proves_the_entire_tomb_and_preserves_both_neighbors() -> R<()> {
    let (mut log, _) = second_paste()?;
    paste(&mut log, 1)?;
    let batch = next_edit(&log, 2)?;
    let (before, after) = &batch.entries[EDITED];
    let before = before.as_deref().unwrap();
    let mut after = after.clone().unwrap();
    let id = FIRST + 25;
    ink::retire_lines(&mut after, [(AUTHOR, id)].into()).unwrap();
    let cache = log.cache.borrow();
    let proof = cache[EDITED].emitted.as_ref().unwrap();
    let capture = |bytes: &[u8]| proof.capture_pens(before, bytes);
    let (signed, pens) = capture(&after).unwrap();
    assert_eq!(Some(signed), ink::native_changes(Some(before), &after));
    assert!(pens.retired((AUTHOR, id)) && !pens.kept((AUTHOR, id)));
    assert!(pens.kept((AUTHOR, id - 1)) && pens.kept((AUTHOR, id + 1)));
    assert!(!pens.retired(([8; 16], id)));
    let tomb = frame(&after, id);
    let neighbor = frame(&after, id + 1);
    let new = frame(&after, FIRST + 44);
    // The rejected proposals each include an otherwise valid new drawing.
    for (what, offset) in [
        ("old author", tomb.start + 12),
        ("parent", tomb.start + 10),
        ("left clock", tomb.end - 9),
        ("right clock", tomb.end - 6),
        ("compact erase", tomb.end - 4),
        ("old sample", neighbor.end - 12),
        ("new clock", new.start + 13),
        ("following layer", new.start - 1),
    ] {
        let mut changed = after.clone();
        changed[offset] ^= if what == "compact erase" { 3 } else { 1 };
        assert!(capture(&changed).is_none(), "{what}");
    }
    let mut missing = after.clone();
    missing.drain(tomb.clone());
    assert!(capture(&missing).is_none());
    let mut repeated = after.clone();
    repeated.splice(tomb.end..tomb.end, after[tomb].iter().copied());
    assert!(capture(&repeated).is_none());
    let mut old = after.clone();
    ink::retire_lines(&mut old, [(AUTHOR, FIRST)].into()).unwrap();
    assert!(capture(&old).is_none(), "erase outside the verified suffix");

    // A correctly framed move successor cites a hidden origin. It is not
    // an ordinary insertion even when the old pen has just been erased.
    let mut moved = after.clone();
    let mut link = vec![0x7f, 1];
    write_var(&mut link, id);
    let tag = [0x54, 0, 0, 0, 0, 0x6c];
    let inner_size = moved[new.clone()]
        .windows(tag.len())
        .position(|w| w == tag)
        .unwrap()
        + new.start
        + tag.len();
    for offset in [new.start, inner_size] {
        let field = &mut moved[offset..offset + 4];
        let size = u32::from_le_bytes(field[..].try_into().unwrap());
        field.copy_from_slice(&(size + link.len() as u32).to_le_bytes());
    }
    moved.splice(new.end..new.end, link);
    assert!(ink::native_changes(Some(before), &moved).is_some());
    assert!(capture(&moved).is_none());
    Ok(())
}

#[test]
fn replacing_a_label_cannot_borrow_an_earlier_incarnation_or_a_surviving_pen() -> R<()> {
    let (mut log, _) = second_paste()?;
    paste(&mut log, 1)?;
    let mut batch = next_edit(&log, 2)?;
    let (before, after) = batch.entries.get_mut(EDITED).unwrap();
    let before = before.as_deref().unwrap();
    let after = after.as_mut().unwrap();
    let mut partial = after.clone();
    let retire = |end| (FIRST + 22..end).map(|c| (AUTHOR, c)).collect();
    ink::retire_lines(&mut partial, retire(FIRST + 43)).unwrap();
    ink::retire_lines(after, retire(FIRST + 44)).unwrap();
    let cache = log.cache.borrow();
    let proof = cache[EDITED].emitted.as_ref().unwrap();
    let (_, pens) = proof.capture_pens(before, after).unwrap();
    let (_, incomplete) = proof.capture_pens(before, &partial).unwrap();
    let (prior, edited) = batch.entries.get(SHEET).unwrap();
    let prior = prior.as_deref().unwrap();
    let mut sheet: Value = serde_json::from_slice(edited.as_deref().unwrap()).unwrap();
    let old = sheet["shapes"].as_array_mut().unwrap().remove(1);
    sheet["shapes"][1]["shapeId"] = old["shapeId"].clone();
    assert!(pen_sheet(prior, sheet.to_string().as_bytes(), &pens).is_some());
    assert!(pen_sheet(prior, sheet.to_string().as_bytes(), &incomplete).is_none());
    for case in [
        "same version",
        "erased",
        "author",
        "survivor",
        "changed lifetime",
        "placement",
    ] {
        let mut changed = sheet.clone();
        let new = &mut changed["shapes"][1];
        let item = &mut new["rendered"][0]["items"][0];
        match case {
            "same version" => new["version"] = old["version"].clone(),
            "erased" => item["clock"] = json!(FIRST + 22),
            "author" => item["authorUuid"] = json!(ink::uuid_string([8; 16])),
            "survivor" => {
                changed["shapes"].as_array_mut().unwrap().remove(0);
            }
            "changed lifetime" => {
                changed["tombstones"] = json!({"shape:paste-1":{"actor":"writer","ts":4}})
            }
            "placement" => {
                new["kind"] = json!("arrow");
                new["inkTargets"] = json!([{"shapeId":"shape:ink",
                    "item":{"authorUuid":ink::uuid_string(AUTHOR),"clock":FIRST + 22}}]);
            }
            _ => unreachable!(),
        }
        assert!(
            pen_sheet(prior, changed.to_string().as_bytes(), &pens).is_none(),
            "{case}"
        );
    }
    drop(cache);

    // Once committed, those 22 clocks lie between two live runs. They
    // cannot certify an unchanged claim in either proposed sheet.
    batch.entries.get_mut(SHEET).unwrap().1 = Some(sheet.to_string().into_bytes());
    let row = log.prepare(
        WriteContext::new(&[7; 32], 4, log.clock(), 4, 0),
        "edit",
        batch,
    )?;
    assert!(log.receive(&row.save, &row.objects)?);
    let next = next_edit(&log, 3)?;
    let cache = log.cache.borrow();
    let (before, after) = &next.entries[EDITED];
    let (_, pens) = cache[EDITED]
        .emitted
        .as_ref()
        .unwrap()
        .capture_pens(before.as_deref().unwrap(), after.as_deref().unwrap())
        .unwrap();
    assert!(pens.kept((AUTHOR, FIRST + 21)) && pens.kept((AUTHOR, FIRST + 44)));
    for id in FIRST + 22..FIRST + 44 {
        assert!(
            !pens.kept((AUTHOR, id)) && !pens.added((AUTHOR, id)) && !pens.retired((AUTHOR, id))
        );
    }
    let (prior, edited) = &next.entries[SHEET];
    let mut old: Value = serde_json::from_slice(prior.as_deref().unwrap()).unwrap();
    let mut new: Value = serde_json::from_slice(edited.as_deref().unwrap()).unwrap();
    old["shapes"][0]["rendered"][0]["items"][0]["clock"] = json!(FIRST + 22);
    new["shapes"][0] = old["shapes"][0].clone();
    assert!(pen_sheet(
        old.to_string().as_bytes(),
        new.to_string().as_bytes(),
        &pens
    )
    .is_none());
    Ok(())
}
