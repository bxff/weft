//! The v8 stock index uses Qt's big-endian stream encoding. Keep reads
//! independent of the companion's legacy index patching path.

use super::{verify_installed_page_path, FileStamp};
use serde::{Deserialize, Serialize};
use std::{
    fs::OpenOptions,
    io::{self, Read},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
};

const MAX_INDEX_BYTES: usize = 16 << 20;
const MAX_FIELD_BYTES: usize = 4096;
const HAS_CHILDREN: u32 = 0x8000_0000;
const MIN_NODE_BYTES: usize = 41;

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct StockIndexedPage {
    pub generation: i64,
    pub sha256: [u8; 32],
    stamp: FileStamp,
}

impl StockIndexedPage {
    pub(super) fn at_path(&self, path: &Path) -> bool {
        verify_installed_page_path(path, &Some(self.stamp.clone())).is_ok()
    }

    pub(crate) fn advanced_from(&self, previous: &Self, target: &str) -> bool {
        self.generation >= previous.generation
            && self.stamp != previous.stamp
            && self.sha256 != previous.sha256
            && hex::encode(self.sha256) == target
    }
}

pub(super) fn read_page(
    path: &Path,
    doc: &str,
    page: &str,
) -> io::Result<Option<StockIndexedPage>> {
    let (stamp, contents) = read_stable(path)?;
    let observed = Index::parse(
        &contents,
        doc.as_bytes(),
        format!("{doc}/{page}.rm").as_bytes(),
    )?;
    if observed.is_none() {
        return Ok(None);
    }
    let (current, repeated) = read_stable(path)?;
    if stamp != current || contents != repeated {
        return Err(io::Error::new(
            io::ErrorKind::WouldBlock,
            "stock index changed during observation",
        ));
    }
    Ok(observed.map(|(generation, sha256)| StockIndexedPage {
        generation,
        sha256,
        stamp,
    }))
}

fn read_stable(path: &Path) -> io::Result<(FileStamp, Vec<u8>)> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.nlink() != 1 || metadata.len() > MAX_INDEX_BYTES as u64 {
        return Err(invalid());
    }
    let stamp = FileStamp::from_metadata(&metadata).ok_or_else(invalid)?;
    let mut contents = Vec::with_capacity(metadata.len() as usize);
    (&file)
        .take(metadata.len() + 1)
        .read_to_end(&mut contents)?;
    verify_installed_page_path(path, &Some(stamp.clone()))?;
    if contents.len() as u64 != metadata.len()
        || FileStamp::from_metadata(&file.metadata()?).as_ref() != Some(&stamp)
    {
        return Err(io::Error::new(
            io::ErrorKind::WouldBlock,
            "stock index changed while reading",
        ));
    }
    Ok((stamp, contents))
}

struct Index<'a>(&'a [u8]);

struct Node<'a> {
    key: &'a [u8],
    digest: Option<[u8; 32]>,
    children: usize,
    flags: u32,
}

impl<'a> Index<'a> {
    fn parse(contents: &'a [u8], doc: &[u8], path: &[u8]) -> io::Result<Option<(i64, [u8; 32])>> {
        let mut index = Self(contents);
        if index.field()? != Some(b"rM sync tree".as_slice()) || index.u32()? != 8 {
            return Err(invalid());
        }
        index.take(8)?;
        let generation = i64::from_be_bytes(index.take(8)?.try_into().unwrap());
        // The account QString has the same byte length prefix. Skip its value.
        if generation <= 0
            || !index
                .field()?
                .is_some_and(|value| !value.is_empty() && value.len() % 2 == 0)
        {
            return Err(invalid());
        }
        let root = index.node()?;
        if root.key != b"." {
            return Err(invalid());
        }
        let mut target_entry = false;
        let mut target_leaf = false;
        let mut digest = None;
        for _ in 0..root.children {
            let entry = index.node()?;
            if entry.key == b"." {
                return Err(invalid());
            }
            let matches = entry.key == doc;
            if matches && (entry.digest.is_none() || std::mem::replace(&mut target_entry, true)) {
                return Err(invalid());
            }
            for _ in 0..entry.children {
                let leaf = index.node()?;
                if leaf.children != 0 {
                    return Err(invalid());
                }
                if leaf.key == path {
                    if !matches || std::mem::replace(&mut target_leaf, true) {
                        return Err(invalid());
                    }
                    if leaf.flags == 0 {
                        digest = leaf.digest;
                    }
                }
            }
        }
        if !index.0.is_empty() {
            return Err(invalid());
        }
        Ok(digest.map(|sha256| (generation, sha256)))
    }

