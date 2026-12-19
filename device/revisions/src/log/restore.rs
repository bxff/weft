use super::*;

impl Log {
    // An orphaned pen page is parseable, but a sparse Native delta cannot
    // follow a held Opaque file. Only switch to full-file capture for the
    // exact signed observation the editor saw, never a later incoming tip.
    fn held_source(&self, key: &str, observed: &[Have], before: &[u8]) -> bool {
        let Some(path) = self.paths.get(key) else {
            return false;
        };
        let have = Some(observed);
        if !path
            .values()
            .rev()
            .any(|v| matches!(v.data, Change::Opaque(..)) && v.visible(have))
        {
            return false;
        }
        // An offline edit to different paper can rank above the installed
        // opaque file. Use the same per-page selection as delta::fold.
        let Ok(scope) = self.paper_scope(have) else {
            return false;
        };
        let active = scope.for_key(key).or(have);
        let Some(Located {
            data: Change::Opaque(_, file),
            ..
        }) = path.values().rev().find(|v| v.visible(active))
        else {
            return false;
        };
        let digest: [u8; 32] = Sha256::digest(before).into();
        file.digest() == digest
            && matches!(self.view(key, have), Ok(delta::Cached::Opaque(f)) if f.digest() == digest)
            && ink::unattached_ink(before)
    }

    /// Derive editable label/shape consequences from the same native page
    /// the user edited. Never infer an erasure from a missing raw record.
    pub(super) fn follow_lines(&self, batch: &mut Batch, observed: &[Have]) -> R<()> {
        // An import receipt records that we have the archived draft. Its
        // bindings are absent from the Main page the editor actually saw.
        let main = (!self.archived.is_empty())
            .then(|| missing(observed, &self.archived))
            .transpose()?;
        let observed = main.as_deref().unwrap_or(observed);
        let mut shapes = vec![];
        for (key, (prior, next)) in &batch.entries {
            let (Some(page), Some(before), Some(after)) = (key.strip_suffix("/ink"), prior, next)
            else {
                continue;
            };
            if self.held_source(key, observed, before) {
                batch.held_ink.insert(key.clone());
            }
            let overlay = format!("{page}/overlay");
            if batch.force.contains(&overlay) || !self.paths.contains_key(&overlay) {
                continue;
            }
            // A multi-selection can erase native strokes and remove another
            // browser object in the same gesture. Reconcile the inherited
            // bindings in that edit, leaving fresh browser renders alone.
            let edited = match batch.entries.get(&overlay) {
                Some((_, None)) => continue,
                Some((_, Some(value))) => Some(value.as_slice()),
                None => None,
            };
            let Some(current) = self
                .view(&overlay, Some(observed))?
                .bytes(self, |_| Err(MISSING))?
            else {
                continue;
            };
            let Some(old) = ink::native_changes(None, before) else {
                continue;
            };
            let Some(edit) = ink::native_changes(Some(before), after) else {
                continue;
            };
            if edit.is_empty() {
                continue;
            }
            let Some(merged) = ink::native_apply(None, &[old, edit]) else {
                continue;
            };
            if let Some(adjusted) =
                crate::overlay::reconcile_edit(before, merged.page(), &current, edited)
            {
                if adjusted != edited.unwrap_or(&current) {
                    shapes.push((overlay, current, adjusted));
                }
            } else if edited.is_some() {
                return Err(INVALID);
            }
        }
        for (key, before, after) in shapes {
            batch.entries.remove(&key);
            batch.put(key, Some(before), Some(after))?;
        }
        Ok(())
    }

    // A restore allocates fresh IDs and leaves erasures in the file. Equal
    // bytes cannot identify a repeat. Use its exact target, then check for
    // other work on this page, including earlier-dated offline arrivals.
    pub fn already_restored(&self, current: &str, version: &str, page: &str) -> R<bool> {
        if !crate::catalogue::uuid(page) {
            return Err(INVALID);
        }
        let have = self.selection(current)?;
        let target = self.selection(version)?;
        let mut edits = self.timeline.iter().rev().filter(|(rank, entry)| {
            rank.in_set(&have)
                && entry.named_draft.is_none()
                && entry
                    .changed
                    .iter()
                    .any(|name| name.split_once('/').is_some_and(|(id, _)| id == page))
        });
        let Some((_, entry)) = edits.next() else {
            return Ok(false);
        };
        let Some(Intent::Restore(at)) = &entry.intent else {
            return Ok(false);
        };
        // A Main pin and a migrated draft can cover the same receipts.
        // Only the latter displays the archived edits. Its legacy alias
        // and signed commitment are equivalent.
        let archive = |id: &str| {
            self.receipt(id)
                .ok()
                .filter(|r| r.named_draft.is_some())
                .map(|r| &r.id)
        };
        Ok(at.have == target
            && archive(&at.tag) == archive(version)
            && edits.all(|(rank, _)| rank.in_set(&entry.seen)))
    }

