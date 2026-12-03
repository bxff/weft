use super::{atomic_write_durable, safe_id, sync_directory};
use std::fs;
use std::io;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};

const SUFFIX: &str = ".pending";

#[derive(Clone)]
pub(super) struct Queue(pub(super) PathBuf);

fn read_marker(path: &Path) -> io::Result<bool> {
    match fs::read(path)?.as_slice() {
        b"metadata" => Ok(false),
        b"content" => Ok(true),
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid editor reload marker",
        )),
    }
}

impl Queue {
    pub(super) fn record(&self, doc: &str, content: bool) -> io::Result<()> {
        match fs::DirBuilder::new().mode(0o700).create(&self.0) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                if !fs::symlink_metadata(&self.0)?.is_dir() {
                    return Err(error);
                }
            }
            result => result?,
        }
        // Certify the directory link even if a previous attempt died while
        // creating the queue.
        sync_directory(
            self.0
                .parent()
                .ok_or_else(|| io::Error::other("reload queue has no parent"))?,
        )?;
        let path = self.0.join(format!("{doc}{SUFFIX}"));
        let was_content = match read_marker(&path) {
            Ok(value) => value,
            Err(error) if error.kind() == io::ErrorKind::NotFound => false,
            Err(error) => return Err(error),
        };
        let content = content || was_content;
        atomic_write_durable(&path, if content { b"content" } else { b"metadata" })
    }

    pub(super) fn pending(&self) -> io::Result<Vec<(String, bool)>> {
        let entries = match fs::read_dir(&self.0) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error),
        };
        let mut pending = Vec::new();
        for entry in entries {
            let entry = entry?;
            let name = entry.file_name();
            let Some(doc) = name
                .to_str()
                .and_then(|name| name.strip_suffix(SUFFIX))
                .filter(|doc| safe_id(doc))
            else {
                continue;
            };
            let content = match read_marker(&entry.path()) {
                Ok(content) => content,
                Err(error) => {
                    eprintln!("cloud: could not read editor reload for {doc}: {error}");
                    continue;
                }
            };
            pending.push((doc.to_owned(), content));
        }
        Ok(pending)
    }

    pub(super) fn acknowledge(&self, doc: &str) -> io::Result<()> {
        fs::remove_file(self.0.join(format!("{doc}{SUFFIX}")))?;
        sync_directory(&self.0)
    }
}
