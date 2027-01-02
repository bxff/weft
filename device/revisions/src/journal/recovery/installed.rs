//! Upgrade a v3 installation whose original signed saves did not change.
use super::*;
use crate::ink;

const INK: &str = "11111111-1111-1111-1111-111111111111/ink";
const WRITER: &str = "77777777777777777777777777777777";

fn open(dir: &Path) -> io::Result<Journal> {
    Journal::open(dir, Vault::new(&[61; 16], &[62; 32]).unwrap())
}

fn previous_saves() -> io::Result<Vec<Save>> {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../../../previous-format.fixture.json"))?;
    Ok(serde_json::from_value(fixture["saves"].clone())?)
}

fn prior_page() -> Vec<u8> {
    let old: ink::NativeCheckpoint = postcard::from_bytes(include_bytes!(
        "../../../../../fixtures/format-origin-v1.postcard"
    ))
    .unwrap();
    assert_eq!(old.page().len(), 637);
    old.page().to_vec()
}

fn install(dir: &Path, provenance: Provenance, interrupted: bool) -> io::Result<Vec<u8>> {
    let mut j = open(dir)?;
    let saves = previous_saves()?;
    j.receive(&saves[0], &Objects::new())?;
    j.confirm(&j.inventory())?;
    j.attach(WRITER, provenance, Some(&j.inventory().tag))?;
    j.receive(&saves[1], &Objects::new())?;
    j.confirm(&j.inventory())?;
    let d = j.delivery(WRITER, false)?.unwrap();
    assert_eq!(d.keys, [INK]);
    j.stage_delivery(&d)?;
    assert_eq!(j.read("", INK)?.unwrap().len(), 604);
    if !interrupted {
        // A normal install records its selection, not its page bytes.
        j.finish_delivery(&d, || Ok(()))?;
        assert!(j.state.copies[WRITER].view.files.is_empty());
    }
    Ok(prior_page())
}

// Append a one-sample v6 pen at (77, 2) on layer 0:11, with a fresh
// item and timestamp in the existing second writer's dictionary.
fn with_pen(page: Vec<u8>) -> Vec<u8> {
    add_pen(page, 2, 402)
}

fn add_pen(mut page: Vec<u8>, actor: u8, clock: u64) -> Vec<u8> {
    let mut point = Vec::new();
    point.extend(77f32.to_le_bytes());
    point.extend(2f32.to_le_bytes());
    point.extend([0, 0, 20, 0, 0, 128]);
    let mut pen = vec![3, 0x14, 17, 0, 0, 0, 0x24, 0, 0, 0, 0, 0x38];
    pen.extend(2f64.to_le_bytes());
    pen.extend([0x44, 0, 0, 0, 0, 0x5c]);
    pen.extend((point.len() as u32).to_le_bytes());
    pen.extend(point);
    pen.extend([0x6f, actor]);
    crate::codec::write_var(&mut pen, clock);
    let mut row = vec![0x1f, 0, 11, 0x2f, actor];
    crate::codec::write_var(&mut row, clock);
    row.extend([0x3f, 0, 0, 0x4f, 0, 0, 0x54, 0, 0, 0, 0, 0x6c]);
    row.extend((pen.len() as u32).to_le_bytes());
    row.extend(pen);
    page.extend((row.len() as u32).to_le_bytes());
    page.extend([0, 0, 2, 5]);
    page.extend(row);
    page
}

#[test]
fn chronological_text_keeps_both_authenticated_page_digests() -> io::Result<()> {
    const LIVE: &str = "3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d"; // Vault scope in open().
    const DOC: &str = "11111111-1111-1111-1111-000000000012";
    let raw = include_bytes!("../../../../../fixtures/format-origin-chronological.rm");
    let content = br#"{"fileType":"notebook","pages":["11111111-1111-1111-1111-111111111111"]}"#;
    let dir = tempfile::tempdir()?;
    let mut j = open(dir.path())?;
    j.capture(
        LIVE,
        [
            Ok(("document".into(), DOC.as_bytes().to_vec())),
            Ok(("content".into(), content.to_vec())),
            Ok((INK.into(), raw.to_vec())),
        ],
        || Ok(()),
    )?;
    j.capture(
        LIVE,
        [Ok((INK.into(), add_pen(raw.to_vec(), 1, 1201)))],
        || Ok(()),
    )?;
    j.confirm(&j.inventory())?;
    let basis = j.read("", INK)?.unwrap();
    let prior = j.log.archived_ink("", INK).unwrap().page().to_vec();
    assert!(basis != prior);
    j.attach(WRITER, Provenance::Editor, Some(&j.head(LIVE).unwrap()))?;
    // The editor wrote the pen before its text frame. Its exact file
    // differs from the materialized save, but the index predates both.
    let mut observed = add_pen(basis.clone(), 1, 1202);
    let mut rest = basis.strip_prefix(crate::codec::HEADER).unwrap();
    loop {
        let offset = basis.len() - rest.len();
        if crate::codec::read_frame(&mut rest).unwrap().header[3] == 7 {
            observed[offset..].rotate_left(basis.len() - offset);
            break;
        }
    }
    j.capture(WRITER, [Ok((INK.into(), observed))], || Ok(()))?;
    assert!(matches!(
        j.state.copies[WRITER].view.files.get(INK),
        Some(Value::Exact(_))
    ));
    j.capture(
        LIVE,
        [Ok((INK.into(), add_pen(basis.clone(), 1, 1203)))],
        || Ok(()),
    )?;
    j.confirm(&j.inventory())?;
    let d = j.delivery(WRITER, false)?.unwrap();
    j.stage_delivery(&d)?;
    let matches = |file: &[u8]| {
        j.matches_earlier_index(&d, DOC, INK, &Sha256::digest(file), file.len() as u64)
    };
    assert!(matches(&prior));
    assert!(matches(&basis));
    assert!(!matches(raw));
    Ok(())
}

