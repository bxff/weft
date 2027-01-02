use super::*;

fn nested_layer(add: bool, delete: bool) -> Vec<u8> {
    let mut original = page(2);
    stroke(&mut original, (2, 17), END, 1, false);
    if add {
        stroke(&mut original, (2, 18), (2, 17), 2, false);
    }
    let mut p = read(&original.data);
    let table = authors(&original.data).unwrap();
    let inner = (2, 15);
    let outer = (0, 11);
    let link = (2, 16);
    p.trees.insert(
        inner,
        Tree {
            header: [0, 1, 1, 1],
            node: END,
            update: 1,
            parent: outer,
        },
    );
    p.layers.insert(inner, p.layers[&outer].clone());
    p.items.insert(
        link,
        Item {
            header: [0, 1, 1, 4],
            parent: outer,
            links: Links {
                id: link,
                left: END,
                right: END,
                deleted: 0,
            },
            value: Value::Group(inner),
        },
    );
    for item in p.items.values_mut() {
        if matches!(item.value, Value::Line(..)) {
            item.parent = inner;
        } else if delete && matches!(item.value, Value::Group(..)) {
            *item = item.erase(item.header);
        }
    }
    p.order.splice(
        p.order.len() - 1 - usize::from(add)..p.order.len() - 1 - usize::from(add),
        [
            Record::Tree(inner),
            Record::Layer(inner),
            Record::Item(link),
        ],
    );
    p.write(&table, &table, 0).unwrap()
}

#[cfg(unix)]
mod emitted_runs {
    use super::*;
    use crate::ink::{apply_borrowed, apply_with_runs, binding_lines};

    // The oracle reparses every byte of the fully selected checkpoint, without
    // consulting any certificate. It must find exactly the advertised live ID
    // and layer pairs, without any assumptions about the ordering of wire slots.
    fn compare(
        base: Option<&NativeCheckpoint>,
        edits: &[&NativeChange],
    ) -> (NativeCheckpoint, Option<BTreeMap<Portable, Portable>>) {
        PEN_READS.set(0);
        let expected = apply_borrowed(base, edits).expect("valid control selection");
        let reads = PEN_READS.replace(0);
        let (actual, runs) = apply_with_runs(base, edits).expect("lost valid selection");
        assert_eq!(PEN_READS.get(), reads, "ownership decoded another page");
        assert_eq!(expected, actual);
        assert_eq!(expected.delivery_bytes(), actual.delivery_bytes());
        let Some(runs) = runs else {
            return (actual, None);
        };
        let runs = runs.runs;
        assert_eq!(actual.delivery_bytes().as_ref(), actual.page());
        assert!(runs.windows(2).all(|pair| pair[0].last < pair[1].first));
        let budget = actual.page().len() / (8 * size_of::<crate::ink::PenRun>());
        assert!(runs.capacity() <= budget.max(64));
        let mut found = BTreeMap::new();
        let live = binding_lines(actual.page(), false)
            .expect("proof on an unreadable selection")
            .into_iter()
            .map(|(id, (_, parent, _))| (id, parent))
            .collect::<BTreeMap<_, _>>();
        for run in runs {
            assert_eq!(run.first.0, run.last.0, "range crosses writers");
            assert!(
                run.first.1 <= run.last.1 && run.last.1 - run.first.1 < live.len() as u64,
                "impossible width"
            );
            for c in run.first.1..=run.last.1 {
                let id = (run.first.0, c);
                assert!(found.insert(id, run.parent).is_none(), "overlapping runs");
                assert_eq!(
                    live.get(&id),
                    Some(&run.parent),
                    "hole, wrong author or wrong parent"
                );
            }
        }
        assert_eq!(found, live, "missing pen or truncated certificate");
        (actual, Some(found))
    }

    #[test]
    fn a_live_pen_cannot_certify_an_unchecked_image_or_system_pen_parent() {
        for image in [false, true] {
            let mut w = page(2);
            if image {
                w.data = photo();
            } else {
                stroke(&mut w, (0, 15), END, 0, false);
            }
            stroke(&mut w, (1, 16), END, 0, false);
            let table = authors(&w.data).unwrap();
            let mut scene = read(&w.data);
            scene.items.get_mut(&(1, 16)).unwrap().parent = ROOT;
            let valid = scene.write(&table, &table, 0).unwrap();
            assert!(compare(None, &[&initial(&valid)]).1.is_some());

            // Keep the tree and its root membership, but drop the layer
            // used only by the non-ownable placement. Ownership alone
            // still sees the valid root pen. Placement validation fails.
            scene.order.retain(|r| *r != Record::Layer((0, 11)));
            let raw = scene.write(&table, &table, 0).unwrap();
            let (cp, runs) = compare(None, &[&initial(&raw)]);
            assert_eq!(binding_lines(cp.page(), false).unwrap().len(), 1);
            assert!(live_placements(cp.page()).is_none());
            assert!(runs.is_none());
        }
    }

