use super::*;

#[test]
fn sparse_style_commands_do_not_prove_the_older_letter_order() {
    // 0.3.21 saved exactly the same 235 bytes when adding [open,A,close]
    // and [A,open,close] to a page that already contained A.
    let letter = include_bytes!("../../../../../../fixtures/format-origin-letter.rm");
    let plain = include_bytes!("../../../../../../fixtures/format-origin-chronological.rm");
    let sparse: NativeChange = postcard::from_bytes(include_bytes!(
        "../../../../../../fixtures/format-origin-sparse-v21.postcard"
    ))
    .unwrap();
    let initial = native_changes(None, letter).unwrap();
    let observed = native_changes(Some(letter), plain).unwrap();
    let old = native_apply(None, &[initial.clone(), sparse.clone()]).unwrap();
    // Hash of the previous release's reduced checkpoint.
    assert_eq!(
        hex::encode(Sha256::digest(postcard::to_allocvec(&old).unwrap())),
        "f591c69b81065627e2cf4c7004a33294f90002a38ca6e513a4926fd0f4c777be"
    );
    assert!(old.needs_original_replay());
    assert!(old.physical_order().is_none());
    assert_eq!(old.delivery_bytes().as_ref(), old.page());
    let current = native_apply(None, &[initial, observed.clone()]).unwrap();
    assert_ne!(sparse, observed);
    assert_eq!(current.normalized_hash(), old.normalized_hash());
    assert_eq!(current.page(), old.page());
    assert!(current.physical_order().is_some());
    assert!(!current.needs_original_replay());
    let restored = postcard::from_bytes(&postcard::to_allocvec(&current).unwrap()).unwrap();
    assert_eq!(current, restored);
    assert_eq!(native_apply(Some(&restored), &[]), Some(current));
}

// Frozen independent ARM64 results. Paper Pro 3.29.1.0, executable SHA-256
// 35e940d8acb3de0dfaf61f1a421d450e61dbaa915f885c818a2a3cc5c94c8ecd.
// Synthetic records, native UUID lookup, real comparator (0xe0f660) and
// chooser (0xcf05f0 and 0xcf08d0). Logging disabled and memcmp supplied.
#[test]
fn archived_comparator_and_migration_decisions() {
    let slots = [1, 127, 128, 255, 256, 16384, 65535];
    let mut ids = [[0; 16]; 7];
    ids[0][0] = 4;
    ids[1][..4].copy_from_slice(&[3, 0, 0, 7]);
    ids[2][..4].copy_from_slice(&[3, 0, 0, 5]);
    ids[3][0] = 0x81;
    ids[4][15] = 7;
    ids[5][15] = 1;
    ids[6] = [255; 16];
    let table: Table = slots.into_iter().zip(ids).collect();
    let mut moves = Sha256::new();
    let mut choices = Sha256::new();
    let clocks = [0, 1, 2, 127, 128, 900, 1000, LIMIT - 1];
    let conversions = [0, 1, 2, 128, LIMIT - 1];
    for a in slots {
        for b in slots {
            for x in clocks {
                for y in clocks {
                    moves.update([u8::from(prefer((b, y), (a, x), &table))]);
                }
            }
            for x in conversions {
                for y in conversions {
                    for flags in 0..16 {
                        let left = Migration {
                            id: (table[&a], x),
                            device: flags & 1 != 0,
                            legacy: flags & 4 != 0,
                        };
                        let right = Migration {
                            id: (table[&b], y),
                            device: flags & 2 != 0,
                            legacy: flags & 8 != 0,
                        };
                        let incoming = right.rank() > left.rank();
                        let mask: u32 = match left.combine(right) {
                            Include::All => 0x101,
                            Include::Text if incoming => 0x0100_0101,
                            Include::Text => 1,
                            Include::None if incoming => 0x0101_0101,
                            Include::None => 0,
                        };
                        choices.update(mask.to_le_bytes());
                    }
                }
            }
        }
    }
    assert_eq!(
        hex::encode(moves.finalize()),
        "ebadc35d05dc0bf2992c72c78da82b5974f024c095d6f161460e7e0b7a911fd6"
    );
    assert_eq!(
        hex::encode(choices.finalize()),
        "516093304b1286a8eb0addf53c9be3cb7140d499a1eaad5e5f59536a2a46760e"
    );
}

