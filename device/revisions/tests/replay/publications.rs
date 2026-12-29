use super::*;
use serde_json::{json, Value};
use weft_revisions::legacy::Importer;

#[test]
fn replacing_an_unrecognized_metadata_file_then_editing_one_field_must_keep_the_rest() {
    let mut full = log();
    let unknown = b"legacy metadata";
    let valid = br#"{"visibleName":"name","type":"DocumentType","pinned":true}"#;
    let newer = br#"{"visibleName":"new","type":"DocumentType","pinned":true}"#;
    let a = edit(&full, 1, 1, 10, "metadata", None, Some(unknown));
    accept(&mut full, &a);
    let b = edit(&full, 1, 2, 20, "metadata", Some(unknown), Some(valid));
    accept(&mut full, &b);
    assert_eq!(read(&full, "", "metadata"), Ok(Some(valid.to_vec())));
    let c = edit(&full, 1, 3, 30, "metadata", Some(valid), Some(newer));
    accept(&mut full, &c);
    let out: Value =
        serde_json::from_slice(&read(&full, "", "metadata").unwrap().unwrap()).unwrap();
    assert_eq!(out, serde_json::from_slice::<Value>(newer).unwrap());
}

#[test]
fn historical_publication_must_not_forward_incomplete_draft() {
    let mut main = log();
    let init = edit(&main, 1, 1, 10, "pdf", None, Some(b"first"));
    accept(&mut main, &init);
    let draft_vault = || Vault::new(&[8; 16], &[3; 32]).unwrap();
    let mut draft = Log::new(draft_vault());
    let fork = draft
        .prepare(
            weft_revisions::log::WriteContext::new(&[2; 32], 1, (0, 0), 20, 0),
            "branch",
            main.fork("").unwrap(),
        )
        .unwrap();
    accept(&mut draft, &fork);
    draft.link(&main).unwrap();
    let mut receiver = Log::new(draft_vault());
    accept(&mut receiver, &fork);
    receiver.link(&main).unwrap();
    let second = edit(&draft, 2, 2, 30, "pdf", Some(b"first"), Some(b"second"));
    accept(&mut draft, &second);
    let third = edit(&draft, 2, 3, 40, "epub", None, Some(b"third"));
    accept(&mut receiver, &third);
    let mut batch = Batch::default();
    assert!(main
        .include(&mut batch, &receiver, "", false, |_| unreachable!())
        .is_err());
    let historical = main.include(
        &mut batch,
        &receiver,
        &third.save.commitment,
        false,
        |_| unreachable!(),
    );
    assert!(
        historical.is_err() && batch.is_empty(),
        "specific version erroneously forwards changes from a partial selection"
    );
}

#[test]
fn valid_capture_must_be_accepted_under_the_same_field_bounds() {
    let mut dst = log();
    let base = edit(&dst, 1, 1, 10, "metadata", None, Some(b"{}"));
    accept(&mut dst, &base);
    let field = "x".repeat(16385);
    let new = json!({field:1}).to_string();
    let mut b = Batch::default();
    b.put(
        "metadata".into(),
        Some(b"{}".to_vec()),
        Some(new.into_bytes()),
    )
    .unwrap();
    let save = dst.prepare(
        weft_revisions::log::WriteContext::new(&[1; 32], 2, (0, 0), 20, 0),
        "edit",
        b,
    );
    if let Ok(p) = save {
        assert!(
            dst.receive(&p.save, &p.objects).is_ok(),
            "prepare succeeded but receive failed"
        )
    }
}

