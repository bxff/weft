use super::creations::{self, Relay, BUNDLE_LIMIT, MANIFEST_LIMIT, PAGE_LIMIT};
use super::*;
use crate::native_capture::rename_new_between;
use crate::stock_broker::PageNotifications;
use crate::store::{atomic_write_durable, sync_directory, FileStamp, PageListOffer};
use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs::File;

const LIST: &str = "/api/paired/page-lists";
const PENDING_LIMIT: usize = 8 << 20;
pub(super) const DIRECTORY: &str = "page-lists";

#[derive(Deserialize, Serialize)]
struct Pending {
    offer: PageListOffer,
    etag: String,
    intent: Option<String>,
    #[serde(default)]
    installed: bool,
    payloads: BTreeMap<PathBuf, FileStamp>,
    metadata: bool,
    editor: bool,
}

#[derive(Deserialize, Serialize)]
struct Applied {
    etag: String,
    order: Vec<String>,
}

impl Applied {
    fn path(directory: &Path, doc: &str) -> PathBuf {
        directory.join(format!("{doc}.applied.json"))
    }
}

pub(in crate::cloud) fn echoes(
    pairing: &Path,
    documents: &[DocEntry],
) -> Option<BTreeMap<String, String>> {
    let directory = pairing.join(DIRECTORY);
    let mut echoes = std::collections::BTreeMap::new();
    for doc in documents
        .iter()
        .filter(|doc| doc.native_notebook_content.is_some() && uuid(&doc.id))
    {
        let current = |expected: &[String]| doc.pages.iter().map(|page| &page.id).eq(expected);
        let pending = publication::read_json::<Pending>(
            &directory.join(&doc.id).join("pending.json"),
            PENDING_LIMIT,
        )
        .ok()
        .flatten();
        if let Some(pending) =
            pending.filter(|pending| pending.offer.doc == doc.id && current(&pending.offer.order))
        {
            if pending.installed {
                echoes.insert(doc.id.clone(), pending.etag);
                continue;
            }
            if pending.intent == doc.native_notebook_content {
                // Resume must make the rename durable before inventory reports its order.
                return None;
            }
        }
        if let Some(applied) =
            publication::read_json::<Applied>(&Applied::path(&directory, &doc.id), MANIFEST_LIMIT)
                .ok()
                .flatten()
                .filter(|applied| current(&applied.order))
        {
            echoes.insert(doc.id.clone(), applied.etag);
        }
    }
    Some(echoes)
}

#[derive(Default)]
pub(super) struct PageLists {
    after: Option<String>,
    resume_after: Option<String>,
}

impl PageLists {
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
        current_scope: &impl Fn() -> bool,
    ) -> io::Result<bool> {
        let relay = Relay::new(client, config, revision, excluded)?;
        let pairing = cloud_identity(config);
        let mut pending: Vec<_> = fs::read_dir(directory)?
            .filter_map(Result::ok)
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|doc| uuid(doc))
            .collect();
        pending.sort_unstable();
        for doc in creations::after(&pending, self.resume_after.as_deref()).take(4) {
            self.resume_after = Some(doc.clone());
            if let Err(error) = resume(
                &relay,
                store,
                link,
                directory,
                doc,
                &pairing,
                excluded,
                current_scope,
            )
            .await
            {
                if error.kind() != io::ErrorKind::WouldBlock {
                    eprintln!("paired page list recovery: {error}");
                }
            }
        }
        let reply = relay.offer(LIST).send().await.map_err(io::Error::other)?;
        if !reply.status().is_success() {
            return Ok(false);
        }
        #[derive(Deserialize)]
        struct Candidates {
            documents: Vec<String>,
        }
        let Some(candidates) = bounded_json::<Candidates>(reply, MANIFEST_LIMIT).await else {
            return Ok(false);
        };
        for doc in creations::after(&candidates.documents, self.after.as_deref()).take(4) {
            self.after = Some(doc.clone());
            if !uuid(doc)
                || directory.join(doc).try_exists()?
                || !store.paired_document_is_live(doc, excluded)
            {
                continue;
            }
            if !may_stage() || !link.is_live() {
                return Ok(false);
            }
            let reply = relay
                .offer(&format!("{LIST}/{doc}"))
                .send()
                .await
                .map_err(io::Error::other)?;
            if !reply.status().is_success() {
                continue;
            }
            let Some((etag, offer)) = creations::decode_offer::<PageListOffer>(reply).await? else {
                continue;
            };
            if offer.doc != *doc
                || !offer.valid()
                || !store.paired_page_list_matches(doc, &offer.previous)
            {
                continue;
            }
            if stage(
                &relay,
                directory,
                doc,
                Pending {
                    offer,
                    etag,
                    intent: None,
                    installed: false,
                    payloads: BTreeMap::new(),
                    metadata: false,
                    editor: false,
                },
                may_stage,
            )
            .await?
            {
                resume(
                    &relay,
                    store,
                    link,
                    directory,
                    doc,
                    &pairing,
                    excluded,
                    current_scope,
                )
                .await?;
                return Ok(true);
            }
        }
        Ok(false)
    }
}

