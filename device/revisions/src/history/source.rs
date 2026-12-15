use super::*;

pub const MAX_SOURCE_BYTES: u64 = 128 * 1024 * 1024;
const PIECES: usize = 8;
pub(super) const CHUNK: usize = if cfg!(test) {
    4096
} else {
    MAX_SOURCE_BYTES as usize / PIECES
};
const RECORD: usize = 36;

fn part(key: &str, i: usize) -> String {
    if i == 0 {
        key.into()
    } else {
        format!("{key}.{i}")
    }
}

pub(super) fn logical(key: &str) -> &str {
    match key.split_once('.') {
        Some((name @ ("pdf" | "epub"), "parts" | "1" | "2" | "3" | "4" | "5" | "6" | "7")) => name,
        _ => key,
    }
}

pub(super) fn keys(files: &Files) -> Vec<String> {
    files
        .keys()
        .map(|key| logical(key))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .map(str::to_owned)
        .collect()
}

#[cfg(unix)]
pub(super) fn unused(key: &str, bytes: &[u8]) -> bool {
    bytes.is_empty() && logical(key) != key
}

fn record(list: &mut Vec<u8>, value: Fingerprint) {
    list.extend(value.len.to_le_bytes());
    list.extend(value.digest);
}

// A small source is still one opaque file. The extra entry on a split
// source binds all of its pieces to the same save, including the first.
#[cfg(unix)]
pub fn source_files(
    key: &str,
    mut file: std::fs::File,
) -> std::io::Result<impl Iterator<Item = std::io::Result<(String, Vec<u8>)>>> {
    use std::{
        io::{self, Read},
        os::unix::fs::MetadataExt,
    };
    let stamp = |m: std::fs::Metadata| (m.len(), m.ctime(), m.ctime_nsec());
    let before = stamp(file.metadata()?);
    if !matches!(key, "pdf" | "epub") || !(1..=MAX_SOURCE_BYTES).contains(&before.0) {
        return Err(io::Error::other(INVALID));
    }
    let mut left = before.0 as usize;
    let count = if left > CHUNK * 2 {
        left.div_ceil(CHUNK)
    } else {
        1
    };
    let key = key.to_owned();
    let mut list = Vec::new();
    Ok((0..=PIECES).map(move |i| {
        if i == PIECES {
            if stamp(file.metadata()?) != before {
                return Err(io::Error::other(STALE));
            }
            return Ok((format!("{key}.parts"), std::mem::take(&mut list)));
        }
        // Clear any trailing slots left by a longer version.
        if i >= count {
            return Ok((part(&key, i), Vec::new()));
        }
        let mut bytes = vec![0; if count == 1 { left } else { left.min(CHUNK) }];
        file.read_exact(&mut bytes)?;
        left -= bytes.len();
        if count > 1 {
            record(&mut list, hash(Some(&bytes)).unwrap());
        }
        Ok((part(&key, i), bytes))
    }))
}

impl History {
    // One physical parent chain, one visible edit. Both the tablet and
    // browser finish large imports with the same small commit record.
    pub(super) fn encode_capture(
        &self,
        branch: &str,
        base: &str,
        changes: Changes,
        action: Action,
    ) -> Result<(Vec<u8>, Header, Files), &'static str> {
        let part = self.parts.get(branch);
        let source = part
            .filter(|_| action == Action::Edit)
            .cloned()
            .unwrap_or_default();
        self.encode(Packet {
            header: Header {
                branch: branch.into(),
                parent: part.map_or(base, String::as_str).into(),
                action,
                source,
            },
            changes,
        })
    }

    // The index already authenticates every file's digest and length. Check
    // the combined fingerprint before advancing a head, even during replay.
    pub(super) fn check_sources(
        &self,
        h: &Header,
        files: &Files,
        proposal: bool,
    ) -> Result<(), &'static str> {
        if h.action == Action::Part {
            return Ok(());
        }
        for key in ["pdf", "epub"] {
            if !files.keys().any(|k| logical(k) == key) {
                continue;
            }
            let value = |k: &str| {
                files
                    .get(k)
                    .map_or_else(|| self.version(&h.parent, k), |f| f.value)
            };
            if proposal && value(key).is_none_or(|file| file.len == 0) {
                return Err(INVALID);
            }
            let name = format!("{key}.parts");
            let marker = value(&name);
            let count = marker.map_or(0, |v| v.len as usize).div_ceil(RECORD);
            if (count.max(1)..PIECES).any(|i| value(&part(key, i)).is_some_and(|v| v.len > 0)) {
                return Err(INVALID);
            }
            if count == 0 {
                continue;
            }
            if !(3..=PIECES).contains(&count) {
                return Err(INVALID);
            }
            let mut list = Vec::new();
            for i in 0..count {
                let f = value(&part(key, i)).ok_or(INVALID)?;
                if !(1..=CHUNK).contains(&(f.len as usize))
                    || i + 1 < count && f.len as usize != CHUNK
                {
                    return Err(INVALID);
                }
                record(&mut list, f);
            }
            if hash(Some(&list)) != marker {
                return Err(INVALID);
            }
        }
        Ok(())
    }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
