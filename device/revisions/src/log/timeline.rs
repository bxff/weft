//! The encrypted checkpoint already has a sorted receipt for every save.
//! Browsing dates needs those receipts and the catalogue. Opening an old
//! drawing can then fetch the original edits, independently of pagination.
use super::*;
use std::ops::Bound::{Excluded, Unbounded};

const PAGE_SIZE: usize = 30;

pub(super) const POINT: &str = "origin/point";
const GROUP_ABOVE: usize = 1_000;

// The v1 writer gave every op in one database transaction the same
// timestamp. The exporter recorded a separate revision for each op.
// Other uses of origin/point, including notebook copies, are unrelated.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Origin<'a> {
    document: &'a str,
    page: &'a str,
    floor: u64,
    #[serde(borrow)]
    point: Operation<'a>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Operation<'a> {
    kind: &'a str,
    seq: u64,
    ts: u64,
    author: &'a str,
}

impl<'a> Origin<'a> {
    fn read(row: &'a Located, rank: &Rank, page: &str) -> Option<Self> {
        let Change::File(delta::File::Inline(bytes)) = &row.data else {
            return None;
        };
        if !row.publications.contains(rank) {
            return None;
        }
        let origin: Self = serde_json::from_slice(bytes).ok()?;
        (origin.page == page
            && crate::catalogue::uuid(origin.document)
            && origin.point.kind == "op"
            && !origin.point.author.is_empty()
            && origin.point.ts <= MAX_SEQ
            && origin.point.seq > origin.floor
            && origin.point.seq <= MAX_SEQ)
            .then_some(origin)
    }

    fn follows(&self, previous: &Self) -> bool {
        self.document == previous.document
            && self.floor == previous.floor
            && self.point.author == previous.point.author
            && self.point.ts == previous.point.ts
            && self.point.seq == previous.point.seq + 1
    }
}

// One frozen selection only. Store skipped ranges, never page bodies or
// synthetic IDs. The ordinary cursor and prefix tags still name real saves.
#[derive(Clone)]
pub(super) struct PointGroups {
    page: String,
    frozen: Vec<Have>,
    skip: Vec<Have>,
}

fn point_candidate(entry: &Receipt, ink: &str, overlay: &str) -> bool {
    entry.kind == "import"
        && !entry.legacy.is_empty()
        && entry.owner.is_some()
        && entry.intent.is_none()
        && entry.named_draft.is_none()
        && entry.removed.is_empty()
        && entry.changed.iter().any(|key| key == POINT)
        && entry
            .changed
            .iter()
            .all(|key| key == POINT || key == ink || key == overlay)
}

#[derive(Serialize)]
pub struct PageSave {
    pub version: String,
    pub writer: String,
    pub time: u64,
    pub clock: Clock,
    pub restored: Option<String>,
}

#[derive(Serialize)]
pub struct PageHistory {
    pub saves: Vec<PageSave>,
    pub before: Option<String>,
}

pub(super) struct Background {
    pub(super) content: Vec<u8>,
    pub(super) documents: [Option<[u8; 32]>; 2],
}

impl Log {
    // Checkpoints retain all catalogue and document assignments. Comparing
    // an external PDF only needs its digest, even when it is hundreds of MB.
    pub(super) fn background(&self, selected: &[Have]) -> R<Option<Background>> {
        let domain = missing(selected, &self.archived)?;
        let content = self.view("content", Some(&domain))?;
        let Some(content) = content.bytes(self, |_| Err(MISSING))? else {
            return Ok(None);
        };
        let digest = |name| {
            let value = self.view(name, Some(&domain))?;
            value.present().then(|| value.hash()).transpose()
        };
        Ok(Some(Background {
            content,
            documents: [digest("pdf")?, digest("epub")?],
        }))
    }

    // Old summaries sometimes kept only the final origin marker. Only
    // expand those summaries for a page that could benefit from grouping.
    #[cfg(any(test, target_arch = "wasm32"))]
    pub(super) fn history_needs_originals(&self, page: &str, version: &str) -> R<bool> {
        if self.base(POINT).is_none() || self.timeline.len() <= GROUP_ABOVE {
            return Ok(false);
        }
        let frozen = self.selection(version)?;
        let ink = format!("{page}/ink");
        let overlay = format!("{page}/overlay");
        Ok(self
            .timeline
            .iter()
            .filter(|(rank, entry)| {
                rank.in_set(&frozen)
                    && entry.changed.len() > 1
                    && point_candidate(entry, &ink, &overlay)
            })
            .nth(GROUP_ABOVE)
            .is_some())
    }

