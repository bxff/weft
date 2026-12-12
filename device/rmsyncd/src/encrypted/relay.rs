use super::*;
use reqwest::{Client, RequestBuilder, Url};
use std::collections::HashSet;
use tokio::sync::Notify;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Connection {
    relay: String,
    token: String,
    replica: String,
    from: Option<String>,
}

impl Connection {
    pub fn connect(&self, library: &str) -> io::Result<Relay> {
        let url = Url::parse(&self.relay).map_err(|_| invalid())?;
        let origin = url.origin().ascii_serialization();
        let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if !(url.scheme() == "https" || local && url.scheme() == "http")
            || self.relay != origin && self.relay != format!("{origin}/")
            || self.token.is_empty()
            || self.replica == library
            || !identifier(&self.replica, 32)
            || self.from.as_ref().is_some_and(|pin| !identifier(pin, 64))
        {
            return Err(invalid());
        }
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(60))
            .build()
            .map_err(io::Error::other)?;
        Ok(Relay {
            client,
            url: format!("{origin}/api/encrypted/{library}"),
            token: self.token.clone(),
            writer: self.replica.clone(),
            from: self.from.clone(),
            live: library.into(),
            seen: HashSet::new(),
            after: String::new(),
            sent: 0,
            initial: self.from.is_none(),
        })
    }
}

