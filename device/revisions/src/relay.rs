//! The tablet companion and SDK exchange the same signed, encrypted saves.
use crate::{
    identifier,
    log::{self, Have, Inventory, Save},
    Journal, Vault,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{Client, RequestBuilder, Url};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::BTreeSet,
    io,
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

mod agreement;
mod checkpoint;
#[cfg(test)]
mod conditional_tests;
mod sdk;
pub use sdk::{Library, Notebook};

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid encrypted notebook")
}

fn disconnected(e: reqwest::Error) -> io::Error {
    io::Error::new(io::ErrorKind::ConnectionAborted, e.without_url())
}

// A stale book tag can be retried after a pull. A directory refusal
// (also AlreadyExists) must return to the owner of the library policy.
#[derive(Debug)]
struct HistoryChanged;

impl std::fmt::Display for HistoryChanged {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        reqwest::StatusCode::PRECONDITION_FAILED.fmt(f)
    }
}

impl std::error::Error for HistoryChanged {}

pub mod window;

pub const MAX_TRANSFERS: usize = 4;

// Keep the retry unit small on slow uplinks. A single signed save can
// still use the relay's full request allowance.
fn flush_before(count: usize, bytes: usize, next: usize) -> bool {
    count != 0 && (count >= 500 || bytes + next > 1 << 20)
}

/// The relay refused an upload. The client's local disk is unaffected.
#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StorageLimit {
    Quota,
    Capacity,
}

impl std::fmt::Display for StorageLimit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Quota => "account storage limit reached",
            Self::Capacity => "relay storage full",
        })
    }
}

impl std::error::Error for StorageLimit {}

impl StorageLimit {
    pub fn from_error(error: &io::Error) -> Option<Self> {
        error.get_ref()?.downcast_ref::<Self>().copied()
    }
}

fn http_client() -> io::Result<Client> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .pool_max_idle_per_host(MAX_TRANSFERS)
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(io::Error::other)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Connection {
    relay: String,
    token: String,
    replica: String,
    #[serde(default, deserialize_with = "pin")]
    pub from: Option<String>,
    #[serde(skip, default = "http_client")]
    client: io::Result<Client>,
    #[serde(skip)]
    generation: Arc<AtomicU32>,
}

// An explicit null must not turn recovery into a first upload.
pub fn pin<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    String::deserialize(d).map(Some)
}

impl Connection {
    /// Advisory only. No revision or receipt changes when a report is lost.
    pub async fn put_status(&self, scope: &str, sealed: Vec<u8>) -> io::Result<()> {
        let feed = self.connect(scope, None)?.feed;
        let request = feed
            .client
            .put(format!("{}/status", feed.url))
            .header("x-weft-generation", self.generation.load(Ordering::Acquire))
            .timeout(Duration::from_secs(5))
            .body(sealed);
        feed.request(request, 0).await.map(drop)
    }

    /// Advisory batch poll. Absence of a receipt is represented by null.
    pub async fn changed(&self, reports: &[(String, Vec<String>)]) -> io::Result<Vec<String>> {
        self.check_changes(reports, false).await.map(|(ids, _)| ids)
    }

    /// Ask the relay to wait on one batch. The second result is true only
    /// when it accepted the wait. Larger inputs use ordinary paged checks.
    pub async fn watch_changes(
        &self,
        reports: &[(String, Vec<String>)],
    ) -> io::Result<(Vec<String>, bool)> {
        self.check_changes(reports, reports.len() <= CHANGE_BATCH)
            .await
    }

    async fn check_changes(
        &self,
        reports: &[(String, Vec<String>)],
        wait: bool,
    ) -> io::Result<(Vec<String>, bool)> {
        let Some((scope, _)) = reports.first() else {
            return Ok((vec![], false));
        };
        let mut accepted = false;
        let feed = self.connect(scope, None)?.feed;
        let url = format!("{}/api/encrypted/v3/changes", origin(&self.relay)?);
        let mut unique = BTreeSet::new();
        let mut changed = Vec::new();
        for chunk in reports.chunks(CHANGE_BATCH) {
            let mut sent = BTreeSet::new();
            let mut batch = Vec::new();
            for (id, tags) in chunk {
                if !identifier(id, 32)
                    || !unique.insert(id)
                    || tags.len() > 1
                    || tags.iter().any(|t| !identifier(t, 64))
                {
                    return Err(invalid());
                }
                sent.insert(id);
                batch.push((id, tags.first()));
            }
            let req = feed.client.post(&url).body(serde_json::to_vec(&batch)?);
            let req = if wait {
                req.header("prefer", CHANGE_WAIT)
                    .timeout(Duration::from_secs(15))
            } else {
                // Advisory refreshes have no server-side wait. A dead
                // connection must not block the next watch for a minute.
                req.timeout(Duration::from_secs(6))
            };
            let (body, flags) = feed.response(req, 32 << 10).await?;
            accepted = wait && flags.wait;
            let ids: Vec<String> = serde_json::from_slice(&body)?;
            for id in ids {
                if !sent.remove(&id) {
                    return Err(invalid());
                }
                changed.push(id);
            }
        }
        Ok((changed, accepted))
    }

    pub fn connect(&self, library: &str, pin: Option<String>) -> io::Result<Relay> {
        let from = pin.or_else(|| self.from.clone());
        if !self
            .token
            .strip_prefix("che_")
            .is_some_and(|v| identifier(v, 64))
            || self.replica == library
            || !identifier(&self.replica, 32)
            || from.as_ref().is_some_and(|pin| !identifier(pin, 64))
        {
            return Err(invalid());
        }
        let client = self.client.as_ref().map_err(|_| invalid())?.clone();
        let auth = Auth::Device(self.token.clone());
        Ok(Relay {
            feed: Feed::new(&self.relay, library, auth, client, self.generation.clone())?,
            writer: self.replica.clone(),
            window_enabled: false,
            prior: None,
            stock: None,
            checkpoint: Default::default(),
            agreement: Default::default(),
            from,
        })
    }
}

pub struct Relay {
    feed: Feed,
    window_enabled: bool,
    prior: Option<String>,
    pub writer: String,
    stock: Option<[String; 2]>,
    checkpoint: checkpoint::Progress,
    agreement: agreement::Scan,
    pub from: Option<String>,
}

#[derive(Clone)]
enum Auth {
    Device(String),
    Api(String),
}

struct Feed {
    client: Client,
    url: String,
    auth: Auth,
    live: String,
    generation: Arc<AtomicU32>,
    directory: Option<Box<dyn Fn() -> io::Result<String> + Send + Sync>>,
}

/// Maximum number of independent stream tags in one change request.
pub const CHANGE_BATCH: usize = 512;
const CHANGE_WAIT: &str = "wait=9";

#[derive(Deserialize)]
struct Page<T> {
    saves: Vec<T>,
    more: bool,
}

#[derive(Deserialize)]
struct Snapshot {
    #[serde(flatten)]
    inventory: Inventory,
    page: Option<Page<Save>>,
}

