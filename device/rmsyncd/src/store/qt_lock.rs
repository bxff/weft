//! Linux Qt lock-file compatibility for the tablet's shared native store.

use std::{
    ffi::CStr,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::{
        fd::AsRawFd,
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
    path::{Path, PathBuf},
};

pub(crate) struct NotebookLocks {
    library: QtLock,
    entry: QtLock,
}

impl NotebookLocks {
    fn names(doc: &str) -> io::Result<[PathBuf; 2]> {
        if !crate::native_capture::uuid(doc) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid native notebook ID",
            ));
        }
        #[cfg(test)]
        if let Ok(paths) = super::TEST_EDITOR_LOCKS.try_with(|(dir, attempted)| {
            attempted.notify_waiters();
            [
                dir.join(format!("{doc}.lock")),
                dir.join("library-enumeration.lock"),
            ]
        }) {
            return Ok(paths);
        }
        Ok([
            Path::new("/tmp").join(format!("{doc}.lock")),
            PathBuf::from("/tmp/library-enumeration.lock"),
        ])
    }

    // This is only a cheap early-out for a busy editor. A positive result
    // still needs normal lock acquisition to distinguish an abandoned lock.
    // Neither outcome replaces the real check around the physical operation.
    pub(crate) fn preflight(doc: &str) -> io::Result<()> {
        for path in Self::names(doc)? {
            if path.try_exists()? || path.with_extension("lock.rmlock").try_exists()? {
                drop(Self::acquire(doc)?);
                break;
            }
        }
        Ok(())
    }

    pub(crate) fn acquire(doc: &str) -> io::Result<Self> {
        let [entry, library] = Self::names(doc)?;
        let identity = lock_record()?;
        // Xochitl takes the entry lock before the enumeration lock.
        let entry = QtLock::acquire(entry, &identity)?;
        let library = QtLock::acquire(library, &identity)?;
        Ok(Self { library, entry })
    }

    pub(crate) fn verify(&self) -> io::Result<()> {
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
        let file = match temp.persist_noclobber(&path) {
            Err(failure) if failure.error.kind() == io::ErrorKind::AlreadyExists => {
                Self::clear_abandoned(&path, record)?;
                failure
                    .file
                    .persist_noclobber(&path)
                    .map_err(|failure| failure.error)?
            }
            result => result.map_err(|failure| failure.error)?,
        };
        Ok(Self {
            _file: file,
            path,
            identity,
        })
    }

    fn clear_abandoned(path: &Path, current: &[u8]) -> io::Result<()> {
        let busy = || io::Error::new(io::ErrorKind::WouldBlock, "native notebook lock is busy");
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        let info = file.metadata()?;
        if !info.is_file()
            || info.uid() != unsafe { libc::geteuid() }
            || info.len() > 1024
            || unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0
        {
            return Err(busy());
        }
        let mut saved = String::new();
        (&file).take(1024).read_to_string(&mut saved)?;
        let (pid, identity) = saved.split_once('\n').ok_or_else(busy)?;
        let pid: libc::pid_t = pid.parse().map_err(|_| busy())?;
        // Reclaim only our own lock from a dead process. Leave native locks alone.
        if Some(identity.as_bytes()) != current.splitn(2, |b| *b == b'\n').nth(1)
            || pid <= 0
            || unsafe { libc::kill(pid, 0) } == 0
            || io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
        {
            return Err(busy());
        }
        let stale = Self {
            _file: file,
            path: path.to_owned(),
            identity: (info.dev(), info.ino()),
        };
        if !stale.is_named() {
            return Err(busy());
        }
        drop(stale);
        Ok(())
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
