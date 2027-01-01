use super::*;
use serde_json::json;

const INK: &str = "11111111-1111-1111-1111-111111111111/ink";
const OVERLAY: &str = "11111111-1111-1111-1111-111111111111/overlay";
const AUTHOR: &str = "11111111-1111-1111-1111-111111111111";

thread_local! {
    pub(super) static FINISHES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    #[cfg(unix)]
    pub(super) static ROW_WRITES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    #[cfg(unix)]
    pub(super) static SHEET_CHECKS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    #[cfg(unix)]
    pub(super) static DIRECT_FRESH_ROWS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    #[cfg(unix)]
    pub(super) static COLD_FRESH_SHEETS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    pub(super) static RECORDS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    pub(super) static EDITS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn log() -> Log {
    Log::new(Vault::new(&[6; 16], &[2; 32]).unwrap())
}

fn accept(log: &mut Log, p: &Package) {
    assert!(log.receive(&p.save, &p.objects).unwrap());
}

fn save(log: &Log, who: u8, when: u64, changes: Batch) -> Package {
    log.prepare(
        crate::log::WriteContext::new(&[who; 32], 1, (0, 0), when, 0),
        "edit",
        changes,
    )
    .unwrap()
}

fn put(batch: &mut Batch, path: &str, old: Option<&[u8]>, new: &[u8]) {
    batch
        .put(path.into(), old.map(<[u8]>::to_vec), Some(new.to_vec()))
        .unwrap();
}

fn read(log: &Log, path: &str) -> Vec<u8> {
    log.read("", path, |_| Err("unavailable")).unwrap().unwrap()
}

fn page(out: &[u8], retired: &[u8], additions: &[(u8, Option<u8>)]) -> Vec<u8> {
    let mut out = out.to_vec();
    if !retired.is_empty() {
        ink::retire_lines(
            &mut out,
            retired
                .iter()
                .map(|&x| ([0x11; 16], u64::from(x)))
                .collect(),
        )
        .unwrap();
    }
    let mut left = 16;
    for &(id, origin) in additions {
        // One native marker sample, with an optional 7f movement link.
        let mut pen=hex::decode("031411000000240000000038000000000000004044000000005c0e0000000000f04100000000000014000080").unwrap();
        pen.extend([0x6f, 1, id]);
        if let Some(from) = origin {
            pen.extend([0x7f, 1, from])
        }
        let mut item = vec![
            0x1f, 0, 11, 0x2f, 1, id, 0x3f, 1, left, 0x4f, 0, 0, 0x54, 0, 0, 0, 0, 0x6c,
        ];
        if id == 14 {
            item[7] = 0;
            item[8] = 0
        }
        item.extend((pen.len() as u32).to_le_bytes());
        item.extend(pen);
        out.extend((item.len() as u32).to_le_bytes());
        out.extend([0, 0, 2, 5]);
        out.extend(item);
        left = id;
    }
    out
}

fn drawing(text: &str, ids: &[u8], ts: u8) -> Value {
    let rendered: Vec<_> = ids
        .iter()
        .enumerate()
        .map(|(i, clock)| {
            json!({
                "partKey":format!("glyph:{i}"), "contentHash":format!("h{i}"),
                "items":[{"authorUuid":AUTHOR, "clock":clock}]
            })
        })
        .collect();
    json!({"shapes":[{"shapeId":"shape:label","kind":"text","props":{"text":text},
        "x":0,"y":1,"rotation":0,"coordinateSpace":"page","rendered":rendered,"state":"live",
        "version":{"actor":"web","ts":ts},"renderRevision":format!("r{ts}"), "browserIndex":"a1"}]})
}

fn setup(text: &str) -> (Log, Package, Vec<u8>, Value) {
    let mut base = log();
    let ink = page(
        &ink::empty_page(AUTHOR).unwrap(),
        &[],
        &[(14, None), (15, None), (16, None)],
    );
    let overlay = drawing(text, &[14, 15, 16][..text.len()], 10);
    let mut changes = Batch::default();
    put(&mut changes, INK, None, &ink);
    put(&mut changes, OVERLAY, None, overlay.to_string().as_bytes());
    let p = save(&base, 1, 10, changes);
    accept(&mut base, &p);
    (base, p, ink, overlay)
}

#[test]
fn checking_the_current_overlay_borrows_the_warm_scene() {
    use crate::log::cache_tests::COPIED;
    let (mut log, _, _, _) = setup("abc");
    let scene = read(&log, INK);
    log.cache.get_mut().remove(OVERLAY);
    COPIED.set(0);
    assert!(log.pending().is_empty());
    assert_eq!(read(&log, INK), scene);
    assert_eq!(COPIED.get(), 0);
}

#[cfg(unix)]
#[test]
fn resolved_overlay_proof_reuses_the_exact_warm_native_projection() -> std::io::Result<()> {
    let (mut base, seed, ink, overlay) = setup("abc");
    let more = page(&ink, &[], &[(17, None)]);
    let p = concurrent(&base, 2, 20, &ink, Some(&more), &overlay, None);
    accept(&mut base, &p);
    let dir = tempfile::tempdir()?;
    let open = || crate::Journal::open(dir.path(), Vault::new(&[6; 16], &[2; 32]).unwrap());
    let mut j = open()?;
    j.receive(&seed.save, &seed.objects)?;
    j.receive(&p.save, &p.objects)?;
    let verify = |j: &crate::Journal| {
        assert!(!j.log().checked_current_overlay(OVERLAY));
        assert!(j.pending_keys().is_empty());
        let ink = read(j.log(), INK);
        let overlay = read(j.log(), OVERLAY);
        assert_eq!(
            crate::overlay::reconcile_overlay(&ink, &ink, &overlay),
            Some(overlay)
        );
        assert!(j.log().checked_current_overlay(OVERLAY));
        ink::LINE_PROJECTIONS.set(0);
        assert!(j.check_page("", AUTHOR).is_ok());
        assert_eq!(ink::LINE_PROJECTIONS.get(), 0);
    };
    verify(&j);
    // Cache is disposable and does not change replay or signed checkpoint bytes.
    j.log().cache.borrow_mut().clear();
    verify(&j);
    // An ink-only arrival invalidates the paired overlay proof. Historical
    // reads cannot use a proof for the new head, even after cache refill.
    let pin = p.save.commitment.clone();
    let newest = page(&more, &[], &[(18, None)]);
    let next = concurrent(&base, 4, 30, &more, Some(&newest), &overlay, None);
    j.receive(&next.save, &next.objects)?;
    verify(&j);
    ink::LINE_PROJECTIONS.set(0);
    assert!(j.check_page(&pin, AUTHOR).is_ok());
    assert_eq!(ink::LINE_PROJECTIONS.get(), 1);
    drop(j);
    let j = open()?;
    verify(&j);
    Ok(())
}

#[cfg(unix)]
#[test]
fn a_live_native_placement_skips_the_prior_sheet_certificate() -> std::io::Result<()> {
    for kind in ["arrow", "group"] {
        let (mut writer, seed, ink, label) = setup("a");
        let current = page(&ink, &[], &[(17, None)]);
        let prior = suffix_claim(&label, "shape:second", 15);
        let first = concurrent(&writer, 2, 20, &ink, Some(&current), &label, Some(&prior));
        accept(&mut writer, &first);
        let mut next = prior.clone();
        let mut link = drawing("", &[], 30)["shapes"][0].take();
        link["shapeId"] = "shape:link".into();
        link["kind"] = kind.into();
        let pen = json!({"authorUuid":AUTHOR,"clock":16});
        if kind == "arrow" {
            link["inkTargets"] = json!([{"shapeId":"shape:ink","item":pen}]);
        } else {
            link["inkChildren"] = json!([{"shapeId":"shape:ink","index":"a1","item":pen}]);
        }
        next["shapes"].as_array_mut().unwrap().push(link);
        let second = concurrent(&writer, 3, 30, &current, None, &prior, Some(&next));
        accept(&mut writer, &second);
        let mut style = next.clone();
        style["shapes"][0]["opacity"] = json!(0.25);
        style["shapes"][0]["opacityVersion"] = json!({"actor":"web","ts":40});
        let third = concurrent(&writer, 4, 40, &current, None, &next, Some(&style));
        let dir = tempfile::tempdir()?;
        let mut j = crate::Journal::open(dir.path(), Vault::new(&[6; 16], &[2; 32]).unwrap())?;
        for p in [&seed, &first, &second] {
            j.receive(&p.save, &p.objects)?;
            assert!(j.pending_keys().is_empty());
        }
        // The retained page has a placement, so trying the exact same old
        // bytes again as a placement-free sheet can never prove anything.
        SHEET_CHECKS.set(0);
        j.receive(&third.save, &third.objects)?;
        assert!(j.pending_keys().is_empty());
        assert_eq!(SHEET_CHECKS.get(), 0, "{kind}");
        j.check_page("", AUTHOR)?;
        let shown: Value = serde_json::from_slice(&read(j.log(), OVERLAY)).unwrap();
        assert_eq!(shown["shapes"][0]["opacity"], 0.25);
        assert_eq!(shown["shapes"][1], next["shapes"][2]);
    }
    Ok(())
}

#[cfg(unix)]
#[test]
fn paper_replacement_discards_the_current_overlay_proof() -> std::io::Result<()> {
    let (mut base, seed, ink, overlay) = setup("abc");
    let more = page(&ink, &[], &[(17, None)]);
    let edit = concurrent(&base, 2, 20, &ink, Some(&more), &overlay, None);
    accept(&mut base, &edit);
    let dir = tempfile::tempdir()?;
    let open = || crate::Journal::open(dir.path(), Vault::new(&[6; 16], &[2; 32]).unwrap());
    let mut j = open()?;
    j.receive(&seed.save, &seed.objects)?;
    j.receive(&edit.save, &edit.objects)?;
    assert!(j.pending_keys().is_empty());
    assert!(j.log().checked_current_overlay(OVERLAY));

    let mut changes = Batch::default();
    put(&mut changes, "pdf", None, b"new background");
    let paper = save(&base, 3, 30, changes);
    j.receive(&paper.save, &paper.objects)?;
    assert!(!j.log().checked_current_overlay(OVERLAY));

    // Recomputed projection agrees with full reconciliation and with a cold log.
    let check = |j: &crate::Journal| {
        let ink = read(j.log(), INK);
        let overlay = read(j.log(), OVERLAY);
        let valid = crate::overlay::reconcile_overlay(&ink, &ink, &overlay).as_deref()
            == Some(overlay.as_slice());
        assert_eq!(j.check_page("", AUTHOR).is_ok(), valid);
    };
    check(&j);
    drop(j);
    check(&open()?);
    Ok(())
}

#[cfg(unix)]
#[test]
fn live_claims_do_not_release_an_invalid_arrow_or_missing_placement() -> std::io::Result<()> {
    let (mut base, seed, ink, overlay) = setup("a");
    let more = page(&ink, &[], &[(17, None)]);
    let advance = concurrent(&base, 3, 15, &ink, Some(&more), &overlay, None);
    accept(&mut base, &advance);
    let ink = more;
    // Keep the label bound to its real line throughout. Change only a link
    // that isn't a rendered line claim, then compare the warm and cold page.
    for (case, valid, placement) in [
        ("valid", true, false),
        ("two-links", true, false),
        ("dangling", true, false),
        ("non-array", true, false),
        ("empty", true, false),
        ("bad-link", false, false),
        ("bad-second", false, false),
        ("no-to-id", false, false),
        ("missing-target", false, true),
        ("live-target", true, true),
        ("missing-child", false, true),
        ("live-child", true, true),
    ] {
        let mut edited = overlay.clone();
        let mut arrow = json!({
            "shapeId": "shape:arrow", "kind": "arrow", "state": "live",
            "x": 8, "y": 1, "rotation": 0, "rendered": [], "renderRevision": "a",
            "version": {"ts": 11, "actor": "web"},
            "props": {"weftArrowLinks": [{"toId": "shape:label"}]}
        });
        let links = &mut arrow["props"]["weftArrowLinks"];
        match case {
            "two-links" => *links = json!([{"toId":"shape:label"},{"toId":"shape:other"}]),
            "dangling" => *links = json!([{"toId":"shape:elsewhere"}]),
            "non-array" => *links = json!({"toId":1}),
            "empty" => *links = json!([]),
            "bad-link" => links[0]["toId"] = json!(42),
            "bad-second" => *links = json!([{"toId":"shape:label"},{"toId":[]}]),
            "no-to-id" => *links = json!([{}]),
            _ => {}
        }
        if placement {
            let clock = if valid { 16 } else { 88 };
            let item = json!({"authorUuid":AUTHOR,"clock":clock});
            if case.ends_with("child") {
                arrow["kind"] = "group".into();
                arrow["props"] = json!({});
                arrow["inkChildren"] = json!([{"shapeId":"shape:loose","index":"a2","item":item}]);
            } else {
                arrow["inkTargets"] = json!([{"shapeId":"shape:loose","item":item}]);
            }
        }
        edited["shapes"].as_array_mut().unwrap().push(arrow);
        let change = concurrent(&base, 2, 20, &ink, None, &overlay, Some(&edited));
        let dir = tempfile::tempdir()?;
        let open = || crate::Journal::open(dir.path(), Vault::new(&[6; 16], &[2; 32]).unwrap());
        let mut j = open()?;
        j.receive(&seed.save, &seed.objects)?;
        j.receive(&advance.save, &advance.objects)?;
        assert!(j.pending_keys().is_empty());
        assert!(j.log().checked_current_overlay(OVERLAY));
        j.receive(&change.save, &change.objects)?;
        let check = |j: &crate::Journal| {
            assert!(j.log().pending().is_empty(), "{case}");
            let native = read(j.log(), INK);
            let sheet = read(j.log(), OVERLAY);
            let ordinary = crate::overlay::reconcile_overlay(&native, &native, &sheet);
            assert_eq!(
                ordinary.as_deref() == Some(sheet.as_slice()),
                valid,
                "{case}"
            );
            assert_eq!(
                j.log().checked_current_overlay(OVERLAY),
                valid && !placement,
                "{case}"
            );
            assert_eq!(j.pending_keys().contains(INK), !valid, "{case}");
            ink::LINE_PROJECTIONS.set(0);
            assert_eq!(j.check_page("", AUTHOR).is_ok(), valid, "{case}");
            if valid && !placement {
                assert_eq!(ink::LINE_PROJECTIONS.get(), 0, "{case}");
            }
            assert_eq!(native, read(&base, INK));
            assert_eq!(read(j.log(), OVERLAY), sheet);
        };
        check(&j);
        drop(j);
        check(&open()?);
    }
    Ok(())
}

fn concurrent(
    log: &Log,
    who: u8,
    ms: u64,
    old: &[u8],
    next: Option<&[u8]>,
    overlay: &Value,
    update: Option<&Value>,
) -> Package {
    let mut changes = Batch::default();
    if let Some(value) = next {
        put(&mut changes, INK, Some(old), value)
    }
    if let Some(value) = update {
        put(
            &mut changes,
            OVERLAY,
            Some(overlay.to_string().as_bytes()),
            value.to_string().as_bytes(),
        )
    }
    save(log, who, ms, changes)
}

fn converges(seed: &Package, updates: &[&Package], live: &[u64]) -> Value {
    let mut a = log();
    let mut b = log();
    for dst in [&mut a, &mut b] {
        accept(dst, seed)
    }
    // Exercise a warm projection between *every* arrival. A lower rank
    // arriving late or an independent erase can invalidate a prior winner.
    for u in updates {
        a.pending();
        accept(&mut a, u)
    }
    for u in updates.iter().rev() {
        b.pending();
        accept(&mut b, u)
    }
    let (checkpoint, objects) = a.checkpoint(&[7; 32], 0).unwrap();
    let mut reopened = log();
    reopened.resume(&checkpoint.id, &objects).unwrap();
    let result = read(&a, OVERLAY);
    let native = read(&a, INK);
    for dst in [&a, &b, &reopened] {
        assert!(dst.pending().is_empty());
        assert_eq!(read(dst, OVERLAY), result);
        assert_eq!(read(dst, INK), native);
    }
    let mut ids = ink::live_lines(&native)
        .unwrap()
        .keys()
        .map(|p| p.1)
        .collect::<Vec<_>>();
    ids.sort();
    assert_eq!(ids, live);
    serde_json::from_slice(&result).unwrap()
}

#[test]
fn ink_and_editable_drawing_share_one_incremental_replay() {
    let (mut book, _, ink, mut old) = setup("ab");
    EDITS.set(0);
    assert!(book.pending().is_empty());
    for n in 2..=20 {
        let mut next = old.clone();
        next["shapes"][0]["opacity"] = json!(f64::from(n) / 32.0);
        next["shapes"][0]["opacityVersion"] = json!({"actor":"web", "ts":100+n});
        let change = concurrent(&book, n, 100 + n as u64, &ink, None, &old, Some(&next));
        accept(&mut book, &change);
        if n % 2 == 0 {
            read(&book, OVERLAY);
        } else {
            read(&book, INK);
        }
        assert!(book.pending().is_empty());
        let live: Value = serde_json::from_slice(&read(&book, OVERLAY)).unwrap();
        assert_eq!(live["shapes"][0]["opacity"], next["shapes"][0]["opacity"]);
        old = next;
    }
    assert_eq!(EDITS.get(), 20);
}

#[test]
fn already_verified_shapes_are_read_once_through_the_next_display() {
    let (mut book, seed, ink, old) = setup("ab");
    let shifted = page(&ink, &[14, 15], &[(17, None), (18, None)]);
    let next = drawing("xy", &[17, 18], 21);
    let edit = concurrent(&book, 2, 20, &ink, Some(&shifted), &old, Some(&next));
    assert!(book.pending().is_empty());
    RECORDS.set(0);
    FINISHES.set(0);
    accept(&mut book, &edit);
    assert_eq!(FINISHES.get(), 1);
    assert_eq!(RECORDS.get(), 2);
    assert!(book.pending().is_empty());
    let display = (read(&book, INK), read(&book, OVERLAY));
    assert_eq!(FINISHES.get(), 1);
    assert_eq!(RECORDS.get(), 2);
    let mut cold = log();
    accept(&mut cold, &seed);
    accept(&mut cold, &edit);
    assert!(cold.pending().is_empty());
    assert_eq!(display, (read(&cold, INK), read(&cold, OVERLAY)));
}

#[test]
fn rejected_overlay_never_seeds_a_valid_replacement_at_the_same_rank() {
    let (mut book, seed, ink, old) = setup("ab");
    let change = |opacity: f64| {
        let mut next = old.clone();
        next["shapes"][0]["opacity"] = json!(opacity);
        next["shapes"][0]["opacityVersion"] = json!({"actor":"web","ts":20});
        concurrent(&book, 2, 20, &ink, None, &old, Some(&next))
    };
    let original = change(0.25);
    let good = change(0.75);
    let (mut head, mut content, refs) = original.save.open(&book.vault, &original.objects).unwrap();
    // The first update is valid. Reject only at a later key, after consuming
    // the proposed drawing. This receipt is genuinely signed.
    content
        .edits
        .insert("zz".into(), content.edits[OVERLAY].clone());
    let data = wire::encode(&content).unwrap();
    head.digest = content.digest(&data).unwrap();
    let rejected = Save::wrap(
        &book,
        WriteContext::new(&[2; 32], 1, (0, 0), 20, 0),
        &head,
        &data,
        Objects::new(),
        refs,
    )
    .unwrap();
    assert_eq!(rejected.save.writer, good.save.writer);
    assert_eq!(rejected.save.seq, good.save.seq);
    assert_eq!(rejected.clock, good.clock);
    assert_ne!(rejected.save.commitment, good.save.commitment);
    assert!(book.pending().is_empty());
    let tag = book.tag();
    RECORDS.set(0);
    assert!(book.receive(&rejected.save, &rejected.objects).is_err());
    assert_eq!(RECORDS.get(), 2);
    assert_eq!(book.tag(), tag);
    accept(&mut book, &good);
    let mut cold = log();
    accept(&mut cold, &seed);
    accept(&mut cold, &good);
    // Read the warm book before any other reader can evict its slot.
    let actual = read(&book, OVERLAY);
    assert_eq!(actual, read(&cold, OVERLAY));
    let shown: Value = serde_json::from_slice(&actual).unwrap();
    assert_eq!(shown["shapes"][0]["opacity"], json!(0.75));
}

#[test]
fn only_one_warm_redraw_is_projected_between_reads() {
    let (mut book, seed, ink, old) = setup("ab");
    let mut a = old.clone();
    a["shapes"][0]["opacity"] = json!(0.25);
    a["shapes"][0]["opacityVersion"] = json!({"actor":"web","ts":20});
    let one = concurrent(&book, 2, 20, &ink, None, &old, Some(&a));
    let mut cold = log();
    accept(&mut cold, &seed);
    accept(&mut cold, &one);
    let mut b = a.clone();
    b["shapes"][0]["opacity"] = json!(0.75);
    b["shapes"][0]["opacityVersion"] = json!({"actor":"web","ts":30});
    let two = concurrent(&cold, 3, 30, &ink, None, &a, Some(&b));
    accept(&mut cold, &two);
    assert!(book.pending().is_empty());
    FINISHES.set(0);
    accept(&mut book, &one);
    accept(&mut book, &two);
    assert_eq!(FINISHES.get(), 1);
    #[cfg(unix)]
    ROW_WRITES.set(0);
    let visible = read(&book, OVERLAY);
    assert_eq!(FINISHES.get(), if cfg!(unix) { 1 } else { 2 });
    #[cfg(unix)]
    assert_eq!(ROW_WRITES.get(), 1, "only the last changed row");
    assert_eq!(visible, read(&cold, OVERLAY));
}

#[test]
fn small_overlay_backlog_waits_for_one_display() {
    let (mut book, _, ink, old) = setup("ab");
    let mut page = old.clone();
    let mut other = drawing("x", &[], 10)["shapes"][0].take();
    other["shapeId"] = json!("shape:other");
    other["props"]["text"] = json!("x".repeat(65536));
    page["shapes"].as_array_mut().unwrap().push(other);
    let added = concurrent(&book, 2, 20, &ink, None, &old, Some(&page));
    accept(&mut book, &added);
    let mut writer = book.clone();
    let mut backlog = vec![];
    for i in 3..8 {
        let mut next = page.clone();
        next["shapes"][0]["opacity"] = json!(f64::from(i) / 10.);
        next["shapes"][0]["opacityVersion"] = json!({"actor":"web","ts":10*i});
        let edit = concurrent(
            &writer,
            i,
            u64::from(10 * i),
            &ink,
            None,
            &page,
            Some(&next),
        );
        accept(&mut writer, &edit);
        backlog.push(edit);
        page = next;
    }
    assert!(book.pending().is_empty());
    FINISHES.set(0);
    for edit in &backlog {
        accept(&mut book, edit);
    }
    assert_eq!(FINISHES.get(), 0);
    let actual = read(&book, OVERLAY);
    assert_eq!(FINISHES.get(), 1);
    assert_eq!(actual, read(&writer, OVERLAY));
}

#[test]
fn missing_observed_save_cannot_trigger_a_speculative_projection() {
    let (mut book, _, ink, old) = setup("ab");
    let mut writer = book.clone();
    let mut a = old.clone();
    a["shapes"][0]["opacity"] = json!(0.125);
    a["shapes"][0]["opacityVersion"] = json!({"actor":"one","ts":20});
    let one = concurrent(&writer, 2, 20, &ink, None, &old, Some(&a));
    accept(&mut writer, &one);
    let mut b = a.clone();
    b["shapes"][0]["browserIndex"] = json!("b1");
    b["shapes"][0]["browserIndexVersion"] = json!({"actor":"two","ts":30});
    let two = concurrent(&writer, 3, 30, &ink, None, &a, Some(&b));
    accept(&mut writer, &two);
    assert!(book.pending().is_empty());
    FINISHES.set(0);
    accept(&mut book, &two);
    assert!(!book.waiting.is_empty());
    assert_eq!(FINISHES.get(), 0);
    accept(&mut book, &one);
    assert!(book.waiting.is_empty());
    assert_eq!(read(&book, OVERLAY), read(&writer, OVERLAY));
}

#[test]
fn later_rank_without_the_displayed_edit_waits_for_normal_replay() {
    let (mut book, _, ink, old) = setup("ab");
    let mut a = old.clone();
    a["shapes"][0]["opacity"] = json!(0.125);
    a["shapes"][0]["opacityVersion"] = json!({"actor":"one","ts":20});
    let one = concurrent(&book, 2, 20, &ink, None, &old, Some(&a));
    let mut b = old.clone();
    b["shapes"][0]["browserIndex"] = json!("b1");
    b["shapes"][0]["browserIndexVersion"] = json!({"actor":"two","ts":30});
    // Both writers saw the seed only. Arrival order alone is insufficient.
    let two = concurrent(&book, 3, 30, &ink, None, &old, Some(&b));
    accept(&mut book, &one);
    assert!(book.pending().is_empty());
    FINISHES.set(0);
    accept(&mut book, &two);
    assert_eq!(FINISHES.get(), 0);
    EDITS.set(0);
    let actual: Value = serde_json::from_slice(&read(&book, OVERLAY)).unwrap();
    assert_eq!(EDITS.get(), 1, "the concurrent edit must still be resolved");
    assert_eq!(FINISHES.get(), usize::from(!cfg!(unix)));
    assert_eq!(actual["shapes"][0]["opacity"], json!(0.125));
    assert_eq!(actual["shapes"][0]["browserIndex"], json!("b1"));
}

#[test]
fn a_finished_reader_releases_the_expanded_page_even_if_the_book_remains_open() {
    let (book, ..) = setup("ab");
    let book = std::thread::spawn(move || {
        read(&book, OVERLAY);
        assert!(book.drawing.0.lock().unwrap().is_some());
        book
    })
    .join()
    .unwrap();
    assert!(book.drawing.0.lock().unwrap().is_none());
    assert!(book.pending().is_empty());
}

#[test]
fn late_assignment_between_visible_ranks_rebuilds_the_exact_selected_drawing() {
    let (mut book, seed, ink, old) = setup("ab");
    let mut order = old.clone();
    order["shapes"][0]["browserIndex"] = json!("b1");
    order["shapes"][0]["browserIndexVersion"] = json!({"actor":"order","ts":40});
    let last = concurrent(&book, 3, 40, &ink, None, &old, Some(&order));
    let mut style = old.clone();
    style["shapes"][0]["opacity"] = json!(0.25);
    style["shapes"][0]["opacityVersion"] = json!({"actor":"style","ts":20});
    let missing = concurrent(&book, 2, 20, &ink, None, &old, Some(&style));
    accept(&mut book, &last);
    let before = read(&book, OVERLAY);
    let old_tip = book.have();
    let copy = book.clone();
    copy.cache.borrow_mut().clear();
    assert!(copy.drawing.0.lock().unwrap().is_none());
    accept(&mut book, &missing);
    let after = read(&book, OVERLAY);
    assert_ne!(after, before);
    let mut cold = log();
    for p in [&seed, &missing, &last] {
        accept(&mut cold, p);
    }
    assert_eq!(read(&cold, OVERLAY), after);
    // Alternate frozen and live views without relying on the outer file cache.
    let path = &book.paths[OVERLAY];
    for at in [None, Some(old_tip.as_slice()), None] {
        let result = fold(&book, OVERLAY, path, at, at).unwrap();
        assert_eq!(&result.bytes, if at.is_some() { &before } else { &after });
    }
    assert_eq!(read(&copy, OVERLAY), before);
    assert!(book.drawing.0.lock().unwrap().is_none());
}

#[test]
fn received_legacy_style_cannot_retain_an_oversized_drawing() {
    let (mut book, _, ink, prior) = setup("a");
    let mut styled = prior.clone();
    // A legacy donor has only an object stamp. Independent presentation
    // fields must each keep that donor's stamp after merging.
    let row = &mut styled["shapes"][0];
    row["version"] = json!({"ts": 20, "actor": "w".repeat((1 << 20) + 1)});
    row["opacity"] = json!(0.5);
    row["browserIndex"] = json!("b1");
    assert!(prior.to_string().len() + styled.to_string().len() < 2 << 20);
    let signed = concurrent(&book, 2, 20, &ink, None, &prior, Some(&styled));
    assert!(book.pending().is_empty());
    assert!(book.drawing.0.lock().unwrap().is_some());
    accept(&mut book, &signed);
    // Check immediately. Reading the new display would enforce the ordinary
    // size limit and could mask an oversized intermediate cache entry.
    let retained = book
        .drawing
        .0
        .lock()
        .unwrap()
        .as_ref()
        .map(|r| r.drawing.finish(None).unwrap().bytes.len());
    let display = read(&book, OVERLAY);
    assert!(display.len() > 2 << 20);
    let actual: Value = serde_json::from_slice(&display).unwrap();
    for field in ["opacityVersion", "browserIndexVersion"] {
        assert_eq!(actual["shapes"][0][field], styled["shapes"][0]["version"]);
    }
    assert!(
        retained.is_none_or(|bytes| bytes <= 2 << 20),
        "{retained:?}"
    );
}

#[test]
fn three_redraws_and_a_style_keep_one_intact_render_and_unrelated_ink() {
    let (base, seed, ink, overlay) = setup("ab");
    let update = |who, when, one, two, text| {
        concurrent(
            &base,
            who,
            when,
            &ink,
            Some(&page(&ink, &[14, 15], &[(one, None), (two, None)])),
            &overlay,
            Some(&drawing(text, &[one, two], who)),
        )
    };
    let a = update(2, 20, 21, 22, "ax");
    let b = update(3, 30, 31, 32, "by");
    let c = update(4, 40, 41, 42, "cz");
    let mut style = overlay.clone();
    style["shapes"][0]["opacity"] = 0.25.into();
    style["shapes"][0]["opacityVersion"] = json!({"actor":"brush","ts":90});
    let d = concurrent(&base, 5, 35, &ink, None, &overlay, Some(&style));
    let out = converges(&seed, &[&a, &b, &c, &d], &[16, 41, 42]);
    assert_eq!(out["shapes"][0]["props"]["text"], "cz");
    assert_eq!(out["shapes"][0]["opacity"], 0.25);
    assert_eq!(
        out["shapes"][0]["opacityVersion"],
        style["shapes"][0]["opacityVersion"]
    );
}

#[test]
fn a_concurrent_erasure_of_a_reused_prefix_selects_an_intact_projection() {
    let (base, seed, ink, overlay) = setup("ab");
    let full = page(&ink, &[14, 15], &[(21, None), (22, None)]);
    let partial = page(&ink, &[15], &[(31, None)]);
    let a = concurrent(
        &base,
        2,
        20,
        &ink,
        Some(&full),
        &overlay,
        Some(&drawing("xy", &[21, 22], 20)),
    );
    let b = concurrent(
        &base,
        3,
        30,
        &ink,
        Some(&partial),
        &overlay,
        Some(&drawing("az", &[14, 31], 30)),
    );
    let out = converges(&seed, &[&a, &b], &[16, 21, 22]);
    assert_eq!(out["shapes"][0]["props"]["text"], "xy");
}

#[test]
fn competing_moves_follow_the_native_winner_even_when_published_earlier() {
    let (base, seed, ink, overlay) = setup("a");
    let movement = |who, ms, id, index: &str| {
        let mut moved = drawing("a", &[id], 10);
        moved["shapes"][0]["browserIndex"] = index.into();
        let next = page(&ink, &[14], &[(id, Some(14))]);
        concurrent(&base, who, ms, &ink, Some(&next), &overlay, Some(&moved))
    };
    let a = movement(2, 20, 41, "a4");
    let b = movement(3, 30, 31, "a3");
    let out = converges(&seed, &[&a, &b], &[15, 16, 41]);
    assert_eq!(out["shapes"][0]["rendered"][0]["items"][0]["clock"], 41);
}

#[test]
fn partial_moves_on_different_glyphs_keep_both_placements() {
    let (base, seed, ink, overlay) = setup("ab");
    let drag = |who, time, from, to, x: f32| {
        let mut moved = page(&ink, &[from], &[(to, Some(from))]);
        let pos = moved
            .windows(4)
            .rposition(|n| n == 30f32.to_le_bytes())
            .unwrap();
        moved[pos..pos + 4].copy_from_slice(&x.to_le_bytes());
        concurrent(&base, who, time, &ink, Some(&moved), &overlay, None)
    };
    for (left, right) in [(20, 30), (30, 20)] {
        let a = drag(2, left, 14, 41, 256.);
        let b = drag(3, right, 15, 42, 127.);
        let out = converges(&seed, &[&a, &b], &[16, 41, 42]);
        let shape = &out["shapes"][0];
        assert_eq!(shape["state"], "detached");
        assert_eq!(shape["props"]["text"], "ab");
        assert_eq!(shape["rendered"][0]["items"][0]["clock"], 41);
        assert_eq!(shape["rendered"][1]["items"][0]["clock"], 42);
    }
}

#[test]
fn two_native_erasures_can_shorten_a_label_together() {
    let (base, seed, ink, overlay) = setup("abc");
    let erase = |who, ms, clock| {
        concurrent(
            &base,
            who,
            ms,
            &ink,
            Some(&page(&ink, &[clock], &[])),
            &overlay,
            None,
        )
    };
    let a = erase(2, 20, 15);
    let b = erase(3, 30, 16);
    let out = converges(&seed, &[&a, &b], &[14]);
    assert_eq!(out["shapes"][0]["props"]["text"], "a");
    assert_eq!(out["shapes"][0]["rendered"].as_array().unwrap().len(), 1);
}

#[test]
fn stale_redraw_after_keep_as_ink_cannot_erase_the_released_marks() {
    let (base, seed, ink, overlay) = setup("a");
    let released = json!({"shapes":[],"tombstones":{"shape:label":{"ts":20,"actor":"web"}}});
    let a = concurrent(&base, 2, 20, &ink, None, &overlay, Some(&released));
    let late = page(&ink, &[], &[(31, None)]);
    let b = concurrent(
        &base,
        3,
        30,
        &ink,
        Some(&late),
        &overlay,
        Some(&drawing("b", &[31], 30)),
    );
    assert_eq!(converges(&seed, &[&a, &b], &[14, 15, 16]), released);
}

#[test]
fn a_claim_on_the_wrong_layer_is_not_a_usable_binding() {
    let (base, seed, ink, mut overlay) = setup("a");
    let before = overlay.clone();
    overlay["shapes"][0]["layer"] = json!({"authorUuid":null,"clock":29});
    let bad = concurrent(&base, 2, 30, &ink, None, &before, Some(&overlay));
    let mut dst = log();
    accept(&mut dst, &seed);
    accept(&mut dst, &bad);
    assert_eq!(dst.read("", OVERLAY, |_| Err("missing")), Err(UNREADABLE));
    assert_eq!(ink::live_lines(&read(&dst, INK)).unwrap().len(), 3);
}

// Prepare a paired browser/native save, including precomputed tablet
// projections received from a local journal. Exercise the same validation
// that runs before an outgoing package is signed.
fn paired(
    log: &Log,
    before: &[u8],
    after: &[u8],
    original: &Value,
    proposed: &Value,
) -> R<Package> {
    let mut changes = Batch::default();
    put(&mut changes, INK, Some(before), after);
    put(
        &mut changes,
        OVERLAY,
        Some(original.to_string().as_bytes()),
        proposed.to_string().as_bytes(),
    );
    log.prepare(
        crate::log::WriteContext::new(&[6; 32], 1, (0, 0), 70, 0),
        "edit",
        changes,
    )
}

#[test]
fn a_precomputed_partial_erase_accepts_only_the_correct_shape_and_native_claims() {
    let (base, seed, ink, original) = setup("abc");
    let after = page(&ink, &[15], &[]);
    let projected =
        crate::overlay::reconcile_overlay(&ink, &after, original.to_string().as_bytes()).unwrap();
    let mut edited: Value = serde_json::from_slice(&projected).unwrap();
    let label = &mut edited["shapes"][0];
    assert_eq!(label["state"], "detached");
    label["x"] = json!(0.0);
    label["opacity"] = json!(0.4);
    label["opacityVersion"] = json!({"ts":11,"actor":"a"});
    label["browserIndex"] = json!("a2");
    label["browserIndexVersion"] = json!({"ts":12,"actor":"b"});
    let mut peer = drawing("peer", &[], 15)["shapes"][0].take();
    peer["shapeId"] = json!("shape:peer");
    edited["shapes"].as_array_mut().unwrap().push(peer);
    let save = paired(&base, &ink, &after, &original, &edited).unwrap();
    let merged = converges(&seed, &[&save], &[14, 16]);
    assert_eq!(merged["shapes"][0]["opacity"], 0.4);
    assert_eq!(merged["shapes"][0]["browserIndex"], "a2");
    assert_eq!(merged["shapes"][0]["state"], "detached");
    assert_eq!(merged["shapes"][1]["props"]["text"], "peer");

    for (field, value) in [
        ("x", json!(5)),
        ("rotation", json!(0.1)),
        ("props", json!({"text":"different"})),
        ("rendered", json!([])),
        ("poseVersion", json!({"ts":12,"actor":"c"})),
        ("propsVersion", json!({"ts":12,"actor":"c"})),
        ("shapeId", json!("shape:new")),
        ("state", json!("live")),
        ("opacity", json!(2)),
        ("propsVersion", json!({"ts":12})),
        ("poseVersion", json!({"ts":12})),
    ] {
        let mut invalid = edited.clone();
        invalid["shapes"][0][field] = value;
        assert!(
            paired(&base, &ink, &after, &original, &invalid).is_err(),
            "{field}"
        );
    }
    let mut invalid = edited.clone();
    invalid["shapes"][0]["rendered"][0]["items"][0]["clock"] = json!(16);
    assert!(paired(&base, &ink, &after, &original, &invalid).is_err());
    edited["tombstones"] = json!({"shape:label":{"ts":1,"actor":"a"}});
    assert!(paired(&base, &ink, &after, &original, &edited).is_err());
}

fn translated(ink: &[u8], from: u8, to: u8, x: f32) -> Vec<u8> {
    let mut out = page(ink, &[from], &[(to, Some(14))]);
    let pos = out
        .windows(4)
        .rposition(|n| n == 30f32.to_le_bytes())
        .unwrap();
    out[pos..pos + 4].copy_from_slice(&x.to_le_bytes());
    out
}

#[test]
fn accumulated_translation_rounding_must_still_explain_every_sample() {
    let mut base = log();
    let ink = page(
        &ink::empty_page(AUTHOR).unwrap(),
        &[],
        &[(14, None), (15, None), (16, None)],
    );
    let mut original = drawing("a", &[14], 10);
    original["shapes"][0]["x"] = json!(0.04);
    let mut changes = Batch::default();
    put(&mut changes, INK, None, &ink);
    put(&mut changes, OVERLAY, None, original.to_string().as_bytes());
    let seed = save(&base, 1, 10, changes);
    accept(&mut base, &seed);
    let step = translated(&ink, 14, 41, 256.);
    let end = translated(&step, 41, 42, 482.);
    let prior = original.to_string();
    let first = crate::overlay::reconcile_overlay(&ink, &step, prior.as_bytes()).unwrap();
    let stages = crate::overlay::reconcile_overlay(&step, &end, &first).unwrap();
    let once = crate::overlay::reconcile_overlay(&ink, &end, prior.as_bytes()).unwrap();
    assert_ne!(once, stages);
    let staged: Value = serde_json::from_slice(&stages).unwrap();
    let exact: Value = serde_json::from_slice(&once).unwrap();
    let valid = paired(&base, &ink, &end, &original, &staged).unwrap();
    assert!(paired(&base, &ink, &end, &original, &exact).is_ok());
    let out = converges(&seed, &[&valid], &[15, 16, 42]);
    assert_eq!(out["shapes"][0]["x"], staged["shapes"][0]["x"]);
    assert_eq!(out["shapes"][0]["state"], "live");
    for (field, value) in [
        ("x", json!(288.041)),
        ("rotation", json!(1e-10)),
        ("poseVersion", json!({"ts":20,"actor":"other"})),
        ("props", json!({"text":"other"})),
    ] {
        let mut invalid = staged.clone();
        invalid["shapes"][0][field] = value;
        assert!(
            paired(&base, &ink, &end, &original, &invalid).is_err(),
            "{field}"
        );
    }
}

#[test]
fn separate_erases_never_auto_reattach_an_identical_shortened_label() {
    let (base, seed, ink, original) = setup("abc");
    let interior = page(&ink, &[15], &[]);
    let end = page(&ink, &[15, 16], &[]);
    let hole = concurrent(&base, 2, 20, &ink, Some(&interior), &original, None);
    let mut branch = log();
    accept(&mut branch, &seed);
    accept(&mut branch, &hole);
    let prior: Value = serde_json::from_slice(&read(&branch, OVERLAY)).unwrap();
    assert_eq!(prior["shapes"][0]["state"], "detached");
    let trimmed = concurrent(&branch, 3, 40, &interior, Some(&end), &prior, None);
    for time in [30, 50] {
        let all = concurrent(&base, 4, time, &ink, Some(&end), &original, None);
        let out = converges(&seed, &[&hole, &trimmed, &all], &[14]);
        assert_eq!(out["shapes"][0]["state"], "detached");
        assert_eq!(out["shapes"][0]["props"]["text"], "a");
    }
}

#[test]
fn opacity_can_follow_a_partial_erase_but_never_undo_a_release() {
    let (base, seed, ink, original) = setup("abc");
    let mut edit = original.clone();
    edit["shapes"][0]["version"] = json!({"ts":20,"actor":"legacy"});
    edit["shapes"][0]["opacity"] = json!(0.4);
    let erase = concurrent(
        &base,
        2,
        30,
        &ink,
        Some(&page(&ink, &[15], &[])),
        &original,
        None,
    );
    let released = json!({"shapes":[],"tombstones":{"shape:label":{"ts":30,"actor":"b"}}});
    let keep = concurrent(&base, 3, 30, &ink, None, &original, Some(&released));
    for time in [20, 40] {
        let style = concurrent(&base, 4, time, &ink, None, &original, Some(&edit));
        let out = converges(&seed, &[&erase, &style], &[14, 16]);
        let s = &out["shapes"][0];
        assert_eq!(s["state"], "detached");
        assert_eq!(s["opacity"], 0.4);
        assert_eq!(s["opacityVersion"], edit["shapes"][0]["version"]);
        assert_eq!(s["version"], original["shapes"][0]["version"]);
        assert_eq!(converges(&seed, &[&keep, &style], &[14, 15, 16]), released);
    }
    assert!(paired(&base, &ink, &ink, &original, &json!({"shapes":[]})).is_err());
}

#[test]
fn independent_order_and_opacity_survive_a_redraw_preserving_browser_prop_order() {
    let (base, seed, ink, original) = setup("ab");
    let mut order = original.clone();
    order["shapes"][0]["browserIndex"] = json!("a5");
    order["shapes"][0]["browserIndexVersion"] = json!({"ts":20,"actor":"order"});
    let mut opacity = original.clone();
    opacity["shapes"][0]["opacity"] = json!(0.4);
    opacity["shapes"][0]["opacityVersion"] = json!({"ts":21,"actor":"opacity"});
    let index = concurrent(&base, 2, 20, &ink, None, &original, Some(&order));
    let fade = concurrent(&base, 3, 30, &ink, None, &original, Some(&opacity));
    let mut redraw = drawing("xy", &[31, 32], 40);
    redraw["shapes"][0]["x"] = json!(25);
    redraw["shapes"][0]["propsVersion"] = json!({"ts":30,"actor":"writer"});
    redraw["shapes"][0]["poseVersion"] = json!({"ts":40,"actor":"writer"});
    let props = r#"{"z":1,"a":2}"#;
    let bytes = redraw.to_string().replace(r#"{"text":"xy"}"#, props);
    let after = page(&ink, &[14, 15], &[(31, None), (32, None)]);
    let mut changes = Batch::default();
    put(&mut changes, INK, Some(&ink), &after);
    put(
        &mut changes,
        OVERLAY,
        Some(original.to_string().as_bytes()),
        bytes.as_bytes(),
    );
    let geometry = save(&base, 4, 40, changes);
    let out = converges(&seed, &[&geometry, &index, &fade], &[16, 31, 32]);
    let shape = &out["shapes"][0];
    for field in ["propsVersion", "poseVersion", "x", "rendered"] {
        assert_eq!(shape[field], redraw["shapes"][0][field]);
    }
    for field in ["browserIndex", "browserIndexVersion"] {
        assert_eq!(shape[field], order["shapes"][0][field]);
    }
    for field in ["opacity", "opacityVersion"] {
        assert_eq!(shape[field], opacity["shapes"][0][field]);
    }
    let mut merged = log();
    for p in [&seed, &fade, &index, &geometry] {
        accept(&mut merged, p);
    }
    let bytes = read(&merged, OVERLAY);
    assert_eq!(
        Overlay::read(Some(&bytes)).unwrap().shapes[0].props.get(),
        props
    );
}

#[test]
fn equal_browser_stamps_are_resolved_by_original_save_rank() {
    let (base, seed, ink, original) = setup("ab");
    let paint = |who, time, start, text: &str, order: &str| {
        let mut shape = drawing(text, &[start, start + 1], 20);
        shape["shapes"][0]["x"] = json!(start);
        shape["shapes"][0]["browserIndex"] = json!(order);
        concurrent(
            &base,
            who,
            time,
            &ink,
            Some(&page(&ink, &[14, 15], &[(start, None), (start + 1, None)])),
            &original,
            Some(&shape),
        )
    };
    // V3 browser stamps can coincide across profiles. Ranking the signed
    // saves selects one complete render, independent of network delivery.
    let a = paint(2, 20, 21, "ab", "a2");
    let b = paint(3, 30, 31, "cd", "a3");
    let winner = converges(&seed, &[&a, &b], &[16, 31, 32]);
    let shape = &winner["shapes"][0];
    assert_eq!(shape["props"]["text"], "cd");
    assert_eq!(shape["x"], 31);
    assert_eq!(shape["browserIndex"], "a3");
}

#[test]
fn a_new_lifetime_does_not_inherit_any_old_order_or_opacity() {
    let (base, seed, ink, original) = setup("a");
    let mut stale = original.clone();
    stale["shapes"][0]["browserIndex"] = json!("a5");
    stale["shapes"][0]["browserIndexVersion"] = json!({"ts":90,"actor":"stale"});
    stale["shapes"][0]["opacity"] = json!(0.5);
    stale["shapes"][0]["opacityVersion"] = json!({"ts":90,"actor":"stale"});
    let edit = concurrent(&base, 2, 90, &ink, None, &original, Some(&stale));
    let erased = page(&ink, &[14], &[]);
    let tomb = json!({"shapes":[],"tombstones":{"shape:label":{"ts":20,"actor":"web"}}});
    let gone = concurrent(&base, 3, 20, &ink, Some(&erased), &original, Some(&tomb));
    let mut branch = log();
    accept(&mut branch, &seed);
    accept(&mut branch, &gone);
    let new = page(&erased, &[], &[(21, None)]);
    let mut recreated = drawing("b", &[21], 30);
    recreated["tombstones"] = tomb["tombstones"].clone();
    recreated["shapes"][0]
        .as_object_mut()
        .unwrap()
        .remove("browserIndex");
    let restore = concurrent(&branch, 4, 30, &erased, Some(&new), &tomb, Some(&recreated));
    assert_eq!(
        converges(&seed, &[&gone, &restore, &edit], &[15, 16, 21]),
        recreated
    );
}

#[test]
fn a_native_erase_cannot_assign_the_old_label_to_an_unrelated_live_stroke() {
    let (base, _, ink, original) = setup("a");
    let after = page(&ink, &[14], &[]);
    let forged = drawing("a", &[15], 10);
    assert!(paired(&base, &ink, &after, &original, &forged).is_err());
}

#[test]
fn raw_browser_props_require_valid_unicode() {
    let shape = drawing("placeholder", &[], 1).to_string();
    let valid = |escaped: &str| {
        let bytes = shape.replace(r#""placeholder""#, escaped);
        Update::capture(None, bytes.as_bytes(), false).is_ok()
    };
    assert!(!valid(r#""\uD800""#));
    assert!(valid(r#""\uD800\uDC00""#));
}

#[cfg(unix)]
#[test]
fn individual_signed_rows_can_exceed_the_sheet_depth_once_assembled() -> std::io::Result<()> {
    let (mut writer, seed, ink, initial) = setup("a");
    let next = page(&ink, &[], &[(17, None)]);
    let advance = concurrent(&writer, 2, 20, &ink, Some(&next), &initial, None);
    accept(&mut writer, &advance);

    for tombstone in [true, false] {
        for depth in [3, 126] {
            let valid = depth == 3;
            let nested = format!("{}1{}", "[".repeat(depth), "]".repeat(depth));
            let key = "shape:added";
            let mut row = Record::default();
            if tombstone {
                row.deleted = Some(format!(r#"{{"ts":30,"actor":"web","extra":{nested}}}"#));
            } else {
                let mut shape = drawing("x", &[15], 30)["shapes"][0].take();
                shape["shapeId"] = key.into();
                let raw = shape.to_string();
                row.shape = Some(format!(r#"{{"extra":{nested},{}"#, &raw[1..]));
            }
            // An older writer can supply the field directly. Its signed
            // record is readable alone, two levels shallower than the sheet.
            let update = Update {
                force: false,
                edits: BTreeMap::from([(key.into(), (Record::default(), row))]),
            };
            update.validate().unwrap();
            let mut batch = Batch::default();
            batch
                .captured_ink
                .insert(OVERLAY.into(), Change::Shapes(update));
            let edit = save(&writer, 3, 30, batch);
            let dir = tempfile::tempdir()?;
            let open = || crate::Journal::open(dir.path(), Vault::new(&[6; 16], &[2; 32]).unwrap());
            let mut j = open()?;
            for p in [&seed, &advance] {
                j.receive(&p.save, &p.objects)?;
            }
            assert!(j.pending_keys().is_empty());
            assert!(j.log().checked_current_overlay(OVERLAY));
            j.receive(&edit.save, &edit.objects)?;
            let check = |j: &crate::Journal| {
                assert_eq!(j.pending_keys().contains(INK), !valid);
                assert_eq!(j.check_page("", AUTHOR).is_ok(), valid);
                assert_eq!(read(j.log(), INK), read(&writer, INK));
                if !valid {
                    assert!(!j.log().checked_current_overlay(OVERLAY));
                }
                let sheet = read(j.log(), OVERLAY);
                let page = Overlay::read(Some(&sheet));
                assert_eq!(page.is_some(), valid);
                if valid {
                    let page = page.unwrap();
                    assert_eq!(page.tombstones.contains_key(key), tombstone);
                    assert_eq!(page.shapes.iter().any(|s| s.id == key), !tombstone);
                }
            };
            check(&j);
            drop(j);
            check(&open()?);
        }
    }
    Ok(())
}

#[test]
fn archived_label_cannot_claim_a_main_stroke() {
    let derive = |archived: bool, erase: u8| {
        let (mut main, _, ink, overlay) = setup("a");
        if archived {
            let mut archive = Batch::default();
            archive.import(&"1".repeat(64), [7; 32], [3; 32]).unwrap();
            archive.named_draft = Some("legacy".into());
            let draft = drawing("x", &[15], 20);
            put(
                &mut archive,
                OVERLAY,
                Some(overlay.to_string().as_bytes()),
                draft.to_string().as_bytes(),
            );
            let saved = main
                .prepare(
                    crate::log::WriteContext::new(&[2; 32], 1, (0, 0), 20, 0),
                    "import",
                    archive,
                )
                .unwrap();
            accept(&mut main, &saved);
            let other = main
                .read(&saved.save.commitment, OVERLAY, |_| Err("missing"))
                .unwrap()
                .unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&other).unwrap()["shapes"][0]["props"]["text"],
                "x"
            );
        }
        let next = page(&ink, &[erase], &[]);
        let edit = concurrent(&main, 3, 30, &ink, Some(&next), &overlay, None);
        accept(&mut main, &edit);
        assert!(main.pending().is_empty());
        (read(&main, INK), read(&main, OVERLAY))
    };
    // Only stroke 14 belongs to the label on Main.
    for erase in [15, 14, 16] {
        assert_eq!(derive(false, erase), derive(true, erase));
    }
}

// A v3 writer that could not materialize the native page still signed the
// native delta. It never reached the derived overlay update in follow_lines.
#[test]
fn signed_tablet_erase_without_an_overlay_delta_replays_in_both_orders() {
    let blank = ink::empty_page(AUTHOR).unwrap();
    let old_live = page(&blank, &[], &[(14, None)]);
    let before_live = page(&blank, &[], &[(14, None), (15, None), (16, None)]);
    let before = page(&before_live, &[14], &[]);
    let append = |mut out: Vec<u8>| {
        for (id, left, right, len) in [(15, 14, 0, 2), (17, 16, 14, 1)] {
            out.extend([17, 0, 0, 0, 0, 0, 2, 5]);
            out.extend([0x1f, 0, 11, 0x2f, 1, id, 0x3f, 1, left]);
            out.extend([0x4f, u8::from(right != 0), right, 0x54, len, 0, 0, 0]);
        }
        out
    };
    let after = append(page(&old_live, &[14], &[]));
    let mut base = log();
    let original = drawing("ab", &[15, 16], 10);
    let mut first = Batch::default();
    put(&mut first, INK, None, &before);
    put(&mut first, OVERLAY, None, original.to_string().as_bytes());
    let seed = save(&base, 1, 10, first);
    accept(&mut base, &seed);
    assert!(base.pending().is_empty());
    let delta = ink::native_changes(Some(&before), &after).unwrap();
    // The browser fixture makes the same unchanged predecessor live on
    // both sides of the capture to exercise the legacy writer path.
    // Projection fails locally but that row is not in the signed delta.
    assert_eq!(
        ink::native_changes(Some(&before_live), &append(old_live)),
        Some(delta.clone())
    );
    let mut native_only = Batch::default();
    native_only
        .captured_ink
        .insert(INK.into(), Change::Native(delta));
    // An explicit simultaneous overlay edit cannot become a missing
    // update just because the native part also contains an erase.
    let mut paired = native_only.clone();
    let mut edited = original.clone();
    edited["shapes"][0]["opacity"] = json!(0.5);
    edited["shapes"][0]["opacityVersion"] = json!({"ts":20,"actor":"web"});
    put(
        &mut paired,
        OVERLAY,
        Some(original.to_string().as_bytes()),
        edited.to_string().as_bytes(),
    );
    let mut ambiguous = base.clone();
    accept(&mut ambiguous, &save(&base, 7, 20, paired));
    assert_eq!(
        ambiguous.read("", OVERLAY, |_| Err("missing")),
        Err(UNREADABLE)
    );
    let stale = save(&log(), 8, 20, native_only.clone());
    let old_writer = save(&base, 2, 20, native_only);
    let current = concurrent(&base, 3, 21, &before, Some(&after), &original, None);
    let reference = converges(&seed, &[&current], &[]);
    let replay = converges(&seed, &[&old_writer], &[]);
    assert_eq!(reference, replay);
    assert_eq!(replay["shapes"], json!([]));
    let offline = page(&before, &[], &[(25, None)]);
    let unrelated = concurrent(&base, 4, 22, &before, Some(&offline), &original, None);
    assert_eq!(converges(&seed, &[&old_writer, &unrelated], &[25]), replay);

    // A signature on that exact same delta is insufficient if the writer
    // never saw the binding. A missing receipt also cannot be guessed.
    let mut blind = base.clone();
    accept(&mut blind, &stale);
    assert_eq!(blind.read("", OVERLAY, |_| Err("missing")), Err(UNREADABLE));
    let mut later = log();
    accept(&mut later, &old_writer);
    assert!(!later.waiting.is_empty());
    accept(&mut later, &seed);
    assert!(later.waiting.is_empty());
    assert_eq!(
        later
            .read(&seed.save.commitment, OVERLAY, |_| Err("missing"))
            .unwrap()
            .unwrap(),
        read(&base, OVERLAY)
    );
    assert_eq!(
        later
            .read(&seed.save.commitment, INK, |_| Err("missing"))
            .unwrap()
            .unwrap(),
        read(&base, INK)
    );

    // A fresh redraw can reuse the browser ID with a new native placement.
    let erased = read(&later, INK);
    let redrawn = page(&erased, &[], &[(26, None)]);
    let mut next = drawing("c", &[26], 30);
    next["tombstones"] = replay["tombstones"].clone();
    let recreate = concurrent(&later, 5, 30, &erased, Some(&redrawn), &replay, Some(&next));
    assert_eq!(converges(&seed, &[&old_writer, &recreate], &[26]), next);
}

#[test]
fn compact_retirements_preserve_gaps_authors_and_releases() {
    let mut removed = Retired::default();
    let a = [1; 16];
    let b = [2; 16];
    let range = 0..748 * 100;
    removed.extend(range.clone().map(|n| (a, n)));
    assert_eq!(removed.0.len(), 1169);
    let mut expected: HashSet<_> = range.clone().map(|n| (a, n)).collect();
    for n in [
        0,
        1,
        63,
        64,
        65,
        127,
        128,
        748,
        65_535,
        u64::MAX - 1,
        u64::MAX,
    ] {
        for id in [(a, n), (b, n)] {
            removed.extend([id, id]);
            expected.insert(id);
        }
    }
    for n in range.clone().step_by(3) {
        removed.remove(&(a, n));
        expected.remove(&(a, n));
    }
    for n in range.chain([u64::MAX - 1, u64::MAX]) {
        for id in [(a, n), (b, n)] {
            assert_eq!(removed.contains(&id), expected.contains(&id));
            removed.remove(&id);
        }
    }
    assert!(removed.0.is_empty());
}

mod motion;

#[cfg(unix)]
#[test]
fn a_late_unrelated_predecessor_releases_the_waiting_overlay() -> std::io::Result<()> {
    let (mut base, seed, ink, label) = setup("a");
    let mut fields = Batch::default();
    put(&mut fields, "metadata", None, br#"{"visibleName":"Notes"}"#);
    let predecessor = save(&base, 2, 20, fields);
    accept(&mut base, &predecessor);
    let mut styled = label.clone();
    styled["shapes"][0]["opacity"] = json!(0.5);
    let style = concurrent(&base, 3, 30, &ink, None, &label, Some(&styled));
    accept(&mut base, &style);
    let dir = tempfile::tempdir()?;
    let open = || crate::Journal::open(dir.path(), Vault::new(&[6; 16], &[2; 32]).unwrap());
    let mut j = open()?;
    j.receive(&seed.save, &seed.objects)?;
    assert!(j.pending_keys().is_empty());
    j.receive(&style.save, &style.objects)?;
    let held = j.pending_keys();
    assert!(held.contains(OVERLAY) && held.contains(INK));
    assert!(j.check_page("", AUTHOR).is_err());

    j.receive(&predecessor.save, &predecessor.objects)?;
    assert!(j.log().pending().is_empty());
    assert_eq!(read(j.log(), OVERLAY), read(&base, OVERLAY));
    assert_eq!(read(j.log(), INK), read(&base, INK));
    j.check_page("", AUTHOR)?;
    let warm = j.pending_keys();
    drop(j);
    assert!(open()?.pending_keys().is_empty());
    assert!(warm.is_empty(), "held after predecessor arrived: {warm:?}");
    Ok(())
}

#[cfg(unix)]
#[test]
fn replacing_paper_rechecks_the_projected_links_even_without_an_ink_edit() -> std::io::Result<()> {
    for initially_valid in [false, true] {
        let (mut base, seed, ink, label) = setup("a");
        let mut files = Batch::default();
        put(&mut files, "pdf", None, b"first");
        let paper = save(&base, 2, 20, files);
        accept(&mut base, &paper);

        let linked = |valid: bool, ts: u8| {
            let mut page = label.clone();
            let target = if valid {
                json!("shape:label")
            } else {
                json!(42)
            };
            page["shapes"].as_array_mut().unwrap().push(json!({
                "shapeId": "shape:arrow", "kind": "arrow", "state": "live",
                "x": 8, "y": 1, "rotation": 0, "rendered": [], "renderRevision": "a",
                "version": {"ts": ts, "actor": "web"},
                "props": {"weftArrowLinks": [{"toId": target}]}
            }));
            page
        };
        let old = linked(initially_valid, 30);
        let original = concurrent(&base, 3, 30, &ink, None, &label, Some(&old));
        accept(&mut base, &original);

        // Both peers saw the same page. One edits only the link on the old
        // background, the other changes only the document's background.
        let edited = linked(!initially_valid, 40);
        let offline = concurrent(&base, 4, 40, &ink, None, &old, Some(&edited));
        let mut files = Batch::default();
        put(&mut files, "pdf", Some(b"first"), b"second");
        let replacement = save(&base, 5, 50, files);

        // A third peer saw the offline link and the original background,
        // but not the concurrent replacement. Its paper includes that link.
        let mut reviewed = base.clone();
        accept(&mut reviewed, &offline);
        let mut files = Batch::default();
        put(&mut files, "pdf", Some(b"first"), b"third");
        let restored = save(&reviewed, 6, 60, files);

        let dir = tempfile::tempdir()?;
        let open = || crate::Journal::open(dir.path(), Vault::new(&[6; 16], &[2; 32]).unwrap());
        let mut j = open()?;
        for p in [&seed, &paper, &original, &offline] {
            j.receive(&p.save, &p.objects)?;
        }
        assert!(j.log().pending().is_empty());
        assert_eq!(j.pending_keys().contains(INK), initially_valid);
        assert_eq!(j.check_page("", AUTHOR).is_ok(), !initially_valid);

        j.receive(&replacement.save, &replacement.objects)?;
        assert!(j
            .log()
            .separate_page(&offline.save.commitment, AUTHOR)
            .unwrap());
        assert_eq!(read(j.log(), OVERLAY), read(&base, OVERLAY));
        assert_eq!(read(j.log(), INK), read(&base, INK));
        assert!(j.log().pending().is_empty());
        assert_eq!(j.check_page("", AUTHOR).is_ok(), initially_valid);
        let warm = j.pending_keys();
        drop(j);
        let mut j = open()?;
        assert_eq!(warm, j.pending_keys(), "initially_valid={initially_valid}");

        j.receive(&restored.save, &restored.objects)?;
        assert!(!j
            .log()
            .separate_page(&offline.save.commitment, AUTHOR)
            .unwrap());
        assert_eq!(read(j.log(), OVERLAY), read(&reviewed, OVERLAY));
        assert_eq!(j.pending_keys().contains(INK), initially_valid);
        let resumed = j.pending_keys();
        drop(j);
        assert_eq!(resumed, open()?.pending_keys());
    }
    Ok(())
}

#[cfg(unix)]
#[test]
fn a_late_remap_rechecks_links_even_when_the_winning_catalogue_is_identical() -> std::io::Result<()>
{
    let map = |sheet: i32| {
        json!({"fileType":"pdf","pages":[AUTHOR],"redirectionPageMap":[sheet]})
            .to_string()
            .into_bytes()
    };
    let (first, other) = (map(0), map(2));
    let (mut base, seed, ink, label) = setup("a");
    let catalogue = |book: &Log, who: u8, old: Option<&[u8]>, next: &[u8]| {
        let mut changes = Batch::default();
        if old.is_none() {
            put(&mut changes, "pdf", None, b"same PDF");
        }
        put(&mut changes, "content", old, next);
        save(book, who, who as u64 * 10, changes)
    };
    let start = catalogue(&base, 2, None, &first);
    accept(&mut base, &start);
    let mut invalid = label.clone();
    invalid["shapes"][0]["kind"] = json!("arrow");
    invalid["shapes"][0]["props"] = json!({"weftArrowLinks":[{"toId":42}]});
    let offline = concurrent(&base, 3, 30, &ink, None, &label, Some(&invalid));
    let remap = catalogue(&base, 4, Some(&first), &other);
    let mut branch = base.clone();
    accept(&mut branch, &remap);
    let restore = catalogue(&branch, 5, Some(&other), &first);
    for updates in [[&restore, &remap], [&remap, &restore]] {
        let dir = tempfile::tempdir()?;
        let open = || crate::Journal::open(dir.path(), Vault::new(&[6; 16], &[2; 32]).unwrap());
        let mut j = open()?;
        for p in [&seed, &start, &offline] {
            j.receive(&p.save, &p.objects)?;
        }
        assert!(j.pending_keys().contains(INK));
        let original = read(j.log(), "content");
        for p in updates {
            j.receive(&p.save, &p.objects)?;
            let _ = j.pending_keys();
        }
        assert_eq!(read(j.log(), "content"), original);
        assert_eq!(
            j.log().separate_page(&offline.save.commitment, AUTHOR),
            Ok(true)
        );
        assert_eq!(read(j.log(), OVERLAY), read(&base, OVERLAY));
        j.check_page("", AUTHOR)?;
        let warm = j.pending_keys();
        drop(j);
        assert!(open()?.pending_keys().is_empty());
        assert!(warm.is_empty(), "{warm:?}");
    }
    Ok(())
}

#[cfg(unix)]
fn suffix_claim(before: &Value, id: &str, clock: u8) -> Value {
    let mut next = before.clone();
    let mut row = drawing("x", &[clock], 20)["shapes"][0].take();
    row["shapeId"] = json!(id);
    row["props"]["extra"] = json!([{"literal": "🖋, ]} shapes", "z": -0.0}]);
    next["shapes"].as_array_mut().unwrap().push(row);
    next
}

#[cfg(unix)]
#[test]
fn arrow_target_move_release_and_late_redraw_preserve_the_exact_native_page() -> std::io::Result<()>
{
    let (mut writer, seed, ink, label) = setup("a");
    let mut linked = suffix_claim(&label, "shape:arrow", 15);
    let arrow = &mut linked["shapes"][1];
    arrow["kind"] = "arrow".into();
    arrow["props"] = json!({"weftArrowLinks":[{"toId":"shape:label"}]});
    let added = page(&ink, &[], &[(17, None)]);
    let link = concurrent(&writer, 2, 20, &ink, Some(&added), &label, Some(&linked));
    accept(&mut writer, &link);
    let before = read(&writer, INK);
    let sheet = read(&writer, OVERLAY);
    let linked: Value = serde_json::from_slice(&sheet).unwrap();
    let after = translated(&before, 14, 41, 256.);
    let expected = crate::overlay::reconcile_overlay(&before, &after, &sheet).unwrap();
    let moved = concurrent(&writer, 3, 30, &before, Some(&after), &linked, None);
    accept(&mut writer, &moved);
    let native = read(&writer, INK);
    let prior: Value = serde_json::from_slice(&read(&writer, OVERLAY)).unwrap();
    let expected: Value = serde_json::from_slice(&expected).unwrap();
    assert_eq!(prior["shapes"], expected["shapes"]);
    assert_eq!(prior["shapes"][1]["state"], "detached");
    assert_eq!(prior["shapes"][1]["x"], 0);
    assert_eq!(prior["shapes"][1]["rendered"][0]["items"][0]["clock"], 41);
    let mut kept = prior.clone();
    kept["shapes"].as_array_mut().unwrap().remove(1);
    kept["tombstones"] = json!({"shape:label":{"ts":40,"actor":"web"}});
    let release = concurrent(&writer, 4, 40, &native, None, &prior, Some(&kept));
    // A different writer redrew the prior lifetime. Retire only 42, leaving
    // the released target at 41 as native ink and the arrow itself at 15.
    let mut stale = prior.clone();
    stale["shapes"][1] = drawing("x", &[42], 50)["shapes"][0].take();
    let late = concurrent(
        &writer,
        5,
        50,
        &native,
        Some(&page(&native, &[], &[(42, None)])),
        &prior,
        Some(&stale),
    );
    accept(&mut writer, &release);
    accept(&mut writer, &late);
    let native = read(&writer, INK);
    let mut recreated = kept.clone();
    recreated["shapes"]
        .as_array_mut()
        .unwrap()
        .push(drawing("b", &[43], 60)["shapes"][0].take());
    let create = concurrent(
        &writer,
        6,
        60,
        &native,
        Some(&page(&native, &[], &[(43, None)])),
        &kept,
        Some(&recreated),
    );
    let check = |j: &crate::Journal, expected: &Value, ids: &[u64]| -> std::io::Result<()> {
        assert!(j.pending_keys().is_empty());
        let native = read(j.log(), INK);
        let sheet = read(j.log(), OVERLAY);
        assert_eq!(serde_json::from_slice::<Value>(&sheet).unwrap(), *expected);
        assert_eq!(
            crate::overlay::reconcile_overlay(&native, &native, &sheet).unwrap(),
            sheet
        );
        let mut live = ink::live_lines(&native)
            .unwrap()
            .into_keys()
            .collect::<Vec<_>>();
        live.sort();
        assert_eq!(
            live,
            ids.iter().map(|&id| ([0x11; 16], id)).collect::<Vec<_>>()
        );
        ink::LINE_PROJECTIONS.set(0);
        j.check_page("", AUTHOR)?;
        assert_eq!(ink::LINE_PROJECTIONS.get(), 0);
        Ok(())
    };
    let dir = tempfile::tempdir()?;
    let open = || crate::Journal::open(dir.path(), Vault::new(&[6; 16], &[2; 32]).unwrap());
    let mut j = open()?;
    j.receive(&seed.save, &seed.objects)?;
    assert!(j.pending_keys().is_empty());
    for (p, expected, ids) in [
        (&link, &linked, &[14, 15, 16, 17][..]),
        (&moved, &prior, &[15, 16, 17, 41]),
        (&release, &kept, &[15, 16, 17, 41]),
        (&late, &kept, &[15, 16, 17, 41]),
        (&create, &recreated, &[15, 16, 17, 41, 43]),
    ] {
        j.receive(&p.save, &p.objects)?;
        check(&j, expected, ids)?;
    }
    let end = (
        read(j.log(), INK),
        read(j.log(), OVERLAY),
        j.log().state_hash().unwrap(),
    );
    drop(j);
    let reopened = open()?;
    check(&reopened, &recreated, &[15, 16, 17, 41, 43])?;
    assert_eq!(
        (
            read(reopened.log(), INK),
            read(reopened.log(), OVERLAY),
            reopened.log().state_hash().unwrap()
        ),
        end
    );
    // Independent replay where the stale redraw arrives before the release.
    let mut cold = log();
    for p in [&seed, &link, &moved, &late, &release, &create] {
        accept(&mut cold, p);
    }
    assert_eq!(
        (
            read(&cold, INK),
            read(&cold, OVERLAY),
            cold.state_hash().unwrap()
        ),
        end
    );
    Ok(())
}

#[cfg(unix)]
#[test]
fn suffix_reuse_rechecks_actual_native_claims_and_order() {
    for id in ["shape:a", "shape:middle", "shape:zz"] {
        let (mut book, seed, ink, initial) = setup("a");
        let other = suffix_claim(&initial, "shape:z", 15);
        let first = concurrent(&book, 2, 20, &ink, None, &initial, Some(&other));
        accept(&mut book, &first);
        let after = page(&ink, &[], &[(17, None)]);
        let changed = suffix_claim(&other, id, 17);
        let update = concurrent(&book, 3, 30, &ink, Some(&after), &other, Some(&changed));
        let old_view = read(&book, OVERLAY);
        let seen = book.have();
        FINISHES.set(0);
        ROW_WRITES.set(0);
        accept(&mut book, &update);
        assert!(!book.checked_current_overlay(OVERLAY));
        let actual = read(&book, OVERLAY);
        assert_eq!(FINISHES.get(), 0, "rebuilt prior bindings for {id}");
        assert_eq!(ROW_WRITES.get(), 1);
        assert!(book.pending().is_empty());

        let mut cold = log();
        for packet in [&seed, &first, &update] {
            accept(&mut cold, packet);
        }
        assert_eq!(actual, read(&cold, OVERLAY));
        assert_eq!(book.state_hash().unwrap(), cold.state_hash().unwrap());
        let past = fold(
            &book,
            OVERLAY,
            &book.paths[OVERLAY],
            Some(&seen),
            Some(&seen),
        )
        .unwrap();
        assert_eq!(past.bytes, old_view);
        assert_eq!(read(&book, OVERLAY), actual);
    }
}

#[cfg(unix)]
#[test]
fn a_certified_arrow_row_matches_reconciliation_even_for_opaque_props() {
    let (_, _, ink, label) = setup("a");
    let mut page = suffix_claim(&label, "shape:arrow", 15);
    let arrow = &mut page["shapes"][1];
    arrow["kind"] = "arrow".into();
    arrow["props"] = json!({"weftArrowLinks":[{"toId":"shape:label"}]});
    // RawValue can retain valid syntax that the ordinary arrow parser
    // cannot represent as a Value. Never treat that as an unlinked arrow.
    let row = arrow.to_string();
    let check = |input: &str, valid| {
        let sheet = format!(r#"{{"shapes":[{},{}]}}"#, label["shapes"][0], input);
        let bound = |p: crate::ink::Portable| p.0 == [0x11; 16] && [14, 15].contains(&p.1);
        assert_eq!(
            crate::overlay::checked_bound_row(input.as_bytes(), "shape:arrow", bound),
            valid,
            "{input}"
        );
        assert_eq!(
            crate::overlay::checked_bound_overlay(sheet.as_bytes(), bound),
            valid,
            "{input}"
        );
        assert_eq!(
            crate::overlay::reconcile_overlay(&ink, &ink, sheet.as_bytes()).as_deref()
                == Some(sheet.as_bytes()),
            valid,
            "{input}"
        );
    };
    check(&row, true);
    assert!(!crate::overlay::checked_bound_row(
        row.as_bytes(),
        "shape:other",
        |_| true
    ));
    for malformed in [
        row.replace(r#""toId":"shape:label""#, r#""toId":false"#),
        row.replace(r#""toId":"shape:label""#, r#""toId":"x","toId":7"#),
        row.replace(
            r#""weftArrowLinks":"#,
            r#""weight":1e400,"weftArrowLinks":"#,
        ),
        row.replace(
            r#""weftArrowLinks":"#,
            &format!(
                r#""nested":{}1{},"weftArrowLinks":"#,
                "[".repeat(160),
                "]".repeat(160)
            ),
        ),
        row.replace(r#""toId":"shape:label""#, r#""toId":"\uD800""#),
        row.replace(r#""clock":15"#, r#""clock":99"#),
        row.replace(r#""clock":15"#, r#""clock":0"#),
        row.replace(
            r#""renderRevision":"#,
            r#""shapeId":"shape:other","renderRevision":"#,
        ),
    ] {
        assert_ne!(malformed, row);
        check(&malformed, false);
    }
    let duplicate = row.replace(r#""clock":15"#, r#""clock":14"#);
    let unowned = format!(r#"{{"shapes":[{},{}]}}"#, label["shapes"][0], duplicate);
    assert!(!crate::overlay::checked_bound_overlay(
        unowned.as_bytes(),
        |_| true
    ));
    assert!(crate::overlay::reconcile_overlay(&ink, &ink, unowned.as_bytes()).is_none());
}

#[cfg(unix)]
#[test]
fn suffix_reuse_rejects_missing_duplicate_and_wrong_layer_claims() {
    for failure in ["missing", "duplicate", "layer"] {
        let (mut book, seed, ink, original) = setup("a");
        let first = concurrent(
            &book,
            2,
            20,
            &ink,
            None,
            &original,
            Some(&suffix_claim(&original, "shape:z", 15)),
        );
        // Sign independent assignment against same seed; neither source alone
        // would claim the other shape's native stroke.
        let mut row = suffix_claim(
            &original,
            "shape:a",
            match failure {
                "missing" => 17,
                "duplicate" => 15,
                _ => 16,
            },
        );
        if failure == "layer" {
            row["shapes"][1]["layer"] = json!({"authorUuid":null,"clock":29});
        }
        let second = concurrent(&book, 3, 30, &ink, None, &original, Some(&row));
        accept(&mut book, &first);
        assert!(book.pending().is_empty());
        accept(&mut book, &second);
        assert!(!book.checked_current_overlay(OVERLAY));
        assert_eq!(
            book.read("", OVERLAY, |_| Err("missing")),
            Err(UNREADABLE),
            "{failure}"
        );
        assert_eq!(read(&book, INK), ink);
        assert!(book.pending().contains(&OVERLAY.to_owned()));
        let mut cold = log();
        for packet in [&seed, &second, &first] {
            accept(&mut cold, packet);
        }
        assert_eq!(cold.pending(), book.pending());
        assert_eq!(cold.read("", OVERLAY, |_| Err("missing")), Err(UNREADABLE));
    }
}

#[cfg(unix)]
#[test]
fn replacing_equal_size_links_invalidates_the_proof_for_that_selection() -> std::io::Result<()> {
    let (mut writer, seed, ink, initial) = setup("a");
    let extended = page(&ink, &[], &[(17, None)]);
    let edit = |target: Value, ts: u64| {
        let mut next = suffix_claim(&initial, "shape:arrow", 15);
        let arrow = &mut next["shapes"][1];
        arrow["kind"] = "arrow".into();
        arrow["version"]["ts"] = json!(ts);
        arrow["props"] = json!({"weftArrowLinks":[{"toId":target}]});
        next
    };
    let ordinary = edit(json!("shape:label"), 20);
    let bad = edit(json!(1234567890123u64), 30);
    let fixed = edit(json!("shape:other"), 40);
    assert_eq!(ordinary.to_string().len(), bad.to_string().len());
    assert_eq!(bad.to_string().len(), fixed.to_string().len());
    let first = concurrent(
        &writer,
        2,
        20,
        &ink,
        Some(&extended),
        &initial,
        Some(&ordinary),
    );
    accept(&mut writer, &first);
    let second = concurrent(&writer, 3, 30, &extended, None, &ordinary, Some(&bad));
    accept(&mut writer, &second);
    let third = concurrent(&writer, 4, 40, &extended, None, &bad, Some(&fixed));
    let dir = tempfile::tempdir()?;
    let open = || crate::Journal::open(dir.path(), Vault::new(&[6; 16], &[2; 32]).unwrap());
    let mut j = open()?;
    j.receive(&seed.save, &seed.objects)?;
    for (p, valid) in [(&first, true), (&second, false), (&third, true)] {
        j.receive(&p.save, &p.objects)?;
        assert_eq!(j.pending_keys().contains(INK), !valid);
        assert_eq!(j.log().checked_current_overlay(OVERLAY), valid);
        assert_eq!(j.check_page("", AUTHOR).is_ok(), valid);
    }
    let check = |j: &crate::Journal| -> std::io::Result<()> {
        assert!(j.pending_keys().is_empty());
        j.check_page(&first.save.commitment, AUTHOR)?;
        assert!(j.check_page(&second.save.commitment, AUTHOR).is_err());
        j.check_page("", AUTHOR)?;
        assert_eq!(read(j.log(), INK), read(&writer, INK));
        Ok(())
    };
    check(&j)?;
    drop(j);
    check(&open()?)
}

#[cfg(unix)]
#[test]
fn linked_arrow_moves_detach_and_archived_target_erases_stay_held() {
    let (_, _, ink, label) = setup("a");
    let moved = translated(&ink, 14, 41, 256.);
    let erased = page(&ink, &[15], &[]);
    for linked in [false, true] {
        let mut sheet = suffix_claim(&label, "shape:other", 15);
        let arrow = &mut sheet["shapes"][0];
        arrow["kind"] = "arrow".into();
        arrow["props"] = if linked {
            json!({"weftArrowLinks":[{"toId":"shape:other"}]})
        } else {
            json!({})
        };
        let raw = sheet.to_string();
        let shifted = crate::overlay::reconcile_overlay(&ink, &moved, raw.as_bytes()).unwrap();
        let result: Value = serde_json::from_slice(&shifted).unwrap();
        let row = &result["shapes"][0];
        assert_eq!(row["rendered"][0]["items"][0]["clock"], 41);
        assert_eq!(row["state"] == "detached", linked);
        assert_eq!(row["x"] == 0, linked);
        let source = Overlay::read(Some(raw.as_bytes())).unwrap();
        assert_eq!(
            source
                .apply_archived_erases(&erased, HashSet::from([([0x11; 16], 15)]))
                .is_none(),
            linked
        );
    }
}

#[cfg(unix)]
fn suffix_row(id: &str, clock: u64, kind: &str) -> Shape {
    let mut row = drawing("x", &[14], 20)["shapes"][0].take();
    row["shapeId"] = json!(id);
    row["rendered"][0]["items"][0]["clock"] = json!(clock);
    row["kind"] = json!(kind);
    if kind == "group" {
        row["rendered"] = json!([]);
    }
    let mut shape: Shape = serde_json::from_str(&row.to_string()).unwrap();
    shape.validate().unwrap();
    shape
}

#[cfg(unix)]
fn suffix_update(id: &str, shape: &Shape) -> Update {
    Update {
        force: false,
        edits: BTreeMap::from([(
            id.to_owned(),
            (
                Record::default(),
                Record {
                    shape: Some(serde_json::to_string(shape).unwrap()),
                    deleted: None,
                },
            ),
        )]),
    }
}
#[cfg(unix)]
fn suffix_add(d: &mut Drawing, id: &str, shape: Shape, update: &Update) {
    let (prior, next) = &update.edits[id];
    d.edit(id, prior, next, update.force, None, Some(shape))
        .unwrap()
}

#[cfg(unix)]
#[test]
fn suffix_reuse_serializes_one_row_instead_of_749_and_matches_full_serializer() {
    let mut d = Drawing::default();
    for i in 0..748 {
        let id = format!("shape:{:04}", 2 * i);
        let shape = suffix_row(&id, 100 + i, "text");
        let u = suffix_update(&id, &shape);
        suffix_add(&mut d, &id, shape, &u);
    }
    SHEET_CHECKS.set(0);
    let prior = d.finish(None).unwrap();
    assert!(!prior.checked_simple_sheet());
    assert_eq!(SHEET_CHECKS.get(), 0);
    assert_eq!(prior.rows.as_ref().unwrap().len(), 748);
    let id = "shape:0001";
    let shape = suffix_row(id, 900, "text");
    let u = suffix_update(id, &shape);
    suffix_add(&mut d, id, shape, &u);
    ROW_WRITES.set(0);
    let updated = Projection::updated(prior, &d, &u).unwrap();
    assert_eq!(ROW_WRITES.get(), 1);
    ROW_WRITES.set(0);
    let cold = d.finish(None).unwrap();
    assert_eq!(ROW_WRITES.get(), 749);
    assert_eq!(updated.bytes, cold.bytes);
    assert!(updated.checked_simple_sheet());
    assert!(!cold.checked_simple_sheet());
    assert_eq!(SHEET_CHECKS.get(), 1);
    assert!(crate::overlay::checked_bound_overlay(
        &updated.bytes,
        |id| updated.claims.contains_key(&id),
    ));
    assert_eq!(updated.claims, cold.claims);
    assert_eq!(updated.layers, cold.layers);
    #[derive(Serialize)]
    struct Independent<'a> {
        shapes: Vec<&'a Shape>,
    }
    let independent = Independent {
        shapes: d.bindings.values().map(|b| &b.current).collect(),
    };
    assert_eq!(updated.bytes, serde_json::to_vec(&independent).unwrap());
    for (i, (shape, range)) in independent
        .shapes
        .iter()
        .zip(updated.rows.as_ref().unwrap().iter().cloned())
        .enumerate()
    {
        assert_eq!(serde_json::to_vec(shape).unwrap(), updated.bytes[range]);
        shape.projections(|id| updated.claims[&id] == i).unwrap();
    }
    let id = "shape:another";
    let shape = suffix_row(id, 901, "text");
    let u = suffix_update(id, &shape);
    suffix_add(&mut d, id, shape, &u);
    let extended = Projection::updated(updated, &d, &u).unwrap();
    assert!(extended.checked_simple_sheet());
    assert_eq!(SHEET_CHECKS.get(), 1, "old sheet was checked only once");
    assert_eq!(extended.bytes, d.finish(None).unwrap().bytes);
    assert!(crate::overlay::checked_bound_overlay(&extended.bytes, |id| {
        extended.claims.contains_key(&id)
    }));
}

#[cfg(unix)]
#[test]
fn replacing_rows_reindexes_untouched_owners_and_allows_simultaneous_swaps() {
    let make = |rows: &[(&str, u8)]| {
        let shapes = rows
            .iter()
            .map(|(id, clock)| {
                let mut row = drawing("x", &[*clock], 10)["shapes"][0].take();
                row["shapeId"] = json!(id);
                if *id == "c" {
                    row["layer"] = json!({"authorUuid":null,"clock":11});
                }
                row
            })
            .collect::<Vec<_>>();
        json!({"shapes":shapes,"tombstones":{"past":{"ts":9,"actor":"web"}}})
    };
    let before = make(&[("a", 14), ("b", 15), ("c", 16), ("d", 17), ("e", 18)]).to_string();
    let mut next = make(&[("a", 17), ("c", 16), ("d", 14), ("e", 18), ("f", 19)]);
    next["tombstones"]["b"] = json!({"ts":20,"actor":"web"});
    let seed = Update::capture(None, before.as_bytes(), false).unwrap();
    let apply = |d: &mut Drawing, u: &Update| {
        for (id, (prior, next)) in &u.edits {
            d.edit(
                id,
                prior,
                next,
                u.force,
                prior.read(id).unwrap(),
                next.read(id).unwrap(),
            )
            .unwrap();
        }
    };
    let native = page(
        &ink::empty_page(AUTHOR).unwrap(),
        &[],
        &(14..=19).map(|i| (i, None)).collect::<Vec<_>>(),
    );
    for case in ["swap", "missing", "layer", "duplicate"] {
        let mut d = Drawing::default();
        apply(&mut d, &seed);
        let mut prior = d.finish(None).unwrap();
        let mut u =
            Update::capture(Some(before.as_bytes()), next.to_string().as_bytes(), false).unwrap();
        // A separately valid edit may conflict with an untouched row.
        let record = &mut u.edits.get_mut("d").unwrap().1;
        let mut row: Value = serde_json::from_str(record.shape.as_ref().unwrap()).unwrap();
        match case {
            "duplicate" => row["rendered"][0]["items"][0]["clock"] = json!(16),
            "missing" => row["rendered"][0]["items"][0]["clock"] = json!(88),
            "layer" => row["layer"] = json!({"authorUuid":null,"clock":29}),
            _ => {}
        }
        record.shape = Some(row.to_string());
        u.validate().unwrap();
        prior.invalidate(&d, &u);
        apply(&mut d, &u);
        let warm = Projection::updated(prior, &d, &u);
        let cold = d.finish(None);
        if case == "duplicate" {
            assert!(warm.is_none() && cold.is_err());
            continue;
        }
        let warm = warm.unwrap();
        let cold = cold.unwrap();
        assert_eq!(warm.bytes, cold.bytes);
        assert_eq!(warm.layers, cold.layers);
        assert_eq!(warm.claims, cold.claims);
        assert_eq!(warm.obsolete.0, cold.obsolete.0);
        assert_eq!(warm.claims[&([0x11; 16], 16)], 1);
        assert_eq!(warm.layers[1], Some(([0; 16], 11)));
        assert!(!warm.obsolete.contains(&([0x11; 16], 15)));
        assert_eq!(warm.check(&native, false).is_ok(), case == "swap");
    }
}

#[cfg(unix)]
#[test]
fn certified_suffix_checks_exact_new_serialization_and_every_owner() {
    for case in ["valid", "duplicate", "bad-clock", "bad-id", "bad-field", "reserved"] {
        let mut d = Drawing::default();
        let old = suffix_row("shape:old", 14, "text");
        let u = suffix_update("shape:old", &old);
        suffix_add(&mut d, "shape:old", old, &u);
        let prior = d.finish(None).unwrap();
        assert!(!prior.checked_simple_sheet());
        let id = "shape:new";
        let mut row = suffix_row(id, 17, "text");
        // These directly injected rows also cover unexpected serializer
        // inputs, even though Record::read rejects them in real replay.
        match case {
            "duplicate" => row.data["rendered"][0]["items"][0]["clock"] = json!(14),
            "bad-clock" => row.data["rendered"][0]["items"][0]["clock"] = json!(1u64 << 48),
            "bad-id" => row.id = "shape:old".into(),
            "bad-field" => row.data["version"] = json!(null),
            "reserved" => row.data["shapeId"] = json!("shape:old"),
            _ => {}
        }
        let u = suffix_update(id, &row);
        suffix_add(&mut d, id, row, &u);
        let fast = Projection::updated(prior, &d, &u);
        assert_eq!(fast.is_some(), case == "valid", "{case}");
        if let Some(fast) = fast {
            assert!(fast.checked_simple_sheet());
            assert!(crate::overlay::checked_bound_overlay(&fast.bytes, |p| {
                fast.claims.contains_key(&p)
            }));
            // Actual native ownership must still be fresh, not inherited
            // from the structure certificate. The new line is absent.
            let native = page(&ink::empty_page(AUTHOR).unwrap(), &[], &[(14, None), (15, None), (16, None)]);
            assert!(fast.check(&native, false).is_err());
            let native = page(&native, &[], &[(17, None)]);
            assert!(fast.check(&native, false).is_ok());
        }
    }
}

#[cfg(unix)]
#[test]
fn suffix_reuse_matches_cold_for_simple_arrows_tombstones_and_retired_claims() {
    for case in [
        "force",
        "tombstone",
        "arrow",
        "group",
        "obsolete",
        "evicted",
    ] {
        let mut d = Drawing::default();
        let id = "shape:old";
        let shape = suffix_row(id, 14, "text");
        let u = suffix_update(id, &shape);
        suffix_add(&mut d, id, shape, &u);
        let mut prior = d.finish(None).unwrap();
        let name = "shape:new";
        let shape = suffix_row(
            name,
            15,
            if case == "arrow" || case == "group" {
                case
            } else {
                "text"
            },
        );
        let mut u = suffix_update(name, &shape);
        suffix_add(&mut d, name, shape, &u);
        match case {
            "force" => u.force = true,
            "tombstone" => {
                d.tombstones
                    .insert("discarded".into(), json!({"ts":20,"actor":"a"}));
            }
            "obsolete" => d.obsolete.extend([([0x11; 16], 90)]),
            "evicted" => prior.rows = None,
            _ => {}
        }
        let warm = Projection::updated(prior, &d, &u);
        if matches!(case, "force" | "evicted") {
            assert!(warm.is_none(), "{case}");
        } else {
            let warm = warm.unwrap();
            let cold = d.finish(None).unwrap();
            assert_eq!(warm.bytes, cold.bytes, "{case}");
            assert_eq!(warm.layers, cold.layers, "{case}");
            assert_eq!(warm.claims, cold.claims, "{case}");
            assert_eq!(warm.obsolete.0, cold.obsolete.0, "{case}");
            assert!(warm.checked_simple_sheet());
        }
    }
}

#[cfg(unix)]
#[test]
fn suffix_reuse_does_not_reserve_padded_wire_bytes_or_retain_oversized_sheets() {
    let mut d = Drawing::default();
    let id = "shape:old";
    let shape = suffix_row(id, 14, "text");
    let u = suffix_update(id, &shape);
    suffix_add(&mut d, id, shape, &u);
    let prior = d.finish(None).unwrap();
    let id = "shape:new";
    let shape = suffix_row(id, 15, "text");
    let mut u = suffix_update(id, &shape);
    u.edits
        .get_mut(id)
        .unwrap()
        .1
        .shape
        .as_mut()
        .unwrap()
        .insert_str(1, &" ".repeat(3 << 20));
    let normalized = u.edits[id].1.read(id).unwrap().unwrap();
    suffix_add(&mut d, id, normalized, &u);
    let compact = Projection::updated(prior, &d, &u).unwrap();
    assert!(compact.bytes.len() < 4096);
    assert!(compact.bytes.capacity() <= MAX_SHEET);
    let id = "shape:large";
    let shape = suffix_row(id, 16, "text");
    let mut json = serde_json::to_value(shape).unwrap();
    json["props"]["text"] = json!("x".repeat(MAX_SHEET));
    let large: Shape = serde_json::from_str(&json.to_string()).unwrap();
    let u = suffix_update(id, &large);
    suffix_add(&mut d, id, large, &u);
    assert!(Projection::updated(compact, &d, &u).is_none());
    let full = d.finish(None).unwrap();
    assert!(full.bytes.len() > MAX_SHEET && full.rows.is_none());
    let cache = Cache::default();
    cache.keep(Replay {
        drawing: d,
        flat: Some(full),
        ..Default::default()
    });
    assert!(cache.0.lock().unwrap().is_none());
}

#[cfg(unix)]
#[test]
fn adding_styling_releasing_and_recreating_an_arrow_only_decode_changed_rows() {
    use crate::overlay::REFERENCE_PARSES;
    let work = |last: u8| {
        let (mut writer, seed, ink, initial) = setup("a");
        let extend = |end| {
            page(
                &ink,
                &[],
                &(17..=end).map(|id| (id, None)).collect::<Vec<_>>(),
            )
        };
        let mut labels = initial.clone();
        for clock in 17..=last {
            let mut row = drawing("x", &[clock], 20)["shapes"][0].take();
            row["shapeId"] = json!(format!("shape:z{clock:03}"));
            labels["shapes"].as_array_mut().unwrap().push(row);
        }
        // A prior detached drawing and an all-browser group should not
        // force this page to reparse every other label on its next edit.
        let mut detached = drawing("x", &[15], 20)["shapes"][0].take();
        detached["shapeId"] = "shape:y".into();
        detached["state"] = "detached".into();
        detached["renderRevision"] = "".into();
        detached["rendered"][0]["contentHash"] = "".into();
        let mut group = drawing("", &[], 20)["shapes"][0].take();
        group["shapeId"] = "shape:x".into();
        group["kind"] = "group".into();
        group["inkChildren"] = json!([]);
        labels["shapes"][1]["parentId"] = "shape:x".into();
        labels["shapes"][2]["parentId"] = "shape:x".into();
        labels["shapes"]
            .as_array_mut()
            .unwrap()
            .extend([group, detached]);
        let start = concurrent(
            &writer,
            2,
            20,
            &ink,
            Some(&extend(last)),
            &initial,
            Some(&labels),
        );
        accept(&mut writer, &start);
        let mut sheet: Value = serde_json::from_slice(&read(&writer, OVERLAY)).unwrap();
        let mut packets = vec![];
        for (who, step) in [(3, "add"), (4, "style"), (5, "release"), (6, "recreate")] {
            let mut next = sheet.clone();
            let mut end = None;
            match step {
                "style" => {
                    next["shapes"][0]["opacity"] = json!(0.5);
                    next["shapes"][0]["opacityVersion"] = json!({"ts":40,"actor":"web"});
                }
                "release" => {
                    assert_eq!(
                        next["shapes"].as_array_mut().unwrap().remove(0)["shapeId"],
                        "shape:arrow"
                    );
                    next["tombstones"] = json!({"shape:arrow":{"ts":50,"actor":"web"}});
                }
                _ => {
                    let clock = last + if step == "add" { 1 } else { 2 };
                    end = Some(extend(clock));
                    let mut arrow = drawing("x", &[clock], who * 10)["shapes"][0].take();
                    arrow["shapeId"] = "shape:arrow".into();
                    arrow["kind"] = "arrow".into();
                    arrow["props"] = json!({"weftArrowLinks":[{"toId":"shape:label"}]});
                    next["shapes"].as_array_mut().unwrap().insert(0, arrow);
                }
            }
            let p = concurrent(
                &writer,
                who,
                u64::from(who) * 10,
                &read(&writer, INK),
                end.as_deref(),
                &sheet,
                Some(&next),
            );
            accept(&mut writer, &p);
            packets.push((step, p, next.clone()));
            sheet = next;
        }
        // Warm only the receiver, then count just its work on each signed
        // edit. A whole-sheet fallback can bypass BOTH serializer counters.
        let mut dst = log();
        for p in [&seed, &start] {
            accept(&mut dst, p);
        }
        assert!(dst.pending().is_empty());
        assert!(dst.checked_current_overlay(OVERLAY));
        let mut profile = vec![];
        for (step, p, expected) in packets {
            ROW_WRITES.set(0);
            SHEET_CHECKS.set(0);
            REFERENCE_PARSES.set(0);
            accept(&mut dst, &p);
            assert!(dst.pending().is_empty(), "{step}");
            assert!(dst.checked_current_overlay(OVERLAY), "{step}");
            assert_eq!(SHEET_CHECKS.get(), 0, "{step}");
            assert_eq!(ROW_WRITES.get(), usize::from(step != "release"), "{step}");
            profile.push(REFERENCE_PARSES.get());
            let sheet = read(&dst, OVERLAY);
            assert_eq!(
                serde_json::from_slice::<Value>(&sheet).unwrap(),
                expected,
                "{step}"
            );
            let native = read(&dst, INK);
            assert_eq!(
                crate::overlay::reconcile_overlay(&native, &native, &sheet).unwrap(),
                sheet
            );
        }
        profile
    };
    assert_eq!(
        work(24),
        work(112),
        "reference parsing grew with unrelated labels"
    );
}

#[cfg(unix)]
#[test]
fn current_whole_sheet_check_certifies_first_append_without_reparse() {
    let (mut book, seed, ink, initial) = setup("a");
    // Move from original retention to a materialized native checkpoint, as
    // the receiver does before its first browser append.
    let current = page(&ink, &[], &[(17, None)]);
    let advance = concurrent(&book, 2, 15, &ink, Some(&current), &initial, None);
    accept(&mut book, &advance);
    assert!(book.pending().is_empty());
    assert!(book.checked_current_overlay(OVERLAY));
    assert!(book.drawing.0.lock().unwrap().as_ref().unwrap()
        .flat.as_ref().unwrap().checked_simple_sheet());
    let prior = book.pin();
    let prior_overlay = read(&book, OVERLAY);

    let after = page(&current, &[], &[(18, None), (19, None)]);
    let next = suffix_claim(&suffix_claim(&initial, "shape:z", 18), "shape:a", 19);
    let edit = concurrent(&book, 3, 20, &current, Some(&after), &initial, Some(&next));
    SHEET_CHECKS.set(0);
    ROW_WRITES.set(0);
    accept(&mut book, &edit);
    assert!(book.pending().is_empty());
    assert_eq!(SHEET_CHECKS.get(), 0, "reparsed already checked seed sheet");
    assert_eq!(ROW_WRITES.get(), 2);
    let mut cold = log();
    for packet in [&seed, &advance, &edit] {
        accept(&mut cold, packet);
    }
    assert_eq!(read(&book, OVERLAY), read(&cold, OVERLAY));
    assert_eq!(read(&book, INK), read(&cold, INK));
    assert_eq!(book.state_hash().unwrap(), cold.state_hash().unwrap());

    // An exact old page remains readable, but a historical projection may
    // not gain the current-sheet certificate just by being read.
    assert_eq!(book.read(&prior, OVERLAY, |_| Err(MISSING)).unwrap().unwrap(), prior_overlay);
    assert!(!book.drawing.0.lock().unwrap().as_ref().unwrap()
        .flat.as_ref().unwrap().checked_simple_sheet());
}

#[cfg(unix)]
#[test]
fn fresh_draw_row_proof_matches_normal_decoder_and_bounds_raw_props_depth() {
    for case in ["simple", "unicode", "deep", "arrow"] {
        let mut d = Drawing::default();
        let old = suffix_row("shape:old", 14, "text");
        let u = suffix_update("shape:old", &old);
        suffix_add(&mut d, "shape:old", old, &u);
        let prior = d.finish(None).unwrap();
        let mut shape = suffix_row("shape:new", 15, if case == "arrow" { "arrow" } else { "draw-native" });
        let props = match case {
            "deep" => format!(r#"{{"layers":{}0{}}}"#, "[".repeat(70), "]".repeat(70)),
            "unicode" => r#"{"literal":"\uD83D\uDD8A []}{", "z":-0.0}"#.to_owned(),
            _ => r#"{"segments":[{"path":"AA=="}]}"#.to_owned(),
        };
        shape.props = serde_json::value::RawValue::from_string(props).unwrap();
        shape.validate().unwrap();
        let u = suffix_update("shape:new", &shape);
        suffix_add(&mut d, "shape:new", shape, &u);
        DIRECT_FRESH_ROWS.set(0);
        let actual = Projection::updated_by(prior, &d, true, |id| id == "shape:new").unwrap();
        let normal = d.finish(None).unwrap();
        assert_eq!(actual.bytes, normal.bytes, "{case}");
        assert_eq!(actual.claims, normal.claims, "{case}");
        assert_eq!(actual.layers, normal.layers, "{case}");
        assert!(crate::overlay::checked_bound_overlay(&actual.bytes, |id| actual.claims.contains_key(&id)));
        assert_eq!(DIRECT_FRESH_ROWS.get(), usize::from(matches!(case, "simple" | "unicode")), "{case}");
    }
}


#[cfg(unix)]
#[test]
fn signed_fresh_draw_append_uses_direct_proof_and_matches_cold_replay() {
    let (mut book, seed, ink, initial) = setup("a");
    let current = page(&ink, &[], &[(17, None)]);
    let advance = concurrent(&book, 2, 15, &ink, Some(&current), &initial, None);
    accept(&mut book, &advance);
    let after = page(&current, &[], &[(18, None), (19, None)]);
    let mut next = suffix_claim(&suffix_claim(&initial, "shape:z", 18), "shape:a", 19);
    for row in &mut next["shapes"].as_array_mut().unwrap()[1..] {
        row["kind"] = json!("draw-native");
    }
    let edit = concurrent(&book, 3, 20, &current, Some(&after), &initial, Some(&next));
    assert!(book.pending().is_empty());
    assert!(book.checked_current_overlay(OVERLAY));
    DIRECT_FRESH_ROWS.set(0);
    accept(&mut book, &edit);
    assert!(book.pending().is_empty());
    assert_eq!(DIRECT_FRESH_ROWS.get(), 2);
    let actual = (read(&book, INK), read(&book, OVERLAY), book.state_hash().unwrap());
    let mut cold = log();
    for packet in [&seed, &advance, &edit] {
        accept(&mut cold, packet);
    }
    assert_eq!(actual, (read(&cold, INK), read(&cold, OVERLAY), cold.state_hash().unwrap()));
}


#[cfg(unix)]
#[test]
fn cold_fresh_draw_sheet_proof_is_exact_and_cleared_by_style_edit() {
    let mut d = Drawing::default();
    for n in 0..50 {
        let id = format!("shape:{n}");
        let shape = suffix_row(&id, 14 + n, "draw-native");
        let update = suffix_update(&id, &shape);
        suffix_add(&mut d, &id, shape, &update);
    }
    COLD_FRESH_SHEETS.set(0);
    let flat = d.finish(None).unwrap();
    assert!(flat.checked_simple_sheet());
    assert_eq!(COLD_FRESH_SHEETS.get(), 1);
    assert!(crate::overlay::checked_bound_overlay(&flat.bytes, |id| flat.claims.contains_key(&id)));
    let id = "shape:0";
    let old = d.bindings[id].current.clone();
    let mut next = old.clone();
    next.data["opacity"] = json!(0.25);
    next.data["opacityVersion"] = json!({"actor":"web","ts":21});
    next.validate().unwrap();
    let before = suffix_update(id, &old).edits.remove(id).unwrap().1;
    let after = suffix_update(id, &next).edits.remove(id).unwrap().1;
    d.edit(id, &before, &after, false, Some(old), Some(next)).unwrap();
    assert!(!d.bindings[id].fresh_draw);
    let changed = d.finish(None).unwrap();
    assert!(!changed.checked_simple_sheet());
    assert!(!changed.append_certified);
    assert!(crate::overlay::checked_bound_overlay(&changed.bytes, |id| changed.claims.contains_key(&id)));
}

#[cfg(unix)]
#[test]
fn whole_sheet_certificate_refuses_inexact_cache_identity() {
    let mut d = Drawing::default();
    let id = "shape:old";
    let shape = suffix_row(id, 14, "text");
    let u = suffix_update(id, &shape);
    suffix_add(&mut d, id, shape, &u);
    let exact = d.finish(None).unwrap();
    let cache = Cache::default();
    cache.keep(Replay { key: OVERLAY.into(), drawing: d, flat: Some(exact.clone()), ..Default::default() });
    let certified = || cache.0.lock().unwrap().as_ref().unwrap().flat.as_ref().unwrap().checked_simple_sheet();
    cache.certify_current("wrong/overlay", &exact, exact.claims.len());
    assert!(!certified());
    cache.certify_current(OVERLAY, &exact, 0);
    assert!(!certified());
    let mut other = exact.clone();
    other.bytes[0] = b'[';
    cache.certify_current(OVERLAY, &other, other.claims.len());
    assert!(!certified());
    let mut other = exact.clone();
    *other.claims.values_mut().next().unwrap() += 1;
    cache.certify_current(OVERLAY, &other, other.claims.len());
    assert!(!certified());
    let mut other = exact.clone();
    other.rows.as_mut().unwrap()[0].end -= 1;
    cache.certify_current(OVERLAY, &other, other.claims.len());
    assert!(!certified());
    let mut other = exact.clone();
    other.layers[0] = Some(([0;16], 77));
    cache.certify_current(OVERLAY, &other, other.claims.len());
    assert!(!certified());
    cache.certify_current(OVERLAY, &exact, exact.claims.len());
    assert!(certified());
    cache.0.lock().unwrap().take();
    cache.certify_current(OVERLAY, &exact, exact.claims.len());
    assert!(cache.0.lock().unwrap().is_none());
}

#[cfg(unix)]
#[test]
fn suffix_reuse_multiple_new_labels_reuses_old_rows() {
    let (mut book, seed, ink, initial) = setup("a");
    let next = suffix_claim(&suffix_claim(&initial, "shape:z", 17), "shape:a", 18);
    let after = page(&ink, &[], &[(17, None), (18, None)]);
    let edit = concurrent(&book, 2, 20, &ink, Some(&after), &initial, Some(&next));
    assert!(book.pending().is_empty());
    FINISHES.set(0);
    ROW_WRITES.set(0);
    accept(&mut book, &edit);
    assert!(!book.checked_current_overlay(OVERLAY));
    assert!(book.pending().is_empty());
    assert_eq!(FINISHES.get(), 0);
    assert_eq!(ROW_WRITES.get(), 2);
    let actual = read(&book, OVERLAY);
    let mut cold = log();
    accept(&mut cold, &seed);
    accept(&mut cold, &edit);
    assert_eq!(actual, read(&cold, OVERLAY));
    assert_eq!(read(&book, INK), read(&cold, INK));
    assert_eq!(book.state_hash().unwrap(), cold.state_hash().unwrap());
}

#[cfg(unix)]
#[test]
fn signed_owner_run_never_substitutes_another_author_or_an_unseen_erase() {
    // The three different signing keys all describe the same native writer.
    let mut source = log();
    let blank = ink::empty_page(AUTHOR).unwrap();
    let mut init = Batch::default();
    put(&mut init, INK, None, &blank);
    let seed = save(&source, 1, 10, init);
    accept(&mut source, &seed);

    let first = page(&blank, &[], &[(14, None), (15, None), (16, None)]);
    let label = drawing("abc", &[14, 15, 16], 20);
    let mut change = Batch::default();
    put(&mut change, INK, Some(&blank), &first);
    put(&mut change, OVERLAY, None, label.to_string().as_bytes());
    let opened = save(&source, 2, 20, change);
    accept(&mut source, &opened);

    let next = page(&first, &[], &[(17, None)]);
    let added = concurrent(&source, 3, 30, &first, Some(&next), &label, None);
    accept(&mut source, &added);
    let original = read(&source, OVERLAY);
    let native = ink::live_lines(&next).unwrap();
    assert!(native.contains_key(&([0x11; 16], 17)));
    assert_eq!(native.len(), 4);
    let added_label = suffix_claim(&label, "shape:a", 17);
    let claim = concurrent(&source, 4, 40, &next, None, &label, Some(&added_label));
    let mut good = source.clone();
    accept(&mut good, &claim);
    assert!(good.pending().is_empty());
    let shown = read(&good, OVERLAY);
    assert!(good.checked_current_overlay(OVERLAY));
    let display: Value = serde_json::from_slice(&shown).unwrap();
    assert_eq!(display["shapes"].as_array().unwrap().len(), 2);
    assert_eq!(
        display["shapes"][0]["rendered"][0]["items"][0],
        json!({"authorUuid": AUTHOR, "clock": 17})
    );

    // A signed shape with the same clock but a different native writer
    // sorts below or above the run. Exercise the real sheet and native caches.
    for other in [
        "01010101-0101-0101-0101-010101010101",
        "22222222-2222-2222-2222-222222222222",
    ] {
        let mut invalid = added_label.clone();
        invalid["shapes"][1]["rendered"][0]["items"][0]["authorUuid"] = json!(other);
        let bad = concurrent(&source, 6, 40, &next, None, &label, Some(&invalid));
        for reversed in [false, true] {
            let mut dst = log();
            let mut packets = [&seed, &opened, &added, &bad];
            if reversed {
                packets.reverse();
            }
            for (step, packet) in packets.into_iter().enumerate() {
                if !reversed && step == 3 {
                    assert!(dst.checked_current_overlay(OVERLAY));
                    assert!(dst.cache.borrow()[INK].pen_run.is_some());
                    ROW_WRITES.set(0);
                }
                accept(&mut dst, packet);
                dst.pending();
            }
            assert!(dst.waiting.is_empty());
            if !reversed {
                assert_eq!(ROW_WRITES.get(), 1);
            }
            assert!(dst.cache.borrow()[INK].pen_run.is_some());
            assert!(!dst.checked_current_overlay(OVERLAY));
            assert_eq!(dst.pending(), vec![OVERLAY.to_owned()]);
            assert_eq!(dst.read("", OVERLAY, |_| Err(MISSING)), Err(UNREADABLE));
            assert_eq!(read(&dst, INK), next);
            assert_eq!(
                dst.read(&added.save.commitment, OVERLAY, |_| Err(MISSING))
                    .unwrap()
                    .unwrap(),
                original
            );
            assert!(!dst.receive(&bad.save, &bad.objects).unwrap());
            assert_eq!(dst.read("", OVERLAY, |_| Err(MISSING)), Err(UNREADABLE));
        }
    }

    // The same erased native row can legitimately retire the label only
    // when this signer saw the assignment. Keep both delivery orders.
    let erased = page(&next, &[17], &[]);
    let mut native_only = Batch::default();
    let delta = ink::native_changes(Some(&next), &erased).unwrap();
    native_only
        .captured_ink
        .insert(INK.into(), Change::Native(delta));
    for observed in [false, true] {
        let basis = if observed { &good } else { &source };
        let erase = save(basis, 5, 50, native_only.clone());
        for order in [[&claim, &erase], [&erase, &claim]] {
            let mut dst = log();
            for packet in [&seed, &opened, &added] {
                accept(&mut dst, packet);
            }
            assert!(dst.pending().is_empty());
            assert!(dst.cache.borrow()[INK].pen_run.is_some());
            for packet in order {
                accept(&mut dst, packet);
                dst.pending();
            }
            assert!(dst.waiting.is_empty());
            assert_eq!(read(&dst, INK), erased);
            assert!(dst.cache.borrow()[INK].pen_run.is_none());
            assert!(!dst.checked_current_overlay(OVERLAY));
            assert_eq!(
                dst.read(&claim.save.commitment, OVERLAY, |_| Err(MISSING))
                    .unwrap()
                    .unwrap(),
                shown
            );
            assert!(!dst.receive(&erase.save, &erase.objects).unwrap());
            if observed {
                assert!(dst.pending().is_empty());
                let after: Value = serde_json::from_slice(&read(&dst, OVERLAY)).unwrap();
                assert_eq!(after["shapes"], label["shapes"]);
                assert_eq!(
                    after["tombstones"]["shape:a"],
                    added_label["shapes"][1]["version"]
                );
            } else {
                assert_eq!(dst.pending(), vec![OVERLAY.to_owned()]);
                assert_eq!(dst.read("", OVERLAY, |_| Err(MISSING)), Err(UNREADABLE));
            }
        }
    }
}

// A real three-row journal path, with initial blank enrollment separately
// signed before the first ink assignment. No fabricated private proof.
#[test]
fn appended_owner_run_belongs_only_to_current_native_cache_and_claims() {
    let mut book = log();
    let blank = ink::empty_page(AUTHOR).unwrap();
    let mut init = Batch::default();
    put(&mut init, INK, None, &blank);
    let seed = save(&book, 1, 10, init);
    accept(&mut book, &seed);
    let first = page(&blank, &[], &[(14, None), (15, None), (16, None)]);
    let label = drawing("abc", &[14, 15, 16], 20);
    let mut change = Batch::default();
    put(&mut change, INK, Some(&blank), &first);
    put(&mut change, OVERLAY, None, label.to_string().as_bytes());
    let opened = save(&book, 2, 20, change);
    accept(&mut book, &opened);
    let next = page(&first, &[], &[(17, None)]);
    let added = concurrent(&book, 3, 30, &first, Some(&next), &label, None);
    accept(&mut book, &added);
    assert_eq!(read(&book, INK), next);
    let run = book.cache.borrow()[INK]
        .pen_run
        .expect("ordinary appended run");
    assert_eq!(run.first, ([0x11; 16], 14));
    assert_eq!(run.last, ([0x11; 16], 17));

    // Force the overlay validation route to use the actual stored native page.
    book.cache.borrow_mut().remove(OVERLAY);
    ink::PEN_READS.set(0);
    let shown = read(&book, OVERLAY);
    assert_eq!(ink::PEN_READS.get(), 0);
    let projection = fold(&book, OVERLAY, &book.paths[OVERLAY], None, None).unwrap();
    let native = ink::live_lines(&next).unwrap();
    assert!(projection.check(&next, false).is_ok() && projection.covers_run(run));
    assert!(projection.claims.keys().all(|id| native.contains_key(id)));
    for (author, clock, layer) in [
        ([0x11; 16], 18, None),
        ([0x22; 16], 15, None),
        ([0; 16], 13, None),
        ([0x11; 16], 15, Some(([0; 16], 29))),
    ] {
        let mut wrong = projection.clone();
        wrong.claims.clear();
        wrong.claims.insert((author, clock), 0);
        wrong.layers[0] = layer;
        assert!(!wrong.covers_run(run));
        assert!(wrong.check(&next, false).is_err());
    }

    // The same signed historical or archive selection cannot export a cache proof.
    assert!(
        delta::fold(&book, INK, &book.paths[INK], Some(&book.have()), None)
            .unwrap()
            .pen_run
            .is_none()
    );
    let mut recovered = false;
    if let Ok(row) = delta::fold(
        &book,
        INK,
        &book.paths[INK],
        None,
        Some((&next, &mut recovered)),
    ) {
        assert!(row.pen_run.is_none());
    }

    // A serialized checkpoint restores the native view, never CacheRow's
    // transient proof (it may only be independently established by replay).
    let (checkpoint, objects) = book.checkpoint(&[7; 32], 0).unwrap();
    let mut reopened = log();
    reopened.resume(&checkpoint.id, &objects).unwrap();
    assert_eq!(read(&reopened, INK), next);
    // A resumed log may rederive the proof from retained signed rows.
    // The serialized Cached variant itself contains only the native value.
    let encoded = postcard::to_allocvec(&book.cache.borrow()[INK].value).unwrap();
    let decoded: delta::Cached = postcard::from_bytes(&encoded).unwrap();
    let restored = delta::CacheRow {
        value: decoded,
        overlay_checked: false,
        pen_run: None,
    };
    assert_eq!(
        restored
            .value
            .bytes(&book, |_| Err("unavailable"))
            .unwrap()
            .unwrap(),
        next
    );
    assert_eq!(read(&reopened, OVERLAY), shown);

    // A native replacement from a changed browser projection may retire
    // old pens even though the signed native history is entirely append-only.
    // The complete projected result cannot inherit the pre-retirement range.
    let mut redraw = book.clone();
    let replacement = drawing("x", &[17], 40);
    let change = concurrent(&redraw, 5, 40, &next, None, &label, Some(&replacement));
    accept(&mut redraw, &change);
    let projected = read(&redraw, INK);
    assert_ne!(projected, next);
    assert!(redraw.cache.borrow()[INK].pen_run.is_none());
    assert!(redraw.pending().is_empty());
    let displayed: Value = serde_json::from_slice(&read(&redraw, OVERLAY)).unwrap();
    assert_eq!(
        displayed["shapes"][0]["rendered"][0]["items"][0]["clock"],
        json!(17)
    );
    assert_eq!(ink::live_lines(&projected).unwrap().len(), 1);

    // A non-append erase similarly invalidates the range even when the
    // visible overlay remains unchanged.
    let erased = page(&next, &[17], &[]);
    let erase = concurrent(&book, 4, 40, &next, Some(&erased), &label, None);
    accept(&mut book, &erase);
    assert_eq!(read(&book, INK), erased);
    assert!(book.cache.borrow()[INK].pen_run.is_none());
    assert_eq!(read(&book, OVERLAY), shown);
}

#[cfg(all(unix, feature = "relay"))]
#[test]
fn receipt_overlap_warms_exact_bound_overlay_against_serial_and_reopened_log() -> std::io::Result<()> {
    use crate::journal::OVERLAP_TEST;
    use crate::{Journal, journal::Provenance};
    let (mut book, seed, ink, initial) = setup("a");
    let next = suffix_claim(&suffix_claim(&initial, "shape:z", 17), "shape:a", 18);
    let after = page(&ink, &[], &[(17, None), (18, None)]);
    let edit = concurrent(&book, 2, 20, &ink, Some(&after), &initial, Some(&next));
    assert!(edit.save.objects.is_empty());
    accept(&mut book, &edit);
    let expected_ink = read(&book, INK);
    let expected_overlay = read(&book, OVERLAY);
    let expected_hash = book.state_hash().unwrap();
    let desired = crate::log::Inventory { version: 3, generation: book.generation(), have: book.have(), checkpoints: vec![], tag: book.tag() };
    let page = INK.strip_suffix("/ink").unwrap();
    for mode in [1, 0] {
        let dir = tempfile::tempdir()?;
        let open = || Journal::open(dir.path(), Vault::new(&[6; 16], &[2; 32]).unwrap());
        let mut j = open()?;
        j.receive(&seed.save, &seed.objects)?;
        let before = j.inventory();
        j.confirm(&before)?;
        j.attach(&"02".repeat(16), Provenance::Editor, Some(&before.tag))?;
        j.check_page("", page)?;
        assert!(j.pending_keys().is_empty());
        let progress = j.progress();
        OVERLAP_TEST.with(|flag| flag.set(mode));
        j.receive_page([&edit.save], Some(&desired))?;
        assert_eq!(OVERLAP_TEST.with(|flag| flag.replace(0)), if mode == 1 { 1 } else { 3 });
        assert_eq!(j.progress(), progress + 1);
        assert_eq!(j.inventory().tag, desired.tag);
        assert!(j.pending_keys().is_empty());
        assert_eq!(j.read("", INK)?.as_deref(), Some(expected_ink.as_slice()));
        assert_eq!(j.read("", OVERLAY)?.as_deref(), Some(expected_overlay.as_slice()));
        assert_eq!(j.log().state_hash().unwrap(), expected_hash);
        drop(j);
        let reopened = open()?;
        assert_eq!(reopened.log().state_hash().unwrap(), expected_hash);
        assert_eq!(reopened.read("", INK)?.as_deref(), Some(expected_ink.as_slice()));
        assert_eq!(reopened.read("", OVERLAY)?.as_deref(), Some(expected_overlay.as_slice()));
    }
    Ok(())
}

#[test]
fn lazy_shape_capture_matches_canonical_reference_on_dense_and_adversarial_rows() {
    let make = |n: usize| {
        let rows=(0..n).map(|i| {
            let mut row=drawing("x",&[14],10)["shapes"][0].take();
            row["shapeId"]=json!(format!("shape:{i:04}"));
            row["rendered"][0]["items"][0]["clock"]=json!(100+i);
            row["x"]=json!(i as f64/3.0);
            row
        }).collect::<Vec<_>>();
        json!({"shapes":rows,"tombstones":{"past":{"actor":"web","ts":8}}})
    };
    let before=make(748).to_string();
    let mut next=make(770);
    // A one-row edit, removal, recreation, and changes to the raw props.
    for i in [0,47,371,747] {
        next["shapes"][i]["x"]=json!(-0.0);
        next["shapes"][i]["version"]=json!({"actor":"web","ts":12});
    }
    next["shapes"][19]["props"]=json!({"text":"replaced"});
    next["shapes"].as_array_mut().unwrap().remove(21);
    next["tombstones"]["shape:0021"]=json!({"actor":"web","ts":13});
    for force in [false,true] {
        for raw in [next.to_string(),before.clone()] {
            let old=Update::capture_reference(Some(before.as_bytes()),raw.as_bytes(),force);
            let new=Update::capture_parsed(Some(before.as_bytes()),raw.as_bytes(),force);
            assert!(old.is_ok() && old==new);
        }
    }
    assert!(!exact_json(&json!(-0.0),&json!(0.0)));
    assert!(!exact_json(&json!(1),&json!(1.0)));
    let mut bad=next.clone();
    bad["shapes"][1]["rendered"][0]["items"][0]["clock"]=bad["shapes"][0]["rendered"][0]["items"][0]["clock"].clone();
    assert!(Update::capture_parsed(Some(before.as_bytes()),bad.to_string().as_bytes(),false).is_err());
}

// Opt-in microbenchmark. Both paths parse the same full synthetic overlay
// and must produce exactly the same canonical signed edit object.
#[test]
#[ignore]
fn dense_lazy_shape_capture_microbenchmark() {
    let make = |n:usize| {
        let rows=(0..n).map(|i|{
            let mut row=drawing("x",&[14],10)["shapes"][0].take();
            row["shapeId"]=json!(format!("shape:{i:04}"));
            row["rendered"][0]["items"][0]["clock"]=json!(100+i);
            row["x"]=json!(i as f64 /3.0);
            row
        }).collect::<Vec<_>>();
        json!({"shapes":rows}).to_string()
    };
    let mut results=vec![];
    for i in 0..16 {
        let old=make(748+i*22);
        let new=make(770+i*22);
        let run=|optimized:bool|{
            let start=std::time::Instant::now();
            let edit=if optimized {Update::capture_parsed(Some(old.as_bytes()),new.as_bytes(),false)}
                else {Update::capture_reference(Some(old.as_bytes()),new.as_bytes(),false)}.unwrap();
            let time=start.elapsed().as_nanos();
            (std::hint::black_box(edit),time)
        };
        // Warm each exactly once, then alternate the paired order.
        let _=run(false);let _=run(true);
        let ((a,at),(b,bt))=if i%2==0 {let a=run(false);let b=run(true);(a,b)}
            else {let b=run(true);let a=run(false);(a,b)};
        assert!(a==b && a.edits.len()==22);
        results.push(json!({"prior":748+i*22,"reference_ns":at,"candidate_ns":bt,"exact":true}));
    }
    println!("WEFT_CAPTURE_BENCH {}",json!(results));
}

#[test]
fn validated_overlay_reuse_is_bound_to_exact_current_bytes() -> R<()> {
    let (log, _, _, _) = setup("abc");
    let observed=log.index.have.clone();
    let old=read(&log,INK);
    let current=read(&log,OVERLAY);
    let new=page(&old,&[],&[(17,None)]);
    let mut sheet:Value=serde_json::from_slice(&current).unwrap();
    let mut added=drawing("x",&[17],11)["shapes"][0].clone();
    added["shapeId"]="shape:fresh".into();
    sheet["shapes"].as_array_mut().unwrap().push(added);
    let next=serde_json::to_vec(&sheet).unwrap();
    let mut batch=Batch::default();
    put(&mut batch,INK,Some(&old),&new);
    put(&mut batch,OVERLAY,Some(&current),&next);
    let captured=log.follow_lines(&mut batch,&observed)?;
    assert_eq!(captured.len(),1);
    assert!(captured[OVERLAY]==Update::capture(Some(&current),&next,false)?);
    // A different predecessor byte spelling must not reuse this result.
    let mut altered=current.clone();altered.push(b' ');
    let mut stale=Batch::default();
    put(&mut stale,INK,Some(&old),&new);
    put(&mut stale,OVERLAY,Some(&altered),&next);
    assert!(log.follow_lines(&mut stale,&observed)?.is_empty());
    Ok(())
}


#[cfg(unix)]
#[test]
fn checked_append_prior_requires_exact_replay_and_unedited_rows() {
    let mut drawing = Drawing::default();
    let id = "shape:old";
    let row = suffix_row(id, 14, "draw-native");
    let update = suffix_update(id, &row);
    suffix_add(&mut drawing, id, row, &update);
    let flat = drawing.finish(None).unwrap();
    assert!(flat.append_certified);
    let old_run = ink::PenRun { first: ([0x11; 16], 14), last: ([0x11; 16], 14), parent: ([0; 16], 11) };
    let next_run = ink::PenRun { last: ([0x11; 16], 15), ..old_run };
    let mut next = Overlay::read(Some(&flat.bytes)).unwrap();
    next.shapes.push(suffix_row("shape:new", 15, "draw-native"));
    let mut edited = flat.bytes.strip_suffix(b"]}").unwrap().to_vec();
    edited.push(b',');
    edited.extend_from_slice(&serde_json::to_vec(&next.shapes[1]).unwrap());
    edited.extend_from_slice(b"]}");
    let cache = Cache::default();
    cache.keep(Replay { key: OVERLAY.into(), drawing, flat: Some(flat.clone()), ..Default::default() });
    let path = Path::new();
    let checked = |key, path: &Path, prior: &[u8]| cache.checked_fresh_append(
        key, path, None, prior, &edited, old_run, next_run);
    // Internal materialization alone is insufficient, even with all
    // other predicates exact. Only the public current read can qualify.
    assert!(checked(OVERLAY, &path, &flat.bytes).is_none());
    cache.note_append_read(OVERLAY, &flat.bytes);
    let proof = checked(OVERLAY, &path, &flat.bytes).unwrap();
    assert!(proof.used_raw_prefix());
    assert!(Update::capture_fresh_append(proof).unwrap() ==
        Update::capture(Some(&flat.bytes), &edited, false).unwrap());

    let proof_for = |bytes: &[u8]| cache.checked_fresh_append(
        OVERLAY, &path, None, &flat.bytes, bytes, old_run, next_run);
    let mut spacing = edited.clone();
    spacing.insert(0, b' ');
    assert!(!proof_for(&spacing).unwrap().used_raw_prefix());
    let mut reordered = next.shapes.clone();
    reordered.swap(0, 1);
    let reordered = Overlay { shapes: reordered, tombstones: BTreeMap::new() };
    assert!(!proof_for(&serde_json::to_vec(&reordered).unwrap()).unwrap().used_raw_prefix());

    let make_tail = |rows: &[Shape]| {
        let mut bytes = flat.bytes.strip_suffix(b"]}").unwrap().to_vec();
        for row in rows {
            bytes.push(b',');
            bytes.extend_from_slice(&serde_json::to_vec(row).unwrap());
        }
        bytes.extend_from_slice(b"]}");
        bytes
    };
    for bad in [
        suffix_row("shape:old", 15, "draw-native"), // old ID, distinct valid new claim
        suffix_row("shape:new", 14, "draw-native"), // old claim
        suffix_row("shape:new", 16, "draw-native"), // beyond new suffix
        suffix_row("shape:new", 15, "text"), // wrong kind
    ] {
        assert!(proof_for(&make_tail(&[bad])).is_none());
    }
    let new = suffix_row("shape:new", 15, "draw-native");
    let other = suffix_row("shape:other", 15, "draw-native");
    assert!(proof_for(&make_tail(&[new.clone(), new.clone()])).is_none());
    assert!(proof_for(&make_tail(&[new.clone(), other])).is_none());
    let mut foreign = new.clone();
    foreign.data["rendered"][0]["items"][0]["authorUuid"] = json!("22222222-2222-2222-2222-222222222222");
    assert!(proof_for(&make_tail(&[foreign])).is_none());
    let mut wrong_layer = new.clone();
    wrong_layer.data["layer"] = json!({"authorUuid":null,"clock":12});
    assert!(proof_for(&make_tail(&[wrong_layer])).is_none());
    let mut malformed = edited.strip_suffix(b"]}").unwrap().to_vec();
    malformed.extend_from_slice(b",]}");
    assert!(proof_for(&malformed).is_none());
    let mut tombstones = edited.strip_suffix(b"}").unwrap().to_vec();
    tombstones.extend_from_slice(br#","tombstones":{"gone":{"ts":3,"actor":"web"}}}"#);
    assert!(proof_for(&tombstones).is_none());
    let mut trailing = edited.clone();
    trailing.extend_from_slice(b"null]}");
    assert!(proof_for(&trailing).is_none());
    assert!(checked("wrong/overlay", &path, &flat.bytes).is_none());
    let mut changed_bytes = flat.bytes.clone();
    changed_bytes.push(b' ');
    assert!(checked(OVERLAY, &path, &changed_bytes).is_none());
    // A stale rank cannot qualify even if its materialization bytes match.
    cache.0.lock().unwrap().as_mut().unwrap().ranks.push(Rank {
        clock: (1, 0), stream: "main".into(), writer: "test".into(), seq: 1,
    });
    assert!(checked(OVERLAY, &path, &flat.bytes).is_none());
    cache.0.lock().unwrap().as_mut().unwrap().ranks.clear();
    let mut changed = Overlay::read(Some(&flat.bytes)).unwrap();
    changed.shapes[0].data["opacity"] = json!(0.5);
    changed.shapes.push(suffix_row("shape:new", 15, "draw-native"));
    assert!(cache.checked_fresh_append(OVERLAY, &path, None, &flat.bytes,
        &serde_json::to_vec(&changed).unwrap(), old_run, next_run).is_none());
    cache.evict_for_append_test();
    assert!(checked(OVERLAY, &path, &flat.bytes).is_none());
}
