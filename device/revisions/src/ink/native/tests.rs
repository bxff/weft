use super::observation::observe_from;
use super::*;
use crate::ink::merge_scene as merge;

fn page(writer: u8) -> Writer {
    let mut names = vec![[1; 16]];
    if writer != 0 {
        names.push([writer; 16]);
    }
    blank(&names)
}

fn stroke(w: &mut Writer, id: Key, left: Key, color: u8, deleted: bool) {
    let mut pen = hex::decode(
        "031411000000240000000038000000000000004044000000005c0e0000000000f04100000000000014000080",
    )
    .unwrap();
    pen[7] = color;
    Item {
        header: [0, 0, 2, 5],
        parent: (0, 11),
        links: Links {
            id,
            left,
            right: END,
            deleted: deleted.into(),
        },
        value: if deleted {
            Value::Empty
        } else {
            Value::Line((&pen, None), id, None)
        },
    }
    .write(w)
}

fn read(bytes: &[u8]) -> Page<'_> {
    let t = authors(bytes).unwrap();
    Page::read(bytes, &Slots::new(&t, &t).unwrap()).unwrap()
}

#[test]
fn large_first_pen_run_keeps_the_full_checkpoint_across_slot_moves_and_gaps() {
    use crate::ink::{apply_borrowed, native_changes, NativeChange};
    use std::cell::Cell;
    for names in [[[1; 16], [2; 16], [3; 16]], [[3; 16], [2; 16], [1; 16]]] {
        let empty = blank(&names[..1]);
        let mut sheet = blank(&names);
        for clock in 15..1039 {
            stroke(
                &mut sheet,
                (3, clock),
                if clock == 15 { END } else { (3, clock - 1) },
                1,
                false,
            );
        }
        let seed = native_changes(None, &empty.data).unwrap();
        let paste = native_changes(Some(&empty.data), &sheet.data).unwrap();
        let first = apply_borrowed(None, &[&seed, &paste]).unwrap();
        let mut view = Writer {
            data: first.page().to_vec(),
            ..Default::default()
        };
        let author = read(first.page()).items.last().unwrap().0 .0;
        assert_eq!(author, if names[0] == [1; 16] { 3 } else { 1 });
        let mut add = |start| {
            let old = view.data.clone();
            for n in start..start + 22 {
                stroke(&mut view, (author, n), (author, n - 1), 2, false);
            }
            native_changes(Some(&old), &view.data).unwrap()
        };
        let left = add(1039);
        let right = add(1061);
        let flags = [const { Cell::new(false) }; 4];
        let replay = |middle: &NativeChange, checked: &Cell<bool>, tail: bool| {
            let mut rows = vec![Some((&seed, &flags[0])), Some((middle, checked))];
            if tail {
                rows.push(Some((&left, &flags[2])));
            }
            rows.push(Some((&right, &flags[3])));
            append_pens(rows.into_iter())
        };
        let expected = apply_borrowed(None, &[&seed, &paste, &left, &right]).unwrap();
        assert_eq!(expected.page(), view.data);
        for pass in 0..2 {
            PEN_READS.set(0);
            let direct = replay(&paste, &flags[1], true).expect("unnecessary full scene replay");
            assert_eq!(direct, expected);
            assert_eq!(flags[1].get(), author == 3);
            if pass > 0 && author == 3 {
                assert!(PEN_READS.get() < 32, "replayed a canonical opening");
            } else {
                assert!(PEN_READS.get() >= 1024, "a slot move must still remap");
            }
            assert!(flags[2].get() && flags[3].get());
            PEN_READS.set(0);
            assert!(
                replay(&paste, &flags[1], false).is_none(),
                "a warm edge cannot bridge a missing label"
            );
            assert!(
                PEN_READS.get() < 32,
                "missing edge discarded {} opening decodes",
                PEN_READS.get()
            );
        }
        // A real erase forces a scene merge. Do not first replay all 1024
        // opening pens just to abandon the newly built page.
        let last = scene::rows(&view.data).last().unwrap();
        let mut erased = Writer {
            data: view.data[..view.data.len() - last.len()].to_vec(),
            ..Default::default()
        };
        stroke(&mut erased, (author, 1082), (author, 1081), 2, true);
        let erase = native_changes(Some(&view.data), &erased.data).unwrap();
        let edits = [&seed, &paste, &left, &right, &erase];
        let slow = apply_borrowed(None, &edits).unwrap();
        assert_eq!(slow.page(), erased.data);
        let last = Cell::new(false);
        PEN_READS.set(0);
        let checked = flags.iter().chain([&last]);
        assert!(append_pens(edits.into_iter().zip(checked).map(Some)).is_none());
        assert!(
            PEN_READS.get() < 32,
            "late erase discarded {} opening decodes",
            PEN_READS.get()
        );
        // Even when later rows are proven, an unsupported tail, wrong
        // parent, missing author or gap inside the large row must fall back.
        let encoded = postcard::to_allocvec(&paste).unwrap();
        let base = encoded
            .windows(HEADER.len())
            .position(|w| w == HEADER)
            .unwrap();
        let mut rest = &encoded[base + HEADER.len()..];
        for _ in 0..2 {
            crate::codec::read_block(&mut rest).unwrap();
        }
        let first = encoded.len() - rest.len();
        let mut at = first;
        for _ in 0..1024 {
            at = encoded.len() - rest.len();
            crate::codec::read_block(&mut rest).unwrap();
        }
        assert!(at - first > 64 << 10);
        for offset in [4, 7, 10, 12, 13] {
            let mut bad = encoded.clone();
            bad[at + offset] ^= if offset == 12 { 64 } else { 1 };
            let candidate = postcard::from_bytes(&bad).unwrap();
            // Only the opening assignment changed. The actual later signed
            // rows still own their warm proof, as in a sparse selection.
            let checked = Cell::new(false);
            assert!(
                replay(&candidate, &checked, true).is_none(),
                "accepted changed field at {offset}"
            );
            assert!(!checked.get() && flags[2].get() && flags[3].get());
        }
    }
}

#[test]
fn checked_opening_and_suffix_exchange_roles_only_with_a_consecutive_edge() {
    use crate::ink::{apply_borrowed, native_changes};
    use std::cell::Cell;
    let names = [[1; 16], [2; 16], [3; 16]];
    let blank_sheet = blank(&names);
    let mut one = blank(&names);
    stroke(&mut one, (2, 14), END, 1, false);
    let example = read(&one.data).items[&(2, 14)];
    let Value::Line(data, _, None) = example.value else {
        unreachable!()
    };
    for (author, first, old_spelling) in [
        (2, 15, None),
        (2, 19, None), // left matches but four IDs are absent
        (3, 15, None), // left matches but changes author
        (2, 15, Some(0)),
        (2, 15, Some(910)),
    ] {
        let mut sheet = Writer {
            data: one.data.clone(),
            ..Default::default()
        };
        let mut left = (2, 14);
        for offset in 0..1024 {
            let id = (author, first + offset);
            // Native pens with an explicit null move are supported but
            // are rewritten without that field by the canonical writer.
            let moved = (old_spelling == Some(offset)).then_some(END);
            Item {
                links: Links {
                    id,
                    left,
                    ..example.links
                },
                value: Value::Line(data, id, moved),
                ..example
            }
            .write(&mut sheet);
            left = id;
        }
        let pasted = sheet.data.clone();
        stroke(&mut sheet, (author, first + 1024), left, 2, false);
        let edits = [
            native_changes(None, &blank_sheet.data).unwrap(),
            native_changes(Some(&blank_sheet.data), &one.data).unwrap(),
            native_changes(None, &one.data).unwrap(),
            native_changes(Some(&one.data), &pasted).unwrap(),
            native_changes(Some(&pasted), &sheet.data).unwrap(),
        ];
        let strict = |order: &[usize]| {
            apply_borrowed(None, &order.iter().map(|&i| &edits[i]).collect::<Vec<_>>()).unwrap()
        };
        let opening = [2, 3, 4];
        let later = [0, 1, 3, 4];
        let full = strict(&opening);
        assert_eq!(full, strict(&later));
        assert_eq!(full.page() == sheet.data, old_spelling.is_none());
        let eligible = author == 2 && first == 15 && old_spelling.is_none();
        for later_first in [false, true] {
            let flags = [const { Cell::new(false) }; 5];
            let fast =
                |order: &[usize]| append_pens(order.iter().map(|&i| Some((&edits[i], &flags[i]))));
            let check_later = || {
                let got = fast(&later);
                assert_eq!(got.as_ref(), eligible.then_some(&full));
            };
            if later_first {
                check_later();
                assert_eq!(flags[3].get(), eligible);
            }
            for _ in 0..2 {
                let prefix = fast(&[2, 3]).unwrap();
                assert_eq!(prefix, strict(&[2, 3]));
                assert_eq!(flags[3].get(), old_spelling.is_none());
                assert_eq!(fast(&opening).as_ref(), Some(&full));
                assert_eq!(
                    apply_borrowed(Some(&prefix), &[&edits[4]]).as_ref(),
                    Some(&full)
                );
                check_later();
            }
        }
    }
}

#[test]
fn warm_opening_rechecks_the_predecessor_when_only_its_author_moves() {
    use crate::ink::{apply_borrowed, native_changes, NativeChange};
    use std::cell::Cell;

    let mut one = blank(&[[3; 16], [2; 16], [1; 16]]);
    let empty = native_changes(None, &one.data).unwrap();
    stroke(&mut one, (1, 14), END, 1, false);
    let seed = native_changes(None, &one.data).unwrap();
    let mut page = Writer {
        data: one.data.clone(),
        ..Default::default()
    };
    let mut left = (1, 14);
    for n in 15..1039 {
        stroke(&mut page, (2, n), left, 2, false);
        left = (2, n);
    }
    let paste = native_changes(Some(&one.data), &page.data).unwrap();
    let prefix = apply_borrowed(None, &[&seed, &paste]).unwrap();
    page.data = prefix.page().to_vec();
    stroke(&mut page, (2, 1039), left, 0, false);
    let label = native_changes(Some(prefix.page()), &page.data).unwrap();
    let expected = apply_borrowed(None, &[&seed, &paste, &label]).unwrap();
    assert_eq!(expected.page(), page.data);
    assert_eq!(read(expected.page()).items[&(2, 15)].links.left, (3, 14));

    let checked = Cell::new(false);
    let last = Cell::new(false);
    let fast = |initial: &NativeChange| {
        let first = Cell::new(false);
        let rows = [(initial, &first), (&paste, &checked), (&label, &last)];
        append_pens(rows.into_iter().map(Some))
    };
    assert_eq!(fast(&seed).as_ref(), Some(&expected));
    assert!(checked.get() && last.get());
    assert_eq!(fast(&seed).as_ref(), Some(&expected));
    assert!(fast(&empty).is_none());

    // The same paste and label also follow a byte-pinned dictionary.
    // The first pen now points to slot 1 and the opaque frame must survive.
    one.frame(&[0, 0, 1, 201], |w| w.data.extend([3, 1, 2]));
    let stored = native_changes(None, &one.data).unwrap();
    let exact = apply_borrowed(None, &[&stored, &paste, &label]).unwrap();
    assert_eq!(read(exact.page()).items[&(2, 15)].links.left, (1, 14));
    assert!(exact.page().starts_with(&one.data));
    assert!(fast(&stored).is_none());
    assert_eq!(fast(&seed).as_ref(), Some(&expected));
}

#[test]
fn checked_opening_rewrites_the_same_row_when_a_different_seed_moves_its_author() {
    use crate::ink::{apply_borrowed, native_changes};
    use std::cell::Cell;
    let a = blank(&[[1; 16], [3; 16]]);
    let b = blank(&[[1; 16], [2; 16], [3; 16]]);
    let mut sheet = blank(&[[1; 16], [3; 16]]);
    for i in 14..1038 {
        stroke(
            &mut sheet,
            (2, i),
            if i == 14 { END } else { (2, i - 1) },
            0,
            false,
        );
    }
    let paste = native_changes(Some(&a.data), &sheet.data).unwrap();
    let checked = Cell::new(false);
    for (before, author) in [(&a, 2), (&b, 3), (&a, 2)] {
        let initial = native_changes(None, &before.data).unwrap();
        let full = apply_borrowed(None, &[&initial, &paste]).unwrap();
        assert_eq!(read(full.page()).items.last().unwrap().0 .0, author);
        let flag = Cell::new(false);
        let rows = [Some((&initial, &flag)), Some((&paste, &checked))];
        assert_eq!(append_pens(rows.into_iter()), Some(full));
        assert!(checked.get());
    }
}

#[cfg(unix)]
#[test]
fn adding_an_author_cannot_rebind_a_prior_pen_time() {
    let prior = page(2);
    let mut template = page(2);
    stroke(&mut template, (2, 14), END, 0, false);
    let original = read(&template.data).items[&(2, 14)];
    let Value::Line(data, _, None) = original.value else {
        unreachable!()
    };
    let pen = Item {
        value: Value::Line(data, (3, 10), None),
        ..original
    };
    let mut delivered = page(2);
    pen.write(&mut delivered);
    assert!(!read(&delivered.data).unbound.is_empty());
    let mut after = blank(&[[1; 16], [2; 16], [3; 16]]);
    pen.write(&mut after);
    stroke(&mut after, (3, 15), (2, 14), 0, false);
    assert!(read(&after.data).unbound.is_empty());
    assert!(crate::ink::native_changes(Some(&delivered.data), &after.data).is_none());
    assert!(appended_to(Some(&prior.data), &delivered.data, &after.data).is_none());
}

#[cfg(unix)]
#[test]
fn a_default_pen_time_does_not_authorize_reused_ids_or_moves() {
    let prior = page(2);
    let mut delivered = page(2);
    stroke(&mut delivered, (2, 14), END, 0, false);
    let mut both = page(2);
    stroke(&mut both, (2, 14), END, 0, false);
    stroke(&mut both, (2, 15), (2, 14), 0, false);
    let line = read(&both.data).items[&(2, 15)];
    let Value::Line(data, _, None) = line.value else {
        unreachable!()
    };
    let append = |time, origin| {
        let mut w = page(2);
        stroke(&mut w, (2, 14), END, 0, false);
        Item {
            value: Value::Line(data, time, origin),
            ..line
        }
        .write(&mut w);
        w.data
    };
    let added = append(ROOT, None);
    assert!(appended_to(Some(&prior.data), &delivered.data, &added).is_some());
    assert!(appended_to(None, &delivered.data, &added).is_none());
    assert!(appended_to(Some(&prior.data), &delivered.data, &append((2, 14), None)).is_none());
    assert!(appended_to(
        Some(&prior.data),
        &delivered.data,
        &append(ROOT, Some((2, 14)))
    )
    .is_none());
    let mut erased = page(2);
    stroke(&mut erased, (2, 15), END, 0, true);
    assert!(appended_to(Some(&erased.data), &delivered.data, &added).is_none());
    // This scene item is new to the installed page but its ID was the
    // layer on the preceding page (membership uses a different ID).
    let mut old = crate::codec::Fields::default();
    old.blank(&[[1; 16], [2; 16]], None);
    old.layer((2., 15.), (0., 13.), false);
    let mut encoded = crate::codec::Fields::default();
    crate::codec::encode_page(&old, &mut encoded).unwrap();
    let old_page = read(&encoded.bytes);
    assert!(old_page.layers.contains_key(&(2, 15)));
    assert!(!old_page.items.contains_key(&(2, 15)));
    assert!(appended_to(Some(&encoded.bytes), &delivered.data, &added).is_none());
    assert!(extended_parent(&delivered.data, &prior.data, &added).is_none());
}

