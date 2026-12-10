use super::*;
use crate::native_capture::rename_new_between;
use crate::stock_broker::PageNotifications;
use crate::store::{
    atomic_write_durable, sync_directory, valid_asset_filename, Orientation, PageEntry,
    PdfCatalogue, StagedCreation, ZoomInfo,
};
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::fs::File;
use std::io::Write;

const LIST: &str = "/api/paired/creations";
pub(super) const MANIFEST_LIMIT: usize = 2 << 20;
pub(super) const PAGE_LIMIT: u64 = 32 << 20;
pub(super) const BUNDLE_LIMIT: u64 = recovery::STORAGE_LIMIT;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Document {
    id: String,
    name: String,
    parent: String,
    #[serde(rename = "type")]
    kind: String,
    last_modified: serde_json::Value,
    created_time: Option<serde_json::Value>,
    last_opened: Option<serde_json::Value>,
    last_opened_page: Option<String>,
    cover_page: Option<String>,
    #[serde(default)]
    pages: Vec<PageEntry>,
    #[serde(default)]
    orientation: Orientation,
    zoom: Option<ZoomInfo>,
    imported_pdf_page_count: Option<u64>,
    imported_pdf_sha256: Option<String>,
}

#[derive(Deserialize)]
struct Page {
    id: String,
    sha256: String,
    assets: Vec<recovery::AssetDigest>,
}

#[derive(Deserialize)]
struct Source {
    sha256: String,
    size: u64,
}

#[derive(Deserialize)]
struct Offer {
    document: Document,
    pages: Vec<Page>,
    source: Option<Source>,
}

#[derive(Deserialize, Serialize)]
struct Pending {
    etag: String,
    parent: String,
    files: StagedCreation,
    #[serde(default)]
    publish_started: bool,
    #[serde(default)]
    published: bool,
    editor_notified: bool,
}

pub(super) struct Relay<'a> {
    client: &'a reqwest::Client,
    config: &'a CloudConfig,
    revision: &'a str,
    scope: String,
}

impl<'a> Relay<'a> {
    pub(super) fn new(client: &'a reqwest::Client, config: &'a CloudConfig, revision: &'a str, excluded: &HashSet<String>) -> io::Result<Self> {
        Ok(Self { client, config, revision, scope: catalogue_scope_digest(excluded)? })
    }
    fn get(&self, path: &str) -> reqwest::RequestBuilder {
        self.client
            .get(format!("{}{path}", self.config.url))
            .header("x-device-token", &self.config.token)
    }

    pub(super) fn offer(&self, path: &str) -> reqwest::RequestBuilder {
        self.get(path)
            .header(INVENTORY_BASE, self.revision)
            .header(CATALOGUE_SCOPE, &self.scope)
    }
}

#[derive(Default)]
pub(super) struct Creations {
    after: Option<String>,
    resume_after: Option<String>,
}

pub(super) fn prepare(directory: &Path) -> io::Result<()> {
    crate::stock_observer::private_directory(directory)?;
    // Hidden downloads have not been given to the native store yet.
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        if entry.file_type()?.is_dir()
            && entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.starts_with(".incoming-"))
        {
            fs::remove_dir_all(entry.path())?;
        }
    }
    Ok(())
}

impl Creations {
    pub(super) async fn advance(
        &mut self,
        store: &Store,
        link: &PageNotifications,
        client: &reqwest::Client,
        config: &CloudConfig,
        revision: &str,
        directory: &Path,
        excluded: &HashSet<String>,
        may_stage: &impl Fn() -> bool,
        same_pairing: &impl Fn() -> bool,
    ) -> io::Result<bool> {
        let relay = Relay::new(client, config, revision, excluded)?;
        let mut pending = fs::read_dir(directory)?
            .filter_map(Result::ok)
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|id| uuid(id))
            .collect::<Vec<_>>();
        pending.sort_unstable();
        for doc in after(&pending, self.resume_after.as_deref()).take(4) {
            self.resume_after = Some(doc.clone());
            if let Err(error) =
                resume(&relay, store, link, directory, doc, excluded, same_pairing).await
            {
                if error.kind() != io::ErrorKind::WouldBlock {
                    eprintln!("paired creation recovery: {error}");
                }
            }
        }

