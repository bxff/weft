use super::*;

// A single conversion family, an already erased group membership, or both.
// The old pen erase keeps the ordinary append-only codec ineligible.
fn imported(legacy: bool, erased_group: bool) -> Writer {
    let flags = [0x21, 1, 0x31, 1];
    let mut w = Writer {
        data: new_page(
            &[[1; 16], [2; 16], [3; 16]],
            legacy.then_some(([0, 1, 1, 0], &flags[..])),
        )
        .unwrap(),
        ..Default::default()
    };
    if erased_group {
        Item {
            header: [0, 1, 1, 4],
            parent: ROOT,
            links: Links {
                id: (1, 14),
                left: (0, 13),
                right: END,
                deleted: 1,
            },
            value: Value::Empty,
        }
        .write(&mut w);
    }
    stroke(&mut w, (1, 15), END, 0, true);
    stroke(&mut w, (1, 16), (1, 15), 1, false);
    w
}

fn owners(page: &NativeCheckpoint, proof: &Emission) {
    let expected = binding_lines(page.page(), false).unwrap();
    let mut seen = HashSet::new();
    for run in &proof.runs {
        assert_eq!(run.first.0, run.last.0);
        assert!(run.first.1 <= run.last.1);
        for n in run.first.1..=run.last.1 {
            let id = (run.first.0, n);
            assert!(seen.insert(id));
            assert_eq!(expected[&id].1, run.parent);
        }
    }
    assert_eq!(seen.len(), expected.len());
}

#[test]
fn signed_imports_append_retire_and_undo_without_replaying_old_ink() -> Result<(), &'static str> {
    use crate::log::{Batch, Log, WriteContext};
    const KEY: &str = "11111111-1111-4111-8111-111111111111/ink";
    for (legacy, erased) in [(true, false), (false, true), (true, true)] {
        let raw = imported(legacy, erased).data;
        let mut history = vec![
            native_changes(None, &raw).unwrap(),
            append(&raw, (1, 16), 126..=126),
        ];
        let (mut page, mut proof) = joined(&[&history[0], &history[1]]);
        // Previously the conversion suppressed all ownership, and a K4
        // singleton alone suppressed the tail even with no known target.
        assert_eq!(page.view.evidence.detached.len(), usize::from(erased));
        assert!(proof.can_extend());
        owners(&page, &proof);
        let mut pages = vec![(raw, 0), (page.page().to_vec(), 0)];
        for (retire, add) in [(false, 3), (true, 0), (false, 1)] {
            let mut w = Writer {
                data: page.page().to_vec(),
                ..Default::default()
            };
            if retire {
                retire_lines(&mut w.data, HashSet::from([([2; 16], 128)])).unwrap();
            }
            let high = page.max_clock();
            for n in high + 1..=high + add {
                stroke(&mut w, (2, n), (2, n - 1), 3, false);
            }
            let edit = native_changes(Some(page.page()), &w.data).unwrap();
            let (captured, pens) = proof.capture_pens(page.page(), &w.data).unwrap();
            assert_eq!(captured, edit);
            assert_eq!(pens.retired(([2; 16], 128)), retire);
            assert!(pens.placed(([1; 16], 16)));
            assert!(!pens.placed(([1; 16], 14)));
            assert!(!pens.placed(([1; 16], 15)));
            history.push(edit);
            let all = history.iter().collect::<Vec<_>>();
            let (cold, fresh) = joined(&all);
            let reverse = history.iter().rev().collect::<Vec<_>>();
            assert_eq!(apply_borrowed(None, &reverse).unwrap(), cold);
            (page, proof) = proof.extend(page, &all).unwrap();
            assert_eq!(page, cold);
            assert_eq!(page.page(), w.data);
            assert_eq!(proof.runs, fresh.runs);
            owners(&page, &proof);
            pages.push((w.data, add as usize));
        }
        // Undo restores the content under a fresh ID, never by silently
        // removing the observed erase. The original insertion stays retired.
        let live = binding_lines(page.page(), false).unwrap();
        assert!(!live.contains_key(&([2; 16], 128)));
        assert!(live.contains_key(&([2; 16], 130)));
        let vault = crate::Vault::new(&[1; 16], &[2; 32])?;
        let mut sender = Log::new(vault.clone());
        let mut packets = Vec::new();
        let current = |log: &Log| log.read("", KEY, |_| Err("external ink"));
        for (index, (bytes, added)) in pages.into_iter().enumerate() {
            let mut batch = Batch::default();
            batch.put(KEY.into(), current(&sender)?, Some(bytes.clone()))?;
            if index == 0 {
                batch.put(
                    KEY.replace("/ink", "/overlay"),
                    None,
                    Some(br#"{"shapes":[]}"#.to_vec()),
                )?;
            }
            let seq = index as u64 + 1;
            let ctx = WriteContext::new(&[7; 32], seq, sender.clock(), seq, 0);
            crate::ink::EXTENDED_PENS.set(0);
            let packet = sender.prepare(ctx, "edit", batch)?;
            assert!(sender.receive(&packet.save, &packet.objects)?);
            assert_eq!(current(&sender)?.unwrap(), bytes);
            assert_eq!(
                crate::ink::EXTENDED_PENS.get(),
                added,
                "legacy={legacy} erased={erased}, step {index}"
            );
            packets.push(packet);
        }
        let (index, objects) = sender.checkpoint(&[7; 32], 0)?;
        let mut resumed = Log::new(vault.clone());
        resumed.resume(&index.id, &objects)?;
        let mut reverse = Log::new(vault);
        for packet in packets.iter().rev() {
            assert!(reverse.receive(&packet.save, &packet.objects)?);
            assert!(!reverse.receive(&packet.save, &packet.objects)?);
        }
        for peer in [&resumed, &reverse] {
            assert_eq!(peer.state_hash()?, sender.state_hash()?);
            assert_eq!(current(peer)?.unwrap(), page.page());
        }
    }
    Ok(())
}

