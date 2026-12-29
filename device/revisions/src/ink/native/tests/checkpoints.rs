use super::*;
use crate::ink::{
    native_apply, native_changes, native_hash, native_merge, NativeChange, NativeCheckpoint,
};

fn initial(bytes: &[u8]) -> NativeChange {
    native_changes(None, bytes).expect("read native page")
}

fn checkpoint(bytes: &[u8]) -> NativeCheckpoint {
    native_apply(None, &[initial(bytes)]).expect("materialize native page")
}

#[test]
fn old_pages_keep_records_and_stable_hashes() {
    macro_rules! fixture {
        ($name:literal) => {
            include_bytes!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../fixtures/",
                $name,
                ".rm"
            ))
            .as_slice()
        };
    }
    for (bytes, items, trees) in [
        (fixture!("ferrari-bridge-real-page"), 9, 1),
        (fixture!("ferrari-text-sizes-numbered"), 1, 1),
        (fixture!("ferrari-poc-append-history"), 314, 1),
        (fixture!("ferrari-xochitl-rewritten-merge"), 5519, 1),
        (fixture!("mako-p1"), 13327, 1592),
    ] {
        let original = checkpoint(bytes);
        let parsed = read(original.page());
        assert_eq!(parsed.items.len(), items);
        assert_eq!(parsed.trees.len(), trees);
        let next = checkpoint(original.page());
        assert_eq!(original.normalized_hash(), next.normalized_hash());
        assert_eq!(original.page(), next.page());
        assert!(native_changes(Some(original.page()), original.page())
            .unwrap()
            .is_empty());
    }
}

#[test]
fn only_live_layer_pairs_and_pens_can_overlap_a_live_text_interior() {
    let mut page = read(include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/ferrari-text-sizes-numbered.rm"
    )));
    let text = page.text.as_ref().unwrap();
    let start = text
        .spans()
        .find(|&(id, end)| id.0 != 0 && end > id.1 + 3 && text.live_string(id))
        .unwrap()
        .0;
    let deleted = text
        .deleted_spans()
        .find(|&(id, end)| id.0 != 0 && end > id.1 + 1)
        .unwrap()
        .0;
    let at = |n| (start.0, start.1 + n);
    let mut group = page.items[&(0, 13)];
    group.links.id = at(2);
    group.value = Value::Group(at(1));
    page.layers.insert(at(1), page.layers[&(0, 11)].clone());
    page.trees.insert(at(1), page.trees[&(0, 11)]);
    let valid = |page: &Page, usage| {
        page.check_ranges(ranges(&page.items).unwrap(), usage)
            .is_some()
    };
    assert!(!valid(&page, RangeUse::Display));
    page.items.insert(at(2), group);
    assert!(valid(&page, RangeUse::Display));
    assert!(!valid(&page, RangeUse::Identity));
    let ink = read(include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/ferrari-bridge-real-page.rm"
    )));
    let mut pen = *ink
        .items
        .values()
        .find(|i| matches!(i.value, Value::Line(..)))
        .unwrap();
    for blocked in [start, at(1), (deleted.0, deleted.1 + 1)] {
        pen.links.id = blocked;
        page.items.insert(blocked, pen);
        assert!(!valid(&page, RangeUse::Display));
        page.items.shift_remove(&blocked);
    }
    pen.links.id = at(3);
    page.items.insert(at(3), pen);
    assert!(valid(&page, RangeUse::Display));
    page.items.insert(at(3), pen.erase(pen.header));
    assert!(!valid(&page, RangeUse::Display));
    page.items.insert(at(3), pen);
    page.opaque.push(Opaque::Raw(&[]));
    assert!(!valid(&page, RangeUse::Display));
}

#[test]
fn live_layer_inside_text_can_have_a_later_root_membership() {
    later_layer_membership(ROOT);
}

#[test]
fn live_layer_inside_text_can_have_a_later_nested_membership() {
    later_layer_membership((0, 11));
}

fn later_layer_membership(parent: Key) {
    let word = "A short title";
    let raw = runs(0, &[(14, END, END, 0, word)], 500., None);
    let names = authors(&raw).unwrap();
    let mut scene = read(&raw);
    let (layer, link, stroke_id) = ((1, 25), (1, 30), (1, 31));
    scene.layers.insert(layer, scene.layers[&(0, 11)].clone());
    scene.trees.insert(layer, scene.trees[&(0, 11)]);
    scene.trees.get_mut(&layer).unwrap().parent = parent;
    let mut group = scene.items[&(0, 13)];
    group.parent = parent;
    group.links.id = link;
    group.links.left = if parent == ROOT { (0, 13) } else { END };
    group.value = Value::Group(layer);
    scene.items.insert(link, group);
    scene.order.extend([
        Record::Tree(layer),
        Record::Layer(layer),
        Record::Item(link),
    ]);
    let mut output = Writer {
        data: scene.write(&names, &names, 0).unwrap(),
        ..Default::default()
    };
    let mut ink = page(0);
    stroke(&mut ink, stroke_id, END, 0, false);
    let mut pen = read(&ink.data).items[&stroke_id];
    pen.parent = layer;
    pen.write(&mut output);

    let input = initial(&output.data);
    assert!(crate::ink::identity_apply(std::slice::from_ref(&input)).is_none());
    let result = native_apply(None, &[input]).expect("display the complete layer");
    assert_eq!(read_runs(result.page()).0, word);
    let shown = read(result.page());
    assert!(shown.attached([layer]).unwrap()[&layer]);
    assert_eq!(shown.items[&stroke_id].parent, layer);
    assert_eq!(shown.items[&link].parent, parent);
    assert_eq!(shown.trees[&layer].parent, parent);
    assert!(matches!(shown.items[&link].value,Value::Group(id) if id==layer));
    assert_eq!(live_lines(result.page()).unwrap().len(), 1);
    assert_eq!(checkpoint(result.page()), result);

    let valid = |p: &Page| {
        p.check_ranges(ranges(&p.items).unwrap(), RangeUse::Display)
            .is_some()
    };
    assert!(valid(&scene));
    for other in [(1, 13), (2, 30)] {
        let mut variant = scene.clone();
        let mut moved = variant.items.shift_remove(&link).unwrap();
        moved.links.id = other;
        variant.items.insert(other, moved);
        assert!(!valid(&variant));
    }
    let other = if parent == ROOT { (0, 11) } else { ROOT };
    scene.items.get_mut(&link).unwrap().parent = other;
    assert!(!valid(&scene));
    scene.items.insert(link, group.erase(group.header));
    assert!(!valid(&scene));
    scene.items.insert(link, group);
    scene.trees.get_mut(&layer).unwrap().parent = other;
    assert!(!valid(&scene));
    scene.trees.get_mut(&layer).unwrap().parent = parent;
    if parent != ROOT {
        let mut missing = scene.clone();
        missing.trees.shift_remove(&parent);
        assert!(!valid(&missing));
        let mut undeclared = scene.clone();
        undeclared.layers.shift_remove(&parent);
        assert!(!valid(&undeclared));
        let mut detached = scene.clone();
        let outer = detached.items[&(0, 13)];
        detached.items.insert((0, 13), outer.erase(outer.header));
        assert!(!valid(&detached));
        let mut ambiguous = scene.clone();
        let mut duplicate = outer;
        duplicate.links.id = (1, 32);
        ambiguous.items.insert(duplicate.links.id, duplicate);
        assert!(!valid(&ambiguous));
        let mut cycle = scene.clone();
        cycle.trees.get_mut(&parent).unwrap().parent = layer;
        assert!(!valid(&cycle));
        cycle.items.get_mut(&(0, 13)).unwrap().parent = layer;
        assert!(!valid(&cycle));
    }
    for (deleted, second) in [(0, "abc"), (3, "")] {
        let other = runs(
            0,
            &[(14, END, END, 0, word), (29, (1, 26), END, deleted, second)],
            500.,
            None,
        );
        let mut collision = scene.clone();
        collision.text = read(&other).text;
        assert!(!valid(&collision));
    }
}

fn round_trip<T: serde::Serialize + serde::de::DeserializeOwned + Eq + std::fmt::Debug>(
    value: &T,
) -> T {
    let bytes = postcard::to_allocvec(value).unwrap();
    let json = serde_json::to_vec(value).unwrap();
    assert_eq!(value, &serde_json::from_slice::<T>(&json).unwrap());
    let result = postcard::from_bytes(&bytes).unwrap();
    assert_eq!(value, &result);
    result
}

#[test]
fn independent_strokes_replay_by_native_id() {
    let base = page(0).data;
    let sources = [4, 3, 2].map(|author| {
        let mut w = page(author);
        stroke(&mut w, (2, 14), END, author, false);
        w.data
    });
    let deltas = sources
        .each_ref()
        .map(|b| round_trip(&native_changes(Some(&base), b).unwrap()));
    let start = checkpoint(&base);
    let result = native_apply(Some(&start), &deltas).unwrap();
    let expected = result.normalized_hash();
    assert_eq!(result.max_clock(), 14);
    assert_eq!(live_lines(result.page()).unwrap().len(), 3);
    for [a, b, c] in [
        [0, 1, 2],
        [0, 2, 1],
        [1, 0, 2],
        [1, 2, 0],
        [2, 0, 1],
        [2, 1, 0],
    ] {
        let first = checkpoint(&sources[a]);
        let mid = native_apply(Some(&first), &[deltas[b].clone(), deltas[b].clone()]).unwrap();
        let end = native_merge(&round_trip(&mid), &checkpoint(&sources[c])).unwrap();
        assert_eq!(end.normalized_hash(), expected);
        assert_eq!(end.page(), result.page());
        assert_eq!(native_hash(end.page()), Some(expected));
        assert_eq!(native_merge(&end, &first), Some(end));
    }
}

fn visible_photos(bytes: &[u8]) -> BTreeSet<Portable> {
    let names = authors(bytes).unwrap();
    read(bytes)
        .items
        .iter()
        .filter(|(_, item)| matches!(item.value, Value::Image(_)))
        .map(|(&(slot, clock), _)| (uuid(names[&slot]), clock))
        .collect()
}

