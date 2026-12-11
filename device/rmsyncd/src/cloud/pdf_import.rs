//! Install a web-created PDF only after its immutable source has arrived.
//! The ordinary page sync owns the native ink under the document directory.
use super::{CloudConfig, MAX_SOURCE_BYTES};
use crate::recovery::is_digest;
use crate::store::{sync_directory, Orientation, PageEntry, PdfCatalogue, Store, ZoomInfo};
use crate::watch::is_uuid;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportedPdf {
    id: String,
    name: String,
    #[serde(default)]
    parent: String,
    imported_pdf_sha256: String,
    imported_pdf_page_count: u64,
    pages: Vec<PageEntry>,
    #[serde(default)]
    orientation: Orientation,
    zoom: Option<ZoomInfo>,
}

pub(super) async fn materialize(
    store: &Store,
    client: &reqwest::Client,
    config: &CloudConfig,
    document: &serde_json::Value,
    last_modified: u64,
) -> io::Result<bool> {
    let id = document["id"]
        .as_str()
        .filter(|id| is_uuid(id))
        .ok_or_else(|| io::Error::other("invalid PDF document id"))?;
    let root = &store.xochitl_dir;
    let metadata_path = root.join(format!("{id}.metadata"));
    let pdf: ImportedPdf = serde_json::from_value(document.clone())?;
    if !is_digest(&pdf.imported_pdf_sha256)
        || !(1..=650).contains(&pdf.imported_pdf_page_count)
        || pdf.pages.is_empty()
        || pdf.pages.len() > 650
        || pdf.pages.iter().any(|page| {
            !is_uuid(&page.id)
                || page
                    .file_index
                    .is_some_and(|index| index >= pdf.imported_pdf_page_count)
        })
    {
        return Err(io::Error::other(
            "invalid PDF page catalogue or source digest",
        ));
    }

    let (metadata, mut content) = Store::document_catalogue(
        &pdf.name,
        &pdf.parent,
        last_modified,
        &pdf.pages,
        Some(PdfCatalogue {
            page_count: pdf.imported_pdf_page_count,
            orientation: pdf.orientation,
            zoom: pdf.zoom.as_ref(),
        }),
    )
    .ok_or_else(|| io::Error::other("invalid native page order"))?;

    if !regular_exists(&metadata_path)? && !store.can_apply_parent(id, &pdf.parent) {
        return Err(io::Error::new(io::ErrorKind::WouldBlock, "native PDF destination is unavailable"));
    }
    let directory = root.join(id);
    match fs::create_dir(&directory) {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        result => result?,
    }
    let directory_lock = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(&directory)?;
    directory_lock.try_lock().map_err(io::Error::other)?;
    let content_path = root.join(format!("{id}.content"));
    let provenance = directory.join(".weft-imported-pdf");
    let published = regular_exists(&metadata_path)?;
    let owned = match open_regular(&provenance) {
        Ok(file) => {
            let mut digest = String::new();
            file.take(65).read_to_string(&mut digest)?;
            if digest != pdf.imported_pdf_sha256 {
                return Err(io::Error::other(
                    "existing PDF has different import provenance",
                ));
            }
            true
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => false,
        Err(error) => return Err(error),
    };
    // A native catalogue may already exist even when its PDF is still missing.
    // It belongs to its creator; only resume an unpublished catalogue we own.
    if !owned && (published || regular_exists(&content_path)?) {
        return Err(io::Error::other(
            "document id is occupied by another catalogue",
        ));
    }
    if published {
        let content: serde_json::Value =
            serde_json::from_reader(open_regular(&content_path)?.take(4 * 1024 * 1024))?;
        if content["fileType"] != "pdf" {
            return Err(io::Error::other(
                "existing catalogue is not an imported PDF",
            ));
        }
    }
    let source_path = root.join(format!("{id}.pdf"));
    let size = match open_regular(&source_path) {
        Ok(source) => {
            // A previous attempt may have installed the PDF and crashed before
            // publishing metadata. Adopt only the exact bytes promised by the relay.
            let mut hash = Sha256::new();
            let size = io::copy(&mut source.take(MAX_SOURCE_BYTES + 1), &mut hash)?;
            if size > MAX_SOURCE_BYTES || hex::encode(hash.finalize()) != pdf.imported_pdf_sha256 {
                return Err(io::Error::other(
                    "existing PDF differs from the imported source",
                ));
            }
            size
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let size = download(client, config, &pdf, &directory, &source_path).await?;
            sync_directory(root)?;
            size
        }
        Err(error) => return Err(error),
    };
    if published {
        return Ok(false);
    }
    if !owned {
        install_new(&directory, &provenance, pdf.imported_pdf_sha256.as_bytes(), || Ok(()))?;
        sync_directory(&directory)?;
        sync_directory(root)?;
    }
    content["sizeInBytes"] = size.to_string().into();
    let catalogue = serde_json::to_vec(&content)?;
    if owned && regular_exists(&content_path)? {
        // Metadata is still unpublished. A crash after writing the catalogue
        // may have crossed a remote rename, zoom or page reorder. Finish with
        // the current reviewed catalogue rather than stranding a partial PDF.
        crate::store::atomic_write_durable(&content_path, &catalogue)?;
    } else {
        install_new(root, &content_path, &catalogue, || Ok(()))?;
    }
    // Persist both backing files and the page directory before exposing the
    // metadata filename watched by xochitl. A retry either verifies or creates.
    sync_directory(root)?;
    store.record_document_reload(id, false)?;
    install_new(root, &metadata_path, &serde_json::to_vec(&metadata)?, || {
        if store.can_apply_parent(id, &pdf.parent) {
            Ok(())
        } else {
            Err(io::Error::new(io::ErrorKind::WouldBlock, "native PDF destination is unavailable"))
        }
    })?;
    sync_directory(root)?;
    Ok(true)
}

fn regular_exists(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Ok(true),
        Ok(_) => Err(io::Error::other("invalid document file")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn open_regular(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("expected a regular file"));
    }
    Ok(file)
}

fn install_new(
    directory: &Path,
    path: &Path,
    bytes: &[u8],
    check: impl FnOnce() -> io::Result<()>,
) -> io::Result<()> {
    let mut staged = tempfile::NamedTempFile::new_in(directory)?;
    staged.write_all(bytes)?;
    staged.as_file().sync_all()?;
    check()?;
    staged.persist_noclobber(path).map_err(|e| e.error)?;
    Ok(())
}

async fn download(
    client: &reqwest::Client,
    config: &CloudConfig,
    pdf: &ImportedPdf,
    directory: &Path,
    destination: &Path,
) -> io::Result<u64> {
    // One staging file per import bounds disk use even across power failures.
    // The caller holds an exclusive lock on the containing document directory.
    const PART: &str = ".weft-import-source.part";
    match fs::remove_file(directory.join(PART)) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        result => result?,
    }
    let mut response = client
        .get(format!("{}/api/documents/{}/file", config.url, pdf.id))
        .header("x-device-token", &config.token)
        .send()
        .await
        .map_err(io::Error::other)?
        .error_for_status()
        .map_err(io::Error::other)?;
    if response
        .content_length()
        .is_some_and(|length| length > MAX_SOURCE_BYTES)
    {
        return Err(io::Error::other("PDF exceeds the source size limit"));
    }
    let mut staged = tempfile::Builder::new()
        .prefix(PART)
        .rand_bytes(0)
        .tempfile_in(directory)?;
    let mut hash = Sha256::new();
    let mut size = 0u64;
    while let Some(chunk) = response.chunk().await.map_err(io::Error::other)? {
        size += chunk.len() as u64;
        if size > MAX_SOURCE_BYTES {
            return Err(io::Error::other("PDF exceeds the source size limit"));
        }
        staged.write_all(&chunk)?;
        hash.update(chunk);
    }
    if size == 0 || hex::encode(hash.finalize()) != pdf.imported_pdf_sha256 {
        return Err(io::Error::other(
            "PDF download does not match the imported source",
        ));
    }
    staged.as_file().sync_all()?;
    staged.persist_noclobber(destination).map_err(|e| e.error)?;
    Ok(size)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{http::HeaderMap, routing::get, Router};
    use serde_json::json;
    use std::os::unix::fs::symlink;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    const DOC: &str = "11111111-1111-4111-a111-111111111111";
    const PAGE: &str = "22222222-2222-4222-a222-222222222222";
    const NOTE: &str = "33333333-3333-4333-a333-333333333333";
    const SOURCE: &[u8] = b"%PDF-1.4\nImported source\n%%EOF";

    fn catalogue() -> serde_json::Value {
        json!({
            "id": DOC, "name": "Revised", "importedPdfSha256": crate::store::sha256_hex(SOURCE),
            "importedPdfPageCount": 2,
            "pages": [{"id":PAGE, "fileIndex":1},{"id":NOTE, "template":"Grid"}],
            "orientation":"landscape", "zoom": {"orientation":"portrait","mode":"customFit","centerX":5.5,"centerY":60,"scale":1.25,"pageWidth":960,"pageHeight":720}
        })
    }

    #[tokio::test]
    async fn only_a_verified_authenticated_source_is_published_and_retries_preserve_native_edits() {
        let attempts = Arc::new(AtomicUsize::new(0));
        let downloads = attempts.clone();
        let router = Router::new().route(
            &format!("/api/documents/{DOC}/file"),
            get(move |headers: HeaderMap| {
                let n = downloads.fetch_add(1, Ordering::SeqCst);
                async move {
                    assert_eq!(headers["x-device-token"], "paired");
                    if n == 0 {
                        b"incomplete".as_slice()
                    } else {
                        SOURCE
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = CloudConfig {
            url: format!("http://{}", listener.local_addr().unwrap()),
            token: "paired".into(),
        };
        let relay = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_owned());
        let client = reqwest::Client::new();
        let doc = catalogue();
        let meta = dir.path().join(format!("{DOC}.metadata"));
        let source = dir.path().join(format!("{DOC}.pdf"));
        let content = dir.path().join(format!("{DOC}.content"));

        fs::create_dir(dir.path().join(DOC)).unwrap();
        fs::write(
            dir.path().join(DOC).join(".weft-import-source.part"),
            b"interrupted",
        )
        .unwrap();
        fs::write(store.page_path(DOC, PAGE), b"already pulled page").unwrap();
        assert!(materialize(&store, &client, &config, &doc, 17)
            .await
            .is_err());
        assert!(!meta.exists() && !source.exists() && !content.exists());
        assert!(materialize(&store, &client, &config, &doc, 17)
            .await
            .unwrap());
        assert_eq!(fs::read(source).unwrap(), SOURCE);
        assert_eq!(
            fs::read(store.page_path(DOC, PAGE)).unwrap(),
            b"already pulled page"
        );
        let installed = store.list_documents().pop().unwrap();
        assert_eq!(installed.kind, "pdf");
        assert_eq!(installed.pdf_page_map_verified, Some(true));
        assert_eq!(installed.pages[0].file_index, Some(1));
        assert_eq!(installed.pages[1].file_index, None);
        assert_eq!(installed.pages[1].template.as_deref(), Some("Grid"));
        assert_eq!(installed.orientation, Some(Orientation::Landscape));
        let zoom = installed.zoom.unwrap();
        assert_eq!(zoom.orientation, Some(Orientation::Portrait));
        assert_eq!(zoom.scale, 1.25);
        // An interruption after durable .content but before .metadata can finish offline.
        fs::remove_file(&meta).unwrap();
        let mut changed = doc.clone();
        changed["pages"].as_array_mut().unwrap().reverse();
        assert!(materialize(&store, &client, &config, &changed, 17)
            .await
            .unwrap());
        assert_eq!(store.list_documents()[0].pages[0].id, NOTE);
        fs::write(&content, br#"{"fileType":"pdf","localEdit":true}"#).unwrap();
        assert!(!materialize(&store, &client, &config, &doc, 19)
            .await
            .unwrap());
        assert_eq!(
            fs::read(content).unwrap(),
            br#"{"fileType":"pdf","localEdit":true}"#
        );
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        relay.abort();
    }

    #[tokio::test]
    async fn rejects_invalid_catalogues_links_and_existing_documents() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_owned());
        let client = reqwest::Client::new();
        let config = CloudConfig {
            url: "http://127.0.0.1:1".into(),
            token: "paired".into(),
        };
        let original = dir.path().join("original");
        fs::write(&original, b"private source").unwrap();
        let dest = dir.path().join(format!("{DOC}.pdf"));
        let meta = dir.path().join(format!("{DOC}.metadata"));
        for (key, value) in [
            ("id", json!("../bad")),
            ("pages", json!([{"id":"../bad","fileIndex":0}])),
            (
                "pages",
                json!([{"id":PAGE,"fileIndex":0},{"id":PAGE,"fileIndex":1}]),
            ),
            ("pages", json!([{"id":PAGE,"fileIndex":2}])),
            ("pages", json!([])),
            ("importedPdfPageCount", json!(651)),
            ("importedPdfSha256", json!("bad")),
        ] {
            let mut doc = catalogue();
            doc[key] = value;
            assert!(materialize(&store, &client, &config, &doc, 17)
                .await
                .is_err());
            assert!(!dir.path().join(DOC).exists());
        }
        let doc = catalogue();
        symlink(dir.path(), dir.path().join(DOC)).unwrap();
        assert!(materialize(&store, &client, &config, &doc, 17)
            .await
            .is_err());
        fs::remove_file(dir.path().join(DOC)).unwrap();
        symlink(&original, &dest).unwrap();
        assert!(materialize(&store, &client, &config, &doc, 17)
            .await
            .is_err());
        fs::remove_file(&dest).unwrap();
        fs::write(&dest, b"unrelated PDF").unwrap();
        assert!(materialize(&store, &client, &config, &doc, 17)
            .await
            .is_err());
        assert_eq!(fs::read(&dest).unwrap(), b"unrelated PDF");
        fs::write(&dest, SOURCE).unwrap();
        fs::write(&meta, br#"{"visibleName":"foreign record"}"#).unwrap();
        assert!(materialize(&store, &client, &config, &doc, 17)
            .await
            .is_err());
        assert_eq!(
            fs::read(&meta).unwrap(),
            br#"{"visibleName":"foreign record"}"#
        );
        fs::remove_file(&meta).unwrap();
        let content = dir.path().join(format!("{DOC}.content"));
        fs::write(&content, b"unrelated catalogue").unwrap();
        assert!(materialize(&store, &client, &config, &doc, 17)
            .await
            .is_err());
        assert_eq!(fs::read(content).unwrap(), b"unrelated catalogue");
        assert_eq!(fs::read(original).unwrap(), b"private source");
        assert!(!meta.exists());
    }
}
