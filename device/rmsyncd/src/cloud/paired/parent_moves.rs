use super::*;
use crate::stock_broker::{PageNotifications, RelayWrites, StockWork};
use crate::store::{atomic_write_durable, sha256_hex, FileStamp};

const ROUTE: &str = "/api/paired/parents";
const WRITE_LIFETIME: Duration = Duration::from_secs(3);

#[derive(Clone, Deserialize, PartialEq, Eq, Serialize)]
struct Parent {
    parent: String,
    stamp: u64,
    #[serde(default)]
    ancestors: Vec<String>,
}

#[derive(Deserialize)]
struct Parents {
    parents: Vec<Head>,
}

#[derive(Deserialize)]
struct Head {
    id: String,
    #[serde(flatten)]
    placement: Parent,
}

#[derive(Clone, Deserialize, PartialEq, Eq, Serialize)]
struct Location {
    parent: String,
    ancestors: Vec<String>,
    sha256: String,
    file: FileStamp,
}

#[derive(Deserialize, PartialEq, Eq, Serialize)]
struct Agreement {
    head: Parent,
    editor: Location,
    stock: Location,
}

#[derive(Deserialize, Serialize)]
struct Installed {
    stamp: u64,
    sha256: String,
    file: FileStamp,
    notified: bool,
}

#[derive(Deserialize, Serialize)]
struct Proposal {
    base: Parent,
    origin: Location,
    editor: bool,
    scope: String,
}

pub(crate) struct StockMove {
    doc: String,
    source: Location,
    target: Parent,
    receipt: PathBuf,
    wake: Arc<Notify>,
}

pub(crate) struct Permission {
    excluded: HashSet<String>,
    expires: std::time::Instant,
}

fn location(store: &Store, doc: &DocEntry, excluded: &HashSet<String>) -> Option<Location> {
    let ancestors = store.paired_parent_chain(&doc.id, &doc.parent, excluded)?;
    let (sha256, file) = store.paired_metadata_identity(&doc.id).ok()?;
    if doc.native_metadata_sha256.as_deref() != Some(sha256.as_str()) {
        return None;
    }
    Some(Location {
        parent: doc.parent.clone(),
        ancestors,
        sha256,
        file,
    })
}

impl Location {
    fn at(&self, head: &Parent) -> bool {
        self.parent == head.parent && self.ancestors == head.ancestors
    }

    fn still_current(&self, store: &Store, doc: &str, excluded: &HashSet<String>) -> bool {
        store
            .paired_parent_chain(doc, &self.parent, excluded)
            .as_ref()
            == Some(&self.ancestors)
            && store
                .paired_metadata_identity(doc)
                .is_ok_and(|(sha, file)| sha == self.sha256 && file == self.file)
    }
}

impl Installed {
    fn matches(&self, location: &Location) -> bool {
        self.sha256 == location.sha256 && location.file.installed_from(&self.file)
    }
}

fn read_install(receipt: &Path, location: &Location) -> io::Result<Option<Installed>> {
    let known = publication::read_json::<Installed>(receipt, 4096)?;
    let intent = receipt.with_extension("intent");
    if let Some(saved) = publication::read_json::<Installed>(&intent, 4096)? {
        if saved.matches(location) && known.as_ref().is_none_or(|last| saved.stamp > last.stamp) {
            atomic_write_durable(receipt, &serde_json::to_vec(&saved)?)?;
            fs::remove_file(intent)?;
            return Ok(Some(saved));
        }
    }
    Ok(known.filter(|saved| saved.matches(location)))
}

fn apply(
    store: &Store,
    doc: &str,
    source: &Location,
    target: &Parent,
    receipt: &Path,
    excluded: &HashSet<String>,
    authorized: impl Fn() -> bool,
    notified: bool,
) -> io::Result<()> {
    let allowed = || {
        authorized()
            && source.still_current(store, doc, excluded)
            && store
                .paired_parent_chain(doc, &target.parent, excluded)
                .as_ref()
                == Some(&target.ancestors)
    };
    let intent = receipt.with_extension("intent");
    store.apply_paired_parent(
        doc,
        &source.parent,
        &target.parent,
        &source.sha256,
        excluded,
        allowed,
        |sha256, file| {
            atomic_write_durable(
                &intent,
                &serde_json::to_vec(&Installed {
                    stamp: target.stamp,
                    sha256,
                    file,
                    notified,
                })?,
            )
        },
    )
}

