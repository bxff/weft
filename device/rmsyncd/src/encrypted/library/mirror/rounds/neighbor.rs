// A confirmed neighbor waiting for its first private copy. Unlike the
// partial native download, this history came from the other writer.
use super::*;

const ID: &str = "50000000-1111-4222-a333-444444444444";

#[derive(Clone, Copy, Eq, PartialEq)]
pub(super) enum Neighbor {
    Photo,
    Extension,
    Text,
    FutureOrigin,
    MismatchedPair,
}

impl Neighbor {
    pub(super) fn for_seed(seed: u64) -> Option<Self> {
        match (seed / PERIOD) % 6 {
            1 => Some(Self::Photo),
            2 => Some(Self::Extension),
            3 => Some(Self::Text),
            4 => Some(Self::FutureOrigin),
            5 => Some(Self::MismatchedPair),
            _ => None,
        }
    }

    fn page(self) -> Vec<u8> {
        match self {
            Self::Photo => stock_photo_placement(),
            Self::Extension => {
                let mut bytes = weft_revisions::ink::empty_page(PAGE).unwrap();
                bytes.extend([2, 0, 0, 0, 0, 1, 2, 217, 2, 3]);
                bytes
            }
            Self::MismatchedPair => {
                let mut bytes = Self::Text.page();
                // Close an italic range with no matching opener.
                assert_eq!((bytes[0x170], bytes[0x191]), (1, 2));
                bytes[0x191] = 4;
                bytes
            }
            Self::FutureOrigin => include_bytes!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../fixtures/format-origin-forward.rm"
            ))
            .to_vec(),
            Self::Text => include_bytes!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../fixtures/format-origin.rm"
            ))
            .to_vec(),
        }
    }

    pub(super) fn attach(
        self,
        dir: &mut Directory,
        sync: &relay::Connection,
        registry: &Registry,
    ) -> io::Result<Entry> {
        let scope = "05".repeat(16);
        let folder = dir.path.join(&scope);
        let metadata =
            r#"{"type":"DocumentType","visibleName":"Neighbor","parent":"","version":1}"#;
        fs::create_dir_all(&folder)?;
        let mut log = Journal::open(&folder, Vault::new(&[5; 16], &[6; 32]).unwrap())?;
        if log.initial().is_none() {
            log.capture(
                &scope,
                [
                    Ok(("document".into(), ID.as_bytes().to_vec())),
                    Ok(("metadata".into(), metadata.as_bytes().to_vec())),
                    Ok((
                        "content".into(),
                        format!(r#"{{"fileType":"notebook","pages":["{PAGE}"]}}"#).into_bytes(),
                    )),
                    Ok((format!("{PAGE}/ink"), self.page())),
                ],
                || Ok(()),
            )?;
            log.confirm(&log.inventory())?;
        }
        assert_eq!(log.ids().len(), 1);
        let revision = log.initial().unwrap().to_owned();
        let mut remote = sync.connect(&scope, Some(revision.clone()))?;
        remote.select_book();
        log.attach(&remote.writer, Provenance::Editor, Some(&revision))?;
        let signal = relay::Signal::new(&log);
        signal.recording.store(true, Ordering::Release);
        signal.resume(&remote, &log);
        assert!(signal.ready());
        registry
            .lock()
            .unwrap()
            .insert(ID.into(), (scope.clone(), signal));
        let book = Book {
            library: scope,
            key: "06".repeat(32),
            kind: "notebook".into(),
            revision,
        };
        dir.opened.insert(
            ID.into(),
            Some(OpenBook::new(&book, &Arc::new(Mutex::new(log)))),
        );
        Ok(Entry {
            document: ID.into(),
            metadata: metadata.into(),
            excluded: false,
            trashed_by: BTreeSet::new(),
            book: Some(book),
            indexed: None,
        })
    }

    pub(super) fn check(
        self,
        dir: &Directory,
        registry: &Registry,
        root: &Path,
        restored: bool,
    ) -> io::Result<()> {
        let book = dir.opened[ID].as_ref().unwrap();
        let log = book.journal.lock().unwrap();
        let writer = relay::Relay::book_writer(&dir.relay.writer, &book.key.library, true);
        let held = !matches!(self, Self::Text | Self::FutureOrigin) && !restored;
        assert_eq!(
            registry.lock().unwrap()[ID].1.held.load(Ordering::Acquire),
            held
        );
        assert_eq!(log.ids().len(), if restored { 2 } else { 1 });
        assert_eq!(log.head(&writer).is_none(), held);
        assert_eq!(
            book.stock_state,
            if held {
                StockState::Unresolved
            } else {
                StockState::Clear
            }
        );
        assert_eq!(root.join(format!("{ID}.metadata")).exists(), !held);
        assert_eq!(root.join(format!("{ID}.content")).exists(), !held);
        assert_eq!(root.join(ID).exists(), !held);
        if restored {
            let name = weft_revisions::ink::images(&self.page())
                .unwrap()
                .pop()
                .unwrap();
            assert_eq!(
                fs::read(root.join(ID).join(PAGE).join(name))?,
                include_bytes!(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../../fixtures/test-photo.png"
                ))
            );
        }
        if !held {
            assert_eq!(
                fs::read(root.join(ID).join(format!("{PAGE}.rm")))?,
                self.page()
            );
        }
        Ok(())
    }

    pub(super) fn late_photo(dir: &Directory) -> io::Result<()> {
        let book = dir.opened[ID].as_ref().unwrap();
        let mut log = book.journal.lock().unwrap();
        let photo = weft_revisions::ink::images(&stock_photo_placement())
            .unwrap()
            .pop()
            .unwrap();
        let png = include_bytes!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/test-photo.png"
        ));
        log.capture(
            &book.key.library,
            [Ok((format!("{PAGE}/{photo}"), png.to_vec()))],
            || Ok(()),
        )?;
        let inventory = log.inventory();
        log.confirm(&inventory)?;
        assert!(log.pending_keys().is_empty());
        Ok(())
    }
}
