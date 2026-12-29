//! The native writer splits AB, deletes the opener and omits the closer.
//! A later edit can still supply the closer's missing origin or refer to
//! the closer itself. A checkpoint must not change either result.
use super::*;
use crate::log::{Batch, Log, Package, WriteContext};
use crate::Vault;

const ORIGINAL: &[u8] = include_bytes!("../../../../../../../fixtures/format-origin.rm");
const REWRITTEN: &[u8] = include_bytes!("../../../../../../../fixtures/format-origin-reopened.rm");
const INK: &str = "11111111-1111-1111-1111-111111111111/ink";
const OVERLAY: &str = "11111111-1111-1111-1111-111111111111/overlay";

// Edit raw records of the independent tablet save. Do not generate this
// input by replaying the original through the implementation under test.
fn edit_rows(edit: impl Fn(&mut Writer, &[u8])) -> Vec<u8> {
    let mut rest = REWRITTEN.strip_prefix(HEADER).unwrap();
    let mut out = Writer {
        data: HEADER.to_vec(),
        ..Default::default()
    };
    while !rest.is_empty() {
        let frame = crate::codec::read_frame(&mut rest).unwrap();
        assert!(frame.extension.is_empty());
        out.frame(&frame.header, |w| {
            if frame.header[3] != 7 {
                return w.data.extend(frame.payload);
            }
            let mut layout = frame.payload.strip_prefix(&[0x1f, 0, 0]).unwrap();
            let mut body = sub(&mut layout, 0x2c).unwrap();
            let mut list = sub(&mut body, 0x1c).unwrap();
            let mut rows = sub(&mut list, 0x1c).unwrap();
            assert!(list.is_empty());
            assert_eq!(var(&mut rows), Some(3));
            w.key(0x1f, END);
            w.sub(0x2c, |w| {
                w.sub(0x1c, |w| w.sub(0x1c, |w| edit(w, rows)));
                w.data.extend(body);
            });
            w.data.extend(layout);
        });
    }
    out.data
}

fn letter(id: Key, left: Key) -> Vec<u8> {
    edit_rows(|w, rows| {
        w.var(4);
        w.data.extend(rows);
        w.sub(0x0c, |w| {
            Links {
                id,
                left,
                right: END,
                deleted: 0,
            }
            .write(w);
            w.sub(0x6c, |w| w.data.extend([1, 1, b'X']));
        });
    })
}

fn erase(letters: &[u8]) -> Vec<u8> {
    edit_rows(|w, mut rows| {
        w.var(3);
        for ch in [b'A', 0, b'B'] {
            let row = sub(&mut rows, 0x0c).unwrap();
            w.sub(0x0c, |w| {
                if letters.contains(&ch) {
                    // Keep all three links, replacing only the deletion
                    // count and the literal payload.
                    let links = row
                        .strip_suffix(&[0x54, 0, 0, 0, 0, 0x6c, 3, 0, 0, 0, 1, 1, ch])
                        .unwrap();
                    w.data.extend(links);
                    w.data.extend([0x54, 1, 0, 0, 0]);
                } else {
                    w.data.extend(row);
                }
            });
        }
        assert!(rows.is_empty());
    })
}

fn receive(peer: &mut Log, edit: &Package) -> bool {
    peer.receive(&edit.save, &edit.objects).unwrap()
}

fn file(peer: &Log, key: &str) -> Option<Vec<u8>> {
    peer.read("", key, |_| Err("unexpected external object"))
        .unwrap()
}

fn rows(bytes: &[u8]) -> Vec<&[u8]> {
    let mut rest = bytes.strip_prefix(HEADER).unwrap();
    loop {
        let frame = crate::codec::read_frame(&mut rest).unwrap();
        if frame.header[3] == 7 {
            let mut root = frame.payload.strip_prefix(&[0x1f, 0, 0]).unwrap();
            let mut body = sub(&mut root, 0x2c).unwrap();
            let mut list = sub(&mut body, 0x1c).unwrap();
            let mut raw = sub(&mut list, 0x1c).unwrap();
            let rows = (0..var(&mut raw).unwrap())
                .map(|_| sub(&mut raw, 0x0c).unwrap())
                .collect();
            assert!(raw.is_empty());
            return rows;
        }
    }
}

