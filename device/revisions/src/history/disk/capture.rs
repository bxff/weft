use super::*;
use tempfile::TempDir;

// Exercise the same boundaries with small files in the unit test.
const BATCH: usize = if cfg!(test) { 4096 } else { LIMIT / 2 };

fn packet_count(dir: &Path) -> io::Result<usize> {
    if !dir.symlink_metadata()?.is_dir() {
        return Err(io::Error::other(INVALID));
    }
    fs::read_dir(dir)?.try_fold(0, |n, entry| entry.map(|_| n + 1))
}

impl Journal {
    /// Capture a stable inventory. The iterator supplies only files to check.
    /// A missing file is never an implicit deletion.
    pub fn capture(
        &mut self,
        branch: &str,
        files: impl IntoIterator<Item = io::Result<(String, Vec<u8>)>>,
        verify: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        self.ready(branch)?;
        let start = self.ids().len();
        let base = self.history.head(branch).unwrap_or_else(|| ROOT.into());
        let result = self.stage(branch, &base, files, verify);
        if result.is_err() {
            // Staging is private to this exclusive borrow. Until the directory
            // rename there is no durable capture and no change to a branch.
            self.history.entries.truncate(start);
            self.history.parts.remove(branch);
            if start == 0 {
                self.history.live.clear();
            }
        }
        result
    }

    fn ready(&self, branch: &str) -> io::Result<()> {
        if self.uncertain
            || self.history.parts.contains_key(branch)
            || !identifier(branch, 32)
            || !matches!(self.delivery_path(branch).symlink_metadata(), Err(e) if e.kind() == io::ErrorKind::NotFound)
        {
            return Err(io::Error::other(STALE));
        }
        Ok(())
    }

    // A pending tablet writer starts with an empty replica fork. Before
    // registration both writers defer delivery. In particular, never put
    // a merged page into the stock copy before its key is confirmed.
    fn local_saves(&self, writer: &str, pin: &str) -> io::Result<Vec<(&str, &Files)>> {
        let stale = || io::Error::other(STALE);
        let tip = self.history.tip(writer).ok_or_else(stale)?;
        let mut saves = Vec::new();
        for (id, entry) in self.history.path(tip) {
            let h = &entry.header;
            if h.branch != writer {
                return Err(stale());
            }
            match h.action {
                kind if kind.replica() && entry.files.is_empty() && h.parent == pin => {
                    saves.reverse();
                    return Ok(saves);
                }
                Action::Edit if entry.files.values().all(|f| f.value.is_some()) => {
                    saves.push((id, &entry.files))
                }
                Action::Adopt if entry.files.is_empty() => (),
                _ => return Err(stale()),
            }
        }
        Err(stale())
    }

    /// Keep the actual tablet bytes when registering independently edited
    /// pages or reading positions against the same native snapshot.
    pub fn independent_file(&self, pin: &str, key: &str, bytes: &[u8]) -> io::Result<bool> {
        if matches!(key, "metadata" | "content") {
            return Ok(self.read_entry(pin, key)?.is_some_and(|before| {
                if key == "metadata" {
                    crate::catalogue::matching_listing(&before, bytes) == Some(true)
                } else {
                    crate::catalogue::same_catalogue(&before, bytes)
                }
            }));
        }
        Ok(native_ink(key)
            && crate::ink::framed(bytes)
            && self
                .read_entry(pin, key)?
                .is_some_and(|b| crate::ink::framed(&b)))
    }

    pub fn initialized_file(&self, pin: &str, key: &str, bytes: &[u8]) -> io::Result<bool> {
        if !matches!(key, "content" | "pagedata") {
            return Ok(false);
        }
        let Some(old) = self.read_entry(pin, key)? else {
            return Ok(false);
        };
        if key == "content" {
            return Ok(crate::catalogue::initialized_view(&old, bytes).is_some());
        }
        // Xochitl spells a blank PDF template as either an empty line or
        // "Blank". A different count or any named template is significant.
        let blanks = |v: &[u8]| {
            std::str::from_utf8(v)
                .ok()
                .filter(|s| s.ends_with('\n') && s.lines().all(|l| matches!(l, "" | "Blank")))
                .map(|s| s.lines().count())
        };
        Ok(blanks(&old).is_some_and(|n| Some(n) == blanks(bytes))
            && self.history.version(pin, "pdf").is_some())
    }

    /// First enrollment can extend a verified snapshot, never remove files.
    /// Accept added pages, first annotations and their bound images.
    /// A stopped stock inventory can also prove an independent page order.
    /// A missing page (NotFound) or photo on a listed sheet can be in
    /// transit. WouldBlock still requires verification of every present file.
    pub fn enrollment_additions(
        &self,
        pin: &str,
        stock_base: Option<&str>,
        added: &BTreeSet<&str>,
        read: impl Fn(&str) -> io::Result<Vec<u8>>,
    ) -> io::Result<bool> {
        // An earlier pin may match after a remote rename. A file already
        // saved or retired since that pin cannot count as a new addition.
        let tip = self
            .history
            .tip(&self.history.live)
            .ok_or_else(|| io::Error::other(STALE))?;
        if added.iter().any(|key| self.history.ever_saved(tip, key)) {
            return Ok(false);
        }
        self.check_additions(pin, stock_base, added, read)
    }