#[test]
fn chronological_text_keeps_later_unrecognized_records() -> io::Result<()> {
    for previous in [false, true] {
        let dir = tempfile::tempdir()?;
        let mut j = open(dir.path())?;
        let raw = include_bytes!("../../../../../fixtures/format-origin-chronological.rm");
        let mut put = |before, after| -> io::Result<()> {
            let mut batch = Batch::default();
            batch.put(INK.into(), before, Some(after)).unwrap();
            j.publish("edit", batch)?;
            Ok(())
        };
        put(None, raw.to_vec())?;
        put(Some(raw.to_vec()), add_pen(raw.to_vec(), 1, 1201))?;
        let prior = j.log.archived_ink("", INK).unwrap().page().to_vec();
        let basis = j.read("", INK)?.unwrap();
        assert!(basis != prior);
        let before = if previous { prior } else { basis };
        let mut after = before.clone();
        after.extend([1, 0, 0, 0, 0, 1, 1, 255, 42]);
        let mut next = Batch::default();
        next.put(INK.into(), Some(before), Some(after.clone()))
            .unwrap();
        j.publish("edit", next)?;
        drop(j);
        let j = open(dir.path())?;
        assert!(j.pending_keys().contains(INK));
        assert_eq!(j.read("", INK)?, Some(after));
    }
    Ok(())
}

#[test]
fn reordering_a_style_during_a_pen_save_is_not_a_user_edit() -> io::Result<()> {
    let raw = include_bytes!("../../../../../fixtures/format-origin-chronological.rm");
    for (provenance, interrupted) in [
        (Provenance::Editor, false),
        (Provenance::Stock, false),
        (Provenance::Editor, true),
        (Provenance::Stock, true),
    ] {
        let dir = tempfile::tempdir()?;
        let mut j = open(dir.path())?;
        let mut first = Batch::default();
        first.put(INK.into(), None, Some(raw.to_vec())).unwrap();
        j.publish("edit", first)?;
        j.confirm(&j.inventory())?;
        j.attach(WRITER, provenance, Some(&j.inventory().tag))?;
        let mut second = Batch::default();
        second
            .put(
                INK.into(),
                Some(raw.to_vec()),
                Some(add_pen(raw.to_vec(), 1, 1201)),
            )
            .unwrap();
        j.publish("edit", second)?;
        j.confirm(&j.inventory())?;
        let versions = j.log.versions();
        let signed = j.log.archived_ink("", INK).unwrap();
        let prior = signed.page().to_vec();
        let corrected = j.read("", INK)?.unwrap();
        assert_eq!(prior.len(), corrected.len());
        assert!(prior != corrected);
        let capture =
            |b: &[u8]| ink::native_apply(None, &[ink::native_changes(None, b).unwrap()]).unwrap();
        assert_eq!(capture(&corrected), signed);
        // Same bytes with an actual snapshot on input must retain their style.
        let snapshot = capture(&prior);
        assert_ne!(snapshot.normalized_hash(), signed.normalized_hash());
        assert_eq!(snapshot.delivery_bytes().as_ref(), prior);
        let d = j.delivery(WRITER, false)?.unwrap();
        assert_eq!(d.keys, [INK]);
        j.stage_delivery(&d)?;
        if interrupted {
            let added = add_pen(corrected.clone(), 1, 1202);
            if provenance == Provenance::Editor {
                assert!(j.continued_ink(&d, INK, &added)?);
            } else {
                assert!(j.original_ink(&d, INK, &added).is_err());
            }
            let proof = j.original_ink(&d, INK, &prior)?;
            j.finish_install(&d, Some(proof), || Ok(()))?;
        } else {
            j.finish_delivery(&d, || Ok(()))?;
        }
        drop(j);
        let mut j = open(dir.path())?;
        j.capture(WRITER, [Ok((INK.into(), prior.clone()))], || Ok(()))?;
        assert_eq!(j.log.versions(), versions);
        assert!(j.needs_install(WRITER));
        let d = j.delivery(WRITER, false)?.unwrap();
        assert_eq!(d.keys, [INK]);
        assert_eq!(j.read(&d.parent, INK)?.unwrap(), prior);
        assert_eq!(j.read(&d.source, INK)?.unwrap(), corrected);
        j.stage_delivery(&d)?;
        j.finish_delivery(&d, || Ok(()))?;
        drop(j);
        let mut j = open(dir.path())?;
        j.capture(WRITER, [Ok((INK.into(), corrected.clone()))], || Ok(()))?;
        assert!(!j.needs_install(WRITER));
        assert_eq!(j.log.versions(), versions);
        let next = add_pen(corrected, 1, 1202);
        j.capture(WRITER, [Ok((INK.into(), next.clone()))], || Ok(()))?;
        assert_eq!(j.ids().len(), 3);
        assert_eq!(j.log.archived_ink("", INK).unwrap(), capture(&next));
    }
    Ok(())
}

