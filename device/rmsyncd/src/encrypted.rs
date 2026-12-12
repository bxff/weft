//! A notebook's native files are local inputs. Only the sealed journal may
//! cross the relay boundary, including while a tablet is catching up.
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
    time::Duration,
};
use weft_revisions::{Action, Changes, Journal, Vault};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Profile {
    encrypted: Vec<Enrollment>,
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
    journal: Journal,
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
        .map(|book| book.open(parent, &live))
        .collect()
}

impl Enrollment {
    fn open(self, root: &Path, live: &Path) -> io::Result<Notebook> {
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
        let journal = Journal::open(&dir, vault)?;
        if let Some(tip) = journal.history().head(&library) {
            if journal.read(&tip, "document")?.as_deref() != Some(document.as_bytes()) {
                return Err(invalid());
            }
        } else if !journal.ids().is_empty() {
            return Err(invalid());
        }
        Ok(Notebook {
            document,
            library,
            journal,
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

impl Notebook {
    fn capture(&mut self, root: &Path) -> io::Result<()> {
        let files = inventory(root, &self.document)?;
        if files == self.stamps {
            return Ok(());
        }
        let mut changes = Changes::new();
        let parent = self
            .journal
            .history()
            .head(&self.library)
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
            self.journal
                .add_change(&mut changes, &parent, key.clone(), Some(bytes))?;
        }
        if inventory(root, &self.document)? != files {
            return Err(io::Error::other("Notebook changed during capture"));
        }
        if !changes.is_empty() {
            let sealed = self
                .journal
                .history()
                .prepare(
                    self.library.clone(),
                    parent,
                    Action::Edit,
                    String::new(),
                    changes,
                )
                .map_err(io::Error::other)?;
            self.journal.append(&Vault::id(&sealed), &sealed)?;
        }
        self.stamps = files;
        Ok(())
    }
}

pub fn spawn(mut notebooks: Vec<Notebook>, state: &crate::server::AppState) {
    let mut events = state.events.subscribe();
    let root = state.store.xochitl_dir.clone();
    tokio::spawn(async move {
        loop {
            tokio::task::block_in_place(|| {
                for book in &mut notebooks {
                    if let Err(e) = book.capture(&root) {
                        eprintln!("Encrypted capture pending: {e}");
                    }
                }
            });
            let _ = tokio::time::timeout(Duration::from_secs(5), events.recv()).await;
        }
    });
}