    fn check_additions(
        &self,
        pin: &str,
        stock_base: Option<&str>,
        added: &BTreeSet<&str>,
        read: impl Fn(&str) -> io::Result<Vec<u8>>,
    ) -> io::Result<bool> {
        let old = self
            .read(pin, "content")?
            .ok_or_else(|| io::Error::other(INVALID))?;
        let content = read("content")?;
        let pages = crate::catalogue::document_pages(&content).map_err(io::Error::other)?;
        let mut pending = false;
        let inserted = if old == content
            || crate::catalogue::same_catalogue(&old, &content)
            || crate::catalogue::initialized_view(&old, &content).is_some()
        {
            std::collections::HashSet::new()
        } else {
            let changes = match crate::catalogue::check_catalogue(&old, &content) {
                Some(changes) => changes,
                None if stock_base.is_some() => {
                    // A legacy page list can identify the incoming files,
                    // but cannot prove an edit. Keep the entire set private.
                    pending = true;
                    let before: BTreeSet<_> = crate::catalogue::document_pages(&old)
                        .map_err(io::Error::other)?
                        .into_iter()
                        .collect();
                    crate::catalogue::PageChanges {
                        added: pages
                            .iter()
                            .filter(|id| !before.contains(*id))
                            .cloned()
                            .collect(),
                        ..Default::default()
                    }
                }
                None => return Ok(false),
            };
            if changes
                .added
                .iter()
                .any(|p| !added.contains(format!("{p}/ink").as_str()))
            {
                if stock_base.is_none() {
                    return Ok(false);
                }
                // Stock can list a new sheet before its ink arrives. Continue
                // validating present files, but never enroll a guessed blank.
                pending = true;
            }
            // An independent order or cover needs the registered catalogue.
            // A later pin can still anchor extra sheets in their existing order.
            if let Some(base) = stock_base {
                pending |= !changes.retired.is_empty();
                if !self.matches_entry(base, "content", &old) {
                    let before =
                        crate::catalogue::document_pages(&old).map_err(io::Error::other)?;
                    let retained = pages.iter().filter(|id| !changes.added.contains(*id));
                    pending |= retained.ne(before.iter());
                    if changes.added.is_empty() {
                        // A forward template pick belongs to the latest catalogue.
                        // Never rebase older ink or a restored file along with it.
                        let h = &self.history;
                        let forward = changes.templates_only
                            && added.is_empty()
                            && h.tip(&h.live).is_some_and(|id| id == pin)
                            && h.is_confirmed(pin)
                            && h.live_range(&h.live, base, pin)
                            && !self.saw(pin, "content", &content)
                            && self.stock_template_payload(base, pin, &pages, &read)?;
                        pending |= !forward;
                    }
                }
            } else if !changes.retired.is_empty() || changes.added.is_empty() {
                return Ok(false);
            }
            changes.added
        };
        let mut extra = added.clone();
        if stock_base.is_some() && extra.remove("pagedata") {
            pending = true;
        }
        let mut missing_ink = BTreeSet::new();
        let mut missing_image = false;
        let affected: BTreeSet<_> = added.iter().map(|key| page(key)).collect();
        for page in pages.iter().filter(|p| affected.contains(p.as_str())) {
            let ink = format!("{page}/ink");
            if extra.remove(ink.as_str())
                && !inserted.contains(page)
                && !self.history.sparse(pin, &ink)
            {
                return Ok(false);
            }
            let bytes = match read(&ink) {
                Err(e)
                    if e.kind() == io::ErrorKind::NotFound
                        && e.raw_os_error().is_none()
                        && !added.contains(ink.as_str()) =>
                {
                    missing_ink.insert(page.as_str());
                    continue;
                }
                result => result?,
            };
            let Some(images) = crate::ink::images(&bytes) else {
                return Ok(false);
            };
            for name in images {
                let asset = format!("{page}/{name}");
                if !photo(&asset) {
                    return Ok(false);
                }
                if !extra.remove(asset.as_str()) && self.history.version(pin, &asset).is_none() {
                    missing_image = true;
                }
            }
        }
        if extra
            .iter()
            .any(|key| !photo(key) || !missing_ink.contains(page(key)))
        {
            return Ok(false);
        }
        if pending || missing_image || !missing_ink.is_empty() {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        Ok(true)
    }

    // A newer template does not establish which ink stock has seen. Read
    // each changed sheet once and compare with its final, confirmed bytes.
    fn stock_template_payload(
        &self,
        base: &str,
        pin: &str,
        pages: &[String],
        read: impl Fn(&str) -> io::Result<Vec<u8>>,
    ) -> io::Result<bool> {
        let h = &self.history;
        let mut changed = BTreeSet::new();
        for (id, entry) in h.path(pin).take_while(|(id, _)| *id != base) {
            if h.restored.contains_key(id) {
                return Ok(false);
            }
            for (key, file) in &entry.files {
                if file.value.is_none() {
                    return Ok(false);
                }
                if !matches!(key.as_str(), "content" | "metadata") {
                    if !native_ink(key) {
                        return Ok(false);
                    }
                    changed.insert(key.as_str());
                }
            }
        }
        for key in changed {
            if !pages.iter().any(|p| p == page(key)) {
                return Ok(false);
            }
            match read(key) {
                Ok(bytes) if self.matches_entry(pin, key, &bytes) => (),
                Ok(_) => return Ok(false),
                Err(e) if e.kind() == io::ErrorKind::NotFound && e.raw_os_error().is_none() => {
                    return Ok(false)
                }
                Err(e) => return Err(e),
            }
        }
        Ok(true)
    }

    /// Keep the page left by stock sync as an independent observation.
    /// The ordinary mirror still describes the actual files on disk.
    /// On a pending page, read may also be asked for its primary image.
    /// Only Merged permits installation and sidecar removal.
    #[cfg(feature = "relay")]
    pub fn capture_siblings<'a>(
        &mut self,
        stock: &str,
        keys: impl Iterator<Item = &'a str> + Clone,
        present: impl Fn(&str) -> bool,
        read: impl Fn(&str) -> io::Result<Vec<u8>>,
        verify: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<SiblingCapture> {
        use SiblingCapture::*;
        let stale = || io::Error::other(STALE);
        let writer = crate::relay::Relay::sibling_writer(stock);
        let h = &self.history;
        let live = h.head(&h.live).ok_or_else(stale)?;
        let primary = h.head(stock).ok_or_else(stale)?;
        let previous = h.head(&writer);
        if !h.accepts_writer(stock, true) || !h.accepts_writer(&writer, true) {
            return Err(stale());
        }
        let last = previous.as_deref().unwrap_or(&live);
        let settled =
            h.is_confirmed(&primary) && !h.needs_merge(&primary).map_err(io::Error::other)?;
        let confirmed = h.is_confirmed(&live);
        let pending = previous.is_some() && h.needs_merge(last).map_err(io::Error::other)?;
        let content = |id| self.read(id, "content")?.ok_or_else(stale);
        let current = content(&primary)?;
        let pages = crate::catalogue::document_pages(&current).map_err(io::Error::other)?;
        let published = content(&live)?;
        if !h.same_sources(&primary, &live) {
            return Err(stale());
        }
        // Separate known sheets from first ink on a new sheet. The latter
        // needs proof from the competing catalogue, never a prior use of its ID.
        let mut added = BTreeSet::new();
        let mut ink = Vec::new();
        for key in keys.clone() {
            if matches!(key, "metadata" | "content") {
                continue;
            }
            if !native_ink(key) {
                return Err(stale());
            }
            let id = page(key);
            if pages.iter().any(|p| p == id) {
                ink.push(id);
            } else if h.ever_saved(&primary, key) || h.ever_saved(&live, key) {
                return Err(stale());
            } else {
                added.insert(id);
            }
        }
        if !added.is_empty() && !keys.clone().any(|k| k == "content") {
            return Err(stale());
        }
        // Stock can still have a valid sheet that live has since retired.
        // It is safe to keep its bytes privately, never to resurrect it.
        let shares_pages = |other: &[u8]| match crate::catalogue::same_background(
            &current,
            other,
            ink.iter().copied(),
        ) {
            Ok(()) => Ok(true),
            Err(RETIRED) => Ok(false),
            Err(e) => Err(io::Error::other(e)),
        };
        let detached = !shares_pages(&published)? || !added.is_empty();
        // A restart can leave just a subset of the already merged pages.
        // Compare before adopting, or replay would upload them again.
        let mut inputs = Vec::new();
        let mut saved = true;
        let mut conflict = detached;
        for key in keys {
            let bytes = read(key)?;
            if native_ink(key) && detached {
                if !crate::ink::framed(&bytes) {
                    return Err(stale());
                }
                continue;
            }
            if key == "content" && (!shares_pages(&bytes)? || detached) {
                let change =
                    crate::catalogue::check_catalogue(&current, &bytes).ok_or_else(stale)?;
                if !added.iter().all(|id| change.added.contains(*id)) {
                    return Err(stale());
                }
                conflict = true;
                continue;
            }
            // Until publication only previously captured inputs are durable.
            if !confirmed {
                conflict |= !self.verify_entry(last, key, &bytes)?;
            }
            // A move or reorder can land after we accepted the sidecar.
            // Check the original publication before retrying a saved edit.
            if matches!(key, "metadata" | "content") {
                let value = hash(Some(&bytes));
                let saved_edits = h
                    .path(last)
                    .take_while(|(_, e)| e.header.branch == writer)
                    .filter(|(_, e)| e.header.action == Action::Edit);
                let original = h
                    .path(&live)
                    .chain(saved_edits)
                    .find(|(_, e)| e.files.get(key).is_some_and(|f| f.value == value));
                if let Some((id, _)) = original {
                    let (_, anchor) = h.origin(id).map_err(io::Error::other)?;
                    if h.is_confirmed(id)
                        && self.independent_file(anchor, key, &bytes)?
                        && self.verify_entry(id, key, &bytes)?
                    {
                        continue;
                    }
                }
            }
            let first_ink = h.sparse(&live, key) && crate::ink::framed(&bytes);
            if native_ink(key) && !present(key) && !first_ink {
                // A sidecar may arrive before its primary. Check the other
                // sidecars too before allowing another stock pass.
                if !crate::ink::framed(&bytes) || self.read(&live, key)?.is_none() {
                    return Err(stale());
                }
                conflict = true;
            } else if key == "metadata" {
                let prior = self.read(&live, key)?.ok_or_else(stale)?;
                conflict |=
                    !crate::catalogue::matching_listing(&prior, &bytes).ok_or_else(stale)?;
            } else if !first_ink && !self.independent_file(&live, key, &bytes)? {
                if key != "content" {
                    return Err(stale());
                }
                // Merge a plain reorder. A different page set needs the
                // other files, so keep all the validated sidecars together.
                let change =
                    crate::catalogue::check_catalogue(&published, &bytes).ok_or_else(stale)?;
                conflict |=
                    current != published || !change.added.is_empty() || !change.retired.is_empty();
            }
            saved &= self.verify_entry(last, key, &bytes)?;
            // If another page is new, adoption replaces this page's base too.
            inputs.push(key);
        }
        if conflict {
            return Ok(Pending);
        }
        if !confirmed {
            verify()?;
            return Ok(Captured);
        }
        if pending {
            // Stock can change a sidecar again while fetching a photo.
            // Complete the durable version before recording its successor.
            let mut missing = BTreeMap::new();
            let (base, _) = h.origin(last).map_err(io::Error::other)?;
            for key in h
                .latest_since(last, base)
                .into_keys()
                .filter(|k| native_ink(k))
            {
                let bytes = self.read(last, key)?.ok_or_else(stale)?;
                for name in crate::ink::images(&bytes).ok_or_else(stale)? {
                    if !crate::catalogue::valid_asset_filename(&name) {
                        return Err(stale());
                    }
                    let key = format!("{}/{name}", page(key));
                    if h.version(last, &key).is_none() {
                        let seen = h.version(&primary, &key);
                        // The image may already be on the primary writer
                        // while the relay is offline. Its binding must wait.
                        if seen != h.version(&live, &key) {
                            return Ok(Pending);
                        }
                        missing.insert(key, seen);
                    }
                }
            }
            if !missing.is_empty() {
                if missing.values().any(Option::is_none) {
                    verify()?;
                } else {
                    let images = missing.into_iter().map(|(key, version)| {
                        let bytes = read(&key)?;
                        if hash(Some(&bytes)) != version {
                            return Err(stale());
                        }
                        Ok((key, bytes))
                    });
                    self.capture(&writer, images, verify)?;
                }
                return Ok(if saved { Captured } else { Pending });
            }
        }
        if saved {
            verify()?;
            return Ok(if !pending && settled && h.is_confirmed(last) {
                Merged(live)
            } else {
                Captured
            });
        }
        // A second observation extends the same local writer. Adoption
        // would reset its base before the previous edit reached the relay.
        if !pending {
            self.fork_mirror(&writer, Some(&live))?;
            if let Some(d) = self.delivery(&writer, false)? {
                self.append(&Vault::id(&d.sealed), &d.sealed)?;
            }
        }
        let inputs = inputs
            .into_iter()
            .map(|key| Ok((key.to_owned(), read(key)?)));
        self.capture(&writer, inputs, verify)?;
        Ok(Captured)
    }

    /// Two offline tablets can register the same book under different
    /// keys. Preserve the first independent ink and replay later saves.
    /// Check an interrupted import save by save before resuming it.
    pub fn enroll_from(
        &mut self,
        writer: &str,
        pin: &str,
        listed: &str,
        prior: &Self,
        old: &str,
    ) -> io::Result<()> {
        self.ready(writer)?;
        prior.ready(old)?;
        let stale = || io::Error::other(STALE);
        let h = &prior.history;
        // An observed writer can have an explicit merge even without a
        // peer. Locate its real starting point instead of guessing from the
        // files in the newest merge.
        let (first, initial) = h
            .path(h.tip(&h.live).ok_or_else(stale)?)
            .find(|(_, e)| e.header.action != Action::Merge || !h.on_branch(old, &e.header.source))
            .ok_or_else(stale)?;
        if h.heads.len() != 2
            || !h.parts.is_empty()
            || initial.parent.is_some()
            || initial.header.action != Action::Edit
            || !self.history.live_contains(&self.history.live, pin)
        {
            return Err(stale());
        }
        // The first registration may already include later edits. Match
        // the entire initial capture as on reinstall. Resume an interrupted
        // transfer from its original fork even if the directory advanced.
        let history = &self.history;
        let selected = if let Some(tip) = history.tip(writer) {
            history
                .path(tip)
                .find(|(_, e)| e.header.branch != writer)
                .map(|(id, _)| id)
                .filter(|id| {
                    history.live_range(&history.live, pin, id)
                        && history.live_range(&history.live, id, listed)
                })
                .ok_or_else(stale)?
        } else if pin != listed {
            let wanted = initial
                .files
                .iter()
                .filter_map(|(key, file)| Some((key.clone(), Self::native_value(key, file)?)))
                .collect();
            self.match_enrollment(pin, listed, &wanted)?.unwrap_or(pin)
        } else {
            pin
        }
        .to_owned();
        let pin = selected.as_str();
        let mut source = prior.local_saves(old, first)?;
        let read = |id, key: &str| prior.read_entry(id, key)?.ok_or_else(stale);
        // Compare physical keys as well as logical names. A large PDF can
        // begin with exactly the bytes of a smaller one.
        let mut target = self.history.latest_since(pin, ROOT);
        target.retain(|key, file| Self::native_value(key, file).is_some());
        if !["document", "metadata", "content"]
            .iter()
            .all(|k| target.contains_key(k))
        {
            return Err(stale());
        }
        // A first annotation can predate either tablet's registration.
        // Use the same catalogue and asset checks as native enrollment,
        // without claiming the tablet installed any missing pinned file.
        let mut added: BTreeSet<_> = initial
            .files
            .keys()
            .map(String::as_str)
            .filter(|key| !target.contains_key(key))
            .collect();
        if !added.is_empty() {
            // Once a save exists its receipt may be in the published
            // history. Match the transferred prefix below before appending.
            let original = |key: &str| read(first, key);
            let valid = match history.tip(writer) {
                Some(id) if history.entries[id].header.action == Action::Edit => {
                    self.check_additions(pin, None, &added, original)?
                }
                _ => self.enrollment_additions(pin, None, &added, original)?,
            };
            if !valid {
                return Err(stale());
            }
            added.insert("content");
        }
        let valid_addition = |key: &str, bytes: &[u8]| match key.split_once('/') {
            Some((_, "ink")) => crate::ink::framed(bytes),
            Some((_, name)) => crate::catalogue::valid_image(name, bytes),
            None => key == "content",
        };
        let mut independent = Files::new();
        for (key, file) in &initial.files {
            let bytes = read(first, key)?;
            if self.verify_entry(pin, key, &bytes)? {
                continue;
            }
            let accepted = if added.contains(key.as_str()) {
                valid_addition(key, &bytes)
            } else {
                self.independent_file(pin, key, &bytes)?
            };
            if !accepted {
                return Err(stale());
            }
            independent.insert(key.clone(), file.clone());
        }
        // Stock can finish downloading a sparse page after our first scan.
        // Strip only exact receipts. Replay edits to other sheets in order.
        let mut concurrent = Vec::new();
        let mut missing: BTreeSet<_> = target
            .into_keys()
            .filter(|key| !initial.files.contains_key(*key))
            .collect();
        if !missing.is_empty() {
            // A local annotation on a different sheet survives the download.
            // Never assemble one sheet from two incomplete versions.
            let filling: BTreeSet<_> = missing.iter().map(|key| page(key)).collect();
            if independent.keys().any(|key| filling.contains(page(key)))
                // This is a replay from the first capture. A later local
                // merge can already include the exact files checked below.
                || !prior.check_additions(first, None, &missing, |key| {
                    self.read_entry(pin, key)?.ok_or_else(stale)
                })?
            {
                return Err(stale());
            }
            let pages = crate::catalogue::document_pages(&read(first, "content")?)
                .map_err(io::Error::other)?
                .into_iter()
                .collect::<BTreeSet<_>>();
            let mut through = 0;
            while !missing.is_empty() {
                let &(id, files) = source.get(through).ok_or_else(stale)?;
                let mut changes = Files::new();
                for (key, file) in files {
                    let bytes = read(id, key)?;
                    if missing.remove(key.as_str()) {
                        if !valid_addition(key, &bytes) || !self.verify_entry(pin, key, &bytes)? {
                            return Err(stale());
                        }
                    } else if match key.as_str() {
                        "metadata" | "content" => prior.independent_file(first, key, &bytes)?,
                        _ => {
                            pages.contains(page(key))
                                && !filling.contains(page(key))
                                && valid_addition(key, &bytes)
                        }
                    } {
                        changes.insert(key.clone(), file.clone());
                    } else {
                        return Err(stale());
                    }
                }
                if !changes.is_empty() {
                    concurrent.push((id, changes));
                }
                through += 1;
            }
            source.splice(
                ..through,
                concurrent.iter().map(|(id, changes)| (*id, changes)),
            );
        }
        let mut kind = h.heads[old].kind;
        if !independent.is_empty() {
            if kind == Action::Replica {
                kind = Action::Import;
            }
            source.insert(0, (first, &independent));
        }
        self.fork(writer, Some(pin), kind)?;
        let saved = self.local_saves(writer, pin)?;
        // A full initial page can become a delta against the registered
        // copy. Compare the resulting files, independent of their storage.
        if saved.len() > source.len()
            || saved.iter().zip(&source).any(|((_, a), (_, b))| {
                a.len() != b.len()
                    || a.iter()
                        .any(|(k, f)| b.get(k).is_none_or(|g| f.value != g.value))
            })
        {
            return Err(stale());
        }
        for (id, files) in source.into_iter().skip(saved.len()) {
            let inputs = files.keys().map(|key| Ok((key.clone(), read(id, key)?)));
            self.capture(writer, inputs, || Ok(()))?;
        }
        Ok(())
    }

    /// Each chunk belongs to the same installed PDF or EPUB. Only a verified
    /// delivery can change the paper under a tablet's annotations.
    pub fn pinned_source(&self, pin: &str, key: &str) -> bool {
        let source = source::logical(key);
        matches!(source, "pdf" | "epub")
            && self
                .history
                .version(pin, source)
                .is_some_and(|f| f.len != 0)
    }

    fn stage(
        &mut self,
        branch: &str,
        base: &str,
        files: impl IntoIterator<Item = io::Result<(String, Vec<u8>)>>,
        verify: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        let invalid = || io::Error::other(INVALID);
        let start = self.ids().len();
        let mut directory: Option<TempDir> = None;
        let mut changes = Changes::new();
        let mut size = 0;
        let mut seen = BTreeSet::new();
        let mut inputs = files.into_iter();
        let mut projection = None;
        loop {
            let derived = projection.is_some();
            let Some(file) = projection.take().or_else(|| inputs.next()) else {
                break;
            };
            let (key, bytes) = file?;
            if !seen.insert(key.clone()) || bytes.len() > LIMIT {
                return Err(invalid());
            }
            let old = self.history.version(base, &key);
            if !derived
                && (old.is_none() && source::unused(&key, &bytes) || hash(Some(&bytes)) == old)
            {
                continue;
            }
            if self.pinned_source(base, &key)
                && self
                    .history
                    .heads
                    .get(branch)
                    .is_some_and(|b| b.kind.fork() && b.name.is_none())
            {
                // A stale source must not mask a later file or read error.
                inputs.try_for_each(|file| file.map(drop))?;
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "Tablet source differs from the installed original",
                ));
            }
            let before = if old.is_some() {
                self.read_entry(base, &key)?
            } else {
                None
            };
            // Each offline save must be restorable on its own. A tablet
            // edits the ink but cannot update a browser object's metadata.
            if native_ink(&key) && self.history.is_replica(branch) {
                let overlay = format!("{}/overlay", page(&key));
                if let (Some(ink), Some(old)) = (&before, self.read_entry(base, &overlay)?) {
                    // Keep even an unfamiliar scene on the input branch.
                    // Only a verified projection may be restored or published.
                    projection = overlay::reconcile_overlay(ink, &bytes, &old)
                        .map(|updated| Ok((overlay, updated)));
                }
            }
            // A maximum-size file still needs room for its encrypted header.
            // Split only a large replacement, never a small delta on a large file.
            let mut prior = before.as_deref();
            let (prefix, suffix, middle) = retained(prior.unwrap_or_default(), &bytes);
            // Three postcard u32 fields cost at most 15 bytes.
            let reused = middle.map_or(0, |run| run.len as usize - 15);
            let inserted = bytes.len() - prefix - suffix - reused;
            let split = (inserted > BATCH).then(|| &bytes[..BATCH]);
            for after in split.into_iter().chain([bytes.as_slice()]) {
                let cost = key.len() + 128 + inserted.min(BATCH);
                if size > 0 && size + cost > BATCH {
                    if directory.is_none() {
                        directory = Some(
                            tempfile::Builder::new()
                                .prefix(".pending-capture-")
                                .tempdir_in(&self.root)?,
                        );
                    }
                    self.write_part(
                        directory.as_ref().unwrap(),
                        branch,
                        base,
                        std::mem::take(&mut changes),
                    )?;
                    size = 0;
                }
                size += cost;
                changes
                    .patch(key.clone(), prior, Some(after), derived)
                    .map_err(io::Error::other)?;
                prior = Some(after);
            }
        }
        if changes.is_empty() {
            return verify();
        }
        if let Some(dir) = &directory {
            self.write_part(dir, branch, base, std::mem::take(&mut changes))?;
        }
        let (sealed, header, files) = self
            .history
            .encode_capture(branch, base, changes, Action::Edit)
            .map_err(io::Error::other)?;
        let id = Vault::id(&sealed);
        let end = self.ids().len();
        if let Some(dir) = directory {
            self.stage_packet(&dir, &sealed)?;
            File::open(dir.path())?.sync_all()?;
            verify()?;
            self.check_root()?;
            if packet_count(dir.path())? != end - start + 1 {
                return Err(invalid());
            }
            let target = self.path(start, &format!("@{id}"));
            for slot in start..=end {
                let expected = if slot == end { &id } else { &self.ids()[slot] };
                if Vault::id(&read_packet(&dir.path().join(slot.to_string()))?) != *expected {
                    return Err(invalid());
                }
            }
            self.uncertain = true;
            fs::rename(dir.path(), &target)?;
            self.lock.sync_all()?;
            self.check_root()?;
            for slot in start..=end {
                self.batches.insert(slot, target.join(slot.to_string()));
            }
            self.uncertain = false;
        } else {
            verify()?;
            self.persist(&self.path(end, &id), &sealed)?;
        }
        self.history.install(&id, header, files);
        Ok(())
    }

    fn write_part(
        &mut self,
        dir: &TempDir,
        branch: &str,
        base: &str,
        changes: Changes,
    ) -> io::Result<()> {
        let (sealed, header, files) = self
            .history
            .encode_capture(branch, base, changes, Action::Part)
            .map_err(io::Error::other)?;
        self.stage_packet(dir, &sealed)?;
        self.history.install(&Vault::id(&sealed), header, files);
        Ok(())
    }

    fn stage_packet(&self, dir: &TempDir, bytes: &[u8]) -> io::Result<()> {
        let mut file = File::create_new(dir.path().join(self.ids().len().to_string()))?;
        file.write_all(bytes)?;
        file.sync_all()
    }

    // The directory appears in a single rename. Its name pins the last
    // packet, whose authenticated parent chain covers the entire edit.
    pub(super) fn load_capture(&mut self, dir: &Path, last: &str) -> io::Result<()> {
        let mut prior = String::new();
        let count = packet_count(dir)?;
        for i in 0..count {
            let slot = self.ids().len();
            let path = dir.join(slot.to_string());
            let bytes = read_packet(&path)?;
            let id = Vault::id(&bytes);
            self.accept(&id, &bytes, false, None)?;
            let entry = &self.history.entries[&id];
            if self.ids().len() != slot + 1
                || i > 0 && entry.header.parent != prior
                || (i + 1 < count) != (entry.header.action == Action::Part)
            {
                return Err(io::Error::other(INVALID));
            }
            self.batches.insert(slot, path);
            prior = id;
        }
        if count < 2 || prior != last {
            return Err(io::Error::other(INVALID));
        }
        Ok(())
    }
}