#[test]
fn installed_old_projection_never_becomes_a_new_user_edit() -> io::Result<()> {
    for (provenance, interrupted) in [
        (Provenance::Editor, false),
        (Provenance::Stock, false),
        (Provenance::Editor, true),
        (Provenance::Stock, true),
    ] {
        for pen in [false, true] {
            let dir = tempfile::tempdir()?;
            let old = install(dir.path(), provenance, interrupted)?;
            let observed = if pen {
                with_pen(old.clone())
            } else {
                old.clone()
            };
            let mut j = open(dir.path())?;
            let versions = j.log().versions();
            let expected = j.log().archived_ink("", INK).unwrap();
            let edit = ink::native_changes(Some(&old), &observed).unwrap();
            let expected = ink::native_apply(Some(&expected), &[edit]).unwrap();
            if interrupted {
                let d = j.delivery(WRITER, true)?.unwrap();
                let mut wrong = observed.clone();
                wrong[64] ^= 1;
                assert!(j.original_ink(&d, INK, &wrong).is_err());
                if pen && provenance == Provenance::Stock {
                    assert!(j.original_ink(&d, INK, &observed).is_err());
                    assert!(j.delivery(WRITER, true)?.is_some());
                    assert_eq!(j.ids().len(), 2);
                    continue;
                }
                let prior = j.original_ink(&d, INK, &observed)?;
                j.finish_install(&d, Some(prior), || Ok(()))?;
            }
            j.capture(WRITER, [Ok((INK.into(), observed.clone()))], || Ok(()))?;
            assert_eq!(j.ids().len(), 2 + usize::from(pen));
            assert!(j.log().versions().starts_with(&versions));
            assert_eq!(j.log().archived_ink("", INK).unwrap(), expected);
            assert_eq!(expected.page().len(), if pen { 683 } else { 604 });
            assert!(j.pending_keys().is_empty());
            drop(j);
            let mut j = open(dir.path())?;
            assert!(j.needs_install(WRITER));
            j.capture(WRITER, [Ok((INK.into(), observed.clone()))], || Ok(()))?;
            assert_eq!(j.ids().len(), 2 + usize::from(pen));
            if pen {
                assert!(j.delivery(WRITER, false)?.is_none());
                j.confirm(&j.inventory())?;
            }
            let d = j.delivery(WRITER, false)?.unwrap();
            assert_eq!(d.keys, [INK]);
            assert_eq!(j.read(&d.parent, INK)?, Some(observed));
            assert_eq!(j.read(&d.source, INK)?.unwrap(), expected.page());
            j.stage_delivery(&d)?;
            j.finish_delivery(&d, || Ok(()))?;
            drop(j);
            let mut j = open(dir.path())?;
            j.capture(WRITER, [Ok((INK.into(), expected.page().to_vec()))], || {
                Ok(())
            })?;
            assert!(!j.needs_install(WRITER));
            assert!(j.delivery(WRITER, false)?.is_none());
            assert_eq!(j.ids().len(), 2 + usize::from(pen));
        }
    }
    Ok(())
}

#[test]
fn interrupted_observation_and_native_resave_do_not_request_a_correction() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let old = install(dir.path(), Provenance::Editor, false)?;
    let mut j = open(dir.path())?;
    let head = j.head(WRITER);
    let lost_race = j.capture(WRITER, [Ok((INK.into(), old))], || Err(stale()));
    assert_eq!(lost_race.unwrap_err().kind(), io::ErrorKind::WouldBlock);
    assert_eq!(j.head(WRITER), head);
    drop(j);
    let mut j = open(dir.path())?;
    assert!(!j.needs_install(WRITER));
    // The native reader's own save uses a different ordering and dictionary.
    let native = include_bytes!("../../../../../fixtures/format-origin-reopened.rm");
    let projected = j.read("", INK)?.unwrap();
    assert_eq!(native.len(), projected.len());
    assert_ne!(native.as_slice(), projected);
    j.capture(WRITER, [Ok((INK.into(), native.to_vec()))], || Ok(()))?;
    assert_eq!(j.ids().len(), 2);
    assert!(!j.needs_install(WRITER));
    assert!(j.delivery(WRITER, false)?.is_none());
    assert_eq!(j.read(&j.head(WRITER).unwrap(), INK)?.unwrap(), native);
    Ok(())
}

#[test]
fn native_resave_before_correction_does_not_publish_old_formatting() -> io::Result<()> {
    let native = include_bytes!("../../../../../fixtures/format-origin-reopened.rm");
    for pen in [false, true] {
        let dir = tempfile::tempdir()?;
        let old = install(dir.path(), Provenance::Editor, false)?;
        let mut j = open(dir.path())?;
        j.capture(WRITER, [Ok((INK.into(), old))], || Ok(()))?;
        assert!(j.needs_install(WRITER));
        drop(j);
        let mut j = open(dir.path())?;
        let mut after = native.to_vec();
        if pen {
            after = with_pen(after);
        }
        let before = j.log().archived_ink("", INK).unwrap();
        let delta = ink::native_changes(Some(native), &after).unwrap();
        let expected = ink::native_apply(Some(&before), &[delta]).unwrap();
        j.capture(WRITER, [Ok((INK.into(), after.clone()))], || Ok(()))?;
        assert_eq!(j.ids().len(), 2 + usize::from(pen));
        assert_eq!(j.log().archived_ink("", INK).unwrap(), expected);
        assert_eq!(j.read(&j.head(WRITER).unwrap(), INK)?.unwrap(), after);
        assert_eq!(j.needs_install(WRITER), pen);
    }
    Ok(())
}

const METADATA: &[u8] = br#"{"type":"DocumentType","visibleName":"Book","parent":""}"#;

