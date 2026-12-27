use serde_json::{json, Value};
use weft_revisions::{
    ink,
    log::{self, Batch, Log, Package},
    Vault,
};

fn new() -> Log {
    Log::new(Vault::new(&[6; 16], &[2; 32]).unwrap())
}
fn put(
    input: &Log,
    id: u8,
    n: u64,
    ms: u64,
    key: &str,
    before: Option<&[u8]>,
    value: &[u8],
) -> Package {
    let mut b = Batch::default();
    b.put(
        key.into(),
        before.map(<[_]>::to_vec),
        Some(value.to_owned()),
    )
    .unwrap();
    input
        .prepare(
            weft_revisions::log::WriteContext::new(&[id; 32], n, (0, 0), ms, 0),
            "edit",
            b,
        )
        .unwrap()
}
fn receive(target: &mut Log, s: &Package) {
    target.receive(&s.save, &s.objects).unwrap();
}
fn read(target: &Log, key: &str) -> Vec<u8> {
    target
        .read("", key, |_| Err("unavailable"))
        .unwrap()
        .unwrap()
}

#[test]
fn exact_ranges_late_history_and_separate_delivery_clock() {
    let mut left = new();
    let a = put(&left, 1, 1, 60, "title", None, b"six");
    receive(&mut left, &a);
    let b = put(&left, 1, 2, 5, "text", None, b"late");
    let c = put(&new(), 2, 1, 55, "title", None, b"five");
    assert_eq!(b.clock, (60, 1));
    let mut joined = new();
    receive(&mut joined, &b);
    assert_eq!(joined.have()[0].ranges, vec![(2, 2)]);
    receive(&mut joined, &c);
    let old = joined.pin();
    receive(&mut joined, &a);
    assert_eq!(read(&joined, "title"), b"six");
    assert_eq!(
        joined
            .read(&old, "title", |_| unreachable!())
            .unwrap()
            .unwrap(),
        b"five"
    );
    assert_eq!(
        joined.versions(),
        [&c, &a, &b].map(|p| p.save.commitment.clone())
    );
    assert!(!joined.receive(&a.save, &a.objects).unwrap());
    assert!(log::missing(&joined.have(), &joined.have())
        .unwrap()
        .is_empty());
    assert_eq!(
        log::missing(&joined.have(), &joined.selection(&old).unwrap()).unwrap(),
        left.have()
    );
    assert_eq!(joined.tag(), joined.fingerprint(&joined.have()).unwrap());
    let before = joined.until(&a.save.commitment).unwrap();
    assert!(joined
        .read(&before, "text", |_| unreachable!())
        .unwrap()
        .is_none());
    let normalized = joined.state_hash().unwrap();
    for order in [
        [&a, &b, &c],
        [&b, &a, &c],
        [&a, &c, &b],
        [&c, &a, &b],
        [&b, &c, &a],
        [&c, &b, &a],
    ] {
        let mut result = new();
        for save in order {
            receive(&mut result, save)
        }
        assert_eq!(joined.tag(), result.tag());
        assert_eq!(normalized, result.state_hash().unwrap());
    }
}

#[test]
fn disk_or_wire_tampering_never_advances_coverage() {
    let mut log = new();
    let entry = put(&log, 23, 1, 120, "pdf", None, &vec![5; 4_200_000]);
    let old = log.tag();
    for corruption in 0..11 {
        let mut p = entry.clone();
        match corruption {
            0 => p.save.writer = log::writer(&[1; 32]),
            1 => p.save.seq += 1,
            2 => p.save.commitment = "0".repeat(64),
            3 => p.save.generation += 1,
            4 => p.save.objects.reverse(),
            5 => p.save.signature = "0".repeat(128),
            6 => p.save.body = entry.save.header.clone(),
            7 => p.save.header = entry.save.body.clone(),
            8 => p.objects.clear(),
            9 => p.objects.values_mut().next().unwrap()[90] ^= 1,
            _ => p.save.seal = "0".repeat(128),
        }
        assert!(log.receive(&p.save, &p.objects).is_err());
        assert_eq!(log.tag(), old);
    }
    let mut other = Log::new(Vault::new(&[7; 16], &[2; 32]).unwrap());
    assert!(other.receive(&entry.save, &entry.objects).is_err());
    entry.save.verify_route(&log.scope()).unwrap();
    receive(&mut log, &entry);
    let duplicate = put(
        &new(),
        23,
        1,
        121,
        "metadata",
        None,
        br#"{"visibleName":"evil"}"#,
    );
    assert!(log.receive(&duplicate.save, &duplicate.objects).is_err());
    assert_eq!(
        log.read("", "pdf", |id| Ok(entry.objects[id].clone()))
            .unwrap()
            .unwrap(),
        vec![5; 4_200_000]
    );
    let again = put(&log, 23, 2, 122, "another", None, &vec![5; 4_200_000]);
    assert!(again.objects.is_empty());
    assert_eq!(again.save.objects, entry.save.objects);
    let replacement = log
        .reseal(&[29; 32], 3, &entry.save, &entry.objects)
        .unwrap();
    assert_ne!(replacement.save.body, entry.save.body);
    assert_ne!(replacement.save.objects, entry.save.objects);
    assert_eq!(replacement.save.commitment, entry.save.commitment);
    let mut fresh = new();
    receive(&mut fresh, &replacement);
    assert_eq!(fresh.tag(), log.tag());
    assert_eq!(fresh.state_hash(), Ok(log.state_hash().unwrap()));
}