#[test]
fn hidden_rival_and_unknown_membership_survive_a_new_erase() {
    let mut w = imported(true, true);
    stroke(&mut w, (3, 17), (1, 16), 2, false);
    let raw = rewrite(&w.data, |p| {
        for id in [(1, 16), (3, 17)] {
            let Value::Line(_, _, origin) = &mut p.items[&id].value else {
                unreachable!()
            };
            *origin = Some((1, 15));
        }
    });
    let seed = native_changes(None, &raw).unwrap();
    let lead = append(&raw, (3, 17), 126..=126);
    let (page, proof) = joined(&[&seed, &lead]);
    let CheckpointRules::Moves(groups) = &page.rules else {
        panic!("lost move")
    };
    let hidden = groups[0].hidden.clone();
    assert!(!hidden.is_empty());
    let detached = page.view.evidence.detached.clone();
    assert_eq!(detached.len(), 1);
    let draw = append(page.page(), (2, 126), 127..=128);
    let (page, proof) = proof.extend(page, &[&seed, &lead, &draw]).unwrap();
    let mut erased = page.page().to_vec();
    retire_lines(&mut erased, HashSet::from([([2; 16], 127)])).unwrap();
    let erase = native_changes(Some(page.page()), &erased).unwrap();
    let all = [&seed, &lead, &draw, &erase];
    let (page, proof) = proof.extend(page, &all).unwrap();
    assert_eq!(page, joined(&all).0);
    owners(&page, &proof);
    let CheckpointRules::Moves(groups) = &page.rules else {
        panic!("lost move")
    };
    assert_eq!(groups[0].hidden, hidden);
    assert_eq!(page.view.evidence.detached, detached);
    let recovered = postcard::from_bytes(&postcard::to_allocvec(&page).unwrap()).unwrap();
    assert_eq!(apply_borrowed(Some(&recovered), &all).unwrap(), page);
}

#[test]
fn identical_deleted_group_bytes_do_not_erase_a_known_target() {
    let mut fields = Fields::default();
    fields.blank(&[[1; 16], [2; 16]], None);
    fields.layer((1., 14.), (0., 13.), false);
    let mut encoded = Fields::default();
    encode_page(&fields, &mut encoded).unwrap();
    let raw = encoded.bytes;
    let erased = rewrite(&raw, |page| {
        let link = &mut page.items[&(1, 16)];
        *link = link.erase(link.header);
    });
    let original = native_changes(None, &raw).unwrap();
    let deletion = native_changes(Some(&raw), &erased).unwrap();
    let imported = native_changes(None, &erased).unwrap();
    let lead = append(&erased, END, 126..=126);
    let (unknown, accepted) = joined(&[&imported, &lead]);
    assert!(accepted.can_extend());
    let (known, proof) = joined(&[&original, &deletion, &lead]);
    assert_eq!(known.page(), unknown.page());
    assert_ne!(known.view.evidence.detached, unknown.view.evidence.detached);
    assert!(!proof.can_extend());
    let edit = append(known.page(), (2, 126), 127..=127);
    assert!(proof
        .extend(known, &[&original, &deletion, &lead, &edit])
        .is_none());
    // A later observation can supply the missing identity too.
    let (_, learned) = joined(&[&imported, &lead, &original]);
    assert!(!learned.can_extend());

    // First extend the other layer while the membership is still unknown.
    // The sparse pen from another peer must survive a restart, but only
    // the original K4 can tell us which layer to reconnect.
    let (extended, _) = accepted.extend(unknown, &[&imported, &lead, &edit]).unwrap();
    let mut tablet = Writer {
        data: raw.clone(),
        ..Default::default()
    };
    stroke(&mut tablet, (1, 18), END, 2, false);
    let drawn = rewrite(&tablet.data, |p| p.items[&(1, 18)].parent = (1, 14));
    let child = native_changes(Some(&raw), &drawn).unwrap();
    let pending = apply_borrowed(Some(&extended), &[&child]).unwrap();
    assert!(read(pending.page()).items.contains_key(&(1, 18)));
    assert_eq!(binding_lines(pending.page(), false).unwrap().len(), 2);
    let reopened = postcard::from_bytes(&postcard::to_allocvec(&pending).unwrap()).unwrap();
    let restored = apply_borrowed(Some(&reopened), &[&original]).unwrap();
    let (cold, proof) = joined(&[&imported, &lead, &edit, &child, &original]);
    assert_eq!(restored, cold);
    assert_eq!(joined(&[&original, &child, &edit, &lead, &imported]).0, cold);
    assert!(!proof.can_extend());
    owners(&cold, &proof);
    let lines = binding_lines(cold.page(), false).unwrap();
    assert_eq!(lines.len(), 3);
    assert_eq!(lines[&([1; 16], 18)].1, ([1; 16], 14));
    assert_eq!(lines[&([2; 16], 127)].1, ([0; 16], 11));
}

