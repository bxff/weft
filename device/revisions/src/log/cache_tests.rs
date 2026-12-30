use super::*;
use std::cell::Cell;

const EDITED: &str = "11111111-1111-4111-8111-111111111111/ink";
const OTHER: &str = "22222222-2222-4222-8222-222222222222/ink";
const HELD: &str = "33333333-3333-4333-8333-333333333333/ink";
const PAGE: &[u8] = include_bytes!("../../../../fixtures/ferrari-poc-append-history.rm");

thread_local! {
    pub(super) static COPIED: Cell<usize> = const { Cell::new(0) };
}

// Count payload bytes at the existing owned cache read. Both an untouched
// original and a merged checkpoint contain a full native file.
pub(super) fn copied(value: &delta::Cached) {
    let bytes = match value {
        delta::Cached::Page(page) => page.page().len(),
        delta::Cached::Original(raw, _) => raw.len(),
        _ => return,
    };
    COPIED.set(COPIED.get() + bytes);
}

fn save(log: &mut Log, edits: &[(&str, &[u8])]) -> R<Package> {
    let mut batch = Batch::default();
    for &(key, after) in edits {
        batch.put(
            key.into(),
            log.read("", key, |_| Err(MISSING))?,
            Some(after.to_vec()),
        )?;
    }
    let seq = log.timeline.len() as u64 + 1;
    let packet = log.prepare(
        WriteContext::new(&[7; 32], seq, log.clock(), seq, 0),
        "edit",
        batch,
    )?;
    assert!(log.receive(&packet.save, &packet.objects)?);
    Ok(packet)
}

pub(super) fn notebook() -> R<Log> {
    let mut log = Log::new(Vault::new(&[1; 16], &[2; 32])?);
    // Consecutive pen records on one page. Keep another page untouched
    // and a third unsupported to exercise both sides of the classifier.
    save(
        &mut log,
        &[
            (EDITED, &PAGE[..2450]),
            (OTHER, &PAGE[..4193]),
            (HELD, b"unknown"),
        ],
    )?;
    save(&mut log, &[(EDITED, &PAGE[..3437])])?;
    assert_eq!(log.pending(), [HELD]);
    Ok(log)
}

#[test]
fn pending_after_a_rename_or_pen_save_does_not_copy_warm_pages() -> R<()> {
    let mut log = notebook()?;
    COPIED.set(0);
    assert!(matches!(log.view(EDITED, None)?, delta::Cached::Page(_)));
    assert!(matches!(
        log.view(OTHER, None)?,
        delta::Cached::Original(..)
    ));
    assert!(COPIED.get() > 4193);

    for (key, bytes) in [
        ("metadata", br#"{"visibleName":"Notes"}"#.as_slice()),
        (EDITED, &PAGE[..3878]),
    ] {
        save(&mut log, &[(key, bytes)])?;
        assert!(log.cache.borrow().contains_key(OTHER));
        if key == "metadata" {
            assert!(log.cache.borrow().contains_key(EDITED));
        }
        COPIED.set(0);
        assert_eq!(log.pending(), [HELD]);
        assert_eq!(COPIED.get(), 0, "{key}");
        log.cache.get_mut().clear();
        assert_eq!(log.pending(), [HELD]);
    }
    Ok(())
}

#[test]
fn a_first_inspection_uses_the_stored_projection_without_cloning() -> R<()> {
    let mut log = notebook()?;
    let before = log.pin();
    save(&mut log, &[(EDITED, &PAGE[..3878])])?;
    for key in [EDITED, OTHER, HELD] {
        let expected = log.read("", key, |_| Err(MISSING))?;
        log.cache.get_mut().clear();
        log.inspect(key, None, |value| {
            assert!(
                std::ptr::eq(value, &log.cache.borrow()[key]),
                "copied {key}"
            );
            assert_eq!(value.bytes(&log, |_| Err(MISSING))?, expected);
            Ok(())
        })?;
    }
    log.cache.get_mut().clear();
    assert!(log.read("", "missing", |_| Err(MISSING))?.is_none());
    assert!(log.read(&before, EDITED, |_| Err(MISSING))?.is_some());
    assert!(log.cache.borrow().is_empty());
    Ok(())
}

#[test]
fn an_unused_fetcher_can_release_its_resources_after_the_read() -> R<()> {
    // Even dropping the public fetch closure can materialize another cold key.
    struct Fetch<'a>(&'a Log);
    impl Drop for Fetch<'_> {
        fn drop(&mut self) {
            if self.0.cache.try_borrow_mut().is_ok() {
                let _ = self.0.read("", OTHER, |_| Err(MISSING));
            }
        }
    }
    let mut log = notebook()?;
    for warm in [false, true] {
        log.cache.get_mut().clear();
        if warm {
            log.read("", EDITED, |_| Err(MISSING))?;
        }
        assert!(!log.cache.borrow().contains_key(OTHER));
        let fetch = Fetch(&log);
        log.read("", EDITED, move |_| {
            let _ = &fetch;
            Err(MISSING)
        })?;
        assert!(log.cache.borrow().contains_key(OTHER), "warm={warm}");
    }
    Ok(())
}

