//! Opt-in process totals for the existing loopback health probe. Local
//! history is separate. No timestamps or individual samples reach the probe.
pub(crate) mod history;
use std::{
    sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed},
    time::Instant,
};

static ENABLED: AtomicBool = AtomicBool::new(false);

pub(crate) fn index_mismatch() {
    if ENABLED.load(Relaxed) {
        INDEX_MISMATCHES.fetch_add(1, Relaxed);
    }
}

static INDEX_MISMATCHES: AtomicU64 = AtomicU64::new(0);
static BOOK_CHECKS: AtomicU64 = AtomicU64::new(0);
static RELOAD_RECEIPTS: AtomicU64 = AtomicU64::new(0);

// A completed exchange or a batch that confirmed at least one book.
// Exclude failed attempts, empty polls and directory-only checks.
pub(crate) fn book_check(verified: impl FnOnce() -> bool) {
    if ENABLED.load(Relaxed) && verified() {
        BOOK_CHECKS.fetch_add(1, Relaxed);
    }
}

pub(crate) fn reload_receipt() {
    if ENABLED.load(Relaxed) {
        RELOAD_RECEIPTS.fetch_add(1, Relaxed);
    }
}

pub(crate) fn enable() {
    ENABLED.store(true, Relaxed);
}

macro_rules! stages {
    ($($name:ident: $label:literal),+ $(,)?) => {
        $(pub(crate) static $name: Timing = Timing::new();)+

        pub(crate) fn report(health: &mut serde_json::Value) {
            if ENABLED.load(Relaxed) {
                health["indexMismatches"] = INDEX_MISMATCHES.load(Relaxed).into();
                health["bookChecks"] = BOOK_CHECKS.load(Relaxed).into();
                health["reloadReceipts"] = RELOAD_RECEIPTS.load(Relaxed).into();
                health["syncTimings"] = serde_json::json!({
                    $($label: $name.snapshot()),+
                });
            }
        }
    };
}

stages! {
    CAPTURE: "capture",
    REPLAY: "replay",
    INSTALL: "install",
    RELOAD: "dbus",
    LIVE_QUEUE: "liveQueue",
    COLD_QUEUE: "coldQueue",
    RELAY: "exchange",
    DEFERRED: "deferred",
}

pub(crate) struct Timing {
    count: AtomicU64,
    total: AtomicU64,
    longest: AtomicU64,
}

impl Timing {
    const fn new() -> Self {
        Self {
            count: AtomicU64::new(0),
            total: AtomicU64::new(0),
            longest: AtomicU64::new(0),
        }
    }

    #[must_use]
    pub(crate) fn start(&self) -> Option<Sample<'_>> {
        ENABLED.load(Relaxed).then(|| Sample(self, Instant::now()))
    }

    fn snapshot(&self) -> serde_json::Value {
        serde_json::json!({
            "count": self.count.load(Relaxed),
            "totalUs": self.total.load(Relaxed),
            "maxUs": self.longest.load(Relaxed),
        })
    }
}

pub(crate) struct Sample<'a>(&'a Timing, Instant);

impl Drop for Sample<'_> {
    fn drop(&mut self) {
        let micros = self.1.elapsed().as_micros() as u64;
        self.0.count.fetch_add(1, Relaxed);
        self.0.total.fetch_add(micros, Relaxed);
        self.0.longest.fetch_max(micros, Relaxed);
    }
}