        let reply = relay.offer(LIST).send().await.map_err(io::Error::other)?;
        if !reply.status().is_success() {
            return Ok(false);
        }
        #[derive(Deserialize)]
        struct Catalogue {
            documents: Vec<String>,
        }
        let Some(mut catalogue) = bounded_json::<Catalogue>(reply, MANIFEST_LIMIT).await else {
            return Ok(false);
        };
        catalogue
            .documents
            .retain(|doc| uuid(doc) && !excluded.contains(doc));
        for doc in after(&catalogue.documents, self.after.as_deref()).take(4) {
            self.after = Some(doc.clone());
            if occupied(&directory.join(doc))? || !store.paired_document_paths_absent(doc)? {
                continue;
            }
            let Some(ready) = link.ready().await else {
                return Ok(false);
            };
            if !may_stage()
                || !ready.editor.is_current()
                || !ready
                    .install
                    .as_ref()
                    .is_some_and(|permit| permit.is_current())
            {
                return Ok(false);
            }
            if stage(&relay, store, directory, doc, excluded, may_stage).await? {
                resume(&relay, store, link, directory, doc, excluded, same_pairing).await?;
                return Ok(true);
            }
        }
        Ok(false)
    }
}

pub(super) fn after<'a>(documents: &'a [String], previous: Option<&str>) -> impl Iterator<Item = &'a String> {
    let start = previous
        .and_then(|previous| documents.iter().position(|id| id == previous))
        .map_or(0, |index| index + 1);
    documents.iter().cycle().skip(start).take(documents.len())
}

async fn stage(
    relay: &Relay<'_>,
    store: &Store,
    directory: &Path,
    doc: &str,
    excluded: &HashSet<String>,
    same_pairing: &impl Fn() -> bool,
) -> io::Result<bool> {
    let reply = relay
        .offer(&format!("{LIST}/{doc}"))
        .send()
        .await
        .map_err(io::Error::other)?;
    if !reply.status().is_success() {
        return Ok(false);
    }
    let Some((etag, offer)) = decode_offer::<Offer>(reply).await? else { return Ok(false); };
    if offer.document.id != doc
        || !store.permitted_parent(doc, &offer.document.parent, excluded)
        || !same_pairing()
    {
        return Ok(false);
    }
    let Some((metadata, content)) = offer.catalogue() else {
        return Ok(false);
    };
    let root = File::open(directory)?;
    // A sealed attempt is kept until the stock request returns. Cap space even
    // if a predecessor cannot be withdrawn because its local files changed.
    let mut remaining = BUNDLE_LIMIT.saturating_sub(resident_bytes(directory, 0)?);
    let stage = tempfile::Builder::new()
        .prefix(".incoming-")
        .tempdir_in(directory)?;
    let path = stage.path();
    if let Some(content) = content.as_ref() {
        let book = path.join("book");
        fs::create_dir(&book)?;
        for page in &offer.pages {
            if !same_pairing() {
                return Ok(false);
            }
            let base = format!("/api/documents/{doc}/pages/{}", page.id);
            download(
                relay,
                &format!("{base}/rm"),
                &book.join(format!("{}.rm", page.id)),
                &page.sha256,
                PAGE_LIMIT,
                None,
                &root,
                &mut remaining,
            )
            .await?;
            if !page.assets.is_empty() {
                let assets = book.join(&page.id);
                fs::create_dir(&assets)?;
                for asset in &page.assets {
                    download(
                        relay,
                        &format!("{base}/assets/{}", asset.name),
                        &assets.join(&asset.name),
                        &asset.sha256,
                        MAX_ASSET_BYTES as u64,
                        None,
                        &root,
                        &mut remaining,
                    )
                    .await?;
                }
                sync_directory(&assets)?;
            }
        }
        sync_directory(&book)?;
        atomic_write_durable(&path.join("content"), &serde_json::to_vec(content)?)?;
    }
    if let Some(source) = &offer.source {
        download(
            relay,
            &format!("/api/documents/{doc}/file"),
            &path.join("source"),
            &source.sha256,
            MAX_SOURCE_BYTES,
            Some(source.size),
            &root,
            &mut remaining,
        )
        .await?;
    }
    atomic_write_durable(&path.join("metadata"), &serde_json::to_vec(&metadata)?)?;
    let pending = Pending {
        etag,
        parent: offer.document.parent,
        files: StagedCreation::record(path, content.is_some(), offer.source.is_some())?,
        publish_started: false,
        published: false,
        editor_notified: false,
    };
    atomic_write_durable(&path.join("pending.json"), &serde_json::to_vec(&pending)?)?;
    if !same_pairing() {
        return Ok(false);
    }
    rename_new_between(
        &root,
        path.file_name().ok_or_else(unavailable)?,
        &root,
        OsStr::new(doc),
    )?;
    root.sync_all()?;
    Ok(true)
}