// Emit the native field-5 link independently from the production writer.
// It follows the two mesh arrays inside the value. The outer field 5 is
// still the original item's explicit deleted length.
fn drag(bytes: &[u8], author: Uuid, clock: u64, copy: bool) -> Vec<u8> {
    let old = authors(bytes).unwrap();
    let mut names = old.clone();
    assign(&mut names, [author], &BTreeSet::new()).unwrap();
    let slot = *names.iter().find(|(_, name)| **name == author).unwrap().0;
    let mut page = read(bytes);
    let from = page
        .items
        .values_mut()
        .find(|i| matches!(i.value, Value::Image(_)))
        .unwrap();
    let Value::Image(p) = from.value else {
        unreachable!()
    };
    let original = p.origin().unwrap_or(from.links.id);
    let id = (slot, clock);
    let new = Item {
        links: Links {
            id,
            left: from.links.id,
            right: END,
            deleted: 0,
        },
        value: Value::Image(p.copy(id)),
        ..*from
    };
    if !copy {
        *from = from.erase(from.header);
    }
    let mut output = page.write(&old, &old, 0).unwrap();
    add_authors(
        &mut output,
        names
            .iter()
            .filter(|(k, _)| !old.contains_key(k))
            .map(|(&s, &a)| (s, a))
            .collect(),
    )
    .unwrap();
    let mut w = Writer::default();
    new.write(&mut w);
    if !copy {
        let mut link = Writer::default();
        link.key(0x5f, original);
        let at = w.data.iter().position(|&b| b == 0x6c).unwrap() + 1;
        for offset in [0, at] {
            let len = u32::from_le_bytes(w.data[offset..offset + 4].try_into().unwrap());
            w.data[offset..offset + 4]
                .copy_from_slice(&(len + link.data.len() as u32).to_le_bytes());
        }
        w.data.extend(link.data);
    }
    output.extend(w.data);
    output
}

fn erase_photo(bytes: &[u8]) -> Vec<u8> {
    let mut page = read(bytes);
    let id = page
        .items
        .values_mut()
        .find(|i| matches!(i.value, Value::Image(_)))
        .unwrap();
    *id = id.erase(id.header);
    let table = authors(bytes).unwrap();
    page.write(&table, &table, 0).unwrap()
}

#[test]
fn linked_photo_moves_win_even_after_erase_and_checkpoint() {
    let original = photo();
    let base = checkpoint(&original);
    let a = drag(&original, [3; 16], 19, false);
    let b = drag(&original, [4; 16], 19, false);
    let erased = erase_photo(&a);
    let copy = drag(&original, [5; 16], 17, true);
    let higher = drag(&a, [6; 16], 20, false);
    let movement = |bytes: &[u8]| native_changes(Some(&original), bytes).unwrap();
    let both = native_apply(Some(&base), &[movement(&a), movement(&b), movement(&copy)]).unwrap();
    assert_eq!(
        visible_photos(both.page()),
        BTreeSet::from([([3; 16], 19), ([5; 16], 17)])
    );
    let hidden = read(both.page());
    assert_eq!(hidden.items[&(4, 19)].links.deleted, 1);
    let erase = native_changes(Some(&a), &erased).unwrap();
    let changes = [movement(&a), movement(&b), erase, movement(&copy)];
    let answer = native_apply(Some(&base), &changes).unwrap();
    assert_eq!(
        visible_photos(answer.page()),
        BTreeSet::from([([5; 16], 17)])
    );
    assert_ne!(Some(answer.normalized_hash()), native_hash(answer.page()));
    assert!(native_changes(Some(answer.page()), answer.page())
        .unwrap()
        .is_empty());
    for a in 0..4 {
        for b in 0..4 {
            for c in 0..4 {
                if a == b || a == c || b == c {
                    continue;
                }
                let d = 6 - a - b - c;
                let pair = |i: usize, j: usize| {
                    round_trip(
                        &native_apply(
                            Some(&base),
                            &[changes[i].clone(), changes[j].clone(), changes[i].clone()],
                        )
                        .unwrap(),
                    )
                };
                let combined = native_merge(&pair(a, b), &pair(c, d)).unwrap();
                assert_eq!(answer, combined);
                let mut next = base.clone();
                for i in [a, b, c, d] {
                    next = native_apply(Some(&next), std::slice::from_ref(&changes[i])).unwrap();
                }
                assert_eq!(answer, next);
            }
        }
    }
    let result =
        native_apply(Some(&answer), &[native_changes(Some(&a), &higher).unwrap()]).unwrap();
    assert_eq!(
        visible_photos(result.page()),
        BTreeSet::from([([5; 16], 17), ([6; 16], 20)])
    );
    assert_eq!(result.max_clock(), 20);
}

#[test]
fn restore_preserves_unseen_strokes_and_relinks_erased_ink() {
    let mut source = page(0);
    stroke(&mut source, (1, 14), END, 1, false);
    let mut now = page(0);
    stroke(&mut now, (1, 14), END, 1, false);
    stroke(&mut now, (1, 15), (1, 14), 2, false);
    let mut offline = page(3);
    stroke(&mut offline, (1, 14), END, 1, false);
    stroke(&mut offline, (2, 15), (1, 14), 3, false);
    let (back, aliases) = crate::ink::native_restore(&now.data, &source.data, [7; 16], 40).unwrap();
    assert!(aliases.is_empty());
    assert_eq!(read(&back).items[&(1, 15)].links.deleted, 1);
    let undo = native_changes(Some(&now.data), &back).unwrap();
    let before = checkpoint(&now.data);
    let result = native_apply(
        Some(&before),
        &[undo, initial(&offline.data), initial(&now.data)],
    )
    .unwrap();
    let active: BTreeSet<_> = live_lines(result.page()).unwrap().into_keys().collect();
    assert_eq!(active, BTreeSet::from([([1; 16], 14), ([3; 16], 15)]));
    let (redo, aliases) = crate::ink::native_restore(&back, &now.data, [7; 16], 40).unwrap();
    assert_eq!(aliases, BTreeMap::from([(([1; 16], 15), ([7; 16], 41))]));
    let replay = native_apply(
        Some(&checkpoint(&back)),
        &[native_changes(Some(&back), &redo).unwrap(), initial(&back)],
    )
    .unwrap();
    assert_eq!(replay.max_clock(), 41);
    assert!(live_lines(replay.page())
        .unwrap()
        .contains_key(&([7; 16], 41)));
    assert!(crate::ink::native_restore(&back, &now.data, [7; 16], LIMIT - 1).is_none());
}

#[test]
fn restored_photo_starts_an_independent_placement() {
    let original = photo();
    let moved = drag(&original, [3; 16], 19, false);
    let deleted = erase_photo(&moved);
    let (restored, links) = crate::ink::native_restore(&deleted, &moved, [5; 16], 21).unwrap();
    assert_eq!(links.get(&([3; 16], 19)), Some(&([5; 16], 22)));
    let actual = native_apply(
        Some(&checkpoint(&deleted)),
        &[native_changes(Some(&deleted), &restored).unwrap()],
    )
    .unwrap();
    assert_eq!(
        visible_photos(actual.page()),
        BTreeSet::from([([5; 16], 22)])
    );
    let parsed = read(actual.page());
    let p = parsed
        .items
        .values()
        .find_map(|i| match i.value {
            Value::Image(p) => Some(p),
            _ => None,
        })
        .unwrap();
    assert!(p.origin().is_none());
}

#[test]
fn tablet_erase_before_the_missing_move_does_not_guess_a_link() {
    let original = photo();
    let a = drag(&original, [3; 16], 19, false);
    let b = drag(&original, [4; 16], 18, false);
    let without_value = native_merge(&checkpoint(&erase_photo(&a)), &checkpoint(&b)).unwrap();
    assert_eq!(
        visible_photos(without_value.page()),
        BTreeSet::from([([4; 16], 18)])
    );
    let recovered = native_merge(&without_value, &checkpoint(&a)).unwrap();
    assert!(visible_photos(recovered.page()).is_empty());
}

fn registry(name: &str, name_stamp: Key, rectangle: Option<[i32; 4]>, rect_stamp: Key) -> Vec<u8> {
    let source = photo();
    let placed = read(&source).items[&(2, 15)];
    let mut w = page(2);
    w.frame(&[0, 3, 3, 14], |w| {
        w.sub(0x1c, |w| {
            w.var(1);
            w.sub(0x0c, |w| {
                w.data
                    .extend(hex::decode("000000de00000040a000000000000001").unwrap());
                w.sub(0x1c, |w| {
                    w.key(0x1f, name_stamp);
                    w.sub(0x2c, |w| {
                        w.var(name.len() as u64);
                        w.data.push(1);
                        w.data.extend(name.as_bytes());
                    })
                });
                w.sub(0x2c, |w| {
                    w.key(0x1f, rect_stamp);
                    w.sub(0x2c, |w| {
                        w.data.extend([0x11, u8::from(rectangle.is_some())]);
                        if let Some(bounds) = rectangle {
                            for (code, value) in [0x24, 0x34, 0x44, 0x54].into_iter().zip(bounds) {
                                w.data.push(code);
                                w.data.extend(value.to_le_bytes());
                            }
                        }
                    })
                });
            });
        })
    });
    placed.write(&mut w);
    w.data
}

#[test]
fn registry_fields_have_independent_native_clocks() {
    let name = "de000000-0000-4000-a000-000000000001.png";
    let other = "de000000-0000-4000-a000-000000000001.jpg";
    let rect = Some([-100, 24, 321, 156]);
    let a = registry(name, (2, 14), rect, (1, 900));
    let b = registry(other, (2, 899), None, (2, 14));
    let expected = checkpoint(&registry(other, (2, 899), rect, (1, 900)));
    for (left, right) in [(&a, &b), (&b, &a)] {
        let out = native_merge(&checkpoint(left), &checkpoint(right)).unwrap();
        assert_eq!(out, expected);
        assert_eq!(out.max_clock(), 900);
        assert_eq!(crate::ink::images(out.page()).unwrap(), [other]);
        assert_eq!(
            merge(&photo(), left, right, true, &[other.to_string()]).unwrap(),
            out.page()
        );
        assert!(merge(&photo(), left, right, true, &[name.to_string()]).is_none());
    }
    let same_stamp = registry(other, (2, 14), None, (2, 14));
    assert!(native_merge(&checkpoint(&photo()), &checkpoint(&same_stamp)).is_none());
}

