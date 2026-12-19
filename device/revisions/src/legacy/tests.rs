use super::*;

// Postcard tuples pin the historical wire layout independently of the
// decoder. The one-byte ordinals are from the cfc14857 Action enum.
const LIVE: &str = "01010101010101010101010101010101";
const WRITER: &str = "02020202020202020202020202020202";
type Route<'a> = (&'a str, &'a str, u8, &'a str);
type Change<'a> = (&'a str, Option<&'a [u8]>, &'a [u8]);

fn vault() -> Vault {
    Vault::new(&[1; 16], &[2; 32]).unwrap()
}

fn title<'a>(from: &'a str, to: &'a str) -> Option<Change<'a>> {
    Some((
        "title",
        (!from.is_empty()).then_some(from.as_bytes()),
        to.as_bytes(),
    ))
}

fn packet(route: Route<'_>, change: Option<Change<'_>>) -> Vec<u8> {
    let fingerprint =
        |bytes: &[u8]| -> ([u8; 32], u32) { (Sha256::digest(bytes).into(), bytes.len() as u32) };
    let changes = change
        .into_iter()
        .map(|(key, before, after)| {
            // A reference restore carries only the target fingerprint.
            let insert = if route.2 == 3 { &[][..] } else { after };
            let target = Some(fingerprint(after));
            (key, (before.map(fingerprint), target, 0u32, 0u32, insert))
        })
        .collect::<Vec<_>>();
    postcard::to_allocvec(&(route, changes)).unwrap()
}

fn receive(log: &mut Importer, bytes: &[u8]) -> Result3<String> {
    let sealed = vault().seal(Kind::Revision, bytes)?;
    let id = Vault::id(&sealed);
    log.ingest(&id, &sealed, false)?;
    Ok(id)
}

fn add(log: &mut Importer, header: Route<'_>, change: Option<Change<'_>>) -> Result3<String> {
    receive(log, &packet(header, change))
}

#[test]
fn old_routes_are_checked_on_retries_and_compressed_packets_are_bounded() -> Result3<()> {
    let mut log = Importer::new(vault());
    let plain = packet((LIVE, ROOT, 0, ""), title("", "first"));
    let mut packed = vec![0];
    packed.extend(block::compress_prepend_size(&plain));
    let sealed = vault().seal(Kind::Revision, &packed)?;
    let id = Vault::id(&sealed);
    log.ingest_routed(&id, &sealed, LIVE, ROOT, false)?;
    assert!(log.ingest_routed(&id, &sealed, WRITER, ROOT, true).is_err());
    assert!(log.ingest_routed(&id, &sealed, LIVE, &id, true).is_err());
    log.ingest_routed(&id, &sealed, LIVE, ROOT, true)?;
    packed[1..5].copy_from_slice(&(LIMIT as u32).to_le_bytes());
    assert_eq!(receive(&mut log, &packed), Err(INVALID));
    let mut trailing = packet((LIVE, &id, 0, ""), title("first", "second"));
    trailing.push(0);
    assert_eq!(receive(&mut log, &trailing), Err(INVALID));
    let mut emitted = 0;
    log.finish(0, |_| {
        emitted += 1;
        Ok(())
    })?;
    assert_eq!(emitted, 1);
    Ok(())
}

