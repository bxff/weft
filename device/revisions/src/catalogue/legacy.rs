//! First pairing only. The caller archives stock, verifies every native
//! payload and installs metadata, then content, then retires the sidecar.
use super::*;

// Ignore only validated sync bookkeeping. A rename, pin, deletion, move
// or unrecognized metadata change is not a catalogue upgrade.
fn listing(mut meta: Value) -> Option<Value> {
    update(&meta, &meta)?;
    timestamp(&meta["createdTime"])?;
    timestamp(&meta["lastModified"])?;
    timestamp(&meta["lastOpened"])?;
    if !meta["pinned"].is_boolean() {
        return None;
    }
    let fields = meta.as_object_mut()?;
    for key in ["deleted", "modified", "metadatamodified", "new"] {
        if fields.remove(key).is_some_and(|v| v != false) {
            return None;
        }
    }
    if fields.remove("synced").is_some_and(|v| v != true)
        || fields.remove("source").is_some_and(|v| v != "")
    {
        return None;
    }
    for key in ["version", "lastOpened", "lastModified", "createdTime"] {
        fields.remove(key);
    }
    fields
        .keys()
        .all(|key| {
            matches!(
                key.as_str(),
                "type" | "visibleName" | "parent" | "pinned" | "lastOpenedPage"
            )
        })
        .then_some(meta)
}

fn settings(doc: Value) -> Option<Value> {
    let (mut normalized, _) = structure(doc, true)?;
    let root = normalized.as_object_mut()?;
    for key in ["formatVersion", "cPages", "pages", "lastOpenedPage"] {
        root.remove(key);
    }
    if root.remove("dummyDocument").is_some_and(|v| v != false)
        || root.remove("originalPageCount").is_some_and(|v| v != -1)
        || root.contains_key("redirectionPageMap")
        || root.remove("transform").is_some_and(|v| {
            v != json!({
                "m11":1,"m12":0,"m13":0,"m21":0,"m22":1,"m23":0,"m31":0,"m32":0,"m33":1
            })
        })
    {
        return None;
    }
    // Only fields known to survive conversion unchanged may remain.
    const SETTINGS: &[&str] = &[
        "fileType",
        "orientation",
        "pageCount",
        "coverPageNumber",
        "margins",
        "customZoomCenterX",
        "customZoomCenterY",
        "customZoomOrientation",
        "customZoomPageHeight",
        "customZoomPageWidth",
        "customZoomScale",
        "documentMetadata",
        "fontName",
        "lineHeight",
        "pageTags",
        "tags",
        "textAlignment",
        "textScale",
        "zoomMode",
    ];
    root.keys()
        .all(|k| SETTINGS.contains(&k.as_str()))
        .then_some(normalized)
}