    fn take(&mut self, len: usize) -> io::Result<&'a [u8]> {
        let (head, tail) = self.0.split_at_checked(len).ok_or_else(invalid)?;
        self.0 = tail;
        Ok(head)
    }

    fn u32(&mut self) -> io::Result<u32> {
        Ok(u32::from_be_bytes(self.take(4)?.try_into().unwrap()))
    }

    fn field(&mut self) -> io::Result<Option<&'a [u8]>> {
        let len = self.u32()?;
        if len == u32::MAX {
            return Ok(None);
        }
        if len as usize > MAX_FIELD_BYTES {
            return Err(invalid());
        }
        self.take(len as usize).map(Some)
    }

    fn node(&mut self) -> io::Result<Node<'a>> {
        // Version 3 leaf, entry and root layouts are verified for the current v8 writer.
        if self.u32()? != 3 {
            return Err(invalid());
        }
        let key = self
            .field()?
            .filter(|value| !value.is_empty())
            .ok_or_else(invalid)?;
        let digest = self
            .field()?
            .map(|bytes| bytes.try_into().map_err(|_| invalid()))
            .transpose()?;
        let marker = self.u32()?;
        let children = self.u32()? as usize;
        let flags = self.u32()?;
        self.take(16)?;
        if marker != if children == 0 { 0 } else { HAS_CHILDREN }
            || children > self.0.len() / MIN_NODE_BYTES
        {
            return Err(invalid());
        }
        Ok(Node {
            key,
            digest,
            children,
            flags,
        })
    }
}

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "unsupported or incomplete stock index",
    )
}

#[cfg(test)]
pub(super) fn fixture(doc: &str, leaves: &[(&str, [u8; 32], u32)]) -> Vec<u8> {
    fn field(bytes: &mut Vec<u8>, value: &[u8]) {
        bytes.extend_from_slice(&(value.len() as u32).to_be_bytes());
        bytes.extend_from_slice(value);
    }
    fn node(bytes: &mut Vec<u8>, key: &str, hash: &[u8; 32], count: usize, flags: u32) {
        bytes.extend_from_slice(&3u32.to_be_bytes());
        field(bytes, key.as_bytes());
        field(bytes, hash);
        let marker = if count == 0 { 0 } else { HAS_CHILDREN };
        bytes.extend_from_slice(&marker.to_be_bytes());
        bytes.extend_from_slice(&(count as u32).to_be_bytes());
        bytes.extend_from_slice(&flags.to_be_bytes());
        bytes.extend_from_slice(&[0; 16]);
    }
    let mut bytes = Vec::new();
    field(&mut bytes, b"rM sync tree");
    bytes.extend_from_slice(&8u32.to_be_bytes());
    bytes.extend_from_slice(&0i64.to_be_bytes());
    bytes.extend_from_slice(&1i64.to_be_bytes());
    field(&mut bytes, &[0, b'x']);
    node(&mut bytes, ".", &[0; 32], 1, 0);
    node(&mut bytes, doc, &[0; 32], leaves.len(), 0);
    for (key, hash, flags) in leaves {
        node(&mut bytes, key, hash, 0, *flags);
    }
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn reads_only_the_unique_live_canonical_page_from_a_complete_index() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join(".tree");
        let remote = ("doc/page.rm.remote", [9; 32], 0);
        let before = ("doc/page.rm", [1; 32], 0);
        let after = ("doc/page.rm", [2; 32], 0);
        fs::write(&path, fixture("doc", &[remote, before])).unwrap();
        let first = read_page(&path, "doc", "page").unwrap().unwrap();
        assert_eq!(first.sha256, before.1);
        assert!(first.at_path(&path));
        assert!(!first.advanced_from(&first, &hex::encode(before.1)));
        let next = root.path().join("next");
        fs::write(&next, fixture("doc", &[remote, after])).unwrap();
        fs::rename(next, &path).unwrap();
        let second = read_page(&path, "doc", "page").unwrap().unwrap();
        assert!(second.advanced_from(&first, &hex::encode(after.1)));
        assert!(!second.advanced_from(&first, &hex::encode(remote.1)));
        assert!(!first.at_path(&path));
        let mut truncated = fixture("doc", &[after]);
        truncated.pop();
        for bytes in [
            fixture("doc", &[before, after]),
            fixture("wrong-parent", &[after]),
            truncated,
        ] {
            fs::write(&path, bytes).unwrap();
            assert_eq!(
                read_page(&path, "doc", "page").err().unwrap().kind(),
                io::ErrorKind::InvalidData
            );
        }
        fs::write(&path, fixture("doc", &[remote, (after.0, after.1, 1)])).unwrap();
        assert!(read_page(&path, "doc", "page").unwrap().is_none());
        if let Some(real) = std::env::var_os("WEFT_TEST_STOCK_INDEX") {
            assert!(read_page(Path::new(&real), "no-such-document", "page")
                .unwrap()
                .is_none());
        }
    }
}
