//! A save after rename need not be a byte suffix of the incoming page.
use super::*;
use crate::ink::{native_apply, native_changes};

fn erased(w: &mut Writer, id: u64, n: u32, kind: u8) {
    Item {
        header: [0, 0, 2, kind],
        parent: (0, 11),
        links: Links {
            id: (1, id),
            left: (1, id - 1),
            right: END,
            deleted: n,
        },
        value: Value::Empty,
    }
    .write(w);
}

fn base() -> Writer {
    let mut w = page(0);
    stroke(&mut w, (1, 14), END, 0, false);
    erased(&mut w, 15, 2, 15);
    stroke(&mut w, (1, 18), (1, 14), 0, false);
    w
}

fn reopened(w: &mut Writer) {
    let mut rest = w.data.strip_prefix(HEADER).unwrap();
    while !rest.is_empty() {
        let offset = w.data.len() - rest.len();
        if crate::codec::read_frame(&mut rest).unwrap().header[3] == 10 {
            w.data[offset + 9] += 1;
            return;
        }
    }
    unreachable!();
}

#[test]
fn rewritten_pen_save_keeps_old_erasures_and_never_guesses_at_live_ink() {
    let mut w = base();
    erased(&mut w, 19, 1, 5);
    let prior = w.data.clone();
    // An incoming pen and two subsequent tablet strokes. The tablet
    // no longer writes one old blank that the signed history retains.
    stroke(&mut w, (1, 20), (1, 18), 0, false);
    let target = native_apply(None, &[native_changes(None, &w.data).unwrap()]).unwrap();
    let recover = |observed: &[u8]| target.rewritten_pens(&prior, observed, None, None);
    stroke(&mut w, (1, 21), (1, 20), 0, false);
    stroke(&mut w, (1, 22), (1, 21), 0, false);
    let expected = native_apply(
        Some(&target),
        &[native_changes(Some(target.page()), &w.data).unwrap()],
    )
    .unwrap();
    let mut actual = base();
    reopened(&mut actual);
    for t in 20..=22 {
        stroke(
            &mut actual,
            (1, t),
            (1, if t == 20 { 18 } else { t - 1 }),
            0,
            false,
        );
    }
    let received = recover(&actual.data).expect("equivalent rewrite");
    assert!(received == expected);
    assert!(read(received.page()).items.contains_key(&(1, 19)));
    for changed in [14, 18, 20] {
        let mut missing = page(0);
        for id in [14, 18, 20, 21, 22] {
            if id != changed {
                stroke(
                    &mut missing,
                    (1, id),
                    match id {
                        14 => END,
                        18 => (1, 14),
                        20 => (1, 18),
                        _ => (1, id - 1),
                    },
                    0,
                    false,
                );
            }
            if id == 14 {
                erased(&mut missing, 15, 2, 15);
            }
        }
        assert!(
            recover(&missing.data).is_none(),
            "dropped live stroke {changed}"
        );
    }
    let mut stale = base();
    stroke(&mut stale, (1, 17), (1, 14), 0, false);
    erased(&mut stale, 19, 1, 5);
    stroke(&mut stale, (1, 20), (1, 18), 0, false);
    assert!(
        recover(&stale.data).is_none(),
        "allocated inside an old gap"
    );
}

#[test]
fn a_rewritten_erase_needs_its_original_identity_and_every_asset_range() {
    let mut w = base();
    erased(&mut w, 19, 3, 5);
    let prior = w.data.clone();
    let target = native_apply(None, &[native_changes(None, &prior).unwrap()]).unwrap();
    let recover = |kind, n, color| {
        let mut observed = page(0);
        stroke(&mut observed, (1, 14), END, color, false);
        erased(&mut observed, 15, n, kind);
        stroke(&mut observed, (1, 18), (1, 14), 0, true);
        erased(&mut observed, 19, 2, 8);
        erased(&mut observed, 21, 1, 5);
        erased(&mut observed, 22, 2, 5);
        stroke(&mut observed, (1, 24), (1, 23), 0, false);
        reopened(&mut observed);
        target.rewritten_pens(&prior, &observed.data, None, None)
    };
    let result = recover(15, 2, 0).expect("explicit erase and recut ranges");
    let pens = live_lines(result.page()).unwrap();
    assert!(pens.contains_key(&([1; 16], 14)) && pens.contains_key(&([1; 16], 24)));
    assert_eq!(pens.len(), 2);
    assert!(recover(15, 1, 0).is_none(), "truncated image retirement");
    assert!(recover(5, 2, 0).is_none(), "replaced image range with ink");
    assert!(
        recover(15, 2, 1).is_none(),
        "changed color of an existing pen"
    );
}

