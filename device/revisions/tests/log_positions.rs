use serde_json::{json, Value};
use weft_revisions::{
    catalogue::{self, document_order, revise_pages},
    log::{Batch, Log, Package},
    Vault,
};
fn mainlog() -> Log {
    Log::new(Vault::new(&[6; 16], &[2; 32]).unwrap())
}
fn bytes(v: &Value) -> Vec<u8> {
    serde_json::to_vec(v).unwrap()
}
fn save(
    log: &Log,
    id: u8,
    seq: u64,
    ms: u64,
    entries: &[(&str, Option<&Value>, &Value)],
) -> Package {
    let mut b = Batch::default();
    for &(key, prior, new) in entries {
        b.put(key.into(), prior.map(bytes), Some(bytes(new)))
            .unwrap();
    }
    log.prepare(
        weft_revisions::log::WriteContext::new(&[id; 32], seq, (0, 0), ms, 0),
        "edit",
        b,
    )
    .unwrap()
}
fn get(log: &Log, version: &str, key: &str) -> Value {
    let b = log
        .read(version, key, |_| Err("unexpected object"))
        .unwrap()
        .unwrap();
    serde_json::from_slice(&b).unwrap()
}
fn field(log: &Log, key: &str) -> Value {
    get(log, "", key)
}
fn accept(log: &mut Log, p: &Package) {
    assert!(log.receive(&p.save, &p.objects).unwrap())
}
fn checkpoint(log: &Log) -> Log {
    let (cp, objects) = log.checkpoint(&[7; 32], 0).unwrap();
    let mut out = mainlog();
    out.resume(&cp.id, &objects).unwrap();
    assert_eq!(out.state_hash(), log.state_hash());
    out
}
fn branch(log: &Log) -> Log {
    let mut draft = Log::new(Vault::new(&[8; 16], &[3; 32]).unwrap());
    let fork = draft
        .prepare(
            weft_revisions::log::WriteContext::new(&[2; 32], 1, (0, 0), 161, 0),
            "branch",
            log.fork("").unwrap(),
        )
        .unwrap();
    accept(&mut draft, &fork);
    draft.link(log).unwrap();
    draft
}
fn id(i: u32) -> String {
    format!("{i:08}-1111-4111-8111-111111111111")
}
fn md() -> Value {
    json!({"type":"DocumentType","parent":"","pinned":false,"visibleName":"A","lastOpened":"10","lastOpenedPage":1,"version":1,"lastModified":"10"})
}
fn doc(pages: &[u32]) -> Value {
    let rows:Vec<_>=pages.iter().enumerate().map(|(i,&n)|json!({"id":id(n),"idx":{"timestamp":format!("0:{}",i+1),"value":format!("b{}",(b'a'+i as u8) as char)}})).collect();
    json!({"fileType":"notebook","formatVersion":2,"pageCount":rows.len(),"coverPageNumber":0,"cPages":{"pages":rows,"uuids":[]}})
}
fn add(doc: &Value, index: usize, n: u32) -> Value {
    let mut order = document_order(doc).unwrap();
    order.insert(index, id(n));
    let result = revise_pages(&bytes(doc), order, &id(n + 1000), Some(id(n)), None).unwrap();
    serde_json::from_slice(&result).unwrap()
}
fn authored(log: &Log, id: u8, seq: u64, doc: &Value, next: &Value) -> Package {
    save(
        log,
        id,
        seq,
        100 + id as u64,
        &[("content", Some(doc), next)],
    )
}
fn first(doc: &Value, md: &Value) -> Log {
    let mut log = mainlog();
    let p = save(
        &log,
        1,
        1,
        10,
        &[("metadata", None, md), ("content", None, doc)],
    );
    accept(&mut log, &p);
    log
}
fn renamed() -> Log {
    let meta = md();
    let mut log = first(&doc(&[1, 2]), &meta);
    let mut x = meta.clone();
    x["visibleName"] = "B".into();
    x["version"] = 2.into();
    let mut y = meta.clone();
    y["parent"] = id(22).into();
    y["version"] = 3.into();
    let a = save(&log, 2, 1, 20, &[("metadata", Some(&meta), &x)]);
    let b = save(&log, 3, 1, 30, &[("metadata", Some(&meta), &y)]);
    accept(&mut log, &a);
    accept(&mut log, &b);
    assert_eq!(field(&log, "metadata")["version"], 4);
    log
}
#[test]
fn inherited_merge_version_is_the_frozen_main_value() {
    let log = renamed();
    assert_eq!(field(&branch(&log), "metadata"), field(&log, "metadata"));
}
#[test]
fn inherited_turn_repositions_in_main_and_fork() {
    let d = doc(&[1, 2]);
    let m = md();
    let mut log = first(&d, &m);
    let prepended = add(&d, 0, 3);
    let p = authored(&log, 2, 1, &d, &prepended);
    accept(&mut log, &p);
    assert_eq!(field(&log, "metadata")["lastOpenedPage"], 2);
    assert_eq!(field(&branch(&log), "metadata"), field(&log, "metadata"));
}
#[test]
fn inherited_turn_repositions_after_fork_edit() {
    let d = doc(&[1, 2]);
    let m = md();
    let log = first(&d, &m);
    let mut child = branch(&log);
    let prepended = add(&d, 0, 3);
    let p = authored(&child, 3, 1, &d, &prepended);
    accept(&mut child, &p);
    assert_eq!(field(&child, "metadata")["lastOpenedPage"], 2);
}
#[test]
fn metadata_version_after_causal_open_must_not_double_increment() {
    for mut log in [renamed(), checkpoint(&renamed())] {
        let base = field(&log, "metadata");
        let mut next = base.clone();
        next["lastOpened"] = "11".into();
        next["lastOpenedPage"] = 0.into();
        next["version"] = 5.into();
        let p = save(&log, 4, 1, 40, &[("metadata", Some(&base), &next)]);
        accept(&mut log, &p);
        assert_eq!(field(&log, "metadata"), next);
    }
}
#[test]
fn metadata_version_after_causal_rename_with_same_version_and_newer_modified() {
    let mut log = renamed();
    let base = field(&log, "metadata");
    let mut next = base.clone();
    next["lastModified"] = "12".into();
    next["visibleName"] = "C".into();
    assert!(catalogue::metadata_parent(&bytes(&base), &bytes(&next)).is_some());
    let p = save(&log, 4, 1, 40, &[("metadata", Some(&base), &next)]);
    accept(&mut log, &p);
    assert_eq!(field(&log, "metadata"), next);
}
#[test]
fn concurrent_independent_first_metadata_must_keep_turn_and_time_together() {
    let mut log = mainlog();
    let mut fresh = md();
    fresh["lastOpened"] = "20".into();
    let mut stale = md();
    stale["lastOpenedPage"] = 0.into();
    let a = save(&log, 2, 1, 10, &[("metadata", None, &fresh)]);
    let b = save(&log, 3, 1, 20, &[("metadata", None, &stale)]);
    accept(&mut log, &a);
    accept(&mut log, &b);
    assert_eq!(field(&log, "metadata"), fresh);
}
#[test]
fn pdf_order_refreshes_page_count_and_cover() {
    let mut d = doc(&[1, 2]);
    d["fileType"] = "pdf".into();
    d["originalPageCount"] = 2.into();
    for k in 0..2 {
        d["cPages"]["pages"][k]["redir"] = json!({"timestamp":"0:3","value":k});
    }
    let mut log = first(&d, &md());
    let append = |page: u32, pos: &str| {
        let mut n = d.clone();
        n["pageCount"] = 3.into();
        n["cPages"]["pages"].as_array_mut().unwrap().push(json!({"id":id(page),"idx":{"timestamp":"0:4","value":pos},"redir":{"timestamp":"0:5","value":-1}}));
        n
    };
    let mut left = append(3, "aa");
    left["coverPageNumber"] = 1.into();
    let right = append(4, "zz");
    let a = authored(&log, 2, 1, &d, &left);
    let b = authored(&log, 3, 1, &d, &right);
    accept(&mut log, &a);
    accept(&mut log, &b);
    let joined = field(&log, "content");
    assert_eq!(document_order(&joined), Some([3, 1, 2, 4].map(id).to_vec()));
    assert_eq!(field(&log, "metadata")["lastOpenedPage"], 2);
    assert_eq!(joined["coverPageNumber"], 1);
    assert_eq!(joined["pageCount"], 4);
}
#[test]
fn catalogue_without_uuid_registry_never_leaks_internal_values() {
    let mut d = doc(&[1, 2]);
    d["cPages"].as_object_mut().unwrap().remove("uuids");
    let mut log = first(&d, &md());
    let mut x = d.clone();
    x["zoomMode"] = "bestFit".into();
    let mut y = d.clone();
    y["lastPen"] = "Marker".into();
    let a = authored(&log, 2, 1, &d, &x);
    let b = authored(&log, 3, 1, &d, &y);
    accept(&mut log, &a);
    accept(&mut log, &b);
    assert_eq!(field(&log, "content")["coverPageNumber"], 0);
}
#[cfg(unix)]
#[test]
fn delivery_includes_synthetic_cursor_change() -> std::io::Result<()> {
    use weft_revisions::{Journal, Provenance};
    let dir = tempfile::tempdir()?;
    let mut journal = Journal::open(dir.path(), Vault::new(&[6; 16], &[2; 32]).unwrap())?;
    let editor = "03030303030303030303030303030303";
    let d = doc(&[1, 2]);
    let m = md();
    let mut init = Batch::default();
    init.put("content".into(), None, Some(bytes(&d))).unwrap();
    init.put("metadata".into(), None, Some(bytes(&m))).unwrap();
    let root = journal.publish("edit", init)?;
    journal.attach(editor, Provenance::Editor, Some(&root))?;
    let mut delta = Batch::default();
    delta
        .put(
            "content".into(),
            Some(bytes(&d)),
            Some(bytes(&add(&d, 0, 3))),
        )
        .unwrap();
    journal.publish("edit", delta)?;
    journal.confirm(&journal.inventory())?;
    let plan = journal.delivery(editor, false)?.unwrap();
    let before: Value =
        serde_json::from_slice(&journal.read(&plan.parent, "metadata")?.unwrap()).unwrap();
    let after: Value =
        serde_json::from_slice(&journal.read(&plan.source, "metadata")?.unwrap()).unwrap();
    assert_eq!(before["lastOpenedPage"], 1);
    assert_eq!(after["lastOpenedPage"], 2);
    assert!(
        plan.keys.iter().any(|k| k == "metadata"),
        "changed cursor was skipped at install. keys={:?}",
        plan.keys
    );
    Ok(())
}
#[test]
fn legacy_top_level_cursor_without_metadata_tracks_page() {
    let mut d = doc(&[1, 2]);
    d["lastOpenedPage"] = 1.into();
    let mut log = mainlog();
    let p = save(&log, 1, 1, 10, &[("content", None, &d)]);
    accept(&mut log, &p);
    let n = add(&d, 0, 3);
    let a = authored(&log, 2, 1, &d, &n);
    accept(&mut log, &a);
    let x = field(&log, "content");
    assert_eq!(
        x["lastOpenedPage"], 2,
        "browser navigation resolves wrong sheet"
    );
}
#[test]
fn unknown_layout_and_timestamp_must_not_capture_our_internal_marker() {
    let mut d = doc(&[1, 2]);
    d["cPages"]["pages"][0]["futureVersion"] = json!({"timestamp":"@unrecognized:9","value":"abc"});
    let mut log = first(&d, &md());
    let mut x = d.clone();
    x["zoomMode"] = "bestFit".into();
    let mut y = d.clone();
    y["lastPen"] = "Marker".into();
    let a = authored(&log, 2, 1, &d, &x);
    let b = authored(&log, 3, 1, &d, &y);
    accept(&mut log, &a);
    accept(&mut log, &b);
    assert_eq!(
        field(&log, "content")["cPages"]["pages"][0]["futureVersion"],
        d["cPages"]["pages"][0]["futureVersion"]
    );
}
#[test]
fn first_turn_without_time_survives_tied_legacy_pages() {
    let mut d = doc(&[1, 2]);
    d["cPages"]["pages"][1]["idx"]["value"] = "aa".into();
    let mut m = md();
    m.as_object_mut().unwrap().remove("lastOpened");
    let mut log = first(&d, &m);
    let reordered = add(&d, 0, 3);
    let p = authored(&log, 2, 1, &d, &reordered);
    accept(&mut log, &p);
    assert_eq!(field(&log, "metadata")["lastOpenedPage"], 2);
}
#[test]
fn unrelated_edit_preserves_unknown_fields() {
    let mut d = doc(&[1, 2]);
    d["mystery"] = json!({"other":[7,true,"❄"]});
    d["cPages"]["pages"][0]["futureVersion"] = json!({"nested":[false,{"value":"♟"}]});
    let mut log = first(&d, &md());
    let mut x = d.clone();
    x["zoomMode"] = "bestFit".into();
    let mut y = d.clone();
    y["lastPen"] = "Marker".into();
    let a = authored(&log, 2, 1, &d, &x);
    let b = authored(&log, 3, 1, &d, &y);
    accept(&mut log, &a);
    accept(&mut log, &b);
    let joined = field(&log, "content");
    assert_eq!(joined["mystery"], d["mystery"]);
    assert_eq!(
        joined["cPages"]["pages"][0]["futureVersion"],
        d["cPages"]["pages"][0]["futureVersion"]
    );
}
#[test]
fn unknown_nested_extension_keeps_local_author() {
    let d = doc(&[1, 2]);
    let mut log = first(&d, &md());
    let mut a = add(&d, 0, 3);
    let mut b = add(&d, 2, 4);
    for x in [&mut a, &mut b] {
        let row = x["cPages"]["pages"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|r| r.get("template").is_some())
            .unwrap();
        row["futureVersion"] = json!({"nested":{"timestamp":"1:88","value":true}});
    }
    let pa = authored(&log, 2, 1, &d, &a);
    let pb = authored(&log, 3, 1, &d, &b);
    accept(&mut log, &pa);
    accept(&mut log, &pb);
    {
        let bytes = log
            .read("", "content", |_| unreachable!())
            .unwrap()
            .unwrap();
        let merged: Value = serde_json::from_slice(&bytes).unwrap();
        for row in merged["cPages"]["pages"].as_array().unwrap() {
            if row.get("template").is_none() {
                continue;
            }
            let first = |v: &Value| {
                v["timestamp"]
                    .as_str()
                    .unwrap()
                    .split_once(':')
                    .unwrap()
                    .0
                    .parse::<u64>()
                    .unwrap()
            };
            assert_eq!(
                first(&row["template"]),
                first(&row["futureVersion"]["nested"]),
                "unknown reference silently rebound to another UUID: {row}"
            );
        }
    }
}

