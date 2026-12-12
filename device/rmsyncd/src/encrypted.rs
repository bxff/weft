//! A notebook's native files are local inputs. Only the sealed journal may
//! cross the relay boundary, including while a tablet is catching up.
mod delivery;
mod relay;
mod restore;
use crate::native_capture::{
    open_separate_capture_directory, regular_file, require_private, uuid, MAX_PAGE_BYTES,
};
use crate::store::{sync_directory, valid_asset_filename, FileStamp};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{self, Read},
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use weft_revisions::{Action, Changes, Journal, Vault};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Profile {
    encrypted: Vec<Enrollment>,
    sync: Option<relay::Connection>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Enrollment {
    document: String,
    library: String,
    key: String,
}

pub struct Notebook {
    document: String,
    library: String,
    journal: Arc<Mutex<Journal>>,
    relay: Option<relay::Relay>,
    stamps: Files,
}

type Files = BTreeMap<String, (PathBuf, FileStamp)>;

fn invalid() -> io::Error {
    io::Error::other("Invalid encrypted notebook")
}

// A relink can replace cloud.json. The journals beside it survive the
// replacement and must never be followed by an ordinary library upload.
pub fn require_legacy(path: &Path) -> io::Result<()> {
    let config = std::path::absolute(path)?;
    let parent = config.parent().ok_or_else(invalid)?;
    let installed = Path::new("/home/root/weft");
    let extra = (installed != parent && installed.try_exists()?).then_some(installed);
    for dir in std::iter::once(parent).chain(extra) {
        for entry in fs::read_dir(dir)? {
            let name = entry?.file_name();
            let Some(id) = name.to_str().and_then(|s| s.strip_prefix("history-")) else {
                continue;
            };
            let hex = |s: &str| s.len() == 32 && s.bytes().all(|c| c.is_ascii_hexdigit());
            if hex(id) || id.split_once('-').is_some_and(|(a, b)| hex(a) && hex(b)) {
                return Err(io::Error::other(
                    "Encrypted history requires an encrypted profile",
                ));
            }
        }
    }
    Ok(())
}

pub fn load(path: &Path, live: &Path) -> io::Result<Vec<Notebook>> {
    let mut file = match File::open(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        other => other?,
    };
    let mut raw = Vec::new();
    file.read_to_end(&mut raw)?;
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&raw) else {
        return Ok(Vec::new());
    };
    if value.get("encrypted").is_none() {
        return Ok(Vec::new());
    }
    let profile: Profile = serde_json::from_value(value).map_err(|_| invalid())?;
    let meta = path.symlink_metadata()?;
    require_private(&file, "Private notebook configuration required")?;
    let mut documents = BTreeSet::new();
    if !meta.is_file()
        || profile.encrypted.is_empty()
        || profile
            .encrypted
            .iter()
            .any(|b| !documents.insert(b.document.to_ascii_lowercase()))
    {
        return Err(invalid());
    }
    let root = path.canonicalize()?;
    let parent = root.parent().ok_or_else(invalid)?;
    let live = live.canonicalize()?;
    if parent.starts_with(&live) {
        return Err(invalid());
    }
    profile
        .encrypted
        .into_iter()
        .map(|book| book.open(parent, &live, profile.sync.as_ref()))
        .collect()
}

impl Enrollment {
    fn open(
        self,
        root: &Path,
        live: &Path,
        sync: Option<&relay::Connection>,
    ) -> io::Result<Notebook> {
        let Self {
            document,
            library,
            key,
        } = self;
        let scope = hex::decode(&library).map_err(|_| invalid())?;
        let bytes = hex::decode(&key).map_err(|_| invalid())?;
        let vault = Vault::new(&scope, &bytes).map_err(io::Error::other)?;
        if !uuid(&document) || hex::encode(scope) != library || hex::encode(bytes) != key {
            return Err(invalid());
        }
        let relay = sync.map(|c| c.connect(&library)).transpose()?;
        let joining = relay.as_ref().filter(|r| r.from.is_some());
        let dir = root.join(match joining {
            Some(r) => format!("history-{library}-{}", r.writer),
            None => format!("history-{library}"),
        });
        if !dir.try_exists()? {
            fs::DirBuilder::new().mode(0o700).create(&dir)?;
            sync_directory(root)?;
        }
        let opened = open_separate_capture_directory(&dir, live)?;
        require_private(&opened, "Private history directory required")?;
        let mut journal = Journal::open(&dir, vault)?;
        if let Some(tip) = journal.history().head(&library) {
            if journal.read(&tip, "document")?.as_deref() != Some(document.as_bytes()) {
                return Err(invalid());
            }
        } else if !journal.ids().is_empty() {
            return Err(invalid());
        }
        let mut routes = journal.ids().iter().filter_map(|id| journal.route(id));
        if let Some(r) = joining {
            if let Some((_, pin)) = routes.find(|(b, _)| *b == r.writer) {
                if Some(pin) != r.from.as_deref() || !journal.history().live_contains(&library, pin)
                {
                    return Err(invalid());
                }
            }
        } else {
            // The originating tablet forked before importing any other writers.
            if let Some((branch, _)) = routes.find(|(b, _)| *b != library) {
                if relay.as_ref().map(|r| r.writer.as_str()) != Some(branch) {
                    return Err(invalid());
                }
            }
            if let Some(r) = &relay {
                journal.fork_writer(&r.writer, None)?;
            }
        }
        Ok(Notebook {
            document,
            library,
            journal: Arc::new(Mutex::new(journal)),
            relay,
            stamps: Files::new(),
        })
    }
}

