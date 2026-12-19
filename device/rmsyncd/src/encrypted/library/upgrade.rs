//! An authenticated v2 directory on disk can identify installed writers
//! before the first v3 receipt. It cannot authorize an upload, a download,
//! a new attachment or a native install.
use super::*;

type Writers = BTreeMap<String, tokio::task::JoinHandle<()>>;

struct Upgrade {
    opening: tokio::sync::Mutex<()>,
    path: PathBuf,
    home: File,
    sync: Arc<relay::Connection>,
    state: AppState,
    registry: Registry,
}

impl Directory {
    pub(super) fn start_upgrade(
        &self,
        pin: &str,
        sync: &Arc<relay::Connection>,
        state: &AppState,
        registry: &Registry,
    ) -> Option<Writers> {
        let journal = self.journal.lock().unwrap();
        if !journal.archive_pending()
            && (journal.directory_head(pin).is_some()
                || journal
                    .commitment(pin)
                    .and_then(|id| journal.log().legacy_pin(id))
                    .is_none())
        {
            return None;
        }
        let mut writers = Writers::new();
        let directory = || -> io::Result<_> {
            let head = journal.live_head(&self.library).ok_or_else(invalid)?;
            if !journal.live_range(&self.library, pin, &head)
                || journal
                    .keys(&head)
                    .iter()
                    .any(|key| !matches!(*key, "directory" | "templates"))
            {
                return Err(invalid());
            }
            let entries = self.decode_entries(&journal, &head)?;
            let view = weft_revisions::directory::visibility(&entries).map_err(io::Error::other)?;
            state
                .store
                .selection(view.excluded.into_iter().chain(view.trash).collect());
            Ok((entries, self.home.try_clone()?))
        };
        let Ok((entries, home)) = directory() else {
            return Some(writers);
        };
        drop(journal);
        let upgrade = Arc::new(Upgrade {
            opening: tokio::sync::Mutex::new(()),
            path: self.path.clone(),
            home,
            sync: sync.clone(),
            state: state.clone(),
            registry: registry.clone(),
        });
        let mut scopes = BTreeSet::new();
        let mut listed = BTreeSet::new();
        let mut resume = |doc: String, library, key, kind, from| {
            let enrollment = Enrollment {
                document: doc.clone(),
                library,
                key,
                from,
            };
            let task = tokio::spawn(upgrade.clone().record(enrollment, kind));
            writers.insert(doc, task);
        };
        for entry in entries {
            listed.insert(entry.document.to_ascii_lowercase());
            let Some(book) = entry.book else { continue };
            scopes.insert(book.library.clone());
            if self
                .local
                .books
                .get(&entry.document)
                .is_some_and(|p| p.stock || p.target.is_some() || p.library != book.library)
            {
                continue;
            }
            resume(
                entry.document,
                book.library,
                book.key,
                book.kind,
                Some(book.revision),
            );
        }
        // Interrupted first registrations live in the private enrollment
        // record, even if the directory still lacks the entry.
        for (doc, p) in &self.local.books {
            if !p.stock
                && p.library != self.library
                && p.target.is_none()
                && p.joined.is_none()
                && p.prior_join.is_none()
                && listed.insert(doc.to_ascii_lowercase())
                && scopes.insert(p.library.clone())
            {
                resume(
                    doc.clone(),
                    p.library.clone(),
                    p.key.clone(),
                    p.kind.clone(),
                    None,
                );
            }
        }
        Some(writers)
    }
}

impl Upgrade {
    fn installed(
        &self,
        enrollment: Enrollment,
        kind: String,
    ) -> io::Result<Option<(Notebook, String)>> {
        // Pending registrations are outside directory decoding. Validate
        // both identifiers before using either path.
        enrollment.connect(None)?;
        let store = &self.state.store;
        let root = &store.xochitl_dir;
        let doc = &enrollment.document;
        if store.stock_owns_index
            || store.hidden(doc)?
            || restore::absent(&root.join(format!("{doc}.metadata")))?
            || restore::absent(&self.path.join(&enrollment.library))?
        {
            return Ok(None);
        }
        let (log, relay) =
            enrollment.journal(&self.path, Home::Library(&self.home), Some(&self.sync))?;
        let writer = relay.as_ref().ok_or_else(invalid)?.writer.clone();
        if log.attached(&writer).is_none() {
            return Ok(None);
        }
        let mut book = enrollment.finish(log, relay, Some(kind), None)?;
        if !restore::absent(&root.join(book.staged_metadata(&writer)))?
            || !restore::absent(
                &root
                    .join(&book.document)
                    .join(format!(".weft-enroll-{writer}")),
            )?
        {
            return Ok(None);
        }
        book.relay = None;
        Ok(Some((book, writer)))
    }

    async fn record(self: Arc<Self>, enrollment: Enrollment, kind: String) {
        // Opening a legacy journal can migrate a large PDF. Do one at
        // a time, concurrently with the directory request and pen events.
        let opened = {
            let _turn = self.opening.lock().await;
            let _scan = relay::SCANS.acquire().await.unwrap();
            tokio::task::block_in_place(|| self.installed(enrollment, kind))
        };
        let (mut book, writer) = match opened {
            Ok(Some(book)) => book,
            Ok(None) => return,
            Err(e) => {
                eprintln!(
                    "Encrypted local upgrade pending: {}{}",
                    e.kind(),
                    pending_reason(&e)
                );
                return;
            }
        };
        let signal = relay::Signal::new(&book.journal.lock().unwrap());
        signal.pause(true);
        self.registry.lock().unwrap().insert(
            book.document.clone(),
            (book.library.clone(), signal.clone()),
        );
        let copy = Local {
            state: &self.state,
            writer: Some(&writer),
            stock: None,
            wake: &signal.wake,
            deliver: false,
        };
        worker::run(&mut book, copy, None, &signal, None).await;
    }
}