#[test]
fn a_new_text_glyph_can_collide_with_an_old_compact_erase() {
    use serde_json::json;
    let mut base = page(2);
    stroke(&mut base, (1, 14), END, 0, false);
    stroke(&mut base, (2, 40), (1, 14), 0, false);
    let mut first = Writer {
        data: base.data.clone(),
        ..Writer::default()
    };
    for clock in 15..=19 {
        stroke(&mut first, (1, clock), (1, clock - 1), 0, false);
    }
    let mut raw = Writer {
        data: base.data.clone(),
        ..Writer::default()
    };
    Item {
        header: [0, 0, 2, 5],
        parent: (0, 11),
        links: Links {
            id: (1, 15),
            left: (1, 14),
            right: END,
            deleted: 5,
        },
        value: Value::Empty,
    }
    .write(&mut raw);
    let previous = raw.data.clone();
    for clock in 16..=22 {
        stroke(&mut raw, (1, clock), (1, clock - 1), 1, false);
    }
    let (projected, pens) =
        crate::ink::covered_tail(&raw.data, &BTreeMap::new(), &previous).unwrap();
    let suffix = [([1; 16], 20), ([1; 16], 21)];
    let check = |older: &[u8]| {
        covered_glyph(
            older,
            &raw.data,
            &pens,
            &suffix,
            &projected,
            &BTreeMap::new(),
        )
    };
    assert_eq!(check(&previous), Some(([0; 16], 11)));
    assert_eq!(pens.len(), 4);
    assert_eq!(live_lines(&projected).unwrap().len(), 5);
    assert!(check(&first.data).is_none());
    assert!(check(&raw.data).is_none());
    let mut different = read(&previous);
    different.items[&(1, 15)].links.left = END;
    let names = authors(&previous).unwrap();
    let other = different.write(&names, &names, 0).unwrap();
    assert!(check(&other).is_none());
    let mut occupied = Writer {
        data: previous.clone(),
        ..Writer::default()
    };
    stroke(&mut occupied, (1, 20), (1, 19), 1, false);
    assert!(check(&occupied.data).is_none());
    let mut reversed = Writer {
        data: previous.clone(),
        ..Writer::default()
    };
    for clock in [16, 17, 18, 19, 21, 20, 22] {
        stroke(&mut reversed, (1, clock), (1, clock - 1), 1, false);
    }
    assert!(covered_glyph(
        &previous,
        &reversed.data,
        &pens,
        &suffix,
        &projected,
        &BTreeMap::new()
    )
    .is_none());
    let mut wrong = read(&raw.data);
    wrong.items[&(1, 21)].links.left = (1, 14);
    assert!(covered_glyph(
        &previous,
        &wrong.write(&names, &names, 0).unwrap(),
        &pens,
        &suffix,
        &projected,
        &BTreeMap::new()
    )
    .is_none());
    let bad_alias = BTreeMap::from([(suffix[0], ([2; 16], 40))]);
    assert!(covered_glyph(&previous, &raw.data, &pens, &suffix, &projected, &bad_alias).is_none());
    let part = |key, first, last| {
        let items = (first..=last)
            .map(|clock| json!({"clock":clock, "authorUuid":uuid_string([1;16])}))
            .collect::<Vec<_>>();
        json!({"partKey":format!("glyph:{key}"),"items":items,"contentHash":format!("hash-{key}")})
    };
    let label = |name: &str, ts, parts| {
        json!({"shapes":[{"shapeId":"a","kind":"text","props":{"text":name,"font":"sans"},
            "version":{"actor":"editor","ts":ts},"state":"live","x":1,"y":2,"rotation":0,
            "renderRevision":name,"rendered":parts}]})
    };
    let old = label("a b", 1, vec![part(0, 14, 14), part(2, 15, 19)]);
    let new = label(
        "axc",
        2,
        vec![part(0, 14, 14), part(1, 16, 21), part(2, 22, 22)],
    );
    let (repaired, live) = crate::overlay::covered_redraw(
        old.to_string().as_bytes(),
        new.to_string().as_bytes(),
        &projected,
        &pens,
    )
    .unwrap();
    assert_eq!(live, suffix);
    assert!(
        crate::overlay::excludes_pens(Some(&repaired), &pens, Some(&projected), None).is_some()
    );
    assert!(
        crate::overlay::excludes_pens(Some(old.to_string().as_bytes()), &pens, None, None)
            .is_none()
    );
    for (path, value) in [
        ("/shapeId", json!("b")),
        ("/x", json!(3)),
        ("/version/actor", json!("other")),
        ("/version/ts", json!(1)),
        ("/renderRevision", json!("")),
        ("/rendered/1/partKey", json!("glyph:+1")),
        ("/rendered/1/contentHash", json!("hash-2")),
        ("/rendered/1/items", part(1, 17, 19)["items"].clone()),
        ("/rendered/2/items", part(2, 27, 27)["items"].clone()),
        ("/props", old["shapes"][0]["props"].clone()),
    ] {
        let mut changed = new.clone();
        *changed["shapes"][0].pointer_mut(path).unwrap() = value;
        assert!(
            crate::overlay::covered_redraw(
                old.to_string().as_bytes(),
                changed.to_string().as_bytes(),
                &projected,
                &pens
            )
            .is_none(),
            "{path}"
        );
    }
    let mut later = Writer {
        data: previous.clone(),
        ..Writer::default()
    };
    for clock in 16..=23 {
        stroke(&mut later, (1, clock), (1, clock - 1), 1, clock == 16);
    }
    let mut partial = Writer {
        data: previous.clone(),
        ..Writer::default()
    };
    for clock in 20..=23 {
        stroke(&mut partial, (1, clock), (1, clock - 1), 1, clock == 21);
    }
    let mut final_rows = Writer {
        data: previous.clone(),
        ..Writer::default()
    };
    for clock in 20..=27 {
        stroke(&mut final_rows, (1, clock), (1, clock - 1), 1, clock == 21);
    }
    let fixed = label(
        "axy",
        3,
        vec![part(0, 14, 14), part(1, 24, 27), part(2, 22, 22)],
    );
    // The signed selection retains replacements 41..44 instead of marks
    // 16..19. Retire these in a second authenticated native save.
    let mut restored = base;
    for clock in 41..=44 {
        stroke(&mut restored, (2, clock), (2, clock - 1), 1, false);
    }
    for clock in 20..=22 {
        let left = if clock == 20 { (2, 44) } else { (1, clock - 1) };
        stroke(&mut restored, (1, clock), left, 1, false);
    }
    let signed = crate::legacy::assert_covered_glyph(
        [
            &first.data,
            &previous,
            &raw.data,
            &later.data,
            &partial.data,
            &final_rows.data,
        ],
        [
            old.to_string().as_bytes(),
            new.to_string().as_bytes(),
            fixed.to_string().as_bytes(),
        ],
        &restored.data,
    )
    .unwrap();

    #[cfg(unix)]
    {
        let aliases = (16..=19)
            .map(|clock| (([1; 16], clock), ([2; 16], clock + 25)))
            .collect::<BTreeMap<_, _>>();
        // In the original pair, pen 40 appears after 22 physically
        // but before 20 in the signed selection. Keep that mismatch held.
        let mut append = Writer {
            data: raw.data.clone(),
            ..Writer::default()
        };
        stroke(&mut append, (1, 23), (1, 22), 1, false);
        assert!(changes::covered_append(&raw.data, &append.data, &aliases, &signed).is_none());
        let mut aligned = read(&raw.data);
        aligned.items[&(2, 40)].links.right = (1, 15);
        let before = &aligned.write(&names, &names, 0).unwrap();
        let mut append = Writer {
            data: before.clone(),
            ..Writer::default()
        };
        stroke(&mut append, (1, 23), (1, 22), 1, false);
        assert!(
            changes::rebind_physical(before, &append.data, &aliases, || Some(signed.clone()))
                .is_none()
        );
        let (old, new) = changes::covered_append(before, &append.data, &aliases, &signed).unwrap();
        assert_eq!(old, signed.page());
        let mut expected = live_lines(&old).unwrap();
        let lines = live_lines(&new).unwrap();
        let id = ([1; 16], 23);
        assert!(expected.insert(id, lines[&id]).is_none());
        assert_eq!(lines, expected);
        assert!(changes::covered_append(before, &later.data, &aliases, &signed).is_none());
        assert!(changes::covered_append(before, &append.data, &BTreeMap::new(), &signed).is_none());
        let mut migrated = append.data.clone();
        let at = migrated
            .windows(4)
            .position(|w| w == [0x1f, 1, 1, 0x21])
            .unwrap();
        migrated[at + 2] = 2;
        assert!(
            changes::covered_append(&migrated[..before.len()], &migrated, &aliases, &signed)
                .is_none()
        );
        let mut ambiguous = Writer {
            data: before.clone(),
            ..Writer::default()
        };
        stroke(&mut ambiguous, (1, 23), (1, 14), 1, false);
        assert!(changes::covered_append(before, &ambiguous.data, &aliases, &signed).is_none());
        stroke(&mut append, (1, 24), (1, 23), 1, false);
        assert!(changes::covered_append(before, &append.data, &aliases, &signed).is_none());
    }
}

#[test]
fn covered_alias_rejects_text_and_tree_references() {
    let aliases = BTreeMap::from([(([1; 16], 16), ([2; 16], 41))]);
    let check = |bytes: &[u8]| vacant_covered_pens(bytes, &aliases, &aliases).is_some();
    let heading = |first| {
        let mut w = Writer {
            data: typed_at(2, Some("\n"), true, first),
            ..Writer::default()
        };
        stroke(&mut w, (2, 41), END, 1, true);
        w.data
    };
    // The one-character heading uses the following clock for its style.
    let unrelated = heading(39);
    assert!(check(&unrelated));
    let mut tree = read(&unrelated);
    tree.trees.get_mut(&(0, 11)).unwrap().parent = (1, 16);
    let names = authors(&unrelated).unwrap();
    let dangling = tree.write(&names, &names, 0).unwrap();
    assert!(!check(&heading(40)));
    assert!(!check(&dangling));
}

#[test]
fn covered_alias_does_not_vacate_an_occupied_direct_id() {
    let aliases = BTreeMap::from([(([1; 16], 16), ([2; 16], 41))]);
    let check = |bytes: &[u8]| vacant_covered_pens(bytes, &aliases, &aliases);
    let mut base = page(2);
    stroke(&mut base, (1, 14), END, 1, false);
    stroke(&mut base, (2, 41), (1, 14), 1, true);
    assert!(check(&base.data).is_some());
    let names = authors(&base.data).unwrap();
    let reject = |page: &Page| {
        assert!(check(&page.write(&names, &names, 0).unwrap()).is_none());
    };
    let mut changed = read(&base.data);
    changed.items[&(2, 41)].header[3] = 15;
    reject(&changed);
    changed = read(&base.data);
    changed.items[&(2, 41)].links.deleted = 2;
    reject(&changed);
    let mut moved = read(&base.data);
    if let Value::Line(_, _, origin) = &mut moved.items[&(1, 14)].value {
        *origin = Some((1, 16));
    }
    reject(&moved);
    stroke(&mut base, (1, 16), (1, 14), 1, false);
    assert!(check(&base.data).is_none());
    let mut hidden = read(&base.data);
    hidden.items[&(1, 16)].parent = (0, 90);
    reject(&hidden);
    hidden.items[&(1, 16)] = hidden.items[&(1, 16)].erase([0, 0, 2, 15]);
    reject(&hidden);
}

#[test]
fn archived_label_erases_must_be_pen_records_on_the_surviving_layer() {
    use serde_json::json;
    let item = |clock: u64| json!({"authorUuid":uuid_string([1;16]),"clock":clock});
    let shape = |id: &str, clock| {
        json!({
            "shapeId":id,"kind":"text","props":{},"x":0,"y":1,"rotation":0,
            "version":{"actor":"a","ts":1},"state":"live","renderRevision":"a",
            "rendered":[{"partKey":"glyph:0","contentHash":"x","items":[item(14),item(clock)]}]
        })
    };
    let overlay = json!({"shapes":[shape("a",15),shape("b",16)]}).to_string();
    let layer = (0, 11);
    for (kind, parent, accepted) in [
        (5, layer, true),
        (8, layer, true),
        (15, layer, false),
        (5, ROOT, false),
    ] {
        let mut w = page(0);
        Item {
            header: [0, 0, 1, kind],
            parent,
            links: Links {
                id: (1, 14),
                left: END,
                right: END,
                deleted: 1,
            },
            value: Value::Empty,
        }
        .write(&mut w);
        stroke(&mut w, (1, 15), END, 0, false);
        stroke(&mut w, (1, 16), (1, 15), 0, false);
        let ids = HashSet::from([([1; 16], 14)]);
        assert_eq!(retired(&w.data, &ids).as_ref(), Some(&ids));
        assert_eq!(
            crate::overlay::archived_labels(overlay.as_bytes(), &w.data, None).is_some(),
            accepted,
            "kind {kind}, parent {parent:?}"
        );
    }
    // Compact erases can retain older nested tombstones. The outer
    // range alone must not turn an erased photo into an erased pen.
    let mut w = page(0);
    for (id, kind, deleted) in [(14, 5, 4), (15, 15, 2)] {
        Item {
            header: [0, 0, 1, kind],
            parent: layer,
            links: Links {
                id: (1, id),
                left: END,
                right: END,
                deleted,
            },
            value: Value::Empty,
        }
        .write(&mut w);
    }
    let ids = HashSet::from([([1; 16], 16)]);
    assert_eq!(retired(&w.data, &ids).as_ref(), Some(&ids));
    assert!(!erased_pen_layers(&w.data, &ids).is_some_and(|rows| !rows.is_empty()));
}

#[test]
fn a_direct_translation_keeps_a_complete_browser_shape() {
    use crate::overlay::reconcile_overlay;
    let mut w = page(2);
    stroke(&mut w, (1, 14), END, 0, false);
    stroke(&mut w, (1, 15), (1, 14), 0, false);
    // A single shift rounds differently at 30.0 and 30.1.
    let mut original = w.data;
    let x = original
        .windows(4)
        .rposition(|w| w == 30f32.to_le_bytes())
        .unwrap();
    original[x..x + 4].copy_from_slice(&30.1f32.to_le_bytes());
    let overlay = br#"{"shapes":[{"shapeId":"a","kind":"text","props":{"text":"abc"},"state":"live",
        "x":1,"y":2,"rotation":0,"coordinateSpace":"page","renderRevision":"old","version":{"ts":1,"actor":"a"},
        "rendered":[{"partKey":"a","contentHash":"old","items":[
        {"authorUuid":"01010101-0101-0101-0101-010101010101","clock":14},
        {"authorUuid":"01010101-0101-0101-0101-010101010101","clock":15}]}]}]}"#;
    let table = authors(&original).unwrap();
    let old = read(&original);
    let Value::Line((data, _), ..) = old.items[&(1, 14)].value else {
        unreachable!()
    };
    for case in [
        "uniform",
        "partial",
        "mixed",
        "style",
        "deformed",
        "ambiguous",
        "missing erase",
    ] {
        let mut next = old.clone();
        let mut pens = vec![data.to_vec(); 3];
        for (i, pen) in pens.iter_mut().enumerate() {
            let from = (1, 14 + (i % 2) as u64);
            if i == 2 && case != "ambiguous" || i == 1 && case == "partial" {
                continue;
            }
            if i == 1 && case == "style" {
                pen[7] = 1;
            }
            let x = match (i, case) {
                (1, "deformed") => 256.11f32,
                (1, _) => 30.1f32 + 226.,
                _ => 256.,
            };
            pen[30..34].copy_from_slice(&x.to_le_bytes());
            let id = (2, 16 + i as u64);
            let mut item = old.items[&from];
            if case != "missing erase" {
                next.items.insert(from, item.erase(item.header));
            }
            if i == 1 && case == "mixed" {
                continue;
            }
            item.links.id = id;
            item.links.left = if i == 0 { (1, 15) } else { (2, id.1 - 1) };
            item.value = Value::Line((pen, None), id, Some(from));
            next.items.insert(id, item);
            next.order.push(Record::Item(id));
        }
        let bytes = next.write(&table, &table, 0).unwrap();
        let result = reconcile_overlay(&original, &bytes, overlay).unwrap();
        let shape: serde_json::Value = serde_json::from_slice(&result).unwrap();
        #[cfg(unix)]
        if case == "partial" {
            let mut erased = old.clone();
            let last = erased.items[&(1, 15)];
            erased.items.insert((1, 15), last.erase(last.header));
            let erase = erased.write(&table, &table, 0).unwrap();
            moved_prefix_and_erased_suffix(&original, overlay, &bytes, &erase).unwrap();
        }
        if case == "uniform" {
            let s = &shape["shapes"][0];
            assert_eq!(s["x"], 145.);
            assert_eq!(s["y"], 2.);
            assert_eq!(s["props"]["text"], "abc");
            assert_eq!(s["rendered"][0]["items"][0]["clock"], 16);
            assert_eq!(
                s["rendered"][0]["items"][1]["authorUuid"],
                "02020202-0202-0202-0202-020202020202"
            );
            assert_eq!(s["renderRevision"], "");
            assert_eq!(reconcile_overlay(&bytes, &bytes, &result).unwrap(), result);
            // Xochitl retains the first moveId even if Weft synced in between.
            let mut moved = [data.to_vec(), data.to_vec()];
            let mut erased = next.clone();
            for (clock, pen) in [16, 17].into_iter().zip(&mut moved) {
                let x = if clock == 16 { 482f32 } else { 482.1f32 };
                pen[30..34].copy_from_slice(&x.to_le_bytes());
                let mut item = next.items[&(2, clock)];
                erased.items.insert((2, clock), item.erase(item.header));
                next.items.insert((2, clock), item.erase(item.header));
                let id = (2, clock + 2);
                item.links.id = id;
                item.links.left = (2, id.1 - 1);
                item.value = Value::Line((pen, None), id, Some((1, clock - 2)));
                next.items.insert(id, item);
                next.order.push(Record::Item(id));
            }
            let twice = next.write(&table, &table, 0).unwrap();
            crate::legacy::assert_no_archived_erase(&original, &bytes, overlay);
            crate::legacy::assert_no_archived_erase(&bytes, &twice, &result);
            assert_eq!(
                reconcile_overlay(&bytes, &twice, &result),
                reconcile_overlay(&original, &twice, overlay)
            );
            // Two captures of the same translation can round the browser
            // coordinate differently from a single capture.
            let mut initial: serde_json::Value = serde_json::from_slice(overlay).unwrap();
            initial["shapes"][0]["x"] = 0.04.into();
            let initial = serde_json::to_vec(&initial).unwrap();
            let first = reconcile_overlay(&original, &bytes, &initial).unwrap();
            let steps = reconcile_overlay(&bytes, &twice, &first).unwrap();
            let once = reconcile_overlay(&original, &twice, &initial).unwrap();
            assert_ne!(steps, once);
            assert_eq!(
                crate::ink::live_line_origins(&twice).unwrap(),
                HashMap::from([
                    (([2; 16], 18), ([1; 16], 14)),
                    (([2; 16], 19), ([1; 16], 15))
                ])
            );
            let erased = erased.write(&table, &table, 0).unwrap();
            // Erasing placements 16 and 17 cannot erase the independently
            // moved 18 and 19, even when both moves name the first pens.
            let edits = [
                changes::native_changes(None, &bytes).unwrap(),
                changes::native_changes(Some(&bytes), &twice).unwrap(),
                changes::native_changes(Some(&bytes), &erased).unwrap(),
            ];
            let signed = changes::native_apply(None, &edits).unwrap();
            assert_eq!(live_lines(signed.page()), live_lines(&twice));
            for (a, b) in [(&twice, &erased), (&erased, &twice)] {
                for merged in [
                    merge(&bytes, a, b, false, &[]).unwrap(),
                    merge(&bytes, a, b, true, &[]).unwrap(),
                    crate::ink::desktop_merge(&bytes, a, b).unwrap(),
                ] {
                    assert_eq!(live_lines(&merged), live_lines(signed.page()));
                    assert_eq!(
                        reconcile_overlay(&bytes, &merged, &result),
                        reconcile_overlay(&bytes, &twice, &result)
                    );
                }
            }
            let mut linked: serde_json::Value = serde_json::from_slice(overlay).unwrap();
            let mut arrow = linked["shapes"][0].clone();
            arrow["shapeId"] = "b".into();
            arrow["kind"] = "arrow".into();
            arrow["props"] = serde_json::json!({"weftArrowLinks":[{"toId":"a"}]});
            arrow["rendered"] = serde_json::json!([]);
            linked["shapes"].as_array_mut().unwrap().push(arrow);
            let bound = reconcile_overlay(&original, &bytes, &serde_json::to_vec(&linked).unwrap())
                .unwrap();
            let bound: serde_json::Value = serde_json::from_slice(&bound).unwrap();
            assert_eq!(bound["shapes"].as_array().unwrap().len(), 2);
            assert_eq!(bound["shapes"][0]["shapeId"], "a");
            assert_eq!(bound["shapes"][0]["state"], "detached");
            assert_eq!(bound["shapes"][0]["x"], 1);
            assert_eq!(bound["shapes"][0]["rendered"][0]["items"][0]["clock"], 16);
            assert_eq!(bound["shapes"][1], linked["shapes"][1]);

            // The link is not evidence that a pre-page-space pose is safe.
            linked["shapes"][0]
                .as_object_mut()
                .unwrap()
                .remove("coordinateSpace");
            assert!(crate::ink::desktop_reconcile(
                &original,
                &bytes,
                &serde_json::to_vec(&linked).unwrap()
            )
            .is_none());
            assert_eq!(
                crate::ink::desktop_reconcile(&original, &bytes, overlay).unwrap(),
                result
            );
            let legacy =
                reconcile_overlay(&original, &bytes, &serde_json::to_vec(&linked).unwrap())
                    .unwrap();
            let legacy: serde_json::Value = serde_json::from_slice(&legacy).unwrap();
            assert_eq!(legacy["shapes"], serde_json::json!([linked["shapes"][1]]));
        } else if matches!(case, "partial" | "deformed" | "mixed") {
            let s = &shape["shapes"][0];
            assert_eq!(s["state"], "detached", "{case}");
            assert_eq!(s["x"], 1);
            assert_eq!(s["props"]["text"], "abc");
            assert_eq!(s["renderRevision"], "");
            let part = &s["rendered"][0];
            assert_eq!(part["contentHash"], "");
            let items = part["items"].as_array().unwrap();
            assert_eq!(items[0]["clock"], 16);
            assert_eq!(
                items[0]["authorUuid"],
                "02020202-0202-0202-0202-020202020202"
            );
            match case {
                "partial" => assert_eq!(items[1]["clock"], 15),
                "deformed" => assert_eq!(items[1]["clock"], 17),
                _ => assert_eq!(items.len(), 1),
            }
            assert_eq!(reconcile_overlay(&bytes, &bytes, &result).unwrap(), result);
            // Another move still names the first line, even after a sync.
            let mut item = next.items[&(2, 16)];
            next.items.insert((2, 16), item.erase(item.header));
            let mut pen = data.to_vec();
            pen[30..34].copy_from_slice(&482f32.to_le_bytes());
            let id = (2, 18);
            item.links.id = id;
            item.links.left = if case == "deformed" { (2, 17) } else { (2, 16) };
            item.value = Value::Line((&pen, None), id, Some((1, 14)));
            next.items.insert(id, item);
            next.order.push(Record::Item(id));
            let twice = next.write(&table, &table, 0).unwrap();
            let changed = reconcile_overlay(&bytes, &twice, &result).unwrap();
            assert_eq!(
                changed,
                reconcile_overlay(&original, &twice, overlay).unwrap()
            );
            let changed: serde_json::Value = serde_json::from_slice(&changed).unwrap();
            assert_eq!(changed["shapes"][0]["rendered"][0]["items"][0]["clock"], 18);
        } else if case != "missing erase" {
            assert_eq!(shape["shapes"].as_array().unwrap().len(), 0, "{case}");
        } else {
            assert_eq!(result, overlay);
        }
    }
}