#[test]
fn caller_must_not_prepare_a_sequence_number_older_than_its_observed_self() {
    let mut dst = log();
    let later = edit(&dst, 1, 2, 10, "title", None, Some(b"two"));
    accept(&mut dst, &later);
    let mut b = Batch::default();
    b.put("title".into(), None, Some(b"one".to_vec())).unwrap();
    let save = dst.prepare(
        weft_revisions::log::WriteContext::new(&[1; 32], 1, (0, 0), 20, 0),
        "edit",
        b,
    );
    if let Ok(p) = save {
        assert!(
            dst.receive(&p.save, &p.objects).is_ok(),
            "prepare succeeded but generated a self-observing save"
        )
    }
}
const ALTERED: &str="72654d61726b61626c65202e6c696e65732066696c652c2076657273696f6e3d36202020202020202020201900000000000009010c130000001001010101010101418101010101010101020007000000000101001f020121013100190000000000010a1401000000240000000034000000004400000000540000000010000000000101011f000b2f000031014c030000001f00011c000000000102021f00012c0a0000001f00002c0200000000013c050000001f0000210123000000000102021f000b2c110000001f000c2c0900000007014c6179657220313c050000001f000021011a000000000101041f00012f000d3f00004f000054000000006c04000000022f000b";
#[test]
fn original_bytes_of_the_observed_native_page_must_match() {
    let mut dst = log();
    let initial = hex::decode(ALTERED).unwrap();
    let native = weft_revisions::ink::native_apply(
        None,
        &[weft_revisions::ink::native_changes(None, &initial).unwrap()],
    )
    .unwrap();
    assert_ne!(native.page(), &initial);
    let key = "10000000-1111-4111-8111-111111111111/ink";
    let a = edit(&dst, 1, 1, 10, key, None, Some(&initial));
    accept(&mut dst, &a);
    assert_eq!(read(&dst, "", key), Ok(Some(initial.clone())));
    let replacement = b"future format";
    let b = edit(&dst, 1, 2, 20, key, Some(&initial), Some(replacement));
    accept(&mut dst, &b);
    assert_eq!(read(&dst, "", key), Ok(Some(replacement.to_vec())));
}

#[test]
fn interrupted_publication_must_be_retryable_in_same_edit_set() {
    let mut main = log();
    let init = edit(&main, 1, 1, 10, "title", None, Some(b"first"));
    accept(&mut main, &init);
    let draft_vault = || Vault::new(&[8; 16], &[3; 32]).unwrap();
    let mut draft = Log::new(draft_vault());
    let fork = draft
        .prepare(
            weft_revisions::log::WriteContext::new(&[2; 32], 1, (0, 0), 20, 0),
            "branch",
            main.fork("").unwrap(),
        )
        .unwrap();
    accept(&mut draft, &fork);
    draft.link(&main).unwrap();
    let mut b = Batch::default();
    let mut bytes = vec![1u8; 4_200_000];
    b.put("pdf".into(), None, Some(bytes.clone())).unwrap();
    *bytes.last_mut().unwrap() = 2;
    b.put("epub".into(), None, Some(bytes.clone())).unwrap();
    let source = draft
        .prepare(
            weft_revisions::log::WriteContext::new(&[2; 32], 2, (0, 0), 30, 0),
            "edit",
            b,
        )
        .unwrap();
    accept(&mut draft, &source);
    let mut batch = Batch::default();
    let mut served = 0;
    let err = main.include(&mut batch, &draft, "", false, |id| {
        served += 1;
        // One complete file has already been staged when the next read fails.
        if served == 3 {
            Err("offline")
        } else {
            Ok(source.objects[id].clone())
        }
    });
    assert_eq!(err, Err("offline"));
    assert!(batch.is_empty());
    main.include(&mut batch, &draft, "", false, |id| {
        Ok(source.objects[id].clone())
    })
    .unwrap();
    // An independently received copy of the EPUB can replace its staged
    // placement. Only its tail is now unused. The PDF still needs the prefix.
    let mut concurrent = main.clone();
    let held = edit(&concurrent, 3, 1, 35, "api/held", None, Some(&bytes));
    accept(&mut concurrent, &held);
    *bytes.last_mut().unwrap() = 3;
    batch.put("api/direct".into(), None, Some(bytes)).unwrap();
    let ctx = weft_revisions::log::WriteContext::new(&[1; 32], 2, (0, 0), 40, 0);
    let pruned = concurrent.prepare(ctx, "merge", batch.clone()).unwrap();
    assert_eq!(pruned.objects.len(), 3);
    assert_eq!(pruned.save.objects.len(), 5);
    accept(&mut concurrent, &pruned);
    assert_eq!(
        concurrent.read_objects("", "epub").unwrap(),
        concurrent.read_objects("", "api/held").unwrap()
    );
    let result = main.prepare(ctx, "merge", batch).unwrap();
    assert_eq!(result.save.objects.len(), 4);
    assert!(result
        .objects
        .keys()
        .all(|id| !source.objects.contains_key(id)));
    assert_eq!(main.receive(&result.save, &result.objects), Ok(true));
    let shared = main.read_objects("", "api/direct").unwrap();
    for key in ["epub", "pdf"] {
        assert_eq!(main.read_objects("", key).unwrap()[0], shared[0]);
    }
}