/// Blank v1 template rows are redundant only after the same sheets in
/// the same order have explicit Blank v2 registers. Do not infer templates
/// from a missing file or equate a source document with a notebook.
pub fn legacy_blank_layout(
    editor: &[u8],
    stock: &[u8],
    editor_metadata: &[u8],
    stock_metadata: &[u8],
    pagedata: &[u8],
) -> bool {
    let matches = || -> Option<()> {
        let parse = |bytes: &[u8]| serde_json::from_slice::<Value>(bytes).ok();
        let live = parse(editor)?;
        let meta = parse(editor_metadata)?;
        let cp = &live["cPages"];
        let order = live_order(&live)?;
        let slot = usize::try_from(meta["lastOpenedPage"].as_u64()?).ok()?;
        if live["formatVersion"] != 2
            || live.get("pages").is_some()
            || live.get("lastOpenedPage").is_some()
            || cp["original"]["value"] != -1
            || cp["lastOpened"]["value"] != *order.get(slot)?
            || cp["pages"].as_array()?.iter().any(|p| {
                p.get("redir").is_some()
                    || p["template"]["value"] != "Blank"
                    || deleted(p) != Some(false)
            })
            || pagedata != b"Blank\n".repeat(order.len())
        {
            return None;
        }
        let mut old = parse(stock)?;
        let prior = parse(stock_metadata)?;
        // The worker can run between converting the catalogue and removing
        // the obsolete sidecar. Keep an intervening reading change intact.
        // Ordinary enrollment must be able to accept both native files.
        if old["formatVersion"] == 2 {
            same_document(&meta, &prior)?;
            let prior_slot = usize::try_from(prior["lastOpenedPage"].as_u64()?).ok()?;
            if old["cPages"]["lastOpened"]["value"] != *order.get(prior_slot)?
                || !same_catalogue(editor, stock)
            {
                return None;
            }
            listing(meta)?;
            listing(prior)?;
            settings(live)?;
            return Some(());
        }
        // After a listing upgrade stock can save its reading time again
        // before the catalogue upgrade. Preserve independently usable
        // metadata and require strict precedence for any replacement.
        let (version, modified) = stamps(&meta)?;
        let (before, time) = stamps(&prior)?;
        if before > version || time > modified {
            return None;
        }
        if same_document(&meta, &prior).is_none() {
            let created = timestamp(&prior["createdTime"])?;
            if time == modified
                || timestamp(&prior["lastOpened"])? > timestamp(&meta["lastOpened"])?
                || created != 0 && created != timestamp(&meta["createdTime"])?
            {
                return None;
            }
        }
        if listing(meta)? != listing(prior)? {
            return None;
        }
        let current = settings(live)?;
        if old["formatVersion"] != 1
            || old["lastOpenedPage"] != slot
            || document_kind(&old)? != "notebook"
            || document_order(&old)? != order
        {
            return None;
        }
        // These firmware defaults differ even with identical blank pages.
        // On a single sheet the cover and the current page are the same.
        if old["dummyDocument"] == false && old["margins"] == 180 && current["margins"] == 125 {
            old["margins"] = 125.into();
        }
        if order.len() == 1 && old["coverPageNumber"] == -1 && current["coverPageNumber"] == 0 {
            old["coverPageNumber"] = 0.into();
        }
        (settings(old)? == current).then_some(())
    };
    matches().is_some()
}

