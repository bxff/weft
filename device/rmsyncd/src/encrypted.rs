//! A notebook's native files are local inputs. Only the sealed journal may
//! cross the relay boundary, including while a tablet is catching up.
mod delivery;
mod relay;
use crate::native_capture::{
    open_separate_capture_directory, regular_file, require_private, uuid, MAX_PAGE_BYTES,
};
use crate::store::{sync_directory, valid_asset_filename, FileStamp};
use serde::Deserialize;
use std::{
    collections::BTreeMap,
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
    if !meta.is_file() || profile.encrypted.is_empty() {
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
        let dir = root.join(format!("history-{library}"));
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
        let relay = sync.map(|c| c.connect(&library)).transpose()?;
        // The first fork was made here before importing any remote changes.
        // A different writer must never treat these tablet files as its own.
        if let Some(branch) = journal
            .ids()
            .iter()
            .filter_map(|id| journal.route(id))
            .map(|(branch, _)| branch)
            .find(|b| *b != library)
        {
            if relay.as_ref().map(|r| r.writer.as_str()) != Some(branch) {
                return Err(invalid());
            }
        }
        if let Some(r) = &relay {
            fork_writer(&mut journal, &library, &r.writer)?;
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

fn inventory(root: &Path, doc: &str) -> io::Result<Files> {
    let mut files = Files::new();
    for ext in ["metadata", "content", "pagedata", "pdf", "epub"] {
        let path = root.join(format!("{doc}.{ext}"));
        if matches!(ext, "metadata" | "content") || path.try_exists()? {
            add(&mut files, ext.into(), path)?;
        }
    }
    let folder = root.join(doc);
    if !folder.try_exists()? {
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
        } else if uuid(&name) && entry.file_type()?.is_dir() {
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

fn fork_writer(journal: &mut Journal, live: &str, writer: &str) -> io::Result<()> {
    if let Some(tip) = journal.history().head(live) {
        if journal.history().head(writer).is_none() {
            let fork = journal
                .history()
                .prepare(
                    writer.into(),
                    tip,
                    Action::Fork,
                    String::new(),
                    Changes::new(),
                )
                .map_err(io::Error::other)?;
            journal.append(&Vault::id(&fork), &fork)?;
        }
    }
    Ok(())
}

impl Notebook {
    fn capture(&mut self, root: &Path, writer: Option<&str>) -> io::Result<bool> {
        let files = inventory(root, &self.document)?;
        if files == self.stamps {
            return Ok(false);
        }
        let mut changes = Changes::new();
        let mut journal = self.journal.lock().unwrap();
        let branch = writer
            .filter(|w| journal.history().head(w).is_some())
            .unwrap_or(&self.library);
        let parent = journal
            .history()
            .head(branch)
            .unwrap_or_else(|| "new".into());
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
            let dir = File::open(path.parent().ok_or_else(invalid)?)?;
            let file = regular_file(&dir, path.file_name().ok_or_else(invalid)?, MAX_PAGE_BYTES)?;
            if FileStamp::from_metadata(&file.metadata()?).as_ref() != Some(stamp) {
                return Err(invalid());
            }
            let mut bytes = Vec::new();
            file.take(MAX_PAGE_BYTES + 1).read_to_end(&mut bytes)?;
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
            fork_writer(&mut journal, &self.library, writer)?;
        }
        self.stamps = files;
        Ok(true)
    }
}

pub fn spawn(notebooks: Vec<Notebook>, state: &crate::server::AppState) {
    for mut book in notebooks {
        let mut events = state.events.subscribe();
        let state = state.clone();
        #[cfg(target_os = "linux")]
        let state = crate::server::AppState {
            store: state.store.with_editor_page_locks(),
            ..state
        };
        let writer = book.relay.as_ref().map(|r| r.writer.clone());
        tokio::spawn(async move {
            let wake = Arc::new(tokio::sync::Notify::new());
            if let Some(relay) = book.relay.take() {
                tokio::spawn(relay.run(book.journal.clone(), wake.clone()));
            }
            loop {
                if let Err(e) = book.update(&state, writer.as_deref(), &wake).await {
                    eprintln!("Encrypted notebook pending: {e}");
                }
                let _ = tokio::time::timeout(Duration::from_secs(5), events.recv()).await;
            }
        });
    }
}