#[test]
fn native_pair_linking_and_copy_use_different_rules() {
    let original = photo();
    let assets = crate::ink::images(&original).unwrap();
    let a = drag(&original, [3; 16], 17, false);
    let b = drag(&original, [4; 16], 17, false);
    let copy = drag(&original, [4; 16], 17, true);
    for (x, y) in [(&a, &b), (&b, &a)] {
        for observed in [true, false] {
            let out = merge(&original, x, y, observed, &assets).unwrap();
            assert_eq!(visible_photos(&out), BTreeSet::from([([3; 16], 17)]));
            assert_eq!(merge(&original, x, &out, observed, &assets).unwrap(), out);
            assert!(merge(&original, x, y, observed, &[]).is_none());
        }
    }
    let out = native_merge(&checkpoint(&a), &checkpoint(&copy)).unwrap();
    assert_eq!(
        visible_photos(out.page()),
        BTreeSet::from([([3; 16], 17), ([4; 16], 17)])
    );
}

fn converted(author: u8, clock: u8, device: bool, legacy: bool, word: &str) -> Vec<u8> {
    let mut w = Writer {
        data: typed_at(author, Some(word), false, 40),
        ..Writer::default()
    };
    let pattern = [0x1f, 1, 1, 0x21, 1, 0x31, 0];
    let i = w
        .data
        .windows(pattern.len())
        .position(|b| b == pattern)
        .unwrap();
    w.data[i + 1] = 2;
    w.data[i + 2] = clock;
    w.data[i + 4] = device.into();
    w.data[i + 6] = legacy.into();
    stroke(&mut w, (2, 14), END, author, false);
    w.data
}

#[test]
fn independent_legacy_conversion_keeps_both_texts_and_the_preferred_drawing() {
    let a = converted(3, 1, true, true, "Alpha");
    let b = converted(4, 1, true, true, "Beta");
    let c = converted(5, 2, false, false, "Gamma");
    let main = checkpoint(&a);
    let other = checkpoint(&b);
    let high = checkpoint(&c);
    let mixed = native_merge(&main, &other).unwrap();
    assert!(mixed.selected_conversion());
    assert_eq!(mixed, native_merge(&other, &main).unwrap());
    assert_eq!(
        live_lines(mixed.page())
            .unwrap()
            .into_keys()
            .collect::<Vec<_>>(),
        [([3; 16], 14)]
    );
    assert!(mixed.page().windows(5).any(|b| b == b"Alpha"));
    assert!(mixed.page().windows(4).any(|b| b == b"Beta"));
    for (x, y) in [(&a, &b), (&b, &a)] {
        assert_eq!(merge(&a, x, y, true, &[]).unwrap(), mixed.page());
    }
    let grouped = native_merge(&mixed, &high).unwrap();
    assert_eq!(
        grouped,
        native_merge(&native_merge(&high, &other).unwrap(), &main).unwrap()
    );
    assert!(grouped.page().windows(5).any(|b| b == b"Gamma"));
    assert!(!grouped.page().windows(5).any(|b| b == b"Alpha"));
    assert!(!grouped.page().windows(4).any(|b| b == b"Beta"));
    let plain = converted(3, 1, true, false, "Alpha");
    let second = converted(4, 1, true, false, "Beta");
    let integrated = native_merge(&checkpoint(&plain), &checkpoint(&second)).unwrap();
    assert!(!integrated.selected_conversion());
    assert_eq!(live_lines(integrated.page()).unwrap().len(), 2);
    let missing = converted(3, 0, false, false, "Alpha");
    let ordinary = native_merge(&checkpoint(&missing), &other).unwrap();
    assert!(!ordinary.selected_conversion());
    assert_eq!(live_lines(ordinary.page()).unwrap().len(), 2);
}

#[test]
fn version_gates_keep_extensions_and_reject_partial_output() {
    let original = photo();
    let raw = original
        .windows(4)
        .rposition(|w| w == [0, 2, 2, 15])
        .unwrap();
    let mut newer = original.clone();
    newer[raw + 2] = 3;
    newer[raw] = 4;
    newer.splice(raw + 4..raw + 4, [9, 1, 2, 3]);
    let next = checkpoint(&newer);
    assert_eq!(next.page(), newer);
    assert_eq!(visible_photos(next.page()), BTreeSet::from([([2; 16], 15)]));
    newer[raw + 1] = 3;
    assert!(crate::ink::framed(&newer));
    assert!(native_changes(None, &newer).is_none());
    let mut w = page(0);
    stroke(&mut w, (1, 14), END, 0, false);
    let mut intact = w.data.clone();
    w.frame(&[0, 1, 2, 217], |w| w.data.extend([2, 3]));
    assert!(native_changes(None, &w.data).is_none());
    intact.extend([255, 255, 255, 255, 2, 0, 0, 201, 1]);
    assert!(!crate::ink::framed(&intact));
    assert!(native_changes(None, &intact).is_none());
}

#[test]
fn optional_unknown_frames_survive_neighboring_edits_and_retries() {
    let mut base = page(0);
    let start = base.data.len();
    base.frame(&[3, 0, 9, 201, 2, 4, 6], |w| {
        w.data.extend([0x1f, 1, 99, 0x5f, 1, 12])
    });
    let raw = &base.data[start..];
    let add = |author| {
        let mut w = Writer {
            data: base.data.clone(),
            ..Writer::default()
        };
        add_authors(&mut w.data, vec![(2, [author; 16])]).unwrap();
        stroke(&mut w, (2, 14), END, author, false);
        native_changes(Some(&base.data), &w.data).unwrap()
    };
    let initial = checkpoint(&base.data);
    let x = add(4);
    let y = add(3);
    let together = native_apply(Some(&initial), &[x.clone(), y.clone(), x.clone()]).unwrap();
    for (a, b) in [(x.clone(), y.clone()), (y, x)] {
        let cp = native_apply(Some(&initial), &[a]).unwrap();
        assert_eq!(native_apply(Some(&cp), &[b]).unwrap(), together);
    }
    assert_eq!(
        together
            .page()
            .windows(raw.len())
            .filter(|w| *w == raw)
            .count(),
        1
    );
    assert_eq!(live_lines(together.page()).unwrap().len(), 2);
    let mut divergent = base.data.clone();
    *divergent.last_mut().unwrap() ^= 3;
    assert!(native_changes(Some(&base.data), &divergent).is_none());
    assert!(native_merge(&initial, &checkpoint(&divergent)).is_none());
}

#[test]
fn wide_author_slots_use_canonical_varints_and_keep_references() {
    let mut names = (1..=256u16)
        .map(|i| {
            let mut name = [0; 16];
            name[..2].copy_from_slice(&i.to_be_bytes());
            name
        })
        .collect::<Vec<_>>();
    let mut a = blank(&names);
    stroke(&mut a, (128, 16), END, 1, false);
    stroke(&mut a, (256, 18), (128, 16), 2, false);
    assert!(a.data.windows(4).any(|w| w == [0x2f, 0x80, 1, 16]));
    assert!(a.data.windows(4).any(|w| w == [0x2f, 0x80, 2, 18]));
    names.swap(126, 127);
    names.swap(254, 255);
    let mut b = blank(&names);
    stroke(&mut b, (127, 16), END, 1, false);
    stroke(&mut b, (255, 18), (127, 16), 2, false);
    assert_eq!(checkpoint(&a.data), checkpoint(&b.data));
    assert!(native_changes(Some(&a.data), &b.data).unwrap().is_empty());
    let mut old = a.data.clone();
    let i = old
        .windows(4)
        .position(|w| w == [0x2f, 0x80, 1, 16])
        .unwrap();
    old.remove(i + 2);
    assert!(native_changes(None, &old).is_none());
    let mut invalid = page(0);
    stroke(&mut invalid, (1, LIMIT), END, 1, false);
    assert!(native_changes(None, &invalid.data).is_none());
    let mut maximum = page(0);
    stroke(&mut maximum, (1, LIMIT - 1), END, 1, false);
    assert_eq!(checkpoint(&maximum.data).max_clock(), LIMIT - 1);
}

// The native eraser can leave a singleton whose left origin is the last
// implicit ID in a compact deletion and whose right origin is a previous
// deletion. Neither origin can be dropped from subsequent saves.
fn compact_erase() -> (Writer, Writer) {
    let mut before = page(2);
    stroke(&mut before, (1, 14), END, 0, true);
    stroke(&mut before, (2, 15), (1, 14), 1, false);
    stroke(&mut before, (2, 16), (2, 15), 2, false);
    let mut after = page(2);
    stroke(&mut after, (1, 14), END, 0, true);
    let erase = |id, left, right, deleted| Item {
        header: [0, 0, 2, 5],
        parent: (0, 11),
        links: Links {
            id,
            left,
            right,
            deleted,
        },
        value: Value::Empty,
    };
    erase((2, 15), (1, 14), END, 2).write(&mut after);
    erase((1, 17), (2, 16), (1, 14), 1).write(&mut after);
    (before, after)
}

#[test]
fn compact_erase_after_web_ink_keeps_the_new_native_tombstone() {
    let (before, after) = compact_erase();
    let start = checkpoint(&before.data);
    let edit = native_changes(Some(&before.data), &after.data).unwrap();
    let applied = native_apply(Some(&start), &[edit.clone()]).expect("explicit compact erase");
    let view = read(applied.page());
    assert_eq!(view.items.len(), 5);
    for id in [(1, 14), (2, 15), (2, 16), (1, 17)] {
        assert_eq!(view.items[&id].links.deleted, 1);
    }
    assert_eq!(view.items[&(1, 17)].links.left, (2, 16));
    assert_eq!(view.items[&(1, 17)].links.right, (1, 14));
    assert_eq!(
        native_apply(None, &[edit.clone(), initial(&before.data)]),
        Some(applied.clone())
    );
    assert_eq!(
        native_merge(&checkpoint(&after.data), &start),
        Some(applied.clone())
    );
    let mut latest = round_trip(&applied);
    for _ in 0..3 {
        let repeat = native_changes(Some(latest.page()), &after.data).unwrap();
        latest = native_apply(Some(&latest), &[repeat, edit.clone()]).unwrap();
        assert_eq!(latest, applied);
        assert_eq!(checkpoint(latest.page()).page(), latest.page());
    }
    // Another writer added a stroke at the same boundary while offline.
    // It must survive both deliveries with every native sample unchanged.
    let mut offline = page(2);
    stroke(&mut offline, (2, 17), (2, 16), 3, false);
    let extra = checkpoint(&offline.data);
    let merged = native_merge(&extra, &latest).unwrap();
    assert_eq!(
        live_lines(merged.page()).unwrap(),
        live_lines(&offline.data).unwrap()
    );
    let local = native_merge(&start, &extra).unwrap();
    assert_eq!(native_apply(Some(&local), &[edit]), Some(merged.clone()));
    assert_eq!(native_merge(&round_trip(&merged), &start), Some(merged));
}

