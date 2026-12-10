//! Write-ahead proofs for incoming pages and images. The ordinary cloud state
//! is the digest index. These files cover interrupted installs and editor reloads.

use super::read_live_asset;
use crate::recovery::is_digest;
use crate::store::{self, Store};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read};
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};

const MAX_INTENTS: usize = 512;
const MAX_RECORD_BYTES: usize = 4096;
const MAX_UPLOAD_ATTEMPTS: usize = 16;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub(super) struct AssetHead {
    pub(super) generation: u64,
    pub(super) token: String,
}

impl AssetHead {
    pub(super) fn valid(&self) -> bool {
        valid_asset_token(&self.token)
    }

    pub(super) fn follows(&self, previous: &Self) -> bool {
        self == previous || (self.generation > previous.generation && self.token != previous.token)
    }
}

fn valid_asset_token(token: &str) -> bool {
    token.len() == 36 && token.bytes().enumerate().all(|(i, byte)| {
        if matches!(i, 8 | 13 | 18 | 23) {
            byte == b'-'
        } else {
            byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
        }
    })
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
pub(super) struct AssetLineageBasis {
    pub(super) predecessor: Option<String>,
    pub(super) fingerprint: Option<String>,
}

impl AssetLineageBasis {
    fn valid(&self) -> bool {
        match (&self.predecessor, &self.fingerprint) {
            (Some(token), None) => valid_asset_token(token),
            (None, Some(fingerprint)) => is_digest(fingerprint),
            _ => false,
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct AssetUploadAttempts {
    pub(super) basis: AssetLineageBasis,
    earlier: Vec<String>,
}

impl AssetUploadAttempts {
    fn valid(&self) -> bool {
        self.basis.valid() && self.earlier.len() < MAX_UPLOAD_ATTEMPTS
            && self.earlier.iter().all(|sha| is_digest(sha))
    }

    pub(super) fn includes(&self, latest: &str, sha: &str) -> bool {
        latest == sha || self.earlier.iter().any(|earlier| earlier == sha)
    }
}

#[derive(Serialize, Deserialize)]
struct Record {
    scope: String,
    key: String,
    // The ordinary index may still be one or more writes behind the proof.
    base: Option<String>,
    before: Option<String>,
    after: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    ordinary_page: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    reload: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    asset_head: Option<AssetHead>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    asset_upload: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    upload_attempt: Option<AssetUploadAttempts>,
}

impl Record {
    fn valid(&self, kind: InstallKind) -> bool {
        kind.valid_key(&self.key)
            && (!self.ordinary_page || matches!(kind, InstallKind::Page))
            && (!self.reload || matches!(kind, InstallKind::Asset))
            && self.asset_head.as_ref().is_none_or(|head| matches!(kind, InstallKind::Asset) && head.valid())
            && (!self.asset_upload || (!self.reload && self.asset_head.is_some()))
            && self.upload_attempt.as_ref().is_none_or(|attempts| {
                matches!(kind, InstallKind::Asset) && !self.reload && !self.asset_upload && attempts.valid()
            })
            && is_digest(&self.after)
            && self.before.as_deref().is_none_or(is_digest)
            && self.base.as_deref().is_none_or(is_digest)
    }

    fn covers(&self, known: Option<&str>) -> bool {
        known.is_none() || self.base.as_deref() == known || self.before.as_deref() == known
    }

    fn matches(&self, digest: &str) -> bool {
        self.after == digest || self.before.as_deref() == Some(digest)
    }
}

#[derive(Clone, Copy)]
enum InstallKind {
    Asset,
    Page,
}

impl InstallKind {
    fn directory(self) -> &'static str {
        match self {
            Self::Asset => "initial-asset-installs-v1",
            Self::Page => "initial-page-installs-v1",
        }
    }

    fn valid_key(self, key: &str) -> bool {
        match self {
            Self::Asset => asset_path(key).is_some(),
            Self::Page => key.split_once('/').is_some_and(|(doc, page)| {
                store::safe_id(doc) && store::safe_id(page)
            }),
        }
    }
}

fn asset_path(key: &str) -> Option<(&str, &str, &str)> {
    let mut parts = key.splitn(3, '/');
    let (doc, page, file) = (parts.next()?, parts.next()?, parts.next()?);
    (store::safe_id(doc) && store::safe_id(page) && store::valid_asset_filename(file))
        .then_some((doc, page, file))
}

struct Pending {
    record: Record,
    settled: bool,
    local_refresh_checked: bool,
}

pub(super) struct Intents {
    kind: InstallKind,
    state_path: PathBuf,
    directory: PathBuf,
    directory_certified: bool,
    scope: String,
    pending: HashMap<String, Pending>,
}

impl Intents {
    pub(super) fn open(state_path: &Path, scope: &str) -> io::Result<Self> {
        Self::open_kind(state_path, scope, InstallKind::Asset)
    }

    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    pub(super) fn has_saved_page_intent(state_path: &Path, scope: &str, key: &str) -> io::Result<bool> {
        let path = state_path.with_file_name(InstallKind::Page.directory())
            .join(store::sha256_hex(scope.as_bytes()))
            .join(format!("{}.json", store::sha256_hex(key.as_bytes())));
        match path.symlink_metadata() {
            Ok(_) => Ok(true),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e),
        }
    }

    pub(super) fn open_pages(state_path: &Path, scope: &str) -> io::Result<Self> {
        Self::open_kind(state_path, scope, InstallKind::Page)
    }

    fn open_kind(state_path: &Path, scope: &str, kind: InstallKind) -> io::Result<Self> {
        let root = state_path.with_file_name(kind.directory());
        let directory = root.join(store::sha256_hex(scope.as_bytes()));
        let mut intents = Self {
            kind,
            state_path: state_path.to_owned(),
            directory,
            directory_certified: false,
            scope: scope.to_owned(),
            pending: HashMap::new(),
        };
        match fs::symlink_metadata(&root) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => return Err(io::Error::other("invalid initial asset intent root")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(intents),
            Err(error) => return Err(error),
        }
        let entries = match fs::symlink_metadata(&intents.directory) {
            Ok(meta) if meta.is_dir() => fs::read_dir(&intents.directory)?,
            Ok(_) => {
                return Err(io::Error::other(
                    "initial asset intent directory is not a directory",
                ))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(intents),
            Err(error) => return Err(error),
        };
        for (index, entry) in entries.enumerate() {
            if index >= MAX_INTENTS * 2 {
                return Err(io::Error::other(
                    "initial asset intent directory exceeds its entry limit",
                ));
            }
            let entry = entry?;
            let path = entry.path();
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let is_file = entry.file_type()?.is_file();
            if is_file && name.starts_with(store::DURABLE_TEMP_PREFIX) {
                fs::remove_file(path)?;
                continue;
            }
            let Some(stem) = name.strip_suffix(".json") else {
                continue;
            };
            if !is_digest(stem) {
                continue;
            }
            if !is_file {
                return Err(io::Error::other("invalid first-page asset proof file"));
            }
            let mut bytes = Vec::new();
            File::open(&path)?
                .take((MAX_RECORD_BYTES + 1) as u64)
                .read_to_end(&mut bytes)?;
            let record = (bytes.len() <= MAX_RECORD_BYTES)
                .then(|| serde_json::from_slice::<Record>(&bytes).ok())
                .flatten();
            let record = record.filter(|record| {
                record.scope == scope && record.valid(kind) && intents.intent_path(&record.key) == path
            });
            if let Some(record) = record {
                intents.pending.insert(
                    record.key.clone(),
                    Pending {
                        record,
                        settled: false,
                        local_refresh_checked: false,
                    },
                );
            } else {
                return Err(io::Error::other("invalid first-page asset proof"));
            }
        }
        Ok(intents)
    }

    fn intent_path(&self, key: &str) -> PathBuf {
        self.directory
            .join(format!("{}.json", store::sha256_hex(key.as_bytes())))
    }

    pub(super) fn recover_asset_heads(&self, heads: &mut HashMap<String, AssetHead>) -> io::Result<()> {
        for (key, pending) in &self.pending {
            let Some(head) = &pending.record.asset_head else { continue };
            let Some((page, _)) = key.rsplit_once('/') else { continue };
            if let Some(previous) = heads.get(page) {
                if previous == head || previous.generation > head.generation {
                    continue;
                }
                if !head.follows(previous) {
                    return Err(io::Error::other("conflicting asset lineage in install proofs"));
                }
            }
            heads.insert(page.to_owned(), head.clone());
        }
        Ok(())
    }

    pub(super) fn recover(&mut self, store: &Store, digests: &mut HashMap<String, String>) {
        for (key, pending) in &mut self.pending {
            let record = &pending.record;
            let known = digests.get(key).map(String::as_str);
            let saved_after = known == Some(&record.after);
            if record.upload_attempt.is_some() {
                if !record.covers(known) {
                    pending.settled = true;
                } else if let Some(previous) = &record.before {
                    // A second attempt may replace an already persisted ACK
                    // before the ordinary digest index catches up to it.
                    digests.insert(key.clone(), previous.clone());
                }
                continue;
            }
            if record.asset_upload {
                // A successful upload establishes the relay base even when
                // the editor wrote another local version during its reply.
                if record.covers(known) {
                    digests.insert(key.clone(), record.after.clone());
                }
                pending.settled = true;
                continue;
            }
            if (saved_after && !record.reload) || (!saved_after && !record.covers(known)) {
                // A durable state save already settled or superseded this proof.
                pending.settled = true;
                continue;
            }
            let Some((doc, page, file)) = asset_path(key) else {
                continue;
            };
            let path = store.xochitl_dir.join(doc).join(page).join(file);
            match fs::symlink_metadata(&path) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => pending.settled = true,
                Ok(meta) if meta.is_file() => {
                    if let Some(digest) =
                        read_live_asset(&path).map(|bytes| store::sha256_hex(&bytes))
                    {
                        if record.matches(&digest) && store.certify_initial_asset(doc, page, &path).is_ok() {
                            pending.settled = !record.reload || digest != record.after;
                            if !saved_after {
                                digests.insert(key.clone(), digest);
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }

    pub(super) fn proves(&self, key: &str, digest: &str, known: Option<&str>) -> bool {
        self.pending.get(key).is_some_and(|pending| {
            let record = &pending.record;
            let already_known = matches!(self.kind, InstallKind::Page) && known == Some(&record.after);
            !pending.settled && record.upload_attempt.is_none()
                && (already_known || record.covers(known)) && record.matches(digest)
        })
    }

    pub(super) fn pending_upload(&self, key: &str) -> Option<(&str, &AssetUploadAttempts)> {
        let pending = self.pending.get(key).filter(|pending| !pending.settled)?;
        Some((&pending.record.after, pending.record.upload_attempt.as_ref()?))
    }

    pub(super) fn pending_upload_pages(&self) -> HashSet<String> {
        self.pending.iter().filter(|(_, entry)| !entry.settled && entry.record.upload_attempt.is_some())
            .filter_map(|(key, _)| key.rsplit_once('/').map(|(page, _)| page.to_owned()))
            .collect()
    }

    pub(super) fn has_slot(&self, key: &str) -> bool {
        self.pending.len() < MAX_INTENTS || self.pending.contains_key(key)
    }

    pub(super) fn state_path(&self) -> &Path {
        &self.state_path
    }

    pub(super) fn is_pending(&self, key: &str) -> bool {
        self.pending.get(key).is_some_and(|pending| !pending.settled)
    }

    pub(super) fn is_ordinary_page(&self, key: &str) -> bool {
        self.pending.get(key).is_some_and(|pending| pending.record.ordinary_page)
    }

    pub(super) fn installed_page_refreshes(&self) -> Vec<(String, Option<String>, String)> {
        debug_assert!(matches!(self.kind, InstallKind::Page));
        self.pending.iter()
            .filter(|(_, pending)| !pending.settled && !pending.local_refresh_checked)
            .map(|(key, pending)| (key.clone(), pending.record.before.clone(), pending.record.after.clone()))
            .collect()
    }

    pub(super) fn mark_local_page_refresh_checked(&mut self, key: &str) {
        if let Some(pending) = self.pending.get_mut(key) {
            pending.local_refresh_checked = true;
        }
    }

    pub(super) fn reload_pages(&self) -> HashSet<String> {
        self.pending
            .iter()
            .filter(|(_, pending)| !pending.settled && pending.record.reload)
            .filter_map(|(key, _)| key.rsplit_once('/').map(|(page, _)| page.to_owned()))
            .collect()
    }

    pub(super) fn prune_reloads(&mut self, store: &Store, digests: &mut HashMap<String, String>) {
        for (key, pending) in &mut self.pending {
            let record = &pending.record;
            if pending.settled || !record.reload {
                continue;
            }
            let known = digests.get(key).map(String::as_str);
            let saved_after = known == Some(&record.after);
            if !saved_after && !record.covers(known) {
                pending.settled = true;
                continue;
            }
            let Some((doc, page, file)) = asset_path(key) else {
                continue;
            };
            let path = store.xochitl_dir.join(doc).join(page).join(file);
            match fs::symlink_metadata(&path) {
                Ok(meta) if meta.is_file() => {}
                Ok(_) => {
                    pending.settled = true;
                    continue;
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    pending.settled = true;
                    continue;
                }
                Err(_) => continue,
            }
            let Some(bytes) = read_live_asset(&path) else {
                continue;
            };
            let digest = store::sha256_hex(&bytes);
            let removed_page = store.page_path(doc, page).try_exists().is_ok_and(|present| !present);
            if digest == record.after && !removed_page {
                continue;
            }
            if record.matches(&digest) && !saved_after && known != Some(&digest) {
                // A vanished page needs no notification. Keep the proof until
                // its installed bytes can safely enter the ordinary digest index.
                if store.certify_initial_asset(doc, page, &path).is_err() {
                    continue;
                }
                digests.insert(key.clone(), digest);
            }
            pending.settled = true;
        }
    }

    pub(super) fn append_reloads(
        &self, store: &Store, doc: &str, page: &str, changed: &mut Vec<String>,
    ) -> bool {
        if self.pending.is_empty() {
            return true;
        }
        let prefix = format!("{doc}/{page}/");
        let mut complete = true;
        for (key, pending) in &self.pending {
            if pending.settled || !pending.record.reload || changed.contains(key) {
                continue;
            }
            let Some(file) = key.strip_prefix(&prefix) else {
                continue;
            };
            let path = store.xochitl_dir.join(doc).join(page).join(file);
            let verified = fs::symlink_metadata(&path)
                .ok()
                .filter(|metadata| metadata.is_file())
                .and_then(|_| read_live_asset(&path))
                .is_some_and(|bytes| store::sha256_hex(&bytes) == pending.record.after);
            if !verified || store.certify_initial_asset(doc, page, &path).is_err() {
                complete = false;
                continue;
            }
            changed.push(key.clone());
        }
        complete
    }

    pub(super) fn recover_pages(&mut self, store: &Store, pushed: &HashMap<String, String>) {
        for (key, pending) in &mut self.pending {
            let Some((doc, page)) = key.split_once('/') else { continue };
            let known = pushed.get(key).map(String::as_str);
            // The ordinary index can match an earlier copy at the same
            // path, even when the most recent rename failed to sync.
            if (known != Some(&pending.record.after) && !pending.record.covers(known))
                || store.page_path(doc, page).try_exists().is_ok_and(|present| !present)
            {
                pending.settled = true;
            }
        }
    }

    pub(super) fn record(
        &mut self,
        key: &str,
        base: Option<&str>,
        before: Option<&str>,
        after: &str,
        ordinary_page: bool,
    ) -> io::Result<()> {
        self.record_install(key, base, before, after, ordinary_page, false, None, false, None)
    }

    pub(super) fn record_asset(
        &mut self,
        key: &str,
        base: Option<&str>,
        before: Option<&str>,
        after: &str,
        reload: bool,
        head: Option<&AssetHead>,
    ) -> io::Result<()> {
        if self.pending.get(key).is_some_and(|pending| {
            !pending.settled && pending.record.reload && before == Some(&pending.record.after)
        }) {
            // A crash before the new rename would still leave the previous
            // installed generation on disk with its editor reload outstanding.
            return Err(io::Error::other("previous asset reload is still pending"));
        }
        self.record_install(key, base, before, after, false, reload, head, false, None)
    }

    pub(super) fn record_asset_upload(
        &mut self, key: &str, base: Option<&str>, sha256: &str, head: &AssetHead,
    ) -> io::Result<()> {
        self.record_install(key, base, Some(sha256), sha256, false, false, Some(head), true, None)
    }

    pub(super) fn record_upload_attempt(
        &mut self, key: &str, confirmed: Option<&str>, submitted: &str, basis: &AssetLineageBasis,
    ) -> io::Result<bool> {
        let (attempts, newly_submitted) = if let Some((latest, pending)) = self.pending_upload(key) {
            if submitted == latest {
                return Ok(false);
            }
            let newly_submitted = !pending.includes(latest, submitted);
            let mut attempts = pending.clone();
            attempts.earlier.retain(|sha| sha != submitted);
            attempts.earlier.push(latest.to_owned());
            (attempts, newly_submitted)
        } else {
            (AssetUploadAttempts { basis: basis.clone(), earlier: Vec::new() }, true)
        };
        if !attempts.valid() {
            return Err(io::Error::other("too many unconfirmed asset uploads"));
        }
        self.record_install(key, confirmed, confirmed, submitted, false, false, None, false, Some(attempts))?;
        Ok(newly_submitted)
    }

    pub(super) fn remove_rejected_upload(&mut self, key: &str, confirmed: Option<&str>) -> io::Result<()> {
        let Some((_, attempts)) = self.pending_upload(key) else { return Ok(()) };
        let mut attempts = attempts.clone();
        if let Some(earlier) = attempts.earlier.pop() {
            self.record_install(key, confirmed, confirmed, &earlier, false, false, None, false, Some(attempts))
        } else {
            self.settle(key);
            Ok(())
        }
    }

    fn record_install(
        &mut self,
        key: &str,
        base: Option<&str>,
        before: Option<&str>,
        after: &str,
        ordinary_page: bool,
        reload: bool,
        head: Option<&AssetHead>,
        asset_upload: bool,
        upload_attempt: Option<AssetUploadAttempts>,
    ) -> io::Result<()> {
        let previous = self.pending.get(key);
        if previous.is_none() && self.pending.len() >= MAX_INTENTS {
            return Err(io::Error::other("initial asset intent limit reached"));
        }
        let base = previous.map_or_else(
            || base.map(str::to_owned),
            |previous| previous.record.base.clone(),
        );
        let record = Record {
            scope: self.scope.clone(),
            key: key.to_owned(),
            base,
            before: before.map(str::to_owned),
            after: after.to_owned(),
            ordinary_page,
            reload,
            asset_head: head.cloned().or_else(|| previous.and_then(|pending| pending.record.asset_head.clone())),
            asset_upload,
            upload_attempt,
        };
        let bytes = serde_json::to_vec(&record).map_err(io::Error::other)?;
        if !record.valid(self.kind) || bytes.len() > MAX_RECORD_BYTES {
            return Err(io::Error::other("invalid initial asset intent"));
        }
        if !self.directory_certified {
            let root = self.directory.parent().unwrap();
            create_intent_directory(root)?;
            create_intent_directory(&self.directory)?;
            self.directory_certified = true;
        }
        if let Err(error) = store::atomic_write_durable(&self.intent_path(key), &bytes) {
            if previous.is_none() {
                // Rename or its directory sync may have failed after a file
                // was created. Count this slot until housekeeping removes it.
                self.pending.insert(
                    key.to_owned(),
                    Pending {
                        record,
                        settled: true,
                        local_refresh_checked: false,
                    },
                );
            }
            return Err(error);
        }
        self.pending.insert(
            key.to_owned(),
            Pending {
                record,
                settled: false,
                local_refresh_checked: false,
            },
        );
        Ok(())
    }

    pub(super) fn settle(&mut self, key: &str) {
        if let Some(pending) = self.pending.get_mut(key) {
            pending.settled = true;
        }
    }

    pub(super) fn needs_retirement(&self) -> bool {
        self.pending.values().any(|pending| pending.settled)
    }

    pub(super) fn retire_saved(&mut self) {
        let directory = &self.directory;
        self.pending.retain(|key, pending| {
            if !pending.settled {
                return true;
            }
            let name = format!("{}.json", store::sha256_hex(key.as_bytes()));
            fs::remove_file(directory.join(name))
                .is_err_and(|error| error.kind() != io::ErrorKind::NotFound)
        });
    }
}

fn create_intent_directory(directory: &Path) -> io::Result<()> {
    match fs::DirBuilder::new().mode(0o700).create(directory) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists
            && fs::symlink_metadata(directory)?.is_dir() => {}
        Err(error) => return Err(error),
    }
    store::sync_directory(directory.parent().unwrap_or(Path::new(".")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::{save, CloudState};

    const KEY: &str = "document/page/photo.png";

    fn asset_store(dir: &Path) -> Store {
        Store::new(dir.join("xochitl"))
    }

    #[test]
    fn definite_asset_refusals_leave_room_without_erasing_an_earlier_attempt() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("cloud-state.json");
        let mut intents = Intents::open(&state, "relay-pairing").unwrap();
        let previous = store::sha256_hex(b"confirmed");
        let ambiguous = store::sha256_hex(b"may have committed");
        let basis = AssetLineageBasis {
            predecessor: Some("10000000-0000-4000-a000-000000000002".into()),
            fingerprint: None,
        };
        assert!(intents.record_upload_attempt(KEY, Some(&previous), &ambiguous, &basis).unwrap());
        assert!(!intents.record_upload_attempt(KEY, Some(&previous), &ambiguous, &basis).unwrap());
        for i in 0..MAX_UPLOAD_ATTEMPTS + 1 {
            let rejected = store::sha256_hex(&i.to_le_bytes());
            assert!(intents.record_upload_attempt(KEY, Some(&previous), &rejected, &basis).unwrap());
            intents.remove_rejected_upload(KEY, Some(&previous)).unwrap();
        }
        assert!(intents.pending_upload(KEY).is_some_and(|(sha, _)| sha == ambiguous));
    }

    #[test]
    fn an_unacknowledged_asset_attempt_keeps_the_last_confirmed_digest_after_restart() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("cloud-state.json");
        let store = asset_store(dir.path());
        let old = store::sha256_hex(b"old photo");
        let accepted = store::sha256_hex(b"accepted photo");
        let attempted = store::sha256_hex(b"attempted photo");
        let head = AssetHead { generation: 4, token: "10000000-0000-4000-a000-000000000002".into() };
        let basis = AssetLineageBasis { predecessor: Some(head.token.clone()), fingerprint: None };
        let mut intents = Intents::open(&state, "relay-pairing").unwrap();
        intents.record_asset_upload(KEY, Some(&old), &accepted, &head).unwrap();
        intents.settle(KEY);
        intents.record_upload_attempt(KEY, Some(&accepted), &attempted, &basis).unwrap();
        // The next local save can reuse the bytes from before the accepted write.
        intents.record_upload_attempt(KEY, Some(&accepted), &old, &basis).unwrap();
        drop(intents);

        let mut reopened = Intents::open(&state, "relay-pairing").unwrap();
        let mut digests = HashMap::from([(KEY.to_owned(), old.clone())]);
        let mut heads = HashMap::new();
        reopened.recover_asset_heads(&mut heads).unwrap();
        reopened.recover(&store, &mut digests);

        assert_eq!(heads["document/page"], head);
        assert_eq!(digests[KEY], accepted);
        assert!(reopened.pending_upload(KEY).is_some_and(|(sha, saved)|
            sha == old && saved.basis == basis && saved.includes(sha, &attempted)
        ));
        assert!(!reopened.proves(KEY, &attempted, Some(&accepted)));
        assert!(!reopened.needs_retirement());
    }

    #[test]
    fn recovering_an_upload_receipt_preserves_a_subsequent_local_edit() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("cloud-state.json");
        let store = asset_store(dir.path());
        let file = store.xochitl_dir.join(KEY);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        let previous = store::sha256_hex(b"original photo");
        let uploaded = store::sha256_hex(b"uploaded photo");
        let head = AssetHead { generation: 4, token: "10000000-0000-4000-a000-000000000002".into() };
        let mut intents = Intents::open(&state, "relay-pairing").unwrap();
        fs::write(&file, b"a newer editor write").unwrap();
        intents.record_asset_upload(KEY, Some(&previous), &uploaded, &head).unwrap();
        drop(intents);

        let mut reopened = Intents::open(&state, "relay-pairing").unwrap();
        let mut digests = HashMap::from([(KEY.to_owned(), previous)]);
        let mut heads = HashMap::new();
        reopened.recover_asset_heads(&mut heads).unwrap();
        reopened.recover(&store, &mut digests);

        assert_eq!(heads["document/page"], head);
        assert_eq!(digests[KEY], uploaded);
        assert_eq!(fs::read(&file).unwrap(), b"a newer editor write");
        assert!(reopened.needs_retirement());
    }

    #[test]
    fn crash_recovery_respects_scope_exact_bytes_and_newer_durable_state() {
        let previous = store::sha256_hex(b"previous verified bytes");
        let next = store::sha256_hex(b"new verified bytes");
        let later = store::sha256_hex(b"later durable bytes");
        for (local, known, scope, wanted) in [
            (
                b"previous verified bytes".as_slice(),
                None,
                "same",
                Some(&previous),
            ),
            (b"new verified bytes".as_slice(), None, "same", Some(&next)),
            (b"independent edit".as_slice(), None, "same", None),
            (b"new verified bytes".as_slice(), None, "different", None),
            (
                b"new verified bytes".as_slice(),
                Some(&later),
                "same",
                Some(&later),
            ),
            (
                b"previous verified bytes".as_slice(),
                Some(&next),
                "same",
                Some(&next),
            ),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let state = dir.path().join("cloud-state.json");
            let assets = asset_store(dir.path());
            let mut journal = Intents::open(&state, "same").unwrap();
            journal
                .record(KEY, Some(&previous), Some(&previous), &next, false)
                .unwrap();
            let path = journal.intent_path(KEY);
            assets
                .write_asset("document", "page", "photo.png", local)
                .unwrap();
            drop(journal);

            let mut journal = Intents::open(&state, scope).unwrap();
            let mut digests = HashMap::new();
            if let Some(known) = known {
                digests.insert(KEY.to_owned(), known.clone());
            }
            journal.recover(&assets, &mut digests);
            assert_eq!(digests.get(KEY), wanted);
            assert_eq!(fs::read(assets.xochitl_dir.join(KEY)).unwrap(), local);
            if scope != "same" {
                assert!(
                    path.exists(),
                    "a different pairing must retain the original proof"
                );
                let mut original = Intents::open(&state, "same").unwrap();
                original.recover(&assets, &mut digests);
                assert_eq!(digests.get(KEY), Some(&next));
            }
        }
    }

    #[test]
    fn a_failed_state_save_keeps_the_only_replacement_proof() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cloud-state.json");
        let after = store::sha256_hex(b"new image");
        let mut intents = Intents::open(&path, "scope").unwrap();
        intents.record(KEY, None, None, &after, false).unwrap();
        let proof = intents.intent_path(KEY);
        intents.settle(KEY);
        let mut state = CloudState {
            asset_digests: HashMap::from([(KEY.to_owned(), after.clone())]),
            asset_install_intents: Some(intents),
            ..CloudState::default()
        };
        fs::create_dir(&path).unwrap();
        assert!(!save(&path, &mut state));
        assert!(proof.is_file());
        fs::remove_dir(&path).unwrap();
        assert!(save(&path, &mut state));
        assert!(!proof.exists());
        let written: CloudState = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert_eq!(written.asset_digests[KEY], after);
    }

    #[test]
    fn a_saved_image_digest_does_not_discharge_a_pending_editor_reload() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cloud-state.json");
        let assets = asset_store(dir.path());
        let previous = store::sha256_hex(b"old image");
        let next = store::sha256_hex(b"new image");
        let mut intents = Intents::open(&path, "scope").unwrap();
        intents.record_asset(KEY, Some(&previous), Some(&previous), &next, true, None).unwrap();
        assets.write_asset("document", "page", "photo.png", b"new image").unwrap();
        let proof = intents.intent_path(KEY);
        drop(intents);

        let mut intents = Intents::open(&path, "scope").unwrap();
        let mut digests = HashMap::from([(KEY.to_owned(), previous)]);
        intents.recover(&assets, &mut digests);
        assert_eq!(digests[KEY], next);
        let mut state = CloudState {
            asset_digests: digests, asset_install_intents: Some(intents), ..CloudState::default()
        };
        // The sync loop can save the accepted digest after a failed dispatch.
        assert!(save(&path, &mut state));
        assert!(proof.is_file());
        let mut state: CloudState = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let mut intents = Intents::open(&path, "scope").unwrap();
        intents.recover(&assets, &mut state.asset_digests);
        let later = store::sha256_hex(b"later relay image");
        assert!(intents.record_asset(KEY, Some(&next), Some(&next), &later, true, None).is_err());

        let mut changed = vec!["document/page/other.png".to_owned()];
        assert!(intents.append_reloads(&assets, "document", "other", &mut changed));
        assert_eq!(changed, ["document/page/other.png"]);
        assert!(intents.append_reloads(&assets, "document", "page", &mut changed));
        assert!(intents.append_reloads(&assets, "document", "page", &mut changed));
        assert_eq!(changed, ["document/page/other.png", KEY]);
        assets.write_asset("document", "page", "photo.png", b"local edit").unwrap();
        let mut stale = Vec::new();
        assert!(!intents.append_reloads(&assets, "document", "page", &mut stale));
        assert!(stale.is_empty());

        intents.settle(KEY); // Successful dispatch retires the exact queued path.
        state.asset_install_intents = Some(intents);
        assert!(save(&path, &mut state));
        assert!(!proof.exists());
        assert_eq!(fs::read(assets.xochitl_dir.join(KEY)).unwrap(), b"local edit");
    }

    #[test]
    fn obsolete_reloads_retire_and_an_uncertifiable_install_stays_pending() {
        let dir = tempfile::tempdir().unwrap();
        let assets = asset_store(dir.path());
        let previous = store::sha256_hex(b"old image");
        let next = store::sha256_hex(b"new image");
        let mut intents = Intents::open(&dir.path().join("cloud-state.json"), "scope").unwrap();
        const MISSING: &str = "document/page/removed.png";
        const DETACHED: &str = "document/gone/photo.png";
        const UNCERTIFIED: &str = "document/alias/photo.png";
        for key in [KEY, MISSING, DETACHED, UNCERTIFIED] {
            intents.record_asset(key, Some(&previous), Some(&previous), &next, true, None).unwrap();
        }
        assets.write_asset("document", "page", "photo.png", b"independent edit").unwrap();
        assets.write_asset("document", "gone", "photo.png", b"new image").unwrap();
        fs::write(assets.page_path("document", "page"), b"native page").unwrap();
        fs::write(assets.page_path("document", "alias"), b"native page").unwrap();
        let alias_target = dir.path().join("other directory");
        fs::create_dir(&alias_target).unwrap();
        fs::write(alias_target.join("photo.png"), b"new image").unwrap();
        std::os::unix::fs::symlink(&alias_target, assets.xochitl_dir.join("document/alias")).unwrap();
        let mut digests = HashMap::from([
            (KEY.to_owned(), next.clone()), (DETACHED.to_owned(), previous),
            (UNCERTIFIED.to_owned(), next.clone()),
        ]);
        intents.recover(&assets, &mut digests);
        intents.prune_reloads(&assets, &mut digests);
        for key in [KEY, MISSING, DETACHED] {
            assert!(!intents.is_pending(key));
        }
        assert_eq!(digests[KEY], next);
        assert_eq!(digests[DETACHED], next);
        assert_eq!(fs::read(assets.xochitl_dir.join(KEY)).unwrap(), b"independent edit");
        let mut changed = Vec::new();
        assert!(intents.is_pending(UNCERTIFIED));
        assert!(!intents.append_reloads(&assets, "document", "alias", &mut changed));
        assert!(changed.is_empty());
    }

    #[test]
    fn an_intent_directory_at_capacity_preserves_existing_proofs() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("cloud-state.json");
        let digest = store::sha256_hex(b"new image");
        let mut intents = Intents::open(&state, "scope").unwrap();
        // Scope matches but none of these receipts has a settled state save.
        for index in 0..MAX_INTENTS {
            let key = format!("document/page/{index}.png");
            intents.pending.insert(
                key.clone(),
                Pending {
                    record: Record {
                        scope: "scope".into(),
                        key,
                        base: None,
                        before: None,
                        after: digest.clone(),
                        ordinary_page: false,
                        reload: false,
                        asset_head: None,
                        asset_upload: false,
                        upload_attempt: None,
                    },
                    settled: false,
                    local_refresh_checked: false,
                },
            );
        }
        assert!(intents.record(KEY, None, None, &digest, false).is_err());
        assert_eq!(intents.pending.len(), MAX_INTENTS);
        assert!(!intents.directory.exists());
    }
}
