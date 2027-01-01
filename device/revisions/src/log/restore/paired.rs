use super::*;
use crate::log::drawing_fixture as drawing;
use serde_json::{json, Value};

const INK: &str = "11111111-1111-1111-1111-111111111111/ink";
const SHEET: &str = "11111111-1111-1111-1111-111111111111/overlay";

fn reader() -> Log {
    Log::new(Vault::new(&[3; 16], &[4; 32]).unwrap())
}

fn drag() -> R<(Log, Package, Batch)> {
    let mut log = reader();
    let mut ink = ink::empty_page("11111111-1111-1111-1111-111111111111").unwrap();
    drawing::append(&mut ink, 0, drawing::pen(0));
    let mut batch = Batch::default();
    batch.put(INK.into(), None, Some(ink))?;
    batch.put(SHEET.into(), None, Some(drawing::overlay(0, "")))?;
    let seed = log.prepare(WriteContext::new(&[1; 32], 1, (0, 0), 10, 0), "edit", batch)?;
    log.receive(&seed.save, &seed.objects)?;
    let before = log.read("", INK, |_| Err(MISSING))?.unwrap();
    let mut after = before.clone();
    drawing::append(&mut after, 1, drawing::pen(1));
    let mut edit = Batch::default();
    edit.put(INK.into(), Some(before), Some(after))?;
    edit.put(
        SHEET.into(),
        log.read("", SHEET, |_| Err(MISSING))?,
        Some(drawing::overlay(1, "")),
    )?;
    Ok((log, seed, edit))
}

fn signed_pair(log: &Log, edit: Batch) -> R<[Package; 2]> {
    let mut checked = edit.clone();
    log.follow_lines(&mut checked, &log.index.have)?;
    assert!(matches!(
        checked.captured_ink.get(SHEET),
        Some(Change::Shapes(_))
    ));
    assert!(!checked.entries.contains_key(SHEET));

    // Whitespace keeps the same decoded predecessor but forces ordinary
    // capture. Compare complete signed bodies, independently of sealing.
    let mut ordinary = edit.clone();
    ordinary
        .entries
        .get_mut(SHEET)
        .unwrap()
        .0
        .as_mut()
        .unwrap()
        .push(b' ');
    let mut fallback = ordinary.clone();
    log.follow_lines(&mut fallback, &log.index.have)?;
    assert_eq!(fallback.entries[SHEET], ordinary.entries[SHEET]);
    let context = WriteContext::new(&[2; 32], 1, (0, 0), 20, 0);
    let fast = log.prepare(context, "edit", edit)?;
    let full = log.prepare(context, "edit", ordinary)?;
    let body = |p: &Package| wire::encode(&p.save.open(&log.vault, &p.objects)?.1);
    assert_eq!(body(&fast)?, body(&full)?);
    Ok([fast, full])
}

#[test]
fn signed_drag_matches_full_capture_and_reopens_without_a_warm_view() -> R<()> {
    let (log, seed, edit) = drag()?;
    for packet in signed_pair(&log, edit)? {
        let mut cold = reader();
        cold.receive(&seed.save, &seed.objects)?;
        cold.receive(&packet.save, &packet.objects)?;
        let ink = cold.read("", INK, |_| Err(MISSING))?.unwrap();
        let live = ink::live_lines(&ink).unwrap();
        assert_eq!(live.len(), 1);
        assert!(live.contains_key(&([0x11; 16], 15)));
        let overlay = cold.read("", SHEET, |_| Err(MISSING))?.unwrap();
        let sheet: Value = serde_json::from_slice(&overlay).unwrap();
        assert_eq!(sheet["shapes"].as_array().unwrap().len(), 1);
        assert_eq!(sheet["shapes"][0]["rendered"][0]["items"][0]["clock"], 15);
    }
    Ok(())
}

