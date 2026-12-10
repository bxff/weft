//! Xochitl document store: enumeration, page reads, CAS page writes,
//! image-asset writes, and .tree hash maintenance.
//! Page content is opaque bytes; a revision is sha256(bytes), the same hash
//! xochitl stores in .tree, so revision identity == Merkle identity.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::{self, Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::Mutex;

mod document_reload;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
mod paired_creation;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
pub(crate) use paired_creation::StagedCreation;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
mod paired_page_list;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
pub(crate) use paired_page_list::PageListOffer;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
mod qt_lock;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
pub(crate) use qt_lock::NotebookLocks;
#[cfg(any(test, all(feature = "paired-broker", target_os = "linux")))]
mod stock_index;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
pub(crate) use stock_index::StockIndexedPage;

#[derive(Clone, Copy)]
enum PageWrite {
    WeftIndex,
    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    StockIndex,
}

impl PageWrite {
    fn weft_index(self) -> bool {
        matches!(self, Self::WeftIndex)
    }
}

#[derive(Clone)]
pub struct Store {
    pub xochitl_dir: PathBuf,
    /// Per-page write locks keyed by "doc/page".
    locks: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
    /// Serializes the shared .tree/.metadata read-modify-write (.tree is one
    /// global file). Without it, two concurrent page writes both read the same
    /// .tree and the second clobbers the first's hash patch. Always taken AFTER
    /// the page lock (order page -> tree, no deadlock).
    tree_lock: Arc<Mutex<()>>,
    document_reloads: Option<document_reload::Queue>,
}

#[derive(Deserialize, Serialize, Clone)]
pub struct PageEntry {
    pub id: String,
    #[serde(rename = "lastModified", skip_serializing_if = "Option::is_none")]
    pub last_modified: Option<u64>,
    /// reMarkable template name (e.g. "P Lines small"), if any.
    #[serde(skip_serializing_if = "omit_legacy_template")]
    pub template: Option<String>,
    /// For pdf/epub docs: index into the underlying file's pages.
    #[serde(rename = "fileIndex", skip_serializing_if = "Option::is_none")]
    pub file_index: Option<u64>,
    /// Native cPages position key, forwarded so replicas do not need to
    /// generate indices for notebooks created by a modern tablet.
    #[serde(rename = "nativeIndex", skip_serializing_if = "Option::is_none")]
    pub native_index: Option<String>,
}

fn omit_legacy_template(template: &Option<String>) -> bool {
    template.as_deref().is_none_or(|value| value == "Blank")
}

#[derive(Serialize, Clone)]
pub struct DocEntry {
    pub id: String,
    pub name: String,
    pub parent: String,
    #[serde(rename = "type")]
    pub kind: String, // "notebook" | "pdf" | "epub" | "folder"
    pub pages: Vec<PageEntry>,
    /// Older daemons reported display positions for v1 PDFs even when a
    /// redirectionPageMap existed. Only verified reports can match revisions.
    #[serde(rename = "pdfPageMapVerified", skip_serializing_if = "Option::is_none")]
    pub pdf_page_map_verified: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub orientation: Option<Orientation>,
    /// Positive evidence of native page removal; missing entries alone cannot
    /// stand for deletion (older clients skipped unreadable .content entries).
    #[serde(skip)]
    pub native_deleted_pages: Vec<String>,
    #[serde(skip)]
    pub(crate) native_metadata_sha256: Option<String>,
    #[serde(skip)]
    pub(crate) native_notebook_content: Option<String>,
    #[serde(rename = "lastModified", skip_serializing_if = "Option::is_none")]
    pub last_modified: Option<u64>,
    /// .metadata createdTime (epoch ms).
    #[serde(rename = "createdTime", skip_serializing_if = "Option::is_none")]
    pub created_time: Option<u64>,
    /// .metadata lastOpened (epoch ms), "last opened anywhere" once
    /// apply_last_opened folds cloud opens in.
    #[serde(rename = "lastOpened", skip_serializing_if = "Option::is_none")]
    pub last_opened: Option<u64>,
    /// Page id xochitl last had open (cPages.lastOpened.value).
    #[serde(rename = "lastOpenedPage", skip_serializing_if = "Option::is_none")]
    pub last_opened_page: Option<String>,
    /// Page id xochitl shows as the doc cover, resolved from .content
    /// `coverPageNumber`: -1 = follow the last-visited page, N>=0 = fixed page
    /// index. Resolved to a page id so the web shows the same cover as the device.
    #[serde(rename = "coverPage", skip_serializing_if = "Option::is_none")]
    pub cover_page: Option<String>,
    /// PDF/EPUB page rect in ink space (customZoom* fields, present even in
    /// bestFit mode).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub zoom: Option<ZoomInfo>,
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

#[derive(Debug)]
pub enum WriteError {
    StaleRevision { current: String },
    Io(std::io::Error),
}

impl From<std::io::Error> for WriteError {
    fn from(e: std::io::Error) -> Self {
        WriteError::Io(e)
    }
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct FileStamp {
    device: u64,
    inode: u64,
    size: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}

impl FileStamp {
    pub(crate) fn installed_from(&self, staged: &Self) -> bool {
        self.device == staged.device && self.inode == staged.inode && self.size == staged.size
            && self.modified == staged.modified && self.changed >= staged.changed
    }

    #[cfg(unix)]
    pub(crate) fn from_metadata(metadata: &std::fs::Metadata) -> Option<Self> {
        use std::os::unix::fs::MetadataExt;
        Some(Self {
            device: metadata.dev(),
            inode: metadata.ino(),
            size: metadata.len(),
            modified: (metadata.mtime(), metadata.mtime_nsec()),
            changed: (metadata.ctime(), metadata.ctime_nsec()),
        })
    }

    #[cfg(not(unix))]
    pub(crate) fn from_metadata(_: &std::fs::Metadata) -> Option<Self> {
        None
    }
}

/// Image asset filenames: tight allow-list, no traversal.
pub fn valid_asset_filename(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    if !matches!(ext, "png" | "jpg" | "jpeg") {
        return false;
    }
    !stem.is_empty()
        && stem.len() <= 64
        && stem
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// A doc/page id that cannot escape its store directory (defense-in-depth
/// behind the route guards: never let a traversable segment reach the fs).
pub fn safe_id(s: &str) -> bool {
    !s.is_empty() && !s.contains('/') && !s.contains('\\') && !s.contains("..")
}

impl Store {
    pub fn new(xochitl_dir: PathBuf) -> Self {
        Self {
            xochitl_dir,
            locks: Arc::new(Mutex::new(HashMap::new())),
            tree_lock: Arc::new(Mutex::new(())),
            document_reloads: None,
        }
    }

    pub(crate) fn with_document_reload_queue(mut self, path: PathBuf) -> Self {
        self.document_reloads = Some(document_reload::Queue(path));
        self
    }

    pub(crate) fn pending_document_reloads(&self) -> std::io::Result<Vec<(String, bool)>> {
        self.document_reloads.as_ref().map_or_else(|| Ok(Vec::new()), |queue| queue.pending())
    }

    pub(crate) fn acknowledge_document_reload(&self, doc: &str) -> std::io::Result<()> {
        self.document_reloads.as_ref().map_or(Ok(()), |queue| queue.acknowledge(doc))
    }

    pub(crate) fn record_document_reload(&self, doc: &str, content: bool) -> std::io::Result<()> {
        let Some(queue) = &self.document_reloads else { return Ok(()) };
        queue.record(doc, content).inspect_err(|error| {
            eprintln!("cloud: could not record editor reload for {doc}: {error}");
        })
    }

    fn write_cloud_metadata(
        &self,
        doc: &str,
        path: &Path,
        bytes: &[u8],
        original: &str,
        destination: Option<&str>,
    ) -> std::io::Result<()> {
        self.record_document_reload(doc, false)?;
        atomic_write_checked(path, bytes, false, |_| {
            if destination.is_some_and(|parent| !self.can_apply_parent(doc, parent)) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::WouldBlock,
                    "native destination changed during move",
                ));
            }
            verify_document_source(path, original)
        })
    }

    pub fn page_path(&self, doc: &str, page: &str) -> PathBuf {
        self.xochitl_dir.join(doc).join(format!("{page}.rm"))
    }

    fn tree_path(&self) -> PathBuf {
        self.xochitl_dir.join(".tree")
    }

    async fn page_lock(&self, doc: &str, page: &str) -> Arc<Mutex<()>> {
        let mut locks = self.locks.lock().await;
        locks
            .entry(format!("{doc}/{page}"))
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    /// Enumerate all documents and folders from .metadata/.content files.
    pub fn list_documents(&self) -> Vec<DocEntry> {
        let Ok(entries) = std::fs::read_dir(&self.xochitl_dir) else {
            return Vec::new();
        };
        self.read_documents(entries.map(|entry| entry.map(|entry| entry.path())), false, false)
            .unwrap_or_default()
    }

    /// Partial stock downloads may have metadata before content. Paired
    /// reports can omit those entries without treating the omission as trash.
    pub(crate) fn read_authoritative_documents(&self, paired: bool) -> io::Result<Vec<DocEntry>> {
        let directory = std::fs::metadata(&self.xochitl_dir)?;
        let generation = FileStamp::from_metadata(&directory);
        let entries = std::fs::read_dir(&self.xochitl_dir)?;
        let docs = self.read_documents(entries.map(|entry| entry.map(|entry| entry.path())), true, paired)?;
        if generation.is_none()
            || generation != FileStamp::from_metadata(&std::fs::metadata(&self.xochitl_dir)?)
        {
            return Err(io::Error::new(io::ErrorKind::WouldBlock, "native catalogue changed during scan"));
        }
        Ok(docs)
    }

    /// Re-read just one document after an upload; use the inventory's parser.
    pub(crate) fn read_document(&self, id: &str) -> Option<DocEntry> {
        if !safe_id(id) {
            return None;
        }
        let path = self.xochitl_dir.join(format!("{id}.metadata"));
        self.read_documents(std::iter::once(Ok(path)), false, false).ok()?.pop()
    }

    fn read_documents(
        &self,
        paths: impl Iterator<Item = io::Result<PathBuf>>,
        authoritative: bool,
        paired: bool,
    ) -> io::Result<Vec<DocEntry>> {
        let mut out = Vec::new();
        for entry in paths {
            let path = match entry {
                Ok(path) => path,
                Err(error) if authoritative => return Err(error),
                Err(_) => continue,
            };
            if path.extension().and_then(|e| e.to_str()) != Some("metadata") {
                continue;
            }
            let Some(id) = path.file_stem().and_then(|s| s.to_str()).map(String::from) else {
                // Stock document IDs are ASCII. An unrepresentable name
                // cannot refer to a previously reported catalogue identity.
                continue;
            };
            if authoritative {
                if id.starts_with('.') {
                    continue;
                }
                if !safe_id(&id) {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid native metadata filename"));
                }
            }
            let raw = if authoritative {
                read_inventory_bytes(&path, 4 << 20)
            } else {
                std::fs::read(&path)
            };
            let (meta, native_metadata_sha256) = match raw.and_then(|bytes| {
                let meta = if authoritative { parse_inventory_object(&bytes)? } else { serde_json::from_slice(&bytes)? };
                Ok((meta, paired.then(|| sha256_hex(&bytes))))
            }) {
                Ok(parsed) => parsed,
                Err(error) if authoritative => return Err(error),
                Err(_) => continue,
            };
            if meta.get("deleted").and_then(|v| v.as_bool()).unwrap_or(false) {
                continue;
            }
            let name = meta
                .get("visibleName")
                .and_then(|v| v.as_str())
                .unwrap_or("(unnamed)")
                .to_string();
            let parent = meta
                .get("parent")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if parent == "trash" {
                continue;
            }
            let native_type = meta.get("type").and_then(|value| value.as_str());
            if paired && !matches!(native_type, Some("DocumentType" | "CollectionType")) {
                continue;
            }
            if authoritative && matches!(native_type, Some("DocumentType" | "CollectionType"))
                && (meta.get("parent").is_some_and(|value| !value.is_string())
                    || meta.get("visibleName").is_some_and(|value| !value.is_string())
                    || meta.get("deleted").is_some_and(|value| !value.is_boolean()))
            {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid native document metadata fields"));
            }
            let last_modified = meta
                .get("lastModified")
                .and_then(|v| v.as_str())
                .and_then(|s| s.parse::<u64>().ok());
            let last_opened = meta
                .get("lastOpened")
                .and_then(|v| v.as_str())
                .and_then(|s| s.parse::<u64>().ok());
            let created_time = meta
                .get("createdTime")
                .and_then(|v| v.as_str())
                .and_then(|s| s.parse::<u64>().ok());

            let is_collection = native_type == Some("CollectionType");
            if is_collection {
                out.push(DocEntry {
                    id,
                    name,
                    parent,
                    kind: "folder".into(),
                    pages: vec![],
                    pdf_page_map_verified: None,
                    orientation: None,
                    native_deleted_pages: vec![],
                    native_metadata_sha256,
                    native_notebook_content: None,
                    last_modified,
                    created_time,
                    last_opened: None,
                    last_opened_page: None,
                    cover_page: None,
                    zoom: None,
                });
                continue;
            }

            let content_path = self.xochitl_dir.join(format!("{id}.content"));
            let (content, native_notebook_content) = if paired {
                let Ok(raw) = read_inventory_bytes(&content_path, 32 << 20) else {
                    continue;
                };
                let Ok(content) = parse_inventory_object(&raw) else { continue; };
                #[cfg(all(feature = "paired-broker", target_os = "linux"))]
                let proof = paired_page_list::live_order(&content).map(|_| sha256_hex(&raw));
                #[cfg(not(all(feature = "paired-broker", target_os = "linux")))]
                let proof = None;
                (content, proof)
            } else {
                (std::fs::read_to_string(&content_path)
                    .ok()
                    .and_then(|s| serde_json::from_str(&s).ok())
                    .unwrap_or(serde_json::Value::Null), None)
            };

            let kind = match content.get("fileType").and_then(|v| v.as_str()) {
                Some("pdf") => "pdf",
                Some("epub") => "epub",
                _ => "notebook",
            }
            .to_string();

            let (pages, mut pdf_page_map_verified) = list_pages(&content, &self.xochitl_dir, &id);
            let last_opened_page = content
                .pointer("/cPages/lastOpened/value")
                .and_then(|v| v.as_str())
                .map(String::from);
            // coverPageNumber -1/absent = last-visited page, N>=0 = fixed index
            // into visible pages.
            let cover_page = match content.get("coverPageNumber").and_then(|v| v.as_i64()) {
                Some(n) if n >= 0 => pages.get(n as usize).map(|p| p.id.clone()),
                _ => last_opened_page.clone(),
            };
            let read_orientation = |key: &str| -> Result<Option<Orientation>, serde_json::Error> {
                content.get(key).map(|value| Orientation::deserialize(value)).transpose()
            };
            let orientation = read_orientation("orientation");
            let zoom_orientation = read_orientation("customZoomOrientation");
            if orientation.is_err() || zoom_orientation.is_err() {
                pdf_page_map_verified = None;
            }
            let orientation = (kind == "pdf").then(|| orientation.ok().flatten().unwrap_or_default());
            let zoom = content.get("customZoomPageWidth").map(|_| ZoomInfo {
                orientation: zoom_orientation.ok().flatten(),
                mode: content
                    .get("zoomMode")
                    .and_then(|v| v.as_str())
                    .unwrap_or("bestFit")
                    .to_string(),
                scale: content
                    .get("customZoomScale")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(1.0),
                center_x: content
                    .get("customZoomCenterX")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0),
                center_y: content
                    .get("customZoomCenterY")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(936.0),
                page_width: content
                    .get("customZoomPageWidth")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(1404.0),
                page_height: content
                    .get("customZoomPageHeight")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(1872.0),
            });
            let native_deleted_pages = if kind == "notebook" {
                deleted_notebook_pages(&content)
            } else {
                Vec::new()
            };
            out.push(DocEntry {
                id,
                name,
                parent,
                kind,
                pages,
                pdf_page_map_verified,
                orientation,
                native_deleted_pages,
                native_metadata_sha256,
                native_notebook_content,
                last_modified,
                created_time,
                last_opened,
                last_opened_page,
                cover_page,
                zoom,
            });
        }
        Ok(out)
    }

