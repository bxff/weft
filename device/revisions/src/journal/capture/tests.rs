use super::*;
use tempfile::tempdir;

#[test]
fn held_photo_needs_verified_replay_to_be_pinned() -> io::Result<()> {
    let dir = tempdir()?;
    let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
    let mut j = open()?;
    let writer = "02020202020202020202020202020202";
    let page = "00000000-0000-4000-8000-000000000001";
    let ink = format!("{page}/ink");
    let key = format!("{page}/photo.jpg");
    let original = crate::ink::empty_page(page).unwrap();
    let mut change = Batch::default();
    change
        .put(ink.clone(), None, Some(original.clone()))
        .unwrap();
    let first = j.publish("edit", change)?;
    j.attach(writer, Provenance::Editor, Some(&first))?;
    let mut change = Batch::default();
    change.put(ink.clone(), Some(original), None).unwrap();
    j.publish("edit", change)?;
    let mut change = Batch::default();
    let replacement = crate::ink::empty_page("00000000-0000-4000-8000-000000000002").unwrap();
    change.put(ink.clone(), None, Some(replacement)).unwrap();
    let mut bytes = vec![32; storage::CHUNK + 11];
    change.put(key.clone(), None, Some(bytes.clone())).unwrap();
    let latest = j.publish("edit", change)?;
    assert!(j.stale_keys(writer).contains(&ink));
    let objects = j.log.read_objects(&latest, &key).unwrap();
    let path = |id: &str| dir.path().join(format!("object-{id}"));
    let replay = path(objects.last().unwrap());
    let sealed = fs::read(&replay)?;
    fs::write(&replay, b"corrupt replay tail")?;
    let capture = |j: &mut Journal, bytes: &[u8]| {
        j.capture(writer, [Ok((key.clone(), bytes.to_vec()))], || Ok(()))
    };
    capture(&mut j, &bytes)?;
    assert!(j.stale_keys(writer).contains(&key));
    let Value::Exact(ids) = &j.state.copies[writer].view.files[&key] else {
        panic!("failed replay must retain the physical input")
    };
    let physical = path(ids.last().unwrap());
    assert!(j.verify_entry(&j.head(writer).unwrap(), &key, &bytes)?);
    fs::write(&replay, &sealed)?;
    drop(j);

    let mut j = open()?;
    let prior = fs::read(&physical)?;
    fs::write(&physical, b"corrupt exact tail")?;
    bytes[0] ^= 1;
    assert!(capture(&mut j, &bytes).is_err());
    fs::write(&physical, prior)?;
    capture(&mut j, &bytes)?;
    assert!(j.stale_keys(writer).contains(&key));
    bytes[0] ^= 1;
    capture(&mut j, &bytes)?;
    assert!(!j.stale_keys(writer).contains(&key));
    assert!(matches!(
        j.state.copies[writer].view.files[&key],
        Value::Pinned(_)
    ));
    drop(j);

    let mut j = open()?;
    assert!(j.verify_entry(&j.head(writer).unwrap(), &key, &bytes)?);
    fs::write(&replay, b"corrupt pinned tail")?;
    bytes[0] ^= 1;
    assert!(capture(&mut j, &bytes).is_err());
    fs::write(&replay, sealed)?;
    assert_eq!(j.ids().len(), 3);
    Ok(())
}

#[test]
fn observation_reads_each_signed_piece_once_per_selection() -> io::Result<()> {
    let dir = tempdir()?;
    let mut j = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let scope = j.log.scope();
    let writer = "02020202020202020202020202020202";
    let key = "00000000-0000-4000-8000-000000000001/image.png";
    let mut data = vec![23; storage::CHUNK + 7];
    let input = |bytes: &[u8]| [Ok((key.to_owned(), bytes.to_vec()))];
    j.capture(&scope, input(&data), || Ok(()))?;
    let root = j.initial().unwrap().to_owned();
    let (_, encrypted) = j.package(&root)?;
    assert_eq!(encrypted.len(), 2);
    let size = encrypted.values().map(Vec::len).sum::<usize>();
    let observe = |j: &mut Journal, who: &str, bytes: &[u8], passes: usize| -> io::Result<()> {
        storage::FETCHES.set((0, 0));
        j.capture(who, input(bytes), || Ok(()))?;
        assert_eq!(storage::FETCHES.get(), (passes * 2, passes * size));
        Ok(())
    };
    observe(&mut j, &scope, &data, 1)?;
    data[0] += 1;
    observe(&mut j, &scope, &data, 1)?;
    let pin = j.latest_save(key).unwrap();
    j.attach(writer, Provenance::Stock, Some(&pin))?;
    observe(&mut j, writer, &data, 1)?;
    // A paired change needs both its prior observation and the new replay.
    data[0] += 1;
    observe(&mut j, writer, &data, 2)?;
    *data.last_mut().unwrap() += 1;
    observe(&mut j, writer, &data, 2)?;
    observe(&mut j, writer, &data, 1)?;
    Ok(())
}

