//! Exercise the old editor index with today's sealed on-disk receipt.
use super::*;
use std::path::PathBuf;
use weft_revisions::Delivery;

const OTHER: &str = "00000000-1111-2222-3333-444444444446";

fn entry(page: &str, digest: &[u8], size: usize) -> Vec<u8> {
    let path = format!("{DOC}/{page}.rm");
    let mut entry = 3u32.to_be_bytes().to_vec();
    entry.extend((path.len() as u32).to_be_bytes());
    entry.extend(path.as_bytes());
    entry.extend(32u32.to_be_bytes());
    entry.extend(digest);
    entry.extend([0; 12]);
    entry.extend((size as u64).to_be_bytes());
    entry.extend(1u64.to_be_bytes());
    entry
}

// One editor load assigns the orientation register, then appends
// tombstones. A later save can coalesce those terminal erases.
fn loaded(indexed: &[u8], spans: &[u8]) -> Vec<u8> {
    let mut rest = indexed.strip_prefix(codec::HEADER).unwrap();
    let mut out = codec::HEADER.to_vec();
    while !rest.is_empty() {
        let before = rest;
        let block = codec::read_frame(&mut rest).unwrap();
        let mut row = before[..before.len() - rest.len()].to_vec();
        match block.header[3] {
            10 => row[9] += 1,
            13 => {
                row.extend([0x9c, 1, 9, 0, 0, 0, 0x1f, 0, 14, 0x2c, 1, 0, 0, 0, 2]);
                let size = row.len() as u32 - 8;
                row[..4].copy_from_slice(&size.to_le_bytes());
            }
            _ => {}
        }
        out.extend(row);
    }
    // The last visible pen of this recording is (1, 68).
    let mut at = 69;
    for &span in spans {
        out.extend([17, 0, 0, 0, 0, 1, 2, 5]);
        out.extend([0x1f, 0, 11, 0x2f, 1, at, 0x3f, 1, at - 1, 0x4f, 0, 0, 0x54]);
        out.extend(u32::from(span).to_le_bytes());
        at += span;
    }
    out
}

fn later_pen(installed: &[u8]) -> Vec<u8> {
    let indexed = recordings()[0];
    // Take the next actual pen in the recording. Its new ID
    // follows the two installed erase ranges in the current slot.
    let mut rest = installed.strip_prefix(codec::HEADER).unwrap();
    let mut slot = 0;
    while !rest.is_empty() {
        let row = codec::read_frame(&mut rest).unwrap();
        if row.header[3] == 5 {
            assert_eq!(row.payload[3], 0x2f);
            slot = row.payload[4];
        }
    }
    let mut pen = recordings()[1].strip_prefix(indexed).unwrap().to_vec();
    assert_eq!(&pen[11..17], &[0x2f, 1, 69, 0x3f, 1, 68]);
    pen[12..14].copy_from_slice(&[slot, 75]);
    pen[15..17].copy_from_slice(&[slot, 74]);
    [installed, &pen].concat()
}

const HELD: &str = "00000000-1111-2222-3333-444444444447";
const SHAPES: &[u8] = br#"{"shapes":[{"shapeId":"shape:group","kind":"group","props":{},"state":"live",
    "x":1,"y":2,"rotation":0,"renderRevision":"prior","version":{"ts":1,"actor":"web"},"rendered":[]}]}"#;
const FUTURE: &[u8] = b"reMarkable .lines file, version=9    ";
const RENAME: &[u8] = br#"{"type":"DocumentType","parent":"","visibleName":"New name","lastModified":"1700000002000"}"#;

struct Interrupted {
    _temporary: tempfile::TempDir,
    root: PathBuf,
    path: PathBuf,
    other: PathBuf,
    tree: PathBuf,
    key: String,
    installed: Vec<u8>,
    basis: Vec<u8>,
    sibling: Vec<u8>,
    original: Vec<u8>,
    held: Vec<u8>,
    delivery: Delivery,
    saves: Vec<String>,
}

#[derive(Clone, Copy, PartialEq)]
enum Case {
    Single,
    Reloaded,
    SignedBasis,
    Group,
    MissingBasis,
}

impl Interrupted {
    async fn start(case: Case) -> io::Result<Self> {
        Self::with_erases(case, 2, 4).await
    }

