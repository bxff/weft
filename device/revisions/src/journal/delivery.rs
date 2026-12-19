//! A physical install is a private, resumable receipt. It never creates
//! another logical save, even if replay derives different native bytes.
use super::*;
use crate::{catalogue, ink};
use capture::{observation, page};

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Delivery {
    pub committed: bool,
    pub parent: String,
    pub source: String,
    pub keys: Vec<String>,
    pub(super) writer: String,
    pub(super) previous: View,
    pub(super) selection: Selection,
    pub(super) held: BTreeSet<String>,
}

// Older receipts could acknowledge a complete selection while retaining
// its old catalogue or paper because the local marker was pending. An
// initial spelling or a formatting-only observation is not such a hold.
fn held_install(writer: &str, view: &View) -> bool {
    ["content", "pdf", "epub"]
        .iter()
        .any(|key| view.files.contains_key(*key))
        && view.id == observation(writer, &view.basis.tag)
        && view.files.values().any(|value| match value {
            Value::Missing | Value::At(_) => true,
            Value::Pinned(s) => s.tag != view.basis.tag,
            Value::Legacy(..) | Value::Exact(_) => false,
        })
}

impl Journal {
    pub fn needs_install(&self, writer: &str) -> bool {
        self.state.copies.get(writer).is_some_and(|copy| {
            copy.pending.is_some()
                || copy.view.basis.tag != self.log.tag()
                || held_install(writer, &copy.view)
                    && copy.stale.is_empty()
                    && !self.unverified_v2.contains_key(writer)
                    && self.log.local_markers().values().any(|&valid| valid)
                    && self.unresolved().is_empty()
        })
    }

    pub(super) fn changes(&self, from: &str, to: &str) -> io::Result<BTreeSet<String>> {
        let prior = self
            .log
            .selection(self.selected(from))
            .map_err(io::Error::other)?;
        let all = self
            .log
            .selection(self.selected(to))
            .map_err(io::Error::other)?;
        let delta = log::missing(&all, &prior).map_err(io::Error::other)?;
        let mut keys = BTreeSet::new();
        for (id, row) in &self.rows {
            if log::includes(&delta, &row.writer, row.seq) {
                keys.extend(self.log.changed(id).map_err(io::Error::other)?);
            }
        }
        Ok(keys)
    }

    pub fn check_page(&self, tip: &str, page: &str) -> io::Result<()> {
        let ink = self.read(tip, &format!("{page}/ink"))?;
        let bytes = ink.as_deref().unwrap_or_default();
        if let Some(shapes) = self.read(tip, &format!("{page}/overlay"))? {
            if crate::overlay::reconcile_overlay(bytes, bytes, &shapes).as_ref() != Some(&shapes) {
                return Err(stale());
            }
        }
        for name in ink::images(bytes).ok_or_else(stale)? {
            if !catalogue::valid_asset_filename(&name)
                || !self
                    .read(tip, &format!("{page}/{name}"))?
                    .is_some_and(|data| catalogue::valid_image(&name, &data))
            {
                return Err(stale());
            }
        }
        Ok(())
    }

    pub fn installation_pages(
        &self,
        d: &Delivery,
        before: &[u8],
        after: &[u8],
    ) -> Option<catalogue::PageChanges> {
        catalogue::check_catalogue(before, after).or_else(|| {
            // A native author can have a different slot after two independent
            // appends. Only the exact, replayed join can authorize this change.
            if !self.verify_entry(&d.parent, "content", before).ok()?
                || !self.verify_entry(&d.source, "content", after).ok()?
            {
                return None;
            }
            catalogue::installed_appends(before, after)
        })
    }

    pub fn delivery(&self, writer: &str, resume: bool) -> io::Result<Option<Delivery>> {
        self.require_agreement()?;
        let Some(copy) = self.state.copies.get(writer) else {
            return Ok(None);
        };
        if self.unverified_v2.contains_key(writer)
            || copy
                .pending
                .as_ref()
                .is_some_and(|d| !d.committed && d.keys.iter().any(|key| copy.stale.contains(key)))
        {
            // A new delivery must not displace the old physical proof.
            return Ok(None);
        }
        if resume {
            return Ok(copy.pending.clone());
        }
        if copy.pending.is_some() {
            return Err(stale());
        }
        if !self.needs_install(writer) || !self.fully_confirmed() {
            return Ok(None);
        }
        let selection = self.state.receipt.clone().ok_or_else(stale)?;
        let parent = &copy.view.id;
        let source = &selection.tag;
        let mut keys = self.changes(parent, source)?;
        keys.extend(copy.view.files.keys().cloned());
        let mut blocked = self.unresolved();
        for (local, valid) in self.log.local_markers() {
            if valid && !blocked.contains(local) {
                keys.remove(local);
            }
        }
        blocked.extend(copy.stale.iter().cloned());
        // A reorder can also change the reading slot derived from the
        // stable page ID. Install both projections in one transaction.
        if keys.contains("content") && !keys.contains("metadata") {
            if blocked.contains("content") || blocked.contains("metadata") {
                keys.insert("metadata".into());
                blocked.insert("metadata".into());
            } else if self.read(parent, "metadata")? != self.read(source, "metadata")? {
                keys.insert("metadata".into());
            }
        }
        let groups = blocked
            .iter()
            .map(|k| page(k))
            .filter(|id| !id.is_empty())
            .collect::<BTreeSet<_>>();
        let mut held = BTreeSet::new();
        for key in &keys {
            if blocked.contains(key) || groups.contains(page(key)) {
                held.insert(key.clone());
            }
        }
        // Keep old paper under pending annotations. A changed catalogue
        // cannot expose a new or retired page until the same install carries
        // its complete files. Other existing pages can still arrive.
        if !blocked.is_empty()
            && keys
                .iter()
                .any(|k| matches!(k.as_str(), "pdf" | "epub" | "content"))
        {
            let replaced = keys.contains("pdf") || keys.contains("epub");
            let before = self.read(parent, "content").ok().flatten();
            let after = self.read(source, "content").ok().flatten();
            for key in &keys {
                let p = page(key);
                if matches!(key.as_str(), "content" | "pdf" | "epub" | "pagedata")
                    || catalogue::uuid(p)
                        && (replaced
                            || !before.as_ref().zip(after.as_ref()).is_some_and(|(a, b)| {
                                catalogue::same_background(a, b, std::iter::once(p)).is_ok()
                            }))
                {
                    held.insert(key.clone());
                }
            }
        }
        if held.contains("content") && keys.contains("metadata") {
            held.insert("metadata".into());
        }
        let keys = keys.difference(&held).cloned().collect();
        Ok(Some(Delivery {
            writer: writer.into(),
            committed: false,
            parent: parent.clone(),
            source: source.clone(),
            keys,
            previous: copy.view.clone(),
            selection,
            held,
        }))
    }