#[test]
fn a_published_resolution_can_arrive_after_retirement_and_restore_by_reference() -> Result3<()> {
    let mut log = Importer::new(vault());
    let first = add(&mut log, (LIVE, ROOT, 0, ""), title("", "base"))?;
    let fork = add(&mut log, (WRITER, &first, 1, "Draft"), None)?;
    let draft = add(&mut log, (WRITER, &fork, 0, ""), title("base", "draft"))?;
    let live = add(&mut log, (LIVE, &first, 0, ""), title("base", "live"))?;
    let retired = add(&mut log, (WRITER, &draft, 10, ""), None)?;
    let late = add(&mut log, (WRITER, &retired, 0, ""), title("draft", "later"));
    assert_eq!(late, Err(STALE));
    let merge = (LIVE, live.as_str(), 2, draft.as_str());
    assert_eq!(add(&mut log, merge, None), Err(OVERLAP));
    let merged = add(&mut log, merge, title("live", "merged"))?;
    let restore = (LIVE, merged.as_str(), 3, first.as_str());
    assert_eq!(add(&mut log, restore, title("merged", "wrong")), Err(STALE));
    let restored = add(&mut log, restore, title("merged", "base"))?;
    let mut result = Log::new(vault());
    log.finish(0, |p| result.receive(&p.save, &p.objects).map(drop))?;
    for (id, title) in [(draft, "draft"), (merged, "merged"), (restored, "base")] {
        assert_eq!(
            result.read(&id, "title", |_| Err(INVALID))?.as_deref(),
            Some(title.as_bytes())
        );
    }
    Ok(())
}

#[test]
fn a_restored_overlay_without_deletion_stamps_can_be_adopted_or_published() -> Result3<()> {
    let key = "10000000-1111-4111-8111-111111111111/overlay";
    let empty = br#"{"shapes":[]}"#;
    let grouped = br#"{"shapes":[{"shapeId":"shape:a","kind":"group","props":{},"state":"live",
        "x":1,"y":2,"rotation":0,"renderRevision":"old","version":{"ts":1,"actor":"web"},"rendered":[]}]}"#;
    for adopt in [true, false] {
        let mut input = Importer::new(vault());
        let old = add(&mut input, (LIVE, ROOT, 0, ""), Some((key, None, empty)))?;
        let next = add(
            &mut input,
            (LIVE, &old, 0, ""),
            Some((key, Some(empty), grouped)),
        )?;
        let fork = add(&mut input, (WRITER, &next, 5, ""), None)?;
        let restore: Route = if adopt {
            (LIVE, &next, 3, &old)
        } else {
            (WRITER, &fork, 3, &old)
        };
        let back = add(&mut input, restore, Some((key, Some(grouped), empty)))?;
        let route: Route = if adopt {
            (WRITER, &fork, 4, &back)
        } else {
            (LIVE, &next, 2, &back)
        };
        let inherited = add(&mut input, route, None)?;
        let mut log = Log::new(vault());
        input.finish(0, |p| log.receive(&p.save, &p.objects).map(drop))?;
        for (pin, count) in [(&next[..], 1), (&back, 0), (&inherited, 0), ("", 0)] {
            let bytes = log.read(pin, key, |_| Err(INVALID))?.unwrap();
            assert_eq!(
                crate::overlay::Overlay::read(Some(&bytes))
                    .unwrap()
                    .shapes
                    .len(),
                count
            );
        }
    }
    Ok(())
}

#[test]
fn future_native_restores_keep_the_exact_pins_and_remain_pending() -> Result3<()> {
    let mut input = Importer::new(vault());
    let group = "10000000-1111-4111-8111-111111111111";
    let key = format!("{group}/ink");
    let mut future = ink::empty_page(group).unwrap();
    future[32] = b'8';
    future.resize(98_304, 7);
    let mut revised = future.clone();
    revised[75_000] = 8;
    let old = add(&mut input, (LIVE, ROOT, 0, ""), Some((&key, None, &future)))?;
    let next = add(
        &mut input,
        (LIVE, &old, 0, ""),
        Some((&key, Some(&future), &revised)),
    )?;
    let back = add(
        &mut input,
        (LIVE, &next, 3, &old),
        Some((&key, Some(&revised), &future)),
    )?;
    let last = add(&mut input, (LIVE, &back, 0, ""), title("", "independent"))?;
    let mut log = Log::new(vault());
    let mut objects = Objects::new();
    input.finish(0, |p| {
        log.receive(&p.save, &p.objects)?;
        objects.extend(p.objects);
        Ok(())
    })?;
    assert_eq!(log.pending(), std::slice::from_ref(&key));
    for (pin, expected) in [
        (&old, &future),
        (&next, &revised),
        (&back, &future),
        (&last, &future),
    ] {
        let bytes = log.read(pin, &key, |id| objects.get(id).cloned().ok_or(INVALID))?;
        assert_eq!(bytes.as_ref(), Some(expected));
    }
    assert_eq!(
        log.read("", "title", |_| Err(INVALID))?,
        Some(b"independent".to_vec())
    );
    Ok(())
}