impl Offer {
    fn catalogue(&self) -> Option<(serde_json::Value, Option<serde_json::Value>)> {
        let doc = &self.document;
        if doc.name.trim().is_empty() || (!doc.parent.is_empty() && !uuid(&doc.parent)) {
            return None;
        }
        let last_modified = epoch(&doc.last_modified)?;
        let (mut metadata, mut content) = match doc.kind.as_str() {
            "folder" if self.source.is_none() && self.pages.is_empty() && doc.pages.is_empty() => (
                serde_json::json!({"type": "CollectionType", "parent": doc.parent, "visibleName": doc.name,
                    "new": false, "pinned": false, "source": ""}),
                None,
            ),
            "notebook" | "pdf" => {
                if self.pages.len() != doc.pages.len()
                    || self.pages.iter().zip(&doc.pages).any(|(page, entry)| {
                        let mut names = HashSet::new();
                        page.id != entry.id
                            || !uuid(&page.id)
                            || !recovery::is_digest(&page.sha256)
                            || page.assets.iter().any(|asset| {
                                !valid_asset_filename(&asset.name)
                                    || !recovery::is_digest(&asset.sha256)
                                    || !names.insert(asset.name.to_ascii_lowercase())
                            })
                    })
                {
                    return None;
                }
                let pdf = if let Some(source) = &self.source {
                    let count = doc.imported_pdf_page_count?;
                    if doc.kind != "pdf"
                        || !recovery::is_digest(&source.sha256)
                        || !(1..=MAX_SOURCE_BYTES).contains(&source.size)
                        || doc.imported_pdf_sha256.as_ref() != Some(&source.sha256)
                        || !(1..=650).contains(&count)
                        || doc
                            .pages
                            .iter()
                            .any(|page| page.file_index.is_some_and(|index| index >= count))
                    {
                        return None;
                    }
                    Some(PdfCatalogue {
                        page_count: count,
                        orientation: doc.orientation,
                        zoom: doc.zoom.as_ref(),
                    })
                } else if doc.kind == "notebook"
                    && doc.pages.iter().all(|page| page.file_index.is_none())
                {
                    None
                } else {
                    return None;
                };
                let (metadata, mut content) = Store::document_catalogue(
                    &doc.name,
                    &doc.parent,
                    last_modified,
                    &doc.pages,
                    pdf,
                )?;
                if let Some(source) = &self.source {
                    content["sizeInBytes"] = source.size.to_string().into();
                }
                (metadata, Some(content))
            }
            _ => return None,
        };
        metadata["createdTime"] = doc
            .created_time
            .as_ref()
            .and_then(epoch)
            .unwrap_or(last_modified)
            .to_string()
            .into();
        metadata["lastModified"] = last_modified.to_string().into();
        if let Some(content) = content.as_mut() {
            metadata["lastOpened"] = doc
                .last_opened
                .as_ref()
                .and_then(epoch)
                .unwrap_or(last_modified)
                .to_string()
                .into();
            content["orientation"] = serde_json::json!(doc.orientation);
            let page_position = |id: &str| doc.pages.iter().position(|page| page.id == id);
            if let Some(index) = doc.cover_page.as_deref().and_then(page_position) {
                content["coverPageNumber"] = index.into();
            }
            if let Some(index) = doc.last_opened_page.as_deref().and_then(page_position) {
                metadata["lastOpenedPage"] = index.into();
                content["cPages"]["lastOpened"]["value"] = doc.pages[index].id.clone().into();
            }
        }
        Some((metadata, content))
    }
}

