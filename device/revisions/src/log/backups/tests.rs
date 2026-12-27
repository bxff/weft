use super::*;
const DOC: &str = "11111111-1111-4111-8111-111111111111";
const PAGE: &str = "22222222-2222-4222-8222-222222222222";
const EARLIER: &[u8] = include_bytes!("../../../../../fixtures/ferrari-poc-append-history.rm");
const MERGED: &[u8] = include_bytes!("../../../../../fixtures/ferrari-xochitl-rewritten-merge.rm");
const SCENE: &[u8] = include_bytes!("../../../../../fixtures/ferrari-bridge-real-page.rm");

fn blank() -> Log {
    Log::new(Vault::new(&[8; 16], &[1; 32]).unwrap())
}
fn envelope(path: &str, body: &[u8]) -> (String, Vec<u8>) {
    let mut out = vec![1];
    out.extend((path.len() as u32).to_le_bytes());
    out.extend(Sha256::digest(body));
    out.extend(path.as_bytes());
    out.extend(body);
    (format!("native/{}", Vault::id(path.as_bytes())), out)
}
fn notebook() -> R<Batch> {
    let mut b = Batch::default();
    b.put("document".into(), None, Some(DOC.as_bytes().to_vec()))?;
    b.put(
        "content".into(),
        None,
        Some(format!(r#"{{"fileType":"notebook","pages":["{PAGE}"]}}"#).into_bytes()),
    )?;
    b.put(format!("{PAGE}/ink"), None, Some(SCENE.to_vec()))?;
    Ok(b)
}
fn put(log: &mut Log, seq: u64, b: Batch) -> R<Package> {
    let p = log.prepare(
        WriteContext::new(&[7; 32], seq, (0, 0), 100 + seq, 0),
        "edit",
        b,
    )?;
    log.receive(&p.save, &p.objects)?;
    Ok(p)
}
#[test]
fn backup_names_and_bodies_must_be_exact() {
    let path = format!("{DOC}/{PAGE}.rm.clean");
    let (key, good) = envelope(&path, SCENE);
    assert_eq!(inspect(&good).unwrap().key, key);
    for offset in [0, 1, 4, 5, 36, 37, 73, 74, good.len() - 1] {
        let mut raw = good.clone();
        raw[offset] ^= 0x80;
        assert!(inspect(&raw).is_none(), "{offset}");
    }
    for suffix in [
        ".rm",
        ".rm.clean.bak",
        ".RM.clean",
        ".rm.bak",
        ".rm.clean/..",
        ".rm.bak-crosshatch\0",
    ] {
        assert!(inspect(&envelope(&format!("{DOC}/{PAGE}{suffix}"), SCENE).1).is_none());
    }
    assert!(inspect(&envelope(&path, &SCENE[..SCENE.len() - 1]).1).is_none());
}

#[test]
fn checkpoint_reopens_only_the_required_authenticated_objects() -> R<()> {
    let mut log = blank();
    let mut b = notebook()?;
    let initial = ink::empty_page(PAGE).unwrap();
    b.entries.get_mut(&format!("{PAGE}/ink")).unwrap().1 = Some(initial.clone());
    let mut keys = Vec::new();
    for (suffix, body) in [(".rm.clean", EARLIER), (".rm.bak-crosshatch", MERGED)] {
        let (key, v) = envelope(&format!("{DOC}/{PAGE}{suffix}"), body);
        b.put(key.clone(), None, Some(v))?;
        keys.push(key);
    }
    let (other, v) = envelope(&format!("{DOC}/{PAGE}.rm.alien"), EARLIER);
    b.put(other.clone(), None, Some(v))?;
    let all = put(&mut log, 1, b)?;
    assert_eq!(log.pending(), [other.clone()]);
    assert!(log.retained.is_empty());
    let mut edit = Batch::default();
    // A later native edit must not fold away the page as it was when
    // the backup first appeared, even on a second checkpoint.
    let ink = format!("{PAGE}/ink");
    edit.put(ink.clone(), Some(initial), Some(SCENE.to_vec()))?;
    put(&mut log, 2, edit)?;
    assert!(log.paths[&ink]
        .values()
        .all(|v| matches!(v.data, Change::Native(_))));
    assert_eq!(log.pending(), [other.clone()]);
    let tag = log.tag();
    let hash = log.state_hash()?;
    let (snapshot, refs) = log.checkpoint(&[2; 32], 0)?;
    let mut resumed = blank();
    resumed.resume(&snapshot.id, &refs)?;
    assert!(keys.iter().all(|k| resumed.pending().contains(k)));
    assert!(!resumed.needs_originals()?);
    assert_eq!(resumed.tag(), tag);
    assert_eq!(resumed.state_hash()?, hash);
    assert_eq!(resumed.backup_chunks().len(), 2);
    for count in [2, 1] {
        assert_eq!(resumed.backup_chunks().len(), count);
        let c = resumed.backup_chunks()[0];
        let input: Objects = c
            .ids
            .iter()
            .map(|id| (id.clone(), all.objects[id].clone()))
            .collect();
        let mut corrupt = input.clone();
        corrupt.values_mut().next().unwrap()[0] ^= 1;
        assert!(resumed.check_backup(&corrupt).is_err());
        assert!(resumed.check_backup(&Objects::new()).is_err());
        assert_eq!(resumed.backup_chunks().len(), count);
        resumed.check_backup(&input)?;
    }
    assert_eq!(resumed.pending(), [other.clone()]);
    assert!(resumed.backup_chunks().is_empty());
    assert!(resumed.retained.is_empty());
    assert_eq!(resumed.tag(), tag);
    assert_eq!(resumed.state_hash()?, hash);
    let (next, objects) = resumed.checkpoint(&[2; 32], 0)?;
    let mut again = blank();
    again.resume(&next.id, &objects)?;
    for _ in 0..2 {
        again.check_backup(&all.objects)?
    }
    assert_eq!(again.pending(), [other]);
    assert_eq!(again.state_hash()?, hash);
    Ok(())
}

#[test]
fn repeated_backups_and_out_of_order_arrival_require_the_complete_owner() -> R<()> {
    let mut log = blank();
    let (key, good) = envelope(&format!("{DOC}/{PAGE}.rm.clean"), EARLIER);
    let mut base = notebook()?;
    base.put("api/same".into(), None, Some(good.clone()))?;
    let initial = put(&mut log, 1, base)?;
    let mut b = Batch::default();
    b.put(key.clone(), None, Some(good.clone()))?;
    let second = put(&mut log, 2, b)?;
    assert!(!log.pending().contains(&key));
    let mut other = blank();
    // This save reused an already uploaded attachment. A new peer
    // receives it from the object store before it sees the earlier save.
    assert!(!second
        .save
        .objects
        .iter()
        .all(|id| second.objects.contains_key(id)));
    let complete = initial
        .objects
        .iter()
        .chain(&second.objects)
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    other.receive(&second.save, &complete)?;
    assert!(!other.local_backups().contains_key(&key));
    other.receive(&initial.save, &initial.objects)?;
    assert!(!other.pending().contains(&key));
    assert_eq!(other.state_hash()?, log.state_hash()?);
    let mut b = Batch::default();
    b.put(format!("{PAGE}/ink"), Some(SCENE.to_vec()), None)?;
    put(&mut log, 3, b)?;
    assert!(log.pending().contains(&key));
    let mut b = Batch::default();
    b.put(format!("{PAGE}/ink"), None, Some(SCENE.to_vec()))?;
    put(&mut log, 4, b)?;
    assert!(log.pending().contains(&key));
    Ok(())
}

#[test]
fn sharing_an_object_does_not_give_another_name_the_backup_proof() -> R<()> {
    let mut log = blank();
    let (key, good) = envelope(&format!("{DOC}/{PAGE}.rm.clean"), EARLIER);
    let (wrong, _) = envelope(&format!("{DOC}/{PAGE}.rm.bak-crosshatch"), EARLIER);
    let mut base = notebook()?;
    for name in ["api/alias", &key, &wrong] {
        base.put(name.to_owned(), None, Some(good.clone()))?;
    }
    let packet = put(&mut log, 1, base)?;
    assert_eq!(packet.objects.len(), 1);
    assert_eq!(
        log.local_backups().get(&key).map(String::as_str),
        Some(PAGE)
    );
    assert!(!log.local_backups().contains_key(&wrong));
    assert!(log.pending().contains(&wrong));
    Ok(())
}