// Advertise only small complete prefixes. The hint changes neither our
// receipt nor the set of saves we will accept from the relay.
fn prefix(have: &[Have]) -> Option<String> {
    if have.is_empty() || have.len() > 32 {
        return None;
    }
    let rows = have
        .iter()
        .map(|row| match row.ranges.as_slice() {
            [(1, end)] => Some((&row.writer, *end)),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()?;
    let hint = serde_json::to_string(&rows).ok()?;
    (hint.len() <= 2048).then_some(hint)
}

struct ResponseFlags {
    wait: bool,
    window: bool,
    inline: bool,
    import_retired: bool,
}

impl ResponseFlags {
    fn read(headers: &reqwest::header::HeaderMap) -> Self {
        let mut values = headers.get_all("x-weft-legacy-import").iter();
        Self {
            wait: headers
                .get("preference-applied")
                .is_some_and(|v| v == CHANGE_WAIT),
            window: headers.get("x-weft-window").is_some_and(|v| v == "1"),
            inline: headers.get("x-weft-inline").is_some_and(|v| v == "1"),
            import_retired: values.next().is_some_and(|v| v == "retired")
                && values.next().is_none(),
        }
    }
}

// The companion shares its journal with the file watcher. SDK callers
// own theirs outright. Neither holds a lock across an HTTP request.
enum Storage<'a> {
    Tablet(&'a Mutex<Journal>),
    Local(&'a mut Journal),
}

impl Storage<'_> {
    fn preflight_import(
        &mut self,
        old: &Journal,
        migration: &Inventory,
        wanted: &[Have],
    ) -> io::Result<()> {
        // A tablet or another browser can already have contributed v3
        // saves. Exercise that union before publishing a partial import.
        let mut combined = self.with(|j| Ok(j.log().clone()))?;
        if !combined.have().is_empty() {
            for id in old.ordered(wanted) {
                let (save, objects) = old.package(&id)?;
                combined
                    .receive(&save, &objects)
                    .map_err(io::Error::other)?;
            }
            if combined
                .fingerprint(&migration.have)
                .map_err(io::Error::other)?
                != migration.tag
            {
                return Err(invalid());
            }
            combined.state_hash().map_err(io::Error::other)?;
        }
        Ok(())
    }

    fn with<T>(&mut self, f: impl FnOnce(&mut Journal) -> io::Result<T>) -> io::Result<T> {
        match self {
            Self::Local(log) => f(log),
            Self::Tablet(log) => {
                let work = || {
                    let mut guard = log.lock().map_err(|_| invalid())?;
                    f(&mut guard)
                };
                if tokio::runtime::Handle::current().runtime_flavor()
                    == tokio::runtime::RuntimeFlavor::MultiThread
                {
                    tokio::task::block_in_place(work)
                } else {
                    work()
                }
            }
        }
    }
}

/// Validate a relay origin before preparing local keys or making requests.
pub fn origin(relay: &str) -> io::Result<String> {
    let url = Url::parse(relay).map_err(|_| invalid())?;
    let origin = url.origin().ascii_serialization();
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(url.scheme() == "https" || local && url.scheme() == "http")
        || relay != origin && relay != format!("{origin}/")
    {
        return Err(invalid());
    }
    Ok(origin)
}

impl Feed {
    fn api(relay: &str, library: &str, api: &str) -> io::Result<Self> {
        if !api.strip_prefix("chs_").is_some_and(|v| identifier(v, 64)) {
            return Err(invalid());
        }
        Self::new(
            relay,
            library,
            Auth::Api(api.into()),
            http_client()?,
            Arc::default(),
        )
    }

    fn new(
        relay: &str,
        library: &str,
        auth: Auth,
        client: Client,
        generation: Arc<AtomicU32>,
    ) -> io::Result<Self> {
        let origin = origin(relay)?;
        if !identifier(library, 32) {
            return Err(invalid());
        }
        Ok(Self {
            client,
            url: format!("{origin}/api/encrypted/v3/{library}"),
            generation,
            auth,
            live: library.into(),
            directory: None,
        })
    }

    async fn write(
        &self,
        mut request: RequestBuilder,
        limit: usize,
        head: Option<&str>,
    ) -> io::Result<Vec<u8>> {
        if let Some(head) = head {
            request = request.header("x-weft-directory", format!("{}/{head}", self.live));
        } else if let Some(directory) = &self.directory {
            request = request.header("x-weft-directory", directory()?);
        }
        self.request(request, limit).await
    }

    async fn request(&self, request: RequestBuilder, limit: usize) -> io::Result<Vec<u8>> {
        Ok(self.response(request, limit).await?.0)
    }

    async fn body(response: &mut reqwest::Response, limit: usize) -> io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(disconnected)? {
            if bytes.len() + chunk.len() > limit {
                return Err(invalid());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }

    async fn response(
        &self,
        request: RequestBuilder,
        limit: usize,
    ) -> io::Result<(Vec<u8>, ResponseFlags)> {
        let request = request.header("accept", "application/json");
        let request = match &self.auth {
            Auth::Device(token) => request.header("x-device-token", token),
            Auth::Api(key) => request.bearer_auth(key),
        };
        let mut response = request
            .try_clone()
            .ok_or_else(invalid)?
            .send()
            .await
            .map_err(disconnected)?;
        if response.status() == 429 {
            let delay = response
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok()?.parse::<u64>().ok());
            if let Some(seconds @ 1..=3) = delay {
                drop(response);
                tokio::time::sleep(Duration::from_secs(seconds)).await;
                let (client, retry) = request.build_split();
                let mut retry = retry.map_err(disconnected)?;
                if let Some(check) = &self.directory {
                    let current = check()?;
                    // Preserve the original request body and scope. Only a
                    // guarded write needs the latest verified directory tip.
                    if let Some(prior) = retry.headers_mut().get_mut("x-weft-directory") {
                        let (scope, head) = current.split_once('/').ok_or_else(invalid)?;
                        if !identifier(head, 64)
                            || prior
                                .to_str()
                                .ok()
                                .and_then(|v| v.split_once('/'))
                                .map(|(id, _)| id)
                                != Some(scope)
                        {
                            return Err(io::ErrorKind::AlreadyExists.into());
                        }
                        *prior = current.parse().map_err(|_| invalid())?;
                    }
                }
                response = client.execute(retry).await.map_err(disconnected)?;
            }
        }
        if !response.status().is_success() {
            if matches!(response.status().as_u16(), 503 | 507) {
                #[derive(Deserialize)]
                struct Refusal {
                    reason: StorageLimit,
                }
                if let Ok(body) = Self::body(&mut response, 4096).await {
                    if let Ok(refusal) = serde_json::from_slice::<Refusal>(&body) {
                        return Err(io::Error::other(refusal.reason));
                    }
                }
            }
            if response.status() == 409 {
                let bytes = Self::body(&mut response, 4096).await?;
                if serde_json::from_slice::<serde_json::Value>(&bytes)
                    .is_ok_and(|v| v["error"] == "reconnect-required")
                {
                    return Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        "Reconnect this device to continue encrypted sync",
                    ));
                }
            }
            let kind = match response.status().as_u16() {
                401 | 403 => io::ErrorKind::PermissionDenied,
                404 => io::ErrorKind::NotFound,
                409 => io::ErrorKind::AlreadyExists,
                412 => return Err(io::Error::new(io::ErrorKind::AlreadyExists, HistoryChanged)),
                426 => io::ErrorKind::Unsupported,
                429 => io::ErrorKind::WouldBlock,
                500 | 502..=504 => io::ErrorKind::ConnectionAborted,
                _ => io::ErrorKind::Other,
            };
            return Err(io::Error::new(kind, response.status().to_string()));
        }
        let bytes = Self::body(&mut response, limit).await?;
        Ok((bytes, ResponseFlags::read(response.headers())))
    }

    async fn inventory(&self) -> io::Result<(Inventory, ResponseFlags)> {
        let (snapshot, flags) = self.snapshot(None).await?;
        Ok((snapshot.inventory, flags))
    }

    async fn snapshot(&self, hint: Option<String>) -> io::Result<(Snapshot, ResponseFlags)> {
        let mut request = self.client.get(format!("{}/inventory", self.url));
        let limit = if let Some(hint) = hint {
            request = request.header("x-weft-have", hint);
            (4 + 8) << 20
        } else {
            4 << 20
        };
        let (raw, flags) = self.response(request, limit).await?;
        let snapshot: Snapshot = serde_json::from_slice(&raw)?;
        let inv = &snapshot.inventory;
        if inv.version != 3 {
            return Err(io::ErrorKind::Unsupported.into());
        }
        if inv.have.len() > 4096
            || inv.have.iter().any(|h| h.ranges.len() > 4096)
            || inv.have.iter().map(|h| h.ranges.len()).sum::<usize>() > 32768
            || !identifier(&inv.tag, 64)
            || inv.checkpoints.len() > 4096
            || inv.checkpoints.iter().any(|id| !identifier(id, 64))
            || inv.generation < self.generation.load(Ordering::Acquire)
        {
            return Err(invalid());
        }
        log::missing(&inv.have, &[]).map_err(io::Error::other)?;
        self.generation.fetch_max(inv.generation, Ordering::Release);
        Ok((snapshot, flags))
    }

    async fn page<T: serde::de::DeserializeOwned>(
        &self,
        mut want: Vec<Have>,
        headers: bool,
    ) -> io::Result<(Vec<Have>, Vec<T>, bool)> {
        want.truncate(1024);
        let mut remaining = 4096;
        for row in &mut want {
            row.ranges.truncate(remaining);
            remaining -= row.ranges.len();
        }
        want.retain(|h| !h.ranges.is_empty());
        let req = self
            .client
            .post(format!("{}/read", self.url))
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&json!({"want":want,"headers":headers}))?);
        let Page { saves, more } = serde_json::from_slice(&self.request(req, 8 << 20).await?)?;
        if saves.is_empty() || saves.len() > 500 {
            return Err(invalid());
        }
        Ok((want, saves, more))
    }

    // Compare at most one physical pack at a time after a fingerprint
    // mismatch. Headers identify the disputed position only. A complete
    // signed packet is required before the journal isolates evidence.
    async fn inspect_mismatch(
        &self,
        disk: &mut Storage<'_>,
        inventory: &Inventory,
    ) -> io::Result<()> {
        #[derive(Deserialize)]
        struct Locator {
            writer: String,
            seq: u64,
            commitment: String,
        }
        let mut want = inventory.have.clone();
        while !want.is_empty() {
            let (batch, rows, _) = self.page::<Locator>(want.clone(), true).await?;
            let mut arrived = Vec::new();
            let dispute = disk.with(|journal| {
                for row in rows {
                    if !log::includes(&batch, &row.writer, row.seq)
                        || log::includes(&arrived, &row.writer, row.seq)
                    {
                        return Err(invalid());
                    }
                    if journal.log().signed_position(&row.commitment)
                        != Some((row.writer.as_str(), row.seq))
                    {
                        return Ok(Some(Have {
                            writer: row.writer,
                            ranges: vec![(row.seq, row.seq)],
                        }));
                    }
                    log::observe(&mut arrived, &row.writer, row.seq)
                }
                Ok(None)
            })?;
            if let Some(slot) = dispute {
                self.fetch(vec![slot], inventory.generation, disk).await?;
                break;
            }
            want = log::missing(&want, &arrived).map_err(io::Error::other)?;
        }
        Err(invalid())
    }

    /// An answer cannot count toward receipt unless every addressed save
    /// really was wanted.
    async fn fetch(
        &self,
        want: Vec<Have>,
        generation: u32,
        disk: &mut Storage<'_>,
    ) -> io::Result<Vec<Have>> {
        let (want, saves, more) = self.page::<Save>(want, false).await?;
        self.receive(want, generation, disk, Page { saves, more }, None)
            .await
    }

    async fn receive(
        &self,
        want: Vec<Have>,
        generation: u32,
        disk: &mut Storage<'_>,
        page: Page<Save>,
        offered: Option<&Inventory>,
    ) -> io::Result<Vec<Have>> {
        let Page { saves, more } = page;
        if saves.is_empty() || saves.len() > 500 {
            return Err(invalid());
        }
        if saves
            .windows(2)
            .any(|p| (&p[0].writer, p[0].seq) >= (&p[1].writer, p[1].seq))
        {
            return Err(invalid());
        }
        let mut arrived = Vec::<Have>::new();
        let mut verified = Vec::with_capacity(saves.len());
        for save in &saves {
            if save.generation > generation || !log::includes(&want, &save.writer, save.seq) {
                return Err(invalid());
            }
            // Authenticate the bounded object list before following any reference.
            verified.push(save.routed(&self.live).map_err(io::Error::other)?);
            log::observe(&mut arrived, &save.writer, save.seq);
            let mut remaining = log::MAX_OBJECT_BYTES;
            for id in &save.objects {
                let local = disk.with(|j| match j.object(id) {
                    Ok(bytes) => Ok(Some(bytes.len())),
                    Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
                    Err(e) => Err(e),
                })?;
                let size = if let Some(n) = local {
                    n
                } else {
                    let req = self.client.get(format!("{}/objects/{id}", self.url));
                    let bytes = self.request(req, remaining.min(4 << 20)).await?;
                    disk.with(|j| j.stage(id, &bytes))?;
                    bytes.len()
                };
                remaining = remaining.checked_sub(size).ok_or_else(invalid)?;
            }
        }
        if !more
            && !log::missing(&want, &arrived)
                .map_err(io::Error::other)?
                .is_empty()
        {
            return Err(invalid());
        }
        disk.with(|j| j.receive_page(verified, offered.filter(|_| !more)))?;
        Ok(arrived)
    }

    async fn pull(&self, disk: &mut Storage<'_>) -> io::Result<(Inventory, ResponseFlags)> {
        let hint = disk.with(|j| {
            if j.log().scope() != self.live {
                return Err(invalid());
            }
            Ok(prefix(&j.log().have()))
        })?;
        let mut inline = hint.is_some();
        let (Snapshot { inventory, page }, flags) = self.snapshot(hint).await?;
        let mut want = disk.with(|j| {
            if j.log().scope() != self.live {
                return Err(invalid());
            }
            // Rotation and parallel legacy conversion can change encrypted
            // bytes under the same signed commitment. The tablet's proof of
            // custody must hash the actual active representation.
            if j.refresh_packages(inventory.generation) {
                inline = false;
                return Ok(inventory.have.clone());
            }
            log::missing(&inventory.have, &j.log().have()).map_err(io::Error::other)
        })?;
        // A concurrent local capture or generation change can invalidate
        // the hint. In that case issue the exact current read as usual.
        if let Some(page) = page.filter(|page| {
            inline
                && !want.is_empty()
                && page.saves.len() <= 16
                && page
                    .saves
                    .iter()
                    .all(|s| log::includes(&want, &s.writer, s.seq))
        }) {
            let arrived = self
                .receive(
                    want.clone(),
                    inventory.generation,
                    disk,
                    page,
                    Some(&inventory),
                )
                .await?;
            want = log::missing(&want, &arrived).map_err(io::Error::other)?;
        }
        while !want.is_empty() {
            let arrived = self.fetch(want.clone(), inventory.generation, disk).await?;
            want = log::missing(&want, &arrived).map_err(io::Error::other)?;
        }
        let verified = disk.with(|j| {
            if !log::missing(j.receipt(), &inventory.have)
                .map_err(io::Error::other)?
                .is_empty()
            {
                // Do not forget older evidence. The upload pass can refill
                // missing ranges, including ranges previously acknowledged.
                if j.log()
                    .fingerprint(&inventory.have)
                    .map_err(io::Error::other)?
                    != inventory.tag
                {
                    return Err(invalid());
                }
                return j.rewind();
            }
            j.confirm(&inventory)
        });
        if let Err(error) = verified {
            if disk.with(|j| {
                j.check_root()?;
                Ok(j.log()
                    .fingerprint(&inventory.have)
                    .map_err(io::Error::other)?
                    != inventory.tag)
            })? {
                self.inspect_mismatch(disk, &inventory).await?;
            }
            return Err(error);
        }
        Ok((inventory, flags))
    }

    /// A recovery pin can be an original v2 address. Convert only the
    /// authenticated originals for this stream, never an unconfirmed local
    /// suffix from the SDK cache. Publication is idempotent across clients.
    async fn recover(
        &self,
        disk: &mut Storage<'_>,
        pin: Option<&str>,
    ) -> io::Result<(Inventory, ResponseFlags)> {
        let verified = if let Some(vault) = disk.with(|j| Ok(j.proposed()))? {
            let archive = self
                .originals(&vault)
                .await?
                .ok_or(io::ErrorKind::WouldBlock)?;
            disk.with(|j| j.verify_rotation(&archive))?;
            Some(archive)
        } else {
            None
        };
        let (mut current, mut flags) = self.pull(disk).await?;
        if !disk.with(|j| j.check_import(pin, flags.import_retired))? {
            return Ok((current, flags));
        }
        let vault = disk.with(|j| Ok(j.log().vault().clone()))?;
        let importer = match verified {
            Some(archive) => Some(archive),
            None => self.originals(&vault).await?,
        };
        let Some(importer) = importer else {
            disk.with(|j| {
                if j.archive_pending() || pin.is_some_and(|id| j.is_confirmed(id)) {
                    j.migrated()
                } else {
                    Ok(())
                }
            })?;
            return Ok((current, flags));
        };
        if let Some(pin) = pin {
            if !disk.with(|j| Ok(j.contains(pin)))?
                && !crate::legacy::disk::includes(&importer, pin)
            {
                return Err(invalid());
            }
        }
        let scratch = tempfile::tempdir()?;
        let mut old = Journal::open(scratch.path(), vault)?;
        let mut empty = old.inventory();
        empty.generation = current.generation;
        old.confirm(&empty)?;
        old.import_history(importer, vec![])?;
        // Receipts cover individual saves. Materialize their combined result before upload.
        old.log().state_hash().map_err(io::Error::other)?;
        let migration = old.inventory();
        let wanted = log::missing(&migration.have, &current.have).map_err(io::Error::other)?;
        if !wanted.is_empty() {
            disk.preflight_import(&old, &migration, &wanted)?;
            let mut pending = wanted;
            // Losing the response does not establish whether the append
            // committed. Refresh signed receipts before retrying the gap.
            for attempt in 0..=2 {
                let result = self
                    .push(&mut Storage::Local(&mut old), &current, &pending)
                    .await;
                let interrupted = match result {
                    Ok(()) => None,
                    Err(e) if e.kind() == io::ErrorKind::ConnectionAborted => Some(e),
                    Err(e) => return Err(e),
                };
                (current, flags) = self.pull(disk).await?;
                pending = log::missing(&migration.have, &current.have).map_err(io::Error::other)?;
                if pending.is_empty() {
                    break;
                }
                let error = interrupted.ok_or_else(invalid)?;
                if attempt == 2 || current.generation != migration.generation {
                    return Err(error);
                }
                disk.preflight_import(&old, &migration, &pending)?;
            }
        }
        disk.with(|j| {
            if !log::missing(&migration.have, j.receipt())
                .map_err(io::Error::other)?
                .is_empty()
                || j.log()
                    .fingerprint(&migration.have)
                    .map_err(io::Error::other)?
                    != migration.tag
            {
                return Err(invalid());
            }
            j.migrated()
        })?;
        Ok((current, flags))
    }

    async fn originals(&self, vault: &Vault) -> io::Result<Option<crate::legacy::Importer>> {
        #[derive(Deserialize)]
        struct Row {
            library: String,
            seq: u64,
            branch: String,
            parent: String,
            id: String,
            bytes: String,
        }
        #[derive(Deserialize)]
        struct Page {
            rows: Vec<Row>,
            next: Option<String>,
        }
        let mut importer = None;
        let url = format!(
            "{}/import",
            self.url.rsplit_once('/').ok_or_else(invalid)?.0
        );
        let mut cursor: Option<String> = None;
        let mut seq = 0;
        loop {
            let mut req = self.client.get(&url).query(&[("library", &self.live)]);
            if let Some(after) = &cursor {
                req = req.query(&[("after", after)]);
            }
            let Page { rows, next } = serde_json::from_slice(&self.request(req, 44 << 20).await?)?;
            if rows.len() > 64 {
                return Err(invalid());
            }
            let mut last = None;
            for row in rows {
                if row.library != self.live || row.seq > 9007199254740991 || row.seq <= seq {
                    return Err(invalid());
                }
                seq = row.seq;
                last = Some(format!("{}.{seq}", row.library));
                let bytes = STANDARD.decode(row.bytes).map_err(|_| invalid())?;
                importer
                    .get_or_insert_with(|| crate::legacy::Importer::new(vault.clone()))
                    .ingest_routed(&row.id, &bytes, &row.branch, &row.parent, true)
                    .map_err(io::Error::other)?;
            }
            if next.is_none() {
                break;
            }
            if next != last {
                return Err(invalid());
            }
            cursor = next;
        }
        Ok(importer)
    }

    async fn stage_object(&self, id: &str, bytes: Vec<u8>, generation: u32) -> io::Result<()> {
        let req = self
            .client
            .put(format!("{}/objects/{id}", self.url))
            .header("content-type", "application/octet-stream")
            .header("x-weft-generation", generation)
            .body(bytes);
        self.write(req, 1024, None).await?;
        Ok(())
    }

    async fn append(&self, saves: &[Save], prior: Option<&str>) -> io::Result<()> {
        #[derive(serde::Serialize)]
        struct Append<'a> {
            saves: &'a [Save],
        }
        #[derive(Deserialize)]
        struct Reply {
            ok: bool,
        }
        let body = serde_json::to_vec(&Append { saves })?;
        if body.len() > 8 << 20 {
            return Err(invalid());
        }
        let req = self
            .client
            .post(format!("{}/append", self.url))
            .header("content-type", "application/json")
            .body(body);
        let req = if let Some(tag) = prior {
            req.header("if-match", tag)
        } else {
            req
        };
        let response: Reply = serde_json::from_slice(&self.write(req, 1024, None).await?)?;
        if !response.ok {
            return Err(invalid());
        }
        Ok(())
    }

    async fn push(
        &self,
        disk: &mut Storage<'_>,
        inventory: &Inventory,
        want: &[Have],
    ) -> io::Result<()> {
        let ids = disk.with(|j| Ok(j.ordered(want)))?;
        let mut batch = vec![];
        let mut size = 16;
        let mut staged = BTreeSet::new();
        for id in ids {
            let save = disk.with(|j| j.upload(&id, inventory.generation))?;
            let n = serde_json::to_vec(&save)?.len() + 1;
            if flush_before(batch.len(), size, n) {
                self.append(&batch, None).await?;
                batch.clear();
                size = 16;
            }
            for object in &save.objects {
                if !staged.insert(object.clone()) {
                    continue;
                }
                let bytes = disk.with(|j| j.object(object))?;
                self.stage_object(object, bytes, inventory.generation)
                    .await?;
            }
            size += n;
            batch.push(save);
        }
        if !batch.is_empty() {
            self.append(&batch, None).await?
        }
        Ok(())
    }

    /// Pin the outgoing inventory before the first upload. A pen capture
    /// during HTTP remains queued for the next pass.
    async fn sync(
        &self,
        mut disk: Storage<'_>,
        limit: Option<Vec<Have>>,
    ) -> io::Result<(Inventory, ResponseFlags)> {
        let (inventory, flags) = if disk.with(|j| Ok(j.archive_pending()))? {
            self.recover(&mut disk, None).await?
        } else {
            self.pull(&mut disk).await?
        };
        let selected = match limit {
            Some(have) => have,
            None => disk.with(|j| Ok(j.log().have()))?,
        };
        let wanted = log::missing(&selected, &inventory.have).map_err(io::Error::other)?;
        if wanted.is_empty() {
            return Ok((inventory, flags));
        }
        let result = self.push(&mut disk, &inventory, &wanted).await;
        self.verify_upload(&mut disk, &selected, result).await
    }

    async fn verify_upload(
        &self,
        disk: &mut Storage<'_>,
        selected: &[Have],
        result: io::Result<()>,
    ) -> io::Result<(Inventory, ResponseFlags)> {
        let interrupted = match result {
            Err(e) if e.kind() == io::ErrorKind::ConnectionAborted => Some(e),
            Err(e) => return Err(e),
            Ok(()) => None,
        };
        let (after, flags) = self.pull(disk).await?;
        if !log::missing(selected, &after.have)
            .map_err(io::Error::other)?
            .is_empty()
        {
            return Err(interrupted.unwrap_or_else(invalid));
        }
        Ok((after, flags))
    }
}

