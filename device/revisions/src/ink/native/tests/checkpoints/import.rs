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
