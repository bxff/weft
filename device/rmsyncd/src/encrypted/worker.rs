//! Retry one local writer only when it has something new to try. A
//! transfer, an editor event and periodic repair can all wake this loop.
//! None of those notifications alone implies the failed inputs changed.
use super::*;
use std::sync::atomic::Ordering::Release;
use tokio::time::Instant;

#[derive(PartialEq, Eq)]
pub(super) struct Inputs {
    pub(super) files: Option<Files>,
    pub(super) progress: u64,
    indexed: Option<String>,
    joining: bool,
    deliver: bool,
    pub(super) siblings: Option<Files>,
}

impl Inputs {
    fn after_join(&self, joined: Join, stamps: &Files, progress: u64) -> Option<&Files> {
        if matches!(joined, Join::Untouched) && stamps.is_empty() && progress == self.progress {
            self.files.as_ref()
        } else {
            None
        }
    }

    pub(super) fn read(book: &Notebook, local: Local<'_>, joining: bool) -> Self {
        Self::before_scan(book, local, joining).scan(book, local)
    }

    fn scan(mut self, book: &Notebook, local: Local<'_>) -> Self {
        self.files = inventory(&local.state.store, &book.document).ok();
        self
    }

    fn before_scan(book: &Notebook, local: Local<'_>, joining: bool) -> Self {
        // Snapshot before the attempt. A pen save or receipt arriving during
        // a failed replay must not be mistaken for the input that failed.
        #[cfg(test)]
        let _ = tests::BEFORE_JOURNAL.try_with(|entered| entered.notify_one());
        let progress = book.journal.lock().unwrap().progress();
        #[cfg(test)]
        let _ = tests::BEFORE_INDEX.try_with(|entered| entered.notify_one());
        let indexed = book
            .indexed
            .as_ref()
            .and_then(|v| v.lock().unwrap().clone());
        Self {
            files: None,
            progress,
            indexed,
            joining,
            deliver: local.deliver,
            siblings: None,
        }
    }
}

pub(super) struct Failure {
    input: Inputs,
    retry_at: Instant,
    backoff: Duration,
    pub(super) kind: io::ErrorKind,
    index: Option<crate::store::IndexMismatch>,
}

impl Failure {
    pub(super) fn new(
        previous: Option<Self>,
        input: Inputs,
        error: io::ErrorKind,
        quiet: Option<Duration>,
    ) -> Self {
        let (first, max) = match error {
            // An editor lock or a deferred reload can clear without a save.
            io::ErrorKind::WouldBlock => (Duration::from_millis(250), Duration::from_secs(5)),
            // Initial enrollment has no local files to compare yet. The
            // shared journal invalidates this delay as soon as it advances.
            io::ErrorKind::Unsupported => (Duration::from_secs(120), Duration::from_secs(600)),
            // Rechecking file stamps is cheap. Reconstructing both sides of
            // an unchanged failed install can occupy a core for seconds.
            io::ErrorKind::Other | io::ErrorKind::InvalidData | io::ErrorKind::FileTooLarge
                if input.files.is_some() =>
            {
                (Duration::from_secs(120), Duration::from_secs(600))
            }
            _ => (Duration::from_secs(2), Duration::from_secs(30)),
        };
        let backoff = quiet.unwrap_or_else(|| {
            previous
                .filter(|prior| prior.input == input && prior.kind == error)
                .map_or(first, |prior| (prior.backoff * 2).clamp(first, max))
        });
        Self {
            input,
            kind: error,
            index: None,
            retry_at: Instant::now() + backoff,
            backoff,
        }
    }

    fn for_install(
        previous: Option<Self>,
        input: Inputs,
        error: &io::Error,
        quiet: Option<Duration>,
    ) -> Self {
        if let Some(mismatch) = error
            .get_ref()
            .and_then(|e| e.downcast_ref::<crate::store::IndexMismatch>())
        {
            // Replaying the same signed predecessor costs much more than
            // rechecking a lock. Wake early on a new index or journal input.
            let mut hold = Self::new(
                previous,
                input,
                error.kind(),
                Some(Duration::from_secs(120)),
            );
            hold.index = Some(mismatch.clone());
            return hold;
        }
        Self::new(previous, input, error.kind(), quiet)
    }

    pub(super) fn unchanged(&self, input: &Inputs) -> bool {
        self.retry_at > Instant::now()
            && self.input == *input
            && self.index.as_ref().is_none_or(|index| index.unchanged())
    }
}

#[derive(Default)]
struct Worker {
    pin: Option<String>,
    failure: Option<Failure>,
    phase: delivery::UpdatePhase,
}

impl Worker {
    fn reason(&self, error: &io::Error) -> String {
        if self.pin.is_some() || error.kind() != io::ErrorKind::InvalidData {
            return pending_reason(error).into();
        }
        // Only emit fixed labels. An unknown error may contain notebook data.
        let reason = match error.to_string().as_str() {
            "Tablet source differs from the installed original" => "source mismatch",
            "Invalid encrypted journal" => "journal validation",
            "ambiguous page path in .tree"
            | "hash marker not found after page path"
            | ".tree truncated at hash" => "page index",
            "invalid native catalogue metadata" => "catalogue metadata",
            "invalid, aliased or oversized capture file"
            | "invalid native file"
            | "invalid installed page file"
            | "invalid capture file name"
            | "oversized capture payload"
            | "empty capture page" => "native file",
            "capture entry is on a separate mount" | "cannot identify capture directory mount" => {
                "capture mount"
            }
            "missing image directory"
            | "invalid image directory"
            | "image link changed while reading"
            | "migration link must resolve within its own page" => "image link",
            _ if error.get_ref().is_some_and(|e| e.is::<serde_json::Error>()) => "JSON",
            _ => "unclassified",
        };
        format!(" ({:?}, {reason})", self.phase)
    }