    #[test]
    fn mako_paste_proves_old_anchored_pens_and_new_layer_pens_together() {
        let raw = include_bytes!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/mako-p1.rm"
        ));
        // Compare layout across an author remap using the edit projection.
        // compare() still verifies every emitted owner against binding_lines.
        let old = edit_lines(raw).unwrap();
        assert_eq!(old.len(), 3287);
        assert!(old.values().any(|(_, _, anchor)| anchor.is_some()));
        let seed = initial(raw);
        let mut page = Writer {
            data: raw.to_vec(),
            ..Default::default()
        };
        // The paste follows the implicit tail of the last compact erase
        // on Layer 1. The new writer sorts before both original authors.
        add_authors(&mut page.data, vec![(3, [7; 16])]).unwrap();
        let mut left = (1, 54_691);
        for clock in 54_776..54_798 {
            stroke(&mut page, (3, clock), left, 0, false);
            left = (3, clock);
        }
        let edit = native_changes(Some(raw), &page.data).unwrap();
        let (cp, proof) = compare(None, &[&seed, &edit]);
        let proof = proof.expect("full binding reparse for unmodified Mako plus paste");
        assert_eq!(proof.len(), old.len() + 22);
        for clock in 54_776..54_798 {
            assert_eq!(proof[&([7; 16], clock)], ([0; 16], 11));
        }
        let current = edit_lines(cp.page()).unwrap();
        assert!(old.iter().all(|(id, pen)| current.get(id) == Some(pen)));
    }

    #[test]
    fn compact_erase_leaves_another_writers_same_clocks_live() {
        let mut w = page(2);
        Item {
            header: [0, 0, 2, 5],
            parent: (0, 11),
            links: Links {
                id: (1, 14),
                left: END,
                right: END,
                deleted: 1_000_000_000,
            },
            value: Value::Empty,
        }
        .write(&mut w);
        stroke(&mut w, (1, 1_000_000_014), (1, 1_000_000_013), 0, false);
        stroke(&mut w, (2, 14), END, 0, false);
        let (_, proof) = compare(None, &[&initial(&w.data)]);
        let proof = proof.unwrap();
        assert_eq!(proof.len(), 2);
        assert!(proof.contains_key(&([2; 16], 14)));
        assert!(proof.contains_key(&([1; 16], 1_000_000_014)));
        assert!(!proof.contains_key(&([1; 16], 14)));
    }

    #[test]
    fn no_bridge_over_gaps_or_erasures_and_no_second_parse() {
        let mut w = page(2);
        stroke(&mut w, (2, 14), END, 0, false);
        let start = initial(&w.data);
        let (_, single) = compare(None, &[&start]);
        assert_eq!(
            single.unwrap(),
            BTreeMap::from([(([2; 16], 14), ([0; 16], 11))])
        );
        let original = w.data.clone();
        let mut prev = (2, 14);
        for clock in 15..815 {
            if clock == 31 {
                continue;
            }
            stroke(&mut w, (2, clock), prev, 1, false);
            prev = (2, clock);
        }
        let append = native_changes(Some(&original), &w.data).unwrap();
        let table = authors(&w.data).unwrap();
        let mut p = read(&w.data);
        for at in [15, 30, 32, 125, 127, 128, 813] {
            let pen = p.items.get_mut(&(2, at)).unwrap();
            *pen = pen.erase(pen.header);
        }
        let erased = p.write(&table, &table, 0).unwrap();
        let erase = native_changes(Some(&w.data), &erased).unwrap();
        let edits = [&start, &append, &erase];
        PEN_READS.set(0);
        let control = apply_borrowed(None, &edits).unwrap();
        let reads = PEN_READS.get();
        // The selected rows contain 800 pen records and seven explicit erasures.
        // Applying and certifying must not decode the output as another source.
        assert_eq!(reads, 807);
        PEN_READS.set(0);
        let (fast, runs) = apply_with_runs(None, &edits).unwrap();
        assert_eq!(fast, control);
        assert!(
            runs.is_some(),
            "singleton erasures should split, not disable, the proof"
        );
        assert_eq!(
            PEN_READS.get(),
            reads,
            "certificate decoded another native page"
        );
        let (head, proof) = compare(None, &edits);
        let proof = proof.unwrap();
        assert_eq!(proof.len(), 793);
        for id in [15, 30, 31, 32, 125, 127, 128, 813] {
            assert!(!proof.contains_key(&([2; 16], id)));
        }
        assert!(!proof.contains_key(&([1; 16], 14)));
        let (reverse, again) = compare(None, &[&erase, &start, &append, &erase]);
        assert_eq!(head, reverse);
        assert_eq!(again, Some(proof));
        let prior =
            postcard::from_bytes::<NativeCheckpoint>(&postcard::to_allocvec(&head).unwrap())
                .unwrap();
        assert_eq!(compare(Some(&prior), &[&erase]).0, head);
    }

    #[test]
    fn remapped_writers_and_duplicate_rows_still_have_exact_ids() {
        let seed = page(0);
        let old = initial(&seed.data);
        let actor = |id| {
            let mut w = page(id);
            for c in 14..20 {
                stroke(
                    &mut w,
                    (2, c),
                    if c == 14 { END } else { (2, c - 1) },
                    id,
                    false,
                );
            }
            native_changes(Some(&seed.data), &w.data).unwrap()
        };
        let a = actor(6);
        let b = actor(3);
        let (ab, _) = compare(None, &[&old, &a, &b]);
        let (ba, _) = compare(None, &[&b, &old, &a, &a]);
        assert_eq!(ab, ba);
        let lines = binding_lines(ab.page(), false).unwrap();
        assert_eq!(lines.len(), 12);
        assert!([3, 6]
            .into_iter()
            .all(|n| lines.contains_key(&([n; 16], 14))));
        assert!(apply_borrowed(None, &[&a]).is_none());
        assert!(
            apply_with_runs(None, &[&a]).is_none(),
            "sparse edit without its origin"
        );
    }

    #[test]
    fn attachment_is_distinct_from_successful_native_materialization() {
        let before = nested_layer(false, false);
        let start = initial(&before);
        let erase = native_changes(Some(&before), &nested_layer(false, true)).unwrap();
        let add = native_changes(Some(&before), &nested_layer(true, false)).unwrap();
        let (active, _) = compare(None, &[&start]);
        assert_eq!(
            binding_lines(active.page(), false).unwrap()[&([2; 16], 17)].1,
            ([2; 16], 15)
        );
        let (detached, proof) = compare(None, &[&start, &erase]);
        assert!(read(detached.page()).items.contains_key(&(2, 17)));
        assert!(proof.is_none_or(|lines| lines.is_empty()));
        let (restored, _) = compare(None, &[&erase, &add, &start]);
        assert_eq!(binding_lines(restored.page(), false).unwrap().len(), 2);
        // A lone observed removal has no group ancestry with which to
        // reattach a concurrent stroke. The same input delta now stays hidden.
        let old = initial(&nested_layer(false, true));
        let (unresolved, _) = compare(None, &[&old, &add]);
        assert!(binding_lines(unresolved.page(), false).unwrap().is_empty());
    }

    #[test]
    fn unusual_frames_and_missing_stamps_preserve_the_standard_checkpoint() {
        let mut base = page(2);
        let at = base.data.len();
        stroke(&mut base, (2, 22), END, 1, false);
        let mut opaque = base.data.clone();
        future_value(&mut opaque, at, &[0xdf, 1, 2, 44]);
        let mut extended = base.data.clone();
        extended[at + 4] = 3;
        extended.splice(at + 8..at + 8, [9, 1, 2]);
        let mut unbound = base.data.clone();
        let stamp = unbound
            .windows(3)
            .rposition(|b| b == [0x6f, 2, 22])
            .unwrap();
        unbound[stamp + 1] = 4;
        let mut text_marker = page(0);
        stroke(&mut text_marker, (1, 14), END, 1, false);
        text_marker.data.extend(scene_marker(6, 3, &[]));
        base.frame(&[3, 0, 9, 201, 2, 4, 6], |w| {
            w.data.extend([0x1f, 1, 99, 0x5f, 1, 12])
        });
        for (label, bytes) in [
            ("value", opaque),
            ("extension", extended),
            ("timestamp", unbound),
            ("unknown", base.data),
            ("scene text", text_marker.data),
        ] {
            let edit = initial(&bytes);
            assert!(
                compare(None, &[&edit]).1.is_none(),
                "unexpected certificate for {label}"
            );
        }
        let alpha = initial(&converted(3, 1, true, true, "Alpha"));
        let beta = initial(&converted(4, 1, true, true, "Beta"));
        let (mixed, proof) = compare(None, &[&alpha, &beta]);
        assert!(mixed.selected_conversion() && proof.is_none());
    }

    #[test]
    fn outside_the_run_budget_never_returns_a_prefix_proof() {
        // Browser-independent UUID order; reversing the native little-endian
        // author spelling changes both the UUID and lookup order.
        let a = [9, 0, 0, 1, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
        let b = [1, 0, 0, 9, 6, 7, 4, 5, 8, 9, 10, 11, 12, 13, 14, 15];
        let mut page = blank(&[[1; 16], a, b]);
        let mut prev = END;
        for i in 0..65 {
            let id = (2 + (i % 2) as u16, 14 + 3 * i);
            stroke(&mut page, id, prev, 2, false);
            prev = id;
            if i == 63 || i == 64 {
                let edit = initial(&page.data);
                let (applied, proof) = compare(None, &[&edit]);
                let names = binding_lines(applied.page(), false).unwrap();
                assert_eq!(names.len(), i as usize + 1);
                assert!(names.contains_key(&(uuid(a), 14)) && names.contains_key(&(uuid(b), 17)));
                assert_eq!(proof.is_some(), i == 63);
            }
        }

        // A large contiguous prefix permits more than 64 runs, but the
        // final allocation must not double past the actual page budget.
        let mut w = super::page(2);
        let mut left = END;
        for i in 0_u64..640 {
            let id = (2, 14 + i + i.saturating_sub(511));
            stroke(&mut w, id, left, 0, false);
            left = id;
            if i == 575 || i == 639 {
                let (_, proof) = compare(None, &[&initial(&w.data)]);
                assert_eq!(proof.is_some(), i == 575);
            }
        }
    }

    #[test]
    fn hidden_is_attached_and_only_a_known_single_conversion_can_prove_ownership() {
        let mut w = page(2);
        w.data.extend(named_layer(2, 28, "Hidden", false));
        stroke(&mut w, (2, 29), END, 0, false);
        let (hidden, _) = compare(None, &[&initial(&w.data)]);
        assert_eq!(binding_lines(hidden.page(), false).unwrap().len(), 1);
        let raw = include_bytes!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/format-origin-chronological.rm"
        ))
        .as_slice();
        let mut changed = Writer {
            data: raw.to_vec(),
            ..Default::default()
        };
        stroke(&mut changed, (1, 1201), END, 0, false);
        let first = initial(raw);
        let edit = native_changes(Some(raw), &changed.data).unwrap();
        let (applied, proof) = compare(None, &[&first, &edit]);
        assert_ne!(applied.delivery_bytes().as_ref(), applied.page());
        assert!(proof.is_none());
        for (clock, legacy) in [(0, false), (1, true), (2, false)] {
            let edit = initial(&converted(5, clock, false, legacy, "Gamma"));
            let (cp, proof) = compare(None, &[&edit]);
            assert_eq!(binding_lines(cp.page(), false).unwrap().len(), 1);
            if clock == 0 {
                assert!(
                    proof.is_none(),
                    "a missing conversion cannot prove ownership"
                );
            } else {
                assert_eq!(
                    proof.unwrap(),
                    BTreeMap::from([(([5; 16], 14), ([0; 16], 11))])
                );
                let foreign = initial(&converted(6, clock, false, legacy, "Delta"));
                let (joined, incompatible) = compare(None, &[&edit, &foreign]);
                assert!(joined.selected_conversion() && incompatible.is_none());
            }
        }
    }

    #[test]
    fn real_tables_text_images_and_wide_retirements_keep_exact_selection() {
        for bytes in [
            include_bytes!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../fixtures/ferrari-bridge-real-page.rm"
            ))
            .as_slice(),
            include_bytes!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../fixtures/ferrari-text-sizes-numbered.rm"
            ))
            .as_slice(),
            include_bytes!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../fixtures/ferrari-poc-append-history.rm"
            ))
            .as_slice(),
            &older_erase(),
            &photo(),
        ] {
            let edit = initial(bytes);
            compare(None, &[&edit]);
        }
        // The ASCII root shares the scene with a visible pen; its anchor
        // contributes geometry even though no pen identifier changed.
        let bytes = typed(2, Some("text"), false);
        let table = authors(&bytes).unwrap();
        let mut scene = read(&bytes);
        let fields = &mut scene.layers.get_mut(&(0, 11)).unwrap().fields;
        for (code, value) in [
            (0x7c, Field::Ref((0, LIMIT + 1))),
            (0x8c, Field::Raw(&[0x21, 2])),
            (0x9c, Field::Raw(&[0x24, 0, 0, 0, 0])),
            (0xac, Field::Raw(&[0x24, 0, 0, 0, 0x40])),
        ] {
            fields.insert(
                code,
                Register {
                    stamp: (1, 19),
                    value,
                },
            );
        }
        let mut w = Writer {
            data: scene.write(&table, &table, 0).unwrap(),
            ..Default::default()
        };
        stroke(&mut w, (1, 21), END, 0, false);
        let edit = initial(&w.data);
        let (cp, proof) = compare(None, &[&edit]);
        assert!(binding_lines(cp.page(), false)
            .unwrap()
            .values()
            .all(|(_, _, anchor)| anchor.is_some()));
        assert_eq!(proof.unwrap()[&([1; 16], 21)], ([0; 16], 11));
        // The normal layer parser still has to accept every anchor field.
        let layer = scene.layers.get_mut(&(0, 11)).unwrap();
        layer.fields.get_mut(&0x8c).unwrap().value = Field::Raw(&[0x21, 3]);
        w.data = scene.write(&table, &table, 0).unwrap();
        stroke(&mut w, (1, 21), END, 0, false);
        assert!(native_changes(None, &w.data).is_none());
        assert!(binding_lines(&w.data, false).is_none());
    }
}