async fn parents(
    client: &reqwest::Client,
    config: &CloudConfig,
    revision: &str,
    scope: &str,
) -> Option<Vec<Head>> {
    let reply = client
        .get(format!("{}{ROUTE}", config.url))
        .header("x-device-token", &config.token)
        .header(INVENTORY_BASE, revision)
        .header(CATALOGUE_SCOPE, scope)
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?;
    Some(bounded_json::<Parents>(reply, 2 << 20).await?.parents)
}

async fn confirm_head(
    client: &reqwest::Client,
    config: &CloudConfig,
    doc: &str,
    target: &Parent,
) -> Option<Permission> {
    let inventory = client
        .head(format!("{}/api/paired/catalogue", config.url))
        .header("x-device-token", &config.token)
        .send();
    let (reply, excluded) = tokio::join!(inventory, fetch_exclusions(client, config));
    let revision = inventory_revision(&reply.ok()?.error_for_status().ok()?)?;
    let excluded = excluded?;
    let scope = catalogue_scope_digest(&excluded).ok()?;
    let current = parents(client, config, &revision, &scope).await?;
    current
        .iter()
        .any(|head| head.id == doc && head.placement == *target)
        .then_some(Permission {
            excluded,
            expires: std::time::Instant::now() + WRITE_LIFETIME,
        })
}

async fn submit(
    client: &reqwest::Client,
    config: &CloudConfig,
    doc: &str,
    revision: &str,
    proposal: &Proposal,
    current_scope: &str,
    receipt_only: bool,
    pending: &Path,
    receipt: &Path,
) -> io::Result<bool> {
    // The saved proposal fixes the request identity across a lost reply.
    let request_id = sha256_hex(&serde_json::to_vec(&(doc, proposal))?);
    let reply = client
        .post(format!("{}{ROUTE}", config.url))
        .header("x-device-token", &config.token)
        .header(INVENTORY_BASE, revision)
        .header(CATALOGUE_SCOPE, current_scope)
        .json(&serde_json::json!({
            "id": doc, "requestId": request_id, "source": proposal.base,
            "destination": proposal.origin.parent, "ancestors": proposal.origin.ancestors,
            "expectedScope": proposal.scope, "receiptOnly": receipt_only,
        }))
        .send()
        .await
        .map_err(io::Error::other)?;
    if reply.status() == reqwest::StatusCode::CONFLICT {
        let refusal = bounded_json::<serde_json::Value>(reply, 1024).await;
        if matches!(
            refusal.as_ref().and_then(|body| body["error"].as_str()),
            Some("stale" | "invalid-destination")
        ) {
            fs::remove_file(pending)?;
        }
        return Ok(false);
    }
    if !reply.status().is_success() {
        return Ok(false);
    }
    let Some(confirmed) = bounded_json::<Parent>(reply, 4096)
        .await
        .filter(|head| head.parent == proposal.origin.parent && head.stamp > proposal.base.stamp)
    else {
        return Ok(false);
    };
    let accepted = Installed {
        stamp: confirmed.stamp,
        sha256: proposal.origin.sha256.clone(),
        file: proposal.origin.file.clone(),
        notified: true,
    };
    atomic_write_durable(receipt, &serde_json::to_vec(&accepted)?)?;
    fs::remove_file(pending)?;
    Ok(true)
}

async fn notify_editor(
    store: &Store,
    link: &PageNotifications,
    doc: &str,
    location: &Location,
    mut receipt: Installed,
    path: &Path,
    excluded: &HashSet<String>,
    current: &impl Fn() -> bool,
) -> io::Result<()> {
    if receipt.notified {
        return Ok(());
    }
    let valid = || current() && location.still_current(store, doc, excluded);
    if matches!(
        tokio::time::timeout(Duration::from_secs(2), link.editor_metadata(doc, valid)).await,
        Ok(Ok(()))
    ) {
        receipt.notified = true;
        atomic_write_durable(path, &serde_json::to_vec(&receipt)?)?;
    }
    Ok(())
}