#[test]
fn directory_moves_discard_the_same_cycle_with_either_delivery_order() {
    let a = "10000000-0000-1000-8000-000000000001";
    let b = "10000000-0000-1000-8000-000000000002";
    let directory = |a_parent: &str, b_parent: &str, pinned: bool, opened: &str| {
        let folder = |id: &str, parent: &str, pin: bool| {
            json!({"document":id,"metadata":json!({
            "type":"CollectionType","visibleName":id,"parent":parent,"pinned":pin,"lastOpened":opened
        }).to_string()})
        };
        serde_json::to_vec(&[folder(a, a_parent, pinned), folder(b, b_parent, false)]).unwrap()
    };
    let base = directory("", "", false, "1");
    let mut original = new();
    let root = put(&original, 1, 1, 10, "directory", None, &base);
    receive(&mut original, &root);
    let move_a = put(
        &original,
        2,
        1,
        11,
        "directory",
        Some(&base),
        &directory(b, "", false, "8"),
    );
    let move_b = put(
        &original,
        3,
        1,
        12,
        "directory",
        Some(&base),
        &directory("", a, true, "4"),
    );
    let mut results = vec![];
    for order in [
        [&root, &move_a, &move_b],
        [&move_a, &move_b, &root],
        [&root, &move_b, &move_a],
        [&move_b, &root, &move_a],
    ] {
        let mut view = new();
        for next in order {
            receive(&mut view, next)
        }
        let out = read(&view, "directory");
        let entries = weft_revisions::directory::decode(&out, &view.scope()).unwrap();
        assert_eq!(entries[0].document, b);
        let meta: Value = serde_json::from_str(&entries[1].metadata).unwrap();
        assert_eq!(meta["parent"], b);
        assert_eq!(meta["pinned"], true);
        assert_eq!(meta["lastOpened"], "8");
        results.push(view.state_hash().unwrap());
    }
    assert!(results.windows(2).all(|p| p[0] == p[1]));
}

#[test]
fn checkpoint_supports_late_saves_and_never_hides_a_missing_input() {
    let name = "10000000-0000-1000-8000-000000000001";
    let ink_key = format!("{name}/ink");
    let page = ink::empty_page(name).unwrap();
    let mut full = new();
    let original = put(&full, 1, 1, 50, &ink_key, None, &page);
    receive(&mut full, &original);
    let subsequent = put(&full, 1, 2, 60, "title", None, b"A");
    receive(&mut full, &subsequent);
    let (cp, objects) = full.checkpoint(&[44; 32], 0).unwrap();
    let mut reboot = new();
    let mut bad = objects.clone();
    bad.get_mut(&cp.id).unwrap()[41] ^= 1;
    assert!(reboot.resume(&cp.id, &bad).is_err());
    assert!(reboot.versions().is_empty());
    reboot.resume(&cp.id, &objects).unwrap();
    assert_eq!(reboot.state_hash(), full.state_hash());
    assert_eq!(read(&reboot, &ink_key), read(&full, &ink_key));
    let delayed = put(&new(), 2, 1, 51, "title", None, b"B");
    for dst in [&mut reboot, &mut full] {
        receive(dst, &delayed);
        assert_eq!(read(dst, "title"), b"A")
    }
    assert_eq!(reboot.state_hash(), full.state_hash());
    assert_eq!(reboot.tag(), full.tag());
    // The page still has its complete native input. Only the title was
    // reduced, and a partial read of that prefix needs its originals.
    assert_eq!(
        reboot
            .read(&original.save.commitment, &ink_key, |_| unreachable!())
            .unwrap(),
        Some(page)
    );
    assert!(reboot
        .read(&original.save.commitment, "title", |_| unreachable!())
        .is_err());
}

