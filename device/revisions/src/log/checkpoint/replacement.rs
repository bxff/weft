//! A tablet may replace an obsolete summary from its local confirmed
//! originals. The summary itself never supplies a page or progress.
use super::*;

const INK: &str = "11111111-1111-1111-1111-111111111111/ink";
const OVERLAY: &str = "11111111-1111-1111-1111-111111111111/overlay";

fn empty() -> Log {
    Log::new(Vault::new(&[61; 16], &[62; 32]).unwrap())
}

#[derive(Clone, Copy, PartialEq)]
enum Retention {
    Reduced,
    Overlay,
    Pdf,
    Merged,
    MergedReduced,
}
use Retention::*;

fn publish(log: &mut Log, actor: u8, kind: &str, batch: Batch) -> Package {
    let packet = log
        .prepare(
            WriteContext::new(&[actor; 32], 1, (0, 0), u64::from(actor), 0),
            kind,
            batch,
        )
        .unwrap();
    log.receive(&packet.save, &packet.objects).unwrap();
    packet
}

fn prior(retention: Retention, origin: u8) -> Log {
    let mut raw = include_bytes!("../../../../../fixtures/format-origin.rm").to_vec();
    raw[0x17e..0x184].copy_from_slice(&[0, 0, 0x4f, 1, origin, 2]);
    let after = include_bytes!("../../../../../fixtures/format-origin-reopened.rm");
    let mut main = empty();
    let merged = matches!(retention, Merged | MergedReduced);
    let mut log = if merged {
        let mut first = Batch::default();
        first
            .put("title".into(), None, Some(b"main".to_vec()))
            .unwrap();
        publish(&mut main, 3, "edit", first);
        let mut draft = Log::new(Vault::new(&[63; 16], &[64; 32]).unwrap());
        publish(&mut draft, 4, "branch", main.fork("").unwrap());
        draft.link(&main).unwrap();
        draft
    } else {
        empty()
    };
    let mut independent = log.clone();
    for (n, before, page) in [
        (1, None, raw.as_slice()),
        (2, Some(raw.clone()), after.as_slice()),
    ] {
        let mut batch = Batch::default();
        let before = if merged { None } else { before };
        batch.put(INK.into(), before, Some(page.to_vec())).unwrap();
        if retention == Pdf && n == 1 {
            batch
                .put("pdf".into(), None, Some(b"%PDF-1.7\n%%EOF\n".to_vec()))
                .unwrap();
        }
        if matches!(retention, Overlay | Merged) && n == 1 {
            let shape = serde_json::json!({"shapes":[{
                "shapeId":"shape:label", "kind":"text", "props":{"text":"note"},
                "x":0, "y":1, "rotation":0, "coordinateSpace":"page", "rendered":[],
                "state":"live", "version":{"actor":"web","ts":1},
                "renderRevision":"r1", "browserIndex":"a1"
            }]});
            batch
                .put(OVERLAY.into(), None, Some(shape.to_string().into_bytes()))
                .unwrap();
        }
        if merged && n == 2 {
            // Both writers observe an entire native page on the same branch.
            let second = publish(&mut independent, n, "edit", batch);
            log.receive(&second.save, &second.objects).unwrap();
        } else {
            publish(&mut log, n, "edit", batch);
        }
    }
    if merged {
        let mut batch = Batch::default();
        main.include(&mut batch, &log, "", false, |_| Err(MISSING))
            .unwrap();
        publish(&mut main, 5, "merge", batch);
        log = main;
    }
    // Seal the exact historical native projection under the same signed
    // receipts. An overlay or PDF keeps original ink assignments in history
    // and only the old state hash depends on the old projection.
    assert_eq!(
        log.paths.contains_key(OVERLAY),
        matches!(retention, Overlay | Merged)
    );
    let old = include_bytes!("../../../../../fixtures/format-origin-v1.postcard");
    log.cache.borrow_mut().insert(
        INK.into(),
        delta::CacheRow {
            value: Cached::Page(postcard::from_bytes(old).unwrap()),
            overlay_checked: false,
            pen_run: None,
            emitted: None,
            #[cfg(unix)]
            image_free_digest: None,
        }.into(),
    );
    log
}