#[test]
fn later_stock_open_keeps_an_incoming_label_bound_through_a_pen_save() -> std::io::Result<()> {
    use crate::{log::Batch, Journal, Provenance, Vault};
    let dir = tempfile::tempdir()?;
    let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
    let writer = "02".repeat(16);
    let scope = "01".repeat(16);
    let id = "00000000-1111-2222-3333-444444444445";
    let key = format!("{id}/ink");
    let overlay = format!("{id}/overlay");
    let content = |size: u64, paper: &str| {
        serde_json::to_vec(&serde_json::json!({
            "fileType":"notebook","pages":[id],"sizeInBytes":size.to_string(),"paper":paper,
        }))
        .unwrap()
    };
    let label=br#"{"shapes":[{"shapeId":"a","kind":"text","props":{"text":"one"},"state":"live",
        "x":1,"y":2,"rotation":0,"coordinateSpace":"page","renderRevision":"old","version":{"ts":1,"actor":"a"},
        "rendered":[{"partKey":"a","contentHash":"old","items":[
        {"authorUuid":"01010101-0101-0101-0101-010101010101","clock":19}]}]}]}"#;
    let mut w = base();
    let mut j = open()?;
    j.capture(
        &scope,
        [
            Ok((key.clone(), w.data.clone())),
            Ok(("content".into(), content(1, "A"))),
        ],
        || Ok(()),
    )?;
    j.confirm(&j.inventory())?;
    j.attach(&writer, Provenance::Editor, Some(&j.head(&scope).unwrap()))?;
    stroke(&mut w, (1, 19), (1, 18), 0, false);
    j.capture(
        &scope,
        [
            Ok((key.clone(), w.data.clone())),
            Ok((overlay.clone(), label.to_vec())),
        ],
        || Ok(()),
    )?;
    j.confirm(&j.inventory())?;
    let d = j.delivery(&writer, false)?.unwrap();
    assert!(d.keys.contains(&overlay));
    j.stage_delivery(&d)?;
    let mut missing = base();
    reopened(&mut missing);
    stroke(&mut missing, (1, 20), (1, 18), 0, false);
    assert!(j.original_ink(&d, &key, &missing.data).is_err());
    let saved = j.read(&d.source, &overlay)?.unwrap();
    reopened(&mut w);
    stroke(&mut w, (1, 20), (1, 19), 0, false);
    let stale = j.original_ink(&d, &key, &w.data)?;
    let stock = |j: &mut Journal, size, style: &str| -> std::io::Result<()> {
        let mut batch = Batch::default();
        batch
            .put(
                "content".into(),
                j.read("", "content")?,
                Some(content(size, style)),
            )
            .map_err(std::io::Error::other)?;
        j.publish("stock", batch)?;
        j.confirm(&j.inventory())
    };
    stock(&mut j, 2, "A")?;
    assert!(j
        .finish_install(&d, Some(stale), || panic!("stale proof"))
        .is_err());
    let accepted = j.original_ink(&d, &key, &w.data)?;
    drop(j);
    // A paper change followed by an undo cannot masquerade as a view change.
    let mut other = open()?;
    stock(&mut other, 3, "B")?;
    stock(&mut other, 4, "A")?;
    assert!(other.original_ink(&d, &key, &w.data).is_err());
    assert!(other
        .finish_install(&d, Some(accepted), || panic!("switched paper"))
        .is_err());
    assert_eq!(other.read("", &overlay)?, Some(saved));
    Ok(())
}
