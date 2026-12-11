//! Admit a signed-in stock worker only for an approved migration and pairing.

use crate::{native_capture::migration::CloudAdmission, recovery::is_digest, store::sha256_hex};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
    time::Duration,
};
use tokio::sync::watch;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Approval {
    account_sha256: String,
    observed_sha256: String,
    stock_binary_sha256: String,
    stock_schema: Option<u8>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Account {
    Pending,
    Approved,
    Revoked,
}

pub(super) struct CloudLink {
    approval: Approval,
    path: PathBuf,
    contents: Vec<u8>,
    pairing: (PathBuf, Vec<u8>),
    admission: OnceLock<Arc<CloudAdmission>>,
    account: watch::Sender<Account>,
    online: watch::Sender<bool>,
}

impl CloudLink {
    pub(super) fn open(
        path: &Path,
        observed: &str,
        config: &Path,
        pairing: &[u8],
    ) -> io::Result<Self> {
        let contents = read_private_file(path)?;
        let approval: Approval = serde_json::from_slice(&contents)?;
        if !is_digest(&approval.account_sha256)
            || approval.observed_sha256 != observed
            || !is_digest(&approval.stock_binary_sha256)
            || approval
                .stock_schema
                .is_some_and(|schema| !matches!(schema, 3 | 4))
        {
            return Err(io::Error::other("invalid stock cloud approval"));
        }
        Ok(Self {
            approval,
            path: path.to_owned(),
            contents,
            pairing: (config.to_owned(), pairing.to_vec()),
            admission: OnceLock::new(),
            account: watch::Sender::new(Account::Pending),
            online: watch::Sender::new(false),
        })
    }

    pub(super) fn prepare_settings(&self, runtime: &Path) -> io::Result<()> {
        let Some(schema) = self.approval.stock_schema else {
            return Ok(());
        };
        // Keep stock's Qt settings private, but select the format of the
        // independently verified cloud snapshot.
        let settings = runtime.join("remarkable");
        fs::create_dir(&settings)?;
        fs::write(
            settings.join("xochitl.conf"),
            format!("[Experimental]\nLatestSchemaVersion={}\n", schema == 4),
        )
    }

    pub(super) fn arm(&self, admission: CloudAdmission) -> io::Result<()> {
        let online = admission.is_online()?;
        self.admission
            .set(Arc::new(admission))
            .map_err(|_| io::Error::other("stock cloud migration already prepared"))?;
        self.online.send_replace(online);
        Ok(())
    }

    pub(super) async fn begin(&self, stock_binary: &Path) -> io::Result<File> {
        match *self.account.borrow() {
            Account::Approved => (),
            Account::Pending => {
                return Err(io::Error::other("approved editor account is unavailable"))
            }
            Account::Revoked => return Err(Self::revocation()),
        }
        self.check().await?;
        let admission = self.admission()?.clone();
        let stock_binary = stock_binary.to_owned();
        let expected = self.approval.stock_binary_sha256.clone();
        let binary = tokio::task::spawn_blocking(move || -> io::Result<File> {
            let binary = verified_binary(&stock_binary, &expected)?;
            admission.begin()?;
            Ok(binary)
        })
        .await
        .map_err(io::Error::other)??;
        self.check().await?;
        Ok(binary)
    }

    pub(super) fn online(&self) -> io::Result<()> {
        if !*self.online.borrow() {
            self.check_files()?;
            self.admission()?.online()?;
            self.online.send_replace(true);
        }
        Ok(())
    }

    pub(super) async fn wait_for_first_sync(&self) {
        let _ = self.online.subscribe().wait_for(|online| *online).await;
    }

    fn admission(&self) -> io::Result<&Arc<CloudAdmission>> {
        self.admission
            .get()
            .ok_or_else(|| io::Error::other("stock cloud migration was not prepared"))
    }

    pub(super) fn verify_stock_binary(&self, path: &Path) -> io::Result<()> {
        verified_binary(path, &self.approval.stock_binary_sha256).map(drop)
    }

    pub(super) fn approved_file_sha256(&self) -> String {
        sha256_hex(&self.contents)
    }

    pub(super) fn identity(&self) -> String {
        sha256_hex(
            &serde_json::to_vec(&(&self.contents, &self.pairing.1))
                .expect("approval and pairing bytes can be serialized"),
        )
    }

    pub(super) fn check_files(&self) -> io::Result<()> {
        if self.is_revoked() {
            return Err(Self::revocation());
        }
        if !read_private_file(&self.path).is_ok_and(|bytes| bytes == self.contents)
            || !fs::read(&self.pairing.0).is_ok_and(|bytes| bytes == self.pairing.1)
        {
            self.revoke();
            return Err(Self::revocation());
        }
        Ok(())
    }

    pub(super) async fn check(&self) -> io::Result<()> {
        self.check_files()?;
        let output = tokio::time::timeout(
            Duration::from_secs(2),
            tokio::process::Command::new("/usr/bin/systemctl")
                .args([
                    "show",
                    "--property=UnitFileState,ActiveState,MainPID,ControlPID",
                    "rm-sync.service",
                ])
                .kill_on_drop(true)
                .output(),
        )
        .await
        .map_err(io::Error::other)??;
        if !output.status.success()
            || !std::str::from_utf8(&output.stdout).is_ok_and(crate::stock_writer_excluded)
        {
            return Err(io::Error::other(
                "stock system service is no longer excluded",
            ));
        }
        self.check_files()
    }

    pub(super) fn authorize(&self, token: &[u8]) -> io::Result<()> {
        if self.check_files().is_err()
            || account_fingerprint(token).as_ref() != Some(&self.approval.account_sha256)
        {
            self.revoke();
            return Err(io::Error::other(
                "stock cloud account does not match its approval",
            ));
        }
        self.account.send_if_modified(|account| {
            if *account != Account::Pending {
                return false;
            }
            *account = Account::Approved;
            true
        });
        Ok(())
    }

    pub(super) async fn account_ready(&self) -> io::Result<()> {
        let mut account = self.account.subscribe();
        let confirmed = account
            .wait_for(|account| *account != Account::Pending)
            .await
            .map_err(io::Error::other)?;
        if *confirmed != Account::Approved {
            return Err(Self::revocation());
        }
        Ok(())
    }

    pub(super) fn revoke(&self) {
        self.account.send_replace(Account::Revoked);
    }

    pub(super) fn is_revoked(&self) -> bool {
        *self.account.borrow() == Account::Revoked
    }

    pub(super) fn revocation() -> io::Error {
        io::Error::new(
            io::ErrorKind::PermissionDenied,
            "stock cloud approval was revoked",
        )
    }

    pub(super) async fn wait_for_revocation(cloud: Option<&Self>) -> io::Error {
        let Some(cloud) = cloud else {
            return std::future::pending().await;
        };
        let _ = cloud
            .account
            .subscribe()
            .wait_for(|account| *account == Account::Revoked)
            .await;
        Self::revocation()
    }
}

fn verified_binary(path: &Path, expected: &str) -> io::Result<File> {
    let binary = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)?;
    let info = binary.metadata()?;
    if !info.is_file() || info.uid() != 0 || info.mode() & 0o022 != 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "untrusted stock executable",
        ));
    }
    let mut contents = (&binary).take(64 << 20);
    let mut hash = Sha256::new();
    io::copy(&mut contents, &mut hash)?;
    if contents.limit() == 0 || hex::encode(hash.finalize()) != expected {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "stock binary changed since cloud approval",
        ));
    }
    Ok(binary)
}