    fn group_points(
        &self,
        page: &str,
        frozen: &[Have],
        mask: &paper::Scope,
        points: &Path,
    ) -> PointGroups {
        let ink = format!("{page}/ink");
        let overlay = format!("{page}/overlay");
        let mut writers = BTreeMap::new();
        let mut previous: Option<(&Rank, Origin)> = None;
        let mut last_change = None;
        let mut count = 0;
        let mut skip = Vec::new();
        for (rank, entry) in &self.timeline {
            if !rank.in_set(frozen) {
                continue;
            }
            let origin = points
                .get(rank)
                .filter(|_| point_candidate(entry, &ink, &overlay) && !mask.hides(page, rank))
                .and_then(|row| Origin::read(row, rank, page));
            let (Some(origin), Some((branch, _))) = (origin, &entry.owner) else {
                previous = None;
                continue;
            };
            // Derive the migration identity once per writer, never per op.
            if !*writers.entry((&rank.writer, branch)).or_insert_with(|| {
                crate::legacy::migration_seed(&self.vault, branch, &rank.writer).is_ok()
            }) {
                previous = None;
                continue;
            }
            if !previous.as_ref().is_some_and(|(prior, op)| {
                prior.writer == rank.writer
                    && prior.seq + 1 == rank.seq
                    && prior.in_set(&entry.seen)
                    && origin.follows(op)
            }) {
                last_change = None;
            }
            previous = Some((rank, origin));
            // Marker-only no-ops can join two records from the same write.
            // They cannot displace the last actual page change.
            if entry.changed.len() > 1 {
                count += 1;
                if let Some(prior) = last_change.replace(rank) {
                    inventory::add(&mut skip, &prior.writer, prior.seq);
                }
            }
        }
        PointGroups {
            page: page.to_owned(),
            frozen: frozen.to_owned(),
            skip: if count > GROUP_ABOVE { skip } else { vec![] },
        }
    }

    /// The first call pins the displayed selection outside this query.
    /// A late save can sort before the cursor but cannot enter a frozen view.
    pub fn page_history(&mut self, page: &str, version: &str, before: &str) -> R<PageHistory> {
        self.page_entries(page, version, before, true)
    }

    // A saved address from an earlier listing can be inside a group.
    // Validate it against the same paper, branch, and frozen selection.
    // The first entry denotes the current page, never a restore target.
    #[cfg(any(test, target_arch = "wasm32"))]
    pub(super) fn prior_page_version(
        &mut self,
        page: &str,
        version: &str,
        source: &str,
    ) -> R<bool> {
        if source == version {
            return Ok(false);
        }
        let mut cursor = String::new();
        loop {
            let entries = self.page_entries(page, version, &cursor, false)?;
            if entries
                .saves
                .iter()
                .skip(usize::from(cursor.is_empty()))
                .any(|entry| entry.version == source)
            {
                return Ok(true);
            }
            let Some(next) = entries.before else {
                return Ok(false);
            };
            cursor = next;
        }
    }

