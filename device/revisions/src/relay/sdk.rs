//! API and recovery clients use the same durable log as the companion.
use super::*;
use std::os::unix::fs::DirBuilderExt;
use std::path::Path;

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
        let root =
            Notebook::load(relay, api, &journal_dir(cache, &key.library)?, &key, None).await?;
        let head = root
            .log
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
        let child = Notebook::load(
            &self.key.relay,
            &self.api,
            &journal_dir(&self.cache, &book.library)?,
            &key,
            Some(self.directory.clone()),
        )
        .await?;
        if !child.log.covers_key(&self.key)
            || entry
                .indexed
                .as_ref()
                .is_some_and(|id| !child.log.live_range(&book.library, &book.revision, id))
        {
            return Err(invalid());
        }
        Ok(child)
    }
}

fn journal_dir(cache: &std::path::Path, scope: &str) -> io::Result<std::path::PathBuf> {
    let dir = cache.join(scope);
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)?;
    Ok(dir)
}

impl Notebook {
    /// Publish verified offline journals. Existing remote work must be a
    /// subset of the exact prepared selection. List the library last.
    pub async fn publish_initial(
        relay: &str,
        key_file: &[u8],
        api: &str,
        cache: &Path,
    ) -> io::Result<String> {
        let key = crate::parse_recovery_key(key_file, relay).map_err(|_| invalid())?;
        let pin = key.revision.as_deref().ok_or_else(invalid)?;
        if key.pinned() {
            return Err(invalid());
        }
        if key.version == 1 {
            return Self::upload(&key, api, cache, None).await;
        }
        let root = cache.join("directory");
        let legacy = tempfile::tempdir()?;
        let vault = Vault::from_hex(&key.library, &key.key).map_err(io::Error::other)?;
        let mut log = if root.symlink_metadata()?.is_file() {
            let packet = crate::journal::storage::bounded(&root, 32 << 20)?;
            let mut log = Journal::open(legacy.path(), vault)?;
            log.import_legacy([Ok((key.library.clone(), "new".into(), pin.into(), packet))])?;
            log
        } else {
            Journal::open(&root, vault)?
        };
        if log.ids().len() != 1 || !log.contains(pin) {
            return Err(invalid());
        }
        let bytes = log.read(pin, "directory")?.ok_or_else(invalid)?;
        let entries = crate::directory::decode(&bytes, &key.library).map_err(io::Error::other)?;
        if entries.is_empty() || entries.iter().any(|e| e.indexed.is_some()) {
            return Err(invalid());
        }
        for entry in entries.iter().filter(|e| e.book.is_some()) {
            let child = entry.notebook(relay)?;
            Self::upload(&child, api, &cache.join(&child.library), Some(entry)).await?;
        }
        Self::upload_log(&key, api, &mut log).await
    }

    async fn upload(
        key: &crate::RecoveryKey,
        api: &str,
        dir: &Path,
        entry: Option<&crate::directory::Entry>,
    ) -> io::Result<String> {
        let mut log = Journal::open(
            dir,
            Vault::from_hex(&key.library, &key.key).map_err(io::Error::other)?,
        )?;
        let pin = key.revision.as_deref().ok_or_else(invalid)?;
        if log.read(pin, "document")?.as_deref() != Some(key.document.as_bytes()) {
            return Err(invalid());
        }
        if let Some(entry) = entry {
            let content = serde_json::from_slice(&log.read(pin, "content")?.ok_or_else(invalid)?)?;
            let book = entry.book.as_ref().ok_or_else(invalid)?;
            if log.read(pin, "metadata")?.as_deref() != Some(entry.metadata.as_bytes())
                || crate::catalogue::document_kind(&content) != Some(&book.kind)
            {
                return Err(invalid());
            }
        }
        Self::upload_log(key, api, &mut log).await
    }