fn publish_metadata(j: &mut Journal) -> io::Result<()> {
    let mut batch = Batch::default();
    batch
        .put("metadata".into(), None, Some(METADATA.to_vec()))
        .map_err(io::Error::other)?;
    j.publish("edit", batch)?;
    j.confirm(&j.inventory())
}

#[test]
fn later_metadata_requires_a_fresh_proof_then_finishes_both_installs() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let old = install(dir.path(), Provenance::Stock, true)?;
    let mut j = open(dir.path())?;
    let d = j.delivery(WRITER, true)?.unwrap();
    let proof = j.original_ink(&d, INK, &old)?;
    publish_metadata(&mut j)?;
    let error = j.finish_install(&d, Some(proof), || panic!("stale cleanup"));
    assert_eq!(error.unwrap_err().kind(), io::ErrorKind::WouldBlock);
    drop(j);
    let mut j = open(dir.path())?;
    assert!(j.delivery(WRITER, true)?.as_ref() == Some(&d));
    // A larger set paired with the original tag cannot authorize a
    // resume even if the caller and pending receipt agree with each other.
    let mut wrong_selection = d.clone();
    wrong_selection.selection.have = j.inventory().have;
    j.state.copies.get_mut(WRITER).unwrap().pending = Some(wrong_selection.clone());
    assert!(j.original_ink(&wrong_selection, INK, &old).is_err());
    j.state.copies.get_mut(WRITER).unwrap().pending = Some(d.clone());
    let mut wrong = old.clone();
    wrong[64] ^= 1;
    assert!(j.original_ink(&d, INK, &wrong).is_err());
    assert!(j.original_ink(&d, INK, &with_pen(old.clone())).is_err());
    let fresh = j.original_ink(&d, INK, &old)?;
    j.finish_install(&d, Some(fresh), || Ok(()))?;
    drop(j);
    let mut j = open(dir.path())?;
    assert!(j.delivery(WRITER, true)?.is_none());
    j.capture(WRITER, [Ok((INK.into(), old.clone()))], || Ok(()))?;
    assert_eq!(j.ids().len(), 3);
    let next = j.delivery(WRITER, false)?.unwrap();
    assert_eq!(next.keys, [INK, "metadata"]);
    assert_ne!(next.source, d.source);
    assert_eq!(j.read(&next.parent, INK)?, Some(old));
    assert_eq!(j.read(&next.parent, "metadata")?, None);
    assert_eq!(j.read(&next.source, "metadata")?.unwrap(), METADATA);
    assert_eq!(j.read(&next.source, INK)?.unwrap().len(), 604);
    j.stage_delivery(&next)?;
    j.finish_delivery(&next, || Ok(()))?;
    drop(j);
    let mut j = open(dir.path())?;
    assert!(!j.needs_install(WRITER));
    assert!(j.delivery(WRITER, false)?.is_none());
    assert!(!j.unpublished(WRITER));
    assert_eq!(j.ids().len(), 3);
    assert_eq!(
        j.read(&j.head(WRITER).unwrap(), "metadata")?.unwrap(),
        METADATA
    );
    // A real later save must still have a usable base after the old
    // inventory tag is no longer pinned by either installation.
    let pen = with_pen(j.read("", INK)?.unwrap());
    j.capture(WRITER, [Ok((INK.into(), pen.clone()))], || Ok(()))?;
    assert_eq!(j.ids().len(), 4);
    assert!(j.unpublished(WRITER));
    assert_eq!(j.read(&j.head(WRITER).unwrap(), INK)?, Some(pen));
    j.confirm(&j.inventory())?;
    assert!(!j.unpublished(WRITER));
    Ok(())
}

#[test]
fn later_edits_on_another_page_preserve_the_interrupted_editor_pen() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let old = install(dir.path(), Provenance::Editor, true)?;
    let pen = with_pen(old.clone());
    let mut j = open(dir.path())?;
    let d = j.delivery(WRITER, true)?.unwrap();
    let page = "22222222-2222-2222-2222-222222222222";
    let key = format!("{page}/ink");
    let blank = ink::empty_page(page).unwrap();
    let mut batch = Batch::default();
    batch
        .put(key.clone(), None, Some(blank.clone()))
        .map_err(io::Error::other)?;
    j.publish("edit", batch)?;
    assert!(j.original_ink(&d, INK, &pen).is_err());
    j.confirm(&j.inventory())?;
    let fresh = j.original_ink(&d, INK, &pen)?;
    j.finish_install(&d, Some(fresh), || Ok(()))?;
    drop(j);
    let mut j = open(dir.path())?;
    let signed = j.log().archived_ink("", INK).unwrap();
    let edit = ink::native_changes(Some(&old), &pen).unwrap();
    let expected = ink::native_apply(Some(&signed), &[edit]).unwrap();
    j.capture(WRITER, [Ok((INK.into(), pen.clone()))], || Ok(()))?;
    assert_eq!(j.ids().len(), 4);
    assert_eq!(j.log().archived_ink("", INK).unwrap(), expected);
    assert_eq!(j.read("", &key)?, Some(blank));
    assert!(j.delivery(WRITER, false)?.is_none());
    j.confirm(&j.inventory())?;
    let next = j.delivery(WRITER, false)?.unwrap();
    assert_eq!(next.keys, [INK, &key]);
    assert_eq!(j.read(&next.parent, INK)?, Some(pen));
    j.stage_delivery(&next)?;
    j.finish_delivery(&next, || Ok(()))?;
    drop(j);
    let j = open(dir.path())?;
    assert!(!j.needs_install(WRITER));
    assert!(!j.unpublished(WRITER));
    Ok(())
}

