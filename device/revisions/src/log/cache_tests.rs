use super::*;
use std::cell::Cell;

mod mako;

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
                std::ptr::eq(value, &log.cache.borrow()[key].value),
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

#[cfg(unix)]
#[test]
fn an_install_shares_the_selected_bytes_until_the_writer_releases_them() -> R<()> {
    let mut book = notebook()?;
    let before = book.pin();
    book.cache.get_mut().clear();
    let first = book.file_view(&before, EDITED)?.unwrap();
    let other = book.file_view(&before, OTHER)?.unwrap();
    let original = book.read(&before, EDITED, |_| Err(MISSING))?.unwrap();
    let row = Arc::downgrade(&book.cache.borrow()[EDITED]);
    let target = FileTarget::for_export(hex::encode(Sha256::digest(&original)), &first);
    for (key, held) in [(EDITED, &first), (OTHER, &other)] {
        book.inspect(key, None, |value| {
            let bytes = value.display(&book, |_| Err(MISSING))?.unwrap();
            assert!(std::ptr::eq(held.bytes(), bytes.as_ref()));
            Ok(())
        })?;
    }
    save(&mut book, &[(EDITED, &PAGE[..3878])])?;
    let latest = book.file_view("", EDITED)?.unwrap();
    assert_ne!(latest.bytes(), first.bytes());
    assert_eq!(first.bytes(), original);
    assert!(std::ptr::eq(
        target.resident().unwrap().bytes(),
        first.bytes()
    ));
    assert!(book.file_view(&before, EDITED)?.is_none());
    assert_eq!(book.read(&before, EDITED, |_| Err(MISSING))?, Some(original));
    assert!(std::ptr::eq(other.bytes(), book.file_view("", OTHER)?.unwrap().bytes()));
    drop(first);
    assert!(row.upgrade().is_none());
    assert!(target.resident().is_none());
    book.cache.get_mut().clear();
    assert_eq!(book.read("", EDITED, |_| Err(MISSING))?.unwrap(), latest.bytes());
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
                    let row = match &cache[name].value {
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

#[test]
fn signed_paste_chain_checks_fresh_pen_rows_and_keeps_the_exact_cold_view() -> R<()> {
    // Original 48 physical paste counts.
    let counts = [
        22, 25, 24, 23, 26, 22, 26, 27, 26, 30, 26, 29, 28, 27, 30, 26, 22, 23, 22, 26, 22, 25, 24,
        23, 26, 22, 25, 26, 25, 29, 25, 28, 27, 26, 29, 25, 24, 25, 24, 28, 24, 27, 26, 25, 28, 24,
        23, 24,
    ];
    signed_paste_chain(&counts, 1232)
}

#[test]
fn signed_large_opener_and_sixteen_labels_survive_missing_rows_restart_and_erase() -> R<()> {
    let mut counts = [22; 17];
    counts[0] = 748;
    signed_paste_chain(&counts, 1113)
}

fn signed_paste_chain(counts: &[usize], expected_clock: u64) -> R<()> {
    use crate::codec::write_var;
    // Only known synthetic Chromium pen payloads, independent of the reader.
    let mut log = Log::new(Vault::new(&[1; 16], &[2; 32])?);
    let mut native = ink::empty_page(EDITED.split_once('/').unwrap().0).unwrap();
    let mut saves = vec![save(&mut log, &[(EDITED, &native)])?];
    let mut clock = 13u64;
    let mut earlier = None;
    for &count in counts {
        for _ in 0..count {
            clock += 1;
            let mut pen = drawing_fixture::pen((clock % 4) as u8);
            pen.extend([0x6f, 1]);
            write_var(&mut pen, clock);
            let mut row = vec![0x1f, 0, 11, 0x2f, 1];
            write_var(&mut row, clock);
            row.extend([0x3f, u8::from(clock > 14)]);
            write_var(&mut row, if clock > 14 { clock - 1 } else { 0 });
            row.extend([0x4f, 0, 0, 0x54, 0, 0, 0, 0, 0x6c]);
            row.extend((pen.len() as u32).to_le_bytes());
            row.extend(pen);
            native.extend((row.len() as u32).to_le_bytes());
            native.extend([0, 0, 2, 5]);
            native.extend(row);
        }
        saves.push(save(&mut log, &[(EDITED, &native)])?);
        assert!(log.pending().is_empty());
        assert_eq!(
            log.read("", EDITED, |_| Err(MISSING))?.as_deref(),
            Some(native.as_slice())
        );
        if saves.len() == 12 {
            earlier = Some((log.pin(), native.clone()));
        }
    }
    assert_eq!(clock, expected_clock);
    let states = || {
        log.paths[EDITED]
            .values()
            .skip(2)
            .filter(|row| row.checked_pen.get())
            .count()
    };
    assert_eq!(states(), counts.len() - 1);
    let edits: Vec<_> = log.paths[EDITED]
        .values()
        .map(|row| match &row.data {
            Change::Native(edit) => edit,
            _ => panic!("expected native ink"),
        })
        .collect();
    let expected = ink::apply_borrowed(None, &edits).unwrap();
    assert_eq!(expected.page(), native);
    let (pin, old) = earlier.unwrap();
    assert_eq!(log.read(&pin, EDITED, |_| Err(MISSING))?.unwrap(), old);
    log.cache.borrow_mut().clear();
    ink::PEN_READS.set(0);
    assert!(matches!(log.view(EDITED,None)?,delta::Cached::Page(now) if now==expected));
    if counts[0] == 748 {
        assert!(
            ink::PEN_READS.get() < 32,
            "reparsed the first paste after a signed selection"
        );
    }

    // Deliver the last row first. A parsed row never supplies a missing
    // dependency, and the restart must derive its own proof from scratch.
    let mut reopened = Log::new(Vault::new(&[1; 16], &[2; 32])?);
    let last = saves.pop().unwrap();
    assert!(reopened.receive(&last.save, &last.objects)?);
    assert!(reopened.pending().iter().any(|k| k == EDITED));
    for packet in saves {
        assert!(reopened.receive(&packet.save, &packet.objects)?);
    }
    assert!(!reopened.receive(&last.save, &last.objects)?);
    assert!(reopened.pending().is_empty());
    assert!(matches!(reopened.view(EDITED,None)?,delta::Cached::Page(now) if now==expected));

    // A real later erase is not another append, even after every preceding
    // signed span was checked. The earlier pin still owns the erased bytes.
    let prior = log.pin();
    assert_eq!(reopened.pin(), prior);
    let mut data = native.strip_prefix(crate::codec::HEADER).unwrap();
    let mut last = native.len();
    while !data.is_empty() {
        last = native.len() - data.len();
        crate::codec::read_block(&mut data).unwrap();
    }
    let mut tomb = vec![0x1f, 0, 11, 0x2f, 1];
    write_var(&mut tomb, clock);
    tomb.extend([0x3f, 1]);
    write_var(&mut tomb, clock - 1);
    tomb.extend([0x4f, 0, 0, 0x54, 1, 0, 0, 0]);
    let mut erased = native[..last].to_vec();
    erased.extend((tomb.len() as u32).to_le_bytes());
    erased.extend([0, 0, 2, 5]);
    erased.extend(tomb);
    let erased_save = save(&mut log, &[(EDITED, &erased)])?;
    assert!(reopened.receive(&erased_save.save, &erased_save.objects)?);
    for peer in [&log, &reopened] {
        assert!(peer.pending().is_empty());
        let rows: Vec<_> = peer.paths[EDITED].values().collect();
        assert!(rows[2..rows.len() - 1]
            .iter()
            .all(|row| row.checked_pen.get()));
        assert!(!rows.last().unwrap().checked_pen.get());
        let edits: Vec<_> = rows
            .iter()
            .map(|row| match &row.data {
                Change::Native(edit) => edit,
                _ => panic!("expected signed native erase"),
            })
            .collect();
        ink::PEN_READS.set(0);
        let after = ink::apply_borrowed(None, &edits).unwrap();
        assert_eq!(after.page(), erased);
        let full = ink::PEN_READS.replace(0);
        peer.cache.borrow_mut().clear();
        assert!(matches!(peer.view(EDITED,None)?,delta::Cached::Page(now) if now==after));
        // An erase needs the normal replay. Allow the small opening probe,
        // but never an extra decoding pass over the large first paste.
        let reads = ink::PEN_READS.get();
        assert!(
            reads <= full + 64,
            "erase read {reads} pens, full replay {full}"
        );
        assert_eq!(
            peer.read(&prior, EDITED, |_| Err(MISSING))?.unwrap(),
            native
        );
        assert_eq!(peer.read("", EDITED, |_| Err(MISSING))?.unwrap(), erased);
    }
    Ok(())
}

#[cfg(all(unix, feature = "relay"))]
#[test]
fn routed_borrow_requires_the_correct_scope_key_and_original_signed_bytes() -> R<()> {
    let vault = Vault::new(&[1; 16], &[2; 32])?;
    let mut author = Log::new(vault.clone());
    let packet = save(&mut author, &[("api/one", b"checked")])?;
    let scope = author.scope();
    let entry = &packet.save;
    assert!(entry.routed(&"03".repeat(16)).is_err());
    for bad in [
        Vault::new(&[3; 16], &[2; 32])?,
        Vault::new(&[1; 16], &[4; 32])?,
    ] {
        let mut reader = Log::new(bad);
        let prior = reader.tag();
        let input = entry.routed(&scope)?;
        assert!(reader
            .receive_input(input, |_| panic!("first open the header"))
            .is_err());
        assert_eq!(reader.tag(), prior);
    }

    let mut raw = Log::new(vault.clone());
    let mut routed = Log::new(vault.clone());
    ROUTES.set(0);
    let input = entry.routed(&scope)?;
    assert!(routed.receive_input(input, |_| Err(MISSING))?);
    assert_eq!(ROUTES.get(), 1);
    assert!(raw.receive(entry, &packet.objects)?);
    assert_eq!(ROUTES.get(), 2, "the public SDK always verifies");
    assert_eq!(routed.tag(), raw.tag());
    assert_eq!(routed.state_hash()?, raw.state_hash()?);
    assert!(!routed.receive_input(entry.routed(&scope)?, |_| Err(MISSING))?);

    // There is no proof attached to a mutated Save or a detached copy.
    for damage in 0..5 {
        let mut forged = entry.clone();
        match damage {
            0 => forged.signature = "0".repeat(128),
            1 => forged.seal = "0".repeat(128),
            2 => forged.seq += 1,
            3 => forged.objects.push("a".repeat(64)),
            _ => forged.body = forged.header.clone(),
        }
        assert!(forged.routed(&scope).is_err());
        let mut sdk = Log::new(vault.clone());
        let prior = sdk.tag();
        assert!(sdk
            .receive_with(&forged, |_| panic!("unauthenticated object fetch"))
            .is_err());
        assert_eq!(sdk.tag(), prior);
    }
    Ok(())
}
