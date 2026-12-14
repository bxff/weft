#![cfg(unix)]
use std::fs;
use weft_revisions::{Action::*, Changes, Journal, Vault};

#[test]
fn offline_undo_follows_the_tablet_save_even_after_a_peer_edits() {
    let dir = tempfile::tempdir().unwrap();
    let open = |k| Journal::open(dir.path(), Vault::new(&[1; 16], &[k; 32]).unwrap());
    let mut log = open(2).unwrap();
    assert!(open(2).is_err());
    let live = "01".repeat(16);
    let tablet = "02".repeat(16);
    let save = |log: &mut Journal, branch: &str, parent: &str, action, key: &str, value: &[u8]| {
        let mut changes = Changes::new();
        log.add_change(&mut changes, parent, key.into(), Some(value.to_vec()))
            .unwrap();
        let sealed = log
            .history()
            .prepare(branch.into(), parent.into(), action, String::new(), changes)
            .unwrap();
        let id = Vault::id(&sealed);
        log.append(&id, &sealed).unwrap();
        id
    };
    let root = save(&mut log, &live, "new", Edit, "p/ink", b"blank");
    let stroke = save(&mut log, &tablet, &root, Fork, "p/ink", b"private stroke");
    let peer = save(&mut log, &live, &root, Edit, "p/ink", b"peer");
    let undo = save(&mut log, &tablet, &stroke, Edit, "p/ink", b"blank");
    let first = save(&mut log, &tablet, &undo, Edit, "p/photo", b"image");
    let second = save(&mut log, &tablet, &first, Edit, "p/photo", b"replacement");
    let packet = log.packet(&second).unwrap();
    log.append(&second, &packet).unwrap();
    assert_eq!(log.ids().len(), 6);
    let fresh = tempfile::tempdir().unwrap();
    let mut other = Journal::open(fresh.path(), Vault::new(&[1; 16], &[2; 32]).unwrap()).unwrap();
    assert!(other.append(&second, &packet).is_err());
    assert_eq!(other.ids().len(), 0);
    drop(log);
    fs::write(dir.path().join(".pending-crash"), b"partial").unwrap();
    assert!(open(3).is_err());
    let log = open(2).unwrap();
    for (id, bytes) in [
        (&stroke, "private stroke"),
        (&peer, "peer"),
        (&undo, "blank"),
    ] {
        assert_eq!(log.read(id, "p/ink").unwrap().unwrap(), bytes.as_bytes());
    }
    assert_eq!(log.read(&first, "p/photo").unwrap().unwrap(), b"image");
    assert_eq!(
        log.read(&second, "p/photo").unwrap().unwrap(),
        b"replacement"
    );
    for id in log.ids() {
        let sealed = log.packet(id).unwrap();
        assert!(!sealed.windows(14).any(|s| s == b"private stroke"));
        other.append(id, &sealed).unwrap();
    }
    assert_eq!(other.history().head(&tablet), Some(second));
    drop(log);
    let file = dir.path().join(format!("{:016x}.{stroke}", 1));
    fs::remove_file(&file).unwrap();
    assert!(open(2).is_err());
    fs::write(file, b"damage").unwrap();
    assert!(open(2).is_err());
}

#[test]
fn an_uncertain_install_never_replaces_a_packet_or_advances_the_head() {
    let dir = tempfile::tempdir().unwrap();
    let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap()).unwrap();
    let mut log = open();
    let branch = "12".repeat(16);
    let mut changes = Changes::new();
    log.add_change(&mut changes, "new", "a".into(), Some(vec![1]))
        .unwrap();
    let bytes = log
        .history()
        .prepare(branch.clone(), "new".into(), Edit, String::new(), changes)
        .unwrap();
    let id = Vault::id(&bytes);
    let path = dir.path().join(format!("{:016x}.{id}", 0));
    fs::write(&path, b"existing").unwrap();
    assert!(log.append(&id, &bytes).is_err());
    assert_eq!(fs::read(&path).unwrap(), b"existing");
    fs::remove_file(&path).unwrap();
    assert!(log.append(&id, &bytes).is_err());
    assert!(log.history().head(&branch).is_none());
    drop(log);
    open().append(&id, &bytes).unwrap();
    assert_eq!(open().history().head(&branch), Some(id));
}

