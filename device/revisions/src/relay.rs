//! The companion and Rust integrations follow the same encrypted feed.
use crate::history::disk::{GROUP, SMALL};
use crate::{identifier, Action, Changes, Journal, Vault};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{Client, RequestBuilder, Url};
use serde::Deserialize;
use std::{io, sync::Mutex, time::Duration};

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid encrypted notebook")
}

fn disconnected(e: reqwest::Error) -> io::Error {
    io::Error::new(io::ErrorKind::ConnectionAborted, e)
}

pub mod window;

pub const MAX_TRANSFERS: usize = 4;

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
            .timeout(Duration::from_secs(5))
            .body(sealed);
        feed.request(request, 0).await.map(drop)
    }

    /// A restored relay can lack optional covers despite a local receipt.
    pub async fn missing_covers(&self, scopes: &[String]) -> io::Result<Vec<String>> {
        let Some(first) = scopes.first() else {
            return Ok(Vec::new());
        };
        let feed = self.connect(first, None)?.feed;
        let request = feed
            .client
            .post(format!("{}?missing-covers", feed.url))
            .body(serde_json::to_vec(scopes)?);
        let missing: Vec<String> = serde_json::from_slice(&feed.request(request, 2048).await?)?;
        if missing.iter().any(|scope| !scopes.contains(scope)) {
            return Err(invalid());
        }
        Ok(missing)
    }

    /// A cover is optional. The next scan, after checking the local files
    /// again, handles any refusal or missing reply.
    pub async fn put_cover(
        &self,
        scope: &str,
        tip: &str,
        directory: &str,
        sealed: Vec<u8>,
        repair: bool,
    ) -> io::Result<()> {
        let feed = self.connect(scope, None)?.feed;
        let mut request = feed.client.put(format!("{}/cover", feed.url));
        if repair {
            request = request.header("if-none-match", "*");
        }
        let response = request
            .header("x-device-token", &self.token)
            .header("x-base-revision", tip)
            .header("x-weft-directory", directory)
            .timeout(Duration::from_secs(10))
            .body(sealed)
            .send()
            .await
            .map_err(disconnected)?;
        if response.status() != 204 && !(repair && response.status() == 412) {
            return Err(invalid());
        }
        Ok(())
    }

    /// An idle check never advances a journal. A reported difference still
    /// goes through the normal authenticated pull, including after a restore.
    pub async fn changed(&self, mut reports: &[(String, Vec<String>)]) -> io::Result<Vec<String>> {
        let Some((scope, _)) = reports.first() else {
            return Ok(Vec::new());
        };
        let mut unique = std::collections::HashSet::new();
        if reports.iter().any(|(id, tips)| {
            !identifier(id, 32) || !unique.insert(id) || tips.iter().any(|tip| !identifier(tip, 64))
        }) {
            return Err(invalid());
        }
        let feed = self.connect(scope, None)?.feed;
        let url = format!("{}/api/encrypted/changes", self.relay.trim_end_matches('/'));
        let mut changed = Vec::new();
        while !reports.is_empty() {
            let mut size = 2;
            let count = reports
                .iter()
                .take(512)
                .take_while(|(_, tips)| {
                    size += 41 + 67 * tips.len();
                    size <= 1 << 20
                })
                .count();
            // An unusually wide frontier may only fit in an individual pull.
            if count == 0 {
                changed.push(reports[0].0.clone());
                reports = &reports[1..];
                continue;
            }
            let (batch, tail) = reports.split_at(count);
            let request = feed.client.post(&url).body(serde_json::to_vec(batch)?);
            let rows: Vec<String> = match feed.request(request, 32 << 10).await {
                Ok(body) => serde_json::from_slice(&body)?,
                Err(e) if e.kind() == io::ErrorKind::NotFound => {
                    changed.extend(reports.iter().map(|row| row.0.clone()));
                    break;
                }
                Err(e) => return Err(e),
            };
            // The server returns a subsequence, never another library.
            let mut sent = batch.iter();
            for id in rows {
                if !sent.any(|row| row.0 == id) {
                    return Err(invalid());
                }
                changed.push(id);
            }
            reports = tail;
        }
        Ok(changed)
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
            feed: Feed::new(&self.relay, library, auth, client)?,
            writer: self.replica.clone(),
            window_enabled: false,
            stock: None,
            initial: from.is_none(),
            from,
            sent: 0,
        })
    }
}

pub struct Relay {
    feed: Feed,
    window_enabled: bool,
    pub writer: String,
    stock: Option<[String; 2]>,
    pub from: Option<String>,
    sent: usize,
    initial: bool,
}

enum Auth {
    Device(String),
    Api(String),
}

struct Feed {
    client: Client,
    url: String,
    auth: Auth,
    live: String,
    directory: Option<Box<dyn Fn() -> io::Result<String> + Send + Sync>>,
}