fn migration(bytes: &mut [u8], slot: u8, clock: u8, device: u8, legacy: u8) {
    let mut data = bytes.strip_prefix(HEADER).unwrap();
    assert_eq!(read_block(&mut data).unwrap().header[3], 9);
    let frame = read_block(&mut data).unwrap();
    assert_eq!(frame.header[3], 0);
    assert_eq!(frame.payload, [0x1f, 1, 1, 0x21, 1, 0x31, 1]);
    let end = bytes.len() - data.len();
    bytes[end - 7..end].copy_from_slice(&[0x1f, slot, clock, 0x21, device, 0x31, legacy]);
}

#[test]
fn one_conversion_can_move_slots_but_not_change_either_flag() {
    let mut raw = imported(true, false).data;
    migration(&mut raw, 1, 7, 1, 1);
    let seed = native_changes(None, &raw).unwrap();
    let lead = append(&raw, (1, 16), 126..=126);
    let expected = joined(&[&seed, &lead]).0;
    // At clock 7 the legacy bit no longer changes the conversion group.
    // All three inputs map the same migration and pen IDs through slot 2.
    for (device, legacy) in [(1, 1), (0, 1), (1, 0)] {
        let mut other = Writer {
            data: new_page(
                &[[2; 16], [1; 16], [3; 16]],
                Some(([0, 1, 1, 0], &[0x21, 1, 0x31, 1])),
            )
            .unwrap(),
            ..Default::default()
        };
        migration(&mut other.data, 2, 7, device, legacy);
        stroke(&mut other, (2, 15), END, 0, true);
        stroke(&mut other, (2, 16), (2, 15), 1, false);
        let remapped = native_changes(None, &other.data).unwrap();
        for edits in [[&seed, &lead, &remapped], [&remapped, &lead, &seed]] {
            let (page, proof) = apply_with_runs(None, &edits).unwrap();
            assert_eq!(page, expected);
            if (device, legacy) != (1, 1) {
                assert!(proof.is_none(), "mixed flags within one conversion");
                continue;
            }
            let edit = append(page.page(), (2, 126), 127..=128);
            let all = [edits[0], edits[1], edits[2], &edit];
            let (actual, advanced) = proof.unwrap().extend(page, &all).unwrap();
            assert_eq!(actual, apply_borrowed(None, &all).unwrap());
            owners(&actual, &advanced);
        }
    }
}

#[test]
fn conversion_must_be_identifiable_consistent_and_unchanged() {
    let raw = imported(true, true).data;
    let seed = native_changes(None, &raw).unwrap();
    let lead = append(&raw, (1, 16), 126..=126);
    let (page, proof) = joined(&[&seed, &lead]);
    for (slot, clock, device, legacy) in [
        (2, 1, 1, 1), // independent conversion at the same clock
        (1, 7, 1, 1), // different conversion by the same writer
        (1, 1, 0, 1), // same family with inconsistent migration flags
        (1, 1, 1, 0), // native and converted observations of one ID
        (1, 0, 0, 0), // no migration identity
    ] {
        let mut other = raw.clone();
        migration(&mut other, slot, clock, device, legacy);
        let competing = native_changes(None, &other).unwrap();
        for edits in [[&seed, &competing, &lead], [&competing, &lead, &seed]] {
            let (actual, runs) = apply_with_runs(None, &edits).unwrap();
            assert_eq!(actual, apply_borrowed(None, &edits).unwrap());
            assert!(runs.is_none(), "ambiguous migration certified");
        }
        if clock == 0 {
            let pen = append(&other, (1, 16), 126..=126);
            assert!(apply_with_runs(None, &[&competing, &pen])
                .unwrap()
                .1
                .is_none());
        }
        // Even a well-formed, otherwise exact suffix must have the
        // selected prefix on both the local capture and receive paths.
        let mut w = Writer {
            data: page.page().to_vec(),
            ..Default::default()
        };
        stroke(&mut w, (2, 127), (2, 126), 3, false);
        let mut delta = native_changes(Some(page.page()), &w.data).unwrap();
        assert!(proof.capture_pens(page.page(), &w.data).is_some());
        migration(&mut w.data, slot, clock, device, legacy);
        migration(&mut delta.records.bytes, slot, clock, device, legacy);
        assert!(proof.capture_pens(page.page(), &w.data).is_none());
        assert!(proof
            .clone()
            .extend(page.clone(), &[&seed, &lead, &delta])
            .is_none());
    }
}