#[test]
fn replacements_preserve_batch_limits_and_exclude_merge_inputs() {
    let mut batch = Batch::default();
    for key in [
        "content",
        "directory",
        "metadata",
        "page/ink",
        "page/overlay",
    ] {
        assert!(batch.put_replacement(key.into(), 8, vec![1]).is_err());
    }
    assert!(batch
        .put_replacement("pdf".into(), (128 << 20) + 1, vec![1])
        .is_err());
    assert!(batch.is_empty());
    batch
        .put_replacement("pdf".into(), 128 << 20, vec![1])
        .unwrap();
}

#[test]
fn retained_predecessor_includes_a_matching_prefix_and_partial_tail() -> io::Result<()> {
    let dir = tempdir()?;
    let mut j = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let mut bytes = vec![b'x'; storage::CHUNK + 267];
    bytes[storage::CHUNK] = b'y';
    let key = "metadata";
    let scope = j.log.scope();
    // Malformed metadata can still have a complete, chunked prior value.
    j.capture(&scope, [Ok((key.into(), bytes.clone()))], || Ok(()))?;
    let pin = j.initial().unwrap();
    for offset in [0, storage::CHUNK - 128, bytes.len() - 1] {
        let mut after = bytes.clone();
        after[offset] ^= 1;
        assert!(
            matches!(j.compare_prior(pin, key, &after, true)?, Prior::Bytes(old) if old == bytes)
        );
    }
    let mut longer = bytes.clone();
    longer.push(0);
    for after in [&longer[..], &bytes[..bytes.len() - 1], &[]] {
        assert!(
            matches!(j.compare_prior(pin, key, after, true)?, Prior::Bytes(old) if old == bytes)
        );
    }
    Ok(())
}

#[test]
fn retained_private_predecessor_bounds_capacity_after_a_late_mismatch() -> io::Result<()> {
    let dir = tempdir()?;
    let mut j = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let writer = "02020202020202020202020202020202";
    let key = "00000000-0000-4000-8000-000000000001/ink";
    j.capture(&j.log.scope(), [Ok(("files".into(), vec![1]))], || Ok(()))?;
    j.attach(writer, Provenance::Editor, None)?;
    let pin = j.head(writer).unwrap();
    let piece = PHYSICAL_PIECE;
    let mut bytes = vec![42; 7 * piece + 17];
    let chunks = j.physical_chunks(key, &bytes)?;
    let small = j.physical_chunks(key, &bytes[..37])?;
    // A difference in piece seven must leave room for the partial eighth
    // piece. A tiny private file should reserve only its actual length.
    for (value, len, offset, limit) in [
        (
            Value::Exact(chunks.clone()),
            bytes.len(),
            6 * piece,
            8 * piece,
        ),
        (
            Value::Legacy(chunks, vec![]),
            bytes.len(),
            6 * piece,
            8 * piece,
        ),
        (Value::Exact(small), 37, 0, 37),
    ] {
        j.state
            .copies
            .get_mut(writer)
            .unwrap()
            .view
            .files
            .insert(key.into(), value);
        bytes[offset] ^= 1;
        let Prior::Bytes(old) = j.compare_prior(&pin, key, &bytes[..len], true)? else {
            panic!("missing private predecessor");
        };
        bytes[offset] ^= 1;
        assert!(old == bytes[..len]);
        assert!(
            old.capacity() <= limit,
            "reserved {} bytes, expected at most {limit}",
            old.capacity()
        );
    }
    Ok(())
}
