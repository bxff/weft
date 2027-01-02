//! Erase partition parity against the original global boundary set.

use super::*;
use crate::ink::native::tests::{read, stroke};

fn erase(id: Key, deleted: u32) -> Erase<'static> {
    Erase {
        item: Item {
            header: [0, 1, 1, 5],
            parent: (0, 11),
            links: Links {
                id,
                left: END,
                right: END,
                deleted,
            },
            value: Value::Empty,
        },
        implicit: false,
    }
}

#[test]
fn mixed_scopes_match_the_global_partition() {
    let mut seed = 0x7fd1_370b_a52d_u64;
    let mut next = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    for round in 0..96 {
        let mut erases = Vec::new();
        let mut values = BTreeMap::new();
        for _ in 0..128 {
            let id = ((next() % 3) as Slot, 10 + next() % 32);
            let span = if round % 4 == 0 || next() % 3 == 0 {
                1
            } else {
                2 + (next() % 16) as u32
            };
            let mut row = erase(id, span);
            row.item.parent = ((next() % 2) as Slot, 11 + next() % 3);
            if next() % 4 == 0 {
                row.item.value = Value::Opaque(&[], None);
                row.item.links.deleted = if next() % 2 == 0 { 0 } else { span };
                values.insert(id, row.item);
            } else {
                erases.push(row);
            }
        }
        // The previous algorithm indexed both ends of every row globally.
        let mut old = BTreeSet::new();
        for item in erases.iter().map(|e| &e.item).chain(values.values()) {
            let (slot, first) = item.links.id;
            old.insert((item.parent, slot, first));
            old.insert((item.parent, slot, item.end()));
        }
        let cuts = EraseCuts::new(&erases, &values);
        if round % 4 == 0 {
            assert!(cuts.0.is_empty());
        }
        for e in erases {
            let (slot, first) = e.item.links.id;
            let parent = e.item.parent;
            let expected = old
                .range((parent, slot, first + 1)..=(parent, slot, e.item.end()))
                .map(|&(_, _, end)| end);
            assert!(cuts.ends(&e.item).eq(expected), "round {round}");
        }
    }
}

#[test]
fn repeated_erase_snapshots_only_keep_space_for_distinct_cuts() {
    let mut erases = vec![erase((1, 10), 4096)];
    for _ in 0..64 {
        erases.extend((10..4106).map(|id| erase((1, id), 1)));
    }
    let cuts = EraseCuts::new(&erases, &BTreeMap::new());
    let points = &cuts.0[&((0, 11), 1)];
    assert!(points.iter().copied().eq(10..=4106));
    assert!(points.capacity() <= 4 * points.len());
    assert!(cuts.ends(&erases[0].item).eq(11..=4106));
}

#[test]
fn a_full_width_erase_only_splits_at_witnessed_clocks() {
    let first = LIMIT - u64::from(u32::MAX);
    let rows = [
        erase((1, first), u32::MAX),
        erase((1, first), 1),
        erase((1, LIMIT - 1), 1),
        erase((2, first + 50), 1),
    ];
    let cuts = EraseCuts::new(&rows, &BTreeMap::new());
    assert!(cuts.ends(&rows[0].item).eq([first + 1, LIMIT - 1, LIMIT]));
}

#[test]
fn mixed_erase_preserves_origins_winners_and_every_implicit_clock() {
    let table = Table::from([(1, [2; 16]), (2, [1; 16])]);
    let slots = BTreeMap::from([([2; 16], 1), ([1; 16], 2)]);
    let original = (2, 5);
    let id = |n| resolved((1, n), &table);
    for reverse in [false, true] {
        let mut rows = ItemsById::default();
        let mut known = erase((1, 11), 1);
        known.item.links.left = (2, 9);
        let mut inferred = erase((1, 14), 1);
        inferred.implicit = true;
        inferred.item.links.left = (1, 13);
        rows.erases = vec![erase((1, 10), 6), known, inferred];
        if reverse {
            rows.erases.reverse();
        }
        let origin = resolved(original, &table);
        rows.moved(origin, id(11)).unwrap();
        rows.moved(origin, id(15)).unwrap();
        for (n, moved) in [(13, None), (15, Some(original))] {
            let key = (1, n);
            let mut pen = erase(key, 1).item;
            pen.links.deleted = 0;
            pen.links.left = (2, 7);
            pen.value = Value::Line((&[], None), key, moved);
            rows.values.insert(key, pen);
        }
        let mut evidence = Evidence::default();
        let (items, moves) = rows.finish(&table, &slots, &mut evidence).unwrap();
        assert_eq!(items.len(), 6);
        assert!(items
            .values()
            .all(|i| i.links.deleted == 1 && i.value == Value::Empty));
        assert_eq!(items[&(1, 11)].links.left, (2, 9));
        assert_eq!(items[&(1, 13)].links.left, (2, 7));
        assert_eq!(items[&(1, 15)].links.left, (2, 7));
        assert_eq!(evidence.implicit, [id(10), id(12), id(14)]);
        assert_eq!(evidence.winners, [(origin, id(15))]);
        assert_eq!(moves.retired, [(origin, id(11))]);
        assert_eq!(moves.plain, Some(vec![(1, 13)]));
    }
}