#[test]
fn installed_editor_mirror_and_import_inherit_the_source_bytes() -> Result3<()> {
    for action in [5, 8, 9] {
        let mut log = Importer::new(vault());
        let first = add(&mut log, (LIVE, ROOT, 0, ""), title("", "base"))?;
        let fork = add(&mut log, (WRITER, &first, action, ""), None)?;
        let live = add(&mut log, (LIVE, &first, 0, ""), title("base", "live"))?;
        let adoption = add(&mut log, (WRITER, &fork, 4, &live), None)?;
        let next = (WRITER, adoption.as_str(), 0, "");
        assert_eq!(add(&mut log, next, title("base", "new")), Err(STALE));
        let edit = add(&mut log, next, title("live", "new"))?;
        let merge = add(&mut log, (LIVE, &live, 2, &edit), None)?;
        assert_eq!(
            log.read(&merge, "title")?.as_deref(),
            Some(b"new".as_slice())
        );
    }
    Ok(())
}

#[test]
fn old_source_placeholders_are_valid_but_orphan_pieces_remain_invalid() -> Result3<()> {
    let mut log = Importer::new(vault());
    let first = add(&mut log, (LIVE, ROOT, 0, ""), Some(("pdf", None, b"")))?;
    let next = (LIVE, first.as_str(), 0, "");
    assert_eq!(
        add(&mut log, next, Some(("pdf.1", None, b"piece"))),
        Err(INVALID)
    );
    let part = add(
        &mut log,
        (LIVE, &first, 6, ""),
        Some(("pdf.1", None, b"piece")),
    )?;
    assert_eq!(add(&mut log, (LIVE, &part, 0, &part), None), Err(INVALID));
    assert_eq!(log.finish(0, |_| Ok(())), Err(STALE));
    Ok(())
}

#[cfg(unix)]
#[test]
fn cached_v2_acknowledgements_never_skip_validation_or_confirm_v3_saves() {
    let vault = vault();
    let seal = |header, change| vault.seal(Kind::Revision, &packet(header, change)).unwrap();
    let first = seal((LIVE, ROOT, 0, ""), title("", "base"));
    let base = Vault::id(&first);
    let next = seal((LIVE, &base, 0, ""), title("base", "offline"));
    let tip = Vault::id(&next);
    let cache = |id: &str| {
        let bytes = postcard::to_allocvec(&[id].as_slice()).unwrap();
        vault.encrypt(Kind::Data, &bytes, "frontier/1").unwrap()
    };
    for frontier in [cache(&base), cache(&tip), b"incomplete".to_vec()] {
        let root = tempfile::tempdir().unwrap();
        let put = |name: &str, bytes: &[u8]| std::fs::write(root.path().join(name), bytes).unwrap();
        put(".pending-frontier", &frontier);
        put(&format!("{:016x}.{base}", 0), &first);
        let path = format!("{:016x}.{tip}", 1);
        put(&path, b"torn packet");
        assert!(crate::Journal::open(root.path(), vault.clone()).is_err());
        put(&path, &next);
        let journal = crate::Journal::open(root.path(), vault.clone()).unwrap();
        assert!(journal.archive_pending());
        assert!(!journal.is_confirmed(&base));
        assert!(journal.matches_entry(&base, "title", b"base"));
        assert!(journal.matches_entry(&tip, "title", b"offline"));
    }
}