    async fn upload_log(
        key: &crate::RecoveryKey,
        api: &str,
        log: &mut Journal,
    ) -> io::Result<String> {
        let pin = key.revision.as_deref().ok_or_else(invalid)?;
        let have = log.log().selection(pin).map_err(io::Error::other)?;
        if have.is_empty() || have != log.log().have() {
            return Err(invalid());
        }
        let feed = Feed::api(&key.relay, &key.library, api)?;
        let current = feed.inventory().await?.0;
        if log
            .log()
            .fingerprint(&current.have)
            .map_err(io::Error::other)?
            != current.tag
        {
            return Err(invalid());
        }
        feed.sync(Storage::Local(log), Some(have)).await?;
        let dir = tempfile::tempdir()?;
        let mut copy = Journal::open(dir.path(), log.log().vault().clone())?;
        feed.pull(&mut Storage::Local(&mut copy)).await?;
        if !copy.is_confirmed(pin) || copy.log().tag() != log.log().tag() {
            return Err(invalid());
        }
        Ok(pin.to_owned())
    }

    /// The caller chooses the trusted origin separately from the recovery
    /// file. HTTP authentication alone never supplies the decryption key.
    pub async fn recover(
        relay: &str,
        key_file: &[u8],
        api: &str,
        directory: &Path,
    ) -> io::Result<Self> {
        let key = crate::parse_recovery_key(key_file, relay).map_err(|_| invalid())?;
        if key.version != 1 {
            return Err(invalid());
        }
        Self::load(relay, api, directory, &key, None).await
    }

    async fn load(
        relay: &str,
        api: &str,
        directory: &Path,
        key: &crate::RecoveryKey,
        guard: Option<String>,
    ) -> io::Result<Self> {
        let mut feed = Feed::api(relay, &key.library, api)?;
        if let Some(directory) = guard {
            feed.directory = Some(Box::new(move || Ok(directory.clone())))
        }
        let mut log = Journal::open(
            directory,
            Vault::from_hex(&key.library, &key.key).map_err(io::Error::other)?,
        )?;
        feed.recover(&mut Storage::Local(&mut log), key.revision.as_deref())
            .await?;
        if key
            .revision
            .as_deref()
            .is_some_and(|id| !log.is_confirmed(id))
            || log.confirmed_head().is_none()
            || key.version == 1
                && log.read("", "document")?.as_deref() != Some(key.document.as_bytes())
        {
            return Err(invalid());
        }
        Ok(Self {
            log,
            feed,
            document: key.document.clone(),
        })
    }

    pub fn library(&self) -> &str {
        &self.feed.live
    }
    pub fn document(&self) -> &str {
        &self.document
    }
    pub fn history(&self) -> &log::Log {
        self.log.log()
    }
    pub fn head(&self) -> String {
        self.history().tag()
    }

    pub fn read(&self, revision: &str, key: &str) -> io::Result<Option<Vec<u8>>> {
        self.log.read(revision, key)
    }

    pub fn pages(&self, revision: &str) -> io::Result<Vec<String>> {
        let content = self.read(revision, "content")?.ok_or_else(invalid)?;
        crate::catalogue::document_pages(&content).map_err(io::Error::other)
    }

    pub async fn sync(&mut self) -> io::Result<()> {
        self.feed
            .sync(Storage::Local(&mut self.log), None)
            .await
            .map(drop)
    }

    /// Save before attempting any HTTP. A caller that loses connectivity can
    /// keep this commitment and retry sync without recreating the action.
    pub fn queue(&mut self, batch: log::Batch) -> io::Result<String> {
        self.log.publish("edit", batch)
    }

    pub async fn publish(&mut self, batch: log::Batch) -> io::Result<String> {
        let id = self.queue(batch)?;
        self.sync().await?;
        if !self.log.is_confirmed(&id) {
            return Err(invalid());
        }
        Ok(id)
    }

    /// Compare projections while idle. A disconnected notebook keeps
    /// the previous verdict and can still capture and exchange saves.
    pub async fn verify_peers(&mut self) -> io::Result<()> {
        self.feed.agreement(Storage::Local(&mut self.log)).await
    }

    pub fn disagreement(&self) -> bool {
        self.log.disagreement()
    }
}