#[test]
fn subtracting_valid_ranges_must_yield_a_splittable_inventory() {
    use weft_revisions::log::{missing, Have};
    let range = |ranges| {
        vec![Have {
            writer: "a".repeat(64),
            ranges,
        }]
    };
    let all = range(vec![(1, 8193)]);
    let held = range((1..=4096).map(|i| (2 * i, 2 * i)).collect());
    let diff = missing(&all, &held).unwrap();
    assert_eq!(diff[0].ranges.len(), 4097);
    assert!(missing(&diff, &[]).is_ok());
}
#[test]
fn remembered_legacy_selection_keeps_its_named_draft() {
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

    let unrelated = edit(&merged, 3, 1, 100, "other", None, Some(b"more"));
    accept(&mut merged, &unrelated);
    let after = read(&merged, &tip, "title");
    assert_eq!(after, Ok(Some(b"draft".to_vec())));
    let h = merged.selection(&tip).unwrap();
    let pinned = merged.freeze(&tip).unwrap().tag;
    assert_ne!(pinned, merged.fingerprint(&h).unwrap());
    merged.remember(&pinned, &h).unwrap();
    assert_eq!(read(&merged, &pinned, "title"), after);
}

#[test]
fn late_style_from_previous_shape_lifetime_cannot_cross_tombstone() {
    let key = "10000000-1111-4111-8111-111111111111/overlay";
    let mut dst = log();
    let version = |ts| json!({"ts":ts,"actor":"web"});
    let shape = |x, ts| {
        json!({"kind":"text","state":"live","shapeId":"shape:q","x":x,"y":1,"rotation":0,
        "props":{"text":"t"},"version":version(ts),"rendered":[],"renderRevision":format!("r{ts}")})
    };
    let gone = json!({"shapes":[],"tombstones":{"shape:q":version(20)}}).to_string();
    let base = json!({"shapes":[shape(0,10)]});
    let created = base.to_string();
    let respawn =
        json!({"shapes":[shape(100,30)],"tombstones":{"shape:q":version(20)}}).to_string();
    let mut late = base.clone();
    late["shapes"][0]["opacity"] = 0.2.into();
    late["shapes"][0]["opacityVersion"] = version(40);
    let late = late.to_string();
    let a = edit(&dst, 1, 1, 10, key, None, Some(created.as_bytes()));
    accept(&mut dst, &a);
    let delayed = edit(
        &dst,
        2,
        1,
        40,
        key,
        Some(created.as_bytes()),
        Some(late.as_bytes()),
    );
    let b = edit(
        &dst,
        1,
        2,
        20,
        key,
        Some(created.as_bytes()),
        Some(gone.as_bytes()),
    );
    accept(&mut dst, &b);
    let c = edit(
        &dst,
        1,
        3,
        30,
        key,
        Some(gone.as_bytes()),
        Some(respawn.as_bytes()),
    );
    accept(&mut dst, &c);
    accept(&mut dst, &delayed);
    let result: Value = serde_json::from_slice(&read(&dst, "", key).unwrap().unwrap()).unwrap();
    assert_eq!(result["shapes"][0]["x"], 100);
    assert_eq!(result["shapes"][0]["opacity"], Value::Null);
}

