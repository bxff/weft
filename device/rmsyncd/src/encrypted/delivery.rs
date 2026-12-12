use super::*;
use crate::{
    native_capture::MAX_ASSET_BYTES,
    server::AppState,
    store::{atomic_write_checked, sha256_hex, Store},
};
use serde_json::Value;
use weft_revisions::Delivery;

fn framed(page: &[u8]) -> bool {
    let Some(mut data) = page.strip_prefix(b"reMarkable .lines file, version=6          ") else {
        return false;
    };
    if data.is_empty() {
        return false;
    }
    while let Some((header, rest)) = data.split_at_checked(8) {
        let length = u32::from_le_bytes(header[..4].try_into().unwrap()) as usize;
        if header[4] != 0 || length > rest.len() {
            return false;
        }
        data = &rest[length..];
    }
    data.is_empty()
}

fn valid_image(file: &str, bytes: &[u8]) -> bool {
    let image = if file.ends_with(".png") {
        bytes.len() > 45
            && bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
            && bytes[16..20] != [0; 4]
            && bytes[20..24] != [0; 4]
            && bytes.ends_with(b"\0\0\0\0IEND\xae\x42\x60\x82")
    } else {
        bytes.len() > 16 && bytes.starts_with(&[0xff, 0xd8, 0xff]) && bytes.ends_with(&[0xff, 0xd9])
    };
    valid_asset_filename(file) && bytes.len() as u64 <= MAX_ASSET_BYTES && image
}

pub(super) enum Target<'a> {
    Asset(&'a str, &'a str),
    Ink(&'a str),
    Metadata(String),
}

pub(super) fn native_file<'a>(
    store: &Store,
    doc: &str,
    key: &'a str,
    bytes: &[u8],
) -> io::Result<(Target<'a>, PathBuf)> {
    let (page, file) = key
        .split_once('/')
        .filter(|(p, _)| uuid(p))
        .ok_or_else(invalid)?;
    match file {
        "ink" if framed(bytes) => Ok((Target::Ink(page), store.page_path(doc, page))),
        _ if valid_image(file, bytes) => Ok((
            Target::Asset(page, file),
            store.xochitl_dir.join(doc).join(key),
        )),
        _ => Err(invalid()),
    }
}

pub(super) fn document_parent(value: &Value) -> io::Result<&str> {
    if value["type"] != "DocumentType" || value.get("deleted").is_some_and(|v| v != false) {
        return Err(invalid());
    }
    value["parent"].as_str().ok_or_else(invalid)
}

// Install the exact revision. Bumping the version again here would turn
// delivery into another local edit on the next scan.
fn metadata_parent(prior: &[u8], next: &[u8]) -> io::Result<String> {
    let mut before: Value = serde_json::from_slice(prior)?;
    let after: Value = serde_json::from_slice(next)?;
    let parent = document_parent(&after)?;
    if document_parent(&before)? == "trash"
        || after["visibleName"].as_str().is_none_or(str::is_empty)
    {
        return Err(invalid());
    }
    let version = |m: &Value| {
        m.get("version")
            .map_or(Ok(1), |v| v.as_u64().ok_or_else(invalid))
    };
    let modified = |m: &Value| {
        m.get("lastModified").map_or(Ok(0), |v| {
            v.as_str()
                .and_then(|s| s.parse::<u64>().ok())
                .ok_or_else(invalid)
        })
    };
    let changed =
        before["visibleName"] != after["visibleName"] || before["parent"] != after["parent"];
    let (old, new) = (version(&before)?, version(&after)?);
    if new < old
        || (changed && new == old)
        || new == u64::MAX
        || modified(&after)? < modified(&before)?
    {
        return Err(invalid());
    }
    for key in ["parent", "visibleName", "version", "lastModified"] {
        if let Some(v) = after.get(key) {
            before[key] = v.clone();
        }
    }
    if before != after {
        return Err(invalid());
    }
    Ok(parent.into())
}

struct Change<'a> {
    key: &'a str,
    target_file: Target<'a>,
    path: PathBuf,
    prior: Option<String>,
    target: String,
}

