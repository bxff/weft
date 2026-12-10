//! Stage exact relay revisions outside the native library while stock is active.

use super::*;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
mod catalogue_moves;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
mod creations;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
pub(crate) use creations::{confirm_stock_creation, prepare as prepare_creation_directory, BUNDLE_LIMIT as CREATION_BUDGET};
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
pub(crate) fn creation_bytes(path: &Path) -> io::Result<u64> {
    creations::resident_bytes(path, 0)
}

#[cfg(all(feature = "paired-broker", target_os = "linux"))]
mod editor_merge;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
mod editor_saves;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
mod page_lists;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
pub(super) use page_lists::echoes as page_list_echoes;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
pub(crate) mod parent_moves;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
mod publication;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
mod stock_publication;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
pub(crate) use stock_publication::revalidate as revalidate_page_write;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
type StockPublication<'a> = (
    &'a crate::stock_broker::RelayWrites,
    &'a tokio::sync::mpsc::Sender<Vec<crate::stock_broker::StockWork>>,
);
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
type FirstDelivery<'a> = (&'a crate::stock_broker::PageNotifications, &'a Path, &'a HashSet<String>);
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
type StockDelivery<'a> = (&'a crate::stock_broker::StockCreations, &'a tokio::sync::mpsc::Sender<Vec<crate::stock_broker::StockWork>>);
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
use crate::native_capture::{free_bytes, open_separate_capture_directory, STOCK_FREE_RESERVE};
use crate::stock_intake::uuid;
#[cfg(all(test, feature = "paired-broker", target_os = "linux"))]
pub(crate) use publication::test_publish;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
use std::{fs, io};

#[cfg(all(feature = "paired-broker", target_os = "linux"))]
pub(crate) async fn stage(
    library: &Path,
    config_path: &Path,
    notifications: Option<&crate::stock_broker::PageNotifications>,
    isolated_editor: Option<&crate::stock_broker::PageNotifications>,
    recovery_home: Option<&Path>,
    stock: Option<StockPublication<'_>>,
    editor_startup: Option<&crate::stock_broker::RelayWrites>,
    first: Option<FirstDelivery<'_>>,
    mirror: Option<StockDelivery<'_>>,
) -> ! {
    loop {
        if let Err(error) = run(library, config_path, notifications, isolated_editor, recovery_home, stock, editor_startup, first, mirror).await {
            eprintln!("paired inbox: {error}; retrying");
        }
        tokio::time::sleep(Duration::from_secs(15)).await;
    }
}