#[test]
fn a_stale_browser_label_inside_an_erase_interval_is_not_a_cycle() {
    let (before, after) = compact_erase();
    let mut pen = [1; 16];
    pen[15] = 2; // Sibling sorts before the original range's author.
    let mut older = blank(&[[1; 16], pen]);
    stroke(&mut older, (1, 14), END, 0, true);
    let mut label = older;
    let original = label.data.clone();
    let mut left = (1, 14);
    for clock in 15..37 {
        stroke(&mut label, (2, clock), left, 3, false);
        left = (2, clock);
    }
    let old = initial(&original);
    let draw = native_changes(Some(&original), &label.data).unwrap();
    let pen = native_changes(Some(&original), &before.data).unwrap();
    let erase = native_changes(Some(&before.data), &after.data).unwrap();
    let installed = native_apply(None, &[old.clone(), pen.clone(), erase.clone()]).unwrap();
    let combined = native_apply(Some(&installed), &[draw.clone()]).expect("concurrent label");
    let expected = live_lines(&label.data).unwrap();
    assert_eq!(expected.len(), 22);
    assert_eq!(live_lines(combined.page()).unwrap(), expected);
    assert_eq!(checkpoint(combined.page()).page(), combined.page());
    assert_eq!(
        native_merge(&installed, &checkpoint(&label.data)),
        Some(combined.clone())
    );
    for changes in [
        [erase.clone(), draw.clone(), old.clone(), pen.clone()],
        [draw.clone(), pen.clone(), erase.clone(), old.clone()],
        [old, pen, draw.clone(), erase.clone()],
    ] {
        assert_eq!(native_apply(None, &changes), Some(combined.clone()));
    }
    let reopened = round_trip(&combined);
    assert_eq!(
        native_apply(Some(&reopened), &[draw, erase]),
        Some(combined)
    );
}

#[test]
fn references_outside_the_parent_list_protect_the_live_pen_branch() {
    let (_, mut source) = compact_erase();
    // Use a distinct, smaller writer than the compact erase.
    let mut sibling = [1; 16];
    sibling[15] = 2;
    add_authors(&mut source.data, vec![(3, sibling)]).unwrap();
    stroke(&mut source, (3, 15), (1, 14), 3, false);
    stroke(&mut source, (3, 16), (3, 15), 4, false);
    let names = authors(&source.data).unwrap();
    let permitted = |data: &[u8]| read(data).display_order(&names).is_some();
    assert!(permitted(&source.data));
    // A raw SceneTextItem is not sorted in the parent list. Its scene
    // envelope remains authoritative even when we cannot read its value.
    for (left, right) in [(END, END), ((3, 16), END), (END, (3, 16))] {
        let mut pending = Writer {
            data: source.data.clone(),
            ..Writer::default()
        };
        Item {
            header: [0, 0, 1, 6],
            parent: (0, 11),
            links: Links {
                id: (1, 40),
                left,
                right,
                deleted: 1,
            },
            value: Value::Opaque(&[], None),
        }
        .write(&mut pending);
        assert_eq!(permitted(&pending.data), left == END && right == END);
    }
    let mut page = read(&source.data);
    let mut placement = page.items[&(3, 16)];
    placement.links.id = (1, 50);
    placement.links.left = (1, 17); // After the reversal, outside the erase interval.
    let Value::Line(pen, _, _) = placement.value else {
        unreachable!()
    };
    placement.value = Value::Line(pen, placement.links.id, Some((3, 16)));
    page.items.insert(placement.links.id, placement);
    assert!(page.display_order(&names).is_none());
    placement.value = Value::Line(pen, placement.links.id, None);
    page.items.insert(placement.links.id, placement);
    assert!(page.display_order(&names).is_some());
    placement.parent = ROOT;
    placement.links.left = (3, 16);
    page.items.insert(placement.links.id, placement);
    assert!(page.display_order(&names).is_none());
}

#[test]
fn compact_erase_does_not_hide_cycles_through_live_or_untyped_rows() {
    let (_, after) = compact_erase();
    let names = authors(&after.data).unwrap();
    for id in [(1, 14), (2, 15), (1, 17)] {
        let mut scene = read(&after.data);
        let mut pen = page(2);
        stroke(&mut pen, id, END, 0, false);
        let other = read(&pen.data);
        let item = scene.items.get_mut(&id).unwrap();
        item.links.deleted = 0;
        item.value = other.items[&id].value;
        if id == (2, 15) {
            scene.items.get_mut(&(1, 17)).unwrap().links.left = id;
        }
        let bytes = scene.write(&names, &names, 0).unwrap();
        assert!(native_apply(None, &[initial(&bytes)]).is_none());
    }
    let mut scene = read(&after.data);
    scene.items.get_mut(&(1, 17)).unwrap().header = [0, 1, 1, 8];
    let bytes = scene.write(&names, &names, 0).unwrap();
    assert!(native_apply(None, &[initial(&bytes)]).is_none());
}

#[test]
fn compact_tombstones_preserve_late_insertions_outside_their_range() {
    let mut original = page(0);
    let mut previous = END;
    for i in 14..17 {
        stroke(&mut original, (1, i), previous, 1, false);
        previous = (1, i);
    }
    let mut erased = page(0);
    Item {
        header: [0, 1, 1, 8],
        parent: (0, 11),
        links: Links {
            id: (1, 14),
            left: END,
            right: END,
            deleted: 3,
        },
        value: Value::Empty,
    }
    .write(&mut erased);
    let mut offline = page(2);
    stroke(&mut offline, (2, 17), (1, 16), 2, false);
    let deletion = native_changes(Some(&original.data), &erased.data).unwrap();
    let replay = native_apply(
        Some(&checkpoint(&original.data)),
        &[deletion, initial(&offline.data)],
    )
    .unwrap();
    assert_eq!(
        live_lines(replay.page())
            .unwrap()
            .into_keys()
            .collect::<Vec<_>>(),
        [([2; 16], 17)]
    );
    let after = native_merge(&checkpoint(&erased.data), &checkpoint(&offline.data)).unwrap();
    assert_eq!(
        native_merge(&after, &checkpoint(&original.data)).unwrap(),
        replay
    );
    assert_eq!(
        native_merge(&replay, &checkpoint(&erased.data)).unwrap(),
        replay
    );
}

#[test]
fn non_owning_references_follow_placements_across_repeated_drags() {
    let original = photo();
    let first = drag(&original, [4; 16], 17, false);
    let second = drag(&first, [3; 16], 18, false);
    let copy = drag(&original, [5; 16], 19, true);
    assert_eq!(
        live_placements(&first),
        Some(HashSet::from([([4; 16], 17)]))
    );
    for before in [&original, &first] {
        let key = live_placements(before).unwrap().into_iter().next().unwrap();
        assert_eq!(
            placement_changes(before, &second),
            Some(HashMap::from([(key, ([3; 16], 18))]))
        );
        assert_eq!(placement_changes(before, &copy), Some(HashMap::new()));
        assert_eq!(
            placement_changes(before, &erase_photo(&second)),
            Some(HashMap::new())
        );
    }
}

fn shifted_photo(author: u8, clock: u64, copy: bool, x: f32) -> Vec<u8> {
    let mut bytes = drag(&photo(), [author; 16], clock, copy);
    bytes[HEADER.len() + 5..HEADER.len() + 7].copy_from_slice(&[1, 1]);
    let idx = bytes
        .windows(6)
        .rposition(|v| v == [0x3c, 65, 0, 0, 0, 16])
        .unwrap()
        + 6;
    for pos in [idx, idx + 16, idx + 32, idx + 48] {
        let old = f32::from_le_bytes(bytes[pos..pos + 4].try_into().unwrap());
        bytes[pos..pos + 4].copy_from_slice(&(old + x).to_le_bytes());
    }
    bytes
}

#[test]
fn hidden_photo_payload_survives_checkpoint() {
    let low = shifted_photo(4, 18, false, 40.);
    let rival = shifted_photo(4, 18, false, 65.);
    let high = shifted_photo(3, 19, false, 92.);
    let originals = [initial(&low), initial(&high), initial(&rival)];
    assert!(native_apply(None, &originals).is_none());
    let pair = round_trip(&native_apply(None, &originals[..2]).unwrap());
    assert!(native_apply(Some(&pair), &originals[2..]).is_none());
    assert!(native_merge(&pair, &checkpoint(&rival)).is_none());
    assert_eq!(native_merge(&pair, &checkpoint(&low)).unwrap(), pair);
    let deleted = initial(&erase_photo(&low));
    let reduced = native_apply(Some(&pair), &[initial(&rival), deleted.clone()]).unwrap();
    let mut full = originals.to_vec();
    full.push(deleted);
    assert_eq!(reduced, native_apply(None, &full).unwrap());
    assert_eq!(
        visible_photos(reduced.page()),
        BTreeSet::from([([3; 16], 19)])
    );
}

// Synthetic controls replayed through the 3.29 reader, integration and
// saver, then reopened and retried through the same native routines. The
// first digest pins every input page. The second covers the saved author,
// clock, erase, original link and x coordinate of every placement.
#[test]
fn native_photo_save_reopen_and_retry_controls() {
    use sha2::{Digest, Sha256};
    fn records(bytes: &[u8]) -> Vec<[u8; 6]> {
        let names = authors(bytes).unwrap();
        let mut data = &bytes[HEADER.len()..];
        let mut rows = Vec::new();
        while !data.is_empty() {
            let (kind, _, body) = block(&mut data).unwrap();
            if kind != 15 {
                continue;
            }
            let owner = |slot: u8| names[&Slot::from(slot)][0];
            let deleted = body[13];
            let linked = deleted == 0 && body[body.len() - 3] == 0x5f;
            let origin = if linked {
                owner(body[body.len() - 2])
            } else {
                0
            };
            if linked {
                assert_eq!(body[body.len() - 1], 15)
            }
            let x = if deleted == 0 {
                f32::from_le_bytes(body[61..65].try_into().unwrap()) as i16
            } else {
                0
            };
            let [a, b] = x.to_le_bytes();
            rows.push([owner(body[4]), body[5], deleted, origin, a, b]);
        }
        rows.sort();
        rows
    }
    let mut inputs = Sha256::new();
    let mut outputs = Sha256::new();
    let assets = crate::ink::images(&photo()).unwrap();
    for (a, b) in [(3, 4), (4, 3)] {
        for ca in [16, 17, 19] {
            for cb in [16, 17, 19] {
                for (copy_a, copy_b) in [(false, false), (false, true), (true, false), (true, true)]
                {
                    let left = shifted_photo(a, ca, copy_a, 200.);
                    let right = shifted_photo(b, cb, copy_b, 600.);
                    let expected = native_apply(None, &[initial(&left), initial(&right)]).unwrap();
                    for (first, second) in [(&left, &right), (&right, &left)] {
                        inputs.update(first);
                        inputs.update(second);
                        let result =
                            native_apply(Some(&checkpoint(first)), &[initial(second)]).unwrap();
                        assert_eq!(result, expected);
                        assert_eq!(native_merge(&result, &checkpoint(second)).unwrap(), result);
                        assert_eq!(
                            merge(&photo(), first, second, false, &assets).unwrap(),
                            result.page()
                        );
                        for row in records(result.page()) {
                            outputs.update(row)
                        }
                    }
                }
            }
        }
    }
    assert_eq!(
        hex::encode(inputs.finalize()),
        "9d7b9b851f7362d30e1e46c1495b025b487909ac8e60376f480e4417fc111482"
    );
    assert_eq!(
        hex::encode(outputs.finalize()),
        "312072f587148d6902c555b9f2eb9d5c3f2cece220498c2d2e305393afb841a4"
    );
}