impl History {
    /// Append to a new, unpublished document. Keep the part chain private
    /// until the final receipt and directory entry can be committed together.
    pub fn import_part(
        &mut self,
        branch: &str,
        mut changes: Changes,
    ) -> Result<Vec<u8>, &'static str> {
        if !self.heads.is_empty() || !self.entries.is_empty() && self.live != branch {
            return Err(STALE);
        }
        if changes.index("content").is_ok() {
            if let Some(parent) = self.parts.get(branch) {
                let mut list = Vec::new();
                for i in 0..PIECES {
                    let Some(piece) = self.version(parent, &part("pdf", i)) else {
                        break;
                    };
                    record(&mut list, piece);
                }
                if list.len() > RECORD {
                    changes.put("pdf.parts".into(), None, Some(list))?;
                }
            }
        }
        let (sealed, header, files) = self.encode_capture(branch, ROOT, changes, Action::Part)?;
        self.install(&Vault::id(&sealed), header, files);
        Ok(sealed)
    }

    pub fn finish_import(&self, branch: &str) -> Result<Vec<u8>, &'static str> {
        if !self.heads.is_empty() || !self.parts.contains_key(branch) {
            return Err(STALE);
        }
        self.encode_capture(branch, ROOT, Changes::new(), Action::Edit)
            .map(|(packet, _, _)| packet)
    }

    /// Stable across annotations. The part record binds every chunk of a
    /// large PDF, even if only its last chunk changes.
    pub fn pdf_id(&self, tip: &str) -> Option<String> {
        self.background(tip).map(|file| hex::encode(file.digest))
    }

    pub fn epub_id(&self, tip: &str) -> Option<String> {
        self.epub(tip).map(|file| hex::encode(file.digest))
    }

    pub fn pdf_pages(&self, tip: &str, bytes: &[u8]) -> Result<String, &'static str> {
        if self.background(tip).is_none() || self.version(tip, "content") != hash(Some(bytes)) {
            return Err(STALE);
        }
        let doc: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
        if doc["fileType"] != "pdf" {
            return Err(INVALID);
        }
        let files = self.keys(tip);
        let pages = crate::catalogue::layout(&doc)
            .ok_or(INVALID)?
            .into_iter()
            .map(|(id, index)| {
                let marked = ["ink", "overlay"]
                    .iter()
                    .any(|k| files.contains(format!("{id}/{k}").as_str()));
                (id, (index >= 0).then_some(index), marked)
            })
            .collect::<Vec<_>>();
        serde_json::to_string(&pages).map_err(|_| INVALID)
    }

    pub fn source_parts(&self, tip: &str, key: &str) -> Vec<String> {
        if !matches!(key, "pdf" | "epub") {
            return Vec::new();
        }
        let n = self
            .version(tip, &format!("{key}.parts"))
            .map_or(0, |v| v.len as usize / RECORD);
        (1..n.min(PIECES)).map(|i| part(key, i)).collect()
    }
}

impl History {
    fn source_version(&self, tip: &str, name: &str, parts: &str) -> Option<Fingerprint> {
        self.version(tip, parts)
            .filter(|record| record.len != 0)
            .or_else(|| self.version(tip, name).filter(|file| file.len != 0))
    }

    pub(super) fn background(&self, tip: &str) -> Option<Fingerprint> {
        self.source_version(tip, "pdf", "pdf.parts")
    }

    fn epub(&self, tip: &str) -> Option<Fingerprint> {
        self.source_version(tip, "epub", "epub.parts")
    }

    // An EPUB can have a rendered PDF beside it. Either file changing
    // invalidates annotations made on the previous paper.
    pub(super) fn same_sources(&self, left: &str, right: &str) -> bool {
        self.background(left) == self.background(right) && self.epub(left) == self.epub(right)
    }
}

