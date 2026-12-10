//! Linux Qt lock-file compatibility for the tablet's shared native store.

use std::{
    ffi::CStr,
    fs::{self, File},
    io::{self, Write},
    os::{fd::AsRawFd, unix::fs::MetadataExt},
    path::{Path, PathBuf},
};

pub(super) struct NotebookLocks {
    library: QtLock,
    entry: QtLock,
}

impl NotebookLocks {
    pub(super) fn acquire(doc: &str) -> io::Result<Self> {
        if !crate::stock_intake::uuid(doc) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid native notebook ID",
            ));
        }
        let identity = lock_record()?;
        // Xochitl takes the entry lock before the enumeration lock.
        let entry = QtLock::acquire(Path::new("/tmp").join(format!("{doc}.lock")), &identity)?;
        let library = QtLock::acquire(PathBuf::from("/tmp/library-enumeration.lock"), &identity)?;
        Ok(Self { library, entry })
    }

    pub(super) fn verify(&self) -> io::Result<()> {
        self.entry.verify()?;
        self.library.verify()
    }
}

struct QtLock {
    lock: LockFile,
    cleanup: LockFile,
}

impl QtLock {
    fn acquire(path: PathBuf, record: &[u8]) -> io::Result<Self> {
        // Qt uses this adjacent lock to serialize stale-file removal. A reaper
        // with an old file descriptor must not unlink a new lock at this path.
        let mut cleanup = path.as_os_str().to_owned();
        cleanup.push(".rmlock");
        let cleanup = LockFile::acquire(PathBuf::from(cleanup), record)?;
        let lock = LockFile::acquire(path, record)?;
        Ok(Self { lock, cleanup })
    }

    fn verify(&self) -> io::Result<()> {
        if !self.lock.is_named() || !self.cleanup.is_named() {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "native lock pathname changed",
            ));
        }
        Ok(())
    }
}

struct LockFile {
    _file: File,
    path: PathBuf,
    identity: (u64, u64),
}

impl LockFile {
    fn acquire(path: PathBuf, record: &[u8]) -> io::Result<Self> {
        let dir = path
            .parent()
            .ok_or_else(|| io::Error::other("missing lock directory"))?;
        let mut temp = tempfile::Builder::new()
            .prefix(".weft-lock-")
            .tempfile_in(dir)?;
        let metadata = temp.as_file().metadata()?;
        let identity = (metadata.dev(), metadata.ino());
        // Publish only after both the record and the flock are in place. Qt's
        // stale cleanup takes the same flock before unlinking the lock path.
        if unsafe { libc::flock(temp.as_file().as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(io::Error::last_os_error());
        }
        temp.write_all(record)?;
        let file = temp.persist_noclobber(&path).map_err(|failure| {
            if failure.error.kind() == io::ErrorKind::AlreadyExists {
                io::Error::new(io::ErrorKind::WouldBlock, "native notebook lock is busy")
            } else {
                failure.error
            }
        })?;
        Ok(Self {
            _file: file,
            path,
            identity,
        })
    }

    fn is_named(&self) -> bool {
        fs::symlink_metadata(&self.path)
            .is_ok_and(|m| m.is_file() && (m.dev(), m.ino()) == self.identity)
    }
}

impl Drop for LockFile {
    fn drop(&mut self) {
        // Keep the flock held until our own pathname is removed.
        if self.is_named() {
            if let Err(error) = fs::remove_file(&self.path) {
                eprintln!("native lock: could not remove lock file: {error}");
            }
        }
    }
}

fn lock_record() -> io::Result<Vec<u8>> {
    let exe = fs::read_link("/proc/self/exe")?;
    let exe = exe
        .file_name()
        .ok_or_else(|| io::Error::other("missing native lock process name"))?;
    let exe = exe
        .to_str()
        .ok_or_else(|| io::Error::other("invalid native lock process name"))?;
    let exe = exe.strip_suffix(" (deleted)").unwrap_or(exe);
    let mut hostname = [0_u8; 256];
    if unsafe { libc::gethostname(hostname.as_mut_ptr().cast(), hostname.len()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let hostname = CStr::from_bytes_until_nul(&hostname)
        .ok()
        .and_then(|name| name.to_str().ok())
        .ok_or_else(|| io::Error::other("invalid native lock hostname"))?;
    let machine = fs::read_to_string("/var/lib/dbus/machine-id").unwrap_or_default();
    let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap_or_default();
    let identity = [exe, hostname, machine.trim(), boot.trim()];
    if identity.iter().any(|part| part.contains(['\n', '\r'])) {
        return Err(io::Error::other("invalid native lock identity"));
    }
    Ok(format!("{}\n{}\n", std::process::id(), identity.join("\n")).into_bytes())
}