#[cfg(unix)]
fn moved_prefix_and_erased_suffix(
    base: &[u8],
    overlay: &[u8],
    moved: &[u8],
    erased: &[u8],
) -> std::io::Result<()> {
    use crate::{Journal, Vault};
    use serde_json::{json, Value};
    let mut page: Value = serde_json::from_slice(overlay)?;
    let shape = &mut page["shapes"][0];
    let items = shape["rendered"][0]["items"].take();
    shape["props"] = json!({"richText":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"ab"}]}]}});
    shape["rendered"] = json!([
        {"partKey":"glyph:0","items":[items[0]],"contentHash":"a"},
        {"partKey":"glyph:1","items":[items[1]],"contentHash":"b"}
    ]);
    let id = "01234567-89ab-cdef-0123-456789abcdef";
    let key = format!("{id}/ink");
    let obj = format!("{id}/overlay");
    let live = "01".repeat(16);
    let writers = ["02".repeat(16), "03".repeat(16), "04".repeat(16)];
    let mut both = read(moved);
    let last = both.items[&(1, 15)];
    both.items.insert((1, 15), last.erase(last.header));
    let table = authors(moved).unwrap();
    let both = both.write(&table, &table, 0).unwrap();

    // M moves "a", E erases "b", B captures both together, O changes
    // presentation. A slash separates independent writers in delivery
    // order. Consecutive letters are local saves on the same writer.
    let mut results = std::collections::HashMap::new();
    for order in [
        "B", "ME", "EM", "M/E", "E/M", "B/O", "O/B", "BO", "OB", "M/E/O", "M/EO", "ME/O", "MEO",
        "M/O/E", "M/OE", "MO/E", "MOE", "O/M/E", "O/ME", "OM/E", "OME", "E/M/O", "E/MO", "EM/O",
        "EMO", "E/O/M", "E/OM", "EO/M", "EOM", "O/E/M", "O/EM", "OE/M", "OEM",
    ] {
        let dir = tempfile::tempdir()?;
        let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
        log.capture(
            &live,
            [
                Ok((key.clone(), base.to_vec())),
                Ok((obj.clone(), serde_json::to_vec(&page)?)),
            ],
            || Ok(()),
        )?;
        let root = log.initial().unwrap().to_owned();
        let mut attached = false;
        for (writer, group) in writers.iter().zip(order.split('/')) {
            log.attach(writer, crate::Provenance::Editor, Some(&root))?;
            let (mut translated, mut trimmed) = (false, false);
            for change in group.chars() {
                if change == 'O' {
                    let tip = log.head(writer).unwrap();
                    let mut style: Value = serde_json::from_slice(&log.read(&tip, &obj)?.unwrap())?;
                    let shape = &mut style["shapes"][0];
                    shape["opacityVersion"] = json!({"ts":2,"actor":"c"});
                    shape["opacity"] = json!(0.5);
                    shape["browserIndexVersion"] = json!({"ts":3,"actor":"c"});
                    shape["browserIndex"] = json!("a2");
                    log.capture(
                        writer,
                        [Ok((obj.clone(), serde_json::to_vec(&style)?))],
                        || Ok(()),
                    )?;
                    continue;
                }
                // After a prior local erase, moving "a" translates the
                // entire surviving label. A partial move stays detached.
                attached |= trimmed && change == 'M';
                translated |= change == 'M' || change == 'B';
                trimmed |= change == 'E' || change == 'B';
                let ink = if translated && trimmed {
                    &both[..]
                } else if translated {
                    moved
                } else {
                    erased
                };
                log.capture(writer, [Ok((key.clone(), ink.to_vec()))], || Ok(()))?;
                if trimmed {
                    let tip = log.head(writer).unwrap();
                    let local: Value = serde_json::from_slice(&log.read(&tip, &obj)?.unwrap())?;
                    assert_eq!(
                        local["shapes"][0]["props"]["richText"]["content"][0]["content"][0]["text"],
                        "a",
                        "{order}"
                    );
                }
            }
        }
        drop(log);
        let log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
        let tip = log.head(&live).unwrap();
        let result = log.read(&tip, &obj)?.unwrap();
        let doc: Value = serde_json::from_slice(&result)?;
        let shape = &doc["shapes"][0];
        assert_eq!(
            shape["state"],
            if attached { "live" } else { "detached" },
            "{order} {doc}"
        );
        assert_eq!(
            shape["props"]["richText"]["content"][0]["content"][0]["text"],
            "a"
        );
        assert_eq!(shape["rendered"][0]["items"][0]["clock"], 16);
        assert_eq!(shape["rendered"].as_array().unwrap().len(), 1);
        let ink = log.read(&tip, &key)?.unwrap();
        assert_eq!(live_lines(&ink).unwrap().len(), 1);
        let styled = order.contains('O');
        if styled {
            assert_eq!(shape["opacity"], 0.5);
            assert_eq!(shape["opacityVersion"], json!({"ts":2,"actor":"c"}));
            assert_eq!(shape["browserIndex"], "a2");
            assert_eq!(shape["browserIndexVersion"], json!({"ts":3,"actor":"c"}));
        }
        assert_eq!(
            shape["x"].as_f64(),
            Some(if attached { 145. } else { 1. }),
            "{order}"
        );
        // A directly published overlay keeps the writer's JSON key order.
        let result = if attached {
            serde_json::to_vec(&doc)?
        } else {
            result
        };
        let previous = results
            .entry((styled, attached))
            .or_insert_with(|| result.clone());
        assert_eq!(&result, previous, "{order}");
    }
    Ok(())
}

#[test]
fn trailing_pen_attribute_survives_merge_and_changes_the_projection() {
    let mut base = page(0);
    let id = (1, 14);
    stroke(&mut base, id, END, 0, false);
    let table = authors(&base.data).unwrap();
    let mut scene = read(&base.data);
    let Value::Line((_, attribute), ..) = &mut scene.items.get_mut(&id).unwrap().value else {
        unreachable!()
    };
    *attribute = Some(123);
    let mut extended = scene.write(&table, &table, 0).unwrap();
    assert!(extended.ends_with(&[0x84, 1, 123, 0, 0, 0]));
    assert_ne!(
        live_lines(&base.data).unwrap(),
        live_lines(&extended).unwrap()
    );
    let mut other = page(2);
    stroke(&mut other, (2, 15), END, 1, false);
    let empty = page(0).data;
    for (a, b) in [(&extended, &other.data), (&other.data, &extended)] {
        let bytes = merge(&empty, a, b, true, &[]).unwrap();
        assert!(read(&bytes).items[&id].value == scene.items[&id].value);
    }
    let tag = extended.len() - 6;
    extended[tag] = 0x85;
    assert!(merge(&empty, &extended, &other.data, true, &[]).is_none());
}

#[test]
fn writer_and_observed_merges_keep_identical_bytes_and_projection_ids() {
    let mut base = page(0);
    let first = (1, 14);
    stroke(&mut base, first, END, 0, false);
    for erased in [false, true] {
        let mut draft = page(2);
        let mut head = page(3);
        stroke(&mut draft, first, END, 0, erased);
        stroke(&mut head, first, END, 0, false);
        for color in 0..=13 {
            let id = (2, 15 + color as u64);
            let left = if color == 0 { first } else { (2, id.1 - 1) };
            stroke(&mut draft, id, left, color, false);
            stroke(&mut head, id, left, color, false);
        }
        let merged = merge(&base.data, &draft.data, &head.data, false, &[]).unwrap();
        assert_eq!(
            merge(&base.data, &draft.data, &head.data, true, &[]).unwrap(),
            merged
        );
        let fast = observe_from(&base.data, &head.data, &draft.data);
        if erased {
            assert!(fast.is_none());
        } else {
            assert_eq!(fast.unwrap().finish().unwrap(), merged);
        }
        assert_eq!(
            merge(&base.data, &draft.data, &merged, true, &[]).unwrap(),
            merged
        );
        let lines = live_lines(&merged).unwrap();
        assert_eq!(lines.len(), if erased { 28 } else { 29 });
        for source in [&draft, &head] {
            for (id, value) in live_lines(&source.data).unwrap() {
                if id.1 != 14 {
                    assert_eq!(lines.get(&id), Some(&value));
                }
            }
        }
    }
}

#[test]
fn same_author_may_replay_but_cannot_reuse_a_clock() {
    let base = page(0).data;
    let mut draft = page(2);
    let mut conflict = page(2);
    stroke(&mut draft, (2, 14), END, 0, false);
    stroke(&mut conflict, (2, 14), END, 1, false);
    assert_eq!(
        merge(&base, &draft.data, &draft.data, false, &[]).unwrap(),
        draft.data
    );
    for observed in [true, false] {
        assert!(merge(&base, &draft.data, &conflict.data, observed, &[]).is_none());
    }
    assert!(observe_from(&base, &draft.data, &conflict.data).is_none());
    assert_eq!(
        observe_from(&base, &base, &draft.data)
            .unwrap()
            .finish()
            .unwrap(),
        draft.data
    );
    assert!(merge(&base, &draft.data, &conflict.data, false, &[]).is_none());
    for cut in 1..draft.data.len() {
        let bytes = &draft.data[..cut];
        if !super::super::framed(bytes) {
            assert!(merge(&base, bytes, &conflict.data, false, &[]).is_none());
        }
    }
}

