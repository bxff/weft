use super::*;

const PAGE: &str = "11111111-1111-4111-8111-111111111111";

fn restore(log: &Log, pin: &str, writer: u8) -> Package {
    let work = log.restore(pin, PAGE, |_| Err("missing")).unwrap();
    assert!(!work.is_empty());
    log.prepare(
        WriteContext::new(&[writer; 32], 1, (0, 0), u64::from(writer), 0),
        "restore",
        work,
    )
    .unwrap()
}

#[test]
fn a_tablet_rewrite_alone_needs_no_restore_but_a_later_pen_can_be_undone() {
    let source = erases(48);
    let mut log = new_log();
    let seed = save(&log, 1, None, &source);
    let pin = &seed.save.commitment;
    assert!(receive(&mut log, &seed));
    let clean = import_retired_erases(&source).unwrap();
    let stock = save(&log, 2, Some(&source), &clean);
    assert!(receive(&mut log, &stock));
    let mut log = reopen(&log);
    assert!(log
        .restore(pin, PAGE, |_| Err("missing"))
        .unwrap()
        .is_empty());
    assert!(log.matching_ink("", pin, PAGE).unwrap());
    assert!(log.matching_ink(pin, "", PAGE).unwrap());
    let edited = import_retired_erases(&pen(&source, 7, 2)).unwrap();
    let next = save(&log, 3, Some(&clean), &edited);
    assert!(receive(&mut log, &next));
    let signed = file(&log, &next.save.commitment);
    assert!(signed == file(&log, ""));
    // The signed native delta can emit a different author table order.
    // Preserve the exact selected bytes across the next restore.
    assert_eq!(native_hash(&signed), native_hash(&edited));
    assert_eq!(live_lines(&signed), live_lines(&edited));
    assert!(!log.matching_ink("", pin, PAGE).unwrap());
    let undo = restore(&log, pin, 4);
    assert!(receive(&mut log, &undo));
    let log = reopen(&log);
    assert!(log.pending().is_empty());
    assert!(file(&log, pin) == source);
    assert!(file(&log, &next.save.commitment) == signed);
    assert_eq!(live_lines(&file(&log, "")).unwrap().len(), 1);
}

#[test]
fn restored_text_binds_to_the_actual_surviving_or_recreated_stroke() {
    for (tablet_rewrote, erased) in [(true, true), (false, true), (true, false)] {
        let raw = erases(48);
        let mut log = new_log();
        let base = save(&log, 1, None, &raw);
        assert!(receive(&mut log, &base));

        let target = pen(&raw, 4, 1);
        let mut batch = Batch::default();
        batch
            .put(INK.into(), Some(raw), Some(target.clone()))
            .unwrap();
        batch
            .put(OVERLAY.into(), None, Some(label(4, 90, 11)))
            .unwrap();
        let edit = log
            .prepare(WriteContext::new(&[2; 32], 1, (0, 0), 2, 0), "edit", batch)
            .unwrap();
        assert!(receive(&mut log, &edit));
        let pin = &edit.save.commitment;
        let old_hash = log.file_hash(pin, INK).unwrap();
        let overlay = |l: &Log, at: &str| l.read(at, OVERLAY, |_| Err("missing")).unwrap();
        let prior = overlay(&log, pin).unwrap();

        let changed = if erased {
            erase_tail(&target)
        } else {
            target.clone()
        };
        let mut later = pen(&changed, 7, 2);
        if tablet_rewrote {
            later = import_retired_erases(&later).unwrap();
        }
        let mut batch = Batch::default();
        batch
            .put(INK.into(), Some(target.clone()), Some(later))
            .unwrap();
        if erased {
            batch
                .resolve(OVERLAY.into(), Some(prior.clone()), None)
                .unwrap();
        }
        let next = log
            .prepare(WriteContext::new(&[3; 32], 1, (0, 0), 3, 0), "edit", batch)
            .unwrap();
        assert!(receive(&mut log, &next));
        assert!(log.pending().is_empty());

        let mut live = reopen(&log);
        let work = restore(&live, pin, 4);
        assert!(receive(&mut live, &work));
        let mut verified = reopen(&live);
        assert!(verified.pending().is_empty());
        assert!(file(&verified, pin) == target);
        assert_eq!(verified.file_hash(pin, INK).unwrap(), old_hash);
        assert_eq!(overlay(&verified, pin), Some(prior));

        let bytes = file(&verified, "");
        let lines = live_lines(&bytes).unwrap();
        assert_eq!(lines.len(), 2);
        let current = overlay(&verified, "").unwrap();
        let doc: serde_json::Value = serde_json::from_slice(&current).unwrap();
        let shape = &doc["shapes"][0];
        assert_eq!(shape["props"]["text"], "I");
        assert_eq!(shape["state"], "live");
        let item = &shape["rendered"][0]["items"][0];
        assert!(
            lines
                .keys()
                .any(|(who, clock)| item["authorUuid"] == uuid_string(*who)
                    && item["clock"] == *clock)
        );
        assert!(verified.already_restored("", pin, PAGE).unwrap());
        assert!(verified
            .restore(pin, PAGE, |_| Err("missing"))
            .unwrap()
            .is_empty());

        let mut w = Writer {
            data: bytes.clone(),
            ..Default::default()
        };
        stroke(&mut w, (1, 151), END, 2, false);
        let next = save(&verified, 9, Some(&bytes), &w.data);
        assert!(receive(&mut verified, &next));
        assert!(reopen(&verified).pending().is_empty());
    }
}