fn same(live: &Log, peer: &Log) {
    assert!(peer.pending().is_empty());
    assert_eq!(live.tag(), peer.tag());
    assert_eq!(live.versions(), peer.versions());
    assert_eq!(file(live, OVERLAY), file(peer, OVERLAY));
    let a = file(live, INK).unwrap();
    let b = file(peer, INK).unwrap();
    assert_eq!(
        a.len(),
        b.len(),
        "page length after {} saves",
        live.versions().len()
    );
    assert_eq!(a, b);
    assert_eq!(live.state_hash().unwrap(), peer.state_hash().unwrap());
}

fn replay(original: &[u8], id: Key, left: Key, overlay: bool) {
    let late = letter(id, left);
    // Compare complete wire rows, including the exact tombstone and
    // formatting. An unrelated X must not resurrect the ignored marker.
    let mut expected = rows(&late);
    let closer = rows(original)[2];
    if id == (1, 301) && original == ORIGINAL {
        expected.push(closer);
    } else if left == (2, 301) || id == (1, 301) {
        expected.insert(3, closer);
    }
    signed_replay(original, &late, &expected, overlay, false);
}

fn signed_replay(
    original: &[u8],
    late: &[u8],
    expected: &[&[u8]],
    overlay: bool,
    independent: bool,
) {
    let shape = serde_json::json!({"shapes":[{
        "shapeId":"shape:label", "kind":"text", "props":{"text":"note"},
        "x":0, "y":1, "rotation":0, "coordinateSpace":"page", "rendered":[],
        "state":"live", "version":{"actor":"web","ts":1},
        "renderRevision":"r1", "browserIndex":"a1"
    }]});
    let vault = Vault::new(&[61; 16], &[62; 32]).unwrap();
    let new_log = || Log::new(vault.clone());
    let mut live = new_log();
    let offline = new_log();
    let mut peers = Vec::new();
    let mut edits = Vec::new();
    for (writer, prior, page) in [
        (1, None, original),
        (2, (!independent).then_some(original), REWRITTEN),
        (3, Some(REWRITTEN), late),
        // A separate signed report from an offline writer. A duplicate
        // commitment alone would only test the log's deduplication.
        (4, None, original),
    ] {
        let mut batch = Batch::default();
        batch
            .put(INK.into(), prior.map(<[u8]>::to_vec), Some(page.to_vec()))
            .unwrap();
        if overlay && writer == 1 {
            batch
                .put(OVERLAY.into(), None, Some(shape.to_string().into_bytes()))
                .unwrap();
        }
        let seed = [writer; 32];
        let context = WriteContext::new(&seed, 1, (0, 0), u64::from(writer), 0);
        let source = if prior.is_none() { &offline } else { &live };
        let edit = source.prepare(context, "edit", batch).unwrap();
        let before_retry = (writer == 4).then(|| live.state_hash().unwrap());
        assert!(receive(&mut live, &edit));
        if let Some(hash) = before_retry {
            assert_eq!(live.state_hash().unwrap(), hash);
        }
        let bytes = file(&live, INK).unwrap();
        match writer {
            1 => assert_eq!(bytes, original),
            2 => {
                assert_eq!(bytes.len(), REWRITTEN.len());
                assert_eq!(rows(&bytes), rows(REWRITTEN));
            }
            _ => assert_eq!(rows(&bytes), expected),
        }
        assert!(live.pending().is_empty());
        #[cfg(all(unix, feature = "relay"))]
        if writer >= 2 {
            assert!(
                live.revised_projection(),
                "missed older prefix after {writer} saves"
            );
        }
        assert_eq!(live.versions().len(), usize::from(writer));
        assert!(live.contains(&edit.save.commitment));
        if overlay {
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&file(&live, OVERLAY).unwrap())
                    .unwrap(),
                shape
            );
        }
        for peer in &mut peers {
            assert!(receive(peer, &edit));
            same(&live, peer);
        }
        let (checkpoint, objects) = live.checkpoint(&[9; 32], 0).unwrap();
        let mut resumed = new_log();
        resumed.resume(&checkpoint.id, &objects).unwrap();
        same(&live, &resumed);
        peers.push(resumed);
        edits.push(edit);
        let mut reversed = new_log();
        for edit in edits.iter().rev() {
            receive(&mut reversed, edit);
        }
        same(&live, &reversed);
        for peer in peers.iter_mut().chain([&mut reversed]) {
            for edit in &edits {
                assert!(!receive(peer, edit));
            }
            same(&live, peer);
        }
    }
}

#[test]
fn late_origin_after_native_rewrite() {
    replay(ORIGINAL, (1, 301), (1, 15), false);
}