#[test]
fn stale_projection_can_be_replaced_but_never_resumed() {
    for retention in [Reduced, Overlay, Pdf, Merged, MergedReduced] {
        let source = prior(retention, 0xad);
        let (old, objects) = source.checkpoint(&[9; 32], 0).unwrap();
        let mut peer = empty();
        assert_eq!(
            peer.resume(&old.id, &objects),
            Err(if matches!(retention, Reduced | MergedReduced) {
                HISTORY
            } else {
                INVALID
            })
        );
        let PublicationSummary::Obsolete(selection) =
            peer.summary_for_publication(&old.id, &objects).unwrap()
        else {
            panic!("obsolete projection earned coverage");
        };
        assert_eq!(selection.have, source.have());
        assert_eq!(selection.tag, source.tag());
        assert_eq!(selection.check(&source), Ok(()));
        assert!(peer.versions().is_empty() && peer.have().is_empty());

        source.cache.borrow_mut().clear();
        let (new, objects) = source.checkpoint(&[9; 32], 0).unwrap();
        assert_eq!(
            peer.summary_for_publication(&new.id, &objects),
            Ok(PublicationSummary::Current {
                have: source.have(),
                tag: source.tag(),
                count: 2,
            })
        );
        assert_eq!(peer.versions(), source.versions());
        assert_eq!(peer.state_hash(), source.state_hash());
        let page = peer.read("", INK, |_| Err(INVALID)).unwrap().unwrap();
        assert_eq!(page.len(), 604);
        assert_eq!(
            page,
            source.read("", INK, |_| Err(INVALID)).unwrap().unwrap()
        );
        for key in [OVERLAY, "pdf"] {
            let expected = source.read("", key, |_| Err(INVALID)).unwrap();
            assert_eq!(peer.read("", key, |_| Err(INVALID)).unwrap(), expected);
        }
    }
}

#[test]
fn substituted_branch_commitment_cannot_authorize_full_or_subset_replacement() {
    let refused = |source: &Log| {
        // Each snapshot is independently signed, including the changed ID.
        let (old, objects) = source.checkpoint(&[9; 32], 0).unwrap();
        let mut peer = empty();
        let PublicationSummary::Obsolete(selection) =
            peer.summary_for_publication(&old.id, &objects).unwrap()
        else {
            panic!("obsolete projection earned coverage");
        };
        assert!(peer.versions().is_empty());
        selection
    };
    for retention in [Merged, MergedReduced] {
        let original = prior(retention, 0xad);
        let mut substituted = original.clone();
        let rank = original.paths[INK].keys().next().unwrap();
        let origin = (rank.stream.clone(), rank.writer.clone(), rank.seq);
        let (_, id) = substituted.origins.get_mut(&origin).unwrap();
        assert_ne!(id, &"ab".repeat(32));
        *id = "ab".repeat(32);
        assert_eq!(original.tag(), substituted.tag());
        let good = refused(&original);
        let wrong = refused(&substituted);
        // Reduced pages carry no native history to reveal a missing row.
        let missing = (retention == MergedReduced).then(|| {
            substituted.origins.remove(&origin);
            refused(&substituted)
        });
        let mut confirmed = original.clone();
        confirmed.cache.borrow_mut().clear();
        for subset in [false, true] {
            if subset {
                let mut next = Batch::default();
                next.put("next".into(), None, Some(b"later".to_vec()))
                    .unwrap();
                publish(&mut confirmed, 6, "edit", next);
                assert_ne!(confirmed.tag(), original.tag());
            }
            assert_eq!(good.check(&confirmed), Ok(()));
            assert_eq!(wrong.check(&confirmed), Err(INVALID));
            if let Some(missing) = &missing {
                assert_eq!(missing.check(&confirmed), Err(INVALID));
            }
        }
    }
}

#[test]
fn merged_originals_require_their_main_publications_and_source_origins() {
    let source = prior(Merged, 0xad);
    assert_eq!(source.paths[INK].len(), 2);
    for (rank, row) in &source.paths[INK] {
        assert!(!source.timeline.contains_key(rank));
        assert!(matches!(&row.data, Change::Native(edit) if edit.original().is_some()));
        assert_eq!(row.publications.len(), 1);
        assert_eq!(
            source.timeline[row.publications.first().unwrap()].kind,
            "merge"
        );
    }
    // Damage exactly one of the two inherited inputs. A second original
    // with intact provenance must not justify the whole projection.
    for damage in ["origin", "publication", "receipt", "key"] {
        let mut broken = source.clone();
        let (rank, row) = broken
            .paths
            .get_mut(INK)
            .unwrap()
            .iter_mut()
            .next()
            .unwrap();
        let mut publisher = row.publications.first().unwrap().clone();
        match damage {
            "origin" => {
                broken
                    .origins
                    .remove(&(rank.stream.clone(), rank.writer.clone(), rank.seq));
            }
            "publication" => row.publications.clear(),
            "receipt" => {
                publisher.seq += 1;
                row.publications = BTreeSet::from([publisher]);
            }
            "key" => broken
                .timeline
                .get_mut(&publisher)
                .unwrap()
                .changed
                .retain(|key| key != INK),
            _ => unreachable!(),
        }
        let (old, objects) = broken.checkpoint(&[9; 32], 0).unwrap();
        let mut peer = empty();
        assert_eq!(
            peer.summary_for_publication(&old.id, &objects),
            Err(INVALID),
            "{damage}"
        );
        assert!(peer.versions().is_empty());
    }
}