// Independent native input and output digests for both file roles, all
// combinations of legacy and device flags, and ordinary versus later
// conversions. Counters and local author slots intentionally stay out of
// the output digest. The 3.29 full reader can skip a losing file after
// only its author table and migration block.
#[test]
fn native_conversion_text_and_scene_controls() {
    use sha2::{Digest, Sha256};
    fn record(page: &[u8]) -> Vec<u8> {
        let names = authors(page).unwrap();
        let mut data = &page[HEADER.len()..];
        let mut migration = Vec::new();
        let mut text = Vec::new();
        let mut lines = Vec::new();
        while !data.is_empty() {
            let (kind, _, body) = block(&mut data).unwrap();
            let owner = |slot: u8| names[&Slot::from(slot)][0];
            match kind {
                0 => migration.extend([owner(body[1]), body[2], body[4], body[6]]),
                5 => lines.push([owner(body[4]), body[5], body[13]]),
                7 => {
                    let mut runs = &body[18..];
                    let len = var(&mut runs).unwrap();
                    text.push(len as u8);
                    for _ in 0..len {
                        let row = sub(&mut runs, 12).unwrap();
                        text.extend([owner(row[1]), row[2], row[19]]);
                        text.extend_from_slice(&row[21..]);
                    }
                }
                _ => (),
            }
        }
        lines.sort();
        migration.push(lines.len() as u8);
        migration.extend(lines.into_iter().flatten());
        migration.extend(text);
        migration
    }
    let mut inputs = Sha256::new();
    let mut outputs = Sha256::new();
    for (ca, cb) in [(1, 1), (1, 2), (2, 1)] {
        for flags in 0u8..16 {
            let flag = |bit| flags & (1u8 << bit) != 0u8;
            let a = converted(3, ca, flag(3), flag(1), "A🌱B");
            let b = converted(4, cb, flag(2), flag(0), "Beta");
            let canonical = native_merge(&checkpoint(&a), &checkpoint(&b)).unwrap();
            for (first, second) in [(&a, &b), (&b, &a)] {
                inputs.update(first);
                inputs.update(second);
                let next = native_apply(None, &[initial(first), initial(second)]).unwrap();
                assert_eq!(next, canonical);
                assert_eq!(
                    merge(first, first, second, true, &[]).unwrap(),
                    canonical.page()
                );
                outputs.update(record(next.page()));
            }
        }
    }
    assert_eq!(
        hex::encode(inputs.finalize()),
        "d4d9ca5e1140611438eeed029666c48ac918a4894b5df2ee0eb44d22527cb11e"
    );
    assert_eq!(
        hex::encode(outputs.finalize()),
        "bfa3db5931a59ee5fdeaba31be16b0c616de0f6f69e85a112362381ff5dab754"
    );
}

#[test]
fn a_compact_erase_accepts_independent_late_origins_after_a_split() {
    // These are independent pens. Clock 49 is not linked to 48 as a
    // compact deletion may initially suggest. Both native arrival orders
    // hide the pens on reopen. Retry the compact batch after both splits.
    let mut batch = page(2);
    Item {
        header: [0, 1, 1, 8],
        parent: (0, 11),
        links: Links {
            id: (2, 40),
            left: END,
            right: END,
            deleted: 10,
        },
        value: Value::Empty,
    }
    .write(&mut batch);
    let single = |time| {
        let mut single = page(2);
        stroke(&mut single, (2, time), END, 0, false);
        checkpoint(&single.data)
    };
    let erase = checkpoint(&batch.data);
    let marks = [single(48), single(49)];
    let together = native_merge(&erase, &native_merge(&marks[0], &marks[1]).unwrap()).unwrap();
    for i in 0..2 {
        let middle = round_trip(&native_merge(&erase, &marks[i]).unwrap());
        let end = native_merge(&middle, &marks[1 - i]).unwrap();
        assert_eq!(end, together);
        assert_eq!(native_merge(&erase, &end).unwrap(), end);
        assert_eq!(native_merge(&end, &erase).unwrap(), end);
        assert!(live_lines(end.page()).unwrap().is_empty());
        assert_eq!(read(end.page()).items[&(2, 49)].links.left, END);
    }
}

fn runs(
    name: u8,
    values: &[(u64, Key, Key, u32, &str)],
    width: f32,
    stamp: Option<Key>,
) -> Vec<u8> {
    let mut w = page(name);
    let author = if name == 0 { 1 } else { 2 };
    w.frame(&[0, 1, 1, 7], |w| {
        w.key(0x1f, END);
        w.sub(0x2c, |w| {
            w.sub(0x1c, |w| {
                w.sub(0x1c, |w| {
                    w.var(values.len() as u64);
                    for &(clock, left, right, deleted, value) in values {
                        w.sub(0x0c, |w| {
                            Links {
                                id: (author, clock),
                                left,
                                right,
                                deleted,
                            }
                            .write(w);
                            if deleted == 0 {
                                w.sub(0x6c, |w| {
                                    w.var(value.len() as u64);
                                    w.data.push(1);
                                    w.data.extend(value.as_bytes());
                                })
                            }
                        })
                    }
                })
            });
            w.sub(0x2c, |w| w.sub(0x1c, |w| w.var(0)));
        });
        w.sub(0x3c, |w| {
            w.data.extend((-f64::from(width) / 2.).to_le_bytes());
            w.data.extend(234f64.to_le_bytes());
        });
        w.data.push(0x44);
        w.data.extend(width.to_le_bytes());
        if let Some(stamp) = stamp {
            w.sub(0x5c, |w| {
                w.sub(0x1c, |w| {
                    w.key(0x1f, stamp);
                    w.data.push(0x24);
                    w.data.extend(width.to_le_bytes());
                })
            });
        }
    });
    w.data
}

fn read_runs(bytes: &[u8]) -> (String, f32, Option<Key>) {
    let mut data = &bytes[HEADER.len()..];
    while !data.is_empty() {
        let (kind, _, mut b) = block(&mut data).unwrap();
        if kind != 7 {
            continue;
        }
        b = b.strip_prefix(&[0x1f, 0, 0]).unwrap();
        let mut data = sub(&mut b, 0x2c).unwrap();
        let mut list = sub(&mut data, 0x1c).unwrap();
        let mut values = sub(&mut list, 0x1c).unwrap();
        let mut text = String::new();
        for _ in 0..var(&mut values).unwrap() {
            let mut raw = sub(&mut values, 12).unwrap();
            for code in [0x2f, 0x3f, 0x4f] {
                tag(&mut raw, code).unwrap();
                read_id(&mut raw).unwrap();
            }
            tag(&mut raw, 0x54).unwrap();
            if number(&mut raw).unwrap() == 0 {
                let mut body = sub(&mut raw, 0x6c).unwrap();
                text.push_str(string(&mut body).unwrap());
            }
        }
        let layout = sub(&mut b, 0x3c).unwrap();
        tag(&mut b, 0x44).unwrap();
        let width = f32::from_bits(number(&mut b).unwrap());
        assert_eq!(
            f64::from_le_bytes(layout[..8].try_into().unwrap()),
            -f64::from(width) / 2.
        );
        let mut stamp = None;
        if !b.is_empty() {
            let mut ext = sub(&mut b, 0x5c).unwrap();
            let mut reg = sub(&mut ext, 0x1c).unwrap();
            tag(&mut reg, 0x1f).unwrap();
            stamp = read_id(&mut reg);
            tag(&mut reg, 0x24).unwrap();
            assert_eq!(width, f32::from_bits(number(&mut reg).unwrap()));
            assert!(ext.is_empty() && reg.is_empty() && b.is_empty());
        }
        return (text, width, stamp);
    }
    panic!("missing text")
}

#[test]
fn width_stamp_carries_the_native_layout_across_wide_author_slots_and_restore() {
    let before = runs(3, &[(40, END, END, 0, "Alpha")], 500., None);
    let a = runs(3, &[(40, END, END, 0, "Alpha")], 500., Some((2, 50)));
    for (clock, width, winner) in [(49, 500., 3), (50, 500., 3), (51, 600., 4)] {
        let b = runs(4, &[(40, END, END, 0, "Beta")], 600., Some((2, clock)));
        let result = native_merge(&checkpoint(&a), &checkpoint(&b)).unwrap();
        assert_eq!(
            result,
            native_merge(&checkpoint(&b), &checkpoint(&a)).unwrap()
        );
        let (words, position, stamp) = read_runs(result.page());
        let (author, time) = stamp.unwrap();
        assert_eq!(
            (
                words.as_str(),
                position,
                authors(result.page()).unwrap()[&author][0],
                time
            ),
            ("AlphaBeta", width, winner, clock.max(50))
        );
    }
    let large = blank(&(1u8..=129).map(|i| [i; 16]).collect::<Vec<_>>());
    let b = runs(215, &[(40, END, END, 0, "Beta")], 600., Some((2, 51)));
    let wide = native_merge(&checkpoint(&large.data), &checkpoint(&b)).unwrap();
    assert_eq!(
        read_runs(wide.page()),
        ("Beta".into(), 600., Some((130, 51)))
    );
    let mixed = native_merge(&checkpoint(&before), &wide).unwrap();
    let (bytes, _) = crate::ink::native_restore(mixed.page(), &before, [223; 16], 60).unwrap();
    let change = native_changes(Some(mixed.page()), &bytes).unwrap();
    let restored = native_apply(Some(&mixed), &[change]).unwrap();
    assert_eq!(
        read_runs(restored.page()),
        ("Alpha".into(), 500., Some((131, 61)))
    );
}