#[test]
fn enrollment_requires_listed_additions_and_bound_assets() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let branch = "01".repeat(16);
    let a = "11111111-0000-1111-0000-111111111111";
    let b = "22222222-0000-2222-0000-222222222222";
    let old = serde_json::to_vec(&serde_json::json!({
        "fileType": "notebook", "formatVersion": 2,
        "cPages": {"uuids": [], "pages": [{"id": a, "idx": {"value":"aa", "timestamp":"0:1"}}]}
    }))?;
    log.capture(
        &branch,
        [
            Ok(("content".into(), old.clone())),
            Ok((format!("{a}/ink"), crate::ink::empty_page(a).unwrap())),
        ],
        || Ok(()),
    )?;
    let tip = log.history.head(&branch).unwrap();
    let new =
        crate::catalogue::revise_pages(&old, vec![a.into(), b.into()], a, Some(b.into()), None)
            .unwrap();
    let check = |log: &Journal, content: &[u8], added| {
        log.enrollment_additions(&tip, None, &added, |key| match key {
            "content" => Ok(content.to_vec()),
            _ => Ok(crate::ink::empty_page(b).unwrap()),
        })
    };
    let ink = format!("{b}/ink");
    let photo = format!("{b}/{a}.png");
    let stock = |added| {
        log.enrollment_additions(&tip, Some(&tip), &added, |key| match key {
            "content" => Ok(new.clone()),
            k if k == ink => Ok(crate::ink::empty_page(b).unwrap()),
            _ => Err(io::ErrorKind::NotFound.into()),
        })
    };
    assert!(!check(&log, &new, BTreeSet::new())?);
    assert_eq!(
        stock(BTreeSet::new()).unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );
    assert!(!stock(BTreeSet::from(["unknown"]))?);
    assert!(stock(BTreeSet::from([ink.as_str()]))?);
    assert!(check(&log, &new, BTreeSet::from([ink.as_str()]))?);
    assert!(!check(&log, &old, BTreeSet::from([ink.as_str()]))?);
    assert!(!check(
        &log,
        &new,
        BTreeSet::from([ink.as_str(), photo.as_str()])
    )?);
    log.capture(
        &branch,
        [
            Ok(("content".into(), new.clone())),
            Ok((ink.clone(), crate::ink::empty_page(b).unwrap())),
        ],
        || Ok(()),
    )?;
    assert!(!check(&log, &new, BTreeSet::from([ink.as_str()]))?);

    // After reinstall the tablet still has the middle layout. A full
    // match wins even if a later revision has the same page list.
    let middle = log.history.head(&branch).unwrap();
    log.capture(&branch, [Ok((ink.clone(), vec![1]))], || Ok(()))?;
    let last = log.history.head(&branch).unwrap();
    log.history.confirm(&last);
    let point = |bytes| {
        let files = [
            Ok(("content".into(), new.clone())),
            Ok((format!("{a}/ink"), crate::ink::empty_page(a).unwrap())),
            Ok((ink.clone(), bytes)),
        ];
        log.enrollment_point(&tip, &last, files.into_iter())
    };
    assert_eq!(
        point(crate::ink::empty_page(b).unwrap())?,
        Some(middle.as_str())
    );
    assert_eq!(point(vec![2])?, Some(last.as_str()));
    let mut later = serde_json::from_slice::<serde_json::Value>(&new)?;
    later["sizeInBytes"] = "200".into();
    let c = "33333333-0000-3333-0000-333333333333";
    let third = crate::catalogue::revise_pages(
        &new,
        vec![a.into(), b.into(), c.into()],
        a,
        Some(c.into()),
        None,
    )
    .unwrap();
    let check_order = |base, bytes: &[u8], added| {
        log.enrollment_additions(&middle, Some(base), &added, |key| match key {
            "content" => Ok(bytes.to_vec()),
            _ => Ok(crate::ink::empty_page(c).unwrap()),
        })
    };
    let order =
        crate::catalogue::revise_pages(&new, vec![b.into(), a.into()], a, None, None).unwrap();
    assert!(check_order(&middle, &order, BTreeSet::new())?);
    assert_eq!(
        check_order(&tip, &order, BTreeSet::new())
            .unwrap_err()
            .kind(),
        io::ErrorKind::WouldBlock
    );
    let extra = format!("{c}/ink");
    let added = BTreeSet::from([extra.as_str()]);
    assert!(check_order(&tip, &third, added.clone())?);
    let moved = crate::catalogue::revise_pages(
        &new,
        vec![b.into(), a.into(), c.into()],
        a,
        Some(c.into()),
        None,
    )
    .unwrap();
    assert_eq!(
        check_order(&tip, &moved, added).unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );
    log.capture(
        &branch,
        [
            Ok(("content".into(), third)),
            Ok((format!("{c}/ink"), crate::ink::empty_page(c).unwrap())),
        ],
        || Ok(()),
    )?;
    let end = log.history.head(&branch).unwrap();
    log.history.confirm(&end);
    let files = [
        Ok(("content".into(), serde_json::to_vec(&later)?)),
        Ok((format!("{a}/ink"), vec![3])),
        Ok((ink, vec![1])),
    ];
    assert_eq!(
        log.enrollment_point(&tip, &end, files.into_iter())?,
        Some(last.as_str())
    );
    Ok(())
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn stock_template_advances_the_confirmed_catalogue_without_replaying_old_files() -> io::Result<()> {
    use crate::catalogue::{create, set_template, PageEntry};
    let dir = tempfile::tempdir()?;
    let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let [live, stock, reader] = ["01", "02", "03"].map(|s| s.repeat(16));
    let page = "11111111-0000-1111-0000-111111111111";
    let pages = [PageEntry {
        id: page.into(),
        template: Some("Blank".into()),
        file_index: None,
        native_index: None,
        last_modified: None,
    }];
    let blank = serde_json::to_vec(&create("Book", "", 1, 2, &pages, None).unwrap().1)?;
    let grid = set_template(&blank, page, "Grid", page).unwrap();
    let lines = set_template(&grid, page, "Lines", page).unwrap();
    let first = save(&mut log, &live, ROOT, Action::Edit, ("content", &blank));
    let latest = save(&mut log, &live, &first, Action::Edit, ("content", &grid));
    let enroll = |log: &Journal, pin: &str, bytes: &[u8]| {
        log.enrollment_additions(pin, Some(&first), &BTreeSet::new(), |key| {
            assert_eq!(key, "content");
            Ok(bytes.to_vec())
        })
    };
    let pending = |result: io::Result<bool>| {
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::WouldBlock)
    };
    pending(enroll(&log, &latest, &lines));
    log.history.confirm(&latest);
    assert!(enroll(&log, &latest, &lines)?);
    log.fork_writer(&reader, Some(&latest))?;
    log.fork_mirror(&stock, Some(&latest))?;
    log.capture(&stock, [Ok(("content".into(), lines.clone()))], || Ok(()))?;
    let source = log.history.head(&stock).unwrap();
    log.history.confirm(&source);
    let (parent, packet) = log.prepare_merge(&source)?.unwrap();
    let merged = Vault::id(&packet);
    log.receive(&merged, &packet, &live, &parent)?;
    assert_eq!(log.read(&merged, "content")?.unwrap(), lines);
    let delivery = log.delivery(&reader, false)?.unwrap();
    assert!(log.installation_pages(&delivery, &grid, &lines).is_some());
    let again = set_template(&lines, page, "Grid", page).unwrap();
    assert!(enroll(&log, &merged, &again)?);
    pending(enroll(&log, &latest, &again));

    // A later comparison can encounter the same apparent forward edit
    // after an older catalogue was put back. Preserve the old exact match.
    let back = save(&mut log, &live, &merged, Action::Edit, ("content", &grid));
    log.history.confirm(&back);
    let old = [Ok(("content".into(), lines.clone()))];
    assert_eq!(
        log.enrollment_point(&first, &back, old.into_iter())?,
        Some(merged.as_str())
    );
    pending(enroll(&log, &back, &lines));
    assert!(enroll(&log, &merged, &lines)?);
    let ink = format!("{page}/ink");
    let empty = crate::ink::empty_page(page).unwrap();
    let old_ink = save(&mut log, &live, &back, Action::Edit, (&ink, &empty));
    let updated = include_bytes!("../../../../../fixtures/ferrari-bridge-real-page.rm");
    let last = save(&mut log, &live, &old_ink, Action::Edit, (&ink, updated));
    log.history.confirm(&last);
    let check = |bytes: Option<&[u8]>| {
        let read_ink = std::cell::Cell::new(false);
        log.enrollment_additions(&last, Some(&first), &BTreeSet::new(), |key| {
            if key == "content" {
                return Ok(again.clone());
            }
            assert_eq!(key, ink);
            assert!(!read_ink.replace(true));
            bytes
                .map(<[u8]>::to_vec)
                .ok_or(io::ErrorKind::NotFound.into())
        })
    };
    pending(check(None));
    pending(check(Some(&empty)));
    assert!(check(Some(updated))?);
    Ok(())
}