#[test]
fn two_retirements_leave_both_tombstones_for_branch_review() {
    let orig = doc(&[1, 2]);
    let mut log = first(&orig, &md());
    let retire = |n| {
        let raw = revise_pages(
            &bytes(&orig),
            vec![id(3 - n)],
            &id(20 + n),
            None,
            Some(id(n)),
        )
        .unwrap();
        serde_json::from_slice::<Value>(&raw).unwrap()
    };
    let a = authored(&log, 2, 1, &orig, &retire(1));
    let b = authored(&log, 3, 1, &orig, &retire(2));
    accept(&mut log, &a);
    accept(&mut log, &b);
    let content = field(&log, "content");
    assert!(document_order(&content).is_none());
    assert_eq!(content["pageCount"], 0);
    assert_eq!(content["coverPageNumber"], -1);
    let pages = content["cPages"]["pages"].as_array().unwrap();
    assert_eq!(pages.len(), 2);
    assert!(pages.iter().all(|p| p["deleted"]["value"] == 1));
}

#[test]
fn backfill_cannot_lower_metadata_version() {
    let m = md();
    let mut log = first(&doc(&[1, 2]), &m);
    let mut x = m.clone();
    x["visibleName"] = "B".into();
    x["version"] = 2.into();
    let mut z = m.clone();
    z["version"] = 3.into();
    let mut y = m.clone();
    y["visibleName"] = "C".into();
    y["version"] = 4.into();
    let a = save(&log, 2, 1, 20, &[("metadata", Some(&m), &x)]);
    let b = save(&log, 3, 1, 40, &[("metadata", Some(&m), &y)]);
    accept(&mut log, &a);
    let c = save(&log, 2, 2, 30, &[("metadata", Some(&x), &z)]);
    accept(&mut log, &b);
    let before = field(&log, "metadata");
    assert_eq!(before["version"], 5);
    for mut after in [log.clone(), checkpoint(&log)] {
        accept(&mut after, &c);
        let projected = field(&after, "metadata");
        assert_eq!(projected["visibleName"], "C");
        assert!(
            catalogue::metadata_parent(&bytes(&before), &bytes(&projected)).is_some(),
            "backfill rolled back a confirmed version {before} -> {projected}"
        );
    }
}
#[test]
fn turn_follows_the_page_after_a_stale_insert() {
    let d = doc(&[1, 2, 3]);
    let m = md();
    let mut log = first(&d, &m);
    let mut new = m.clone();
    new["lastOpenedPage"] = 2.into();
    new["lastOpened"] = "13".into();
    let inserted = add(&d, 2, 4);
    let mut stale = m.clone();
    stale["lastOpenedPage"] = 2.into();
    stale["lastOpened"] = "11".into();
    let a = save(&log, 2, 1, 20, &[("metadata", Some(&m), &new)]);
    let b = save(
        &log,
        3,
        1,
        40,
        &[
            ("metadata", Some(&m), &stale),
            ("content", Some(&d), &inserted),
        ],
    );
    accept(&mut log, &a);
    accept(&mut log, &b);
    assert_eq!(field(&log, "metadata")["lastOpenedPage"], 3);
    assert_eq!(get(&log, &a.save.commitment, "metadata"), new);
    assert_eq!(get(&log, &b.save.commitment, "metadata"), stale);
    assert_eq!(
        field(&checkpoint(&log), "metadata"),
        field(&log, "metadata")
    );
}
#[test]
fn backfill_legacy_pdf_v1_opening_does_not_follow_reused_slot() {
    let mut d = json!({"fileType":"pdf","formatVersion":1,"pages":[id(1),id(2)],"redirectionPageMap":[0,1],"lastOpenedPage":1,"coverPageNumber":1});
    let old = d.clone();
    let mut log = first(
        &d,
        &json!({"type":"DocumentType","parent":"","visibleName":"A"}),
    );
    d["pages"] = json!([id(2), id(1)]);
    d["redirectionPageMap"] = json!([1, 0]);
    let a = authored(&log, 2, 1, &old, &d);
    accept(&mut log, &a);
    let seen = field(&log, "content");
    assert_eq!(seen["lastOpenedPage"], 0);
    assert_eq!(seen["coverPageNumber"], 0);
}
#[test]
fn retirement_clears_the_removed_cursor() {
    let mut d = doc(&[1, 2]);
    d["cPages"]["lastOpened"] = json!({"timestamp":"0:9","value":id(2)});
    let mut log = first(&d, &md());
    let retired: Value = serde_json::from_slice(
        &revise_pages(&bytes(&d), vec![id(1)], &id(101), None, Some(id(2))).unwrap(),
    )
    .unwrap();
    let p = authored(&log, 2, 1, &d, &retired);
    accept(&mut log, &p);
    assert_eq!(field(&log, "metadata")["lastOpenedPage"], -1);
    let actual = field(&log, "content");
    assert_ne!(
        actual["cPages"]["lastOpened"]["value"],
        id(2),
        "raw spell shortcut retains stale UUID after page retired"
    );
}
#[test]
fn backfill_classic_inserts_at_old_version_respect_basis() {
    let d = doc(&[1, 2]);
    let m = md();
    let mut log = first(&d, &m);
    let old = log.have();
    let inserted = add(&d, 1, 3);
    let q = authored(&log, 3, 1, &d, &inserted);
    accept(&mut log, &q);
    let mut next = m.clone();
    next["lastOpened"] = "20".into();
    let mut changes = Batch::default();
    changes
        .put("metadata".into(), Some(bytes(&m)), Some(bytes(&next)))
        .unwrap();
    let p = log
        .prepare_at(
            weft_revisions::log::WriteContext::new(&[2; 32], 1, (0, 0), 40, 0),
            "edit",
            changes,
            &old,
        )
        .unwrap();
    accept(&mut log, &p);
    assert_eq!(field(&log, "metadata")["lastOpenedPage"], 2);
    assert_eq!(get(&log, &p.save.commitment, "metadata"), next);
}