#[cfg(all(unix, test))]
#[test]
fn a_source_is_visible_only_as_a_complete_file() {
    let dir = tempfile::tempdir().unwrap();
    let file = tempfile::NamedTempFile::new().unwrap();
    let live = "01".repeat(16);
    let open = || Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap()).unwrap();
    let capture = |log: &mut Journal, bytes: &[u8]| {
        std::fs::write(file.path(), bytes).unwrap();
        let input = source_files("pdf", file.reopen().unwrap()).unwrap();
        log.capture(&live, input, || Ok(())).unwrap();
        log.history().head(&live).unwrap()
    };
    let mut log = open();
    // Older SDKs could publish an empty source. It must not hide the
    // valid revision that followed it when reopening the journal.
    let mut changes = Changes::new();
    changes.put("pdf".into(), None, Some(Vec::new())).unwrap();
    let header = Header {
        branch: live.clone(),
        parent: ROOT.into(),
        action: Action::Edit,
        source: String::new(),
    };
    let packet = Packet { header, changes };
    assert!(log.history().validate(&packet, true).is_err());
    let sealed = log
        .history()
        .vault
        .seal(Kind::Revision, &postcard::to_allocvec(&packet).unwrap())
        .unwrap();
    log.append(&Vault::id(&sealed), &sealed).unwrap();
    let bytes = vec![3; 3 * CHUNK + 7];
    let big = capture(&mut log, &bytes);
    for (name, bytes) in [("pdf.1", vec![4; CHUNK]), ("pdf", Vec::new())] {
        assert!(log
            .capture(&live, [Ok((name.into(), bytes))], || Ok(()))
            .is_err());
    }
    assert_eq!(log.history().head(&live).as_ref(), Some(&big));
    let mut changed = bytes.clone();
    *changed.last_mut().unwrap() = 5;
    let revised = capture(&mut log, &changed);
    // A late tablet file can match every piece except the last one.
    let writer = "02".repeat(16);
    log.fork_mirror(&writer, Some(&big)).unwrap();
    let stale = source_files("pdf", file.reopen().unwrap()).unwrap();
    assert_eq!(
        log.capture(&writer, stale, || Ok(())).unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
    let first = log.history().pdf_id(&big).unwrap();
    assert_ne!(log.history().pdf_id(&revised).unwrap(), first);
    let short = capture(&mut log, &bytes[..CHUNK]);
    assert_ne!(log.history().pdf_id(&short).unwrap(), first);
    assert_eq!(log.history().changed_keys(&short).unwrap(), ["pdf"]);
    drop(log);
    let log = open();
    assert_eq!(log.keys(&short), BTreeSet::from(["pdf"]));
    assert_eq!(log.read(&big, "pdf").unwrap().unwrap(), bytes);
    assert_eq!(log.read(&short, "pdf").unwrap().unwrap(), bytes[..CHUNK]);
    file.as_file().set_len(MAX_SOURCE_BYTES + 1).unwrap();
    assert!(source_files("epub", file.reopen().unwrap()).is_err());
}

#[cfg(all(test, unix))]
#[test]
fn epub_replacement_keeps_annotations_with_their_original_source() -> std::io::Result<()> {
    let page = "00000001-1111-4111-8111-111111111111";
    let content = serde_json::to_vec(&serde_json::json!({"fileType":"epub","pages":[page]}))?;
    let (live, writer) = ("01".repeat(16), "02".repeat(16));
    for size in [12, 3 * CHUNK + 7] {
        let dir = tempfile::tempdir()?;
        let file = tempfile::NamedTempFile::new()?;
        let mut log = Journal::open(dir.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
        let source = |last| {
            let mut bytes = vec![3; size];
            *bytes.last_mut().unwrap() = last;
            std::fs::write(file.path(), bytes)?;
            source_files("epub", file.reopen()?)
        };
        let mut files = vec![Ok(("content".into(), content.clone()))];
        if size > CHUNK {
            files.push(Ok(("pdf".into(), b"rendered PDF".to_vec())));
        }
        log.capture(&live, source(1)?.chain(files), || Ok(()))?;
        let base = log.history().head(&live).unwrap();
        log.fork_writer(&writer, None)?;
        log.capture(
            &writer,
            [Ok((
                format!("{page}/ink"),
                crate::ink::empty_page(page).unwrap(),
            ))],
            || Ok(()),
        )?;
        let draft = log.history().head(&writer).unwrap();
        assert!(log.prepare_merge(&draft)?.is_some());
        log.capture(&live, source(2)?, || Ok(()))?;
        let current = log.history().head(&live).unwrap();
        assert_eq!(log.prepare_merge(&draft).unwrap_err().to_string(), OVERLAP);
        assert_eq!(
            log.history().check_restore(
                &current,
                &base,
                vec![page.into()],
                Some(content.clone()),
                Some(content.clone())
            ),
            Err("Page background changed")
        );
        assert_ne!(
            log.history().epub_id(&base),
            log.history().epub_id(&current)
        );
        assert_eq!(log.history().pdf_id(&current).is_some(), size > CHUNK);
        assert_eq!(log.history().pdf_id(&base), log.history().pdf_id(&current));
        assert_eq!(log.read(&base, "epub")?.unwrap()[size - 1], 1);
    }
    Ok(())
}
