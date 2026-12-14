use super::*;
use crate::ink::{merge_scene as merge, observe_from};

fn page(writer: u8) -> Writer {
    let mut names = vec![[1; 16]];
    if writer != 0 {
        names.push([writer; 16]);
    }
    blank(&names)
}

fn stroke(w: &mut Writer, id: Key, left: Key, color: u8, deleted: bool) {
    let mut pen = hex::decode(
        "031411000000240000000038000000000000004044000000005c0e0000000000f04100000000000014000080",
    )
    .unwrap();
    pen[7] = color;
    Item {
        header: [0, 0, 2, 5],
        parent: (0, 11),
        links: Links {
            id,
            left,
            right: END,
            deleted: deleted.into(),
        },
        value: if deleted {
            Value::Empty
        } else {
            Value::Line((&pen, None), id, None)
        },
    }
    .write(w)
}

fn read(bytes: &[u8]) -> Page<'_> {
    let t = authors(bytes).unwrap();
    Page::read(bytes, &Slots::new(&t, &t).unwrap()).unwrap()
}

#[test]
fn a_direct_translation_keeps_a_complete_browser_shape() {
    use crate::overlay::reconcile_overlay;
    let mut w = page(2);
    stroke(&mut w, (1, 14), END, 0, false);
    stroke(&mut w, (1, 15), (1, 14), 0, false);
    // A single shift rounds differently at 30.0 and 30.1.
    let mut original = w.data;
    let x = original
        .windows(4)
        .rposition(|w| w == 30f32.to_le_bytes())
        .unwrap();
    original[x..x + 4].copy_from_slice(&30.1f32.to_le_bytes());
    let overlay = br#"{"shapes":[{"shapeId":"a","kind":"text","props":{"text":"abc"},"state":"live",
        "x":1,"y":2,"rotation":0,"coordinateSpace":"page","renderRevision":"old","version":{"ts":1,"actor":"a"},
        "rendered":[{"partKey":"a","contentHash":"old","items":[
        {"authorUuid":"01010101-0101-0101-0101-010101010101","clock":14},
        {"authorUuid":"01010101-0101-0101-0101-010101010101","clock":15}]}]}]}"#;
    let table = authors(&original).unwrap();
    let old = read(&original);
    let Value::Line((data, _), ..) = old.items[&(1, 14)].value else {
        unreachable!()
    };
    for case in [
        "uniform",
        "partial",
        "mixed",
        "style",
        "deformed",
        "ambiguous",
        "missing erase",
    ] {
        let mut next = old.clone();
        let mut pens = vec![data.to_vec(); 3];
        for (i, pen) in pens.iter_mut().enumerate() {
            let from = (1, 14 + (i % 2) as u64);
            if i == 2 && case != "ambiguous" || i == 1 && case == "partial" {
                continue;
            }
            if i == 1 && case == "style" {
                pen[7] = 1;
            }
            let x = match (i, case) {
                (1, "deformed") => 256.11f32,
                (1, _) => 30.1f32 + 226.,
                _ => 256.,
            };
            pen[30..34].copy_from_slice(&x.to_le_bytes());
            let id = (2, 16 + i as u64);
            let mut item = old.items[&from];
            if case != "missing erase" {
                next.items.insert(from, item.erase(item.header));
            }
            if i == 1 && case == "mixed" {
                continue;
            }
            item.links.id = id;
            item.links.left = if i == 0 { (1, 15) } else { (2, id.1 - 1) };
            item.value = Value::Line((pen, None), id, Some(from));
            next.items.insert(id, item);
            next.order.push(Record::Item(id));
        }
        let bytes = next.write(&table, &table, 0).unwrap();
        let result = reconcile_overlay(&original, &bytes, overlay).unwrap();
        let shape: serde_json::Value = serde_json::from_slice(&result).unwrap();
        #[cfg(unix)]
        if case == "partial" {
            let mut erased = old.clone();
            let last = erased.items[&(1, 15)];
            erased.items.insert((1, 15), last.erase(last.header));
            let erase = erased.write(&table, &table, 0).unwrap();
            moved_prefix_and_erased_suffix(&original, overlay, &bytes, &erase).unwrap();
        }
        if case == "uniform" {
            let s = &shape["shapes"][0];
            assert_eq!(s["x"], 145.);
            assert_eq!(s["y"], 2.);
            assert_eq!(s["props"]["text"], "abc");
            assert_eq!(s["rendered"][0]["items"][0]["clock"], 16);
            assert_eq!(
                s["rendered"][0]["items"][1]["authorUuid"],
                "02020202-0202-0202-0202-020202020202"
            );
            assert_eq!(s["renderRevision"], "");
            assert_eq!(reconcile_overlay(&bytes, &bytes, &result).unwrap(), result);
            // Xochitl retains the first moveId even if Weft synced in between.
            let mut moved = [data.to_vec(), data.to_vec()];
            let mut erased = next.clone();
            for (clock, pen) in [16, 17].into_iter().zip(&mut moved) {
                let x = if clock == 16 { 482f32 } else { 482.1f32 };
                pen[30..34].copy_from_slice(&x.to_le_bytes());
                let mut item = next.items[&(2, clock)];
                erased.items.insert((2, clock), item.erase(item.header));
                next.items.insert((2, clock), item.erase(item.header));
                let id = (2, clock + 2);
                item.links.id = id;
                item.links.left = (2, id.1 - 1);
                item.value = Value::Line((pen, None), id, Some((1, clock - 2)));
                next.items.insert(id, item);
                next.order.push(Record::Item(id));
            }
            let twice = next.write(&table, &table, 0).unwrap();
            assert_eq!(
                reconcile_overlay(&bytes, &twice, &result),
                reconcile_overlay(&original, &twice, overlay)
            );
            // Two captures of the same translation can round the browser
            // coordinate differently from a single capture.
            let mut initial: serde_json::Value = serde_json::from_slice(overlay).unwrap();
            initial["shapes"][0]["x"] = 0.04.into();
            let initial = serde_json::to_vec(&initial).unwrap();
            let first = reconcile_overlay(&original, &bytes, &initial).unwrap();
            let steps = reconcile_overlay(&bytes, &twice, &first).unwrap();
            let once = reconcile_overlay(&original, &twice, &initial).unwrap();
            assert_ne!(steps, once);
            let compatible = |other: &[u8]| {
                crate::overlay::merge_overlay(
                    Some(&original),
                    &twice,
                    &twice,
                    &twice,
                    [Some(&initial), Some(other), Some(&once)],
                )
                .is_some()
            };
            assert!(compatible(&steps));
            for (field, edit) in [
                ("x", 288.041.into()),
                ("rotation", 1e-10.into()),
                ("poseVersion", serde_json::json!({"ts":2,"actor":"other"})),
                ("props", serde_json::json!({"text":"other"})),
            ] {
                let mut edited: serde_json::Value = serde_json::from_slice(&steps).unwrap();
                edited["shapes"][0][field] = edit;
                assert!(
                    !compatible(&serde_json::to_vec(&edited).unwrap()),
                    "{field}"
                );
            }
            let erased = erased.write(&table, &table, 0).unwrap();
            for observed in [false, true] {
                for (a, b) in [(&twice, &erased), (&erased, &twice)] {
                    let merged = merge(&bytes, a, b, observed, &[]).unwrap();
                    assert!(live_lines(&merged).unwrap().is_empty());
                }
            }
            let mut linked: serde_json::Value = serde_json::from_slice(overlay).unwrap();
            let mut arrow = linked["shapes"][0].clone();
            arrow["shapeId"] = "b".into();
            arrow["kind"] = "arrow".into();
            arrow["props"] = serde_json::json!({"weftArrowLinks":[{"toId":"a"}]});
            arrow["rendered"] = serde_json::json!([]);
            linked["shapes"].as_array_mut().unwrap().push(arrow);
            let bound = reconcile_overlay(&original, &bytes, &serde_json::to_vec(&linked).unwrap())
                .unwrap();
            let bound: serde_json::Value = serde_json::from_slice(&bound).unwrap();
            assert_eq!(bound["shapes"].as_array().unwrap().len(), 1);
            assert_eq!(bound["shapes"][0]["shapeId"], "b");
        } else if matches!(case, "partial" | "deformed" | "mixed") {
            let s = &shape["shapes"][0];
            assert_eq!(s["state"], "detached", "{case}");
            assert_eq!(s["x"], 1);
            assert_eq!(s["props"]["text"], "abc");
            assert_eq!(s["renderRevision"], "");
            let part = &s["rendered"][0];
            assert_eq!(part["contentHash"], "");
            let items = part["items"].as_array().unwrap();
            assert_eq!(items[0]["clock"], 16);
            assert_eq!(
                items[0]["authorUuid"],
                "02020202-0202-0202-0202-020202020202"
            );
            match case {
                "partial" => assert_eq!(items[1]["clock"], 15),
                "deformed" => assert_eq!(items[1]["clock"], 17),
                _ => assert_eq!(items.len(), 1),
            }
            assert_eq!(reconcile_overlay(&bytes, &bytes, &result).unwrap(), result);
            // Another move still names the first line, even after a sync.
            let mut item = next.items[&(2, 16)];
            next.items.insert((2, 16), item.erase(item.header));
            let mut pen = data.to_vec();
            pen[30..34].copy_from_slice(&482f32.to_le_bytes());
            let id = (2, 18);
            item.links.id = id;
            item.links.left = if case == "deformed" { (2, 17) } else { (2, 16) };
            item.value = Value::Line((&pen, None), id, Some((1, 14)));
            next.items.insert(id, item);
            next.order.push(Record::Item(id));
            let twice = next.write(&table, &table, 0).unwrap();
            let changed = reconcile_overlay(&bytes, &twice, &result).unwrap();
            assert_eq!(
                changed,
                reconcile_overlay(&original, &twice, overlay).unwrap()
            );
            let changed: serde_json::Value = serde_json::from_slice(&changed).unwrap();
            assert_eq!(changed["shapes"][0]["rendered"][0]["items"][0]["clock"], 18);
        } else if case != "missing erase" {
            assert_eq!(shape["shapes"].as_array().unwrap().len(), 0, "{case}");
        } else {
            assert_eq!(result, overlay);
        }
    }
}