#[test]
fn invalid_receipts_and_missing_objects_cannot_authorize_replacement() {
    for retention in [Reduced, Overlay, Pdf, Merged] {
        let mut source = prior(retention, 0xad);
        let sig = source
            .timeline
            .values()
            .next_back()
            .unwrap()
            .signature
            .clone();
        source.timeline.values_mut().next().unwrap().signature = sig;
        let (old, objects) = source.checkpoint(&[9; 32], 0).unwrap();
        let mut peer = empty();
        assert!(peer.summary_for_publication(&old.id, &objects).is_err());
        assert_eq!(
            peer.summary_for_publication(&old.id, &Objects::new()),
            Err(MISSING)
        );
        let mut source = prior(retention, 0xad);
        source.origins.clear();
        let (old, objects) = source.checkpoint(&[9; 32], 0).unwrap();
        assert_eq!(
            peer.summary_for_publication(&old.id, &objects),
            Err(INVALID)
        );
        assert!(peer.versions().is_empty());
    }
}

#[test]
fn an_overlay_alone_cannot_excuse_a_state_mismatch() {
    // At clock 300 the closing command is valid. The cached projection
    // for 301 deliberately supplies an unrelated, incorrect signed hash.
    let source = prior(Overlay, 0xac);
    let (old, objects) = source.checkpoint(&[9; 32], 0).unwrap();
    let mut peer = empty();
    assert_eq!(
        peer.summary_for_publication(&old.id, &objects),
        Err(INVALID)
    );
    assert!(peer.versions().is_empty());
}

#[test]
fn rotation_verifies_an_old_checkpoint_with_its_own_hash_key() {
    for valid in [true, false] {
        let mut log = empty();
        let mut edit = Batch::default();
        edit.put("title".into(), None, Some(b"before rotation".to_vec()))
            .unwrap();
        publish(&mut log, 1, "edit", edit);
        // The account-level generation and this book's key index need
        // not match. The encrypted object determines the original key.
        let (old, objects) = log.checkpoint(&[9; 32], 4).unwrap();
        let mut reader = empty();
        reader.resume(&old.id, &objects).unwrap();
        let vault = Vault::from_hex(
            &log.scope(),
            &format!(
                "{}.{}{}",
                hex::encode([62; 32]),
                log.tag(),
                hex::encode([64; 32])
            ),
        )
        .unwrap();
        log.adopt_verified_vault(vault.clone()).unwrap();
        assert_eq!(log.tag(), reader.tag());
        assert_ne!(log.state_hash().unwrap(), reader.state_hash().unwrap());
        let mut fresh = Log::new(vault);
        assert!(fresh.resume(&old.id, &objects).is_err());
        let mut damaged = objects.clone();
        if !valid {
            *damaged.get_mut(&old.id).unwrap().last_mut().unwrap() ^= 1;
            assert!(fresh.summary_for_publication(&old.id, &damaged).is_err());
            continue;
        }
        let PublicationSummary::Obsolete(proof) =
            fresh.summary_for_publication(&old.id, &objects).unwrap()
        else {
            panic!("checkpoint sealed before rotation earned coverage")
        };
        assert!(fresh.versions().is_empty());
        assert!(
            proof.check(&reader).is_err(),
            "a reduced prefix cannot verify itself"
        );
        proof.check(&log).unwrap();
        let (rebuilt, objects) = log.checkpoint(&[10; 32], 5).unwrap();
        fresh.resume(&rebuilt.id, &objects).unwrap();
        assert_eq!(fresh.state_hash(), log.state_hash());
        assert_eq!(fresh.versions(), log.versions());
    }
}

#[test]
fn restoring_a_page_written_before_the_native_formatter_ran() {
    for direction in [0, 1] {
        let mut original = include_bytes!("../../../../../fixtures/format-origin.rm").to_vec();
        if direction == 1 {
            original[0x17e..0x184].copy_from_slice(&[0, 0, 0x4f, 1, 0xad, 2]);
        }
        let saved = include_bytes!("../../../../../fixtures/format-origin-reopened.rm");
        let mut log = empty();
        let mut first = Batch::default();
        first.put(INK.into(), None, Some(original.clone())).unwrap();
        let id = publish(&mut log, 1, "edit", first).save.commitment;
        let mut second = Batch::default();
        second
            .put(INK.into(), Some(original.clone()), Some(saved.to_vec()))
            .unwrap();
        publish(&mut log, 2, "edit", second);
        let page = &INK[..36];
        let live = log.read("", INK, |_| Err(MISSING)).unwrap().unwrap();
        assert_eq!(live.len(), 604);
        assert_eq!(
            log.read(&id, INK, |_| Err(MISSING)).unwrap().unwrap(),
            original
        );
        assert!(
            ink::native_hash(&original).is_some(),
            "native hash direction {direction}"
        );
        assert!(
            ink::recorded_restore(&live, &original, [23; 16], [24; 32], None).is_some(),
            "recorded restore direction {direction}"
        );
        log.restore(&id, page, |_| Err(MISSING)).unwrap();
    }
}