#[cfg(unix)]
#[test]
fn confirmed_opaque_ink_can_keep_recording_without_installing_it() -> std::io::Result<()> {
    use crate::{Journal, Provenance, Vault};
    let id = "22222222-2222-4222-8222-222222222222";
    let key = format!("{id}/ink");
    let overlay = format!("{id}/overlay");
    let content = format!(r#"{{"fileType":"notebook","pages":["{id}"]}}"#);
    let empty = br#"{"shapes":[]}"#;
    let (scope, editor, stock) = ("01".repeat(16), "02".repeat(16), "03".repeat(16));
    let scene = |held: bool, next: Option<Key>| {
        let mut w = page(2);
        stroke(&mut w, (1, 14), END, 0, false);
        stroke(&mut w, (2, 15), END, 0, true);
        if held {
            // An older writer continued past the 48-bit native clock limit.
            stroke(&mut w, (2, 1 << 48), (2, 15), 0, true);
            stroke(&mut w, (2, (1 << 48) + 1), (2, 1 << 48), 0, true);
        }
        if let Some(id) = next {
            stroke(&mut w, id, (1, 14), 1, false);
        }
        w.data
    };
    let original = scene(true, None);
    assert!(crate::ink::framed(&original));
    assert!(live_lines(&original).is_none());
    let record = |j: &mut Journal, writer, bytes: &[u8]| {
        j.capture(writer, [Ok((key.clone(), bytes.to_vec()))], || Ok(()))
    };
    for held in [true, false] {
        let dir = tempfile::tempdir()?;
        let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
        let mut j = open()?;
        j.capture(
            &scope,
            [
                Ok(("content".into(), content.as_bytes().to_vec())),
                Ok((key.clone(), original.clone())),
                Ok((overlay.clone(), empty.to_vec())),
            ],
            || Ok(()),
        )?;
        let pin = j.initial().unwrap().to_owned();
        j.attach(&editor, Provenance::Editor, Some(&pin))?;
        j.attach(&stock, Provenance::Stock, Some(&pin))?;
        j.confirm(&j.inventory())?;
        record(&mut j, &editor, &original)?;
        assert_eq!(j.ids().len(), 1);
        assert!(j.fully_confirmed() && j.pending_keys().contains(&key));
        assert!(j.log().retained_original(&pin, &key));
        assert!(!j.log().retained_original(&pin, &overlay));
        assert!(!j.log().retained_original("", &key));
        assert!(j.delivery(&editor, false)?.is_none());

        // A writer may preserve the unsupported rows or rewrite a complete
        // readable scene. Only the latter can resume native delivery.
        let edited = scene(held, Some((1, 16)));
        record(&mut j, &editor, &edited)?;
        assert!(!j.fully_confirmed());
        j.confirm(&j.inventory())?;
        for writer in [&editor, &stock] {
            let delivery = j.delivery(writer, false)?.unwrap();
            assert_eq!(delivery.keys.contains(&key), !held);
            if held {
                assert!(delivery.keys.is_empty());
                j.stage_delivery(&delivery)?;
                j.finish_delivery(&delivery, || Ok(()))?;
            }
        }
        drop(j);
        let mut j = open()?;
        record(&mut j, &editor, &edited)?;
        record(&mut j, &stock, &original)?;
        assert_eq!(j.ids().len(), 2);
        assert!(j.fully_confirmed());
        assert_eq!(j.pending_keys().contains(&key), held);
        assert!(j.verify_entry("", &key, &edited)?);
        assert!(j.verify_entry("", &overlay, empty)?);
        assert!(j.verify_entry(&pin, &key, &original)?);

        // A different edit against the old physical page must not replace
        // the first edit. Both exact observations remain recoverable.
        let other = scene(true, Some((1, 17)));
        record(&mut j, &stock, &other)?;
        assert_eq!(j.ids().len(), 3);
        assert!(!j.log().retained_original(&pin, &key));
        j.confirm(&j.inventory())?;
        assert!(j.fully_confirmed() && j.pending_keys().contains(&key));
        assert!(j.read("", &key).is_err());
        assert!(j.verify_entry(&j.ids()[1], &key, &edited)?);
        assert!(j.verify_entry(&j.head(&editor).unwrap(), &key, &edited)?);
        assert!(j.verify_entry(&j.head(&stock).unwrap(), &key, &other)?);
        assert!(j.verify_entry(&pin, &key, &original)?);
    }
    Ok(())
}

#[cfg(unix)]
#[test]
fn interrupted_compact_erase_keeps_subsequent_tablet_pens() -> std::io::Result<()> {
    use crate::{Journal, Provenance, Vault};

    let dir = tempfile::tempdir()?;
    let vault = Vault::new(&[1; 16], &[2; 32]).unwrap();
    let (scope, writer) = ("01".repeat(16), "02".repeat(16));
    let key = "00000000-0000-0000-0000-000000000001/ink";
    let capture = |log: &mut Journal, who: &str, page: &[u8]| {
        log.capture(who, [Ok((key.into(), page.to_vec()))], || Ok(()))
    };
    let mut draws = page(2);
    for t in 14..=18 {
        stroke(
            &mut draws,
            (2, t),
            if t == 14 { END } else { (2, t - 1) },
            1,
            false,
        );
    }
    let pen = read(&draws.data).items[&(2, 14)];
    let erase = |w: &mut Writer, kind, id, left, right, deleted| {
        Item {
            header: [0, 0, 2, kind],
            parent: pen.parent,
            links: Links {
                id: (2, id),
                left,
                right,
                deleted,
            },
            value: Value::Empty,
        }
        .write(w)
    };
    let erased = |n, left| {
        let mut w = page(2);
        erase(&mut w, 5, 14, END, END, 4);
        erase(&mut w, 5, 18, left, END, n);
        w
    };
    let prior = erased(1, (2, 17)).data;
    let write = |mut w: Writer, author, count: u64| {
        erase(&mut w, 8, 22, (2, 21), END, 2);
        erase(&mut w, 5, 24, (2, 23), END, 2);
        erase(&mut w, 5, 26, (2, 21), (2, 22), 1);
        let mut left = (2, 25);
        let Value::Line(data, ..) = pen.value else {
            unreachable!()
        };
        for t in 27..27 + count {
            let id = (author, t);
            Item {
                links: Links {
                    id,
                    left,
                    ..pen.links
                },
                value: Value::Line(data, ROOT, None),
                ..pen
            }
            .write(&mut w);
            left = id;
        }
        erase(&mut w, 5, 27 + count, left, END, 1);
        w.data
    };
    let new = || erased(4, (2, 17));
    let after = write(new(), 2, 6);
    let stage = |dir: &std::path::Path| -> std::io::Result<_> {
        let mut log = Journal::open(dir, vault.clone())?;
        capture(&mut log, &scope, &page(2).data)?;
        let root = log.initial().unwrap().to_owned();
        log.attach(&writer, Provenance::Editor, Some(&root))?;
        capture(&mut log, &writer, &draws.data)?;
        capture(&mut log, &writer, &prior)?;
        log.confirm(&log.inventory())?;
        let pending = log.delivery(&writer, false)?.unwrap();
        let target = log.read(&pending.source, key)?.unwrap();
        assert_ne!(prior, target);
        assert!(log.verify_entry(&pending.parent, key, &prior)?);
        log.stage_delivery(&pending)?;
        Ok((pending, target))
    };
    let (pending, target) = stage(dir.path())?;
    let mut log = Journal::open(dir.path(), vault.clone())?;
    let receipt = log.delivery(&writer, true)?.unwrap();
    assert!(receipt == pending);
    assert!(extended_parent(&prior, &target, &after).is_none());
    // A layer definition and its tree entry can outlive membership in the
    // visible drawing. Counting records alone would accept six hidden pens.
    let detach = |bytes: &[u8]| {
        let mut without = HEADER.to_vec();
        for row in scene::rows(bytes).filter(|row| row[7] != 4) {
            without.extend(row);
        }
        without
    };
    let detached = detach(&target);
    let checkpoint =
        changes::native_apply(None, &[changes::native_changes(None, &detached).unwrap()]).unwrap();
    assert_eq!(live_lines(&after).unwrap().len(), 6);
    assert!(live_lines(&detach(&after)).unwrap().is_empty());
    assert!(checkpoint
        .coalesced_parent(&detach(&prior), &detach(&after))
        .is_none());

    assert!(!log.continued_ink(&receipt, key, &after)?);
    let mut renamed = after.clone();
    let name = renamed.windows(7).position(|r| r == b"Layer 1").unwrap();
    renamed[name + 6] = b'2';
    let mut changed_info = after.clone();
    let info = scene::rows(&after).find(|row| row[7] == 10).unwrap();
    let offset = after
        .windows(info.len())
        .position(|row| row == info)
        .unwrap();
    changed_info[offset + 9] += 1;
    assert!(changes::native_hash(&changed_info).is_some());
    for other in [
        changed_info,
        renamed,
        write(erased(4, (2, 16)), 2, 6),
        write(new(), 1, 6),
        write(new(), 2, 0),
        draws.data.clone(),
    ] {
        assert!(log.continued_ink(&receipt, key, &other).is_err());
    }
    assert!(log.delivery(&writer, true)?.as_ref() == Some(&receipt));
    log.cancel_continued_ink(&receipt, key, &after)?;
    assert!(log.continued_ink(&receipt, key, &after).is_err());
    capture(&mut log, &writer, &after)?;
    let latest = log.ids().last().unwrap().clone();
    assert!(log.live_range(&scope, &pending.source, &latest));
    assert!(log.verify_entry(&log.head(&writer).unwrap(), key, &after)?);
    let expected = live_lines(&after).unwrap();
    assert_eq!(expected.len(), 6);
    for pin in [latest.as_str(), ""] {
        let projected = log.read(pin, key)?.unwrap();
        assert_eq!(live_lines(&projected).unwrap(), expected);
        assert_eq!(live_line_origins(&projected), live_line_origins(&after));
    }

    // A competing save with a pen in the physical erase range invalidates
    // the old proof, even after the newer history is fully confirmed.
    let other = tempfile::tempdir()?;
    let (pending, target) = stage(other.path())?;
    let mut log = Journal::open(other.path(), vault.clone())?;
    // This proof was valid before the worker released the journal lock.
    assert!(!log.continued_ink(&pending, key, &after)?);
    let mut rival = Writer {
        data: target,
        ..Writer::default()
    };
    stroke(&mut rival, (2, 20), (2, 18), 2, false);
    capture(&mut log, &scope, &rival.data)?;
    log.confirm(&log.inventory())?;
    assert!(log.fully_confirmed());
    assert!(log.continued_ink(&pending, key, &after).is_err());
    assert!(log.cancel_continued_ink(&pending, key, &after).is_err());
    assert!(log.delivery(&writer, true)?.as_ref() == Some(&pending));
    assert!(live_lines(&log.read("", key)?.unwrap())
        .unwrap()
        .contains_key(&([2; 16], 20)));
    Ok(())
}

#[cfg(unix)]
#[test]
fn interrupted_ink_accepts_only_an_independent_pen_chain() {
    use changes::{installed_tail, native_apply, native_changes};

    let mut installed = page(2);
    stroke(&mut installed, (1, 14), END, 0, false);
    let before = installed.data.clone();
    let checkpoint = |bytes| native_apply(None, &[native_changes(None, bytes).unwrap()]).unwrap();
    let signed = checkpoint(&before);
    let tail = |actor, first, deleted| {
        let mut w = Writer {
            data: before.clone(),
            ..Writer::default()
        };
        Item {
            header: [0, 0, 2, 5],
            parent: (0, 11),
            links: Links {
                id: (2, first),
                left: (1, 14),
                right: END,
                deleted,
            },
            value: Value::Empty,
        }
        .write(&mut w);
        let end = first + u64::from(deleted);
        stroke(&mut w, (actor, end), (2, end - 1), 1, false);
        w.data
    };
    let mut saved = tail(2, 15, 3);
    let test =
        |observed: &[u8]| installed_tail(&before, observed, &signed, &signed, [&before, &before]);
    let proof = test(&saved).unwrap();
    assert_eq!(proof.ids.len(), 4);
    assert_eq!(live_lines(proof.merged.page()).unwrap().len(), 2);
    assert!(test(&before).is_none());
    assert!(test(&saved[..saved.len() - 1]).is_none());
    assert!(test(&tail(1, 15, 3)).is_none());
    // A live mark inside the compact run may occur only on the old
    // physical copy or in intervening changes, hidden from the target.
    stroke(&mut installed, (2, 16), (1, 14), 1, false);
    let occupied = &installed.data;
    assert!(installed_tail(&before, &saved, &signed, &signed, [occupied, &before]).is_none());
    assert!(installed_tail(
        &before,
        &saved,
        &signed,
        &checkpoint(occupied),
        [&before, &before]
    )
    .is_none());
    let mut other = page(2);
    stroke(&mut other, (1, 14), END, 2, false);
    saved[..before.len()].copy_from_slice(&other.data);
    assert!(test(&saved).is_none());
}

#[cfg(unix)]
#[test]
fn only_an_erase_of_new_ink_identifies_the_installed_page() {
    let draw = |old, new| {
        let mut w = page(2);
        stroke(&mut w, (1, 14), END, 0, old);
        if let Some(erased) = new {
            stroke(&mut w, (2, 15), (1, 14), 1, erased);
        }
        w.data
    };
    let parent = draw(false, None);
    let target = draw(false, Some(false));
    let erased = draw(false, Some(true));
    assert!(erased_new(&parent, &target, &erased).is_some());
    assert!(erased_new(&parent, &target, &draw(true, Some(false))).is_none());
    assert!(erased_new(&parent, &target, &draw(true, Some(true))).is_none());
    assert!(erased_new(&parent, &target, &parent).is_none());
    let mut dup = page(2);
    stroke(&mut dup, (1, 14), END, 0, false);
    stroke(&mut dup, (2, 15), (1, 14), 1, false);
    stroke(&mut dup, (2, 15), (1, 14), 1, false);
    let suffix = &dup.data[target.len()..];
    assert!(erased_new(&parent, &dup.data, &[erased.as_slice(), suffix].concat()).is_none());
    assert!(erased_new(&parent, &target, &erased[..erased.len() - 1]).is_none());
}

#[test]
fn a_cloned_pen_needs_a_known_writer_and_unclaimed_clock() {
    let base = page(0).data;
    let mark = |color, deleted| {
        let mut p = page(0);
        stroke(&mut p, (1, 14), END, color, deleted);
        p.data
    };
    let a = mark(0, false);
    let b = mark(1, false);
    let plain = Origin::Replica {
        scope: [7; 32],
        raw: false,
        bare: true,
    };
    for origin in [
        Origin::Writer,
        Origin::Mirror,
        Origin::Replica {
            scope: [7; 32],
            raw: false,
            bare: false,
        },
    ] {
        assert!(super::merge(&base, &a, &b, origin, &[]).is_none());
    }
    let erase = mark(0, true);
    assert!(super::merge(&base, &erase, &b, plain, &[]).is_none());
    assert!(super::merge(&base, &a, &erase, plain, &[]).is_none());
    assert_eq!(super::merge(&base, &a, &a, plain, &[]).unwrap(), a);
    let both = super::merge(&base, &a, &b, plain, &[]).unwrap();
    assert_eq!(live_lines(&both).unwrap().len(), 2);
    assert_eq!(super::merge(&base, &a, &b, plain, &[]).unwrap(), both);
}

#[test]
fn an_unmatched_erase_cannot_hide_a_new_or_restored_line() {
    let base = page(0).data;
    let mut erased = page(0);
    let mut restored = page(0);
    stroke(&mut erased, (1, 14), END, 0, true);
    stroke(&mut restored, (1, 14), END, 1, false);
    for (draft, head) in [
        (&erased.data, &restored.data),
        (&restored.data, &erased.data),
    ] {
        assert!(observe_from(&base, head, draft).is_none());
        assert!(merge(&base, draft, head, true, &[]).is_none());
    }
    assert!(observe_from(&erased.data, &base, &restored.data).is_none());
    assert!(merge(&erased.data, &restored.data, &base, true, &[]).is_none());
    let historical = || {
        let mut pending = observe_from(&base, &base, &restored.data).unwrap();
        assert!(pending.check(&erased.data));
        pending
    };
    assert!(historical().finish().is_none());
    let mut confirmed = historical();
    assert!(confirmed.check(&restored.data));
    assert!(live_lines(&confirmed.finish().unwrap()).unwrap().is_empty());
    let mut later = page(2);
    stroke(&mut later, (1, 14), END, 0, true);
    stroke(&mut later, (2, 15), (1, 14), 2, false);
    assert!(observe_from(&erased.data, &restored.data, &later.data).is_none());
    let out = merge(&erased.data, &later.data, &restored.data, true, &[]).unwrap();
    assert_eq!(live_lines(&out).unwrap().len(), 2);
}

#[test]
fn a_restored_head_can_keep_an_independent_observed_stroke() {
    let mut live = page(2);
    stroke(&mut live, (2, 14), END, 0, true);
    stroke(&mut live, (2, 15), (2, 14), 1, false);
    let mut imported = page(3);
    stroke(&mut imported, (2, 14), END, 3, false);
    let mut history = page(2);
    stroke(&mut history, (2, 14), END, 0, false);
    let mut page = observe_from(&live.data, &live.data, &imported.data).unwrap();
    assert!(page.check(&history.data));
    let merged = page.finish().unwrap();
    let lines = live_lines(&merged).unwrap();
    assert_eq!(lines.len(), 2);
    assert!(lines.contains_key(&([3; 16], 14)));
    assert!(lines.contains_key(&([2; 16], 15)));
    assert_eq!(
        merge(&live.data, &imported.data, &live.data, true, &[]).unwrap(),
        merged
    );
}

#[test]
fn only_proven_undo_may_remove_an_omitted_stroke() {
    let mut base = page(0);
    let first = (1, 14);
    stroke(&mut base, first, END, 0, false);
    let draft = page(0).data;
    let mut live = page(2);
    stroke(&mut live, first, END, 0, false);
    stroke(&mut live, (2, 15), first, 1, false);
    assert_eq!(
        merge(&base.data, &draft, &live.data, true, &[]).unwrap(),
        live.data
    );
    let erased = merge(&base.data, &draft, &live.data, false, &[]).unwrap();
    assert_eq!(
        erased,
        merge(&base.data, &live.data, &draft, false, &[]).unwrap()
    );
    assert!(merge_recording(
        &base.data,
        &live.data,
        &draft,
        Origin::Writer,
        (&[], None),
        &mut Vec::new(),
        false
    )
    .is_none());
    assert_eq!(read(&erased).items[&first].links.deleted, 1);
    assert_eq!(live_lines(&erased).unwrap().len(), 1);
}

#[test]
fn the_root_cannot_be_attached_as_a_child() {
    let base = page(0).data;
    let mut draft = page(2);
    Item {
        header: [0, 1, 1, 4],
        parent: (0, 11),
        links: Links {
            id: (2, 14),
            left: END,
            right: END,
            deleted: 0,
        },
        value: Value::Group(ROOT),
    }
    .write(&mut draft);
    assert!(merge(&base, &draft.data, &base, true, &[]).is_none());
}

#[test]
fn layer_erase_detaches_old_ink_but_cannot_hide_a_fresh_projection() {
    let mut original = page(0);
    stroke(&mut original, (1, 14), END, 0, false);
    let mut erased = read(&original.data);
    let link = erased.items.get_mut(&(0, 13)).unwrap();
    *link = link.erase(link.header);
    let table = authors(&original.data).unwrap();
    let erased = erased.write(&table, &table, 0).unwrap();
    assert!(live_lines(&erased).unwrap().is_empty());
    let mut draft = page(2);
    stroke(&mut draft, (1, 14), END, 0, false);
    stroke(&mut draft, (2, 15), (1, 14), 3, false);
    for (a, b) in [(&draft.data, &erased), (&erased, &draft.data)] {
        let out = merge(&original.data, a, b, false, &[]).unwrap();
        assert_eq!(live_lines(&out).unwrap().len(), 2);
    }
}

fn typed(writer: u8, word: Option<&str>, heading: bool) -> Vec<u8> {
    typed_at(writer, word, heading, 14)
}

fn typed_at(writer: u8, word: Option<&str>, heading: bool, first: u64) -> Vec<u8> {
    let mut w = page(writer);
    w.frame(&[0, 1, 1, 7], |w| {
        w.key(0x1f, END);
        w.sub(0x2c, |w| {
            w.sub(0x1c, |w| {
                w.sub(0x1c, |w| {
                    w.var(1);
                    w.sub(12, |w| {
                        Links {
                            id: (2, first),
                            left: END,
                            right: END,
                            deleted: word.is_none().into(),
                        }
                        .write(w);
                        let Some(word) = word else { return };
                        w.sub(0x6c, |w| {
                            w.var(word.len() as u64);
                            w.data.push(1);
                            w.data.extend(word.as_bytes())
                        });
                    })
                })
            });
            w.sub(0x2c, |w| {
                w.sub(0x1c, |w| {
                    w.var(heading.into());
                    if heading {
                        w.key(0, (2, first));
                        w.key(0x1f, (2, first + 1));
                        w.sub(0x2c, |w| w.data.extend([17, 2]));
                    }
                })
            });
        });
        w.sub(0x3c, |w| w.data.extend([0; 16]));
        w.data.push(0x44);
        w.data.extend(710f32.to_le_bytes());
    });
    w.data
}

#[test]
fn projections_follow_parent_anchor_and_text_layout() {
    let lines = |word: &str, x: u8, clock: u64| {
        let bytes = typed(2, Some(word), false);
        let table = authors(&bytes).unwrap();
        let origin = [0x24, 0, 0, x, 0x40];
        let mut scene = read(&bytes);
        let fields = &mut scene.layers.get_mut(&(0, 11)).unwrap().fields;
        for (code, value) in [
            (0x7c, Field::Ref((0, LIMIT + 1))),
            (0x8c, Field::Raw(&[0x21, 2])),
            (0x9c, Field::Raw(&[0x24, 0, 0, 0, 0])),
            (0xac, Field::Raw(&origin)),
        ] {
            fields.insert(
                code,
                Register {
                    stamp: (1, clock),
                    value,
                },
            );
        }
        let mut w = Writer {
            data: scene.write(&table, &table, 0).unwrap(),
            ..Writer::default()
        };
        stroke(&mut w, (1, 21), END, 0, false);
        w.data
    };
    let bytes = lines("text", 0, 19);
    let before = live_lines(&bytes).unwrap();
    assert_eq!(before.len(), 1);
    assert_eq!(before, live_lines(&lines("text", 0, 20)).unwrap());
    assert_ne!(before, live_lines(&lines("text", 1, 20)).unwrap());
    assert_ne!(before, live_lines(&lines("text\nmore", 0, 20)).unwrap());
}

#[test]
fn heading_and_deleted_opener_conflict_in_both_directions() {
    let base = typed(2, Some("\n"), false);
    let heading = typed(2, Some("\n"), true);
    let erased = typed(2, None, false);
    for observed in [true, false] {
        assert!(merge(&base, &heading, &base, observed, &[]).is_some());
        assert!(merge(&base, &erased, &base, observed, &[]).is_some());
        assert!(merge(&base, &heading, &erased, observed, &[]).is_none());
        assert!(merge(&base, &erased, &heading, observed, &[]).is_none());
    }
}

#[test]
fn text_keeps_unicode_ids_and_rejects_reuse_inside_a_run() {
    let base = page(0).data;
    let a = typed(2, Some("A🖋B"), false);
    let b = typed(3, Some("other"), false);
    let merged = merge(&base, &a, &b, true, &[]).unwrap();
    let parsed = read(&merged);
    let text = parsed.text.unwrap();
    assert!(text
        .targets(HashSet::from([(3, 16), (2, 18)]), false)
        .is_some());
    // QString occupies two native clocks for a supplementary scalar.
    assert!(text.targets(HashSet::from([(3, 17)]), false).is_some());
    assert!(text.targets(HashSet::from([(3, 18)]), false).is_none());
    assert_eq!(merge(&base, &a, &merged, true, &[]).unwrap(), merged);
    assert!(merge(&base, &a, &typed(2, Some("xxx"), false), true, &[]).is_none());
    let mut ink = page(2);
    stroke(&mut ink, (2, 15), END, 0, false);
    assert!(merge(&base, &a, &ink.data, true, &[]).is_none());
}

#[cfg(unix)]
fn photo_png() -> Vec<u8> {
    hex::decode("89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc0000003010100c9fe92ef0000000049454e44ae426082").unwrap()
}

fn photo() -> Vec<u8> {
    let mut w = page(2);
    // Registration and placement from a browser photo insert.
    w.data.extend(hex::decode(concat!(
        "610000000003030e1c5c000000010c56000000000000de00000040a0000000000000011c320000001f020e",
        "2c2a000000280164653030303030302d303030302d343030302d613030302d3030303030303030303030312e706e67",
        "2c0a0000001f020e2c020000001100",
        "9b0000000002020f1f000b2f020f3f00004f000054000000006c85000000071c180000001f020e2c10000000",
        "000000de00000040a0000000000000012f020f3c41000000100000000000009643000000000000000000004843",
        "000096430000803f0000000000004843000016440000803f0000803f0000000000001644000000000000803f",
        "4c1900000006000000000100000002000000020000000300000000000000"
    )).unwrap());
    w.data
}

#[cfg(unix)]
#[test]
fn photo_marker_requires_its_original_page_and_no_conflicting_image() -> std::io::Result<()> {
    check_marker_owner("tombstone")?;
    check_marker_owner("deleted")
}

#[cfg(unix)]
fn check_marker_owner(suffix: &str) -> std::io::Result<()> {
    use crate::{log::Batch, Journal, Vault};
    use sha2::{Digest, Sha256};
    const DOC: &str = "11111111-1111-4111-8111-111111111111";
    const PAGE: &str = "22222222-2222-4222-8222-222222222222";
    const NAME: &str = "de000000-0000-4000-a000-000000000001.png";
    let ink = format!("{PAGE}/ink");
    let content = format!(r#"{{"fileType":"notebook","pages":["{PAGE}"]}}"#);
    let path = format!("{DOC}/{PAGE}/{NAME}.{suffix}");
    let key = format!("native/{}", Vault::id(path.as_bytes()));
    let envelope = |payload: &[u8]| {
        let mut value = vec![1];
        value.extend((path.len() as u32).to_le_bytes());
        value.extend(Sha256::digest(payload));
        value.extend(path.as_bytes());
        value.extend(payload);
        value
    };
    let good = envelope(&[]);
    for case in [
        "valid",
        "placement",
        "asset",
        "case collision",
        "missing ink",
        "bad prior digest",
        "unknown",
        "stale",
        "wrong page",
        "stale owner",
        "hidden",
    ] {
        let dir = tempfile::tempdir()?;
        let mut j = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
        let mut batch = Batch::default();
        let mut original = page(0);
        stroke(&mut original, (1, 14), END, 0, false);
        let scene = if case == "placement" {
            photo()
        } else {
            original.data
        };
        let mut value = if case == "unknown" {
            envelope(b"unknown")
        } else {
            good.clone()
        };
        if case == "bad prior digest" {
            value[5] ^= 1;
        }
        let catalogue = if case == "wrong page" || case == "stale owner" {
            content.replace(PAGE, DOC)
        } else {
            content.clone()
        };
        batch
            .put("document".into(), None, Some(DOC.as_bytes().to_vec()))
            .unwrap();
        batch
            .put("content".into(), None, Some(catalogue.as_bytes().to_vec()))
            .unwrap();
        if case != "missing ink" {
            batch.put(ink.clone(), None, Some(scene.clone())).unwrap();
        }
        if case != "valid" {
            batch.put(key.clone(), None, Some(value)).unwrap();
        }
        if case == "asset" || case == "case collision" {
            let name = if case == "case collision" {
                NAME.to_uppercase()
            } else {
                NAME.to_owned()
            };
            batch
                .put(format!("{PAGE}/{name}"), None, Some(photo_png()))
                .unwrap();
        }
        j.publish("edit", batch)?;
        let update = |j: &mut Journal, key: &str, value: Option<Vec<u8>>| -> std::io::Result<()> {
            let mut batch = Batch::default();
            batch.put(key.into(), j.read("", key)?, value).unwrap();
            j.publish("edit", batch)?;
            Ok(())
        };
        match case {
            "unknown" | "bad prior digest" => update(&mut j, &key, Some(good.clone()))?,
            "stale" => {
                update(&mut j, &ink, None)?;
                update(&mut j, &ink, Some(scene))?;
            }
            "stale owner" => update(&mut j, "content", Some(content.as_bytes().to_vec()))?,
            "hidden" => update(&mut j, &key, Some(envelope(b"new")))?,
            _ => (),
        }
        if case != "valid" {
            assert!(j.log().pending().contains(&key), "{case}");
            assert!(j.pending_keys().contains(&key), "{case}");
        } else {
            let writer = "03".repeat(16);
            j.attach(&writer, crate::Provenance::Editor, None)?;
            j.capture(&writer, [Ok((key.clone(), good.clone()))], || Ok(()))?;
            assert!(j.pending_keys().is_empty());
            let mut next = page(0);
            stroke(&mut next, (1, 14), END, 0, false);
            stroke(&mut next, (1, 15), (1, 14), 0, false);
            update(&mut j, &ink, Some(next.data))?;
            assert!(j.pending_keys().is_empty());
            let (checkpoint, objects) = j.log().checkpoint(&[4; 32], 0).unwrap();
            let mut resumed = crate::log::Log::new(Vault::new(&[1; 16], &[2; 32]).unwrap());
            resumed.resume(&checkpoint.id, &objects).unwrap();
            assert!(resumed.pending().is_empty());
            // A fresh assignment must invalidate the cached classification.
            update(&mut j, &format!("{PAGE}/{NAME}"), Some(photo_png()))?;
            assert!(j.pending_keys().contains(&key));
        }
    }
    Ok(())
}

#[cfg(unix)]
#[test]
fn photo_marker_preserves_a_previously_observed_unreferenced_png() -> std::io::Result<()> {
    check_retained_png("tombstone")?;
    check_retained_png("deleted")
}

#[cfg(unix)]
fn check_retained_png(suffix: &str) -> std::io::Result<()> {
    use crate::{
        log::{Batch, Log, WriteContext},
        Journal, Provenance, Vault,
    };
    use sha2::{Digest, Sha256};
    let doc = "11111111-1111-4111-8111-111111111111";
    let owner = "22222222-2222-4222-8222-222222222222";
    let ink = format!("{owner}/ink");
    let photo_key = format!("{owner}/de000000-0000-4000-a000-000000000001.png");
    let path = format!("{doc}/{photo_key}.{suffix}");
    let key = format!("native/{}", Vault::id(path.as_bytes()));
    let mut marker = vec![1];
    marker.extend((path.len() as u32).to_le_bytes());
    marker.extend(Sha256::digest([]));
    marker.extend(path.as_bytes());
    let writer = "02".repeat(16);
    let vault = || Vault::new(&[1; 16], &[2; 32]).unwrap();
    for case in ["external", "inline", "concurrent", "invalid", "removal"] {
        let dir = tempfile::tempdir()?;
        let mut j = Journal::open(dir.path(), vault())?;
        let mut initial = Batch::default();
        let content = format!(r#"{{"fileType":"notebook","pages":["{owner}"]}}"#);
        initial
            .put("document".into(), None, Some(doc.as_bytes().to_vec()))
            .unwrap();
        initial
            .put("content".into(), None, Some(content.into_bytes()))
            .unwrap();
        initial.put(ink.clone(), None, Some(page(0).data)).unwrap();
        let root = j.publish("edit", initial)?;

        let mut png = photo_png();
        if case != "inline" {
            // A valid tEXt chunk pushes this image past the inline threshold.
            let end = png.split_off(png.len() - 12);
            png.extend(32768u32.to_be_bytes());
            png.extend(b"tEXtCaption\0");
            png.extend([b'x'; 32768 - 8]);
            png.extend(0xe0e0c3c1u32.to_be_bytes());
            png.extend(end);
            if case == "invalid" {
                png[0] ^= 1;
            }
        }
        let mut upload = Batch::default();
        upload
            .put(photo_key.clone(), None, Some(png.clone()))
            .unwrap();
        let asset = j
            .log()
            .prepare(WriteContext::new(&[3; 32], 1, (0, 0), 1, 0), "edit", upload)
            .unwrap();
        j.receive(&asset.save, &asset.objects)?;
        // The marker can arrive after a checkpoint has already folded the
        // upload. Its signed origin is then only in the original saves.
        let (before, bodies) = j.log().checkpoint(&[4; 32], 0).unwrap();
        let mut from_upload = Log::new(vault());
        from_upload.resume(&before.id, &bodies).unwrap();
        assert!(!from_upload.needs_originals().unwrap());
        let previous = j.ids().count();
        let observed = if case == "concurrent" {
            &root
        } else {
            &asset.save.commitment
        };
        j.attach(&writer, Provenance::Editor, Some(observed))?;
        j.capture(&writer, [Ok((key.clone(), marker.clone()))], || Ok(()))?;
        for id in j.ids().skip(previous) {
            let save = j.save(id)?;
            let objects = save
                .objects
                .iter()
                .map(|id| Ok((id.clone(), j.object(id)?)))
                .collect::<std::io::Result<_>>()?;
            from_upload.receive(&save, &objects).unwrap();
        }
        assert!(from_upload.needs_originals().unwrap(), "{case}");
        assert!(!j.log().needs_originals().unwrap());
        if matches!(case, "invalid" | "concurrent") {
            assert!(j.pending_keys().contains(&key), "{case}");
            continue;
        }
        j.confirm(&j.inventory())?;
        assert!(j.pending_keys().is_empty());
        let delivery = j.delivery(&writer, false)?.unwrap();
        assert!(delivery.keys.is_empty());
        j.stage_delivery(&delivery)?;
        j.finish_delivery(&delivery, || Ok(()))?;
        drop(j);
        let mut j = Journal::open(dir.path(), vault())?;
        assert!(j.pending_keys().is_empty());
        assert!(j.matches_entry("", &key, &marker));
        assert!(j.matches_entry("", &photo_key, &png));
        let (cp, objects) = j.log().checkpoint(&[4; 32], 0).unwrap();
        let mut resumed = Log::new(vault());
        resumed.resume(&cp.id, &objects).unwrap();
        assert!(resumed.pending().is_empty());
        assert_eq!(resumed.state_hash(), j.log().state_hash());
        let mut next = Batch::default();
        if case == "external" {
            next.put(ink.clone(), j.read("", &ink)?, Some(photo()))
                .unwrap();
        } else if case == "removal" {
            next.put(photo_key.clone(), Some(png.clone()), None)
                .unwrap();
        } else {
            next.put(
                photo_key.clone(),
                Some(png.clone()),
                Some(include_bytes!("../../../../../fixtures/test-photo.png").to_vec()),
            )
            .unwrap();
        }
        j.publish("edit", next)?;
        if case == "external" {
            assert_eq!(
                crate::ink::images(&j.read("", &ink)?.unwrap()).unwrap(),
                ["de000000-0000-4000-a000-000000000001.png"]
            );
        }
        assert!(j.pending_keys().contains(&key));
        assert!(j.matches_entry(&asset.save.commitment, &photo_key, &png));
    }
    Ok(())
}

#[test]
fn desktop_preserves_existing_photos_and_merges_explicit_line_erasures() {
    use crate::ink::{desktop_differences, desktop_edit, desktop_merge, images};
    let mut base = Writer {
        data: photo(),
        ..Writer::default()
    };
    stroke(&mut base, (1, 16), (2, 15), 0, false);
    let mut local = Writer {
        data: photo(),
        ..Writer::default()
    };
    stroke(&mut local, (1, 16), (2, 15), 0, true);
    let mut live = Writer {
        data: base.data.clone(),
        ..Writer::default()
    };
    stroke(&mut live, (2, 17), (1, 16), 1, false);
    assert_eq!(
        desktop_differences(&local.data, &live.data),
        Some(vec![0, 2])
    );
    assert!(desktop_edit(&base.data, &local.data));
    assert!(desktop_edit(&base.data, &live.data));
    assert!(!desktop_edit(&[], &base.data));
    assert!(!desktop_edit(&base.data, &photo()));
    let merged = desktop_merge(&base.data, &local.data, &live.data).unwrap();
    assert_eq!(images(&merged), images(&base.data));
    let view = read(&merged);
    assert!(view.items[&(1, 16)].value == Value::Empty);
    assert!(view.items[&(2, 17)] == read(&live.data).items[&(2, 17)]);
    assert!(desktop_edit(&live.data, &merged));
    let mut renamed = live.data.clone();
    let offset = memchr::memmem::find(&renamed, b"de000000-").unwrap();
    renamed[offset] = b'b';
    assert!(!desktop_edit(&base.data, &renamed));
    assert!(desktop_merge(&base.data, &local.data, &renamed).is_none());
    let mut future = live.data;
    future[photo().len() + 5] = 3;
    assert!(!desktop_edit(&base.data, &future));
}

#[test]
fn desktop_keeps_an_unseen_pen_move_beside_a_photo() {
    use crate::ink::{desktop_merge, desktop_photos_unchanged, images};
    let mut base = Writer {
        data: photo(),
        ..Writer::default()
    };
    let (from, to) = ((1, 16), (2, 17));
    stroke(&mut base, from, (2, 15), 0, false);
    let base = base.data;
    let table = authors(&base).unwrap();
    let mut page = read(&base);
    let mut pen = page.items[&from];
    page.items.insert(from, pen.erase(pen.header));
    let erased = page.write(&table, &table, 0).unwrap();
    let Value::Line((data, None), _, None) = pen.value else {
        unreachable!()
    };
    let mut shifted = data.to_vec();
    shifted[30..34].copy_from_slice(&60f32.to_le_bytes());
    pen.links.id = to;
    pen.links.left = from;
    pen.value = Value::Line((&shifted, None), to, Some(from));
    page.items.insert(to, pen);
    page.order.push(Record::Item(to));
    let moved = page.write(&table, &table, 0).unwrap();
    for (a, b) in [(&moved, &erased), (&erased, &moved)] {
        let result = desktop_merge(&base, a, b).unwrap();
        assert!(desktop_photos_unchanged(&base, &result));
        assert_eq!(images(&result), images(&base));
        let joined = read(&result);
        assert!(joined.items[&from].value == Value::Empty);
        assert!(joined.items[&to] == pen);
    }
}

#[test]
fn only_active_image_placements_require_a_bound_asset() {
    use crate::ink::images_bound;
    let assets = ["de000000-0000-4000-a000-000000000001.png".to_owned()];
    let bytes = photo();
    assert!(images_bound(&[], &[]));
    assert!(images_bound(b"reMarkable .lines file, version=5", &[]));
    assert!(images_bound(&page(0).data, &[]));
    assert!(images_bound(&bytes, &assets));
    assert!(!images_bound(&bytes, &[]));
    assert!(!images_bound(&bytes, &["unrelated.png".to_owned()]));
    assert!(!images_bound(&bytes[..bytes.len() - 1], &assets));
    let original = read(&bytes).items[&(2, 15)];
    let mut orphan = page(2);
    original.write(&mut orphan);
    assert!(!images_bound(&orphan.data, &assets));
    let mut erased = page(2);
    original.erase(original.header).write(&mut erased);
    assert!(images_bound(&erased.data, &[]));
}

#[test]
fn photo_move_requires_a_proven_predecessor_and_matching_asset() {
    let assets = ["de000000-0000-4000-a000-000000000001.png".to_owned()];
    let blank = page(0).data;
    let base = photo();
    assert!(merge(&blank, &base, &blank, true, &[]).is_none());
    let registered = merge(&blank, &base, &blank, true, &assets).unwrap();
    let mut live = Writer {
        data: registered.clone(),
        ..Writer::default()
    };
    stroke(&mut live, (1, 16), (2, 15), 0, false);
    let mut erased = read(&registered);
    let original = erased.items[&(2, 15)];
    let mut orphan = page(2);
    Item {
        links: Links {
            id: (2, 18),
            ..original.links
        },
        ..original
    }
    .write(&mut orphan);
    assert!(merge(&blank, &base, &orphan.data, true, &assets).is_none());
    erased
        .items
        .insert((2, 15), original.erase(original.header));
    let table = authors(&registered).unwrap();
    let erased = erased.write(&table, &table, 0).unwrap();
    // With no image in the base, only an exact witnessed insert and erase
    // may carry the inactive registration across a concurrent edit.
    let replay = |prior: &[u8], peer: &[u8], names: &[String]| {
        let mut photos = images::PhotoErases::default();
        let bytes = merge_recording(
            &blank,
            &erased,
            peer,
            Origin::Replica {
                scope: [1; 32],
                raw: false,
                bare: true,
            },
            (names, Some(&mut photos)),
            &mut Vec::new(),
            false,
        )?;
        photos.check(prior, &assets)?;
        Some(bytes)
    };
    assert!(merge(&blank, &erased, &blank, false, &assets).is_none());
    assert!(replay(&registered, &blank, &assets).is_some());
    assert!(replay(&erased, &blank, &assets).is_none());
    assert!(replay(&blank, &blank, &assets).is_none());
    assert!(replay(&registered, &blank, &[]).is_none());
    assert!(replay(&registered, &orphan.data, &assets).is_none());
    let deleted = merge(&registered, &erased, &live.data, true, &[]).unwrap();
    assert_eq!(read(&deleted).items[&(2, 15)].links.deleted, 1);
    let place = |data: Vec<u8>, slot: u8, clock: u8, x: f32| {
        let mut out = Writer {
            data,
            ..Writer::default()
        };
        let start = out.data.len();
        original.write(&mut out);
        // Change the item ID, its left origin, timestamp and first vertex.
        let op = &mut out.data[start..];
        op[12..14].copy_from_slice(&[slot, clock]);
        op[15..17].copy_from_slice(&[2, clock - 1]);
        op[61..63].copy_from_slice(&[slot, clock]);
        op[69..73].copy_from_slice(&x.to_le_bytes());
        out.data
    };
    let copy = place(registered.clone(), 2, 16, 0.);
    // A second placement in the insert revision makes its erase ambiguous.
    assert!(replay(&copy, &blank, &assets).is_none());
    // Move the lower photo, or Undo an already published erase. Concurrent
    // ink stays on top and the next append still sees the correct frontier.
    for (prior, upper) in [(&copy, (2, 16)), (&live.data, (1, 16))] {
        let mut hidden = read(prior);
        hidden
            .items
            .insert((2, 15), original.erase(original.header));
        let hidden = hidden.write(&table, &table, 0).unwrap();
        let replace = |data: Vec<u8>, left, clock, right| {
            let bytes = place(data, 2, clock, 30.);
            let mut page = read(&bytes);
            let item = page.items.get_mut(&(2, clock.into())).unwrap();
            item.links.left = left;
            item.links.right = right;
            let n = page.order.len();
            page.order.swap(n - 1, n - 2);
            page.write(&table, &table, 0).unwrap()
        };
        let moved = replace(hidden.clone(), (2, 15), 17, upper);
        let mut retired = read(&moved);
        let first = retired.items[&(2, 17)];
        retired.items.insert((2, 17), first.erase(first.header));
        let twice = replace(
            retired.write(&table, &table, 0).unwrap(),
            (2, 17),
            18,
            upper,
        );
        for base in [prior, &hidden] {
            let mut peer = Writer {
                data: base.clone(),
                ..Writer::default()
            };
            stroke(&mut peer, (1, 19), upper, 0, false);
            for (edit, depth) in [(&moved, (2, 17)), (&twice, (2, 18))] {
                for (draft, head) in [(edit, &peer.data), (&peer.data, edit)] {
                    let merged = merge(base, draft, head, false, &assets).unwrap();
                    let page = read(&merged);
                    let visible: Vec<_> = page
                        .items
                        .values()
                        .filter(|item| item.parent == (0, 11) && item.links.deleted == 0)
                        .map(|item| item.links.id)
                        .collect();
                    assert_eq!(visible, [depth, upper, (1, 19)]);
                    assert_eq!(merge(base, draft, &merged, false, &assets).unwrap(), merged);
                }
            }
            let wrong = replace(hidden.clone(), (2, 15), 17, (1, 19));
            assert!(merge(base, &wrong, &peer.data, false, &assets).is_none());
            let mut split = read(&peer.data);
            let n = split.order.len();
            split.order.swap(n - 1, n - 2);
            let split = split.write(&table, &table, 0).unwrap();
            assert!(merge(base, &moved, &split, false, &assets).is_none());
            assert!(merge(base, &moved, &peer.data, false, &[]).is_none());
        }
    }
    // A browser Undo adds a fresh placement after an erase was published.
    // A sibling with the same asset and geometry is a separate placement.
    let restored = place(erased.clone(), 2, 16, 0.);
    let mut removed = read(&copy);
    removed
        .items
        .insert((2, 15), original.erase(original.header));
    let removed = removed.write(&table, &table, 0).unwrap();
    let shifted = place(removed.clone(), 2, 17, 30.);
    let both = place(removed.clone(), 2, 17, 0.);
    let twice = place(restored.clone(), 2, 17, 0.);
    // A writer can duplicate before the first sync, move and duplicate
    // together, or move both copies in a single selection.
    let mut cleared = read(&removed);
    let second = cleared.items[&(2, 16)];
    cleared.items.insert((2, 16), second.erase(second.header));
    let cleared = cleared.write(&table, &table, 0).unwrap();
    let shifted_pair = place(place(cleared.clone(), 2, 17, 40.), 2, 18, 60.);
    // A duplicate shares image bytes, but moving one placement must not
    // prevent another writer from editing the other.
    let mut without_second = read(&copy);
    without_second
        .items
        .insert((2, 16), second.erase(second.header));
    let without_second = without_second.write(&table, &table, 0).unwrap();
    let moved_second = place(without_second.clone(), 1, 17, 50.);
    let third = place(copy.clone(), 1, 17, 70.);
    for other in [&without_second, &moved_second, &third] {
        for (a, b) in [(&shifted, other), (other, &shifted)] {
            let merged = merge(&copy, a, b, false, &assets).unwrap();
            let result = read(&merged);
            assert!(matches!(result.items[&(2, 17)].value, Value::Image(_)));
            assert!(result.items[&(2, 16)] == read(other).items[&(2, 16)]);
            assert!(result.items.get(&(1, 17)) == read(other).items.get(&(1, 17)));
        }
    }
    for (prior, draft, count) in [
        (&blank, &copy, 2),
        (&registered, &twice, 2),
        (&copy, &shifted_pair, 2),
        (&registered, &copy, 2),
        (&erased, &restored, 1),
        (&copy, &removed, 1),
        (&copy, &shifted, 2),
        (&removed, &both, 2),
        (&erased, &twice, 2),
    ] {
        let mut peer = Writer {
            data: prior.clone(),
            ..Writer::default()
        };
        stroke(
            &mut peer,
            (1, 20),
            if prior == &blank { END } else { (2, 15) },
            0,
            false,
        );
        for (a, b) in [(draft, &peer.data), (&peer.data, draft)] {
            let merged = merge(prior, a, b, false, &assets).unwrap();
            assert_eq!(live_lines(&merged).unwrap().len(), 1);
            assert_eq!(
                read(&merged)
                    .items
                    .values()
                    .filter(|v| matches!(v.value, Value::Image(_)))
                    .count(),
                count
            );
            assert_eq!(merge(prior, a, &merged, false, &assets).unwrap(), merged);
        }
    }
    for (a, b) in [(&shifted_pair, &removed), (&removed, &shifted_pair)] {
        assert!(merge(&copy, a, b, false, &assets).is_none());
    }
    assert!(merge(&blank, &copy, &blank, true, &assets).is_none());
    assert!(merge(&blank, &copy, &blank, false, &[]).is_none());
    assert!(merge(&erased, &restored, &deleted, true, &assets).is_none());
    assert!(merge(&erased, &restored, &deleted, false, &[]).is_none());
    assert!(merge(&registered, &copy, &erased, false, &assets).is_none());
    let moved = |slot, x| place(erased.clone(), slot, 16, x);
    let first = moved(2, 20.);
    let mut peer = page(0);
    stroke(&mut peer, (1, 14), END, 0, false);
    let mut earlier = read(&first);
    let mid = earlier.items[&(2, 16)];
    earlier.items.insert((2, 16), mid.erase(mid.header));
    let last = place(earlier.write(&table, &table, 0).unwrap(), 2, 17, 40.);
    for (prior, photo, ink, clock) in [
        (&blank, &first, &peer.data, 16),
        (&registered, &last, &live.data, 17),
    ] {
        for (a, b) in [(photo, ink), (ink, photo)] {
            let merged = merge(prior, a, b, false, &assets).unwrap();
            assert_eq!(live_lines(&merged).unwrap().len(), 1);
            assert!(matches!(
                read(&merged).items[&(2, clock)].value,
                Value::Image(_)
            ));
            assert!(crate::ink::images_bound(&merged, &assets));
        }
    }
    // Xochitl also writes the original placement ID after the geometry.
    let moved_by_tablet = |mut page: Vec<u8>| {
        let start = page.len() - (first.len() - erased.len());
        page[start] += 3;
        page[start + 26] += 3;
        page.extend([0x5f, 2, 15]);
        page
    };
    let native = moved_by_tablet(first.clone());
    assert!(crate::ink::images_bound(&native, &assets));
    assert_eq!(read(&native).write(&table, &table, 0).unwrap(), native);
    assert!(merge(&registered, &native, &live.data, false, &assets).is_some());
    let native_again = moved_by_tablet(last.clone());
    assert!(merge(&native, &native_again, &native, false, &assets).is_some());
    assert!(merge(&registered, &first, &live.data, false, &[]).is_none());
    assert!(merge(&registered, &first, &live.data, true, &assets).is_none());
    assert!(merge(&registered, &moved(2, f32::NAN), &live.data, false, &assets).is_none());
    let out = merge(&registered, &first, &live.data, false, &assets).unwrap();
    assert_eq!(live_lines(&out).unwrap().len(), 1);
    assert_eq!(
        merge(&registered, &first, &out, false, &assets).unwrap(),
        out
    );
    for conflict in [&erased, &moved(2, 30.), &moved(1, 30.)] {
        assert!(merge(&registered, &first, conflict, false, &assets).is_none());
        assert!(merge(&registered, conflict, &first, false, &assets).is_none());
    }
}

#[cfg(all(unix, feature = "relay"))]
#[test]
fn a_stock_sibling_waits_for_its_image_and_merge_across_restart() -> std::io::Result<()> {
    use crate::{relay::Relay, Journal, SiblingCapture::*, Vault};
    let dir = tempfile::tempdir()?;
    let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
    let mut log = open()?;
    let (live, stock) = ("01".repeat(16), "02".repeat(16));
    let sibling = Relay::sibling_writer(&stock);
    let id = "01234567-89ab-cdef-0123-456789abcdef";
    let key = format!("{id}/ink");
    let content = format!(r#"{{"fileType":"notebook","pages":["{id}"]}}"#);
    let view = format!(r#"{{"fileType":"notebook","pages":["{id}"],"sizeInBytes":"10249"}}"#);
    let asset = format!("{id}/de000000-0000-4000-a000-000000000001.png");
    let png = photo_png();
    let confirm = |log: &mut Journal| log.confirm(&log.inventory());
    let observe = |log: &mut Journal, body: Vec<u8>, image: &[u8]| {
        log.capture_siblings(
            &stock,
            ["content", key.as_str()].into_iter(),
            |k| k != asset || !image.is_empty(),
            |k| {
                Ok(if k == "content" {
                    view.as_bytes().to_vec()
                } else if k == key {
                    body.clone()
                } else {
                    assert_eq!(k, asset);
                    image.to_vec()
                })
            },
            || Ok(()),
        )
    };
    log.capture(
        &live,
        [
            Ok(("content".into(), content.into_bytes())),
            Ok((key.clone(), page(0).data)),
        ],
        || Ok(()),
    )?;
    let root = log.initial().unwrap().to_owned();
    log.attach(&stock, crate::Provenance::Stock, Some(&root))?;
    assert_eq!(observe(&mut log, photo(), &[])?, Pending);
    assert_eq!(log.ids().len(), 1);
    confirm(&mut log)?;
    assert_eq!(observe(&mut log, photo(), &[])?, Captured);
    let incoming = log.head(&sibling).unwrap();
    let rows = log.ids().len();
    assert_eq!(observe(&mut log, photo(), &[])?, Captured);
    assert_eq!(log.ids().len(), rows);
    confirm(&mut log)?;
    drop(log);
    let mut log = open()?;
    // The receipt covers the scene but the sidecar still needs its
    // registered resource. A restart cannot make the image disposable.
    assert_eq!(observe(&mut log, photo(), &[])?, Captured);
    assert_eq!(log.read(&incoming, &key)?, Some(photo()));
    log.capture(&stock, [Ok((asset.clone(), png.clone()))], || Ok(()))?;
    assert_eq!(observe(&mut log, photo(), &png)?, Captured);
    confirm(&mut log)?;
    assert_eq!(observe(&mut log, photo(), b"changed")?, Captured);
    assert_eq!(log.read("", &asset)?, Some(png.clone()));
    let mut edited = page(2);
    edited.data = photo();
    stroke(&mut edited, (2, 16), (2, 15), 0, false);
    assert_eq!(observe(&mut log, edited.data.clone(), &png)?, Captured);
    assert_eq!(observe(&mut log, edited.data.clone(), &png)?, Captured);
    confirm(&mut log)?;
    let tip = log.head(&live).unwrap();
    let rows = log.ids().len();
    assert_eq!(observe(&mut log, edited.data, &png)?, Merged(tip.clone()));
    assert_eq!(log.ids().len(), rows);
    assert_eq!(log.read(&tip, &asset)?, Some(png));
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&log.read(&tip, "content")?.unwrap())?,
        serde_json::from_str::<serde_json::Value>(&view)?
    );
    let page = log.read(&tip, &key)?.unwrap();
    assert_eq!(crate::ink::images(&page).unwrap().len(), 1);
    assert_eq!(live_lines(&page).unwrap().len(), 1);
    Ok(())
}

#[cfg(unix)]
#[test]
fn a_restore_covers_the_middle_of_an_offline_writer_suffix() -> std::io::Result<()> {
    use crate::{Journal, Vault};
    let dir = tempfile::tempdir()?;
    let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let (live, stock) = ("01".repeat(16), "02".repeat(16));
    let id = "01234567-89ab-cdef-0123-456789abcdef";
    let key = format!("{id}/ink");
    let save = |log: &mut Journal, writer: &str, ink: &Writer| {
        log.capture(writer, [Ok((key.clone(), ink.data.clone()))], || Ok(()))
    };
    let mut base = page(2);
    stroke(&mut base, (2, 14), END, 0, false);
    save(&mut log, &live, &base)?;
    let first = log.initial().unwrap().to_owned();
    log.attach(&stock, crate::Provenance::Stock, Some(&first))?;
    let mut early = page(2);
    stroke(&mut early, (2, 14), END, 0, false);
    stroke(&mut early, (2, 15), (2, 14), 1, false);
    save(&mut log, &stock, &early)?;
    stroke(&mut base, (2, 16), (2, 14), 2, false);
    save(&mut log, &stock, &base)?;
    // The second physical save omits 15. Neither this omission nor the
    // future reappearance proves an erase. The explicit restore covers
    // every native record observed so far, including that middle stroke.
    let incoming = log.read("", &key)?.unwrap();
    assert_eq!(live_lines(&incoming).unwrap().len(), 3);
    let changes = log
        .log()
        .restore(&first, id, |key| {
            log.object(key).map_err(|_| "missing object")
        })
        .unwrap();
    log.publish("restore", changes)?;
    log.confirm(&log.inventory())?;
    let d = log.delivery(&stock, false)?.unwrap();
    log.stage_delivery(&d)?;
    log.finish_delivery(&d, || Ok(()))?;
    stroke(&mut early, (2, 17), (2, 15), 3, false);
    save(&mut log, &stock, &early)?;
    let merged = log.read("", &key)?.unwrap();
    let lines = live_lines(&merged).unwrap();
    assert_eq!(lines.len(), 2);
    assert!(lines.contains_key(&([2; 16], 14)));
    assert!(lines.contains_key(&([2; 16], 17)));
    Ok(())
}

#[cfg(unix)]
#[test]
fn first_pen_save_can_reanchor_delivered_ink_before_the_receipt() {
    let prior = typed(2, Some("Plan"), false);
    let mut page = Writer {
        data: prior.clone(),
        ..Writer::default()
    };
    let (from, to) = ((1, 36), (2, 37));
    stroke(&mut page, from, END, 0, false);
    let target = page.data;
    let table = authors(&target).unwrap();
    let mut next = read(&target);
    let mut pen = next.items[&from];
    next.items.insert(from, pen.erase(pen.header));
    let erased = next.write(&table, &table, 0).unwrap();
    pen.links.id = to;
    pen.links.left = from;
    let Value::Line(_, _, moved) = &mut pen.value else {
        unreachable!()
    };
    *moved = Some(from);
    next.items.insert(to, pen);
    next.order.push(Record::Item(to));
    let mut save = Writer {
        data: next.write(&table, &table, 0).unwrap(),
        ..Writer::default()
    };
    stroke(&mut save, (2, 38), to, 1, false);
    assert!(appended_to(Some(&prior), &target, &save.data).is_some());
    assert!(appended_to(Some(&prior), &target, &erased).is_none());
    for (a, b) in [(&save.data, &erased), (&erased, &save.data)] {
        let merged = merge(&target, a, b, true, &[]).unwrap();
        let scene = read(&merged);
        // The eraser saw the original pen, not its new anchor.
        assert!(scene.items[&from].value == Value::Empty);
        assert!(scene.items[&to] == pen);
        assert!(matches!(scene.items[&(2, 38)].value, Value::Line(..)));
    }
}

#[cfg(unix)]
#[test]
fn pen_after_first_annotation_with_an_api_receipt() -> std::io::Result<()> {
    use crate::{Journal, Vault};
    let dir = tempfile::tempdir()?;
    let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let (main, writer) = ("01".repeat(16), "02".repeat(16));
    let key = "01234567-89ab-cdef-0123-456789abcdef/ink";
    log.capture(&main, [Ok(("api/text".into(), vec![1]))], || Ok(()))?;
    let root = log.initial().unwrap().to_owned();
    log.attach(&writer, crate::Provenance::Editor, Some(&root))?;
    let mut first = page(2);
    stroke(&mut first, (1, 14), END, 0, false);
    log.capture(
        &main,
        [
            Ok((key.into(), first.data.clone())),
            Ok(("api/text".into(), vec![2])),
        ],
        || Ok(()),
    )?;
    log.confirm(&log.inventory())?;
    let delivery = log.delivery(&writer, false)?.unwrap();
    log.stage_delivery(&delivery)?;
    let mut other = page(2);
    stroke(&mut other, (2, 15), END, 1, false);
    assert!(log.continued_ink(&delivery, key, &other.data).is_err());
    // A prior page makes a stale-editor extension distinguishable from
    // a pen made on the delivered version. Reused identities are ambiguous.
    let prior = page(0).data;
    assert!(extended_parent(&prior, &first.data, &other.data).is_some());
    assert!(extended_parent(&prior, &first.data, &first.data).is_none());
    stroke(&mut first, (2, 15), (1, 14), 1, false);
    assert!(log.continued_ink(&delivery, key, &first.data)?);
    Ok(())
}

#[cfg(unix)]
#[test]
fn stock_copy_before_or_after_offline_undo() -> std::io::Result<()> {
    use crate::{Journal, Vault};
    for ((additional, overlay, intervening), mixed) in [
        (true, false, false),
        (false, false, false),
        (true, true, false),
        (false, true, true),
        (true, false, true),
    ]
    .into_iter()
    .flat_map(|case| [false, true].map(|mixed| (case, mixed)))
    {
        let copy = || {
            if mixed {
                Writer {
                    data: typed_at(2, Some("x"), false, 114),
                    ..Default::default()
                }
            } else {
                page(2)
            }
        };
        for (observed, explicit, first) in [(false, false), (false, true), (true, false)]
            .into_iter()
            .flat_map(|(mirror, tombstone)| [false, true].map(|first| (mirror, tombstone, first)))
        {
            let dir = tempfile::tempdir()?;
            let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
            let (live, writer, stock) = ("01".repeat(16), "02".repeat(16), "03".repeat(16));
            let id = "01234567-89ab-cdef-0123-456789abcdef";
            let key = format!("{id}/ink");
            let save = |log: &mut Journal, writer: &str, ink: &Writer| {
                log.capture(writer, [Ok((key.clone(), ink.data.clone()))], || Ok(()))
            };
            let blank = copy();
            save(&mut log, &live, &blank)?;
            if overlay {
                log.capture(
                    &live,
                    [Ok((format!("{id}/overlay"), br#"{"shapes":[]}"#.to_vec()))],
                    || Ok(()),
                )?;
            }
            let root = log.head(&live).unwrap();
            let provenance = if observed {
                crate::Provenance::Stock
            } else {
                crate::Provenance::Editor
            };
            log.attach(&writer, provenance, Some(&root))?;
            log.attach(&stock, crate::Provenance::Stock, Some(&root))?;
            let mut early = copy();
            stroke(&mut early, (2, 14), END, 0, false);
            let write = |log: &mut Journal| -> std::io::Result<()> {
                save(log, &writer, &early)?;
                let mut later = copy();
                if explicit {
                    stroke(&mut later, (2, 14), END, 0, true);
                }
                save(log, &writer, &later)?;
                if additional {
                    let left = if explicit { (2, 14) } else { END };
                    stroke(&mut later, (1, 16), left, 2, false);
                    save(log, &writer, &later)?;
                }
                Ok(())
            };
            if first {
                write(&mut log)?;
            }
            let mut remote = Writer {
                data: early.data.clone(),
                ..Default::default()
            };
            stroke(&mut remote, (2, 15), (2, 14), 1, false);
            save(&mut log, &stock, &remote)?;
            if intervening {
                let mut page = Writer {
                    data: log.read("", &key)?.unwrap(),
                    ..Default::default()
                };
                stroke(&mut page, (1, 17), (2, 15), 3, false);
                save(&mut log, &live, &page)?;
            }
            if !first {
                write(&mut log)?;
            }
            drop(log);
            let log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
            let head = log.head(&live).unwrap();
            let bytes = log.read(&head, &key)?.unwrap();
            if mixed {
                assert!(read(&bytes).text == read(&blank.data).text);
            }
            let lines = live_lines(&bytes).unwrap();
            // Both stock and editor omissions leave an immutable
            // insertion intact. Only the explicit tombstone removes it.
            assert_eq!(lines.contains_key(&([2; 16], 14)), !explicit);
            assert!(lines.contains_key(&([2; 16], 15)));
            assert_eq!(lines.contains_key(&([1; 16], 16)), additional);
            assert_eq!(lines.contains_key(&([1; 16], 17)), intervening);
        }
    }
    Ok(())
}

#[test]
fn stock_undo_needs_an_exact_pen_and_free_clock() {
    let mut stock = page(2);
    stroke(&mut stock, (2, 15), END, 1, false);
    let mut changed = page(2);
    stroke(&mut changed, (2, 15), END, 2, false);
    let mut other = page(3);
    stroke(&mut other, (2, 15), END, 1, false);
    let mut different_origin = page(2);
    stroke(&mut different_origin, (2, 14), END, 0, false);
    stroke(&mut different_origin, (2, 15), (2, 14), 1, false);
    let blank = page(2).data;
    // The second character occupies clock 15 even without a separate record.
    let text = typed(2, Some("ab"), false);
    for (prior, live) in [
        (&changed.data, &blank),
        (&other.data, &blank),
        (&different_origin.data, &blank),
        (&stock.data, &text),
    ] {
        assert!(merge_recording(
            prior,
            &stock.data,
            live,
            Origin::UndoWitness,
            (&[], None),
            &mut Vec::new(),
            false
        )
        .is_none());
    }
}

#[cfg(unix)]
#[test]
fn offline_photo_erase_with_concurrent_ink() -> std::io::Result<()> {
    use crate::{Journal, Vault};
    let id = "01234567-89ab-cdef-0123-456789abcdef";
    let key = format!("{id}/ink");
    let content = format!(r#"{{"fileType":"notebook","pages":["{id}"]}}"#);
    let asset = format!("{id}/de000000-0000-4000-a000-000000000001.png");
    let png = photo_png();
    let (live, writer, peer) = ("01".repeat(16), "02".repeat(16), "03".repeat(16));
    let overlay = format!("{id}/overlay");
    let deleted = br#"{"shapes":[],"tombstones":{"shape:a":{"ts":4,"actor":"b"}}}"#;
    let cases = [
        (false, true, false),
        (true, false, false),
        (true, true, false),
        (true, false, true),
        (true, true, true),
    ];
    for (with_overlay, (erased, peer_first, collision)) in [false, true]
        .into_iter()
        .flat_map(|with| cases.map(|case| (with, case)))
    {
        let dir = tempfile::tempdir()?;
        let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
        let mut log = open()?;
        log.capture(
            &live,
            [
                Ok(("content".into(), content.as_bytes().to_vec())),
                Ok((key.clone(), page(0).data)),
            ]
            .into_iter()
            .chain(with_overlay.then(|| Ok((overlay.clone(), deleted.to_vec())))),
            || Ok(()),
        )?;
        let root = log.initial().unwrap().to_owned();
        log.attach(&writer, crate::Provenance::Editor, Some(&root))?;
        log.attach(&peer, crate::Provenance::Editor, Some(&root))?;
        let new = photo();
        let mine = |log: &mut Journal| -> std::io::Result<()> {
            log.capture(
                &writer,
                [
                    Ok((key.clone(), new.clone())),
                    Ok((asset.clone(), png.clone())),
                ],
                || Ok(()),
            )?;
            let table = authors(&new).unwrap();
            let mut hidden = read(&new);
            let orig = hidden.items[&(2, 15)];
            if erased {
                hidden.items.insert((2, 15), orig.erase(orig.header));
                let bytes = hidden.write(&table, &table, 0).unwrap();
                log.capture(&writer, [Ok((key.clone(), bytes))], || Ok(()))?;
            }
            let mut local = Writer {
                data: hidden.write(&table, &table, 0).unwrap(),
                ..Default::default()
            };
            stroke(&mut local, (2, 16), (2, 15), 0, false);
            log.capture(&writer, [Ok((key.clone(), local.data))], || Ok(()))
        };
        let theirs = |log: &mut Journal| -> std::io::Result<()> {
            let mut other = page(0);
            if collision {
                // The peer has a live item with the same author and clock.
                other.data = new.clone();
            }
            stroke(
                &mut other,
                (1, 16),
                if collision { (2, 15) } else { END },
                5,
                false,
            );
            log.capture(
                &peer,
                [Ok((key.clone(), other.data))]
                    .into_iter()
                    .chain(collision.then(|| Ok((asset.clone(), png.clone())))),
                || Ok(()),
            )
        };
        if peer_first {
            theirs(&mut log)?
        } else {
            mine(&mut log)?
        }
        drop(log);
        let mut log = open()?;
        if peer_first {
            mine(&mut log)?
        } else {
            theirs(&mut log)?
        }
        // A genuine duplicate observation of the original photo does
        // not defeat its explicit erase or block independent live ink.
        drop(log);
        let log = open()?;
        let head = log.head(&live).unwrap();
        let body = log.read(&head, &key)?.unwrap();
        let lines = live_lines(&body).unwrap();
        assert_eq!(lines.len(), 2);
        assert!(lines.contains_key(&([1; 16], 16)));
        assert!(lines.contains_key(&([2; 16], 16)));
        assert_eq!(crate::ink::images(&body).unwrap().is_empty(), erased);
        assert_eq!(read(&body).items[&(2, 15)].links.deleted, u32::from(erased));
        assert!(log.matches_entry(&head, &asset, &png));
        if with_overlay {
            let actual: serde_json::Value =
                serde_json::from_slice(&log.read(&head, &overlay)?.unwrap())?;
            assert_eq!(
                actual,
                serde_json::from_slice::<serde_json::Value>(deleted)?
            );
        }
    }
    Ok(())
}

mod checkpoints;
mod histories;

#[test]
#[ignore = "manual full-budget archive replay"]
fn archive_append_requires_combined_history_readback() -> Result<(), &'static str> {
    use crate::{
        log::{Batch, Log, WriteContext},
        Vault, INVALID,
    };
    use base64::{engine::general_purpose::STANDARD, Engine};
    const INK: &str = "10000000-1111-4111-8111-111111111111/ink";
    const EXPAND: &str = "Read the original saves for this version";
    let fixture: BTreeMap<String, Vec<String>> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/restore-v2.json"
    )))
    .unwrap();
    let vault = Vault::new(&[1; 16], &[2; 32])?;
    let packet = STANDARD.decode(&fixture["siblings"][0]).unwrap();
    let pin = Vault::id(&packet);
    let mut importer = crate::legacy::Importer::new(vault.clone());
    importer.ingest(&pin, &packet, false)?;
    let mut saves = vec![];
    importer.finish(0, |p| {
        saves.push(p);
        Ok(())
    })?;
    let prior = saves.pop().ok_or(INVALID)?;
    let branch = prior.save.legacy_origin(&vault, &prior.objects)?;
    let seed = crate::legacy::writer_seed(&vault, &prior.save, &prior.objects)?;
    let mut main = Log::new(vault);
    main.receive(&prior.save, &prior.objects)?;
    let mut note = Batch::default();
    let sidecar = INK.replace("/ink", "/overlay");
    let bytes = br#"{"shapes":[],"tombstones":{"earlier":{"ts":1,"actor":"a"}}}"#;
    note.put(sidecar.clone(), None, Some(bytes.to_vec()))?;
    let earlier = main.prepare(
        WriteContext::new(&[17; 32], 1, prior.clock, 30, 0),
        "edit",
        note,
    )?;
    let old = main.read(&pin, INK, |_| Err(INVALID))?.ok_or(INVALID)?;
    let mut left = read(&old)
        .items
        .values()
        .rev()
        .find(|item| matches!(item.value, Value::Line(..)))
        .unwrap()
        .links
        .id;

    // The first imported prefix also exists in a local notebook with
    // an ordinary, unacknowledged native stroke from a second writer.
    let mut concurrent = Writer {
        data: old.clone(),
        ..Default::default()
    };
    stroke(&mut concurrent, (left.0, 500_000), left, 1, false);
    let mut native = Batch::default();
    native.put(INK.into(), Some(old.clone()), Some(concurrent.data))?;
    let other = main.prepare(
        WriteContext::new(&[9; 32], 1, prior.clock, 2, 0),
        "edit",
        native,
    )?;
    let mut local = main.clone();
    local.receive(&other.save, &other.objects)?;
    local.state_hash()?;

    // Keep the production budget. The gap between adjacent singletons
    // prevents the native writer from coalescing them into one range.
    let mut raw = Writer {
        data: old.clone(),
        ..Default::default()
    };
    for n in 0..(MAX_RECORDS as u64 / 2) {
        let id = (left.0, 1000 + n * 2);
        stroke(&mut raw, id, left, 1, true);
        left = id;
    }
    let mut edits = Batch::default();
    edits.import(&"b".repeat(64), branch, [7; 32])?;
    edits.import_ink(
        INK.into(),
        crate::ink::native_changes(Some(&old), &raw.data).ok_or(INVALID)?,
    )?;
    let second = main.prepare(
        WriteContext::new(&seed, 2, prior.clock, 3, 0),
        "import",
        edits,
    )?;
    main.receive(&second.save, &second.objects)?;
    let cp = main.archived_binding_ink(&second.save.commitment, INK)?;
    let (snapshot, objects) = main.checkpoint(&[7; 32], 0)?;
    let mut browser = Log::new(main.vault().clone());
    browser.resume(&snapshot.id, &objects)?;
    let prefix = raw.data.len();
    stroke(&mut raw, (left.0, left.1 + 2), left, 1, false);
    let mut append = Batch::default();
    append.import(&"a".repeat(64), branch, [8; 32])?;
    append.import_append(INK.into(), &cp, &raw.data, prefix)?;
    let mut archived = main.clone();
    let mut hidden = append.clone();
    hidden.named_draft = Some("Recovered draft".into());
    let named = archived.prepare(
        WriteContext::new(&seed, 3, second.clock, 4, 0),
        "import",
        hidden,
    )?;
    archived.receive(&named.save, &named.objects)?;
    let signed = main.prepare(
        WriteContext::new(&seed, 3, second.clock, 4, 0),
        "import",
        append,
    )?;
    browser.receive(&signed.save, &signed.objects)?;
    assert_eq!(browser.state_hash(), Err(EXPAND));
    assert_eq!(browser.read("", INK, |_| Err(INVALID)).err(), Some(EXPAND));

    // Original signed rows recover the exact new page.
    main.receive(&signed.save, &signed.objects)?;
    assert_eq!(main.fingerprint(&browser.have())?, browser.tag());
    assert!(main.read("", INK, |_| Err(INVALID))?.as_deref() == Some(raw.data.as_slice()));
    main.state_hash()?;

    let page = INK.strip_suffix("/ink").unwrap();
    let mut combined = main.clone();
    combined.receive(&earlier.save, &earlier.objects)?;
    assert!(combined.separate_page(&earlier.save.commitment, page)?);
    assert!(combined.read("", &sidecar, |_| Err(INVALID))?.is_none());
    assert!(combined
        .read(&earlier.save.commitment, &sidecar, |_| Err(INVALID))?
        .is_some());
    assert!(combined.read("", INK, |_| Err(INVALID))?.as_deref() == Some(raw.data.as_slice()));
    combined.state_hash()?;
    let key = format!("page-{page}/name");
    let link = |source: &Log, version: &str, key: u8| -> Result<_, &'static str> {
        let mut draft = Log::new(Vault::new(&[key; 16], &[key; 32])?);
        let fork = draft.prepare(
            WriteContext::new(&[5; 32], 1, (0, 0), 5, 0),
            "branch",
            source.fork(version)?,
        )?;
        draft.receive(&fork.save, &fork.objects)?;
        draft.link(source)?;
        assert!(draft.read("", INK, |_| Err(INVALID))?.as_deref() == Some(raw.data.as_slice()));
        Ok((draft, fork.clock))
    };
    let rename = |log: &mut Log, clock| -> Result<(), &'static str> {
        let mut name = Batch::default();
        name.put(key.clone(), None, Some(b"Notes".to_vec()))?;
        let edit = log.prepare(WriteContext::new(&[6; 32], 1, clock, 6, 0), "edit", name)?;
        log.receive(&edit.save, &edit.objects)?;
        Ok(())
    };
    let include = |target: &Log, source: &Log| -> Result<(), &'static str> {
        let mut update = Batch::default();
        target.include(&mut update, source, "", false, |_| Err(INVALID))?;
        assert!(!update.is_empty());
        Ok(())
    };
    // Both sides share the exact restart. The branch may still change
    // its title or retire the page that it actually observed.
    let (mut fresh, clock) = link(&main, "", 7)?;
    let mut deletion = fresh.clone();
    rename(&mut fresh, clock)?;
    include(&main, &fresh)?;
    let mut remove = Batch::default();
    remove.put(INK.into(), Some(raw.data.clone()), None)?;
    let edit = deletion.prepare(WriteContext::new(&[6; 32], 1, clock, 6, 0), "edit", remove)?;
    deletion.receive(&edit.save, &edit.objects)?;
    include(&main, &deletion)?;

    // The named draft can read its own reset. Its linked rows have no
    // publication receipts and the same assignment is hidden on Main.
    assert!(archived.can_merge_page(&pin, page)?);
    let (mut linked, clock) = link(&archived, &named.save.commitment, 8)?;
    rename(&mut linked, clock)?;
    rename(&mut archived, named.clock)?;
    for (target, source) in [(&archived, &linked), (&linked, &archived)] {
        assert_eq!(
            include(target, source),
            Err("Branch predates a restored page")
        );
    }

    // A valid subset receipt alone cannot certify the combined Main.
    local.receive(&second.save, &second.objects)?;
    local.receive(&signed.save, &signed.objects)?;
    assert_eq!(local.fingerprint(&main.have())?, main.tag());
    assert!(local.contains(&signed.save.commitment));
    assert!(local.contains(&other.save.commitment));
    assert_eq!(
        local.state_hash(),
        Err("Page needs an earlier edit or an updated reader")
    );
    Ok(())
}