#[cfg(unix)]
fn moved_prefix_and_erased_suffix(
    base: &[u8],
    overlay: &[u8],
    moved: &[u8],
    erased: &[u8],
) -> std::io::Result<()> {
    use crate::{Journal, Vault};
    use serde_json::{json, Value};
    let mut page: Value = serde_json::from_slice(overlay)?;
    let shape = &mut page["shapes"][0];
    let items = shape["rendered"][0]["items"].take();
    shape["props"] = json!({"richText":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"ab"}]}]}});
    shape["rendered"] = json!([
        {"partKey":"glyph:0","items":[items[0]],"contentHash":"a"},
        {"partKey":"glyph:1","items":[items[1]],"contentHash":"b"}
    ]);
    let id = "01234567-89ab-cdef-0123-456789abcdef";
    let key = format!("{id}/ink");
    let obj = format!("{id}/overlay");
    let live = "01".repeat(16);
    let writers = ["02".repeat(16), "03".repeat(16), "04".repeat(16)];
    let mut both = read(moved);
    let last = both.items[&(1, 15)];
    both.items.insert((1, 15), last.erase(last.header));
    let table = authors(moved).unwrap();
    let both = both.write(&table, &table, 0).unwrap();

    // M moves "a", E erases "b", B captures both together, O changes
    // presentation. A slash separates independent writers in delivery
    // order. Consecutive letters are local saves on the same writer.
    let mut results = std::collections::HashMap::new();
    for order in [
        "B", "ME", "EM", "M/E", "E/M", "B/O", "O/B", "BO", "OB", "M/E/O", "M/EO", "ME/O", "MEO",
        "M/O/E", "M/OE", "MO/E", "MOE", "O/M/E", "O/ME", "OM/E", "OME", "E/M/O", "E/MO", "EM/O",
        "EMO", "E/O/M", "E/OM", "EO/M", "EOM", "O/E/M", "O/EM", "OE/M", "OEM",
    ] {
        let dir = tempfile::tempdir()?;
        let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
        log.capture(
            &live,
            [
                Ok((key.clone(), base.to_vec())),
                Ok((obj.clone(), serde_json::to_vec(&page)?)),
            ],
            || Ok(()),
        )?;
        let mut tips = Vec::new();
        let mut attached = false;
        for (writer, group) in writers.iter().zip(order.split('/')) {
            log.fork_writer(writer, None)?;
            let (mut translated, mut trimmed) = (false, false);
            for change in group.chars() {
                if change == 'O' {
                    let tip = log.history().head(writer).unwrap();
                    let mut style: Value = serde_json::from_slice(&log.read(&tip, &obj)?.unwrap())?;
                    let shape = &mut style["shapes"][0];
                    shape["opacityVersion"] = json!({"ts":2,"actor":"c"});
                    shape["opacity"] = json!(0.5);
                    shape["browserIndexVersion"] = json!({"ts":3,"actor":"c"});
                    shape["browserIndex"] = json!("a2");
                    log.capture(
                        writer,
                        [Ok((obj.clone(), serde_json::to_vec(&style)?))],
                        || Ok(()),
                    )?;
                    continue;
                }
                // After a prior local erase, moving "a" translates the
                // entire surviving label. A partial move stays detached.
                attached |= trimmed && change == 'M';
                translated |= change == 'M' || change == 'B';
                trimmed |= change == 'E' || change == 'B';
                let ink = if translated && trimmed {
                    &both[..]
                } else if translated {
                    moved
                } else {
                    erased
                };
                log.capture(writer, [Ok((key.clone(), ink.to_vec()))], || Ok(()))?;
                if trimmed {
                    let tip = log.history().head(writer).unwrap();
                    let local: Value = serde_json::from_slice(&log.read(&tip, &obj)?.unwrap())?;
                    assert_eq!(
                        local["shapes"][0]["props"]["richText"]["content"][0]["content"][0]["text"],
                        "a",
                        "{order}"
                    );
                }
            }
            tips.push(log.history().head(writer).unwrap());
        }
        drop(log);
        let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
        for tip in tips {
            let (_, packet) = log
                .prepare_merge(&tip)
                .unwrap_or_else(|e| panic!("{order}: {e}"))
                .unwrap();
            log.append(&Vault::id(&packet), &packet)?;
        }
        let tip = log.history().head(&live).unwrap();
        let result = log.read(&tip, &obj)?.unwrap();
        let doc: Value = serde_json::from_slice(&result)?;
        let shape = &doc["shapes"][0];
        assert_eq!(
            shape["state"],
            if attached { "live" } else { "detached" },
            "{order}"
        );
        assert_eq!(
            shape["props"]["richText"]["content"][0]["content"][0]["text"],
            "a"
        );
        assert_eq!(shape["rendered"][0]["items"][0]["clock"], 16);
        assert_eq!(shape["rendered"].as_array().unwrap().len(), 1);
        let ink = log.read(&tip, &key)?.unwrap();
        assert_eq!(live_lines(&ink).unwrap().len(), 1);
        let styled = order.contains('O');
        if styled {
            assert_eq!(shape["opacity"], 0.5);
            assert_eq!(shape["opacityVersion"], json!({"ts":2,"actor":"c"}));
            assert_eq!(shape["browserIndex"], "a2");
            assert_eq!(shape["browserIndexVersion"], json!({"ts":3,"actor":"c"}));
        }
        assert_eq!(
            shape["x"].as_f64(),
            Some(if attached { 145. } else { 1. }),
            "{order}"
        );
        // A directly published overlay keeps the writer's JSON key order.
        let result = if attached {
            serde_json::to_vec(&doc)?
        } else {
            result
        };
        let previous = results
            .entry((styled, attached))
            .or_insert_with(|| result.clone());
        assert_eq!(&result, previous, "{order}");
    }
    Ok(())
}