    /// Read a page's bytes + revision. Returns None if the page file is absent.
    pub fn read_page(&self, doc: &str, page: &str) -> Option<(Vec<u8>, String)> {
        if !safe_id(doc) || !safe_id(page) {
            return None;
        }
        let bytes = std::fs::read(self.page_path(doc, page)).ok()?;
        let rev = sha256_hex(&bytes);
        Some((bytes, rev))
    }

    /// CAS write: succeeds only if the on-disk revision equals `base_revision`
    /// (or the page does not exist yet and `base_revision` is empty).
    /// Returns the new revision.
    pub async fn write_page(
        &self,
        doc: &str,
        page: &str,
        base_revision: &str,
        bytes: &[u8],
    ) -> Result<String, WriteError> {
        self.write_page_inner(doc, page, base_revision, bytes, PageWrite::WeftIndex, None::<fn(Option<(&FileStamp, &FileStamp)>) -> io::Result<()>>, None).await.map(|(sha, _)| sha)
    }

    pub(crate) async fn write_pulled_page(
        &self,
        doc: &str,
        page: &str,
        base_revision: &str,
        bytes: &[u8],
        record_install: impl FnOnce() -> std::io::Result<()>,
    ) -> Result<String, WriteError> {
        self.write_page_inner(doc, page, base_revision, bytes, PageWrite::WeftIndex, Some(|_: Option<(&FileStamp, &FileStamp)>| record_install()), None).await.map(|(sha, _)| sha)
    }

    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    pub(crate) async fn write_paired_page(
        &self,
        doc: &str,
        page: &str,
        base_revision: &str,
        bytes: &[u8],
        record_install: impl FnOnce(&FileStamp, &FileStamp) -> io::Result<()>,
        authorize: impl Fn() -> io::Result<()> + Sync,
    ) -> Result<(String, FileStamp), WriteError> {
        self.write_page_inner(doc, page, base_revision, bytes, PageWrite::StockIndex, Some(|stamps: Option<(&FileStamp, &FileStamp)>| {
            let (prior, staged) = stamps.ok_or_else(|| io::Error::other("missing paired page generation"))?;
            record_install(prior, staged)
        }), Some(&authorize)).await.and_then(|(sha, stamp)| {
            Ok((sha, stamp.ok_or_else(|| io::Error::other("missing installed paired generation"))?))
        })
    }

    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    pub(crate) fn read_paired_page(&self, doc: &str, page: &str) -> io::Result<(Vec<u8>, FileStamp)> {
        if !crate::stock_intake::uuid(doc) || !crate::stock_intake::uuid(page) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid paired page IDs"));
        }
        let path = self.page_path(doc, page);
        let page = ExistingPage::open(&path)?;
        Ok((page.read()?, page.stamp.ok_or_else(|| io::Error::other("missing paired page generation"))?))
    }

    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    pub(crate) async fn certify_paired_page(&self, doc: &str, page: &str, revision: &str) -> Result<(), WriteError> {
        if !crate::stock_intake::uuid(doc) || !crate::stock_intake::uuid(page) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid paired page IDs").into());
        }
        let lock = self.page_lock(doc, page).await;
        let _guard = lock.lock().await;
        let _native = qt_lock::NotebookLocks::acquire(doc)?;
        self.sync_installed_page(doc, page, revision)?;
        Ok(())
    }

    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    pub(crate) fn stock_index_page(&self, doc: &str, page: &str) -> io::Result<Option<StockIndexedPage>> {
        if !crate::stock_intake::uuid(doc) || !crate::stock_intake::uuid(page) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid stock index page IDs"));
        }
        stock_index::read_page(&self.tree_path(), doc, page)
    }

    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    pub(crate) fn stock_index_still_named(&self, indexed: &StockIndexedPage) -> bool {
        indexed.at_path(&self.tree_path())
    }

    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    pub(crate) async fn observe_stock_index(
        &self, doc: &str, page: &str, revision: &str, before: &StockIndexedPage,
    ) -> io::Result<Option<StockIndexedPage>> {
        if self.stock_index_still_named(before) {
            return Ok(None);
        }
        let Some(indexed) = self.stock_index_page(doc, page)? else { return Ok(None) };
        if !indexed.advanced_from(before, revision) {
            return Ok(None);
        }
        let lock = self.page_lock(doc, page).await;
        let _guard = lock.lock().await;
        let native = qt_lock::NotebookLocks::acquire(doc)?;
        let (bytes, stamp) = self.read_paired_page(doc, page)?;
        if sha256_hex(&bytes) != revision {
            return Ok(None);
        }
        verify_installed_page_path(&self.page_path(doc, page), &Some(stamp))?;
        native.verify()?;
        if !self.stock_index_still_named(&indexed) {
            return Ok(None);
        }
        Ok(Some(indexed))
    }

    #[cfg(all(test, feature = "paired-broker", target_os = "linux"))]
    pub(crate) fn write_stock_index_fixture(&self, doc: &str, page: &str, bytes: &[u8]) {
        let key = format!("{doc}/{page}.rm");
        let sha256: [u8; 32] = Sha256::digest(bytes).into();
        std::fs::write(
            self.tree_path(),
            stock_index::fixture(doc, &[(key.as_str(), sha256, 0)]),
        )
        .unwrap();
    }

    async fn write_page_inner(
        &self,
        doc: &str,
        page: &str,
        base_revision: &str,
        bytes: &[u8],
        index: PageWrite,
        record_install: Option<impl FnOnce(Option<(&FileStamp, &FileStamp)>) -> io::Result<()>>,
        authorize: Option<&(dyn Fn() -> io::Result<()> + Sync)>,
    ) -> Result<(String, Option<FileStamp>), WriteError> {
        if !safe_id(doc) || !safe_id(page) {
            return Err(WriteError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "unsafe path segment",
            )))
        }
        let lock = self.page_lock(doc, page).await;
        let _guard = lock.lock().await;

        #[cfg(all(feature = "paired-broker", target_os = "linux"))]
        let native = if index.weft_index() { None } else { Some(qt_lock::NotebookLocks::acquire(doc)?) };
        let path = self.page_path(doc, page);
        let strict = record_install.is_some();
        let shared = if index.weft_index() {
            None
        } else {
            if base_revision.is_empty() || bytes.is_empty() || bytes.len() > (32 << 20)
                || !crate::stock_intake::uuid(page)
                || !crate::stock_observer::eligible_page(&self.xochitl_dir, doc, page, &[])
            {
                return Err(io::Error::new(io::ErrorKind::InvalidInput, "cannot replace shared native page").into());
            }
            Some(ExistingPage::open(&path)?)
        };
        let read_current = || {
            if let Some(page) = &shared {
                return page.read().map(Some);
            }
            match std::fs::read(&path) {
                Ok(bytes) => Ok(Some(bytes)),
                Err(error) if !strict || error.kind() == io::ErrorKind::NotFound => Ok(None),
                Err(error) => Err(error),
            }
        };
        let current_bytes = read_current()?;
        let current_rev = current_bytes.as_deref().map(sha256_hex).unwrap_or_default();
        if current_rev != base_revision {
            return Err(WriteError::StaleRevision { current: current_rev });
        }

        let old_hash: Option<[u8; 32]> = current_bytes.as_deref().map(|c| Sha256::digest(c).into());
        // First write to an un-annotated page: the doc directory may not exist.
        if index.weft_index() {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
        }
        let mut installed = None;
        if let Some(record_install) = record_install {
            if current_bytes.is_some() {
                // The previous proof can be replaced only after the current
                // pathname is durable. Otherwise a later crash can restore a
                // still-possible predecessor that the new proof never names.
                if let Some(page) = &shared {
                    page.file.sync_all()?;
                } else {
                    std::fs::File::open(&path)?.sync_all()?;
                }
                self.sync_document_directory(doc)?;
            }
            let staged = atomic_write_checked(&path, bytes, true, |temp| {
                if let Some(page) = &shared {
                    temp.set_permissions(page.file.metadata()?.permissions())?;
                    temp.sync_all()?;
                }
                let staged = if shared.is_some() { FileStamp::from_metadata(&temp.metadata()?) } else { None };
                record_install(shared.as_ref().and_then(|page| page.stamp.as_ref()).zip(staged.as_ref()))?;
                if shared.is_some() && !crate::stock_observer::eligible_page(&self.xochitl_dir, doc, page, &[]) {
                    return Err(io::Error::new(io::ErrorKind::WouldBlock, "native catalogue changed before install"));
                }
                if read_current()? != current_bytes {
                    return Err(io::Error::new(io::ErrorKind::WouldBlock, "page changed before install"));
                }
                #[cfg(all(feature = "paired-broker", target_os = "linux"))]
                if let Some(locks) = &native {
                    locks.verify()?;
                }
                if let Some(authorize) = authorize {
                    authorize()?;
                }
                Ok(staged)
            })?;
            sync_directory(&self.xochitl_dir)?;
            if let Some(staged) = staged {
                let installed_page = ExistingPage::open(&path)?;
                installed = installed_page.stamp.clone().filter(|stamp| stamp.installed_from(&staged));
                if installed.is_none() || installed_page.read()? != bytes {
                    return Err(io::Error::new(io::ErrorKind::WouldBlock, "paired installation was replaced").into());
                }
            }
        } else {
            atomic_write(&path, bytes)?;
        }

        let new_hash: [u8; 32] = Sha256::digest(bytes).into();
        if index.weft_index() {
            self.finish_page_write(doc, page, old_hash.as_ref(), &new_hash).await;
        }
        Ok((hex::encode(new_hash), installed))
    }

    pub(crate) async fn certify_pulled_page(&self, doc: &str, page: &str, revision: &str) -> Result<String, WriteError> {
        let lock = self.page_lock(doc, page).await;
        let _guard = lock.lock().await;
        let (hash, _) = self.sync_installed_page(doc, page, revision)?;
        self.finish_page_write(doc, page, None, &hash).await;
        Ok(revision.to_owned())
    }

    pub(crate) async fn certify_page_for_refresh(
        &self, doc: &str, page: &str, previous: Option<&str>, revision: &str,
    ) -> Result<(), WriteError> {
        let lock = self.page_lock(doc, page).await;
        let _guard = lock.lock().await;
        let (hash, stamp) = self.sync_installed_page(doc, page, revision)?;
        let _tree_guard = self.tree_lock.lock().await;
        let path = self.page_path(doc, page);
        let verify_page = || verify_installed_page_path(&path, &stamp);
        verify_page()?;
        let previous = previous.and_then(|value| {
            let mut bytes = [0; 32];
            hex::decode_to_slice(value, &mut bytes).ok()?;
            Some(bytes)
        });
        match self.patch_tree(doc, page, previous.as_ref(), &hash, Some(&verify_page)) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                // A page without an indexed hash still uses the same refresh
                // signal as the ordinary installation path.
            }
            Err(error) => return Err(error.into()),
        }
        verify_page()?;
        Ok(())
    }

    fn sync_installed_page(&self, doc: &str, page: &str, revision: &str) -> Result<([u8; 32], Option<FileStamp>), WriteError> {
        use std::os::unix::fs::OpenOptionsExt;

        let path = self.page_path(doc, page);
        let mut file = std::fs::OpenOptions::new().read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&path)?;
        let metadata = file.metadata()?;
        if !metadata.is_file() {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "invalid installed page file").into());
        }
        let stamp = FileStamp::from_metadata(&metadata);
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut file, &mut bytes)?;
        let new_hash: [u8; 32] = Sha256::digest(&bytes).into();
        let current = hex::encode(new_hash);
        if current != revision {
            verify_installed_page_path(&path, &stamp)?;
            return Err(WriteError::StaleRevision { current });
        }
        file.sync_all()?;
        self.sync_document_directory(doc).map_err(installed_page_disappeared)?;
        verify_installed_page_path(&path, &stamp)?;
        Ok((new_hash, stamp))
    }

    fn sync_document_directory(&self, doc: &str) -> std::io::Result<()> {
        sync_directory(&self.xochitl_dir.join(doc))?;
        sync_directory(&self.xochitl_dir)
    }

    async fn finish_page_write(&self, doc: &str, page: &str, old_hash: Option<&[u8; 32]>, new_hash: &[u8; 32]) {
        let _tree_guard = self.tree_lock.lock().await;
        if let Err(e) = self.patch_tree(doc, page, old_hash, new_hash, None) {
            eprintln!("store: .tree patch skipped: {e}");
        }
        self.touch_metadata(doc);
    }

    #[cfg(test)]
    pub fn write_asset(
        &self,
        doc: &str,
        page: &str,
        file: &str,
        bytes: &[u8],
    ) -> std::io::Result<()> {
        self.write_asset_if(doc, page, file, bytes, false, || true).map(|_| ())
    }

    /// Install an image only while the expected resource remains unchanged.
    pub fn write_asset_if(
        &self,
        doc: &str,
        page: &str,
        file: &str,
        bytes: &[u8],
        durable: bool,
        still_current: impl FnOnce() -> bool,
    ) -> std::io::Result<Option<u64>> {
        // Traversal guard: doc/page/file come from cloud JSON and are joined
        // into a root-owned path, so `..` ids could write outside the store as root.
        if !safe_id(doc) || !safe_id(page) || file.contains('/') || file.contains("..") {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "unsafe asset path",
            ));
        }
        let dir = if durable {
            std::fs::create_dir_all(&self.xochitl_dir)?;
            self.initial_asset_directory(doc, page, true)?
        } else {
            let path = self.xochitl_dir.join(doc).join(page);
            std::fs::create_dir_all(&path)?;
            path
        };
        let mtime = atomic_write_checked(&dir.join(file), bytes, durable, |staged| {
            if !still_current() {
                return Err(std::io::Error::new(std::io::ErrorKind::WouldBlock, "asset changed during download"));
            }
            Ok(staged.metadata()?.modified().ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|time| time.as_millis() as u64))
        })?;
        if durable {
            // The file's directory was flushed by the durable rename. Its
            // parent links may also have been created for this first page.
            sync_directory(&self.xochitl_dir.join(doc))?;
            sync_directory(&self.xochitl_dir)?;
        }
        Ok(mtime)
    }

    fn initial_asset_directory(&self, doc: &str, page: &str, create: bool) -> std::io::Result<PathBuf> {
        let document = self.xochitl_dir.join(doc);
        let directory = document.join(page);
        for path in [&document, &directory] {
            match std::fs::symlink_metadata(path) {
                Ok(metadata) if metadata.is_dir() => {}
                Ok(_) => return Err(std::io::Error::other("invalid first-page asset directory")),
                Err(error) if create && error.kind() == std::io::ErrorKind::NotFound => {
                    std::fs::create_dir(path)?;
                }
                Err(error) => return Err(error),
            }
        }
        Ok(directory)
    }

    pub(crate) fn certify_initial_asset(
        &self, doc: &str, page: &str, file: &Path,
    ) -> std::io::Result<()> {
        let directory = self.initial_asset_directory(doc, page, false)?;
        let parent = file.parent().ok_or_else(|| std::io::Error::other("asset has no directory"))?;
        let nested = if parent == directory {
            None
        } else {
            let root = directory.canonicalize()?;
            if !parent.starts_with(&root) {
                return Err(std::io::Error::other("initial asset is outside the page directory"));
            }
            Some(root)
        };
        std::fs::File::open(file)?.sync_all()?;
        if let Some(root) = nested {
            // A local asset link can resolve to a nested file. Flush every
            // directory entry on the target path, as well as the link below.
            for ancestor in parent.ancestors().take_while(|path| *path != root) {
                sync_directory(ancestor)?;
            }
        }
        sync_directory(&directory)?;
        sync_directory(&self.xochitl_dir.join(doc))?;
        sync_directory(&self.xochitl_dir)
    }

    /// Materialize a complete notebook catalogue before making it visible.
    /// The .rm bytes arrive via the ordinary page pull. Never overwrite an
    /// existing notebook or publish only the valid prefix of a corrupt list.
    pub fn create_notebook(
        &self,
        doc: &str,
        name: &str,
        parent: &str,
        last_modified: u64,
        pages: &[PageEntry],
    ) -> bool {
        if !safe_id(doc) || pages.is_empty() || !self.can_apply_parent(doc, parent) {
            return false;
        }
        let meta_path = self.xochitl_dir.join(format!("{doc}.metadata"));
        if meta_path.exists() {
            return false;
        }
        let Some((metadata, content)) = Self::document_catalogue(name, parent, last_modified, pages, None) else {
            return false;
        };
        if self.record_document_reload(doc, false).is_err()
            || meta_path.exists()
            || std::fs::create_dir_all(self.xochitl_dir.join(doc)).is_err()
        {
            return false;
        }
        let content_path = self.xochitl_dir.join(format!("{doc}.content"));
        // Keep notebook content resumable with the latest catalogue. Native
        // metadata remains unpublished until the complete catalogue is installed.
        if atomic_write(&content_path, content.to_string().as_bytes()).is_err() {
            return false;
        }
        self.publish_document_metadata(doc, parent, metadata.to_string().as_bytes(), || Ok(())).is_ok()
    }

    /// Make one complete native catalogue. Page position keys are shared by PDF
    /// and notebook pages. A PDF source page carries a redirection in place of a template.
    pub(crate) fn document_catalogue(
        name: &str,
        parent: &str,
        last_modified: u64,
        pages: &[PageEntry],
        pdf: Option<PdfCatalogue<'_>>,
    ) -> Option<(serde_json::Value, serde_json::Value)> {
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
                let mut entry = serde_json::json!({
                    "id": page.id,
                    "idx": { "timestamp": "1:2", "value": position },
                });
                if let Some(source_index) = pdf.as_ref().and(page.file_index) {
                    entry["redir"] = serde_json::json!({ "timestamp": "1:1", "value": source_index });
                } else {
                    entry["template"] = serde_json::json!({ "timestamp": "1:1", "value": template });
                }
                entry
            })
            .collect();
        let first = &pages[0].id;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
            .to_string();
        // Pairing another device does not edit the notebook. Keep the relay
        // revision instead of making a newly materialized catalogue win LWW
        // simply because this tablet fetched it later.
        let metadata = serde_json::json!({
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
        let mut content = serde_json::json!({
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
            content["orientation"] = serde_json::json!(orientation);
            content["originalPageCount"] = page_count.into();
            content["cPages"]["original"] =
                serde_json::json!({ "timestamp": "1:1", "value": page_count });
            if let Some(zoom) = zoom {
                if let Some(orientation) = zoom.orientation {
                    content["customZoomOrientation"] = serde_json::json!(orientation);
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

    /// Materialize a new folder: a `CollectionType` `.metadata`, no `.content`,
    /// pages, or `.tree`. Idempotent: false if `<doc>.metadata` already exists.
    pub fn create_folder(&self, doc: &str, name: &str, parent: &str) -> bool {
        if !safe_id(doc) || !self.can_apply_parent(doc, parent) {
            return false;
        }
        let meta_path = self.xochitl_dir.join(format!("{doc}.metadata"));
        if meta_path.exists() {
            return false;
        }
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
            .to_string();
        // Exact field set of a real on-device folder (same rule as create_notebook).
        let metadata = serde_json::json!({
            "createdTime": now,
            "lastModified": now,
            "new": false,
            "parent": parent,
            "pinned": false,
            "source": "",
            "type": "CollectionType",
            "visibleName": name,
        });
        let Ok(meta_json) = serde_json::to_string(&metadata) else {
            return false;
        };
        self.record_document_reload(doc, false).is_ok()
            && self.publish_document_metadata(doc, parent, meta_json.as_bytes(), || {
                for path in [
                    self.xochitl_dir.join(doc),
                    self.xochitl_dir.join(format!("{doc}.content")),
                    self.xochitl_dir.join(format!("{doc}.pdf")),
                    self.xochitl_dir.join(format!("{doc}.epub")),
                ] {
                    match std::fs::symlink_metadata(path) {
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                        Err(error) => return Err(error),
                        Ok(_) => return Err(std::io::Error::new(
                            std::io::ErrorKind::AlreadyExists,
                            "document ID has existing native files",
                        )),
                    }
                }
                Ok(())
            }).is_ok()
    }

    fn publish_document_metadata(
        &self,
        doc: &str,
        parent: &str,
        bytes: &[u8],
        check: impl FnOnce() -> std::io::Result<()>,
    ) -> std::io::Result<()> {
        if !safe_id(doc) {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "unsafe document ID"));
        }
        let path = self.xochitl_dir.join(format!("{doc}.metadata"));
        install_new_file(&path, bytes, || {
            check()?;
            if !self.can_apply_parent(doc, parent) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::WouldBlock,
                    "native destination changed during creation",
                ));
            }
            Ok(())
        })
    }

    // A valid relay move can still form a cycle with an offline native move.
    pub(crate) fn can_apply_parent(&self, doc: &str, parent: &str) -> bool {
        self.permitted_parent(doc, parent, &HashSet::new())
    }

    pub(crate) fn permitted_parent(&self, doc: &str, parent: &str, excluded: &HashSet<String>) -> bool {
        if excluded.contains(doc) { return false }
        let mut ancestor = parent.to_owned();
        let mut visited = std::collections::HashSet::new();
        while !ancestor.is_empty() {
            if ancestor == doc || ancestor == "trash" || !safe_id(&ancestor)
                || excluded.contains(&ancestor) || !visited.insert(ancestor.clone()) {
                return false;
            }
            let path = self.xochitl_dir.join(format!("{ancestor}.metadata"));
            let Ok(metadata) = read_inventory_file(&path, 4 << 20) else {
                return false;
            };
            if metadata["type"] != "CollectionType"
                || metadata.get("deleted").is_some_and(|value| value.as_bool() != Some(false))
            {
                return false;
            }
            let Some(parent) = metadata["parent"].as_str() else { return false };
            ancestor = parent.to_owned();
        }
        true
    }

    /// Apply a cloud rename/move to `.metadata` by per-doc LWW: only when the
    /// cloud lastModified is strictly newer than local. Adopts the cloud
    /// lastModified (so it doesn't bounce back) and bumps `version` (xochitl's
    /// live re-read signal). Never creates or deletes a doc (delete-by-absence
    /// would risk data loss on a partial/stale cloud list).
    pub fn apply_doc_meta(
        &self, doc: &str, name: Option<&str>, parent: Option<&str>, last_modified: u64,
    ) -> bool {
        if !safe_id(doc) || (name.is_none() && parent.is_none()) {
            return false;
        }
        let path = self.xochitl_dir.join(format!("{doc}.metadata"));
        let Ok(raw) = std::fs::read_to_string(&path) else {
            return false; // unknown doc: never create
        };
        let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&raw) else {
            return false;
        };
        if !value.is_object() {
            return false; // truncated write parsed to null: indexing would panic
        }
        // Unknown local freshness (absent/garbage lastModified): refuse rather
        // than default to 0, which would let any cloud edit win.
        let Some(local_lm) = value
            .get("lastModified")
            .and_then(|v| v.as_str())
            .and_then(|s| s.parse::<u64>().ok())
        else {
            return false;
        };
        // LWW granularity caveat: lastModified also bumps on content edits
        // (touch_metadata), so a recent local page edit can out-rank an older
        // web rename. Accepted under the coarse whole-doc LWW.
        if last_modified <= local_lm {
            return false; // local is at least as new: keep it
        }
        let cur_name = value.get("visibleName").and_then(|v| v.as_str()).unwrap_or("");
        let cur_parent = value.get("parent").and_then(|v| v.as_str()).unwrap_or("");
        let name = name.filter(|name| *name != cur_name);
        let parent = parent.filter(|parent| *parent != cur_parent);
        let deferred_parent = parent.is_some_and(|parent| !self.can_apply_parent(doc, parent));
        let parent = parent.filter(|_| !deferred_parent);
        if name.is_none() && parent.is_none() {
            return false;
        }
        if let Some(name) = name {
            value["visibleName"] = serde_json::Value::String(name.to_owned());
        }
        if let Some(parent) = parent {
            value["parent"] = serde_json::Value::String(parent.to_owned());
        }
        if !deferred_parent {
            value["lastModified"] = serde_json::Value::String(last_modified.to_string());
        }
        let ver = value.get("version").and_then(|v| v.as_u64()).unwrap_or(1);
        value["version"] = serde_json::Value::from(ver + 1);
        match serde_json::to_string(&value) {
            Ok(json) => self.write_cloud_metadata(doc, &path, json.as_bytes(), &raw, parent).is_ok(),
            Err(_) => false,
        }
    }

    /// Apply a cloud-side page-template pick. Sets
    /// `cPages.pages[<page>].template.value` in `<doc>.content`, preserving the
    /// template object's other keys (xochitl keeps a generation "timestamp"
    /// there, never clobber it), then bumps `.metadata` so xochitl reloads.
    /// LWW: only a strictly newer cloud lastModified wins. Never creates docs or
    /// pages. Format v2 only (v1 has no per-page templates).
    pub fn apply_page_template(
        &self,
        doc: &str,
        page: &str,
        template: &str,
        last_modified: u64,
    ) -> std::io::Result<bool> {
        if !safe_id(doc) || !safe_id(page) {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "unsafe document or page ID"));
        }
        // freshness guard on .metadata (same rules as apply_doc_meta)
        let meta_path = self.xochitl_dir.join(format!("{doc}.metadata"));
        let meta_raw = std::fs::read_to_string(&meta_path)?;
        let meta: serde_json::Value = serde_json::from_str(&meta_raw)?;
        if !meta.is_object() {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "metadata is not an object"));
        }
        let stamped = last_modified == u64::MAX;
        if !stamped {
            let local_lm = meta.get("lastModified").and_then(|v| v.as_str())
                .and_then(|v| v.parse::<u64>().ok())
                .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidData, "invalid metadata lastModified"))?;
            if last_modified <= local_lm {
                return Ok(false);
            }
        }
        let content_path = self.xochitl_dir.join(format!("{doc}.content"));
        let content_raw = std::fs::read_to_string(&content_path)?;
        let mut value: serde_json::Value = serde_json::from_str(&content_raw)?;
        let Some(pages) = value
            .pointer_mut("/cPages/pages")
            .and_then(|v| v.as_array_mut())
        else {
            return Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "page templates require cPages"));
        };
        let Some(entry) = pages.iter_mut().find(|p| {
            p.get("id").and_then(|v| v.as_str()) == Some(page) && p.get("deleted").is_none()
        }) else {
            return Err(std::io::Error::new(std::io::ErrorKind::NotFound, "live page not found"));
        };
        let cur = entry
            .pointer("/template/value")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if cur == template && !stamped {
            return Ok(false);
        }
        self.record_document_reload(doc, true)?;
        if cur != template {
            match entry.get_mut("template") {
                Some(serde_json::Value::Object(obj)) => {
                    obj.insert(
                        "value".to_string(),
                        serde_json::Value::String(template.to_string()),
                    );
                }
                _ => {
                    entry["template"] = serde_json::json!({ "value": template });
                }
            }
            if !stamped && std::fs::read_to_string(&meta_path)? != meta_raw {
                return Err(std::io::Error::new(std::io::ErrorKind::WouldBlock, "document metadata changed while applying template"));
            }
            replace_document_file(&content_path, &serde_json::to_vec(&value)?, &content_raw)?;
        }
        if stamped {
            // The content may already match because a previous attempt wrote
            // it but failed to publish the reload marker. Complete publication
            // before acknowledging this stamp, without changing recency.
            let latest_raw = std::fs::read_to_string(&meta_path)?;
            let mut latest: serde_json::Value = serde_json::from_str(&latest_raw)?;
            if !latest.is_object() {
                return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "metadata is not an object"));
            }
            let version = latest.get("version").and_then(|v| v.as_u64()).unwrap_or(1);
            latest["version"] = serde_json::Value::from(version.checked_add(1).ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::InvalidData, "metadata version overflow")
            })?);
            replace_document_file(&meta_path, &serde_json::to_vec(&latest)?, &latest_raw)?;
        } else {
            self.touch_metadata(doc);
        }
        Ok(true)
    }

    /// Fold a web open into the doc's metadata. lastOpened is a max-register
    /// CRDT (the value is its own timestamp, merge = max): writes only when the
    /// cloud open is strictly newer than local, so a newer tablet-side open is
    /// never lost, and re-applying each tick self-heals xochitl's in-memory
    /// clobber.
    ///
    /// Also points the doc at the web-opened page: metadata lastOpenedPage
    /// (index) and .content cPages.lastOpened.value (page uuid, other keys
    /// preserved), both only when the page exists locally and isn't deleted.
    ///
    /// Does NOT touch lastModified (an open is a read, must not surface under
    /// the default "Last modified" sort) but DOES bump `version`: xochitl only
    /// re-reads metadata live on a version bump. Never creates a doc.
    pub fn apply_last_opened(&self, doc: &str, page: &str, at_ms: u64) -> bool {
        if !safe_id(doc) || at_ms == 0 {
            return false;
        }
        let meta_path = self.xochitl_dir.join(format!("{doc}.metadata"));
        let Ok(meta_raw) = std::fs::read_to_string(&meta_path) else {
            return false; // unknown doc: never create
        };
        let Ok(meta) = serde_json::from_str::<serde_json::Value>(&meta_raw) else {
            return false;
        };
        // max-register merge: absent/garbage local lastOpened = 0, so any real
        // web open wins; otherwise strictly-newer only (equal keeps local).
        let last_opened = |value: &serde_json::Value| {
            value.get("lastOpened").and_then(|v| v.as_str())
                .and_then(|s| s.parse::<u64>().ok()).unwrap_or(0)
        };
        if at_ms <= last_opened(&meta) {
            return false;
        }
        let Ok(current_meta) = std::fs::read_to_string(&meta_path) else { return false };
        let Ok(current) = serde_json::from_str::<serde_json::Value>(&current_meta) else { return false };
        if !current.is_object() || at_ms <= last_opened(&current) {
            return false;
        }
        // Write a known page pointer before the metadata register so an
        // interrupted update keeps the original stamp eligible for retry.
        let mut last_opened_page: Option<u64> = None;
        let mut content_replaced = false;
        if safe_id(page) {
            let content_path = self.xochitl_dir.join(format!("{doc}.content"));
            let catalogue = match std::fs::read_to_string(&content_path) {
                Ok(raw) => match serde_json::from_str::<serde_json::Value>(&raw) {
                    Ok(content) if content.is_object() => Some((raw, content)),
                    _ => return false,
                },
                // A folder has no page catalogue. For notebooks, a missing
                // file can be an interrupted native materialization.
                Err(error)
                    if error.kind() == std::io::ErrorKind::NotFound
                        && current["type"] == "CollectionType" =>
                {
                    None
                }
                Err(_) => return false,
            };
            if let Some((raw, mut content)) = catalogue {
                let index = page_index(&content, page);
                if let Some(idx) = index {
                    let mut changed = false;
                    if let Some(cpages) =
                        content.pointer_mut("/cPages").and_then(|v| v.as_object_mut())
                    {
                        // preserve sibling keys (xochitl keeps a CRDT-style
                        // timestamp there, same rule as apply_page_template)
                        match cpages.get_mut("lastOpened") {
                            Some(serde_json::Value::Object(obj)) => {
                                if obj.get("value").and_then(|v| v.as_str()) != Some(page) {
                                    obj.insert(
                                        "value".to_string(),
                                        serde_json::Value::String(page.to_string()),
                                    );
                                    changed = true;
                                }
                            }
                            _ => {
                                cpages.insert(
                                    "lastOpened".to_string(),
                                    serde_json::json!({ "value": page }),
                                );
                                changed = true;
                            }
                        }
                    }
                    if changed {
                        let Ok(json) = serde_json::to_string(&content) else {
                            return false;
                        };
                        // The current editor only re-reads paths named in the
                        // reload. Journal both files before replacing either.
                        if self.record_document_reload(doc, true).is_err() {
                            return false;
                        }
                        let write = atomic_write_checked(&content_path, json.as_bytes(), false, |_| {
                            verify_document_source(&meta_path, &current_meta)?;
                            verify_document_source(&content_path, &raw)
                        });
                        if let Err(error) = write {
                            if error.kind() != std::io::ErrorKind::WouldBlock {
                                eprintln!("cloud: could not write last-opened page for {doc}: {error}");
                            }
                            // Leave lastOpened old so the same web open can retry.
                            return false;
                        }
                        content_replaced = true;
                    }
                    last_opened_page = Some(idx);
                }
            }
        }
        // Re-read .metadata immediately before writing and merge only our two
        // fields, shrinking the read->write window so a concurrent xochitl save
        // of lastModified/version isn't reverted by our whole-file rewrite. If
        // xochitl advanced lastOpened past our value meanwhile, yield (max-register).
        let Ok(fresh_raw) = std::fs::read_to_string(&meta_path) else {
            return false;
        };
        let Ok(mut fresh) = serde_json::from_str::<serde_json::Value>(&fresh_raw) else {
            return false;
        };
        if !fresh.is_object() {
            return false; // non-object metadata: indexing would panic
        }
        if at_ms <= last_opened(&fresh) {
            return false; // a newer open (device or a racing write) landed
        }
        if !content_replaced && self.record_document_reload(doc, false).is_err() {
            return false;
        }
        if let Some(idx) = last_opened_page {
            fresh["lastOpenedPage"] = serde_json::Value::from(idx);
        }
        fresh["lastOpened"] = serde_json::Value::String(at_ms.to_string());
        // Bump `version` so xochitl adopts the refreshed metadata. Leave
        // lastModified untouched so opening the notebook does not reorder it.
        let ver = fresh.get("version").and_then(|v| v.as_u64()).unwrap_or(1);
        fresh["version"] = serde_json::Value::from(ver + 1);
        match serde_json::to_string(&fresh) {
            Ok(json) => replace_document_file(&meta_path, json.as_bytes(), &fresh_raw).is_ok(),
            Err(_) => false,
        }
    }

    /// Apply web-stamped name/parent registers regardless of local whole-doc
    /// lastModified (the stamp already won the cloud register; a local content
    /// edit must not veto a rename/move forever). Values only + version bump for
    /// xochitl's live re-read; lastModified NOT touched (applying a register is
    /// not a local edit, must not claim LWW recency on the next push).
    pub fn apply_doc_fields_stamped(
        &self,
        doc: &str,
        name: Option<&str>,
        parent: Option<&str>,
    ) -> std::io::Result<bool> {
        if !safe_id(doc) {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "unsafe document ID"));
        }
        let path = self.xochitl_dir.join(format!("{doc}.metadata"));
        let raw = std::fs::read_to_string(&path)?;
        let mut value: serde_json::Value = serde_json::from_str(&raw)?;
        if !value.is_object() {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "metadata is not an object"));
        }
        let mut changed = false;
        if let Some(n) = name {
            if !n.is_empty() && value.get("visibleName").and_then(|v| v.as_str()) != Some(n) {
                value["visibleName"] = serde_json::Value::String(n.to_string());
                changed = true;
            }
        }
        let destination = parent.filter(|p| value.get("parent").and_then(|v| v.as_str()) != Some(*p));
        if let Some(p) = destination {
            value["parent"] = serde_json::Value::String(p.to_owned());
            changed = true;
        }
        if !changed {
            return Ok(false);
        }
        bump_metadata_version(&mut value)?;
        self.write_cloud_metadata(doc, &path, &serde_json::to_vec(&value)?, &raw, destination)?;
        Ok(true)
    }

    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    pub(crate) fn paired_metadata_identity(&self, doc: &str) -> io::Result<(String, FileStamp)> {
        if !crate::stock_intake::uuid(doc) { return Err(io::Error::other("invalid native document ID")) }
        let path = self.xochitl_dir.join(format!("{doc}.metadata"));
        let named = ExistingPage::open(&path)?;
        let bytes = named.read()?;
        Ok((sha256_hex(&bytes), named.stamp.ok_or_else(|| io::Error::other("no native metadata stamp"))?))
    }

    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    pub(crate) fn apply_paired_parent(
        &self, doc: &str, source: &str, destination: &str, expected_sha256: &str,
        excluded: &HashSet<String>, authorize: impl Fn() -> bool,
        journal: impl FnOnce(String, FileStamp) -> io::Result<()>,
    ) -> io::Result<()> {
        use crate::stock_intake::uuid;
        if !uuid(doc) || source == destination || (!source.is_empty() && !uuid(source)) ||
            (!destination.is_empty() && !uuid(destination)) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid paired move"));
        }
        let locks = qt_lock::NotebookLocks::acquire(doc)?;
        let path = self.xochitl_dir.join(format!("{doc}.metadata"));
        let existing = ExistingPage::open(&path)?;
        let raw = existing.read()?;
        let mut meta = parse_inventory_object(&raw)?;
        let permitted = || authorize() && self.permitted_parent(doc, source, excluded)
            && self.permitted_parent(doc, destination, excluded);
        if sha256_hex(&raw) != expected_sha256 || meta["parent"].as_str() != Some(source) ||
            meta.get("deleted").is_some_and(|value| value.as_bool() != Some(false)) ||
            !matches!(meta["type"].as_str(), Some("DocumentType" | "CollectionType")) || !permitted() {
            return Err(io::Error::new(io::ErrorKind::WouldBlock, "paired move preimage changed"));
        }
        meta["parent"] = serde_json::Value::String(destination.to_owned());
        bump_metadata_version(&mut meta)?;
        let bytes = serde_json::to_vec(&meta)?;
        atomic_write_checked(&path, &bytes, true, |temp| {
            temp.set_permissions(existing.file.metadata()?.permissions())?;
            temp.sync_all()?;
            let stamp = FileStamp::from_metadata(&temp.metadata()?)
                .ok_or_else(|| io::Error::other("no staged metadata stamp"))?;
            journal(sha256_hex(&bytes), stamp)?;
            locks.verify()?;
            if existing.read()? != raw || !permitted() {
                return Err(io::Error::new(io::ErrorKind::WouldBlock, "paired move changed before install"));
            }
            Ok(())
        })
    }

    /// Move a locally-present doc to trash because a sibling device deleted it
    /// (cloud tombstone). LWW: only when the tombstone is newer than local
    /// lastModified, so a local edit after the delete revives the doc (edit
    /// beats delete, data-preserving). Trash (parent="trash"), not a hard
    /// delete: recoverable, matches xochitl's own delete flow. Unknown local
    /// freshness refuses.
    pub fn apply_doc_trash(&self, doc: &str, last_modified: u64) -> bool {
        if !safe_id(doc) {
            return false;
        }
        let path = self.xochitl_dir.join(format!("{doc}.metadata"));
        let Ok(raw) = std::fs::read_to_string(&path) else { return false };
        let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&raw) else {
            return false;
        };
        if !value.is_object() {
            return false;
        }
        if value.get("parent").and_then(|v| v.as_str()) == Some("trash") {
            return false; // already trashed
        }
        let local_lm: u64 = value
            .get("lastModified")
            .and_then(|v| v.as_str())
            .and_then(|s| s.parse().ok())
            .unwrap_or(u64::MAX);
        if last_modified <= local_lm {
            return false; // local is at least as new: keep it (edit wins)
        }
        value["parent"] = serde_json::Value::String("trash".to_string());
        value["lastModified"] = serde_json::Value::String(last_modified.to_string());
        let ver = value.get("version").and_then(|v| v.as_u64()).unwrap_or(1);
        value["version"] = serde_json::Value::from(ver + 1);
        match serde_json::to_string(&value) {
            Ok(json) => self.write_cloud_metadata(doc, &path, json.as_bytes(), &raw, None).is_ok(),
            Err(_) => false,
        }
    }

    fn touch_metadata(&self, doc: &str) {
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        self.touch_metadata_at(doc, now_ms);
    }

    fn touch_metadata_at(&self, doc: &str, now_ms: u64) {
        let path = self.xochitl_dir.join(format!("{doc}.metadata"));
        for _ in 0..3 {
            let Ok(raw) = std::fs::read_to_string(&path) else { return };
            let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&raw) else { return };
            if !value.is_object() {
                return; // non-object metadata: indexing would panic
            }
            let previous = &value["lastModified"];
            let previous_ms = previous
                .as_u64()
                .or_else(|| previous.as_str()?.parse().ok());
            let next_ms = previous_ms.map_or(now_ms, |previous_ms| {
                now_ms.max(previous_ms.saturating_add(1))
            });
            value["lastModified"] = serde_json::Value::String(next_ms.to_string());
            // The version bump is xochitl's live re-read signal: a bare field write
            // is inert until reload.
            let ver = value.get("version").and_then(|v| v.as_u64()).unwrap_or(1);
            value["version"] = serde_json::Value::from(ver + 1);
            let Ok(json) = serde_json::to_string(&value) else { return };
            if !replace_document_file(&path, json.as_bytes(), &raw)
                .is_err_and(|error| error.kind() == std::io::ErrorKind::WouldBlock)
            {
                return;
            }
        }
    }

    /// Update this page's hash entry in xochitl's .tree file so an open document
    /// detects the change on documentFinished. Byte-scan: the 32 replaced bytes
    /// should equal sha256 of the previous content (else log and still patch,
    /// xochitl may have raced us).
    fn patch_tree(
        &self,
        doc: &str,
        page: &str,
        old_hash: Option<&[u8; 32]>,
        new_hash: &[u8; 32],
        check_installed_page: Option<&dyn Fn() -> std::io::Result<()>>,
    ) -> std::io::Result<()> {
        let tree_path = self.tree_path();
        let mut tree = std::fs::read(&tree_path)?;
        let needle = format!("{doc}/{page}.rm");
        let needle = needle.as_bytes();

        let Some(idx) = find(&tree, needle) else {
            return Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "page path not in .tree",
            ));
        };
        let end = idx + needle.len();
        let mut hash_offset = None;
        for skip in 1..8 {
            let pos = end + skip;
            if pos + 1 < tree.len() && tree[pos] == 0x00 && tree[pos + 1] == 0x20 {
                hash_offset = Some(pos + 2);
                break;
            }
        }
        let Some(off) = hash_offset else {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "hash marker not found after page path",
            ));
        };
        if off + 32 > tree.len() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                ".tree truncated at hash",
            ));
        }
        let stored = &tree[off..off + 32];
        if stored == new_hash.as_slice() {
            return Ok(()); // already current (a prior patch or xochitl's own save)
        }
        if let Some(check) = check_installed_page {
            if !old_hash.is_some_and(|old| stored == old.as_slice()) {
                return Err(std::io::Error::new(std::io::ErrorKind::WouldBlock, ".tree does not match this install's predecessor"));
            }
            let mut next = tree.clone();
            next[off..off + 32].copy_from_slice(new_hash);
            return atomic_write_checked(&tree_path, &next, true, |_| {
                if std::fs::read(&tree_path).map_err(installed_page_disappeared)? != tree {
                    return Err(std::io::Error::new(std::io::ErrorKind::WouldBlock, ".tree changed during refresh"));
                }
                check()
            });
        }
        if let Some(old) = old_hash {
            if stored != old.as_slice() {
                // xochitl raced us (its save rewrote .tree). Aborting here would
                // permanently stall web->tablet delivery: the stored hash never
                // matches our expected old hash again, so every later pull skips
                // the patch. The entry is located by this page's own path in a
                // fresh .tree read, so replacing its 32 hash bytes is safe: log
                // and patch anyway.
                eprintln!(
                    "store: .tree hash for {doc}/{page} unexpected (xochitl raced); patching anyway"
                );
            }
        }
        tree[off..off + 32].copy_from_slice(new_hash);
        atomic_write(&tree_path, &tree)
    }
}

