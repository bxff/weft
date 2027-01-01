use super::*;

// The mixed browser trace deletes a two-pen shape and undoes the deletion
// with the same browser ID, a retained tombstone and two fresh native IDs.
#[test]
fn undo_reads_no_more_mako_pens_than_an_unrelated_two_pen_insertion() -> R<()> {
    let mut log = Log::new(Vault::new(&[1; 16], &[2; 32])?);
    let seed = save(&mut log, &[(EDITED, MAKO)])?;
    let label = paste(&mut log, 0)?;
    let (page, _) = proposal(&log, EDITED, 1)?;
    let sheet = |book: &Log| -> R<Value> {
        Ok(serde_json::from_slice(&book.read("", SHEET, |_| Err(MISSING))?.unwrap()).unwrap())
    };
    let copy = |clock: u64, ts: u64| {
        let items: Vec<_> = (clock..clock + 2)
            .map(|id| json!({"authorUuid":ink::uuid_string(AUTHOR),"clock":id}))
            .collect();
        json!({"shapeId":"shape:copy","kind":"geo","props":{"geo":"rectangle"},
            "x":1,"y":2,"rotation":0,"state":"live","renderRevision":"box",
            "version":{"actor":"writer","ts":ts},
            "rendered":[{"partKey":"box","contentHash":"h","items":items}]})
    };
    // Leave the label and the intervening free ink untouched.
    let mut shown = sheet(&log)?;
    shown["shapes"]
        .as_array_mut()
        .unwrap()
        .push(copy(FIRST + 42, 2));
    let drawn = save(
        &mut log,
        &[(EDITED, &page), (SHEET, shown.to_string().as_bytes())],
    )?;
    let mut erased = log.read("", EDITED, |_| Err(MISSING))?.unwrap();
    ink::retire_lines(
        &mut erased,
        [(AUTHOR, FIRST + 42), (AUTHOR, FIRST + 43)].into(),
    )
    .unwrap();
    shown["shapes"].as_array_mut().unwrap().pop();
    shown["tombstones"] = json!({"shape:copy":{"actor":"writer","ts":3}});
    let removed = save(
        &mut log,
        &[(EDITED, &erased), (SHEET, shown.to_string().as_bytes())],
    )?;

    let mut undo = next_edit(&log, 2)?;
    let (before, after) = undo.entries.get_mut(EDITED).unwrap();
    let page = after.as_mut().unwrap();
    let mut rest = page.strip_prefix(before.as_deref().unwrap()).unwrap();
    for _ in 0..2 {
        read_block(&mut rest).unwrap();
    }
    page.truncate(page.len() - rest.len());
    let mut next = sheet(&log)?;
    next["shapes"]
        .as_array_mut()
        .unwrap()
        .push(copy(FIRST + 44, 4));
    undo.entries.get_mut(SHEET).unwrap().1 = Some(next.to_string().into_bytes());
    let mut insert = undo.clone();
    next["shapes"].as_array_mut().unwrap().last_mut().unwrap()["shapeId"] = json!("shape:new");
    insert.entries.get_mut(SHEET).unwrap().1 = Some(next.to_string().into_bytes());
    let mut unproven = undo.clone();
    // Valid JSON with identical records but different bytes must use the
    // historical path. Compare decrypted signed contents, not ciphertext.
    unproven
        .entries
        .get_mut(SHEET)
        .unwrap()
        .0
        .as_mut()
        .unwrap()
        .push(b' ');
    let prepare = |batch| -> R<_> {
        ink::PEN_READS.set(0);
        let ctx = WriteContext::new(&[7; 32], 5, log.clock(), 5, 0);
        let packet = log.prepare(ctx, "edit", batch)?;
        Ok((packet, ink::PEN_READS.get()))
    };
    let (_, reference) = prepare(insert)?;
    let (restored, reads) = prepare(undo)?;
    let (ordinary, historical) = prepare(unproven)?;
    let body = |p: &Package| wire::encode(&p.save.open(&log.vault, &p.objects)?.1);
    assert_eq!(body(&restored)?, body(&ordinary)?);
    assert_eq!(reads, reference, "Undo re-read the prior signed page");
    assert!(historical >= reads + 3_287);

    let mut cold = Log::new(log.vault.clone());
    for p in [&restored, &removed, &drawn, &label, &seed] {
        assert!(cold.receive(&p.save, &p.objects)?);
    }
    assert!(cold.pending().is_empty());
    assert!(matches!(cold.view(EDITED, None)?, delta::Cached::Page(cp) if cp == full(&cold)));
    let restored = sheet(&cold)?;
    assert_eq!(restored["shapes"].as_array().unwrap().len(), 2);
    assert!(restored["shapes"]
        .as_array()
        .unwrap()
        .contains(&copy(FIRST + 44, 4)));
    assert_eq!(restored["tombstones"], shown["tombstones"]);
    Ok(())
}