#[test]
fn trailing_pen_attribute_survives_merge_and_changes_the_projection() {
    let mut base = page(0);
    let id = (1, 14);
    stroke(&mut base, id, END, 0, false);
    let table = authors(&base.data).unwrap();
    let mut scene = read(&base.data);
    let Value::Line((_, attribute), ..) = &mut scene.items.get_mut(&id).unwrap().value else {
        unreachable!()
    };
    *attribute = Some(123);
    let mut extended = scene.write(&table, &table, 0).unwrap();
    assert!(extended.ends_with(&[0x84, 1, 123, 0, 0, 0]));
    assert_ne!(
        live_lines(&base.data).unwrap(),
        live_lines(&extended).unwrap()
    );
    let mut other = page(2);
    stroke(&mut other, (2, 15), END, 1, false);
    let empty = page(0).data;
    for (a, b) in [(&extended, &other.data), (&other.data, &extended)] {
        let bytes = merge(&empty, a, b, true, &[]).unwrap();
        assert!(read(&bytes).items[&id].value == scene.items[&id].value);
    }
    let tag = extended.len() - 6;
    extended[tag] = 0x85;
    assert!(merge(&empty, &extended, &other.data, true, &[]).is_none());
}

#[test]
fn writer_and_observed_merges_keep_identical_bytes_and_projection_ids() {
    let mut base = page(0);
    let first = (1, 14);
    stroke(&mut base, first, END, 0, false);
    for erased in [false, true] {
        let mut draft = page(2);
        let mut head = page(3);
        stroke(&mut draft, first, END, 0, erased);
        stroke(&mut head, first, END, 0, false);
        for color in 0..=13 {
            let id = (2, 15 + color as u64);
            let left = if color == 0 { first } else { (2, id.1 - 1) };
            stroke(&mut draft, id, left, color, false);
            stroke(&mut head, id, left, color, false);
        }
        let merged = merge(&base.data, &draft.data, &head.data, false, &[]).unwrap();
        assert_eq!(
            merge(&base.data, &draft.data, &head.data, true, &[]).unwrap(),
            merged
        );
        let fast = observe_from(&base.data, &head.data, &draft.data);
        if erased {
            assert!(fast.is_none());
        } else {
            assert_eq!(fast.unwrap().finish().unwrap(), merged);
        }
        assert_eq!(
            merge(&base.data, &draft.data, &merged, true, &[]).unwrap(),
            merged
        );
        let lines = live_lines(&merged).unwrap();
        assert_eq!(lines.len(), if erased { 28 } else { 29 });
        for source in [&draft, &head] {
            for (id, value) in live_lines(&source.data).unwrap() {
                if id.1 != 14 {
                    assert_eq!(lines.get(&id), Some(&value));
                }
            }
        }
    }
}

#[test]
fn same_author_may_replay_but_cannot_reuse_a_clock() {
    let base = page(0).data;
    let mut draft = page(2);
    let mut conflict = page(2);
    stroke(&mut draft, (2, 14), END, 0, false);
    stroke(&mut conflict, (2, 14), END, 1, false);
    assert_eq!(
        merge(&base, &draft.data, &draft.data, false, &[]).unwrap(),
        draft.data
    );
    for observed in [true, false] {
        assert!(merge(&base, &draft.data, &conflict.data, observed, &[]).is_none());
    }
    assert!(observe_from(&base, &draft.data, &conflict.data).is_none());
    assert_eq!(
        observe_from(&base, &base, &draft.data)
            .unwrap()
            .finish()
            .unwrap(),
        draft.data
    );
    assert!(merge(&base, &draft.data, &conflict.data, false, &[]).is_none());
    for cut in 1..draft.data.len() {
        let bytes = &draft.data[..cut];
        if !super::super::framed(bytes) {
            assert!(merge(&base, bytes, &conflict.data, false, &[]).is_none());
        }
    }
}

#[cfg(unix)]
#[test]
fn only_an_erase_of_new_ink_identifies_the_installed_page() {
    let draw = |old, new| {
        let mut w = page(2);
        stroke(&mut w, (1, 14), END, 0, old);
        if let Some(erased) = new {
            stroke(&mut w, (2, 15), (1, 14), 1, erased);
        }
        w.data
    };
    let parent = draw(false, None);
    let target = draw(false, Some(false));
    let erased = draw(false, Some(true));
    assert!(erased_new(&parent, &target, &erased).is_some());
    assert!(erased_new(&parent, &target, &draw(true, Some(false))).is_none());
    assert!(erased_new(&parent, &target, &draw(true, Some(true))).is_none());
    assert!(erased_new(&parent, &target, &parent).is_none());
    let mut dup = page(2);
    stroke(&mut dup, (1, 14), END, 0, false);
    stroke(&mut dup, (2, 15), (1, 14), 1, false);
    stroke(&mut dup, (2, 15), (1, 14), 1, false);
    let suffix = &dup.data[target.len()..];
    assert!(erased_new(&parent, &dup.data, &[erased.as_slice(), suffix].concat()).is_none());
    assert!(erased_new(&parent, &target, &erased[..erased.len() - 1]).is_none());
}

#[test]
fn a_cloned_pen_needs_a_known_writer_and_unclaimed_clock() {
    let base = page(0).data;
    let mark = |color, deleted| {
        let mut p = page(0);
        stroke(&mut p, (1, 14), END, color, deleted);
        p.data
    };
    let a = mark(0, false);
    let b = mark(1, false);
    let plain = Origin::Replica {
        scope: [7; 32],
        raw: false,
        bare: true,
        previous: None,
    };
    for origin in [
        Origin::Writer,
        Origin::Mirror,
        Origin::Replica {
            scope: [7; 32],
            raw: false,
            bare: false,
            previous: None,
        },
    ] {
        assert!(super::merge(&base, &a, &b, origin, &[]).is_none());
    }
    let erase = mark(0, true);
    assert!(super::merge(&base, &erase, &b, plain, &[]).is_none());
    assert!(super::merge(&base, &a, &erase, plain, &[]).is_none());
    assert_eq!(super::merge(&base, &a, &a, plain, &[]).unwrap(), a);
    let both = super::merge(&base, &a, &b, plain, &[]).unwrap();
    assert_eq!(live_lines(&both).unwrap().len(), 2);
    assert_eq!(super::merge(&base, &a, &b, plain, &[]).unwrap(), both);
}

#[test]
fn an_unmatched_erase_cannot_hide_a_new_or_restored_line() {
    let base = page(0).data;
    let mut erased = page(0);
    let mut restored = page(0);
    stroke(&mut erased, (1, 14), END, 0, true);
    stroke(&mut restored, (1, 14), END, 1, false);
    for (draft, head) in [
        (&erased.data, &restored.data),
        (&restored.data, &erased.data),
    ] {
        assert!(observe_from(&base, head, draft).is_none());
        assert!(merge(&base, draft, head, true, &[]).is_none());
    }
    assert!(observe_from(&erased.data, &base, &restored.data).is_none());
    assert!(merge(&erased.data, &restored.data, &base, true, &[]).is_none());
    let historical = || {
        let mut pending = observe_from(&base, &base, &restored.data).unwrap();
        assert!(pending.check(&erased.data));
        pending
    };
    assert!(historical().finish().is_none());
    let mut confirmed = historical();
    assert!(confirmed.check(&restored.data));
    assert!(live_lines(&confirmed.finish().unwrap()).unwrap().is_empty());
    let mut later = page(2);
    stroke(&mut later, (1, 14), END, 0, true);
    stroke(&mut later, (2, 15), (1, 14), 2, false);
    assert!(observe_from(&erased.data, &restored.data, &later.data).is_none());
    let out = merge(&erased.data, &later.data, &restored.data, true, &[]).unwrap();
    assert_eq!(live_lines(&out).unwrap().len(), 2);
}