#[cfg(unix)]
mod delivery {
    use super::*;
    use weft_revisions::{Journal, Provenance};
    const EDITOR: &str = "03030303030303030303030303030303";
    fn anchored(home: &std::path::Path, d: &Value, m: &Value) -> std::io::Result<Journal> {
        let mut journal = Journal::open(home, Vault::new(&[6; 16], &[2; 32]).unwrap())?;
        let mut init = Batch::default();
        init.put("content".into(), None, Some(bytes(d))).unwrap();
        init.put("metadata".into(), None, Some(bytes(m))).unwrap();
        if d["fileType"] == "pdf" {
            init.put("pdf".into(), None, Some(b"%PDF".to_vec()))
                .unwrap();
        }
        let root = journal.publish("edit", init)?;
        journal.attach(EDITOR, Provenance::Editor, Some(&root))?;
        Ok(journal)
    }
    #[test]
    fn delivery_held_layout_uses_physically_installed_order_for_next_turn() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        let d = doc(&[1, 2]);
        let mut m = md();
        m["lastOpenedPage"] = 0.into();
        let mut journal = anchored(dir.path(), &d, &m)?;
        let mut delta = Batch::default();
        let next = add(&d, 0, 3);
        delta
            .put("content".into(), Some(bytes(&d)), Some(bytes(&next)))
            .unwrap();
        let pending = format!("{}/ink", id(3));
        delta
            .put(
                pending.clone(),
                None,
                Some(b"reMarkable .lines file, version=9    ".to_vec()),
            )
            .unwrap();
        journal.publish("edit", delta)?;
        journal.confirm(&journal.inventory())?;
        let plan = journal.delivery(EDITOR, false)?.unwrap();
        assert!(journal.pending_keys().contains(&pending));
        assert!(!plan.keys.iter().any(|k| k == "metadata" || k == "content"));
        journal.stage_delivery(&plan)?;
        journal.finish_delivery(&plan, || Ok(()))?;
        let installed = journal.head(EDITOR).unwrap();
        assert_eq!(journal.read(&installed, "content")?, Some(bytes(&d)));
        assert_eq!(journal.read(&installed, "metadata")?, Some(bytes(&m)));
        assert_eq!(journal.read("", "content")?, Some(bytes(&next)));
        m["lastOpenedPage"] = 1.into();
        m["lastOpened"] = "200".into();
        journal.capture(EDITOR, [Ok(("metadata".into(), bytes(&m)))], || Ok(()))?;
        let projected: Value =
            serde_json::from_slice(&journal.read("", "metadata")?.unwrap()).unwrap();
        let active = document_order(&next).unwrap();
        assert_eq!(
            active[projected["lastOpenedPage"].as_u64().unwrap() as usize],
            id(2),
            "reader opened sheet B in physical [A,B]. Merged order [C,A,B] must still select B"
        );
        Ok(())
    }
    #[test]
    fn delivery_unsupported_layout_hold_cannot_block_unrelated_file() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        let mut d = doc(&[1, 2]);
        d["fileType"] = "pdf".into();
        d["cPages"]["pages"][0]["redir"] = json!({"value":0,"timestamp":"0:3"});
        d["cPages"]["pages"][1]["redir"] = json!({"value":1,"timestamp":"0:4"});
        let mut j = anchored(dir.path(), &d, &md())?;
        let mut packets = Vec::new();
        for n in 3..=4 {
            let mut after = d.clone();
            after["pageCount"] = 3.into();
            after["cPages"]["pages"]
                .as_array_mut()
                .unwrap()
                .push(json!({"id":id(n),"idx":{"timestamp":"0:5","value":"bc"}}));
            let p = save(
                j.log(),
                n as u8,
                1,
                100 + n as u64,
                &[("content", Some(&d), &after)],
            );
            packets.push(p);
        }
        for p in packets {
            j.receive(&p.save, &p.objects)?;
        }
        let mut other = Batch::default();
        other
            .put("api/other".into(), None, Some(b"ok".to_vec()))
            .unwrap();
        j.publish("edit", other)?;
        j.confirm(&j.inventory())?;
        let pending = j.pending_keys();
        assert!(pending.contains("content"));
        let plan = j
            .delivery(EDITOR, false)
            .expect("delivery plan must not propagate held metadata read failure")
            .expect("held content should not block independent edit");
        assert!(plan.keys.iter().any(|k| k == "api/other"));
        assert!(!plan.keys.iter().any(|k| k == "metadata" || k == "content"));
        Ok(())
    }
}
#[test]
fn unknown_nested_human_timestamp_must_not_coarsen_every_edit() {
    let mut sample = doc(&[1, 2]);
    sample["cPages"]["pages"][0]["futureVersion"] =
        json!({"nested":{"timestamp":"12:34","source":"Daily planner"}});
    let mut log = first(&sample, &md());
    let mut a = sample.clone();
    a["extraMetadata"] = json!({"LastPen":"Pen"});
    let mut b = sample.clone();
    b["coverPageNumber"] = 1.into();
    let pa = authored(&log, 2, 1, &sample, &a);
    let pb = authored(&log, 3, 1, &sample, &b);
    accept(&mut log, &pa);
    accept(&mut log, &pb);
    {
        let bytes = log
            .read("", "content", |_| Err("no chunk"))
            .unwrap()
            .unwrap();
        let content: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(content["coverPageNumber"], 1);
        assert_eq!(
            content["extraMetadata"], a["extraMetadata"],
            "present future string trigger silently discards independent signed edits"
        );
    }
}
#[test]
fn unknown_nested_human_timestamp_after_insert_never_drops_sheet() {
    let d = doc(&[1, 2]);
    let mut log = first(&d, &md());
    let x = add(&d, 2, 3);
    let mut y = d.clone();
    y["cPages"]["pages"][0]["futureVersion"] =
        json!({"nested":{"timestamp":"12:34","source":"Daily planner"}});
    let a = authored(&log, 2, 1, &d, &x);
    let b = authored(&log, 3, 1, &d, &y);
    accept(&mut log, &a);
    accept(&mut log, &b);
    {
        let bytes = log
            .read("", "content", |_| Err("no chunk"))
            .unwrap()
            .unwrap();
        let content: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            document_order(&content),
            Some(vec![id(1), id(2), id(3)]),
            "missing concurrently inserted page without hold"
        );
    }
}
#[test]
fn unknown_timestamp_test_for_double_at_and_json_literal() {
    let d = doc(&[1, 2]);
    let mut log = first(&d, &md());
    let mut a = add(&d, 2, 3);
    let b = add(&d, 0, 4);
    a["cPages"]["pages"][2]["futureVersion"] = json!({"nested":[{"timestamp":"@@@foo:5"},{"timestamp":"@abc"}],"stamp":"1:1","field":{"timestamp":"1999-01-01T00:00:01Z"}});
    let pa = authored(&log, 2, 1, &d, &a);
    let pb = authored(&log, 3, 1, &d, &b);
    accept(&mut log, &pa);
    accept(&mut log, &pb);
    let view = field(&log, "content");
    assert_eq!(
        view["cPages"]["pages"][3]["futureVersion"],
        a["cPages"]["pages"][2]["futureVersion"]
    );
}

