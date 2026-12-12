use super::*;
use crate::{
    native_capture::{directory, hash_payload, remove_at, rename_new, MAX_ASSET_BYTES},
    server::AppState,
    store::{atomic_write_checked, install_new_file, sha256_hex, Store},
};
use weft_revisions::catalogue::{check_catalogue, metadata_parent, PageChanges};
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
    RetireAsset(&'a str, PathBuf),
    Ink(&'a str),
    Metadata(String),
    Catalogue,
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
            Target::Ink(page) | Target::Asset(page, _) | Target::RetireAsset(page, _) => Some(page),
            Target::Metadata(_) | Target::Catalogue => None,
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

    fn current(path: &Path) -> io::Result<Option<String>> {
        let parent = path.parent().ok_or_else(invalid)?;
        match parent.symlink_metadata() {
            Ok(m) if m.is_dir() => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            _ => return Err(invalid()),
        }
        let file = match regular_file(
            &File::open(parent)?,
            path.file_name().unwrap(),
            MAX_PAGE_BYTES,
        ) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        hash_payload(&file, MAX_PAGE_BYTES, true, None).map(Some)
    }

    fn check_scene(&self, store: &Store, doc: &str) -> io::Result<()> {
        if let Target::RetireAsset(page, _) = self.target_file {
            if Self::current(&store.page_path(doc, page))?.as_ref() != Some(&self.target) {
                return Err(invalid());
            }
        }
        Ok(())
    }

    // The old bytes remain in history. Stage the file beside its original
    // name so a concurrent replacement cannot be unlinked by mistake.
    fn retire(
        &self,
        store: &Store,
        doc: &str,
        page: &str,
        staged: &Path,
        resume: bool,
    ) -> io::Result<()> {
        let dir = directory(&store.xochitl_dir.canonicalize()?.join(doc).join(page))?;
        let name = self.path.file_name().unwrap();
        let temp = staged.file_name().unwrap();
        let moved = !resume || restore::absent(staged)?;
        if moved {
            self.check_scene(store, doc)?;
            rename_new(&dir, name, temp)?;
        }
        let hash = regular_file(&dir, temp, MAX_ASSET_BYTES)
            .and_then(|f| hash_payload(&f, MAX_ASSET_BYTES, false, None));
        let verified = hash.as_ref().ok() == self.prior.as_ref();
        if !verified || self.check_scene(store, doc).is_err() {
            if moved || verified {
                let _ = rename_new(&dir, temp, name);
            }
            return Err(invalid());
        }
        remove_at(&dir, temp, 0)?;
        dir.sync_all()
    }

    fn installed(&self) -> io::Result<bool> {
        let value = Self::current(&self.path)?;
        let expected = if let Target::RetireAsset(_, staged) = &self.target_file {
            if !restore::absent(staged)? {
                return if value.is_none() {
                    Ok(false)
                } else {
                    Err(invalid())
                };
            }
            None
        } else {
            Some(&self.target)
        };
        if value.as_ref() == expected {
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
        let (changes, pages) = tokio::task::block_in_place(|| self.prepare(store, &delivery))?;
        let check = || self.check(store, &changes, &delivery, &pages);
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
            .chain(pages.retired.iter().map(String::as_str))
            .collect::<std::collections::BTreeSet<_>>()
        {
            guards.push(store.page_lock(doc, page).await.lock_owned().await);
        }
        tokio::task::block_in_place(|| -> io::Result<()> {
            #[cfg(target_os = "linux")]
            let locks = store.lock_editor_page(doc)?;
            let catalogue = check()?;
            let content = store.xochitl_dir.join(format!("{doc}.content"));
            // A fresh blank notebook can have a catalogue but no page directory.
            if !pages.added.is_empty() {
                let folder = store.xochitl_dir.join(doc);
                if restore::absent(&folder)? {
                    fs::create_dir(folder)?;
                }
                sync_directory(&store.xochitl_dir)?;
            }
            for change in &changes {
                if let Target::RetireAsset(_, staged) = &change.target_file {
                    // Once the image moved, the new scene was already on
                    // disk. Even a return to the original bytes is a later edit.
                    if resume && restore::absent(&change.path)? {
                        change.check_scene(store, doc)?;
                    }
                    if !resume && !restore::absent(staged)? {
                        return Err(invalid());
                    }
                }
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
                    if resume {
                        sync_directory(c.path.parent().ok_or_else(invalid)?)?;
                    }
                    continue;
                }
                let verify = || {
                    if matches!(c.target_file, Target::Catalogue) {
                        if check()? != catalogue {
                            return Err(invalid());
                        }
                        for part in &changes {
                            part.check_scene(store, doc)?;
                            if !matches!(part.target_file, Target::Catalogue)
                                && !part.installed()?
                            {
                                return Err(invalid());
                            }
                        }
                    }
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
                if let Target::RetireAsset(page, staged) = &c.target_file {
                    verify()?;
                    c.retire(store, doc, page, staged, resume)?;
                    continue;
                }
                let bytes = self
                    .journal
                    .lock()
                    .unwrap()
                    .read(&delivery.source, c.key)?
                    .ok_or_else(invalid)?;
                if matches!(c.target_file, Target::Ink(_)) && c.prior.is_none() {
                    install_new_file(&c.path, &bytes, verify)?;
                } else if let Target::Asset(page, file) = c.target_file {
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
                Target::RetireAsset(..) | Target::Metadata(_) | Target::Catalogue => (),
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
        check()?;
        for c in &changes {
            c.check_scene(store, doc)?;
            if !c.installed()? {
                return Err(invalid());
            }
        }
        self.journal.lock().unwrap().finish_delivery(delivery)
    }

    fn check(
        &self,
        store: &Store,
        changes: &[Change],
        delivery: &Delivery,
        pages: &PageChanges,
    ) -> io::Result<FileStamp> {
        let mut files = inventory(&store.xochitl_dir, &self.document)?;
        let order = store.notebook_order(&self.document).ok_or_else(invalid)?;
        // A pen save after capture must not disappear behind a tombstone.
        // Changed files in this delivery have their own before/after checks.
        if !pages.retired.is_empty() || !pages.added.is_empty() {
            let log = self.journal.lock().unwrap();
            let changed: BTreeSet<_> = delivery.keys.iter().map(String::as_str).collect();
            let affected = |key: &&str| {
                key.split_once('/').is_some_and(|(page, name)| {
                    name != "overlay"
                        && (pages.retired.contains(page) || pages.added.contains(page))
                        && !changed.contains(key)
                })
            };
            let mut expected = log.keys(&delivery.parent);
            expected.retain(affected);
            for key in files.keys().map(String::as_str).filter(affected) {
                let (path, stamp) = &files[key];
                if !expected.remove(key)
                    || log.read(&delivery.parent, key)?.as_deref()
                        != Some(&read_stamped(path, stamp)?)
                {
                    return Err(invalid());
                }
            }
            if !expected.is_empty() {
                return Err(invalid());
            }
        }
        for c in changes {
            c.check_destination(store, &self.document)?;
            if let Some(page) = c.page() {
                if pages.added.contains(page) {
                    continue;
                }
                if !(order.iter().any(|p| p == page) || pages.retired.contains(page))
                    || !files.contains_key(&format!("{page}/ink"))
                {
                    return Err(invalid());
                }
            }
        }
        Ok(files.remove("content").ok_or_else(invalid)?.1)
    }

    fn prepare<'a>(
        &self,
        store: &Store,
        delivery: &'a Delivery,
    ) -> io::Result<(Vec<Change<'a>>, PageChanges)> {
        let mut pages = PageChanges::default();
        let mut changes = Vec::new();
        let log = self.journal.lock().unwrap();
        for key in native_keys(
            &log,
            &delivery.source,
            delivery.keys.iter().map(String::as_str),
        )? {
            let mut previous = log.read(&delivery.parent, key)?;
            let prior = previous.as_deref().map(sha256_hex);
            if !matches!(key, "metadata" | "content") {
                previous = None;
            }
            let Some(bytes) = log.read(&delivery.source, key)? else {
                let (Target::Asset(page, name), path) = native_file(
                    store,
                    &self.document,
                    key,
                    &log.read(&delivery.parent, key)?.ok_or_else(invalid)?,
                )?
                else {
                    return Err(invalid());
                };
                let scene = log
                    .read(&delivery.source, &format!("{page}/ink"))?
                    .ok_or_else(invalid)?;
                if !framed(&scene)
                    || scene
                        .windows(name.len())
                        .any(|w| w.eq_ignore_ascii_case(name.as_bytes()))
                {
                    return Err(invalid());
                }
                let staged =
                    path.with_file_name(format!(".weft-retire-{}-{name}", delivery.source));
                changes.push(Change {
                    key,
                    path,
                    prior,
                    target_file: Target::RetireAsset(page, staged),
                    target: sha256_hex(&scene),
                });
                continue;
            };
            let (target_file, path) = if key == "content" {
                pages = check_catalogue(previous.as_deref().ok_or_else(invalid)?, &bytes)
                    .ok_or_else(invalid)?;
                (
                    Target::Catalogue,
                    store.xochitl_dir.join(format!("{}.content", self.document)),
                )
            } else if key == "metadata" {
                let parent = metadata_parent(previous.as_deref().ok_or_else(invalid)?, &bytes)
                    .ok_or_else(invalid)?;
                (
                    Target::Metadata(parent),
                    store
                        .xochitl_dir
                        .join(format!("{}.metadata", self.document)),
                )
            } else {
                native_file(store, &self.document, key, &bytes)?
            };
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
            Target::RetireAsset(..) => 2,
            Target::Metadata(_) => 3,
            // Updating the catalogue invalidates the guard on all other files.
            Target::Catalogue => 4,
        });
        let added: std::collections::HashSet<_> = changes
            .iter()
            .filter_map(|c| match c.target_file {
                Target::Ink(page) if c.prior.is_none() => Some(page.to_owned()),
                _ => None,
            })
            .collect();
        if pages.added != added {
            return Err(invalid());
        }
        Ok((changes, pages))
    }
}
