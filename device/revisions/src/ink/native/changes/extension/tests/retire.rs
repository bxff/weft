use super::*;

fn change(page: &NativeCheckpoint, remove: &[u64], add: u64) -> NativeChange {
    let mut w = Writer {
        data: page.page().to_vec(),
        ..Default::default()
    };
    if !remove.is_empty() {
        retire_lines(&mut w.data, remove.iter().map(|&n| ([2; 16], n)).collect()).unwrap();
    }
    for n in page.max_clock() + 1..=page.max_clock() + add {
        stroke(&mut w, (2, n), (2, n - 1), 3, false);
    }
    native_changes(Some(page.page()), &w.data).unwrap()
}

#[test]
fn recent_erases_require_the_exact_insertion_and_do_not_refund_clocks_or_records() {
    let raw = blank(&[[1; 16], [2; 16]]).data;
    let seed = native_changes(None, &raw).unwrap();
    let lead = append(&raw, END, 125..=126);
    let (page, proof) = joined(&[&seed, &lead]);
    let draw = change(&page, &[], 5);
    let (page, proof) = proof.extend(page, &[&seed, &lead, &draw]).unwrap();
    let attempt = |e: &NativeChange| {
        proof
            .clone()
            .extend(page.clone(), &[&seed, &lead, &draw, e])
    };
    let erase = change(&page, &[127], 0);
    let (after, remaining) = attempt(&erase).unwrap();
    assert_eq!(after.max_clock(), 131);
    assert_eq!(
        remaining.tail.as_ref().unwrap().remaining,
        proof.tail.as_ref().unwrap().remaining
    );
    assert!(remaining
        .extend(after.clone(), &[&seed, &lead, &draw, &erase, &erase])
        .is_none());
    assert_eq!(
        native_apply(Some(&after), std::slice::from_ref(&erase)).unwrap(),
        after
    );

    // An older singleton needs the original row and parent order. After
    // revisiting that layer, a new stroke must still extend the live run.
    let old = change(&page, &[126], 0);
    let (revised, earlier) = attempt(&old).expect("exact older erase");
    let mut all = vec![&seed, &lead, &draw, &old];
    let (expected, emission) = joined(&all);
    assert_eq!(revised, expected);
    assert_eq!(earlier.runs, emission.runs);
    let next = change(&revised, &[], 2);
    all.push(&next);
    let (result, ranges) = earlier.extend(revised, &all).unwrap();
    let (expected, emission) = joined(&all);
    assert_eq!(result, expected);
    assert_eq!(ranges.runs, emission.runs);

    // Only complete composition may infer the interior of a compact erase.
    let mut compact = erase.clone();
    compact.records.bytes = rewrite(&compact.records.bytes, |p| {
        p.items[&(2, 127)].links.deleted = 2;
    });
    let pair = change(&page, &[127, 128], 0);
    assert!(attempt(&compact).is_none());
    let full = apply_borrowed(None, &[&seed, &lead, &draw, &compact]).unwrap();
    assert_eq!(full, attempt(&pair).unwrap().0);
    for case in [
        "parent",
        "left",
        "right",
        "slot",
        "future",
        "header",
        "duplicate",
        "truncated",
        "gap",
    ] {
        let mut edit = erase.clone();
        let raw = &mut edit.records.bytes;
        match case {
            "duplicate" => raw.extend_from_within(proof.tail.as_ref().unwrap().prefix..),
            "truncated" => {
                raw.pop();
            }
            "gap" => {
                edit = change(&page, &[127], 1);
                edit.records.bytes = rewrite(&edit.records.bytes, |p| {
                    p.items[&(2, 132)].links.left = (2, 130);
                });
            }
            _ => {
                *raw = rewrite(raw, |p| {
                    let tomb = &mut p.items[&(2, 127)];
                    match case {
                        "parent" => tomb.parent = ROOT,
                        "left" => tomb.links.left = (2, 125),
                        "right" => tomb.links.right = (2, 126),
                        "slot" => tomb.links.id.0 = 1,
                        "future" => tomb.links.id.1 = 132,
                        "header" => tomb.header[1] = 1,
                        _ => unreachable!(),
                    }
                })
            }
        }
        assert!(attempt(&edit).is_none(), "accepted {case}");
    }
}

