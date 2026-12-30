//! An annotation made against a superseded PDF stays readable at its save.
//! A concurrent file replacement cannot transplant it onto different paper.
use super::*;

pub(super) fn page_key(key: &str) -> bool {
    key.split_once('/')
        .is_some_and(|(page, _)| crate::catalogue::uuid(page.strip_prefix("page-").unwrap_or(page)))
}

impl Log {
    // A change installed before a replacement travels with the author's
    // reviewed state. A change made after it saw the new file. A third
    // possibility is an offline change concurrent with the replacement.
    // HLC alone cannot tell these cases apart. Compare observed positions.
    fn other_paper<'a>(
        &'a self,
        have: Option<&[Have]>,
        hidden: &mut Vec<(&'a Rank, &'a Receipt)>,
    ) -> R<Vec<Have>> {
        let mut separate = Vec::new();
        for name in ["pdf", "epub"] {
            let Some(path) = self.paths.get(name) else {
                continue;
            };
            if path.len() < 2 {
                continue;
            }
            let digest = |row: &Located| match &row.data {
                Change::File(f) => Some(f.digest()),
                _ => None,
            };
            // A later replacement may have downloaded a held annotation
            // without ever installing it. Work back through the paper each
            // replacement actually saw. The first change from A to B still
            // separates A's offline marks when B is later replaced by C.
            // A save can acknowledge a migrated branch without applying
            // that branch's files. Keep the selected domain on every hop.
            let rows = || path.values().rev().filter(|entry| entry.visible(have));
            let mut before = have;
            for current in rows() {
                if !current.visible(before) {
                    continue;
                }
                let Some(boundary) = current.publications.iter().find(|p| {
                    have.is_none_or(|h| p.in_set(h)) && before.is_none_or(|h| p.in_set(h))
                }) else {
                    break;
                };
                let base = &self.timeline.get(boundary).ok_or(MISSING)?.seen;
                let previous = rows().find(|v| v.visible(Some(base)));
                if previous.is_none() {
                    break;
                }
                if previous.map(digest) != Some(digest(current)) {
                    for (rank, receipt) in &self.timeline {
                        if rank == boundary
                            || rank.in_set(base)
                            || boundary.in_set(&receipt.seen)
                            || before.is_some_and(|h| !rank.in_set(h))
                            || receipt.named_draft.is_some()
                            || !receipt.changed.iter().any(|k| annotation(k).is_some())
                        {
                            continue;
                        }
                        // Two writers can install the same new PDF. A mark
                        // drawn on either installation belongs on those bytes.
                        if rows()
                            .find(|v| {
                                v.publications.contains(rank) || v.visible(Some(&receipt.seen))
                            })
                            .is_some_and(|v| digest(v) == digest(current))
                        {
                            continue;
                        }
                        inventory::add(&mut separate, &rank.writer, rank.seq);
                        if cfg!(unix) && have.is_none() {
                            hidden.push((rank, receipt));
                        }
                    }
                }
                before = Some(base);
            }
        }
        Ok(separate)
    }

    // Check both sources of a background change. A catalogue can retire a
    // page or redirect it to another sheet without replacing the PDF at all.
    // Only simultaneous edits are at risk. An observed mark was already
    // part of the layout chosen by the device that changed it.
    fn other_sheets(
        &self,
        have: Option<&[Have]>,
        held: &BTreeMap<Rank, BTreeSet<String>>,
    ) -> R<BTreeMap<String, Vec<Have>>> {
        let mut hidden = BTreeMap::<String, Vec<Have>>::new();
        let Some(path) = self.paths.get("content").filter(|p| p.len() > 1) else {
            return Ok(hidden);
        };
        let mut candidates = BTreeSet::new();
        for value in path.values().filter(|v| v.visible(have)) {
            if matches!(&value.data,Change::Fields(f) if !f.changes_sheet()) {
                continue;
            }
            candidates.extend(
                value
                    .publications
                    .iter()
                    .filter(|r| have.is_none_or(|h| r.in_set(h))),
            );
        }
        for boundary in candidates {
            if held.contains_key(boundary) {
                continue;
            }
            let prior = &self.timeline.get(boundary).ok_or(MISSING)?.seen;
            if !path.values().any(|v| v.visible(Some(prior))) {
                continue;
            }
            // Ignore a change to another page, even if a later save the
            // author reviewed eventually changes this one too.
            let mut delta = None;
            for (rank, receipt) in &self.timeline {
                if rank == boundary
                    || rank.in_set(prior)
                    || boundary.in_set(&receipt.seen)
                    || have.is_some_and(|h| !rank.in_set(h))
                    || receipt.named_draft.is_some()
                {
                    continue;
                }
                let mut ids = receipt
                    .changed
                    .iter()
                    .filter_map(|key| annotation(key))
                    .peekable();
                if ids.peek().is_none() {
                    continue;
                }
                if delta.is_none() {
                    let mut after = missing(prior, &self.archived)?;
                    let Some(old) = self.sheets(Some(&after))? else {
                        break;
                    };
                    inventory::add(&mut after, &boundary.writer, boundary.seq);
                    let Some(new) = self.sheets(Some(&after))? else {
                        break;
                    };
                    delta = Some((old, new, after));
                }
                let Some((old, new, after)) = &delta else {
                    continue;
                };
                let mut affected = ids.filter(|id| old.get(*id) != new.get(*id)).peekable();
                if affected.peek().is_none() {
                    continue;
                }
                // Compare only the two concurrent observations. A later
                // deliberate remap can see and keep their joined marks.
                let seen = missing(&self.selection(&receipt.id)?, &self.archived)?;
                let Some(source) = self.sheets(Some(&seen))? else {
                    continue;
                };
                let pair = inventory::union(&seen, after);
                let Some(resolved) = self.sheets(Some(&pair))? else {
                    continue;
                };
                for id in affected {
                    if source.contains_key(id) && source.get(id) != resolved.get(id) {
                        inventory::add(
                            hidden.entry(id.to_owned()).or_default(),
                            &rank.writer,
                            rank.seq,
                        );
                    }
                }
            }
        }
        Ok(hidden)
    }

    fn sheets(&self, have: Option<&[Have]>) -> R<Option<Sheets>> {
        let delta::Cached::File(delta::File::Inline(raw)) = self.view("content", have)? else {
            return Ok(None);
        };
        let Ok(doc) = serde_json::from_slice(&raw) else {
            return Ok(None);
        };
        let Some(pages) = crate::catalogue::layout(&doc) else {
            return Ok(None);
        };
        let kind = crate::catalogue::document_kind(&doc).ok_or(UNREADABLE)?;
        // The order of blank notebook pages has no effect on the paper.
        Ok(Some(
            pages
                .into_iter()
                .map(|(id, sheet)| {
                    let paper = match kind {
                        "notebook" => Paper::Blank,
                        "epub" => Paper::Epub(sheet),
                        _ => Paper::Pdf(sheet),
                    };
                    (id.to_owned(), paper)
                })
                .collect(),
        ))
    }

    pub(super) fn paper_scope(&self, have: Option<&[Have]>) -> R<std::sync::Arc<Scope>> {
        if have.is_none() {
            if let Some(cached) = self.paper.get() {
                return Ok(cached.clone());
            }
        }
        let layout = self.held_layout(have)?;
        let mut hidden = Vec::new();
        let mut scope = Scope {
            files: self.other_paper(have, &mut hidden)?,
            sheets: self.other_sheets(have, &layout)?,
            layout,
            ..Default::default()
        };
        // A deleted ink file ends the page's lifetime even when a later
        // catalogue reuses the same UUID and the same background.
        if !self.removals.is_empty() {
            // A checkpoint can collapse the entire page into one native
            // value. Its receipts still identify the original publications.
            let mut changes = BTreeMap::<_, Vec<_>>::new();
            for (at, entry) in &self.timeline {
                if entry.named_draft.is_some() || have.is_some_and(|h| !at.in_set(h)) {
                    continue;
                }
                for page in entry.changed.iter().filter_map(|key| annotation(key)) {
                    changes.entry(page).or_default().push((at, entry));
                }
            }
            for cut in self
                .removals
                .iter()
                .filter(|r| have.is_none_or(|h| r.in_set(h)))
            {
                let removed = &self.timeline[cut];
                for file in &removed.removed {
                    let Some(page) = file.strip_suffix("/ink") else {
                        continue;
                    };
                    let Some(entries) = changes.get(page) else {
                        continue;
                    };
                    // A removal with no prior ink does not retire a page.
                    if !entries.iter().any(|(at, e)| {
                        at.in_set(&removed.seen)
                            && e.changed.contains(file)
                            && !e.removed.contains(file)
                    }) && !self
                        .paths
                        .get(file)
                        .is_some_and(|p| p.values().any(|v| v.publications.is_empty()))
                    {
                        continue;
                    }
                    for &(at, entry) in entries {
                        if at == cut
                            || at.in_set(&removed.seen)
                            || cut.in_set(&entry.seen)
                            || entry.removed.contains(file)
                        {
                            continue;
                        }
                        inventory::add(
                            scope.sheets.entry(page.into()).or_default(),
                            &at.writer,
                            at.seq,
                        )
                    }
                }
            }
        }
        if !scope.files.is_empty() || !scope.sheets.is_empty() {
            let domain = match have {
                Some(held) => held.to_vec(),
                None => missing(&self.index.have, &self.archived)?,
            };
            let usable = missing(&domain, &scope.files)?;
            for (page, split) in &scope.sheets {
                scope.visible.insert(page.clone(), missing(&usable, split)?);
            }
            if !scope.files.is_empty() {
                scope.common = Some(usable)
            }
        }
        // A concurrent annotation can arrive without a native edit.
        // Keep it visible at its own save, separate from the restarted
        // page. Native edits must still pass the full replay checks.
        // Keep each split through later retirements, even after another
        // writer has acknowledged the detached save.
        for (key, cuts) in &self.restarts {
            let selection = scope.for_key(key).or(have);
            let page = key.strip_suffix("/ink").ok_or(INVALID)?;
            let mut detached = Vec::new();
            let hidden = |rank: &Rank, receipt: &Receipt| {
                selection.map_or(receipt.named_draft.is_some(), |h| !rank.in_set(h))
            };
            for cut in cuts {
                let restart = self.timeline.get(cut).ok_or(INVALID)?;
                if hidden(cut, restart) {
                    continue;
                }
                for (at, receipt) in &self.timeline {
                    if receipt.changed.contains(key)
                        || at.in_set(&restart.seen)
                        || cut.in_set(&receipt.seen)
                        || hidden(at, receipt)
                        || !receipt.changed.iter().any(|k| annotation(k) == Some(page))
                    {
                        continue;
                    }
                    inventory::add(&mut detached, &at.writer, at.seq);
                }
            }
            if !detached.is_empty() {
                let visible = match selection {
                    Some(have) => missing(have, &detached)?,
                    None => missing(&missing(&self.index.have, &self.archived)?, &detached)?,
                };
                scope.visible.insert(page.to_owned(), visible);
                let hidden = scope.sheets.entry(page.to_owned()).or_default();
                *hidden = inventory::union(hidden, &detached);
            }
        }
        if let Some(prefix) = &self.prefix {
            for name in prefix.values.keys() {
                // A late retirement can split ink that a checkpoint combined.
                let visible = scope.for_key(name);
                if let Some(selection) = visible {
                    if self.cuts_prefix(prefix, selection)? {
                        scope.expand.insert(name.clone());
                        continue;
                    }
                }
                // An archive append must verify the original signed inputs
                // even when the checkpoint predates the append. A later
                // removal ends that page lifetime and drops the prefix.
                if !name.ends_with("/ink") {
                    continue;
                }
                let path = self.paths.get(name).ok_or(INVALID)?;
                let (removed, restart) = delta::page_boundaries(
                    path.iter().filter(|(_, v)| v.visible(visible.or(have))),
                );
                if restart.is_some()
                    && removed.is_none_or(|r| prefix.last.get(name).is_some_and(|p| r < p))
                {
                    scope.expand.insert(name.clone());
                }
            }
        }
        // File replacements exclude a publication across the whole file.
        // For the journal's page checks also index the pages it actually
        // touched. Do this after building the shared selection so a split
        // never needs another full inventory per page.
        for (rank, receipt) in hidden {
            for page in receipt.changed.iter().filter_map(|key| annotation(key)) {
                inventory::add(
                    scope.sheets.entry(page.into()).or_default(),
                    &rank.writer,
                    rank.seq,
                );
            }
        }
        let scope = std::sync::Arc::new(scope);
        if have.is_none() {
            let _ = self.paper.set(scope.clone());
        }
        Ok(scope)
    }

    pub fn can_merge_page(&self, version: &str, page: &str) -> R<bool> {
        self.same_pages(version, Some(page))
    }

    pub fn can_merge_order(&self, version: &str) -> R<bool> {
        self.same_pages(version, None)
    }

    // A text rebase and layout decisions depend on the page the editor saw.
    // Check intervening retirements even when both endpoints have the same
    // UUID and paper, or a checkpoint collapsed the ink.
    fn same_pages(&self, version: &str, page: Option<&str>) -> R<bool> {
        if self.receipt(version).is_ok_and(|r| r.named_draft.is_some()) {
            return Ok(false);
        }
        let Some(observed) = self.selected(version)? else {
            return Ok(true);
        };
        let affected = |id: &str| page.is_none_or(|p| p == id);
        for at in self.removals.iter().filter(|at| !at.in_set(&observed)) {
            let removed = &self.timeline.get(at).ok_or(MISSING)?.removed;
            if removed
                .iter()
                .any(|f| f.strip_suffix("/ink").is_some_and(affected))
            {
                return Ok(false);
            }
        }
        // A restart preserves the page UUID and its paper. Never rebase a
        // stale editor's text, name or ordering onto that new assignment.
        if !self.restarts.is_empty() {
            let current = self.paper_scope(None)?;
            let earlier = self.paper_scope(Some(&observed))?;
            if self.restarts.keys().any(|key| {
                let before = Some(earlier.for_key(key).unwrap_or(&observed));
                let now = current.for_key(key);
                key.strip_suffix("/ink").is_some_and(affected)
                    && (self.unshared_restart(key, now, self, before)
                        || self.unshared_restart(key, before, self, now))
            }) {
                return Ok(false);
            }
        }
        let Some(path) = self.paths.get("content") else {
            return Ok(true);
        };
        for value in path.values().filter(|v| v.visible(None)) {
            if matches!(&value.data, Change::Fields(f) if !f.changes_sheet()) {
                continue;
            }
            for at in &value.publications {
                if at.in_set(&observed) || at.in_set(&self.archived) {
                    continue;
                }
                let mut seen =
                    missing(&self.timeline.get(at).ok_or(MISSING)?.seen, &self.archived)?;
                let Some(old) = self.sheets(Some(&seen))? else {
                    continue;
                };
                inventory::add(&mut seen, &at.writer, at.seq);
                let new = self.sheets(Some(&seen))?;
                if old.iter().any(|(id, sheet)| {
                    affected(id) && new.as_ref().and_then(|s| s.get(id)) != Some(sheet)
                }) {
                    return Ok(false);
                }
            }
        }
        Ok(true)
    }

    #[cfg(unix)]
    pub(crate) fn excluded_from_page(&self, page: &str) -> Option<&[Have]> {
        Some(
            self.paper
                .get()?
                .sheets
                .get(page)
                .map_or(&[], Vec::as_slice),
        )
    }

    pub fn separate_page(&self, id: &str, page: &str) -> R<bool> {
        let rank = self.ids.get(id).ok_or(MISSING)?;
        Ok(self.paper_scope(None)?.hides(page, rank))
    }

    pub fn separate(&self) -> R<Vec<String>> {
        let scope = self.paper_scope(None)?;
        if scope.common.is_none() && scope.visible.is_empty() && scope.layout.is_empty() {
            return Ok(vec![]);
        }
        Ok(self
            .timeline
            .iter()
            .filter(|(rank, entry)| {
                scope.layout.contains_key(*rank)
                    || entry
                        .changed
                        .iter()
                        .filter_map(|k| annotation(k))
                        .any(|page| scope.hides(page, rank))
            })
            .map(|(_, receipt)| receipt.id.clone())
            .collect())
    }
}