#[test]
fn altered_inputs_cannot_borrow_the_selected_predecessor_or_its_claims() -> R<()> {
    let (mut log, _, edit) = drag()?;
    let context = WriteContext::new(&[2; 32], 1, (0, 0), 20, 0);
    let mut altered = edit.clone();
    let old = altered.entries.get_mut(SHEET).unwrap().0.as_mut().unwrap();
    let at = old.windows(6).position(|s| s == b"sample").unwrap();
    old[at] = b'S';
    // Different ID of the same length. That predecessor would disappear
    // without a deletion stamp if replaced by the selected sheet.
    assert!(log.prepare(context, "edit", altered).is_err());
    let mut bad: Value = serde_json::from_slice(&drawing::overlay(1, "")).unwrap();
    bad["shapes"][0]["rendered"][0]["items"][0]["clock"] = json!(16);
    let mut double: Value = serde_json::from_slice(&drawing::overlay(1, "")).unwrap();
    let mut other = double["shapes"][0].clone();
    other["shapeId"] = json!("other");
    double["shapes"].as_array_mut().unwrap().push(other);
    for invalid in [bad, double, json!({"shapes":[]})] {
        let mut attempt = edit.clone();
        attempt.entries.get_mut(SHEET).unwrap().1 = Some(invalid.to_string().into_bytes());
        assert!(log.prepare(context, "edit", attempt).is_err());
    }

    let mut forced = edit.clone();
    forced.force.insert(SHEET.into());
    log.follow_lines(&mut forced, &log.index.have)?;
    assert_eq!(forced.entries[SHEET], edit.entries[SHEET]);
    let seen = log.index.have.clone();
    let mut rename = Batch::default();
    rename.put(
        "page-11111111-1111-1111-1111-111111111111/name".into(),
        None,
        Some(b"A".to_vec()),
    )?;
    let later = log.prepare(context, "edit", rename)?;
    log.receive(&later.save, &later.objects)?;
    let mut stale = edit.clone();
    log.follow_lines(&mut stale, &seen)?;
    assert_eq!(stale.entries[SHEET], edit.entries[SHEET]);
    Ok(())
}

#[test]
fn equivalent_sheet_after_release_does_not_add_an_empty_signed_change() -> R<()> {
    let (mut log, _, mut edit) = drag()?;
    let mut release = Batch::default();
    let stamp = json!({"shapes":[],"tombstones":{"shape:sample":{"actor":"writer","ts":20}}});
    release.put(
        SHEET.into(),
        log.read("", SHEET, |_| Err(MISSING))?,
        Some(stamp.to_string().into_bytes()),
    )?;
    let save = log.prepare(
        WriteContext::new(&[3; 32], 1, (0, 0), 20, 0),
        "edit",
        release,
    )?;
    log.receive(&save.save, &save.objects)?;
    let prior = log.read("", SHEET, |_| Err(MISSING))?.unwrap();
    let mut equivalent = prior.clone();
    equivalent.push(b' ');
    edit.entries
        .insert(SHEET.into(), (Some(prior), Some(equivalent)));
    log.follow_lines(&mut edit, &log.index.have)?;
    assert!(edit.captured_ink.contains_key(INK));
    assert!(!edit.captured_ink.contains_key(SHEET));
    assert!(!edit.entries.contains_key(SHEET));
    Ok(())
}

const MAKO: &[u8] = include_bytes!("../../../../../fixtures/mako-p1.rm");

fn label(id: &str, owner: ink::Portable) -> Value {
    json!({
        "shapeId":id,"kind":"text","props":{"text":"X"},
        "x":1,"y":2,"rotation":0,"version":{"actor":"a","ts":1},
        "state":"live","renderRevision":"c",
        "rendered":[{"partKey":"glyph:0","sourceLength":1,"contentHash":"b",
          "items":[{"authorUuid":ink::uuid_string(owner.0),"clock":owner.1}]}]
    })
}

