use super::*;
use crate::ink::native::retained::{import_retired_erases, read as retained_scene};
use crate::{
    log::{Batch, Log, Package, WriteContext},
    Vault,
};

const INK: &str = "11111111-1111-4111-8111-111111111111/ink";
const FIRST: u64 = 1 << 48;

fn column(split: bool) -> Vec<u8> {
    // The scalar clocks are A=40, 🌱=41, B=42. A later run at 43
    // overlaps only under UTF-16. The other spelling puts an insertion
    // between the two UTF-16 clocks of the same supplementary character.
    let new = if split {
        (60, (2, 41), (2, 42), 0, "X")
    } else {
        (43, (2, 42), END, 0, "X")
    };
    runs(2, &[(40, END, END, 0, "A🌱B"), new], 500., None)
}

fn erases(count: u64) -> Vec<u8> {
    let raw = runs(2, &[], 500., None);
    let names = authors(&raw).unwrap();
    let mut p = read(&raw);
    let layer = p.layers.get_mut(&(0, 11)).unwrap();
    for (code, value) in [
        (0x7c, Field::Ref((0, LIMIT + 1))),
        (0x8c, Field::Raw(&[0x21, 2])),
        (0x9c, Field::Raw(&[0x24, 0, 0, 0, 0])),
        (0xac, Field::Raw(&[0x24, 0, 0, 0, 0x40])),
    ] {
        layer.fields.insert(
            code,
            Register {
                stamp: (1, 19),
                value,
            },
        );
    }
    let mut w = Writer {
        data: p.write(&names, &names, 0).unwrap(),
        ..Default::default()
    };
    stroke(&mut w, (2, 50), END, 0, true);
    let mut left = (2, 50);
    for i in 0..count {
        stroke(&mut w, (2, FIRST + i), left, 0, true);
        left = (2, FIRST + i);
    }
    stroke(&mut w, (1, 51), END, 1, false);
    w.data
}

fn pen(raw: &[u8], writer: u8, color: u8) -> Vec<u8> {
    let mut w = Writer {
        data: raw.to_vec(),
        ..Default::default()
    };
    let names = authors(raw).unwrap();
    let slot = names.keys().next_back().unwrap() + 1;
    add_authors(&mut w.data, vec![(slot, [writer; 16])]).unwrap();
    let last = retained_scene(raw)
        .unwrap()
        .items
        .values()
        .filter(|item| item.parent == (0, 11))
        .map(|item| item.links.id)
        .next_back()
        .unwrap_or(END);
    stroke(&mut w, (slot, 90), last, color, false);
    w.data
}

fn original_rows(bytes: &[u8]) -> Vec<&[u8]> {
    scene::rows(bytes).filter(|row| row[7] != 9).collect()
}

#[test]
fn a_new_import_keeps_both_forms_of_a_complete_text_column() {
    for raw in [column(false), column(true)] {
        assert!(changes::prepare_ink_import(&raw).unwrap().is_none());
    }
}

#[test]
fn independent_pens_keep_the_full_column_and_retired_chain() {
    for raw in [column(false), column(true), erases(2)] {
        assert!(retained_page(&raw));
        let a = pen(&raw, 4, 2);
        let b = pen(&raw, 3, 3);
        let joined = merge(&raw, &a, &b, true, &[]).unwrap();
        let original = original_rows(&raw);
        let rows = original_rows(&joined);
        assert!(rows.starts_with(&original));
        assert_eq!(rows.len(), original.len() + 2);
        let names = authors(&joined).unwrap();
        for (row, (writer, color)) in rows[original.len()..].iter().zip([(3, 3), (4, 2)]) {
            let slots = Slots::new(&names, &names).unwrap();
            let (item, _) = Item::read(row[4..8].try_into().unwrap(), &row[8..], &slots).unwrap();
            assert_eq!(names[&item.links.id.0], [writer; 16]);
            assert_eq!(item.links.id.1, 90);
            let Value::Line((payload, _), stamp, None) = item.value else {
                panic!()
            };
            assert_eq!(payload[7], color);
            assert_eq!(stamp, item.links.id);
        }
        assert_eq!(merge(&raw, &b, &a, false, &[]), Some(joined.clone()));
        assert_eq!(merge(&raw, &joined, &a, true, &[]), Some(joined));
        assert!(merge(&raw, &a, &pen(&raw, 4, 3), true, &[]).is_none());
        // One writer sees both pens in a different slot order. With no
        // divergence the exact complete assignment must be returned.
        let together = pen(&a, 3, 3);
        for (x, y) in [(&raw, &together), (&together, &raw), (&together, &together)] {
            assert_eq!(merge(&raw, x, y, true, &[]).as_ref(), Some(&together));
        }
    }
}

#[test]
fn explicit_import_only_skips_the_proven_overflow_erases() {
    let original = erases(48);
    let cleaned = import_retired_erases(&original).unwrap();
    assert_eq!(cleaned, erases(0));
    assert!(native_changes(None, &original).is_none());
    assert!(native_changes(None, &cleaned).is_some());
    let extra = pen(&original, 4, 2);
    let projected = import_retired_erases(&extra).unwrap();
    let mut expected = original_rows(&cleaned);
    expected.push(scene::rows(&extra).last().unwrap());
    assert_eq!(original_rows(&projected), expected);
    assert_eq!(authors(&projected), authors(&extra));
    let mut unknown = original.clone();
    unknown.extend([0, 0, 0, 0, 0, 0, 1, 97]);
    for other in [
        unknown,
        cleaned,
        column(true),
        column(false),
        original[..original.len() - 1].to_vec(),
    ] {
        assert!(import_retired_erases(&other).is_none());
    }
}