#[test]
fn isolated_opaque_conflicts_do_not_stop_installation_on_other_pages() {
    let mut log = new();
    let a = put(&log, 1, 1, 50, "x/ink", None, b"future encoding");
    let b = put(&log, 2, 1, 80, "x/ink", None, b"different future encoding");
    receive(&mut log, &a);
    assert_eq!(read(&log, "x/ink"), b"future encoding");
    assert_eq!(log.pending(), ["x/ink"]);
    receive(&mut log, &b);
    let independent = put(&log, 3, 1, 82, "y/text", None, b"another page");
    receive(&mut log, &independent);
    assert_eq!(log.pending(), ["x/ink"]);
    assert_eq!(read(&log, "y/text"), b"another page");
    assert_eq!(log.versions().len(), 3);
}

// Generated by the cfc14857 browser with a disposable key. Contains an
// acknowledged enrollment, two unsent edits and an interrupted stage.
#[test]
fn offline_v2_import_is_repeatable_on_independent_devices() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let v: Value = serde_json::from_str(include_str!("fixtures/offline-v2.json")).unwrap();
    let vault =
        || Vault::from_hex(v["library"].as_str().unwrap(), v["key"].as_str().unwrap()).unwrap();
    let page = format!("{}/ink", v["page"].as_str().unwrap());
    let mut outputs = vec![];
    for pass in 0..2 {
        let mut importer = weft_revisions::legacy::Importer::new(vault());
        let mut result = Log::new(vault());
        let mut aliases = vec![];
        for (i, row) in v["rows"].as_array().unwrap().iter().enumerate() {
            let id = row[0].as_str().unwrap();
            let mut sealed = STANDARD.decode(row[1].as_str().unwrap()).unwrap();
            sealed[30] ^= 1;
            assert!(importer.ingest(id, &sealed, false).is_err());
            sealed[30] ^= 1;
            importer.ingest(id, &sealed, i == 0 || pass == 1).unwrap();
            aliases.push(id.to_owned());
        }
        importer
            .finish(pass, |p| {
                let writer =
                    weft_revisions::legacy::writer_seed(result.vault(), &p.save, &p.objects)?;
                assert_eq!(log::writer(&writer), p.save.writer);
                assert!(result.receive(&p.save, &p.objects)?);
                Ok(())
            })
            .unwrap();
        for alias in &aliases {
            assert!(result.contains(alias))
        }
        assert!(result.pending().is_empty());
        let data = read(&result, &page);
        assert!(ink::native_hash(&data).is_some());
        assert!(!result
            .read(&aliases[1], &page, |_| unreachable!())
            .unwrap()
            .unwrap()
            .is_empty());
        outputs.push((
            result.tag(),
            result.versions(),
            result.state_hash().unwrap(),
            data,
        ));
    }
    assert_eq!(outputs[0], outputs[1]);
}

#[test]
fn shared_ciphertext_is_verified_once_per_receive_and_never_across_vaults() {
    let bytes = vec![17; 32 << 10];
    let mut batch = Batch::default();
    for key in ["api/a", "api/b", "api/c"] {
        batch.put(key.into(), None, Some(bytes.clone())).unwrap();
    }
    batch
        .put("api/tiny".into(), None, Some(vec![17; (32 << 10) - 1]))
        .unwrap();
    let ctx = log::WriteContext::new(&[4; 32], 1, (0, 0), 3, 0);
    let source = new().prepare(ctx, "edit", batch.clone()).unwrap();
    let other = Log::new(Vault::new(&[7; 16], &[2; 32]).unwrap())
        .prepare(ctx, "edit", batch)
        .unwrap();
    assert_ne!(source.save.objects, other.save.objects);
    assert_eq!(source.objects.len(), 1);
    assert_eq!(other.objects.len(), 1);
    let mut target = new();
    let before = target.tag();
    assert!(target.receive(&source.save, &other.objects).is_err());
    assert_eq!(target.tag(), before);
    for first in [true, false] {
        let mut reads = 0;
        assert_eq!(
            target.receive_with(&source.save, |id| {
                reads += 1;
                Ok(source.objects[id].clone())
            }),
            Ok(first)
        );
        assert_eq!(reads, 1);
        let mut broken = source.objects.clone();
        broken.values_mut().next().unwrap()[100] ^= 1;
        assert!(target.receive(&source.save, &broken).is_err());
    }
    let (snapshot, objects) = target.checkpoint(&[3; 32], 0).unwrap();
    let mut restored = new();
    restored.resume(&snapshot.id, &objects).unwrap();
    for key in ["api/a", "api/b", "api/c"] {
        assert_eq!(
            restored
                .read("", key, |id| Ok(source.objects[id].clone()))
                .unwrap()
                .as_ref(),
            Some(&bytes)
        );
    }
    assert_eq!(read(&restored, "api/tiny"), vec![17; (32 << 10) - 1]);
}