    async fn advance(
        &mut self,
        book: &mut Notebook,
        copy: Local<'_>,
        signal: &relay::Signal,
    ) -> io::Result<bool> {
        if signal.hidden() || self.pin.is_some() && !signal.ready() {
            signal.reader_update.store(false, Release);
            signal.recording.store(false, Release);
            self.failure = None;
            return Ok(false);
        }
        let input = {
            // A slow journal or registration belongs to this book. Leave
            // both shared scan slots available until we can list files.
            let input =
                tokio::task::block_in_place(|| Inputs::before_scan(book, copy, self.pin.is_some()));
            let _permit = relay::SCANS.acquire().await.unwrap();
            tokio::task::block_in_place(|| input.scan(book, copy))
        };
        if self.failure.as_ref().is_some_and(|f| f.unchanged(&input)) {
            return Ok(false);
        }
        let result = async {
            let mut observed = input.files.as_ref();
            if let Some(id) = &self.pin {
                // Only the already-attached, marker-free path cannot
                // have rewritten the native files during enrollment.
                let joined = book.join_state(copy, id, false).await?;
                self.pin = None;
                observed = input.after_join(
                    joined,
                    &book.stamps,
                    book.journal.lock().unwrap().progress(),
                );
            }
            book.update_with_phase(copy, observed, &mut self.phase)
                .await
                .map(drop)
        }
        .await;
        signal
            .reader_update
            .store(result.as_ref().is_err_and(reader_update), Release);
        signal.oversized.store(
            result
                .as_ref()
                .is_err_and(|e| e.kind() == io::ErrorKind::FileTooLarge),
            Release,
        );
        signal.recording.store(
            self.pin.is_none() && result.is_ok() && !signal.hidden(),
            Release,
        );
        let mut new_capture = false;
        if result.is_ok() {
            // An offline editor can preserve an opaque file before the
            // first exchange. It must already be visible as pending.
            let log = book.journal.lock().unwrap();
            signal.held.store(relay::held(&log), Release);
            // A newly captured dependency can unblock enrollment without a
            // visible state transition or another change to the directory.
            new_capture = signal.registration_changed(&log, &book.library);
        }
        self.failure = match &result {
            Ok(_) => None,
            Err(error) => {
                let quiet = (error.kind() == io::ErrorKind::WouldBlock)
                    .then(|| copy.state.store.quiet_in(&book.document))
                    .flatten();
                Some(Failure::for_install(
                    self.failure.take(),
                    input,
                    error,
                    quiet,
                ))
            }
        };
        result.map(|_| new_capture)
    }

    async fn poll(
        &mut self,
        book: &mut Notebook,
        copy: Local<'_>,
        signal: &relay::Signal,
        root: Option<&relay::Signal>,
    ) -> io::Result<()> {
        let before = signal.report_state();
        let result = self.advance(book, copy, signal).await;
        // An existing receipt can predate the first local scan. A blocked
        // publication can also change without a visible status transition.
        if let Some(root) = root.filter(|_| signal.report_due(before) || matches!(result, Ok(true)))
        {
            root.received.notify_one();
        }
        result.map(drop)
    }

    async fn wait(&self, signal: &relay::Signal) {
        // Tokio Notify keeps a permit for a wake during a failed attempt.
        if let Some(ref retry) = self.failure {
            let _waiting = crate::timing::DEFERRED.start();
            let _ = tokio::time::timeout_at(retry.retry_at, signal.received.notified()).await;
        } else {
            signal.received.notified().await;
        }
    }
}

pub(super) async fn run(
    book: &mut Notebook,
    copy: Local<'_>,
    pin: Option<String>,
    signal: &relay::Signal,
    root: Option<&relay::Signal>,
) {
    let mut worker = Worker {
        pin,
        ..Worker::default()
    };
    loop {
        if let Err(error) = worker.poll(book, copy, signal, root).await {
            if error.kind() != io::ErrorKind::WouldBlock {
                let operation = if worker.pin.is_some() {
                    "enrollment"
                } else {
                    "notebook"
                };
                eprintln!(
                    "Encrypted {operation} pending: {}{}",
                    error.kind(),
                    worker.reason(&error)
                );
            }
        }
        worker.wait(signal).await;
    }
}

#[test]
fn enrollment_reuses_only_an_untouched_initial_read() {
    let mut input = Inputs {
        files: Some(Files::new()),
        progress: 2,
        indexed: None,
        joining: true,
        deliver: true,
        siblings: None,
    };
    let mut stamps = Files::new();
    assert!(input.after_join(Join::Untouched, &stamps, 2).is_some());
    assert!(input.after_join(Join::Waiting, &stamps, 2).is_none());
    assert!(input.after_join(Join::Recheck, &stamps, 2).is_none());
    assert!(input.after_join(Join::Untouched, &stamps, 3).is_none());
    let path = std::env::current_exe().unwrap();
    let stamp = FileStamp::from_metadata(&path.metadata().unwrap()).unwrap();
    stamps.insert("metadata".to_owned(), (path, stamp));
    assert!(input.after_join(Join::Untouched, &stamps, 2).is_none());
    input.files = None;
    assert!(input
        .after_join(Join::Untouched, &Files::new(), 2)
        .is_none());
}

#[cfg(test)]
mod tests;
