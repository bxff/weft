use weft_revisions::{Action::*, Changes, History, Vault};

fn history() -> History {
    History::new(Vault::new(&[1; 16], &[2; 32]).unwrap())
}

fn page(from: Option<&[u8]>, to: Option<&[u8]>) -> Changes {
    let mut files = Changes::new();
    files
        .put("ink".into(), from.map(Vec::from), to.map(Vec::from))
        .unwrap();
    files
}

#[test]
fn sparse_sheet_history_compares_the_original_in_both_directions() {
    let live = "01".repeat(16);
    let sheet = "11111111-2222-4333-8444-555555555555";
    let ink = format!("{sheet}/ink");
    let save = |log: &mut History, parent: &str, changes| {
        let sealed = log
            .prepare(live.clone(), parent.into(), Edit, String::new(), changes)
            .unwrap();
        let id = Vault::id(&sealed);
        log.receive(&live, parent, &id, &sealed).unwrap();
        id
    };
    for kind in ["blank", "turn", "replacement"] {
        let mut log = history();
        let mut initial = Changes::new();
        let content = format!(r#"{{"fileType":"pdf","pages":["{sheet}"]}}"#).into_bytes();
        initial
            .put("content".into(), None, Some(content.clone()))
            .unwrap();
        initial.put("pdf".into(), None, Some(vec![1])).unwrap();
        let root = save(&mut log, "new", initial);
        let mut change = Changes::new();
        let mut data = log.blank_annotation(&root, &ink).unwrap();
        if kind != "blank" {
            data.push(1);
        }
        change.put(ink.clone(), None, Some(data)).unwrap();
        if kind == "replacement" {
            change
                .put("pdf".into(), Some(vec![1]), Some(vec![2]))
                .unwrap();
        } else if kind == "turn" {
            let next = format!(r#"{{"fileType":"pdf","pages":["{sheet}"],"lastOpenedPage":0}}"#);
            change
                .put("content".into(), Some(content), Some(next.into_bytes()))
                .unwrap();
        }
        let first = save(&mut log, &root, change);
        assert_eq!(log.same_page(&first, &root, sheet), kind == "blank");
        assert_eq!(log.same_page(&root, &first, sheet), kind == "blank");
        let saves = log.page_saves(&first, sheet).unwrap();
        if kind == "turn" {
            assert_eq!(saves, [first, root]);
        } else {
            assert_eq!(saves, [first]);
        }
    }
}

#[test]
fn a_restore_keeps_the_merge_and_the_exact_old_photo() {
    let mut log = history();
    let live = "01".repeat(16);
    let draft = "02".repeat(16);
    let mut disk = Vec::new();
    let mut save = |log: &mut History, branch: &str, parent: &str, action, source: &str, files| {
        let bytes = log
            .prepare(branch.into(), parent.into(), action, source.into(), files)
            .unwrap();
        let id = Vault::id(&bytes);
        log.ingest(branch, parent, &id, &bytes).unwrap();
        disk.push((branch.to_owned(), parent.to_owned(), id.clone(), bytes));
        id
    };
    let mut initial = page(None, Some(b"x"));
    initial.put("photo".into(), None, Some(vec![1])).unwrap();
    let root = save(&mut log, &live, "new", Edit, "", initial);
    let a = save(
        &mut log,
        &draft,
        &root,
        Fork,
        "",
        page(Some(b"x"), Some(b"xy")),
    );
    let mut changed = Changes::new();
    changed
        .put("photo".into(), Some(vec![1]), Some(vec![2]))
        .unwrap();
    let b = save(&mut log, &live, &root, Edit, "", changed);
    assert_eq!(log.merge_base(&a).unwrap(), root);
    let merged = save(
        &mut log,
        &live,
        &b,
        Merge,
        &a,
        page(Some(b"x"), Some(b"xy")),
    );
    assert_eq!(
        log.revisions_since(&merged, Some(root.clone())).unwrap(),
        [b.clone(), merged.clone()]
    );
    assert!(log.revisions_since(&merged, Some(a.clone())).is_err());
    assert_eq!(log.changed_keys(&merged).unwrap(), ["ink"]);
    assert!(log
        .prepare(
            "03".repeat(16),
            root.clone(),
            Fork,
            String::new(),
            Changes::new()
        )
        .is_err());
    assert!(log
        .prepare(
            live.clone(),
            merged.clone(),
            Restore,
            root.clone(),
            page(Some(b"xy"), Some(b"x"))
        )
        .is_err());
    let mut restore = page(Some(b"xy"), Some(b"x"));
    restore
        .put("photo".into(), Some(vec![2]), Some(vec![1]))
        .unwrap();
    let restored = save(&mut log, &live, &merged, Restore, &root, restore);
    let next = save(
        &mut log,
        &draft,
        &a,
        Edit,
        "",
        page(Some(b"xy"), Some(b"xyz")),
    );
    let cached = log.checkpoint(&merged, "ink", b"xy").unwrap();
    assert!(log.checkpoint(&merged, "ink", b"wrong").is_err());
    let mut restarted = history();
    disk.swap(1, 2); // a previously frozen fork arrived after the live edit
    for (branch, parent, id, bytes) in &disk {
        if id == &a {
            // The fork is on disk, but the relay has not confirmed its upload.
            restarted.ingest(branch, parent, id, bytes).unwrap();
            let (live, before, receipt, seal) = &disk[3];
            assert!(restarted.receive(live, before, receipt, seal).is_err());
            assert!(!restarted.contains(receipt));
            assert_eq!(restarted.frontier(), std::slice::from_ref(&b));
        }
        let before = restarted.frontier();
        restarted.stage_receipt(branch, parent, id, bytes).unwrap();
        assert_eq!(restarted.frontier(), before);
        assert!(!restarted.is_confirmed(id));
        assert!(restarted.ingest(branch, parent, id, bytes).is_err());
        assert!(history().finish_receipt(true).is_err());
        restarted.finish_receipt(false).unwrap();
        assert!(restarted.finish_receipt(true).is_err());
        assert_eq!(restarted.contains(id), id == &a);
        restarted.receive(branch, parent, id, bytes).unwrap();
    }
    assert_eq!(restarted.frontier(), [restored.clone(), next.clone()]);
    // The draft has identical ink but its cache belongs to another revision.
    assert!(restarted.resume(&a, "ink", &cached).is_err());
    let mut corrupt = cached.clone();
    corrupt[1] ^= 1;
    assert!(restarted.resume(&merged, "ink", &corrupt).is_err());
    assert!(restarted.resume(&restored, "ink", &cached).is_err());
    assert!(restarted.resume(&b, "photo", &cached).is_err());
    let prior = restarted.resume(&merged, "ink", &cached).unwrap();
    let restore_bytes = &disk.iter().find(|r| r.2 == restored).unwrap().3;
    assert_eq!(
        restarted
            .apply(&restored, restore_bytes, "ink", Some(prior))
            .unwrap()
            .unwrap(),
        b"x"
    );
    let read = |tip: &str, key: &str| {
        restarted
            .replay(tip, key)
            .unwrap()
            .into_iter()
            .fold(None, |before, id| {
                let bytes = &disk.iter().find(|row| row.2 == id).unwrap().3;
                restarted.apply(&id, bytes, key, before).unwrap()
            })
    };
    assert_eq!(read(&merged, "photo"), Some(vec![2]));
    assert_eq!(read(&restored, "photo"), Some(vec![1]));
    assert_eq!(read(&restored, "ink").unwrap(), b"x");
    assert_eq!(restarted.merge_base(&next).unwrap(), a);
    assert!(restarted.shared_page(&a, "ink"));
    assert!(!restarted.shared_page(&a, "photo"));
    assert!(restarted
        .prepare(live.clone(), restored, Merge, a, Changes::new())
        .is_err());
    assert!(restarted
        .prepare(live, merged, Restore, root, page(Some(b"xy"), Some(b"x")))
        .is_err());
}

#[test]
fn a_small_edit_is_a_delta_bound_to_its_actual_input() {
    let live = "01".repeat(16);
    let mut log = history();
    let ink = &std::array::from_fn::<_, 4096, _>(|i| i as u8);
    let first = log
        .prepare(
            live.clone(),
            "new".into(),
            Edit,
            String::new(),
            page(None, Some(ink)),
        )
        .unwrap();
    assert!(first.len() < ink.len() / 2);
    let vault = Vault::new(&[1; 16], &[2; 32]).unwrap();
    let root = Vault::id(&first);
    let kind = weft_revisions::Kind::Revision;
    let mut packed = vault.open(kind, &root, &first).unwrap();
    for size in [8192u32, u32::MAX] {
        packed[1..5].copy_from_slice(&size.to_le_bytes());
        let invalid = vault.seal(kind, &packed).unwrap();
        assert!(log
            .ingest(&live, "new", &Vault::id(&invalid), &invalid)
            .is_err());
    }
    let mut changed = ink.to_vec();
    changed[500] ^= 1;
    assert!(log.ingest(&"02".repeat(16), "new", &root, &first).is_err());
    log.ingest(&live, "new", &root, &first).unwrap();
    assert_eq!(
        log.apply(&root, &first, "ink", None).unwrap().as_deref(),
        Some(ink.as_slice())
    );
    let second = log
        .prepare(
            live.clone(),
            root.clone(),
            Edit,
            String::new(),
            page(Some(ink), Some(&changed)),
        )
        .unwrap();
    assert!(second.len() < 512);
    let id = Vault::id(&second);
    assert!(history().ingest(&live, &root, &id, &second).is_err());
    assert!(log.ingest(&live, "new", &id, &second).is_err());
    log.ingest(&live, &root, &id, &second).unwrap();
    assert!(log
        .apply(&id, &second, "ink", Some(changed.clone()))
        .is_err());
    assert_eq!(
        log.apply(&id, &second, "ink", Some(ink.to_vec())).unwrap(),
        Some(changed.clone())
    );
    let erase = log
        .prepare(
            live.clone(),
            id.clone(),
            Edit,
            String::new(),
            page(Some(&changed), None),
        )
        .unwrap();
    let deleted = Vault::id(&erase);
    log.ingest(&live, &id, &deleted, &erase).unwrap();
    log.ingest(&live, &root, &id, &second).unwrap();
    assert!(log.checkpoint(&deleted, "ink", &[]).is_err());
    assert_eq!(log.head(&live), Some(deleted.clone()));
    assert!(log.replay(&deleted, "ink").unwrap().is_empty());
    assert_eq!(log.replay(&id, "ink").unwrap(), [root, id]);
}

#[test]
fn integrating_a_draft_reuses_its_original_files_and_respects_later_restores() {
    let mut log = history();
    let live = "01".repeat(16);
    let draft = "02".repeat(16);
    let save = |log: &mut History, branch: &str, parent: &str, action, source: &str, changes| {
        let sealed = log.prepare(branch.into(), parent.into(), action, source.into(), changes)?;
        if action == Merge {
            assert!(sealed.len() < 512);
        }
        let id = Vault::id(&sealed);
        log.ingest(branch, parent, &id, &sealed)?;
        Ok::<_, &'static str>(id)
    };
    let mut root = Changes::new();
    root.put("p/ink".into(), None, Some(vec![1])).unwrap();
    root.put("p/photo".into(), None, Some(vec![2])).unwrap();
    let first = save(&mut log, &live, "new", Edit, "", root).unwrap();
    let mut change = Changes::new();
    change.put("p/ink".into(), Some(vec![1]), None).unwrap();
    change
        .put("p/photo".into(), Some(vec![2]), Some(vec![3; 8192]))
        .unwrap();
    let a = save(&mut log, &draft, &first, Fork, "", change).unwrap();
    let b = save(
        &mut log,
        &live,
        &first,
        Edit,
        "",
        page(None, Some(b"other")),
    )
    .unwrap();
    let both = save(&mut log, &live, &b, Merge, &a, Changes::new()).unwrap();
    assert!(log.replay(&both, "p/ink").unwrap().is_empty());
    assert_eq!(
        log.replay(&both, "p/photo").unwrap(),
        [first.as_str(), a.as_str()]
    );
    assert_eq!(log.replay(&both, "ink").unwrap(), [b]);
    let mut restore = Changes::new();
    restore.put("p/ink".into(), None, Some(vec![1])).unwrap();
    restore
        .put("p/photo".into(), Some(vec![3; 8192]), Some(vec![2]))
        .unwrap();
    let back = save(&mut log, &live, &both, Restore, &first, restore).unwrap();
    let mut late = Changes::new();
    late.put("p/overlay".into(), None, Some(vec![9])).unwrap();
    let late = save(&mut log, &draft, &a, Edit, "", late).unwrap();
    assert_eq!(
        save(&mut log, &live, &back, Merge, &late, Changes::new()).unwrap_err(),
        "Draft predates a page restore"
    );
    assert_eq!(log.head(&live).as_ref(), Some(&back));
    assert_eq!(log.head(&draft).as_ref(), Some(&late));
    for (key, prior) in [("p/photo", Some(vec![2])), ("p/hidden", None)] {
        let mut unrelated = Changes::new();
        unrelated
            .put("p/overlay".into(), None, Some(vec![10]))
            .unwrap();
        unrelated.put(key.into(), prior, Some(vec![9])).unwrap();
        assert!(save(&mut log, &live, &back, Merge, &late, unrelated).is_err());
    }
    let mut explicit = Changes::new();
    explicit
        .put("p/overlay".into(), None, Some(vec![10]))
        .unwrap();
    let next = save(&mut log, &live, &back, Merge, &late, explicit).unwrap();
    assert_eq!(log.replay(&next, "p/overlay").unwrap(), [next.as_str()]);
    let branch = "03".repeat(16);
    let mut edit = Changes::new();
    edit.put("p/ink".into(), Some(vec![1]), Some(vec![5]))
        .unwrap();
    let same = save(&mut log, &branch, &next, Fork, "", edit).unwrap();
    let mut edit = Changes::new();
    edit.put("p/ink".into(), Some(vec![1]), Some(vec![5]))
        .unwrap();
    edit.put("p/photo".into(), Some(vec![2]), Some(vec![6]))
        .unwrap();
    let other = save(&mut log, &live, &next, Edit, "", edit).unwrap();
    assert_eq!(
        save(&mut log, &live, &other, Merge, &same, Changes::new()).unwrap_err(),
        "Overlapping edits"
    );
}

#[test]
fn a_writer_can_only_adopt_after_its_edits_reach_the_live_version() {
    let mut log = history();
    let live = "01".repeat(16);
    let writer = "02".repeat(16);
    let mut save = |branch: &str, parent: &str, action, source: &str, changes| {
        let bytes = log.prepare(branch.into(), parent.into(), action, source.into(), changes)?;
        let id = Vault::id(&bytes);
        log.ingest(branch, parent, &id, &bytes)?;
        Ok::<_, &'static str>(id)
    };
    let root = save(&live, "new", Edit, "", page(None, Some(b"A"))).unwrap();
    let fork = save(&writer, &root, Fork, "", Changes::new()).unwrap();
    let mut add = Changes::new();
    add.put("p/photo".into(), None, Some(vec![4; 8192]))
        .unwrap();
    let photo = save(&live, &root, Edit, "", add).unwrap();
    let installed = save(&writer, &fork, Adopt, &photo, Changes::new()).unwrap();
    assert!(save(&writer, &installed, Adopt, &photo, Changes::new()).is_err());
    let pen = save(&writer, &installed, Edit, "", page(Some(b"A"), Some(b"AB"))).unwrap();
    // Another peer acknowledged the old empty fork after installation.
    let late = save(&live, &photo, Merge, &fork, Changes::new()).unwrap();
    let mut remove = Changes::new();
    remove
        .put("p/photo".into(), Some(vec![4; 8192]), None)
        .unwrap();
    let removed = save(&live, &late, Restore, &root, remove).unwrap();
    assert!(save(&writer, &pen, Adopt, &removed, Changes::new()).is_err());
    let merged = save(&live, &removed, Merge, &pen, Changes::new()).unwrap();
    let installed2 = save(&writer, &pen, Adopt, &merged, Changes::new()).unwrap();
    let mut replace = Changes::new();
    replace.put("p/photo".into(), None, Some(vec![8])).unwrap();
    let next = save(&writer, &installed2, Edit, "", replace).unwrap();
    let latest = save(&live, &merged, Merge, &next, Changes::new()).unwrap();
    assert_eq!(log.merge_base(&installed).unwrap(), installed);
    assert_eq!(log.merge_base(&installed2).unwrap(), installed2);
    assert!(log.shared_page(&installed2, "ink"));
    assert_eq!(log.replay(&pen, "p/photo").unwrap(), [photo]);
    assert!(log.replay(&installed2, "p/photo").unwrap().is_empty());
    assert_eq!(log.replay(&latest, "p/photo").unwrap(), [next]);
}