fn identifier(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(super) struct Relay {
    client: Client,
    url: String,
    token: String,
    pub writer: String,
    pub from: Option<String>,
    live: String,
    seen: HashSet<String>,
    after: String,
    sent: usize,
    initial: bool,
}

#[derive(Deserialize)]
struct Row {
    id: String,
    branch: String,
    parent: String,
}

impl Relay {
    pub async fn run(mut self, journal: Arc<Mutex<Journal>>, wake: Arc<Notify>) {
        loop {
            if journal
                .lock()
                .unwrap()
                .history()
                .head(&self.writer)
                .is_none()
            {
                wake.notified().await;
                continue;
            }
            if let Err(e) = self.exchange(&journal).await {
                eprintln!("Encrypted sync pending: {e}");
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
            let _ = tokio::time::timeout(Duration::from_secs(30), wake.notified()).await;
        }
    }

    async fn request(&self, request: RequestBuilder, limit: usize) -> io::Result<Vec<u8>> {
        let mut response = request
            .header("x-device-token", &self.token)
            .send()
            .await
            .map_err(io::Error::other)?;
        if !response.status().is_success() {
            return Err(io::Error::other(response.status().to_string()));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(io::Error::other)? {
            if bytes.len() + chunk.len() > limit {
                return Err(invalid());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }

    async fn put(&self, row: &Row, bytes: Vec<u8>) -> io::Result<()> {
        let request = self
            .client
            .put(format!("{}/{}?branch={}", self.url, row.id, row.branch))
            .header("x-base-revision", &row.parent)
            .body(bytes);
        let receipt: serde_json::Value =
            serde_json::from_slice(&self.request(request, 1024).await?)?;
        if receipt["id"] != row.id {
            return Err(invalid());
        }
        Ok(())
    }

    // Rebuild the feed cursor from headers on restart. A lost acknowledgement
    // costs a header read, never a second revision or a second file upload.
    pub(super) async fn bootstrap(&mut self, disk: &Mutex<Journal>, pin: &str) -> io::Result<()> {
        self.pull(disk).await?;
        if !self.seen.contains(pin) || self.seen.len() != disk.lock().unwrap().ids().len() {
            return Err(invalid());
        }
        Ok(())
    }

    async fn pull(&mut self, disk: &Mutex<Journal>) -> io::Result<()> {
        loop {
            let mut request = self.client.get(&self.url);
            if !self.after.is_empty() {
                request = request.query(&[("after", &self.after)]);
            }
            let rows: Vec<Row> = serde_json::from_slice(&self.request(request, 65536).await?)?;
            let count = rows.len();
            if count > 128 {
                return Err(invalid());
            }
            for Row { id, branch, parent } in rows {
                if !identifier(&id, 64)
                    || self.seen.contains(&id)
                    || (parent == "new" && !self.seen.is_empty())
                    || (parent != "new" && !self.seen.contains(&parent))
                {
                    return Err(invalid());
                }
                let known =
                    tokio::task::block_in_place(|| match disk.lock().unwrap().route(&id) {
                        Some(pair) if pair != (branch.as_str(), parent.as_str()) => Err(invalid()),
                        entry => Ok(entry.is_some()),
                    })?;
                if !known {
                    if branch == self.writer {
                        return Err(invalid());
                    }
                    let bytes = self
                        .request(self.client.get(format!("{}/{id}", self.url)), 32 << 20)
                        .await?;
                    tokio::task::block_in_place(|| {
                        disk.lock().unwrap().receive(&id, &bytes, &branch, &parent)
                    })?;
                }
                self.after.clone_from(&id);
                self.seen.insert(id);
            }
            if count < 128 {
                return Ok(());
            }
        }
    }

    async fn exchange(&mut self, disk: &Mutex<Journal>) -> io::Result<()> {
        self.pull(disk).await?;
        let (end, source) = {
            let log = disk.lock().unwrap();
            (
                log.ids().len(),
                log.history().head(&self.writer).ok_or_else(invalid)?,
            )
        };
        while self.sent < end {
            let pending = tokio::task::block_in_place(|| -> io::Result<_> {
                let log = disk.lock().unwrap();
                let id = &log.ids()[self.sent];
                let (branch, parent) = log.route(id).ok_or_else(invalid)?;
                // Only the originating tablet can have unsent live revisions
                // before its first fork. Never republish a missing peer entry.
                self.initial &= branch == self.live;
                if self.seen.contains(id) {
                    return Ok(None);
                }
                if branch != self.writer && !self.initial {
                    return Err(invalid());
                }
                Ok(Some((
                    Row {
                        id: id.clone(),
                        branch: branch.into(),
                        parent: parent.into(),
                    },
                    log.packet(id)?,
                )))
            })?;
            if let Some((row, bytes)) = pending {
                self.put(&row, bytes).await?;
            }
            self.sent += 1;
        }
        if !self.seen.contains(&source) {
            self.pull(disk).await?;
        }
        if !self.seen.contains(&source) {
            return Err(invalid());
        }
        let (row, bytes) = {
            let log = disk.lock().unwrap();
            let h = log.history();
            let parent = h.head(&self.live).ok_or_else(invalid)?;
            if !h.needs_merge(&source).map_err(io::Error::other)? {
                return Ok(());
            }
            let base = h.merge_base(&source).map_err(io::Error::other)?;
            for (catalogue, edits) in [(&parent, &source), (&source, &parent)] {
                let required = h
                    .required_pages(&base, catalogue, edits)
                    .map_err(io::Error::other)?;
                if !required.is_empty() {
                    let bytes = log.read(catalogue, "content")?.ok_or_else(invalid)?;
                    let pages = weft_revisions::catalogue::notebook_pages(&bytes)
                        .map_err(io::Error::other)?;
                    if !required.iter().all(|page| pages.contains(page)) {
                        return Err(io::Error::other("Concurrent page retirement"));
                    }
                }
            }
            let bytes = h
                .prepare(
                    self.live.clone(),
                    parent.clone(),
                    Action::Merge,
                    source,
                    Changes::new(),
                )
                .map_err(io::Error::other)?;
            (
                Row {
                    id: Vault::id(&bytes),
                    branch: self.live.clone(),
                    parent,
                },
                bytes,
            )
        };
        // A racing peer can win the live head. Never install this proposal
        // until its exact position has been confirmed by the ordered feed.
        self.put(&row, bytes).await?;
        self.pull(disk).await
    }
}
