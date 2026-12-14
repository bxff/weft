//! Both the tablet and browser supply bytes from their local journals. The
//! history selects the predecessor, admissible images and older Undo checks.
use super::*;

// Omitted pens leave no mark to merge. An explicit erase of an offline
// addition must be witnessed before the scene can apply the tombstone.
enum Undo {
    Omission,
    Explicit { scope: [u8; 32], raw: bool },
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub struct PageMerge {
    key: String,
    tips: (String, String),
    overlays: [Option<Fingerprint>; 3],
    live: Vec<u8>,
    draft: Vec<u8>,
    assets: Vec<String>,
    check: Vec<(String, Fingerprint)>,
    baseline: Option<Vec<u8>>,
    retry: Option<([u8; 32], bool)>,
    photos: ink::PhotoErases,
    photo_checks: BTreeMap<String, (Fingerprint, Vec<String>)>,
    aliases: Vec<ink::Portable>,
    needs_original: bool,
    undo: Option<Undo>,
    result: Option<Vec<u8>>,
    observation: Option<ink::Observation>,
    omitted: std::collections::HashSet<ink::Portable>,
}

impl History {
    // check_pages verifies membership before merging. A missing revision
    // can only mean blank on a source document that never had page bytes.
    pub(super) fn sparse(&self, tip: &str, key: &str) -> bool {
        native_ink(key)
            && self.version(tip, "content").is_some()
            && (self.background(tip).is_some()
                || self.version(tip, "epub").is_some()
                || self.version(tip, "epub.parts").is_some_and(|v| v.len > 0))
            && !self.ever_saved(tip, key)
    }

    pub(super) fn projected_change(
        &self,
        base: &str,
        parent: &str,
        source: &str,
        group: &str,
        undo: bool,
    ) -> bool {
        let versions = |suffix: &str| {
            let key = format!("{group}/{suffix}");
            [base, source, parent].map(|tip| self.version(tip, &key))
        };
        let [old, draft, live] = versions("overlay");
        if live.is_none() && draft.is_none() {
            return false;
        }
        let [a, Some(b), Some(c)] = versions("ink") else {
            return false;
        };
        if a.is_none() && !self.sparse(base, &format!("{group}/ink")) {
            return false;
        }
        let new_ink = a != Some(b) && b != c;
        let new_shape = old != draft && draft != live;
        new_ink || new_shape || undo
    }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
impl History {
    // A photo can change without changing the native page. Include
    // source-only removals, too. The page may still reference that image.
    pub fn changed_pages(&self, parent: &str, source: &str) -> Result<Vec<String>, &'static str> {
        let base = self.base_at(source, parent)?;
        Ok(self
            .latest_since(source, &base)
            .into_iter()
            .filter_map(|(key, file)| {
                let (group, name) = key.split_once('/')?;
                (crate::catalogue::uuid(group)
                    && (matches!(name, "ink" | "overlay")
                        || crate::catalogue::valid_asset_filename(name))
                    && file.value != self.version(&base, key))
                .then_some(group)
            })
            .collect::<BTreeSet<_>>()
            .into_iter()
            .map(str::to_owned)
            .collect())
    }

    // Only changed bytes need to be decoded again. A reader verifies the
    // revision digest before returning the local file.
    pub fn check_page(
        &self,
        parent: &str,
        source: &str,
        group: &str,
        page: Option<Vec<u8>>,
        shapes: Option<Vec<u8>>,
    ) -> Result<Vec<String>, &'static str> {
        if hash(page.as_deref()) != self.version(source, &format!("{group}/ink"))
            || hash(shapes.as_deref()) != self.version(source, &format!("{group}/overlay"))
        {
            return Err(STALE);
        }
        let bytes = page.as_deref().unwrap_or_default();
        // A new page can arrive without ever passing through page_merge.
        if page.is_some()
            && self.version(parent, &format!("{group}/ink")).is_none()
            && !ink::framed(bytes)
            && self.base_at(source, parent).is_ok_and(|base| {
                let prior = self.version(&base, "content");
                prior.is_some() && prior != self.version(source, "content")
            })
        {
            return Err(OVERLAP);
        }
        if let Some(shapes) = shapes {
            let valid = if self.raw_projection(source, group) {
                // An old tablet can leave a browser object referring to erased
                // strokes. Only the merge with that object's parent can fix it.
                self.base_at(source, parent).is_ok_and(|base| {
                    self.version(&base, &format!("{group}/overlay")) == hash(Some(&shapes))
                        && self.projected_change(&base, parent, source, group, false)
                })
            } else {
                overlay::reconcile_overlay(bytes, bytes, &shapes).as_ref() == Some(&shapes)
            };
            if !valid {
                return Err(PROJECTION);
            }
        }
        let mut changed = Vec::new();
        for name in ink::images(bytes).ok_or(MISSING_IMAGE)? {
            let key = format!("{group}/{name}");
            let photo = self.version(source, &key);
            if !crate::catalogue::valid_asset_filename(&name)
                || !photo.is_some_and(|f| {
                    (1..=crate::catalogue::MAX_ASSET_BYTES).contains(&u64::from(f.len))
                })
            {
                return Err(MISSING_IMAGE);
            }
            if self.version(parent, &key) != photo {
                changed.push(name);
            }
        }
        Ok(changed)
    }