    pub(super) fn page_entries(
        &mut self,
        page: &str,
        version: &str,
        before: &str,
        grouped: bool,
    ) -> R<PageHistory> {
        if !crate::catalogue::uuid(page) {
            return Err(INVALID);
        }
        let frozen = self.selection(version)?;
        if !missing(&frozen, &self.index.have)?.is_empty() {
            return Err(MISSING);
        }
        let later = missing(&self.index.have, &frozen)?;
        let current = self.background(&frozen)?.ok_or(MISSING)?;
        // The editor has already checked the current paper for separated
        // annotations. Only reuse that scope for the complete active log.
        // A frozen selection can differ after a late arrival.
        let mask = if later.is_empty() && self.archived.is_empty() && self.waiting.is_empty() {
            self.paper_scope(None)?
        } else {
            self.paper_scope(Some(&missing(&frozen, &self.archived)?))?
        };
        if let Some(points) = self
            .paths
            .get(POINT)
            .filter(|path| grouped && path.len() > GROUP_ABOVE)
        {
            if self
                .point_groups
                .as_ref()
                .is_none_or(|g| g.page != page || g.frozen != frozen)
            {
                self.point_groups = Some(self.group_points(page, &frozen, &mask, points));
            }
        }
        let stop = if before.is_empty() {
            Unbounded
        } else {
            let rank = self.ids.get(before).ok_or(MISSING)?;
            if !rank.in_set(&frozen) {
                return Err(INVALID);
            }
            Excluded(rank)
        };
        let ink = format!("{page}/ink");
        let overlay = format!("{page}/overlay");
        // A single merge can both forward a remap and carry an unrelated
        // local page turn. Index every published assignment once.
        let layouts: BTreeSet<_> = self
            .paths
            .get("content")
            .into_iter()
            .flat_map(|path| path.values())
            .filter(|v| !matches!(&v.data, Change::Fields(f) if !f.touches_layout(page)))
            .flat_map(|v| v.publications.iter())
            .collect();
        let skipped = self
            .point_groups
            .as_ref()
            .filter(|g| grouped && g.page == page && g.frozen == frozen)
            .map(|g| g.skip.as_slice());
        let mut changes = vec![];
        let mut blank = None;
        let mut check_background = true;
        for (rank, entry) in self.timeline.range::<Rank, _>((Unbounded, stop)).rev() {
            if !rank.in_set(&frozen)
                || entry.named_draft.is_some()
                || skipped.is_some_and(|ranges| rank.in_set(ranges))
            {
                continue;
            }
            let layout = layouts.contains(rank)
                || entry
                    .changed
                    .iter()
                    .any(|key| matches!(key.as_str(), "pdf" | "epub"));
            let touched = !mask.hides(page, rank)
                && entry
                    .changed
                    .iter()
                    .any(|key| key == &ink || key == &overlay);
            let fork = self.fork.as_ref().is_some_and(|(root, _)| root == rank);
            if !touched && !layout && !fork {
                continue;
            }
            let (mut have, mut tag) = self.index.through(&rank.stream, rank);
            if !later.is_empty() {
                have = missing(&have, &later)?;
                tag = self.fingerprint(&have)?;
            }
            if check_background {
                let Some(prior) = self.background(&have)? else {
                    break;
                };
                if prior.documents != current.documents
                    || crate::catalogue::same_background(
                        &prior.content,
                        &current.content,
                        std::iter::once(page),
                    )
                    .is_err()
                {
                    break;
                }
            }
            check_background = layout;
            let row = (rank, entry, tag, have);
            if touched || fork {
                blank = None;
                changes.push(row);
                if changes.len() > PAGE_SIZE {
                    break;
                }
            } else {
                // The unannotated PDF sheet is a real restore point. Ordinary
                // page navigation and unrelated catalogue updates are not.
                blank = Some(row);
            }
        }
        changes.extend(blank);
        let before = (changes.len() > PAGE_SIZE).then(|| changes[PAGE_SIZE - 1].1.id.clone());
        let mut saves = Vec::with_capacity(changes.len().min(PAGE_SIZE));
        for (rank, entry, tag, have) in changes.into_iter().take(PAGE_SIZE) {
            self.remembered.insert(tag.clone(), have);
            let restored = match &entry.intent {
                Some(Intent::Restore(at)) => Some(at.tag.clone()),
                _ => None,
            };
            saves.push(PageSave {
                version: tag,
                writer: rank.writer.clone(),
                time: entry.time,
                clock: rank.clock,
                restored,
            });
        }
        Ok(PageHistory { saves, before })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const PAGE: &str = "10000000-0000-0000-0000-000000000001";
    fn blank() -> Log {
        Log::new(Vault::new(&[3; 16], &[1; 32]).unwrap())
    }
    fn add(log: &mut Log, seed: u8, seq: u64, time: u64, b: Batch, kind: &str) -> Package {
        let package = log
            .prepare(
                crate::log::WriteContext::new(&[seed; 32], seq, (0, 0), time, 0),
                kind,
                b,
            )
            .unwrap();
        log.receive(&package.save, &package.objects).unwrap();
        package
    }
    fn signed_root(log: &mut Log) -> Package {
        let mut create = Batch::default();
        let catalogue = format!(r#"{{"fileType":"pdf","pages":["{PAGE}"]}}"#);
        create
            .put("content".into(), None, Some(catalogue.into_bytes()))
            .unwrap();
        create
            .put("pdf".into(), None, Some(b"original".to_vec()))
            .unwrap();
        add(log, 1, 1, 10, create, "edit")
    }

    // Use the same disposable migration writer as the signed restore fixture.
    fn imported_writer(vault: &Vault) -> R<([u8; 32], [u8; 32])> {
        use base64::{engine::general_purpose::STANDARD, Engine};
        let fixtures: BTreeMap<String, Vec<String>> =
            serde_json::from_str(include_str!("../../tests/fixtures/restore-v2.json")).unwrap();
        let packet = STANDARD.decode(&fixtures["siblings"][0]).unwrap();
        let mut importer = crate::legacy::Importer::new(vault.clone());
        importer.ingest(&Vault::id(&packet), &packet, false)?;
        let mut pair = None;
        importer.finish(0, |p| {
            pair = Some((
                p.save.legacy_origin(vault, &p.objects)?,
                crate::legacy::writer_seed(vault, &p.save, &p.objects)?,
            ));
            Ok(())
        })?;
        pair.ok_or(INVALID)
    }

    fn visible(log: &mut Log, pin: &str) -> R<Vec<String>> {
        let mut versions = Vec::new();
        let mut before = String::new();
        loop {
            let batch = log.page_history(PAGE, pin, &before)?;
            if batch.before.is_some() {
                assert_eq!(batch.saves.len(), PAGE_SIZE);
            }
            versions.extend(batch.saves.into_iter().map(|s| s.version));
            let Some(cursor) = batch.before else {
                return Ok(versions);
            };
            assert_ne!(cursor, before);
            before = cursor;
        }
    }

    #[test]
    fn complete_imported_writes_survive_pagination_late_delivery_and_checkpoints() -> R<()> {
        const OTHER: &str = "20000000-0000-0000-0000-000000000002";
        let vault = Vault::new(&[1; 16], &[2; 32])?;
        let (branch, seed) = imported_writer(&vault)?;
        let mut log = Log::new(vault);
        let mut ids = vec![signed_root(&mut log).save.commitment];
        let mut peer = log.clone();
        let overlay = format!("{PAGE}/overlay");
        let ink = format!("{PAGE}/ink");
        let mut mark = None;
        let mut point = None;
        for seq in 1..=1050_u64 {
            let mut edit = Batch::default();
            let alias = Vault::id(&seq.to_le_bytes());
            edit.import(&alias, branch, [1; 32])?;
            let mut origin = serde_json::json!({
                "document": OTHER, "page": PAGE, "floor": 0,
                "point": {"kind": "op", "seq": seq, "ts": seq.div_ceil(10), "author": "tablet"}
            });
            match seq {
                1002 => origin["point"]["author"] = "editor".into(),
                1003 => origin["point"]["kind"] = "snapshot".into(),
                1004 => origin["point"]["kind"] = "revert".into(),
                1005 => origin["page"] = OTHER.into(),
                1006 => origin["point"] = serde_json::Value::Null,
                1012 => origin["document"] = PAGE.into(),
                1015 => origin["floor"] = 3.into(),
                1022 => origin["point"]["ts"] = serde_json::Value::Null,
                1025 => origin["point"]["seq"] = 1023.into(),
                1032 => origin["point"]["extra"] = true.into(),
                1035 => edit.put("other".into(), None, Some(vec![3]))?,
                _ => {}
            }
            if seq != 1007 {
                let bytes = origin.to_string().into_bytes();
                edit.put(POINT.into(), point, Some(bytes.clone()))?;
                point = Some(bytes);
            }
            if seq == 1 {
                edit.put(
                    ink.clone(),
                    None,
                    Some(ink::empty_page(PAGE).ok_or(INVALID)?),
                )?;
            } else if seq != 1009 {
                let next =
                    format!(r#"{{"shapes":[],"tombstones":{{"a":{{"ts":{seq},"actor":"x"}}}}}}"#)
                        .into_bytes();
                edit.put(overlay.clone(), mark, Some(next.clone()))?;
                mark = Some(next);
            }
            // A consecutive run of unverified migration writers stays intact.
            let key = if (1042..=1044).contains(&seq) {
                &[17; 32]
            } else {
                &seed
            };
            let save = log.prepare(
                WriteContext::new(key, seq, log.clock(), 10 + seq, 0),
                "import",
                edit,
            )?;
            log.receive(&save.save, &save.objects)?;
            ids.push(save.save.commitment);
        }

        let pin = log.pin();
        let state = log.state_hash()?;
        let first = log.page_history(PAGE, &pin, "")?;
        let next = first.before.as_ref().ok_or(INVALID)?;
        let first_group = log.point_groups.as_ref().unwrap().skip.as_ptr();
        let second = log.page_history(PAGE, &pin, next)?;
        assert_eq!(
            log.point_groups.as_ref().unwrap().skip.as_ptr(),
            first_group
        );
        assert_eq!(second.saves.len(), PAGE_SIZE);
        // Ordinary writes include their complete page state. Every unknown
        // point and every break in sequence also keeps both surrounding ends.
        let mut ends = (1..=105).map(|i| i * 10).collect::<BTreeSet<_>>();
        ends.extend([
            0, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1011, 1012, 1014, 1015, 1021, 1022, 1024,
            1025, 1031, 1032, 1034, 1035, 1041, 1042, 1043, 1044,
        ]);
        let expected = ends
            .into_iter()
            .rev()
            .map(|i| log.until(&ids[i]))
            .collect::<R<Vec<_>>>()?;
        let shown = visible(&mut log, &pin)?;
        assert_eq!(shown.len(), expected.len());
        assert!(shown == expected);
        assert_eq!(log.state_hash()?, state);
        assert_eq!(log.versions(), ids);
        // A partial drawing stays available by its own original address.
        let intermediate = log.until(&ids[5])?;
        assert!(!shown.contains(&intermediate));
        assert!(log.prior_page_version(PAGE, &pin, &intermediate)?);
        assert!(!log.prior_page_version(PAGE, &pin, &pin)?);
        assert!(!log.prior_page_version(OTHER, &pin, &intermediate)?);
        assert!(!log.prior_page_version(PAGE, &ids[3], &intermediate)?);
        assert!(!log.prior_page_version(PAGE, &pin, &"e".repeat(64))?);
        assert!(visible(&mut log, &pin)? == expected);
        assert_eq!(
            log.read(&intermediate, &overlay, |_| Err(MISSING))?,
            log.read(&Vault::id(&5_u64.to_le_bytes()), &overlay, |_| Err(MISSING))?
        );
        assert!(log.read(&intermediate, &ink, |_| Err(MISSING))?.is_some());
        let short = log.page_history(PAGE, &ids[1000], "")?;
        assert_eq!(short.saves[1].version, log.until(&ids[999])?);
        assert!(visible(&mut log, &pin)? == expected);

        let (snapshot, objects) = log.checkpoint(&[11; 32], 0)?;
        let mut resumed = Log::new(log.vault().clone());
        resumed.resume(&snapshot.id, &objects)?;
        let mut old = resumed.clone();
        assert!(!resumed.history_needs_originals(PAGE, &pin)?);
        assert!(visible(&mut resumed, &pin)? == expected);
        assert!(resumed.prior_page_version(PAGE, &pin, &intermediate)?);
        assert!(!resumed.prior_page_version(OTHER, &pin, &intermediate)?);
        assert_eq!(resumed.tag(), pin);
        assert_eq!(resumed.state_hash()?, state);

        // A previous reader reduced all point assignments to the final file.
        let marker = old.view(POINT, None)?;
        let path = old.paths.get_mut(POINT).unwrap();
        let prefix = old.prefix.as_mut().unwrap();
        prefix.values.insert(POINT.into(), marker);
        prefix
            .first
            .insert(POINT.into(), path.first_key_value().unwrap().0.clone());
        prefix
            .last
            .insert(POINT.into(), path.last_key_value().unwrap().0.clone());
        path.clear();
        assert!(old.history_needs_originals(PAGE, &pin)?);
        assert!(!old.history_needs_originals(OTHER, &pin)?);
        assert!(!old.history_needs_originals(PAGE, &ids[1000])?);
        let selected = old.page_history(PAGE, &pin, "")?.saves[1].version.clone();
        assert_eq!(selected, log.until(&ids[1049])?);
        // Expanding the checkpoint changes the groups but not the selection.
        assert!(!shown.contains(&selected));
        assert!(log.prior_page_version(PAGE, &pin, &selected)?);
        let (reduced, files) = old.checkpoint(&[11; 32], 0)?;
        let mut reopened = Log::new(old.vault().clone());
        reopened.resume(&reduced.id, &files)?;
        assert!(reopened.history_needs_originals(PAGE, &pin)?);
        assert_eq!(reopened.tag(), pin);
        assert_eq!(reopened.state_hash()?, state);

        let mut late = Batch::default();
        late.put(
            overlay.clone(),
            None,
            Some(br#"{"shapes":[],"tombstones":{"late":{"ts":1,"actor":"b"}}}"#.to_vec()),
        )?;
        let late = add(&mut peer, 22, 1, 15, late, "edit");
        log.receive(&late.save, &late.objects)?;
        assert!(visible(&mut log, &pin)? == expected);
        let latest = log.pin();
        let after = visible(&mut log, &latest)?;
        assert!(after.contains(&log.until(&late.save.commitment)?));
        assert!(after.contains(&log.until(&ids[4])?) || after.contains(&log.until(&ids[5])?));
        let restore = log.restore(&intermediate, PAGE, |_| Err(MISSING))?;
        assert!(!restore.is_empty());
        add(&mut log, 23, 1, 2000, restore, "restore");
        let newest = log.pin();
        let rows = log.page_history(PAGE, &newest, "")?;
        assert_eq!(
            rows.saves[0].restored.as_deref(),
            Some(intermediate.as_str())
        );
        assert!(visible(&mut log, &pin)? == expected);
        Ok(())
    }

    #[test]
    fn restore_annotated_pdf_back_and_forth_through_a_virtual_blank() {
        let mut log = blank();
        signed_root(&mut log);
        let unmarked = log.pin();
        let key = format!("{PAGE}/ink");
        let mut a = Batch::default();
        let typed = include_bytes!("../../../../fixtures/ferrari-text-sizes-numbered.rm");
        a.put(key.clone(), None, Some(typed.to_vec())).unwrap();
        add(&mut log, 2, 1, 20, a, "edit");
        let annotated = log.pin();
        for (n, version) in [&unmarked, &annotated, &unmarked, &annotated]
            .into_iter()
            .enumerate()
        {
            let changes = log.restore(version, PAGE, |_| Err(MISSING)).unwrap();
            assert!(!changes.is_empty());
            add(&mut log, 3, n as u64 + 1, 30 + n as u64, changes, "restore");
            assert!(log.already_restored("", version, PAGE).unwrap());
            let data = log.read("", &key, |_| Err(MISSING)).unwrap().unwrap();
            assert!(ink::native_hash(&data).is_some());
            assert!(log.pending().is_empty());
        }
    }
    #[test]
    fn archived_annotation_can_be_restored_again_after_clearing_a_pdf_sheet() {
        let mut log = blank();
        let root = signed_root(&mut log);
        let unmarked = log.pin();
        let key = format!("{PAGE}/ink");
        let mut archive = blank();
        archive.receive(&root.save, &root.objects).unwrap();

        let typed = include_bytes!("../../../../fixtures/ferrari-text-sizes-numbered.rm");
        let mut draft = Batch::default();
        draft.import(&"1".repeat(64), [7; 32], [3; 32]).unwrap();
        draft.named_draft = Some("legacy".into());
        draft.put(key.clone(), None, Some(typed.to_vec())).unwrap();
        let archived = add(&mut archive, 4, 1, 20, draft, "import");
        log.receive(&archived.save, &archived.objects).unwrap();
        let pin = archived.save.commitment;

        // Two physical annotations with independent migration identities
        // cannot borrow the virtual blank exception.
        let mut physical = log.clone();
        let painted = include_bytes!("../../../../fixtures/ferrari-bridge-real-page.rm");
        let mut edit = Batch::default();
        edit.put(key.clone(), None, Some(painted.to_vec())).unwrap();
        add(&mut physical, 5, 1, 30, edit, "edit");
        assert_eq!(
            physical.restore(&pin, PAGE, |_| Err(MISSING)).err(),
            Some(UNREADABLE)
        );

        for (i, target) in [&pin, &unmarked, &pin, &unmarked].into_iter().enumerate() {
            let changes = log.restore(target, PAGE, |_| Err(MISSING)).unwrap();
            assert!(!changes.is_empty());
            add(&mut log, 7, i as u64 + 1, 40 + i as u64, changes, "restore");
            assert!(log.already_restored("", target, PAGE).unwrap());
            assert!(log.pending().is_empty());
        }
    }

    #[test]
    fn late_replacement_does_not_hide_a_frozen_annotation() {
        let mut log = blank();
        let root = signed_root(&mut log);
        let mut peer = blank();
        peer.receive(&root.save, &root.objects).unwrap();
        let mut annotation = Batch::default();
        annotation
            .put(
                format!("{PAGE}/ink"),
                None,
                Some(ink::empty_page(PAGE).unwrap()),
            )
            .unwrap();
        let mark = add(&mut log, 2, 1, 20, annotation, "edit");
        let original = log.pin();
        assert!(log.separate().unwrap().is_empty());
        let first = log.page_history(PAGE, &original, "").unwrap();
        assert_eq!(first.saves.len(), 2);

        // Arrives later but sorts before the mark, which belongs to the
        // original PDF. History on that earlier selection stays identical.
        let mut replacement = Batch::default();
        replacement
            .put(
                "pdf".into(),
                Some(b"original".to_vec()),
                Some(b"replacement".to_vec()),
            )
            .unwrap();
        let late = add(&mut peer, 3, 1, 15, replacement, "edit");
        log.receive(&late.save, &late.objects).unwrap();
        let current = log.pin();
        assert_eq!(log.separate().unwrap(), vec![mark.save.commitment]);
        let live = log.page_history(PAGE, &current, "").unwrap();
        assert_eq!(live.saves.len(), 1);
        assert_eq!(live.saves[0].time, 15);
        let frozen = log.page_history(PAGE, &original, "").unwrap();
        assert_eq!(
            serde_json::to_value(frozen).unwrap(),
            serde_json::to_value(first).unwrap()
        );
    }

    #[test]
    fn archived_pdf_is_not_a_live_boundary() {
        let mut log = blank();
        let root = signed_root(&mut log);
        let mut archive = blank();
        archive.receive(&root.save, &root.objects).unwrap();
        let ink = format!("{PAGE}/ink");
        let mut change = Batch::default();
        change
            .put(ink.clone(), None, Some(ink::empty_page(PAGE).unwrap()))
            .unwrap();
        let mark = add(&mut log, 2, 1, 20, change, "edit");
        let before = log.pin();
        let prior = log.page_history(PAGE, &before, "").unwrap();
        assert_eq!(prior.saves.len(), 2);
        let mut a = Batch::default();
        a.import(&"1".repeat(64), [7; 32], [3; 32]).unwrap();
        a.named_draft = Some("legacy".into());
        a.put(
            "pdf".into(),
            Some(b"original".to_vec()),
            Some(b"draft".to_vec()),
        )
        .unwrap();
        let file = add(&mut archive, 4, 1, 30, a, "import");
        log.receive(&file.save, &file.objects).unwrap();
        let after = log.pin();
        assert_eq!(
            log.read(&after, "pdf", |_| Err(MISSING)).unwrap().unwrap(),
            b"original"
        );
        assert_eq!(
            log.read(&file.save.commitment, "pdf", |_| Err(MISSING))
                .unwrap()
                .unwrap(),
            b"draft"
        );
        assert_eq!(
            log.file_hash(&after, &ink),
            log.file_hash(&mark.save.commitment, &ink)
        );
        assert!(log.separate().unwrap().is_empty());
        let next = log.page_history(PAGE, &after, "").unwrap();
        let frozen = log.page_history(PAGE, &before, "").unwrap();
        assert_eq!(next.saves.len(), prior.saves.len());
        assert_eq!(frozen.saves.len(), prior.saves.len());
        let mut draft = Log::new(Vault::new(&[4; 16], &[2; 32]).unwrap());
        add(&mut draft, 7, 1, 40, log.fork(&after).unwrap(), "branch");
        draft.link(&log).unwrap();
        assert_eq!(
            draft.read("", "pdf", |_| Err(MISSING)).unwrap().unwrap(),
            b"original"
        );
        assert_eq!(
            draft.file_hash("", &ink),
            log.file_hash(&after, &ink),
            "Main branch must inherit main ink"
        );
        let mut named = Log::new(Vault::new(&[7; 16], &[6; 32]).unwrap());
        add(
            &mut named,
            7,
            1,
            40,
            log.fork(&file.save.commitment).unwrap(),
            "branch",
        );
        named.link(&log).unwrap();
        assert_eq!(
            named.read("", "pdf", |_| Err(MISSING)).unwrap().unwrap(),
            b"draft"
        );
        assert_eq!(named.file_hash("", &ink).unwrap(), None);
        let mut change = Batch::default();
        change
            .put(
                "pdf".into(),
                Some(b"original".to_vec()),
                Some(b"next".to_vec()),
            )
            .unwrap();
        let current = add(&mut log, 1, 2, 50, change, "edit");
        assert!(includes(
            &log.selection(&current.save.commitment).unwrap(),
            &mark.save.writer,
            mark.save.seq
        ));
        assert!(
            log.separate().unwrap().is_empty(),
            "archived branch must not affect later observed Main replacement"
        );
        assert_eq!(
            log.file_hash("", &ink),
            log.file_hash(&mark.save.commitment, &ink)
        );
    }
    #[test]
    fn fresh_suffix_must_not_make_checkpoint_head_unreadable_offline() {
        let mut log = blank();
        let label = format!("page-{PAGE}/name");
        let mut create = Batch::default();
        let catalogue = format!(
            r#"{{"fileType":"notebook","formatVersion":2,"cPages":{{"pages":[{{"id":"{PAGE}","idx":{{"value":"aa"}}}}]}}}}"#
        );
        create
            .put("content".into(), None, Some(catalogue.into_bytes()))
            .unwrap();
        create
            .put(label.clone(), None, Some(b"Title".to_vec()))
            .unwrap();
        create
            .put(
                format!("{PAGE}/ink"),
                None,
                Some(ink::empty_page(PAGE).unwrap()),
            )
            .unwrap();
        let root = add(&mut log, 1, 1, 10, create, "edit");
        let mut archive = blank();
        archive.receive(&root.save, &root.objects).unwrap();
        let mut a = Batch::default();
        a.import(&"1".repeat(64), [7; 32], [3; 32]).unwrap();
        a.named_draft = Some("legacy".into());
        a.put(
            "metadata".into(),
            None,
            Some(br#"{"visibleName":"legacy"}"#.to_vec()),
        )
        .unwrap();
        let file = add(&mut archive, 4, 1, 30, a, "import");
        log.receive(&file.save, &file.objects).unwrap();
        let (snapshot, objects) = log.checkpoint(&[9; 32], 1).unwrap();
        let mut resumed = blank();
        resumed.resume(&snapshot.id, &objects).unwrap();
        let pin = resumed.pin();
        assert_eq!(
            resumed.keys_with_prefix(&pin, "page-").unwrap(),
            vec![label.clone()]
        );
        assert_eq!(
            resumed
                .read(&pin, &label, |_| Err(MISSING))
                .unwrap()
                .unwrap(),
            b"Title"
        );
        assert_eq!(resumed.have(), resumed.selection(&pin).unwrap());
        let mut suffix = Batch::default();
        suffix
            .put(
                "metadata".into(),
                None,
                Some(br#"{"visibleName":"suffix"}"#.to_vec()),
            )
            .unwrap();
        add(&mut resumed, 1, 2, 50, suffix, "edit");
        assert_eq!(
            resumed.keys_with_prefix("", "page-").unwrap(),
            vec![label.clone()]
        );
        assert_eq!(
            resumed.read("", &label, |_| Err(MISSING)).unwrap().unwrap(),
            b"Title"
        );
        let cp = resumed.prefix.as_ref().unwrap();
        assert!(cp.values.contains_key(&label));
        assert_eq!(cp.have, resumed.selection(&pin).unwrap());
        assert_eq!(
            resumed.keys_with_prefix(&pin, "page-").unwrap(),
            vec![label.clone()]
        );
        assert_eq!(
            resumed
                .read(&pin, &label, |_| Err(MISSING))
                .unwrap()
                .unwrap(),
            b"Title"
        );
    }

    #[test]
    fn restoring_named_archive_does_not_also_restore_main_with_equal_coverage() {
        let mut log = blank();
        let _root = signed_root(&mut log);
        let ink = format!("{PAGE}/ink");
        let mut a = Batch::default();
        let old_id = "1".repeat(64);
        a.import(&old_id, [7; 32], [3; 32]).unwrap();
        a.named_draft = Some("legacy".into());
        let mut mark = ink::empty_page(PAGE).unwrap();
        // One ballpoint stroke by the blank page's author.
        mark.extend(
            hex::decode(concat!(
                "53000000000002051f000b2f010e3f00004f000054000000006c3d000000",
                "031410000000240000000038000000000000004044000000005c1c000000",
                "0000803f000000000000080000800000803f000020410000080000806f010e"
            ))
            .unwrap(),
        );
        a.put(ink.clone(), None, Some(mark)).unwrap();
        let archived = add(&mut log, 4, 1, 30, a, "import");
        let main = log.pin();
        let draft = archived.save.commitment.as_str();
        assert_eq!(log.selection(&main), log.selection(draft));
        assert_eq!(log.file_hash(&main, &ink), Ok(None));
        assert_ne!(log.file_hash(draft, &ink), Ok(None));
        let changes = log.restore(draft, PAGE, |_| Err(MISSING)).unwrap();
        assert!(!changes.is_empty());
        add(&mut log, 5, 1, 40, changes, "restore");
        assert_ne!(log.file_hash("", &ink).unwrap(), None);
        assert!(log.already_restored("", draft, PAGE).unwrap());
        assert!(log.already_restored("", &old_id, PAGE).unwrap());
        assert!(!log.already_restored("", &main, PAGE).unwrap());
        assert!(!log
            .restore(&main, PAGE, |_| Err(MISSING))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn main_turn_always_uses_the_main_catalogue_after_archived_import() {
        const Q: &str = "20000000-0000-0000-0000-000000000002";
        let order = |p: &str, q: &str| {
            format!(r#"{{"fileType":"pdf","pages":["{p}","{q}"]}}"#).into_bytes()
        };
        for archived in [false, true] {
            let mut log = blank();
            let mut create = Batch::default();
            create
                .put("content".into(), None, Some(order(PAGE, Q)))
                .unwrap();
            create
                .put("pdf".into(), None, Some(b"original".to_vec()))
                .unwrap();
            add(&mut log, 1, 1, 10, create, "edit");
            if archived {
                let mut a = Batch::default();
                a.import(&"1".repeat(64), [7; 32], [3; 32]).unwrap();
                a.named_draft = Some("legacy".into());
                a.put("content".into(), Some(order(PAGE, Q)), Some(order(Q, PAGE)))
                    .unwrap();
                add(&mut log, 4, 1, 20, a, "import");
            }
            assert_eq!(
                log.read("", "content", |_| Err(MISSING)).unwrap(),
                Some(order(PAGE, Q))
            );
            let mut turn = Batch::default();
            turn.put(
                "metadata".into(),
                None,
                Some(br#"{"lastOpened":"888","lastOpenedPage":0}"#.to_vec()),
            )
            .unwrap();
            add(&mut log, 1, 2, 30, turn, "edit");
            let prior = log.pin();
            let mut move_pages = Batch::default();
            move_pages
                .put("content".into(), Some(order(PAGE, Q)), Some(order(Q, PAGE)))
                .unwrap();
            add(&mut log, 1, 3, 40, move_pages, "edit");
            let slot = |version: &str| {
                serde_json::from_slice::<serde_json::Value>(
                    &log.read(version, "metadata", |_| Err(MISSING))
                        .unwrap()
                        .unwrap(),
                )
                .unwrap()["lastOpenedPage"]
                    .as_i64()
            };
            assert_eq!(slot(&prior), Some(0));
            assert_eq!(slot(""), Some(1));
        }
    }
}