const DIAGRAM: &[u8] = include_bytes!("../../../../../fixtures/diagram-before.rm");
const EDITED: &[u8] = include_bytes!("../../../../../fixtures/diagram-after.rm");
const SOURCES: &[u8] = include_bytes!("../../../../../fixtures/diagram-overlay.json");

#[test]
fn pasted_diagram_keeps_each_stock_edit_for_review() {
    use crate::overlay::{reconcile_edit, reconcile_overlay, Overlay};
    let changes = line_changes(DIAGRAM, EDITED).unwrap();
    assert_eq!(changes.moved.len(), 34);
    assert_eq!(changes.split.len(), 4);
    let bytes = reconcile_overlay(DIAGRAM, EDITED, SOURCES).unwrap();
    let prior = Overlay::read(Some(SOURCES)).unwrap();
    let page = Overlay::read(Some(&bytes)).unwrap();
    assert_eq!(page.shapes.len(), 13);
    let mut owned = HashSet::new();
    let mut review = vec![];
    for shape in &page.shapes {
        let before = prior.shapes.iter().find(|s| s.id == shape.id).unwrap();
        assert_eq!(shape.props.get(), before.props.get());
        for field in [
            "x", "y", "rotation", "parentId", "layer", "opacity", "version",
        ] {
            assert_eq!(shape.data[field], before.data[field]);
        }
        let count = owned.len();
        shape.projections(|id| owned.insert(id)).unwrap();
        if shape.data["state"] == "detached" {
            review.push(owned.len() - count);
        } else {
            assert!(shape.same_source(before));
        }
    }
    review.sort();
    // Arrow head and split shaft, moved lettering, moved box, cut fill and both outlines.
    assert_eq!(review, [3, 16, 20, 39]);
    assert_eq!(owned, live_lines(EDITED).unwrap().into_keys().collect());
    assert_eq!(reconcile_overlay(EDITED, EDITED, &bytes).unwrap(), bytes);
    assert_eq!(
        reconcile_edit(DIAGRAM, EDITED, SOURCES, Some(&bytes)).unwrap(),
        bytes
    );

    // Older journals had no links to split-off ink. Reading one must not
    // acquire the fragments on the user's behalf.
    let mut old = page;
    for s in &mut old.shapes {
        s.data["rendered"].as_array_mut().unwrap().retain(|part| {
            !matches!(
                part["items"][0]["clock"].as_u64(),
                Some(188..=205 | 234..=235)
            )
        });
    }
    let old = serde_json::to_vec(&old).unwrap();
    assert_eq!(
        reconcile_edit(DIAGRAM, EDITED, SOURCES, Some(&old)).unwrap(),
        old
    );
}