fn pdf() -> Value {
    let mut d = doc(&[1, 2]);
    d["fileType"] = "pdf".into();
    d["originalPageCount"] = 2.into();
    d["cPages"]["pages"][0]["redir"] = json!({"value":0,"timestamp":"0:3"});
    d["cPages"]["pages"][1]["redir"] = json!({"value":1,"timestamp":"0:4"});
    d
}
fn extend_pdf(mut d: Value, n: u32) -> Value {
    d["pageCount"] = 3.into();
    d["cPages"]["pages"].as_array_mut().unwrap().push(json!({"id":id(n),"idx":{"timestamp":"0:5","value":"bc"},"redir":{"timestamp":"0:7","value":-1}}));
    d
}
fn create_pdf(d: &Value) -> Log {
    let mut batch = Batch::default();
    batch.put("content".into(), None, Some(bytes(d))).unwrap();
    batch
        .put("metadata".into(), None, Some(bytes(&md())))
        .unwrap();
    batch
        .put("pdf".into(), None, Some(b"%PDF-1.7 synthetic".to_vec()))
        .unwrap();
    let mut log = mainlog();
    let p = log
        .prepare(
            weft_revisions::log::WriteContext::new(&[1; 32], 1, (0, 0), 10, 0),
            "edit",
            batch,
        )
        .unwrap();
    accept(&mut log, &p);
    log
}
#[test]
fn sparse_pdf_pending_annotation_never_loses_hold_signal() {
    let original = pdf();
    let mut log = create_pdf(&original);
    let mut a = extend_pdf(original.clone(), 3);
    let b = extend_pdf(original.clone(), 4);
    a["cPages"]["pages"][0]["redir"] = json!({"value":1,"timestamp":"0:9"});
    a["cPages"]["pages"][1]["redir"] = json!({"value":0,"timestamp":"0:10"});
    let p = authored(&log, 2, 1, &original, &a);
    let mut delta = Batch::default();
    delta
        .put("content".into(), Some(bytes(&original)), Some(bytes(&b)))
        .unwrap();
    let ink = format!("{}/ink", id(1));
    delta
        .put(
            ink.clone(),
            None,
            Some(weft_revisions::ink::empty_page(&id(1)).unwrap()),
        )
        .unwrap();
    let q = log
        .prepare(
            weft_revisions::log::WriteContext::new(&[3; 32], 1, (0, 0), 103, 0),
            "edit",
            delta,
        )
        .unwrap();
    accept(&mut log, &p);
    accept(&mut log, &q);
    assert!(log.read("", "content", |_| unreachable!()).is_err());
    let held = log.pending();
    assert!(!held.is_empty(), "held revision reported no pending work");
}
#[test]
fn sparse_invalid_pdf_tie_with_dynamic_cover_stays_held() {
    let mut original = pdf();
    original["coverPageNumber"] = (-1).into();
    let mut log = create_pdf(&original);
    let a = extend_pdf(original.clone(), 3);
    let b = extend_pdf(original.clone(), 4);
    let p = authored(&log, 2, 1, &original, &a);
    let q = authored(&log, 3, 1, &original, &b);
    accept(&mut log, &p);
    accept(&mut log, &q);
    if let Ok(Some(current)) = log.read("", "content", |_| unreachable!()) {
        let d: Value = serde_json::from_slice(&current).unwrap();
        assert!(
            document_order(&d).is_some() || log.pending().contains(&"content".into()),
            "invalid layout projected without hold; pageCount={}, total={}",
            d["pageCount"],
            d["cPages"]["pages"].as_array().unwrap().len()
        );
    }
}
#[test]
fn sparse_page_retirement_never_leaves_cursor() {
    let mut d = doc(&[1, 2]);
    d["cPages"]["lastOpened"] = json!({"value":id(2),"timestamp":"0:3"});
    let mut log = first(&d, &md());
    for p in [1, 2].map(|n| {
        let retired: Value = serde_json::from_slice(
            &revise_pages(&bytes(&d), vec![id(3 - n)], &id(100 + n), None, Some(id(n))).unwrap(),
        )
        .unwrap();
        authored(&log, 1 + n as u8, 1, &d, &retired)
    }) {
        accept(&mut log, &p);
    }
    let content = field(&log, "content");
    let m = field(&log, "metadata");
    assert_eq!(content["pageCount"], 0);
    assert_eq!(
        (
            m["lastOpenedPage"].as_i64(),
            content["cPages"]["lastOpened"]["value"].as_str()
        ),
        (Some(-1), Some(""))
    );
}
#[test]
fn sparse_append_and_pinned_annotation_continue_after_checkpoint() {
    let d = pdf();
    let mut log = create_pdf(&d);
    let mut old = log.clone();
    let mut p = extend_pdf(d.clone(), 3);
    p["cPages"]["pages"][2]["idx"]["value"] = "aa".into();
    let q = authored(&log, 2, 1, &d, &p);
    accept(&mut log, &q);
    let mut batch = Batch::default();
    let ink = format!("{}/ink", id(1));
    let bytes = weft_revisions::ink::empty_page(&id(1)).unwrap();
    batch.put(ink.clone(), None, Some(bytes.clone())).unwrap();
    let earlier = old
        .prepare(
            weft_revisions::log::WriteContext::new(&[3; 32], 1, (0, 0), 105, 0),
            "edit",
            batch,
        )
        .unwrap();
    accept(&mut old, &earlier);
    accept(&mut old, &q);
    let mut reboot = checkpoint(&log);
    accept(&mut reboot, &earlier);
    assert!(reboot.pending().is_empty());
    assert_eq!(reboot.state_hash(), old.state_hash());
    assert_eq!(
        reboot.read("", &ink, |_| unreachable!()),
        Ok(Some(bytes.clone()))
    );
    assert_eq!(field(&reboot, "metadata")["lastOpenedPage"], 2);
}

