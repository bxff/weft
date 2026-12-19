use super::*;

#[test]
fn a_missing_empty_registry_cannot_retire_sheets() {
    let initial = doc(&[1, 2]);
    let base = first(&initial, &md());
    let insert = authored(&base, 2, 1, &initial, &add(&initial, 0, 3));
    let mut pick = initial.clone();
    pick["cPages"].as_object_mut().unwrap().remove("uuids");
    pick["coverPageNumber"] = 1.into();
    let cover = authored(&base, 3, 1, &initial, &pick);
    for [a, b] in [[&insert, &cover], [&cover, &insert]] {
        let mut log = base.clone();
        accept(&mut log, a);
        let mut log = checkpoint(&log);
        accept(&mut log, b);
        let merged = field(&log, "content");
        assert_eq!(document_order(&merged), Some(vec![id(3), id(1), id(2)]));
        assert_eq!(merged["coverPageNumber"], 2);
        assert_eq!(merged["pageCount"], 3);
        assert_eq!(field(&log, "metadata")["lastOpenedPage"], 2);
    }
}

#[test]
fn appends_without_an_author_table_keep_their_pages_and_opaque_times() {
    let mut initial = doc(&[1, 2]);
    initial["cPages"].as_object_mut().unwrap().remove("uuids");
    let mut log = first(&initial, &md());
    let append = |page, key| {
        let mut after = initial.clone();
        after["cPages"]["pages"].as_array_mut().unwrap().push(json!({
            "id":id(page), "idx":{"value":key,"timestamp":format!("0:{page}")},
            "future":{"time":{"timestamp":"1:2","source":"Calendar"},"meeting":{"timestamp":"12:34","value":"Lunch"}}
        }));
        after["pageCount"] = 3.into();
        authored(&log, page as u8, 1, &initial, &after)
    };
    let a = append(3, "bc");
    let b = append(4, "bd");
    accept(&mut log, &b);
    accept(&mut log, &a);
    let merged = field(&log, "content");
    assert_eq!(
        document_order(&merged),
        Some(vec![id(1), id(2), id(3), id(4)])
    );
    assert!(merged["cPages"].get("uuids").is_none());
    for p in [2, 3] {
        let extension = &merged["cPages"]["pages"][p]["future"];
        assert_eq!(extension["time"]["timestamp"], "1:2");
        assert_eq!(extension["meeting"]["timestamp"], "12:34");
    }
}

#[test]
fn an_unregistered_cursor_cannot_borrow_a_concurrent_slot() {
    let initial = doc(&[1, 2]);
    let base = first(&initial, &md());
    let insert = authored(&base, 2, 1, &initial, &add(&initial, 0, 3));
    let mut bad = initial["cPages"].clone();
    bad["lastOpened"] = json!({"value":id(2),"timestamp":"1:8"});
    let mut duplicate = initial["cPages"].clone();
    duplicate["uuids"] = json!([{"first":id(10),"second":1},{"first":id(11),"second":1}]);
    for layout in [
        bad,
        duplicate,
        json!({"uuids":[]}),
        json!({"pages":[],"uuids":null}),
    ] {
        let mut next = initial.clone();
        next["cPages"] = layout;
        let unknown = authored(&base, 3, 1, &initial, &next);
        for [a, b] in [[&insert, &unknown], [&unknown, &insert]] {
            let mut log = base.clone();
            accept(&mut log, a);
            accept(&mut log, b);
            assert!(log.read("", "content", |_| Err("unused")).is_err());
            assert!(log.pending().contains(&"content".into()));
            let good = get(&log, &insert.save.commitment, "content");
            assert_eq!(document_order(&good), Some(vec![id(3), id(1), id(2)]));
        }
    }
}

#[test]
fn independent_first_authors_can_insert_and_pick_a_template() {
    let mut initial = doc(&[1, 2]);
    initial["cPages"].as_object_mut().unwrap().remove("uuids");
    let old = bytes(&initial);
    assert!(catalogue::same_page_structure(&old, &bytes(&doc(&[1, 2]))).unwrap());
    let mut log = first(&initial, &md());
    let sheet = add(&initial, 0, 3);
    let grid = catalogue::set_template(&old, &id(1), "Grid", &id(31)).unwrap();
    let insert = authored(&log, 2, 1, &initial, &sheet);
    let pick = authored(
        &log,
        3,
        1,
        &initial,
        &serde_json::from_slice(&grid).unwrap(),
    );
    accept(&mut log, &insert);
    accept(&mut log, &pick);
    let merged = field(&log, "content");
    assert_eq!(document_order(&merged), Some(vec![id(3), id(1), id(2)]));
    assert_eq!(merged["cPages"]["pages"][1]["template"]["value"], "Grid");
    assert_eq!(merged["cPages"]["uuids"].as_array().unwrap().len(), 2);
    assert_eq!(field(&log, "metadata")["lastOpenedPage"], 2);
}

#[test]
fn omitted_authors_do_not_let_an_editor_claim_existing_registers() {
    for (name, value) in [
        ("uuids", Value::Null),
        ("lastOpened", json!({"value":id(2),"timestamp":"1:3"})),
        ("original", json!({"value":0,"timestamp":"1:4"})),
        ("future", json!({"value":"Lunch","timestamp":"12:34"})),
    ] {
        let mut initial = doc(&[1, 2]);
        initial["cPages"].as_object_mut().unwrap().remove("uuids");
        initial["cPages"][name] = value;
        let raw = bytes(&initial);
        assert!(catalogue::set_template(&raw, &id(1), "Grid", &id(31)).is_err());
        assert!(revise_pages(&raw, vec![id(3), id(1), id(2)], &id(30), Some(id(3)), None).is_err());
    }
}