#[test]
fn a_cut_is_not_proven_by_a_nearby_new_stroke() {
    let table = authors(EDITED).unwrap();
    let original = read(EDITED);
    let id = (2, 235);
    let Value::Line((data, _), _, _) = original.items[&id].value else {
        unreachable!()
    };
    for case in [
        "offset",
        "sample",
        "pen",
        "speed",
        "pressure",
        "direction",
        "stamp",
        "left",
        "branch",
        "right",
    ] {
        let mut page = original.clone();
        let mut part = data.to_vec();
        let mut stamp = ROOT;
        match case {
            "offset" => part[21..25].copy_from_slice(&1f32.to_le_bytes()),
            "sample" => part[34..38].copy_from_slice(&10f32.to_le_bytes()),
            "pen" => part[7] = 1,
            // In the old speed range (0..=543), but impossible here.
            "speed" => part[38..40].copy_from_slice(&1u16.to_le_bytes()),
            "pressure" => part[43] = 0,
            "direction" => part[42] = 45,
            "stamp" => stamp = id,
            "left" => page.items[&id].links.left = (1, 187),
            "branch" => page.items[&id].links.left = (1, 186),
            "right" => page.items[&id].links.right = END,
            _ => unreachable!(),
        }
        page.items[&id].value = Value::Line((&part, None), stamp, None);
        let bytes = page.write(&table, &table, 0).unwrap();
        let changes = line_changes(DIAGRAM, &bytes).unwrap();
        assert_eq!(changes.split.len(), 3, "{case}");
        assert!(changes.split.keys().all(|key| key.1 != 186));
    }
}