struct ExistingPage<'a> {
    path: &'a Path,
    directory: &'a Path,
    directory_identity: (u64, u64),
    stamp: Option<FileStamp>,
    file: std::fs::File,
}

impl<'a> ExistingPage<'a> {
    fn open(path: &'a Path) -> io::Result<Self> {
        use std::os::unix::fs::MetadataExt;
        let dir = path.parent().ok_or_else(|| io::Error::other("missing native notebook directory"))?;
        let directory = std::fs::symlink_metadata(dir)?;
        let file = std::fs::OpenOptions::new().read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(path)?;
        let meta = file.metadata()?;
        if !directory.is_dir() || !meta.is_file() || meta.nlink() != 1 || meta.len() > (32 << 20) {
            return Err(io::Error::other("invalid shared native page"));
        }
        let stamp = FileStamp::from_metadata(&meta);
        verify_installed_page_path(path, &stamp)?;
        Ok(Self {
            path,
            directory: dir,
            directory_identity: (directory.dev(), directory.ino()),
            stamp,
            file,
        })
    }

    fn read(&self) -> io::Result<Vec<u8>> {
        use std::os::unix::fs::{FileExt, MetadataExt};
        let dir = std::fs::symlink_metadata(self.directory)?;
        if !dir.is_dir() || (dir.dev(), dir.ino()) != self.directory_identity {
            return Err(io::Error::new(io::ErrorKind::WouldBlock, "native notebook directory changed"));
        }
        verify_installed_page_path(self.path, &self.stamp)?;
        let mut bytes = vec![0; self.file.metadata()?.len().min(32 << 20) as usize];
        self.file.read_exact_at(&mut bytes, 0)?;
        verify_installed_page_path(self.path, &self.stamp)?;
        Ok(bytes)
    }
}

