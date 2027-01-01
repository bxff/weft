//! Local diagnostics only. Each row is one attempt, never an inferred edit.
//! The relay, health probe and journal do not read these files. A crash can
//! lose the last batch. Diagnostics must never delay a save or its receipt.
use crate::native_capture as files;
use serde::{Deserialize, Serialize};
use std::{
    ffi::{OsStr, OsString},
    fs::File,
    io::{self, Write},
    os::{fd::AsRawFd, unix::fs::MetadataExt},
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering::Relaxed},
        mpsc::{self, SyncSender},
        OnceLock,
    },
    time::{Duration, Instant, SystemTime},
};

const DIR: &str = "timings-v1";
const PREVIOUS: &str = "previous.jsonl";
const CURRENT: &str = "current.jsonl";
const LIMIT: u64 = 128 * 1024;
const MAX_ROW: usize = 1536;
const BATCH: usize = 32;
static SINK: OnceLock<SyncSender<Row>> = OnceLock::new();
static DROPPED: AtomicU64 = AtomicU64::new(0);

// No strings from the application, even on failure. Read through the same
// closed schema so a damaged or substituted log cannot print arbitrary bytes.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Operation {
    Update,
    StockUpdate,
    LiveExchange,
    BackfillExchange,
    Download,
    ChangeCheck,
    Deferred,
    Retry,
    Restore,
    Folder,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Stage {
    Queue,
    Scan,
    Join,
    Check,
    Resume,
    Archive,
    Capture,
    Select,
    Replay,
    PageLock,
    Validate,
    StageFiles,
    Publish,
    Certify,
    Notify,
    Confirm,
    Receipt,
    Exchange,
    Watch,
    Wait,
    Wake,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Outcome {
    Ok,
    Blocked,
    Unsupported,
    Invalid,
    Failed,
    Woken,
    Expired,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Row {
    at_ms: u64,
    operation: Operation,
    outcome: Outcome,
    elapsed_us: u64,
    stages_us: Vec<(Stage, u64)>,
    dropped: u64,
}

pub(crate) struct Attempt {
    start: Instant,
    stage: Stage,
    row: Row,
}

impl Attempt {
    pub(crate) fn new(operation: Operation, stage: Stage) -> Self {
        Self {
            start: Instant::now(),
            stage,
            row: Row {
                at_ms: 0,
                operation,
                outcome: Outcome::Ok,
                elapsed_us: 0,
                stages_us: Vec::new(),
                dropped: 0,
            },
        }
    }

    pub(crate) fn enter(&mut self, stage: Stage) {
        if cfg!(test) || SINK.get().is_some() {
            let elapsed = self.start.elapsed().as_micros() as u64;
            self.row
                .stages_us
                .push((self.stage, elapsed.saturating_sub(self.row.elapsed_us)));
            self.row.elapsed_us = elapsed;
        }
        self.stage = stage;
    }

    pub(crate) fn finish<T>(self, result: &io::Result<T>) {
        let outcome = match result {
            Ok(_) => Outcome::Ok,
            Err(error) => match error.kind() {
                io::ErrorKind::WouldBlock => Outcome::Blocked,
                io::ErrorKind::Unsupported => Outcome::Unsupported,
                io::ErrorKind::InvalidData => Outcome::Invalid,
                _ => Outcome::Failed,
            },
        };
        self.send(outcome);
    }

    pub(crate) fn waited(self, woken: bool) {
        self.send(if woken {
            Outcome::Woken
        } else {
            Outcome::Expired
        });
    }

    fn send(mut self, outcome: Outcome) {
        self.enter(self.stage);
        if self.row.stages_us.is_empty() {
            return;
        }
        if matches!(
            self.row.operation,
            Operation::Update | Operation::StockUpdate
        ) && matches!(outcome, Outcome::Ok)
            && !self
                .row
                .stages_us
                .iter()
                .any(|(stage, _)| matches!(stage, Stage::Join | Stage::Capture | Stage::Replay))
        {
            return; // unchanged scan, no local work
        }
        self.row.at_ms = millis(SystemTime::now());
        self.row.outcome = outcome;
        #[cfg(test)]
        let _ = tests::OBSERVED.try_with(|rows| {
            rows.borrow_mut()
                .push(serde_json::to_value(&self.row).unwrap());
        });
        if let Some(sink) = SINK.get() {
            enqueue(sink, self.row, &DROPPED);
        }
    }
}

fn enqueue(sink: &SyncSender<Row>, row: Row, dropped: &AtomicU64) {
    if sink.try_send(row).is_err() {
        dropped.fetch_add(1, Relaxed);
    }
}

fn millis(time: SystemTime) -> u64 {
    time.duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(crate) fn start(config: &Path, native: &Path) {
    let config = config.to_owned();
    let native = native.to_owned();
    let (tx, rx) = mpsc::sync_channel::<Row>(256);
    let writer = std::thread::Builder::new()
        .name("local-timings".into())
        .spawn(move || {
            let Ok(Some(dir)) = directory(&config, Some(&native)) else {
                return;
            };
            while let Ok(first) = rx.recv() {
                let mut rows = vec![first];
                let start = Instant::now();
                while rows.len() < BATCH {
                    let left = Duration::from_millis(125).saturating_sub(start.elapsed());
                    let Ok(row) = rx.recv_timeout(left) else {
                        break;
                    };
                    rows.push(row);
                }
                let lost = DROPPED.swap(0, Relaxed);
                rows[0].dropped = lost;
                if append(&dir, &rows).is_err() {
                    DROPPED.fetch_add(lost.saturating_add(rows.len() as u64), Relaxed);
                }
            }
        });
    if writer.is_ok() {
        let _ = SINK.set(tx);
    }
}

fn directory(config: &Path, create_for: Option<&Path>) -> io::Result<Option<File>> {
    let config = std::path::absolute(config)?;
    let root = config.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let parent = files::directory(root)?;
    let info = parent.metadata()?;
    // The install directory may be 0755. Only its owner can replace this child.
    // SAFETY: geteuid has no arguments and cannot fail.
    if info.mode() & 0o022 != 0 || info.uid() != unsafe { libc::geteuid() } {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let path = root.join(DIR);
    if files::optional_directory(&parent, OsStr::new(DIR))?.is_none() {
        if create_for.is_none() {
            return Ok(None);
        }
        let name = std::ffi::CString::new(DIR)?;
        // SAFETY: parent pins the checked directory and name is NUL-terminated.
        if unsafe { libc::mkdirat(parent.as_raw_fd(), name.as_ptr(), 0o700) } != 0 {
            return Err(io::Error::last_os_error());
        }
    }
    let dir = files::private_child(&parent, &path)?;
    let native = create_for.unwrap_or(Path::new(files::LIVE_ROOT));
    files::open_separate_capture_directory(&path, native)?;
    files::check_directory_path(&dir, &path)?;
    Ok(Some(dir))
}

fn segment(dir: &File, name: &str) -> io::Result<Option<File>> {
    match files::regular_file(dir, OsStr::new(name), LIMIT) {
        Ok(file) => {
            files::require_private(&file, "Private timings required")?;
            Ok(Some(file))
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn remove(dir: &File, name: &str) -> io::Result<()> {
    if segment(dir, name)?.is_some() {
        files::remove_at(dir, OsStr::new(name), 0)?;
    }
    Ok(())
}

fn append(dir: &File, rows: &[Row]) -> io::Result<()> {
    dir.try_lock().map_err(|_| io::ErrorKind::WouldBlock)?;
    let result = append_locked(dir, rows);
    dir.unlock()?;
    result
}

fn append_locked(dir: &File, rows: &[Row]) -> io::Result<()> {
    // A local 'touch timings-v1/disabled' also works with paired services
    // whose exact command line is verified. Only absence enables writing.
    if !matches!(files::regular_file(dir, OsStr::new("disabled"), 0),
        Err(e) if e.kind() == io::ErrorKind::NotFound)
    {
        return Ok(());
    }
    let current = OsStr::new(CURRENT);
    let existing = segment(dir, CURRENT)?.map(|f| f.metadata()).transpose()?;
    // Clear leaves an empty segment. Don't write back rows already queued
    // when the user cleared it. Normal rotation writes a nonempty segment.
    let cutoff = existing
        .as_ref()
        .filter(|m| m.len() == 0)
        .and_then(|m| m.modified().ok())
        .map(millis)
        .unwrap_or(0);
    let mut bytes = vec![b'\n']; // isolate a torn final record from the next batch
    for row in rows.iter().filter(|r| r.at_ms > cutoff) {
        let start = bytes.len();
        serde_json::to_writer(&mut bytes, row)?;
        bytes.push(b'\n');
        if bytes.len() - start > MAX_ROW {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
    if bytes.len() == 1 {
        return Ok(());
    }
    if existing.is_some_and(|m| m.len() + bytes.len() as u64 > LIMIT) {
        remove(dir, PREVIOUS)?;
        files::rename_new(dir, current, OsStr::new(PREVIOUS))?;
    }
    files::append_private(dir, current, LIMIT)?.write_all(&bytes)
}

fn inspect(dir: File, clear: bool) -> io::Result<Vec<u8>> {
    dir.try_lock().map_err(|_| io::ErrorKind::WouldBlock)?;
    let mut out = Vec::new();
    for name in [PREVIOUS, CURRENT] {
        if clear {
            remove(&dir, name)?;
        } else if let Some(file) = segment(&dir, name)? {
            let bytes = crate::store::read_stable(&file, LIMIT, None)?;
            for line in bytes.split_inclusive(|b| *b == b'\n') {
                if !line.ends_with(b"\n") || line.len() > MAX_ROW {
                    continue;
                }
                if let Ok(row) = serde_json::from_slice::<Row>(line) {
                    if row.stages_us.is_empty()
                        || row.stages_us.len() > 32
                        || row
                            .stages_us
                            .iter()
                            .try_fold(0u64, |t, (_, d)| t.checked_add(*d))
                            != Some(row.elapsed_us)
                    {
                        continue;
                    }
                    serde_json::to_writer(&mut out, &row)?;
                    out.push(b'\n');
                    if out.len() > 2 * LIMIT as usize {
                        return Err(io::ErrorKind::InvalidData.into());
                    }
                }
            }
        }
    }
    if clear {
        files::append_private(&dir, OsStr::new(CURRENT), LIMIT)?;
    }
    Ok(out)
}

// Match before any daemon mode. A typo or a mixed command must never fall
// through to profile enrollment, migration, D-Bus activation or network work.
pub(crate) fn command(args: &[OsString], default: &Path) -> Option<io::Result<()>> {
    let read = "--timing-history";
    let clear = "--clear-timing-history";
    if !args.iter().any(|arg| {
        let bytes = arg.as_encoded_bytes();
        bytes.starts_with(read.as_bytes()) || bytes.starts_with(clear.as_bytes())
    }) {
        return None;
    }
    Some((|| {
        let (cmd, config) = match args {
            [cmd] => (cmd, default),
            [cmd, flag, path] if flag == "--cloud-config" && Path::new(path).is_absolute() => {
                (cmd, Path::new(path))
            }
            _ => return Err(io::ErrorKind::InvalidInput.into()),
        };
        if cmd != read && cmd != clear {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        if let Some(dir) = directory(config, None)? {
            let bytes = inspect(dir, cmd == clear)?;
            io::stdout().lock().write_all(&bytes)?;
        }
        Ok(())
    })())
}

#[cfg(test)]
pub(crate) mod tests;