// The signed page stays byte-exact until the reader saves it. After
// the first native save the opening style is a one-clock deletion.
#[test]
fn archived_format_origins() {
    let raw = include_bytes!("../../../../../../fixtures/format-origin.rm");
    let reopened = include_bytes!("../../../../../../fixtures/format-origin-reopened.rm");
    fn rows(bytes: &[u8]) -> &[u8] {
        let mut rest = bytes.strip_prefix(HEADER).unwrap();
        loop {
            let frame = read_block(&mut rest).unwrap();
            if frame.header[3] == 7 {
                let mut root = frame.payload.strip_prefix(&[0x1f, 0, 0]).unwrap();
                let mut paragraph = sub(&mut root, 0x2c).unwrap();
                return sub(&mut paragraph, 0x1c).unwrap();
            }
        }
    }
    let original = native_changes(None, raw).unwrap();
    let cp = native_apply(None, std::slice::from_ref(&original)).expect("replay full page");
    assert_eq!(original.original().unwrap(), raw);
    assert_eq!(rows(cp.page()), rows(raw));
    assert!(cp.max_clock() >= 301);
    assert_eq!(cp, native_apply(Some(&cp), &[]).unwrap());
    assert_eq!(cp, native_apply(Some(&cp), &[original]).unwrap());
    let save = native_changes(Some(raw), reopened).unwrap();
    let next = native_apply(Some(&cp), &[save]).expect("follow native writer");
    assert_eq!(rows(next.page()), rows(reopened));
    assert!(next.max_clock() >= 301);
    assert_eq!(next, native_apply(Some(&next), &[]).unwrap());
    for (left, right) in [(&cp, &next), (&next, &cp)] {
        let after = native_merge(left, right).unwrap();
        assert_eq!(after, next);
    }
}

#[test]
fn a_checkpoint_cannot_invent_a_formatting_witness() {
    let raw = include_bytes!("../../../../../../fixtures/format-origin.rm");
    let saved = include_bytes!("../../../../../../fixtures/format-origin-reopened.rm");
    let first = native_changes(None, raw).unwrap();
    let rewrite = native_changes(Some(raw), saved).unwrap();
    let cp = native_apply(None, &[first, rewrite]).unwrap();
    assert!(!cp.needs_original_replay());
    let CheckpointRules::Formatting(_, rows) = &cp.rules else {
        panic!("missing omitted row");
    };
    assert_eq!(rows.len(), 1);
    let marker = rows[0].to_vec();
    assert_eq!(&marker[..8], &[0x2f, 2, 0xad, 2, 0x3f, 1, 0xad, 2]);
    for (index, value) in [
        (1, 0),                // no real writer
        (1, 1),                // no adjacent deletion in this column
        (5, 2),                // a direct reference to itself
        (6, 0xac),             // an earlier clock
        (6, 0xae),             // a clock beyond the authenticated high-water mark
        (marker.len() - 4, 1), // an opening command
    ] {
        let mut altered = cp.clone();
        let CheckpointRules::Formatting(_, rows) = &mut altered.rules else {
            unreachable!()
        };
        rows[0][index] = value;
        assert!(altered.needs_original_replay(), "marker byte {index}");
        assert!(native_apply(Some(&altered), &[]).is_none());
    }
    for bytes in [Vec::new(), marker[..marker.len() - 1].to_vec(), vec![0; 65]] {
        let mut altered = cp.clone();
        let CheckpointRules::Formatting(_, rows) = &mut altered.rules else {
            unreachable!()
        };
        rows[0] = bytes.into();
        assert!(altered.needs_original_replay());
    }
}

#[cfg(unix)]
#[test]
fn reproduce_prior_installed_formatting_bytes() {
    let mut raw = include_bytes!("../../../../../../fixtures/format-origin.rm").to_vec();
    raw[0x17e..0x184].copy_from_slice(&[0, 0, 0x4f, 1, 0xad, 2]);
    let saved = include_bytes!("../../../../../../fixtures/format-origin-reopened.rm");
    let first = native_apply(None, &[native_changes(None, &raw).unwrap()]).unwrap();
    assert!(first.prior_projection().is_none());
    let page = native_apply(Some(&first), &[native_changes(Some(&raw), saved).unwrap()]).unwrap();
    let old: NativeCheckpoint = postcard::from_bytes(include_bytes!(
        "../../../../../../fixtures/format-origin-v1.postcard"
    ))
    .unwrap();
    assert_ne!(page.page(), old.page());
    let prior = page.prior_projection().expect("previous physical spelling");
    assert_eq!(prior.as_slice(), old.page());
    assert_eq!(
        hex::encode(Sha256::digest(&prior)),
        "7a5cd9bbd98c43ed1ca91a55a76240de5a61497f48864c716fb979142af086c2"
    );
    assert!(old.prior_projection().is_none());
    let mut bad = page.clone();
    let CheckpointRules::Formatting(_, rows) = &mut bad.rules else {
        panic!("missing row")
    };
    rows[0][1] = 0;
    assert!(bad.prior_projection().is_none());
}