fn verify_installed_page_path(path: &Path, stamp: &Option<FileStamp>) -> std::io::Result<()> {
    let named = std::fs::symlink_metadata(path).map_err(installed_page_disappeared)?;
    if !named.is_file() || FileStamp::from_metadata(&named).as_ref() != stamp.as_ref() {
        return Err(std::io::Error::new(std::io::ErrorKind::WouldBlock, "installed page changed during verification"));
    }
    Ok(())
}

fn installed_page_disappeared(error: std::io::Error) -> std::io::Error {
    if error.kind() == std::io::ErrorKind::NotFound {
        return std::io::Error::new(std::io::ErrorKind::WouldBlock, error);
    }
    error
}

/// Old and malformed content has no positive removal authority.
fn deleted_notebook_pages(content: &serde_json::Value) -> Vec<String> {
    let Some(pages) = content.pointer("/cPages/pages").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut seen = std::collections::HashSet::new();
    let mut deleted = Vec::new();
    for page in pages {
        let Some(id) = page
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|id| safe_id(id))
        else {
            return Vec::new();
        };
        if !seen.insert(id) {
            return Vec::new();
        }
        if let Some(value) = page.pointer("/deleted/value") {
            if value.as_u64() == Some(1) {
                deleted.push(id.to_string());
            }
        }
    }
    deleted
}