#[test]
fn dense_page_keeps_a_live_label_but_reconciles_an_erased_owner() -> R<()> {
    use crate::overlay::{reconcile_sheets, Reconciled};

    let page = MAKO;
    let mut ids: Vec<_> = ink::live_lines(page).unwrap().into_keys().collect();
    ids.sort_unstable();
    let (owner, free) = (ids[0], ids[1]);
    let mut after = page.to_vec();
    ink::retire_lines(&mut after, [free].into()).unwrap();
    let mut label = json!({"shapes":[label("title", owner)]});
    let prior = label.to_string().into_bytes();
    label["shapes"][0]["opacity"] = json!(0.5);
    label["shapes"][0]["opacityVersion"] = json!({"actor":"a","ts":2});
    let edited = label.to_string().into_bytes();
    let Some(Reconciled::Original(old, next)) =
        reconcile_sheets(page, &after, &prior, Some(&edited))
    else {
        panic!("retiring unrelated ink should preserve the label");
    };
    let update = shapes::Update::capture_validated(old, next)?;
    assert!(!update.empty());
    assert!(update == shapes::Update::capture(Some(&prior), &edited, false)?);
    ink::retire_lines(&mut after, [owner].into()).unwrap();
    assert!(matches!(
        reconcile_sheets(page, &after, &prior, Some(&edited)),
        Some(Reconciled::Adjusted(_))
    ));
    Ok(())
}

#[cfg(unix)]
#[test]
fn signed_mako_erase_preserves_anchors_on_reopen() -> Result<(), Box<dyn std::error::Error>> {
    let mut expected = ink::edit_lines(MAKO).unwrap();
    let mut anchored: Vec<_> = expected
        .iter()
        .filter_map(|(&id, (_, _, anchor))| anchor.is_some().then_some(id))
        .collect();
    anchored.sort_unstable();
    let (keep, erase) = (anchored[0], anchored[1]);
    let original = json!({"shapes":[label("a", keep), label("b", erase)]});
    let mut log = reader();
    let mut first = Batch::default();
    first.put(INK.into(), None, Some(MAKO.to_vec()))?;
    first.put(SHEET.into(), None, Some(serde_json::to_vec(&original)?))?;
    let seed = log.prepare(WriteContext::new(&[1; 32], 1, (0, 0), 10, 0), "edit", first)?;
    log.receive(&seed.save, &seed.objects)?;

    let before = log.read("", INK, |_| Err(MISSING))?.unwrap();
    let mut after = before.clone();
    ink::retire_lines(&mut after, [erase].into()).unwrap();
    expected.remove(&erase);
    let mut next = json!({"shapes":[label("a", keep)],"tombstones":{"b":{"actor":"a","ts":2}}});
    next["shapes"][0]["opacity"] = json!(0.5);
    next["shapes"][0]["opacityVersion"] = json!({"actor":"a","ts":2});
    let mut edit = Batch::default();
    edit.put(INK.into(), Some(before), Some(after))?;
    edit.put(
        SHEET.into(),
        log.read("", SHEET, |_| Err(MISSING))?,
        Some(serde_json::to_vec(&next)?),
    )?;

    for packet in signed_pair(&log, edit)? {
        let dir = tempfile::tempdir()?;
        let open = || crate::Journal::open(dir.path(), Vault::new(&[3; 16], &[4; 32]).unwrap());
        let mut journal = open()?;
        journal.receive(&seed.save, &seed.objects)?;
        journal.receive(&packet.save, &packet.objects)?;
        let tag = journal.inventory().tag;
        drop(journal);

        let mut cold = open()?;
        assert_eq!(cold.inventory().tag, tag);
        cold.receive(&packet.save, &packet.objects)?;
        assert_eq!(cold.inventory().tag, tag);
        assert!(cold.pending_keys().is_empty());
        cold.check_page("", INK.strip_suffix("/ink").unwrap())?;
        let ink = cold.read("", INK)?.unwrap();
        // Compare all surviving samples, parent IDs and text-anchor hashes.
        assert!(ink::edit_lines(&ink).unwrap() == expected);
        let sheet: Value = serde_json::from_slice(&cold.read("", SHEET)?.unwrap())?;
        assert_eq!(sheet, next);
    }
    Ok(())
}