/// Freeze the verified initial tablet inventory. A later capture belongs
/// to the next ordinary exchange, even if it lands during registration.
pub struct FirstSave {
    anchor: String,
    indexed: Option<String>,
    have: Vec<Have>,
}

impl FirstSave {
    pub fn prepare(log: &Journal, book: &crate::directory::Book, tip: &str) -> io::Result<Self> {
        log.require_agreement()?;
        if log.log().scope() != book.library
            || log.initial() != Some(&book.revision)
            || log.read(tip, "metadata")? != log.read("", "metadata")?
        {
            return Err(invalid());
        }
        let indexed = log
            .latest_save("metadata")
            .filter(|id| *id != book.revision);
        Ok(Self {
            anchor: book.revision.clone(),
            indexed,
            have: log.log().have(),
        })
    }
    pub fn indexed(&self) -> Option<String> {
        self.indexed.clone()
    }
}

#[derive(Default)]
pub struct Registration {
    scopes: BTreeSet<String>,
}

/// Only a completed transfer can issue this receipt. The directory may
/// have advanced meanwhile, so match it against a newly validated candidate.
pub struct StagedBook {
    book: crate::directory::Book,
    indexed: Option<String>,
    disk: std::sync::Weak<Mutex<Journal>>,
}

impl Registration {
    pub const LIMIT: usize = 128;