pub(crate) struct PdfCatalogue<'a> {
    pub page_count: u64,
    pub orientation: Orientation,
    pub zoom: Option<&'a ZoomInfo>,
}

fn list_pages(
    content: &serde_json::Value,
    dir: &Path,
    doc_id: &str,
) -> (Vec<PageEntry>, Option<bool>) {
    let is_pdf = content["fileType"] == "pdf";
    let mut verified = is_pdf;
    let mut ids = HashSet::new();
    let mut pages = Vec::new();
    let is_notebook = content.get("fileType").and_then(|v| v.as_str()) == Some("notebook");
    // Format v2: cPages.pages = [{id, template: {value}, redir: {value}, deleted?}]
    if let Some(arr) = content.pointer("/cPages/pages").and_then(|v| v.as_array()) {
        for p in arr {
            if let Some(deleted) = p.get("deleted") {
                match deleted["value"].as_i64() {
                    Some(1) => continue,
                    Some(0) => {}
                    _ => {
                        verified = false;
                        continue;
                    }
                }
            }
            if let Some(id) = p.get("id").and_then(|v| v.as_str()) {
                let template = p
                    .pointer("/template/value")
                    .and_then(|v| v.as_str())
                    .filter(|t| !t.is_empty())
                    .map(String::from);
                let redir = p.pointer("/redir/value").and_then(|v| v.as_i64());
                if !safe_id(id)
                    || !ids.insert(id)
                    || p.get("redir").is_some() && !matches!(redir, Some(-1..))
                {
                    verified = false;
                }
                let file_index = redir.and_then(|index| u64::try_from(index).ok());
                let native_index = if is_notebook {
                    p.pointer("/idx/value")
                        .and_then(|v| v.as_str())
                        .map(String::from)
                } else {
                    None
                };
                pages.push(PageEntry {
                    id: id.to_string(),
                    last_modified: modified_since_epoch(&dir.join(doc_id).join(format!("{id}.rm")))
                        .map(|d| d.as_secs()),
                    template,
                    file_index,
                    native_index,
                });
            } else {
                verified = false;
            }
        }
        return (pages, verified.then_some(true));
    }
    // Format v1: pages = ["uuid", ...]
    if let Some(arr) = content.get("pages").and_then(|v| v.as_array()) {
        // A v1 PDF with an inserted note or moved page has a display-to-source
        // redirection array. -1 denotes a notebook page with no PDF background.
        let redirections = content
            .get("redirectionPageMap")
            .filter(|map| !map.is_null());
        if content.get("cPages").is_some_and(|v| !v.is_null())
            || redirections
                .is_some_and(|map| map.as_array().is_none_or(|map| map.len() != arr.len()))
        {
            verified = false;
        }
        for (i, p) in arr.iter().enumerate() {
            if let Some(id) = p.as_str() {
                if !safe_id(id) || !ids.insert(id) {
                    verified = false;
                }
                let file_index = match redirections {
                    None => Some(i as u64),
                    Some(map) => match map.get(i).and_then(|value| value.as_i64()) {
                        Some(-1) => None,
                        Some(index @ 0..) => Some(index as u64),
                        _ => {
                            verified = false;
                            None
                        }
                    },
                };
                pages.push(PageEntry {
                    id: id.to_string(),
                    last_modified: modified_since_epoch(&dir.join(doc_id).join(format!("{id}.rm")))
                        .map(|d| d.as_secs()),
                    template: None,
                    file_index,
                    native_index: None,
                });
            } else {
                verified = false;
            }
        }
    } else {
        verified = false;
    }
    (pages, verified.then_some(true))
}

/// Index of a live page id in the doc's content (v2 cPages or v1 pages array),
/// counting only non-deleted pages — the value xochitl stores in metadata
/// lastOpenedPage. None when the page is absent or deleted.
fn page_index(content: &serde_json::Value, page: &str) -> Option<u64> {
    if let Some(arr) = content.pointer("/cPages/pages").and_then(|v| v.as_array()) {
        let mut idx: u64 = 0;
        for p in arr {
            if p.get("deleted").is_some_and(|reg| reg["value"].as_i64() != Some(0)) {
                continue;
            }
            if p.get("id").and_then(|v| v.as_str()) == Some(page) {
                return Some(idx);
            }
            idx += 1;
        }
        return None;
    }
    if let Some(arr) = content.get("pages").and_then(|v| v.as_array()) {
        return arr
            .iter()
            .position(|p| p.as_str() == Some(page))
            .map(|i| i as u64);
    }
    None
}

pub(crate) fn modified_since_epoch(path: &Path) -> Option<std::time::Duration> {
    std::fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|w| w == needle)
}

/// Write via temp file + fsync + atomic rename in the target directory.
pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    atomic_write_checked(path, bytes, false, |_| Ok(()))
}

fn replace_document_file(path: &Path, bytes: &[u8], original: &str) -> std::io::Result<()> {
    atomic_write_checked(path, bytes, false, |_| {
        // Read after both the reload marker and the prepared replacement have
        // been written. Keep a newer live edit if the source bytes changed.
        verify_document_source(path, original)
    })
}

fn read_inventory_file(path: &Path, limit: u64) -> io::Result<serde_json::Value> {
    parse_inventory_object(&read_inventory_bytes(path, limit)?)
}

fn read_inventory_bytes(path: &Path, limit: u64) -> io::Result<Vec<u8>> {
    let file = std::fs::OpenOptions::new().read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(path)?;
    let info = file.metadata()?;
    if !info.is_file() || info.len() > limit {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid native catalogue file"));
    }
    let mut bytes = Vec::new();
    (&file).take(limit + 1).read_to_end(&mut bytes)?;
    let stamp = FileStamp::from_metadata(&info);
    if stamp != FileStamp::from_metadata(&file.metadata()?) || stamp != FileStamp::from_metadata(&std::fs::symlink_metadata(path)?) {
        return Err(io::Error::new(io::ErrorKind::WouldBlock, "native catalogue file changed during read"));
    }
    if bytes.len() as u64 > limit {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "native catalogue file too large"));
    }
    Ok(bytes)
}

fn parse_inventory_object(bytes: &[u8]) -> io::Result<serde_json::Value> {
    let value: serde_json::Value = serde_json::from_slice(bytes)?;
    if !value.is_object() {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid native catalogue JSON"));
    }
    Ok(value)
}

fn verify_document_source(path: &Path, original: &str) -> std::io::Result<()> {
    if std::fs::read_to_string(path)? != original {
        return Err(std::io::Error::new(std::io::ErrorKind::WouldBlock, "native document changed during update"));
    }
    Ok(())
}

pub(crate) fn bump_metadata_version(value: &mut serde_json::Value) -> io::Result<()> {
    let version = value.get("version").and_then(|v| v.as_u64()).unwrap_or(1);
    value["version"] = serde_json::Value::from(version.checked_add(1)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "metadata version overflow"))?);
    Ok(())
}

pub(crate) fn atomic_write_durable(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    atomic_write_checked(path, bytes, true, |_| Ok(()))
}

fn install_new_file(path: &Path, bytes: &[u8], check: impl FnOnce() -> std::io::Result<()>) -> std::io::Result<()> {
    let directory = path.parent().ok_or_else(|| std::io::Error::other("missing parent"))?;
    let mut staged = tempfile::Builder::new()
        .permissions(std::fs::Permissions::from_mode(0o666))
        .tempfile_in(directory)?;
    staged.write_all(bytes)?;
    staged.as_file().sync_all()?;
    check()?;
    staged.persist_noclobber(path).map_err(|error| error.error)?;
    sync_directory(directory)
}

pub(crate) const DURABLE_TEMP_PREFIX: &str = ".weft-durable-";

#[cfg(test)]
static DIRECTORY_SYNC_FAILURES: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());

#[cfg(test)]
pub(crate) fn fail_directory_sync_once(dir: &Path) {
    DIRECTORY_SYNC_FAILURES.lock().unwrap().push(dir.to_path_buf());
}

pub(crate) fn sync_directory(dir: &Path) -> std::io::Result<()> {
    #[cfg(test)]
    {
        let mut failures = DIRECTORY_SYNC_FAILURES.lock().unwrap();
        if let Some(index) = failures.iter().position(|path| path == dir) {
            failures.swap_remove(index);
            return Err(std::io::Error::other("injected asset directory sync failure"));
        }
    }
    let dir = if dir.as_os_str().is_empty() { Path::new(".") } else { dir };
    std::fs::File::open(dir)?.sync_all()
}