#[cfg(all(feature = "paired-broker", target_os = "linux"))]
async fn run(
    library: &Path,
    config_path: &Path,
    notifications: Option<&crate::stock_broker::PageNotifications>,
    isolated_editor: Option<&crate::stock_broker::PageNotifications>,
    recovery_home: Option<&Path>,
    stock: Option<StockPublication<'_>>,
    editor_startup: Option<&crate::stock_broker::RelayWrites>,
    first: Option<FirstDelivery<'_>>,
    mirror: Option<StockDelivery<'_>>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let config_bytes = fs::read(config_path)?;
    let mut config: CloudConfig = serde_json::from_slice(&config_bytes)?;
    let legacy_identity = cloud_identity(&config);
    config.url = crate::stock_intake::relay_url(&config)?;
    let directory = recovery_home.or_else(|| config_path.parent())
        .ok_or_else(|| io::Error::other("missing Weft state directory"))?;
    let _state_root = open_separate_capture_directory(directory, library)?;
    let root = directory.join("paired-inbox-v1");
    crate::stock_observer::private_directory(&root)?;
    let pairing = root.join(cloud_identity(&config));
    crate::stock_observer::private_directory(&pairing)?;
    let boundary = open_separate_capture_directory(&pairing, library)?;
    let catalogue_path = pairing.join("catalogue-state.json");
    let move_journal = pairing.join("catalogue-moves");
    let parents_journal = pairing.join("isolated-parent-moves");
    let creation_journal = pairing.join(if first.is_some() { "first-creations" } else { "catalogue-creations" });
    let page_list_journal = pairing.join(page_lists::DIRECTORY);
    if notifications.is_some() {
        crate::stock_observer::private_directory(&move_journal)?;
        creations::prepare(&page_list_journal)?;
    }
    if first.is_some() || notifications.is_some() {
        creations::prepare(&creation_journal)?;
    }
    let mut cloud = CloudState {
        recovery_root: Some(pairing),
        recovery_budget: Some(recovery::Budget::open(&root)?),
        ..CloudState::default()
    };
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(PAIRED_INBOX, reqwest::header::HeaderValue::from_static("1"));
    let client = reqwest::Client::builder()
        .default_headers(headers)
        .timeout(RECOVERY_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let state = AppState {
        store: Store::new(library.to_owned()),
        dbus: None,
        events: tokio::sync::broadcast::channel(1).0,
        firmware: String::new(),
        model: String::new(),
        templates_dir: PathBuf::new(),
    };
    let wake = Arc::new(Notify::new());
    let catalogue_wake = Arc::new(Notify::new());
    let socket = ws_wake_loop(
        config.clone(),
        wake.clone(),
        catalogue_wake.clone(),
        wake.clone(),
        Arc::default(),
    );
    let mut publisher = notifications
        .map(publication::Destination::Shared)
        .or_else(|| isolated_editor.map(publication::Destination::Isolated))
        .map(|destination| publication::Publisher::new(config_path, &config_bytes, legacy_identity.clone(), destination));
    let mut stock_pages = stock.map(|(writes, sender)| {
        stock_publication::Publisher::new(writes, Some(sender), config_path, &legacy_identity)
    });
    let mut editor_startup = editor_startup.map(|writes| {
        stock_publication::Publisher::new(writes, None, config_path, &legacy_identity)
    });
    let same_pairing = || fs::read(config_path).is_ok_and(|current| current == config_bytes);
    let (creation_scope, mut creation_updates) = tokio::sync::watch::channel(None::<(String, HashSet<String>)>);
    let mut page_list_updates = creation_updates.clone();
    let mut parent_updates = creation_updates.clone();
    let report_catalogue = async {
        let Some(link) = notifications.or_else(|| first.map(|(link, _, _)| link)) else { return std::future::pending().await };
        let identity = cloud_identity(&config);
        let mut inventory = publication::read_json::<CloudState>(&catalogue_path, RECOVERY_RESPONSE_LIMIT)
            .ok().flatten().filter(|state| state.cloud_identity == identity)
            .unwrap_or(CloudState { cloud_identity: identity, ..CloudState::default() });
        let mut interval = tokio::time::interval(Duration::from_secs(15));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            let scan = tokio::select! { _ = interval.tick() => true, _ = catalogue_wake.notified() => false };
            if !same_pairing() {
                return Err(io::Error::other("Weft pairing changed"));
            }
            if !link.is_live() || free_bytes(&boundary)? <= STOCK_FREE_RESERVE {
                creation_scope.send_replace(None);
                continue;
            }
            if let Some((_, receipts, _)) = first {
                let Some(excluded) = fetch_exclusions(&client, &config).await else {
                    creation_scope.send_replace(None);
                    continue;
                };
                inventory.inventory_protocol = None;
                let baseline = creation_journal.join("first-baseline-v1.json");
                let has_baseline = publication::read_json::<HashSet<String>>(&baseline, creations::MANIFEST_LIMIT)?
                    .is_some_and(|ids| ids.iter().all(|id| recovery::is_digest(id)));
                if scan && has_baseline {
                    push_catalogue(&state, &client, &config, &mut inventory, &catalogue_path, Some(&excluded),
                        Some((config_path, &config_bytes)),
                        |docs| creations::filter_report(docs, receipts, mirror.map(|(queue, _)| queue)).map(Some)).await;
                } else {
                    pin_inventory(&client, &config, &mut inventory, &catalogue_path, true).await;
                }
                let permitted = match &inventory.inventory_protocol {
                    Some(InventoryProtocol::Guarded(revision)) => Some((revision.clone(), excluded)),
                    _ => None,
                };
                creation_scope.send_replace(permitted);
                continue;
            }
            if let Some(excluded) = fetch_exclusions(&client, &config).await {
                if let Err(error) = catalogue_moves::resume(&state.store, link, &mut inventory,
                    &catalogue_path, &move_journal, &excluded, &same_pairing).await {
                    eprintln!("paired catalogue move recovery: {error}");
                }
                if scan {
                    push_catalogue(&state, &client, &config, &mut inventory, &catalogue_path, Some(&excluded),
                        Some((config_path, &config_bytes)), |_| Ok(None)).await;
                }
                if let Err(error) = catalogue_moves::apply(&state.store, link, &client, &config, &mut inventory,
                    &catalogue_path, &move_journal, &excluded, &same_pairing).await {
                    eprintln!("paired catalogue moves: {error}");
                }
                let permitted = match &inventory.inventory_protocol {
                    Some(InventoryProtocol::Guarded(revision)) => Some((revision.clone(), excluded)),
                    _ => None,
                };
                creation_scope.send_replace(permitted);
            } else {
                creation_scope.send_replace(None);
            }
        }
    };
    // Source downloads may take longer than a catalogue refresh. Keep them
    // off the folder-move and page loops.
    let deliver_catalogue = async {
        let destination = match (first, notifications) {
            (Some((link, receipts, retained)), _) => creations::Destination::First { link, receipts, retained, stock: mirror.map(|(queue, _)| queue) },
            (None, Some(link)) => creations::Destination::Shared(link),
            (None, None) => return std::future::pending::<io::Result<()>>().await,
        };
        let mut creations = creations::Creations::default();
        let mut more = false;
        loop {
            if !more && creation_updates.changed().await.is_err() { return Ok(()); }
            let scope = creation_updates.borrow_and_update().clone();
            let Some((revision, excluded)) = &scope else { more = false; continue };
            let permitted = || same_pairing() && *creation_updates.borrow() == scope;
            let may_stage = || same_pairing() && creation_updates.borrow().as_ref()
                .is_some_and(|(_, latest_exclusions)| latest_exclusions == excluded);
            more = match creations.advance(&state.store, destination, &client, &config, revision,
                &creation_journal, excluded, &may_stage, &permitted).await {
                Ok(delivered) => {
                    if delivered { wake.notify_one(); }
                    delivered
                }
                Err(error) => {
                    if error.kind() != io::ErrorKind::WouldBlock { eprintln!("paired catalogue creation: {error}"); }
                    false
                }
            };
            if !more {
                if let (Some((queue, sender)), Some((_, _, retained))) = (mirror, first) {
                    let ready = creations.ready_stock(queue, &config, excluded, retained)?;
                    if !ready.is_empty() {
                        let _ = sender.try_send(ready.into_iter().map(crate::stock_broker::StockWork::Creation).collect());
                    }
                }
            }
        }
    };
    let update_page_lists = async {
        let Some(link) = notifications else { return std::future::pending::<io::Result<()>>().await };
        let mut lists = page_lists::PageLists::default();
        let mut more = false;
        loop {
            if !more && page_list_updates.changed().await.is_err() { return Ok(()); }
            let scope = page_list_updates.borrow_and_update().clone();
            let Some((revision, excluded)) = &scope else { more = false; continue };
            let permitted = || same_pairing() && *page_list_updates.borrow() == scope;
            let may_stage = || same_pairing() && page_list_updates.borrow().as_ref()
                .is_some_and(|(_, latest_exclusions)| latest_exclusions == excluded);
            more = match lists.advance(&state.store, link, &client, &config, revision,
                &page_list_journal, excluded, &may_stage, &permitted).await {
                Ok(delivered) => {
                    if delivered { wake.notify_one(); }
                    delivered
                }
                Err(error) => {
                    if error.kind() != io::ErrorKind::WouldBlock { eprintln!("paired catalogue page list: {error}"); }
                    false
                }
            };
        }
    };
    let move_parents = async {
        let (Some((link, _, _)), Some((writes, sender))) = (first, stock) else {
            return std::future::pending::<io::Result<()>>().await;
        };
        crate::stock_observer::private_directory(&parents_journal)?;
        while parent_updates.changed().await.is_ok() {
            let scope = parent_updates.borrow_and_update().clone();
            let Some((revision, excluded)) = &scope else { continue };
            let permitted = || same_pairing() && link.is_live() && *parent_updates.borrow() == scope;
            if let Err(error) = parent_moves::reconcile(&state.store, link, writes, sender, &catalogue_wake, &client, &config,
                &parents_journal, revision, excluded, &permitted).await {
                if error.kind() != io::ErrorKind::WouldBlock { eprintln!("paired parent moves: {error}"); }
            }
        }
        Ok(())
    };
    let stage = async {
        let mut interval = tokio::time::interval(Duration::from_secs(15));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut etag = None;
        let mut after = None;
        let mut refresh = tokio::time::interval(Duration::from_secs(60));
        refresh.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                batch = publication::next_editor_saves(publisher.as_ref()) => {
                    if let Some(publisher) = &mut publisher {
                        if publisher.retain_editor_saves(&state.store, &boundary, &mut cloud, batch) {
                            publisher.advance(&state.store, &client, &config, &mut cloud).await;
                        }
                    }
                    continue;
                },
                _ = interval.tick() => (),
                _ = wake.notified() => (),
                _ = refresh.tick() => {
                    audit_checkpoints(&mut cloud, &mut after);
                    if let Some(budget) = cloud.recovery_budget.as_mut() {
                        budget.recount(&root)?;
                    }
                    etag = None;
                },
            }
            if fs::read(config_path)? != config_bytes {
                return Err(io::Error::other("Weft pairing changed"));
            }
            if free_bytes(&boundary)? > recovery::STORAGE_LIMIT + STOCK_FREE_RESERVE {
                sweep(&state, &client, &config, &mut cloud, &mut etag).await;
                if let Some(stock) = &mut stock_pages {
                    stock.advance(&client, &config, &cloud).await?;
                }
                if let Some(editor) = &mut editor_startup {
                    editor.advance(&client, &config, &cloud).await?;
                }
                if let Some(publisher) = &mut publisher {
                    publisher
                        .advance(&state.store, &client, &config, &mut cloud)
                        .await;
                }
            }
            tokio::time::sleep(Duration::from_millis(700)).await;
        }
    };
    tokio::select! {
        result = stage => result.map_err(Into::into),
        result = report_catalogue => result.map_err(Into::into),
        result = deliver_catalogue => result.map_err(Into::into),
        result = update_page_lists => result.map_err(Into::into),
        result = move_parents => result.map_err(Into::into),
        _ = socket => Ok(()),
    }
}