#[test]
fn retained_proof_rejects_unexplained_text_ids_and_erase_rows() {
    let mut raw = column(false);
    let idx = raw.windows(3).position(|q| q == [0x2f, 2, 43]).unwrap();
    raw[idx + 1] = 0;
    assert!(!retained_page(&raw));
    for row in [
        (42, (2, 41), END, 0, "X"), // also overlaps under the scalar reading
        (43, (2, 65), END, 0, "X"), // absent origin
        (43, (2, 42), END, 1, ""),  // an erase may target either interpretation
        (43, (2, 42), END, 0, "\u{feff}X"),
    ] {
        assert!(!retained_page(&runs(
            2,
            &[(40, END, END, 0, "A🌱B"), row],
            500.,
            None
        )));
    }
    let raw = erases(2);
    assert!(native_changes(None, &raw).is_none());
    assert!(!retained_page(&erases(0)));
    assert!(!retained_page(&raw[..raw.len() - 1]));
    let mut bad = Writer {
        data: raw.clone(),
        ..Default::default()
    };
    stroke(&mut bad, (2, FIRST + 2), (2, FIRST + 1), 0, true);
    assert!(!retained_page(&bad.data)); // interrupted chain
    assert!(import_retired_erases(&bad.data).is_none());
    for (clock, left, deleted) in [
        (FIRST + 1, 50, true),
        (FIRST, 51, true),
        (FIRST, 50, false),
        (LIMIT, 50, true),
    ] {
        let mut bad = Writer {
            data: erases(0),
            ..Default::default()
        };
        let final_pen = scene::rows(&bad.data).last().unwrap().len();
        bad.data.truncate(bad.data.len() - final_pen);
        stroke(&mut bad, (2, clock), (2, left), 0, deleted);
        assert!(!retained_page(&bad.data));
        assert!(import_retired_erases(&bad.data).is_none());
    }
    let a = pen(&raw, 3, 1);
    let b = pen(&erases(3), 4, 2);
    assert!(retained_join(&raw, &a, &b).is_none());
    let altered = runs(
        2,
        &[(40, END, END, 0, "A🌱C"), (43, (2, 42), END, 0, "X")],
        500.,
        None,
    );
    assert!(retained_page(&altered));
    assert!(retained_join(&column(false), &pen(&column(false), 3, 1), &altered).is_none());
}

fn save(log: &Log, writer: u8, before: Option<&[u8]>, next: &[u8]) -> Package {
    let mut batch = Batch::default();
    batch
        .put(INK.into(), before.map(<[u8]>::to_vec), Some(next.to_vec()))
        .unwrap();
    log.prepare(
        WriteContext::new(&[writer; 32], 1, (0, 0), u64::from(writer), 0),
        "edit",
        batch,
    )
    .unwrap()
}

fn receive(log: &mut Log, pkg: &Package) -> bool {
    log.receive(&pkg.save, &pkg.objects).unwrap()
}

fn file(log: &Log, pin: &str) -> Vec<u8> {
    log.read(pin, INK, |_| Err("unexpected missing object"))
        .unwrap()
        .unwrap()
}

fn new_log() -> Log {
    Log::new(Vault::new(&[1; 16], &[2; 32]).unwrap())
}

fn reopen(log: &Log) -> Log {
    let (cp, objects) = log.checkpoint(&[7; 32], 0).unwrap();
    let mut next = new_log();
    next.resume(&cp.id, &objects).unwrap();
    assert_eq!(log.state_hash(), next.state_hash());
    next
}

#[test]
fn signed_retained_pages_merge_offline_pens_and_reject_clock_reuse() {
    for raw in [column(false), column(true), erases(2)] {
        let mut initial = new_log();
        let before = save(&initial, 1, None, &raw);
        assert!(receive(&mut initial, &before));
        assert!(initial.pending().is_empty());
        let a = pen(&raw, 4, 1);
        let b = pen(&raw, 3, 2);
        let c = pen(&raw, 5, 3);
        let left = save(&initial, 2, Some(&raw), &a);
        let right = save(&initial, 3, Some(&raw), &b);
        let late = save(&initial, 4, Some(&raw), &c);
        let conflict = save(&initial, 5, Some(&raw), &pen(&raw, 4, 3));
        let both = retained_join(&raw, &a, &b).unwrap();
        let all = retained_join(&raw, &both, &c).unwrap();
        let mut state = None;
        for order in [
            [&before, &left, &right],
            [&before, &right, &left],
            [&left, &before, &right],
            [&left, &right, &before],
            [&right, &before, &left],
            [&right, &left, &before],
        ] {
            let mut log = new_log();
            for pkg in order {
                assert!(receive(&mut log, pkg));
            }
            assert!(log.pending().is_empty());
            assert_eq!(file(&log, ""), both);
            let mut copy = reopen(&log);
            assert!(receive(&mut copy, &late));
            for pkg in [&before, &left, &right, &late] {
                assert!(!receive(&mut copy, pkg));
            }
            assert_eq!(file(&copy, ""), all);
            assert!(copy.pending().is_empty());
            assert_eq!(
                state.get_or_insert(copy.state_hash().unwrap()),
                &copy.state_hash().unwrap()
            );
            for (pkg, bytes) in [(&before, &raw), (&left, &a), (&right, &b), (&late, &c)] {
                let pin = &pkg.save.commitment;
                assert_eq!(&file(&copy, pin), bytes);
                assert_eq!(copy.file_hash(pin, INK).unwrap(), Some(Vault::id(bytes)));
            }
        }
        assert!(receive(&mut initial, &left));
        assert!(receive(&mut initial, &conflict));
        assert_eq!(initial.pending(), [INK]);
        assert!(initial.read("", INK, |_| unreachable!()).is_err());
        assert_eq!(file(&initial, &left.save.commitment), a);
        assert_eq!(file(&initial, &before.save.commitment), raw);
    }
}

#[test]
fn sibling_after_combined_edit() {
    let raw = column(false);
    let mut log = new_log();
    let before = save(&log, 1, None, &raw);
    assert!(receive(&mut log, &before));
    let a = pen(&raw, 7, 1);
    let b = pen(&raw, 8, 2);
    let c = pen(&raw, 9, 3);
    let left = save(&log, 2, Some(&raw), &a);
    let right = save(&log, 3, Some(&raw), &b);
    let late = save(&log, 4, Some(&raw), &c);
    assert!(receive(&mut log, &left));
    assert!(receive(&mut log, &right));
    let both = file(&log, "");
    let both_plus = pen(&both, 10, 4);
    let advanced = save(&log, 5, Some(&both), &both_plus);
    assert!(receive(&mut log, &advanced));
    assert_eq!(file(&log, ""), both_plus);
    assert!(receive(&mut log, &late));
    assert_eq!(file(&log, &advanced.save.commitment), both_plus);
    assert!(
        log.pending().is_empty(),
        "new pen on merged page and stale peer must both survive"
    );
    assert_eq!(file(&log, ""), retained_join(&raw, &both_plus, &c).unwrap());
}

