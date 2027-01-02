use super::*;
use crate::codec::{encode_page, Fields};
use crate::ink::native::tests::{read, stroke};

mod boundaries;
mod frontier;
mod imported;
mod placements;
mod retire;
mod text;

fn rewrite(raw: &[u8], change: impl FnOnce(&mut Page<'_>)) -> Vec<u8> {
    let mut page = read(raw);
    change(&mut page);
    let names = authors(raw).unwrap();
    page.write(&names, &names, 0).unwrap()
}

fn append(raw: &[u8], mut left: Key, clocks: std::ops::RangeInclusive<u64>) -> NativeChange {
    let mut w = Writer {
        data: raw.to_vec(),
        ..Default::default()
    };
    for clock in clocks {
        let id = (2, clock);
        stroke(&mut w, id, left, 3, false);
        left = id;
    }
    native_changes(Some(raw), &w.data).unwrap()
}

fn joined(edits: &[&NativeChange]) -> (NativeCheckpoint, Emission) {
    let (page, proof) = apply_with_runs(None, edits).unwrap();
    assert_eq!(page, apply_borrowed(None, edits).unwrap());
    (page, proof.expect("missing complete ownership"))
}

#[test]
fn replace_retire_and_redraw_recent_ink_match_eager_and_restarted_readers() {
    let raw = blank(&[[1; 16], [2; 16]]).data;
    let mut history = vec![
        native_changes(None, &raw).unwrap(),
        append(&raw, END, 14..=15),
    ];
    let (mut page, mut proof) = joined(&history.iter().collect::<Vec<_>>());
    // Draw, move, resize, duplicate, delete, undo, redo and interior erases.
    for (drop, count) in [
        (&[][..], 6),
        (&[20, 21], 2),
        (&[22, 23], 2),
        (&[], 2),
        (&[26, 27], 0),
        (&[], 2),
        (&[28, 29], 0),
        (&[16, 18], 0),
        (&[17, 19, 24], 1),
        (&[], 1),
    ] {
        let high = page.max_clock();
        let mut bytes = page.page().to_vec();
        if !drop.is_empty() {
            retire_lines(&mut bytes, drop.iter().map(|&c| ([2; 16], c)).collect()).unwrap();
        }
        let mut out = Writer {
            data: bytes,
            ..Default::default()
        };
        for i in 1..=count {
            stroke(&mut out, (2, high + i), (2, high + i - 1), 3, false);
        }
        let edit = native_changes(Some(page.page()), &out.data).unwrap();
        let cold = native_apply(Some(&page), std::slice::from_ref(&edit)).unwrap();
        history.push(edit);
        let all = history.iter().collect::<Vec<_>>();
        let (expected, ranges) = joined(&all);
        assert_eq!(cold, expected);
        (page, proof) = proof
            .extend(page, &all)
            .unwrap_or_else(|| panic!("replayed {drop:?} + {count}"));
        assert_eq!(page, expected);
        assert_eq!(proof.runs, ranges.runs);
        assert_eq!(page.max_clock(), high + count);
        let restored = postcard::from_bytes(&postcard::to_allocvec(&page).unwrap()).unwrap();
        assert_eq!(native_apply(Some(&restored), &history).unwrap(), page);
    }
}

// The losing move has no payload on disk. Its original samples and the
// distinction between a generated deletion and a real one survive in the
// checkpoint. The winning move lives on the physically following layer.
#[test]
fn extending_a_middle_run_survives_erasing_the_winner_and_replaying_the_loser() {
    let mut fields = Fields::default();
    fields.blank(&[[1; 16], [2; 16], [3; 16]], None);
    fields.layer((3., 14.), (0., 13.), false);
    let mut encoded = Fields::default();
    encode_page(&fields, &mut encoded).unwrap();
    let mut w = Writer {
        data: encoded.bytes,
        ..Default::default()
    };
    stroke(&mut w, (1, 20), END, 1, false);
    stroke(&mut w, (1, 21), (1, 20), 1, true);
    stroke(&mut w, (1, 22), (1, 21), 2, false);
    stroke(&mut w, (3, 23), END, 3, false);
    let raw = rewrite(&w.data, |page| {
        for id in [(1, 22), (3, 23)] {
            let Value::Line(_, _, origin) = &mut page.items[&id].value else {
                unreachable!()
            };
            *origin = Some((1, 21));
        }
        page.items[&(3, 23)].parent = (3, 14);
    });
    let seed = native_changes(None, &raw).unwrap();
    let lead = append(&raw, (1, 22), 126..=126);
    let (mut page, mut proof) = joined(&[&seed, &lead]);
    let CheckpointRules::Moves(moves) = &page.rules else {
        panic!("lost move evidence")
    };
    assert!(!moves[0].hidden.is_empty());
    assert_eq!(moves[0].plain.as_deref(), Some(&[][..]));
    assert_eq!(page.view.evidence.generated, vec![([1; 16], 22)]);
    assert_eq!(proof.runs.len(), 3);
    assert_eq!(proof.runs[1].last, ([2; 16], 126));
    let mut history = vec![seed, lead];
    for (from, through) in [(127, 130), (131, 132)] {
        history.push(append(page.page(), (2, from - 1), from..=through));
        let selected = history.iter().collect::<Vec<_>>();
        PEN_READS.set(0);
        (page, proof) = proof.extend(page, &selected).expect("valid suffix");
        assert_eq!(PEN_READS.get() as u64, through - from + 1);
        let (cold, expected) = joined(&selected);
        assert_eq!(page, cold);
        assert_eq!(page.delivery_bytes(), cold.delivery_bytes());
        assert_eq!(proof.runs, expected.runs);
        assert_eq!(proof.runs[1].last, ([2; 16], through));
        assert_eq!(read(page.page()).items.last().unwrap().0, &(3, 23));
    }
    let reopened: NativeCheckpoint =
        postcard::from_bytes(&postcard::to_allocvec(&page).unwrap()).unwrap();
    let mut erased = page.page().to_vec();
    retire_lines(&mut erased, HashSet::from([([3; 16], 23), ([2; 16], 128)])).unwrap();
    let erase = native_changes(Some(page.page()), &erased).unwrap();
    let after = apply_borrowed(Some(&reopened), &[&erase]).unwrap();
    history.push(erase);
    assert_eq!(after, native_apply(None, &history).unwrap());
    assert_eq!(after, native_apply(Some(&after), &history).unwrap());
    let all = history.iter().collect::<Vec<_>>();
    let (edited, emission) = proof
        .clone()
        .extend(page.clone(), &all)
        .expect("erase across layers");
    assert_eq!(edited, after);
    assert_eq!(emission.runs, joined(&all).1.runs);
    // Missing or incorrect origin evidence must still be resolved with the
    // original observations. The pen alone no longer contains that origin.
    for replace in [false, true] {
        let mut altered = history.last().unwrap().clone();
        if replace {
            altered.records.evidence.winners[0].0 .1 += 1;
        } else {
            altered.records.evidence.winners.clear();
        }
        let mut edits = all.clone();
        *edits.last_mut().unwrap() = &altered;
        assert!(proof.clone().extend(page.clone(), &edits).is_none());
    }
    let view = read(after.page());
    for id in [(1, 22), (3, 23), (2, 128)] {
        assert_eq!(view.items[&id].links.deleted, 1);
    }
    assert_eq!(view.items[&(2, 129)].links.left, (2, 128));
}

#[test]
fn changing_existing_order_uses_the_same_links_as_a_full_replay() {
    let raw = blank(&[[1; 16], [2; 16]]).data;
    let mut history = vec![
        native_changes(None, &raw).unwrap(),
        append(&raw, END, 14..=83),
    ];
    let (mut page, mut proof) = joined(&history.iter().collect::<Vec<_>>());
    for (left, right) in [(17, 18), (17, 18), (45, 46), (17, 84)] {
        let id = page.max_clock() + 1;
        let mut edit = append(page.page(), (2, left), id..=id);
        edit.records.bytes = rewrite(&edit.records.bytes, |p| {
            p.items[&(2, id)].links.right = (2, right);
        });
        history.push(edit);
        let all = history.iter().collect::<Vec<_>>();
        let (expected, order) = joined(&all);
        PEN_READS.set(0);
        (page, proof) = proof.extend(page, &all).expect("insert inside the layer");
        assert_eq!(PEN_READS.get(), 1, "decoded unchanged point payloads");
        assert_eq!(page, expected);
        assert_eq!(proof.runs, order.runs);
    }
    let mut erased = page.page().to_vec();
    let retire = HashSet::from([([2; 16], 16), ([2; 16], 84), ([2; 16], 85)]);
    retire_lines(&mut erased, retire).unwrap();
    let erase = native_changes(Some(page.page()), &erased).unwrap();
    history.push(erase);
    let all = history.iter().collect::<Vec<_>>();
    let (expected, order) = joined(&all);
    (page, proof) = proof.extend(page, &all).expect("older erases");
    assert_eq!(page, expected);
    assert_eq!(proof.runs, order.runs);
    let next = append(page.page(), (2, 83), 88..=89);
    history.push(next);
    let all = history.iter().collect::<Vec<_>>();
    let (expected, order) = joined(&all);
    (page, proof) = proof.extend(page, &all).expect("draw after erase");
    assert_eq!(page, expected);
    assert_eq!(proof.runs, order.runs);
    let restored = postcard::from_bytes(&postcard::to_allocvec(&page).unwrap()).unwrap();
    history.reverse();
    assert_eq!(native_apply(Some(&restored), &history).unwrap(), page);
}

#[test]
fn only_an_exact_self_stamped_suffix_can_extend_the_selected_parent() {
    let raw = blank(&[[1; 16], [2; 16]]).data;
    let seed = native_changes(None, &raw).unwrap();
    let lead = append(&raw, END, 14..=15);
    let (page, proof) = joined(&[&seed, &lead]);
    let next = append(page.page(), (2, 15), 16..=17);
    let attempt = |edit: &NativeChange| proof.clone().extend(page.clone(), &[&seed, &lead, edit]);
    let expected = apply_borrowed(None, &[&seed, &lead, &next]).unwrap();
    assert_eq!(attempt(&next).unwrap().0, expected);
    for case in [
        "parent",
        "left",
        "right",
        "gap",
        "writer",
        "duplicate",
        "stamp",
        "move",
        "erase",
        "order",
        "explicit end",
        "new author",
        "migration",
        "unknown",
        "clock",
        "initial",
        "rules",
        "witness",
    ] {
        let mut edit = next.clone();
        let raw = &mut edit.records.bytes;
        match case {
            "new author" => add_authors(raw, vec![(3, [3; 16])]).unwrap(),
            "migration" => {
                let mut body = raw.strip_prefix(HEADER).unwrap();
                read_block(&mut body).unwrap();
                assert_eq!(read_block(&mut body).unwrap().header[3], 0);
                let flag = raw.len() - body.len() - 1;
                raw[flag] ^= 1;
            }
            "unknown" => raw.extend([0, 0, 0, 0, 0, 0, 1, 99]),
            "clock" => edit.records.evidence.clock += 1,
            "initial" => edit.initial = true,
            "rules" => edit.rules += 1,
            "witness" => edit
                .records
                .evidence
                .winners
                .push((([1; 16], 1), ([2; 16], 17))),
            _ => {
                *raw = rewrite(raw, |delta| {
                    let last = &mut delta.items[&(2, 17)];
                    let Value::Line(_, time, origin) = &mut last.value else {
                        unreachable!()
                    };
                    match case {
                        "parent" => last.parent = ROOT,
                        "left" => last.links.left = (2, 15),
                        "right" => last.links.right = (2, 14),
                        "gap" => {
                            last.links.id.1 += 1;
                            *time = last.links.id;
                        }
                        "writer" => {
                            last.links.id.0 = 1;
                            *time = last.links.id;
                        }
                        "duplicate" => last.links.id = (2, 16),
                        "stamp" => *time = (1, 17),
                        "move" => *origin = Some((2, 14)),
                        "erase" => *last = last.erase(last.header),
                        "order" => {
                            let n = delta.order.len();
                            delta.order.swap(n - 2, n - 1);
                        }
                        "explicit end" => *origin = Some(END),
                        _ => unreachable!(),
                    }
                });
                if case == "gap" {
                    edit.records.evidence.clock += 1;
                }
            }
        }
        assert!(attempt(&edit).is_none(), "accepted {case}");
        if matches!(case, "explicit end" | "order") {
            // The full reader normalizes both alternate spellings.
            assert_eq!(
                apply_borrowed(None, &[&seed, &lead, &edit]).unwrap(),
                expected
            );
        } else if matches!(case, "gap" | "writer" | "new author") {
            assert!(apply_borrowed(None, &[&seed, &lead, &edit]).is_some());
        }
    }
}

#[test]
fn compact_erase_tails_and_uninterpreted_prefix_records_cannot_be_skipped() {
    let mut w = blank(&[[1; 16], [2; 16]]);
    stroke(&mut w, (1, 14), END, 0, true);
    let erased = rewrite(&w.data, |page| page.items[&(1, 14)].links.deleted = 64);
    let seed = native_changes(None, &erased).unwrap();
    let pen = append(&erased, (1, 14), 15..=15);
    let (page, proof) = joined(&[&seed, &pen]);
    assert_eq!(page.max_clock(), 77);
    assert_eq!(proof.runs[0].last, ([2; 16], 15));
    assert!(!proof.can_extend());

    w.frame(&[0, 0, 1, 99], |w| w.data.extend(b"unknown"));
    let seed = native_changes(None, &w.data).unwrap();
    let pen = append(&w.data, (1, 14), 15..=15);
    let (page, proof) = apply_with_runs(None, &[&seed, &pen]).unwrap();
    assert_eq!(page, apply_borrowed(None, &[&seed, &pen]).unwrap());
    assert!(page.page().windows(7).any(|b| b == b"unknown"));
    assert!(proof.is_none());
}

#[test]
fn the_last_live_pen_can_precede_a_lower_clock_tombstone() {
    let raw = blank(&[[1; 16], [2; 16]]).data;
    let mut w = Writer {
        data: raw.clone(),
        ..Default::default()
    };
    stroke(&mut w, (2, 31), END, 0, false);
    stroke(&mut w, (1, 30), (2, 31), 0, true);
    let seed = native_changes(None, &raw).unwrap();
    let edit = native_changes(Some(&raw), &w.data).unwrap();
    let (page, proof) = joined(&[&seed, &edit]);
    assert_eq!(page.max_clock(), 31);
    assert_eq!(proof.runs[0].last, ([2; 16], 31));
    assert_eq!(read(page.page()).items.last().unwrap().0, &(1, 30));
    assert!(!proof.can_extend());
    let next = append(page.page(), (2, 31), 32..=32);
    let cold = apply_borrowed(None, &[&seed, &edit, &next]).unwrap();
    assert_eq!(read(cold.page()).items.last().unwrap().0, &(2, 32));
}

#[test]
fn an_erase_can_witness_an_origin_above_the_visible_high_water_mark() {
    let mut w = blank(&[[1; 16], [2; 16]]);
    let seed = native_changes(None, &w.data).unwrap();
    stroke(&mut w, (1, 14), END, 1, false);
    let moved = rewrite(&w.data, |page| {
        let Value::Line(_, _, origin) = &mut page.items[&(1, 14)].value else {
            unreachable!()
        };
        *origin = Some((2, 17));
    });
    let mut erased = moved.clone();
    retire_lines(&mut erased, HashSet::from([([1; 16], 14)])).unwrap();
    let erase = native_changes(Some(&moved), &erased).unwrap();
    let lead = append(&erased, (1, 14), 15..=15);
    // Receive the sparse erase before the move it witnessed.
    let (page, proof) = joined(&[&seed, &erase, &lead]);
    assert_eq!(page.max_clock(), 15);
    assert_eq!(
        page.view.evidence.winners,
        vec![(([2; 16], 17), ([1; 16], 14))]
    );
    assert!(!proof.can_extend());
}

#[test]
fn repeats_are_not_distinct_sources_and_omitted_formatting_stays_on_full_replay() {
    let mut w = blank(&[[1; 16], [2; 16]]);
    stroke(&mut w, (2, 400), END, 1, false);
    let seed = native_changes(None, &w.data).unwrap();
    let empty = native_changes(Some(&w.data), &w.data).unwrap();
    assert!(empty.is_empty());
    assert!(!joined(&[&seed, &empty, &seed]).1.can_extend());
    let lead = append(&w.data, (2, 400), 401..=401);
    assert!(joined(&[&seed, &seed, &lead]).1.can_extend());

    let raw = include_bytes!("../../../../../../../fixtures/format-origin.rm");
    let saved = include_bytes!("../../../../../../../fixtures/format-origin-reopened.rm");
    let original = native_changes(None, raw).unwrap();
    let rewrite = native_changes(Some(raw), saved).unwrap();
    let pen = append(raw, END, 400..=400);
    let edits = [&original, &original, &rewrite, &pen];
    let (page, proof) = apply_with_runs(None, &edits).unwrap();
    assert_eq!(page, apply_borrowed(None, &edits).unwrap());
    assert!(page.has_omitted_format());
    assert!(read(page.page()).items.contains_key(&(2, 400)));
    assert!(proof.is_none());
}

#[test]
fn repeated_inputs_and_weighted_record_limits_are_checked_before_decoding() {
    let mut w = blank(&[[1; 16], [2; 16]]);
    let mut left = END;
    for n in 14..54 {
        stroke(&mut w, (1, n), left, 1, false);
        left = (1, n);
    }
    let seed = native_changes(None, &w.data).unwrap();
    let lead = append(&w.data, left, 54..=54);
    let (page, proof) = joined(&[&seed, &lead]);
    let next = append(page.page(), (2, 54), 55..=55);
    let attempt = |rows: &[&NativeChange]| proof.clone().extend(page.clone(), rows);
    // Repeat references to real observations instead of allocating 256 MiB.
    let copies = (MAX_INPUT - lead.records.bytes.len() - next.records.bytes.len())
        / seed.records.bytes.len();
    assert!(copies + 3 < MAX_RECORDS);
    let mut rows = vec![&seed; copies];
    rows.extend([&lead, &next]);
    assert!(attempt(&rows).is_some());
    rows.insert(0, &seed);
    assert!(attempt(&rows).is_none());
    rows.clear();
    rows.push(&seed);
    rows.resize(MAX_RECORDS - 1, &lead);
    rows.push(&next);
    assert!(attempt(&rows).is_some());
    rows.insert(1, &lead);
    assert!(attempt(&rows).is_none());

    let scene = read(page.page());
    let space = MAX_RECORDS - scene.order.len() - 3 * scene.layers.len();
    for excess in [0, 1] {
        let mut claim = next.clone();
        claim.records.evidence.clock = page.max_clock() + (space + excess) as u64;
        PEN_READS.set(0);
        assert!(attempt(&[&seed, &lead, &claim]).is_none());
        assert_eq!(PEN_READS.get(), usize::from(excess == 0));
    }
}
