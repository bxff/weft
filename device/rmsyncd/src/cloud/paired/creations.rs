use super::*;
use crate::native_capture::rename_new_between;
use crate::stock_broker::{
    CreationProof, EditorCreationPermit, PageNotifications, PageReadiness, StockCreations,
};
use crate::store::{
    atomic_write_durable, sync_directory, valid_asset_filename, Orientation, PageEntry,
    PdfCatalogue, StagedCreation, ZoomInfo,
};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs::File;
use std::io::Write;

const LIST: &str = "/api/paired/creations";
pub(super) const MANIFEST_LIMIT: usize = 2 << 20;
pub(super) const PAGE_LIMIT: u64 = 32 << 20;
pub(crate) const BUNDLE_LIMIT: u64 = recovery::STORAGE_LIMIT;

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
    ancestors: Option<Vec<String>>,
}

#[derive(Deserialize, Serialize)]
struct Pending {
    etag: String,
    parent: String,
    files: StagedCreation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ancestors: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pages: BTreeMap<String, String>,
    #[serde(default)]
    publish_started: bool,
    #[serde(default)]
    published: bool,
    editor_notified: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
enum EditorReceipt {
    Installed { claim: String, etag: String },
    Claim(String),
}

impl EditorReceipt {
    fn claim(&self) -> &str {
        match self {
            Self::Installed { claim, .. } | Self::Claim(claim) => claim,
        }
    }
}

#[derive(Clone, Copy)]
pub(super) enum Destination<'a> {
    Shared(&'a PageNotifications),
    First {
        link: &'a PageNotifications,
        receipts: &'a Path,
        retained: &'a HashSet<String>,
        stock: Option<&'a StockCreations>,
    },
}

enum Readiness {
    Shared(PageReadiness),
    First(EditorCreationPermit),
}

impl Readiness {
    fn permits(&self) -> bool {
        match self {
            Self::Shared(ready) => {
                ready.editor.is_current()
                    && ready
                        .install
                        .as_ref()
                        .is_some_and(|permit| permit.is_current())
            }
            Self::First(permit) => permit.is_current(),
        }
    }
}

impl<'a> Destination<'a> {
    fn link(self) -> &'a PageNotifications {
        match self {
            Self::Shared(link) | Self::First { link, .. } => link,
        }
    }

    fn first(self) -> bool {
        matches!(self, Self::First { .. })
    }

    async fn readiness(self) -> Option<Readiness> {
        match self {
            Self::Shared(link) => link.ready().await.map(Readiness::Shared),
            Self::First { link, .. } => link.first_creation().await.map(Readiness::First),
        }
    }
}

pub(super) struct Relay<'a> {
    client: &'a reqwest::Client,
    config: &'a CloudConfig,
    revision: &'a str,
    scope: String,
    first: bool,
    bootstrap: bool,
}

impl<'a> Relay<'a> {
    pub(super) fn new(
        client: &'a reqwest::Client,
        config: &'a CloudConfig,
        revision: &'a str,
        excluded: &HashSet<String>,
    ) -> io::Result<Self> {
        Ok(Self {
            client,
            config,
            revision,
            scope: catalogue_scope_digest(excluded)?,
            first: false,
            bootstrap: false,
        })
    }
    fn get(&self, path: &str) -> reqwest::RequestBuilder {
        self.client
            .get(format!("{}{path}", self.config.url))
            .header("x-device-token", &self.config.token)
    }

    pub(super) fn offer(&self, path: &str) -> reqwest::RequestBuilder {
        let request = self
            .get(path)
            .header(INVENTORY_BASE, self.revision)
            .header(CATALOGUE_SCOPE, &self.scope);
        if self.first {
            request.header(
                "x-weft-first-delivery",
                if self.bootstrap && path == LIST {
                    "bootstrap"
                } else {
                    "1"
                },
            )
        } else {
            request
        }
    }

    fn accepts(&self, response: &reqwest::Response) -> bool {
        !self.first
            || response
                .headers()
                .get("x-weft-first-delivery")
                .is_some_and(|header| header == "1")
    }
}

#[derive(Default)]
pub(super) struct Creations {
    after: Option<String>,
    resume_after: Option<String>,
    first_baseline: Option<HashSet<String>>,
    deferred_after: Option<String>,
    blocked_after: Option<String>,
}

