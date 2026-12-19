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

#[test]
fn offline_v2_drafts_keep_receipts_and_must_predate_the_rotation() -> Result3<()> {
    let mut old = Importer::new(vault());
    let base = add(&mut old, (LIVE, ROOT, 0, ""), title("", "base"))?;
    let fork = add(&mut old, (WRITER, &base, 1, ""), None)?;
    let next = Vault::from_hex(
        LIVE,
        &format!(
            "{}.{}{}",
            "02".repeat(32),
            hex::encode(old.history().frontier_digest()),
            "03".repeat(32)
        ),
    )?;
    let rotate = next.seal(Kind::Revision, &packet((LIVE, &base, 7, ""), None))?;
    let draft = vault().seal(
        Kind::Revision,
        &packet((WRITER, &fork, 0, ""), title("base", "offline")),
    )?;
    let id = Vault::id(&draft);
    let cut = Vault::id(&rotate);
    let mut reader = Importer::new(next.clone());
    for (pin, sealed) in &old.packets {
        reader.ingest(pin, sealed, true)?;
    }
    // A private row cannot take the place of a missing authenticated rotation.
    assert_eq!(reader.queued(&id, &draft, WRITER, &fork), Err(STALE));
    assert_eq!(reader.queued(&cut, &rotate, LIVE, &base), Err(STALE));
    reader.ingest(&cut, &rotate, true)?;
    // Only the local queue can replay stale drafts, never the archive reader.
    assert_eq!(reader.ingest(&id, &draft, true), Err(STALE));
    assert_eq!(reader.queued(&id, &draft, WRITER, &base), Err(STALE));
    let late = vault().seal(Kind::Revision, &packet((WRITER, &fork, 4, &cut), None))?;
    assert_eq!(
        reader.queued(&Vault::id(&late), &late, WRITER, &fork),
        Err(STALE)
    );
    reader.queued(&id, &draft, WRITER, &fork)?;
    let mut log = Log::new(next);
    reader.finish(0, |p| log.receive(&p.save, &p.objects).map(drop))?;
    for (pin, expected) in [
        (&base[..], "base"),
        (&fork, "base"),
        (&cut, "base"),
        (&id, "offline"),
        ("", "offline"),
    ] {
        assert_eq!(
            log.read(pin, "title", |_| Err(INVALID))?.as_deref(),
            Some(expected.as_bytes())
        );
    }
    Ok(())
}

#[test]
fn v3_rotations_require_proven_cuts_and_recover_under_the_current_key() -> Result3<()> {
    let mut old = Importer::new(vault());
    let base = add(&mut old, (LIVE, ROOT, 0, ""), title("", "base"))?;
    let receipt = old.packets[&base].clone();
    let mut before = Log::new(vault());
    let mut rows = vec![];
    let mut saves = vec![];
    old.finish(0, |p| {
        rows.push((0, p.save.writer.clone(), p.save.seq));
        before.receive(&p.save, &p.objects)?;
        saves.push(p);
        Ok(())
    })?;
    let current = Vault::from_hex(
        LIVE,
        &format!("{}.{}{}", "02".repeat(32), before.tag(), "04".repeat(32)),
    )?;
    let mut log = Log::new(current);
    let mut wrong = Log::new(Vault::from_hex(
        LIVE,
        &format!("{}.{}{}", "02".repeat(32), "00".repeat(32), "04".repeat(32)),
    )?);
    for p in saves {
        log.receive(&p.save, &p.objects)?;
        wrong.receive(&p.save, &p.objects)?;
    }
    assert!(Importer::resumed(&wrong, 1, rows.clone()).is_err());
    assert!(Importer::resumed(&before, 1, rows.clone()).is_err());
    assert!(Importer::resumed(&log, 1, vec![]).is_err());
    assert!(Importer::resumed(&log, 2, rows.clone()).is_err());
    let mut invalid = rows.clone();
    invalid[0].2 += 1;
    assert!(Importer::resumed(&log, 1, invalid).is_err());
    assert!(Importer::resumed(&log, 1, rows.clone())?
        .finish(0, |_| Ok(()))
        .is_err());
    let mut reader = Importer::resumed(&log, 1, rows)?;
    reader.ingest(&base, &receipt, true)?;
    let fork = vault().seal(Kind::Revision, &packet((WRITER, &base, 1, ""), None))?;
    let parent = Vault::id(&fork);
    reader.queued(&parent, &fork, WRITER, &base)?;
    let draft = vault().seal(
        Kind::Revision,
        &packet((WRITER, &parent, 0, ""), title("base", "offline")),
    )?;
    let id = Vault::id(&draft);
    reader.queued(&id, &draft, WRITER, &parent)?;
    reader.finish(1, |p| {
        assert_eq!(p.save.generation, 1);
        if log.receive(&p.save, &p.objects)? {
            assert!(before.receive(&p.save, &p.objects).is_err());
        }
        Ok(())
    })?;
    assert!(log.contains(&id));
    assert_eq!(
        log.read("", "title", |_| Err(INVALID))?.as_deref(),
        Some("offline".as_bytes())
    );
    Ok(())
}

#[cfg(unix)]
#[test]
fn installed_v2_restore_tracks_an_offline_physical_erase_across_restart() -> std::io::Result<()> {
    use crate::Journal;
    use base64::{engine::general_purpose::STANDARD, Engine};
    let fixtures: BTreeMap<String, Vec<String>> =
        serde_json::from_str(include_str!("../../tests/fixtures/restore-v2.json"))?;
    let key = "10000000-1111-4111-8111-111111111111/ink";
    // The real v2 writer erased and then independently restored the same
    // mark on Main and Replica. Check both sides of the implicit merge.
    for n in [5, 6] {
        let tmp = tempfile::tempdir()?;
        let mut old = Importer::new(vault());
        let mut pins = vec![];
        let mut writer = String::new();
        for (i, packet) in fixtures["paired"].iter().take(n).enumerate() {
            let raw = STANDARD.decode(packet).unwrap();
            let id = Vault::id(&raw);
            if i == 4 {
                writer = old.route(&id, &raw).unwrap()[0].clone();
            }
            old.ingest(&id, &raw, false).unwrap();
            std::fs::write(tmp.path().join(format!("{i:016x}.{id}")), raw)?;
            pins.push(id);
        }
        let original = old.read(&pins[4], key).unwrap().unwrap();
        let erase = old.read(&pins[1], key).unwrap().unwrap();
        let mut j = Journal::open(tmp.path(), vault())?;
        assert_eq!(
            j.read(&j.head(&writer).unwrap(), key)?.as_ref(),
            Some(&original)
        );
        j.capture(&writer, [Ok((key.into(), original))], || Ok(()))?;
        assert_eq!(j.ids().len(), n);
        drop(j);
        let mut j = Journal::open(tmp.path(), vault())?;
        j.capture(&writer, [Ok((key.into(), erase.clone()))], || Ok(()))?;
        drop(j);
        let j = Journal::open(tmp.path(), vault())?;
        assert_eq!(j.ids().len(), n + 1);
        assert_eq!(j.read(&j.head(&writer).unwrap(), key)?, Some(erase));
        assert!(ink::live_lines(&j.read("", key)?.unwrap())
            .unwrap()
            .is_empty());
        assert_eq!(
            ink::live_lines(&j.read(&pins[4], key)?.unwrap())
                .unwrap()
                .len(),
            1
        );
        assert!(j.pending_keys().is_empty());
    }
    Ok(())
}