#[test]
fn mixed_install_keeps_every_proven_old_page_and_leaves_exact_targets_alone() -> io::Result<()> {
    for source in [Provenance::Editor, Provenance::Stock] {
        mixed_install(source)?;
    }
    Ok(())
}

fn mixed_install(provenance: Provenance) -> io::Result<()> {
    const SECOND: &str = "22222222-2222-2222-2222-222222222222/ink";
    const THIRD: &str = "33333333-3333-3333-3333-333333333333/ink";
    let old = prior_page();
    let saves = previous_saves()?;
    let dir = tempfile::tempdir()?;
    let mut j = open(dir.path())?;
    j.receive(&saves[0], &Objects::new())?;
    let first = j.read("", INK)?.unwrap();
    let mut initial = Batch::default();
    initial
        .put(SECOND.into(), None, Some(first.clone()))
        .map_err(io::Error::other)?;
    j.publish("edit", initial)?;
    j.confirm(&j.inventory())?;
    j.attach(WRITER, provenance, Some(&j.inventory().tag))?;
    j.receive(&saves[1], &Objects::new())?;
    let saved = include_bytes!("../../../../../fixtures/format-origin-reopened.rm");
    let blank = ink::empty_page(THIRD.strip_suffix("/ink").unwrap()).unwrap();
    let mut changes = Batch::default();
    changes
        .put(SECOND.into(), Some(first), Some(saved.to_vec()))
        .map_err(io::Error::other)?;
    changes
        .put(THIRD.into(), None, Some(blank.clone()))
        .map_err(io::Error::other)?;
    changes
        .put("metadata".into(), None, Some(METADATA.to_vec()))
        .map_err(io::Error::other)?;
    j.publish("edit", changes)?;
    j.confirm(&j.inventory())?;
    let d = j.delivery(WRITER, false)?.unwrap();
    assert_eq!(d.keys, [INK, SECOND, THIRD, "metadata"]);
    assert_eq!(
        j.log()
            .archived_ink("", SECOND)
            .unwrap()
            .prior_projection()
            .unwrap(),
        old
    );
    j.stage_delivery(&d)?;
    drop(j);
    let mut j = open(dir.path())?;
    assert!(j.original_ink(&d, INK, &with_pen(old.clone())).is_err());
    let first = j.original_ink(&d, INK, &old)?;
    assert_eq!(first.key(), INK);
    let duplicate = j.original_ink(&d, INK, &old)?;
    let rejected = j.finish_installs(&d, vec![first, duplicate], || panic!("duplicate proof"));
    assert_eq!(rejected.unwrap_err().kind(), io::ErrorKind::InvalidData);
    assert!(j.delivery(WRITER, true)?.as_ref() == Some(&d));
    let pages = [SECOND, INK].map(|key| j.original_ink(&d, key, &old).unwrap());
    j.finish_installs(&d, pages.into(), || Ok(()))?;
    drop(j);
    let mut j = open(dir.path())?;
    let next = j.delivery(WRITER, false)?.unwrap();
    assert_eq!(next.keys, [INK, SECOND]);
    for key in [INK, SECOND] {
        assert_eq!(j.read(&next.parent, key)?.unwrap(), old);
        assert_eq!(j.read(&next.source, key)?.unwrap().len(), 604);
    }
    assert_eq!(j.read(&next.parent, THIRD)?, Some(blank));
    assert_eq!(j.read(&next.parent, "metadata")?.unwrap(), METADATA);
    j.stage_delivery(&next)?;
    j.finish_delivery(&next, || Ok(()))?;
    drop(j);
    let j = open(dir.path())?;
    assert!(!j.needs_install(WRITER));
    assert!(!j.unpublished(WRITER));
    assert_eq!(j.ids().len(), 4);
    Ok(())
}

#[test]
fn later_page_or_paper_edits_keep_the_prior_install_pending() -> io::Result<()> {
    let overlay = br#"{"shapes":[],"tombstones":{"stale":{"ts":1,"actor":"a"}}}"#;
    let content = br#"{"fileType":"notebook","pages":["11111111-1111-1111-1111-111111111111"]}"#;
    let photo = include_bytes!("../../../../../fixtures/test-photo.png");
    for (key, replacement) in [
        (INK, None),
        (
            "11111111-1111-1111-1111-111111111111/overlay",
            Some(overlay.as_slice()),
        ),
        (
            "11111111-1111-1111-1111-111111111111/photo.png",
            Some(photo.as_slice()),
        ),
        ("content", Some(content.as_slice())),
    ] {
        let dir = tempfile::tempdir()?;
        let old = install(dir.path(), Provenance::Stock, true)?;
        let mut j = open(dir.path())?;
        let d = j.delivery(WRITER, true)?.unwrap();
        let before = j.read("", key)?;
        let after = replacement
            .map(<[u8]>::to_vec)
            .unwrap_or_else(|| with_pen(before.clone().unwrap()));
        let mut batch = Batch::default();
        batch
            .put(key.into(), before, Some(after))
            .map_err(io::Error::other)?;
        j.publish("edit", batch)?;
        j.confirm(&j.inventory())?;
        drop(j);
        let j = open(dir.path())?;
        assert!(j.fully_confirmed());
        assert!(j.original_ink(&d, INK, &old).is_err(), "{key}");
        assert!(j.delivery(WRITER, true)?.as_ref() == Some(&d));
    }
    Ok(())
}