impl Change<'_> {
    fn page(&self) -> Option<&str> {
        match self.target_file {
            Target::Ink(page) | Target::Asset(page, _) => Some(page),
            Target::Metadata(_) => None,
        }
    }

    fn check_destination(&self, store: &Store, doc: &str) -> io::Result<()> {
        if let Target::Metadata(parent) = &self.target_file {
            if !store.can_apply_parent(doc, parent) {
                return Err(invalid());
            }
        }
        Ok(())
    }

    fn current(&self) -> io::Result<Option<String>> {
        let parent = self.path.parent().ok_or_else(invalid)?;
        match parent.symlink_metadata() {
            Ok(m) if m.is_dir() => {}
            Err(e)
                if matches!(self.target_file, Target::Asset(..))
                    && e.kind() == io::ErrorKind::NotFound =>
            {
                return Ok(None)
            }
            _ => return Err(invalid()),
        }
        let file = match regular_file(
            &File::open(parent)?,
            self.path.file_name().unwrap(),
            MAX_PAGE_BYTES,
        ) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        use sha2::{Digest, Sha256};
        let mut hash = Sha256::new();
        if io::copy(&mut file.take(MAX_PAGE_BYTES + 1), &mut hash)? > MAX_PAGE_BYTES {
            return Err(invalid());
        }
        Ok(Some(hex::encode(hash.finalize())))
    }

    fn installed(&self) -> io::Result<bool> {
        let value = self.current()?;
        if value.as_ref() == Some(&self.target) {
            Ok(true)
        } else if value == self.prior {
            Ok(false)
        } else {
            Err(invalid())
        }
    }
}

impl Notebook {
    // Resume the sealed receipt before scanning. Otherwise a restart between
    // rename and acknowledgement could turn our own install into a pen edit.
    pub(super) async fn update(
        &mut self,
        state: &AppState,
        writer: Option<&str>,
        wake: &tokio::sync::Notify,
    ) -> io::Result<()> {
        let root = &state.store.xochitl_dir;
        if let Some(branch) = writer {
            let pending = self.journal.lock().unwrap().delivery(branch, true)?;
            if let Some(delivery) = pending {
                self.install(state, delivery, true).await?;
                wake.notify_one();
            }
        }
        if tokio::task::block_in_place(|| self.capture(root, writer, None))? {
            wake.notify_one();
        }
        if let Some(branch) = writer {
            let next = self.journal.lock().unwrap().delivery(branch, false)?;
            if let Some(delivery) = next {
                self.install(state, delivery, false).await?;
                wake.notify_one();
            }
        }
        Ok(())
    }

    async fn install(&self, state: &AppState, delivery: Delivery, resume: bool) -> io::Result<()> {
        let store = &state.store;
        let doc = &self.document;
        let changes = tokio::task::block_in_place(|| self.prepare(store, &delivery))?;
        if changes.is_empty() {
            let mut log = self.journal.lock().unwrap();
            if !resume {
                log.stage_delivery(&delivery)?;
            }
            return log.finish_delivery(delivery);
        }
        let mut guards = Vec::new();
        for page in changes
            .iter()
            .filter_map(Change::page)
            .collect::<std::collections::BTreeSet<_>>()
        {
            guards.push(store.page_lock(doc, page).await.lock_owned().await);
        }
        tokio::task::block_in_place(|| -> io::Result<()> {
            #[cfg(target_os = "linux")]
            let locks = store.lock_editor_page(doc)?;
            let catalogue = self.check(store, &changes)?;
            let content = store.xochitl_dir.join(format!("{doc}.content"));
            for change in &changes {
                if change.installed()? && !resume {
                    return Err(invalid());
                }
            }
            if !resume {
                self.journal.lock().unwrap().stage_delivery(&delivery)?;
            }
            // Replay a partially installed group in dependency order.
            for c in &changes {
                if c.installed()? {
                    continue;
                }
                let bytes = self
                    .journal
                    .lock()
                    .unwrap()
                    .read(&delivery.source, c.key)?
                    .ok_or_else(invalid)?;
                let verify = || {
                    #[cfg(target_os = "linux")]
                    if let Some(lock) = &locks {
                        lock.verify()?;
                    }
                    c.check_destination(store, doc)?;
                    if FileStamp::from_metadata(&content.symlink_metadata()?).as_ref()
                        != Some(&catalogue)
                        || c.installed()?
                    {
                        return Err(invalid());
                    }
                    Ok(())
                };
                if let Target::Asset(page, file) = c.target_file {
                    store.write_asset_if(doc, page, file, &bytes, true, || verify().is_ok())?;
                } else {
                    atomic_write_checked(&c.path, &bytes, true, |_| verify())?;
                }
            }
            Ok(())
        })?;
        drop(guards);
        let mut paths = Vec::new();
        for c in &changes {
            match c.target_file {
                Target::Ink(page) => store
                    .certify_page_for_refresh(doc, page, c.prior.as_deref(), &c.target)
                    .await
                    .map_err(|_| invalid())?,
                Target::Asset(page, _) => store.certify_initial_asset(doc, page, &c.path)?,
                // A prior rename may have succeeded just before a crash.
                Target::Metadata(_) if resume => sync_directory(&store.xochitl_dir)?,
                Target::Metadata(_) => (),
            }
            paths.push(
                c.path
                    .strip_prefix(&store.xochitl_dir)
                    .unwrap()
                    .to_string_lossy()
                    .into_owned(),
            );
        }
        if let Some(bus) = &state.dbus {
            if !crate::dbus::trigger_reload(bus, doc, &paths).await {
                return Err(io::Error::other("Editor reload pending"));
            }
        }
        self.check(store, &changes)?;
        for c in &changes {
            if !c.installed()? {
                return Err(invalid());
            }
        }
        self.journal.lock().unwrap().finish_delivery(delivery)
    }