#[test]
fn unproven_stock_pages_stay_private_even_after_the_last_file_arrives() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let [a, b, c] = [1, 2, 3].map(|i| format!("{i:08}-1111-4111-8111-111111111111"));
    let legacy = |pages: &[&str]| {
        serde_json::json!({"fileType":"notebook","pages":pages})
            .to_string()
            .into_bytes()
    };
    let branch = "01".repeat(16);
    log.capture(
        &branch,
        [
            Ok(("content".into(), legacy(&[&a]))),
            Ok((format!("{a}/ink"), crate::ink::empty_page(&a).unwrap())),
        ],
        || Ok(()),
    )?;
    let pin = log.history.head(&branch).unwrap();
    let check = |added, valid| {
        log.enrollment_additions(&pin, Some(&pin), &added, |k| match k {
            "content" => Ok(legacy(&[&a, &b, &c])),
            _ if valid => Ok(crate::ink::empty_page(page(k)).unwrap()),
            _ => Ok(b"reMarkable .lines file, version=6".to_vec()),
        })
    };
    let (first, last) = (format!("{b}/ink"), format!("{c}/ink"));
    for added in [
        BTreeSet::from([first.as_str()]),
        BTreeSet::from([first.as_str(), last.as_str()]),
    ] {
        assert_eq!(
            check(added.clone(), true).unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        assert!(!check(added, false)?);
    }
    Ok(())
}

