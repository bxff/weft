//! Read-only adapter for the old loose, 32-packet and multipart tablet
//! layouts. A successful import leaves every original in place for rollback.
use super::*;
use crate::{journal::storage::bounded, Journal, Provenance};
use std::{fs, io, path::PathBuf};

const GROUP: usize = 32;
const SMALL: usize = 4096;
fn invalid() -> io::Error {
    io::Error::other("Incomplete legacy journal")
}

enum File {
    Loose(PathBuf),
    Packed(PathBuf, usize),
}

fn unpack(raw: &[u8]) -> io::Result<[&[u8]; GROUP]> {
    let (rows, tail) = postcard::take_from_bytes::<[&[u8]; GROUP]>(raw).map_err(|_| invalid())?;
    if !tail.is_empty() || rows.iter().any(|row| row.len() > SMALL) {
        return Err(invalid());
    }
    Ok(rows)
}

impl File {
    fn read(&self, id: &str) -> io::Result<Vec<u8>> {
        let bytes = match self {
            Self::Loose(path) => bounded(path, LIMIT)?,
            Self::Packed(path, i) => unpack(&bounded(path, GROUP * (SMALL + 2))?)?[*i].to_vec(),
        };
        if Vault::id(&bytes) != id {
            return Err(invalid());
        }
        Ok(bytes)
    }
}

pub(crate) struct Install {
    pub writer: String,
    pub provenance: Provenance,
    pub first: String,
    pub installed: String,
    pub pending: Option<Pending>,
}
pub(crate) struct Pending {
    pub committed: bool,
    pub parent: String,
    pub source: String,
    pub keys: Vec<String>,
}

fn deliveries(history: &History, paths: Vec<PathBuf>) -> io::Result<Vec<Install>> {
    let mut receipts = BTreeMap::new();
    for path in paths {
        let bytes = bounded(&path, LIMIT)?;
        let id = Vault::id(&bytes);
        let packet = decode(&history.vault, &id, &bytes).map_err(io::Error::other)?;
        let header = &packet.header;
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(invalid)?;
        if header.action != Action::Adopt
            || name != ".pending-delivery" && name != format!(".pending-delivery-{}", header.branch)
        {
            return Err(invalid());
        }
        let committed = history.contains(&id);
        let keys = if committed {
            if history.tip(&header.branch) != Some(&id) {
                return Err(invalid());
            }
            source::keys(&history.entries[&id].files)
        } else {
            source::keys(&history.validate(&packet).map_err(io::Error::other)?)
        };
        let receipt = Pending {
            committed,
            parent: header.parent.clone(),
            source: header.source.clone(),
            keys,
        };
        if receipts.insert(header.branch.clone(), receipt).is_some() {
            return Err(invalid());
        }
    }
    let mut installs = vec![];
    for (writer, branch) in &history.heads {
        let provenance = match branch.kind {
            Action::Replica => Provenance::Editor,
            Action::Fork if branch.name.is_none() => Provenance::Editor,
            Action::Mirror => Provenance::Stock,
            Action::Import => Provenance::Import,
            _ => continue,
        };
        let first = history
            .entries
            .values()
            .find(|e| e.header.branch == *writer)
            .ok_or_else(invalid)?
            .header
            .parent
            .clone();
        installs.push(Install {
            writer: writer.clone(),
            provenance,
            first,
            installed: branch.tip.clone(),
            pending: receipts.remove(writer),
        });
    }
    if !receipts.is_empty() {
        return Err(invalid());
    }
    Ok(installs)
}

