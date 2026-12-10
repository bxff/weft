//! Correlate directory renames with the separately attributed editor close.
//! A missing, extra, or unknown canonical transition prevents a merge grant.

use std::{
    collections::{HashMap, HashSet},
    ffi::{CString, OsStr},
    fs::File,
    io::{self, Read},
    mem::size_of,
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::ffi::OsStrExt,
    },
    path::Path,
    sync::Mutex,
};

pub(in crate::cloud::paired) struct Moves {
    events: File,
    inner: Mutex<State>,
}

#[derive(Default)]
struct State {
    pages: HashMap<(i32, String), Transition>,
    from: HashMap<u32, (i32, String)>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Transition {
    Armed,
    Installed,
    BackingUp(u32),
    BackedUp,
    Saved,
    Invalid,
}

const MASK: u32 = libc::IN_MOVED_FROM
    | libc::IN_MOVED_TO
    | libc::IN_CREATE
    | libc::IN_DELETE
    | libc::IN_MODIFY
    | libc::IN_DELETE_SELF
    | libc::IN_MOVE_SELF
    | libc::IN_ONLYDIR
    | libc::IN_DONT_FOLLOW;

impl Moves {
    pub(in crate::cloud::paired) fn new() -> io::Result<Self> {
        let fd = unsafe { libc::inotify_init1(libc::IN_CLOEXEC | libc::IN_NONBLOCK) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            events: unsafe { File::from_raw_fd(fd) },
            inner: Mutex::default(),
        })
    }

    pub(in crate::cloud::paired) fn arm(&self, directory: &Path, page: &str) -> io::Result<i32> {
        self.watch(directory, page, Transition::Armed)
    }

    pub(in crate::cloud::paired) fn arm_existing(&self, directory: &Path, page: &str) -> io::Result<i32> {
        self.watch(directory, page, Transition::Installed)
    }

    fn watch(&self, directory: &Path, page: &str, initial: Transition) -> io::Result<i32> {
        let mut state = self.inner.lock().unwrap();
        self.drain(&mut state)?;
        let path = CString::new(directory.as_os_str().as_bytes())?;
        let wd = unsafe { libc::inotify_add_watch(self.events.as_raw_fd(), path.as_ptr(), MASK) };
        if wd < 0 {
            return Err(io::Error::last_os_error());
        }
        state.pages.insert((wd, page.to_owned()), initial);
        Ok(wd)
    }

    pub(in crate::cloud::paired) fn witnessed(&self, wd: i32, page: &str) -> bool {
        let mut state = self.inner.lock().unwrap();
        self.drain(&mut state).is_ok() && state.pages.get(&(wd, page.to_owned())) == Some(&Transition::Saved)
    }

    pub(in crate::cloud::paired) fn invalidated(&self) -> io::Result<HashSet<(i32, String)>> {
        let mut state = self.inner.lock().unwrap();
        self.drain(&mut state)?;
        Ok(state.pages.iter()
            .filter(|(_, transition)| **transition == Transition::Invalid)
            .map(|(key, _)| key.clone())
            .collect())
    }

    pub(in crate::cloud::paired) fn remove(&self, wd: i32, page: &str) {
        let mut state = self.inner.lock().unwrap();
        state.pages.remove(&(wd, page.to_owned()));
        if !state.pages.keys().any(|(other, _)| *other == wd) {
            unsafe { libc::inotify_rm_watch(self.events.as_raw_fd(), wd) };
        }
    }

    fn drain(&self, state: &mut State) -> io::Result<()> {
        let mut buf = [0; 16384];
        loop {
            let len = match (&self.events).read(&mut buf) {
                Ok(len) => len,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => return Ok(()),
                Err(error) => return Err(error),
            };
            if len == 0 {
                return Err(io::Error::other("paired native transition watch closed"));
            }
            let mut pending = &buf[..len];
            while !pending.is_empty() {
                let (header, rest) = pending
                    .split_at_checked(size_of::<libc::inotify_event>())
                    .ok_or_else(|| io::Error::other("short native transition event"))?;
                let event = unsafe {
                    header
                        .as_ptr()
                        .cast::<libc::inotify_event>()
                        .read_unaligned()
                };
                let (name, rest) = rest
                    .split_at_checked(event.len as usize)
                    .ok_or_else(|| io::Error::other("short native transition name"))?;
                let end = name
                    .iter()
                    .position(|byte| *byte == 0)
                    .unwrap_or(name.len());
                state.observe(
                    event,
                    OsStr::from_bytes(&name[..end]).to_str().unwrap_or(""),
                );
                pending = rest;
            }
        }
    }
}