#[test]
fn stale_after_combined_edits() {
    let raw = column(false);
    let mut log = new_log();
    let before = save(&log, 1, None, &raw);
    assert!(receive(&mut log, &before));
    let a = pen(&raw, 7, 1);
    let b = pen(&raw, 8, 2);
    let left = save(&log, 2, Some(&raw), &a);
    let right = save(&log, 3, Some(&raw), &b);
    assert!(receive(&mut log, &left));
    assert!(receive(&mut log, &right));
    let both = file(&log, "");
    let x = pen(&both, 9, 3);
    let y = pen(&both, 10, 4);
    let advanced = save(&log, 4, Some(&both), &x);
    let stale = save(&log, 5, Some(&both), &y);
    assert!(receive(&mut log, &advanced));
    assert!(receive(&mut log, &stale));
    assert!(
        log.pending().is_empty(),
        "two pens on merged page should both survive"
    );
    assert_eq!(file(&log, ""), retained_join(&both, &x, &y).unwrap());
}

fn held_rewrite(original: &[u8], replacement: &[u8]) -> Log {
    let mut log = new_log();
    let old = save(&log, 1, None, original);
    assert!(receive(&mut log, &old));
    let edit = save(&log, 2, Some(original), replacement);
    assert!(receive(&mut log, &edit));
    let log = reopen(&log);
    assert_eq!(log.pending(), [INK]);
    assert_eq!(file(&log, &old.save.commitment), original);
    assert_eq!(file(&log, &edit.save.commitment), replacement);
    log
}

#[test]
fn unsupported_rewrites_preserve_both_exact_signed_selections() {
    for raw in [column(false), column(true), erases(2)] {
        let a = pen(&raw, 4, 2);
        let mut omitted = a.clone();
        let len = scene::rows(&a).last().unwrap().len();
        omitted.truncate(a.len() - len);
        assert!(retained_page(&omitted));
        held_rewrite(&a, &omitted);
        held_rewrite(&a, &pen(&raw, 4, 3));
    }
    let raw = column(false);
    let altered = runs(
        2,
        &[(40, END, END, 0, "A🌱C"), (43, (2, 42), END, 0, "X")],
        500.,
        None,
    );
    held_rewrite(&raw, &altered);
    let mut unknown = Writer {
        data: raw.clone(),
        ..Default::default()
    };
    unknown.frame(&[0, 0, 0, 244], |out| out.data.extend(b"opaque"));
    held_rewrite(&unknown.data, &raw);
    let mut native = page(2);
    stroke(&mut native, (2, 90), END, 1, false);
    held_rewrite(&native.data, &raw);

    let mut log = held_rewrite(&erases(3), &erases(2));
    let latest = save(&log, 3, Some(&erases(2)), &erases(0));
    assert!(receive(&mut log, &latest));
    assert_eq!(log.pending(), [INK]);
    assert_eq!(file(&log, &latest.save.commitment), erases(0));
}

#[test]
fn reinstalling_identical_bytes_keeps_stale_pens_on_their_original_generation() {
    for raw in [column(false), column(true), erases(2)] {
        for early in [true, false] {
            let mut log = new_log();
            let original = save(&log, 1, None, &raw);
            assert!(receive(&mut log, &original));
            let stale = pen(&raw, 7, 1);
            let late = save(&log, 4, Some(&raw), &stale);
            let mut batch = Batch::default();
            batch.put(INK.to_owned(), Some(raw.clone()), None).unwrap();
            let remove = log
                .prepare(WriteContext::new(&[2; 32], 1, (0, 0), 2, 0), "edit", batch)
                .unwrap();
            assert!(receive(&mut log, &remove));
            if early {
                assert!(receive(&mut log, &late));
            }
            let reinstall = save(&log, 3, None, &raw);
            assert!(receive(&mut log, &reinstall));
            if !early {
                assert!(receive(&mut log, &late));
            }
            assert_eq!(file(&log, ""), raw);
            assert_eq!(file(&log, &late.save.commitment), stale);
            assert!(log.pending().is_empty());
            let b = pen(&raw, 8, 2);
            let c = pen(&raw, 9, 3);
            let left = save(&log, 5, Some(&raw), &b);
            let right = save(&log, 6, Some(&raw), &c);
            assert!(receive(&mut log, &left));
            assert!(log.pending().is_empty());
            assert_eq!(file(&log, ""), b);
            assert!(receive(&mut log, &right));
            let log = reopen(&log);
            assert!(log.pending().is_empty());
            assert_eq!(file(&log, ""), retained_join(&raw, &b, &c).unwrap());
            assert_eq!(file(&log, &late.save.commitment), stale);
        }
    }
}

#[test]
fn matched_bytes_do_not_imply_observation() {
    let raw = column(false);
    let mut log = new_log();
    let old = save(&log, 1, None, &raw);
    let absent = save(&log, 2, Some(&raw), &pen(&raw, 5, 1));
    assert!(receive(&mut log, &old));
    assert!(receive(&mut log, &absent));
    assert_eq!(log.pending(), [INK]);
    assert_eq!(file(&log, &old.save.commitment), raw);
}

fn erase_tail(raw: &[u8]) -> Vec<u8> {
    let len = scene::rows(raw).last().unwrap().len();
    let mut out = Writer {
        data: raw[..raw.len() - len].to_vec(),
        ..Default::default()
    };
    let page = retained_scene(raw).unwrap();
    let item = page.items.last().unwrap().1;
    item.erase(item.header).write(&mut out);
    out.data
}

