use super::*;
use crate::Journal;

#[test]
fn a_placement_cannot_outlive_a_concurrent_erase_or_move() -> std::io::Result<()> {
    let (mut writer, seed, ink, label) = setup("a");
    let current = page(&ink, &[], &[(18, None)]);
    let add = concurrent(&writer, 2, 20, &ink, Some(&current), &label, None);
    accept(&mut writer, &add);
    let mut sheet = suffix_claim(&label, "shape:arrow", 15);
    let row = &mut sheet["shapes"][1];
    row["kind"] = "arrow".into();
    row["props"] = json!({"weftArrowLinks":[{"toId":"shape:loose"}]});
    row["inkTargets"] = json!([{"shapeId":"shape:loose","item":{"authorUuid":AUTHOR,"clock":16}}]);
    let bind = concurrent(&writer, 3, 30, &current, None, &label, Some(&sheet));
    for moved in [false, true] {
        // The other writer never observed the arrow. Its ink-only edit
        // invalidates the target without changing any owned pen or link.
        let successors = [(19, Some(16))];
        let after = page(&current, &[16], if moved { &successors } else { &[] });
        let remove = concurrent(&writer, 4, 40, &current, Some(&after), &label, None);
        let dir = tempfile::tempdir()?;
        let open = || Journal::open(dir.path(), Vault::new(&[6; 16], &[2; 32]).unwrap());
        let mut j = open()?;
        for p in [&seed, &add, &bind] {
            j.receive(&p.save, &p.objects)?;
        }
        assert!(j.pending_keys().is_empty());
        assert!(j.log().checked_current_overlay(OVERLAY));
        let prior = read(j.log(), OVERLAY);
        j.receive(&remove.save, &remove.objects)?;
        let check = |j: &Journal| -> std::io::Result<()> {
            let native = read(j.log(), INK);
            let live = ink::live_placements(&native).unwrap();
            assert!(!live.contains(&([0x11; 16], 16)));
            assert_eq!(live.contains(&([0x11; 16], 19)), moved);
            assert_eq!(read(j.log(), OVERLAY), prior);
            let ordinary = crate::overlay::reconcile_overlay(&native, &native, &prior);
            assert_ne!(ordinary.as_deref(), Some(prior.as_slice()));
            assert!(!j.log().checked_current_overlay(OVERLAY));
            assert!(j.pending_keys().contains(INK));
            j.check_page(&bind.save.commitment, AUTHOR)?;
            assert!(j.check_page("", AUTHOR).is_err());
            assert!(!j.log().checked_current_overlay(OVERLAY));
            Ok(())
        };
        check(&j)?;
        drop(j);
        check(&open()?)?;
    }
    Ok(())
}

#[test]
fn anchored_mako_target_matches_full_reconciliation_without_rereading_ink() -> std::io::Result<()> {
    let mut writer = log();
    let mut batch = Batch::default();
    let original = include_bytes!("../../../../../../fixtures/mako-p1.rm");
    put(&mut batch, INK, None, original);
    let seed = save(&writer, 1, 10, batch);
    accept(&mut writer, &seed);
    let before = read(&writer, INK);
    let live = ink::live_placements(&before).unwrap();
    let &removed = live.iter().find(|id| id.1 == 19_511).unwrap();
    let mut after = before.clone();
    ink::retire_lines(&mut after, [removed].into()).unwrap();
    // In the mixed trace the bound endpoint is a live original pen in a
    // text-anchored group. It does not belong to the arrow's rendered parts.
    let item = |clock: u64| json!({"authorUuid":ink::uuid_string(removed.0),"clock":clock});
    let mut sheet = drawing("x", &[14], 20);
    let arrow = &mut sheet["shapes"][0];
    arrow["kind"] = "arrow".into();
    arrow["props"] = json!({"weftArrowLinks":[{"toId":"shape:loose"}]});
    arrow["rendered"][0]["items"][0] = item(19_512);
    arrow["inkTargets"] = json!([{"shapeId":"shape:loose","item":item(19_585)}]);
    let mut batch = Batch::default();
    put(&mut batch, INK, Some(&before), &after);
    put(&mut batch, OVERLAY, None, sheet.to_string().as_bytes());
    let packet = save(&writer, 2, 20, batch);
    let dir = tempfile::tempdir()?;
    let mut j = Journal::open(dir.path(), Vault::new(&[6; 16], &[2; 32]).unwrap())?;
    for p in [&seed, &packet] {
        j.receive(&p.save, &p.objects)?;
    }
    let native = read(j.log(), INK);
    ink::PEN_READS.set(0);
    let shown = read(j.log(), OVERLAY);
    assert!(j.log().checked_current_overlay(OVERLAY));
    j.check_page("", AUTHOR)?;
    assert_eq!(ink::PEN_READS.get(), 0);
    assert_eq!(
        crate::overlay::reconcile_overlay(&native, &native, &shown).as_deref(),
        Some(shown.as_slice())
    );

    // Evict only the native witness. The same overlay remains legal, but
    // its older validation cannot stand in for a fresh target membership.
    {
        let mut cache = j.log().cache.borrow_mut();
        assert!(Arc::make_mut(cache.get_mut(INK).unwrap()).emitted.take().is_some());
        cache.remove(OVERLAY);
    }
    ink::LINE_PROJECTIONS.set(0);
    j.check_page("", AUTHOR)?;
    assert_eq!(ink::LINE_PROJECTIONS.get(), 1);
    assert!(!j.log().checked_current_overlay(OVERLAY));
    assert_eq!(read(j.log(), OVERLAY), shown);
    Ok(())
}
