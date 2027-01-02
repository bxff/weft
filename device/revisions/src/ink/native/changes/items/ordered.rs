use super::*;
use crate::ink::native::tests::{read, stroke};

#[test]
fn competing_moves_keep_hidden_frames_in_slot_order_after_reopen() {
    let names = [[1; 16], [2; 16], [3; 16], [4; 16]];
    let original = (1, 14);
    let mut seed = blank(&names);
    stroke(&mut seed, original, END, 1, false);
    let template = read(&seed.data).items[&original];
    let moved = |id| {
        let mut item = template;
        item.links.id = id;
        item.links.left = original;
        let Value::Line(_, time, origin) = &mut item.value else {
            unreachable!()
        };
        *time = id;
        *origin = Some(original);
        item
    };

    // All writers moved the same pen. The winner is in the middle of the
    // sibling list. Neither arrival nor clock order matches the hidden frames.
    let winner = (2, 60);
    let ids = [(1, 34), winner, (3, 21), (4, 49)];
    let reports = ids.map(|id| {
        let mut sheet = blank(&names);
        stroke(&mut sheet, original, END, 1, true);
        moved(id).write(&mut sheet);
        native_changes(None, &sheet.data).unwrap()
    });
    let mut hidden = Writer::default();
    for key in [(1, 34), (3, 21), (4, 49)] {
        moved(key).write(&mut hidden);
    }
    let mut saved = None;
    for order in [[3, 1, 2, 0], [0, 2, 1, 3], [2, 0, 3, 1]] {
        let edits = order.map(|n| &reports[n]);
        let page = apply_borrowed(None, &edits).unwrap();
        let view = read(page.page());
        let pens = view.items.values().filter(|i| i.header[3] == 5);
        assert!(pens.map(|i| (i.links.id, i.links.deleted)).eq([
            (original, 1),
            (ids[0], 1),
            (winner, 0),
            (ids[2], 1),
            (ids[3], 1),
        ]));
        let CheckpointRules::Moves(groups) = &page.rules else {
            panic!("missing competing placements")
        };
        assert_eq!(groups[0].hidden, hidden.data);
        assert!(groups[0].retired.is_empty());
        assert_eq!(
            page.view.evidence.generated,
            [([1; 16], 34), ([3; 16], 21), ([4; 16], 49)]
        );
        let bytes = postcard::to_allocvec(&page).unwrap();
        assert_eq!(&*saved.get_or_insert_with(|| bytes.clone()), &bytes);
        let reopened = postcard::from_bytes(&bytes).unwrap();
        assert_eq!(apply_borrowed(Some(&reopened), &edits[..1]).unwrap(), page);
    }
}

#[test]
fn retired_move_requires_its_own_authors_half_open_erase_interval() {
    let table = Table::from([(1, [3; 16]), (2, [1; 16]), (3, [2; 16])]);
    let slots = table.iter().map(|(&slot, &id)| (id, slot)).collect();
    let original = resolved((1, 14), &table);
    let winner = resolved((3, 77), &table);
    let erase = |id, deleted| Erase {
        item: Item {
            header: [0, 0, 2, 5],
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
    };
    for key in [
        (2, 40),
        (2, 42),
        (2, 43),
        (2, 39),
        (2, 44),
        (1, 42),
        (3, 42),
    ] {
        let mut rows = ItemsById::default();
        // The retirements arrive out of order and have no live insertion.
        // Only the compact interval can establish the earlier placement.
        rows.erases = vec![erase((3, 77), 1), erase((2, 40), 4)];
        let prior = resolved(key, &table);
        rows.moved(original, winner).unwrap();
        rows.moved(original, prior).unwrap();
        let mut evidence = Evidence::default();
        let joined = rows.finish(&table, &slots, &mut evidence);
        if key.0 == 2 && (40..44).contains(&key.1) {
            let (items, moves) = joined.unwrap();
            assert!(items.keys().copied().eq([(2, 40), (3, 77)]));
            assert_eq!(items[&(2, 40)].links.deleted, 4);
            assert_eq!(moves.retired, [(original, prior)]);
            assert_eq!(evidence.winners, [(original, winner)]);
        } else {
            assert!(joined.is_none(), "wrong interval matched {key:?}");
        }
    }
}