#[test]
fn concurrent_ink_survives_nested_layer_removal() {
    let base = nested_layer(false, false);
    let removed = nested_layer(false, true);
    let drawn = nested_layer(true, false);
    let original = checkpoint(&base);
    let drop = native_changes(Some(&base), &removed).unwrap();
    let ink = native_changes(Some(&base), &drawn).unwrap();
    let erased = native_apply(Some(&original), std::slice::from_ref(&drop)).unwrap();
    assert_eq!(live_lines(erased.page()).unwrap().len(), 0);
    let both = native_apply(Some(&original), &[drop.clone(), ink.clone()]).unwrap();
    assert_eq!(live_lines(both.page()).unwrap().len(), 2);
    let added = checkpoint(&drawn);
    for (x, y) in [
        (&erased, &added),
        (&added, &erased),
        (&both, &added),
        (&both, &erased),
    ] {
        assert_eq!(native_merge(x, y), Some(both.clone()));
    }
    let earlier = checkpoint(&removed);
    assert_eq!(native_merge(&earlier, &added).unwrap().page(), both.page());
    // A sparse pen delta and an already detached snapshot lack the old
    // group identity. Keep the mark and reconnect it once that arrives.
    let unresolved = native_apply(Some(&earlier), &[ink]).unwrap();
    assert!(read(unresolved.page()).items.contains_key(&(2, 18)));
    assert!(live_lines(unresolved.page()).unwrap().is_empty());
    assert_eq!(native_merge(&unresolved, &original).unwrap(), both);
    let again = nested_layer(true, true);
    let redrop = native_changes(Some(both.page()), &again).unwrap();
    let retired = native_apply(Some(&both), &[redrop]).unwrap();
    assert!(live_lines(retired.page()).unwrap().is_empty());
    assert_eq!(native_merge(&retired, &added).unwrap(), retired);
    assert_eq!(native_apply(Some(&added), &[drop]).unwrap(), both);
}

fn layer_edit(before: &NativeCheckpoint, bytes: &[u8]) -> NativeCheckpoint {
    let change = native_changes(Some(before.page()), bytes).unwrap();
    native_apply(Some(before), &[change]).unwrap()
}

fn restore_layer(
    before: &NativeCheckpoint,
    target: &[u8],
    author: u8,
    floor: u64,
) -> NativeCheckpoint {
    let (bytes, _) =
        crate::ink::native_restore(before.page(), target, [author; 16], floor).unwrap();
    layer_edit(before, &bytes)
}

