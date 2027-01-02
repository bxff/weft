use super::*;
use crate::ink::native::tests::stroke;
use crate::log::{Batch, Log, Package, WriteContext};

#[test]
fn only_distinct_erase_reports_consume_the_split_budget() {
    const WIDTH: u32 = 257;
    let mut compact = blank(&[[1; 16]]);
    Item {
        header: [0, 0, 2, 5],
        parent: (0, 11),
        links: Links {
            id: (1, 14),
            left: END,
            right: END,
            deleted: WIDTH,
        },
        value: Value::Empty,
    }
    .write(&mut compact);
    let end = 14 + u64::from(WIDTH);
    let mut separate = blank(&[[1; 16]]);
    for n in 14..end {
        let left = if n == 14 { END } else { (1, n - 1) };
        stroke(&mut separate, (1, n), left, 1, true);
    }
    let one = native_changes(None, &compact.data).unwrap();
    let many = native_changes(None, &separate.data).unwrap();
    let expected = apply_borrowed(None, &[&many]).unwrap();
    // One part is paid for by the original record. Every other boundary
    // costs one split, independent of how many times the packet arrives.
    let limit = MAX_RECORDS / (WIDTH as usize - 1);
    let mut repeated = vec![&one; limit + 1];
    repeated.push(&many);
    for _ in 0..2 {
        assert_eq!(apply_borrowed(None, &repeated).as_ref(), Some(&expected));
        repeated.reverse();
    }
    // Each of these observations also contains a different, unrelated pen.
    // They share the same compact erase, but all their splits must count.
    let distinct = (0..=limit)
        .map(|i| {
            let mut w = Writer {
                data: compact.data.clone(),
                ..Default::default()
            };
            stroke(&mut w, (1, end + i as u64), END, 1, false);
            native_changes(None, &w.data).unwrap()
        })
        .collect::<Vec<_>>();
    let mut inputs = vec![&many];
    inputs.extend(distinct.iter().take(limit));
    assert!(apply_borrowed(None, &inputs).is_some());
    inputs.push(&distinct[limit]);
    assert!(apply_borrowed(None, &inputs).is_none());
}

fn drawing(color: u8) -> (Vec<u8>, Vec<u8>) {
    let mut w = blank(&[[1; 16], [2; 16]]);
    // The old tombstone also gives the checkpoint an erase witness.
    stroke(&mut w, (1, 14), END, 1, true);
    stroke(&mut w, (1, 15), (1, 14), 1, false);
    let before = w.data.clone();
    stroke(&mut w, (2, 16), (1, 15), color, false);
    (before, w.data)
}

#[test]
fn matching_length_and_clock_cannot_hide_a_conflict_or_bad_witness() {
    let (before, drawn) = drawing(2);
    let seed = native_changes(None, &before).unwrap();
    let a = native_changes(Some(&before), &drawn).unwrap();
    let b = native_changes(Some(&before), &drawing(3).1).unwrap();
    assert_eq!(a.records.bytes.len(), b.records.bytes.len());
    assert_eq!(a.records.evidence.clock, b.records.evidence.clock);
    assert_ne!(a.records.bytes, b.records.bytes);
    let mut bad = a.clone();
    bad.records.evidence.generated.push(([2; 16], 16));
    for invalid in [&b, &bad] {
        for edits in [[&seed, &a, invalid, &a], [&seed, invalid, &a, invalid]] {
            assert!(apply_borrowed(None, &edits).is_none());
        }
    }
    let valid = apply_borrowed(None, &[&seed, &a]).unwrap();
    let mut forged = valid.clone();
    let CheckpointRules::Moves(moves) = &mut forged.rules else {
        panic!("missing erase witness");
    };
    moves[0].hidden.push(0xff);
    assert_eq!(valid.page(), forged.page());
    assert!(native_merge(&valid, &forged).is_none());
    assert!(native_merge(&forged, &valid).is_none());
}

const INK: &str = "11111111-1111-4111-8111-111111111111/ink";

fn report(
    source: &Log,
    actor: u8,
    before: Option<&[u8]>,
    page: &[u8],
) -> Result<Package, &'static str> {
    let mut batch = Batch::default();
    batch.put(INK.into(), before.map(<[u8]>::to_vec), Some(page.to_vec()))?;
    if actor == 1 {
        // Paired pages retain their signed history for reads at earlier pins.
        batch.put(
            INK.replace("/ink", "/overlay"),
            None,
            Some(br#"{"shapes":[]}"#.to_vec()),
        )?;
    }
    let key = [actor; 32];
    let ctx = WriteContext::new(&key, 1, source.clock(), u64::from(actor), 0);
    source.prepare(ctx, "edit", batch)
}

#[test]
fn independent_signed_reports_replay_once_across_restarts_and_erase() -> Result<(), &'static str> {
    let vault = crate::Vault::new(&[1; 16], &[2; 32])?;
    let fresh = || Log::new(vault.clone());
    let read = |book: &Log, pin: &str| book.read(pin, INK, |_| Err("unexpected object"));
    let (original, drawn) = drawing(2);
    let mut live = fresh();
    let seed = report(&live, 1, None, &original)?;
    let same_seed = report(&live, 2, None, &original)?;
    assert_ne!(seed.save.commitment, same_seed.save.commitment);
    assert!(live.receive(&seed.save, &seed.objects)?);
    let a = report(&live, 3, Some(&original), &drawn)?;
    let b = report(&live, 4, Some(&original), &drawn)?;
    assert_ne!(a.save.commitment, b.save.commitment);
    assert!(live.receive(&a.save, &a.objects)?);
    let initial_hash = live.state_hash()?;
    let (index, objects) = live.checkpoint(&[9; 32], 0)?;
    let mut resumed = fresh();
    resumed.resume(&index.id, &objects)?;
    for book in [&mut live, &mut resumed] {
        for packet in [&b, &same_seed] {
            assert!(book.receive(&packet.save, &packet.objects)?);
            assert!(!book.receive(&packet.save, &packet.objects)?);
            assert_eq!(book.state_hash()?, initial_hash);
            assert_eq!(read(book, "")?.as_deref(), Some(drawn.as_slice()));
        }
        assert_eq!(book.versions().len(), 4);
    }
    let mut gone = drawn.clone();
    retire_lines(&mut gone, HashSet::from([([2; 16], 16)])).unwrap();
    let erase = report(&live, 5, Some(&drawn), &gone)?;
    let mut reverse = fresh();
    for packet in [&erase, &b, &same_seed, &a, &seed] {
        assert!(reverse.receive(&packet.save, &packet.objects)?);
    }
    for peer in [&mut live, &mut resumed] {
        assert!(peer.receive(&erase.save, &erase.objects)?);
    }
    let (index, objects) = live.checkpoint(&[9; 32], 0)?;
    let mut reopened = fresh();
    reopened.resume(&index.id, &objects)?;
    let hash = live.state_hash()?;
    for peer in [&mut live, &mut resumed, &mut reverse, &mut reopened] {
        for packet in [&seed, &a, &b, &same_seed, &erase] {
            assert!(!peer.receive(&packet.save, &packet.objects)?);
        }
        assert!(peer.pending().is_empty());
        assert_eq!(peer.versions().len(), 5);
        assert_eq!(peer.state_hash()?, hash);
        assert_eq!(read(peer, "")?.as_deref(), Some(gone.as_slice()));
        for packet in [&a, &b] {
            let pinned = read(peer, &packet.save.commitment)?;
            assert_eq!(pinned.as_deref(), Some(drawn.as_slice()));
        }
    }
    Ok(())
}