#[test]
fn a_restored_head_can_keep_an_independent_observed_stroke() {
    let mut live = page(2);
    stroke(&mut live, (2, 14), END, 0, true);
    stroke(&mut live, (2, 15), (2, 14), 1, false);
    let mut imported = page(3);
    stroke(&mut imported, (2, 14), END, 3, false);
    let mut history = page(2);
    stroke(&mut history, (2, 14), END, 0, false);
    let mut page = observe_from(&live.data, &live.data, &imported.data).unwrap();
    assert!(page.check(&history.data));
    let merged = page.finish().unwrap();
    let lines = live_lines(&merged).unwrap();
    assert_eq!(lines.len(), 2);
    assert!(lines.contains_key(&([3; 16], 14)));
    assert!(lines.contains_key(&([2; 16], 15)));
    assert_eq!(
        merge(&live.data, &imported.data, &live.data, true, &[]).unwrap(),
        merged
    );
}

#[test]
fn only_proven_undo_may_remove_an_omitted_stroke() {
    let mut base = page(0);
    let first = (1, 14);
    stroke(&mut base, first, END, 0, false);
    let draft = page(0).data;
    let mut live = page(2);
    stroke(&mut live, first, END, 0, false);
    stroke(&mut live, (2, 15), first, 1, false);
    assert_eq!(
        merge(&base.data, &draft, &live.data, true, &[]).unwrap(),
        live.data
    );
    let erased = merge(&base.data, &draft, &live.data, false, &[]).unwrap();
    assert_eq!(
        erased,
        merge(&base.data, &live.data, &draft, false, &[]).unwrap()
    );
    assert!(merge_recording(
        &base.data,
        &live.data,
        &draft,
        Origin::Writer,
        (&[], None),
        &mut Vec::new(),
        false
    )
    .is_none());
    assert_eq!(read(&erased).items[&first].links.deleted, 1);
    assert_eq!(live_lines(&erased).unwrap().len(), 1);
}

#[test]
fn the_root_cannot_be_attached_as_a_child() {
    let base = page(0).data;
    let mut draft = page(2);
    Item {
        header: [0, 1, 1, 4],
        parent: (0, 11),
        links: Links {
            id: (2, 14),
            left: END,
            right: END,
            deleted: 0,
        },
        value: Value::Group(ROOT),
    }
    .write(&mut draft);
    assert!(merge(&base, &draft.data, &base, true, &[]).is_none());
}

#[test]
fn layer_erase_detaches_old_ink_but_cannot_hide_a_fresh_projection() {
    let mut original = page(0);
    stroke(&mut original, (1, 14), END, 0, false);
    let mut erased = read(&original.data);
    let link = erased.items.get_mut(&(0, 13)).unwrap();
    *link = link.erase(link.header);
    let table = authors(&original.data).unwrap();
    let erased = erased.write(&table, &table, 0).unwrap();
    assert!(live_lines(&erased).unwrap().is_empty());
    let mut draft = page(2);
    stroke(&mut draft, (1, 14), END, 0, false);
    stroke(&mut draft, (2, 15), (1, 14), 3, false);
    for (a, b) in [(&draft.data, &erased), (&erased, &draft.data)] {
        let out = merge(&original.data, a, b, false, &[]).unwrap();
        assert_eq!(live_lines(&out).unwrap().len(), 2);
    }
}

fn typed(writer: u8, word: Option<&str>, heading: bool) -> Vec<u8> {
    typed_at(writer, word, heading, 14)
}

fn typed_at(writer: u8, word: Option<&str>, heading: bool, first: u64) -> Vec<u8> {
    let mut w = page(writer);
    w.frame(&[0, 1, 1, 7], |w| {
        w.key(0x1f, END);
        w.sub(0x2c, |w| {
            w.sub(0x1c, |w| {
                w.sub(0x1c, |w| {
                    w.var(1);
                    w.sub(12, |w| {
                        Links {
                            id: (2, first),
                            left: END,
                            right: END,
                            deleted: word.is_none().into(),
                        }
                        .write(w);
                        let Some(word) = word else { return };
                        w.sub(0x6c, |w| {
                            w.var(word.len() as u64);
                            w.data.push(1);
                            w.data.extend(word.as_bytes())
                        });
                    })
                })
            });
            w.sub(0x2c, |w| {
                w.sub(0x1c, |w| {
                    w.var(heading.into());
                    if heading {
                        w.key(0, (2, first));
                        w.key(0x1f, (2, first + 1));
                        w.sub(0x2c, |w| w.data.extend([17, 2]));
                    }
                })
            });
        });
        w.sub(0x3c, |w| w.data.extend([0; 16]));
        w.data.push(0x44);
        w.data.extend(710f32.to_le_bytes());
    });
    w.data
}

#[test]
fn projections_follow_parent_anchor_and_text_layout() {
    let lines = |word: &str, x: u8, clock: u64| {
        let bytes = typed(2, Some(word), false);
        let table = authors(&bytes).unwrap();
        let origin = [0x24, 0, 0, x, 0x40];
        let mut scene = read(&bytes);
        let fields = &mut scene.layers.get_mut(&(0, 11)).unwrap().fields;
        for (code, value) in [
            (0x7c, Field::Ref((0, LIMIT + 1))),
            (0x8c, Field::Raw(&[0x21, 2])),
            (0x9c, Field::Raw(&[0x24, 0, 0, 0, 0])),
            (0xac, Field::Raw(&origin)),
        ] {
            fields.insert(
                code,
                Register {
                    stamp: (1, clock),
                    value,
                },
            );
        }
        let mut w = Writer {
            data: scene.write(&table, &table, 0).unwrap(),
            ..Writer::default()
        };
        stroke(&mut w, (1, 21), END, 0, false);
        w.data
    };
    let bytes = lines("text", 0, 19);
    let before = live_lines(&bytes).unwrap();
    assert_eq!(before.len(), 1);
    assert_eq!(before, live_lines(&lines("text", 0, 20)).unwrap());
    assert_ne!(before, live_lines(&lines("text", 1, 20)).unwrap());
    assert_ne!(before, live_lines(&lines("text\nmore", 0, 20)).unwrap());
}

#[test]
fn heading_and_deleted_opener_conflict_in_both_directions() {
    let base = typed(2, Some("\n"), false);
    let heading = typed(2, Some("\n"), true);
    let erased = typed(2, None, false);
    for observed in [true, false] {
        assert!(merge(&base, &heading, &base, observed, &[]).is_some());
        assert!(merge(&base, &erased, &base, observed, &[]).is_some());
        assert!(merge(&base, &heading, &erased, observed, &[]).is_none());
        assert!(merge(&base, &erased, &heading, observed, &[]).is_none());
    }
}

#[test]
fn text_keeps_unicode_ids_and_rejects_reuse_inside_a_run() {
    let base = page(0).data;
    let a = typed(2, Some("A🖋B"), false);
    let b = typed(3, Some("other"), false);
    let merged = merge(&base, &a, &b, true, &[]).unwrap();
    let parsed = read(&merged);
    let text = parsed.text.unwrap();
    assert!(text
        .targets(HashSet::from([(3, 16), (2, 18)]), false)
        .is_some());
    assert!(text.targets(HashSet::from([(3, 17)]), false).is_none());
    assert_eq!(merge(&base, &a, &merged, true, &[]).unwrap(), merged);
    assert!(merge(&base, &a, &typed(2, Some("xxx"), false), true, &[]).is_none());
    let mut ink = page(2);
    stroke(&mut ink, (2, 15), END, 0, false);
    assert!(merge(&base, &a, &ink.data, true, &[]).is_none());
}

#[cfg(unix)]
fn photo_png() -> Vec<u8> {
    hex::decode("89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc0000003010100c9fe92ef0000000049454e44ae426082").unwrap()
}