pub(crate) fn prepare(directory: &Path) -> io::Result<()> {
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
    pub(super) fn ready_stock(
        &self,
        queue: &StockCreations,
        config: &CloudConfig,
        excluded: &HashSet<String>,
        retained: &HashSet<String>,
    ) -> io::Result<Vec<String>> {
        let Some(baseline) = &self.first_baseline else {
            return Ok(Vec::new());
        };
        queue.ready(excluded, |doc| {
            !known_before(config, doc, retained, baseline)
        })
    }

    pub(super) async fn advance(
        &mut self,
        store: &Store,
        destination: Destination<'_>,
        client: &reqwest::Client,
        config: &CloudConfig,
        revision: &str,
        directory: &Path,
        excluded: &HashSet<String>,
        may_stage: &impl Fn() -> bool,
        same_pairing: &impl Fn() -> bool,
    ) -> io::Result<bool> {
        let mut relay = Relay::new(client, config, revision, excluded)?;
        relay.first = destination.first();
        let baseline_path = directory.join("first-baseline-v1.json");
        if relay.first && self.first_baseline.is_none() {
            self.first_baseline = publication::read_json(&baseline_path, MANIFEST_LIMIT)?;
        }
        relay.bootstrap = relay.first && self.first_baseline.is_none();
        let mut pending = fs::read_dir(directory)?
            .filter_map(Result::ok)
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|id| uuid(id))
            .collect::<Vec<_>>();
        pending.sort_unstable();
        for doc in after(&pending, self.resume_after.as_deref())
            .filter(|_| !relay.bootstrap)
            .take(4)
        {
            self.resume_after = Some(doc.clone());
            if let Err(error) = resume(
                &relay,
                store,
                destination,
                directory,
                doc,
                excluded,
                self.first_baseline.as_ref(),
                same_pairing,
            )
            .await
            {
                if error.kind() != io::ErrorKind::WouldBlock {
                    eprintln!("paired creation recovery: {error}");
                }
            }
        }

        let reply = relay.offer(LIST).send().await.map_err(io::Error::other)?;
        if !reply.status().is_success() || !relay.accepts(&reply) {
            return Ok(false);
        }
        #[derive(Deserialize)]
        struct Catalogue {
            documents: Vec<String>,
            #[serde(rename = "knownDigests")]
            known_digests: Option<HashSet<String>>,
        }
        let Some(mut catalogue) = bounded_json::<Catalogue>(reply, MANIFEST_LIMIT).await else {
            return Ok(false);
        };
        catalogue
            .documents
            .retain(|doc| uuid(doc) && !excluded.contains(doc));
        if let Destination::First { retained, .. } = destination {
            if relay.bootstrap {
                let Some(digests) = catalogue
                    .known_digests
                    .filter(|digests| digests.iter().all(|digest| recovery::is_digest(digest)))
                else {
                    return Err(unavailable());
                };
                if !may_stage() {
                    return Ok(false);
                }
                let bytes = serde_json::to_vec(&digests)?;
                if bytes.len() > MANIFEST_LIMIT {
                    return Err(unavailable());
                }
                atomic_write_durable(&baseline_path, &bytes)?;
                self.first_baseline = Some(digests);
                return Ok(true);
            }
            let baseline = self
                .first_baseline
                .as_ref()
                .expect("initialized creation baseline");
            catalogue
                .documents
                .retain(|doc| !known_before(relay.config, doc, retained, baseline));
        }
        for doc in after(&catalogue.documents, self.after.as_deref()).take(4) {
            self.after = Some(doc.clone());
            if occupied(&directory.join(doc))? {
                continue;
            }
            if let Destination::First { receipts, .. } = destination {
                let receipt = receipts.join(doc);
                if occupied(&receipt)? {
                    continue;
                }
                if !store.paired_document_paths_absent(doc)? {
                    if may_stage() {
                        atomic_write_durable(&receipt, br#""occupied""#)?;
                    }
                    continue;
                }
            } else if !store.paired_document_paths_absent(doc)? {
                continue;
            }
            let Some(ready) = destination.readiness().await else {
                return Ok(false);
            };
            if !may_stage() || !ready.permits() {
                return Ok(false);
            }
            if stage(&relay, store, directory, doc, excluded, may_stage).await? {
                resume(
                    &relay,
                    store,
                    destination,
                    directory,
                    doc,
                    excluded,
                    self.first_baseline.as_ref(),
                    same_pairing,
                )
                .await?;
                return Ok(true);
            }
        }
        if let Destination::First {
            stock: Some(stock),
            retained,
            ..
        } = destination
        {
            let baseline = self
                .first_baseline
                .as_ref()
                .expect("initialized creation baseline");
            let eligible = |doc: &str| {
                !excluded.contains(doc) && !known_before(config, doc, retained, baseline)
            };
            if let Some(doc) =
                stock.blocked_parent(excluded, eligible, self.blocked_after.as_deref())?
            {
                self.blocked_after = Some(doc.clone());
                if let Some(etag) = stock.offer(&doc)? {
                    let reply = relay
                        .offer(&format!("{LIST}/{doc}"))
                        .header("if-match", &etag)
                        .send()
                        .await
                        .map_err(io::Error::other)?;
                    if relay.accepts(&reply)
                        && reply.status() == reqwest::StatusCode::PRECONDITION_FAILED
                    {
                        stock.defer_stale(&doc, &etag)?;
                    }
                }
            }
            if let Some(doc) = stock.next_deferred(
                |doc| eligible(doc) && catalogue.documents.iter().any(|known| known == doc),
                self.deferred_after.as_deref(),
            )? {
                self.deferred_after = Some(doc.clone());
                let work = tempfile::Builder::new()
                    .prefix(".incoming-")
                    .tempdir_in(directory)?;
                if stage(&relay, store, work.path(), &doc, excluded, may_stage).await? {
                    let source = work.path().join(&doc);
                    let pending: Pending =
                        publication::read_json(&source.join("pending.json"), MANIFEST_LIMIT)?
                            .ok_or_else(unavailable)?;
                    if stage_stock(stock, &doc, &pending, &source)? {
                        stock.clear_deferred(&doc)?;
                    }
                }
            }
        }
        Ok(false)
    }
}