#[test]
fn coincident_singletons_still_require_compatible_parents_kinds_and_links() {
    let table = Table::from([(1, [1; 16])]);
    for conflict in 0..3 {
        let mut rows = ItemsById::default();
        let mut second = erase((1, 12), 1);
        match conflict {
            0 => second.item.parent = (0, 12),
            1 => second.item.header[3] = 15,
            _ => second.item.links.left = (1, 9),
        }
        rows.erases = vec![erase((1, 12), 1), second];
        assert!(rows
            .erase_ranges(&table, &mut Evidence::default())
            .is_none());
    }
}

#[test]
fn overlapping_erases_charge_the_original_split_budget_even_on_replay() {
    let table = Table::from([(1, [1; 16])]);
    let limit = MAX_RECORDS / 256;
    for copies in [limit, limit + 1] {
        let mut rows = ItemsById::default();
        // Every replay has 257 parts. One is paid by the input record.
        rows.erases.extend((10..267).map(|n| erase((1, n), 1)));
        rows.erases.extend((0..copies).map(|_| erase((1, 10), 257)));
        let result = rows.erase_ranges(&table, &mut Evidence::default());
        assert_eq!(result.is_some(), copies == limit);
        assert_eq!(rows.values.len(), 257);
    }
}

#[test]
fn a_hidden_losing_move_cannot_resolve_a_payload_dispute() {
    let mut sheet = blank(&[[2; 16], [1; 16]]);
    let origin = (0, 14);
    let loser = (1, 30);
    let winner = (2, 31);
    for key in [loser, winner] {
        stroke(&mut sheet, key, END, 1, false);
    }
    let page = read(&sheet.data);
    let table = authors(&sheet.data).unwrap();
    let slots = table.iter().map(|(&slot, &id)| (id, slot)).collect();
    for (disputed, author) in [(false, 2), (true, 2), (true, 1)] {
        let mut rows = ItemsById::default();
        for key in [loser, winner] {
            let mut item = page.items[&key];
            let Value::Line(_, _, moved) = &mut item.value else {
                panic!("expected pen");
            };
            *moved = Some(origin);
            rows.values.insert(key, item);
            rows.moved(resolved(origin, &table), resolved(key, &table))
                .unwrap();
        }
        if disputed {
            rows.disputed.insert(loser);
        }
        // The same numeric interval on another author cannot erase the loser.
        rows.erases.push(erase((author, 29), 2));
        let mut evidence = Evidence::default();
        let result = rows.finish(&table, &slots, &mut evidence);
        if disputed && author == 2 {
            assert!(result.is_none());
            continue;
        }
        let (items, moves) = result.unwrap();
        assert!(items[&loser].value == Value::Empty);
        assert!(items[&winner].value != Value::Empty);
        if author == 2 {
            assert_eq!(evidence.generated, [resolved(loser, &table)]);
            assert!(!moves.hidden.is_empty());
            assert!(moves.retired.is_empty());
        } else {
            assert!(evidence.generated.is_empty());
            assert_eq!(evidence.implicit, [resolved((1, 29), &table)]);
            assert!(moves.hidden.is_empty());
            assert_eq!(
                moves.retired,
                [(resolved(origin, &table), resolved(loser, &table))]
            );
        }
    }
}

#[test]
fn a_retired_system_link_stays_distinct_from_two_rival_layer_restores() {
    let sheet = blank(&[[2; 16], [1; 16]]);
    let table = Table::from([(0, SYSTEM), (1, [2; 16]), (2, [1; 16])]);
    let slots = table.iter().map(|(&slot, &id)| (id, slot)).collect();
    let mut rows = ItemsById::default();
    let group = read(&sheet.data).items[&(0, 13)];
    for slot in 0..=2 {
        let mut item = group;
        item.links.id = (slot, 13);
        rows.values.insert(item.links.id, item);
    }
    let link = (SYSTEM, 13);
    rows.detached.insert(
        link,
        Detached {
            link,
            node: Some((SYSTEM, 11)),
            header: group.header,
            covered: BTreeSet::new(),
        },
    );
    rows.erases.push(Erase {
        item: group.erase(group.header),
        implicit: false,
    });
    let mut evidence = Evidence::default();
    let (items, _) = rows.finish(&table, &slots, &mut evidence).unwrap();
    assert!(items[&(0, 13)].value == Value::Empty);
    assert!(items[&(1, 13)].value == group.value);
    assert!(items[&(2, 13)].value == Value::Empty);
    assert_eq!(evidence.generated, [resolved((2, 13), &table)]);
    assert_eq!(evidence.detached.len(), 2);
}
