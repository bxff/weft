use super::*;
use crate::{server::AppState, store::Store};
use std::os::unix::{ffi::OsStringExt, fs::symlink};

const DOC: &str = "11111111-0000-4000-a000-000000000001";
const FIRST: &str = "11111111-0000-4000-a000-000000000002";
const LAST: &str = "11111111-0000-4000-a000-000000000003";
const INK: &[u8] = include_bytes!("../../../../../fixtures/ferrari-bridge-real-page.rm");

struct Example {
    _temp: tempfile::TempDir,
    state: AppState,
    book: Notebook,
    writer: String,
}

impl Example {
    fn new() -> io::Result<Self> {
        let temp = tempfile::tempdir()?;
        let base = temp.path().canonicalize()?;
        let native = base.join("store");
        let dir = base.join("history");
        fs::create_dir_all(native.join(DOC))?;
        fs::create_dir(&dir)?;
        fs::write(
            native.join(format!("{DOC}.metadata")),
            br#"{"type":"DocumentType","parent":"","visibleName":"Book"}"#,
        )?;
        fs::write(
            native.join(format!("{DOC}.content")),
            format!(r#"{{"fileType":"notebook","pages":["{FIRST}","{LAST}"]}}"#),
        )?;
        let log = Journal::open(&dir, Vault::new(&[1; 16], &[2; 32]).unwrap())?;
        Ok(Self {
            _temp: temp,
            state: AppState {
                store: Store::new(native),
                dbus: None,
                events: tokio::sync::broadcast::channel(1).0,
                firmware: String::new(),
                model: String::new(),
            },
            writer: "03".repeat(16),
            book: Notebook {
                document: DOC.into(),
                library: "01".repeat(16),
                kind: Some("notebook".into()),
                journal: Arc::new(Mutex::new(log)),
                relay: None,
                stamps: Files::new(),
                indexed: None,
            },
        })
    }

    fn save(&mut self) -> io::Result<bool> {
        self.book.capture(
            Local {
                state: &self.state,
                writer: Some(&self.writer),
                stock: None,
                wake: &tokio::sync::Notify::new(),
                deliver: true,
            },
            None,
        )
    }
}

#[test]
fn unknown_resources_are_bounded_named_and_never_follow_links() -> io::Result<()> {
    let example = Example::new()?;
    let store = &example.state.store;
    let root = &store.xochitl_dir;
    let rel = format!("{DOC}/{FIRST}/assets/payload.bundle");
    let path = root.join(&rel);
    let parent = path.parent().unwrap();
    fs::create_dir_all(parent)?;
    fs::write(&path, b"content")?;
    let id = key(&rel);
    let files = inventory(store, DOC)?;
    let (_, stamp) = &files[&id];
    let value = read(root, &id, &path, stamp)?;
    assert_eq!(validate(&id, DOC, &value)?, b"content");
    assert!(validate(&id, FIRST, &value).is_err());
    assert!(validate(&key("unexpected"), DOC, &value).is_err());
    for offset in [0, 1, 5, HEADER, value.len() - 1] {
        let mut edited = value.clone();
        edited[offset] ^= 1;
        assert!(validate(&id, DOC, &edited).is_err());
    }
    for name in [
        format!("{DOC}/../other"),
        format!("/tmp/{DOC}"),
        format!("{DOC}/a\\b"),
    ] {
        assert!(!valid(&name, DOC));
    }
    // Replace an intermediate directory after enumeration. Even a link to
    // the original inode must not be followed by the stable reader.
    let moved = root.join("moved");
    fs::rename(parent, &moved)?;
    symlink(&moved, parent)?;
    assert!(read(root, &id, &path, stamp).is_err());
    assert!(inventory(store, DOC).is_err());
    fs::remove_file(parent)?;
    fs::rename(&moved, parent)?;
    fs::OpenOptions::new()
        .write(true)
        .open(&path)?
        .set_len(MAX_PAGE_BYTES)?;
    assert_eq!(
        inventory(store, DOC).err().unwrap().kind(),
        io::ErrorKind::FileTooLarge
    );
    fs::remove_file(path)?;
    let mut raw = format!("{DOC}.").into_bytes();
    raw.push(255);
    match fs::write(
        root.join(std::ffi::OsString::from_vec(raw)),
        b"unsupported name",
    ) {
        Ok(()) => assert!(inventory(store, DOC).is_err()),
        // APFS itself rejects malformed UTF-8 filenames.
        Err(e) if cfg!(target_os = "macos") && e.raw_os_error() == Some(libc::EILSEQ) => {}
        Err(e) => return Err(e),
    }
    Ok(())
}

#[test]
fn an_unpublished_stock_join_accepts_only_the_exact_deferred_registration() -> io::Result<()> {
    let mut example = Example::new()?;
    for page in [FIRST, LAST] {
        fs::write(
            example.state.store.page_path(DOC, page),
            weft_revisions::ink::empty_page(page).unwrap(),
        )?;
    }
    assert!(example.save()?);
    let anchor = example
        .book
        .journal
        .lock()
        .unwrap()
        .initial()
        .unwrap()
        .to_owned();
    let stock = "04".repeat(16);
    let root = example.state.store.xochitl_dir.clone();
    let fresh = example
        .book
        .restore_pins(&root, &anchor, &stock, Some(true))?
        .unwrap();
    assert_ne!(anchor, fresh.selected);
    assert!(fresh.first.is_none());
    assert!(example
        .book
        .restore_pins(&root, &anchor, &stock, None)
        .is_err());
    let receipt = example.book.journal.lock().unwrap().inventory();
    fs::write(example.state.store.page_path(DOC, FIRST), INK)?;
    assert!(example.save()?);
    let pins = |policy| example.book.restore_pins(&root, &anchor, &stock, policy);
    assert!(pins(None).is_err());
    assert!(pins(Some(false)).is_err());
    assert!(pins(Some(true))?.is_none());
    example.book.journal.lock().unwrap().confirm(&receipt)?;
    assert!(pins(None).is_err());
    assert!(pins(Some(false))?.is_none());
    let staged = root.join(example.book.staged_metadata(&stock));
    fs::write(&staged, b"partial")?;
    assert!(pins(Some(false)).is_err());
    fs::remove_file(staged)?;
    fs::write(
        root.join(DOC).join(format!(".weft-enroll-{stock}")),
        b"partial",
    )?;
    assert!(pins(Some(false)).is_err());
    Ok(())
}

const EARLIER: &[u8] = include_bytes!("../../../../../fixtures/ferrari-poc-append-history.rm");

#[test]
fn page_backups_survive_reopen_without_blocking_an_active_scene() -> io::Result<()> {
    let mut example = Example::new()?;
    let store = &example.state.store;
    let root = store.xochitl_dir.clone();
    let main = store.page_path(DOC, FIRST);
    fs::write(&main, INK)?;
    fs::write(
        store.page_path(DOC, LAST),
        weft_revisions::ink::empty_page(LAST).unwrap(),
    )?;
    let copies = [
        (format!("{DOC}/{FIRST}.rm.clean"), EARLIER),
        (format!("{DOC}/{FIRST}.rm.bak-crosshatch"), INK),
    ];
    for (path, scene) in &copies {
        fs::write(root.join(path), scene)?;
    }
    assert!(example.save()?);
    assert!(!example.save()?);
    let writer = example.writer.clone();
    let history = example._temp.path().canonicalize()?.join("history");
    drop(example.book);
    let mut log = Journal::open(&history, Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    log.confirm(&log.inventory())?;
    let head = log.head(&writer).unwrap();
    assert!(log.matches_entry(&head, &format!("{FIRST}/ink"), INK));
    assert_eq!(log.ids().len(), 1);
    for (path, scene) in &copies {
        let id = key(path);
        let envelope = log.read(&head, &id)?.unwrap();
        assert_eq!(validate(&id, DOC, &envelope)?, *scene);
        assert_eq!(fs::read(root.join(path))?, *scene);
        assert!(!log.pending_keys().contains(&id));
    }
    assert!(fs::read(main)? == INK);
    Ok(())
}

#[test]
fn both_writers_can_keep_their_own_signed_backup() -> io::Result<()> {
    let mut example = Example::new()?;
    let store = &example.state.store;
    let primary = store.page_path(DOC, FIRST);
    fs::write(&primary, INK)?;
    fs::write(
        store.page_path(DOC, LAST),
        weft_revisions::ink::empty_page(LAST).unwrap(),
    )?;
    let relative = format!("{DOC}/{FIRST}.rm.clean");
    let path = store.xochitl_dir.join(&relative);
    let k = key(&relative);
    assert!(example.save()?);
    fs::write(&path, EARLIER)?;
    assert!(example.save()?);
    let stock = "04".repeat(16);
    let history = example._temp.path().canonicalize()?.join("history");
    let first;
    let later;
    {
        let mut log = example.book.journal.lock().unwrap();
        let received = log.inventory();
        log.confirm(&received)?;
        let pin = log.head(&example.book.library).unwrap();
        log.attach(&stock, weft_revisions::Provenance::Stock, Some(&pin))?;
        let editor = log.head(&example.writer).unwrap();
        first = log.read(&editor, &k)?.unwrap();
        later = [
            first[..5].to_vec(),
            Sha256::digest(INK).to_vec(),
            relative.as_bytes().to_vec(),
            INK.to_vec(),
        ]
        .concat();
        log.capture(&stock, [Ok((k.clone(), later.clone()))], || Ok(()))?;
        let received = log.inventory();
        log.confirm(&received)?;
        assert!(log.matches_entry("", &k, &later));
        assert!(log.matches_entry(&editor, &k, &first));
        assert!(log.matches_local_backup("", &k, &first));
        assert!(log.matches_local_backup("", &k, &later));
        assert!(!log.matches_local_backup("", &k, &first[..first.len() - 1]));
        assert!(!log.matches_local_backup("", &format!("{FIRST}/ink"), &later));
        assert!(log.log().pending().is_empty());
        assert!(log.pending_keys().is_empty());
    }
    let writer = example.writer.clone();
    drop(example.book);
    let open = || Journal::open(&history, Vault::new(&[1; 16], &[2; 32]).unwrap());
    let mut log = open()?;
    let count = log.ids().len();
    assert!(log.needs_install(&writer));
    for _ in 0..2 {
        for (replica, physical) in [(&writer, &first), (&stock, &later)] {
            if let Some(d) = log.delivery(replica, false)? {
                assert!(!d.keys.contains(&k));
                log.stage_delivery(&d)?;
                drop(log);
                log = open()?;
                let pending = log.delivery(replica, true)?.unwrap();
                log.finish_delivery(&pending, || Ok(()))?;
            }
            drop(log);
            log = open()?;
            assert!(log.pending_keys().is_empty());
            assert!(!log.needs_install(replica));
            assert!(log.matches_entry(&log.head(replica).unwrap(), &k, physical));
            log.capture(replica, [Ok((k.clone(), physical.clone()))], || Ok(()))?;
            assert_eq!(log.ids().len(), count);
        }
    }
    assert_eq!(fs::read(primary)?, INK);
    assert_eq!(fs::read(path)?, EARLIER);
    Ok(())
}

#[test]
fn page_backups_never_hide_unfamiliar_or_orphaned_files() -> io::Result<()> {
    let mut example = Example::new()?;
    let store = &example.state.store;
    let root = store.xochitl_dir.clone();
    fs::write(store.page_path(DOC, FIRST), INK)?;
    fs::write(
        store.page_path(DOC, LAST),
        b"reMarkable .lines file, version=9          \x01\x02",
    )?;
    let earlier = format!("{DOC}/{FIRST}.rm.clean");
    let paths = [
        (earlier.clone(), b"unknown".as_slice()),
        (format!("{DOC}/{FIRST}.rm.clean.bak"), INK),
        (format!("{DOC}/{LAST}.rm.clean"), EARLIER),
        (format!("{DOC}/{FIRST}.rm.bak-crosshatch"), &EARLIER[..60]),
    ];
    for (path, scene) in &paths {
        fs::write(root.join(path), scene)?;
    }
    assert!(example.save()?);
    fs::write(root.join(&earlier), EARLIER)?;
    assert!(example.save()?);
    let log = example.book.journal.lock().unwrap();
    for (path, _) in paths {
        assert!(log.pending_keys().contains(&key(&path)));
    }
    Ok(())
}

#[test]
fn unknown_inputs_do_not_hide_a_supported_page_or_forge_its_deletion() -> io::Result<()> {
    let mut example = Example::new()?;
    let root = example.state.store.xochitl_dir.clone();
    let good = example.state.store.page_path(DOC, FIRST);
    let unknown = example.state.store.page_path(DOC, LAST);
    let future = b"reMarkable .lines file, version=9          \x01\x02";
    let top = format!("{DOC}.future");
    let nested = format!("{DOC}/{LAST}/assets/image.next");
    fs::write(&good, weft_revisions::ink::empty_page(FIRST).unwrap())?;
    fs::write(&unknown, future)?;
    fs::write(root.join(&top), b"before")?;
    fs::create_dir_all(root.join(&nested).parent().unwrap())?;
    fs::write(root.join(&nested), b"data")?;
    assert!(example.save()?);
    assert!(!example.save()?);
    fs::write(&good, INK)?;
    fs::write(root.join(&top), b"second")?;
    assert!(example.save()?);
    let scope = example.book.library.clone();
    let writer = example.writer.clone();
    let history = example._temp.path().canonicalize()?.join("history");
    drop(example.book);
    let mut log = Journal::open(&history, Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    let first = log.initial().unwrap();
    let head = log.head(&writer).unwrap();
    assert_eq!(log.ids().len(), 2);
    assert!(log.matches_entry(&head, &format!("{FIRST}/ink"), INK));
    assert!(log.matches_entry(&head, &format!("{LAST}/ink"), future));
    for (at, name, data) in [
        (first, &top, b"before".as_slice()),
        (&head, &top, b"second"),
        (&head, &nested, b"data"),
    ] {
        let id = key(name);
        let value = log.read(at, &id)?.unwrap();
        assert_eq!(validate(&id, DOC, &value)?, data);
        assert!(log.pending_keys().contains(&id));
    }
    assert!(log.pending_keys().contains(&format!("{LAST}/ink")));
    log.confirm(&log.inventory())?;
    let delivery = log.delivery(&writer, false)?.unwrap();
    assert_eq!(delivery.source, log.head(&scope).unwrap());
    assert!(delivery.keys.contains(&format!("{FIRST}/ink")));
    assert!(!delivery
        .keys
        .iter()
        .any(|k| opaque(k) || k.starts_with(LAST)));
    assert_eq!(fs::read(unknown)?, future);
    Ok(())
}

#[test]
fn combined_lines_stage_only_a_complete_ordered_book_without_rewriting_the_editor() -> io::Result<()>
{
    let mut example = Example::new()?;
    let root = example.state.store.xochitl_dir.clone();
    let name = format!("{DOC}.lines");
    let id = key(&name);
    let mut source = b"reMarkable .lines file, version=2          ".to_vec();
    // Two pages. One empty layer followed by two empty layers.
    for n in [2u32, 1, 0, 2, 0, 0] {
        source.extend(n.to_le_bytes());
    }
    let pages = weft_revisions::codec::split_lines(&source).unwrap();
    fs::write(root.join(&name), &source[..source.len() - 1])?;
    assert!(example.save().is_err());
    assert_eq!(example.book.journal.lock().unwrap().ids().len(), 0);
    fs::write(root.join(&name), &source)?;
    assert!(example.save()?);
    example.book.stamps.clear();
    assert!(!example.save()?);
    {
        let log = example.book.journal.lock().unwrap();
        let initial = log.initial().unwrap();
        assert_eq!(log.ids().len(), 1);
        assert_eq!(
            validate(&id, DOC, &log.read(initial, &id)?.unwrap())?,
            source
        );
        for (page, bytes) in [FIRST, LAST].into_iter().zip(&pages) {
            let ink = format!("{page}/ink");
            assert!(log.matches_entry(initial, &ink, bytes));
            assert!(log.pending_keys().contains(&ink));
            assert!(!example.state.store.page_path(DOC, page).exists());
        }
    }
    // A real subsequent v6 save is the only evidence of editor conversion.
    for (page, bytes) in [FIRST, LAST].into_iter().zip(&pages) {
        let native =
            weft_revisions::codec::convert_legacy(bytes, [8; 16], Default::default()).unwrap();
        assert!(weft_revisions::ink::native_changes(None, &native).is_some());
        fs::write(example.state.store.page_path(DOC, page), native)?;
    }
    assert!(example.save()?);
    let log = example.book.journal.lock().unwrap();
    assert_eq!(log.ids().len(), 2);
    for (page, bytes) in [FIRST, LAST].into_iter().zip(&pages) {
        let key = format!("{page}/ink");
        assert!(log.matches_entry(log.initial().unwrap(), &key, bytes));
        log.check_page("", page)?;
        assert!(!log.pending_keys().contains(&key));
        assert!(log.matches_entry(
            &log.head(&example.writer).unwrap(),
            &key,
            &fs::read(example.state.store.page_path(DOC, page))?
        ));
    }
    assert_eq!(fs::read(root.join(name))?, source);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fresh_install_carries_optional_native_bytes_but_never_exposes_a_partial_book(
) -> io::Result<()> {
    for unsupported in [false, true] {
        let mut example = Example::new()?;
        let store = &example.state.store;
        let name = format!("{DOC}.other");
        let top = key(&name);
        // An unknown optional v6 frame can be carried intact with the page.
        // A required unknown frame makes the page unavailable for install.
        let mut annotated = INK.to_vec();
        annotated.extend([6, 0, 0, 0, 3, 0, 9, 201, 2, 4, 6, 0x1f, 1, 99, 0x5f, 1, 12]);
        fs::write(store.page_path(DOC, FIRST), &annotated)?;
        let mut last = weft_revisions::ink::empty_page(LAST).unwrap();
        if unsupported {
            last.extend([2, 0, 0, 0, 0, 1, 2, 217, 2, 3]);
        }
        fs::write(store.page_path(DOC, LAST), &last)?;
        fs::write(store.xochitl_dir.join(&name), b"unknown resource")?;
        assert!(example.save()?);
        let pin = {
            let mut log = example.book.journal.lock().unwrap();
            let current = log.inventory();
            log.confirm(&current)?;
            let held = log.pending_keys();
            assert!(!held.contains(&format!("{FIRST}/ink")));
            assert_eq!(held.contains(&format!("{LAST}/ink")), unsupported);
            assert!(held.contains(&top));
            log.initial().unwrap().to_owned()
        };
        let dest = example._temp.path().canonicalize()?.join("fresh");
        fs::create_dir(&dest)?;
        example.state.store = Store::new(dest.clone());
        example.book.stamps.clear();
        let writer = "04".repeat(16);
        let copy = Local {
            state: &example.state,
            writer: Some(&writer),
            stock: None,
            wake: &tokio::sync::Notify::new(),
            deliver: true,
        };
        let result = example.book.join(copy, &pin, false).await;
        if unsupported {
            assert_eq!(result.unwrap_err().kind(), io::ErrorKind::Unsupported);
            assert!(fs::read_dir(&dest)?.next().is_none());
        } else {
            assert!(result?);
            assert!(fs::read(copy.state.store.page_path(DOC, FIRST))? == annotated);
            assert!(fs::read(copy.state.store.page_path(DOC, LAST))? == last);
            assert!(!example.book.capture(copy, None)?);
        }
        assert!(!dest.join(&name).exists());
        let log = example.book.journal.lock().unwrap();
        assert!(log.pending_keys().contains(&top));
        assert_eq!(
            validate(&top, DOC, &log.read(&pin, &top)?.unwrap())?,
            b"unknown resource"
        );
        assert_eq!(log.ids().len(), 1);
    }
    Ok(())
}