pub(super) fn after<'a>(
    documents: &'a [String],
    previous: Option<&str>,
) -> impl Iterator<Item = &'a String> {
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
    if !reply.status().is_success() || !relay.accepts(&reply) {
        return Ok(false);
    }
    let Some((etag, offer)) = decode_offer::<Offer>(reply).await? else {
        return Ok(false);
    };
    if offer.document.id != doc
        || !store.permitted_parent(doc, &offer.document.parent, excluded)
        || (relay.first
            && (offer.ancestors.is_none()
                || store.paired_parent_chain(doc, &offer.document.parent, excluded)
                    != offer.ancestors))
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
        ancestors: offer.ancestors,
        pages: if relay.first {
            offer
                .pages
                .into_iter()
                .map(|page| (page.id, page.sha256))
                .collect()
        } else {
            BTreeMap::new()
        },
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

fn known_before(
    config: &CloudConfig,
    doc: &str,
    retained: &HashSet<String>,
    baseline: &HashSet<String>,
) -> bool {
    let device = crate::store::sha256_hex(config.token.as_bytes());
    retained.contains(doc)
        || baseline.contains(&crate::store::sha256_hex(
            format!("{device}:{doc}").as_bytes(),
        ))
}

async fn resume(
    relay: &Relay<'_>,
    store: &Store,
    destination: Destination<'_>,
    directory: &Path,
    doc: &str,
    excluded: &HashSet<String>,
    baseline: Option<&HashSet<String>>,
    same_pairing: &impl Fn() -> bool,
) -> io::Result<()> {
    let stage = directory.join(doc);
    let record = stage.join("pending.json");
    let Some(mut pending) = publication::read_json::<Pending>(&record, MANIFEST_LIMIT)? else {
        return Ok(());
    };
    let Some(ready) = destination.readiness().await else {
        return Ok(());
    };
    let link = destination.link();
    let permit = || same_pairing() && link.is_live() && ready.permits();
    if !permit() {
        return Ok(());
    }
    if let Destination::First { receipts, .. } = destination {
        let expected = creation_claim(&pending)?;
        if publication::read_json::<EditorReceipt>(&receipts.join(doc), 4096)?
            .is_some_and(|receipt| receipt.claim() != expected)
        {
            return Ok(());
        }
    }
    let live_metadata = store.xochitl_dir.join(format!("{doc}.metadata"));
    // The private metadata source can disappear only through the last
    // rename. Xochitl may already have rewritten the installed metadata.
    let mut installed_here = false;
    let consumed_metadata =
        pending.publish_started && !occupied(&stage.join("metadata"))? && occupied(&live_metadata)?;
    if !pending.published && !consumed_metadata && !pending.files.is_published(store, doc) {
        if occupied(&live_metadata)? {
            if let Destination::First { receipts, .. } = destination {
                let receipt = receipts.join(doc);
                if permit() && !occupied(&receipt)? {
                    atomic_write_durable(&receipt, br#""occupied""#)?;
                }
            }
            return complete(&stage, directory, &permit);
        }
        if let Destination::First {
            retained, receipts, ..
        } = destination
        {
            let Some(baseline) = baseline else {
                return Ok(());
            };
            if known_before(relay.config, doc, retained, baseline) {
                return withdraw_unpublished(
                    store,
                    directory,
                    doc,
                    &stage,
                    &pending,
                    Some(receipts),
                    &permit,
                );
            }
        }
        if let Destination::First {
            stock: Some(stock), ..
        } = destination
        {
            if pending.ancestors.is_some() {
                if stage_stock(stock, doc, &pending, &stage)? {
                    stock.clear_deferred(doc)?;
                } else {
                    stock.defer(doc, &stage)?;
                }
            }
        }
        let confirmed = relay
            .offer(&format!("{LIST}/{doc}"))
            .header("if-match", &pending.etag)
            .send()
            .await
            .map_err(io::Error::other)?;
        if !relay.accepts(&confirmed) {
            return Ok(());
        }
        match confirmed.status() {
            status
                if status == reqwest::StatusCode::PRECONDITION_FAILED
                    || (relay.first && status == reqwest::StatusCode::NOT_FOUND) =>
            {
                let receipts = match destination {
                    Destination::First { receipts, .. } => Some(receipts),
                    Destination::Shared(_) => None,
                };
                return withdraw_unpublished(
                    store, directory, doc, &stage, &pending, receipts, &permit,
                );
            }
            reqwest::StatusCode::OK if tag(&confirmed).as_ref() == Some(&pending.etag) => (),
            _ => return Ok(()),
        }
        if !permit() {
            return Ok(());
        }
        let authorize = || {
            permit()
                && (!destination.first()
                    || (pending.ancestors.is_some()
                        && store.paired_parent_chain(doc, &pending.parent, excluded)
                            == pending.ancestors))
        };
        if !authorize() {
            return Ok(());
        }
        if let Destination::First { receipts, .. } = destination {
            claim(&receipts.join(doc), &pending)?;
        }
        pending.publish_started = true;
        atomic_write_durable(&record, &serde_json::to_vec(&pending)?)?;
        pending
            .files
            .publish(store, doc, &pending.parent, &stage, excluded, authorize)?;
        installed_here = true;
    }
    if !pending.published {
        sync_directory(&store.xochitl_dir)?;
        pending.published = true;
        atomic_write_durable(&record, &serde_json::to_vec(&pending)?)?;
    }
    let installation_recorded = if let Destination::First { receipts, .. } = destination {
        let verified = permit() && (installed_here || pending.files.is_fully_published(store, doc, &stage));
        record_install(&receipts.join(doc), &pending, verified)?
    } else {
        false
    };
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
    if destination.first() {
        return complete(&stage, directory, || installation_recorded && permit());
    }
    if matches!(
        tokio::time::timeout(Duration::from_secs(3), link.stock(doc, still_current)).await,
        Ok(Ok(()))
    ) {
        complete(&stage, directory, &permit)?;
    }
    Ok(())
}

fn stage_stock(
    stock: &StockCreations,
    doc: &str,
    pending: &Pending,
    source: &Path,
) -> io::Result<bool> {
    match stock.capture(
        doc,
        &pending.etag,
        &pending.parent,
        pending.ancestors.as_deref().ok_or_else(unavailable)?,
        &pending.pages,
        source,
        &pending.files,
    ) {
        Err(error) if error.raw_os_error() == Some(libc::ENOSPC) => Ok(false),
        result => result,
    }
}

fn withdraw_unpublished(
    store: &Store,
    directory: &Path,
    doc: &str,
    stage: &Path,
    pending: &Pending,
    receipts: Option<&Path>,
    permit: &impl Fn() -> bool,
) -> io::Result<()> {
    if !pending.files.is_private(doc, stage) {
        pending.files.withdraw(store, doc, stage, permit)?;
    }
    if let Some(receipts) = receipts {
        if permit() && pending.files.is_private(doc, stage) {
            let receipt = receipts.join(doc);
            let expected = creation_claim(pending)?;
            if matches!(publication::read_json::<EditorReceipt>(&receipt, 4096)?,
                Some(EditorReceipt::Claim(saved)) if saved == expected)
            {
                fs::remove_file(&receipt)?;
                sync_directory(receipts)?;
            }
        }
    }
    complete(stage, directory, permit)
}

fn creation_claim(pending: &Pending) -> io::Result<String> {
    Ok(crate::store::sha256_hex(&serde_json::to_vec(&(
        &pending.etag,
        &pending.parent,
        &pending.files,
    ))?))
}

fn claim(path: &Path, pending: &Pending) -> io::Result<()> {
    let expected = creation_claim(pending)?;
    match publication::read_json::<EditorReceipt>(path, 4096)? {
        Some(saved) if saved.claim() == expected => Ok(()),
        Some(_) => Err(io::Error::new(
            io::ErrorKind::WouldBlock,
            "native creation already claimed",
        )),
        None => atomic_write_durable(path, &serde_json::to_vec(&expected)?),
    }
}

fn record_install(path: &Path, pending: &Pending, verified: bool) -> io::Result<bool> {
    let expected = creation_claim(pending)?;
    match publication::read_json::<EditorReceipt>(path, 4096)? {
        Some(EditorReceipt::Installed { claim, etag })
            if claim == expected && etag == pending.etag =>
        {
            Ok(true)
        }
        Some(EditorReceipt::Claim(claim)) if claim == expected => {
            if verified {
                atomic_write_durable(
                    path,
                    &serde_json::to_vec(&EditorReceipt::Installed {
                        claim,
                        etag: pending.etag.clone(),
                    })?,
                )?;
            }
            Ok(verified)
        }
        None if !verified => Ok(false),
        _ => Err(io::Error::other("native creation claim changed")),
    }
}

pub(super) fn complete(
    stage: &Path,
    directory: &Path,
    permit: impl FnOnce() -> bool,
) -> io::Result<()> {
    if permit() {
        fs::remove_dir_all(stage)?;
        sync_directory(directory)?;
    }
    Ok(())
}

pub(super) fn filter_report(
    docs: &mut Vec<DocEntry>,
    receipts: &Path,
    stock: Option<&StockCreations>,
) -> io::Result<Vec<String>> {
    let mut held = HashSet::new();
    let mut installed = Vec::new();
    for doc in docs.iter() {
        // A claim is durable before native metadata becomes visible. Keep its
        // relay offer open until both copies have installed an offer.
        match publication::read_json::<EditorReceipt>(&receipts.join(&doc.id), 4096)? {
            None => (),
            Some(EditorReceipt::Installed { .. })
                if match stock {
                    Some(stock) => stock.installed_offer(&doc.id)?.is_some(),
                    None => true,
                } => installed.push(doc.id.clone()),
            Some(_) => { held.insert(doc.id.clone()); }
        }
    }
    if !held.is_empty() {
        let held = expand_exclusions(docs, &held);
        docs.retain(|doc| !held.contains(&doc.id));
        installed.retain(|doc| !held.contains(doc));
    }
    installed.sort_unstable();
    Ok(installed)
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

pub(super) async fn decode_offer<T: serde::de::DeserializeOwned>(
    reply: reqwest::Response,
) -> io::Result<Option<(String, T)>> {
    let Some(etag) = tag(&reply) else {
        return Ok(None);
    };
    let Some(body) = bounded_body(reply, MANIFEST_LIMIT).await else {
        return Ok(None);
    };
    if etag != format!("\"{}\"", crate::store::sha256_hex(&body)) {
        return Ok(None);
    }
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

pub(crate) async fn confirm_stock_creation(
    queue: &StockCreations,
    client: &reqwest::Client,
    doc: &str,
) -> CreationProof {
    let proof = async {
        let etag = queue.offer(doc).ok().flatten()?;
        let config = queue.pairing().ok()?;
        let inventory = client
            .head(format!("{}/api/paired/catalogue", config.url))
            .header("x-device-token", &config.token)
            .send();
        let (reply, excluded) = tokio::join!(inventory, fetch_exclusions(client, &config));
        let reply = reply.ok()?;
        if !reply.status().is_success() {
            return None;
        }
        let revision = inventory_revision(&reply)?;
        let excluded = excluded?;
        let mut relay = Relay::new(client, &config, &revision, &excluded).ok()?;
        relay.first = true;
        let reply = relay
            .offer(&format!("{LIST}/{doc}"))
            .header("if-match", &etag)
            .send()
            .await
            .ok()?;
        if !relay.accepts(&reply) {
            return None;
        }
        match reply.status() {
            reqwest::StatusCode::PRECONDITION_FAILED => Some(CreationProof::Gone(etag.clone())),
            reqwest::StatusCode::OK if tag(&reply).as_ref() == Some(&etag) => {
                Some(CreationProof::Current {
                    etag,
                    excluded,
                    expires: std::time::Instant::now() + Duration::from_secs(3),
                })
            }
            _ => None,
        }
    };
    tokio::time::timeout(Duration::from_secs(3), proof)
        .await
        .ok()
        .flatten()
        .unwrap_or(CreationProof::Waiting)
}

fn unavailable() -> io::Error {
    io::Error::new(
        io::ErrorKind::WouldBlock,
        "paired creation payload unavailable",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::sha256_hex;

    #[test]
    fn catalogue_holds_a_claimed_folder_and_its_children() {
        let fixture = tempfile::tempdir().unwrap();
        let library = fixture.path().join("library");
        let receipts = fixture.path().join("receipts");
        fs::create_dir(&library).unwrap();
        fs::create_dir(&receipts).unwrap();
        let folder = "11111111-1111-4111-a111-111111111111";
        let child = "22222222-2222-4222-a222-222222222222";
        let local = "33333333-3333-4333-a333-333333333333";
        for (doc, parent) in [(folder, ""), (child, folder), (local, "")] {
            fs::write(library.join(format!("{doc}.metadata")), serde_json::to_vec(&serde_json::json!({
                "type": "CollectionType", "parent": parent,
            })).unwrap()).unwrap();
        }
        fs::write(receipts.join(folder), br#""claim""#).unwrap();
        let store = Store::new(library);
        let report = || {
            let mut docs = store.read_authoritative_documents(true).unwrap();
            filter_report(&mut docs, &receipts, None).unwrap();
            docs.into_iter().map(|doc| doc.id).collect::<HashSet<_>>()
        };
        assert_eq!(report(), HashSet::from([local.to_owned()]));
        fs::write(receipts.join(folder), br#"{"claim":"claim","etag":"offer"}"#).unwrap();
        assert_eq!(report(), HashSet::from([folder.to_owned(), child.to_owned(), local.to_owned()]));
    }

    #[test]
    fn first_delivery_respects_old_ids_and_only_reuses_the_same_claim() {
        const OLD: &str = "11111111-1111-4111-a111-111111111111";
        const NEW: &str = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
        let config = CloudConfig {
            url: "http://localhost".into(),
            token: "fixture".into(),
        };
        let empty = HashSet::new();
        let digest =
            sha256_hex(format!("{}:{OLD}", sha256_hex(config.token.as_bytes())).as_bytes());
        let baseline = HashSet::from([digest]);
        assert!(known_before(&config, OLD, &empty, &baseline));
        assert!(!known_before(&config, NEW, &empty, &baseline));
        assert!(known_before(
            &config,
            NEW,
            &HashSet::from([NEW.into()]),
            &baseline
        ));

        let fixture = tempfile::tempdir().unwrap();
        fs::write(fixture.path().join("metadata"), b"new entry").unwrap();
        let receipt = fixture.path().join("receipt");
        let mut pending = Pending {
            etag: "first".into(),
            parent: String::new(),
            files: StagedCreation::record(fixture.path(), false, false).unwrap(),
            ancestors: Some(Vec::new()),
            pages: BTreeMap::new(),
            publish_started: false,
            published: false,
            editor_notified: false,
        };
        claim(&receipt, &pending).unwrap();
        pending.publish_started = true;
        claim(&receipt, &pending).unwrap();
        assert!(!record_install(&receipt, &pending, false).unwrap());
        assert!(matches!(publication::read_json::<EditorReceipt>(&receipt, 4096).unwrap(),
            Some(EditorReceipt::Claim(_))));
        assert!(record_install(&receipt, &pending, true).unwrap());
        assert!(matches!(publication::read_json::<EditorReceipt>(&receipt, 4096).unwrap(),
            Some(EditorReceipt::Installed { etag, .. }) if etag == "first"));
        assert!(record_install(&receipt, &pending, false).unwrap());
        pending.etag = "replacement".into();
        assert!(claim(&receipt, &pending).is_err());
        assert!(record_install(&receipt, &pending, true).is_err());
    }
}