#[test]
fn same_writer_future_origin_survives_the_rewrite_and_a_late_letter() {
    let mut raw = ORIGINAL.to_vec();
    assert_eq!(&raw[0x17e..0x181], &[1, 0xad, 2]);
    raw[0x17e..0x181].copy_from_slice(&[2, 0xae, 2]);
    replay(&raw, (1, 302), (1, 15), false);
    replay(&raw, (1, 302), (2, 301), true);
    let late = letter((2, 302), (1, 15));
    let mut expected = rows(&late);
    expected.push(rows(&raw)[2]);
    signed_replay(&raw, &late, &expected, false, false);
}

#[test]
fn late_reference_to_omitted_closer() {
    replay(ORIGINAL, (1, 302), (2, 301), false);
}

#[test]
fn unrelated_letter_after_native_rewrite() {
    replay(ORIGINAL, (1, 302), (1, 15), false);
}

#[test]
fn erasing_a_split_literal_cannot_restore_the_ignored_closer() {
    for letters in [b"A".as_slice(), b"B", b"AB"] {
        let late = erase(letters);
        assert_eq!(late.len(), REWRITTEN.len() - 8 * letters.len());
        // An independent complete observation also carries snapshot order.
        // Check both routes against the exact tombstones and surviving ink.
        for independent in [false, true] {
            signed_replay(ORIGINAL, &late, &rows(&late), false, independent);
        }
    }
}

// A stored snapshot can have several live ranges whose closing commands
// point to later clocks. Both targets are present in that same snapshot.
#[test]
fn multiple_visible_format_ranges_survive_signed_restart() {
    let vault = Vault::new(&[61; 16], &[62; 32]).unwrap();
    let new_log = || Log::new(vault.clone());
    for count in [1, 2] {
        let saved = edit_rows(|w, prior| {
            w.var(3 + 4 * count);
            w.data.extend(prior);
            for i in 0..count {
                let open = (1, 304 + 2 * i);
                let target = (2, 322 + 2 * i);
                let (inside, after) = [("A", "X"), ("B", "Y")][i as usize];
                for (id, left, right, value, format) in [
                    (open, (1, 15), END, "", Some(1u32)),
                    ((2, target.1 - 1), open, END, inside, None),
                    ((1, open.1 + 1), END, target, "", Some(2)),
                    (target, (1, 15), END, after, None),
                ] {
                    w.sub(0x0c, |w| {
                        Links {
                            id,
                            left,
                            right,
                            deleted: 0,
                        }
                        .write(w);
                        w.sub(0x6c, |w| {
                            w.var(value.len() as u64);
                            w.data.push(1);
                            w.data.extend(value.as_bytes());
                            if let Some(code) = format {
                                w.data.push(0x24);
                                w.data.extend(code.to_le_bytes());
                            }
                        });
                    });
                }
            }
        });
        let mut live = new_log();
        for (writer, page) in [(1, ORIGINAL), (2, saved.as_slice())] {
            let mut batch = Batch::default();
            batch.put(INK.into(), None, Some(page.to_vec())).unwrap();
            // Each writer observes a complete page independently.
            let edit = new_log()
                .prepare(
                    WriteContext::new(&[writer; 32], 1, (0, 0), u64::from(writer), 0),
                    "edit",
                    batch,
                )
                .unwrap();
            assert!(receive(&mut live, &edit));
        }
        assert!(live.pending().is_empty());
        assert_eq!(rows(&file(&live, INK).unwrap()), rows(&saved));
        let (checkpoint, objects) = live.checkpoint(&[9; 32], 0).unwrap();
        let mut resumed = new_log();
        resumed.resume(&checkpoint.id, &objects).unwrap();
        same(&live, &resumed);
    }
}

// The matching overlay keeps original ink history in the signed checkpoint.
// It must agree with the same history delivered without any restart.
#[test]
fn late_origin_beside_a_live_overlay() {
    replay(ORIGINAL, (1, 301), (1, 15), true);
}

// Frozen Weft postcard after the two synthetic observations below.
// This older Weft projection included an extra formatting command. It
// cannot supply the evidence needed to omit that row safely on restart.
#[test]
fn prior_right_origin_checkpoint_requires_original_replay() {
    let bytes =
        include_bytes!("../../../../../../../fixtures/format-origin-v1.postcard").as_slice();
    let old: NativeCheckpoint = postcard::from_bytes(bytes).unwrap();
    assert_eq!(old.page().len(), 637);
    assert_eq!(
        hex::encode(old.normalized_hash()),
        "2f83f8739b4eae837cd32053f2d4a0bd8f8d7fdffddf7035e3af1490cf1e97d6"
    );
    assert_eq!(postcard::to_allocvec(&old).unwrap(), bytes);
    assert!(old.needs_original_replay());
}