    pub fn inherited_shapes(&self, parent: &str, changes: &Changes) -> Vec<String> {
        changes
            .0
            .iter()
            .filter_map(|(key, _)| {
                let group = key.strip_suffix("/ink")?;
                let overlay = format!("{group}/overlay");
                (changes.index(&overlay).is_err() && self.version(parent, &overlay).is_some())
                    .then(|| group.to_owned())
            })
            .collect()
    }

    pub fn blank_annotation(&self, tip: &str, key: &str) -> Option<Vec<u8>> {
        self.sparse(tip, key).then_some(())?;
        ink::empty_page(page(key))
    }

    pub fn page_merge(
        &self,
        parent: &str,
        source: &str,
        key: String,
        prior: Option<Vec<u8>>,
        draft: Vec<u8>,
        live: Vec<u8>,
    ) -> Result<PageMerge, &'static str> {
        let base = self.base_at(source, parent)?;
        let group = key.strip_suffix("/ink").ok_or(INVALID)?;
        let overlay = format!("{group}/overlay");
        let ids = [&*base, source, parent];
        if ids.map(|id| self.version(id, &key))
            != [prior.as_deref(), Some(&draft), Some(&live)].map(hash)
        {
            return Err(STALE);
        }
        let prior = match prior {
            Some(bytes) => bytes,
            None => self.blank_annotation(&base, &key).ok_or(OVERLAP)?,
        };
        let overlays = ids.map(|id| self.version(id, &overlay));
        let observed = self.observed(source) && prior != draft && draft != live;
        let mut check = Vec::new();
        if observed {
            for id in self.undo_bases(parent, source, &key) {
                if id != base {
                    let print = self.version(&id, &key).ok_or(STALE)?;
                    check.push((id, print));
                }
            }
        }
        let mut assets = self.assets(source, group);
        assets.retain(|name| {
            self.compatible_photo(&base, parent, source, &format!("{group}/{name}"))
        });
        for name in self.assets(parent, group) {
            if self.version(source, &format!("{group}/{name}")).is_none()
                && self.version(&base, &format!("{group}/{name}")).is_none()
            {
                assets.push(name);
            }
        }
        let replaced_saves = |tip: &str, stop: &str| -> Result<_, &'static str> {
            let mut replaced = false;
            let mut saves = Vec::new();
            for id in self.file_saves_since(tip, stop, &key) {
                let file = &self.entries[id].files[&key];
                if replaced {
                    saves.push((id.to_owned(), file.value.ok_or(OVERLAP)?));
                }
                replaced = !file.appended;
            }
            Ok(saves)
        };
        let mut undo = None;
        if prior != live
            && draft != live
            && self.heads[&self.entries[source].header.branch].kind == Action::Replica
            && self.file_saves_since(source, &base, &key).nth(1).is_some()
            && self.observed_ink(parent, self.origin(source)?.1, &key)
        {
            check = replaced_saves(source, &base)?;
            if !check.is_empty() {
                undo = Some(Undo::Omission);
            }
        }
        let mut observation = None;
        let quick = if prior == draft || draft == live {
            Some(live.clone())
        } else if observed {
            observation = ink::observe_from(&prior, &live, &draft);
            None
        } else if prior == live {
            // A tablet edited the only copy. No scene rewrite is necessary,
            // but the page may still need to retire a browser projection.
            Some(draft.clone())
        } else {
            None
        };
        let mut retry = None;
        let mut photos = ink::PhotoErases::default();
        let mut aliases = Vec::new();
        let mut needs_original = false;
        let result = if observation.is_some() || quick.is_some() {
            quick
        } else {
            let branch = &self.entries[source].header.branch;
            let origin = if observed {
                ink::Origin::Mirror
            } else if self.heads[branch].kind == Action::Replica {
                let anchor = self.origin(source)?.0;
                let scope = Sha256::new()
                    .chain_update(b"clone")
                    .chain_update(&self.live)
                    .chain_update(group)
                    .finalize()
                    .into();
                ink::Origin::Replica {
                    scope,
                    raw: anchor != base,
                    bare: overlays == [None; 3],
                    previous: None,
                }
            } else {
                ink::Origin::Writer
            };
            let mut merged = ink::merge_recording(
                &prior,
                &draft,
                &live,
                origin,
                (
                    &assets,
                    matches!(origin, ink::Origin::Replica { .. }).then_some(&mut photos),
                ),
                &mut aliases,
                self.shared_page(&base, &key),
            );
            if merged.is_none() {
                photos = ink::PhotoErases::default();
            }
            if merged.is_none() && observed && !check.is_empty() {
                // Stock can return a pen after we adopted its erase. Require
                // a retained copy with the same ID, origins and payload.
                needs_original = true;
                merged = ink::reconcile(&prior, &draft, &live, ink::Origin::Recheck, &assets);
            }
            if aliases.is_empty() && merged.is_none() && undo.is_some() {
                let ink::Origin::Replica { scope, raw, .. } = origin else {
                    return Err(OVERLAP);
                };
                undo = Some(Undo::Explicit { scope, raw });
                merged = Some(live.clone());
            }
            let witness = if merged.is_none() {
                // Only one intervening save on a bare page can prove a pen alias.
                let ink::Origin::Replica {
                    scope,
                    raw,
                    bare: true,
                    ..
                } = origin
                else {
                    return Err(OVERLAP);
                };
                let mut saves = self.file_saves_since(source, &base, &key).skip(1);
                let id = saves.next().ok_or(OVERLAP)?;
                if saves.next().is_some() || self.version(id, &overlay).is_some() {
                    return Err(OVERLAP);
                }
                aliases.clear();
                retry = Some((scope, raw));
                Some((id.to_owned(), self.version(id, &key).ok_or(OVERLAP)?))
            } else {
                None
            };
            if !aliases.is_empty() || retry.is_some() {
                undo = None;
                // A native Undo can drop both a pen and its author table.
                // Check only versions followed by a replacement since this fork.
                check = replaced_saves(parent, self.origin(source)?.1)?;
            }
            check.extend(witness);
            merged
        };
        // Verify each erased insert at the save that introduced its asset.
        // Several photos can share that save, or have disjoint lifetimes.
        let mut photo_checks = BTreeMap::new();
        for name in photos.names() {
            let asset = format!("{group}/{name}");
            if self.version(&base, &asset).is_some() || self.version(parent, &asset).is_some() {
                return Err(OVERLAP);
            }
            let id = self
                .file_saves_since(source, &base, &asset)
                .next()
                .ok_or(OVERLAP)?;
            let files = &self.entries[id].files;
            files[&asset].value.ok_or(OVERLAP)?;
            let page = files.get(&key).and_then(|f| f.value).ok_or(OVERLAP)?;
            let (_, names) = photo_checks
                .entry(id.to_owned())
                .or_insert_with(|| (page, Vec::new()));
            names.push(name.to_owned());
        }
        Ok(PageMerge {
            photos,
            photo_checks,
            key,
            tips: (parent.to_owned(), source.to_owned()),
            overlays,
            live,
            draft,
            assets,
            check,
            retry,
            aliases,
            needs_original,
            baseline: (undo.is_some()
                || retry.is_some()
                || overlays[0].is_some() && overlays[0] != overlays[1])
                .then_some(prior),
            undo,
            result,
            observation,
            omitted: Default::default(),
        })
    }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
