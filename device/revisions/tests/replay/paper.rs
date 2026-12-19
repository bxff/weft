use super::*;
const INK: &str = "10000000-1111-4111-8111-111111111111/ink";
#[test]
fn pinned_gaps_do_not_fabricate_state_when_the_missing_edit_arrives() {
    let a = br#"{"visibleName":"original","pinned":false}"#;
    let b = br#"{"visibleName":"original","pinned":true}"#;
    let c = br#"{"visibleName":"new","pinned":true}"#;
    let mut src = log();
    let one = edit(&src, 1, 1, 10, "metadata", None, Some(a));
    accept(&mut src, &one);
    let two = edit(&src, 1, 2, 20, "metadata", Some(a), Some(b));
    accept(&mut src, &two);
    let three = edit(&src, 1, 3, 30, "metadata", Some(b), Some(c));
    let mut dst = log();
    accept(&mut dst, &one);
    accept(&mut dst, &three);
    let frozen = dst.freeze("").unwrap();
    let before = read(&dst, &frozen.tag, "metadata");
    assert!(before.is_err());
    accept(&mut dst, &two);
    assert_eq!(read(&dst, "", "metadata"), Ok(Some(c.to_vec())));
    assert!(
        read(&dst, &frozen.tag, "metadata").is_err(),
        "pinned incomplete state became readable after an omitted input arrived"
    );
}

#[test]
fn late_removal_inside_reduced_native_prefix_needs_history_even_when_latest_arrival() {
    let a = hex::decode(PAGE0).unwrap();
    let b = hex::decode(PAGE1).unwrap();
    let mut src = log();
    let one = edit(&src, 1, 1, 50, INK, None, Some(&a));
    accept(&mut src, &one);
    let two = edit(&src, 1, 2, 60, INK, Some(&a), Some(&b));
    accept(&mut src, &two);
    let mut cp = replay(&src);
    let cut = edit(&log(), 2, 1, 55, INK, Some(&a), None);
    for dst in [&mut src, &mut cp] {
        accept(dst, &cut)
    }
    assert_eq!(src.tag(), cp.tag());
    assert!(read(&src, "", INK).is_err());
    assert!(
        read(&cp, "", INK).is_err(),
        "checkpoint retained deleted native base"
    );
}

#[test]
fn independent_full_native_replacement_after_late_drop_still_needs_originals() {
    let a = hex::decode(PAGE0).unwrap();
    let b = hex::decode(PAGE1).unwrap();
    let c = hex::decode(PAGE2).unwrap();
    let mut src = log();
    let one = edit(&src, 1, 1, 50, INK, None, Some(&a));
    accept(&mut src, &one);
    let two = edit(&src, 2, 1, 60, INK, None, Some(&b));
    accept(&mut src, &two);
    let mut cp = replay(&src);
    let cut = edit(&log(), 3, 1, 55, INK, Some(&a), None);
    let newer = edit(&src, 2, 2, 70, INK, Some(&b), Some(&c));
    for dst in [&mut src, &mut cp] {
        accept(dst, &cut);
        accept(dst, &newer)
    }
    assert_eq!(src.tag(), cp.tag());
    assert!(read(&src, "", INK).is_ok());
    assert!(read(&cp, "", INK).is_err() || src.state_hash() == cp.state_hash());
}