async fn resume(
    relay: &Relay<'_>,
    store: &Store,
    link: &PageNotifications,
    directory: &Path,
    doc: &str,
    excluded: &HashSet<String>,
    same_pairing: &impl Fn() -> bool,
) -> io::Result<()> {
    let stage = directory.join(doc);
    let record = stage.join("pending.json");
    let Some(mut pending) = publication::read_json::<Pending>(&record, 4096)? else {
        return Ok(());
    };
    let Some(ready) = link.ready().await else {
        return Ok(());
    };
    let permit = || {
        same_pairing()
            && link.is_live()
            && ready.editor.is_current()
            && ready
                .install
                .as_ref()
                .is_some_and(|permit| permit.is_current())
    };
    if !permit() {
        return Ok(());
    }
    let live_metadata = store.xochitl_dir.join(format!("{doc}.metadata"));
    // The private metadata source can disappear only through the last
    // rename. Xochitl may already have rewritten the installed metadata.
    let consumed_metadata =
        pending.publish_started && !occupied(&stage.join("metadata"))? && occupied(&live_metadata)?;
    if !pending.published && !consumed_metadata && !pending.files.is_published(store, doc) {
        if occupied(&live_metadata)? {
            return complete(&stage, directory, &permit);
        }
        let confirmed = relay
            .offer(&format!("{LIST}/{doc}"))
            .header("if-match", &pending.etag)
            .send()
            .await
            .map_err(io::Error::other)?;
        match confirmed.status() {
            reqwest::StatusCode::PRECONDITION_FAILED => {
                if !pending.files.is_private(doc, &stage) {
                    pending.files.withdraw(store, doc, &stage, &permit)?;
                }
                return complete(&stage, directory, &permit);
            }
            reqwest::StatusCode::OK if tag(&confirmed).as_ref() == Some(&pending.etag) => (),
            _ => return Ok(()),
        }
        if !permit() {
            return Ok(());
        }
        pending.publish_started = true;
        atomic_write_durable(&record, &serde_json::to_vec(&pending)?)?;
        pending
            .files
            .publish(store, doc, &pending.parent, &stage, excluded, permit)?;
    }
    if !pending.published {
        sync_directory(&store.xochitl_dir)?;
        pending.published = true;
        atomic_write_durable(&record, &serde_json::to_vec(&pending)?)?;
    }
    let still_current = || permit() && store.paired_document_is_live(doc, excluded);
    if !pending.editor_notified {
        if !matches!(
            tokio::time::timeout(
                Duration::from_secs(2),
                link.editor_metadata(doc, &still_current)
            )
            .await,
            Ok(Ok(()))
        ) {
            return Ok(());
        }
        pending.editor_notified = true;
        atomic_write_durable(&record, &serde_json::to_vec(&pending)?)?;
    }
    if matches!(
        tokio::time::timeout(Duration::from_secs(3), link.stock(doc, still_current)).await,
        Ok(Ok(()))
    ) {
        complete(&stage, directory, &permit)?;
    }
    Ok(())
}

pub(super) fn complete(stage: &Path, directory: &Path, permit: impl FnOnce() -> bool) -> io::Result<()> {
    if permit() {
        fs::remove_dir_all(stage)?;
        sync_directory(directory)?;
    }
    Ok(())
}

pub(super) async fn download(
    relay: &Relay<'_>,
    url: &str,
    path: &Path,
    expected: &str,
    limit: u64,
    size: Option<u64>,
    directory: &File,
    remaining: &mut u64,
) -> io::Result<()> {
    let limit = limit.min(*remaining);
    let mut reply = relay
        .get(url)
        .timeout(Duration::from_secs(60))
        .send()
        .await
        .map_err(io::Error::other)?;
    if reply.status() != reqwest::StatusCode::OK
        || !reply
            .headers()
            .get(PAIRED_INBOX)
            .is_some_and(|value| value == "1")
        || reply.content_length().is_some_and(|len| len > limit)
    {
        return Err(unavailable());
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    let mut hash = Sha256::new();
    let mut written = 0u64;
    while let Some(chunk) = reply.chunk().await.map_err(io::Error::other)? {
        written += chunk.len() as u64;
        if written > limit || free_bytes(directory)? <= STOCK_FREE_RESERVE + chunk.len() as u64 {
            return Err(unavailable());
        }
        file.write_all(&chunk)?;
        hash.update(chunk);
    }
    if written == 0
        || size.is_some_and(|size| size != written)
        || hex::encode(hash.finalize()) != expected
    {
        return Err(unavailable());
    }
    file.sync_all()?;
    *remaining -= written;
    Ok(())
}

pub(super) async fn decode_offer<T: serde::de::DeserializeOwned>(reply: reqwest::Response) -> io::Result<Option<(String, T)>> {
    let Some(etag) = tag(&reply) else { return Ok(None); };
    let Some(body) = bounded_body(reply, MANIFEST_LIMIT).await else { return Ok(None); };
    if etag != format!("\"{}\"", crate::store::sha256_hex(&body)) { return Ok(None); }
    Ok(Some((etag, serde_json::from_slice(&body)?)))
}

pub(super) fn tag(reply: &reqwest::Response) -> Option<String> {
    let value = reply.headers().get("etag")?.to_str().ok()?;
    recovery::is_digest(value.strip_prefix('"')?.strip_suffix('"')?).then(|| value.to_owned())
}

fn epoch(value: &serde_json::Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_str()?.parse().ok())
        .filter(|value| *value != 0)
}

fn occupied(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

pub(super) fn resident_bytes(path: &Path, depth: usize) -> io::Result<u64> {
    if depth > 3 {
        return Err(unavailable());
    }
    let mut bytes = 0u64;
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let info = fs::symlink_metadata(entry.path())?;
        bytes = bytes.saturating_add(if info.is_dir() {
            resident_bytes(&entry.path(), depth + 1)?
        } else {
            info.len()
        });
    }
    Ok(bytes)
}

fn unavailable() -> io::Error {
    io::Error::new(
        io::ErrorKind::WouldBlock,
        "paired creation payload unavailable",
    )
}
