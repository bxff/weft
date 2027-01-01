//! Install the pinned version before the new tablet starts its own branch.
use super::*;
use crate::timing::history::{Attempt, Operation, Stage};
use crate::{server::AppState, store::install_new_file};
use std::os::unix::fs::PermissionsExt;
use weft_revisions::catalogue::{complete, document_parent};

// Raised before the first native file is staged. No other Unsupported
// error (including an agreement mismatch) can stand in for this proof.
#[derive(Debug)]
pub(super) struct PendingDependency;

pub(super) enum Installation {
    CaptureExisting,
    Installed(Option<Arc<File>>),
}

impl std::fmt::Display for PendingDependency {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("A native dependency is pending")
    }
}

impl std::error::Error for PendingDependency {}

// An unavailable stock destination can wait for another scan. A broken
// or cyclic path is never safe. Staged writes still require a live parent.
pub(super) fn destination_ready(
    store: &crate::store::Store,
    doc: &str,
    parent: &str,
) -> io::Result<bool> {
    use crate::store::Ancestor;
    match store.ancestor(doc, parent) {
        Some(Ancestor::Live) => Ok(true),
        Some(Ancestor::Missing | Ancestor::Trash | Ancestor::Excluded)
            if store.stock_owns_index =>
        {
            Ok(false)
        }
        _ => Err(invalid()),
    }
}

pub(super) fn check_destination(
    store: &crate::store::Store,
    doc: &str,
    parent: &str,
) -> io::Result<()> {
    if !destination_ready(store, doc, parent)? {
        return Err(io::ErrorKind::WouldBlock.into());
    }
    Ok(())
}

pub(super) fn absent(path: &Path) -> io::Result<bool> {
    match path.symlink_metadata() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(true),
        Err(e) => Err(e),
        Ok(_) => Ok(false),
    }
}

pub(super) fn clear_partial(folder: &Path, name: &str) -> io::Result<()> {
    if !absent(&folder.join(name))? {
        regular_file(&File::open(folder)?, name.as_ref(), MAX_SOURCE_BYTES)?;
        fs::remove_file(folder.join(name))?;
    }
    Ok(())
}

pub(super) fn stage(
    log: &Journal,
    tip: &str,
    key: &str,
    folder: &Path,
    name: &str,
) -> io::Result<tempfile::NamedTempFile> {
    let mut staged = tempfile::Builder::new()
        .permissions(fs::Permissions::from_mode(0o666))
        .prefix(name)
        .rand_bytes(0)
        .tempfile_in(folder)?;
    if !log.copy_file(tip, key, staged.as_file_mut())? {
        return Err(invalid());
    }
    staged.as_file().sync_all()?;
    Ok(staged)
}

fn marker_pin(folder: &Path, marker: &str) -> io::Result<String> {
    if !folder.symlink_metadata()?.is_dir() {
        return Err(invalid());
    }
    let file = regular_file(&File::open(folder)?, marker.as_ref(), 64)?;
    String::from_utf8(crate::store::read_stable(&file, 64, None)?).map_err(|_| invalid())
}

fn owned(folder: &Path, marker: &str, pin: &str) -> io::Result<()> {
    if marker_pin(folder, marker)? != pin {
        return Err(invalid());
    }
    Ok(())
}

impl Notebook {
    // Directory keys pin membership. A fresh install starts at the latest
    // confirmed save. An interrupted install must finish that exact version.
    pub(super) fn restore_pins(
        &self,
        root: &Path,
        registered: &str,
        writer: &str,
        stock_deferred: Option<bool>,
    ) -> io::Result<Option<Pins>> {
        let log = self.journal.lock().unwrap();
        if log.install_blocked() {
            return Err(io::ErrorKind::Unsupported.into());
        }
        let h = &*log;
        let folder = root.join(&self.document);
        let marker = format!(".weft-enroll-{writer}");
        let fresh = absent(&folder.join(&marker))?;
        let tip = if fresh {
            if let Some(indexed) = &self.indexed {
                if indexed
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_some_and(|id| !h.live_range(&self.library, registered, id))
                {
                    return Err(invalid());
                }
            }
            h.head(&self.library).ok_or_else(invalid)?
        } else {
            marker_pin(&folder, &marker)?
        };
        // The directory anchor is a save commitment while the selected tip
        // can be an inventory tag. A deferred original must cover precisely
        // that one registered selection, with no unpublished suffix.
        let original = h.live_range(&self.library, &tip, registered);
        if !h.live_range(&self.library, registered, &tip) {
            return Err(invalid());
        }
        verify_member(&log, registered, &self.document, self.kind.as_deref())?;
        if h.head(writer).is_none()
            && !h.is_confirmed(&tip)
            && !(stock_deferred == Some(true) && original)
        {
            // An editor save can be ahead of the receipt for a stopped copy.
            // A Free reservation can also still be waiting for its first one.
            // Archive that input without installing or attaching the writer.
            let known = h.is_confirmed(registered)
                || stock_deferred == Some(true)
                    && h.commitment(registered)
                        .is_some_and(|anchor| h.initial() == Some(anchor));
            if fresh
                && stock_deferred.is_some()
                && known
                && absent(&root.join(self.staged_metadata(writer)))?
            {
                return Ok(None);
            }
            return Err(invalid());
        }
        let first = (fresh && !original).then(|| registered.to_owned());
        Ok(Some(Pins {
            selected: tip,
            first,
        }))
    }

