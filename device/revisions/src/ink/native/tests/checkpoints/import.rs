use super::*;
use crate::{legacy::Importer, log::Log, Vault};
use base64::{engine::general_purpose::STANDARD, Engine};

const PAGE: &str = "10000000-1111-4111-8111-111111111111";
const INK: &str = "10000000-1111-4111-8111-111111111111/ink";

// Sealed by cfc14857 with disposable keys. These histories use the old
// History::prepare_restore and Journal::prepare_merge, including references
// with no literal payload. No legacy writer is linked into this reader.
fn import(name: &str) -> (Log, Vec<String>) {
    let fixtures: BTreeMap<String, Vec<String>> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/restore-v2.json"
    )))
    .unwrap();
    let vault = Vault::new(&[1; 16], &[2; 32]).unwrap();
    let mut input = Importer::new(vault.clone());
    let mut pins = vec![];
    for packet in &fixtures[name] {
        let sealed = STANDARD.decode(packet).unwrap();
        let id = Vault::id(&sealed);
        input.ingest(&id, &sealed, pins.len() % 2 == 0).unwrap();
        pins.push(id);
    }
    let mut saves = vec![];
    input
        .finish(0, |package| {
            saves.push(package);
            Ok(())
        })
        .unwrap();
    let mut log = Log::new(vault);
    for p in saves.into_iter().rev() {
        log.receive(&p.save, &p.objects).unwrap();
    }
    assert!(log.pending().is_empty(), "{name}");
    for pin in &pins {
        assert!(log.contains(pin));
    }
    assert_eq!(
        file(&log, pins.last().unwrap(), INK),
        file(&log, "", INK),
        "{name}"
    );
    (log, pins)
}

fn file(log: &Log, pin: &str, key: &str) -> Option<Vec<u8>> {
    log.read(pin, key, |_| unreachable!()).unwrap()
}

#[test]
fn each_signed_selection_revives_and_retires_just_the_chosen_strokes() {
    let cases: &[(&str, &[&str])] = &[
        ("adopt", &["a", "ab", "ab", "a", "a", "ac", "ac"]),
        ("reused", &["a", "a", "ab", "ac", "ac"]),
        ("paired", &["a", "", "", "a", "a", "a"]),
        ("siblings", &["ab", "a", "ab", "ab", "abc", "abd", "abcd"]),
        ("erased", &["ab", "a", "ab", "ab", "ac", "abd", "acd"]),
    ];
    for &(name, selections) in cases {
        let (log, pins) = import(name);
        assert_eq!(pins.len(), selections.len());
        for (pin, expected) in pins.iter().zip(selections) {
            let bytes = file(&log, pin, INK).unwrap();
            let mut colors = live_lines(&bytes)
                .unwrap()
                .values()
                .map(|(pen, _, _)| char::from(b'a' + pen.0[7]))
                .collect::<Vec<_>>();
            colors.sort();
            assert_eq!(colors.iter().collect::<String>(), *expected, "{name}");
        }
    }
    let (log, pins) = import("reused");
    let original = file(&log, &pins[2], INK).unwrap();
    let retired_id = live_lines(&original)
        .unwrap()
        .into_iter()
        .find(|(_, (pen, _, _))| pen.0[7] == 1)
        .unwrap()
        .0;
    let result = file(&log, "", INK).unwrap();
    let ids = HashSet::from([retired_id]);
    assert_eq!(retired(&result, &ids), Some(ids));
}

#[test]
fn overlay_tracks_the_same_recreated_mark_through_the_next_append() {
    let (log, pins) = import("shape");
    let mut links = vec![];
    for pin in &pins {
        let raw = file(&log, pin, &format!("{PAGE}/overlay")).unwrap();
        let data: serde_json::Value = serde_json::from_slice(&raw).unwrap();
        let item = &data["shapes"][0]["rendered"][0]["items"][0];
        let id = (
            item["authorUuid"].as_str().unwrap().to_owned(),
            item["clock"].as_u64().unwrap(),
        );
        assert!(live_lines(&file(&log, pin, INK).unwrap())
            .unwrap()
            .keys()
            .any(|(uuid, clock)| uuid_string(*uuid) == id.0 && *clock == id.1));
        links.push(id);
    }
    assert_ne!(links[0], links[2]);
    assert_eq!(links[2], links[3]);
}