#[test]
fn a_stock_cover_change_can_include_first_ink() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let branch = "01".repeat(16);
    let [a, b] = [1, 2].map(|i| format!("{i:08}-1111-4111-8111-111111111111"));
    let mut content = serde_json::json!({"fileType":"pdf","pages":[a,b],"coverPageNumber":0});
    log.capture(
        &branch,
        [
            Ok(("content".into(), serde_json::to_vec(&content)?)),
            Ok(("pdf".into(), b"%PDF".to_vec())),
            Ok(("pagedata".into(), b"\n\n".to_vec())),
        ],
        || Ok(()),
    )?;
    let tip = log.history.head(&branch).unwrap();
    assert!(log.initialized_file(&tip, "pagedata", b"Blank\nBlank\n")?);
    assert!(!log.initialized_file(&tip, "pagedata", b"Blank\n")?);
    assert!(!log.initialized_file(&tip, "pagedata", b"Blank\nGrid\n")?);
    let key = format!("{a}/ink");
    content["coverPageNumber"] = 1.into();
    for added in [BTreeSet::new(), BTreeSet::from([key.as_str()])] {
        assert!(
            log.enrollment_additions(&tip, Some(&tip), &added, |k| match k {
                "content" => Ok(serde_json::to_vec(&content)?),
                _ => Ok(crate::ink::empty_page(&a).unwrap()),
            })?
        );
    }
    Ok(())
}