    pub fn include(
        &mut self,
        staged: &StagedBook,
        disk: &Arc<Mutex<Journal>>,
        entry: &crate::directory::Entry,
    ) -> io::Result<bool> {
        if entry.book.as_ref() != Some(&staged.book)
            || entry.indexed != staged.indexed
            || !staged.disk.ptr_eq(&Arc::downgrade(disk))
        {
            return Ok(false);
        }
        let j = disk.try_lock().map_err(|e| match e {
            std::sync::TryLockError::WouldBlock => io::ErrorKind::WouldBlock.into(),
            std::sync::TryLockError::Poisoned(_) => invalid(),
        })?;
        j.require_agreement()?;
        if !j.is_confirmed(&staged.book.revision)
            || staged
                .indexed
                .as_ref()
                .is_some_and(|id| !j.is_confirmed(id))
            || self.scopes.len() >= Self::LIMIT
            || !self.scopes.insert(staged.book.library.clone())
        {
            return Err(invalid());
        }
        Ok(true)
    }
}

pub struct PreparedSave {
    id: String,
    parent: String,
    children: BTreeSet<String>,
}

impl PreparedSave {
    pub fn id(&self) -> &str {
        &self.id
    }
}

impl Relay {
    pub fn guard_writes(
        &mut self,
        directory: impl Fn() -> io::Result<String> + Send + Sync + 'static,
    ) {
        self.feed.directory = Some(Box::new(directory));
    }