fn atomic_write_checked<T>(
    path: &Path,
    bytes: &[u8],
    durable_directory: bool,
    check: impl FnOnce(&std::fs::File) -> std::io::Result<T>,
) -> std::io::Result<T> {
    let dir = path
        .parent()
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "no parent dir"))?;
    if durable_directory {
        let directory = if dir.as_os_str().is_empty() { Path::new(".") } else { dir };
        let mut temp = tempfile::Builder::new().prefix(DURABLE_TEMP_PREFIX).tempfile_in(directory)?;
        temp.write_all(bytes)?;
        temp.as_file().sync_all()?;
        let result = check(temp.as_file())?;
        temp.persist(path).map_err(|error| error.error)?;
        sync_directory(directory)?;
        return Ok(result);
    }
    let tmp = dir.join(format!(
        ".weft-tmp-{}",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("x")
    ));
    let checked = {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        check(&f)
    };
    let result = checked.inspect_err(|_| { let _ = std::fs::remove_file(&tmp); })?;
    std::fs::rename(&tmp, path)?;
    if let Ok(d) = std::fs::File::open(dir) {
        let _ = d.sync_all();
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    #[test]
    fn paired_parent_move_checks_the_original_file_and_destination() {
        use super::*;

        let directory = tempfile::tempdir().unwrap();
        let store = Store::new(directory.path().to_owned());
        let doc = "11634e42-50de-40a0-81a1-9fad0c648a2d";
        let destination = "8b0b5db3-9888-4898-a959-49de259c508d";
        let metadata = |id: &str| directory.path().join(format!("{id}.metadata"));
        let source = br#"{"type":"CollectionType","parent":"","visibleName":"Independent rename","version":3}"#;
        std::fs::write(metadata(doc), source).unwrap();
        std::fs::write(metadata(destination), format!(r#"{{"type":"CollectionType","parent":"{doc}"}}"#)).unwrap();
        std::fs::write(directory.path().join(".tree"), b"stock-owned").unwrap();
        let digest = sha256_hex(source);
        let excluded = HashSet::new();
        let attempt = |digest: &str| store.apply_paired_parent(doc, "", destination, digest, &excluded,
            || true, |_, _| panic!("unexpected metadata write"));
        assert_eq!(attempt(&digest).unwrap_err().kind(), io::ErrorKind::WouldBlock);
        std::fs::write(metadata(destination), br#"{"type":"CollectionType","parent":""}"#).unwrap();
        assert_eq!(attempt(&"0".repeat(64)).unwrap_err().kind(), io::ErrorKind::WouldBlock);

        let mut journal = None;
        store.apply_paired_parent(doc, "", destination, &digest, &excluded, || true, |sha, staged| {
            assert_eq!(std::fs::read(metadata(doc))?, source);
            journal = Some((sha, staged));
            Ok(())
        }).unwrap();
        let (hash, stamp) = store.paired_metadata_identity(doc).unwrap();
        let (expected, staged) = journal.unwrap();
        assert_eq!(hash, expected);
        assert!(stamp.installed_from(&staged));
        let result = read_inventory_file(&metadata(doc), 4 << 20).unwrap();
        assert_eq!(result["parent"], destination);
        assert_eq!(result["visibleName"], "Independent rename");
        assert_eq!(result["version"], 4);
        assert_eq!(std::fs::read(directory.path().join(".tree")).unwrap(), b"stock-owned");
    }
    use super::*;

    #[test]
    fn cloud_document_refresh_survives_restart_and_coalesces_changed_paths() {
        let root = tempfile::tempdir().unwrap();
        let native = root.path().join("native");
        let queue = root.path().join("document-reloads");
        std::fs::create_dir(&native).unwrap();
        let meta = native.join(format!("{DOC}.metadata"));
        let content = native.join(format!("{DOC}.content"));
        std::fs::write(&meta, br#"{"visibleName":"Old","lastModified":"1000"}"#).unwrap();
        std::fs::write(&content, serde_json::to_vec(&serde_json::json!({
            "cPages": {"pages": [{"id": PAGE, "template": {"value": "Blank"}}]},
        })).unwrap()).unwrap();
        let store = Store::new(native.clone()).with_document_reload_queue(queue.clone());
        assert!(store.apply_page_template(DOC, PAGE, "P Grid large", u64::MAX).unwrap());
        assert!(store.apply_doc_meta(DOC, Some("New"), Some(""), 2000));
        assert!(store.apply_last_opened(DOC, PAGE, 3000));
        drop(store);

        let restarted = Store::new(native).with_document_reload_queue(queue);
        let saved = std::fs::read(&meta).unwrap();
        assert!(!restarted.apply_doc_meta(DOC, Some("New"), Some(""), 2000));
        assert!(!restarted.apply_last_opened(DOC, PAGE, 3000));
        assert_eq!(std::fs::read(meta).unwrap(), saved);
        assert_eq!(restarted.pending_document_reloads().unwrap(), vec![(DOC.to_owned(), true)]);
        restarted.acknowledge_document_reload(DOC).unwrap();
        assert!(restarted.pending_document_reloads().unwrap().is_empty());
    }

    #[test]
    fn cloud_recency_journals_the_content_path_when_the_page_changes() {
        let root = tempfile::tempdir().unwrap();
        let queue = root.path().join("document-reloads");
        let meta = root.path().join(format!("{DOC}.metadata"));
        let content = root.path().join(format!("{DOC}.content"));
        let previous = "cccccccc-cccc-4ccc-accc-cccccccccccc";
        std::fs::write(&meta, br#"{"lastOpened":"1000","lastOpenedPage":0}"#).unwrap();
        std::fs::write(
            &content,
            serde_json::json!({
                "cPages": {
                    "pages": [{"id": previous}, {"id": PAGE}],
                    "lastOpened": {"timestamp": "1:1", "value": previous}
                },
            })
            .to_string(),
        )
        .unwrap();
        let store = Store::new(root.path().to_owned()).with_document_reload_queue(queue.clone());

        assert!(store.apply_last_opened(DOC, PAGE, 2000));
        let native: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&content).unwrap()).unwrap();
        assert_eq!(native["cPages"]["lastOpened"]["value"], PAGE);
        let native_meta: serde_json::Value =
            serde_json::from_slice(&std::fs::read(meta).unwrap()).unwrap();
        assert_eq!(native_meta["lastOpenedPage"], 1);
        let restarted = Store::new(root.path().to_owned()).with_document_reload_queue(queue);
        assert!(!restarted.apply_last_opened(DOC, PAGE, 2000));
        assert_eq!(
            restarted.pending_document_reloads().unwrap(),
            vec![(DOC.to_owned(), true)]
        );

        restarted.acknowledge_document_reload(DOC).unwrap();
        assert!(restarted.apply_last_opened(DOC, PAGE, 3000));
        assert_eq!(
            restarted.pending_document_reloads().unwrap(),
            vec![(DOC.to_owned(), false)]
        );
    }

    #[test]
    fn cloud_recency_retries_a_failed_content_replacement_at_the_same_stamp() {
        let root = tempfile::tempdir().unwrap();
        let queue = root.path().join("document-reloads");
        let meta = root.path().join(format!("{DOC}.metadata"));
        let content = root.path().join(format!("{DOC}.content"));
        let blocked = root.path().join(format!(".weft-tmp-{DOC}.content"));
        let original_meta = br#"{"lastOpened":"1000","lastOpenedPage":0}"#;
        let original_content =
            serde_json::json!({"cPages": {"pages": [{"id": PAGE}], "lastOpened": {"value": "old"}}})
                .to_string();
        std::fs::write(&meta, original_meta).unwrap();
        std::fs::write(&content, original_content.as_bytes()).unwrap();
        std::fs::create_dir(&blocked).unwrap();
        let store = Store::new(root.path().to_owned()).with_document_reload_queue(queue);

        assert!(!store.apply_last_opened(DOC, PAGE, 2000));
        assert_eq!(std::fs::read(&meta).unwrap(), original_meta);
        assert_eq!(std::fs::read_to_string(&content).unwrap(), original_content);
        assert_eq!(
            store.pending_document_reloads().unwrap(),
            vec![(DOC.to_owned(), true)]
        );

        // Even if the first reload was dispatched, the unchanged metadata
        // register lets an identical web-open event retry the content write.
        store.acknowledge_document_reload(DOC).unwrap();
        std::fs::remove_dir(blocked).unwrap();
        assert!(store.apply_last_opened(DOC, PAGE, 2000));
        let native: serde_json::Value =
            serde_json::from_slice(&std::fs::read(content).unwrap()).unwrap();
        assert_eq!(native["cPages"]["lastOpened"]["value"], PAGE);
        let native_meta: serde_json::Value =
            serde_json::from_slice(&std::fs::read(meta).unwrap()).unwrap();
        assert_eq!(native_meta["lastOpened"], "2000");
        assert_eq!(
            store.pending_document_reloads().unwrap(),
            vec![(DOC.to_owned(), true)]
        );
    }

    #[test]
    fn cloud_recency_keeps_the_stamp_when_the_notebook_catalogue_is_unavailable() {
        let root = tempfile::tempdir().unwrap();
        let queue = root.path().join("document-reloads");
        let meta = root.path().join(format!("{DOC}.metadata"));
        let content = root.path().join(format!("{DOC}.content"));
        let original_meta =
            br#"{"type":"DocumentType","lastOpened":"1000","lastOpenedPage":0}"#;
        std::fs::write(&meta, original_meta).unwrap();
        let store = Store::new(root.path().to_owned()).with_document_reload_queue(queue);
        let expect_held = || {
            assert!(!store.apply_last_opened(DOC, PAGE, 2000));
            assert_eq!(std::fs::read(&meta).unwrap(), original_meta);
            assert!(store.pending_document_reloads().unwrap().is_empty());
        };

        expect_held(); // missing during notebook materialization
        std::fs::create_dir(&content).unwrap();
        expect_held(); // IsADirectory
        std::fs::remove_dir(&content).unwrap();
        for invalid in [b"\xff".as_slice(), b"{", b"[]"] {
            std::fs::write(&content, invalid).unwrap();
            expect_held();
        }

        let restored =
            serde_json::json!({"cPages": {"pages": [{"id": PAGE}], "lastOpened": {"value": "old"}}});
        std::fs::write(&content, restored.to_string()).unwrap();
        assert!(store.apply_last_opened(DOC, PAGE, 2000));
        let native: serde_json::Value =
            serde_json::from_slice(&std::fs::read(content).unwrap()).unwrap();
        assert_eq!(native["cPages"]["lastOpened"]["value"], PAGE);
        assert_eq!(
            store.pending_document_reloads().unwrap(),
            vec![(DOC.to_owned(), true)]
        );
    }

    #[test]
    fn cloud_recency_keeps_metadata_only_updates_for_legacy_and_deleted_pages() {
        let root = tempfile::tempdir().unwrap();
        let queue = root.path().join("document-reloads");
        let meta = root.path().join(format!("{DOC}.metadata"));
        let content = root.path().join(format!("{DOC}.content"));
        let folder = "bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb";
        let folder_meta = root.path().join(format!("{folder}.metadata"));
        std::fs::write(&meta, br#"{"type":"DocumentType","lastOpened":"1000"}"#).unwrap();
        std::fs::write(&folder_meta, br#"{"type":"CollectionType","lastOpened":"1000"}"#)
            .unwrap();
        let store = Store::new(root.path().to_owned()).with_document_reload_queue(queue);
        let legacy = serde_json::json!({"pages": ["old", PAGE]}).to_string();
        std::fs::write(&content, &legacy).unwrap();

        assert!(store.apply_last_opened(DOC, PAGE, 2000));
        let first: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&meta).unwrap()).unwrap();
        assert_eq!(first["lastOpenedPage"], 1);
        assert_eq!(std::fs::read_to_string(&content).unwrap(), legacy);
        assert_eq!(
            store.pending_document_reloads().unwrap(),
            vec![(DOC.to_owned(), false)]
        );
        store.acknowledge_document_reload(DOC).unwrap();

        let deleted = serde_json::json!({
            "cPages":{"pages":[{"id": PAGE, "deleted": {"value": 1}}]}
        })
        .to_string();
        std::fs::write(&content, &deleted).unwrap();
        assert!(store.apply_last_opened(DOC, PAGE, 3000));
        let second: serde_json::Value =
            serde_json::from_slice(&std::fs::read(meta).unwrap()).unwrap();
        assert_eq!(second["lastOpened"], "3000");
        assert_eq!(second["lastOpenedPage"], 1);
        assert_eq!(std::fs::read_to_string(content).unwrap(), deleted);
        assert_eq!(
            store.pending_document_reloads().unwrap(),
            vec![(DOC.to_owned(), false)]
        );
        store.acknowledge_document_reload(DOC).unwrap();

        assert!(store.apply_last_opened(folder, PAGE, 3000));
        assert_eq!(
            store.pending_document_reloads().unwrap(),
            vec![(folder.to_owned(), false)]
        );
    }

    #[test]
    fn cloud_document_metadata_does_not_commit_without_its_refresh_marker() {
        let root = tempfile::tempdir().unwrap();
        let queue = root.path().join("blocked");
        std::fs::write(&queue, b"not a directory").unwrap();
        let meta = root.path().join(format!("{DOC}.metadata"));
        let content = root.path().join(format!("{DOC}.content"));
        let original = br#"{"visibleName":"Old","lastModified":"1000"}"#;
        std::fs::write(&meta, original).unwrap();
        let original_content = serde_json::json!({
            "cPages": {"pages": [{"id": PAGE}], "lastOpened": {"value": "earlier"}},
        }).to_string();
        std::fs::write(&content, &original_content).unwrap();
        let store = Store::new(root.path().to_owned()).with_document_reload_queue(queue);

        assert!(!store.apply_doc_meta(DOC, Some("New"), Some(""), 2000));
        assert!(!store.apply_last_opened(DOC, PAGE, 3000));
        let new_doc = "bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb";
        let page = PageEntry {
            id: PAGE.to_owned(),
            last_modified: None,
            template: None,
            file_index: None,
            native_index: None,
        };
        assert!(!store.create_notebook(new_doc, "New", "", 2000, &[page]));
        assert_eq!(std::fs::read(meta).unwrap(), original);
        assert_eq!(std::fs::read_to_string(content).unwrap(), original_content);
        assert!(!root.path().join(new_doc).exists());
        assert!(!root.path().join(format!("{new_doc}.content")).exists());
    }

    #[test]
    fn cloud_document_publish_leaves_newer_native_bytes_in_place() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("document.metadata");
        std::fs::write(&path, "newer native write").unwrap();

        let error = replace_document_file(&path, b"relay write", "old native bytes").unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::WouldBlock);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "newer native write");

        let store = Store::new(directory.path().into());
        let error = store.publish_document_metadata("document", "", b"new", || Ok(()))
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "newer native write");

        assert!(store.create_folder("folder", "Folder", ""));
        let folder = directory.path().join("folder.metadata");
        let error = store.publish_document_metadata("child", "folder", b"new", || {
            std::fs::remove_file(&folder)
        }).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::WouldBlock);
        assert!(!directory.path().join("child.metadata").exists());

        let error = store.write_cloud_metadata(
            "document", &path, b"moved", "newer native write", Some("folder"),
        ).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::WouldBlock);
        assert_eq!(std::fs::read_to_string(path).unwrap(), "newer native write");
    }

    #[test]
    fn native_deleted_pages_need_explicit_registers_in_a_complete_v2_catalogue() {
        let content = |pages| serde_json::json!({"cPages": {"pages": pages}});
        assert_eq!(deleted_notebook_pages(&content(serde_json::json!([
            {"id":"confirmed","deleted":{"value":1}},
            {"id":"false","deleted":{"value":0}},
            {"id":"bool","deleted":{"value":true}},
            {"id":"live"}
        ]))), vec!["confirmed"]);
        for invalid in [
            serde_json::json!([{"id":"confirmed","deleted":{"value":1}}, {}]),
            serde_json::json!([{"id":"confirmed","deleted":{"value":1}}, {"id":"confirmed"}]),
        ] {
            assert!(deleted_notebook_pages(&content(invalid)).is_empty());
        }
        assert!(deleted_notebook_pages(&serde_json::json!({"pages":["legacy"]})).is_empty());
    }

    #[test]
    fn touch_metadata_advances_recency_even_when_the_clock_does_not() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::new(tmp.path().to_path_buf());
        let metadata = tmp.path().join(format!("{DOC}.metadata"));
        let mut observed = Vec::new();
        for (previous, clock) in [
            (serde_json::json!("100"), 100),
            (serde_json::json!(200), 100),
            (serde_json::json!("100"), 300),
        ] {
            let before = serde_json::json!({
                "lastModified": previous, "version": 8, "visibleName": "Notebook"
            });
            std::fs::write(&metadata, serde_json::to_vec(&before).unwrap()).unwrap();
            store.touch_metadata_at(DOC, clock);
            let after: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&metadata).unwrap()).unwrap();
            observed.push(after["lastModified"].as_str().unwrap().to_owned());
            assert_eq!(after["version"], 9);
            assert_eq!(after["visibleName"], "Notebook");
        }
        assert_eq!(observed, ["101", "201", "300"]);
    }


    use tempfile::TempDir;

    const DOC: &str = "11111111-1111-4111-a111-111111111111";
    const PAGE: &str = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";

    fn store() -> (TempDir, Store) {
        let dir = TempDir::new().unwrap();
        let xochitl = dir.path().join("xochitl");
        std::fs::create_dir_all(&xochitl).unwrap();
        let s = Store::new(xochitl);
        (dir, s)
    }

    #[tokio::test]
    async fn cas_create_update_stale() {
        let (_tmp, store) = store();

        // create: empty base on a missing page, doc dir auto-created
        let rev1 = store.write_page(DOC, PAGE, "", b"v1").await.unwrap();
        assert_eq!(rev1, sha256_hex(b"v1"));
        let (bytes, rev) = store.read_page(DOC, PAGE).unwrap();
        assert_eq!(bytes, b"v1");
        assert_eq!(rev, rev1);

        // update with the correct base
        let rev2 = store.write_page(DOC, PAGE, &rev1, b"v2").await.unwrap();
        assert_eq!(rev2, sha256_hex(b"v2"));

        // stale base -> StaleRevision carrying the CURRENT revision
        match store.write_page(DOC, PAGE, &rev1, b"v3").await {
            Err(WriteError::StaleRevision { current }) => assert_eq!(current, rev2),
            other => panic!("expected StaleRevision, got {other:?}"),
        }
        // and the losing write must not have landed
        assert_eq!(store.read_page(DOC, PAGE).unwrap().0, b"v2");

        // empty base on an EXISTING page is also stale (create-only semantics)
        assert!(matches!(
            store.write_page(DOC, PAGE, "", b"v3").await,
            Err(WriteError::StaleRevision { .. })
        ));
    }

    #[tokio::test]
    async fn write_page_patches_tree_and_touches_metadata() {
        let (_tmp, store) = store();
        std::fs::write(
            store.xochitl_dir.join(format!("{DOC}.metadata")),
            r#"{"visibleName":"T","parent":"","type":"DocumentType","lastModified":"1000","deleted":false}"#,
        )
        .unwrap();

        // seed page v1 (no .tree yet: patch is skipped, write still succeeds)
        let rev1 = store.write_page(DOC, PAGE, "", b"v1").await.unwrap();

        // synthetic .tree: <path> <junk> 0x00 0x20 <32-byte hash of v1>
        let mut tree = Vec::new();
        tree.extend_from_slice(b"HEADER");
        tree.extend_from_slice(format!("{DOC}/{PAGE}.rm").as_bytes());
        tree.extend_from_slice(&[0x01, 0x00, 0x20]);
        tree.extend_from_slice(&Sha256::digest(b"v1"));
        tree.extend_from_slice(b"TRAILER");
        std::fs::write(store.xochitl_dir.join(".tree"), &tree).unwrap();

        store.write_page(DOC, PAGE, &rev1, b"v2").await.unwrap();

        let patched = std::fs::read(store.xochitl_dir.join(".tree")).unwrap();
        let expect: [u8; 32] = Sha256::digest(b"v2").into();
        let off = tree.len() - 32 - b"TRAILER".len();
        assert_eq!(&patched[off..off + 32], &expect);
        // everything around the hash untouched
        assert_eq!(&patched[..off], &tree[..off]);
        assert_eq!(&patched[off + 32..], b"TRAILER");

        // lastModified bumped past the seed value
        let meta: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(store.xochitl_dir.join(format!("{DOC}.metadata"))).unwrap(),
        )
        .unwrap();
        let last: u64 = meta["lastModified"].as_str().unwrap().parse().unwrap();
        assert!(last > 1000);

        // no temp files left behind
        let leftovers: Vec<_> = std::fs::read_dir(store.xochitl_dir.join(DOC))
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(".weft-tmp"))
            .collect();
        assert!(leftovers.is_empty());
    }

    #[test]
    fn apply_doc_meta_lww_rename_and_move() {
        let (_tmp, store) = store();
        let mpath = store.xochitl_dir.join(format!("{DOC}.metadata"));
        std::fs::write(
            &mpath,
            r#"{"visibleName":"Old","parent":"","type":"DocumentType","lastModified":"1000","deleted":false,"version":2}"#,
        )
        .unwrap();
        let read = || -> serde_json::Value {
            serde_json::from_str(&std::fs::read_to_string(&mpath).unwrap()).unwrap()
        };

        assert!(store.create_folder("folder1", "First folder", ""));
        // newer cloud edit: rename + move applies, lastModified adopted, version bumped
        assert!(store.apply_doc_meta(DOC, Some("New"), Some("folder1"), 2000));
        let m = read();
        assert_eq!(m["visibleName"], "New");
        assert_eq!(m["parent"], "folder1");
        assert_eq!(m["lastModified"], "2000");
        assert_eq!(m["version"], 3);

        // older cloud edit: ignored (LWW keeps local)
        assert!(!store.apply_doc_meta(DOC, Some("Stale"), Some("x"), 1500));
        assert_eq!(read()["visibleName"], "New");

        // newer timestamp but identical name/parent: no churn
        assert!(!store.apply_doc_meta(DOC, Some("New"), Some("folder1"), 9999));
        assert_eq!(read()["lastModified"], "2000");

        // A rename can succeed while the destination is missing. When it
        // materializes, the same relay timestamp can still apply the move.
        assert!(store.apply_doc_meta(DOC, Some("Renamed"), Some("folder2"), 3000));
        assert_eq!(read()["parent"], "folder1");
        assert_eq!(read()["lastModified"], "2000");
        assert!(store.create_folder("folder2", "Second folder", ""));
        assert!(store.apply_doc_meta(DOC, Some("Renamed"), Some("folder2"), 3000));
        assert_eq!(read()["parent"], "folder2");
        assert_eq!(read()["visibleName"], "Renamed");

        // unknown doc is never created
        assert!(!store.apply_doc_meta("ffffffff-ffff-4fff-afff-ffffffffffff", Some("Ghost"), Some(""), 5000));
        assert!(!store
            .xochitl_dir
            .join("ffffffff-ffff-4fff-afff-ffffffffffff.metadata")
            .exists());
    }

    #[test]
    fn apply_last_opened_is_a_max_register_bumps_version_keeps_last_modified() {
        let (_tmp, store) = store();
        let mpath = store.xochitl_dir.join(format!("{DOC}.metadata"));
        std::fs::write(
            &mpath,
            r#"{"visibleName":"T","parent":"","type":"DocumentType","lastModified":"1000","lastOpened":"5000","lastOpenedPage":0,"version":2,"deleted":false}"#,
        )
        .unwrap();
        std::fs::write(
            store.xochitl_dir.join(format!("{DOC}.content")),
            format!(
                r#"{{"formatVersion":2,"cPages":{{"lastOpened":{{"timestamp":"1:7","value":"p1"}},"pages":[
                    {{"id":"p1"}},
                    {{"id":"dead","deleted":{{"value":1}}}},
                    {{"id":"{PAGE}"}}
                ]}}}}"#
            ),
        )
        .unwrap();
        let read = |name: &str| -> serde_json::Value {
            serde_json::from_str(
                &std::fs::read_to_string(store.xochitl_dir.join(name)).unwrap(),
            )
            .unwrap()
        };

        // older or equal web open: local wins (max-register)
        assert!(!store.apply_last_opened(DOC, PAGE, 4000));
        assert!(!store.apply_last_opened(DOC, PAGE, 5000));
        assert_eq!(read(&format!("{DOC}.metadata"))["lastOpened"], "5000");

        // newer web open: applied; page pointer follows; version BUMPED (so
        // xochitl reflects it under "Last opened" sort — device-verified); but
        // lastModified UNTOUCHED (an open is a read, not an edit, so it must
        // not surface under the default "Last modified" sort)
        assert!(store.apply_last_opened(DOC, PAGE, 9000));
        let m = read(&format!("{DOC}.metadata"));
        assert_eq!(m["lastOpened"], "9000");
        assert_eq!(m["lastOpenedPage"], 1); // deleted page not counted
        assert_eq!(m["version"], 3); // was 2, bumped
        assert_eq!(m["lastModified"], "1000"); // NOT touched
        let c = read(&format!("{DOC}.content"));
        assert_eq!(c["cPages"]["lastOpened"]["value"], PAGE);
        // xochitl's sibling timestamp survives the value swap
        assert_eq!(c["cPages"]["lastOpened"]["timestamp"], "1:7");

        // self-healing convergence: xochitl clobbers the register back; the
        // next tick re-applies the same cloud value
        let mut clobbered = read(&format!("{DOC}.metadata"));
        clobbered["lastOpened"] = serde_json::Value::String("5000".into());
        std::fs::write(&mpath, serde_json::to_string(&clobbered).unwrap()).unwrap();
        assert!(store.apply_last_opened(DOC, PAGE, 9000));
        assert_eq!(read(&format!("{DOC}.metadata"))["lastOpened"], "9000");

        // absent local lastOpened = never opened locally: any real open wins;
        // a doc with no version field gets one (unwrap_or(1)+1 = 2)
        std::fs::write(
            &mpath,
            r#"{"visibleName":"T","parent":"","type":"DocumentType","lastModified":"1000","deleted":false}"#,
        )
        .unwrap();
        assert!(store.apply_last_opened(DOC, PAGE, 100));
        assert_eq!(read(&format!("{DOC}.metadata"))["version"], 2);

        // unknown page: the register still moves, pointers stay put
        let before = read(&format!("{DOC}.content"));
        assert!(store.apply_last_opened(DOC, "bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb", 9500));
        assert_eq!(read(&format!("{DOC}.metadata"))["lastOpened"], "9500");
        assert_eq!(read(&format!("{DOC}.content")), before);

        // unknown doc is never created
        assert!(!store.apply_last_opened("ffffffff-ffff-4fff-afff-ffffffffffff", PAGE, 9999));
        assert!(!store
            .xochitl_dir
            .join("ffffffff-ffff-4fff-afff-ffffffffffff.metadata")
            .exists());
    }

    #[test]
    fn list_documents_reads_last_opened() {
        let (_tmp, store) = store();
        std::fs::write(
            store.xochitl_dir.join("d1.metadata"),
            r#"{"visibleName":"N","parent":"","type":"DocumentType","lastModified":"5","lastOpened":"777","deleted":false}"#,
        )
        .unwrap();
        std::fs::write(store.xochitl_dir.join("d1.content"), r#"{"pages":["a"]}"#).unwrap();
        let docs = store.list_documents();
        assert_eq!(docs[0].last_opened, Some(777));
    }

    #[test]
    fn apply_doc_meta_refuses_when_local_lastmodified_unknown() {
        let (_tmp, store) = store();
        let mpath = store.xochitl_dir.join(format!("{DOC}.metadata"));
        // a doc with no parseable lastModified: freshness unknown -> never apply
        std::fs::write(
            &mpath,
            r#"{"visibleName":"Old","parent":"","type":"DocumentType","deleted":false}"#,
        )
        .unwrap();
        assert!(!store.apply_doc_meta(DOC, Some("New"), Some("f"), 9_999_999_999_999));
        let m: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&mpath).unwrap()).unwrap();
        assert_eq!(m["visibleName"], "Old");
    }

    #[tokio::test]
    async fn tree_patch_self_heals_on_hash_mismatch() {
        let (_tmp, store) = store();
        let rev1 = store.write_page(DOC, PAGE, "", b"v1").await.unwrap();

        // .tree claims a DIFFERENT previous hash (xochitl raced us once):
        // patch must still self-heal, else delivery stalls forever.
        let mut tree = Vec::new();
        tree.extend_from_slice(format!("{DOC}/{PAGE}.rm").as_bytes());
        tree.extend_from_slice(&[0x01, 0x00, 0x20]);
        tree.extend_from_slice(&Sha256::digest(b"something-else"));
        std::fs::write(store.xochitl_dir.join(".tree"), &tree).unwrap();

        store.write_page(DOC, PAGE, &rev1, b"v2").await.unwrap();
        assert_eq!(store.read_page(DOC, PAGE).unwrap().0, b"v2");
        // the index SELF-HEALS: the entry now carries sha256(v2)
        let patched = std::fs::read(store.xochitl_dir.join(".tree")).unwrap();
        let off = patched.len() - 32;
        assert_eq!(&patched[off..], Sha256::digest(b"v2").as_slice());
    }

    #[test]
    fn list_documents_v2_content() {
        let (_tmp, store) = store();
        let meta = |name: &str, parent: &str, kind: &str, deleted: bool| {
            format!(
                r#"{{"visibleName":"{name}","parent":"{parent}","type":"{kind}","lastModified":"5","deleted":{deleted}}}"#
            )
        };
        let x = &store.xochitl_dir;
        std::fs::write(x.join("f1.metadata"), meta("Folder", "", "CollectionType", false)).unwrap();
        std::fs::write(x.join("d1.metadata"), meta("Notes", "f1", "DocumentType", false)).unwrap();
        std::fs::write(
            x.join("d1.content"),
            r#"{"formatVersion":2,"cPages":{"lastOpened":{"value":"p2"},"pages":[
                {"id":"p1","template":{"value":"P Lines small"}},
                {"id":"p2","template":{"value":"Blank"}},
                {"id":"gone","deleted":{"value":1}}
            ]}}"#,
        )
        .unwrap();
        std::fs::write(x.join("trashed.metadata"), meta("Gone", "trash", "DocumentType", false)).unwrap();
        std::fs::write(x.join("deleted.metadata"), meta("Del", "", "DocumentType", true)).unwrap();
        std::fs::write(x.join("pdf1.metadata"), meta("Paper", "", "DocumentType", false)).unwrap();
        std::fs::write(
            x.join("pdf1.content"),
            r#"{"fileType":"pdf","formatVersion":2,"cPages":{"pages":[{"id":"q1","redir":{"value":3}}]}}"#,
        )
        .unwrap();

        let mut docs = store.list_documents();
        docs.sort_by(|a, b| a.id.cmp(&b.id));
        let ids: Vec<_> = docs.iter().map(|d| d.id.as_str()).collect();
        assert_eq!(ids, vec!["d1", "f1", "pdf1"]); // trash + deleted excluded

        let d1 = &docs[0];
        assert_eq!(d1.kind, "notebook");
        assert_eq!(d1.parent, "f1");
        assert_eq!(d1.last_opened_page.as_deref(), Some("p2"));
        let page_ids: Vec<_> = d1.pages.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(page_ids, vec!["p1", "p2"]); // deleted page excluded
        assert_eq!(d1.pages[0].template.as_deref(), Some("P Lines small"));
        assert_eq!(d1.pages[1].template.as_deref(), Some("Blank"));

        assert_eq!(docs[1].kind, "folder");

        let pdf = &docs[2];
        assert_eq!(pdf.kind, "pdf");
        assert_eq!(pdf.pages[0].file_index, Some(3));
    }

    #[test]
    fn rejects_path_traversal_segments() {
        let (_tmp, store) = store();
        for bad in ["..", "../etc", "a/b", "a\\b", "..%2f", ""] {
            // the literal "/" and ".." are what we must reject in fs segments
            assert!(store.read_page(bad, "p").is_none(), "read_page allowed {bad}");
            assert!(store.read_page("d", bad).is_none(), "read_page allowed {bad}");
        }
    }

    #[tokio::test]
    async fn write_page_rejects_traversal() {
        let (_tmp, store) = store();
        assert!(store.write_page("../../tmp/pwned", "evil", "", b"x").await.is_err());
    }

    #[test]
    fn asset_filename_allowlist() {
        assert!(valid_asset_filename("5f80365d-972e-415d-8030-6f4dee13ac92.png"));
        assert!(valid_asset_filename("photo_1.jpg"));
        assert!(valid_asset_filename("a.jpeg"));
        assert!(!valid_asset_filename("../../etc/passwd.png"));
        assert!(!valid_asset_filename("a/b.png"));
        assert!(!valid_asset_filename("x.svg"));
        assert!(!valid_asset_filename(".png"));
        assert!(!valid_asset_filename("noext"));
        assert!(!valid_asset_filename(&format!("{}.png", "a".repeat(65))));
    }

    #[test]
    fn only_interpretable_pdf_catalogues_prove_the_native_source_indexes() {
        let (dir, _) = store();
        let pages = |value: serde_json::Value| {
            let (pages, verified) = list_pages(&value, dir.path(), "doc");
            (
                pages.into_iter().map(|p| p.file_index).collect::<Vec<_>>(),
                verified,
            )
        };
        let legacy = serde_json::json!({"fileType":"pdf","pages":["p1","note","p2"]});
        let mut source = legacy.clone();
        source["redirectionPageMap"] = serde_json::json!([1, -1, 0]);
        assert_eq!(
            pages(source.clone()),
            (vec![Some(1), None, Some(0)], Some(true))
        );
        assert_eq!(pages(legacy), (vec![Some(0), Some(1), Some(2)], Some(true)));
        for map in [
            serde_json::json!([1, null, 0]),
            serde_json::json!([1, -3]),
            serde_json::json!("bad"),
        ] {
            source["redirectionPageMap"] = map;
            let (mapped, verified) = pages(source.clone());
            assert_eq!(verified, None);
            assert_eq!(mapped[1], None);
        }
        let mut current = serde_json::json!({"fileType":"pdf","cPages":{"pages":[
            {"id":"b","redir":{"value":2},"deleted":{"value":0}},{"id":"gone","deleted":{"value":1}},{"id":"insert"}
        ]}});
        assert_eq!(pages(current.clone()), (vec![Some(2), None], Some(true)));
        current["cPages"]["pages"][0]["redir"] = serde_json::json!({});
        assert_eq!(pages(current.clone()), (vec![None, None], None));
        current["cPages"]["pages"][0]["redir"] = serde_json::json!({"value":0});
        current["cPages"]["pages"][2]["id"] = "b".into();
        assert_eq!(pages(current).1, None);
    }

    #[test]
    fn list_documents_v1_pages_array() {
        let (_tmp, store) = store();
        std::fs::write(
            store.xochitl_dir.join("old.metadata"),
            r#"{"visibleName":"Old","parent":"","type":"DocumentType","deleted":false}"#,
        )
        .unwrap();
        std::fs::write(store.xochitl_dir.join("old.content"), r#"{"pages":["a","b"]}"#).unwrap();

        let docs = store.list_documents();
        assert_eq!(docs.len(), 1);
        let pages = &docs[0].pages;
        assert_eq!(pages.len(), 2);
        // v1: fileIndex is the position in the array
        assert_eq!(pages[0].file_index, Some(0));
        assert_eq!(pages[1].file_index, Some(1));
    }
}

