//! Retain the descriptor from an editor save instead of reopening a path that
//! a second writer may already have replaced.

use std::{
    collections::HashMap,
    ffi::CString,
    fs::{self, File, OpenOptions},
    io::{self, Read},
    mem::size_of,
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::fs::{FileExt, MetadataExt, OpenOptionsExt},
    },
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tokio::io::{unix::AsyncFd, Interest};

use crate::store::FileStamp;
#[path = "editor_moves.rs"]
mod moves;
pub(super) use moves::Moves;

const MAX_FILES: usize = 32;
const MAX_PAGE: u64 = 32 << 20;
const EVENT_SIZE: usize = size_of::<libc::fanotify_event_metadata>();
const EVENTS: u64 = libc::FAN_CLOSE_WRITE | libc::FAN_EVENT_ON_CHILD;

pub(super) struct EditorSaves {
    group: AsyncFd<File>,
    directories: HashMap<PathBuf, File>,
    pending: Vec<(File, Instant)>,
}

pub(super) struct Batch {
    files: Vec<(i32, File)>,
    pub(super) gap: bool,
}

pub(super) struct SavedPage {
    pub(super) doc: String,
    pub(super) page: String,
    pub(super) bytes: Vec<u8>,
    pub(super) named_generation: Option<FileStamp>,
}

impl EditorSaves {
    pub(super) fn new() -> io::Result<Self> {
        let fd = unsafe {
            libc::fanotify_init(
                libc::FAN_CLASS_NOTIF | libc::FAN_CLOEXEC | libc::FAN_NONBLOCK,
                (libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NONBLOCK) as u32,
            )
        };
        if fd == -1 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            group: AsyncFd::new(unsafe { File::from_raw_fd(fd) })?,
            directories: HashMap::new(),
            pending: Vec::new(),
        })
    }

    pub(super) fn watch(&mut self, directory: &Path) -> io::Result<()> {
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
            .open(directory)?;
        if let Some(old) = self.directories.get(directory) {
            if same_inode(&old.metadata()?, &file.metadata()?) {
                return Ok(());
            }
            self.unwatch(directory)?;
        }
        // Kernel mark and descriptor limits govern capacity. Retain the open
        // directory so a replacement inode cannot stand in for this watch.
        self.mark(&file, libc::FAN_MARK_ADD)?;
        self.directories.insert(directory.to_owned(), file);
        Ok(())
    }

    pub(super) fn unwatch(&mut self, directory: &Path) -> io::Result<()> {
        if let Some(file) = self.directories.get(directory) {
            self.mark(file, libc::FAN_MARK_REMOVE)?;
        }
        self.directories.remove(directory);
        Ok(())
    }

    fn mark(&self, dir: &File, action: u32) -> io::Result<()> {
        let path = CString::new(format!("/proc/self/fd/{}", dir.as_raw_fd())).unwrap();
        let result = unsafe {
            libc::fanotify_mark(
                self.group.get_ref().as_raw_fd(),
                action,
                EVENTS,
                libc::AT_FDCWD,
                path.as_ptr(),
            )
        };
        if result != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub(super) async fn next(&self) -> io::Result<Batch> {
        if self.pending.is_empty() {
            return self.group.async_io(Interest::READABLE, read_batch).await;
        }
        // A close can precede rename. Retry the pinned descriptor promptly
        // even if the rename produces no subsequent close notification.
        tokio::select! {
            result = self.group.async_io(Interest::READABLE, read_batch) => result,
            _ = tokio::time::sleep(Duration::from_millis(35)) => Ok(Batch { files: Vec::new(), gap: false }),
        }
    }

    pub(super) fn captures(
        &mut self,
        batch: Batch,
        mut editor: impl FnMut(i32) -> bool,
        mut active: impl FnMut(&str, &str) -> bool,
        mut save: impl FnMut(SavedPage) -> io::Result<()>,
    ) -> bool {
        let mut gap = batch.gap;
        for (pid, file) in batch.files {
            if editor(pid) {
                if self.pending.len() >= MAX_FILES {
                    gap = true;
                    continue;
                }
                self.pending
                    .push((file, Instant::now() + Duration::from_millis(250)));
            } else if u32::try_from(pid) != Ok(std::process::id()) {
                // Preserve bytes, but do not qualify ancestry through a
                // competing writer in the notification group.
                gap = true;
            }
        }
        for (file, deadline) in std::mem::take(&mut self.pending) {
            let result = self.capture(&file, deadline, &mut active);
            match result {
                Ok(Capture::Wait) => self.pending.push((file, deadline)),
                Ok(Capture::Save(bytes)) => {
                    if let Err(error) = save(bytes) {
                        gap = true;
                        eprintln!("paired editor saves: {error}");
                    }
                }
                Ok(Capture::Skip) => (),
                Err(error)
                    if error.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline =>
                {
                    self.pending.push((file, deadline));
                }
                Err(error) => {
                    gap = true;
                    eprintln!("paired editor saves: {error}");
                }
            }
        }
        gap
    }

    fn capture(
        &self,
        file: &File,
        deadline: Instant,
        active: &mut impl FnMut(&str, &str) -> bool,
    ) -> io::Result<Capture> {
        let path = fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))?;
        let Some(parent) = path.parent() else {
            return Ok(Capture::Skip);
        };
        let Some(marked) = self.directories.get(parent) else {
            return Ok(Capture::Skip);
        };
        let Some(doc) = parent.file_name().and_then(|id| id.to_str()) else {
            return Ok(Capture::Skip);
        };
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            return Ok(Capture::Skip);
        };
        let visible_name = name.strip_suffix(" (deleted)").unwrap_or(name);
        let Some(page) = [".rm", ".rm.tmp", ".rm.backup", ".rm.remote"]
            .iter()
            .find_map(|suffix| visible_name.strip_suffix(suffix))
        else {
            return Ok(Capture::Skip);
        };
        let registered = marked.metadata()?;
        if !active(doc, page) || !same_inode(&fs::symlink_metadata(parent)?, &registered) {
            return Ok(Capture::Skip);
        }
        if name == visible_name && name.ends_with(".rm.tmp") && Instant::now() < deadline {
            return Ok(Capture::Wait);
        }
        let meta = file.metadata()?;
        if !meta.is_file() || meta.nlink() > 1 || meta.len() == 0 || meta.len() > MAX_PAGE {
            return Ok(Capture::Skip);
        }
        let stamp = FileStamp::from_metadata(&meta)
            .ok_or_else(|| io::Error::other("missing save generation"))?;
        let mut bytes = vec![0; meta.len() as usize];
        let read = file.read_exact_at(&mut bytes, 0);
        if FileStamp::from_metadata(&file.metadata()?).as_ref() != Some(&stamp) {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "editor save changed during capture",
            ));
        }
        read?;
        let named_generation = fs::symlink_metadata(parent.join(format!("{page}.rm")))
            .ok()
            .filter(|named| named.is_file() && named.nlink() == 1)
            .and_then(|named| FileStamp::from_metadata(&named))
            .filter(|named| {
                named == &stamp
                    && fs::symlink_metadata(parent).is_ok_and(|dir| same_inode(&dir, &registered))
            });
        Ok(Capture::Save(SavedPage {
            doc: doc.to_owned(),
            page: page.to_owned(),
            bytes,
            named_generation,
        }))
    }
}