// Both orientations independently produced the same 604-byte tablet save.
// Move (1,301) from the left to the right of the closing command.
#[test]
fn replayed_right_origin_and_late_edits() {
    let mut raw = ORIGINAL.to_vec();
    assert_eq!(&raw[0x17e..0x184], &[1, 0xad, 2, 0x4f, 0, 0]);
    raw[0x17e..0x184].copy_from_slice(&[0, 0, 0x4f, 1, 0xad, 2]);
    for (id, left) in [
        ((1, 301), (1, 15)),
        ((1, 302), (2, 301)),
        ((1, 302), (1, 15)),
    ] {
        replay(&raw, id, left, false);
    }
}

#[test]
fn mismatched_left_origin_cannot_prove_an_omitted_closer() {
    for (open, close) in [(1, 1), (1, 3), (1, 4), (3, 2), (2, 2)] {
        let mut raw = ORIGINAL.to_vec();
        assert_eq!((raw[0x170], raw[0x191]), (1, 2));
        raw[0x170] = open;
        raw[0x191] = close;
        let first = native_changes(None, &raw).unwrap();
        assert_eq!(first.original(), Some(raw.as_slice()));
        assert!(
            native_apply(None, &[first]).is_none(),
            "formats {open} and {close}"
        );
    }
}

#[test]
fn restore_the_first_page_after_a_stock_rewrite_and_a_pen_edit() {
    for right in [false, true] {
        let mut raw = ORIGINAL.to_vec();
        if right {
            raw[0x17e..0x184].copy_from_slice(&[0, 0, 0x4f, 1, 0xad, 2]);
        }
        let mut changed = Writer {
            data: REWRITTEN.to_vec(),
            ..Default::default()
        };
        stroke(&mut changed, (1, 954), END, 4, false);
        let vault = Vault::new(&[61; 16], &[62; 32]).unwrap();
        let mut book = Log::new(vault.clone());
        let mut original = None;
        let mut packets = vec![];
        for (i, bytes) in [raw.as_slice(), REWRITTEN, &changed.data]
            .into_iter()
            .enumerate()
        {
            let mut batch = Batch::default();
            batch
                .put(INK.into(), file(&book, INK), Some(bytes.to_vec()))
                .unwrap();
            let writer = [i as u8 + 1; 32];
            let save = book
                .prepare(
                    WriteContext::new(&writer, 1, (0, 0), i as u64 + 1, 0),
                    "edit",
                    batch,
                )
                .unwrap();
            original.get_or_insert_with(|| save.save.commitment.clone());
            assert!(receive(&mut book, &save));
            packets.push(save);
        }
        let id = original.unwrap();
        let page = &INK[..36];
        let before = file(&book, INK).unwrap();
        assert_eq!(read(&before).items[&(1, 954)].links.deleted, 0);
        let undo = book.restore(&id, page, |_| Err("missing")).unwrap();
        assert!(!undo.is_empty());
        let save = book
            .prepare(
                WriteContext::new(&[4; 32], 1, (0, 0), 4, 0),
                "restore",
                undo,
            )
            .unwrap();
        assert!(receive(&mut book, &save));
        packets.push(save);
        let restored = file(&book, INK).unwrap();
        assert_eq!(rows(&restored), rows(REWRITTEN));
        assert_eq!(read(&restored).items[&(1, 954)].links.deleted, 1);
        assert_eq!(
            book.read(&id, INK, |_| Err("missing")).unwrap().unwrap(),
            raw
        );
        assert!(book
            .restore(&id, page, |_| Err("missing"))
            .unwrap()
            .is_empty());
        let mut other = Log::new(vault.clone());
        for packet in packets.iter().rev() {
            receive(&mut other, packet);
        }
        same(&book, &other);
        let (index, objects) = book.checkpoint(&[8; 32], 0).unwrap();
        let mut fresh = Log::new(vault);
        fresh.resume(&index.id, &objects).unwrap();
        same(&book, &fresh);
        for packet in &packets {
            assert!(!receive(&mut fresh, packet));
        }
        same(&book, &fresh);
    }
}