    pub fn select_book(&mut self) {
        if self.stock.is_none() {
            let stock = Self::book_writer(&self.writer, &self.feed.live, true);
            self.stock = Some([stock.clone(), Self::sibling_writer(&stock)]);
            self.writer = Self::book_writer(&self.writer, &self.feed.live, false);
        }
    }

    // These are local copy names retained across upgrades. The network
    // writer identity is a distinct per-installation Ed25519 public key.
    pub fn book_writer(replica: &str, library: &str, stock: bool) -> String {
        let domain = if stock { "stock" } else { "writer" };
        Vault::id(format!("{domain}/1/{replica}/{library}").as_bytes())[..32].into()
    }
    pub fn sibling_writer(stock: &str) -> String {
        Vault::id(format!("sibling/1/{stock}").as_bytes())[..32].into()
    }

    pub fn ready(&self, log: &Journal) -> bool {
        log.attached(&self.writer).is_some()
            || self
                .stock
                .iter()
                .flatten()
                .any(|w| log.attached(w).is_some())
    }

    pub fn pending(&self, log: &Journal, _held: &[String]) -> bool {
        self.ready(log) && !log.fully_confirmed()
    }

    fn observed(&mut self, (inventory, flags): (Inventory, ResponseFlags)) {
        self.window_enabled = flags.window;
        self.checkpoint.observe(inventory.checkpoints.first());
        self.prior = None;
    }