#[test]
fn cursor_retirement_gets_a_genuinely_new_register() {
    let mut d = doc(&[1, 2]);
    d["cPages"]["lastOpened"] = json!({"value":id(2),"timestamp":"0:90"});
    let n: Value = serde_json::from_slice(
        &revise_pages(&bytes(&d), vec![id(1)], &id(30), None, Some(id(2))).unwrap(),
    )
    .unwrap();
    let new = n["cPages"]["lastOpened"]["timestamp"]
        .as_str()
        .unwrap()
        .split_once(':')
        .unwrap()
        .1
        .parse::<u64>()
        .unwrap();
    assert!(
        new > 90,
        "retirement produces older cursor than prior: {}",
        n["cPages"]["lastOpened"]
    );
    let mut log = first(&d, &md());
    let p = authored(&log, 2, 1, &d, &n);
    accept(&mut log, &p);
    assert_eq!(
        field(&log, "content")["cPages"]["lastOpened"],
        n["cPages"]["lastOpened"]
    );
}
#[test]
fn restoring_an_old_page_keeps_the_author_of_a_newer_cursor() {
    let mut original = doc(&[1, 2]);
    original["cPages"]["lastOpened"] = json!({"value":id(2),"timestamp":"0:90"});
    let removed: Value = serde_json::from_slice(
        &revise_pages(&bytes(&original), vec![id(1)], &id(30), None, Some(id(2))).unwrap(),
    )
    .unwrap();
    let mut log = first(&original, &md());
    let erase = authored(&log, 2, 1, &original, &removed);
    accept(&mut log, &erase);
    let restore = authored(&log, 3, 1, &removed, &original);
    let mut reverse = first(&original, &md());
    accept(&mut reverse, &restore);
    accept(&mut reverse, &erase);
    for mut copy in [log.clone(), checkpoint(&log)] {
        accept(&mut copy, &restore);
        assert!(copy.pending().is_empty(), "{:?}", copy.pending());
        assert_eq!(copy.state_hash(), reverse.state_hash());
        let live = field(&copy, "content");
        assert_eq!(document_order(&live), Some(vec![id(1), id(2)]));
        assert_eq!(
            live["cPages"]["lastOpened"],
            removed["cPages"]["lastOpened"]
        );
        assert_eq!(live["cPages"]["uuids"], removed["cPages"]["uuids"]);
    }
}