impl PageMerge {
    pub fn predecessor(&self) -> Option<String> {
        self.photo_checks
            .last_key_value()
            .map(|(id, _)| id.clone())
            .or_else(|| self.check.last().map(|(id, _)| id.clone()))
    }

    pub fn check(&mut self, previous: &[u8]) -> Result<(), &'static str> {
        if let Some((_, (print, names))) = self.photo_checks.last_key_value() {
            if hash(Some(previous)) != Some(*print) {
                return Err(STALE);
            }
            self.photos.check(previous, names).ok_or(OVERLAP)?;
            self.photo_checks.pop_last();
            return Ok(());
        }
        if hash(Some(previous)) != self.check.last().map(|(_, print)| *print) {
            return Err(STALE);
        }
        if let Some(undo) = &self.undo {
            let prior = self.baseline.as_deref().ok_or(STALE)?;
            let ink = self.result.as_mut().ok_or(STALE)?;
            ink::offline_undo(prior, &self.draft, previous, ink).ok_or(OVERLAP)?;
            self.check.pop();
            if let Undo::Explicit { scope, raw } = *undo {
                if self.check.is_empty() {
                    // A matching pen is now erased on both inputs. All other
                    // changes must still pass the ordinary scene rules.
                    *ink = ink::reconcile(
                        prior,
                        &self.draft,
                        ink,
                        ink::Origin::Replica {
                            scope,
                            raw,
                            bare: false,
                            previous: None,
                        },
                        &self.assets,
                    )
                    .ok_or(OVERLAP)?;
                }
            }
            return Ok(());
        }
        if let Some((scope, raw)) = self.retry {
            let origin = ink::Origin::Replica {
                scope,
                raw,
                bare: true,
                previous: Some(previous),
            };
            self.result = Some(
                ink::merge_recording(
                    self.baseline.as_deref().ok_or(STALE)?,
                    &self.draft,
                    &self.live,
                    origin,
                    (&self.assets, None),
                    &mut self.aliases,
                    false,
                )
                .ok_or(OVERLAP)?,
            );
            self.retry = None;
            self.check.pop();
            if self.aliases.is_empty() {
                self.check.clear();
            }
            return Ok(());
        }
        if !self.aliases.is_empty() {
            ink::unused_aliases(previous, &self.aliases).ok_or(OVERLAP)?;
            self.check.pop();
            return Ok(());
        }
        // Only an exact replay may retire a pen. Accumulate evidence until
        // all checkpoints have been compared with the same proposed bytes.
        let mut pens = Vec::new();
        let mut matches = |origin| {
            ink::merge_recording(
                previous,
                &self.draft,
                &self.live,
                origin,
                (&self.assets, None),
                &mut pens,
                false,
            )
            .is_some_and(|other| Some(&other) == self.result.as_ref())
        };
        let agrees = if let Some(page) = &mut self.observation {
            page.check(previous)
        } else if self.needs_original && matches(ink::Origin::Mirror) {
            self.needs_original = false;
            true
        } else {
            matches(ink::Origin::Recheck) || matches(ink::Origin::UndoWitness)
        };
        if !agrees {
            return Err(OVERLAP);
        }
        self.omitted.extend(pens);
        self.check.pop();
        Ok(())
    }

    pub fn finish(
        self,
        changes: &mut Changes,
        prior: Option<Vec<u8>>,
        incoming: Option<Vec<u8>>,
        current: Option<Vec<u8>>,
    ) -> Result<(), &'static str> {
        if self.needs_original || !self.check.is_empty() || !self.photo_checks.is_empty() {
            return Err(OVERLAP);
        }
        if self.overlays != [&prior, &incoming, &current].map(|bytes| hash(bytes.as_deref())) {
            return Err(STALE);
        }
        let mut ink = self
            .result
            .or_else(|| self.observation?.finish())
            .ok_or(OVERLAP)?;
        if !self.omitted.is_empty() {
            ink::retire_lines(&mut ink, self.omitted).ok_or(OVERLAP)?;
        }
        if !ink::images_bound(&ink, &self.assets) {
            return Err(OVERLAP);
        }
        if prior.is_some() || incoming.is_some() || current.is_some() {
            let overlay = format!("{}/overlay", page(&self.key));
            let (result, obsolete) = overlay::merge_overlay(
                self.baseline.as_deref(),
                &self.live,
                &self.draft,
                &ink,
                [prior.as_deref(), incoming.as_deref(), current.as_deref()],
            )
            .ok_or(PROJECTION)?;
            if !obsolete.is_empty() {
                ink::retire_lines(&mut ink, obsolete).ok_or(PROJECTION)?;
            }
            changes.patch(overlay, current.as_deref(), Some(&result), true)?;
        }
        changes.2.insert(page(&self.key).to_owned(), self.tips);
        changes.resolve(self.key, self.live, ink)
    }
}