    pub fn stage_delivery(&mut self, d: &Delivery) -> io::Result<()> {
        if self.delivery(&d.writer, false)?.as_ref() != Some(d) {
            return Err(stale());
        }
        self.state.copies.get_mut(&d.writer).unwrap().pending = Some(d.clone());
        self.commit()
    }

    fn verify_delivery(&self, d: &Delivery) -> io::Result<()> {
        self.check_root()?;
        let current = self
            .state
            .copies
            .get(&d.writer)
            .and_then(|c| c.pending.as_ref());
        if current != Some(d) {
            return Err(stale());
        }
        Ok(())
    }

    pub fn cancel_delivery(&mut self, d: &Delivery) -> io::Result<()> {
        self.verify_delivery(d)?;
        if d.committed {
            return Err(stale());
        }
        self.state.copies.get_mut(&d.writer).unwrap().pending = None;
        self.commit()
    }

    pub fn finish_delivery(
        &mut self,
        d: &Delivery,
        cleanup: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        self.require_agreement()?;
        self.verify_delivery(d)?;
        if !d.committed {
            let mut files = BTreeMap::new();
            let keys = self.keys(&d.parent);
            for key in &d.held {
                let value = d.previous.files.get(key).cloned().unwrap_or_else(|| {
                    if keys.contains(key.as_str()) {
                        Value::Pinned(d.previous.basis.clone())
                    } else {
                        Value::Missing
                    }
                });
                files.insert(key.clone(), value);
            }
            let copy = self.state.copies.get_mut(&d.writer).unwrap();
            let id = if files.is_empty() {
                d.source.clone()
            } else {
                observation(&d.writer, &d.source)
            };
            copy.view = View {
                id,
                basis: d.selection.clone(),
                files,
            };
            copy.pending.as_mut().unwrap().committed = true;
            self.commit()?;
        }
        cleanup()?;
        self.check_root()?;
        self.state.copies.get_mut(&d.writer).unwrap().pending = None;
        self.commit()
    }

    /// A pen save can race a partially installed page. Determine which
    /// exact physical predecessor it extends before completing or cancelling.
    pub fn continued_ink(&self, d: &Delivery, key: &str, after: &[u8]) -> io::Result<bool> {
        self.verify_delivery(d)?;
        let page = key.strip_suffix("/ink").ok_or_else(invalid)?;
        if d.committed
            || !d.keys.iter().any(|k| k == key)
            || self
                .file_saves_since(&d.source, &d.parent, key)
                .iter()
                .any(|id| self.log.kind(id) == Some("restore"))
        {
            return Err(invalid());
        }
        let parent = self.read(&d.parent, key)?;
        let installed = self.read(&d.source, key)?.ok_or_else(invalid)?;
        let overlay = format!("{page}/overlay");
        let shapes = self.read(&d.source, &overlay)?;
        if ink::appended_to(parent.as_deref(), &installed, after).is_none() {
            let prior = parent.as_deref().ok_or_else(invalid)?;
            if ink::erased_new(prior, &installed, after).is_none() {
                if shapes.is_some() || self.read(&d.parent, &overlay)?.is_some() {
                    return Err(invalid());
                }
                ink::extended_parent(prior, &installed, after).ok_or_else(invalid)?;
                return Ok(false);
            }
        }
        if let Some(shapes) = shapes {
            crate::overlay::reconcile_overlay(&installed, after, &shapes).ok_or_else(invalid)?;
        }
        Ok(true)
    }
}

#[test]
fn local_format_marker_retry_requires_a_held_install() {
    let writer = "editor";
    let mut view = View {
        id: observation(writer, "selected"),
        basis: Selection {
            tag: "selected".into(),
            have: vec![],
        },
        files: BTreeMap::new(),
    };
    let mut prior = view.basis.clone();
    prior.tag = "prior".into();
    view.files.insert("content".into(), Value::Exact(vec![]));
    view.files
        .insert("page/ink".into(), Value::Legacy(vec![], vec![]));
    assert!(!held_install(writer, &view));
    view.files
        .insert("metadata".into(), Value::Pinned(view.basis.clone()));
    assert!(!held_install(writer, &view));
    view.files.insert("metadata".into(), Value::Pinned(prior));
    assert!(held_install(writer, &view));
    assert!(!held_install("another", &view));
    view.files.remove("content");
    assert!(!held_install(writer, &view));
    view.files.insert("pdf".into(), Value::Missing);
    assert!(held_install(writer, &view));
}