fn photo() -> Vec<u8> {
    let mut w = page(2);
    // Registration and placement from a browser photo insert.
    w.data.extend(hex::decode(concat!(
        "610000000003030e1c5c000000010c56000000000000de00000040a0000000000000011c320000001f020e",
        "2c2a000000280164653030303030302d303030302d343030302d613030302d3030303030303030303030312e706e67",
        "2c0a0000001f020e2c020000001100",
        "9b0000000002020f1f000b2f020f3f00004f000054000000006c85000000071c180000001f020e2c10000000",
        "000000de00000040a0000000000000012f020f3c41000000100000000000009643000000000000000000004843",
        "000096430000803f0000000000004843000016440000803f0000803f0000000000001644000000000000803f",
        "4c1900000006000000000100000002000000020000000300000000000000"
    )).unwrap());
    w.data
}

#[test]
fn only_active_image_placements_require_a_bound_asset() {
    use crate::ink::images_bound;
    let assets = ["de000000-0000-4000-a000-000000000001.png".to_owned()];
    let bytes = photo();
    assert!(images_bound(&[], &[]));
    assert!(images_bound(b"reMarkable .lines file, version=5", &[]));
    assert!(images_bound(&page(0).data, &[]));
    assert!(images_bound(&bytes, &assets));
    assert!(!images_bound(&bytes, &[]));
    assert!(!images_bound(&bytes, &["unrelated.png".to_owned()]));
    assert!(!images_bound(&bytes[..bytes.len() - 1], &assets));
    let original = read(&bytes).items[&(2, 15)];
    let mut orphan = page(2);
    original.write(&mut orphan);
    assert!(!images_bound(&orphan.data, &assets));
    let mut erased = page(2);
    original.erase(original.header).write(&mut erased);
    assert!(images_bound(&erased.data, &[]));
}

#[test]
fn photo_move_requires_a_proven_predecessor_and_matching_asset() {
    let assets = ["de000000-0000-4000-a000-000000000001.png".to_owned()];
    let blank = page(0).data;
    let base = photo();
    assert!(merge(&blank, &base, &blank, true, &[]).is_none());
    let registered = merge(&blank, &base, &blank, true, &assets).unwrap();
    let mut live = Writer {
        data: registered.clone(),
        ..Writer::default()
    };
    stroke(&mut live, (1, 16), (2, 15), 0, false);
    let mut erased = read(&registered);
    let original = erased.items[&(2, 15)];
    let mut orphan = page(2);
    Item {
        links: Links {
            id: (2, 18),
            ..original.links
        },
        ..original
    }
    .write(&mut orphan);
    assert!(merge(&blank, &base, &orphan.data, true, &assets).is_none());
    erased
        .items
        .insert((2, 15), original.erase(original.header));
    let table = authors(&registered).unwrap();
    let erased = erased.write(&table, &table, 0).unwrap();
    // With no image in the base, only an exact witnessed insert and erase
    // may carry the inactive registration across a concurrent edit.
    let replay = |prior: &[u8], peer: &[u8], names: &[String]| {
        let mut photos = images::PhotoErases::default();
        let bytes = merge_recording(
            &blank,
            &erased,
            peer,
            Origin::Replica {
                scope: [1; 32],
                raw: false,
                bare: true,
                previous: None,
            },
            (names, Some(&mut photos)),
            &mut Vec::new(),
            false,
        )?;
        photos.check(prior, &assets)?;
        Some(bytes)
    };
    assert!(merge(&blank, &erased, &blank, false, &assets).is_none());
    assert!(replay(&registered, &blank, &assets).is_some());
    assert!(replay(&erased, &blank, &assets).is_none());
    assert!(replay(&blank, &blank, &assets).is_none());
    assert!(replay(&registered, &blank, &[]).is_none());
    assert!(replay(&registered, &orphan.data, &assets).is_none());
    let deleted = merge(&registered, &erased, &live.data, true, &[]).unwrap();
    assert_eq!(read(&deleted).items[&(2, 15)].links.deleted, 1);
    let place = |data: Vec<u8>, slot: u8, clock: u8, x: f32| {
        let mut out = Writer {
            data,
            ..Writer::default()
        };
        let start = out.data.len();
        original.write(&mut out);
        // Change the item ID, its left origin, timestamp and first vertex.
        let op = &mut out.data[start..];
        op[12..14].copy_from_slice(&[slot, clock]);
        op[15..17].copy_from_slice(&[2, clock - 1]);
        op[61..63].copy_from_slice(&[slot, clock]);
        op[69..73].copy_from_slice(&x.to_le_bytes());
        out.data
    };
    let copy = place(registered.clone(), 2, 16, 0.);
    // A second placement in the insert revision makes its erase ambiguous.
    assert!(replay(&copy, &blank, &assets).is_none());
    // Move the lower photo, or Undo an already published erase. Concurrent
    // ink stays on top and the next append still sees the correct frontier.
    for (prior, upper) in [(&copy, (2, 16)), (&live.data, (1, 16))] {
        let mut hidden = read(prior);
        hidden
            .items
            .insert((2, 15), original.erase(original.header));
        let hidden = hidden.write(&table, &table, 0).unwrap();
        let replace = |data: Vec<u8>, left, clock, right| {
            let bytes = place(data, 2, clock, 30.);
            let mut page = read(&bytes);
            let item = page.items.get_mut(&(2, clock.into())).unwrap();
            item.links.left = left;
            item.links.right = right;
            let n = page.order.len();
            page.order.swap(n - 1, n - 2);
            page.write(&table, &table, 0).unwrap()
        };
        let moved = replace(hidden.clone(), (2, 15), 17, upper);
        let mut retired = read(&moved);
        let first = retired.items[&(2, 17)];
        retired.items.insert((2, 17), first.erase(first.header));
        let twice = replace(
            retired.write(&table, &table, 0).unwrap(),
            (2, 17),
            18,
            upper,
        );
        for base in [prior, &hidden] {
            let mut peer = Writer {
                data: base.clone(),
                ..Writer::default()
            };
            stroke(&mut peer, (1, 19), upper, 0, false);
            for (edit, depth) in [(&moved, (2, 17)), (&twice, (2, 18))] {
                for (draft, head) in [(edit, &peer.data), (&peer.data, edit)] {
                    let merged = merge(base, draft, head, false, &assets).unwrap();
                    let page = read(&merged);
                    let visible: Vec<_> = page
                        .items
                        .values()
                        .filter(|item| item.parent == (0, 11) && item.links.deleted == 0)
                        .map(|item| item.links.id)
                        .collect();
                    assert_eq!(visible, [depth, upper, (1, 19)]);
                    assert_eq!(merge(base, draft, &merged, false, &assets).unwrap(), merged);
                }
            }
            let wrong = replace(hidden.clone(), (2, 15), 17, (1, 19));
            assert!(merge(base, &wrong, &peer.data, false, &assets).is_none());
            let mut split = read(&peer.data);
            let n = split.order.len();
            split.order.swap(n - 1, n - 2);
            let split = split.write(&table, &table, 0).unwrap();
            assert!(merge(base, &moved, &split, false, &assets).is_none());
            assert!(merge(base, &moved, &peer.data, false, &[]).is_none());
        }
    }
    // A browser Undo adds a fresh placement after an erase was published.
    // A sibling with the same asset and geometry is a separate placement.
    let restored = place(erased.clone(), 2, 16, 0.);
    let mut removed = read(&copy);
    removed
        .items
        .insert((2, 15), original.erase(original.header));
    let removed = removed.write(&table, &table, 0).unwrap();
    let shifted = place(removed.clone(), 2, 17, 30.);
    let both = place(removed.clone(), 2, 17, 0.);
    let twice = place(restored.clone(), 2, 17, 0.);
    // A writer can duplicate before the first sync, move and duplicate
    // together, or move both copies in a single selection.
    let mut cleared = read(&removed);
    let second = cleared.items[&(2, 16)];
    cleared.items.insert((2, 16), second.erase(second.header));
    let cleared = cleared.write(&table, &table, 0).unwrap();
    let shifted_pair = place(place(cleared.clone(), 2, 17, 40.), 2, 18, 60.);
    // A duplicate shares image bytes, but moving one placement must not
    // prevent another writer from editing the other.
    let mut without_second = read(&copy);
    without_second
        .items
        .insert((2, 16), second.erase(second.header));
    let without_second = without_second.write(&table, &table, 0).unwrap();
    let moved_second = place(without_second.clone(), 1, 17, 50.);
    let third = place(copy.clone(), 1, 17, 70.);
    for other in [&without_second, &moved_second, &third] {
        for (a, b) in [(&shifted, other), (other, &shifted)] {
            let merged = merge(&copy, a, b, false, &assets).unwrap();
            let result = read(&merged);
            assert!(matches!(result.items[&(2, 17)].value, Value::Image(_)));
            assert!(result.items[&(2, 16)] == read(other).items[&(2, 16)]);
            assert!(result.items.get(&(1, 17)) == read(other).items.get(&(1, 17)));
        }
    }
    for (prior, draft, count) in [
        (&blank, &copy, 2),
        (&registered, &twice, 2),
        (&copy, &shifted_pair, 2),
        (&registered, &copy, 2),
        (&erased, &restored, 1),
        (&copy, &removed, 1),
        (&copy, &shifted, 2),
        (&removed, &both, 2),
        (&erased, &twice, 2),
    ] {
        let mut peer = Writer {
            data: prior.clone(),
            ..Writer::default()
        };
        stroke(
            &mut peer,
            (1, 20),
            if prior == &blank { END } else { (2, 15) },
            0,
            false,
        );
        for (a, b) in [(draft, &peer.data), (&peer.data, draft)] {
            let merged = merge(prior, a, b, false, &assets).unwrap();
            assert_eq!(live_lines(&merged).unwrap().len(), 1);
            assert_eq!(
                read(&merged)
                    .items
                    .values()
                    .filter(|v| matches!(v.value, Value::Image(_)))
                    .count(),
                count
            );
            assert_eq!(merge(prior, a, &merged, false, &assets).unwrap(), merged);
        }
    }
    for (a, b) in [(&shifted_pair, &removed), (&removed, &shifted_pair)] {
        assert!(merge(&copy, a, b, false, &assets).is_none());
    }
    assert!(merge(&blank, &copy, &blank, true, &assets).is_none());
    assert!(merge(&blank, &copy, &blank, false, &[]).is_none());
    assert!(merge(&erased, &restored, &deleted, true, &assets).is_none());
    assert!(merge(&erased, &restored, &deleted, false, &[]).is_none());
    assert!(merge(&registered, &copy, &erased, false, &assets).is_none());
    let moved = |slot, x| place(erased.clone(), slot, 16, x);
    let first = moved(2, 20.);
    let mut peer = page(0);
    stroke(&mut peer, (1, 14), END, 0, false);
    let mut earlier = read(&first);
    let mid = earlier.items[&(2, 16)];
    earlier.items.insert((2, 16), mid.erase(mid.header));
    let last = place(earlier.write(&table, &table, 0).unwrap(), 2, 17, 40.);
    for (prior, photo, ink, clock) in [
        (&blank, &first, &peer.data, 16),
        (&registered, &last, &live.data, 17),
    ] {
        for (a, b) in [(photo, ink), (ink, photo)] {
            let merged = merge(prior, a, b, false, &assets).unwrap();
            assert_eq!(live_lines(&merged).unwrap().len(), 1);
            assert!(matches!(
                read(&merged).items[&(2, clock)].value,
                Value::Image(_)
            ));
            assert!(crate::ink::images_bound(&merged, &assets));
        }
    }
    // Xochitl also writes the original placement ID after the geometry.
    let moved_by_tablet = |mut page: Vec<u8>| {
        let start = page.len() - (first.len() - erased.len());
        page[start] += 3;
        page[start + 26] += 3;
        page.extend([0x5f, 2, 15]);
        page
    };
    let native = moved_by_tablet(first.clone());
    assert!(crate::ink::images_bound(&native, &assets));
    assert_eq!(read(&native).write(&table, &table, 0).unwrap(), native);
    assert!(merge(&registered, &native, &live.data, false, &assets).is_some());
    let native_again = moved_by_tablet(last.clone());
    assert!(merge(&native, &native_again, &native, false, &assets).is_some());
    assert!(merge(&registered, &first, &live.data, false, &[]).is_none());
    assert!(merge(&registered, &first, &live.data, true, &assets).is_none());
    assert!(merge(&registered, &moved(2, f32::NAN), &live.data, false, &assets).is_none());
    let out = merge(&registered, &first, &live.data, false, &assets).unwrap();
    assert_eq!(live_lines(&out).unwrap().len(), 1);
    assert_eq!(
        merge(&registered, &first, &out, false, &assets).unwrap(),
        out
    );
    for conflict in [&erased, &moved(2, 30.), &moved(1, 30.)] {
        assert!(merge(&registered, &first, conflict, false, &assets).is_none());
        assert!(merge(&registered, conflict, &first, false, &assets).is_none());
    }
}