    async fn with_erases(case: Case, first: u8, second: u8) -> io::Result<Self> {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700))?;
        let native = root.join("native");
        fs::create_dir_all(native.join(DOC))?;
        fs::create_dir(root.join("history"))?;
        let path = native.join(format!("{DOC}/{PAGE}.rm"));
        let other = native.join(format!("{DOC}/{OTHER}.rm"));
        let tree = native.join(".tree");
        let key = format!("{PAGE}/ink");
        let sibling_key = format!("{OTHER}/ink");
        let indexed = recordings()[0];
        let split = loaded(indexed, &[first, second]);
        let mut compact = loaded(indexed, &[first + second]);
        if case == Case::Reloaded {
            // The editor opened the page once more before recording the
            // compact erase. The signed split page has the first load.
            increment_load(&mut compact);
        }
        let content = format!(r#"{{"fileType":"notebook","pages":["{PAGE}","{OTHER}","{HELD}"]}}"#);
        let mut log = open(&root)?;
        let initial = if case == Case::MissingBasis {
            split.clone()
        } else {
            loaded(indexed, &[first])
        };
        let mut prior = serde_json::from_str::<serde_json::Value>(&content)?;
        let mut overlay = br#"{"shapes":[]}"#.to_vec();
        if case == Case::SignedBasis {
            // xochitl refreshed the stored size after Weft patched the
            // digest. View state can advance without changing the sheets.
            prior["sizeInBytes"] = "9652".into();
            overlay = SHAPES.to_vec();
        }
        log.capture(
            LIVE,
            [
                Ok(("document".into(), DOC.as_bytes().to_vec())),
                Ok((
                    "content".into(),
                    if case == Case::SignedBasis {
                        serde_json::to_vec(&prior)?
                    } else {
                        content.as_bytes().to_vec()
                    },
                )),
                Ok(("metadata".into(), TITLE.to_vec())),
                Ok((key.clone(), initial)),
                Ok((format!("{PAGE}/overlay"), overlay)),
                Ok((sibling_key.clone(), indexed.to_vec())),
                Ok((format!("{HELD}/ink"), ink::empty_page(HELD).unwrap())),
            ],
            || Ok(()),
        )?;
        if case != Case::MissingBasis {
            log.capture(LIVE, [Ok((key.clone(), split))], || Ok(()))?;
        }
        log.confirm(&log.inventory())?;
        let basis = log.read("", &key)?.unwrap();
        log.attach(WRITER, Provenance::Editor, Some(&log.head(LIVE).unwrap()))?;
        let mut observed = vec![Ok((key.clone(), compact.clone()))];
        if case == Case::SignedBasis {
            observed.push(Ok(("content".into(), content.as_bytes().to_vec())));
        }
        log.capture(WRITER, observed, || Ok(()))?;
        if case == Case::SignedBasis {
            // A later delivery advances beyond the signed basis while
            // the editor has an independently coalesced file.
            log.capture(
                LIVE,
                [Ok((key.clone(), loaded(indexed, &[first, second, 1])))],
                || Ok(()),
            )?;
        }
        if case == Case::Group {
            log.capture(
                LIVE,
                [
                    Ok((sibling_key.clone(), recordings()[8].to_vec())),
                    Ok(("metadata".into(), RENAME.to_vec())),
                    Ok((format!("{HELD}/ink"), FUTURE.to_vec())),
                ],
                || Ok(()),
            )?;
        }
        log.confirm(&log.inventory())?;
        let delivery = log.delivery(WRITER, false)?.unwrap();
        let installed = log.read(&delivery.source, &key)?.unwrap();
        let original = log.read(&delivery.parent, &sibling_key)?.unwrap();
        let held = log.read(&delivery.parent, &format!("{HELD}/ink"))?.unwrap();
        let sibling = log.read(&delivery.source, &sibling_key)?.unwrap();
        assert_eq!(sibling != original, case == Case::Group);
        assert_eq!(
            basis != installed,
            matches!(case, Case::MissingBasis | Case::SignedBasis)
        );
        assert_ne!(installed, compact);
        assert!(log.verify_entry(&delivery.parent, &key, &compact)?);
        let saves = log.ids().cloned().collect::<Vec<_>>();
        assert_eq!(
            saves.len(),
            match case {
                Case::MissingBasis => 2,
                Case::Single | Case::Reloaded => 3,
                Case::Group | Case::SignedBasis => 4,
            }
        );
        fs::write(&path, &compact)?;
        fs::write(&other, &original)?;
        fs::write(native.join(format!("{DOC}/{HELD}.rm")), &held)?;
        fs::write(native.join(format!("{DOC}.content")), &content)?;
        fs::write(native.join(format!("{DOC}.metadata")), TITLE)?;
        let fixture = Self {
            _temporary: temp,
            root,
            path,
            other,
            tree,
            key,
            installed,
            basis,
            sibling,
            original,
            held,
            delivery,
            saves,
        };
        assert!(!fixture.recognized(&log));
        drop(log);
        fs::write(&fixture.tree, fixture.old())?;
        if case == Case::Group {
            // The largest replacement is second in publication order.
            // Installing the first must leave the second temp private.
            assert!(fixture.sibling.len() > fixture.installed.len());
            interrupt(&fixture.root, &fixture.key, &[]).await?;
            fixture.pending_intent()?;
            assert_eq!(fs::read(&fixture.tree)?, fixture.old());
            assert_eq!(fs::read(&fixture.path)?, fixture.installed);
            assert_eq!(fs::read(&fixture.other)?, fixture.original);
            let mut private = Vec::new();
            for entry in fs::read_dir(fixture.other.parent().unwrap())? {
                let entry = entry?;
                if entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(crate::store::DURABLE_TEMP_PREFIX)
                {
                    private.push(fs::read(entry.path())?);
                }
            }
            assert_eq!(private.as_slice(), [fixture.sibling.as_slice()]);
        }
        interrupt(&fixture.root, "before-index", &[]).await?;
        fixture.pending()?;
        assert_eq!(fs::read(&fixture.tree)?, fixture.old());
        assert!(fs::read(&fixture.path)? == fixture.installed);
        assert_eq!(
            fixture.recognized(&open(&fixture.root)?),
            !matches!(case, Case::MissingBasis | Case::SignedBasis)
        );
        Ok(fixture)
    }

    fn recognized(&self, log: &Journal) -> bool {
        let indexed = recordings()[0];
        log.matches_earlier_index(
            &self.delivery,
            DOC,
            &self.key,
            &Sha256::digest(indexed),
            indexed.len() as u64,
        )
    }

    fn pending_intent(&self) -> io::Result<()> {
        let log = open(&self.root)?;
        assert!(log.delivery(WRITER, true)?.as_ref() == Some(&self.delivery));
        assert!(log.ids().eq(&self.saves));
        Ok(())
    }

    fn pending(&self) -> io::Result<()> {
        self.pending_intent()?;
        assert!(fs::read(&self.other)? == self.sibling);
        Ok(())
    }

    fn index(&self, hash: &[u8], size: usize, other: &[u8]) -> Vec<u8> {
        let mut file = entry(OTHER, &Sha256::digest(other), self.original.len());
        file.extend(entry(PAGE, hash, size));
        file.extend(entry(HELD, &Sha256::digest(&self.held), self.held.len()));
        file.extend(b"other data");
        file
    }

    fn old(&self) -> Vec<u8> {
        let indexed = recordings()[0];
        self.index(&Sha256::digest(indexed), indexed.len(), &self.original)
    }

    async fn blocked(&self, probe: &mut Option<ReloadProbe>) -> io::Result<()> {
        let err = advance(&self.root, probe.as_ref().map(ReloadProbe::bus))
            .await
            .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::WouldBlock);
        if let Some(wire) = probe.as_mut() {
            wire.silent().await;
        }
        Ok(())
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn index_recovery_rechecks_the_entire_install_before_rename_and_reload() -> io::Result<()> {
    let mut probe = ReloadProbe::start().await;
    let f = Interrupted::start(Case::Group).await?;
    for path in [
        f.other.clone(),
        f.root.join("native").join(format!("{DOC}.content")),
        f.root.join("native").join(format!("{DOC}.metadata")),
    ] {
        for when in ["older-index-proof", "before-reload"] {
            let original = fs::read(&path)?;
            let mut saved = original.clone();
            saved.push(b' ');
            let replacement = saved.clone();
            let changed = path.clone();
            let hook = move |at: &str| {
                if when == at {
                    fs::write(&changed, &replacement).unwrap();
                }
            };
            fs::write(&f.tree, f.old())?;
            delivery::EDIT_DURING_INSTALL
                .scope(Box::new(hook), f.blocked(&mut probe))
                .await?;
            assert!(fs::read(&path)? == saved);
            if when == "older-index-proof" {
                assert_eq!(fs::read(&f.tree)?, f.old());
            }
            fs::write(&path, original)?;
            f.pending()?;
        }
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn index_recovery_waits_for_changed_evidence_after_a_bad_digest() -> io::Result<()> {
    let f = Interrupted::start(Case::SignedBasis).await?;
    let mut worker = Worker::default();
    let error = advance_with(&f.root, None, &mut worker).await.unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
    let hold = worker.failure.as_ref().unwrap();
    assert!(hold.index.is_some());
    assert!(hold.retry_at > tokio::time::Instant::now() + Duration::from_secs(60));
    assert!(hold.unchanged(&hold.input));
    let mut probe = ReloadProbe::start().await;
    let mut changed = f.old();
    changed.push(0);
    fs::write(&f.tree, changed)?;
    assert!(!hold.unchanged(&hold.input));
    fs::write(
        &f.tree,
        f.index(
            &Sha256::digest(&f.basis),
            recordings()[0].len(),
            &f.original,
        ),
    )?;
    advance_with(&f.root, probe.as_ref().map(ReloadProbe::bus), &mut worker).await?;
    assert!(worker.failure.is_none());
    if let Some(wire) = probe.as_mut() {
        wire.expect(DOC, &[&format!("{DOC}/{PAGE}.rm")]).await;
    }
    let log = open(&f.root)?;
    assert!(log.delivery(WRITER, true)?.is_none());
    assert!(log.ids().eq(&f.saves));
    Ok(())
}

fn increment_load(bytes: &mut [u8]) {
    let mut rest = bytes.strip_prefix(codec::HEADER).unwrap();
    while !rest.is_empty() {
        let start = bytes.len() - rest.len();
        if codec::read_frame(&mut rest).unwrap().header[3] == 10 {
            bytes[start + 9] += 1;
            return;
        }
    }
    panic!("missing page counter")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn index_recovery_after_an_extra_editor_open() -> io::Result<()> {
    let f = Interrupted::start(Case::Reloaded).await?;
    let stamp = file_stamp(&f.path)?;
    let mut probe = ReloadProbe::start().await;
    finish(&f, &mut probe, stamp).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn index_recovery_from_the_confirmed_page_behind_a_local_save() -> io::Result<()> {
    // A compact tablet spelling differs from the last installed signed
    // rendering. Only its digest was patched then. The size can be older.
    let f = Interrupted::start(Case::SignedBasis).await?;
    let stamp = file_stamp(&f.path)?;
    let mut probe = ReloadProbe::start().await;
    let digest = Sha256::digest(&f.basis);
    let len = recordings()[0].len();
    assert_ne!(f.basis.len(), len);
    let log = open(&f.root)?;
    assert!(log.matches_earlier_index(&f.delivery, DOC, &f.key, &digest, len as u64));
    assert!(!log.matches_earlier_index(&f.delivery, OTHER, &f.key, &digest, len as u64));
    assert!(!log.matches_earlier_index(
        &f.delivery,
        DOC,
        &f.key,
        &Sha256::digest(&f.sibling),
        len as u64
    ));
    drop(log);
    f.blocked(&mut probe).await?;
    fs::write(&f.tree, f.index(&digest, len, &f.original))?;
    finish(&f, &mut probe, stamp).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn verifies_the_entire_indexed_prefix_after_an_interrupted_install() -> io::Result<()> {
    let f = Interrupted::start(Case::Single).await?;
    let stamp = file_stamp(&f.path)?;
    let indexed = recordings()[0];
    let old_hash = Sha256::digest(indexed);
    let old_len = indexed.len() as u64;
    {
        let log = open(&f.root)?;
        assert!(!log.matches_earlier_index(&f.delivery, OTHER, &f.key, &old_hash, old_len));
        assert!(!log.matches_earlier_index(
            &f.delivery,
            DOC,
            &format!("{OTHER}/ink"),
            &old_hash,
            old_len
        ));
    }
    let mut altered = indexed.to_vec();
    // Preserve all pen IDs and points but change the local page counter.
    increment_load(&mut altered);
    let old = f.old();
    let mut flagged = old.clone();
    let status = entry(OTHER, &Sha256::digest(&f.original), f.original.len()).len()
        + 8
        + format!("{DOC}/{PAGE}.rm").len()
        + 4
        + 32;
    flagged[status] = 1;
    let mut duplicate = old.clone();
    duplicate.extend(entry(PAGE, &old_hash, indexed.len()));
    let mut probe = ReloadProbe::start().await;
    for unrelated in [
        f.index(&Sha256::digest(&altered), indexed.len(), &f.original),
        f.index(&old_hash, indexed.len() + 1, &f.original),
        flagged,
        old[..status + 18].to_vec(),
        old[..status + 20].to_vec(),
        super::super::tree(indexed),
        duplicate,
    ] {
        fs::write(&f.tree, &unrelated)?;
        assert!(advance(&f.root, probe.as_ref().map(ReloadProbe::bus))
            .await
            .is_err());
        f.pending()?;
        assert_eq!(fs::read(&f.tree)?, unrelated);
        assert!(file_stamp(&f.path)? == stamp);
        if let Some(wire) = probe.as_mut() {
            wire.silent().await;
        }
    }
    fs::write(&f.tree, old)?;
    finish(&f, &mut probe, stamp).await
}

// The normal batch already exits a real worker for each seed. Sample
// the more expensive two-exit recovery as well, keeping the original
// seed sufficient to replay both paths with a count of one.
pub(in super::super) async fn exercise(
    seed: u64,
    probe: &mut Option<ReloadProbe>,
) -> io::Result<()> {
    let first = 1 + (seed % 19) as u8;
    let second = 1 + (seed % 23) as u8;
    let case = match seed % 3 {
        0 => Case::Single,
        1 => Case::Reloaded,
        _ => Case::SignedBasis,
    };
    let f = Interrupted::with_erases(case, first, second).await?;
    let stamp = file_stamp(&f.path)?;
    let signed = case == Case::SignedBasis;
    let mut hash = Sha256::digest(if signed { &f.basis } else { recordings()[0] });
    let mut size = recordings()[0].len();
    let valid = f.index(&hash, size, &f.original);
    // A prior Weft install patches the digest alone. A stale size is
    // possible only on the direct signed-basis path of these fixtures.
    if signed || seed & 1 == 0 {
        hash[((seed >> 1) % 32) as usize] ^= 1 << ((seed >> 6) % 8);
    } else {
        size += usize::from(second);
    }
    let wrong = f.index(&hash, size, &f.original);
    fs::write(&f.tree, &wrong)?;
    f.blocked(probe).await?;
    f.pending()?;
    assert_eq!(fs::read(&f.tree)?, wrong);
    assert!(file_stamp(&f.path)? == stamp);
    fs::write(&f.tree, &valid)?;
    if seed & 2 != 0 {
        let original = file_stamp(&f.tree)?;
        interrupt(&f.root, "before-index", &[]).await?;
        f.pending()?;
        assert_eq!(fs::read(&f.tree)?, valid);
        assert!(file_stamp(&f.tree)? == original);
        assert!(file_stamp(&f.path)? == stamp);
    }
    finish(&f, probe, stamp).await
}

fn file_stamp(path: &std::path::Path) -> io::Result<FileStamp> {
    FileStamp::from_metadata(&path.symlink_metadata()?)
        .ok_or_else(|| io::Error::other("file stamp unavailable"))
}

async fn finish(
    f: &Interrupted,
    probe: &mut Option<ReloadProbe>,
    stamp: FileStamp,
) -> io::Result<()> {
    let indexed = recordings()[0];
    interrupt(&f.root, "after-index", &[]).await?;
    assert!(file_stamp(&f.path)? == stamp);
    f.pending()?;
    // Only this page's hash changes. The old native attributes, sibling
    // entry and already-installed .rm all stay byte-for-byte unchanged.
    let updated = f.index(&Sha256::digest(&f.installed), indexed.len(), &f.sibling);
    assert_eq!(fs::read(&f.tree)?, updated);
    let written = file_stamp(&f.tree)?;
    for first in [true, false] {
        advance(&f.root, probe.as_ref().map(ReloadProbe::bus)).await?;
        if let Some(wire) = probe.as_mut() {
            if first {
                wire.expect(DOC, &[&format!("{DOC}/{PAGE}.rm")]).await;
            } else {
                wire.silent().await;
            }
        }
        assert!(fs::read(&f.path)? == f.installed);
        assert!(fs::read(&f.other)? == f.sibling);
        assert_eq!(fs::read(&f.tree)?, updated);
        assert!(file_stamp(&f.path)? == stamp);
        assert!(file_stamp(&f.tree)? == written);
        let log = open(&f.root)?;
        assert!(log.ids().eq(&f.saves));
        assert!(log.delivery(WRITER, true)?.is_none());
        assert!(!f.recognized(&log));
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recovering_two_pages_keeps_the_other_held_page_pending() -> io::Result<()> {
    let f = Interrupted::start(Case::Group).await?;
    let held = format!("{HELD}/ink");
    assert_eq!(
        f.delivery.keys,
        [f.key.clone(), format!("{OTHER}/ink"), "metadata".into()]
    );
    assert!(open(&f.root)?.pending_keys().contains(&held));
    let hash = Sha256::digest(&f.installed);
    let len = recordings()[0].len();
    interrupt(&f.root, "after-index", &[]).await?;
    f.pending()?;
    assert_eq!(fs::read(&f.tree)?, f.index(&hash, len, &f.original));
    let mut probe = ReloadProbe::start().await;
    for first in [true, false] {
        advance(&f.root, probe.as_ref().map(ReloadProbe::bus)).await?;
        if let Some(wire) = probe.as_mut() {
            if first {
                wire.expect(
                    DOC,
                    &[
                        &format!("{DOC}/{PAGE}.rm"),
                        &format!("{DOC}/{OTHER}.rm"),
                        &format!("{DOC}.metadata"),
                    ],
                )
                .await;
            } else {
                wire.silent().await;
            }
        }
        let log = open(&f.root)?;
        assert!(log.ids().eq(&f.saves));
        assert!(log.delivery(WRITER, true)?.is_none());
        assert!(log.pending_keys().contains(&held));
        assert!(log.verify_entry("", &held, FUTURE)?);
        assert!(log.verify_entry(&log.head(WRITER).unwrap(), &held, &f.held)?);
        let native = f.root.join("native");
        assert_eq!(fs::read(native.join(format!("{DOC}/{HELD}.rm")))?, f.held);
        assert_eq!(fs::read(native.join(format!("{DOC}.metadata")))?, RENAME);
        assert!(fs::read(&f.path)? == f.installed);
        assert!(fs::read(&f.other)? == f.sibling);
        assert_eq!(fs::read(&f.tree)?, f.index(&hash, len, &f.sibling));
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_initial_assignment_alone_cannot_prove_the_older_index() -> io::Result<()> {
    let f = Interrupted::start(Case::MissingBasis).await?;
    let mut probe = ReloadProbe::start().await;
    for _ in 0..2 {
        f.blocked(&mut probe).await?;
        f.pending()?;
        assert_eq!(fs::read(&f.tree)?, f.old());
        assert!(fs::read(&f.path)? == f.installed);
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_older_index_cannot_acknowledge_later_ink() -> io::Result<()> {
    let f = Interrupted::start(Case::Single).await?;
    let mut probe = ReloadProbe::start().await;
    let newer = later_pen(&f.installed);
    fs::write(&f.path, &newer)?;
    for _ in 0..2 {
        f.blocked(&mut probe).await?;
        f.pending()?;
        assert!(fs::read(&f.path)? == newer);
        assert_eq!(fs::read(&f.tree)?, f.old());
    }
    // Once the editor itself indexes the newer save, normal continuation
    // captures exactly one edit, even across retries.
    let own = f.index(&Sha256::digest(&newer), newer.len(), &f.sibling);
    fs::write(&f.tree, &own)?;
    for _ in 0..2 {
        advance(&f.root, probe.as_ref().map(ReloadProbe::bus)).await?;
        if let Some(wire) = probe.as_mut() {
            wire.silent().await;
        }
        let log = open(&f.root)?;
        assert!(log.delivery(WRITER, true)?.is_none());
        assert_eq!(log.ids().len(), f.saves.len() + 1);
        assert!(!log.fully_confirmed());
        let latest = log.ids().last().unwrap();
        for version in ["", latest] {
            let saved = log.read(version, &f.key)?.unwrap();
            assert_eq!(
                ink::native_hash(&saved).unwrap(),
                ink::native_hash(&newer).unwrap()
            );
            assert!(drawing(&saved) == drawing(&newer));
        }
        assert!(fs::read(&f.path)? == newer);
        assert_eq!(fs::read(&f.tree)?, own);
        assert!(fs::read(&f.other)? == f.sibling);
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_older_index_cannot_acknowledge_a_changed_selection() -> io::Result<()> {
    let f = Interrupted::start(Case::Single).await?;
    let mut probe = ReloadProbe::start().await;
    let mut log = open(&f.root)?;
    let peer_dir = f.root.join("peer");
    fs::create_dir(&peer_dir)?;
    let mut peer = Journal::open(&peer_dir, vault())?;
    for id in &f.saves {
        let (save, objects) = log.package(id)?;
        peer.receive(&save, &objects)?;
    }
    let newer = later_pen(&f.installed);
    peer.capture(LIVE, [Ok((f.key.clone(), newer.clone()))], || Ok(()))?;
    let (save, objects) = peer.package(peer.ids().last().unwrap())?;
    assert_ne!(save.writer, log.save(&f.saves[0])?.writer);
    log.receive(&save, &objects)?;
    assert_eq!(log.ids().len(), f.saves.len() + 1);
    drop(log);
    for confirmed in [false, true] {
        let mut log = open(&f.root)?;
        if confirmed {
            log.confirm(&log.inventory())?;
        }
        assert_eq!(log.fully_confirmed(), confirmed);
        assert!(!f.recognized(&log));
        drop(log);
        f.blocked(&mut probe).await?;
        let log = open(&f.root)?;
        assert!(log.delivery(WRITER, true)?.as_ref() == Some(&f.delivery));
        assert_eq!(log.ids().len(), f.saves.len() + 1);
        assert_eq!(log.fully_confirmed(), confirmed);
        let saved = log.read("", &f.key)?.unwrap();
        assert_eq!(
            ink::native_hash(&saved).unwrap(),
            ink::native_hash(&newer).unwrap()
        );
        assert!(drawing(&saved) == drawing(&newer));
        assert_eq!(fs::read(&f.tree)?, f.old());
        assert!(fs::read(&f.path)? == f.installed);
        assert_eq!(
            fs::read(f.root.join(format!("native/{DOC}.metadata")))?,
            TITLE
        );
    }
    Ok(())
}

// The editor opened the incoming page, updated PageInfo and wrote additional
// pens before the worker could acknowledge its rename. No prefix matches.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn interrupted_pen_save_with_rewritten_counters() -> io::Result<()> {
    let key = format!("{PAGE}/ink");
    let cuts = recordings();
    for (count, point) in [(1, "ink"), (3, "after-index")] {
        let base = ink::native_apply(None, &[ink::native_changes(None, cuts[0]).unwrap()]).unwrap();
        let f = Fixture::with_install("notebook", base.page(), cuts[1], None)?;
        let root = f._temp.path().canonicalize()?;
        let page = f.page();
        let index = root.join("native/.tree");
        fs::write(&index, tree(&fs::read(&page)?))?;
        let Fixture {
            _temp: keep,
            book,
            projection,
            ..
        } = f;
        let n = book.journal.lock().unwrap().ids().len();
        drop(book);
        interrupt(&root, if point == "ink" { &key } else { point }, &[]).await?;
        assert!(fs::read(&page)? == projection);
        let initial = ink::native_changes(None, &projection).unwrap();
        let delta = ink::native_changes(Some(&projection), cuts[1 + count]).unwrap();
        let signed = ink::native_apply(None, &[initial, delta]).unwrap();
        let mut editor = signed.page().to_vec();
        increment_load(&mut editor);
        fs::write(&page, &editor)?;
        let log = open(&root)?;
        let delivery = log.delivery(WRITER, true)?.unwrap();
        assert!(log.continued_ink(&delivery, &key, &editor).is_err());
        drop(log);
        advance(&root, None).await?;
        assert!(fs::read(&page)? == editor);
        assert_eq!(fs::read(&index)?, tree(&editor));
        let mut log = open(&root)?;
        assert!(log.delivery(WRITER, true)?.is_none());
        assert_eq!(log.ids().len(), n + 1);
        assert!(log.verify_entry(&log.head(WRITER).unwrap(), &key, &editor)?);
        let merged = log.read("", &key)?.unwrap();
        assert!(drawing(&merged) == drawing(cuts[1 + count]));
        log.confirm(&log.inventory())?;
        drop(log);
        for _ in 0..2 {
            advance(&root, None).await?;
        }
        let log = open(&root)?;
        assert_eq!(log.ids().len(), n + 1);
        assert!(!log.needs_install(WRITER));
        assert!(fs::read(&page)? == merged);
        assert_eq!(fs::read(&index)?, tree(&merged));
        drop(keep);
    }
    Ok(())
}
