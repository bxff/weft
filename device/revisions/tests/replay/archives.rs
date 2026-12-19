use super::*;
use serde_json::{json, Value};
use weft_revisions::legacy::Importer;
fn forked() -> Log {
    Log::new(Vault::new(&[8; 16], &[3; 32]).unwrap())
}
fn branch(main: &Log, version: &str) -> Log {
    let mut draft = forked();
    let fork = draft
        .prepare(
            weft_revisions::log::WriteContext::new(&[2; 32], 1, (0, 0), 15, 0),
            "branch",
            main.fork(version).unwrap(),
        )
        .unwrap();
    accept(&mut draft, &fork);
    draft.link(main).unwrap();
    draft
}
fn field(dst: &Log, key: &str) -> Value {
    serde_json::from_slice(&read(dst, "", key).unwrap().unwrap()).unwrap()
}

fn named() -> (Log, String, Vec<Package>) {
    // A synthetic private fork captured with the cfc14857 writer.
    let mut merged = log();
    let mut importer = Importer::new(vault());
    let mut tip = String::new();
    for line in include_str!("../fixtures/named-pdf.txt").lines() {
        let raw = hex::decode(line).unwrap();
        tip = Vault::id(&raw);
        importer.ingest(&tip, &raw, false).unwrap();
    }
    let mut out = Vec::new();
    importer
        .finish(0, |p| {
            accept(&mut merged, &p);
            out.push(p);
            Ok(())
        })
        .unwrap();
    (merged, tip, out)
}

#[test]
fn archived_pin_is_stable_after_independent_out_of_order_replay() {
    let (mut main, tip, packets) = named();
    let frozen = main.freeze(&tip).unwrap();
    assert_eq!(frozen.tag, packets.last().unwrap().save.commitment);
    assert_eq!(read(&main, &frozen.tag, "pdf"), Ok(Some(b"draft".to_vec())));
    let mut other = log();
    accept(&mut other, &packets[2]);
    assert!(other.remember(&frozen.tag, &frozen.have).is_err());
    accept(&mut other, &packets[0]);
    accept(&mut other, &packets[1]);
    let later = edit(&other, 4, 1, 140, "other", None, Some(b"new"));
    accept(&mut other, &later);
    other.remember(&frozen.tag, &frozen.have).unwrap();
    assert_eq!(
        read(&other, &frozen.tag, "pdf"),
        Ok(Some(b"draft".to_vec()))
    );
    assert_eq!(read(&other, "", "pdf"), Ok(Some(b"main".to_vec())));
}

#[test]
fn archived_pin_must_be_readable_after_checkpoint_of_same_frontier() {
    let (mut main, tip, _) = named();
    let frozen = main.freeze(&tip).unwrap();
    let mut other = replay(&main);
    other.remember(&frozen.tag, &frozen.have).unwrap();
    assert_eq!(
        read(&other, &frozen.tag, "pdf"),
        Ok(Some(b"draft".to_vec()))
    );
    assert_eq!(read(&other, "", "pdf"), Ok(Some(b"main".to_vec())));
}

#[test]
fn creating_a_draft_from_an_archived_selection_must_open_what_was_frozen() {
    let (mut main, tip, _) = named();
    let frozen = main.freeze(&tip).unwrap();
    let child = branch(&main, &frozen.tag);
    assert_eq!(read(&main, &frozen.tag, "pdf"), read(&child, "", "pdf"));
}

#[test]
fn full_replacement_must_clear_fields_across_an_opaque_boundary() {
    let mut dst = log();
    let a = br#"{"visibleName":"first","pinned":true,"unknown":123}"#;
    let b = b"opaque future metadata";
    let c = br#"{"visibleName":"replacement"}"#;
    let x = edit(&dst, 1, 1, 10, "metadata", None, Some(a));
    accept(&mut dst, &x);
    let y = edit(&dst, 1, 2, 20, "metadata", Some(a), Some(b));
    accept(&mut dst, &y);
    let z = edit(&dst, 1, 3, 30, "metadata", Some(b), Some(c));
    accept(&mut dst, &z);
    assert_eq!(
        field(&dst, "metadata"),
        json!({"visibleName":"replacement"})
    );
}

#[test]
fn known_base_cannot_complete_a_later_native_field_while_add_page_is_missing() {
    let p = "10000000-0000-4000-8000-000000000001";
    let q = "10000000-0000-4000-8000-000000000002";
    let mut doc = json!({"formatVersion":2,"fileType":"notebook","pageCount":1,"cPages":{
        "uuids":[{"first":"01000000-0000-4000-8000-000000000001","second":1}],
        "pages":[{"id":p,"idx":{"timestamp":"1:1","value":"aa"}}]
    }});
    let initial = doc.to_string();
    doc["pageCount"] = 2.into();
    doc["cPages"]["pages"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":q,"idx":{"timestamp":"1:2","value":"bb"}}));
    let middle = doc.to_string();
    doc["cPages"]["pages"][1]["template"] = json!({"timestamp":"1:3","value":"Lines"});
    let final_version = doc.to_string();
    let mut source = log();
    let a = edit(&source, 1, 1, 10, "content", None, Some(initial.as_bytes()));
    accept(&mut source, &a);
    let b = edit(
        &source,
        1,
        2,
        20,
        "content",
        Some(initial.as_bytes()),
        Some(middle.as_bytes()),
    );
    accept(&mut source, &b);
    let c = edit(
        &source,
        1,
        3,
        30,
        "content",
        Some(middle.as_bytes()),
        Some(final_version.as_bytes()),
    );
    let mut dst = log();
    accept(&mut dst, &a);
    accept(&mut dst, &c);
    let partial = read(&dst, "", "content");
    let pending = dst.pending();
    accept(&mut dst, &b);
    assert_eq!(field(&dst, "content"), doc);
    if let Ok(Some(bytes)) = partial {
        let observed: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(
            pending.contains(&"content".to_string())
                || weft_revisions::catalogue::live_order(&observed).is_some(),
            "missing page creation emitted an invalid catalogue: {observed}"
        );
    }
}