    fn check(&self, store: &Store, changes: &[Change]) -> io::Result<FileStamp> {
        let mut files = inventory(&store.xochitl_dir, &self.document)?;
        let order = store.notebook_order(&self.document).ok_or_else(invalid)?;
        for c in changes {
            c.check_destination(store, &self.document)?;
            if let Some(page) = c.page() {
                if !order.iter().any(|p| p == page) || !files.contains_key(&format!("{page}/ink")) {
                    return Err(invalid());
                }
            }
        }
        Ok(files.remove("content").ok_or_else(invalid)?.1)
    }

    fn prepare<'a>(&self, store: &Store, delivery: &'a Delivery) -> io::Result<Vec<Change<'a>>> {
        let mut changes = Vec::new();
        let log = self.journal.lock().unwrap();
        for key in native_keys(
            &log,
            &delivery.source,
            delivery.keys.iter().map(String::as_str),
        )? {
            let mut previous = log.read(&delivery.parent, key)?;
            let prior = previous.as_deref().map(sha256_hex);
            if key != "metadata" {
                previous = None;
            }
            let bytes = log.read(&delivery.source, key)?.ok_or_else(invalid)?;
            let (target_file, path) = if key == "metadata" {
                let parent = metadata_parent(previous.as_deref().ok_or_else(invalid)?, &bytes)?;
                (
                    Target::Metadata(parent),
                    store
                        .xochitl_dir
                        .join(format!("{}.metadata", self.document)),
                )
            } else {
                native_file(store, &self.document, key, &bytes)?
            };
            if matches!(target_file, Target::Ink(_)) && prior.is_none() {
                return Err(invalid());
            }
            changes.push(Change {
                key,
                target_file,
                path,
                prior,
                target: sha256_hex(&bytes),
            });
        }
        changes.sort_by_key(|c| match c.target_file {
            Target::Asset(..) => 0,
            Target::Ink(_) => 1,
            Target::Metadata(_) => 2,
        });
        Ok(changes)
    }
}

#[test]
fn metadata_stamps_cannot_hide_other_changes() {
    use serde_json::json;
    let start = json!({"type":"DocumentType","parent":"","visibleName":"Notes","lastModified":"4"});
    let accepts = |changes: Value| {
        let mut next = start.clone();
        next.as_object_mut()
            .unwrap()
            .extend(changes.as_object().unwrap().clone());
        metadata_parent(start.to_string().as_bytes(), next.to_string().as_bytes()).is_ok()
    };
    assert!(accepts(json!({"lastModified":"5"})));
    assert!(accepts(json!({"version":2,"visibleName":"Renamed"})));
    assert!(!accepts(json!({"version":1,"parent":"folder"})));
    assert!(!accepts(json!({"version":2,"lastModified":"3"})));
    assert!(!accepts(json!({"version":2,"deleted":true})));
    assert!(!accepts(json!({"version":2,"other":true})));
    assert!(!accepts(json!({"version":u64::MAX})));
}