// The companion shares its journal with the file watcher. SDK callers
// own theirs outright. Neither holds a lock across an HTTP request.
enum Storage<'a> {
    Tablet(&'a Mutex<Journal>),
    Local(&'a mut Journal),
}

impl Storage<'_> {
    fn with<T>(&mut self, f: impl FnOnce(&mut Journal) -> io::Result<T>) -> io::Result<T> {
        match self {
            Self::Local(log) => f(log),
            Self::Tablet(log) => {
                let work = || f(&mut log.lock().unwrap());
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

#[derive(Deserialize)]
struct Row<T> {
    id: String,
    branch: String,
    parent: String,
    #[serde(default)]
    packet: T,
}

type Receipt<'a> = Row<Option<std::borrow::Cow<'a, [u8]>>>;

fn receipts(body: &[u8]) -> io::Result<Vec<Receipt<'_>>> {
    use std::borrow::Cow;
    let (header, mut bytes) = if let Some(rest) = body.strip_prefix(&[0]) {
        let end = memchr::memchr(b'\n', rest).ok_or_else(invalid)?;
        (&rest[..end], &rest[end + 1..])
    } else {
        (body, &[][..])
    };
    if bytes.len() > 512 << 10 {
        return Err(invalid());
    }
    // An older relay ignores packed=1 and returns JSON with base64 packets.
    let packed = body.first() == Some(&0);
    #[derive(Default, Deserialize)]
    #[serde(untagged)]
    enum Packet {
        #[default]
        #[serde(skip)]
        Detached,
        Legacy(String),
        Length(usize),
    }
    let rows: Vec<Row<Packet>> = serde_json::from_slice(header)?;
    if rows.len() > 128 {
        return Err(invalid());
    }
    let mut result = Vec::with_capacity(rows.len());
    for Row {
        id,
        branch,
        parent,
        packet,
    } in rows
    {
        let packet = match packet {
            Packet::Detached => None,
            Packet::Length(len @ 1..=65536) if packed => {
                let (data, remaining) = bytes.split_at_checked(len).ok_or_else(invalid)?;
                bytes = remaining;
                Some(Cow::Borrowed(data))
            }
            Packet::Legacy(value) if !packed => {
                let data = STANDARD.decode(value).map_err(|_| invalid())?;
                if data.len() > SMALL {
                    return Err(invalid());
                }
                Some(Cow::Owned(data))
            }
            _ => return Err(invalid()),
        };
        result.push(Row {
            id,
            branch,
            parent,
            packet,
        });
    }
    if !bytes.is_empty() {
        return Err(invalid());
    }
    Ok(result)
}

#[test]
fn reads_old_and_packed_feeds_and_rejects_bad_lengths() {
    let row =
        |value: &str| format!(r#"[{{"id":"a","branch":"b","parent":"new","packet":{value}}}]"#);
    let packed = |value: &str| format!("\0{}\nabc", row(value));
    assert_eq!(
        receipts(row("\"YWJj\"").as_bytes()).unwrap()[0]
            .packet
            .as_deref(),
        Some(&b"abc"[..])
    );
    assert_eq!(
        receipts(packed("3").as_bytes()).unwrap()[0]
            .packet
            .as_deref(),
        Some(&b"abc"[..])
    );
    for length in ["0", "-1", "2", "4", "65537", "null", "3.1", "\"YWJj\""] {
        assert!(receipts(packed(length).as_bytes()).is_err());
    }
    assert!(receipts(format!("\0{}\n", row("null")).as_bytes()).is_err());
    assert!(receipts(row("3").as_bytes()).is_err());
    assert!(receipts(b"\0[]").is_err());
}

#[derive(serde::Serialize)]
struct Upload(String, String, String, String, String);

impl Row<Vec<u8>> {
    fn local(log: &Journal, id: &str) -> io::Result<Self> {
        let (branch, parent) = log.route(id).ok_or_else(invalid)?;
        Ok(Self {
            id: id.into(),
            branch: branch.into(),
            parent: parent.into(),
            packet: log.packet(id)?,
        })
    }

    fn upload(&self, scope: &str) -> Upload {
        Upload(
            scope.into(),
            self.branch.clone(),
            self.parent.clone(),
            self.id.clone(),
            STANDARD.encode(&self.packet),
        )
    }
}

/// A validated prefix and, if the writer advanced, its proposed merge.
/// The next scan can discard either without changing the journal.
pub struct FirstSave {
    through: usize,
    proposal: Option<Row<Vec<u8>>>,
}

impl FirstSave {
    pub fn prepare(log: &Journal, book: &crate::directory::Book, writer: &str) -> io::Result<Self> {
        // Include the writer's first receipt even if it has no edits.
        // A backup taken as soon as the book appears must cover it too.
        let last = log.ids().position(|id| id == writer).ok_or_else(invalid)?;
        let proposal = match log.prepare_merge(writer)? {
            Some((parent, packet)) if parent == book.revision => Some(Row {
                id: Vault::id(&packet),
                branch: book.library.clone(),
                parent,
                packet,
            }),
            Some(_) => return Err(invalid()),
            None => None,
        };
        Ok(Self {
            through: last + 1,
            proposal,
        })
    }

    pub fn indexed(&self) -> Option<String> {
        self.proposal.as_ref().map(|row| row.id.clone())
    }
}

/// First saves and the directory row that makes them reachable commit
/// together. Large packets wait in temporary relay storage until then.
#[derive(Default)]
pub struct Registration {
    rows: Vec<Upload>,
    staged_bytes: usize,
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
        Self::new(relay, library, Auth::Api(api.into()), http_client()?)
    }

    async fn push(
        &self,
        mut disk: Storage<'_>,
        range: std::ops::Range<usize>,
        writers: &[&str],
        mut initial: bool,
    ) -> io::Result<bool> {
        let mut rows = Vec::new();
        let mut parts: Vec<Upload> = Vec::new();
        for slot in range {
            let pending = disk.with(|log| {
                let id = &log.ids()[slot];
                let (branch, _) = log.route(id).ok_or_else(invalid)?;
                // Only the originating tablet can have unsent live revisions
                // before its first fork. Never republish a missing peer entry.
                initial &= branch == self.live;
                if log.history().is_confirmed(id) {
                    return Ok(None);
                }
                if !writers.contains(&branch) && !initial {
                    return Err(invalid());
                }
                Ok(Some((Row::local(log, id)?, log.is_part(id))))
            })?;
            let Some((row, part)) = pending else { continue };
            // One capture is a contiguous chain of Parts and its final Edit.
            // A refused suffix must never leave a charged, unusable prefix.
            if part || !parts.is_empty() {
                if let Some(last) = parts.last() {
                    if last.1 != row.branch || last.3 != row.parent {
                        return Err(invalid());
                    }
                } else {
                    self.flush(&mut rows).await?;
                }
                parts.push(self.stage(&self.live, row, SMALL, None).await?);
                if !part {
                    self.commit(&parts, None).await?;
                    parts.clear();
                }
            } else if row.packet.len() <= SMALL {
                rows.push(row);
                if rows.len() == 128 {
                    self.flush(&mut rows).await?;
                }
            } else {
                self.flush(&mut rows).await?;
                self.put(&row.id, &row.branch, &row.parent, row.packet)
                    .await?;
            }
        }
        if !parts.is_empty() {
            return Err(invalid());
        }
        self.flush(&mut rows).await?;
        Ok(initial)
    }

    async fn commit(&self, rows: &[Upload], directory: Option<&str>) -> io::Result<()> {
        let url = format!("{}commit", self.url.strip_suffix(&self.live).unwrap());
        let request = self.client.post(url).body(serde_json::to_vec(rows)?);
        let ids: Vec<String> =
            serde_json::from_slice(&self.write(request, 67 * rows.len() + 1, directory).await?)?;
        if !ids.iter().eq(rows.iter().map(|r| &r.3)) {
            return Err(invalid());
        }
        Ok(())
    }

    async fn flush(&self, rows: &mut Vec<Row<Vec<u8>>>) -> io::Result<()> {
        if rows.len() == 1 {
            let row = rows.pop().unwrap();
            self.put(&row.id, &row.branch, &row.parent, row.packet)
                .await?;
        } else if !rows.is_empty() {
            let body: Vec<_> = rows.drain(..).map(|r| r.upload(&self.live)).collect();
            self.commit(&body, None).await?;
        }
        Ok(())
    }

    fn new(relay: &str, library: &str, auth: Auth, client: Client) -> io::Result<Self> {
        let origin = origin(relay)?;
        if !identifier(library, 32) {
            return Err(invalid());
        }
        Ok(Self {
            client,
            url: format!("{origin}/api/encrypted/{library}"),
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

    async fn response(&self, request: RequestBuilder, limit: usize) -> io::Result<(Vec<u8>, bool)> {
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
                if let Some(check) = &self.directory {
                    check()?;
                }
                response = request.send().await.map_err(disconnected)?;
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
            let kind = match response.status().as_u16() {
                401 | 403 => io::ErrorKind::PermissionDenied,
                404 => io::ErrorKind::NotFound,
                409 => io::ErrorKind::AlreadyExists,
                429 => io::ErrorKind::WouldBlock,
                500 | 502..=504 => io::ErrorKind::ConnectionAborted,
                _ => io::ErrorKind::Other,
            };
            return Err(io::Error::new(kind, response.status().to_string()));
        }
        let bytes = Self::body(&mut response, limit).await?;
        let window = response
            .headers()
            .get("x-weft-window")
            .is_some_and(|v| v == "1");
        Ok((bytes, window))
    }

    async fn put(&self, id: &str, branch: &str, parent: &str, bytes: Vec<u8>) -> io::Result<()> {
        let request = self
            .client
            .put(format!("{}/{id}?branch={branch}", self.url))
            .header("x-base-revision", parent)
            .body(bytes);
        self.receipt(request, id, None).await
    }

    async fn receipt(
        &self,
        request: RequestBuilder,
        id: &str,
        head: Option<&str>,
    ) -> io::Result<()> {
        let receipt: serde_json::Value =
            serde_json::from_slice(&self.write(request, 1024, head).await?)?;
        if receipt["id"] != id {
            return Err(invalid());
        }
        Ok(())
    }

    async fn stage(
        &self,
        scope: &str,
        mut row: Row<Vec<u8>>,
        inline: usize,
        head: Option<&str>,
    ) -> io::Result<Upload> {
        if row.packet.len() > inline {
            let base = self.url.strip_suffix(&self.live).unwrap();
            let request = self
                .client
                .put(format!("{base}{scope}/{}?stage=1", row.id))
                .header("x-base-revision", &row.parent)
                .body(std::mem::take(&mut row.packet));
            self.receipt(request, &row.id, head).await?;
        }
        Ok(row.upload(scope))
    }

    async fn pull(&self, mut disk: Storage<'_>, writers: &[&str]) -> io::Result<bool> {
        loop {
            let have = disk.with(|log| Ok(serde_json::to_vec(&log.history().frontier())?))?;
            let request = self
                .client
                .post(&self.url)
                .query(&[("inline", "1"), ("batch", "1"), ("packed", "1")])
                .body(have);
            let (body, window) = self.response(request, 768 << 10).await?;
            let rows = receipts(&body)?;
            let count = rows.len();
            if count > 0 {
                let result = self.receive(&mut disk, writers, rows).await;
                // Keep the verified prefix even if a later download failed.
                let _ = disk.with(|log| log.save_frontier());
                result?;
            }
            if count < 128 {
                return Ok(window);
            }
        }
    }

    async fn receive(
        &self,
        disk: &mut Storage<'_>,
        writers: &[&str],
        rows: Vec<Receipt<'_>>,
    ) -> io::Result<()> {
        let mut rows = rows.as_slice();
        while let Some((row, rest)) = rows.split_first() {
            if let Some(group) = rows.first_chunk::<GROUP>() {
                if disk.with(|log| {
                    if !log.ids().len().is_multiple_of(GROUP) {
                        return Ok(false);
                    }
                    let mut data = [&[][..]; GROUP];
                    for (row, bytes) in group.iter().zip(&mut data) {
                        if log.history().contains(&row.id)
                            || writers.contains(&row.branch.as_str())
                            || (row.parent == "new" && row.branch != self.live)
                        {
                            return Ok(false);
                        }
                        let Some(body) = row.packet.as_deref().filter(|b| b.len() <= SMALL) else {
                            return Ok(false);
                        };
                        *bytes = body;
                    }
                    log.receive_group(std::array::from_fn(|i| {
                        let r = &group[i];
                        (r.branch.as_str(), r.parent.as_str(), r.id.as_str(), data[i])
                    }))
                })? {
                    rows = &rows[GROUP..];
                    continue;
                }
            }
            let Row {
                id,
                branch,
                parent,
                packet,
            } = row;
            rows = rest;
            if !identifier(id, 64) || (parent == "new" && branch != &self.live) {
                return Err(invalid());
            }
            let known = disk.with(|log| match log.route(id) {
                Some(pair) if pair != (branch.as_str(), parent.as_str()) => Err(invalid()),
                entry => Ok(entry.is_some()),
            })?;
            if !known || packet.is_some() {
                if !known && writers.contains(&branch.as_str()) {
                    return Err(invalid());
                }
                let downloaded;
                let bytes = if let Some(data) = packet {
                    data.as_ref()
                } else {
                    downloaded = self
                        .request(self.client.get(format!("{}/{id}", self.url)), 32 << 20)
                        .await?;
                    &downloaded
                };
                disk.with(|log| log.receive(id, bytes, branch, parent))?;
            } else {
                disk.with(|log| log.received_locally(id))?;
            }
        }
        Ok(())
    }
}

impl Relay {
    /// Bind child commits to the directory snapshot that admitted them.
    /// Reads, directory writes and standalone notebooks have no precondition.
    pub fn guard_writes(
        &mut self,
        directory: impl Fn() -> io::Result<String> + Send + Sync + 'static,
    ) {
        self.feed.directory = Some(Box::new(directory));
    }

    /// A tablet shares the encrypted journal between its editor and optional
    /// reMarkable Cloud copy. Keep the existing editor ID on upgrade.
    pub fn select_book(&mut self) {
        if self.stock.is_none() {
            let stock = Self::book_writer(&self.writer, &self.feed.live, true);
            self.stock = Some([stock.clone(), Self::sibling_writer(&stock)]);
            self.writer = Self::book_writer(&self.writer, &self.feed.live, false);
        }
    }

    pub fn book_writer(replica: &str, library: &str, stock: bool) -> String {
        let domain = if stock { "stock" } else { "writer" };
        Vault::id(format!("{domain}/1/{replica}/{library}").as_bytes())[..32].into()
    }

    // A stock conflict has two independent inputs, even when both arrive
    // in a single batch. Reuse this branch for later conflicts in this book.
    pub fn sibling_writer(stock: &str) -> String {
        Vault::id(format!("sibling/1/{stock}").as_bytes())[..32].into()
    }

    fn writers(&self) -> Vec<&str> {
        std::iter::once(self.writer.as_str())
            .chain(self.stock.iter().flatten().map(String::as_str))
            .collect()
    }

    fn check_writers(&self, log: &Journal) -> io::Result<()> {
        let h = log.history();
        if !h.accepts_writer(&self.writer, false)
            || self
                .stock
                .iter()
                .flatten()
                .any(|s| !h.accepts_writer(s, true))
        {
            return Err(invalid());
        }
        Ok(())
    }

    pub fn ready(&self, log: &Journal) -> bool {
        self.writers()
            .iter()
            .any(|w| log.history().head(w).is_some())
    }

    async fn pull(&self, disk: &Mutex<Journal>) -> io::Result<bool> {
        self.feed.pull(Storage::Tablet(disk), &self.writers()).await
    }

    // A reply can disappear after commit. Pull the exact ID before retrying,
    // just as we do on success. A definite refusal still goes to the caller.
    async fn confirm<T>(
        &self,
        disk: &Mutex<Journal>,
        ids: &[String],
        result: io::Result<T>,
    ) -> io::Result<Option<T>> {
        if result
            .as_ref()
            .is_err_and(|e| e.kind() != io::ErrorKind::ConnectionAborted)
        {
            return result.map(Some);
        }
        let confirmed = || {
            let log = disk.lock().unwrap();
            ids.iter().all(|id| log.history().is_confirmed(id))
        };
        if !confirmed() {
            self.pull(disk).await?;
            if !confirmed() {
                return Err(result.err().unwrap_or_else(invalid));
            }
        }
        Ok(result.ok())
    }

    /// Open the journal with the updated credential before calling this.
    /// A clean writer only needs to download the new receipts. With offline
    /// edits, return a verified sibling to install in one directory exchange.
    /// Dropping it leaves the original journal and writer unchanged.
    pub async fn refresh_key(&self, log: &mut Journal) -> io::Result<Option<tempfile::TempDir>> {
        self.check_writers(log)?;
        let pin = self.from.as_deref().ok_or_else(invalid)?;
        if !log.history().on_branch(&self.feed.live, pin) {
            return Err(invalid());
        }
        if !log.awaiting_key() {
            return log
                .history()
                .live_contains(&self.feed.live, pin)
                .then_some(None)
                .ok_or_else(invalid);
        }
        let writers = self.writers();
        let mut staged = log.stage_key(&self.feed.live, &writers)?;
        let (target, protected) = match &mut staged {
            Some((_, next)) => (next, &[][..]),
            None => (&mut *log, writers.as_slice()),
        };
        self.feed.pull(Storage::Local(target), protected).await?;
        let h = target.history();
        if !h.live_contains(&self.feed.live, pin) || !h.fully_confirmed() {
            return Err(invalid());
        }
        if let Some((dir, mut next)) = staged {
            next.resume_writers(log, &writers)?;
            self.check_writers(&next)?;
            return Ok(Some(dir));
        }
        Ok(None)
    }

    pub async fn bootstrap(&mut self, disk: &Mutex<Journal>, pin: &str) -> io::Result<()> {
        self.pull_pinned(disk, pin).await?;
        if !disk.lock().unwrap().history().fully_confirmed() {
            return Err(invalid());
        }
        Ok(())
    }

    /// Fetch an existing archive without publishing or adopting pending local edits.
    pub async fn pull_pinned(&mut self, disk: &Mutex<Journal>, pin: &str) -> io::Result<()> {
        let window = self.pull(disk).await?;
        if !disk.lock().unwrap().history().is_confirmed(pin) {
            return Err(invalid());
        }
        self.window_enabled = window;
        Ok(())
    }

    /// The live directory is a compare-and-swap. Keep local enrollment
    /// records until a subsequent pull confirms the new membership.
    pub fn prepare_directory(
        &self,
        disk: &Mutex<Journal>,
        parent: &str,
        entries: &[crate::directory::Entry],
    ) -> io::Result<Vec<u8>> {
        let bytes = serde_json::to_vec(entries)?;
        crate::directory::decode(&bytes, &self.feed.live).map_err(io::Error::other)?;
        self.prepare_root(disk, parent, "directory", bytes)
    }

    pub fn prepare_templates(
        &self,
        disk: &Mutex<Journal>,
        parent: &str,
        bytes: Vec<u8>,
    ) -> io::Result<Vec<u8>> {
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
    ) -> io::Result<Vec<u8>> {
        let branch = &self.feed.live;
        Storage::Tablet(disk).with(|log| {
            if log.history().directory_head(parent).as_deref() != Some(parent) {
                return Err(invalid());
            }
            let mut changes = Changes::new();
            log.add_change(&mut changes, parent, key.into(), Some(after))?;
            log.history()
                .prepare(
                    branch.clone(),
                    parent.into(),
                    Action::Edit,
                    String::new(),
                    changes,
                )
                .map_err(io::Error::other)
        })
    }

    /// Freeze the prefix through the inspected save. Keep its merge out of
    /// the journal until the relay confirms the registration, even on retry.
    pub async fn stage_book(
        &self,
        registration: &mut Registration,
        head: &str,
        disk: &Mutex<Journal>,
        entry: &crate::directory::Entry,
        initial: FirstSave,
    ) -> io::Result<bool> {
        let book = entry.book.as_ref().ok_or_else(invalid)?;
        let FirstSave { through, proposal } = initial;
        let end = through + usize::from(proposal.is_some());
        // A long offline history gets its own transaction.
        if !registration.rows.is_empty() && registration.rows.len() + end >= 128 {
            return Ok(false);
        }
        // Reserve 8 KiB for the directory. Each row has at most 192 hex
        // digits and 18 JSON separators. Stage data exceeding its share
        // of the 32 MiB request instead of buffering it on the tablet.
        let per_row = ((32_usize << 20) - 8192) / end.max(1);
        let inline = per_row.checked_sub(210).ok_or_else(|| {
            io::Error::other("Initial history exceeds the registration request size")
        })? / 4
            * 3;
        let inline = inline.min(SMALL);
        let mut rows = Vec::with_capacity(end);
        let mut staged = registration.staged_bytes;
        let prefix =
            (0..through).map(|i| Storage::Tablet(disk).with(|log| Row::local(log, &log.ids()[i])));
        for row in prefix.chain(proposal.map(Ok)) {
            let row = row?;
            if row.packet.len() > inline {
                staged += row.packet.len();
                if !registration.rows.is_empty() && staged > 192 << 20 {
                    return Ok(false);
                }
            }
            rows.push(
                self.feed
                    .stage(&book.library, row, inline, Some(head))
                    .await?,
            );
        }
        registration.rows.extend(rows);
        registration.staged_bytes = staged;
        Ok(true)
    }

    pub async fn publish_directory(
        &mut self,
        disk: &Mutex<Journal>,
        parent: String,
        bytes: Vec<u8>,
    ) -> io::Result<()> {
        self.publish_registration(disk, parent, bytes, Registration::default())
            .await
    }

    pub async fn publish_registration(
        &mut self,
        disk: &Mutex<Journal>,
        parent: String,
        bytes: Vec<u8>,
        mut registration: Registration,
    ) -> io::Result<()> {
        let branch = &self.feed.live;
        let id = Vault::id(&bytes);
        let result = if registration.rows.is_empty() {
            self.feed.put(&id, branch, &parent, bytes).await
        } else {
            let row = Row {
                id: id.clone(),
                branch: branch.clone(),
                parent: parent.clone(),
                packet: bytes,
            };
            registration
                .rows
                .push(self.feed.stage(branch, row, SMALL, Some(&parent)).await?);
            self.feed.commit(&registration.rows, Some(&parent)).await
        };
        self.confirm(disk, &[id], result).await?;
        if !disk.lock().unwrap().history().fully_confirmed() {
            return Err(invalid());
        }
        Ok(())
    }

    /// A peer can publish during our last merge. The receipt pull confirms
    /// that tip even though it was absent from the earlier merge list.
    pub fn pending(&self, log: &Journal, held: &[String]) -> bool {
        let h = log.history();
        if !self.ready(log) {
            return false;
        }
        !h.fully_confirmed()
            || h.replica_tips()
                .map_or(true, |tips| tips.iter().any(|tip| !held.contains(tip)))
            || self.writers().iter().any(|writer| {
                !h.is_replica(writer)
                    && h.head(writer)
                        .is_some_and(|id| !held.contains(&id) && h.needs_merge(&id).unwrap_or(true))
            })
    }

    /// Return edits that need another input before retrying the merge.
    pub async fn exchange(&mut self, disk: &Mutex<Journal>) -> io::Result<Vec<String>> {
        self.pull(disk).await?;
        // Capture can continue during the upload. Freeze the inputs at
        // one journal boundary and confirm all before advancing sent.
        let writers = self.writers();
        let (end, sources) = {
            let log = disk.lock().unwrap();
            self.check_writers(&log)?;
            let sources: Vec<_> = writers
                .iter()
                .filter_map(|w| log.history().head(w))
                .collect();
            if sources.is_empty() {
                return Err(invalid());
            }
            let end = log.ids().len();
            (end, sources)
        };
        let result = self
            .feed
            .push(
                Storage::Tablet(disk),
                self.sent..end,
                &writers,
                self.initial,
            )
            .await;
        if let Some(initial) = self.confirm(disk, &sources, result).await? {
            self.sent = end;
            self.initial = initial;
        }
        // A peer can disconnect after publishing. Finish its merge too.
        let peers = Storage::Tablet(disk).with(|log| {
            let h = log.history();
            let mut tips = h.replica_tips().map_err(io::Error::other)?;
            let writers = self.writers();
            tips.retain(|tip| !writers.iter().any(|w| h.on_branch(w, tip)));
            Ok(tips)
        })?;
        let mut held = Vec::new();
        for tip in sources.into_iter().chain(peers) {
            if !disk.lock().unwrap().history().is_confirmed(&tip) {
                return Err(invalid());
            }
            let proposal = Storage::Tablet(disk).with(|log| log.prepare_merge(&tip));
            let (parent, bytes) = match proposal {
                Ok(Some(pair)) => pair,
                Ok(None) => continue,
                Err(e)
                    if e.kind() == io::ErrorKind::Other
                        && crate::history::merge_conflict(&e.to_string()) =>
                {
                    held.push(tip);
                    continue;
                }
                Err(e) => return Err(e),
            };
            // Accept the proposal only when it appears on the live branch.
            let id = Vault::id(&bytes);
            let result = self.feed.put(&id, &self.feed.live, &parent, bytes).await;
            self.confirm(disk, &[id], result).await?;
            held.clear(); // Reconsider earlier edits against this new parent.
        }
        Ok(held)
    }
}

/// A local encrypted journal backed by an authenticated relay. One directory
/// belongs to one notebook. Keep the recovery file outside that directory.
pub struct Notebook {
    log: Journal,
    feed: Feed,
    document: String,
}

/// A verified directory snapshot. Each book opens its own journal lazily.
pub struct Library {
    entries: Vec<crate::directory::Entry>,
    directory: String,
    cache: std::path::PathBuf,
    key: crate::RecoveryKey,
    api: String,
}

impl crate::directory::Entry {
    fn notebook(&self, relay: &str) -> io::Result<crate::RecoveryKey> {
        let book = self.book.as_ref().ok_or_else(invalid)?;
        Ok(crate::RecoveryKey {
            version: 1,
            document: self.document.clone(),
            relay: relay.into(),
            library: book.library.clone(),
            key: book.key.clone(),
            revision: Some(book.revision.clone()),
            pins: None,
        })
    }
}

impl crate::RecoveryKey {
    // Shared by online SDK opens and offline account export recovery.
    pub fn directory(
        &self,
        head: &str,
        read: impl Fn(&str) -> io::Result<Option<Vec<u8>>>,
    ) -> io::Result<Vec<crate::directory::Entry>> {
        let pin = self.revision.as_deref().ok_or_else(invalid)?;
        let decode = |at: &str| {
            let bytes = read(at)?.ok_or_else(invalid)?;
            self.checked_directory(&bytes, at).map_err(io::Error::other)
        };
        if self.pinned() && head != pin {
            decode(pin)?;
        }
        decode(head)
    }
}

impl Library {
    /// Open a library with a single Settings key and a trusted origin.
    pub async fn from_api_key(
        relay: &str,
        secret: &str,
        cache: &std::path::Path,
    ) -> io::Result<Self> {
        let relay = origin(relay)?;
        let access = crate::access::parse_api_key(secret, &relay).map_err(|_| invalid())?;
        Self::recover(&relay, access.file.as_bytes(), &access.authorization, cache).await
    }

    pub async fn recover(
        relay: &str,
        key_file: &[u8],
        api: &str,
        cache: &std::path::Path,
    ) -> io::Result<Self> {
        let key = crate::parse_recovery_key(key_file, relay).map_err(|_| invalid())?;
        if key.version == 1 {
            return Err(invalid());
        }
        let root = Notebook::load(relay, api, &journal_dir(cache, &key.library)?, &key).await?;
        let head = root
            .history()
            .directory_head(key.revision.as_deref().ok_or_else(invalid)?)
            .ok_or_else(invalid)?;
        let mut entries = key.directory(&head, |at| root.read(at, "directory"))?;
        let view = crate::directory::visibility(&entries).map_err(io::Error::other)?;
        entries
            .retain(|e| !view.excluded.contains(&e.document) && !view.trash.contains(&e.document));
        Ok(Self {
            directory: format!("{}/{head}", key.library),
            entries,
            cache: cache.into(),
            key,
            api: api.into(),
        })
    }

    /// Native document IDs and metadata for visible files and folders.
    pub fn list(&self) -> impl Iterator<Item = (&str, &str)> {
        self.entries
            .iter()
            .map(|e| (e.document.as_str(), e.metadata.as_str()))
    }

    pub async fn open(&self, document: &str) -> io::Result<Notebook> {
        let entry = self
            .entries
            .iter()
            .find(|e| e.document == document)
            .ok_or_else(invalid)?;
        let book = entry.book.as_ref().ok_or_else(invalid)?;
        let key = entry.notebook(&self.key.relay)?;
        let mut child = Notebook::load(
            &self.key.relay,
            &self.api,
            &journal_dir(&self.cache, &book.library)?,
            &key,
        )
        .await?;
        if !child.history().covers_key(&self.key)
            || entry.indexed.as_ref().is_some_and(|id| {
                !child
                    .history()
                    .live_range(&book.library, &book.revision, id)
            })
        {
            return Err(invalid());
        }
        let directory = self.directory.clone();
        child.feed.directory = Some(Box::new(move || Ok(directory.clone())));
        Ok(child)
    }
}

fn journal_dir(cache: &std::path::Path, scope: &str) -> io::Result<std::path::PathBuf> {
    let dir = cache.join(scope);
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

impl Notebook {
    /// Publish a prepared notebook or library. Only a byte-for-byte
    /// prefix can be resumed. Read back every packet before listing the notebook.
    pub async fn publish_initial(
        relay: &str,
        key_file: &[u8],
        api_key: &str,
        directory: &std::path::Path,
    ) -> io::Result<String> {
        let key = crate::parse_recovery_key(key_file, relay).map_err(|_| invalid())?;
        if key.version == 1 {
            return Self::upload_initial(key, api_key, directory, None).await;
        }
        if key.pinned() {
            return Err(invalid());
        }
        // The first directory holds all the notebook keys. Open the sealed
        // revision offline so a partial upload never appears in My files.
        let scope = &key.library;
        let pin = key.revision.as_deref().ok_or_else(invalid)?;
        let feed = Feed::api(relay, scope, api_key)?;
        let sealed = crate::history::disk::read_packet(&directory.join("directory"))?;
        let mut h =
            crate::History::new(Vault::from_hex(scope, &key.key).map_err(io::Error::other)?);
        h.receive(scope, "new", pin, &sealed)
            .map_err(io::Error::other)?;
        if h.directory_head(pin).is_none() {
            return Err(invalid());
        }
        let bytes = h
            .apply(pin, &sealed, "directory", None)
            .map_err(io::Error::other)?
            .ok_or_else(invalid)?;
        let entries = crate::directory::decode(&bytes, scope).map_err(io::Error::other)?;
        if entries.is_empty() || entries.iter().any(|e| e.indexed.is_some()) {
            return Err(invalid());
        }
        for entry in entries.iter().filter(|e| e.book.is_some()) {
            let child = entry.notebook(relay)?;
            let dir = directory.join(&child.library);
            Self::upload_initial(child, api_key, &dir, Some(entry)).await?;
        }
        feed.put(pin, scope, "new", sealed).await?;
        let dir = tempfile::tempdir()?;
        let copy = Self::load(relay, api_key, dir.path(), &key).await?;
        if copy.log.ids().len() != 1 || copy.history().directory_head(pin).as_deref() != Some(pin) {
            return Err(invalid());
        }
        Ok(pin.to_owned())
    }

    async fn upload_initial(
        key: crate::RecoveryKey,
        api_key: &str,
        directory: &std::path::Path,
        listing: Option<&crate::directory::Entry>,
    ) -> io::Result<String> {
        let pin = key.revision.ok_or_else(invalid)?;
        let scope = &key.library;
        let feed = Feed::api(&key.relay, scope, api_key)?;
        let vault = || Vault::from_hex(scope, &key.key).map_err(io::Error::other);
        let mut log = Journal::open(directory, vault()?)?;
        let end = log.ids().len();
        if end == 0
            || log.history().head(scope).as_ref() != Some(&pin)
            || log.ids()[end - 1] != pin
            || log.ids().any(|id| {
                log.route(id).is_none_or(|(b, _)| b != scope) || log.history().is_confirmed(id)
            })
            || log.read(&pin, "document")?.as_deref() != Some(key.document.as_bytes())
        {
            return Err(invalid());
        }
        if let Some(entry) = listing {
            let content: serde_json::Value =
                serde_json::from_slice(&log.read(&pin, "content")?.ok_or_else(invalid)?)?;
            let kind = &entry.book.as_ref().ok_or_else(invalid)?.kind;
            if log.read(&pin, "metadata")?.as_deref() != Some(entry.metadata.as_bytes())
                || crate::catalogue::document_kind(&content) != Some(kind.as_str())
            {
                return Err(invalid());
            }
        }
        let dir = tempfile::tempdir()?;
        let mut copy = Journal::open(dir.path(), vault()?)?;
        feed.pull(Storage::Local(&mut copy), &[]).await?;
        let start = copy.ids().len();
        if !copy.ids().eq(log.ids().take(start)) {
            return Err(invalid());
        }
        if start < end {
            feed.push(Storage::Local(&mut log), start..end, &[scope], false)
                .await?;
            feed.pull(Storage::Local(&mut copy), &[]).await?;
            if !copy.ids().eq(log.ids()) {
                return Err(invalid());
            }
        }
        Ok(pin)
    }

    /// The caller chooses the trusted origin independently of the key file.
    /// The API key authorizes HTTP requests. Only the recovery key opens the log.
    pub async fn recover(
        relay: &str,
        key_file: &[u8],
        api_key: &str,
        directory: &std::path::Path,
    ) -> io::Result<Self> {
        let key = crate::parse_recovery_key(key_file, relay).map_err(|_| invalid())?;
        if key.version != 1 {
            return Err(invalid());
        }
        Self::load(relay, api_key, directory, &key).await
    }

    async fn load(
        relay: &str,
        api_key: &str,
        directory: &std::path::Path,
        key: &crate::RecoveryKey,
    ) -> io::Result<Self> {
        let feed = Feed::api(relay, &key.library, api_key)?;
        let vault = Vault::from_hex(&key.library, &key.key).map_err(io::Error::other)?;
        let mut book = Self {
            log: Journal::open(directory, vault)?,
            feed,
            document: key.document.clone(),
        };
        book.sync().await?;
        if key
            .revision
            .as_deref()
            .is_some_and(|id| !book.history().live_contains(book.library(), id))
            || key.version == 1
                && book.read(&book.head(), "document")?.as_deref() != Some(book.document.as_bytes())
        {
            return Err(invalid());
        }
        Ok(book)
    }

    pub fn library(&self) -> &str {
        &self.feed.live
    }

    pub fn document(&self) -> &str {
        &self.document
    }

    pub fn history(&self) -> &crate::History {
        self.log.history()
    }

    pub fn head(&self) -> String {
        self.history()
            .live_head(self.library())
            .expect("verified live history")
    }

    pub fn read(&self, revision: &str, key: &str) -> io::Result<Option<Vec<u8>>> {
        self.log.read(revision, key)
    }

    pub fn pages(&self, revision: &str) -> io::Result<Vec<String>> {
        let content = self.read(revision, "content")?.ok_or_else(invalid)?;
        crate::catalogue::document_pages(&content).map_err(io::Error::other)
    }

    /// Pull all published branches. A truncated feed cannot replace local history.
    pub async fn sync(&mut self) -> io::Result<()> {
        self.feed.pull(Storage::Local(&mut self.log), &[]).await?;
        if !self.history().fully_confirmed() || self.history().live_head(self.library()).is_none() {
            return Err(invalid());
        }
        Ok(())
    }

    /// Merge a known writer or fork into the published notebook. After
    /// losing a reply, sync and retry with the same immutable source ID.
    pub async fn merge(&mut self, source: &str) -> io::Result<Option<String>> {
        match self.log.prepare_merge(source)? {
            Some((_, sealed)) => self.publish(&sealed).await.map(Some),
            None => Ok(None),
        }
    }

    /// Publish bytes returned by History::prepare. Retry the same bytes after
    /// a lost response. AlreadyExists means another edit advanced the branch.
    pub async fn publish(&mut self, sealed: &[u8]) -> io::Result<String> {
        let id = Vault::id(sealed);
        let route = self.log.submission(&id, sealed)?;
        self.feed
            .put(&id, &route[0], &route[1], sealed.to_vec())
            .await?;
        self.sync().await?;
        if !self.history().is_confirmed(&id) {
            return Err(invalid());
        }
        Ok(id)
    }
}