#[test]
fn metadata_listing_count_restarts_after_replacement_boundary() {
    let mut log = renamed();
    let before = field(&log, "metadata");
    let fresh = md();
    let mut b = Batch::default();
    b.put("metadata".into(), Some(bytes(&before)), None)
        .unwrap();
    let clear = log
        .prepare(
            weft_revisions::log::WriteContext::new(&[4; 32], 1, (0, 0), 40, 0),
            "edit",
            b,
        )
        .unwrap();
    accept(&mut log, &clear);
    let fresh_save = save(&log, 5, 1, 50, &[("metadata", None, &fresh)]);
    accept(&mut log, &fresh_save);
    let mut x = fresh.clone();
    x["visibleName"] = "B".into();
    x["version"] = 2.into();
    let mut y = fresh.clone();
    y["parent"] = id(22).into();
    y["version"] = 3.into();
    let a = save(&log, 6, 1, 60, &[("metadata", Some(&fresh), &x)]);
    let b = save(&log, 7, 1, 70, &[("metadata", Some(&fresh), &y)]);
    accept(&mut log, &a);
    accept(&mut log, &b);
    let joined = field(&log, "metadata");
    assert!(
        catalogue::metadata_parent(&bytes(&y), &bytes(&joined)).is_some(),
        "post-replacement competing changes got no version increase. old={y}, joined={joined}"
    );
    assert_eq!(joined["version"], 4);
}
#[test]
fn physical_duplicate_does_not_inflate_version() {
    let fresh = md();
    let mut log = first(&doc(&[1, 2]), &fresh);
    let mut x = fresh.clone();
    x["visibleName"] = "B".into();
    x["version"] = 2.into();
    let a = save(&log, 6, 1, 60, &[("metadata", Some(&fresh), &x)]);
    let b = save(&log, 7, 1, 70, &[("metadata", Some(&fresh), &x)]);
    accept(&mut log, &a);
    accept(&mut log, &b);
    assert_eq!(field(&log, "metadata"), x);
}
#[test]
fn unknown_structured_register_cannot_discard_an_insert() {
    let d = doc(&[1, 2]);
    let mut log = first(&d, &md());
    let added = add(&d, 2, 3);
    let mut later = d.clone();
    later["cPages"]["pages"][0]["futureVersion"] =
        json!({"nested":{"timestamp":"12:34","value":"future"}});
    let a = authored(&log, 2, 1, &d, &added);
    let b = authored(&log, 3, 1, &d, &later);
    accept(&mut log, &a);
    accept(&mut log, &b);
    if let Ok(Some(bytes)) = log.read("", "content", |_| Err("missing")) {
        let d: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(
            document_order(&d).unwrap().contains(&id(3))
                || log.pending().contains(&"content".into())
        );
    }
}
#[test]
fn a_concurrent_open_cannot_mask_a_rename_version() {
    for (time_a, time_b) in [(20, 30), (30, 20)] {
        for opened_version in [2, 3, 4] {
            let initial = md();
            let mut log = first(&doc(&[1, 2]), &initial);
            let mut turn = initial.clone();
            turn["version"] = opened_version.into();
            turn["lastOpened"] = "21".into();
            turn["lastOpenedPage"] = 0.into();
            turn["lastModified"] = "11".into();
            let mut rename = initial.clone();
            rename["version"] = 2.into();
            rename["lastModified"] = "11".into();
            rename["visibleName"] = "B".into();
            for value in [&turn, &rename] {
                assert!(catalogue::metadata_parent(&bytes(&initial), &bytes(value)).is_some());
            }
            let a = save(&log, 2, 1, time_a, &[("metadata", Some(&initial), &turn)]);
            let b = save(&log, 3, 1, time_b, &[("metadata", Some(&initial), &rename)]);
            accept(&mut log, &a);
            accept(&mut log, &b);
            let merged = field(&log, "metadata");
            assert_eq!(merged["visibleName"], "B");
            assert_eq!(merged["lastOpenedPage"], 0);
            assert!(catalogue::metadata_parent(&bytes(&turn),&bytes(&merged)).is_some(),"new listing cannot be installed over the other legitimate tip. prior={turn} merged={merged}");
        }
    }
}
#[test]
fn a_concurrent_time_only_edit_cannot_mask_a_valid_native_rename() {
    let initial = md();
    let mut log = first(&doc(&[1, 2]), &initial);
    let mut turn = initial.clone();
    turn["lastModified"] = "13".into();
    turn["lastOpened"] = "13".into();
    let mut rename = initial.clone();
    rename["lastModified"] = "11".into();
    rename["visibleName"] = "B".into();
    for value in [&turn, &rename] {
        assert!(catalogue::metadata_parent(&bytes(&initial), &bytes(value)).is_some());
    }
    let a = save(&log, 2, 1, 20, &[("metadata", Some(&initial), &turn)]);
    let b = save(&log, 3, 1, 30, &[("metadata", Some(&initial), &rename)]);
    accept(&mut log, &a);
    accept(&mut log, &b);
    let merged = field(&log, "metadata");
    assert_eq!(merged["visibleName"], "B");
    assert_eq!(merged["lastOpened"], "13");
    assert!(
        catalogue::metadata_parent(&bytes(&turn), &bytes(&merged)).is_some(),
        "prior={turn} merged={merged}"
    );
}

#[path = "log_positions/versions.rs"]
mod versions;

#[path = "log_positions/registries.rs"]
mod registries;