#[test]
fn an_erase_after_an_offline_append_follows_the_uuid_even_if_slots_change() {
    for base in [column(false), column(true), erases(2)] {
        for (writer, peer) in [(7, 8), (8, 7)] {
            let mut log = new_log();
            let old = save(&log, 1, None, &base);
            assert!(receive(&mut log, &old));
            let a = pen(&base, writer, 1);
            let b = pen(&base, peer, 2);
            let left = save(&log, 2, Some(&base), &a);
            let right = save(&log, 3, Some(&base), &b);
            let conflicting = save(&log, 5, Some(&base), &pen(&base, writer, 3));
            assert!(receive(&mut log, &left));
            let erase = erase_tail(&a);
            assert!(retained_join(&base, &b, &erase).is_none());
            let erased = save(&log, 4, Some(&a), &erase);
            assert!(receive(&mut log, &right));
            assert!(receive(&mut log, &erased));
            let mut resumed = reopen(&log);
            assert_eq!(file(&resumed, &erased.save.commitment), erase);
            assert!(resumed.pending().is_empty());
            let result = file(&resumed, "");
            let names = authors(&result).unwrap();
            let scene = retained_scene(&result).unwrap();
            let clocks = scene
                .items
                .values()
                .filter(|i| i.links.id.1 == 90)
                .map(|i| (names[&i.links.id.0][0], i.links.deleted))
                .collect::<BTreeMap<_, _>>();
            assert_eq!(clocks, BTreeMap::from([(writer, 1), (peer, 0)]));
            // A conflicting payload remains a conflict after erasure.
            assert!(receive(&mut resumed, &conflicting));
            assert_eq!(resumed.pending(), [INK]);
            assert_eq!(file(&resumed, &left.save.commitment), a);
        }
    }
}

#[test]
fn fork_on_merged_selection() {
    let raw = column(false);
    let mut log = new_log();
    let before = save(&log, 1, None, &raw);
    assert!(receive(&mut log, &before));
    let a = pen(&raw, 7, 1);
    let b = pen(&raw, 8, 2);
    let left = save(&log, 2, Some(&raw), &a);
    let right = save(&log, 3, Some(&raw), &b);
    assert!(receive(&mut log, &left));
    assert!(receive(&mut log, &right));
    let both = file(&log, "");
    let mut draft = Log::new(Vault::new(&[4; 16], &[5; 32]).unwrap());
    let fork = draft
        .prepare(
            WriteContext::new(&[7; 32], 1, (0, 0), 15, 0),
            "branch",
            log.fork("").unwrap(),
        )
        .unwrap();
    assert!(receive(&mut draft, &fork));
    let follow = save(&log, 6, Some(&both), &pen(&both, 6, 3));
    assert!(receive(&mut log, &follow));
    draft.link(&log).unwrap();
    assert!(
        draft.pending().is_empty(),
        "linked draft of an exact clean merged selection is pending"
    );
    assert_eq!(file(&draft, ""), both);
    let a = pen(&both, 9, 1);
    let b = pen(&both, 10, 2);
    let left = save(&draft, 8, Some(&both), &a);
    let right = save(&draft, 9, Some(&both), &b);
    assert!(receive(&mut draft, &left));
    assert!(receive(&mut draft, &right));
    assert_eq!(file(&draft, ""), retained_join(&both, &a, &b).unwrap());
}

#[test]
fn dedupe_file_before_external_ink() {
    let words = format!("A🌱B{}", "z".repeat(36_000));
    let end = 40 + words.chars().count() as u64;
    let raw = runs(
        2,
        &[(40, END, END, 0, &words), (end, (2, end - 1), END, 0, "X")],
        500.,
        None,
    );
    assert!(retained_page(&raw));
    let mut log = new_log();
    let mut batch = Batch::default();
    batch
        .put("duplicate".into(), None, Some(raw.clone()))
        .unwrap();
    let dup = log
        .prepare(WriteContext::new(&[1; 32], 1, (0, 0), 1, 0), "edit", batch)
        .unwrap();
    assert!(receive(&mut log, &dup));
    let ink = save(&log, 2, None, &raw);
    let mut objects = dup.objects.clone();
    objects.extend(ink.objects.clone());
    assert!(log.receive(&ink.save, &objects).unwrap());
    let mut other = new_log();
    assert!(other.receive(&ink.save, &objects).unwrap());
    assert!(other.receive(&dup.save, &objects).unwrap());
    assert!(log.pending().is_empty());
    let reopened = reopen(&log);
    assert!(!reopened.needs_originals().unwrap());
    assert_eq!(file(&reopened, ""), raw);
    assert_eq!(file(&reopened, &ink.save.commitment), raw);
    assert_eq!(
        log.pending(),
        other.pending(),
        "pending changes with packet order when a second file reuses exact bytes"
    );
}

#[test]
fn reconstructed_intermediate_join() {
    let raw = column(false);
    let mut log = new_log();
    let base = save(&log, 1, None, &raw);
    assert!(receive(&mut log, &base));
    let a = pen(&raw, 10, 1);
    let b = pen(&raw, 20, 2);
    let ap = pen(&a, 5, 3);
    let left = save(&log, 2, Some(&raw), &a);
    let right = save(&log, 3, Some(&raw), &b);
    assert!(receive(&mut log, &left));
    let plus = save(&log, 4, Some(&a), &ap);
    assert!(receive(&mut log, &right));
    assert!(receive(&mut log, &plus));
    assert!(log.pending().is_empty(), "first joined state");
    let abc = file(&log, "");
    let d = pen(&abc, 21, 4);
    let e = pen(&abc, 22, 5);
    let first = save(&log, 5, Some(&abc), &d);
    let second = save(&log, 6, Some(&abc), &e);
    assert!(receive(&mut log, &first));
    assert!(receive(&mut log, &second));
    assert!(
        log.pending().is_empty(),
        "reconstructed observed state must match the actual historical join's slot layout"
    );
    let all = file(&log, "");
    assert_eq!(
        retained_scene(&all)
            .unwrap()
            .items
            .values()
            .filter(|i| matches!(i.value, Value::Line(..)))
            .count(),
        5
    );
}