#[test]
fn only_a_complete_capture_advances_the_notebook() {
    let dir = tempfile::tempdir().unwrap();
    let fresh = |path: &Path| Journal::open(path, Vault::new(&[1; 16], &[2; 32]).unwrap());
    let live = "01".repeat(16);
    let writer = "02".repeat(16);
    let mut log = fresh(dir.path()).unwrap();
    let files = || {
        [
            Ok(("document".into(), vec![1])),
            Ok(("p/ink".into(), vec![9; 2 * BATCH])),
        ]
    };
    // Changing a staged file invalidates the whole save, including its in-memory index.
    for name in ["0", "extra"] {
        let corrupt = || {
            let temp = fs::read_dir(dir.path())?.next().unwrap()?.path();
            fs::write(temp.join(name), b"damaged")
        };
        assert!(log.capture(&live, files(), corrupt).is_err());
        assert_eq!(log.ids().len(), 0);
    }
    log.capture(&live, files(), || Ok(())).unwrap();
    let tip = log.history.head(&live).unwrap();
    drop(log);
    let log = fresh(dir.path()).unwrap();
    let peer_dir = tempfile::tempdir().unwrap();
    for id in log.ids() {
        let mut peer = fresh(peer_dir.path()).unwrap();
        let bytes = log.packet(id).unwrap();
        peer.append(id, &bytes).unwrap();
        if id != &tip {
            assert!(peer.history.head(&live).is_none() && peer.keys(id).is_empty());
            assert!(peer.read(id, "p/ink").is_err());
            assert!(peer.fork_writer(&writer, None).is_err());
            assert!(peer
                .history
                .prepare(
                    live.clone(),
                    id.clone(),
                    Action::Edit,
                    id.clone(),
                    Changes::new()
                )
                .is_err());
        }
    }
    let peer = fresh(peer_dir.path()).unwrap();
    assert_eq!(
        peer.history.revisions_since(&tip, None).unwrap(),
        std::slice::from_ref(&tip)
    );
    assert_eq!(
        peer.history.page_versions(&tip, "p").unwrap(),
        std::slice::from_ref(&tip)
    );
    assert_eq!(peer.read(&tip, "p/ink").unwrap(), Some(vec![9; 2 * BATCH]));
    fs::remove_file(&log.batches[&0]).unwrap();
    drop(log);
    assert!(fresh(dir.path()).is_err());
}