fn add(files: &mut Files, key: String, path: PathBuf) -> io::Result<()> {
    let meta = path.symlink_metadata()?;
    if !meta.is_file() {
        return Err(invalid());
    }
    files.insert(
        key,
        (path, FileStamp::from_metadata(&meta).ok_or_else(invalid)?),
    );
    Ok(())
}

fn read_stamped(path: &Path, stamp: &FileStamp) -> io::Result<Vec<u8>> {
    let dir = File::open(path.parent().ok_or_else(invalid)?)?;
    let file = regular_file(&dir, path.file_name().ok_or_else(invalid)?, MAX_PAGE_BYTES)?;
    if FileStamp::from_metadata(&file.metadata()?).as_ref() != Some(stamp) {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    file.take(MAX_PAGE_BYTES + 1).read_to_end(&mut bytes)?;
    Ok(bytes)
}

// Browser shapes stay in the encrypted journal. Verify their bytes before
// adopting the revision, but only project native files into Xochitl.
fn native_keys<'a>(
    log: &Journal,
    tip: &str,
    keys: impl IntoIterator<Item = &'a str>,
) -> io::Result<BTreeSet<&'a str>> {
    let mut native = BTreeSet::new();
    for key in keys {
        if key.strip_suffix("/overlay").is_some_and(uuid) {
            log.read(tip, key)?;
        } else {
            native.insert(key);
        }
    }
    Ok(native)
}

fn inventory(root: &Path, doc: &str) -> io::Result<Files> {
    let mut files = backing_files(root, doc)?;
    add(
        &mut files,
        "metadata".into(),
        root.join(format!("{doc}.metadata")),
    )?;
    Ok(files)
}

fn backing_files(root: &Path, doc: &str) -> io::Result<Files> {
    let mut files = Files::new();
    for ext in ["content", "pagedata", "pdf", "epub"] {
        let path = root.join(format!("{doc}.{ext}"));
        if ext == "content" || !restore::absent(&path)? {
            add(&mut files, ext.into(), path)?;
        }
    }
    let folder = root.join(doc);
    if restore::absent(&folder)? {
        return Ok(files);
    }
    if !folder.symlink_metadata()?.is_dir() {
        return Err(invalid());
    }
    for entry in fs::read_dir(&folder)? {
        let entry = entry?;
        let name = entry.file_name().into_string().map_err(|_| invalid())?;
        if let Some(page) = name.strip_suffix(".rm").filter(|id| uuid(id)) {
            add(&mut files, format!("{page}/ink"), entry.path())?;
        } else if uuid(&name) {
            if !entry.file_type()?.is_dir() {
                return Err(invalid());
            }
            for image in fs::read_dir(entry.path())? {
                let image = image?;
                let file = image.file_name().into_string().map_err(|_| invalid())?;
                if valid_asset_filename(&file) {
                    add(&mut files, format!("{name}/{file}"), image.path())?;
                }
            }
        }
    }
    Ok(files)
}

impl Notebook {
    async fn join(
        &mut self,
        relay: &mut relay::Relay,
        state: &crate::server::AppState,
    ) -> io::Result<()> {
        let root = &state.store.xochitl_dir;
        let Some(pin) = relay.from.clone() else {
            return Ok(());
        };
        let joined = self.journal.lock().unwrap().history().head(&relay.writer);
        if joined.is_none() {
            relay.bootstrap(&self.journal, &pin).await?;
            tokio::task::block_in_place(|| {
                self.restore_missing(&state.store, &pin, &relay.writer)?;
                self.capture(root, Some(&relay.writer), Some(&pin))
            })?;
        }
        self.finish_restore(state, &relay.writer, &pin).await
    }