#[test]
fn cutting_the_second_piece_of_a_shaft_keeps_its_original_offset() {
    use crate::overlay::{reconcile_overlay, Overlay};
    let table = authors(EDITED).unwrap();
    let mut page = read(EDITED);
    let old = (2, 235);
    let item = page.items[&old];
    let Value::Line((data, _), _, _) = item.value else {
        unreachable!()
    };
    let coord = |i| f32::from_le_bytes(data[i..i + 4].try_into().unwrap());
    let (start, x) = (coord(21), coord(30));
    assert!(start > 80.);
    page.items[&old] = item.erase(item.header);
    let mut parts = [data.to_vec(), data.to_vec()];
    // Model another middle erase across the reader's second piece.
    parts[0][44..48].copy_from_slice(&(x + 10.).to_le_bytes());
    parts[1][30..34].copy_from_slice(&(x + 20.).to_le_bytes());
    parts[1][21..25].copy_from_slice(&(start + 20.).to_le_bytes());
    let mut left = old;
    for (clock, data) in (300..).zip(&parts) {
        let id = (2, clock);
        page.items.insert(
            id,
            Item {
                links: Links {
                    id,
                    left,
                    ..item.links
                },
                value: Value::Line((data, None), ROOT, None),
                ..item
            },
        );
        page.order.push(Record::Item(id));
        left = id;
    }
    let next = page.write(&table, &table, 0).unwrap();
    let first = reconcile_overlay(DIAGRAM, EDITED, SOURCES).unwrap();
    let second = reconcile_overlay(EDITED, &next, &first).unwrap();
    let sheet = Overlay::read(Some(&second)).unwrap();
    let arrow = sheet
        .shapes
        .iter()
        .find(|s| s.data["kind"] == "arrow" && s.data["state"] == "detached")
        .unwrap();
    let mut owned = vec![];
    arrow
        .projections(|(_, clock)| {
            owned.push(clock);
            true
        })
        .unwrap();
    assert_eq!(owned, [234, 300, 301, 187]);

    // An otherwise identical run at the end of the layer is unrelated.
    assert_ne!(item.links.right, END);
    for id in [(2, 300), (2, 301)] {
        page.items[&id].links.right = END;
    }
    let elsewhere = page.write(&table, &table, 0).unwrap();
    assert!(line_changes(EDITED, &elsewhere).unwrap().split.is_empty());
}

#[cfg(unix)]
mod rewrite;