    /// Restore one page by adding erasures and fresh records. Never move
    /// the notebook cursor backwards or clear unsent edits on unrelated pages.
    pub fn restore(
        &self,
        version: &str,
        page: &str,
        mut fetch: impl FnMut(&str) -> R<Vec<u8>>,
    ) -> R<Batch> {
        if !crate::catalogue::uuid(page) {
            return Err(INVALID);
        }
        let have = self.selection(version)?;
        let tag = if self.receipt(version).is_ok_and(|r| r.named_draft.is_some()) {
            version.to_owned()
        } else {
            self.fingerprint(&have)?
        };
        let mut annotation = false;
        for background in ["pdf", "epub"] {
            let source = self.file_hash("", background)?;
            if source != self.file_hash(version, background)? {
                return Err("The source document changed");
            }
            annotation |= source.is_some();
        }
        match (
            self.read("", "content", &mut fetch)?,
            self.read(version, "content", &mut fetch)?,
        ) {
            (None, None) => (),
            (Some(now), Some(old)) => {
                crate::catalogue::same_background(&old, &now, std::iter::once(page))?
            }
            _ => return Err("Page is no longer present"),
        }
        if self.already_restored("", version, page)? {
            return Ok(Batch::default());
        }
        let mut changes = Batch {
            intent: Some(Intent::Restore(Fork {
                stream: self.scope(),
                tag,
                have,
            })),
            ..Batch::default()
        };
        let key = format!("{page}/ink");
        let current = self.read("", &key, &mut fetch)?;
        let target = self.read(version, &key, &mut fetch)?;
        let blank = ink::empty_page(page).ok_or(INVALID)?;
        let desired = target.as_deref().unwrap_or(&blank);
        let mut mapping = BTreeMap::new();
        if target != current {
            let live = current.as_deref().unwrap_or(&blank);
            // Live property assignments use a private writer bound to the
            // exact edit. Recreated records must be stable across other edits.
            let desired_hash = ink::native_hash(desired).ok_or(UNREADABLE)?;
            let author: [u8; 16] = Sha256::new()
                .chain_update(b"weft/restore/3")
                .chain_update(self.vault.scope)
                .chain_update(page)
                .chain_update(ink::native_hash(live).ok_or(UNREADABLE)?)
                .chain_update(desired_hash)
                .finalize()[..16]
                .try_into()
                .unwrap();
            // A private draft and its original page share a lineage.
            let source = Sha256::new()
                .chain_update(
                    self.basis()
                        .map(|b| b.stream.clone())
                        .unwrap_or_else(|| self.scope()),
                )
                .chain_update(page)
                .chain_update(desired_hash)
                .finalize()
                .into();
            let absent = (annotation && (current.is_none() || target.is_none()))
                .then_some(current.is_none());
            let (after, aliases) =
                ink::recorded_restore(live, desired, author, source, absent).ok_or(UNREADABLE)?;
            changes.put(key, current, Some(after))?;
            mapping = aliases;
        }
        let key = format!("{page}/overlay");
        let old = self.read("", &key, &mut fetch)?;
        let target = self
            .read(version, &key, &mut fetch)?
            .map(|bytes| crate::overlay::restore_refs(&bytes, &mapping).ok_or(UNREADABLE))
            .transpose()?;
        if target != old || !mapping.is_empty() {
            changes.resolve(key, old, target)?;
        }
        // Keep the original asset bytes available to old history, and link
        // only resources actually needed by this restored page.
        for file in ink::images(desired).ok_or(UNREADABLE)? {
            if !crate::catalogue::valid_asset_filename(&file) {
                return Err(INVALID);
            }
            let name = format!("{page}/{file}");
            if self.file_hash(version, &name)?.is_none() {
                return Err(MISSING);
            }
            if self.file_hash(version, &name)? == self.file_hash("", &name)? {
                continue;
            }
            let bytes = self.read(version, &name, &mut fetch)?.ok_or(MISSING)?;
            if !crate::catalogue::valid_image(&file, &bytes) {
                return Err(INVALID);
            }
            changes.put(name.clone(), self.read("", &name, &mut fetch)?, Some(bytes))?;
        }
        Ok(changes)
    }
}
