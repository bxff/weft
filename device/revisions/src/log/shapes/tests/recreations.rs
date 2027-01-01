use super::*;

// An older signed writer erased only the native pen. The current sheet
// has a derived deletion but the signed predecessor is still a live label.
fn witnessed() -> (Log, Package, Package, Vec<u8>, Vec<u8>) {
    let (mut writer, seed, old, _) = setup("a");
    let erased = page(&old, &[14], &[]);
    let mut native = Batch::default();
    let delta = ink::native_changes(Some(&old), &erased).unwrap();
    native
        .captured_ink
        .insert(INK.into(), Change::Native(delta));
    let erase = save(&writer, 2, 20, native);
    accept(&mut writer, &erase);
    let before = read(&writer, OVERLAY);
    let prior: Value = serde_json::from_slice(&before).unwrap();
    assert_eq!(prior["shapes"], json!([]));
    assert!(prior["tombstones"]["shape:label"].is_object());
    let mut next = drawing("b", &[15], 30);
    next["tombstones"] = prior["tombstones"].clone();
    (writer, seed, erase, before, next.to_string().into_bytes())
}

#[test]
fn exact_prior_reuses_display_but_binds_the_actual_signed_predecessor() -> R<()> {
    let (writer, seed, erase, before, after) = witnessed();
    let prepare = |prior: &[u8]| {
        let mut edit = Batch::default();
        put(&mut edit, OVERLAY, Some(prior), &after);
        ink::PEN_READS.set(0);
        let packet = save(&writer, 3, 30, edit);
        (packet, ink::PEN_READS.get())
    };
    let (bound, reads) = prepare(&before);
    assert_eq!(reads, 0);
    let mut reencoded = before.clone();
    reencoded.push(b' ');
    let (ordinary, scans) = prepare(&reencoded);
    assert!(scans > 0);
    let body = |p: &Package| p.save.open(&writer.vault, &p.objects).map(|v| v.1);
    let signed = body(&bound)?;
    assert_eq!(wire::encode(&signed)?, wire::encode(&body(&ordinary)?)?);
    let Change::Shapes(update) = &signed.edits[OVERLAY] else {
        panic!("missing signed redraw");
    };
    let (old, new) = &update.edits["shape:label"];
    assert!(old.shape.is_some() && old.deleted.is_none());
    assert!(new.shape.is_some() && new.deleted.is_some());
    assert_eq!(
        converges(&seed, &[&erase, &bound], &[15, 16]),
        serde_json::from_slice::<Value>(&after).unwrap()
    );
    Ok(())
}

#[test]
fn a_current_display_cannot_rebind_a_historical_or_incomplete_selection() -> R<()> {
    let (mut writer, seed, _, before, after) = witnessed();
    let bind = |book: &Log, observed: &[Have], rebound: bool| -> R<()> {
        let mut edit = Update::capture(Some(&before), &after, false)?;
        ink::PEN_READS.set(0);
        edit.bind_recreations(book, OVERLAY, observed, Some(&before))?;
        assert!(ink::PEN_READS.get() > 0, "used an ineligible cached sheet");
        assert_eq!(edit.edits["shape:label"].0.shape.is_some(), rebound);
        Ok(())
    };
    // At this pin the tablet had not yet erased the label. Substituting
    // today's identical caller-supplied prior would rewrite the signed row.
    let prior = writer.selection(&seed.save.commitment)?;
    bind(&writer, &prior, false)?;
    assert_eq!(read(&writer, OVERLAY), before);

    // A delayed unrelated save leaves the sheet warm but the frontier incomplete.
    let mut peer = writer.clone();
    let mut fields = Batch::default();
    let title = br#"{"visibleName":"One"}"#;
    put(&mut fields, "metadata", None, title);
    let first = save(&peer, 4, 40, fields);
    accept(&mut peer, &first);
    let mut next = Batch::default();
    put(
        &mut next,
        "metadata",
        Some(title),
        br#"{"visibleName":"Two"}"#,
    );
    let second = save(&peer, 5, 50, next);
    accept(&mut writer, &second);
    assert!(!writer.waiting.is_empty());
    assert_eq!(read(&writer, OVERLAY), before);
    bind(&writer, &writer.index.have, true)?;
    accept(&mut writer, &first);
    assert!(writer.waiting.is_empty());

    // A signed named draft is a different selection even at the current head.
    let mut draft = Batch::default();
    draft.import(&"1".repeat(64), [7; 32], [3; 32])?;
    draft.named_draft = Some("legacy".into());
    put(&mut draft, OVERLAY, Some(&before), &after);
    let archive = writer.prepare(
        WriteContext::new(&[6; 32], 1, (0, 0), 60, 0),
        "import",
        draft,
    )?;
    accept(&mut writer, &archive);
    assert!(!writer.archived.is_empty());
    assert_eq!(read(&writer, OVERLAY), before);
    bind(&writer, &writer.index.have, true)?;
    Ok(())
}