#[test]
fn interrupted_delivery_keeps_its_original_target_even_after_the_relay_advances() {
    let dir = tempfile::tempdir().unwrap();
    let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap()).unwrap();
    let live = "01".repeat(16);
    let writer = "02".repeat(16);
    let mut log = open();
    let mut save = |branch: &str, parent: &str, action, value: Option<u8>| {
        let mut changes = Changes::new();
        if let Some(n) = value {
            log.add_change(&mut changes, parent, "p/ink".into(), Some(vec![n]))
                .unwrap();
        }
        let bytes = log
            .history()
            .prepare(branch.into(), parent.into(), action, String::new(), changes)
            .unwrap();
        let id = Vault::id(&bytes);
        log.append(&id, &bytes).unwrap();
        id
    };
    let root = save(&live, "new", Edit, Some(1));
    let fork = save(&writer, &root, Fork, None);
    let target = save(&live, &root, Edit, Some(2));
    let delivery = log.delivery(&writer, false).unwrap().unwrap();
    log.stage_delivery(&delivery).unwrap();
    let competing = log.delivery(&writer, false).unwrap().unwrap();
    assert!(log.cancel_delivery(&competing).is_err());
    assert!(log.finish_delivery(&competing, || Ok(())).is_err());
    log.cancel_delivery(&delivery).unwrap();
    assert_eq!(log.history().head(&writer).unwrap(), fork);
    log.stage_delivery(&delivery).unwrap();
    assert!(log
        .capture(&writer, [Ok(("p/ink".into(), vec![9]))], || Ok(()))
        .is_err());
    let mut changes = Changes::new();
    log.add_change(&mut changes, &target, "p/ink".into(), Some(vec![3]))
        .unwrap();
    let newer = log
        .history()
        .prepare(live, target.clone(), Edit, String::new(), changes)
        .unwrap();
    log.append(&Vault::id(&newer), &newer).unwrap();
    drop(log);
    let mut log = open();
    let resumed = log.delivery(&writer, true).unwrap().unwrap();
    assert_eq!(resumed.parent, fork);
    assert_eq!(resumed.source, target);
    assert_eq!(resumed.keys, ["p/ink"]);
    assert!(!resumed.committed);
    assert!(log
        .finish_delivery(&resumed, || Err(std::io::Error::other("stop")))
        .is_err());
    drop(log);
    let mut log = open();
    let cleanup = log.delivery(&writer, true).unwrap().unwrap();
    assert!(cleanup.committed);
    assert_eq!(cleanup.source, target);
    assert!(log.cancel_delivery(&cleanup).is_err());
    log.finish_delivery(&cleanup, || Ok(())).unwrap();
    drop(log);
    let log = open();
    assert!(log.delivery(&writer, true).unwrap().is_none());
    let tip = log.history().head(&writer).unwrap();
    assert_eq!(log.read(&tip, "p/ink").unwrap(), Some(vec![2]));
    assert_eq!(
        log.delivery(&writer, false).unwrap().unwrap().source,
        Vault::id(&newer)
    );
}

#[test]
fn one_checkpoint_serves_a_lineage_without_crossing_branches() {
    let dir = tempfile::tempdir().unwrap();
    let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap()).unwrap();
    let mut log = open();
    let mut tip = "new".to_owned();
    let mut ids = Vec::new();
    for n in 1..=33u8 {
        let (branch, action) = if n == 32 { ("02", Fork) } else { ("01", Edit) };
        let mut changes = Changes::new();
        log.add_change(&mut changes, &tip, "p/ink".into(), Some(vec![n; 512]))
            .unwrap();
        let packet = log
            .history()
            .prepare(
                branch.repeat(16),
                tip.clone(),
                action,
                String::new(),
                changes,
            )
            .unwrap();
        let id = Vault::id(&packet);
        log.append(&id, &packet).unwrap();
        if n != 32 {
            tip = id.clone();
        }
        ids.push(id);
    }
    let read = |log: &Journal, n: usize| {
        assert_eq!(
            log.read(&ids[n - 1], "p/ink").unwrap().unwrap(),
            [n as u8; 512]
        )
    };
    read(&log, 32);
    let cache = dir.path().join(format!(".pending-cache-{}-0", ids[0]));
    let bytes = fs::read(&cache).unwrap();
    assert!(!bytes.windows(16).any(|w| w == [32; 16]));
    let mut reader = log.history().reader(&ids[31], "p/ink").unwrap();
    reader.resume(log.history(), &bytes);
    assert!(reader.next_id().is_none());
    let original = log.packet(&ids[31]).unwrap();
    drop(log);
    let log = open();
    read(&log, 33);
    read(&log, 32);
    fs::write(&cache, &bytes[..12]).unwrap();
    read(&log, 32);
    fs::remove_file(&cache).unwrap();
    fs::create_dir(&cache).unwrap();
    read(&log, 16);
    // One pack, the loose tip and one checkpoint.
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
    drop(log);

    // Recover a crash between pack installation and loose file cleanup.
    let loose = dir.path().join(format!("{:016x}.{}", 31, ids[31]));
    let reopen = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
    fs::write(&loose, b"damaged").unwrap();
    assert!(reopen().is_err());
    assert!(loose.exists());
    fs::write(&loose, &original).unwrap();
    let mut log = open();
    assert!(!loose.exists());
    log.append(&ids[31], &original).unwrap();
    for id in &ids {
        assert_eq!(Vault::id(&log.packet(id).unwrap()), *id);
    }
    assert!(log.ids().eq(&ids));
    read(&log, 32);
    let pack = fs::read_dir(dir.path())
        .unwrap()
        .flatten()
        .find(|e| e.file_name().to_string_lossy().contains(".+"))
        .unwrap();
    // Corrupt only the last packet between replays, preserving framing.
    let mut bytes = fs::read(pack.path()).unwrap();
    *bytes.last_mut().unwrap() ^= 1;
    fs::write(pack.path(), bytes).unwrap();
    assert!(log.packet(&ids[31]).is_err());
    assert!(log.read(&ids[31], "p/ink").is_err());
    drop(log);
    fs::write(pack.path(), b"truncated").unwrap();
    assert!(reopen().is_err());
}