#[test]
fn legacy_upgrade_only_retires_a_proven_blank_sidecar() {
    let id = "10000000-1111-4222-8333-444444444444";
    let live = json!({
        "fileType":"notebook","formatVersion":2,"orientation":"portrait","margins":125,
        "coverPageNumber":0,"pageCount":1,"extraMetadata":{"LastPen":"Pencil"},
        "cPages":{"original":{"timestamp":"0:0","value":-1},"uuids":[],
            "lastOpened":{"timestamp":"0:3","value":id},"pages":[{
                "id":id,"idx":{"timestamp":"0:1","value":"aa"},
                "template":{"timestamp":"0:2","value":"Blank"}
            }]}
    });
    let old = json!({
        "fileType":"notebook","formatVersion":1,"orientation":"portrait","margins":180,
        "coverPageNumber":-1,"pageCount":1,"extraMetadata":{},"dummyDocument":false,
        "lastOpenedPage":0,"originalPageCount":-1,"pages":[id],
        "transform":{"m11":1,"m12":0,"m13":0,"m21":0,"m22":1,"m23":0,"m31":0,"m32":0,"m33":1}
    });
    let current = json!({"type":"DocumentType","parent":"","pinned":false,"visibleName":"Book",
        "version":2,"createdTime":"3","lastModified":"4","lastOpened":"5","lastOpenedPage":0,
        "new":false,"source":""});
    let prior = json!({"type":"DocumentType","parent":"","pinned":false,"visibleName":"Book",
        "version":0,"createdTime":"0","lastModified":"1","lastOpened":"2","lastOpenedPage":0,
        "deleted":false,"metadatamodified":false,"modified":false,"synced":true});
    let check = |a: &Value, b: &Value, m: &Value, data: &[u8]| {
        legacy_blank_layout(
            a.to_string().as_bytes(),
            b.to_string().as_bytes(),
            current.to_string().as_bytes(),
            m.to_string().as_bytes(),
            data,
        )
    };
    let blank = b"Blank\n";
    assert!(check(&live, &old, &prior, blank));
    assert!(check(&live, &old, &current, blank));
    assert!(check(&live, &live, &current, blank));
    assert!(!check(&live, &live, &prior, blank));
    let mut reopened = current.clone();
    reopened["lastOpened"] = "6".into();
    assert!(check(&live, &old, &reopened, blank));
    assert!(check(&live, &live, &reopened, blank));
    reopened["visibleName"] = "Renamed".into();
    assert!(!check(&live, &live, &reopened, blank));
    for data in [b"Grid\n".as_slice(), b"Blank\nBlank\n", b"", b"\n"] {
        assert!(!check(&live, &old, &prior, data));
    }
    for (name, value) in [
        ("deleted", json!(true)),
        ("pinned", json!(true)),
        ("lastModified", json!("4")),
        ("lastOpened", json!("6")),
        ("visibleName", json!("Moved")),
        ("parent", json!(id)),
        ("modified", json!(true)),
        ("version", json!(3)),
        ("unknown", json!(false)),
        ("createdTime", json!("1")),
    ] {
        let mut listing = prior.clone();
        listing[name] = value;
        assert!(!check(&live, &old, &listing, blank), "{name}");
    }
    for (name, value) in [
        ("dummyDocument", json!(true)),
        ("redirectionPageMap", json!([0])),
        ("pages", json!(["20000000-1111-4222-8333-444444444444"])),
        ("transform", json!({})),
        ("fileType", json!("pdf")),
        ("tags", json!(["old"])),
        ("margins", json!(145)),
        ("orientation", json!("landscape")),
    ] {
        let mut other = old.clone();
        other[name] = value;
        assert!(!check(&live, &other, &prior, blank), "{name}");
    }
    for name in ["template", "redir", "deleted"] {
        let mut other = live.clone();
        other["cPages"]["pages"][0][name] = json!({"timestamp":"0:4",
            "value":match name {"template"=>json!("Grid"),"redir"=>json!(0),_=>json!(1)}});
        assert!(!check(&other, &old, &prior, blank), "{name}");
        assert!(!check(&other, &other, &current, blank), "{name}");
    }
    let second = "20000000-1111-4222-8333-444444444444";
    let mut current_pages = live.clone();
    current_pages["pageCount"] = 2.into();
    current_pages["cPages"]["pages"].as_array_mut().unwrap().push(json!({
        "id":second,"idx":{"timestamp":"0:4","value":"bb"},"template":{"timestamp":"0:5","value":"Blank"}
    }));
    let mut stock = old.clone();
    stock["pageCount"] = 2.into();
    stock["coverPageNumber"] = 0.into();
    stock["margins"] = 125.into();
    stock["pages"] = json!([id, second]);
    let mut earlier = prior.clone();
    earlier["version"] = 1.into();
    earlier["createdTime"] = "3".into();
    let both = b"Blank\nBlank\n";
    assert!(check(&current_pages, &stock, &earlier, both));
    let mut turned = current_pages.clone();
    turned["cPages"]["lastOpened"] = json!({"timestamp":"0:6","value":second});
    let mut latest = current.clone();
    latest["lastOpened"] = "6".into();
    assert!(!check(&current_pages, &turned, &latest, both));
    latest["lastOpenedPage"] = 1.into();
    assert!(check(&current_pages, &turned, &latest, both));
    assert!(!check(&current_pages, &stock, &earlier, blank));
    stock["pages"] = json!([second, id]);
    assert!(!check(&current_pages, &stock, &earlier, both));
}
