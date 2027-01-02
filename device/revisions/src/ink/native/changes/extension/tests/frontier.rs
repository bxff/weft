use super::*;

#[test]
fn a_link_into_another_layer_can_invalidate_a_legacy_erase() {
    let mut fields = Fields::default();
    fields.blank(&[[1; 16], [2; 16], [3; 16]], None);
    fields.layer((3., 24.), (0., 13.), false);
    let mut encoded = Fields::default();
    encode_page(&fields, &mut encoded).unwrap();
    let mut w = Writer {
        data: encoded.bytes,
        ..Default::default()
    };
    // The old layer's backwards right origin only works while pen 2:15
    // is an independent terminal pen, with no external references.
    stroke(&mut w, (1, 14), END, 0, true);
    stroke(&mut w, (3, 15), (1, 14), 0, true);
    stroke(&mut w, (1, 17), (3, 16), 0, true);
    stroke(&mut w, (2, 15), (1, 14), 1, false);
    stroke(&mut w, (2, 20), (1, 17), 1, false);
    stroke(&mut w, (3, 21), END, 1, false);
    let raw = rewrite(&w.data, |p| {
        p.items[&(3, 15)].links.deleted = 2;
        p.items[&(1, 17)].links.right = (1, 14);
        p.items[&(3, 21)].parent = (3, 24);
    });
    let seed = native_changes(None, &raw).unwrap();
    let lead = append(&raw, (2, 20), 30..=30);
    let (page, proof) = joined(&[&seed, &lead]);
    assert!(proof.can_extend());
    for left in [END, (2, 15)] {
        let mut edit = append(page.page(), left, 31..=31);
        edit.records.bytes = rewrite(&edit.records.bytes, |p| {
            let next = &mut p.items[&(2, 31)];
            next.parent = (3, 24);
            next.links.right = (3, 21);
        });
        let all = [&seed, &lead, &edit];
        let expected = apply_borrowed(None, &all);
        assert_eq!(expected.is_some(), left == END);
        let actual = proof.clone().extend(page.clone(), &all);
        assert_eq!(actual.map(|p| p.0), expected);
    }
}

fn compare_new_layer_edit(
    page: NativeCheckpoint,
    proof: Emission,
    edits: &[&NativeChange],
    left: Key,
) {
    let high = page.max_clock();
    let change = append(page.page(), left, high + 1..=high + 3);
    let all = [edits, &[&change]].concat();
    let (expected, fresh) = joined(&all);
    let mut writer = Writer {
        data: page.page().to_vec(),
        ..Default::default()
    };
    stroke(&mut writer, (2, high + 1), left, 3, false);
    for n in high + 2..=high + 3 {
        stroke(&mut writer, (2, n), (2, n - 1), 3, false);
    }
    let (captured, pens) = proof
        .capture_pens(page.page(), &writer.data)
        .expect("a live layer end remains valid across changes elsewhere on the page");
    assert_eq!(captured, change);
    assert!(pens.added(([2; 16], high + 1)));
    assert!(!pens.added(([2; 16], high)));
    let (actual, advanced) = proof
        .clone()
        .extend(page.clone(), &all)
        .expect("incremental append");
    assert_eq!(actual, expected);
    assert_eq!(advanced.runs, fresh.runs);
    let next = append(actual.page(), (2, high + 3), high + 4..=high + 4);
    let more = [all, vec![&next]].concat();
    let (actual, advanced) = advanced.extend(actual, &more).unwrap();
    let (expected, fresh) = joined(&more);
    assert_eq!(actual, expected);
    assert_eq!(advanced.runs, fresh.runs);
    let wrong_origin = append(page.page(), END, high + 1..=high + 1);
    let invalid = [edits, &[&wrong_origin]].concat();
    assert!(proof.extend(page, &invalid).is_none());
}

#[test]
fn inserting_in_the_middle_does_not_move_the_physical_append_origin() {
    let raw = blank(&[[1; 16], [2; 16]]).data;
    let seed = native_changes(None, &raw).unwrap();
    let base = append(&raw, END, 14..=15);
    let (first, _) = joined(&[&seed, &base]);
    let mut middle = append(first.page(), (2, 14), 16..=16);
    middle.records.bytes = rewrite(&middle.records.bytes, |page| {
        page.items[&(2, 16)].links.right = (2, 15);
    });
    let (page, proof) = joined(&[&seed, &base, &middle]);
    assert_eq!(read(page.page()).items.last().unwrap().0, &(2, 15));
    assert_eq!(page.max_clock(), 16);
    compare_new_layer_edit(page, proof, &[&seed, &base, &middle], (2, 15));
}

#[test]
fn a_verified_image_can_be_the_left_origin_for_new_pens() {
    let mut w = blank(&[[1; 16], [2; 16]]);
    stroke(&mut w, (1, 14), END, 3, false);
    let seed = native_changes(None, &w.data).unwrap();
    let mut full = Writer {
        data: crate::ink::native::tests::photo(),
        ..Default::default()
    };
    stroke(&mut full, (1, 14), END, 3, false);
    let raw = rewrite(&full.data, |page| page.items[&(2, 15)].links.left = (1, 14));
    let changed = native_changes(Some(&w.data), &raw).unwrap();
    let (page, proof) = joined(&[&seed, &changed]);
    assert_eq!(read(page.page()).items.last().unwrap().0, &(2, 15));
    compare_new_layer_edit(page, proof, &[&seed, &changed], (2, 15));
}