/// A cached marker never serves as an apply receipt. Repair changed or missing
/// sidecars in bounded batches even if the relay inventory is unchanged.
pub(super) fn audit_checkpoints(cloud: &mut CloudState, after: &mut Option<String>) {
    let mut keys = cloud.protected.keys().cloned().collect::<Vec<_>>();
    keys.sort_unstable();
    let start = after
        .as_ref()
        .map_or(0, |last| keys.partition_point(|key| key <= last));
    *after = None;
    for key in keys.into_iter().skip(start).take(8) {
        *after = Some(key.clone());
        let verified = key.split_once('/').is_some_and(|(doc, page)| {
            let Some(dir) = recovery_dir(cloud, doc, page) else {
                return false;
            };
            let Some(saved) = recovery::load(&dir) else {
                return false;
            };
            let marker = (&saved.head.revision, &saved.asset_revision);
            cloud
                .protected
                .get(&key)
                .is_some_and(|(rev, assets)| (rev, assets) == marker)
                && recovery::verify_files(&dir, &saved)
        });
        if !verified {
            cloud.protected.remove(&key);
        }
    }
}

pub(super) async fn sweep(
    state: &AppState,
    client: &reqwest::Client,
    config: &CloudConfig,
    cloud: &mut CloudState,
    etag: &mut Option<String>,
) {
    let Some((tag, Some(body))) = read_revisions(client, config, etag.as_deref(), true).await
    else {
        return;
    };
    let Some(markers) = body["assets"].as_object() else {
        return;
    };
    let Some(raw) = fetch_exclusions(client, config).await else {
        return;
    };
    let Ok(docs) = state.store.read_authoritative_documents(true) else {
        return;
    };
    if has_native_parent_cycle(&docs) {
        return;
    }
    let excluded = expand_exclusions(&docs, &raw);
    cloud.exclusions = raw.into_iter().collect();
    let mut pending = Vec::new();
    for doc in &docs {
        if doc.kind != "notebook" || !uuid(&doc.id) || excluded.contains(&doc.id) {
            continue;
        }
        for page in &doc.pages {
            if !uuid(&page.id) {
                continue;
            }
            let key = format!("{}/{}", doc.id, page.id);
            let Some(revision) = body["pages"][&key].as_str().filter(|r| !r.is_empty()) else {
                continue;
            };
            let assets = match markers.get(&key) {
                Some(value) => match value.as_str() {
                    Some(marker) => marker,
                    None => continue,
                },
                None => "",
            };
            if cloud
                .protected
                .get(&key)
                .is_none_or(|(r, a)| r != revision || a != assets)
            {
                pending.push((key, doc.id.as_str(), page.id.as_str(), revision, assets));
            }
        }
    }
    pending.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    let start = cloud.recovery_after.as_ref().map_or(0, |after| {
        pending.partition_point(|(key, ..)| key <= after) % pending.len().max(1)
    });
    let deadline = tokio::time::Instant::now() + RECOVERY_TIMEOUT;
    let mut complete = true;
    for (index, (key, doc, page, revision, assets)) in pending
        .iter()
        .cycle()
        .skip(start)
        .take(pending.len())
        .enumerate()
    {
        if index >= 8 || tokio::time::Instant::now() >= deadline {
            complete = false;
            break;
        }
        complete &= pull_page_inner(
            state,
            client,
            config,
            cloud,
            doc,
            page,
            PullMode::Recovery {
                deadline,
                expected: Some((revision, assets)),
            },
        )
        .await;
        cloud.recovery_after = Some(key.clone());
    }
    if complete {
        *etag = tag;
        cloud.recovery_after = None;
    }
}