#[test]
fn only_complete_matching_prefixes_in_one_save_share_ciphertext() {
    let mut log = new();
    let base = vec![7; 8_400_000];
    let mut tail = base.clone();
    tail.push(8);
    let mut head = base.clone();
    head[0] = 9;
    let files = [("api/a", &base), ("pdf", &tail), ("api/c", &head)];
    let mut batch = Batch::default();
    for (name, bytes) in files {
        batch.put(name.into(), None, Some(bytes.clone())).unwrap();
    }
    let ctx = log::WriteContext::new(&[4; 32], 1, (0, 0), 3, 0);
    let packet = log.prepare(ctx, "edit", batch).unwrap();
    assert_eq!(packet.objects.len(), 7);
    receive(&mut log, &packet);
    let a = log.read_objects("", "api/a").unwrap();
    let b = log.read_objects("", "pdf").unwrap();
    let c = log.read_objects("", "api/c").unwrap();
    assert_eq!(&a[..2], &b[..2]);
    assert_ne!(a[0], a[1]); // identical bytes at different offsets
    assert_ne!(a[2], b[2]);
    assert!(c.iter().all(|id| !a.contains(id) && !b.contains(id)));
    for missing in [&a[0], &b[2]] {
        let fetch = |id: &str| {
            if id == missing {
                Err("missing")
            } else {
                Ok(packet.objects[id].clone())
            }
        };
        let mut empty = new();
        assert!(empty.receive_with(&packet.save, fetch).is_err());
        assert!(empty.have().is_empty());
        assert!(log.receive_with(&packet.save, fetch).is_err());
    }
    let (snapshot, blobs) = log.checkpoint(&[5; 32], 0).unwrap();
    let mut resumed = new();
    resumed.resume(&snapshot.id, &blobs).unwrap();
    for current in [&log, &resumed] {
        for (name, bytes) in files {
            assert_eq!(
                current
                    .read("", name, |id| Ok(packet.objects[id].clone()))
                    .unwrap()
                    .as_ref(),
                Some(bytes)
            );
        }
    }
    // A later save may reuse an exact asset, never just its prefix.
    let mut next = tail;
    *next.last_mut().unwrap() = 10;
    let mut batch = Batch::default();
    batch
        .put("api/copy".into(), None, Some(base.clone()))
        .unwrap();
    batch.put("api/d".into(), None, Some(next)).unwrap();
    let ctx = log::WriteContext::new(&[4; 32], 2, (0, 0), 5, 0);
    let later = log.prepare(ctx, "edit", batch).unwrap();
    assert_eq!(later.objects.len(), 3);
    assert_eq!(later.save.objects.len(), 6);
    assert!(later
        .objects
        .keys()
        .all(|id| !packet.objects.contains_key(id)));
    receive(&mut log, &later);
    // Removing an alias doesn't disturb another name or the pinned bytes.
    let old = log.pin();
    let mut remove = Batch::default();
    remove.put("api/a".into(), Some(base), None).unwrap();
    let ctx = log::WriteContext::new(&[4; 32], 3, (0, 0), 6, 0);
    let removed = log.prepare(ctx, "edit", remove).unwrap();
    receive(&mut log, &removed);
    assert!(log.read("", "api/a", |_| unreachable!()).unwrap().is_none());
    assert_eq!(log.read_objects("", "pdf").unwrap(), b);
    assert_eq!(log.read_objects(&old, "api/a").unwrap(), a);
}