impl State {
    fn observe(&mut self, event: libc::inotify_event, name: &str) {
        if event.mask
            & (libc::IN_Q_OVERFLOW | libc::IN_MOVE_SELF | libc::IN_DELETE_SELF | libc::IN_IGNORED)
            != 0
        {
            for ((wd, _), stage) in &mut self.pages {
                if event.wd < 0 || event.wd == *wd {
                    *stage = Transition::Invalid;
                }
            }
            self.from.clear();
            return;
        }
        if event.mask & libc::IN_MOVED_FROM != 0 {
            if self.from.len() >= 128 {
                self.from.clear();
            }
            self.from.insert(event.cookie, (event.wd, name.to_owned()));
        }
        let source = (event.mask & libc::IN_MOVED_TO != 0)
            .then(|| self.from.remove(&event.cookie))
            .flatten();
        let Some((page, suffix)) = name.split_once(".rm") else {
            return;
        };
        let Some(stage) = self.pages.get_mut(&(event.wd, page.to_owned())) else {
            return;
        };
        let canonical = || format!("{page}.rm");
        match suffix {
            ".remote" => *stage = Transition::Invalid,
            ".backup" if matches!(*stage, Transition::BackingUp(_)) => {
                *stage = match (*stage, source) {
                    (Transition::BackingUp(cookie), Some((wd, from)))
                        if event.wd == wd && event.cookie == cookie && from == canonical() =>
                    {
                        Transition::BackedUp
                    }
                    _ => Transition::Invalid,
                };
            }
            "" => {
                *stage = match (*stage, source) {
                    (Transition::Armed, Some((wd, from)))
                        if wd == event.wd && from.starts_with(crate::store::DURABLE_TEMP_PREFIX) =>
                    {
                        Transition::Installed
                    }
                    (Transition::Installed, _) if event.mask & libc::IN_MOVED_FROM != 0 => {
                        Transition::BackingUp(event.cookie)
                    }
                    (Transition::Installed | Transition::BackedUp, Some((wd, from)))
                        if wd == event.wd && from == format!("{page}.rm.tmp") =>
                    {
                        Transition::Saved
                    }
                    _ => Transition::Invalid,
                }
            }
            _ => (),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn observes_editor_backup_and_rename_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        let moves = Moves::new().unwrap();
        let wd = moves.arm(path, "page").unwrap();
        let staged = path.join(format!("{}fixture", crate::store::DURABLE_TEMP_PREFIX));
        fs::write(&staged, b"published").unwrap();
        let page = path.join("page.rm");
        fs::rename(staged, &page).unwrap();

        let temp = path.join("page.rm.tmp");
        fs::write(&temp, b"editor").unwrap();
        fs::rename(&page, path.join("page.rm.backup")).unwrap();
        fs::rename(&temp, &page).unwrap();
        assert!(moves.witnessed(wd, "page"));

        fs::write(&temp, b"later save").unwrap();
        fs::rename(&page, path.join("page.rm.backup")).unwrap();
        fs::rename(&temp, &page).unwrap();
        assert!(!moves.witnessed(wd, "page"));
        assert!(moves.invalidated().unwrap().contains(&(wd, "page".into())));
        moves.remove(wd, "page");

        let wd = moves.arm_existing(path, "page").unwrap();
        fs::write(&temp, b"save from the untouched page").unwrap();
        fs::rename(&page, path.join("page.rm.backup")).unwrap();
        fs::rename(&temp, page).unwrap();
        assert!(moves.witnessed(wd, "page"));
    }
}
