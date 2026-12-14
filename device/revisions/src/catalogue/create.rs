//! Build native .metadata and .content together for a new document.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;

#[derive(Deserialize, Serialize, Clone)]
pub struct PageEntry {
    pub id: String,
    #[serde(rename = "lastModified", skip_serializing_if = "Option::is_none")]
    pub last_modified: Option<u64>,
    /// reMarkable template name (e.g. "P Lines small"), if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub template: Option<String>,
    /// For pdf/epub docs: index into the underlying file's pages.
    #[serde(rename = "fileIndex", skip_serializing_if = "Option::is_none")]
    pub file_index: Option<u64>,
    /// Native cPages position key, forwarded so replicas do not need to
    /// generate indices for notebooks created by a modern tablet.
    #[serde(rename = "nativeIndex", skip_serializing_if = "Option::is_none")]
    pub native_index: Option<String>,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, Default, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Orientation {
    #[default]
    Portrait,
    Landscape,
}

#[derive(Deserialize, Serialize, Clone)]
pub struct ZoomInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub orientation: Option<Orientation>,
    pub mode: String,
    pub scale: f64,
    #[serde(rename = "centerX")]
    pub center_x: f64,
    #[serde(rename = "centerY")]
    pub center_y: f64,
    #[serde(rename = "pageWidth")]
    pub page_width: f64,
    #[serde(rename = "pageHeight")]
    pub page_height: f64,
}

pub struct PdfCatalogue<'a> {
    pub page_count: u64,
    pub orientation: Orientation,
    pub zoom: Option<&'a ZoomInfo>,
}

/// A doc/page id that cannot escape its store directory (defense-in-depth
/// behind the route guards: never let a traversable segment reach the fs).
pub fn safe_id(s: &str) -> bool {
    !s.is_empty() && !s.contains('/') && !s.contains('\\') && !s.contains("..")
}

/// Make one complete native catalogue. Page position keys are shared by PDF
/// and notebook pages. A PDF source page carries a redirection in place of a template.
pub fn create(
    name: &str,
    parent: &str,
    created: u64,
    last_modified: u64,
    pages: &[PageEntry],
    pdf: Option<PdfCatalogue<'_>>,
) -> Option<(Value, Value)> {
    if pages.is_empty() {
        return None;
    }
    let mut seen = HashSet::new();
    if pages
        .iter()
        .any(|page| !safe_id(&page.id) || !seen.insert(&page.id))
    {
        return None;
    }

    let positions: Option<Vec<_>> = pages
        .iter()
        .map(|page| {
            page.native_index.as_deref().filter(|key| {
                !key.is_empty() && key.bytes().all(|byte| byte.is_ascii_alphanumeric())
            })
        })
        .collect();
    let positions = positions.filter(|keys| keys.windows(2).all(|pair| pair[0] < pair[1]));
    if positions.is_none() && pages.len() > 25 * 26 {
        // Old relay catalogues carry page order but no native positions.
        // Only use the known two-letter key range ba–zz. Do not invent a
        // native encoding or silently drop the remaining pages.
        return None;
    }
    let entries: Vec<_> = pages
        .iter()
        .enumerate()
        .map(|(i, page)| {
            let position = match &positions {
                Some(keys) => keys[i].to_owned(),
                None => String::from_utf8(vec![b'b' + (i / 26) as u8, b'a' + (i % 26) as u8])
                    .expect("lowercase ASCII position key"),
            };
            let template = page
                .template
                .as_deref()
                .filter(|name| !name.is_empty())
                .unwrap_or("Blank");
            let mut entry = json!({
                "id": page.id,
                "idx": { "timestamp": "1:2", "value": position },
            });
            if let Some(source_index) = pdf.as_ref().and(page.file_index) {
                entry["redir"] = json!({ "timestamp": "1:1", "value": source_index });
            } else {
                entry["template"] = json!({ "timestamp": "1:1", "value": template });
            }
            entry
        })
        .collect();
    let first = &pages[0].id;
    let now = created.to_string();
    // Pairing another device does not edit the notebook. Keep the relay
    // revision instead of making a newly materialized catalogue win LWW
    // simply because this tablet fetched it later.
    let metadata = json!({
        "createdTime": now,
        "lastModified": last_modified.to_string(),
        "lastOpened": now,
        "lastOpenedPage": 0,
        "new": false,
        "parent": parent,
        "pinned": false,
        "source": "",
        "type": "DocumentType",
        "visibleName": name,
    });
    let mut content = json!({
        "fileType": "notebook",
        "formatVersion": 2,
        "coverPageNumber": 0,
        "pageCount": pages.len(),
        "orientation": "portrait",
        "textAlignment": "justify",
        "textScale": 1,
        "lineHeight": -1,
        "margins": 125,
        "sizeInBytes": "0",
        "tags": [],
        "extraMetadata": {},
        "cPages": {
            "lastOpened": { "timestamp": "1:1", "value": first },
            "original": { "timestamp": "0:0", "value": -1 },
            "pages": entries,
            "uuids": [ { "first": first, "second": 1 } ]
        }
    });

    if let Some(PdfCatalogue {
        page_count,
        orientation,
        zoom,
    }) = pdf
    {
        content["fileType"] = "pdf".into();
        content["orientation"] = json!(orientation);
        content["originalPageCount"] = page_count.into();
        content["cPages"]["original"] = json!({ "timestamp": "1:1", "value": page_count });
        if let Some(zoom) = zoom {
            if let Some(orientation) = zoom.orientation {
                content["customZoomOrientation"] = json!(orientation);
            }
            content["zoomMode"] = zoom.mode.clone().into();
            content["customZoomCenterX"] = zoom.center_x.into();
            content["customZoomCenterY"] = zoom.center_y.into();
            content["customZoomPageWidth"] = zoom.page_width.into();
            content["customZoomPageHeight"] = zoom.page_height.into();
            content["customZoomScale"] = zoom.scale.into();
        }
    }
    Some((metadata, content))
}

/// Build the same native catalogue for a blank page or imported pages.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn new_catalogue(spec: &[u8]) -> Result<Vec<u8>, &'static str> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Catalogue {
        name: String,
        parent: String,
        pages: Vec<PageEntry>,
        created_time: u64,
        last_modified: Option<u64>,
        pdf_pages: Option<u64>,
        orientation: Option<Orientation>,
        zoom: Option<ZoomInfo>,
    }
    let spec: Catalogue = serde_json::from_slice(spec).map_err(|_| crate::INVALID)?;
    if spec.name.trim().is_empty()
        || !matches!(spec.parent.as_str(), "" | "trash") && !super::uuid(&spec.parent)
        || spec.pdf_pages == Some(0)
        || spec.pages.iter().any(|p| {
            !super::uuid(&p.id)
                || spec
                    .pdf_pages
                    .is_some_and(|n| p.file_index.is_some_and(|i| i >= n))
        })
    {
        return Err("Invalid notebook name, page or folder");
    }
    let pdf = spec.pdf_pages.map(|page_count| PdfCatalogue {
        page_count,
        orientation: spec.orientation.unwrap_or_default(),
        zoom: spec.zoom.as_ref(),
    });
    let files = create(
        &spec.name,
        &spec.parent,
        spec.created_time,
        spec.last_modified.unwrap_or(spec.created_time),
        &spec.pages,
        pdf,
    )
    .ok_or(crate::INVALID)?;
    super::document_order(&files.1).ok_or(crate::INVALID)?;
    serde_json::to_vec(&files).map_err(|_| crate::INVALID)
}