#[test]
fn appended_pen_spans_recheck_their_edges_on_every_selection() {
    use crate::ink::{apply_borrowed, native_changes};
    use std::cell::Cell;
    let mut bytes = page(2);
    let mut edits = vec![native_changes(None, &bytes.data).unwrap()];
    for end in [24, 34, 44, 54] {
        let earlier = bytes.data.clone();
        for clock in end - 9..=end {
            stroke(
                &mut bytes,
                (2, clock),
                if clock == 15 { END } else { (2, clock - 1) },
                0,
                false,
            );
        }
        edits.push(native_changes(Some(&earlier), &bytes.data).unwrap());
    }
    let flags = edits.iter().map(|_| Cell::new(false)).collect::<Vec<_>>();
    let replay =
        |indices: &[usize]| append_pens(indices.iter().map(|&i| Some((&edits[i], &flags[i]))));
    for _ in 0..2 {
        let direct = replay(&[0, 1, 2, 3, 4]).unwrap();
        let all = edits.iter().collect::<Vec<_>>();
        assert_eq!(Some(direct.clone()), apply_borrowed(None, &all));
        assert_eq!(direct.page(), bytes.data);
        assert!(flags[2..].iter().all(Cell::get));
        assert!(replay(&[0, 1, 3, 4]).is_none());
        assert!(replay(&[0, 1, 2, 2, 3, 4]).is_none());
        assert!(replay(&[0, 1, 3, 2, 4]).is_none());
        assert_eq!(replay(&[0, 1, 2]), apply_borrowed(None, &all[..3]));
    }

    // A changed author, stale insertion point, erase and gap must use the
    // ordinary reader. No fresh parse proof may be recorded for the row.
    for (id, left, deleted) in [
        ((1, 55), (2, 54), false),
        ((2, 55), (2, 50), false),
        ((2, 55), (2, 54), true),
        ((2, 56), (2, 54), false),
    ] {
        let mut next = Writer {
            data: bytes.data.clone(),
            ..Default::default()
        };
        stroke(&mut next, id, left, 1, deleted);
        let edit = native_changes(Some(&bytes.data), &next.data).unwrap();
        let flag = Cell::new(false);
        let old = edits.iter().zip(&flags).map(Some);
        assert!(append_pens(old.chain([Some((&edit, &flag))])).is_none());
        assert!(!flag.get());
    }

    // Count actual pen decodes, independently of the flag being set.
    // The normal reader has to parse all 40. Warm append can reparse
    // the opening and check one edge of each other signed assignment.
    PEN_READS.set(0);
    let expected = apply_borrowed(None, &edits.iter().collect::<Vec<_>>()).unwrap();
    assert_eq!(PEN_READS.get(), 40);
    PEN_READS.set(0);
    assert_eq!(replay(&[0, 1, 2, 3, 4]), Some(expected));
    assert!(PEN_READS.get() <= 2 * 10 + 3);

    // A signed peer could send a fresh, malformed NativeChange. The
    // structural proof of the real row never belongs to this replacement.
    let check = |value| {
        let alternate: crate::ink::NativeChange = serde_json::from_value(value).unwrap();
        let unproved = Cell::new(false);
        let earlier = edits[..2].iter().zip(&flags[..2]).map(Some);
        assert!(append_pens(earlier.chain([Some((&alternate, &unproved))])).is_none());
        assert!(!unproved.get());
    };
    let ordinary = serde_json::to_value(&edits[2]).unwrap();
    for (path, value) in [
        ("/rules", serde_json::json!(2)),
        ("/initial", serde_json::json!(true)),
        ("/records/evidence/clock", serde_json::json!(33)),
        ("/records/evidence/clock", serde_json::json!(35)),
        (
            "/records/evidence/clock",
            serde_json::json!(MAX_RECORDS + 24),
        ),
        ("/records/evidence/clock", serde_json::json!(LIMIT)),
        (
            "/records/evidence/pinned",
            serde_json::to_value([(1, [1u8; 16])]).unwrap(),
        ),
    ] {
        let mut altered = ordinary.clone();
        *altered.pointer_mut(path).unwrap() = value;
        check(altered);
    }
    let raw: Vec<u8> = serde_json::from_value(ordinary["records"]["bytes"].clone()).unwrap();
    let mut body = raw.strip_prefix(HEADER).unwrap();
    while !body.is_empty() {
        let at = raw.len() - body.len();
        let block = crate::codec::read_block(&mut body).unwrap();
        // Replacing the dictionary, migration or any pen, including the
        // final one, must invalidate a fresh span before a flag is set.
        let mut altered = ordinary.clone();
        let offset = if block.header[3] == 5 { at + 5 } else { at + 8 };
        altered["records"]["bytes"][offset] = serde_json::json!(0xff);
        check(altered);
    }
    // A legacy writer can spell "not moved" with an explicit END. The
    // reader accepts this, but the ordinary writer omits it. A literal
    // copy here would change both page bytes and checkpoint identity.
    let mut spelled = raw.clone();
    let mut body = raw.strip_prefix(HEADER).unwrap();
    let mut last = 0;
    while !body.is_empty() {
        last = raw.len() - body.len();
        crate::codec::read_block(&mut body).unwrap();
    }
    assert_eq!(raw[last + 8 + 17], 0x6c);
    for at in [last, last + 8 + 18] {
        let size = u32::from_le_bytes(raw[at..at + 4].try_into().unwrap());
        spelled[at..at + 4].copy_from_slice(&(size + 3).to_le_bytes());
    }
    spelled.extend_from_slice(&[0x7f, 0, 0]);
    let altered = |bytes: &[u8]| {
        let mut changed = ordinary.clone();
        changed["records"]["bytes"] = serde_json::to_value(bytes).unwrap();
        changed
    };
    let alias = altered(&spelled);
    let candidate = serde_json::from_value(alias.clone()).unwrap();
    assert_eq!(
        apply_borrowed(None, &[&edits[0], &edits[1], &candidate]),
        apply_borrowed(None, &[&edits[0], &edits[1], &edits[2]])
    );
    check(alias);

    // Differential control over sample data, clocks, tags, and opaque
    // fields. Any fast result, including a warm reread, must equal the
    // ordinary fold with every hidden witness and serialized byte.
    let mut changed = raw.clone();
    let mut accepted = 0;
    let mut skipped = 0;
    for at in (0..raw.len()).step_by(7) {
        for mask in [1, 128] {
            changed[at] ^= mask;
            let edit = serde_json::from_value(altered(&changed)).unwrap();
            let unproved = Cell::new(false);
            let fast = || {
                append_pens(
                    edits[..2]
                        .iter()
                        .zip(&flags[..2])
                        .map(Some)
                        .chain([Some((&edit, &unproved))]),
                )
            };
            if let Some(projected) = fast() {
                let expected = apply_borrowed(None, &[&edits[0], &edits[1], &edit]);
                assert_eq!(Some(projected), expected, "byte {at}, mask {mask}");
                assert_eq!(fast(), expected, "warm byte {at}, mask {mask}");
                accepted += 1;
            } else {
                assert!(!unproved.get());
                skipped += 1;
            }
            changed[at] ^= mask;
        }
    }
    assert!(accepted > 0 && skipped > 0);
    let mut cut = ordinary;
    cut["records"]["bytes"].as_array_mut().unwrap().pop();
    check(cut);
}

#[test]
fn checked_suffix_never_certifies_another_opening() {
    use crate::ink::{apply_borrowed, native_changes, NativeChange};
    use std::cell::Cell;
    fn edits(author: u8, color: u8) -> Vec<NativeChange> {
        let mut native = page(author);
        let mut rows = vec![native_changes(None, &native.data).unwrap()];
        for end in [18, 22, 26] {
            let before = native.data.clone();
            for clock in end - 3..=end {
                stroke(
                    &mut native,
                    (2, clock),
                    if clock == 15 { END } else { (2, clock - 1) },
                    color,
                    false,
                );
            }
            rows.push(native_changes(Some(&before), &native.data).unwrap());
        }
        rows
    }
    let base = edits(2, 0);
    let checked = (0..base.len())
        .map(|_| Cell::new(false))
        .collect::<Vec<_>>();
    let compare = |a: &NativeChange, b: &NativeChange| {
        let records = [a, b, &base[2], &base[3]];
        let cold = [const { Cell::new(false) }; 4];
        let build =
            |flags: &[Cell<bool>]| append_pens(records.iter().copied().zip(flags.iter()).map(Some));
        let before = build(&cold);
        let warm = build(&checked);
        assert_eq!(
            before, warm,
            "a cached suffix must not affect eligibility or content"
        );
        if let Some(result) = warm {
            assert_eq!(Some(result), apply_borrowed(None, &records));
            true
        } else {
            false
        }
    };
    assert!(compare(&base[0], &base[1]));
    assert!(checked[2..].iter().all(Cell::get));
    let alternate = edits(2, 1);
    assert_ne!(alternate[1], base[1]);
    assert!(compare(&alternate[0], &alternate[1]));
    let other = edits(3, 0);
    assert!(!compare(&other[0], &other[1]));
    let mut accepted = 0;
    let mut declined = 0;
    // The cached authorization for rows 2 and 3 belongs to those exact
    // assignments. Mutate entirely different predecessor observations.
    for previous in 0..2 {
        let mut altered = serde_json::to_value(&base[previous]).unwrap();
        let raw: Vec<u8> = serde_json::from_value(altered["records"]["bytes"].clone()).unwrap();
        for offset in HEADER.len()..raw.len() {
            for mask in [1, 128] {
                altered["records"]["bytes"][offset] = serde_json::json!(raw[offset] ^ mask);
                let candidate: NativeChange = serde_json::from_value(altered.clone()).unwrap();
                let kept = if previous == 0 {
                    compare(&candidate, &base[1])
                } else {
                    compare(&base[0], &candidate)
                };
                if kept {
                    accepted += 1
                } else {
                    declined += 1
                }
                altered["records"]["bytes"][offset] = serde_json::json!(raw[offset]);
            }
        }
    }
    assert!(accepted > 0 && declined > 0);
}


#[test]
fn singleton_projection_ranges_match_the_full_oracle() {
    fn compare(page: &Page<'_>) -> Option<()> {
        let mut fresh = page.clone();
        let mut full = page.clone();
        let expected = scene::projection_ranges_full(&mut full);
        assert_eq!(scene::projection_ranges(&mut fresh), expected);
        assert!(fresh.items == full.items && fresh.order == full.order);
        expected
    }

    for size in [1, 16, 256, 1024] {
        let mut w = page(2);
        let mut left = END;
        for i in 0..size {
            let id = (1 + (i % 2) as Slot, 15 + (i as u64) * 3);
            stroke(&mut w, id, left, 1, i % 7 == 4);
            left = id;
        }
        let parsed = read(&w.data);
        assert!(parsed.text.is_none());
        assert_eq!(compare(&parsed), Some(()));

        // Non-system declaration on an existing item must still fail.
        let id = (1, 15);
        let layer = parsed.layers.first().unwrap().1.clone();
        let tree = *parsed.trees.first().unwrap().1;
        let mut collision = parsed.clone();
        collision.layers.insert(id, layer.clone());
        assert_eq!(compare(&collision), None);
        let mut collision = parsed.clone();
        collision.trees.insert(id, tree);
        assert_eq!(compare(&collision), None);

        // One layer/tree may declare the same unused ID, and system IDs
        // are explicitly excluded by the original check.
        let mut declaration = parsed.clone();
        declaration.layers.insert((2, 6000), layer.clone());
        declaration.trees.insert((2, 6000), tree);
        assert_eq!(compare(&declaration), Some(()));
        let system = parsed.items.keys().copied().find(|id| id.0 == 0).unwrap();
        declaration.layers.insert(system, layer);
        declaration.trees.insert(system, tree);
        assert_eq!(compare(&declaration), Some(()));

        // Wide intervals have no fast-path proof. Compare the original
        // overlap and exact non-overlap behavior without assuming success.
        for deleted in [2, 3, 4, 10] {
            let mut wide = parsed.clone();
            let item = wide.items.get_mut(&id).unwrap();
            item.value = Value::Empty;
            item.links.deleted = deleted;
            compare(&wide);
        }
    }

    // All parseable checked-in native .rm fixtures retain exactly the
    // same range result (including root text, photos, moves and erases).
    let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures");
    let mut checked = 0;
    for entry in std::fs::read_dir(fixtures).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().and_then(|x| x.to_str()) != Some("rm") {
            continue;
        }
        let bytes = std::fs::read(path).unwrap();
        if let Some(table) = authors(&bytes) {
            if let Some(page) = Page::view(&bytes, &Slots::new(&table, &table).unwrap(), &table) {
                compare(&page);
                checked += 1;
            }
        }
    }
    assert!(checked > 0);
}

fn append_pens<'a>(
    rows: impl Iterator<Item = Option<(&'a crate::ink::NativeChange, &'a std::cell::Cell<bool>)>>,
) -> Option<crate::ink::NativeCheckpoint> {
    crate::ink::append_pens(rows).map(|(page, _)| page)
}

// Proof-only controls: the native appender retains its original acceptance
// for valid gapped/mixed opening pages but must not describe them as a run.
#[test]
fn native_owner_run_requires_one_consecutive_portable_writer() {
    use crate::ink::{append_pens as with_proof, apply_borrowed, native_changes};
    use std::cell::Cell;
    let names = [[1; 16], [2; 16]];
    for (start, second, expected) in [
        (13, (1, 14), true), // root membership clock 13 has slot 0, not this writer
        (14, (1, 16), false),
        (14, (2, 15), false),
    ] {
        let blank = blank(&names);
        let mut first = Writer {
            data: blank.data.clone(),
            ..Default::default()
        };
        stroke(&mut first, (1, start), END, 1, false);
        stroke(&mut first, second, (1, start), 1, false);
        let seed = native_changes(None, &blank.data).unwrap();
        let opening = native_changes(Some(&blank.data), &first.data).unwrap();
        let view = apply_borrowed(None, &[&seed, &opening]).unwrap();
        let (&last, _) = read(view.page()).items.last().unwrap();
        let mut more = Writer {
            data: view.page().to_vec(),
            ..Default::default()
        };
        stroke(&mut more, (last.0, last.1 + 1), last, 1, false);
        let tail = native_changes(Some(view.page()), &more.data).unwrap();
        let flags = [const { Cell::new(false) }; 3];
        let edits = [&seed, &opening, &tail];
        let (fast, proof) = with_proof(edits.iter().copied().zip(&flags).map(Some))
            .expect("valid ordinary opening and consecutive tail");
        assert_eq!(fast, apply_borrowed(None, &edits).unwrap());
        assert_eq!(proof.is_some(), expected);
        if let Some(proof) = proof {
            assert_eq!(proof.first, ([1; 16], start));
            assert_eq!(proof.last, ([1; 16], last.1 + 1));
            assert_eq!(proof.parent, ([0; 16], 11));
        }
    }
}

// Invalid or ambiguous parent membership and nonzero group clocks must
// never receive the optional proof, even if the generic appender rejects.
#[test]
fn native_owner_run_never_certifies_missing_duplicate_or_writer_group_membership() {
    use crate::ink::{append_pens as with_proof, native_changes};
    use std::cell::Cell;
    let source = blank(&[[1; 16]]);
    for case in ["missing", "duplicate", "writer_group"] {
        let mut opening = source.data[..HEADER.len()].to_vec();
        let mut data = source.data.strip_prefix(HEADER).unwrap();
        let mut group = None;
        while !data.is_empty() {
            let before = data;
            let (kind, _, _) = block(&mut data).unwrap();
            let raw = &before[..before.len() - data.len()];
            if kind == 4 {
                let header = raw[4..8].try_into().unwrap();
                let table = authors(&source.data).unwrap();
                // Keep original dictionary; change just the root membership.
                let (_, _, body) = block(&mut &raw[..]).unwrap();
                let item = Item::read(header, body, &Slots::new(&table, &table).unwrap())
                    .unwrap()
                    .0;
                if case != "missing" {
                    let mut altered = item;
                    altered.links.id = if case == "writer_group" {
                        (1, 13)
                    } else {
                        (0, 12)
                    };
                    let mut writer = Writer::default();
                    altered.write(&mut writer);
                    group = Some(writer.data);
                }
                if case != "duplicate" {
                    continue;
                }
            }
            opening.extend_from_slice(raw);
        }
        if let Some(g) = group {
            opening.extend(g);
        }
        let blank = opening.clone();
        let mut first = Writer {
            data: opening,
            ..Default::default()
        };
        stroke(&mut first, (1, 14), END, 1, false);
        let mut tail = Writer {
            data: first.data.clone(),
            ..Default::default()
        };
        stroke(&mut tail, (1, 15), (1, 14), 1, false);
        let rejected_or_unproved = (|| {
            let a = native_changes(None, &blank)?;
            let b = native_changes(Some(&blank), &first.data)?;
            let c = native_changes(Some(&first.data), &tail.data)?;
            let flags = [const { Cell::new(false) }; 3];
            with_proof([&a, &b, &c].into_iter().zip(&flags).map(Some))
        })();
        assert!(
            rejected_or_unproved.is_none_or(|(_, run)| run.is_none()),
            "{case}"
        );
    }
}

#[test]
fn dense_initial_native_page_reuses_checked_pen_suffixes() {
    use crate::ink::{append_pens as with_proof, apply_borrowed, native_changes};
    use std::cell::Cell;
    let mut page=blank(&[[1;16],[2;16]]);
    for clock in 14..1038 {
        stroke(&mut page,(2,clock),if clock==14 {END}else{(2,clock-1)},1,false);
    }
    assert!(page.data.len()>64<<10);
    let seed=native_changes(None,&page.data).unwrap();
    let first=apply_borrowed(None,&[&seed]).unwrap();
    page.data=first.page().to_vec();
    let mut add=|start:u64|{
        let old=page.data.clone();
        for clock in start..start+22 {stroke(&mut page,(2,clock),(2,clock-1),2,false);}
        native_changes(Some(&old),&page.data).unwrap()
    };
    let b=add(1038);let c=add(1060);
    let expected=apply_borrowed(None,&[&seed,&b,&c]).unwrap();
    let flags=[const {Cell::new(false)};3];
    for _ in 0..2 {
        let (fast,run)=with_proof([Some((&seed,&flags[0])),Some((&b,&flags[1])),Some((&c,&flags[2]))].into_iter()).expect("dense initial page has valid simple append history");
        assert_eq!(fast,expected);
        assert!(run.is_some(),"contiguous same-author ownership proof");
        assert!(flags[1].get()&&flags[2].get());
        assert!(with_proof([Some((&seed,&flags[0])),Some((&c,&flags[2]))].into_iter()).is_none(),"cannot bridge a missing signed predecessor");
    }
}

#[test]
fn dense_opening_cache_reuses_only_exact_initial_input() {
    use crate::ink::{append_pens_cached, DenseOpeningSlot,apply_borrowed,native_changes};
    use std::cell::Cell;
    let make=|color|{
        let mut page=blank(&[[1;16],[2;16]]);
        for i in 14..1038 {stroke(&mut page,(2,i),if i==14{END}else{(2,i-1)},color,false);}
        let seed=native_changes(None,&page.data).unwrap();
        let canonical=apply_borrowed(None,&[&seed]).unwrap();
        page.data=canonical.page().to_vec();
        native_changes(None,&page.data).unwrap()
    };
    let seed=make(1);let different=make(2);
    let canonical=apply_borrowed(None,&[&seed]).unwrap();
    let mut page=Writer {data:canonical.page().to_vec(),..Default::default()};
    let mut add=|start:u64|{
        let old=page.data.clone();for i in start..start+22 {stroke(&mut page,(2,i),(2,i-1),3,false);}native_changes(Some(&old),&page.data).unwrap()
    };
    let b=add(1038);let c=add(1060);
    let expected=apply_borrowed(None,&[&seed,&b,&c]).unwrap();
    let other_expected=apply_borrowed(None,&[&different,&b,&c]).unwrap();
    assert_ne!(expected,other_expected);
    let slots=[DenseOpeningSlot::default(),DenseOpeningSlot::default()];
    let flags=[const {Cell::new(false)};3];
    let call=|first:&crate::ink::NativeChange,slot:&DenseOpeningSlot|append_pens_cached([Some((first,&flags[0])),Some((&b,&flags[1])),Some((&c,&flags[2]))].into_iter(),Some(slot)).unwrap().0;
    PEN_READS.set(0);assert_eq!(call(&seed,&slots[0]),expected);let cold=PEN_READS.get();assert!(cold>900);
    PEN_READS.set(0);assert_eq!(call(&seed,&slots[0]),expected);assert!(PEN_READS.get()<32,"canonical input should not parse old pens again");
    PEN_READS.set(0);assert_eq!(call(&different,&slots[0]),other_expected);assert!(PEN_READS.get()>900,"different input cannot borrow proof");
    PEN_READS.set(0);assert_eq!(call(&different,&slots[0]),other_expected);assert!(PEN_READS.get()<32);
    assert_eq!(call(&seed,&slots[1]),expected);
    PEN_READS.set(0);assert_eq!(call(&different,&slots[0]),other_expected);assert!(PEN_READS.get()>900,"different hot log should evict prior opening");
    let worker_slot = DenseOpeningSlot::default();
    std::thread::scope(|scope| {
        let worker_slot = &worker_slot;
        let seed = &seed;
        let b = &b;
        let c = &c;
        scope.spawn(move || {
            let flags = [const { Cell::new(false) }; 3];
            assert!(append_pens_cached([Some((seed,&flags[0])),Some((b,&flags[1])),Some((c,&flags[2]))].into_iter(),Some(worker_slot)).is_some());
        }).join().unwrap();
    });
    PEN_READS.set(0);
    assert_eq!(call(&seed,&worker_slot),expected);
    assert!(PEN_READS.get()>900,"exiting worker must release its opening proof");
}