fn archive(journal: &Journal) -> io::Result<Option<(Importer, Vec<Install>)>> {
    let root = journal.root().to_owned();
    let vault = journal.log().vault();
    let mut paths = fs::read_dir(&root)?
        .map(|e| e.map(|e| e.path()))
        .collect::<io::Result<Vec<_>>>()?;
    paths.sort_unstable();
    let mut packets = IndexMap::new();
    let mut receipts = Vec::new();
    for path in paths {
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(invalid)?;
        if name == ".pending-delivery" || name.starts_with(".pending-delivery-") {
            receipts.push(path);
            continue;
        }
        if name.starts_with(".pending-")
            || matches!(name, "saves.v3" | "journal.v3")
            || name
                .strip_prefix("object-")
                .is_some_and(|id| identifier(id, 64))
        {
            continue;
        }
        let (number, entry) = name.split_once('.').ok_or_else(invalid)?;
        let slot = packets.len();
        if let Some(i) = packets.get_index_of(entry) {
            // A compacted pack can coexist with a loose original after a
            // crash. Both copies must authenticate at exactly the same slot.
            if number != format!("{i:016x}")
                || !matches!(packets[entry], File::Packed(..))
                || Vault::id(&bounded(&path, SMALL)?) != entry
            {
                return Err(invalid());
            }
            continue;
        }
        if number != format!("{slot:016x}") {
            return Err(invalid());
        }
        if let Some(hash) = entry.strip_prefix('+') {
            let bytes = bounded(&path, GROUP * (SMALL + 2))?;
            if !slot.is_multiple_of(GROUP) || Vault::id(&bytes) != hash {
                return Err(invalid());
            }
            for (i, sealed) in unpack(&bytes)?.into_iter().enumerate() {
                let id = Vault::id(sealed);
                if packets.insert(id, File::Packed(path.clone(), i)).is_some() {
                    return Err(invalid());
                }
            }
        } else if let Some(last) = entry.strip_prefix('@') {
            if !path.symlink_metadata()?.is_dir() {
                return Err(invalid());
            }
            let count = fs::read_dir(&path)?.try_fold(0usize, |n, e| e.map(|_| n + 1))?;
            let mut prior = String::new();
            for i in 0..count {
                let p = path.join((slot + i).to_string());
                let sealed = bounded(&p, LIMIT)?;
                let id = Vault::id(&sealed);
                let h = decode(vault, &id, &sealed)
                    .map_err(io::Error::other)?
                    .header;
                if i > 0 && h.parent != prior
                    || (i + 1 < count) != (h.action == Action::Part)
                    || packets.insert(id.clone(), File::Loose(p)).is_some()
                {
                    return Err(invalid());
                }
                prior = id;
            }
            if count < 2 || prior != last {
                return Err(invalid());
            }
        } else if identifier(entry, 64) {
            packets.insert(entry.to_owned(), File::Loose(path));
        } else {
            return Err(invalid());
        }
    }
    if packets.is_empty() && receipts.is_empty() {
        return Ok(None);
    }
    // The old .pending-frontier cache cannot confirm a v3 save. Authenticate
    // every packet in order, including the local suffix it did not cover.
    let mut importer = Importer::new(vault.clone());
    for (id, file) in &packets {
        importer
            .receive(id, &file.read(id)?, None)
            .map_err(io::Error::other)?;
    }
    let history = importer.history();
    if !history.parts.is_empty() {
        return Err(invalid());
    }
    let installs = deliveries(history, receipts)?;
    let rotations = history.rotations;
    importer.original.vault.keys.truncate(rotations + 1);
    Ok(Some((importer, installs)))
}

pub(crate) fn import(journal: &mut Journal) -> io::Result<()> {
    let Some((importer, installs)) = archive(journal)? else {
        return Ok(());
    };
    journal.begin_import(importer.original.rotations as u32)?;
    journal.import_history(importer, installs)
}

// Only a copy installed by the local v2 writer needs its old physical
// spelling. A remote import on a freshly paired v3 writer is unrelated.
pub(crate) fn converted_writer(vault: &Vault, writer: &str) -> String {
    let branch = derive(vault, "branch", writer.as_bytes());
    log::writer(&derive(vault, "writer", &branch))
}

// xochitl can leave its page index several pen saves behind. Only admit
// earlier spellings on both authenticated paths of this interrupted install.
// Stop at removal or restore, even when the new page reuses its UUID.
pub(super) fn common_ink_hashes(
    history: &History,
    parent: &str,
    source: &str,
    key: &str,
) -> BTreeSet<String> {
    let path = |pin: &str| {
        history
            .path(pin)
            .filter_map(|(id, e)| e.files.get(key).map(|f| (id, e.header.action, f)))
            .map_while(|(id, action, f)| {
                if action == Action::Restore {
                    return None;
                }
                Some((id, f.value?.digest))
            })
    };
    let source: BTreeSet<_> = path(source).map(|(id, _)| id).collect();
    path(parent)
        .filter(|(id, _)| source.contains(id))
        .map(|(_, digest)| hex::encode(digest))
        .collect()
}