    fn capture(
        &mut self,
        root: &Path,
        writer: Option<&str>,
        join: Option<&str>,
    ) -> io::Result<bool> {
        let files = inventory(root, &self.document)?;
        if files == self.stamps {
            return Ok(false);
        }
        let mut changes = Changes::new();
        let mut journal = self.journal.lock().unwrap();
        let branch = writer
            .filter(|w| journal.history().head(w).is_some())
            .unwrap_or(&self.library);
        let parent = if let Some(pin) = join {
            if !journal.history().live_contains(&self.library, pin)
                || journal.read(pin, "document")?.as_deref() != Some(self.document.as_bytes())
                || native_keys(&journal, pin, journal.keys(pin))?
                    != files
                        .keys()
                        .map(String::as_str)
                        .chain(["document"])
                        .collect()
            {
                return Err(invalid());
            }
            pin.to_owned()
        } else {
            journal
                .history()
                .head(branch)
                .unwrap_or_else(|| "new".into())
        };
        if parent == "new" {
            changes
                .put(
                    "document".into(),
                    None,
                    Some(self.document.as_bytes().to_vec()),
                )
                .map_err(io::Error::other)?;
        }
        for (key, (path, stamp)) in &files {
            if self.stamps.get(key).is_some_and(|(_, old)| old == stamp) {
                continue;
            }
            let bytes = read_stamped(path, stamp)?;
            if bytes.is_empty() && key != "pagedata" {
                return Err(invalid());
            }
            if matches!(key.as_str(), "metadata" | "content")
                && !serde_json::from_slice::<serde_json::Value>(&bytes).is_ok_and(|v| v.is_object())
            {
                return Err(invalid());
            }
            journal.add_change(&mut changes, &parent, key.clone(), Some(bytes))?;
        }
        if inventory(root, &self.document)? != files {
            return Err(io::Error::other("Notebook changed during capture"));
        }
        if !changes.is_empty() {
            if join.is_some() {
                return Err(io::Error::other(
                    "Tablet differs from the recovery revision",
                ));
            }
            let sealed = journal
                .history()
                .prepare(
                    branch.to_owned(),
                    parent,
                    Action::Edit,
                    String::new(),
                    changes,
                )
                .map_err(io::Error::other)?;
            journal.append(&Vault::id(&sealed), &sealed)?;
        }
        if let Some(writer) = writer {
            journal.fork_writer(writer, join)?;
        }
        self.stamps = files;
        Ok(true)
    }
}

pub fn spawn(notebooks: Vec<Notebook>, state: &crate::server::AppState) {
    let mut events = state.events.subscribe();
    let mut signals = BTreeMap::new();
    for mut book in notebooks {
        let received = Arc::new(tokio::sync::Notify::new());
        signals.insert(book.document.clone(), received.clone());
        let state = state.clone();
        #[cfg(target_os = "linux")]
        let state = crate::server::AppState {
            store: state.store.with_editor_page_locks(),
            ..state
        };
        let writer = book.relay.as_ref().map(|r| r.writer.clone());
        tokio::spawn(async move {
            let wake = Arc::new(tokio::sync::Notify::new());
            if let Some(mut relay) = book.relay.take() {
                while let Err(e) = book.join(&mut relay, &state).await {
                    eprintln!("Encrypted enrollment pending: {e}");
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
                tokio::spawn(relay::run(
                    relay,
                    book.journal.clone(),
                    wake.clone(),
                    received.clone(),
                ));
            }
            loop {
                if let Err(e) = book.update(&state, writer.as_deref(), &wake).await {
                    eprintln!("Encrypted notebook pending: {e}");
                }
                let _ = tokio::time::timeout(Duration::from_secs(5), received.notified()).await;
            }
        });
    }
    tokio::spawn(async move {
        use tokio::sync::broadcast::error::RecvError;
        loop {
            match events.recv().await {
                Ok((doc, _)) => {
                    if let Some(signal) = signals.get(&doc) {
                        signal.notify_one();
                    }
                }
                Err(RecvError::Lagged(_)) => {
                    for signal in signals.values() {
                        signal.notify_one();
                    }
                }
                Err(RecvError::Closed) => return,
            }
        }
    });
}