#[test]
fn split_pair_keeps_the_signed_original_and_complete_replacements() {
    use crate::{
        log::{Batch, Log, WriteContext},
        Vault,
    };
    let key = "00000000-0000-0000-0000-000000000001/ink";
    let vault = || Vault::new(&[1; 16], &[2; 32]).unwrap();
    let read = |log: &Log, pin: &str| log.read(pin, key, |_| unreachable!()).unwrap();
    // The insertion separates two UTF-16 units of one scalar. No pair
    // of UTF-8 rows could encode that order without changing the payload.
    let original = runs(
        2,
        &[(40, END, END, 0, "A🌱B"), (60, (2, 41), (2, 42), 0, "X")],
        500.,
        None,
    );
    assert_eq!(
        initial(&original).split_original(),
        Some(original.as_slice())
    );
    assert!(native_hash(&original).is_none());

    let pen = |data| {
        let mut w = Writer {
            data,
            ..Default::default()
        };
        stroke(&mut w, (1, 70), END, 0, false);
        w.data
    };
    let annotated = pen(original.clone());
    // A later full rewrite can be independently readable without
    // proving how its fresh text IDs relate to the earlier assignments.
    let rewrite = pen(runs(2, &[(80, END, END, 0, "new")], 500., None));
    assert!(native_hash(&rewrite).is_some());
    let pages = [&original, &annotated, &rewrite];
    let mut log = Log::new(vault());
    let mut saves = Vec::new();
    for (writer, bytes) in (3..).zip(pages) {
        let mut batch = Batch::default();
        batch
            .put(key.into(), read(&log, ""), Some(bytes.clone()))
            .unwrap();
        let seed = [writer; 32];
        let ctx = WriteContext::new(&seed, 1, (0, 0), u64::from(writer), 0);
        let pkg = log.prepare(ctx, "edit", batch).unwrap();
        log.receive(&pkg.save, &pkg.objects).unwrap();
        saves.push(pkg);
        // A frozen column can carry independent pens. The unrelated
        // full rewrite still has no matching character identities.
        if bytes == &rewrite {
            assert_eq!(log.pending(), [key]);
        } else {
            assert!(log.pending().is_empty());
        }
        assert_eq!(log.file_hash("", key).unwrap(), Some(Vault::id(bytes)));
        assert_eq!(read(&log, "").as_ref(), Some(bytes));
    }
    let mut reversed = Log::new(vault());
    for pkg in saves.iter().rev() {
        reversed.receive(&pkg.save, &pkg.objects).unwrap();
    }
    let (snapshot, objects) = log.checkpoint(&[7; 32], 0).unwrap();
    let mut resumed = Log::new(vault());
    resumed.resume(&snapshot.id, &objects).unwrap();
    for replica in [reversed, resumed] {
        assert_eq!(replica.pending(), [key]);
        assert_eq!(replica.state_hash().unwrap(), log.state_hash().unwrap());
        for (pkg, bytes) in saves.iter().zip(pages) {
            assert_eq!(read(&replica, &pkg.save.commitment).as_ref(), Some(bytes));
        }
    }
}

#[test]
fn text_split_erase_and_restore_respect_surrogate_pairs() {
    let full = runs(2, &[(40, END, END, 0, "A🌱B")], 500., None);
    let edited = runs(
        2,
        &[
            (40, END, END, 0, "A"),
            (41, (2, 40), END, 2, ""),
            (43, (2, 42), END, 0, "B"),
        ],
        500.,
        None,
    );
    let old = checkpoint(&full);
    let erased =
        native_apply(Some(&old), &[native_changes(Some(&full), &edited).unwrap()]).unwrap();
    assert_eq!(read_runs(erased.page()).0, "AB");
    assert_eq!(erased.max_clock(), 43);
    assert_eq!(native_merge(&erased, &old).unwrap(), erased);
    let (restore, ids) = crate::ink::native_restore(erased.page(), &full, [5; 16], 48).unwrap();
    assert_eq!(ids[&([2; 16], 41)], ([5; 16], 49));
    assert_eq!(ids[&([2; 16], 42)], ([5; 16], 50));
    assert_eq!(ids.len(), 2);
    let restored = native_apply(
        Some(&erased),
        &[native_changes(Some(erased.page()), &restore).unwrap()],
    )
    .unwrap();
    assert_eq!(read_runs(restored.page()).0, "A🌱B");
    assert_eq!(restored.max_clock(), 50);
    let half = runs(2, &[(42, (2, 41), END, 1, "")], 500., None);
    assert!(native_merge(&old, &checkpoint(&half)).is_none());
}

#[test]
fn layer_deletion_distinguishes_observed_marks_from_concurrent_additions() {
    let mut base = page(0);
    stroke(&mut base, (1, 14), END, 0, false);
    let mut erased = read(&base.data);
    let link = erased.items.get_mut(&(0, 13)).unwrap();
    *link = link.erase(link.header);
    let names = authors(&base.data).unwrap();
    let erased = erased.write(&names, &names, 0).unwrap();
    let mut peer = page(2);
    stroke(&mut peer, (1, 14), END, 0, false);
    stroke(&mut peer, (2, 15), (1, 14), 1, false);
    let prior = checkpoint(&base.data);
    let removal = native_changes(Some(&base.data), &erased).unwrap();
    let erased_only = native_apply(Some(&prior), std::slice::from_ref(&removal)).unwrap();
    assert!(live_lines(erased_only.page()).unwrap().is_empty());
    let addition = native_changes(Some(&base.data), &peer.data).unwrap();
    let both = native_apply(Some(&prior), &[removal.clone(), addition.clone()]).unwrap();
    assert_eq!(live_lines(both.page()).unwrap().len(), 2);
    let other = checkpoint(&peer.data);
    let earlier = round_trip(&checkpoint(&erased));
    for (x, y) in [
        (&earlier, &other),
        (&other, &earlier),
        (&erased_only, &other),
        (&other, &erased_only),
    ] {
        let current = native_merge(x, y).unwrap();
        assert_eq!(current.page(), both.page());
        assert_eq!(native_merge(&current, &earlier).unwrap(), current);
        assert_eq!(native_merge(&current, &other).unwrap(), current);
    }
    assert_eq!(native_apply(Some(&erased_only), &[addition]).unwrap(), both);
    assert_eq!(native_apply(Some(&other), &[removal]).unwrap(), both);
}

#[test]
fn overlay_claims_distinguish_a_retired_id_from_an_unseen_id() {
    let mut w = page(2);
    stroke(&mut w, (0, 18), END, 0, false);
    Item {
        header: [0, 1, 1, 8],
        parent: (0, 11),
        links: Links {
            id: (2, 99),
            left: END,
            right: END,
            deleted: u32::MAX,
        },
        value: Value::Empty,
    }
    .write(&mut w);
    let ids = HashSet::from([
        ([0; 16], 18),
        ([2; 16], 98),
        ([2; 16], 2_000_000_000),
        ([3; 16], 99),
    ]);
    assert_eq!(
        crate::ink::live_placements(&w.data),
        Some(HashSet::from([([0; 16], 18)]))
    );
    assert_eq!(
        crate::ink::retired(&w.data, &ids),
        Some(HashSet::from([([2; 16], 2_000_000_000)]))
    );
    let a = drag(&photo(), [3; 16], 19, false);
    let b = drag(&photo(), [4; 16], 19, false);
    let view = native_merge(&checkpoint(&a), &checkpoint(&b)).unwrap();
    let claims = HashSet::from([([2; 16], 15), ([3; 16], 19), ([4; 16], 19)]);
    assert_eq!(
        crate::ink::retired(view.page(), &claims),
        Some(HashSet::from([([2; 16], 15), ([4; 16], 19)]))
    );
    assert_eq!(
        crate::ink::placement_changes(&photo(), view.page()).unwrap()[&([2; 16], 15)],
        ([3; 16], 19)
    );
}

#[test]
fn converted_blank_legacy_pages_keep_the_unset_orientation() {
    for version in 3..=5 {
        for count in [0u32, 1, 2] {
            let mut bytes =
                format!("reMarkable .lines file, version={version}          ").into_bytes();
            bytes.extend(count.to_le_bytes());
            bytes.resize(bytes.len() + 4 * count as usize, 0);
            let converted =
                crate::codec::convert_legacy(&bytes, [8; 16], Default::default()).unwrap();
            let state = checkpoint(&converted);
            assert_eq!(read(state.page()).trees.len(), count.max(1) as usize);
            assert!(state
                .page()
                .windows(5)
                .any(|w| w == [255, 255, 255, 255, 15]));
            assert_eq!(native_hash(&converted), native_hash(state.page()));
        }
    }
}

#[test]
fn converted_legacy_marks_keep_the_native_tool_color_and_zero_points() {
    for count in [0u32, 3] {
        for tool in (0u32..=7).chain(12..=21).chain(23..=24) {
            let mut raw = b"reMarkable .lines file, version=5          ".to_vec();
            for n in [1, 1, tool, 17] {
                raw.extend(n.to_le_bytes())
            }
            raw.extend(2f64.to_le_bytes());
            raw.extend(0f32.to_le_bytes());
            raw.extend(count.to_le_bytes());
            for _ in 0..count {
                for f in [30f32, 20., 1., 0., 2., 0.5] {
                    raw.extend(f.to_le_bytes())
                }
            }
            let converted =
                crate::codec::convert_legacy(&raw, [8; 16], Default::default()).unwrap();
            let state = checkpoint(&converted);
            let line = read(state.page()).items[&(0, 13)];
            let Value::Line((pen, _), _, _) = line.value else {
                panic!("retained native pen")
            };
            assert_eq!(pen[2], tool as u8);
            assert_eq!(pen[7], 17);
            assert_eq!(pen.len(), 30 + 14 * count as usize);
        }
    }
}