    async fn exchange_book(
        &mut self,
        disk: &Mutex<Journal>,
    ) -> io::Result<(Inventory, ResponseFlags)> {
        let mut storage = Storage::Tablet(disk);
        // The relay checks both the book and the library in the append
        // transaction. Only a stale book tag takes the pull-first path.
        // Never reuse this hint after an interrupted exchange.
        if let Some(tag) = self.prior.take() {
            let next = storage.with(|j| {
                if j.log().scope() != self.feed.live {
                    return Err(invalid());
                }
                let generation = self.feed.generation.load(Ordering::Acquire);
                j.fresh_upload(&tag, generation)
            })?;
            if let Some((save, selected)) = next {
                let sent = self.feed.append(&[save], Some(&tag)).await;
                if !sent.as_ref().is_err_and(|e| {
                    e.get_ref()
                        .is_some_and(|cause| cause.is::<HistoryChanged>())
                }) {
                    return self.feed.verify_upload(&mut storage, &selected, sent).await;
                }
            }
        }
        self.feed.sync(storage, None).await
    }

    pub async fn exchange(&mut self, disk: &Mutex<Journal>) -> io::Result<Vec<String>> {
        let verified = self.exchange_book(disk).await?;
        let warm = verified.1.inline && self.feed.directory.is_some();
        self.observed(verified);
        let journal = disk.lock().map_err(|_| invalid())?;
        let pending = journal.pending_keys();
        if warm && pending.is_empty() && journal.fully_confirmed() {
            self.prior = journal.confirmed_head();
        }
        Ok(pending.into_iter().collect())
    }

    pub async fn pull_pinned(&mut self, disk: &Mutex<Journal>, pin: &str) -> io::Result<()> {
        let mut storage = Storage::Tablet(disk);
        self.observed(self.feed.recover(&mut storage, Some(pin)).await?);
        if !storage.with(|j| Ok(j.is_confirmed(pin)))? {
            return Err(invalid());
        }
        Ok(())
    }

    pub async fn bootstrap(&mut self, disk: &Mutex<Journal>, pin: &str) -> io::Result<()> {
        let mut storage = Storage::Tablet(disk);
        self.observed(self.feed.recover(&mut storage, Some(pin)).await?);
        let (known, pending) = storage.with(|j| Ok((j.contains(pin), !j.fully_confirmed())))?;
        if !known {
            return Err(invalid());
        }
        if pending {
            self.observed(self.feed.sync(storage, None).await?);
        }
        if !disk.lock().map_err(|_| invalid())?.is_confirmed(pin) {
            return Err(invalid());
        }
        Ok(())
    }

    /// The vault already contains all key generations. Commit the replacement
    /// packaging of each unsent save before retrying its original identity.
    pub async fn refresh_key(&self, log: &mut Journal) -> io::Result<()> {
        let pin = self.from.as_deref().ok_or_else(invalid)?;
        self.feed
            .recover(&mut Storage::Local(log), Some(pin))
            .await?;
        if !log.is_confirmed(pin) || log.awaiting_key() {
            return Err(invalid());
        }
        Ok(())
    }

    pub fn prepare_directory(
        &self,
        disk: &Mutex<Journal>,
        parent: &str,
        entries: &[crate::directory::Entry],
    ) -> io::Result<PreparedSave> {
        let bytes = serde_json::to_vec(entries)?;
        crate::directory::decode(&bytes, &self.feed.live).map_err(io::Error::other)?;
        let mut save = self.prepare_root(disk, parent, "directory", bytes)?;
        save.children.extend(
            entries
                .iter()
                .filter_map(|e| e.book.as_ref().map(|b| b.library.clone())),
        );
        Ok(save)
    }

    pub fn prepare_templates(
        &self,
        disk: &Mutex<Journal>,
        parent: &str,
        bytes: Vec<u8>,
    ) -> io::Result<PreparedSave> {
        if bytes.len() > crate::directory::TEMPLATE_LIMIT {
            return Err(invalid());
        }
        self.prepare_root(disk, parent, "templates", bytes)
    }

    fn prepare_root(
        &self,
        disk: &Mutex<Journal>,
        parent: &str,
        key: &str,
        after: Vec<u8>,
    ) -> io::Result<PreparedSave> {
        let mut j = disk.lock().map_err(|_| invalid())?;
        if j.log().scope() != self.feed.live
            || j.directory_head(parent).as_deref() != Some(parent)
            || !j.fully_confirmed()
        {
            return Err(invalid());
        }
        let mut changes = log::Batch::default();
        changes
            .put(key.into(), j.read(parent, key)?, Some(after))
            .map_err(io::Error::other)?;
        let id = j.publish("directory", changes)?;
        Ok(PreparedSave {
            id,
            parent: parent.into(),
            children: BTreeSet::new(),
        })
    }