fn append_to_inner(source: &[u8], id: Key) -> Vec<u8> {
    let mut item = read(source).items[&(2, 17)];
    let Value::Line(pen, ..) = item.value else {
        unreachable!()
    };
    item.links.left = item.links.id;
    item.links.id = id;
    item.value = Value::Line(pen, id, None);
    let mut w = Writer {
        data: source.to_vec(),
        ..Default::default()
    };
    item.write(&mut w);
    w.data
}

fn detach_layers(source: &[u8]) -> Vec<u8> {
    let names = authors(source).unwrap();
    let mut page = read(source);
    for item in page.items.values_mut() {
        if matches!(item.value, Value::Group(_)) {
            *item = item.erase(item.header);
        }
    }
    page.write(&names, &names, 0).unwrap()
}

#[test]
fn deleting_a_restored_layer_covers_newly_seen_ink_but_not_concurrent_ink() {
    let active = nested_layer(false, false);
    let detached = layer_edit(&checkpoint(&active), &nested_layer(false, true));
    let restored = restore_layer(&detached, &active, 8, 45);
    let added = append_to_inner(restored.page(), (2, 61));
    let peer = append_to_inner(restored.page(), (1, 62));
    let drawn = layer_edit(&restored, &added);
    assert_eq!(live_lines(drawn.page()).unwrap().len(), 2);

    let deleted = detach_layers(&added);
    let ink = native_changes(Some(restored.page()), &added).unwrap();
    let erase = native_changes(Some(&added), &deleted).unwrap();
    let closed = layer_edit(&restored, &deleted);
    assert!(live_lines(closed.page()).unwrap().is_empty());
    assert_eq!(closed.page(), checkpoint(&deleted).page());
    assert_eq!(closed, layer_edit(&drawn, &deleted));
    assert_eq!(
        closed,
        native_apply(Some(&restored), &[erase.clone(), ink, erase]).unwrap()
    );
    assert_eq!(closed, native_merge(&round_trip(&closed), &drawn).unwrap());

    // Both a live peer and its physical file still need the ancestor links.
    let open = native_merge(&layer_edit(&restored, &peer), &closed).unwrap();
    assert_eq!(
        open.page(),
        native_merge(&closed, &checkpoint(&peer)).unwrap().page()
    );
    let lines = live_lines(open.page()).unwrap();
    assert_eq!(lines.len(), 3);
    for (id, line) in live_lines(drawn.page()).unwrap() {
        assert_eq!(lines[&id], line);
    }
}

#[test]
fn concurrent_restores_share_one_native_membership_and_keep_independent_ink() {
    let before = nested_layer(false, false);
    let after = nested_layer(true, false);
    let detached = layer_edit(&checkpoint(&after), &nested_layer(true, true));
    // The 3.29 reader keeps the larger wire UUID on a clock tie. The
    // first target explicitly erases pen 18. Both writers add a fresh pen.
    for (floor, winner) in [(45, 9), (46, 8)] {
        let x = restore_layer(&detached, &before, 8, floor);
        let y = restore_layer(&detached, &after, 9, 45);
        let a = layer_edit(&x, &append_to_inner(x.page(), (1, 61)));
        let b = layer_edit(&y, &append_to_inner(y.page(), (2, 62)));
        let both = round_trip(&native_merge(&a, &b).unwrap());
        assert_eq!(both, native_merge(&b, &a).unwrap());
        assert_eq!(both, native_merge(&both, &a).unwrap());
        assert_eq!(both, native_merge(&both, &b).unwrap());
        let names = authors(both.page()).unwrap();
        let page = read(both.page());
        let visible: Vec<_> = page
            .items
            .values()
            .filter(|item| matches!(item.value, Value::Group(_)))
            .map(|item| names[&item.links.id.0])
            .collect();
        assert_eq!(visible, [[winner; 16]; 2]);
        let lines = live_lines(both.page()).unwrap();
        assert_eq!(lines.len(), 3);
        assert!(lines.contains_key(&([1; 16], 61)) && lines.contains_key(&([2; 16], 62)));
        assert_eq!(page.items[&(2, 18)].links.deleted, 1);

        // An erase that saw only the winning restore must not remove
        // the unseen one. An erase after seeing both must retire both.
        let (first, other) = if winner == 9 { (&b, &a) } else { (&a, &b) };
        let one = layer_edit(first, &detach_layers(first.page()));
        let surviving = native_merge(&both, &one).unwrap();
        assert_eq!(surviving, native_merge(&one, other).unwrap());
        assert_eq!(live_lines(surviving.page()).unwrap(), lines);
        let reenrolled = native_merge(&both, &checkpoint(both.page())).unwrap();
        let replay = native_merge(&reenrolled, &one).unwrap();
        assert_eq!(live_lines(replay.page()).unwrap(), lines);
        let closed = layer_edit(&both, &detach_layers(both.page()));
        assert!(live_lines(closed.page()).unwrap().is_empty());
        assert_eq!(closed, native_merge(&closed, &both).unwrap());
    }
}

#[test]
fn a_stale_physical_view_cannot_reopen_three_retired_restores() {
    let active = nested_layer(false, false);
    let detached = layer_edit(&checkpoint(&active), &nested_layer(false, true));
    let [a, b, c] = [8, 9, 10].map(|actor| {
        let live = restore_layer(&detached, &active, actor, 45);
        layer_edit(
            &live,
            &append_to_inner(live.page(), (1, 60 + u64::from(actor))),
        )
    });
    let merge = |x: &NativeCheckpoint, y: &NativeCheckpoint| native_merge(x, y).unwrap();
    let remove = |x: &NativeCheckpoint| layer_edit(x, &detach_layers(x.page()));
    let all = merge(&merge(&a, &b), &c);
    let fresh = checkpoint(all.page());
    let last = merge(&a, &merge(&remove(&b), &remove(&c)));
    assert_eq!(live_lines(last.page()).unwrap().len(), 4);
    let closed = remove(&last);
    for old in [&fresh, &all] {
        assert!(live_lines(merge(&closed, old).page()).unwrap().is_empty());
    }
}

#[test]
fn competing_restores_with_different_parents_remain_pending() {
    let active = nested_layer(false, false);
    let detached = layer_edit(&checkpoint(&active), &nested_layer(false, true));
    let a = restore_layer(&detached, &active, 8, 45);
    let b = restore_layer(&detached, &active, 9, 45);
    let names = authors(b.page()).unwrap();
    let mut other = read(b.page());
    let link = other
        .items
        .values_mut()
        .find(|item| item.value == Value::Group((2, 15)))
        .unwrap();
    link.parent = ROOT;
    let moved = checkpoint(&other.write(&names, &names, 0).unwrap());
    assert!(native_merge(&a, &moved).is_none());
    assert!(native_merge(&moved, &a).is_none());
}

