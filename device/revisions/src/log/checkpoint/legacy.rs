//! Signed summaries and original edits made by four released writers.
//! See fixtures/checkpoint-legacy for the generator and exact source tags.
use super::*;

fn empty() -> Log {
    Log::new(Vault::new(&[61; 16], &[62; 32]).unwrap())
}

fn fixture(release: u8, edit: &str) -> (Checkpoint, Objects, Log, Log) {
    let dir = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/checkpoint-legacy"
    );
    let raw = std::fs::read(format!("{dir}/tablet-v0.3.{release}-{edit}.postcard")).unwrap();
    let (cp, objects, saves): (Checkpoint, Objects, Vec<Package>) =
        postcard::from_bytes(&raw).unwrap();
    let [base, change] = saves.as_slice() else {
        panic!("expected two original saves")
    };
    let mut log = empty();
    assert!(log.receive(&base.save, &base.objects).unwrap());
    let partial = log.clone();
    assert!(log.receive(&change.save, &change.objects).unwrap());
    assert!(log.pending().is_empty());
    (cp, objects, log, partial)
}

fn current(cp: &Checkpoint, objects: &Objects, source: &Log) -> Log {
    assert_eq!(
        empty().summary_for_publication(&cp.id, objects),
        Ok(PublicationSummary::Current {
            have: source.have(),
            tag: source.tag(),
            count: 2,
        })
    );
    let mut reader = empty();
    reader.resume(&cp.id, objects).unwrap();
    assert!(!reader.needs_originals().unwrap());
    assert_eq!(reader.versions(), source.versions());
    assert_eq!(reader.retained_photos(), source.retained_photos());
    assert_eq!(reader.state_hash().unwrap(), source.state_hash().unwrap());
    for key in source.keys("").unwrap() {
        let expected = source.read("", &key, |_| Err(MISSING)).unwrap();
        assert_eq!(reader.read("", &key, |_| Err(MISSING)).unwrap(), expected);
    }
    reader
}

#[test]
fn v0_3_18_kept_the_required_evidence() {
    for (release, edit) in [(2, "dirty"), (8, "photo"), (11, "erase"), (11, "move")] {
        let (cp, parts, control, _) = fixture(18, edit);
        let (_, _, historical, _) = fixture(release, edit);
        assert_eq!(
            control.state_hash().unwrap(),
            historical.state_hash().unwrap()
        );
        current(&cp, &parts, &control);
    }
}

fn check(release: u8, edit: &str) {
    let (old, objects, replay, partial) = fixture(release, edit);
    assert!(replay.revised_projection(), "small {edit} notebook skipped");
    assert_eq!(replay.retained_photos().len(), usize::from(edit == "photo"));
    let mut peer = empty();
    assert_eq!(peer.resume(&old.id, &objects), Err(HISTORY));
    let PublicationSummary::Obsolete(selection) =
        peer.summary_for_publication(&old.id, &objects).unwrap()
    else {
        panic!("a refused {edit} summary earned progress")
    };
    assert!(peer.have().is_empty() && peer.versions().is_empty() && peer.prefix.is_none());
    assert!(selection.check(&partial).is_err());
    // Identical writers and sequence ranges can still describe another edit.
    let alternate = if edit == "move" { "erase" } else { "move" };
    let (_, _, different, _) = fixture(11, alternate);
    assert_eq!(different.have(), replay.have());
    assert_ne!(different.tag(), replay.tag());
    assert_eq!(selection.check(&different), Err(INVALID));
    assert_eq!(selection.check(&replay), Ok(()));

    let (new, parts) = replay.checkpoint(&[9; 32], 0).unwrap();
    let cached = current(&new, &parts, &replay);
    assert_eq!(selection.check(&cached), Err(HISTORY));
}

#[test]
fn reduced_native_marker_requires_original_assignments() {
    check(2, "dirty");
}

#[test]
fn folded_photo_requires_original_page_and_asset() {
    check(8, "photo");
}

#[test]
fn old_erase_requires_original_placements() {
    check(11, "erase");
}

#[test]
fn old_move_requires_original_winner() {
    check(11, "move");
}