#[test]
fn complete_publication_of_one_origin_is_not_blocked_by_unrelated_republication() {
    let a = br#"{"color":"white"}"#;
    let b = br#"{"color":"red"}"#;
    let mut src = log();
    let one = edit(&src, 1, 1, 10, "content", None, Some(a));
    accept(&mut src, &one);
    let mut draft = Log::new(Vault::new(&[8; 16], &[3; 32]).unwrap());
    let fork = draft
        .prepare(
            weft_revisions::log::WriteContext::new(&[2; 32], 1, (0, 0), 15, 0),
            "branch",
            src.fork("").unwrap(),
        )
        .unwrap();
    accept(&mut draft, &fork);
    draft.link(&src).unwrap();
    let red = edit(&draft, 2, 2, 20, "content", Some(a), Some(b));
    accept(&mut draft, &red);
    let publish = |main: &Log, id, t| {
        let mut batch = Batch::default();
        main.include(&mut batch, &draft, "", false, |_| unreachable!())
            .unwrap();
        assert!(!batch.is_empty());
        main.prepare(
            weft_revisions::log::WriteContext::new(&[id; 32], 1, (0, 0), t, 0),
            "merge",
            batch,
        )
        .unwrap()
    };
    let first = publish(&src, 3, 30);
    let unknown = edit(
        &src,
        1,
        2,
        40,
        "metadata",
        None,
        Some(br#"{"visibleName":"new"}"#),
    );
    accept(&mut src, &unknown);
    let second = publish(&src, 4, 50);
    let mut received = log();
    for p in [&one, &first] {
        accept(&mut received, p)
    }
    let frozen = received.freeze("").unwrap();
    assert_eq!(
        read(&received, &frozen.tag, "content"),
        Ok(Some(b.to_vec()))
    );
    accept(&mut received, &second);
    assert_eq!(
        read(&received, &frozen.tag, "content"),
        Ok(Some(b.to_vec())),
        "a complete frozen selection must not lose its origin"
    );
    assert_eq!(read(&received, "", "content"), Ok(Some(b.to_vec())));
}

#[test]
fn identical_conversions_of_the_same_opaque_predecessor_are_idempotent() {
    let before = b"opaque native bytes";
    let a = hex::decode(PAGE1).unwrap();
    let mut src = log();
    let raw = edit(&src, 1, 1, 10, INK, None, Some(before));
    accept(&mut src, &raw);
    let left = edit(&src, 2, 1, 20, INK, Some(before), Some(&a));
    let right = edit(&src, 3, 1, 30, INK, Some(before), Some(&a));
    accept(&mut src, &left);
    let once = src.state_hash().unwrap();
    accept(&mut src, &right);
    assert_eq!(src.state_hash().as_ref(), Ok(&once));
}

#[test]
fn earlier_structured_metadata_edit_cannot_win_over_future_opaque_bytes_in_snapshot() {
    let raw = b"opaque future metadata";
    let old = br#"{"visibleName":"old"}"#;
    let mut src = log();
    let recent = edit(&src, 1, 1, 60, "metadata", None, Some(raw));
    accept(&mut src, &recent);
    let mut cp = replay(&src);
    let previous = edit(&log(), 2, 1, 50, "metadata", None, Some(old));
    for dst in [&mut src, &mut cp] {
        accept(dst, &previous)
    }
    assert_eq!(src.tag(), cp.tag());
    assert_eq!(read(&src, "", "metadata"), Ok(Some(raw.to_vec())));
    assert_eq!(read(&cp, "", "metadata"), read(&src, "", "metadata"));
}

#[test]
fn subsequent_replacement_and_branch_cannot_resurrect_an_annotation_on_another_pdf() {
    let mut main = log();
    let blank = hex::decode(PAGE0).unwrap();
    let note = hex::decode(PAGE1).unwrap();
    let pdf = edit(&main, 1, 1, 10, "pdf", None, Some(b"A"));
    accept(&mut main, &pdf);
    let first = edit(&main, 1, 2, 11, INK, None, Some(&blank));
    accept(&mut main, &first);
    let offline = edit(&main, 2, 1, 22, INK, Some(&blank), Some(&note));
    let second = edit(&main, 1, 3, 20, "pdf", Some(b"A"), Some(b"B"));
    accept(&mut main, &second);
    let visible = read(&main, "", INK).unwrap();
    accept(&mut main, &offline);
    let held = vec![offline.save.commitment.clone()];
    assert_eq!(main.separate().unwrap(), held);
    assert_eq!(read(&main, "", INK).unwrap(), visible);
    let mut draft = Log::new(Vault::new(&[4; 16], &[3; 32]).unwrap());
    let fork = draft
        .prepare(
            weft_revisions::log::WriteContext::new(&[9; 32], 1, (0, 0), 25, 0),
            "branch",
            main.fork("").unwrap(),
        )
        .unwrap();
    accept(&mut draft, &fork);
    draft.link(&main).unwrap();
    assert_eq!(
        read(&draft, "", INK).unwrap(),
        visible,
        "fork only the selected visible marks"
    );
    let third = edit(&main, 1, 4, 30, "pdf", Some(b"B"), Some(b"C"));
    let mut cp = replay(&main);
    for dst in [&mut main, &mut cp] {
        accept(dst, &third);
        assert_eq!(dst.separate().unwrap(), held);
        assert_eq!(read(dst, "", INK).unwrap(), visible);
    }
    assert_eq!(main.state_hash(), cp.state_hash());
    let mut reverse = log();
    for entry in [&third, &second, &offline, &first, &pdf] {
        accept(&mut reverse, entry)
    }
    assert_eq!(reverse.separate().unwrap(), held);
    assert_eq!(read(&reverse, "", INK).unwrap(), visible);
    let mut update = Batch::default();
    draft
        .include(&mut update, &main, "", false, |_| unreachable!())
        .unwrap();
    let publish = draft
        .prepare(
            weft_revisions::log::WriteContext::new(&[9; 32], 2, (0, 0), 35, 0),
            "update",
            update,
        )
        .unwrap();
    accept(&mut draft, &publish);
    assert_eq!(read(&draft, "", INK).unwrap(), visible);
}

#[test]
fn only_marks_for_a_changed_or_retired_sheet_wait_with_their_original_background() {
    let p = INK.split_once('/').unwrap().0;
    let q = "20000000-1111-4111-8111-111111111111";
    let second = format!("{q}/ink");
    let catalogue = |ids: &[&str], sheets: &[i32]| {
        serde_json::to_vec(&serde_json::json!({
            "fileType":"pdf", "pages":ids, "redirectionPageMap":sheets
        }))
        .unwrap()
    };
    let before = catalogue(&[p, q], &[0, 1]);
    let mut source = log();
    let pdf = edit(&source, 1, 1, 1, "pdf", None, Some(b"same PDF"));
    accept(&mut source, &pdf);
    let initial = edit(&source, 1, 2, 2, "content", None, Some(&before));
    accept(&mut source, &initial);
    let first = hex::decode(PAGE1).unwrap();
    let other = hex::decode(PAGE2).unwrap();
    for time in [15, 25] {
        let mut batch = Batch::default();
        batch.put(INK.into(), None, Some(first.clone())).unwrap();
        batch
            .put(second.clone(), None, Some(other.clone()))
            .unwrap();
        let offline = source
            .prepare(
                weft_revisions::log::WriteContext::new(&[2; 32], 1, (0, 0), time, 0),
                "edit",
                batch,
            )
            .unwrap();
        let id = &offline.save.commitment;
        for (layout, held) in [
            (catalogue(&[q, p], &[1, 0]), false),
            (catalogue(&[p, q], &[2, 1]), true),
            (catalogue(&[q], &[1]), true),
        ] {
            let remap = edit(&source, 1, 3, 20, "content", Some(&before), Some(&layout));
            let mut a = source.clone();
            accept(&mut a, &offline);
            assert_eq!(read(&a, "", INK), Ok(Some(first.clone())));
            accept(&mut a, &remap);
            let mut b = source.clone();
            accept(&mut b, &remap);
            accept(&mut b, &offline);
            let state = a.state_hash().unwrap();
            for (i, mut copy) in [replay(&a), a, b].into_iter().enumerate() {
                assert_eq!(copy.state_hash().unwrap(), state);
                assert_eq!(copy.separate_page(id, p), Ok(held));
                assert_eq!(copy.separate_page(id, q), Ok(false));
                assert_eq!(
                    copy.separate().unwrap(),
                    if held { vec![id.clone()] } else { vec![] }
                );
                assert_eq!(
                    read(&copy, "", INK).unwrap(),
                    (!held).then(|| first.clone())
                );
                assert_eq!(read(&copy, "", &second), Ok(Some(other.clone())));
                assert_eq!(copy.page_history(q, "", "").unwrap().saves.len(), 2);
                if i != 0 {
                    assert_eq!(read(&copy, id, INK), Ok(Some(first.clone())));
                    assert_eq!(read(&copy, id, "content"), Ok(Some(before.clone())));
                }
            }
        }
    }
}

#[test]
fn a_reused_page_id_cannot_inherit_a_concurrent_change_from_its_previous_lifetime() {
    let first = hex::decode(PAGE0).unwrap();
    let old = hex::decode(PAGE1).unwrap();
    let new = hex::decode(PAGE2).unwrap();
    for time in [15, 25, 35] {
        let mut source = log();
        let root = edit(&source, 1, 1, 10, INK, None, Some(&first));
        accept(&mut source, &root);
        let mark = edit(&source, 2, 1, time, INK, Some(&first), Some(&old));
        let remove = edit(&source, 1, 2, 20, INK, Some(&first), None);
        accept(&mut source, &remove);
        let back = edit(&source, 1, 3, 30, INK, None, Some(&new));
        let mut earlier = log();
        accept(&mut earlier, &root);
        accept(&mut earlier, &mark);
        let mut reduced = replay(&earlier);
        accept(&mut reduced, &remove);
        accept(&mut reduced, &back);
        assert_eq!(
            reduced.separate().unwrap(),
            std::slice::from_ref(&mark.save.commitment)
        );
        assert!(matches!(
            read(&reduced, "", INK),
            Err("Read the original saves for this version")
        ));
        for order in [
            [&root, &mark, &remove, &back],
            [&back, &remove, &root, &mark],
        ] {
            let mut merged = log();
            for save in order {
                accept(&mut merged, save)
            }
            assert_eq!(
                read(&merged, &mark.save.commitment, INK).unwrap(),
                Some(old.clone())
            );
            for copy in [replay(&merged), merged] {
                assert_eq!(
                    copy.separate().unwrap(),
                    std::slice::from_ref(&mark.save.commitment)
                );
                assert_eq!(read(&copy, "", INK).unwrap(), Some(new.clone()));
                assert!(!copy.same_lifetime(INK, &copy.selection(&mark.save.commitment).unwrap()));
            }
        }
    }
}

#[test]
fn a_page_removal_invalidates_cached_photos_even_if_only_the_ink_changed() {
    let asset = INK.replace("/ink", "/33e1b275-db76-42e2-9059-55a14b9a671f.png");
    let blank = hex::decode(PAGE0).unwrap();
    let old = hex::decode(PAGE1).unwrap();
    let new = hex::decode(PAGE2).unwrap();
    for photo in [None, Some(b"photo A".to_vec())] {
        let mut main = log();
        let mut base = Batch::default();
        base.put(INK.into(), None, Some(blank.clone())).unwrap();
        if photo.is_some() {
            base.put(asset.clone(), None, photo.clone()).unwrap();
        }
        let root = main
            .prepare(
                weft_revisions::log::WriteContext::new(&[1; 32], 1, (0, 0), 10, 0),
                "edit",
                base,
            )
            .unwrap();
        accept(&mut main, &root);
        let mut peer = main.clone();
        let mut change = Batch::default();
        change
            .put(INK.into(), Some(blank.clone()), Some(old.clone()))
            .unwrap();
        change
            .put(asset.clone(), photo.clone(), Some(b"photo B".to_vec()))
            .unwrap();
        let note = peer
            .prepare(
                weft_revisions::log::WriteContext::new(&[2; 32], 1, (0, 0), 25, 0),
                "edit",
                change,
            )
            .unwrap();
        accept(&mut peer, &note);
        assert_eq!(read(&peer, "", &asset).unwrap(), Some(b"photo B".to_vec()));
        let remove = edit(&main, 1, 2, 20, INK, Some(&blank), None);
        accept(&mut main, &remove);
        let add = edit(&main, 1, 3, 30, INK, None, Some(&new));
        accept(&mut main, &add);
        accept(&mut main, &note);
        accept(&mut peer, &add);
        accept(&mut peer, &remove);
        assert_eq!(read(&peer, "", &asset).unwrap(), photo);
        assert_eq!(peer.state_hash().unwrap(), main.state_hash().unwrap());
        assert_eq!(
            read(&peer, &note.save.commitment, &asset).unwrap(),
            Some(b"photo B".to_vec())
        );
    }
}