#[test]
fn compact_and_physical_text_insertions_agree_across_checkpoint_groupings() {
    let input = runs(2, &[(40, END, END, 0, "ABCD")], 500., None);
    let base = checkpoint(&input);
    let branch = |at: usize, clock: u64, word: &str, split: bool| {
        let left = if at == 0 { END } else { (2, 39 + at as u64) };
        let right = if at == 4 { END } else { (2, 40 + at as u64) };
        let row = (clock, left, right, 0, word);
        let mut values = vec![];
        if split {
            if at > 0 {
                values.push((40, END, END, 0, &"ABCD"[..at]))
            }
            values.push(row);
            if at < 4 {
                values.push((40 + at as u64, left, END, 0, &"ABCD"[at..]))
            }
        } else {
            values.push((40, END, END, 0, "ABCD"));
            values.push(row);
        }
        runs(2, &values, 500., None)
    };
    let mut failures = vec![];
    for x in 0..=4 {
        for y in 0..=4 {
            for (s, t) in [(false, false), (false, true), (true, false), (true, true)] {
                let a = branch(x, 44, "X", s);
                let b = branch(y, 45, "Y", t);
                let dx = native_changes(Some(&input), &a).unwrap();
                let dy = native_changes(Some(&input), &b).unwrap();
                let cp1 = native_apply(Some(&base), std::slice::from_ref(&dx)).unwrap();
                let cp2 = native_apply(Some(&base), std::slice::from_ref(&dy)).unwrap();
                let e = native_apply(Some(&base), &[dx.clone(), dy.clone()]);
                let f = native_apply(Some(&base), &[dy.clone(), dx.clone()]);
                let x_then_y = native_apply(Some(&cp1), std::slice::from_ref(&dy));
                let y_then_x = native_apply(Some(&cp2), std::slice::from_ref(&dx));
                let merged = native_merge(&cp1, &cp2);
                let seen = |value: &Option<NativeCheckpoint>| {
                    value.as_ref().map(|c| read_runs(c.page()).0)
                };
                let mut expected = String::new();
                for i in 0..=4 {
                    if i == x {
                        expected.push('X')
                    }
                    if i == y {
                        expected.push('Y')
                    }
                    if i < 4 {
                        expected.push("ABCD".as_bytes()[i] as char)
                    }
                }
                let reason = if e.is_none() {
                    "no view"
                } else if e != f {
                    "delivery"
                } else if e != x_then_y || e != y_then_x || e != merged {
                    "checkpoint"
                } else if seen(&e) != Some(expected.clone()) {
                    "order"
                } else {
                    ""
                };
                if !reason.is_empty() {
                    failures.push((
                        x,
                        y,
                        s,
                        t,
                        reason,
                        expected,
                        seen(&e),
                        seen(&x_then_y),
                        seen(&y_then_x),
                        seen(&merged),
                    ));
                }
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} of 100 failed. {:#?}",
        failures.len(),
        &failures[..failures.len().min(7)]
    );
}

// Synthetic reader and saver output from xochitl 3.29. The native save
// fills optional offsets and writes an explicit ARGB tag after the rects.
fn annotation(start: bool, length: bool, color: Option<u32>) -> Vec<u8> {
    let mut w = page(2);
    w.frame(&[0, 1, 1, 3], |w| {
        w.key(0x1f, (0, 11));
        Links {
            id: (2, 15),
            left: END,
            right: END,
            deleted: 0,
        }
        .write(w);
        w.sub(0x6c, |w| {
            w.data.push(1);
            for (code, v) in [(0x24, start.then_some(7u32)), (0x34, length.then_some(14))] {
                if let Some(n) = v {
                    w.data.push(code);
                    w.data.extend(n.to_le_bytes());
                }
            }
            w.data.extend(
                hex::decode(concat!(
                    "44030000005c100000000e0150444620616e6e6f746174696f6e",
                    "6c21000000010000000000004040000000000000454000000000000864400000000000803840"
                ))
                .unwrap(),
            );
            if let Some(argb) = color {
                w.data.extend([0xa4, 1]);
                w.data.extend(argb.to_le_bytes());
            }
        });
    });
    w.data
}

#[test]
fn pdf_highlights_retain_geometry_colors_and_text_during_merge_erase_and_restore() {
    let mut pen = page(3);
    stroke(&mut pen, (2, 15), END, 1, false);
    for start in [true, false] {
        for length in [true, false] {
            for argb in [None, Some(0xff00_0000), Some(0x8844_5500)] {
                let bytes = annotation(start, length, argb);
                let original = checkpoint(&bytes);
                let parsed = read(original.page());
                let Value::Glyph(glyph) = parsed.items[&(2, 15)].value else {
                    panic!("unreadable PDF highlight")
                };
                assert_eq!(glyph.start, Some(if start { 7 } else { u32::MAX }));
                assert_eq!(glyph.length, Some(if length { 14 } else { u32::MAX }));
                assert_eq!(glyph.argb, Some(argb.unwrap_or(0xff00_0000)));
                assert!(native_changes(Some(&bytes), original.page())
                    .unwrap()
                    .is_empty());
                let both = native_merge(&original, &checkpoint(&pen.data)).unwrap();
                assert_eq!(
                    both,
                    native_merge(&checkpoint(&pen.data), &original).unwrap()
                );
                assert_eq!(live_lines(both.page()).unwrap().len(), 1);
                let mut edited = read(both.page());
                let names = authors(both.page()).unwrap();
                let mark = edited.items.get_mut(&(2, 15)).unwrap();
                *mark = mark.erase(mark.header);
                let erased = edited.write(&names, &names, 0).unwrap();
                let after = native_apply(
                    Some(&both),
                    &[native_changes(Some(both.page()), &erased).unwrap()],
                )
                .unwrap();
                assert!(!after.page().windows(14).any(|b| b == b"PDF annotation"));
                let (restore, map) =
                    crate::ink::native_restore(after.page(), both.page(), [5; 16], 100).unwrap();
                assert_eq!(map[&([2; 16], 15)], ([5; 16], 101));
                let restored = native_apply(
                    Some(&after),
                    &[native_changes(Some(after.page()), &restore).unwrap()],
                )
                .unwrap();
                let page = read(restored.page());
                assert!(page.items[&(4, 101)].value == Value::Glyph(glyph));
                assert_eq!(page.items[&(2, 15)].links.deleted, 1);
                assert_eq!(live_lines(restored.page()).unwrap().len(), 1);
            }
        }
    }
}

#[test]
fn replacing_a_split_run_keeps_its_original_nonzero_right_boundary() {
    let first = runs(2, &[(14, END, END, 0, "First")], 500., None);
    let second = runs(
        2,
        &[(14, END, END, 5, ""), (19, END, (2, 14), 0, "Second")],
        500.,
        None,
    );
    let middle = native_changes(Some(&first), &second).unwrap();
    let prior = native_apply(Some(&checkpoint(&first)), std::slice::from_ref(&middle)).unwrap();
    assert_eq!(read_runs(prior.page()).0, "Second");
    let offline = runs(
        2,
        &[
            (25, END, (2, 19), 0, "Offli"),
            (19, END, END, 4, ""),
            (23, (2, 22), END, 0, "n"),
            (30, (2, 23), (2, 24), 0, "e"),
            (24, (2, 23), (2, 14), 1, ""),
            (14, END, END, 5, ""),
        ],
        500.,
        None,
    );
    let last = native_changes(Some(prior.page()), &offline).unwrap();
    let expected = native_apply(Some(&prior), std::slice::from_ref(&last)).unwrap();
    assert_eq!(read_runs(expected.page()).0, "Offline");
    // A 3.29 save after the first two steps carries the old external
    // right anchor on *both* front fragments. It is still the same edit.
    let echo = |right| {
        runs(
            2,
            &[
                (25, END, (2, 19), 0, "Offli"),
                (19, END, right, 4, ""),
                (23, (2, 22), right, 0, "n"),
                (30, (2, 23), (2, 24), 0, "e"),
                (24, (2, 23), (2, 14), 1, ""),
                (14, END, END, 5, ""),
            ],
            500.,
            None,
        )
    };
    let native = echo((2, 14));
    let refresh = native_changes(Some(expected.page()), &native).unwrap();
    assert_eq!(
        native_apply(Some(&expected), &[refresh]),
        Some(expected.clone())
    );
    let unrelated = native_changes(Some(expected.page()), &echo((2, 30))).unwrap();
    assert!(native_apply(Some(&expected), &[unrelated]).is_none());

    assert_eq!(native_merge(&expected, &prior).unwrap(), expected);
    assert_eq!(
        native_apply(Some(&round_trip(&expected)), &[]).unwrap(),
        expected
    );
    let edits = [initial(&first), middle, last];
    for order in [
        [0, 1, 2],
        [0, 2, 1],
        [1, 0, 2],
        [1, 2, 0],
        [2, 0, 1],
        [2, 1, 0],
    ] {
        let changes = order.map(|index| edits[index].clone());
        assert_eq!(native_apply(None, &changes).unwrap(), expected);
        for position in 0..=3 {
            let mut all = changes.to_vec();
            let echo = native_changes(Some(expected.page()), &native).unwrap();
            all.insert(position, echo);
            assert_eq!(native_apply(None, &all).unwrap(), expected);
        }
    }
}

fn older_erase() -> Vec<u8> {
    let original = page(0).data;
    let names = authors(&original).unwrap();
    let mut p = read(&original);
    let node = (1, 15);
    let link = (1, 17);
    p.trees.insert(node, p.trees[&(0, 11)]);
    p.layers.insert(node, p.layers[&(0, 11)].clone());
    p.items.insert(
        link,
        Item {
            header: [0, 1, 1, 4],
            parent: ROOT,
            links: Links {
                id: link,
                left: (0, 13),
                right: END,
                deleted: 0,
            },
            value: Value::Group(node),
        },
    );
    p.order
        .extend([Record::Tree(node), Record::Layer(node), Record::Item(link)]);
    let mut w = Writer {
        data: p.write(&names, &names, 0).unwrap(),
        ..Default::default()
    };
    Item {
        header: [0, 0, 2, 5],
        parent: (0, 11),
        links: Links {
            id: (1, 14),
            left: END,
            right: END,
            deleted: 5,
        },
        value: Value::Empty,
    }
    .write(&mut w);
    stroke(&mut w, (1, 19), (1, 18), 0, true);
    w.data
}

#[test]
fn a_pen_list_erase_does_not_erase_a_different_layers_membership() {
    let base = older_erase();
    assert!(crate::ink::guest_ink(&base).is_err());
    let prior = checkpoint(&base);
    let add = |name| {
        let mut w = Writer {
            data: base.clone(),
            ..Default::default()
        };
        add_authors(&mut w.data, vec![(2, [name; 16])]).unwrap();
        stroke(&mut w, (2, 20), (1, 19), name, false);
        w.data
    };
    let (a, b) = (add(2), add(3));
    let merged = native_apply(
        Some(&prior),
        &[
            native_changes(Some(&base), &a).unwrap(),
            native_changes(Some(&base), &b).unwrap(),
        ],
    )
    .unwrap();
    assert_eq!(
        merged,
        native_merge(&checkpoint(&a), &checkpoint(&b)).unwrap()
    );
    assert_eq!(live_lines(merged.page()).unwrap().len(), 2);
    let parsed = read(merged.page());
    assert_eq!(parsed.items[&(1, 14)].links.deleted, 5);
    assert!(parsed.items[&(1, 17)].value == Value::Group((1, 15)));
    assert_eq!(parsed.items[&(1, 19)].links.left, (1, 18));
}

#[test]
fn old_unassigned_metadata_timestamps_stay_unassigned_around_known_edits() {
    let mut base = drag(&photo(), [3; 16], 18, false);
    let mut w = Writer {
        data: base.clone(),
        ..Default::default()
    };
    stroke(&mut w, (3, 19), (3, 18), 0, false);
    base = w.data;
    // The missing slot is a metadata timestamp. Item IDs and origins
    // remain fully bound. No registration for slot 4 is present.
    for (code, id) in [(0x1f, [2, 14]), (0x2f, [3, 18]), (0x6f, [3, 19])] {
        let at = base
            .windows(3)
            .rposition(|b| b == [code, id[0], id[1]])
            .unwrap();
        base[at + 1..at + 3].copy_from_slice(&[4, 99]);
    }
    let start = checkpoint(&base);
    let add = |author| {
        let mut w = Writer {
            data: base.clone(),
            ..Default::default()
        };
        add_authors(&mut w.data, vec![(5, [author; 16])]).unwrap();
        stroke(&mut w, (5, 100), (3, 19), author, false);
        w.data
    };
    let (a, b) = (add(6), add(5));
    let edits = [&a, &b].map(|data| native_changes(Some(&base), data).unwrap());
    let merged = native_apply(Some(&start), &edits).unwrap();
    assert_eq!(
        merged,
        native_merge(&checkpoint(&a), &checkpoint(&b)).unwrap()
    );
    assert_eq!(merged, native_merge(&merged, &start).unwrap());
    assert_eq!(live_lines(merged.page()).unwrap().len(), 3);
    assert!(!authors(merged.page()).unwrap().contains_key(&4));
    let view = read(merged.page());
    assert_eq!(view.unbound, BTreeMap::from([((3, 18), 4), ((3, 19), 4)]));
    let mut invalid = a.clone();
    let at = invalid
        .windows(3)
        .rposition(|b| b == [0x6f, 4, 99])
        .unwrap();
    invalid[at + 2] = 100;
    assert!(native_changes(Some(&base), &invalid).is_none());
    let mut rebound = a.clone();
    add_authors(&mut rebound, vec![(4, [4; 16])]).unwrap();
    assert!(native_changes(Some(&base), &rebound).is_none());
}

#[test]
fn a_placement_cannot_borrow_an_unrelated_registration() {
    let bytes = photo();
    let mut orphan = page(2);
    read(&bytes).items[&(2, 15)].write(&mut orphan);
    assert!(native_changes(None, &orphan.data).is_none());
    assert!(native_changes(Some(&page(2).data), &orphan.data).is_none());
    assert!(native_changes(Some(&orphan.data), &bytes).is_none());
    let registry = &bytes[..page(2).data.len() + 105];
    let initial = checkpoint(registry);
    let addition = native_changes(Some(registry), &bytes).unwrap();
    assert_eq!(
        native_apply(Some(&initial), &[addition]).unwrap(),
        checkpoint(&bytes)
    );
}

#[test]
fn redundant_pen_tombstones_do_not_cover_another_authors_live_stroke() {
    let mut w = Writer {
        data: older_erase(),
        ..Default::default()
    };
    add_authors(&mut w.data, vec![(2, [2; 16])]).unwrap();
    stroke(&mut w, (2, 20), (1, 19), 1, false);
    let mut p = read(&w.data);
    p.items.get_mut(&(1, 14)).unwrap().links.deleted = 7;
    let table = authors(&w.data).unwrap();
    let bytes = p.write(&table, &table, 0).unwrap();
    let normalized = checkpoint(&bytes);
    for source in [bytes.as_slice(), normalized.page()] {
        assert_eq!(live_lines(source).unwrap().len(), 1);
        assert_eq!(
            crate::ink::live_placements(source).unwrap(),
            HashSet::from([([2; 16], 20)])
        );
        let claims = HashSet::from([([1; 16], 15), ([1; 16], 17), ([1; 16], 20), ([2; 16], 20)]);
        assert_eq!(
            crate::ink::retired(source, &claims).unwrap(),
            HashSet::from([([1; 16], 20)])
        );
    }
    let mut covered = Writer {
        data: bytes,
        ..Default::default()
    };
    let tomb = covered
        .data
        .windows(7)
        .position(|b| b == [0x54, 7, 0, 0, 0, 17, 0])
        .unwrap();
    covered.data[tomb + 1] = 8;
    stroke(&mut covered, (1, 21), (2, 20), 0, false);
    assert!(live_lines(&covered.data).is_none());
    let kept = checkpoint(&covered.data);
    assert_eq!(live_lines(kept.page()).unwrap().len(), 1);
}

// Add a future field to the last known item without asking our writer to
// interpret its payload. Both the value and outer frame lengths grow.
fn future_value(data: &mut Vec<u8>, at: usize, extra: &[u8]) {
    let value = at + 25;
    assert_eq!(data[value], 0x6c);
    for index in [at, value + 1] {
        let old = u32::from_le_bytes(data[index..index + 4].try_into().unwrap());
        data[index..index + 4].copy_from_slice(&(old + extra.len() as u32).to_le_bytes());
    }
    data.extend(extra);
}

#[test]
fn unknown_item_fields_survive_independent_ink_without_rebinding_authors() {
    let mut w = page(5);
    let at = w.data.len();
    stroke(&mut w, (2, 22), END, 1, false);
    future_value(&mut w.data, at, &[0xdf, 1, 2, 44]);
    let raw = &w.data[at..];
    let base = checkpoint(&w.data);
    assert!(matches!(
        read(base.page()).items[&(2, 22)].value,
        Value::Opaque(..)
    ));
    let extra = |name| {
        let mut more = Writer {
            data: w.data.clone(),
            ..Default::default()
        };
        add_authors(&mut more.data, vec![(3, [name; 16])]).unwrap();
        stroke(&mut more, (3, 23), (2, 22), name, false);
        native_changes(Some(&w.data), &more.data).unwrap()
    };
    let (left, right) = (extra(4), extra(3));
    let state = native_apply(Some(&base), &[left.clone(), right.clone()]).unwrap();
    assert_eq!(
        state,
        native_merge(
            &native_apply(Some(&base), &[right]).unwrap(),
            &native_apply(Some(&base), &[left]).unwrap()
        )
        .unwrap()
    );
    assert_eq!(
        state
            .page()
            .windows(raw.len())
            .filter(|b| *b == raw)
            .count(),
        1
    );
    assert_eq!(authors(state.page()).unwrap()[&2], [5; 16]);
    assert_eq!(live_lines(state.page()).unwrap().len(), 2);
    let mut changed = w.data.clone();
    *changed.last_mut().unwrap() = 45;
    assert!(native_changes(Some(&w.data), &changed).is_none());
    assert!(crate::ink::native_restore(&w.data, &changed, [3; 16], 0).is_none());
    assert!(native_merge(&base, &checkpoint(&changed)).is_none());
}

#[test]
fn an_unrecognized_image_reference_cannot_release_its_registered_asset() {
    let bytes = photo();
    let at = page(2).data.len() + 105;
    let names = crate::ink::images(&bytes).unwrap();
    for optional in [true, false] {
        let mut unknown = bytes.clone();
        if optional {
            unknown[at + 5] = 0;
            unknown[at + 7] = 211;
        } else {
            future_value(&mut unknown, at, &[0xdd, 1, 81, 0]);
        }
        let cp = checkpoint(&unknown);
        assert_eq!(crate::ink::images(cp.page()).unwrap(), names);
        assert!(cp
            .page()
            .windows(unknown.len() - at)
            .any(|b| b == &unknown[at..]));
        assert_eq!(native_merge(&cp, &cp).unwrap(), cp);
        assert!(crate::ink::guest_ink(&unknown).is_err());
        if !optional {
            let unregistered = [page(2).data.as_slice(), &unknown[at..]].concat();
            assert!(native_changes(None, &unregistered).is_none());
            assert!(crate::ink::images(&unregistered).is_none());
        }
    }
}

#[test]
fn migration_minimum_is_special_only_in_the_prelude() {
    let mut w = page(0);
    let end = w.data.len();
    w.frame(&[0, 1, 1, 0], |w| {
        w.key(0x1f, (1, 31));
        w.data.extend([0x21, 1, 0x31, 0]);
    });
    assert!(native_changes(None, &w.data).is_none());
    w.data[end + 5] = 0;
    let state = checkpoint(&w.data);
    assert_eq!(state.max_clock(), 13);
    assert!(state.page().ends_with(&w.data[end..]));
    assert!(native_changes(Some(state.page()), state.page())
        .unwrap()
        .is_empty());
}

#[test]
fn a_sparse_suffix_edit_preserves_an_earlier_split_point() {
    let start = runs(2, &[(14, END, END, 0, "abcd")], 500., None);
    let compact = runs(
        2,
        &[(14, END, END, 0, "abcd"), (18, (2, 14), (2, 15), 0, "X")],
        500.,
        None,
    );
    let first = native_changes(Some(&start), &compact).unwrap();
    let seen = native_apply(Some(&checkpoint(&start)), std::slice::from_ref(&first)).unwrap();
    assert_eq!(read_runs(seen.page()).0, "aXbcd");
    let revised = runs(
        2,
        &[
            (14, END, END, 0, "a"),
            (18, (2, 14), (2, 15), 0, "X"),
            (15, (2, 14), END, 0, "b"),
            (19, (2, 15), (2, 16), 0, "Y"),
            (16, (2, 15), END, 1, ""),
            (17, (2, 16), END, 0, "d"),
        ],
        500.,
        None,
    );
    let last = native_changes(Some(seen.page()), &revised).unwrap();
    let partial = native_apply(Some(&seen), std::slice::from_ref(&last)).unwrap();
    let grouped = native_apply(None, &[initial(&start), first, last]).unwrap();
    assert_eq!(read_runs(grouped.page()).0, "aXbYd");
    assert_eq!(grouped, partial);
    assert_eq!(native_merge(&grouped, &seen).unwrap(), grouped);
}

#[test]
fn unknown_records_cannot_be_reversed_by_scene_sorting() {
    let mut source = page(2);
    for clock in [20, 15] {
        stroke(&mut source, (2, clock), END, 1, false);
        source.frame(&[0, 0, 1, 201], |w| w.key(0x1f, (2, clock)));
    }
    let incoming = initial(&source.data);
    assert_eq!(incoming.original().unwrap(), source.data);
    assert!(native_apply(None, &[incoming]).is_none());
}

#[test]
fn an_explicit_erase_resolves_only_its_own_disputed_payload() {
    let text = |word: &str| {
        runs(
            2,
            &[(30, END, END, u32::from(word.is_empty()), word)],
            500.,
            None,
        )
    };
    let line = |n, erased| {
        let mut w = page(2);
        stroke(&mut w, (2, 30), END, n, erased);
        w.data
    };
    for (a, b, deleted) in [
        (text("A"), text("B"), text("")),
        (line(1, false), line(2, false), line(1, true)),
    ] {
        assert!(native_merge(&checkpoint(&a), &checkpoint(&b)).is_none());
        let tomb = checkpoint(&deleted);
        // The projected page is exactly the supplied erase. A checkpoint
        // that saw the pen also knows that this was an original mark.
        let expected = native_merge(&checkpoint(&a), &tomb).unwrap();
        assert_eq!(expected.page(), tomb.page());
        assert_eq!(expected.normalized_hash(), tomb.normalized_hash());
        assert_eq!(expected, native_merge(&tomb, &checkpoint(&b)).unwrap());
        let edits = [initial(&a), initial(&b), initial(&deleted)];
        for order in [
            [0, 1, 2],
            [0, 2, 1],
            [1, 0, 2],
            [1, 2, 0],
            [2, 0, 1],
            [2, 1, 0],
        ] {
            assert_eq!(
                native_apply(None, &order.map(|i| edits[i].clone())).unwrap(),
                expected
            );
        }
        assert_eq!(
            native_merge(
                &native_merge(&checkpoint(&a), &tomb).unwrap(),
                &checkpoint(&b)
            )
            .unwrap(),
            expected
        );
    }
}

#[test]
fn a_move_winner_must_correspond_to_a_native_item() {
    let dragged = drag(&photo(), [3; 16], 22, false);
    let cp = checkpoint(&dragged);
    let mut raw = serde_json::to_value(cp).unwrap();
    raw["view"]["evidence"]["winners"][0][1][1] = 999.into();
    let inconsistent: NativeCheckpoint = serde_json::from_value(raw).unwrap();
    assert!(native_apply(Some(&inconsistent), &[]).is_none());
}

// All 18 permutations below were also read, saved and reopened using
// xochitl 3.29 ARM. The same UTF-16 boundaries and live text survived.
#[test]
fn a_split_erase_retires_the_disputed_text_and_nothing_else() {
    for (a, b, prefix, count, want) in [
        ("ABCD", "ABQD", "AB", 1, "ABD"),
        ("ABCD", "AXYD", "A", 2, "AD"),
        ("A🌱D", "A😎D", "A", 2, "AD"),
    ] {
        let text = |word| runs(2, &[(14, END, END, 0, word)], 500., None);
        let start = 17 - u64::from(count);
        let deleted = runs(
            2,
            &[
                (14, END, END, 0, prefix),
                (start, (2, start - 1), END, count, ""),
                (17, (2, 16), END, 0, "D"),
            ],
            500.,
            None,
        );
        let (a, b) = (text(a), text(b));
        let expected = native_merge(&checkpoint(&a), &checkpoint(&deleted)).unwrap();
        assert_eq!(read_runs(expected.page()).0, want);
        assert_eq!(expected.page(), checkpoint(&deleted).page());
        let edits = [initial(&a), initial(&b), initial(&deleted)];
        for order in [
            [0, 1, 2],
            [0, 2, 1],
            [1, 0, 2],
            [1, 2, 0],
            [2, 0, 1],
            [2, 1, 0],
        ] {
            assert_eq!(
                native_apply(None, &order.map(|i| edits[i].clone())).unwrap(),
                expected
            );
        }
        assert_eq!(native_merge(&expected, &checkpoint(&b)).unwrap(), expected);
    }
}

// QString::fromUtf8 consumes one leading UTF-8 signature. A device save
// can omit it. Retain the original prefix bytes while that prefix is live.
#[test]
fn an_existing_utf8_signature_stays_with_the_first_live_piece() {
    let signed = runs(2, &[(40, END, END, 0, "\u{feff}ABC")], 500., None);
    let plain = runs(2, &[(40, END, END, 0, "ABC")], 500., None);
    let before = checkpoint(&signed);
    assert_eq!(read_runs(before.page()).0, "\u{feff}ABC");
    for reversed in [false, true] {
        let mut inputs = [initial(&signed), initial(&plain)];
        if reversed {
            inputs.reverse();
        }
        assert_eq!(native_apply(None, &inputs).unwrap(), before);
    }
    let inserted = runs(
        2,
        &[
            (40, END, END, 0, "\u{feff}ABC"),
            (43, (2, 40), (2, 41), 0, "x"),
        ],
        500.,
        None,
    );
    let delta = native_changes(Some(&signed), &inserted).unwrap();
    let edited = native_apply(Some(&before), &[delta]).unwrap();
    assert_eq!(read_runs(edited.page()).0, "\u{feff}AxBC");
    assert_eq!(native_merge(&edited, &before).unwrap(), edited);
    let erase = |rows: &[(u64, Key, Key, u32, &str)]| {
        let after = runs(2, rows, 500., None);
        let delta = native_changes(Some(&signed), &after).unwrap();
        let result = native_apply(Some(&before), &[delta]).unwrap();
        assert_eq!(native_merge(&checkpoint(&after), &before).unwrap(), result);
        assert_eq!(native_merge(&before, &checkpoint(&after)).unwrap(), result);
        assert_eq!(native_merge(&result, &before).unwrap(), result);
        read_runs(result.page()).0
    };
    assert_eq!(
        erase(&[(40, END, END, 1, ""), (41, (2, 40), END, 0, "BC")]),
        "BC"
    );
    assert_eq!(
        erase(&[
            (40, END, END, 0, "A"),
            (41, (2, 40), END, 1, ""),
            (42, (2, 41), END, 0, "C")
        ]),
        "\u{feff}AC"
    );
}

#[test]
fn an_interior_byte_order_mark_can_be_erased_but_never_exposed_by_a_split() {
    for (prefix, clock) in [("A", 41), ("A🌱", 43)] {
        let word = format!("{prefix}\u{feff}B");
        let original = runs(2, &[(40, END, END, 0, &word)], 500., None);
        let after = runs(
            2,
            &[
                (40, END, END, 0, prefix),
                (clock, (2, clock - 1), END, 1, ""),
                (clock + 1, (2, clock), END, 0, "B"),
            ],
            500.,
            None,
        );
        let insert = runs(
            2,
            &[
                (40, END, END, 0, &word),
                (50, (2, clock - 1), (2, clock), 0, "x"),
            ],
            500.,
            None,
        );
        let before = checkpoint(&original);
        let erase = native_changes(Some(&original), &after).unwrap();
        let inserted = native_changes(Some(&original), &insert).unwrap();
        assert!(native_apply(Some(&before), std::slice::from_ref(&inserted)).is_none());
        let edited = native_apply(Some(&before), std::slice::from_ref(&erase)).unwrap();
        assert_eq!(read_runs(edited.page()).0, format!("{prefix}B"));
        assert_eq!(native_merge(&checkpoint(&after), &before).unwrap(), edited);
        let both = native_apply(Some(&before), &[erase, inserted.clone()]).unwrap();
        assert_eq!(read_runs(both.page()).0, format!("{prefix}xB"));
        assert_eq!(native_apply(Some(&edited), &[inserted]).unwrap(), both);
    }
}