fn pen_case(author: u8, clock: u64, moved: Option<Key>) -> Vec<u8> {
    let mut writer = blank(&[[1; 16], [2; 16], [author; 16]]);
    writer.data[HEADER.len() + 5..HEADER.len() + 7].copy_from_slice(&[1, 1]);
    let at = writer.data.len();
    stroke(&mut writer, (2, 15), END, 0, moved.is_some());
    writer.data[at + 5] = 1;
    let old = writer.data.len();
    stroke(&mut writer, (3, clock), (2, 15), author, false);
    if moved.is_some() {
        let page = read(&writer.data);
        let mut pen = page.items[&(3, clock)];
        let Value::Line(path, time, _) = pen.value else {
            unreachable!()
        };
        pen.value = Value::Line(path, time, moved);
        let mut entry = Writer::default();
        pen.write(&mut entry);
        writer.data.truncate(old);
        writer.data.extend(entry.data);
    }
    writer.data
}

#[test]
fn native_linked_and_independent_pen_controls() {
    use sha2::{Digest, Sha256};
    let mut inputs = Sha256::new();
    let mut outputs = Sha256::new();
    for (a, b) in [(3, 4), (4, 3)] {
        for ca in [16, 17, 19] {
            for cb in [16, 17, 19] {
                for (ma, mb) in [(true, true), (true, false), (false, true), (false, false)] {
                    let first = pen_case(a, ca, ma.then_some((2, 15)));
                    let second = pen_case(b, cb, mb.then_some((2, 15)));
                    let canonical =
                        native_merge(&checkpoint(&first), &checkpoint(&second)).unwrap();
                    for (x, y) in [(&first, &second), (&second, &first)] {
                        inputs.update(x);
                        inputs.update(y);
                        let result = native_apply(None, &[initial(x), initial(y)]).unwrap();
                        assert_eq!(result, canonical);
                        if ma && mb {
                            assert_eq!(merge(x, x, y, true, &[]).unwrap(), result.page());
                        }
                        let names = authors(result.page()).unwrap();
                        let mut rows = Vec::new();
                        for item in read(result.page())
                            .items
                            .values()
                            .filter(|i| i.header[3] == 5)
                        {
                            let (color, original, clock) = match item.value {
                                Value::Line((pen, _), _, Some((slot, clock))) => {
                                    (pen[7], names[&slot][0], clock as u8)
                                }
                                Value::Line((pen, _), _, None) => (pen[7], 0, 0),
                                Value::Empty => (0, 0, 0),
                                _ => unreachable!(),
                            };
                            rows.push([
                                names[&item.links.id.0][0],
                                item.links.id.1 as u8,
                                item.links.deleted as u8,
                                color,
                                original,
                                clock,
                            ]);
                        }
                        rows.sort();
                        for row in rows {
                            outputs.update(row)
                        }
                    }
                }
            }
        }
    }
    assert_eq!(
        hex::encode(inputs.finalize()),
        "5a84b08dc485913c53da0484657ae8835528d49faadb12f7164e1bb69c91fe1d"
    );
    assert_eq!(
        hex::encode(outputs.finalize()),
        "4333d2b90b4b6fa37e4a59dc1e0f069edba0baabb39d7d599e45ba18164bf075"
    );
    // The native reader treats an explicit 0:0 as no move. A self-link
    // names its own family and is retained.
    for origin in [END, (3, 17)] {
        let a = pen_case(3, 17, Some(origin));
        let b = pen_case(4, 17, Some(origin));
        let merged = native_merge(&checkpoint(&a), &checkpoint(&b)).unwrap();
        assert_eq!(live_lines(merged.page()).unwrap().len(), 2);
    }
}

#[test]
fn native_signed_rectangle_and_filename_controls() {
    use sha2::{Digest, Sha256};
    let mut inputs = Sha256::new();
    let mut outputs = Sha256::new();
    for a in [14, 17, 19] {
        for b in [14, 17, 19] {
            for c in [14, 17, 19] {
                for d in [14, 17, 19] {
                    let left = registry(
                        "de000000-0000-4000-a000-000000000001.png",
                        (1, a),
                        Some([-100, 24, 321, 156]),
                        (1, c),
                    );
                    let right = registry(
                        "de000000-0000-4000-a000-000000000001.jpg",
                        (2, b),
                        None,
                        (2, d),
                    );
                    let canonical = native_merge(&checkpoint(&left), &checkpoint(&right)).unwrap();
                    for (x, y) in [(&left, &right), (&right, &left)] {
                        inputs.update(x);
                        inputs.update(y);
                        let result = native_apply(None, &[initial(x), initial(y)]).unwrap();
                        assert_eq!(result, canonical);
                        let mut data = &result.page()[HEADER.len()..];
                        while !data.is_empty() {
                            let (kind, _, body) = block(&mut data).unwrap();
                            if kind != 14 {
                                continue;
                            }
                            let name = &body[27..];
                            let rect = &name[55..];
                            outputs.update(&name[6..8]);
                            outputs.update(&name[15..55]);
                            outputs.update(&rect[6..8]);
                            outputs.update(&rect[13..]);
                        }
                    }
                }
            }
        }
    }
    assert_eq!(
        hex::encode(inputs.finalize()),
        "7bd5edc1fc9e85ecb0e7a3527baf69996ddb0ac4a8590bbb44aa39632a8877d3"
    );
    assert_eq!(
        hex::encode(outputs.finalize()),
        "79655403da0d2cf1bd6dbc5e66cfa2124df5e5b2ad61a7de15292b64250d2ebf"
    );
}
#[test]
fn stored_snapshot_keeps_text_after_one_pen() {
    let bytes = runs(
        2,
        &[(44, END, END, 0, "AB"), (40, END, END, 0, "CD")],
        500.,
        None,
    );
    let mut pen = Writer {
        data: bytes.clone(),
        ..Default::default()
    };
    stroke(&mut pen, (2, 100), END, 0, false);
    let next = native_changes(Some(&bytes), &pen.data).unwrap();
    let out = native_apply(None, &[initial(&bytes), next]).unwrap();
    assert_eq!(read_runs(out.page()).0, "ABCD");
}

#[test]
fn one_interior_text_gap_is_split_in_the_exported_page() {
    let bytes = runs(
        2,
        &[(40, END, END, 0, "ABCD"), (44, (2, 41), (2, 42), 0, "X")],
        500.,
        None,
    );
    let state = checkpoint(&bytes);
    let (restored, _) =
        crate::ink::native_restore(&runs(2, &[], 500., None), state.page(), [5; 16], 50).unwrap();
    let actual = checkpoint(&restored);
    assert_eq!(read_runs(actual.page()).0, "ABXCD");
}

#[test]
fn only_the_winning_width_stamp_must_be_unambiguous() {
    let a = runs(2, &[(40, END, END, 0, "ABC")], 500., Some((2, 44)));
    let b = runs(2, &[(40, END, END, 0, "ABC")], 550., Some((2, 44)));
    let c = runs(2, &[(40, END, END, 0, "ABC")], 600., Some((2, 45)));
    assert!(native_merge(&checkpoint(&a), &checkpoint(&b)).is_none());
    let expected = checkpoint(&c);
    for [x, y, z] in [
        [&a, &b, &c],
        [&a, &c, &b],
        [&b, &a, &c],
        [&b, &c, &a],
        [&c, &a, &b],
        [&c, &b, &a],
    ] {
        let next = native_apply(None, &[initial(x), initial(y), initial(z)]).unwrap();
        assert_eq!(next, expected);
    }
}

#[test]
fn late_registration_is_also_available_in_a_standalone_delta() {
    let mut prior = page(0);
    stroke(&mut prior, (1, 14), END, 1, false);
    let pos = prior.data.len();
    prior.frame(&[0, 1, 1, 9], |w| {
        w.var(1);
        w.sub(12, |w| {
            w.data.push(16);
            w.data.extend([2; 16]);
            w.data.extend(2u16.to_le_bytes());
        });
    });
    let mut edited = Writer {
        data: prior.data.clone(),
        ..Writer::default()
    };
    stroke(&mut edited, (2, 15), (1, 14), 2, false);
    let start = checkpoint(&prior.data);
    let delta = native_changes(Some(&prior.data), &edited.data).unwrap();
    let end = native_apply(Some(&start), &[delta]).unwrap();
    assert_eq!(end, checkpoint(&edited.data));
    assert_eq!(live_lines(end.page()).unwrap().len(), 2);
    let late = &prior.data[pos..];
    assert_eq!(
        end.page()
            .windows(late.len())
            .filter(|v| *v == late)
            .count(),
        1
    );
}

#[test]
fn registration_duplicates_distinguish_ordered_rows_from_separate_edits() {
    let png = "de000000-0000-4000-a000-000000000001.png";
    let jpg = "de000000-0000-4000-a000-000000000001.jpg";
    let a = registry(png, (2, 25), None, (2, 14));
    for (stamp, filename) in [(24, png), (25, jpg), (26, jpg)] {
        let b = registry(jpg, (2, stamp), None, (2, 14));
        let mut w = page(2);
        let head = w.data.len();
        let tail = head + 105;
        w.frame(&[0, 3, 3, 14], |w| {
            w.sub(0x1c, |w| {
                w.var(2);
                w.data.extend(&a[head + 14..tail]);
                w.data.extend(&b[head + 14..tail]);
            })
        });
        w.data.extend(&a[tail..]);
        let frames = [&a[..tail], &b[head..]].concat();
        for (view, expected) in [(&w.data, jpg), (&frames, filename)] {
            assert_eq!(crate::ink::images(view).unwrap(), [expected]);
            let cp = checkpoint(view);
            assert_eq!(crate::ink::images(cp.page()).unwrap(), [expected]);
            assert_eq!(cp.max_clock(), stamp.max(25));
        }
        let independent = native_merge(&checkpoint(&a), &checkpoint(&b));
        if stamp == 25 {
            assert!(independent.is_none());
        } else {
            assert_eq!(
                crate::ink::images(independent.unwrap().page()).unwrap(),
                [filename]
            );
        }
    }
}

fn named_layer(author: Slot, stamp: u64, name: &str, visible: bool) -> Vec<u8> {
    let mut frame = Writer::default();
    frame.frame(&[0, 1, 2, 2], |w| {
        w.key(0x1f, (0, 11));
        w.sub(0x2c, |w| {
            w.key(0x1f, (author, stamp));
            w.sub(0x2c, |w| {
                w.var(name.len() as u64);
                w.data.push(1);
                w.data.extend(name.as_bytes());
            })
        });
        w.sub(0x3c, |w| {
            w.key(0x1f, (author, stamp));
            w.data.extend([0x21, u8::from(visible)]);
        });
    });
    frame.data
}