#[test]
fn a_branch_publication_reencrypts_repeated_photos_once_in_the_destination() {
    let mut main = log();
    let first = edit(&main, 1, 1, 10, "title", None, Some(b"first"));
    accept(&mut main, &first);
    let mut draft = Log::new(Vault::new(&[8; 16], &[3; 32]).unwrap());
    let fork = draft
        .prepare(
            weft_revisions::log::WriteContext::new(&[2; 32], 1, (0, 0), 20, 0),
            "branch",
            main.fork("").unwrap(),
        )
        .unwrap();
    accept(&mut draft, &fork);
    draft.link(&main).unwrap();
    let photo = vec![7; 42000];
    let page = "10000000-1111-4111-8111-111111111111";
    let mut images = Batch::default();
    for name in ["a.png", "b.png"] {
        images
            .put(format!("{page}/{name}"), None, Some(photo.clone()))
            .unwrap();
    }
    let source = draft
        .prepare(
            weft_revisions::log::WriteContext::new(&[2; 32], 2, (0, 0), 30, 0),
            "edit",
            images,
        )
        .unwrap();
    accept(&mut draft, &source);
    let mut batch = Batch::default();
    let mut reads = 0;
    main.include(&mut batch, &draft, "", false, |id| {
        reads += 1;
        Ok(source.objects[id].clone())
    })
    .unwrap();
    assert_eq!(reads, 1);
    batch
        .put(format!("{page}/c.png"), None, Some(photo.clone()))
        .unwrap();
    // A publication can also reference objects already in this vault.
    let mut prior = log();
    accept(&mut prior, &first);
    let stored = edit(&prior, 3, 1, 21, "api/photo", None, Some(&photo));
    accept(&mut prior, &stored);
    let mut reused = Batch::default();
    prior
        .include(&mut reused, &draft, "", false, |id| {
            Ok(source.objects[id].clone())
        })
        .unwrap();
    let ctx = weft_revisions::log::WriteContext::new(&[1; 32], 2, (0, 0), 40, 0);
    for vault in [
        Vault::new(&[6; 16], &[5; 32]).unwrap(),
        Vault::new(&[7; 16], &[2; 32]).unwrap(),
        Vault::from_hex(
            &"06".repeat(16),
            &format!("{}.{}{}", "02".repeat(32), "03".repeat(32), "04".repeat(32)),
        )
        .unwrap(),
    ] {
        let wrong = Log::new(vault);
        for edit in [&batch, &reused] {
            assert!(wrong.prepare(ctx, "merge", edit.clone()).is_err());
            assert!(wrong
                .include(&mut edit.clone(), &draft, "", false, |_| panic!(
                    "read across vaults"
                ))
                .is_err());
        }
    }
    // The same destination may receive an independently sealed copy
    // between staging the publication and adding the direct alias.
    let concurrent = prior.prepare(ctx, "merge", batch.clone()).unwrap();
    assert!(concurrent.objects.is_empty());
    assert_eq!(concurrent.save.objects, stored.save.objects);
    // A stale view of the same vault cannot publish references that
    // have never been received and are not in the staged package.
    assert!(main.prepare(ctx, "merge", reused.clone()).is_err());
    let existing = prior.prepare(ctx, "merge", reused).unwrap();
    assert!(existing.objects.is_empty());
    assert_eq!(existing.save.objects, stored.save.objects);
    assert!(prior.receive(&existing.save, &stored.objects).unwrap());
    let merged = main.prepare(ctx, "merge", batch).unwrap();
    assert_eq!(merged.objects.len(), 1);
    assert_ne!(source.save.objects, merged.save.objects);
    accept(&mut main, &merged);
    for name in ["a.png", "b.png", "c.png"] {
        let key = format!("{page}/{name}");
        assert_eq!(
            main.read("", &key, |id| Ok(merged.objects[id].clone()))
                .unwrap()
                .as_ref(),
            Some(&photo)
        );
    }
}