    pub(super) fn staged_metadata(&self, writer: &str) -> String {
        format!(".weft-install-{writer}-{}", self.document)
    }

    pub(super) fn restore_missing(
        &self,
        local: Local<'_>,
        pin: &str,
        writer: &str,
    ) -> io::Result<Installation> {
        self.journal
            .lock()
            .unwrap()
            .with_shared_reads(|log| self.install_files(local, pin, writer, log))
    }

    fn install_files(
        &self,
        local: Local<'_>,
        pin: &str,
        writer: &str,
        log: &mut Journal,
    ) -> io::Result<Installation> {
        if log.install_blocked() {
            return Err(io::ErrorKind::Unsupported.into());
        }
        let store = &local.state.store;
        let root = &store.xochitl_dir;
        let doc = &self.document;
        let meta = root.join(format!("{doc}.metadata"));
        let folder = root.join(doc);
        let marker = format!(".weft-enroll-{writer}");
        let ready = self.staged_metadata(writer);
        let read = |key| log.read(pin, key)?.ok_or_else(invalid);
        if !log.live_contains(&self.library, pin) || read("document")? != doc.as_bytes() {
            return Err(invalid());
        }
        let metadata = read("metadata")?;
        let value: serde_json::Value = serde_json::from_slice(&metadata)?;
        let parent = document_parent(&value).ok_or_else(invalid)?;
        let content: serde_json::Value = serde_json::from_slice(&read("content")?)?;
        let mut keys = native_keys(log, pin, log.keys(pin))?;
        keys.remove("document");
        keys.remove("metadata");
        complete(&content, self.kind.as_deref(), |key| keys.contains(key))
            .map_err(io::Error::other)?;
        if !absent(&meta)? {
            if !absent(&root.join(&ready))? {
                return Err(invalid());
            }
            // Library capture validates the native parent at the matching
            // revision. A later move may target a folder still in transit.
            // Standalone enrollment only accepts this exact pin.
            if self.kind.is_none() {
                check_destination(store, doc, parent)?;
            }
            if !absent(&folder.join(&marker))? {
                owned(&folder, &marker, pin)?;
                sync_directory(root)?;
            }
            return Ok(Installation::CaptureExisting);
        }
        store.check_quiet(doc)?;
        // An unfamiliar file stays encrypted and pending. It is never a
        // native destination. A missing typed dependency, on the other
        // hand, would present the editor with a broken or blank document.
        if log.head(&self.library).as_deref() == Some(pin)
            && log.pending_keys().iter().any(|key| !opaque::opaque(key))
        {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                PendingDependency,
            ));
        }
        keys.retain(|key| !opaque::opaque(key));
        if absent(&folder.join(&marker))? {
            check_destination(store, doc, parent)?;
        } else if !store.can_apply_parent(doc, parent) {
            return Err(invalid());
        }
        let mut targets = BTreeMap::new();
        for key in keys {
            let path = match key {
                "content" | "pagedata" | "pdf" | "epub" => root.join(format!("{doc}.{key}")),
                _ => delivery::native_file(store, doc, key, &read(key)?)?.1,
            };
            targets.insert(key, path);
        }
        let published_folder = if absent(&folder)? {
            for ext in ["content", "pagedata", "pdf", "epub"] {
                if !absent(&root.join(format!("{doc}.{ext}")))? {
                    return Err(invalid());
                }
            }
            let stage = tempfile::Builder::new()
                .prefix(".weft-enroll-")
                .tempdir_in(root)?;
            install_new_file(
                &stage.path().join(&marker),
                pin.as_bytes(),
                0o666,
                || Ok(()),
            )?;
            let stamp =
                FileStamp::from_metadata(&stage.path().symlink_metadata()?).ok_or_else(invalid)?;
            local.verify_document(doc)?;
            store.publish_new(&File::open(root)?, stage.path(), &folder, &stamp)?
        } else {
            None
        };
        // Only the marker moves into place. Native files are created once,
        // directly in this enrollment's folder, with metadata still absent.
        owned(&folder, &marker, pin)?;
        sync_directory(root)?;
        // Reuse the enrollment's single staging name. An interrupted source
        // must not consume space for a second, complete copy on retry.
        let partial = format!("{marker}.part");
        local.verify_document(doc)?;
        clear_partial(&folder, &partial)?;
        for (&key, path) in &targets {
            let dir = path.parent().ok_or_else(invalid)?;
            if absent(dir)? {
                fs::create_dir(dir)?;
            }
            if !dir.symlink_metadata()?.is_dir() {
                return Err(invalid());
            }
            if absent(path)? {
                let staged = stage(log, pin, key, &folder, &partial)?;
                store.publish_staged(path, staged, true, || {
                    if !absent(&meta)? {
                        return Err(invalid());
                    }
                    owned(&folder, &marker, pin)?;
                    local.verify_document(doc)
                })?;
            }
            // Also covers a crash after the rename and before the sync.
            sync_directory(dir)?;
        }
        sync_directory(&folder)?;
        sync_directory(root)?;
        // A visible notebook is immediately editable. Make the writer
        // durable first. A crash leaves either the staged name (resume
        // this exact install) or visible metadata (capture new edits).
        if absent(&root.join(&ready))? {
            install_new_file(&root.join(&ready), &metadata, 0o666, || {
                local.verify_document(doc)
            })?;
        }
        let dir = File::open(root)?;
        dir.sync_all()?;
        targets.insert("metadata", root.join(&ready));
        let inventory = || {
            let mut files = backing_files(root, doc)?;
            add(&mut files, "metadata".into(), root.join(&ready))?;
            scan_pages(files, store, doc)
        };
        let files = inventory()?;
        if files.len() != targets.len() {
            return Err(invalid());
        }
        for (key, target) in targets {
            let (path, stamp) = files.get(key).ok_or_else(invalid)?;
            if path != &target {
                return Err(invalid());
            }
            verify_capture(log, pin, root, key, path, stamp)?;
        }
        local.attach(log, Some(pin))?;
        owned(&folder, &marker, pin)?;
        if !store.can_apply_parent(doc, parent) || files != inventory()? {
            return Err(invalid());
        }
        local.verify_document(doc)?;
        store.publish_new(
            &dir,
            &root.join(&ready),
            &meta,
            &files.get("metadata").ok_or_else(invalid)?.1,
        )?;
        // finish_restore syncs this rename after join has pinned this writer.
        Ok(Installation::Installed(published_folder))
    }

    pub(super) async fn finish_restore(
        &self,
        state: &AppState,
        writer: &str,
        pin: &str,
    ) -> io::Result<()> {
        let doc = &self.document;
        let folder = state.store.xochitl_dir.join(doc);
        let marker = format!(".weft-enroll-{writer}");
        if absent(&folder.join(&marker))? {
            return Ok(());
        }
        let mut timing = Attempt::new(Operation::Restore, Stage::Check);
        let result = self
            .complete_restore(state, pin, &folder, &marker, &mut timing)
            .await;
        timing.finish(&result);
        result
    }

    async fn complete_restore(
        &self,
        state: &AppState,
        pin: &str,
        folder: &Path,
        marker: &str,
        timing: &mut Attempt,
    ) -> io::Result<()> {
        let doc = &self.document;
        if self.journal.lock().unwrap().install_blocked() {
            return Err(io::ErrorKind::Unsupported.into());
        }
        owned(folder, marker, pin)?;
        if absent(&state.store.xochitl_dir.join(format!("{doc}.metadata")))? {
            return Err(invalid());
        }
        sync_directory(&state.store.xochitl_dir)?;
        if let Some(bus) = &state.dbus {
            state.store.check_quiet(doc)?;
            let paths = [format!("{doc}.metadata"), format!("{doc}.content")];
            timing.enter(Stage::Notify);
            if !crate::dbus::trigger_reload(bus, doc, &paths).await {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "Editor reload pending",
                ));
            }
        }
        timing.enter(Stage::Confirm);
        delivery::confirm_reload(state.dbus.is_some(), || {
            owned(folder, marker, pin)?;
            state.store.check_local_lock(doc)
        })
        .await?;
        timing.enter(Stage::Receipt);
        fs::remove_file(folder.join(marker))?;
        sync_directory(folder)?;
        if state.dbus.is_some() {
            crate::timing::reload_receipt();
        }
        Ok(())
    }
}
