//! The encrypted checkpoint already has a sorted receipt for every save.
//! Browsing dates needs those receipts and the catalogue. Opening an old
//! drawing can then fetch the original edits, independently of pagination.
use super::*;
use std::ops::Bound::{Excluded, Unbounded};

const PAGE_SIZE: usize = 30;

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

    /// The first call pins the displayed selection outside this query.
    /// A late save can sort before the cursor but cannot enter a frozen view.
    pub fn page_history(&mut self, page: &str, version: &str, before: &str) -> R<PageHistory> {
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
        let mut changes = vec![];
        let mut blank = None;
        let mut check_background = true;
        for (rank, entry) in self.timeline.range::<Rank, _>((Unbounded, stop)).rev() {
            if !rank.in_set(&frozen) || entry.named_draft.is_some() {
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