#[derive(PartialEq)]
enum Paper {
    Blank,
    Pdf(i64),
    Epub(i64),
}
type Sheets = BTreeMap<String, Paper>;

pub(super) fn annotation(key: &str) -> Option<&str> {
    let (id, file) = key.split_once('/')?;
    let id = if file == "name" {
        id.strip_prefix("page-").unwrap_or(id)
    } else {
        id
    };
    crate::catalogue::uuid(id).then_some(id)
}

// A single save may contain marks for several pages. The page that moved
// must not strand a simultaneous edit to a different, unchanged sheet.
#[derive(Default)]
pub(super) struct Scope {
    pub(super) expand: BTreeSet<String>,
    pub(super) layout: BTreeMap<Rank, BTreeSet<String>>,
    files: Vec<Have>,
    sheets: BTreeMap<String, Vec<Have>>,
    common: Option<Vec<Have>>,
    visible: BTreeMap<String, Vec<Have>>,
}

impl Scope {
    pub(super) fn hides(&self, page: &str, rank: &Rank) -> bool {
        rank.in_set(&self.files)
            || self.sheets.get(page).is_some_and(|s| rank.in_set(s))
            || self
                .layout
                .get(rank)
                .is_some_and(|pages| pages.contains(page))
    }
    pub(super) fn for_key(&self, name: &str) -> Option<&[Have]> {
        let id = annotation(name)?;
        self.visible
            .get(id)
            .or(self.common.as_ref())
            .map(Vec::as_slice)
    }
}