#[test]
fn held_replacements_never_gain_permission_to_restore() {
    let original = erases(48);
    let mut unknown = original.clone();
    unknown.extend([0, 0, 0, 0, 0, 0, 1, 97]);
    // Even a well-formed shorter chain cannot explain the missing row.
    for other in [erases(47), unknown, column(true)] {
        let mut log = new_log();
        let seed = save(&log, 1, None, &original);
        assert!(receive(&mut log, &seed));
        let replaced = save(&log, 2, Some(&original), &other);
        assert!(receive(&mut log, &replaced));
        assert_eq!(log.pending(), [INK]);
        let log = reopen(&log);
        assert!(!log.matching_ink("", &seed.save.commitment, PAGE).unwrap());
        assert!(log
            .restore(&seed.save.commitment, PAGE, |_| Err("missing"))
            .is_err());
        assert!(file(&log, &seed.save.commitment) == original);
        assert!(file(&log, &replaced.save.commitment) == other);
    }
}

#[test]
fn concurrent_restores_of_the_same_erased_pen_recreate_one_stroke() {
    let source = pen(&erases(48), 4, 1);
    let erased = import_retired_erases(&erase_tail(&source)).unwrap();
    let mut log = new_log();
    let seed = save(&log, 1, None, &source);
    assert!(receive(&mut log, &seed));
    let latest = save(&log, 2, Some(&source), &erased);
    assert!(receive(&mut log, &latest));
    let pin = &seed.save.commitment;
    let a = restore(&log, pin, 3);
    let b = restore(&log, pin, 4);
    let mut seen = None;
    for order in [[&a, &b], [&b, &a]] {
        let mut copy = reopen(&log);
        for packet in order {
            assert!(receive(&mut copy, packet));
        }
        let page = reopen(&copy);
        assert!(page.pending().is_empty());
        assert!(file(&page, pin) == source);
        let now = file(&page, "");
        assert_eq!(live_lines(&now).unwrap().len(), 2);
        assert_eq!(seen.get_or_insert_with(|| now.clone()), &now);
    }
}

#[test]
fn an_ordinary_looking_held_return_cannot_be_the_basis_of_a_retained_restore() {
    let original = pen(&erases(48), 4, 1);
    let omitted = import_retired_erases(&erases(48)).unwrap();
    let mut log = new_log();
    let seed = save(&log, 1, None, &original);
    assert!(receive(&mut log, &seed));
    let held = save(&log, 2, Some(&original), &omitted);
    assert!(receive(&mut log, &held));
    let log = reopen(&log);
    assert_eq!(log.pending(), [INK]);
    assert!(log
        .restore(&seed.save.commitment, PAGE, |_| Err("missing"))
        .is_err());
    assert!(file(&log, &seed.save.commitment) == original);
    assert!(file(&log, &held.save.commitment) == omitted);
}