fn read_library(store: &Store) -> io::Result<HashMap<String, DocEntry>> {
    let docs = store.read_authoritative_documents(true)?;
    if has_native_parent_cycle(&docs) {
        return Err(io::Error::new(
            io::ErrorKind::WouldBlock,
            "native folder cycle",
        ));
    }
    Ok(docs.into_iter().map(|doc| (doc.id.clone(), doc)).collect())
}

pub(super) async fn reconcile(
    editor: &Store,
    link: &PageNotifications,
    writes: &RelayWrites,
    sender: &tokio::sync::mpsc::Sender<Vec<StockWork>>,
    wake: &Arc<Notify>,
    client: &reqwest::Client,
    config: &CloudConfig,
    directory: &Path,
    revision: &str,
    excluded: &HashSet<String>,
    current: &impl Fn() -> bool,
) -> io::Result<()> {
    let scope = catalogue_scope_digest(excluded).map_err(io::Error::other)?;
    let Some(heads) = parents(client, config, revision, &scope).await else {
        return Ok(());
    };
    let Some(editor_permit) = link.first_creation().await else {
        return Ok(());
    };
    let current = &|| current() && editor_permit.is_current() && writes.check().is_ok();
    let stock = writes.move_store()?;
    let editor_scan = editor.clone();
    let stock_scan = stock.clone();
    let (editor_docs, stock_docs) = tokio::task::spawn_blocking(move || {
        Ok::<_, io::Error>((read_library(&editor_scan)?, read_library(&stock_scan)?))
    })
    .await
    .map_err(io::Error::other)??;
    let mut queued = Vec::new();
    let mut applied = 0;
    for Head {
        id,
        placement: target,
    } in heads
    {
        if !current() || applied >= 8 {
            break;
        }
        if !uuid(&id) {
            continue;
        }
        let (Some(local), Some(mirror)) = (editor_docs.get(&id), stock_docs.get(&id)) else {
            continue;
        };
        if local.kind != mirror.kind {
            continue;
        }
        let (Some(local), Some(mirror)) = (
            location(editor, local, excluded),
            location(&stock, mirror, excluded),
        ) else {
            continue;
        };
        let basis = directory.join(format!("{id}.json"));
        let editor_receipt = directory.join(format!("editor-{id}.json"));
        let stock_receipt = directory.join(format!("stock-{id}.json"));
        let proposal_path = directory.join(format!("source-{id}.json"));
        let prior = publication::read_json::<Agreement>(&basis, 8192)?;
        let editor_install = read_install(&editor_receipt, &local)?;
        let stock_install = read_install(&stock_receipt, &mirror)?;
        let held = |receipt: &Option<Installed>, agreed: &Parent| {
            receipt
                .as_ref()
                .is_some_and(|record| record.stamp > agreed.stamp)
        };
        if let Some(receipt) = editor_install {
            // Refresh the editor after a completed rename, including after recovery.
            let needed = !receipt.notified;
            notify_editor(
                editor,
                link,
                &id,
                &local,
                receipt,
                &editor_receipt,
                excluded,
                current,
            )
            .await?;
            if needed {
                applied += 1;
            }
        }
        if prior
            .as_ref()
            .is_some_and(|agreed: &Agreement| target.stamp < agreed.head.stamp)
        {
            continue;
        }
        if let Some(proposal) = publication::read_json::<Proposal>(&proposal_path, 8192)? {
            let (store, receipt) = if proposal.editor {
                (editor, &editor_receipt)
            } else {
                (&stock, &stock_receipt)
            };
            let receipt_only =
                proposal.scope != scope || !proposal.origin.still_current(store, &id, excluded);
            if current()
                && submit(
                    client,
                    config,
                    &id,
                    revision,
                    &proposal,
                    &scope,
                    receipt_only,
                    &proposal_path,
                    receipt,
                )
                .await?
            {
                applied += 1;
                continue;
            }
            if proposal_path.try_exists()? {
                continue;
            }
        }
        if local.at(&target) && mirror.at(&target) {
            let agreed = Agreement {
                head: target,
                editor: local,
                stock: mirror,
            };
            if prior.as_ref() != Some(&agreed) && current() {
                atomic_write_durable(&basis, &serde_json::to_vec(&agreed)?)?;
            }
            continue;
        }
        let Some(prior) = prior else { continue };
        let editor_owned = held(&read_install(&editor_receipt, &local)?, &prior.head);
        let stock_owned = held(&stock_install, &prior.head);
        if target == prior.head {
            let editor_moved = local.parent != target.parent;
            let stock_moved = mirror.parent != target.parent;
            if editor_owned
                || stock_owned
                || (editor_moved && stock_moved && local.parent != mirror.parent)
            {
                continue;
            }
            let same_location =
                local.parent == mirror.parent && local.ancestors == mirror.ancestors;
            let (store, origin, editor_on_native, receipt, peer_at_base) = if editor_moved {
                (
                    editor,
                    local,
                    true,
                    &editor_receipt,
                    mirror.at(&target) || same_location,
                )
            } else if stock_moved {
                (&stock, mirror, false, &stock_receipt, local.at(&target))
            } else {
                continue;
            };
            if !peer_at_base || !current() || !origin.still_current(store, &id, excluded) {
                continue;
            }
            let proposal = Proposal {
                base: prior.head,
                origin,
                editor: editor_on_native,
                scope: scope.clone(),
            };
            atomic_write_durable(&proposal_path, &serde_json::to_vec(&proposal)?)?;
            if submit(
                client,
                config,
                &id,
                revision,
                &proposal,
                &scope,
                false,
                &proposal_path,
                receipt,
            )
            .await?
            {
                applied += 1;
            }
            continue;
        }
        if target.stamp <= prior.head.stamp {
            continue;
        }
        if !mirror.at(&target) {
            if (mirror == prior.stock || stock_owned)
                && mirror.parent != target.parent
                && queued.len() < 8
                && stock
                    .paired_parent_chain(&id, &target.parent, excluded)
                    .as_ref()
                    == Some(&target.ancestors)
            {
                queued.push(StockWork::Move(StockMove {
                    doc: id,
                    source: mirror,
                    target,
                    receipt: stock_receipt,
                    wake: wake.clone(),
                }));
            }
            continue;
        }
        if local.at(&target)
            || (local != prior.editor && !editor_owned)
            || local.parent == target.parent
        {
            continue;
        }
        let Some(permission) = confirm_head(client, config, &id, &target).await else {
            continue;
        };
        let allowed = || {
            current()
                && permission.excluded == *excluded
                && std::time::Instant::now() < permission.expires
                && mirror.still_current(&stock, &id, excluded)
        };
        if apply(
            editor,
            &id,
            &local,
            &target,
            &editor_receipt,
            excluded,
            allowed,
            false,
        )
        .is_ok()
        {
            applied += 1;
            wake.notify_one();
        }
    }
    if current() && !queued.is_empty() {
        let _ = sender.try_send(queued);
    }
    Ok(())
}

pub(crate) fn stock_move_current(
    writes: &RelayWrites,
    job: &StockMove,
    excluded: &HashSet<String>,
) -> bool {
    writes
        .move_store()
        .is_ok_and(|store| job.source.still_current(&store, &job.doc, excluded))
}

pub(crate) async fn confirm_stock_move(
    writes: &RelayWrites,
    client: &reqwest::Client,
    job: &StockMove,
) -> Option<Permission> {
    let permission = confirm_head(client, &writes.pairing().ok()?, &job.doc, &job.target).await?;
    stock_move_current(writes, job, &permission.excluded).then_some(permission)
}

pub(crate) fn apply_stock_move(
    writes: &RelayWrites,
    job: StockMove,
    permission: Permission,
    authorized: impl Fn() -> bool,
) -> io::Result<()> {
    let store = writes.move_store()?;
    let allowed =
        || authorized() && writes.check().is_ok() && std::time::Instant::now() < permission.expires;
    apply(
        &store,
        &job.doc,
        &job.source,
        &job.target,
        &job.receipt,
        &permission.excluded,
        allowed,
        true,
    )?;
    job.wake.notify_one();
    Ok(())
}