#[test]
fn reading_a_warm_page_preserves_the_exact_delivery_and_unlocked_fetch() -> R<()> {
    let mut log = notebook()?;
    for key in [EDITED, OTHER] {
        let current = log.view(key, None)?;
        let expected = current.bytes(&log, |_| Err(MISSING))?;
        let hash = Some(hex::encode(current.hash()?));
        COPIED.set(0);
        for tip in ["", &log.tag()] {
            assert!(log.read_objects(tip, key)?.is_empty());
            assert_eq!(log.file_hash(tip, key)?, hash);
            assert_eq!(log.read(tip, key, |_| Err(MISSING))?, expected);
        }
        assert_eq!(COPIED.get(), 0);
    }

    let asset = vec![7; 32 << 10];
    let before = log.pin();
    let old_page = log.read("", EDITED, |_| Err(MISSING))?;
    let old_hash = log.file_hash("", EDITED)?;
    let saved = save(&mut log, &[("photo", &asset)])?;
    assert_eq!(log.pending(), [HELD]);
    let ids = log.read_objects("", "photo")?;
    assert!(!ids.is_empty());
    let bytes = log.read("", "photo", |id| {
        assert!(ids.iter().any(|s| s == id));
        assert!(log.cache.try_borrow_mut().is_ok());
        saved.objects.get(id).cloned().ok_or(MISSING)
    })?;
    assert_eq!(bytes, Some(asset));
    save(&mut log, &[(EDITED, &PAGE[..3878])])?;
    assert_eq!(log.pending(), [HELD]);
    let current = log.read("", EDITED, |_| Err(MISSING))?;
    assert_ne!(current, old_page);
    assert_ne!(log.file_hash("", EDITED)?, old_hash);
    assert_eq!(log.read(&before, EDITED, |_| Err(MISSING))?, old_page);
    assert_eq!(log.file_hash(&before, EDITED)?, old_hash);
    assert!(log.read_objects(&before, "photo")?.is_empty());
    assert_eq!(log.read("", EDITED, |_| Err(MISSING))?, current);
    assert_eq!(log.read_objects("", "photo")?, ids);
    Ok(())
}

#[cfg(unix)]
#[test]
fn validation_borrows_inline_bytes_and_respects_deletion_and_pins() -> R<()> {
    let mut log = notebook()?;
    let key = "api/text";
    save(&mut log, &[(key, b"receipt")])?;
    for tip in ["", &log.tag()] {
        for name in [key, EDITED, OTHER, HELD] {
            log.inspect_file(
                tip,
                name,
                |_| Err(MISSING),
                |bytes| {
                    let cache = log.cache.borrow();
                    let row = match &cache[name] {
                        delta::Cached::Page(page) => page.page(),
                        delta::Cached::Original(b, _)
                        | delta::Cached::File(delta::File::Inline(b))
                        | delta::Cached::Opaque(delta::File::Inline(b)) => &b[..],
                        _ => panic!("unexpected file for {name}"),
                    };
                    assert!(std::ptr::eq(bytes.unwrap(), row), "copied {name}");
                },
            )?;
        }
    }
    let prior = log.pin();
    let mut batch = Batch::default();
    batch.put(key.into(), Some(b"receipt".to_vec()), None)?;
    let seq = log.timeline.len() as u64 + 1;
    let removed = log.prepare(
        WriteContext::new(&[7; 32], seq, log.clock(), seq, 0),
        "edit",
        batch,
    )?;
    assert!(log.receive(&removed.save, &removed.objects)?);
    for (tip, expected) in [
        ("", None),
        (prior.as_str(), Some(b"receipt".as_slice())),
        ("", None),
    ] {
        let actual = log.inspect_file(tip, key, |_| Err(MISSING), |f| f.map(<[u8]>::to_vec))?;
        assert_eq!(actual.as_deref(), expected);
    }
    Ok(())
}