#[test]
fn recent_retirement_keeps_hidden_and_retired_moves_and_sorts_plain_slots() {
    let mut w = blank(&[[1; 16], [2; 16], [3; 16]]);
    let mut left = END;
    for id in [(1, 14), (1, 15), (3, 16), (3, 17), (3, 18)] {
        stroke(&mut w, id, left, 2, id == (1, 14));
        left = id;
    }
    let raw = rewrite(&w.data, |p| {
        for id in [(1, 15), (3, 16), (3, 17)] {
            let Value::Line(_, _, origin) = &mut p.items[&id].value else {
                unreachable!()
            };
            *origin = Some((1, 14));
        }
    });
    let mut prior = raw.clone();
    retire_lines(&mut prior, [([3; 16], 16), ([3; 16], 18)].into()).unwrap();
    let seed = native_changes(None, &raw).unwrap();
    let erased = native_changes(Some(&raw), &prior).unwrap();
    let lead = append(&prior, (3, 18), 126..=126);
    let (page, proof) = joined(&[&seed, &erased, &lead]);
    let draw = change(&page, &[], 5);
    let (page, proof) = proof.extend(page, &[&seed, &erased, &lead, &draw]).unwrap();
    let CheckpointRules::Moves(old) = &page.rules else {
        panic!("missing prior moves")
    };
    let mut expected = old[0].clone();
    assert!(!expected.hidden.is_empty());
    assert_eq!(expected.retired.len(), 1);
    assert_eq!(expected.plain, Some(vec![(3, 18)]));
    let edit = change(&page, &[127, 131], 2);
    let all = [&seed, &erased, &lead, &draw, &edit];
    let (actual, proof) = proof.extend(page, &all).unwrap();
    let (full, emitted) = joined(&all);
    assert_eq!(actual, full);
    assert_eq!(proof.runs, emitted.runs);
    expected.plain = Some(vec![(2, 127), (2, 131), (3, 18)]);
    assert_eq!(actual.rules, CheckpointRules::Moves(vec![expected]));
    let bytes = postcard::to_allocvec(&actual).unwrap();
    let reopened = postcard::from_bytes(&bytes).unwrap();
    assert_eq!(apply_borrowed(Some(&reopened), &all).unwrap(), full);
}

#[test]
fn mixed_recent_erases_match_signed_reopen_and_reverse_delivery() -> Result<(), &'static str> {
    use crate::log::{Batch, Log, Package, WriteContext};
    const KEY: &str = "11111111-1111-4111-8111-111111111111/ink";
    let vault = crate::Vault::new(&[1; 16], &[2; 32])?;
    let mut sender = Log::new(vault.clone());
    let mut packets = Vec::<Package>::new();
    let current = |log: &Log| log.read("", KEY, |_| Err("unexpected external object"));
    let mut send = |after: &[u8]| -> Result<(), &'static str> {
        let seq = packets.len() as u64 + 1;
        let mut batch = Batch::default();
        batch.put(KEY.into(), current(&sender)?, Some(after.to_vec()))?;
        if seq == 1 {
            batch.put(
                KEY.replace("/ink", "/overlay"),
                None,
                Some(br#"{"shapes":[]}"#.to_vec()),
            )?;
        }
        let ctx = WriteContext::new(&[7; 32], seq, sender.clock(), seq, 0);
        let packet = sender.prepare(ctx, "edit", batch)?;
        assert!(sender.receive(&packet.save, &packet.objects)?);
        assert_eq!(current(&sender)?.as_deref(), Some(after));
        packets.push(packet);
        Ok(())
    };
    // An existing tombstone keeps this path out of the append-only codec.
    let mut w = blank(&[[1; 16], [2; 16]]);
    stroke(&mut w, (1, 14), END, 1, true);
    let mut history = vec![
        native_changes(None, &w.data).unwrap(),
        append(&w.data, (1, 14), 126..=126),
    ];
    let (mut page, mut proof) = joined(&history.iter().collect::<Vec<_>>());
    send(&w.data)?;
    send(page.page())?;
    let mut live = Vec::new();
    let mut state = 971u32;
    let mut next = || {
        state = state.wrapping_mul(1664525).wrapping_add(1013904223);
        (state >> 16) as usize
    };
    for step in 0..24 {
        let mut remove = Vec::new();
        for _ in 0..(next() % 4).min(live.len()) {
            remove.push(live.swap_remove(next() % live.len()));
        }
        let add = (next() % 4).max(usize::from(remove.is_empty())) as u64;
        live.extend(page.max_clock() + 1..=page.max_clock() + add);
        let edit = change(&page, &remove, add);
        let merged = native_apply(Some(&page), std::slice::from_ref(&edit)).unwrap();
        history.push(edit);
        let selected = history.iter().collect::<Vec<_>>();
        let (full, emitted) = joined(&selected);
        (page, proof) = proof
            .extend(page, &selected)
            .unwrap_or_else(|| panic!("missed step {step}"));
        assert_eq!(page, full);
        assert_eq!(merged, full);
        assert_eq!(proof.runs, emitted.runs);
        let bytes = postcard::to_allocvec(&page).unwrap();
        assert_eq!(bytes, postcard::to_allocvec(&full).unwrap());
        page = postcard::from_bytes(&bytes).unwrap();
        crate::ink::EXTENDED_PENS.set(0);
        send(page.page())?;
        assert_eq!(crate::ink::EXTENDED_PENS.get(), add as usize, "step {step}");
    }
    let (index, objects) = sender.checkpoint(&[7; 32], 0)?;
    let mut resumed = Log::new(vault.clone());
    resumed.resume(&index.id, &objects)?;
    let mut reversed = Log::new(vault);
    for packet in packets.iter().rev() {
        assert!(reversed.receive(&packet.save, &packet.objects)?);
        assert!(!reversed.receive(&packet.save, &packet.objects)?);
    }
    for peer in [&resumed, &reversed] {
        assert_eq!(peer.state_hash()?, sender.state_hash()?);
        assert_eq!(current(peer)?.as_deref(), Some(page.page()));
    }
    Ok(())
}