#[test]
fn old_unicode_replacements_cover_utf16_without_splitting_a_scalar() {
    for (name, expected) in [
        ("text", &["A🌱B", "AB", "A🌱B", "A🌱B!"][..]),
        ("crossed", &["A🌱B", "AB", "A🌱B", "AB🌱", "A🌱B"][..]),
    ] {
        let (log, pins) = import(name);
        assert_eq!(pins.len(), expected.len());
        for (pin, word) in pins.iter().zip(expected) {
            assert_eq!(read_runs(&file(&log, pin, INK).unwrap()).0, *word);
        }
    }
    let from = runs(
        2,
        &[(40, END, END, 0, "CD"), (44, END, END, 0, "AB")],
        500.,
        None,
    );
    let to = runs(
        2,
        &[(44, END, END, 0, "AB"), (40, END, END, 0, "CD")],
        500.,
        None,
    );
    let (after, _) = crate::ink::import_snapshot(&from, &to, [7; 16]).unwrap();
    let delta = native_changes(Some(&from), &after).unwrap();
    let joined = native_apply(None, &[initial(&from), delta]).unwrap();
    assert_eq!(read_runs(joined.page()).0, "ABCD");
}

#[test]
fn a_sparse_pdf_can_restore_the_highlight_and_the_unannotated_source() {
    let (log, pins) = import("pdf");
    assert!(file(&log, &pins[0], INK).is_none());
    for (i, pin) in pins.iter().enumerate().skip(1) {
        assert_eq!(file(&log, pin, "pdf").unwrap(), b"%PDF synthetic source");
        let bytes = file(&log, pin, INK).unwrap();
        let page = read(&bytes);
        let colors = page
            .items
            .values()
            .filter_map(|item| match item.value {
                Value::Glyph(g) => g.argb,
                _ => None,
            })
            .collect::<Vec<_>>();
        if i % 2 == 1 {
            assert_eq!(colors, [0xff11_2233]);
            assert!(bytes.windows(14).any(|x| x == b"PDF annotation"));
        } else {
            assert!(colors.is_empty());
        }
    }
    let blank = empty_page(PAGE).unwrap();
    let typed = include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/ferrari-text-sizes-numbered.rm"
    ));
    assert!(crate::ink::native_restore(&blank, typed, [5; 16], 0).is_none());
    let (first, _) = crate::ink::restore_annotation(&blank, typed, [5; 16], 0, true).unwrap();
    let (back, _) = crate::ink::restore_annotation(&first, &blank, [6; 16], 0, false).unwrap();
    assert!(crate::ink::native_restore(&back, typed, [7; 16], 0).is_some());
    for legacy in [
        converted(3, 1, true, true, "Legacy"),
        converted(3, 2, true, false, "Converted"),
    ] {
        assert!(crate::ink::restore_annotation(&blank, &legacy, [5; 16], 0, true).is_none());
        assert!(crate::ink::import_snapshot(&legacy, &blank, [5; 16]).is_none());
    }
}

#[test]
fn restoring_a_photo_restores_its_file_and_retains_a_single_move_origin() {
    let (log, pins) = import("photo");
    let asset = format!("{PAGE}/de000000-0000-4000-a000-000000000001.png");
    let png = file(&log, &pins[0], &asset).unwrap();
    assert!(png.starts_with(b"\x89PNG"));
    for (i, pin) in pins.iter().enumerate() {
        let bytes = file(&log, pin, INK).unwrap();
        assert_eq!(visible_photos(&bytes).len(), usize::from(i != 2));
        assert_eq!(file(&log, pin, &asset).as_ref(), (i != 2).then_some(&png));
    }
    let original = photo();
    let (revived, ids) =
        crate::ink::import_snapshot(&erase_photo(&original), &original, [7; 16]).unwrap();
    let raw = drag(&original, [3; 16], 19, false);
    let rebased = crate::ink::rebind_snapshot(&raw, &ids).unwrap();
    let peer = drag(&revived, [4; 16], 20, false);
    let left = native_changes(Some(&revived), &rebased).unwrap();
    let right = native_changes(Some(&revived), &peer).unwrap();
    let joined = native_apply(None, &[initial(&revived), left, right]).unwrap();
    assert_eq!(
        visible_photos(joined.page()),
        BTreeSet::from([([4; 16], 20)])
    );
}

