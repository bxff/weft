use super::*;
use serde_json::{json, Value};
use weft_revisions::{catalogue, ink};
fn page_hex() -> [Vec<u8>; 3] {
    let x = [PAGE0, PAGE1, PAGE2].map(|raw| hex::decode(raw).unwrap());
    for p in &x {
        assert!(ink::native_hash(p).is_some())
    }
    x
}

#[test]
fn checkpoint_missing_native_base_after_late_earlier_removal() {
    let mut full = log();
    let [a, b, c] = page_hex();
    let p = "10000000-1111-4111-8111-111111111111/ink";
    let first = edit(&full, 1, 1, 50, p, None, Some(&a));
    accept(&mut full, &first);
    let second = edit(&full, 1, 2, 60, p, Some(&a), Some(&b));
    accept(&mut full, &second);
    let mut cp = replay(&full);
    let late = edit(&log(), 2, 1, 45, p, Some(&a), None);
    let third = edit(&full, 1, 3, 70, p, Some(&b), Some(&c));
    for l in [&mut full, &mut cp] {
        accept(l, &late);
        accept(l, &third)
    }
    assert_eq!(full.tag(), cp.tag());
    assert_eq!(full.pending(), cp.pending());
    assert_eq!(full.state_hash(), cp.state_hash());
}

#[test]
fn original_native_bytes_must_be_an_acceptable_predecessor_of_opaque() {
    let mut full = log();
    let [_, initial, _] = page_hex();
    let native = ink::native_apply(None, &[ink::native_changes(None, &initial).unwrap()]).unwrap();
    assert_eq!(native.page(), initial);
    let p = "10000000-1111-4111-8111-111111111111/ink";
    let first = edit(&full, 1, 1, 50, p, None, Some(&initial));
    accept(&mut full, &first);
    let before = read(&full, "", p).unwrap().unwrap();
    let next = b"future format".to_vec();
    let change = edit(&full, 1, 2, 60, p, Some(&before), Some(&next));
    accept(&mut full, &change);
    assert_eq!(read(&full, "", p), Ok(Some(next)));
}

#[test]
fn overlay_with_an_unresolved_reference_stays_pending() {
    let mut dst = log();
    let [empty, _, _] = page_hex();
    let p = "10000000-1111-4111-8111-111111111111/ink";
    let shape = "10000000-1111-4111-8111-111111111111/overlay";
    let first = edit(&dst, 1, 1, 10, p, None, Some(&empty));
    accept(&mut dst, &first);
    let overlay=json!({"shapes":[{"shapeId":"shape:a","kind":"text","state":"live","version":{"ts":1,"actor":"a"},"renderRevision":"a","x":1,"y":2,"rotation":0,"props":{"text":"abc"},"rendered":[{"partKey":"a","contentHash":"a","items":[{"authorUuid":"01010101-0101-4101-8101-010101010101","clock":14}]}]}]}).to_string();
    let input = edit(&dst, 1, 2, 20, shape, None, Some(overlay.as_bytes()));
    accept(&mut dst, &input);
    assert!(
        !dst.pending().is_empty() || read(&dst, "", shape).is_err(),
        "live overlay claims missing native stroke, read and pending don't notice"
    );
}

fn catalogue_example() -> Value {
    let author = "10000000-0000-4000-8000-000000000000";
    let a = "10000000-0000-4000-8000-000000000001";
    let b = "10000000-0000-4000-8000-000000000002";
    json!({"fileType":"notebook","formatVersion":2,"pageCount":2,"lastOpenedPage":0,"pad":"a".repeat(8400),
    "cPages":{"uuids":[{"first":author,"second":1}],"pages":[
        {"id":b,"idx":{"timestamp":"1:1","value":"bb"}},
        {"id":a,"idx":{"timestamp":"1:2","value":"bb"}}
    ]}})
}

#[test]
fn unrelated_content_update_must_preserve_tied_native_sheet_order() {
    let mut doc = catalogue_example();
    let bytes = doc.to_string();
    let expected = catalogue::live_order(&doc).unwrap();
    let mut full = log();
    let first = edit(&full, 1, 1, 50, "content", None, Some(bytes.as_bytes()));
    accept(&mut full, &first);
    doc["lastOpenedPage"] = 1.into();
    let next = edit(
        &full,
        1,
        2,
        60,
        "content",
        Some(bytes.as_bytes()),
        Some(doc.to_string().as_bytes()),
    );
    accept(&mut full, &next);
    let seen: Value =
        serde_json::from_slice(&read(&full, "", "content").unwrap().unwrap()).unwrap();
    assert_eq!(catalogue::live_order(&seen).unwrap(), expected);
}

#[test]
fn tied_sheet_swap_is_a_real_change() {
    let mut doc = catalogue_example();
    let bytes = doc.to_string();
    let mut full = log();
    let first = edit(&full, 1, 1, 50, "content", None, Some(bytes.as_bytes()));
    accept(&mut full, &first);
    doc["cPages"]["pages"].as_array_mut().unwrap().reverse();
    let expected = catalogue::live_order(&doc).unwrap();
    let next = edit(
        &full,
        1,
        2,
        60,
        "content",
        Some(bytes.as_bytes()),
        Some(doc.to_string().as_bytes()),
    );
    accept(&mut full, &next);
    let seen: Value =
        serde_json::from_slice(&read(&full, "", "content").unwrap().unwrap()).unwrap();
    assert_eq!(catalogue::live_order(&seen).unwrap(), expected);
}