#[cfg(unix)]
#[test]
fn exact_editor_and_stock_retries_after_a_retained_join() -> std::io::Result<()> {
    use crate::{Journal, Provenance};
    let id = INK.strip_suffix("/ink").unwrap();
    let overlay = format!("{id}/overlay");
    let content = format!(r#"{{"fileType":"notebook","pages":["{id}"]}}"#);
    let empty = br#"{"shapes":[]}"#;
    let (scope, editor, stock) = ("01".repeat(16), "02".repeat(16), "03".repeat(16));
    let record = |j: &mut Journal, writer: &str, bytes: &[u8]| {
        j.capture(writer, [Ok((INK.to_owned(), bytes.to_vec()))], || Ok(()))
    };
    for original in [column(false), column(true), erases(3)] {
        let dir = tempfile::tempdir()?;
        let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
        let mut j = open()?;
        j.capture(
            &scope,
            [
                Ok(("content".into(), content.as_bytes().to_vec())),
                Ok((INK.into(), original.clone())),
                Ok((overlay.clone(), empty.to_vec())),
            ],
            || Ok(()),
        )?;
        let pin = j.initial().unwrap().to_owned();
        j.attach(&editor, Provenance::Editor, Some(&pin))?;
        j.attach(&stock, Provenance::Stock, Some(&pin))?;
        j.confirm(&j.inventory())?;
        record(&mut j, &editor, &original)?;
        assert_eq!(j.ids().len(), 1);
        let a = pen(&original, 5, 2);
        let b = pen(&original, 4, 3);
        record(&mut j, &editor, &a)?;
        record(&mut j, &stock, &b)?;
        assert_eq!(j.ids().len(), 3);
        j.confirm(&j.inventory())?;
        let expected = retained_join(&original, &a, &b).unwrap();
        assert!(j.verify_entry("", INK, &expected)?);
        assert!(j.verify_entry(&pin, INK, &original)?);
        assert!(j.verify_entry(&j.head(&editor).unwrap(), INK, &a)?);
        assert!(j.verify_entry(&j.head(&stock).unwrap(), INK, &b)?);
        drop(j);
        let mut j = open()?;
        record(&mut j, &editor, &a)?;
        record(&mut j, &stock, &b)?;
        assert_eq!(j.ids().len(), 3);
        for writer in [&editor, &stock] {
            let delivery = j.delivery(writer, false)?.unwrap();
            assert!(delivery.keys.iter().any(|key| key == INK));
            j.stage_delivery(&delivery)?;
            j.finish_delivery(&delivery, || Ok(()))?;
        }
        drop(j);
        let mut j = open()?;
        for writer in [&editor, &stock] {
            record(&mut j, writer, &expected)?;
            assert!(j.delivery(writer, false)?.is_none());
        }
        assert_eq!(j.ids().len(), 3);
        assert!(j.pending_keys().is_empty() && j.fully_confirmed());
        assert!(j.verify_entry("", INK, &expected)?);
        assert!(j.verify_entry(&pin, INK, &original)?);
    }
    Ok(())
}

mod restore;

const OVERLAY: &str = "11111111-1111-4111-8111-111111111111/overlay";

fn label(author: u8, clock: u64, layer: u64) -> Vec<u8> {
    serde_json::json!({"shapes":[{"shapeId":"shape:label","kind":"text","props":{"text":"I"},
            "x":0,"y":1,"rotation":0,"coordinateSpace":"page","state":"live",
            "layer":{"authorUuid":null,"clock":layer},
            "rendered":[{"partKey":"glyph:0","contentHash":"h0","items":[
                {"authorUuid":uuid_string([author;16]),"clock":clock}
            ]}],"version":{"actor":"web","ts":2},"renderRevision":"r2","browserIndex":"a1"}]})
    .to_string()
    .into_bytes()
}

#[test]
fn original_retired_chain_only_proves_attached_live_overlay_pens() {
    let raw = erases(48);
    let next = pen(&raw, 4, 1);
    // This page is still unavailable to general identity proofs.
    assert!(live_lines(&next).is_none());
    assert!(binding_lines(&next, false).is_none());
    let mut broken = Writer {
        data: next.clone(),
        ..Default::default()
    };
    stroke(&mut broken, (2, FIRST + 48), (2, FIRST + 47), 0, true);
    assert!(binding_lines(&broken.data, true).is_none());
    let mut base = new_log();
    let seed = save(&base, 1, None, &raw);
    assert!(receive(&mut base, &seed));
    let mut unknown = next.clone();
    unknown.extend([0, 0, 0, 0, 0, 0, 1, 97]);
    assert!(binding_lines(&unknown, true).is_none());
    let make = |candidate: &[u8], author, clock, layer| {
        let mut changes = Batch::default();
        changes
            .put(INK.into(), Some(raw.clone()), Some(candidate.to_vec()))
            .unwrap();
        changes
            .put(OVERLAY.into(), None, Some(label(author, clock, layer)))
            .unwrap();
        base.prepare(
            WriteContext::new(&[2; 32], 1, (0, 0), 2, 0),
            "edit",
            changes,
        )
        .unwrap()
    };
    let edit = make(&next, 4, 90, 11);
    for order in [[&seed, &edit], [&edit, &seed]] {
        let mut log = new_log();
        for package in order {
            assert!(receive(&mut log, package));
        }
        for view in [&log, &reopen(&log)] {
            assert!(view.pending().is_empty());
            assert_eq!(file(view, &seed.save.commitment), raw);
            assert_eq!(file(view, ""), next);
            let bytes = view.read("", OVERLAY, |_| Err("missing")).unwrap().unwrap();
            let data: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(data["shapes"][0]["rendered"][0]["items"][0]["clock"], 90);
        }
    }
    // Each chain is provable on its own, but cutting off one erase is
    // not a valid successor. A live pen cannot repair that discontinuity.
    let shorter = erases(47);
    assert!(binding_lines(&shorter, true).is_some());
    let replaced = make(&shorter, 1, 51, 11);
    for order in [[&seed, &replaced], [&replaced, &seed]] {
        let mut log = new_log();
        for package in order {
            assert!(receive(&mut log, package));
        }
        assert_eq!(log.pending(), [INK, OVERLAY]);
        assert!(log.read("", OVERLAY, |_| Err("missing")).is_err());
        assert_eq!(file(&log, &seed.save.commitment), raw);
        assert_eq!(file(&log, &replaced.save.commitment), shorter);
    }
    for invalid in [
        make(&next, 4, 90, 29), // wrong parent
        make(&next, 4, 91, 11), // no such pen
        make(&next, 2, 50, 11), // erased native pen
    ] {
        let mut log = new_log();
        assert!(receive(&mut log, &seed));
        assert!(receive(&mut log, &invalid));
        assert_eq!(log.pending(), [OVERLAY]);
        assert_eq!(file(&log, ""), next);
        assert!(log.read("", OVERLAY, |_| Err("missing")).is_err());
    }
}

#[test]
fn signed_retired_pen_replacements_and_genuine_tablet_return() {
    let original = erases(48);
    let captured = pen(&original, 4, 1);
    let prior = *retained_scene(&captured).unwrap().items.last().unwrap().1;
    let Value::Line((bytes, color), _, _) = prior.value else {
        unreachable!()
    };
    let mut translated = bytes.to_vec();
    translated[30..34].copy_from_slice(&42f32.to_le_bytes());
    let mut moved = prior;
    moved.links.id.1 += 1;
    moved.links.left = prior.links.id;
    moved.value = Value::Line((&translated, color), moved.links.id, Some(prior.links.id));
    let erased = erase_tail(&captured);
    let mut output = Writer {
        data: erased.clone(),
        ..Default::default()
    };
    moved.write(&mut output);
    let moved = output.data;
    assert!(retained_join(&captured, &captured, &moved).is_none());
    for edited in [&erased, &moved] {
        let mut initial = new_log();
        let history = save(&initial, 1, None, &original);
        assert!(receive(&mut initial, &history));
        let ink = save(&initial, 2, Some(&original), &captured);
        assert!(receive(&mut initial, &ink));
        let edit = save(&initial, 3, Some(&captured), edited);
        assert!(receive(&mut initial, &edit));
        assert!(initial.pending().is_empty());
        assert_eq!(file(&initial, ""), *edited);
        if edited == &moved {
            // Consecutive moves both name the original. None of the
            // three empty rows on disk can tell us where they came from.
            let mut after = reopen(&initial);
            let mut again = prior;
            again.links.id.1 += 2;
            again.links.left = (prior.links.id.0, prior.links.id.1 + 1);
            again.value = Value::Line((bytes, color), again.links.id, Some(prior.links.id));
            let mut second = Writer {
                data: erase_tail(edited),
                ..Default::default()
            };
            again.write(&mut second);
            let more = save(&after, 4, Some(edited), &second.data);
            assert!(receive(&mut after, &more));
            assert!(after.pending().is_empty());
            let deleted = erase_tail(&second.data);
            let erase = save(&after, 5, Some(&second.data), &deleted);
            assert!(receive(&mut after, &erase));
            let stock = import_retired_erases(&deleted).unwrap();
            let rewrite = save(&after, 6, Some(&deleted), &stock);
            assert!(receive(&mut after, &rewrite));
            let mut next = Writer {
                data: stock.clone(),
                ..Default::default()
            };
            stroke(&mut next, (1, 120), END, 2, false);
            let append = save(&after, 7, Some(&stock), &next.data);
            assert!(receive(&mut after, &append));
            let peer = reopen(&after);
            assert!(peer.pending().is_empty());
            assert_eq!(file(&peer, &edit.save.commitment), moved);
            assert_eq!(file(&peer, &more.save.commitment), second.data);
            assert_eq!(file(&peer, &erase.save.commitment), deleted);
            assert_eq!(file(&peer, &rewrite.save.commitment), stock);
            let bytes = file(&peer, "");
            let live = live_lines(&bytes).unwrap();
            assert_eq!(live.len(), 2);
            assert!(live.contains_key(&(uuid([1; 16]), 51)));
            assert!(live.contains_key(&(uuid([1; 16]), 120)));
        }
        let mut clean = Writer {
            data: import_retired_erases(edited).unwrap(),
            ..Default::default()
        };
        stroke(&mut clean, (1, 101), END, 2, false);
        let returned = save(&initial, 4, Some(edited), &clean.data);
        for order in [
            [&history, &ink, &edit, &returned],
            [&returned, &edit, &ink, &history],
        ] {
            let mut peer = new_log();
            for package in order {
                assert!(receive(&mut peer, package));
            }
            for view in [&peer, &reopen(&peer)] {
                assert!(view.pending().is_empty());
                assert_eq!(file(view, &history.save.commitment), original);
                assert_eq!(file(view, &ink.save.commitment), captured);
                assert_eq!(file(view, &edit.save.commitment), *edited);
                assert_eq!(native_hash(&file(view, "")), native_hash(&clean.data));
            }
        }
    }
}

#[test]
fn only_proven_retired_erases_can_disappear() {
    let original = erases(48);
    let captured = pen(&original, 4, 1);
    let clean = import_retired_erases(&captured).unwrap();
    let mut unknown = Writer {
        data: clean.clone(),
        ..Default::default()
    };
    unknown.frame(&[0, 0, 0, 244], |out| out.data.extend(b"opaque"));
    let mut omitted = clean.clone();
    omitted.truncate(clean.len() - scene::rows(&clean).last().unwrap().len());
    let changed = pen(&original, 4, 2);
    let malformed = pen(&erases(47), 4, 1);
    for after in [
        unknown.data,
        omitted,
        malformed,
        changed.clone(),
        import_retired_erases(&changed).unwrap(),
        clean[..clean.len() - 1].to_vec(),
    ] {
        assert!(retired_edit(&captured, &after).is_none());
        held_rewrite(&captured, &after);
    }
    assert!(retired_edit(&column(false), &clean).is_none());
    assert!(retired_edit(&clean, &clean).is_none());
}

#[test]
fn stock_may_pack_verified_erasures_but_cannot_omit_or_relink_them() {
    let mut original = Writer {
        data: erases(48),
        ..Default::default()
    };
    let start = 63;
    // The native writer can collapse these singleton pen erasures into
    // one interval, retaining the first left link and the last right link.
    for clock in start..start + 6 {
        stroke(
            &mut original,
            (1, clock),
            if clock == start {
                (1, 51)
            } else {
                (1, clock - 1)
            },
            0,
            true,
        );
    }
    let original = original.data;
    let clean = import_retired_erases(&erases(48)).unwrap();
    let repacked = |count, left, right| {
        let mut w = Writer {
            data: clean.clone(),
            ..Default::default()
        };
        Item {
            header: [0, 0, 2, 5],
            parent: (0, 11),
            links: Links {
                id: (1, start),
                left,
                right,
                deleted: count,
            },
            value: Value::Empty,
        }
        .write(&mut w);
        stroke(&mut w, (1, 102), (1, start + 5), 2, false);
        w.data
    };
    let stock = repacked(6, (1, 51), END);
    let checked = retired_edit(&original, &stock).unwrap();
    assert!(checked.conversion.is_some());
    for bad in [
        repacked(5, (1, 51), END),
        repacked(6, END, END),
        repacked(6, (1, 51), (1, 102)),
    ] {
        assert!(retired_edit(&original, &bad).is_none());
    }
    let mut author = new_log();
    let seed = save(&author, 1, None, &original);
    assert!(receive(&mut author, &seed));
    let replacement = save(&author, 2, Some(&original), &stock);
    assert!(receive(&mut author, &replacement));
    for log in [&author, &reopen(&author)] {
        assert!(log.pending().is_empty());
        assert_eq!(file(log, &seed.save.commitment), original);
        assert_eq!(file(log, ""), stock);
    }
}

#[test]
fn retired_conversion_requires_seen_and_proven_predecessor() {
    let raw = pen(&erases(48), 4, 1);
    let clean = import_retired_erases(&raw).unwrap();
    let mut omitted = clean.clone();
    omitted.truncate(clean.len() - scene::rows(&clean).last().unwrap().len());
    // Supplying the hash of the old bytes to a writer that never received
    // the signed page does not authorize even an apparently good rewrite.
    for result in [omitted, clean] {
        let isolated = new_log();
        let seed = save(&isolated, 1, None, &raw);
        let unseen = save(&isolated, 2, Some(&raw), &result);
        for order in [[&seed, &unseen], [&unseen, &seed]] {
            let mut peer = new_log();
            for record in order {
                assert!(receive(&mut peer, record));
            }
            assert_eq!(file(&peer, &seed.save.commitment), raw);
            assert_eq!(peer.pending(), [INK]);
            assert!(peer.checkpoint(&[7; 32], 0).is_err());
        }
    }
}

#[test]
fn retired_stock_erase_keeps_plain_pen_evidence_and_group_rows() {
    let mut old = Writer {
        data: erases(48),
        ..Default::default()
    };
    let group = Item {
        header: [0, 0, 1, 8],
        parent: (0, 11),
        links: Links {
            id: (1, 75),
            left: (1, 51),
            right: END,
            deleted: 1,
        },
        value: Value::Empty,
    };
    let mut wrong = Writer {
        data: old.data.clone(),
        ..Default::default()
    };
    group.write(&mut old);
    Item {
        header: [0, 0, 2, 5],
        ..group
    }
    .write(&mut wrong);
    assert!(retired_edit(&old.data, &wrong.data).is_none());
    held_rewrite(&old.data, &wrong.data);
    for id in 63..69 {
        stroke(
            &mut old,
            (1, id),
            if id == 63 { (1, 51) } else { (1, id - 1) },
            1,
            false,
        );
    }
    let mut clean = Writer {
        data: import_retired_erases(&erases(48)).unwrap(),
        ..Default::default()
    };
    Item {
        header: [0, 0, 2, 5],
        links: Links {
            id: (1, 63),
            deleted: 6,
            ..group.links
        },
        ..group
    }
    .write(&mut clean);
    let mut changed = Writer {
        data: clean.data.clone(),
        ..Default::default()
    };
    Item {
        header: [0, 0, 2, 5],
        ..group
    }
    .write(&mut changed);
    group.write(&mut clean);
    assert!(retired_edit(&old.data, &changed.data).is_none());
    let checked = retired_edit(&old.data, &clean.data).unwrap();

    let mut log = new_log();
    let seed = save(&log, 1, None, &old.data);
    assert!(receive(&mut log, &seed));
    let erased = save(&log, 2, Some(&old.data), &clean.data);
    assert!(receive(&mut log, &erased));
    for view in [&log, &reopen(&log)] {
        assert!(view.pending().is_empty());
        assert_eq!(file(view, ""), clean.data);
        assert_eq!(file(view, &seed.save.commitment), old.data);
        assert_eq!(file(view, &erased.save.commitment), clean.data);
        assert_ne!(
            checked.next.normalized_hash(),
            native_hash(&clean.data).unwrap()
        );
    }
}

fn prior_return(log: &Log, writer: u8, before: &[u8], after: &[u8]) -> Package {
    log.prepare(
        WriteContext::new(&[writer; 32], 1, (0, 0), u64::from(writer), 0),
        "edit",
        Batch::old_ink_return(INK, before, after),
    )
    .unwrap()
}

#[test]
fn retired_peers_keep_pens_through_simultaneous_stock_returns() {
    let source = erases(48);
    let mut seen = new_log();
    let seed = save(&seen, 1, None, &source);
    assert!(receive(&mut seen, &seed));
    let tablet = import_retired_erases(&pen(&source, 7, 1)).unwrap();
    let peer = pen(&source, 8, 2);
    for (clean, prior) in [(false, false), (true, false), (false, true), (true, true)] {
        let next = pen(&peer, 9, 1);
        let (peer, next) = if clean {
            (
                import_retired_erases(&peer).unwrap(),
                import_retired_erases(&next).unwrap(),
            )
        } else {
            (peer.clone(), next)
        };
        let mut result = None;
        for (a, b, c) in [(2, 3, 4), (3, 2, 4), (4, 2, 3)] {
            let stock = if prior {
                prior_return(&seen, a, &source, &tablet)
            } else {
                save(&seen, a, Some(&source), &tablet)
            };
            let browser = if prior && clean {
                prior_return(&seen, b, &source, &peer)
            } else {
                save(&seen, b, Some(&source), &peer)
            };
            let mut fork = new_log();
            for input in [&seed, &browser] {
                assert!(receive(&mut fork, input));
            }
            let second = save(&fork, c, Some(&peer), &next);
            for order in [
                [&seed, &stock, &browser, &second],
                [&second, &browser, &stock, &seed],
                [&browser, &stock, &second, &seed],
            ] {
                let mut log = new_log();
                for input in order {
                    assert!(receive(&mut log, input));
                }
                assert!(
                    log.pending().is_empty(),
                    "held stock writer {a}, second clean {clean}"
                );
                for view in [&log, &reopen(&log)] {
                    let ink = file(view, "");
                    assert_eq!(file(view, &seed.save.commitment), source);
                    assert_eq!(file(view, &stock.save.commitment), tablet);
                    assert_eq!(file(view, &browser.save.commitment), peer);
                    if clean {
                        assert_eq!(
                            native_hash(&file(view, &second.save.commitment)).unwrap(),
                            native_hash(&next).unwrap()
                        );
                    } else {
                        assert_eq!(file(view, &second.save.commitment), next);
                    }
                    let lines = live_lines(&ink).unwrap();
                    assert_eq!(lines.len(), 4);
                    for author in [7, 8, 9] {
                        assert!(lines.contains_key(&(uuid([author; 16]), 90)));
                    }
                    assert_eq!(result.get_or_insert_with(|| ink.clone()), &ink);
                }
            }
        }
    }
}

#[test]
fn a_concurrent_tablet_return_cannot_drop_a_live_pen_or_skip_its_history() {
    let source = pen(&erases(48), 4, 1);
    let good = import_retired_erases(&source).unwrap();
    let lost = import_retired_erases(&erases(48)).unwrap();
    let mut seen = new_log();
    let seed = save(&seen, 1, None, &source);
    assert!(receive(&mut seen, &seed));
    let sibling = save(&seen, 2, Some(&source), &pen(&source, 7, 1));
    for bad in [
        prior_return(&seen, 3, &source, &lost),
        prior_return(&new_log(), 3, &source, &good),
    ] {
        for order in [[&seed, &sibling, &bad], [&bad, &sibling, &seed]] {
            let mut peer = new_log();
            for record in order {
                assert!(receive(&mut peer, record));
            }
            assert_eq!(peer.pending(), [INK]);
            assert_eq!(file(&peer, &seed.save.commitment), source);
            assert_eq!(file(&peer, &sibling.save.commitment), pen(&source, 7, 1));
            assert!(peer.checkpoint(&[7; 32], 0).is_err());
        }
    }
}

#[test]
fn held_stock_followups_preserve_exact_pins_and_later_erasure_evidence() {
    let source = erases(48);
    let old = pen(&source, 7, 1);
    let stock = import_retired_erases(&old).unwrap();
    let next = import_retired_erases(&pen(&old, 9, 1)).unwrap();
    for (a, b, c) in [(2, 3, 4), (2, 4, 3), (3, 4, 2)] {
        let mut log = new_log();
        let seed = save(&log, 1, None, &source);
        assert!(receive(&mut log, &seed));
        let stale = save(&log, c, Some(&source), &pen(&source, 6, 2));
        let first = prior_return(&log, a, &source, &stock);
        assert!(receive(&mut log, &first));
        let second = prior_return(&log, b, &stock, &next);
        assert!(receive(&mut log, &second));
        assert!(log.pending().is_empty());
        let mut isolated = reopen(&log);
        // Older writers committed to the exact file in held checkpoints.
        for (pin, raw) in [
            (&first.save.commitment, &stock),
            (&second.save.commitment, &next),
        ] {
            assert_eq!(isolated.file_hash(pin, INK).unwrap(), Some(Vault::id(raw)));
        }
        assert_eq!(file(&isolated, ""), next);
        let missing = prior_return(&isolated, 5, &next, &stock);
        assert!(receive(&mut isolated, &missing));
        assert_eq!(isolated.pending(), [INK]);
        assert_eq!(file(&isolated, &missing.save.commitment), stock);
        assert!(receive(&mut log, &stale));
        assert!(log.pending().is_empty(), "offline writer {c}");
        let log = reopen(&log);
        assert_eq!(file(&log, &second.save.commitment), next);
        assert_eq!(file(&log, &first.save.commitment), stock);
        assert_eq!(live_lines(&file(&log, "")).unwrap().len(), 4);
    }
}

#[test]
fn an_older_tablet_return_commutes_with_a_pen_on_a_joined_browser_page() {
    let source = erases(48);
    let mut expected = None;
    for (a, b, c) in [(2, 3, 4), (2, 4, 3), (3, 4, 2)] {
        let mut log = new_log();
        let seed = save(&log, 1, None, &source);
        assert!(receive(&mut log, &seed));
        let stock = import_retired_erases(&pen(&source, 9, 3)).unwrap();
        let tablet = save(&log, c, Some(&source), &stock);
        let left = save(&log, a, Some(&source), &pen(&source, 6, 1));
        let right = save(&log, b, Some(&source), &pen(&source, 7, 2));
        for row in [&right, &left] {
            assert!(receive(&mut log, row));
        }
        let joined = file(&log, "");
        let next = pen(&joined, 8, 1);
        let both = save(&log, 5, Some(&joined), &next);
        for row in [&both, &tablet] {
            assert!(receive(&mut log, row));
        }
        assert!(log.pending().is_empty());
        let log = reopen(&log);
        assert_eq!(file(&log, &both.save.commitment), next);
        assert_eq!(file(&log, &tablet.save.commitment), stock);
        let result = file(&log, "");
        assert_eq!(live_lines(&result).unwrap().len(), 5);
        assert_eq!(expected.get_or_insert_with(|| result.clone()), &result);
    }
}