    pub fn stage_book(
        &self,
        directory: impl Fn() -> io::Result<String> + Send + Sync + 'static,
        disk: Arc<Mutex<Journal>>,
        entry: &crate::directory::Entry,
        first: FirstSave,
    ) -> io::Result<impl std::future::Future<Output = io::Result<StagedBook>> + Send + 'static>
    {
        let book = entry.book.as_ref().ok_or_else(invalid)?;
        if book.revision != first.anchor || entry.indexed != first.indexed {
            return Err(invalid());
        }
        let library = self.feed.live.clone();
        let mut feed = Feed::new(
            self.feed
                .url
                .split_once("/api/encrypted/")
                .ok_or_else(invalid)?
                .0,
            &book.library,
            self.feed.auth.clone(),
            self.feed.client.clone(),
            self.feed.generation.clone(),
        )?;
        // Folder edits and unrelated publications can advance the verified
        // directory between object PUTs. Never replay a cached parent tag.
        feed.directory = Some(Box::new(move || {
            let current = directory()?;
            if !current
                .split_once('/')
                .is_some_and(|(scope, head)| scope == library && identifier(head, 64))
            {
                return Err(invalid());
            }
            Ok(current)
        }));
        let staged = StagedBook {
            book: book.clone(),
            indexed: first.indexed,
            disk: Arc::downgrade(&disk),
        };
        Ok(async move {
            feed.sync(Storage::Tablet(&disk), Some(first.have)).await?;
            Ok(staged)
        })
    }

    pub async fn publish_directory(
        &mut self,
        disk: &Mutex<Journal>,
        parent: String,
        save: PreparedSave,
    ) -> io::Result<()> {
        self.publish_registration(disk, parent, save, Registration::default())
            .await
    }

    pub async fn publish_registration(
        &mut self,
        disk: &Mutex<Journal>,
        parent: String,
        save: PreparedSave,
        registration: Registration,
    ) -> io::Result<()> {
        if save.parent != parent || !registration.scopes.is_subset(&save.children) {
            return Err(invalid());
        }
        self.observed(self.feed.sync(Storage::Tablet(disk), None).await?);
        if !disk.lock().map_err(|_| invalid())?.is_confirmed(&save.id) {
            return Err(invalid());
        }
        Ok(())
    }
}

#[cfg(test)]
mod retirement {
    use super::*;
    use reqwest::header::HeaderMap;

    #[test]
    fn only_small_contiguous_receipts_fit_a_read_hint() {
        let mut row = Have {
            writer: "a".repeat(64),
            ranges: vec![(1, 7)],
        };
        assert_eq!(
            prefix(&[row.clone()]),
            Some(json!([[row.writer, 7]]).to_string())
        );
        assert!(prefix(&[]).is_none());
        assert!(prefix(&vec![row.clone(); 32]).is_none());
        row.ranges.push((9, 10));
        assert!(prefix(&[row]).is_none());
    }

    #[test]
    fn inline_page_requires_the_same_proof_and_survives_reopen() -> io::Result<()> {
        let home = tempfile::tempdir()?;
        let copy = tempfile::tempdir()?;
        let vault = Vault::new(&[61; 16], &[62; 32]).unwrap();
        let mut source = Journal::open(home.path(), vault.clone())?;
        let mut receiver = Journal::open(copy.path(), vault.clone())?;
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../previous-format.fixture.json"))?;
        let [first, last]: [Save; 2] = serde_json::from_value(fixture["saves"].clone())?;
        for entry in [&first, &last] {
            source.receive(entry, &log::Objects::new())?;
        }
        receiver.receive(&first, &log::Objects::new())?;
        receiver.confirm(&receiver.inventory())?;
        let before_progress = receiver.progress();
        let inventory = source.inventory();
        let mut wire = serde_json::to_value(&inventory)?;
        wire["page"] = json!({"saves": [last], "more": false});
        let before = receiver.inventory().tag;
        let want =
            log::missing(&inventory.have, &receiver.inventory().have).map_err(io::Error::other)?;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        runtime.block_on(async {
            let feed = Feed::api(
                "http://127.0.0.1:1",
                &source.log().scope(),
                &format!("chs_{}", "0".repeat(64)),
            )?;
            let mut changed = wire.clone();
            changed["page"]["saves"][0]["signature"] = json!("0".repeat(128));
            for (data, valid) in [(changed, false), (wire, true)] {
                let snapshot: Snapshot = serde_json::from_value(data)?;
                log::ROUTES.set(0);
                let result = feed
                    .receive(
                        want.clone(),
                        snapshot.inventory.generation,
                        &mut Storage::Local(&mut receiver),
                        snapshot.page.unwrap(),
                        Some(&snapshot.inventory),
                    )
                    .await;
                if valid {
                    assert_eq!(result?, want);
                    assert_eq!(
                        log::ROUTES.get(),
                        1,
                        "the immutable incoming route is authenticated once"
                    );
                    assert!(receiver.fully_confirmed());
                    assert_eq!(receiver.progress(), before_progress + 1);
                    receiver.confirm(&snapshot.inventory)?;
                    assert_eq!(receiver.progress(), before_progress + 1);
                } else {
                    assert!(result.is_err());
                    assert_eq!(receiver.inventory().tag, before);
                }
            }
            Ok::<_, io::Error>(())
        })?;
        drop(receiver);
        let restored = Journal::open(copy.path(), vault)?;
        assert!(restored.fully_confirmed());
        assert_eq!(restored.inventory().tag, inventory.tag);
        assert_eq!(restored.log().state_hash(), source.log().state_hash());
        Ok(())
    }

    #[test]
    fn split_at_receipt_boundaries_without_splitting_saves() {
        assert!(!flush_before(0, 16, 2 << 20));
        assert!(!flush_before(499, 16, (1 << 20) - 16));
        assert!(flush_before(499, 16, (1 << 20) - 15));
        assert!(flush_before(500, 16, 1));
        assert!(flush_before(1, 2 << 20, 1));
    }

    #[test]
    fn only_an_explicit_inventory_header_retires_import() {
        let mut headers = HeaderMap::new();
        headers.insert("x-weft-window", "1".parse().unwrap());
        let flags = ResponseFlags::read(&headers);
        assert!(flags.window);
        assert!(!flags.import_retired);
        let key = "x-weft-legacy-import";
        headers.insert(key, "retired".parse().unwrap());
        assert!(ResponseFlags::read(&headers).import_retired);
        headers.append(key, "active".parse().unwrap());
        assert!(!ResponseFlags::read(&headers).import_retired);
        headers.insert(key, "0".parse().unwrap());
        assert!(!ResponseFlags::read(&headers).import_retired);
    }

