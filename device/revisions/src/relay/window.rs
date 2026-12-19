//! Optional sync window on a tablet's directory feed.
use super::{identifier, invalid, io, Engine, Journal, Relay, STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::HashSet;

const LIMIT: usize = 1 << 20;
pub const SCOPE_BATCH: usize = 8192;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Seen,
    Defer,
    Open,
    Resume,
}

#[derive(Clone, Copy)]
pub struct Item<'a> {
    pub scope: &'a str,
    pub anchor: &'a str,
    pub legacy: Option<&'a str>,
    pub opened: u64,
    pub action: Action,
}

pub enum Query<'a> {
    Status(&'a [String]),
    Survey(&'a [Item<'a>]),
    Request(&'a str),
    Open {
        scope: &'a str,
        anchor: &'a str,
        tip: &'a str,
    },
    Confirm(Proof),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Tablet,
    Requested,
    Returning,
    Upload,
}

#[derive(Deserialize)]
pub struct Report {
    pub free: bool,
    pub limit: u64,
    pub paused: bool,
    pub capacity: bool,
    pub status: Vec<(String, State)>,
    pub checks: Vec<Check>,
}

#[derive(Deserialize)]
pub struct Check(pub String, String);
pub struct Proof(String, String);

impl Check {
    /// Caller checks native files and outstanding work separately. Release the
    /// journal lock before submitting the proof. A stale proof requires a new survey.
    pub fn prove(self, log: &Journal) -> io::Result<Proof> {
        if !log.fully_confirmed() || log.interrupted() || !log.pending_keys().is_empty() {
            return Err(invalid());
        }
        self.prove_return(log)
    }

    /// Returning an archive attests only to bytes the relay already has.
    /// Local edits made before Trash stay private and keep their own writer.
    pub fn prove_return(self, log: &Journal) -> io::Result<Proof> {
        log.require_agreement()?;
        if self.0 != log.log().scope() || log.confirmed_head().is_none() || !identifier(&self.1, 32)
        {
            return Err(invalid());
        }
        let mut hash = Sha256::new().chain_update(self.1.as_bytes());
        let mut objects = std::collections::BTreeSet::new();
        for id in log.ordered(log.receipt()) {
            let save = log.save(&id)?;
            hash.update(hex::decode(id).map_err(|_| invalid())?);
            for part in [&save.header, &save.body] {
                let raw = STANDARD.decode(part).map_err(|_| invalid())?;
                hash.update((raw.len() as u32).to_be_bytes());
                hash.update(raw);
            }
            objects.extend(save.objects);
        }
        for id in objects {
            let raw = log.object(&id)?;
            hash.update(hex::decode(id).map_err(|_| invalid())?);
            hash.update((raw.len() as u32).to_be_bytes());
            hash.update(raw);
        }
        log.check_root()?;
        Ok(Proof(self.1, hex::encode(hash.finalize())))
    }
}

impl Relay {
    /// Advertised by the latest successful directory bootstrap.
    pub fn window_enabled(&self) -> bool {
        self.window_enabled
    }

    /// Use the verified directory head. On AlreadyExists, refresh and survey again.
    pub async fn window(&self, head: &str, query: Query<'_>) -> io::Result<Report> {
        if !self.window_enabled || self.stock.is_some() || !identifier(head, 64) {
            return Err(invalid());
        }
        let mut sent = HashSet::new();
        let mut body = json!({ "head": head });
        match query {
            Query::Status(scopes)
                if scopes.len() <= SCOPE_BATCH && scopes.iter().all(|s| identifier(s, 32)) =>
            {
                body["scopes"] = json!(scopes)
            }
            Query::Request(scope) if identifier(scope, 32) => body["request"] = json!(scope),
            Query::Open { scope, anchor, tip }
                if identifier(scope, 32) && identifier(anchor, 64) && identifier(tip, 64) =>
            {
                body["open"] = json!([scope, anchor, tip])
            }
            Query::Confirm(Proof(nonce, hash)) => body["confirm"] = json!([nonce, hash]),
            Query::Survey(items) if items.len() <= 512 => {
                let mut rows = Vec::new();
                for &Item {
                    scope,
                    anchor,
                    legacy,
                    opened,
                    action,
                } in items
                {
                    if !identifier(scope, 32)
                        || !identifier(anchor, 64)
                        || opened > (1 << 53) - 1
                        || !sent.insert(scope)
                    {
                        return Err(invalid());
                    }
                    let mut row = json!([scope, anchor, &self.writer, opened, action]);
                    if let Some(old) = legacy {
                        if action != Action::Resume || old == anchor || !identifier(old, 64) {
                            return Err(invalid());
                        }
                        row.as_array_mut().unwrap().push(old.into());
                    }
                    rows.push(row);
                }
                body["items"] = json!(rows);
            }
            _ => return Err(invalid()),
        }
        let req = self
            .feed
            .client
            .post(format!("{}/window", self.feed.url))
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&body)?);
        let bytes = self.feed.request(req, LIMIT).await?;
        let result: Report = serde_json::from_slice(&bytes)?;
        let mut unique = HashSet::new();
        if result.status.len() > SCOPE_BATCH
            || result.checks.len() > 8
            || result
                .status
                .iter()
                .any(|(s, _)| !identifier(s, 32) || !unique.insert(s))
            || result
                .checks
                .iter()
                .any(|Check(s, n)| !sent.remove(s.as_str()) || !identifier(n, 32))
        {
            return Err(invalid());
        }
        Ok(result)
    }
}
