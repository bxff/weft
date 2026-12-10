use super::*;
use crate::stock_broker::PageNotifications;
use crate::store::{atomic_write_durable, FileStamp};

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct MoveOffer {
    doc: String,
    source: String,
    destination: String,
    source_sha256: String,
    stamp: u64,
}

#[derive(Deserialize, Serialize)]
struct PendingMove {
    offer: MoveOffer,
    native_sha256: String,
    staged: FileStamp,
    editor_notified: bool,
}

pub(super) async fn resume(
    store: &Store,
    link: &PageNotifications,
    inventory: &mut CloudState,
    state_path: &PathBuf,
    directory: &Path,
    excluded: &HashSet<String>,
    same_pairing: &impl Fn() -> bool,
) -> io::Result<()> {
    for entry in fs::read_dir(directory)? {
        let path = entry?.path();
        if path.extension().and_then(|part| part.to_str()) != Some("json") ||
            !path.file_stem().and_then(|part| part.to_str()).is_some_and(uuid) {
            continue;
        }
        if let Err(error) = resume_one(store, link, inventory, state_path, &path, excluded, same_pairing).await {
            if !matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::WouldBlock) {
                eprintln!("paired catalogue move recovery: {error}");
            }
        }
    }
    Ok(())
}

async fn resume_one(
    store: &Store,
    link: &PageNotifications,
    inventory: &mut CloudState,
    state_path: &PathBuf,
    journal: &Path,
    excluded: &HashSet<String>,
    same_pairing: &impl Fn() -> bool,
) -> io::Result<()> {
    let Some(mut pending) = publication::read_json::<PendingMove>(journal, 4096)? else { return Ok(()) };
    let doc = &pending.offer.doc;
    if journal.file_stem().and_then(|name| name.to_str()) != Some(doc) { return Ok(()) }
    let identity = match store.paired_metadata_identity(doc) {
        Ok(identity) => Some(identity),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };
    let Some((_, stamp)) = identity.filter(|(sha, stamp)| *sha == pending.native_sha256 && stamp.installed_from(&pending.staged)) else {
        // The rename never reached this path or the tablet has changed it
        // since. A fresh offer must still pass the native preimage check.
        if same_pairing() { fs::remove_file(journal)?; }
        return Ok(());
    };
    let current = || {
        same_pairing() && link.is_live() && store.permitted_parent(doc, &pending.offer.destination, excluded)
            && store.paired_metadata_identity(doc).is_ok_and(|(sha, current)| sha == pending.native_sha256 && current == stamp)
    };
    if !current() { return Ok(()) }

    let key = format!("{doc}:parent");
    let applied = inventory.applied_meta.get(&key).copied().unwrap_or(0);
    if applied < pending.offer.stamp || (applied == pending.offer.stamp &&
        inventory.applied_meta_values.get(&key) != Some(&pending.offer.destination)) {
        inventory.native_meta_bases.remove(&key);
        inventory.applied_meta.insert(key.clone(), pending.offer.stamp);
        inventory.applied_meta_values.insert(key, pending.offer.destination.clone());
        inventory.applied_meta_pending.get_or_insert_with(|| store.xochitl_dir.clone());
    }
    if inventory.applied_meta_pending.is_some() && !save(state_path, inventory) { return Ok(()) }
    let Some(ready) = link.ready().await else { return Ok(()) };
    let current = || current() && ready.editor.is_current() && ready.install.as_ref().is_some_and(|permit| permit.is_current());
    if !current() { return Ok(()) }
    if !pending.editor_notified {
        if !matches!(tokio::time::timeout(Duration::from_secs(2), link.editor_metadata(doc, &current)).await, Ok(Ok(()))) {
            return Ok(());
        }
        pending.editor_notified = true;
        atomic_write_durable(journal, &serde_json::to_vec(&pending)?)?;
    }
    if !matches!(tokio::time::timeout(Duration::from_secs(3), link.stock(doc, &current)).await, Ok(Ok(()))) {
        return Ok(());
    }
    // Repeating dispatch after an interrupted unlink is harmless.
    fs::remove_file(journal)?;
    Ok(())
}

pub(super) async fn apply(
    store: &Store,
    link: &PageNotifications,
    client: &reqwest::Client,
    config: &CloudConfig,
    inventory: &mut CloudState,
    state_path: &PathBuf,
    directory: &Path,
    excluded: &HashSet<String>,
    same_pairing: &impl Fn() -> bool,
) -> io::Result<()> {
    let Some(InventoryProtocol::Guarded(revision)) = &inventory.inventory_protocol else { return Ok(()) };
    let Ok(reply) = client.get(format!("{}/api/paired/catalogue", config.url))
        .header("x-device-token", &config.token)
        .header(INVENTORY_BASE, revision)
        .header(CATALOGUE_SCOPE, catalogue_scope_digest(excluded)?)
        .send().await else { return Ok(()) };
    if reply.status() == reqwest::StatusCode::CONFLICT {
        inventory.inventory_protocol = None;
        super::super::LAST_DOC_PUSH.lock().expect("doc-push digest lock").take();
        return Ok(());
    }
    if !reply.status().is_success() { return Ok(()) }
    #[derive(Deserialize)]
    struct Moves { moves: Vec<MoveOffer> }
    let Some(offers) = bounded_json::<Moves>(reply, 1 << 20).await else { return Ok(()) };

    let mut applied = 0;
    for offer in offers.moves {
        if store.paired_metadata_identity(&offer.doc).map(|(sha, _)| sha).as_ref().ok() != Some(&offer.source_sha256) {
            continue;
        }
        let journal = directory.join(format!("{}.json", offer.doc));
        if journal.try_exists()? { continue }
        let Some(ready) = link.ready().await else { break };
        let authorize = || same_pairing() && link.is_live() && ready.editor.is_current()
            && ready.install.as_ref().is_some_and(|permit| permit.is_current());
        if !authorize() { break }
        let pending = |native_sha256, staged| PendingMove { offer: offer.clone(), native_sha256, staged, editor_notified: false };
        match store.apply_paired_parent(&offer.doc, &offer.source, &offer.destination, &offer.source_sha256,
            excluded, authorize, |sha, staged| atomic_write_durable(&journal, &serde_json::to_vec(&pending(sha, staged))?)) {
            Ok(()) => {
                resume_one(store, link, inventory, state_path, &journal, excluded, same_pairing).await?;
                applied += 1;
                if applied == 8 { break }
            }
            Err(error) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::NotFound | io::ErrorKind::InvalidData) => (),
            Err(error) => return Err(error),
        }
    }
    Ok(())
}