pub(super) fn read_private_file(path: &Path) -> io::Result<Vec<u8>> {
    if fs::canonicalize(path)? != path {
        return Err(io::Error::other(
            "paired configuration needs a canonical path",
        ));
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let info = file.metadata()?;
    if !info.is_file()
        || info.nlink() != 1
        || info.uid() != 0
        || info.mode() & 0o077 != 0
        || info.len() > 16 * 1024
    {
        return Err(io::Error::other(
            "paired configuration must be a private root-owned file",
        ));
    }
    let mut bytes = Vec::new();
    file.take(16 * 1024 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > 16 * 1024 {
        return Err(io::Error::other("paired configuration is too large"));
    }
    Ok(bytes)
}

pub(crate) fn account_fingerprint(token: &[u8]) -> Option<String> {
    if token.len() > 65_536 {
        return None;
    }
    let mut fields = token.split(|byte| *byte == b'.');
    fields.next().filter(|field| !field.is_empty())?;
    let payload = fields.next()?;
    fields.next().filter(|field| !field.is_empty())?;
    if fields.next().is_some() {
        return None;
    }
    #[derive(Deserialize)]
    struct Identity {
        #[serde(rename = "auth0-profile")]
        profile: Profile,
    }
    #[derive(Deserialize)]
    struct Profile {
        #[serde(rename = "UserID")]
        account: String,
    }
    let identity: Identity = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()?;
    let account = identity.profile.account;
    if account.is_empty() {
        return None;
    }
    // The trusted editor supplies the opaque handoff and stock validates the
    // token. This local digest only prevents changing the approved account.
    Some(sha256_hex(account.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_binding_survives_refresh_but_rejects_another_account() {
        let fingerprint = |account, expiration| {
            let payload = serde_json::to_vec(&serde_json::json!({
                "auth0-profile": { "UserID": account }, "exp": expiration,
            }))
            .unwrap();
            let token = format!("header.{}.signature", URL_SAFE_NO_PAD.encode(payload));
            account_fingerprint(token.as_bytes()).unwrap()
        };
        let first = fingerprint("original", 1000);
        assert_eq!(first, fingerprint("original", 2000));
        assert_ne!(first, fingerprint("another", 2000));
        assert!(account_fingerprint(b"invalid").is_none());
        let other = URL_SAFE_NO_PAD.encode(br#"{"auth0-userid":"original","sub":"original"}"#);
        assert!(account_fingerprint(format!("header.{other}.signature").as_bytes()).is_none());
    }

    #[tokio::test]
    async fn revocation_prevents_a_parked_worker_from_restarting() {
        let cloud = CloudLink {
            approval: Approval {
                account_sha256: String::new(),
                observed_sha256: String::new(),
                stock_binary_sha256: String::new(),
                stock_schema: None,
            },
            path: PathBuf::new(),
            contents: Vec::new(),
            pairing: (PathBuf::new(), Vec::new()),
            admission: OnceLock::new(),
            account: watch::Sender::new(Account::Approved),
            online: watch::Sender::new(false),
        };
        cloud.revoke();
        let error = cloud
            .begin(Path::new("/usr/bin/rm-sync"))
            .await
            .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    }

    #[test]
    fn approved_schema_is_set_in_the_private_stock_config() {
        let runtime = tempfile::tempdir().unwrap();
        let cloud = CloudLink {
            approval: Approval {
                account_sha256: String::new(),
                observed_sha256: String::new(),
                stock_binary_sha256: String::new(),
                stock_schema: Some(4),
            },
            path: PathBuf::new(),
            contents: Vec::new(),
            pairing: (PathBuf::new(), Vec::new()),
            admission: OnceLock::new(),
            account: watch::Sender::new(Account::Pending),
            online: watch::Sender::new(false),
        };
        cloud.prepare_settings(runtime.path()).unwrap();
        assert_eq!(
            fs::read_to_string(runtime.path().join("remarkable/xochitl.conf")).unwrap(),
            "[Experimental]\nLatestSchemaVersion=true\n",
        );
    }
}
