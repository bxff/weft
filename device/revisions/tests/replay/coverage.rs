use super::*;
use weft_revisions::legacy::Importer;
#[test]
fn late_drop_must_not_disagree_with_checkpoint() {
    let mut full = log();
    let newer = edit(&full, 1, 1, 60, "pdf", None, Some(b"new"));
    let older = edit(&full, 2, 1, 50, "pdf", Some(b"old"), None);
    accept(&mut full, &newer);
    let mut resumed = replay(&full);
    for dst in [&mut full, &mut resumed] {
        accept(dst, &older);
        assert_eq!(read(dst, "", "pdf"), Ok(Some(b"new".to_vec())));
    }
    assert_eq!(full.tag(), resumed.tag());
    assert_eq!(full.state_hash(), resumed.state_hash());
    assert_eq!(full.keys(""), resumed.keys(""));
}

#[test]
fn orphaned_field_patch_must_not_publish_half_a_document() {
    let mut src = log();
    let a = br#"{"type":"DocumentType","visibleName":"before","pinned":true}"#;
    let b = br#"{"type":"DocumentType","visibleName":"after","pinned":true}"#;
    let first = edit(&src, 1, 1, 50, "metadata", None, Some(a));
    accept(&mut src, &first);
    let second = edit(&src, 1, 2, 60, "metadata", Some(a), Some(b));
    let mut dst = log();
    accept(&mut dst, &second);
    let partial = read(&dst, "", "metadata");
    let pending = dst.pending();
    assert!(partial.is_err());
    assert!(pending.iter().any(|k| k == "metadata"));
    accept(&mut dst, &first);
    assert_eq!(read(&dst, "", "metadata"), Ok(Some(b.to_vec())));
    assert!(dst.pending().is_empty());
}

#[test]
fn named_legacy_tip_must_be_readable_before_next_live_save() {
    // A synthetic private fork captured with the cfc14857 writer.
    let mut merged = log();
    let mut importer = Importer::new(vault());
    let mut tip = String::new();
    for line in include_str!("../fixtures/named-title.txt").lines() {
        let raw = hex::decode(line).unwrap();
        tip = Vault::id(&raw);
        importer.ingest(&tip, &raw, false).unwrap();
    }
    importer
        .finish(0, |p| {
            accept(&mut merged, &p);
            Ok(())
        })
        .unwrap();
    assert_eq!(read(&merged, "", "title"), Ok(Some(b"main".to_vec())));
    let before = read(&merged, &tip, "title");
    let unrelated = edit(&merged, 3, 1, 100, "other", None, Some(b"more"));
    accept(&mut merged, &unrelated);
    let after = read(&merged, &tip, "title");
    assert_eq!(after, Ok(Some(b"draft".to_vec())));
    assert_eq!(before, after);
}

#[test]
fn same_bytes_in_fork_and_local_file_must_both_open() {
    let mut main = log();
    let raw = vec![7u8; 41000];
    let pdf = edit(&main, 1, 1, 10, "pdf", None, Some(&raw));
    accept(&mut main, &pdf);
    let mut draft = Log::new(Vault::new(&[8; 16], &[3; 32]).unwrap());
    let cp = draft
        .prepare(
            weft_revisions::log::WriteContext::new(&[2; 32], 1, (0, 0), 20, 0),
            "branch",
            main.fork("").unwrap(),
        )
        .unwrap();
    accept(&mut draft, &cp);
    draft.link(&main).unwrap();
    let duplicate = edit(&draft, 2, 2, 30, "epub", None, Some(&raw));
    accept(&mut draft, &duplicate);
    let mut all = pdf.objects;
    all.extend(duplicate.objects);
    let open = |name| draft.read("", name, |id| all.get(id).cloned().ok_or("missing"));
    assert_eq!(open("pdf").unwrap().unwrap().len(), raw.len());
    assert_eq!(open("epub").unwrap().unwrap().len(), raw.len());
}

#[test]
fn checkpoint_must_not_attest_to_missing_assets() {
    let mut src = log();
    let bytes = vec![1u8; 50_000];
    let pdf = edit(&src, 1, 1, 10, "pdf", None, Some(&bytes));
    accept(&mut src, &pdf);
    let mut copy = replay(&src);
    assert_eq!(read(&copy, "", "pdf"), Err("no object"));
    let duplicate = edit(&src, 2, 1, 20, "epub", None, Some(&bytes));
    assert!(duplicate.objects.is_empty());
    let accepted = copy.receive(&duplicate.save, &duplicate.objects);
    assert!(
        accepted.is_err() || !copy.pending().is_empty() || read(&copy, "", "epub").is_ok(),
        "missing asset was treated as verified on another receive"
    )
}