#[cfg(test)]
mod template_tests {
    use super::*;
    use tempfile::TempDir;

    const DOC: &str = "11111111-1111-4111-a111-111111111111";
    const PAGE: &str = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";

    fn empty_store() -> (TempDir, Store) {
        let dir = TempDir::new().unwrap();
        let xochitl = dir.path().join("xochitl");
        std::fs::create_dir_all(&xochitl).unwrap();
        let s = Store::new(xochitl);
        (dir, s)
    }

    fn store_with_doc(local_lm: u64) -> (TempDir, Store) {
        let dir = TempDir::new().unwrap();
        let xochitl = dir.path().join("xochitl");
        std::fs::create_dir_all(&xochitl).unwrap();
        std::fs::write(
            xochitl.join(format!("{DOC}.metadata")),
            format!(r#"{{"visibleName":"Doc","parent":"","lastModified":"{local_lm}","version":3}}"#),
        )
        .unwrap();
        // v2 content: one live page with an existing template object carrying
        // a generation timestamp (xochitl's shape) + one deleted page.
        std::fs::write(
            xochitl.join(format!("{DOC}.content")),
            format!(
                r#"{{"formatVersion":2,"cPages":{{"pages":[
                    {{"id":"{PAGE}","template":{{"timestamp":"1:2","value":"Blank"}}}},
                    {{"id":"dead-page","deleted":{{"value":1}},"template":{{"value":"Blank"}}}}
                ]}}}}"#
            ),
        )
        .unwrap();
        (dir, Store::new(xochitl))
    }

    fn read_json(dir: &TempDir, name: &str) -> serde_json::Value {
        serde_json::from_str(
            &std::fs::read_to_string(dir.path().join("xochitl").join(name)).unwrap(),
        )
        .unwrap()
    }

    #[test]
    fn newer_cloud_edit_applies_and_preserves_the_timestamp() {
        let (dir, s) = store_with_doc(1000);
        assert!(s.apply_page_template(DOC, PAGE, "P Grid large", 2000).unwrap());
        let content = read_json(&dir, &format!("{DOC}.content"));
        let entry = &content["cPages"]["pages"][0];
        assert_eq!(entry["template"]["value"], "P Grid large");
        // xochitl's generation marker survives the edit
        assert_eq!(entry["template"]["timestamp"], "1:2");
        // metadata bumped so xochitl reloads + the next push carries fresh LWW
        let meta = read_json(&dir, &format!("{DOC}.metadata"));
        let lm: u64 = meta["lastModified"].as_str().unwrap().parse().unwrap();
        assert!(lm > 1000);
    }

    #[test]
    fn stale_or_equal_cloud_edit_is_refused() {
        let (dir, s) = store_with_doc(5000);
        assert!(!s.apply_page_template(DOC, PAGE, "P Grid large", 5000).unwrap());
        assert!(!s.apply_page_template(DOC, PAGE, "P Grid large", 4000).unwrap());
        let content = read_json(&dir, &format!("{DOC}.content"));
        assert_eq!(content["cPages"]["pages"][0]["template"]["value"], "Blank");
    }

    #[test]
    fn same_value_is_a_noop_without_metadata_bump() {
        let (dir, s) = store_with_doc(1000);
        assert!(!s.apply_page_template(DOC, PAGE, "Blank", 2000).unwrap());
        let meta = read_json(&dir, &format!("{DOC}.metadata"));
        assert_eq!(meta["lastModified"], "1000");
    }

    #[test]
    fn unknown_doc_page_and_deleted_pages_are_never_touched() {
        let (dir, s) = store_with_doc(1000);
        assert!(s.apply_page_template("22222222-2222-4222-a222-222222222222", PAGE, "X", 2000).is_err());
        assert!(s.apply_page_template(DOC, "bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb", "X", 2000).is_err());
        assert!(s.apply_page_template(DOC, "dead-page", "X", 2000).is_err());
        let content = read_json(&dir, &format!("{DOC}.content"));
        assert_eq!(content["cPages"]["pages"][1]["template"]["value"], "Blank");
    }

    #[test]
    fn v1_content_without_cpages_is_refused() {
        let (dir, s) = store_with_doc(1000);
        std::fs::write(
            dir.path().join("xochitl").join(format!("{DOC}.content")),
            format!(r#"{{"pages":["{PAGE}"]}}"#),
        )
        .unwrap();
        assert!(s.apply_page_template(DOC, PAGE, "P Grid large", 2000).is_err());
    }

    #[test]
    fn page_without_a_template_object_gets_one() {
        let (dir, s) = store_with_doc(1000);
        std::fs::write(
            dir.path().join("xochitl").join(format!("{DOC}.content")),
            format!(r#"{{"formatVersion":2,"cPages":{{"pages":[{{"id":"{PAGE}"}}]}}}}"#),
        )
        .unwrap();
        assert!(s.apply_page_template(DOC, PAGE, "P Lines small", 2000).unwrap());
        let content = read_json(&dir, &format!("{DOC}.content"));
        assert_eq!(content["cPages"]["pages"][0]["template"]["value"], "P Lines small");
    }

    fn replica_page(id: &str, template: &str) -> PageEntry {
        PageEntry {
            id: id.into(),
            last_modified: None,
            template: Some(template.into()),
            file_index: None,
            native_index: None,
        }
    }

    #[test]
    fn create_notebook_round_trips_through_list_documents() {
        let (_dir, s) = empty_store();
        assert!(s.create_notebook(DOC, "My Notes", "", 1234, &[replica_page(PAGE, "Blank")]));
        // idempotent: a second create is a no-op (doc already exists)
        assert!(!s.create_notebook(DOC, "My Notes", "", 1234, &[replica_page(PAGE, "Blank")]));
        let docs = s.list_documents();
        let d = docs.iter().find(|d| d.id == DOC).expect("notebook listed");
        assert_eq!(d.name, "My Notes");
        assert_eq!(d.kind, "notebook");
        assert_eq!(d.parent, "");
        assert_eq!(d.pages.len(), 1);
        assert_eq!(d.pages[0].id, PAGE);
        // the daemon's own parser resolves the cover to the first page
        assert_eq!(d.cover_page.as_deref(), Some(PAGE));
        assert_eq!(d.pages[0].template.as_deref(), Some("Blank"));
    }

    #[test]
    fn notebook_catalogue_is_not_published_until_the_complete_content_is_written() {
        let (dir, s) = empty_store();
        let pages = [replica_page(PAGE, "Blank"), replica_page("second", "P Grid large")];
        let duplicate = [pages[0].clone(), pages[0].clone()];
        assert!(!s.create_notebook(DOC, "Notebook", "", 42, &duplicate));
        let obstructed = dir.path().join("xochitl").join(format!(".weft-tmp-{DOC}.content"));
        std::fs::create_dir(&obstructed).unwrap();
        assert!(!s.create_notebook(DOC, "Notebook", "", 42, &pages));
        assert!(s.list_documents().is_empty());
        std::fs::remove_dir(obstructed).unwrap();

        assert!(s.create_notebook(DOC, "Notebook", "", 42, &pages));
        let content = read_json(&dir, &format!("{DOC}.content"));
        assert_eq!(content["pageCount"], 2);
        assert_eq!(content["cPages"]["pages"][0]["idx"]["value"], "ba");
        assert_eq!(content["cPages"]["pages"][1]["idx"]["value"], "bb");
        let doc = s.list_documents().pop().unwrap();
        assert_eq!(doc.last_modified, Some(42));
        assert_eq!(doc.pages[0].id, PAGE);
        assert_eq!(doc.pages[1].id, "second");
    }

    #[test]
    fn create_notebook_with_template_surfaces_it() {
        let (_dir, s) = empty_store();
        let create = || s.create_notebook(DOC, "Grid", "folder1", 1234, &[replica_page(PAGE, "P Grid large")]);
        assert!(!create());
        assert!(s.create_folder("folder1", "Projects", ""));

        // A retry after a partial prior publication uses the latest catalogue.
        let content_path = s.xochitl_dir.join(format!("{DOC}.content"));
        let (_, older_content) = Store::document_catalogue(
            "Grid", "folder1", 1234, &[replica_page(PAGE, "Blank")], None,
        ).unwrap();
        std::fs::write(&content_path, older_content.to_string()).unwrap();
        assert!(create());
        let docs = s.list_documents();
        let d = docs.iter().find(|d| d.id == DOC).unwrap();
        assert_eq!(d.parent, "folder1");
        assert_eq!(d.pages[0].template.as_deref(), Some("P Grid large"));
    }

    #[test]
    fn create_folder_round_trips_as_a_collection() {
        let (_dir, s) = empty_store();
        assert!(!s.create_folder(DOC, "Projects", "folder1"));
        assert!(!s.create_folder(DOC, "Projects", "trash"));
        let partial = s.xochitl_dir.join(format!("{DOC}.content"));
        std::fs::write(&partial, b"partly published notebook").unwrap();
        assert!(!s.create_folder(DOC, "Projects", ""));
        assert_eq!(std::fs::read(&partial).unwrap(), b"partly published notebook");
        std::fs::remove_file(partial).unwrap();
        assert!(s.create_folder(DOC, "Projects", ""));
        assert!(!s.create_folder(DOC, "Projects", "")); // idempotent
        let docs = s.list_documents();
        let d = docs.iter().find(|d| d.id == DOC).expect("folder listed");
        assert_eq!(d.name, "Projects");
        assert_eq!(d.kind, "folder");
        assert!(d.pages.is_empty());
    }

    #[test]
    fn created_metadata_matches_real_device_schema() {
        // xochitl only LISTS a doc whose .metadata is the exact real shape:
        // has new/source, and NONE of the pending-sync flags (device-verified).
        let (dir, s) = empty_store();
        assert!(s.create_folder(DOC, "F", ""));
        let meta: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(dir.path().join("xochitl").join(format!("{DOC}.metadata"))).unwrap(),
        )
        .unwrap();
        assert_eq!(meta["type"], "CollectionType");
        assert_eq!(meta["new"], false);
        assert_eq!(meta["source"], "");
        for junk in ["deleted", "synced", "modified", "metadatamodified", "version"] {
            assert!(meta.get(junk).is_none(), "folder .metadata must NOT carry {junk}");
        }
        let page = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
        assert!(s.create_notebook(
            "22222222-2222-4222-a222-222222222222",
            "N",
            "",
            1234,
            &[replica_page(page, "Blank")],
        ));
        let nm: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(dir.path().join("xochitl").join("22222222-2222-4222-a222-222222222222.metadata")).unwrap(),
        )
        .unwrap();
        assert_eq!(nm["type"], "DocumentType");
        assert_eq!(nm["new"], false);
        assert_eq!(nm["source"], "");
        for junk in ["deleted", "synced", "modified", "metadatamodified", "version"] {
            assert!(nm.get(junk).is_none(), "notebook .metadata must NOT carry {junk}");
        }
    }

    #[test]
    fn create_refuses_unsafe_ids_and_never_clobbers() {
        let (_dir, s) = empty_store();
        assert!(!s.create_notebook("../evil", "x", "", 1234, &[replica_page(PAGE, "Blank")]));
        assert!(!s.create_folder("a/b", "x", ""));
        // an existing doc is never overwritten by create_*
        assert!(s.create_folder(DOC, "First", ""));
        assert!(!s.create_notebook(DOC, "Second", "", 1234, &[replica_page(PAGE, "Blank")]));
        let docs = s.list_documents();
        assert_eq!(docs.iter().find(|d| d.id == DOC).unwrap().name, "First");
    }
}