    #[test]
    fn migration_preflight_checks_existing_receipts_and_complete_pages() -> io::Result<()> {
        use crate::log::{Batch, WriteContext};
        const INK: &str = "10000000-1111-4111-8111-111111111111/ink";
        let vault = Vault::new(&[1; 16], &[2; 32]).unwrap();
        let dir = tempfile::tempdir()?;
        let mut old = Journal::open(dir.path(), vault.clone())?;
        let packets: std::collections::BTreeMap<String, Vec<String>> =
            serde_json::from_str(include_str!("../tests/fixtures/restore-v2.json"))?;
        let mut importer = crate::legacy::Importer::new(vault.clone());
        for packet in &packets["siblings"][..2] {
            let bytes = STANDARD.decode(packet).unwrap();
            importer.ingest(&Vault::id(&bytes), &bytes, false).unwrap();
        }
        old.import_history(importer, Vec::new())?;
        let migration = old.inventory();
        let first = old.initial().unwrap();
        let (prior, refs) = old.package(first)?;
        let seed = crate::legacy::writer_seed(&vault, &prior, &refs).unwrap();
        let branch = prior.legacy_origin(&vault, &refs).unwrap();
        let ink = old
            .log()
            .read(first, INK, |_| unreachable!())
            .unwrap()
            .unwrap();
        let check = |local: &mut Journal| {
            let wanted = log::missing(&migration.have, &local.inventory().have).unwrap();
            assert!(!wanted.is_empty());
            let tag = local.log().tag();
            let result = Storage::Local(local).preflight_import(&old, &migration, &wanted);
            assert_eq!(local.log().tag(), tag);
            result
        };

        let matching_dir = tempfile::tempdir()?;
        let mut matching = Journal::open(matching_dir.path(), vault.clone())?;
        matching.receive(&prior, &refs)?;
        check(&mut matching)?;

        // A different signed save occupies the expected writer and counter.
        // Even if it holds the same page, it cannot vouch for this prefix.
        let changed_dir = tempfile::tempdir()?;
        let mut changed = Journal::open(changed_dir.path(), vault.clone())?;
        let mut batch = Batch::default();
        batch.import(&"a".repeat(64), branch, [7; 32]).unwrap();
        batch.put(INK.into(), None, Some(ink)).unwrap();
        let alternate = changed
            .log()
            .prepare(WriteContext::new(&seed, 1, (0, 0), 0, 0), "import", batch)
            .unwrap();
        changed.receive(&alternate.save, &alternate.objects)?;
        assert_eq!(changed.log().have(), matching.log().have());
        assert_ne!(changed.log().tag(), matching.log().tag());
        let mut readable = changed.log().clone();
        let (next, objects) = old.package(&old.ids()[1])?;
        readable.receive(&next, &objects).unwrap();
        readable.state_hash().unwrap();
        assert_eq!(
            check(&mut changed).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );

        // The combined log must remain readable after merging an existing opaque page.
        let local_dir = tempfile::tempdir()?;
        let mut local = Journal::open(local_dir.path(), vault)?;
        let mut held = Batch::default();
        held.put(INK.into(), None, Some(vec![7])).unwrap();
        let entry = local
            .log()
            .prepare(WriteContext::new(&[3; 32], 1, (0, 0), 1, 0), "edit", held)
            .unwrap();
        local.receive(&entry.save, &entry.objects)?;
        local.log().state_hash().unwrap();
        old.log().state_hash().unwrap();
        assert_eq!(
            check(&mut local).unwrap_err().to_string(),
            "Page needs an earlier edit or an updated reader"
        );

        // Once the relay retires import, a fresh cache may only see the
        // final signed v3 rows and the directory's original legacy alias.
        for id in old.ids() {
            let (save, objects) = old.package(id)?;
            local.receive(&save, &objects)?;
        }
        local.confirm(&local.inventory())?;
        let pin = old.log().legacy_pin(first).unwrap();
        assert!(local.fully_confirmed() && local.is_confirmed(pin));
        assert!(local.log().state_hash().is_err());
        assert!(local.check_import(Some(pin), true).is_err());
        assert!(local.check_import(Some(pin), false)?);
        Ok(())
    }

    #[test]
    fn only_a_fully_confirmed_replacement_can_use_retired_aliases() -> io::Result<()> {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/offline-v2.json"))?;
        let dir = tempfile::tempdir()?;
        let cache = tempfile::tempdir()?;
        let vault = Vault::from_hex(
            fixture["library"].as_str().unwrap(),
            fixture["key"].as_str().unwrap(),
        )
        .unwrap();
        let rows = fixture["rows"].as_array().unwrap();
        let pin = rows[0][0].as_str().unwrap();
        for (i, row) in rows.iter().enumerate() {
            let bytes = STANDARD.decode(row[1].as_str().unwrap()).unwrap();
            let name = format!("{i:016x}.{}", row[0].as_str().unwrap());
            std::fs::write(dir.path().join(name), bytes)?;
        }
        let mut old = Journal::open(dir.path(), vault.clone())?;
        let mut fresh = Journal::open(cache.path(), vault.clone())?;
        let inventory = old.inventory();
        // A v1 recovery key may have no pin. A restart after the first
        // receipt must still fetch the remainder of the archive.
        let partial = tempfile::tempdir()?;
        let mut first = Journal::open(partial.path(), vault.clone())?;
        let (row, blobs) = old.package(old.initial().unwrap())?;
        first.receive(&row, &blobs)?;
        first.confirm(&first.inventory())?;
        drop(first);
        let mut reopened = Journal::open(partial.path(), vault.clone())?;
        assert!(reopened.fully_confirmed());
        assert!(reopened.check_import(None, false)?);

        let mut prefix = None;
        for id in old.ids() {
            let (save, objects) = old.package(id)?;
            fresh.receive(&save, &objects)?;
            prefix.get_or_insert_with(|| fresh.inventory());
        }
        assert!(fresh.check_import(Some(pin), true).is_err());
        // A confirmed first pin cannot hide subsequent offline edits.
        let prefix = prefix.unwrap();
        for log in [&mut fresh, &mut old] {
            log.confirm(&prefix)?;
            assert!(log.is_confirmed(pin));
            assert!(!log.fully_confirmed());
            assert!(log.check_import(Some(pin), true).is_err());
            assert!(log.check_import(Some(pin), false)?);
        }
        fresh.confirm(&inventory)?;
        // Even an identical v3 inventory does not prove a local upgrade
        // has seen the last v2 peer edit.
        old.confirm(&inventory)?;
        assert!(old.is_confirmed(pin));
        assert!(old.check_import(Some(pin), true).is_err());
        assert!(old.check_import(None, true).is_err());
        assert!(old.check_import(Some(pin), false)?);
        assert!(old.archive_pending());
        let canonical = fresh.commitment(pin).unwrap().to_owned();
        assert_ne!(canonical, pin);
        assert!(fresh.check_import(Some(pin), false)?);
        assert!(fresh.check_import(Some(&"f".repeat(64)), true).is_err());
        fresh.rewind()?;
        assert!(fresh.check_import(Some(pin), true).is_err());
        fresh.confirm(&inventory)?;
        fresh.verdict(true, None)?;
        assert!(fresh.check_import(Some(pin), true).is_err());
        fresh.verdict(false, None)?;
        assert!(!fresh.check_import(Some(pin), true)?);
        drop(fresh);
        let mut fresh = Journal::open(cache.path(), vault)?;
        assert!(!fresh.check_import(Some(pin), false)?);
        assert!(fresh.is_confirmed(pin));
        let ink = format!("{}/ink", fixture["page"].as_str().unwrap());
        assert_eq!(fresh.read("", &ink)?, old.read("", &ink)?);
        assert_eq!(fresh.read(pin, &ink)?, old.read(pin, &ink)?);
        Ok(())
    }
}