#[cfg(unix)]
#[test]
fn a_compact_erase_can_repeat_only_after_all_covered_revivals_were_retired() {
    use crate::ink::{import_snapshot, rebind_physical};
    // Keep the authenticated fixture's original pen. Model a v2 restore
    // of nine later strokes, followed by a selection omitting all nine.
    let (log, pins) = import("paired");
    let base = file(&log, &pins[0], INK).unwrap();
    let mut raw = Writer {
        data: base.clone(),
        ..Writer::default()
    };
    Item {
        header: [0, 2, 2, 5],
        parent: (0, 11),
        links: Links {
            id: (1, 15),
            left: (1, 14),
            right: END,
            deleted: 16,
        },
        value: Value::Empty,
    }
    .write(&mut raw);
    let mut desired = Writer {
        data: base.clone(),
        ..Writer::default()
    };
    let mut left = (1, 14);
    for clock in 20..=28 {
        stroke(&mut desired, (1, clock), left, 1, false);
        left = (1, clock);
    }
    let raw = raw.data;
    let (restored, aliases) = import_snapshot(&raw, &desired.data, [3; 16]).unwrap();
    assert_eq!(aliases.len(), 9);
    let (retired, _) = import_snapshot(&restored, &raw, [4; 16]).unwrap();
    let signed = checkpoint(&retired);
    assert_eq!(live_lines(signed.page()).unwrap().len(), 1);
    let bind = |a: &[u8], b: &[u8]| rebind_physical(a, b, &aliases, || Some(signed.clone()));
    assert!(rebind_physical(&raw, &raw, &aliases, || None).is_none());
    assert!(rebind_physical(&raw, &raw, &aliases, || Some(checkpoint(&restored))).is_none());
    assert!(rebind_physical(&raw, &raw, &aliases, || Some(checkpoint(&raw))).is_none());
    let split = native_merge(&signed, &checkpoint(&desired.data)).unwrap();
    assert_eq!(read(split.page()).items[&(1, 15)].links.deleted, 5);
    assert!(rebind_physical(&raw, &raw, &aliases, || Some(split)).is_some());

    let active = read(&restored);
    let slots = authors(&retired).unwrap();
    for &(author, clock) in aliases.values() {
        let id = (
            *slots
                .iter()
                .find(|(_, name)| uuid(**name) == author)
                .unwrap()
                .0,
            clock,
        );
        let item = active.items[&id];
        let mut missing = read(&retired);
        missing.items[&id] = item;
        let partial = missing.write(&slots, &slots, 0).unwrap();
        assert_eq!(live_lines(&partial).unwrap().len(), 2);
        assert!(rebind_physical(&raw, &raw, &aliases, || Some(checkpoint(&partial))).is_none());
    }
    // A lower-priority move looks like a deleted pen in a materialized
    // page. Only the checkpoint can distinguish it from a real erase.
    let mut moved = read(&retired);
    let loser = (2, aliases.values().next().unwrap().1);
    let winner = (2, 51);
    let mut row = active.items[&loser];
    let Value::Line(data, _, _) = row.value else {
        unreachable!()
    };
    for key in [loser, winner] {
        row.links.id = key;
        row.value = Value::Line(data, key, Some((1, 14)));
        moved.items.insert(key, row);
    }
    moved.order.push(Record::Item(winner));
    let hidden = checkpoint(&moved.write(&slots, &slots, 0).unwrap());
    assert_eq!(read(hidden.page()).items[&loser].links.deleted, 1);
    assert!(rebind_physical(&raw, &raw, &aliases, || Some(hidden)).is_none());

    // An implicit single clock cut out of a compact erase cannot prove
    // an explicit delete of a replacement, even if the bytes look identical.
    let mut inferred = read(&retired);
    inferred.items[&loser].links.deleted = 2;
    let inferred = checkpoint(&inferred.write(&slots, &slots, 0).unwrap());
    assert_eq!(read(inferred.page()).items[&loser].links.deleted, 1);
    assert!(rebind_physical(&raw, &raw, &aliases, || Some(inferred)).is_none());

    // The migration register selects the page lifetime. A different
    // lifetime would replay the compact erase as a new initial observation.
    let mut migrated = raw.clone();
    let at = migrated
        .windows(4)
        .position(|w| w == [0x1f, 1, 1, 0x21])
        .unwrap();
    migrated[at + 2] = 2;
    assert!(native_changes(Some(&raw), &migrated)
        .unwrap()
        .original()
        .is_some());
    assert!(bind(&raw, &migrated).is_none());
    let mut migrated_append = Writer {
        data: migrated.clone(),
        ..Writer::default()
    };
    stroke(&mut migrated_append, (1, 41), (1, 30), 1, false);
    let change = native_changes(Some(&migrated), &migrated_append.data).unwrap();
    assert!(change.original().is_none());
    assert!(native_apply(Some(&signed), &[change]).is_none());
    assert!(bind(&migrated, &migrated_append.data).is_none());

    let mut duplicate = aliases.clone();
    *duplicate.values_mut().next().unwrap() = *aliases.values().next_back().unwrap();
    assert!(rebind_physical(&raw, &raw, &duplicate, || Some(signed.clone())).is_none());
    assert!(bind(&base, &raw).is_none());
    assert!(bind(&raw, &base).is_none());
    let names = authors(&raw).unwrap();
    for case in ["shorter", "wider", "layer", "left", "right", "header"] {
        let mut changed = read(&raw);
        let erase = changed.items.get_mut(&(1, 15)).unwrap();
        match case {
            "shorter" => erase.links.deleted -= 1,
            "wider" => erase.links.deleted += 1,
            "layer" => erase.parent = ROOT,
            "left" => erase.links.left = END,
            "right" => erase.links.right = (1, 12),
            "header" => erase.header[3] = 8,
            _ => unreachable!(),
        }
        let other = changed.write(&names, &names, 0).unwrap();
        assert!(bind(&raw, &other).is_none(), "{case}");
        assert!(bind(&other, &raw).is_none(), "{case}");
        assert!(bind(&other, &other).is_none(), "{case}");
    }
    for clock in [17, 20, 28, 30] {
        let mut nested = Writer {
            data: raw.clone(),
            ..Writer::default()
        };
        stroke(&mut nested, (1, clock), (1, clock - 1), 1, true);
        assert!(bind(&raw, &nested.data).is_none());
        assert!(bind(&nested.data, &nested.data).is_none());
    }
    // A physical record for a replacement would be a second interpretation
    // of the old erase. It must never be dropped on application to the pin.
    let mut explicit = Writer {
        data: raw.clone(),
        ..Writer::default()
    };
    add_authors(&mut explicit.data, vec![(2, slots[&2])]).unwrap();
    let revived = aliases.values().next().unwrap().1;
    let names = authors(&explicit.data).unwrap();
    let run = runs(3, &[(revived - 1, END, END, 0, "abc")], 500., None);
    for record in [Record::Tree(loser), Record::Layer(loser), Record::Text] {
        let mut collision = read(&explicit.data);
        match record {
            Record::Tree(key) => {
                collision.trees.insert(key, collision.trees[&(0, 11)]);
            }
            Record::Layer(key) => {
                collision
                    .layers
                    .insert(key, collision.layers[&(0, 11)].clone());
            }
            Record::Text => collision.text = read(&run).text,
            _ => unreachable!(),
        }
        collision.order.push(record);
        let bytes = collision.write(&names, &names, 0).unwrap();
        assert!(crate::ink::rebind_snapshot(&bytes, &aliases).is_some());
        assert!(bind(&raw, &bytes).is_none());
    }
    stroke(&mut explicit, (2, revived), (1, 14), 1, false);
    assert!(bind(&raw, &explicit.data).is_none());

    let mut linked = Writer {
        data: raw.clone(),
        ..Writer::default()
    };
    stroke(&mut linked, (1, 41), (1, 26), 1, false);
    assert!(bind(&raw, &linked.data).is_none());
    let mut occupied = raw.clone();
    add_authors(&mut occupied, vec![(2, [7; 16])]).unwrap();
    let (prior, renamed) = bind(&raw, &occupied).unwrap();
    assert!(native_changes(Some(&prior), &renamed).unwrap().is_empty());

    let (before, after) = bind(&raw, &raw).unwrap();
    assert_eq!(before, after);
    assert!(native_changes(Some(&before), &after).unwrap().is_empty());
    let mut append = Writer {
        data: raw.clone(),
        ..Writer::default()
    };
    stroke(&mut append, (1, 41), (1, 30), 1, false);
    // A second old ID must not send the new stroke into a signed tombstone,
    // even when its author is absent from the previous physical observation.
    let author = uuid(names[&1]);
    let target = *aliases.values().next().unwrap();
    for (from, to) in [
        ((author, 41), target),
        (([9; 16], 41), target),
        ((author, 41), (author, 16)),
        (([9; 16], 41), (author, 16)),
        ((author, 20), (author, 16)),
    ] {
        let mut ambiguous = aliases.clone();
        ambiguous.insert(from, to);
        assert!(rebind_physical(&raw, &append.data, &ambiguous, || Some(signed.clone())).is_none());
    }
    let (before, after) = bind(&raw, &append.data).unwrap();
    let change = native_changes(Some(&before), &after).unwrap();
    assert!(!change.is_empty());
    let joined = native_apply(Some(&signed), &[change]).unwrap();
    let marks = live_lines(joined.page()).unwrap();
    assert_eq!(marks.len(), 2);
    assert!(marks.contains_key(&(author, 14)) && marks.contains_key(&(author, 41)));
}