enum Capture {
    Wait,
    Skip,
    Save(SavedPage),
}

fn same_inode(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    a.is_dir() && b.is_dir() && (a.dev(), a.ino()) == (b.dev(), b.ino())
}

fn read_batch(file: &File) -> io::Result<Batch> {
    let mut bytes = [0u8; EVENT_SIZE * MAX_FILES];
    let len = (&*file).read(&mut bytes)?;
    if len == 0 {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "editor save observer closed",
        ));
    }
    let mut batch = Batch {
        files: Vec::new(),
        gap: len % EVENT_SIZE != 0,
    };
    // No FAN_REPORT_* flags. Each returned record has fixed-size metadata.
    for bytes in bytes[..len].chunks_exact(EVENT_SIZE) {
        let event = unsafe {
            bytes
                .as_ptr()
                .cast::<libc::fanotify_event_metadata>()
                .read_unaligned()
        };
        let file = (event.fd >= 0).then(|| unsafe { File::from_raw_fd(event.fd) });
        if event.vers != libc::FANOTIFY_METADATA_VERSION
            || event.event_len as usize != EVENT_SIZE
            || event.metadata_len as usize != EVENT_SIZE
            || event.mask & libc::FAN_Q_OVERFLOW != 0
        {
            batch.gap = true;
        } else if let Some(file) = file.filter(|_| event.mask & libc::FAN_CLOSE_WRITE != 0) {
            batch.files.push((event.pid, file));
        }
    }
    Ok(batch)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn editor_save_watches_cover_a_large_library() {
        let mut saves = match EditorSaves::new() {
            Ok(saves) => saves,
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                eprintln!("editor save watcher test requires fanotify permission");
                return;
            }
            Err(error) => panic!("could not open the editor save watcher: {error}"),
        };
        let count = std::env::var("WEFT_TEST_SAVE_DIRECTORIES")
            .ok()
            .and_then(|count| count.parse::<usize>().ok())
            .unwrap_or(256);
        assert!(count > 128);
        let library = tempfile::tempdir().unwrap();
        let started = Instant::now();
        for index in 0..count {
            let directory = library.path().join(index.to_string());
            fs::create_dir(&directory).unwrap();
            saves.watch(&directory).unwrap();
        }
        eprintln!(
            "armed {count} editor directories in {:?}",
            started.elapsed()
        );

        let last_doc = (count - 1).to_string();
        let directory = library.path().join(&last_doc);
        let temp = directory.join("final-page.rm.tmp");
        fs::write(&temp, b"last notebook").unwrap();
        fs::rename(temp, directory.join("final-page.rm")).unwrap();

        let batch = tokio::time::timeout(Duration::from_secs(2), saves.next())
            .await
            .unwrap()
            .unwrap();
        let mut retained = Vec::new();
        assert!(!saves.captures(
            batch,
            |pid| u32::try_from(pid) == Ok(std::process::id()),
            |doc, page| doc == last_doc && page == "final-page",
            |save| {
                assert!(save.named_generation.is_some());
                retained.push(save.bytes);
                Ok(())
            },
        ));
        assert_eq!(retained, vec![b"last notebook".to_vec()]);
    }
}