async fn stage(
    relay: &Relay<'_>,
    directory: &Path,
    doc: &str,
    mut pending: Pending,
    may_stage: &impl Fn() -> bool,
) -> io::Result<bool> {
    let root = File::open(directory)?;
    let mut remaining = BUNDLE_LIMIT.saturating_sub(creations::resident_bytes(directory, 0)?);
    let incoming = tempfile::Builder::new()
        .prefix(".incoming-")
        .tempdir_in(directory)?;
    for page in &pending.offer.pages {
        if !may_stage() {
            return Ok(false);
        }
        let base = format!("/api/documents/{doc}/pages/{}", page.id);
        creations::download(
            relay,
            &format!("{base}/rm"),
            &incoming.path().join(format!("{}.rm", page.id)),
            &page.sha256,
            PAGE_LIMIT,
            None,
            &root,
            &mut remaining,
        )
        .await?;
        if !page.assets.is_empty() {
            let assets = incoming.path().join(&page.id);
            fs::create_dir(&assets)?;
            for asset in &page.assets {
                creations::download(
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
    pending.payloads = pending.offer.record_staged_payloads(incoming.path())?;
    let record = serde_json::to_vec(&pending)?;
    // Leave room for the intent digest added during installation.
    if record.len() > PENDING_LIMIT - 64 {
        return Err(io::Error::other("page list journal is too large"));
    }
    atomic_write_durable(&incoming.path().join("pending.json"), &record)?;
    if !may_stage() {
        return Ok(false);
    }
    let name = incoming
        .path()
        .file_name()
        .ok_or_else(|| io::Error::other("missing page list staging directory"))?;
    rename_new_between(&root, name, &root, OsStr::new(doc))?;
    root.sync_all()?;
    Ok(true)
}

async fn resume(
    relay: &Relay<'_>,
    store: &Store,
    link: &PageNotifications,
    directory: &Path,
    doc: &str,
    pairing: &str,
    excluded: &HashSet<String>,
    current_scope: &impl Fn() -> bool,
) -> io::Result<()> {
    let draft = directory.join(doc);
    let record = draft.join("pending.json");
    let Some(pending) = publication::read_json::<Pending>(&record, PENDING_LIMIT)? else {
        return Ok(());
    };
    if pending.offer.doc != doc || !pending.offer.valid() {
        return Ok(());
    }
    let Some(ready) = link.ready().await else {
        return Ok(());
    };
    let permit = || {
        current_scope()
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
    let mut pending = pending;
    let exact_install = |pending: &Pending| {
        pending.intent.as_deref().is_some_and(|sha| {
            store.paired_page_list_matches_at(doc, &pending.offer.order, Some(sha))
        })
    };
    if pending.installed && !store.paired_page_list_matches(doc, &pending.offer.order) {
        return creations::complete(&draft, directory, &permit);
    }
    if !pending.installed && !exact_install(&pending) {
        let reply = relay
            .offer(&format!("{LIST}/{doc}"))
            .header("if-match", &pending.etag)
            .send()
            .await
            .map_err(io::Error::other)?;
        match reply.status() {
            reqwest::StatusCode::PRECONDITION_FAILED => {
                store.withdraw_unlisted_payloads(
                    &pending.offer,
                    &draft,
                    &pending.payloads,
                    &permit,
                )?;
                return creations::complete(&draft, directory, &permit);
            }
            reqwest::StatusCode::OK if creations::tag(&reply).as_ref() == Some(&pending.etag) => (),
            _ => return Ok(()),
        }
        // Record the exact intended catalogue before exposing it to inventory scans.
        if !permit() {
            return Ok(());
        }
        let mut journal = serde_json::to_value(&pending)?;
        // A retry of this exact offer keeps its author. A different edit
        // cannot reuse its author/counter pair after a stock rollback.
        let actor =
            editor_merge::derived_id(&["weft-native-page-positions", pairing, &pending.etag]);
        store.apply_paired_page_list(&pending.offer, &actor, &draft, excluded, &permit, |sha| {
            journal["intent"] = sha.into();
            atomic_write_durable(&record, &serde_json::to_vec(&journal)?)
        })?;
        pending.intent = journal["intent"].as_str().map(str::to_owned);
    }
    if !pending.installed {
        if !exact_install(&pending) {
            return Ok(());
        }
        sync_directory(&store.xochitl_dir)?;
        pending.installed = true;
        atomic_write_durable(&record, &serde_json::to_vec(&pending)?)?;
    }
    let current = || {
        permit()
            && store.paired_document_is_live(doc, excluded)
            && store.paired_page_list_matches(doc, &pending.offer.order)
    };
    if !pending.metadata {
        store.touch_paired_page_list_metadata(doc, &pending.offer.order, excluded, &permit)?;
        pending.metadata = true;
        atomic_write_durable(&record, &serde_json::to_vec(&pending)?)?;
    }
    if !pending.editor {
        if !matches!(
            tokio::time::timeout(Duration::from_secs(2), link.editor_page_list(doc, &current))
                .await,
            Ok(Ok(()))
        ) {
            return Ok(());
        }
        pending.editor = true;
        atomic_write_durable(&record, &serde_json::to_vec(&pending)?)?;
    }
    if matches!(
        tokio::time::timeout(Duration::from_secs(3), link.stock(doc, current)).await,
        Ok(Ok(()))
    ) {
        atomic_write_durable(
            &Applied::path(directory, doc),
            &serde_json::to_vec(&Applied {
                etag: pending.etag,
                order: pending.offer.order,
            })?,
        )?;
        creations::complete(&draft, directory, &permit)?;
    }
    Ok(())
}