#[test]
fn correcting_the_old_page_preserves_unrelated_physical_metadata() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let old = install(dir.path(), Provenance::Editor, false)?;
    let mut j = open(dir.path())?;
    publish_metadata(&mut j)?;
    let d = j.delivery(WRITER, false)?.unwrap();
    assert_eq!(d.keys, ["metadata"]);
    j.stage_delivery(&d)?;
    j.finish_delivery(&d, || Ok(()))?;
    let mut physical = METADATA.to_vec();
    physical.push(b'\n');
    j.capture(
        WRITER,
        [
            Ok((INK.into(), old)),
            Ok(("metadata".into(), physical.clone())),
        ],
        || Ok(()),
    )?;
    assert_eq!(j.ids().len(), 3);
    drop(j);
    let mut j = open(dir.path())?;
    let d = j.delivery(WRITER, false)?.unwrap();
    assert_eq!(d.keys, [INK]);
    j.stage_delivery(&d)?;
    j.finish_delivery(&d, || Ok(()))?;
    assert_eq!(
        j.read(&j.head(WRITER).unwrap(), "metadata")?,
        Some(physical)
    );
    assert!(!j.needs_install(WRITER));
    assert!(j.delivery(WRITER, false)?.is_none());
    Ok(())
}

// The stock test uses an actual v0.3.18 receipt for a first annotation.
// Exercise the other receipt type here: a pinned page and its new overlay.
#[test]
fn retry_only_a_held_group_in_the_same_page_lifetime() -> io::Result<()> {
    const OVERLAY: &str = "11111111-1111-1111-1111-111111111111/overlay";
    let overlay = br#"{"shapes":[],"tombstones":{"stale":{"ts":1,"actor":"a"}}}"#;
    for replaced in [false, true] {
        let dir = tempfile::tempdir()?;
        let mut j = open(dir.path())?;
        j.receive(&previous_saves()?[0], &Objects::new())?;
        j.attach(WRITER, Provenance::Editor, Some(&j.inventory().tag))?;
        let old = j.read("", INK)?.unwrap();
        if replaced {
            let mut remove = Batch::default();
            remove.put(INK.into(), Some(old.clone()), None).unwrap();
            j.publish("edit", remove)?;
        }
        let mut batch = Batch::default();
        batch
            .put(INK.into(), j.read("", INK)?, Some(with_pen(old.clone())))
            .unwrap();
        batch
            .put(OVERLAY.into(), None, Some(overlay.to_vec()))
            .unwrap();
        j.publish("edit", batch)?;
        j.confirm(&j.inventory())?;
        let tag = j.inventory().tag;
        // Model the old reader's dependency verdict. Keep the receipt,
        // signing, restart and delivery code on the production path.
        j.pending_keys.set(BTreeSet::from([INK.into()])).unwrap();
        let d = j.delivery(WRITER, false)?.unwrap();
        assert_eq!(d.held, BTreeSet::from([INK.into(), OVERLAY.into()]));
        j.stage_delivery(&d)?;
        j.finish_delivery(&d, || Ok(()))?;
        assert!(!j.needs_install(WRITER));
        drop(j);
        let mut j = open(dir.path())?;
        assert!(j.pending_keys().is_empty());
        assert!(j.verify_entry(&j.head(WRITER).unwrap(), INK, &old)?);
        if replaced {
            assert!(j.delivery(WRITER, false)?.is_none());
            continue;
        }
        let prior = j.state.copies[WRITER].view.clone();
        assert!(matches!(prior.files[INK], Value::Pinned(_)));
        assert!(matches!(prior.files[OVERLAY], Value::Missing));
        for value in [
            Value::Exact(vec![]),
            Value::Legacy(vec![], vec![]),
            Value::Pinned(prior.basis.clone()),
        ] {
            j.state
                .copies
                .get_mut(WRITER)
                .unwrap()
                .view
                .files
                .insert(INK.into(), value);
            assert!(j.delivery(WRITER, false)?.is_none());
        }
        j.state.copies.get_mut(WRITER).unwrap().view = prior;
        j.state
            .copies
            .get_mut(WRITER)
            .unwrap()
            .stale
            .insert(INK.into());
        assert!(j.delivery(WRITER, false)?.is_none());
        j.state.copies.get_mut(WRITER).unwrap().stale.clear();
        j.unverified_v2
            .insert(WRITER.into(), BTreeSet::from([INK.into()]));
        assert!(j.delivery(WRITER, false)?.is_none());
        j.unverified_v2.clear();
        let d = j.delivery(WRITER, false)?.unwrap();
        assert_eq!(d.keys, [INK, OVERLAY]);
        j.stage_delivery(&d)?;
        drop(j);
        let mut j = open(dir.path())?;
        assert!(j.delivery(WRITER, true)?.as_ref() == Some(&d));
        j.finish_delivery(&d, || Ok(()))?;
        assert_eq!(j.inventory().tag, tag);
        assert!(!j.needs_install(WRITER));
    }
    Ok(())
}

fn chronological_install(
    j: &mut Journal,
    provenance: Provenance,
    blank: bool,
) -> io::Result<Vec<u8>> {
    let raw = include_bytes!("../../../../../fixtures/format-origin-chronological.rm");
    let mut first = Batch::default();
    first
        .put(
            "content".into(),
            None,
            Some(
                br#"{"fileType":"notebook","pages":["11111111-1111-1111-1111-111111111111"]}"#
                    .to_vec(),
            ),
        )
        .unwrap();
    j.publish("edit", first)?;
    if blank {
        j.confirm(&j.inventory())?;
        j.attach(WRITER, provenance, Some(&j.inventory().tag))?;
    }
    let mut text = Batch::default();
    text.put(INK.into(), None, Some(raw.to_vec())).unwrap();
    j.publish("edit", text)?;
    let mut pen = Batch::default();
    pen.put(
        INK.into(),
        Some(raw.to_vec()),
        Some(add_pen(raw.to_vec(), 1, 1201)),
    )
    .unwrap();
    j.publish("edit", pen)?;
    j.confirm(&j.inventory())?;
    if !blank {
        j.attach(WRITER, provenance, Some(&j.inventory().tag))?;
    }
    let prior = j.log.archived_ink("", INK).unwrap().page().to_vec();
    assert_ne!(j.read("", INK)?.unwrap(), prior);
    Ok(prior)
}