// Vary the physical order independently of allocation order. Keep using
// the incremental state after every assertion so an incorrect run, slot
// or offset can affect a later operation. Replay has no access to it.
#[test]
fn mixed_layer_histories_match_restart_and_delivery_in_reverse() {
    for mut state in [19_u32, 371, 1803] {
        let mut pick = |len: usize| {
            state = state.wrapping_mul(1664525).wrapping_add(1013904223);
            (state >> 8) as usize % len
        };
        let raw = blank(&[[1; 16], [2; 16]]).data;
        let mut history = vec![
            native_changes(None, &raw).unwrap(),
            append(&raw, END, 14..=83),
        ];
        let (mut page, mut proof) = joined(&history.iter().collect::<Vec<_>>());
        let mut live = (14..=82).collect::<Vec<u64>>();
        let mut last = 83;
        for step in 0..20 {
            let id = page.max_clock() + 1;
            let mut bytes = page.page().to_vec();
            if step % 3 != 0 {
                let mut retired = HashSet::new();
                for _ in 0..=pick(3) {
                    let idx = pick(live.len());
                    retired.insert(([2; 16], live.swap_remove(idx)));
                }
                retire_lines(&mut bytes, retired).unwrap();
            }
            if step % 4 == 3 {
                // The pen at the physical end need not have the largest ID.
                let mut w = Writer {
                    data: bytes,
                    ..Default::default()
                };
                stroke(&mut w, (2, id), (2, last), 3, false);
                live.push(last);
                last = id;
                bytes = w.data;
            } else if step % 3 != 1 {
                // Adjacent original bounds can already contain both new
                // siblings and erased pens.
                let left = 14 + pick(68) as u64;
                let mut w = Writer {
                    data: bytes,
                    ..Default::default()
                };
                stroke(&mut w, (2, id), (2, left), 3, false);
                bytes = rewrite(&w.data, |p| p.items[&(2, id)].links.right = (2, left + 1));
                live.push(id);
            }
            let edit = native_changes(Some(page.page()), &bytes).unwrap();
            let cold = native_apply(Some(&page), std::slice::from_ref(&edit)).unwrap();
            history.push(edit);
            let all = history.iter().collect::<Vec<_>>();
            let (expected, order) = joined(&all);
            (page, proof) = proof
                .extend(page, &all)
                .unwrap_or_else(|| panic!("step {step}"));
            assert_eq!(page, expected);
            assert_eq!(page, cold);
            assert_eq!(proof.runs, order.runs);
        }
        let restored = postcard::from_bytes(&postcard::to_allocvec(&page).unwrap()).unwrap();
        history.reverse();
        assert_eq!(native_apply(Some(&restored), &history).unwrap(), page);
        assert_eq!(native_apply(None, &history).unwrap(), page);
    }
}