#[test]
fn registration_keeps_a_first_annotation_already_in_the_initial_capture() -> io::Result<()> {
    let doc = "11111111-0000-1111-0000-111111111111";
    let page = "22222222-0000-2222-0000-222222222222";
    let sheet = format!("{page}/ink");
    let ink = crate::ink::empty_page(page).unwrap();
    let second = "33333333-0000-2222-0000-333333333333";
    let content = format!(r#"{{"fileType":"pdf","pages":["{page}","{second}"]}}"#);
    let metadata = br#"{"type":"DocumentType","parent":"","visibleName":"Book"}"#;
    let old = "03".repeat(16);
    let writer = "04".repeat(16);
    let live = "02".repeat(16);
    let seed = |folder: &Path, id: u8, paper: &[u8], annotation: Option<(&str, &[u8])>| {
        let mut log = Journal::open(folder, Vault::new(&[id; 16], &[id; 32]).unwrap())?;
        let files = [
            ("document", doc.as_bytes()),
            ("metadata", metadata),
            ("content", content.as_bytes()),
            ("pdf", paper),
        ];
        log.capture(
            &hex::encode([id; 16]),
            files
                .into_iter()
                .chain(annotation)
                .map(|(k, v)| Ok((k.into(), v.to_vec()))),
            || Ok(()),
        )?;
        Ok::<_, io::Error>(log)
    };
    let home = tempfile::tempdir()?;
    let remote = tempfile::tempdir()?;
    let paper = b"%PDF-1.7\n%%EOF";
    let mut target = seed(remote.path(), 2, paper, None)?;
    let pin = target.history.head(&live).unwrap();
    let unknown = format!("{doc}/ink");
    for (source, key, bytes) in [
        (paper.as_slice(), unknown.as_str(), ink.as_slice()),
        (paper, &sheet, b"invalid"),
        (b"%PDF-1.6\n%%EOF", &sheet, &ink),
    ] {
        let tmp = tempfile::tempdir()?;
        let mut prior = seed(tmp.path(), 1, source, Some((key, bytes)))?;
        prior.fork_writer(&old, None)?;
        assert!(target
            .enroll_from(&writer, &pin, &pin, &prior, &old)
            .is_err());
        assert!(target.history.head(&writer).is_none());
    }
    let mut prior = seed(home.path(), 1, paper, Some((&sheet, &ink)))?;
    prior.fork_writer(&old, None)?;
    target.enroll_from(&writer, &pin, &pin, &prior, &old)?;
    let tip = target.history.head(&writer).unwrap();
    drop(target);
    let mut target = Journal::open(remote.path(), Vault::new(&[2; 16], &[2; 32]).unwrap())?;
    target.enroll_from(&writer, &pin, &pin, &prior, &old)?;
    assert_eq!(target.history.head(&writer).unwrap(), tip);
    let (_, packet) = target.prepare_merge(&tip)?.unwrap();
    let merged = Vault::id(&packet);
    target.append(&merged, &packet)?;
    assert!(target.matches_entry(&merged, &sheet, &ink));
    // The winning tablet can publish both the blank PDF and its first
    // annotation before the other tablet registers the identical book.
    target.history.confirm(&merged);
    target.enroll_from(&writer, &pin, &merged, &prior, &old)?;
    assert_eq!(target.history.head(&writer).unwrap(), tip);
    let same = "10".repeat(16);
    target.enroll_from(&same, &pin, &merged, &prior, &old)?;
    assert!(target.matches_entry(&target.history.head(&same).unwrap(), &sheet, &ink));
    target.enroll_from(&same, &pin, &merged, &prior, &old)?;
    // The opposite direction must not acknowledge a page the tablet lacks.
    let tmp = tempfile::tempdir()?;
    let mut blank = seed(tmp.path(), 1, paper, None)?;
    blank.fork_writer(&old, None)?;
    let other = "05".repeat(16);
    assert!(target
        .enroll_from(&other, &merged, &merged, &blank, &old)
        .is_err());
    assert!(target.history.head(&other).is_none());
    // Even if the final bytes match, do not skip an intervening save.
    for (key, value) in [
        (sheet.clone(), crate::ink::empty_page(doc).unwrap()),
        (
            "metadata".to_owned(),
            br#"{"type":"DocumentType","parent":"","visibleName":"Edited"}"#.to_vec(),
        ),
        (unknown.clone(), ink.clone()),
    ] {
        let tmp = tempfile::tempdir()?;
        let mut changed = seed(tmp.path(), 1, paper, None)?;
        changed.fork_mirror(&old, None)?;
        changed.capture(&old, [Ok((key, value))], || Ok(()))?;
        changed.capture(
            &old,
            [
                Ok((sheet.clone(), ink.clone())),
                Ok(("metadata".into(), metadata.to_vec())),
            ],
            || Ok(()),
        )?;
        assert!(target
            .enroll_from(&other, &merged, &merged, &changed, &old)
            .is_err());
        assert!(target.history.head(&other).is_none());
    }
    blank.capture(&old, [Ok((sheet.clone(), ink.clone()))], || Ok(()))?;
    target.enroll_from(&other, &merged, &merged, &blank, &old)?;
    let joined = target.history.head(&other).unwrap();
    assert!(target.matches_entry(&joined, &sheet, &ink));
    let edited = crate::ink::empty_page(doc).unwrap();
    blank.capture(&old, [Ok((sheet.clone(), edited.clone()))], || Ok(()))?;
    target.enroll_from(&other, &merged, &merged, &blank, &old)?;
    let tip = target.history.head(&other).unwrap();
    assert_ne!(joined, tip);
    assert!(target.matches_entry(&tip, &sheet, &edited));
    target.enroll_from(&other, &merged, &merged, &blank, &old)?;
    assert_eq!(target.history.head(&other).unwrap(), tip);
    // The other tablet can finish downloading A while already holding its
    // own first annotation on B. Neither save supersedes the other.
    for (slot, timing) in [
        ("06", "initial"),
        ("07", "earlier"),
        ("08", "together"),
        ("09", "later"),
    ] {
        let tmp = tempfile::tempdir()?;
        let ink_b = crate::ink::empty_page(second).unwrap();
        let b = format!("{second}/ink");
        let mut pending = seed(
            tmp.path(),
            1,
            paper,
            (timing == "initial").then_some((&b, &ink_b)),
        )?;
        pending.fork_mirror(&old, None)?;
        let replica = slot.repeat(16);
        assert!(target
            .enroll_from(&replica, &merged, &merged, &pending, &old)
            .is_err());
        let other_sheet = || Ok((b.clone(), ink_b.clone()));
        let opened = br#"{"type":"DocumentType","parent":"","visibleName":"Book","lastOpened":"1714111149999","lastOpenedPage":1}"#;
        let turned = || Ok(("metadata".into(), opened.to_vec()));
        if timing == "earlier" {
            pending.capture(&old, [other_sheet(), turned()], || Ok(()))?;
        }
        let files = std::iter::once(Ok((sheet.clone(), ink.clone())))
            .chain((timing == "together").then(other_sheet))
            .chain((timing == "together").then(turned));
        pending.capture(&old, files, || Ok(()))?;
        if timing == "later" {
            pending.capture(&old, [other_sheet()], || Ok(()))?;
        }
        if timing == "initial" {
            let (_, packet) = pending
                .prepare_merge(&pending.history.head(&old).unwrap())?
                .unwrap();
            pending.append(&Vault::id(&packet), &packet)?;
        }
        target.enroll_from(&replica, &merged, &merged, &pending, &old)?;
        let branch = target.history.head(&replica).unwrap();
        target.enroll_from(&replica, &merged, &merged, &pending, &old)?;
        assert_eq!(target.history.head(&replica).unwrap(), branch);
        assert!(target.matches_entry(&branch, &sheet, &ink));
        assert!(target.matches_entry(&branch, &b, &ink_b));
        if matches!(timing, "earlier" | "together") {
            assert!(target.matches_entry(&branch, "metadata", opened));
        }
        if timing == "later" {
            let (_, packet) = target.prepare_merge(&branch)?.unwrap();
            let tip = Vault::id(&packet);
            target.append(&tip, &packet)?;
            assert!(target.matches_entry(&tip, &sheet, &ink));
            assert!(target.matches_entry(&tip, &b, &ink_b));
        }
    }
    Ok(())
}

#[test]
fn registration_replays_only_the_unsaved_suffix_at_a_shared_anchor() {
    let home = tempfile::tempdir().unwrap();
    let remote = tempfile::tempdir().unwrap();
    let live = "03".repeat(16);
    let writer = "04".repeat(16);
    let old = "05".repeat(16);
    let seed = |folder: &Path, key| {
        let mut log = Journal::open(folder, Vault::new(&[key; 16], &[key; 32]).unwrap()).unwrap();
        log.capture(
            &live,
            ["document", "metadata", "content", "p/ink"].map(|k| Ok((k.into(), vec![1]))),
            || Ok(()),
        )
        .unwrap();
        log
    };
    let mut a = seed(home.path(), 1);
    let mut b = seed(remote.path(), 2);
    let first = b.history.head(&live).unwrap();
    let draw = |log: &mut Journal, branch: &str, x| {
        log.capture(
            branch,
            [Ok(("p/ink".into(), vec![x; BATCH * 2]))],
            || Ok(()),
        )
        .unwrap()
    };
    draw(&mut b, &live, 8);
    a.fork_mirror(&old, None).unwrap();
    draw(&mut a, &old, 5);
    let newer = b.history.head(&live).unwrap();
    assert!(b.enroll_from(&writer, &newer, &newer, &a, &old).is_err());
    assert!(b.enroll_from(&writer, &first, &first, &a, &writer).is_err());
    assert!(b.history.head(&writer).is_none());
    b.enroll_from(&writer, &first, &first, &a, &old).unwrap();
    let imported = b.history.head(&writer).unwrap();
    assert!(b.history.observed(&imported));
    assert!(b.fork_writer(&writer, None).is_err());
    drop(b);
    draw(&mut a, &old, 6);
    let mut b = Journal::open(remote.path(), Vault::new(&[2; 16], &[2; 32]).unwrap()).unwrap();
    b.enroll_from(&writer, &first, &first, &a, &old).unwrap();
    let last = b.history.head(&writer).unwrap();
    b.enroll_from(&writer, &first, &first, &a, &old).unwrap();
    assert_eq!(
        b.history
            .revisions_since(&last, Some(imported.clone()))
            .unwrap(),
        std::slice::from_ref(&last)
    );
    assert_eq!(b.history.head(&writer).unwrap(), last);
    for (id, x) in [(imported, 5), (last, 6), (newer, 8)] {
        assert_eq!(b.read(&id, "p/ink").unwrap().unwrap(), vec![x; BATCH * 2]);
    }
    draw(&mut b, &writer, 7);
    draw(&mut a, &old, 9);
    assert!(b.enroll_from(&writer, &first, &first, &a, &old).is_err());
}

#[test]
fn a_restarted_tablet_cannot_restore_an_old_source_under_new_ink() -> io::Result<()> {
    let (live, writer) = ("01".repeat(16), "02".repeat(16));
    let page = "00000001-1111-4111-8111-111111111111";
    let ink = format!("{page}/ink");
    for (key, stock) in [("pdf", false), ("pdf", true), ("epub", true)] {
        let dir = tempfile::tempdir()?;
        let vault = || Vault::new(&[1; 16], &[2; 32]).unwrap();
        let open = || Journal::open(dir.path(), vault());
        let mut log = open()?;
        let content = serde_json::to_vec(&serde_json::json!({"fileType":key,"pages":[page]}))?;
        if key == "pdf" {
            let mut browser = History::new(vault());
            for (name, value) in [("pdf", b"first".to_vec()), ("content", content)] {
                let mut changes = Changes::new();
                changes.put(name.into(), None, Some(value)).unwrap();
                let part = browser.import_part(&live, changes).unwrap();
                log.append(&Vault::id(&part), &part)?;
            }
            let packet = browser.finish_import(&live).unwrap();
            log.append(&Vault::id(&packet), &packet)?;
        } else {
            log.capture(
                &live,
                [
                    Ok((key.into(), b"first".to_vec())),
                    Ok(("content".into(), content)),
                ],
                || Ok(()),
            )?;
        }
        if stock {
            log.fork_mirror(&writer, None)?;
        } else {
            log.fork_writer(&writer, None)?;
        }
        // A verified delivery may legitimately replace the original.
        let marks = crate::ink::empty_page(page).unwrap();
        log.capture(
            &live,
            [
                Ok((key.into(), b"second".to_vec())),
                Ok((ink.clone(), marks.clone())),
            ],
            || Ok(()),
        )?;
        let delivery = log.delivery(&writer, false)?.unwrap();
        log.stage_delivery(&delivery)?;
        log.finish_delivery(&delivery, || Ok(()))?;
        let adopted = log.history.head(&writer).unwrap();
        drop(log);
        let mut log = open()?;
        let err = log
            .capture(&writer, [Ok((key.into(), b"first".to_vec()))], || Ok(()))
            .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::WouldBlock);
        let damaged = [
            Ok((key.into(), b"first".to_vec())),
            Err(io::ErrorKind::InvalidData.into()),
        ];
        assert_eq!(
            log.capture(&writer, damaged, || Ok(())).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        for part in ["1", "7", "parts"] {
            assert!(log.pinned_source(&adopted, &format!("{key}.{part}")));
        }
        assert!(!log.pinned_source(&adopted, &ink));
        log.capture(&writer, [Ok((key.into(), b"second".to_vec()))], || Ok(()))?;
        assert_eq!(log.history.head(&writer).as_ref(), Some(&adopted));
        assert_eq!(log.read(&adopted, key)?.unwrap(), b"second");
        assert_eq!(log.read(&adopted, &ink)?.unwrap(), marks);
    }
    Ok(())
}

#[cfg(all(test, feature = "relay"))]
#[test]
fn stock_keeps_a_competing_page_list_private() -> io::Result<()> {
    use crate::catalogue::revise_pages;
    let dir = tempfile::tempdir()?;
    let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let (live, stock) = ("01".repeat(16), "02".repeat(16));
    let [a, b] = [1, 2].map(|i| format!("{i:08}-1111-4111-8111-111111111111"));
    let base = serde_json::to_vec(&serde_json::json!({
        "fileType":"notebook", "formatVersion":2, "coverPageNumber":0, "pageCount":1,
        "cPages":{"uuids":[], "pages":[{"id":a,"idx":{"timestamp":"0:1","value":"aa"}}]}
    }))?;
    log.capture(&live, [Ok(("content".into(), base.clone()))], || Ok(()))?;
    log.received_locally(&log.history.head(&live).unwrap())?;
    log.fork_mirror(&stock, None)?;
    let next = revise_pages(&base, vec![a.clone(), b.clone()], &b, Some(b.clone()), None).unwrap();
    let key = format!("{b}/ink");
    let ink = crate::ink::empty_page(&b).unwrap();
    let mut observe = |catalogue: Option<&[u8]>, page: Option<&[u8]>| {
        let files: BTreeMap<_, _> = [("content", catalogue), (key.as_str(), page)]
            .into_iter()
            .filter_map(|(k, v)| Some((k, v?)))
            .collect();
        log.capture_siblings(
            &stock,
            files.keys().copied(),
            |k| k == "content",
            |k| Ok(files[k].to_vec()),
            || Ok(()),
        )
    };
    assert_eq!(observe(Some(&next), None)?, SiblingCapture::Pending);
    assert_eq!(observe(Some(&next), Some(&ink))?, SiblingCapture::Pending);
    assert!(observe(Some(b"{}"), None).is_err());
    assert!(observe(Some(&next), Some(b"invalid")).is_err());
    assert!(observe(Some(&base), Some(&ink)).is_err());
    assert!(observe(None, Some(&ink)).is_err());
    assert_eq!(log.ids().len(), 2);
    let retired = revise_pages(&next, vec![a.clone()], &a, None, Some(b.clone())).unwrap();
    let stock = "03".repeat(16);
    log.capture(
        &live,
        [Ok(("content".into(), next)), Ok((key.clone(), ink.clone()))],
        || Ok(()),
    )?;
    log.received_locally(&log.history.head(&live).unwrap())?;
    log.fork_mirror(&stock, None)?;
    log.capture(&live, [Ok(("content".into(), retired))], || Ok(()))?;
    log.received_locally(&log.history.head(&live).unwrap())?;
    let mut sidecar = |bytes: &[u8]| {
        log.capture_siblings(
            &stock,
            [key.as_str()].into_iter(),
            |_| true,
            |_| Ok(bytes.to_vec()),
            || Ok(()),
        )
    };
    assert_eq!(sidecar(&ink)?, SiblingCapture::Pending);
    assert!(sidecar(b"invalid").is_err());

    Ok(())
}