#[test]
fn chronological_delivery_preserves_exact_export_across_a_newer_tip_and_restart() -> io::Result<()>
{
    let dir = tempfile::tempdir()?;
    let mut j = open(dir.path())?;
    let checkpoint = chronological_install(&mut j, Provenance::Editor, true)?;
    let d = j.delivery(WRITER, false)?.unwrap();
    let export = j.read(&d.source, INK)?.unwrap();
    assert_ne!(export, checkpoint);
    let digest = hex::encode(Sha256::digest(&export));
    let (held, hash) = j.delivery_file(&d.source, INK, true)?.unwrap();
    assert_eq!(held.bytes(), export);
    assert_eq!(hash.digest(), digest);
    assert!(hash.resident().is_none());
    j.stage_delivery(&d)?;

    // Replace the current projection without releasing the in-flight read.
    let mut edit = Batch::default();
    edit.put(
        INK.into(),
        Some(export.clone()),
        Some(add_pen(export.clone(), 1, 1202)),
    )
    .unwrap();
    j.publish("edit", edit)?;
    j.confirm(&j.inventory())?;
    assert_ne!(j.read("", INK)?.unwrap(), export);
    drop(j);
    assert_eq!(held.bytes(), export);
    let j = open(dir.path())?;
    let resumed = j.delivery(WRITER, true)?.unwrap();
    assert!(resumed == d);
    assert_ne!(resumed.source, j.inventory().tag);
    assert_eq!(j.read(&resumed.source, INK)?.unwrap(), export);
    let (file, hash) = j.delivery_file(&resumed.source, INK, false)?.unwrap();
    assert_eq!(file.bytes(), export);
    assert_eq!(hash.digest(), digest);
    assert!(hash.resident().is_none());
    Ok(())
}

#[test]
fn prior_format_first_annotation_after_interrupted_rename() -> io::Result<()> {
    for (provenance, missing) in [
        (Provenance::Editor, false),
        (Provenance::Stock, false),
        (Provenance::Editor, true),
    ] {
        let dir = tempfile::tempdir()?;
        let mut j = open(dir.path())?;
        let prior = chronological_install(&mut j, provenance, true)?;
        if missing {
            // A local override is not proof that the signed parent was blank.
            j.state
                .copies
                .get_mut(WRITER)
                .unwrap()
                .view
                .files
                .insert(INK.into(), Value::Missing);
        }
        let tag = j.inventory().tag;
        let d = j.delivery(WRITER, false)?.unwrap();
        assert_eq!(d.keys, [INK]);
        assert_eq!(j.read(&d.parent, INK)?, None);
        j.stage_delivery(&d)?;
        drop(j);
        let mut j = open(dir.path())?;
        let d = j.delivery(WRITER, true)?.unwrap();
        let corrected = j.read(&d.source, INK)?.unwrap();
        assert!(j.continued_ink(&d, INK, &prior).is_err());
        assert!(j
            .original_ink(&d, INK, &add_pen(prior.clone(), 1, 1202))
            .is_err());
        assert!(j.original_ink(&d, INK, &prior[1..]).is_err());
        if missing {
            assert!(j.original_ink(&d, INK, &prior).is_err());
            continue;
        }
        let proof = j.original_ink(&d, INK, &prior)?;
        assert_eq!(proof.index_hashes(), [hex::encode(Sha256::digest(&prior))]);
        j.finish_install(&d, Some(proof), || Ok(()))?;
        drop(j);
        let mut j = open(dir.path())?;
        j.capture(WRITER, [Ok((INK.into(), prior.clone()))], || Ok(()))?;
        let d = j.delivery(WRITER, false)?.unwrap();
        assert_eq!(d.keys, [INK]);
        assert_eq!(j.read(&d.parent, INK)?.unwrap(), prior);
        assert_eq!(j.read(&d.source, INK)?.unwrap(), corrected);
        j.stage_delivery(&d)?;
        j.finish_delivery(&d, || Ok(()))?;
        assert_eq!(j.inventory().tag, tag);
        assert!(!j.needs_install(WRITER));
    }
    Ok(())
}