#[cfg(all(unix, feature = "relay"))]
#[test]
fn a_stock_sibling_waits_for_its_image_and_merge_across_restart() -> std::io::Result<()> {
    use crate::{relay::Relay, Journal, SiblingCapture::*, Vault};
    let dir = tempfile::tempdir()?;
    let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
    let mut log = open()?;
    let (live, stock) = ("01".repeat(16), "02".repeat(16));
    let sibling = Relay::sibling_writer(&stock);
    let id = "01234567-89ab-cdef-0123-456789abcdef";
    let key = format!("{id}/ink");
    let content = format!(r#"{{"fileType":"notebook","pages":["{id}"]}}"#);
    let view = format!(r#"{{"fileType":"notebook","pages":["{id}"],"sizeInBytes":"10249"}}"#);
    let asset = format!("{id}/de000000-0000-4000-a000-000000000001.png");
    let png = photo_png();
    let confirm = |log: &mut Journal| {
        for id in log.ids().cloned().collect::<Vec<_>>() {
            if !log.history().is_confirmed(&id) {
                log.received_locally(&id)?;
            }
        }
        log.save_frontier()
    };
    let merge = |log: &mut Journal, writer: &str| {
        confirm(log)?;
        let tip = log.history().head(writer).unwrap();
        let (_, bytes) = log.prepare_merge(&tip)?.unwrap();
        log.append(&Vault::id(&bytes), &bytes)
    };
    let observe = |log: &mut Journal, body: Vec<u8>, image: &[u8]| {
        log.capture_siblings(
            &stock,
            ["content", key.as_str()].into_iter(),
            |_| true,
            |k| {
                Ok(if k == "content" {
                    view.as_bytes().to_vec()
                } else if k == key {
                    body.clone()
                } else {
                    assert_eq!(k, asset);
                    image.to_vec()
                })
            },
            || Ok(()),
        )
    };
    log.capture(
        &live,
        [
            Ok(("content".into(), content.into_bytes())),
            Ok((key.clone(), page(0).data)),
        ],
        || Ok(()),
    )?;
    log.fork_mirror(&stock, None)?;
    assert_eq!(observe(&mut log, photo(), &[])?, Pending);
    assert_eq!(log.ids().len(), 2);
    confirm(&mut log)?;
    assert_eq!(observe(&mut log, photo(), &[])?, Captured);
    let incoming = log.history().head(&sibling).unwrap();
    assert_eq!(observe(&mut log, photo(), &[])?, Captured);
    confirm(&mut log)?;
    drop(log);
    let mut log = open()?;
    assert_eq!(observe(&mut log, page(0).data, &[])?, Pending);
    assert_eq!(observe(&mut log, photo(), &[])?, Captured);
    log.capture(&stock, [Ok((asset.clone(), png.clone()))], || Ok(()))?;
    assert_eq!(observe(&mut log, photo(), &png)?, Pending);
    merge(&mut log, &stock)?;
    confirm(&mut log)?;
    assert!(observe(&mut log, photo(), b"changed").is_err());
    let mut edited = page(2);
    edited.data = photo();
    stroke(&mut edited, (2, 16), (2, 15), 0, false);
    assert_eq!(observe(&mut log, edited.data.clone(), &png)?, Pending);
    merge(&mut log, &sibling)?;
    assert_eq!(observe(&mut log, edited.data.clone(), &png)?, Pending);
    confirm(&mut log)?;
    assert_eq!(log.read(&incoming, &key)?, Some(photo()));
    assert_eq!(observe(&mut log, edited.data.clone(), &png)?, Captured);
    merge(&mut log, &sibling)?;
    confirm(&mut log)?;
    let tip = log.history().head(&live).unwrap();
    let rows = log.ids().len();
    assert_eq!(observe(&mut log, edited.data, &png)?, Merged(tip.clone()));
    assert_eq!(log.ids().len(), rows);
    assert_eq!(log.read(&tip, &asset)?, Some(png));
    assert_eq!(log.read(&tip, "content")?, Some(view.into_bytes()));
    let page = log.read(&tip, &key)?.unwrap();
    assert_eq!(crate::ink::images(&page).unwrap().len(), 1);
    assert_eq!(live_lines(&page).unwrap().len(), 1);
    Ok(())
}

#[cfg(all(unix, feature = "relay"))]
#[test]
fn a_restore_covers_the_middle_of_an_offline_writer_suffix() -> std::io::Result<()> {
    use crate::{Action, Journal, Vault};
    let dir = tempfile::tempdir()?;
    let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let (live, stock) = ("01".repeat(16), "02".repeat(16));
    let id = "01234567-89ab-cdef-0123-456789abcdef";
    let key = format!("{id}/ink");
    let save = |log: &mut Journal, writer: &str, ink: &Writer| {
        log.capture(writer, [Ok((key.clone(), ink.data.clone()))], || Ok(()))
    };
    let merge = |log: &mut Journal| {
        let source = log.history().head(&stock).unwrap();
        let (_, bytes) = log.prepare_merge(&source)?.unwrap();
        log.append(&Vault::id(&bytes), &bytes)
    };
    let mut base = page(2);
    stroke(&mut base, (2, 14), END, 0, false);
    save(&mut log, &live, &base)?;
    let first = log.history().head(&live).unwrap();
    log.fork_mirror(&stock, None)?;
    let mut early = page(2);
    stroke(&mut early, (2, 14), END, 0, false);
    stroke(&mut early, (2, 15), (2, 14), 1, false);
    save(&mut log, &stock, &early)?;
    stroke(&mut base, (2, 16), (2, 14), 2, false);
    save(&mut log, &stock, &base)?;
    merge(&mut log)?;
    let last = log.history().head(&live).unwrap();
    let incoming = log.history().head(&stock).unwrap();
    assert_eq!(
        log.history().replay(&last, &key).unwrap(),
        log.history().replay(&incoming, &key).unwrap()
    );
    let changes = log.history().page_restore(&last, &first, id).unwrap();
    let bytes = log
        .history()
        .prepare(live.clone(), last, Action::Restore, first, changes)
        .unwrap();
    log.append(&Vault::id(&bytes), &bytes)?;
    let d = log.delivery(&stock, false)?.unwrap();
    log.stage_delivery(&d)?;
    log.finish_delivery(&d, || Ok(()))?;
    stroke(&mut early, (2, 17), (2, 15), 3, false);
    save(&mut log, &stock, &early)?;
    merge(&mut log)?;
    let merged = log
        .read(&log.history().head(&live).unwrap(), &key)?
        .unwrap();
    let lines = live_lines(&merged).unwrap();
    assert_eq!(lines.len(), 2);
    assert!(lines.contains_key(&([2; 16], 14)));
    assert!(lines.contains_key(&([2; 16], 17)));
    Ok(())
}

#[cfg(unix)]
#[test]
fn first_pen_save_can_reanchor_delivered_ink_before_the_receipt() {
    let prior = typed(2, Some("Plan"), false);
    let mut page = Writer {
        data: prior.clone(),
        ..Writer::default()
    };
    let (from, to) = ((1, 36), (2, 37));
    stroke(&mut page, from, END, 0, false);
    let target = page.data;
    let table = authors(&target).unwrap();
    let mut next = read(&target);
    let mut pen = next.items[&from];
    next.items.insert(from, pen.erase(pen.header));
    let erased = next.write(&table, &table, 0).unwrap();
    pen.links.id = to;
    pen.links.left = from;
    let Value::Line(_, _, moved) = &mut pen.value else {
        unreachable!()
    };
    *moved = Some(from);
    next.items.insert(to, pen);
    next.order.push(Record::Item(to));
    let mut save = Writer {
        data: next.write(&table, &table, 0).unwrap(),
        ..Writer::default()
    };
    stroke(&mut save, (2, 38), to, 1, false);
    assert!(appended_to(Some(&prior), &target, &save.data).is_some());
    assert!(appended_to(Some(&prior), &target, &erased).is_none());
    for (a, b) in [(&save.data, &erased), (&erased, &save.data)] {
        let merged = merge(&target, a, b, true, &[]).unwrap();
        let scene = read(&merged);
        assert!(scene.items[&to].value == Value::Empty);
        assert!(matches!(scene.items[&(2, 38)].value, Value::Line(..)));
    }
}

#[cfg(unix)]
#[test]
fn pen_after_first_annotation_with_an_api_receipt() -> std::io::Result<()> {
    use crate::{Journal, Vault};
    let dir = tempfile::tempdir()?;
    let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let (main, writer) = ("01".repeat(16), "02".repeat(16));
    let key = "01234567-89ab-cdef-0123-456789abcdef/ink";
    log.capture(&main, [Ok(("api/text".into(), vec![1]))], || Ok(()))?;
    log.fork_writer(&writer, None)?;
    let mut first = page(2);
    stroke(&mut first, (1, 14), END, 0, false);
    log.capture(
        &main,
        [
            Ok((key.into(), first.data.clone())),
            Ok(("api/text".into(), vec![2])),
        ],
        || Ok(()),
    )?;
    let delivery = log.delivery(&writer, false)?.unwrap();
    let mut other = page(2);
    stroke(&mut other, (2, 15), END, 1, false);
    assert!(log.continued_ink(&delivery, key, &other.data).is_err());
    // A prior page makes a stale-editor extension distinguishable from
    // a pen made on the delivered version. Reused identities are ambiguous.
    let prior = page(0).data;
    assert!(extended_parent(&prior, &first.data, &other.data).is_some());
    assert!(extended_parent(&prior, &first.data, &first.data).is_none());
    stroke(&mut first, (2, 15), (1, 14), 1, false);
    assert!(log.continued_ink(&delivery, key, &first.data)?);
    Ok(())
}

#[cfg(unix)]
#[test]
fn stock_copy_before_or_after_offline_undo() -> std::io::Result<()> {
    use crate::{Journal, Vault};
    for ((additional, overlay, intervening), mixed) in [
        (true, false, false),
        (false, false, false),
        (true, true, false),
        (false, true, true),
        (true, false, true),
    ]
    .into_iter()
    .flat_map(|case| [false, true].map(|mixed| (case, mixed)))
    {
        let copy = || {
            if mixed {
                Writer {
                    data: typed_at(2, Some("x"), false, 114),
                    ..Default::default()
                }
            } else {
                page(2)
            }
        };
        for (observed, explicit, first) in [(false, false), (false, true), (true, false)]
            .into_iter()
            .flat_map(|(mirror, tombstone)| [false, true].map(|first| (mirror, tombstone, first)))
        {
            let dir = tempfile::tempdir()?;
            let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
            let (live, writer, stock) = ("01".repeat(16), "02".repeat(16), "03".repeat(16));
            let id = "01234567-89ab-cdef-0123-456789abcdef";
            let key = format!("{id}/ink");
            let save = |log: &mut Journal, writer: &str, ink: &Writer| {
                log.capture(writer, [Ok((key.clone(), ink.data.clone()))], || Ok(()))
            };
            let merge = |log: &mut Journal, branch: &str| {
                let source = log.history().head(branch).unwrap();
                let (_, bytes) = log.prepare_merge(&source)?.unwrap();
                log.append(&Vault::id(&bytes), &bytes)
            };
            let blank = copy();
            save(&mut log, &live, &blank)?;
            if overlay {
                log.capture(
                    &live,
                    [Ok((format!("{id}/overlay"), br#"{"shapes":[]}"#.to_vec()))],
                    || Ok(()),
                )?;
            }
            if observed {
                log.fork_mirror(&writer, None)?;
            } else {
                log.fork_writer(&writer, None)?;
            }
            let mut early = copy();
            stroke(&mut early, (2, 14), END, 0, false);
            save(&mut log, &writer, &early)?;
            let mut later = copy();
            if explicit {
                stroke(&mut later, (2, 14), END, 0, true);
            }
            save(&mut log, &writer, &later)?;
            if additional {
                let left = if explicit { (2, 14) } else { END };
                stroke(&mut later, (1, 16), left, 2, false);
                save(&mut log, &writer, &later)?;
            }
            if first {
                merge(&mut log, &writer)?;
            }
            log.fork_mirror(&stock, None)?;
            stroke(&mut early, (2, 15), (2, 14), 1, false);
            save(&mut log, &stock, &early)?;
            merge(&mut log, &stock)?;
            if intervening {
                let mut page = Writer {
                    data: log
                        .read(&log.history().head(&live).unwrap(), &key)?
                        .unwrap(),
                    ..Default::default()
                };
                stroke(&mut page, (1, 17), (2, 15), 3, false);
                save(&mut log, &live, &page)?;
            }
            if !first {
                merge(&mut log, &writer)?;
            }
            drop(log);
            let log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
            let head = log.history().head(&live).unwrap();
            let bytes = log.read(&head, &key)?.unwrap();
            if mixed {
                assert!(read(&bytes).text == read(&blank.data).text);
            }
            let lines = live_lines(&bytes).unwrap();
            assert_eq!(lines.contains_key(&([2; 16], 14)), observed);
            assert!(lines.contains_key(&([2; 16], 15)));
            assert_eq!(lines.contains_key(&([1; 16], 16)), additional);
            assert_eq!(lines.contains_key(&([1; 16], 17)), intervening);
        }
    }
    Ok(())
}

#[test]
fn stock_undo_needs_an_exact_pen_and_free_clock() {
    let mut stock = page(2);
    stroke(&mut stock, (2, 15), END, 1, false);
    let mut changed = page(2);
    stroke(&mut changed, (2, 15), END, 2, false);
    let mut other = page(3);
    stroke(&mut other, (2, 15), END, 1, false);
    let mut different_origin = page(2);
    stroke(&mut different_origin, (2, 14), END, 0, false);
    stroke(&mut different_origin, (2, 15), (2, 14), 1, false);
    let blank = page(2).data;
    // The second character occupies clock 15 even without a separate record.
    let text = typed(2, Some("ab"), false);
    for (prior, live) in [
        (&changed.data, &blank),
        (&other.data, &blank),
        (&different_origin.data, &blank),
        (&stock.data, &text),
    ] {
        assert!(merge_recording(
            prior,
            &stock.data,
            live,
            Origin::UndoWitness,
            (&[], None),
            &mut Vec::new(),
            false
        )
        .is_none());
    }
}

#[cfg(unix)]
#[test]
fn offline_photo_erase_with_concurrent_ink() -> std::io::Result<()> {
    use crate::{Journal, Vault};
    let id = "01234567-89ab-cdef-0123-456789abcdef";
    let key = format!("{id}/ink");
    let content = format!(r#"{{"fileType":"notebook","pages":["{id}"]}}"#);
    let asset = format!("{id}/de000000-0000-4000-a000-000000000001.png");
    let png = photo_png();
    let (live, writer, peer) = ("01".repeat(16), "02".repeat(16), "03".repeat(16));
    let merge = |log: &mut Journal, branch: &str| -> std::io::Result<()> {
        let (_, bytes) = log
            .prepare_merge(&log.history().head(branch).unwrap())?
            .unwrap();
        let id = Vault::id(&bytes);
        log.submission(&id, &bytes)?;
        log.append(&id, &bytes)
    };
    let overlay = format!("{id}/overlay");
    let deleted = br#"{"shapes":[],"tombstones":{"shape:a":{"ts":4,"actor":"b"}}}"#;
    let cases = [
        (false, true, false),
        (true, false, false),
        (true, true, false),
        (true, false, true),
        (true, true, true),
    ];
    for (with_overlay, (erased, peer_first, collision)) in [false, true]
        .into_iter()
        .flat_map(|with| cases.map(|case| (with, case)))
    {
        let dir = tempfile::tempdir()?;
        let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
        let mut log = open()?;
        log.capture(
            &live,
            [
                Ok(("content".into(), content.as_bytes().to_vec())),
                Ok((key.clone(), page(0).data)),
            ]
            .into_iter()
            .chain(with_overlay.then(|| Ok((overlay.clone(), deleted.to_vec())))),
            || Ok(()),
        )?;
        log.fork_writer(&writer, None)?;
        log.fork_writer(&peer, None)?;
        let new = photo();
        log.capture(
            &writer,
            [
                Ok((key.clone(), new.clone())),
                Ok((asset.clone(), png.clone())),
            ],
            || Ok(()),
        )?;
        let table = authors(&new).unwrap();
        let mut hidden = read(&new);
        let orig = hidden.items[&(2, 15)];
        if erased {
            hidden.items.insert((2, 15), orig.erase(orig.header));
            let bytes = hidden.write(&table, &table, 0).unwrap();
            log.capture(&writer, [Ok((key.clone(), bytes))], || Ok(()))?;
        }
        let mut local = Writer {
            data: hidden.write(&table, &table, 0).unwrap(),
            ..Default::default()
        };
        stroke(&mut local, (2, 16), (2, 15), 0, false);
        log.capture(&writer, [Ok((key.clone(), local.data))], || Ok(()))?;
        let mut other = page(0);
        if collision {
            // The peer has a live item with the same author and clock.
            other.data = new.clone();
        }
        stroke(
            &mut other,
            (1, 16),
            if collision { (2, 15) } else { END },
            5,
            false,
        );
        log.capture(
            &peer,
            [Ok((key.clone(), other.data))]
                .into_iter()
                .chain(collision.then(|| Ok((asset.clone(), png.clone())))),
            || Ok(()),
        )?;
        let order = if peer_first {
            [&peer, &writer]
        } else {
            [&writer, &peer]
        };
        merge(&mut log, order[0])?;
        drop(log);
        let mut log = open()?;
        if collision {
            let before = log.history().head(&live);
            assert!(merge(&mut log, order[1]).is_err());
            assert_eq!(log.history().head(&live), before);
            continue;
        }
        merge(&mut log, order[1])?;
        drop(log);
        let log = open()?;
        let head = log.history().head(&live).unwrap();
        let body = log.read(&head, &key)?.unwrap();
        let lines = live_lines(&body).unwrap();
        assert_eq!(lines.len(), 2);
        assert!(lines.contains_key(&([1; 16], 16)));
        assert!(lines.contains_key(&([2; 16], 16)));
        assert_eq!(crate::ink::images(&body).unwrap().is_empty(), erased);
        assert_eq!(read(&body).items[&(2, 15)].links.deleted, u32::from(erased));
        assert!(log.matches_entry(&head, &asset, &png));
        if with_overlay {
            assert!(log.matches_entry(&head, &overlay, deleted));
        }
    }
    Ok(())
}