// The v2 pending receipt and both files are authenticated by the original
// journal. A similarly named page from a different install is not evidence.
pub(crate) fn installed_before_upgrade(
    journal: &Journal,
    writer: &str,
    d: &crate::Delivery,
    key: &str,
    observed: &[u8],
) -> io::Result<(Vec<u8>, BTreeSet<String>)> {
    let (importer, installs) = archive(journal)?.ok_or_else(invalid)?;
    let pending = installs
        .into_iter()
        .find(|i| {
            i.writer == writer
                && i.provenance == Provenance::Editor
                && i.installed == d.parent
                && journal.attached(writer) == Some(i.first.as_str())
        })
        .and_then(|i| i.pending)
        .ok_or_else(invalid)?;
    if pending.committed
        || pending.parent != d.parent
        || pending.source != d.source
        || pending.keys != d.keys
        || importer
            .read(&d.parent, key)
            .map_err(io::Error::other)?
            .as_deref()
            != Some(observed)
    {
        return Err(invalid());
    }
    let bytes = importer
        .read(&d.source, key)
        .map_err(io::Error::other)?
        .ok_or_else(invalid)?;
    Ok((
        bytes,
        common_ink_hashes(importer.history(), &d.parent, &d.source, key),
    ))
}

pub(crate) fn recover(
    journal: &Journal,
    expected: &BTreeMap<String, String>,
) -> io::Result<InstalledPages> {
    let (importer, installs) = archive(journal)?.ok_or_else(invalid)?;
    for (writer, pin) in expected {
        if !installs.iter().any(|install| {
            install.writer == *writer
                && install.installed == *pin
                && Some(install.first.as_str()) == journal.attached(writer)
        }) {
            return Err(invalid());
        }
    }
    // Never publish the reconstruction. Every logical save must already
    // match the authenticated v3 log, even across a key rotation.
    let mut pages: InstalledPages = expected
        .values()
        .map(|id| (id.clone(), BTreeMap::new()))
        .collect();
    importer
        .finish_installed(
            0,
            |package| {
                journal
                    .log()
                    .legacy_pin(&package.save.commitment)
                    .ok_or(INVALID)?;
                Ok(())
            },
            &mut pages,
        )
        .map_err(io::Error::other)?;
    Ok(pages)
}

/// Offline exports include routing. Check the encrypted originals agree
/// before converting any logical save.
pub(crate) fn export(
    journal: &mut Journal,
    rows: impl IntoIterator<Item = io::Result<(String, String, String, Vec<u8>)>>,
) -> io::Result<()> {
    let vault = journal.log().vault();
    let mut importer = Importer::new(vault.clone());
    for row in rows {
        let (branch, parent, id, bytes) = row?;
        importer
            .ingest_routed(&id, &bytes, &branch, &parent, true)
            .map_err(io::Error::other)?;
    }
    if !importer.history().parts.is_empty() {
        return Err(invalid());
    }
    journal.import_history(importer, vec![])
}

#[cfg(feature = "relay")]
pub(crate) fn verifies_rotation(importer: &Importer, proposed: &Vault) -> bool {
    let history = importer.history();
    history.current_key()
        && history.parts.is_empty()
        && history.vault.scope == proposed.scope
        && history.vault.keys.len() == proposed.keys.len()
        && history
            .vault
            .keys
            .iter()
            .zip(&proposed.keys)
            .all(|(a, b)| a.id == b.id)
}

#[cfg(feature = "relay")]
pub(crate) fn includes(importer: &Importer, pin: &str) -> bool {
    importer.history().contains(pin)
}

impl Journal {
    /// An interrupted first upload from an old relay can contain only
    /// multipart fragments. Never mistake a complete, unlisted notebook
    /// for such a prefix, or discard its authenticated original bytes.
    pub fn retain_legacy_prefix(
        dir: &std::path::Path,
        vault: Vault,
        originals: impl IntoIterator<Item = io::Result<(String, String, String, Vec<u8>)>>,
    ) -> io::Result<()> {
        use std::io::Write;
        let mut importer = Importer::new(vault);
        for (slot, row) in originals.into_iter().enumerate() {
            let (branch, parent, id, bytes) = row?;
            importer
                .ingest_routed(&id, &bytes, &branch, &parent, true)
                .map_err(io::Error::other)?;
            let history = importer.history();
            if history.live != branch
                || !matches!(history.entries.get(&id),Some(entry) if entry.header.action==Action::Part)
            {
                return Err(invalid());
            }
            let path = dir.join(format!("{slot:016x}.{id}"));
            fs::File::create_new(path)?.write_all(&bytes)?;
        }
        if importer.history().parts.is_empty() {
            return Err(invalid());
        }
        Ok(())
    }
}