#[cfg(unix)]
#[test]
fn validation_reauthenticates_external_files_outside_the_cache_borrow() -> R<()> {
    let mut log = notebook()?;
    let photo = vec![7; 32 << 10];
    let packet = save(&mut log, &[("photo", &photo)])?;
    let prior = log.pin();
    save(&mut log, &[("note", b"later")])?;
    for tip in ["", prior.as_str()] {
        log.cache.get_mut().clear();
        log.inspect_file(
            tip,
            "photo",
            |id| {
                assert!(log.read("", EDITED, |_| Err(MISSING))?.is_some());
                packet.objects.get(id).cloned().ok_or(MISSING)
            },
            |file| assert_eq!(file, Some(&photo[..])),
        )?;
        for corrupt in [false, true] {
            let invalid = |id: &str| {
                if !corrupt {
                    return Err(MISSING);
                }
                let mut bytes = packet.objects[id].clone();
                *bytes.last_mut().unwrap() ^= 1;
                Ok(bytes)
            };
            let error = log.read(tip, "photo", invalid).unwrap_err();
            let result = log.inspect_file(tip, "photo", invalid, |_| ());
            assert_eq!(result, Err(error));
        }
    }
    Ok(())
}

#[test]
fn state_hash_matches_the_owned_v3_digest_without_copying_warm_pages() -> R<()> {
    use hmac::{Hmac, Mac};
    let log = notebook()?;
    let mut expected =
        Hmac::<Sha256>::new_from_slice(&log.vault.keys.last().unwrap().check).unwrap();
    expected.update(b"weft/state/3");
    expected.update(&[1]);
    expected.update(&log.vault.scope);
    COPIED.set(0);
    for key in [EDITED, OTHER, HELD] {
        expected.update(&(key.len() as u64).to_be_bytes());
        expected.update(key.as_bytes());
        expected.update(&log.view(key, None)?.hash()?);
    }
    assert!(COPIED.get() > 4193);
    COPIED.set(0);
    assert_eq!(
        log.state_hash()?,
        hex::encode(expected.finalize().into_bytes())
    );
    assert_eq!(COPIED.get(), 0);
    Ok(())
}

#[test]
fn a_late_branch_declaration_blocks_even_an_already_cached_file() -> R<()> {
    let mut main = Log::new(Vault::new(&[1; 16], &[2; 32])?);
    save(&mut main, &[("title", b"Main")])?;
    let vault = Vault::new(&[3; 16], &[4; 32])?;
    let mut draft = Log::new(vault.clone());
    let fork = draft.prepare(
        WriteContext::new(&[7; 32], 1, (0, 0), 1, 0),
        "branch",
        main.fork("")?,
    )?;
    draft.receive(&fork.save, &fork.objects)?;
    draft.link(&main)?;
    let later = save(&mut draft, &[("note", b"Draft")])?;

    let mut peer = Log::new(vault);
    peer.receive(&later.save, &later.objects)?;
    // The self-contained file is readable before the earlier packet arrives.
    assert_eq!(peer.read("", "note", |_| Err(MISSING))?.unwrap(), b"Draft");
    peer.receive(&fork.save, &fork.objects)?;
    assert!(peer.cache.borrow().contains_key("note"));
    assert!(peer.read("", "note", |_| Err(MISSING)).is_err());
    #[cfg(unix)]
    assert!(peer
        .inspect_file("", "note", |_| Err(MISSING), |_| ())
        .is_err());
    assert!(peer.file_hash("", "note").is_err());
    assert!(peer.read_objects("", "note").is_err());
    assert_eq!(peer.pending(), ["note"]);
    assert!(peer.state_hash().is_err());
    assert!(peer.agreement(&[8; 32], 0).is_err());
    peer.link(&main)?;
    assert!(peer.pending().is_empty());
    assert_eq!(peer.state_hash()?, draft.state_hash()?);
    assert_eq!(
        peer.compare(&draft.agreement(&[7; 32], 0)?)?,
        Comparison::Equal
    );
    Ok(())
}