#[test]
fn repeated_native_nodes_apply_registered_fields_in_physical_order() {
    let base = blank(&[[1; 16], [2; 16], [3; 16]]);
    let first = named_layer(2, 28, "First", false);
    for (slot, stamp, last) in [
        (3, 27, false),
        (3, 29, true),
        (2, 28, true),
        (3, 28, false),
        (1, 28, true),
    ] {
        let second = named_layer(slot, stamp, "Last", true);
        let together = [&base.data[..], &first, &second].concat();
        let expected = checkpoint(&together);
        let frame = if last { &second } else { &first };
        assert!(expected.page().windows(frame.len()).any(|b| b == frame));
        assert_eq!(expected.max_clock(), stamp.max(28));
        let a = [&base.data[..], &first].concat();
        let b = [&base.data[..], &second].concat();
        let merged = native_merge(&checkpoint(&a), &checkpoint(&b));
        if (slot, stamp) == (2, 28) {
            assert!(merged.is_none());
        } else {
            assert_eq!(merged.unwrap(), expected);
        }
    }
}

#[test]
fn optional_frames_cannot_move_between_surviving_pens() {
    let observed = |after| {
        let mut w = page(2);
        for clock in [14, 15] {
            stroke(&mut w, (2, clock), END, 1, false);
            if clock == after {
                w.frame(&[0, 0, 1, 201], |w| w.data.extend([3, 1, 2]));
                w.frame(&[2, 0, 3, 202, 7, 8], |w| w.data.extend([9]));
            }
        }
        w.data
    };
    let (a, b) = (observed(14), observed(15));
    let (x, y) = (checkpoint(&a), checkpoint(&b));
    assert_ne!(x.normalized_hash(), y.normalized_hash());
    for (before, after) in [(&x, &y), (&y, &x)] {
        assert!(native_changes(Some(before.page()), after.page()).is_none());
        assert!(crate::ink::native_restore(before.page(), after.page(), [5; 16], 0).is_none());
        assert!(native_merge(before, after).is_none());
        for observed in [false, true] {
            assert!(merge(before.page(), after.page(), before.page(), observed, &[]).is_none());
        }
        assert!(native_apply(Some(before), &[initial(after.page())]).is_none());
        assert_eq!(native_merge(before, before).as_ref(), Some(before));
    }
}

#[test]
fn an_optional_frame_needs_one_unambiguous_predecessor() {
    let base = page(2).data;
    let body = runs(2, &[(40, END, END, 0, "A")], 500., None);
    let root = &body[base.len()..];
    let extra = &[1, 0, 0, 0, 0, 0, 1, 201, 9][..];
    for frames in [[root, extra, root], [root, root, extra]] {
        let page = [&base[..], &frames.concat()].concat();
        assert!(native_changes(None, &page).is_none());
    }
    // Repeated text elsewhere can still be safely integrated.
    let safe = [&base[..], extra, root, root].concat();
    let expected = [&base[..], extra, root].concat();
    assert_eq!(checkpoint(&safe), checkpoint(&expected));
}

#[test]
fn a_future_property_after_the_counters_cannot_be_discarded() {
    let mut plain = page(0).data;
    let mut data = &plain[HEADER.len()..];
    let (start, end) = loop {
        let start = plain.len() - data.len();
        if block(&mut data).unwrap().0 == 10 {
            break (start, plain.len() - data.len());
        }
    };
    let future = |value| {
        let mut bytes = plain.clone();
        bytes[start] += 3;
        bytes.splice(end..end, [0x91, 1, value]);
        bytes
    };
    let a = future(2);
    for b in [future(3), plain.clone()] {
        assert!(native_changes(Some(&a), &b).is_none());
        assert!(crate::ink::native_restore(&a, &b, [5; 16], 0).is_none());
    }
    // Local counter increments are still ignored.
    plain[start + 9] += 1;
    assert!(native_changes(Some(&page(0).data), &plain)
        .unwrap()
        .is_empty());
}

fn scene_marker(kind: u8, deleted: u32, tail: &[u8]) -> Vec<u8> {
    let mut body = Writer::default();
    body.frame(&[0, 0, 1, kind], |w| {
        w.key(0x1f, (0, 11));
        w.key(0x2f, (1, 15));
        w.key(0x3f, END);
        w.key(0x4f, END);
        w.data.push(0x54);
        w.data.extend(deleted.to_le_bytes());
        w.data.extend(tail);
    });
    body.data
}

#[test]
fn scene_text_and_tombstone_ids_reserve_their_entire_span_on_restore() {
    for kind in [6, 8] {
        // Same opaque discriminator and bytes as the SDK's wire control.
        for tail in [&[][..], &[0x6c, 4, 0, 0, 0, 17, 99, 0, 255]] {
            let marker = scene_marker(kind, 3, tail);
            let make = |erase| {
                let mut w = page(0);
                stroke(&mut w, (1, 14), END, 1, erase);
                w.data.extend(&marker);
                w.data
            };
            let (active, erased) = (make(false), make(true));
            let old = checkpoint(&erased);
            assert_eq!(old.max_clock(), 17);
            let (bytes, aliases) =
                crate::ink::native_restore(&erased, &active, [1; 16], 0).unwrap();
            assert_eq!(aliases[&([1; 16], 14)], ([1; 16], 18));
            let edit = native_changes(Some(&erased), &bytes).unwrap();
            let restored = native_apply(Some(&old), &[edit]).unwrap();
            assert_eq!(restored.max_clock(), 18);
            assert!(restored.page().windows(marker.len()).any(|v| v == marker));
            assert_eq!(native_merge(&restored, &old), Some(restored));
        }
        for invalid in [&[0x6c, 0, 0, 0, 0][..], &[0x6c, 4, 0, 0, 0, 17]] {
            let mut w = page(0);
            w.data.extend(scene_marker(kind, 1, invalid));
            assert!(native_changes(None, &w.data).is_none());
        }
    }
}

#[test]
fn a_scene_text_block_preserves_its_original_slots_and_raw_position() {
    // The 3.29 reader calls this an unknown CrdtTextItem and retains its
    // complete payload. The SDK still exposes the IDs to other editors.
    let names = [[1; 16], [9; 16], [2; 16]];
    let mut source = blank(&names);
    stroke(&mut source, (1, 14), END, 1, false);
    let mut marker = scene_marker(6, 3, &[]);
    marker[12] = 2;
    source.data.extend(&marker);
    stroke(&mut source, (1, 18), END, 2, false);
    let original = checkpoint(&source.data);
    assert_eq!(original.page(), source.data);
    assert!(crate::ink::guest_ink(original.page()).is_err());
    let mut peer = blank(&names);
    stroke(&mut peer, (2, 16), END, 3, false);
    assert!(native_merge(&original, &checkpoint(&peer.data)).is_none());
}

#[test]
fn opaque_prelude_frames_survive_a_new_dictionary_and_peer_migration() {
    let original = page(0).data;
    let mut rest = &original[HEADER.len()..];
    assert_eq!(block(&mut rest).unwrap().0, 9);
    let names = &original[HEADER.len()..original.len() - rest.len()];
    assert_eq!(block(&mut rest).unwrap().0, 0);
    let optional = &[1, 0, 0, 0, 0, 0, 1, 201, 9][..];
    for prefix in [[optional, names], [names, optional]] {
        let source = [HEADER, &prefix.concat(), rest].concat();
        let first = checkpoint(&source);
        assert_eq!(native_merge(&first, &first).as_ref(), Some(&first));
        let combined = native_merge(&first, &checkpoint(&original)).unwrap();
        assert_eq!(checkpoint(combined.page()).page(), combined.page());
        assert!(combined.page()[HEADER.len()..].starts_with(&prefix.concat()));
    }
    // A scene text tombstone before its dictionary previously made
    // every replay generate another late, opaque copy of the dictionary.
    let body = scene_marker(6, 1, &[]);
    let late = [HEADER, &body, names, rest].concat();
    assert!(native_apply(None, &[initial(&late)]).is_none());
    let valid = [HEADER, names, &body, rest].concat();
    let first = checkpoint(&valid);
    assert_eq!(native_merge(&first, &first).as_ref(), Some(&first));
    assert!(native_merge(&first, &checkpoint(&original)).is_none());
}

mod import;
mod variants;

mod repeated;
mod retained;
pub(super) mod scene_info;

mod unattached;

#[test]
fn a_retired_photo_keeps_its_identity_as_an_original_or_a_move() {
    for copy in [true, false] {
        let first = shifted_photo(4, 18, copy, 40.);
        let other = shifted_photo(4, 18, !copy, 40.);
        let mut page = read(&first);
        let names = authors(&first).unwrap();
        let item = page
            .items
            .values_mut()
            .find(|v| v.links.id.1 == 18)
            .unwrap();
        *item = item.erase(item.header);
        let deleted = page.write(&names, &names, 0).unwrap();
        let high = shifted_photo(3, 19, false, 92.);
        histories::retired(&photo(), [&first, &high, &deleted, &other]).unwrap();
        let reports = [initial(&first), initial(&deleted), initial(&other)];
        assert!(native_apply(None, &reports).is_none());
        let resumed = round_trip(&native_apply(None, &reports[..2]).unwrap());
        assert!(!resumed.needs_original_replay());
        assert!(native_apply(Some(&resumed), &reports[2..]).is_none());
        let unknown = checkpoint(&deleted);
        assert!(native_apply(Some(&unknown), &reports[2..]).is_some());
        let mut encoded = serde_json::to_value(&resumed).unwrap();
        let mut bare = serde_json::to_value(&unknown).unwrap();
        bare["rules"] = "Original".into();
        let legacy: NativeCheckpoint = serde_json::from_value(bare).unwrap();
        assert!(legacy.needs_original_replay());
        assert!(native_apply(Some(&legacy), &reports[2..]).is_none());
        if copy {
            let local = &encoded["rules"]["Moves"][0]["plain"][0];
            let mut split = encoded.clone();
            let id = authors(resumed.page()).unwrap()[&(local[0].as_u64().unwrap() as Slot)];
            split["view"]["evidence"]["implicit"] = serde_json::json!([[id, local[1]]]);
            let invalid = serde_json::from_value(split).unwrap();
            assert!(native_apply(Some(&invalid), &[]).is_none());
            let keys = encoded["rules"]["Moves"][0]["plain"]
                .as_array_mut()
                .unwrap();
            assert!(!keys.is_empty());
            keys.push(keys[0].clone());
            let invalid = serde_json::from_value(encoded).unwrap();
            assert!(native_apply(Some(&invalid), &[]).is_none());
        }
    }
}
