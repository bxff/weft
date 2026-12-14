//! Optional sync window on a tablet's directory feed.
use super::{identifier, invalid, io, Journal, Relay};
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
    pub opened: u64,
    pub action: Action,
    /// Deferred first upload only, in publication order before the anchor.
    pub parts: &'a [String],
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
        log.check_pending(&self.0, &[])?;
        if !log.history().can_rotate() {
            return Err(invalid());
        }
        self.prove_return(log)
    }

    /// Returning an archive attests only to bytes the relay already has.
    /// Local edits made before Trash stay private and keep their own writer.
    pub fn prove_return(self, log: &Journal) -> io::Result<Proof> {
        let h = log.history();
        if !h.live_head(&self.0).is_some_and(|id| h.is_confirmed(&id)) {
            return Err(invalid());
        }
        let mut hash = Sha256::new();
        hash.update(self.1.as_bytes());
        let mut ids: Vec<_> = log.ids().filter(|id| h.is_confirmed(id)).collect();
        ids.sort_unstable();
        for id in ids {
            hash.update(hex::decode(id).map_err(|_| invalid())?);
            hash.update(log.packet(id)?);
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
                // Upper bounds for framing, each row and each optional part ID.
                let mut size = 96;
                for &Item {
                    scope,
                    anchor,
                    opened,
                    action,
                    parts,
                } in items
                {
                    if !identifier(scope, 32)
                        || !identifier(anchor, 64)
                        || opened > (1 << 53) - 1
                        || !sent.insert(scope)
                        || parts.len() > 256
                        || !parts.is_empty() && action != Action::Defer
                    {
                        return Err(invalid());
                    }
                    let mut seen = HashSet::new();
                    if parts
                        .iter()
                        .any(|id| !identifier(id, 64) || id == anchor || !seen.insert(id))
                    {
                        return Err(invalid());
                    }
                    size += 170 + 67 * parts.len();
                    if size > LIMIT {
                        return Err(invalid());
                    }
                    rows.push((scope, anchor, &self.writer, opened, action, parts));
                }
                body["items"] = json!(rows);
            }
            _ => return Err(invalid()),
        }
        let req = self
            .feed
            .client
            .post(&self.feed.url)
            .query(&[("window", "1")])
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

#[test]
fn proof_requires_each_complete_edit_and_hashes_raw_ids_in_order() {
    let dir = tempfile::tempdir().unwrap();
    let peer = tempfile::tempdir().unwrap();
    let open = |p| Journal::open(p, crate::Vault::new(&[1; 16], &[2; 32]).unwrap()).unwrap();
    let mut a = open(dir.path());
    let mut b = open(peer.path());
    let scope = "01".repeat(16);
    let nonce = "ef".repeat(16);
    let check = || Check(scope.clone(), nonce.clone());
    a.capture(&scope, [Ok(("document".into(), vec![1]))], || Ok(()))
        .unwrap();
    let writer = "09".repeat(16);
    a.fork_writer(&writer, None).unwrap();
    a.capture(
        &writer,
        [
            Ok(("q/ink".into(), vec![2])),
            Ok(("p/ink".into(), vec![9; 8192])),
        ],
        || Ok(()),
    )
    .unwrap();
    assert!(check().prove(&a).is_err());
    assert!(a.ids().len() > 3);
    let mut bytes = std::collections::BTreeMap::new();
    for (slot, id) in a.ids().enumerate() {
        let packet = a.packet(id).unwrap();
        let (branch, parent) = a.route(id).unwrap();
        b.receive(id, &packet, branch, parent).unwrap();
        bytes.insert(hex::decode(id).unwrap(), packet);
        if slot == 2 {
            assert!(check().prove(&b).is_err(), "partial edit");
        }
    }
    let mut expected = nonce.as_bytes().to_vec();
    for (id, packet) in bytes {
        expected.extend(id);
        expected.extend(packet);
    }
    assert_eq!(check().prove(&b).unwrap().1, crate::Vault::id(&expected));
    let pending = peer.path().join(format!(".pending-delivery-{writer}"));
    std::fs::write(&pending, []).unwrap();
    assert!(check().prove(&b).is_err());
    std::fs::remove_file(pending).unwrap();
    b.capture(&writer, [Ok(("q/ink".into(), vec![4]))], || Ok(()))
        .unwrap();
    assert!(check().prove(&b).is_err());
    assert_eq!(
        check().prove_return(&b).unwrap().1,
        crate::Vault::id(&expected)
    );
}