#[test]
fn prior_format_held_page_keeps_its_older_physical_parent_on_capture() -> io::Result<()> {
    const OVERLAY: &str = "11111111-1111-1111-1111-111111111111/overlay";
    let overlay = br#"{"shapes":[],"tombstones":{"stale":{"actor":"a","ts":1}}}"#;
    for (provenance, replaced) in [
        (Provenance::Editor, false),
        (Provenance::Stock, false),
        (Provenance::Editor, true),
    ] {
        let dir = tempfile::tempdir()?;
        let mut j = open(dir.path())?;
        let prior = chronological_install(&mut j, provenance, false)?;
        let old = j.read("", INK)?.unwrap();
        if replaced {
            let mut remove = Batch::default();
            remove.put(INK.into(), Some(old.clone()), None).unwrap();
            j.publish("edit", remove)?;
        }
        let mut batch = Batch::default();
        batch
            .put(INK.into(), j.read("", INK)?, Some(add_pen(old, 1, 1202)))
            .unwrap();
        batch
            .put(OVERLAY.into(), None, Some(overlay.to_vec()))
            .unwrap();
        j.publish("edit", batch)?;
        j.confirm(&j.inventory())?;
        let tag = j.inventory().tag;
        let target = j.read("", INK)?.unwrap();
        j.pending_keys.set(BTreeSet::from([INK.into()])).unwrap();
        let d = j.delivery(WRITER, false)?.unwrap();
        assert_eq!(d.held, BTreeSet::from([INK.into(), OVERLAY.into()]));
        j.stage_delivery(&d)?;
        j.finish_delivery(&d, || Ok(()))?;
        drop(j);
        let mut j = open(dir.path())?;
        assert_eq!(j.needs_install(WRITER), !replaced);
        j.capture(WRITER, [Ok((INK.into(), prior.clone()))], || Ok(()))?;
        drop(j);
        let mut j = open(dir.path())?;
        assert_eq!(j.inventory().tag, tag);
        if replaced {
            assert!(j.delivery(WRITER, false)?.is_none());
            assert!(j.verify_entry(&j.head(WRITER).unwrap(), INK, &prior)?);
            continue;
        }
        let verified = j.state.copies[WRITER].view.clone();
        // A different physical observation cannot inherit this permission.
        j.state
            .copies
            .get_mut(WRITER)
            .unwrap()
            .view
            .files
            .insert(INK.into(), Value::Exact(vec![]));
        assert!(j.delivery(WRITER, false)?.is_none());
        j.state.copies.get_mut(WRITER).unwrap().view = verified;
        let d = j.delivery(WRITER, false)?.unwrap();
        assert_eq!(d.keys, [INK, OVERLAY]);
        assert_eq!(j.read(&d.parent, INK)?.unwrap(), prior);
        assert_eq!(j.read(&d.parent, OVERLAY)?, None);
        assert_eq!(j.read(&d.source, INK)?.unwrap(), target);
        assert_eq!(j.read(&d.source, OVERLAY)?.unwrap(), overlay);
        j.stage_delivery(&d)?;
        drop(j);
        let mut j = open(dir.path())?;
        assert!(j.delivery(WRITER, true)?.as_ref() == Some(&d));
        assert_eq!(j.read(&d.parent, INK)?.unwrap(), prior);
        j.finish_delivery(&d, || Ok(()))?;
        assert_eq!(j.inventory().tag, tag);
        assert!(!j.needs_install(WRITER));
    }
    Ok(())
}

#[test]
fn failed_ink_finish_keeps_the_staged_receipt_until_reopen() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    install(dir.path(), Provenance::Editor, true)?;
    let path = dir.path().join("journal.v3");
    let mut j = open(dir.path())?;
    let d = j.delivery(WRITER, true)?.unwrap();
    let before = j.progress();
    let mut stale = d.clone();
    stale.keys.clear();
    assert!(j.finish_without_cleanup(&stale).is_err());
    assert_eq!(j.progress(), before);

    let previous = fs::read(&path)?;
    fs::write(&path, b"replacement")?;
    assert!(j.finish_without_cleanup(&d).is_err());
    assert!(j.check_root().is_err());
    assert_eq!(j.head(WRITER).as_ref(), Some(&d.parent));
    assert!(j.needs_install(WRITER));
    assert_eq!(fs::read(&path)?, b"replacement");
    drop(j);

    fs::write(&path, previous)?;
    let mut j = open(dir.path())?;
    assert!(j.delivery(WRITER, true)?.as_ref() == Some(&d));
    j.finish_without_cleanup(&d)?;
    drop(j);

    let mut j = open(dir.path())?;
    assert_eq!(j.progress(), before + 1);
    assert!(j.delivery(WRITER, true)?.is_none());
    assert_eq!(j.head(WRITER).as_ref(), Some(&d.source));
    let pen = with_pen(j.read(&d.source, INK)?.unwrap());
    let capture = || [Ok((INK.into(), pen.clone()))];
    j.capture(WRITER, capture(), || Ok(()))?;
    drop(j);
    let mut j = open(dir.path())?;
    j.capture(WRITER, capture(), || Ok(()))?;
    assert_eq!(j.ids().len(), 3);
    assert_eq!(j.read(&j.head(WRITER).unwrap(), INK)?, Some(pen));
    Ok(())
}

#[test]
fn unfinished_cleanup_preserves_the_committed_receipt_across_restart() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    install(dir.path(), Provenance::Editor, true)?;
    let mut j = open(dir.path())?;
    let d = j.delivery(WRITER, true)?.unwrap();
    let before = j.progress();
    let failed = j.finish_delivery(&d, || Err(io::ErrorKind::Interrupted.into()));
    assert_eq!(failed.unwrap_err().kind(), io::ErrorKind::Interrupted);
    drop(j);

    let mut j = open(dir.path())?;
    let pending = j.delivery(WRITER, true)?.unwrap();
    assert!(pending.committed);
    assert_eq!(pending.source, d.source);
    assert_eq!(j.progress(), before + 1);
    assert!(j.finish_without_cleanup(&pending).is_err());
    let mut cleaned = false;
    j.finish_delivery(&pending, || {
        cleaned = true;
        Ok(())
    })?;
    assert!(cleaned);
    assert_eq!(j.progress(), before + 2);
    drop(j);
    assert!(open(dir.path())?.delivery(WRITER, true)?.is_none());
    Ok(())
}
