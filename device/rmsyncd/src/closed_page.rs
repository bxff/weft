//! One-shot native page exchange during an externally managed writer fence.
//! The coordinator must save and close the editor before establishing the fence,
//! and keep the masks in place until this command exits.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use crate::store::{atomic_write_checked, atomic_write_durable, sha256_hex, sync_directory};

const JOURNAL_CAP: u64 = 256 * 1024 * 1024;
const FREE_RESERVE: u64 = 64 * 1024 * 1024;
const FS_ALLOWANCE: u64 = 64 * 1024;
const MAX_CATALOG: usize = 4 * 1024 * 1024;
const MAX_PAGE: usize = 32 * 1024 * 1024;
const HEADER: &[u8] = b"reMarkable .lines file, version=6          ";
const TABLET_JOURNAL: &str = "/home/root/weft/closed-page-exchange";
const UNIT: &str = "weft-closed-page-exchange.service";
const WRITERS: [&str; 3] = ["xochitl.service", "rm-sync.service", "weft.service"];

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    Read {
        doc: String,
        page: String,
        expected_sha256: Option<String>,
        expected_replica: Option<String>,
        expected_catalog_sha256: Option<String>,
    },
    Replace {
        doc: String,
        page: String,
        request_id: String,
        expected_sha256: String,
        expected_replica: Option<String>,
        expected_catalog_sha256: Option<String>,
        page_base64: String,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Reply {
    status: &'static str,
    replica: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    catalog_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    page_base64: Option<String>,
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Intent {
    version: u8,
    doc: String,
    page: String,
    store: PathBuf,
    replica: String,
    catalog_sha256: String,
    store_device: u64,
    store_inode: u64,
    original_device: u64,
    original_inode: u64,
    original_changed_at: (i64, i64),
    expected_sha256: String,
    next_sha256: String,
}

fn invalid(reason: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, reason)
}

fn canonical_uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
}

fn digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

// Validate framing and exclude block types that can carry external resources or
// whose semantics are unknown. The caller must validate the scene payload.
fn check_page(bytes: &[u8]) -> io::Result<()> {
    let mut remaining = bytes
        .strip_prefix(HEADER)
        .ok_or_else(|| invalid("expected a native v6 page"))?;
    while !remaining.is_empty() {
        let head = remaining
            .get(..8)
            .ok_or_else(|| invalid("truncated native block header"))?;
        let size = u32::from_le_bytes(head[..4].try_into().unwrap()) as usize;
        if head[4] != 0 || head[5] > head[6] || !matches!(head[7], 0x00..=0x0a | 0x0d) {
            return Err(invalid("unsupported native block"));
        }
        remaining = remaining[8..]
            .get(size..)
            .ok_or_else(|| invalid("truncated native block"))?;
    }
    Ok(())
}

fn bounded_read(path: &Path, limit: usize) -> io::Result<(Vec<u8>, fs::Metadata)> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let info = file.metadata()?;
    if !info.is_file() || info.nlink() != 1 || info.len() > limit as u64 {
        return Err(invalid("expected one bounded regular file"));
    }
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > limit || bytes.len() as u64 != info.len() {
        return Err(invalid("file changed during read"));
    }
    Ok((bytes, info))
}

fn verify_directory(path: &Path, private: bool) -> io::Result<fs::Metadata> {
    if !path.is_absolute() || path.canonicalize()? != path {
        return Err(invalid("directory path must be absolute and canonical"));
    }
    let info = path.metadata()?;
    if !info.is_dir()
        || (private && (info.mode() & 0o777 != 0o700 || info.uid() != unsafe { libc::geteuid() }))
    {
        return Err(invalid(
            "expected a private directory owned by the invoking user",
        ));
    }
    Ok(info)
}

fn check_no_assets(path: &Path) -> io::Result<()> {
    match path.symlink_metadata() {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
        Ok(_) => Err(invalid("asset-backed pages are outside this exchange")),
    }
}

fn catalog_json(path: &Path) -> io::Result<serde_json::Value> {
    let (bytes, _) = bounded_read(path, MAX_CATALOG)?;
    Ok(serde_json::from_slice(&bytes)?)
}

fn live_metadata(meta: &serde_json::Value, kind: &str) -> io::Result<()> {
    if meta["type"].as_str() != Some(kind)
        || meta
            .get("deleted")
            .is_some_and(|flag| flag.as_bool() != Some(false))
        || meta
            .get("archived")
            .is_some_and(|flag| flag.as_bool() != Some(false))
    {
        return Err(invalid(
            "catalogue entry is not a live notebook or ancestor",
        ));
    }
    Ok(())
}

fn catalogue(store: &Path, doc: &str, page: &str, document: &fs::Metadata) -> io::Result<String> {
    let mut chain = Vec::new();
    let mut seen = HashSet::new();
    let mut id = doc.to_owned();
    for _ in 0..64 {
        if !seen.insert(id.clone()) {
            return Err(invalid("notebook catalogue has an ancestry cycle"));
        }
        let meta = catalog_json(&store.join(format!("{id}.metadata")))?;
        live_metadata(
            &meta,
            if chain.is_empty() {
                "DocumentType"
            } else {
                "CollectionType"
            },
        )?;
        let parent = meta["parent"]
            .as_str()
            .ok_or_else(|| invalid("missing native catalogue parent"))?;
        chain.push(serde_json::json!([id, &meta["createdTime"]]));
        if parent.is_empty() {
            id.clear();
            break;
        }
        if !canonical_uuid(parent) {
            return Err(invalid(
                "native notebook is trashed or has an invalid parent",
            ));
        }
        id = parent.to_owned();
    }
    if !id.is_empty() {
        return Err(invalid("native catalogue ancestry is too deep"));
    }
    let content = catalog_json(&store.join(format!("{doc}.content")))?;
    if content["fileType"].as_str() != Some("notebook") {
        return Err(invalid("native catalogue does not identify a notebook"));
    }
    let format = content["formatVersion"].as_u64();
    let mut ids = HashSet::new();
    let mut pages = Vec::new();
    let mut active = false;
    if let Some(list) = content
        .pointer("/cPages/pages")
        .and_then(|items| items.as_array())
    {
        if format != Some(2) {
            return Err(invalid("unsupported native catalogue format"));
        }
        for entry in list {
            let id = entry["id"]
                .as_str()
                .filter(|id| canonical_uuid(id) && ids.insert(*id))
                .ok_or_else(|| invalid("invalid or duplicate native page ID"))?;
            let deleted = match entry.get("deleted") {
                None => false,
                Some(register) => match register["value"].as_i64() {
                    Some(0) => false,
                    Some(1) => true,
                    _ => return Err(invalid("invalid native page deletion register")),
                },
            };
            active |= id == page && !deleted;
            pages.push(serde_json::json!([
                id,
                deleted,
                entry.pointer("/idx/value"),
                entry.pointer("/template/value"),
                entry.pointer("/redir/value"),
            ]));
        }
    } else if content["cPages"].is_null() && matches!(format, None | Some(1)) {
        for entry in content["pages"]
            .as_array()
            .ok_or_else(|| invalid("missing native catalogue pages"))?
        {
            let id = entry
                .as_str()
                .filter(|id| canonical_uuid(id) && ids.insert(*id))
                .ok_or_else(|| invalid("invalid or duplicate native page ID"))?;
            active |= id == page;
            pages.push(serde_json::json!([id]));
        }
    } else {
        return Err(invalid("unsupported native catalogue format"));
    }
    if !active {
        return Err(invalid(
            "requested page is absent or deleted in the live notebook catalogue",
        ));
    }
    Ok(sha256_hex(&serde_json::to_vec(&serde_json::json!([
        "weft-native-catalogue-v1",
        document.dev(),
        document.ino(),
        chain,
        format,
        pages,
        &content["orientation"],
    ]))?))
}

fn systemd_output(args: &[&str]) -> io::Result<String> {
    let result = std::process::Command::new("/usr/bin/systemctl")
        .args(args)
        .output()?;
    if !result.status.success() {
        return Err(invalid("cannot verify systemd writer fence"));
    }
    String::from_utf8(result.stdout).map_err(|_| invalid("invalid systemd output"))
}

fn tablet_fence() -> io::Result<()> {
    let cgroup = format!("/system.slice/{UNIT}");
    let membership = fs::read_to_string("/proc/self/cgroup")?;
    if !membership.lines().any(|line| {
        line.split_once(':').is_some_and(|(_, value)| {
            value == format!(":{cgroup}") || value == format!("name=systemd:{cgroup}")
        })
    }) {
        return Err(invalid("tablet exchange requires the fixed systemd unit"));
    }
    let own = systemd_output(&["show", "--property=MainPID", "--value", UNIT])?;
    if own.trim().parse::<u32>() != Ok(std::process::id()) {
        return Err(invalid(
            "exchange daemon is not the main process of its systemd unit",
        ));
    }
    for writer in WRITERS {
        let state = systemd_output(&[
            "show",
            "--property=UnitFileState,ActiveState,MainPID,ControlPID",
            writer,
        ])?;
        if !crate::stock_writer_excluded(&state) {
            return Err(invalid("each native writer must be inactive and masked"));
        }
    }
    Ok(())
}

fn lock_journal(root: &Path) -> io::Result<File> {
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(root.join(".lock"))?;
    let info = lock.metadata()?;
    if !info.is_file()
        || info.nlink() != 1
        || info.mode() & 0o777 != 0o600
        || info.uid() != unsafe { libc::geteuid() }
    {
        return Err(invalid("invalid exchange journal lock"));
    }
    // A second exchange must wait for the prior command to exit or retry.
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(lock)
}

fn available_bytes(directory: &Path) -> io::Result<u64> {
    let descriptor = File::open(directory)?;
    let mut stats = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // The descriptor stays open and statvfs initializes the provided struct on success.
    if unsafe { libc::fstatvfs(descriptor.as_raw_fd(), stats.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let stats = unsafe { stats.assume_init() };
    Ok((stats.f_bavail as u64).saturating_mul(stats.f_frsize as u64))
}

fn require_free(directory: &Path, needed: u64) -> io::Result<()> {
    if available_bytes(directory)? < needed.saturating_add(FREE_RESERVE) {
        return Err(io::Error::other(
            "insufficient free space for native page exchange",
        ));
    }
    Ok(())
}

fn journal_usage(root: &Path) -> io::Result<u64> {
    let mut total = 0u64;
    let device = root.metadata()?.dev();
    let charge = |info: &fs::Metadata| info.len().max(info.blocks().saturating_mul(512)).max(4096);
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let info = entry.path().symlink_metadata()?;
        if info.dev() != device {
            return Err(invalid("exchange journal has an unexpected filesystem"));
        }
        total = total.saturating_add(charge(&info));
        if info.is_dir() {
            for child in fs::read_dir(entry.path())? {
                let info = child?.path().symlink_metadata()?;
                if info.dev() != device || !info.is_file() || info.nlink() != 1 {
                    return Err(invalid("exchange journal contains an unexpected entry"));
                }
                total = total.saturating_add(charge(&info));
            }
        } else if !info.is_file() || info.nlink() != 1 {
            return Err(invalid("exchange journal contains an unexpected entry"));
        }
        if total > JOURNAL_CAP {
            break;
        }
    }
    Ok(total)
}

fn require_journal_capacity(used: u64, needed: u64, cap: u64) -> io::Result<()> {
    if used.saturating_add(needed) > cap {
        return Err(io::Error::other(
            "native page exchange journal is at capacity; retain unresolved operations",
        ));
    }
    Ok(())
}

fn create_intent(
    root: &Path,
    operation: &Path,
    intent: &Intent,
    before: &[u8],
    next: &[u8],
) -> io::Result<()> {
    let staging = tempfile::Builder::new()
        .prefix(".preparing-")
        .tempdir_in(root)?;
    fs::set_permissions(staging.path(), fs::Permissions::from_mode(0o700))?;
    atomic_write_durable(&staging.path().join("before.rm"), before)?;
    atomic_write_durable(&staging.path().join("next.rm"), next)?;
    atomic_write_durable(
        &staging.path().join("intent.json"),
        &serde_json::to_vec(intent)?,
    )?;
    fs::rename(staging.path(), operation)?;
    sync_directory(root)
}

fn check_retained(operation: &Path, intent: &Intent) -> io::Result<()> {
    for (file, expected) in [
        ("before.rm", &intent.expected_sha256),
        ("next.rm", &intent.next_sha256),
    ] {
        let (bytes, _) = bounded_read(&operation.join(file), MAX_PAGE)?;
        if sha256_hex(&bytes) != *expected {
            return Err(invalid("exchange journal payload failed verification"));
        }
    }
    Ok(())
}

fn replica_identity(journal: &Path, store: &fs::Metadata) -> io::Result<String> {
    let path = journal.join(".identity");
    let mut seed = match bounded_read(&path, 32) {
        Ok((seed, info))
            if seed.len() == 32
                && info.mode() & 0o777 == 0o600
                && info.uid() == unsafe { libc::geteuid() } =>
        {
            seed
        }
        Ok(_) => return Err(invalid("invalid exchange journal identity")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            require_free(journal, FS_ALLOWANCE)?;
            let mut seed = vec![0; 32];
            File::open("/dev/urandom")?.read_exact(&mut seed)?;
            atomic_write_durable(&path, &seed)?;
            seed
        }
        Err(error) => return Err(error),
    };
    sync_directory(journal)?;
    seed.extend(store.dev().to_le_bytes());
    seed.extend(store.ino().to_le_bytes());
    Ok(sha256_hex(&seed))
}

fn exchange(
    store: &Path,
    journal: &Path,
    request: Request,
    fence: impl Fn() -> io::Result<()>,
) -> io::Result<Reply> {
    fence()?;
    let store_info = verify_directory(store, false)?;
    verify_directory(journal, true)?;
    crate::native_capture::check_external_directory(journal, store)?;
    let _lock = lock_journal(journal)?;
    let (doc, page, expected, expected_replica, expected_catalog) = match &request {
        Request::Read {
            doc,
            page,
            expected_sha256,
            expected_replica,
            expected_catalog_sha256,
        } => (
            doc,
            page,
            expected_sha256.as_deref(),
            expected_replica.as_deref(),
            expected_catalog_sha256.as_deref(),
        ),
        Request::Replace {
            doc,
            page,
            expected_sha256,
            expected_replica,
            expected_catalog_sha256,
            ..
        } => (
            doc,
            page,
            Some(expected_sha256.as_str()),
            expected_replica.as_deref(),
            expected_catalog_sha256.as_deref(),
        ),
    };
    if !canonical_uuid(doc)
        || !canonical_uuid(page)
        || expected.is_some_and(|sha| !digest(sha))
        || expected_replica.is_some_and(|identity| !digest(identity))
        || expected_catalog.is_some_and(|identity| !digest(identity))
    {
        return Err(invalid(
            "expected lowercase document and page UUIDs and SHA-256",
        ));
    }
    let replica = replica_identity(journal, &store_info)?;
    if expected_replica.is_some_and(|expected| expected != replica) {
        return Ok(Reply {
            status: "replica-changed",
            replica,
            catalog_sha256: None,
            sha256: None,
            page_base64: None,
        });
    }
    let document = store.join(doc);
    let document_info = verify_directory(&document, false)?;
    if document_info.dev() != store_info.dev() {
        return Err(invalid(
            "document directory must be on the native store filesystem",
        ));
    }
    let catalog = catalogue(store, doc, page, &document_info)?;
    if expected_catalog.is_some_and(|expected| expected != catalog) {
        return Ok(Reply {
            status: "catalog-changed",
            replica,
            catalog_sha256: Some(catalog),
            sha256: None,
            page_base64: None,
        });
    }
    let verify_catalog = || {
        let root_now = verify_directory(store, false)?;
        let document_now = verify_directory(&document, false)?;
        if root_now.dev() != store_info.dev()
            || root_now.ino() != store_info.ino()
            || catalogue(store, doc, page, &document_now)? != catalog
        {
            return Err(invalid("native catalogue changed during exchange"));
        }
        Ok(())
    };
    let reply = |status, sha256, bytes: Option<&[u8]>| Reply {
        status,
        replica: replica.clone(),
        catalog_sha256: Some(catalog.clone()),
        sha256: Some(sha256),
        page_base64: bytes.map(|bytes| STANDARD.encode(bytes)),
    };
    let source = document.join(format!("{page}.rm"));
    let assets = document.join(page);
    check_no_assets(&assets)?;
    let (before, before_info) = bounded_read(&source, MAX_PAGE)?;
    check_page(&before)?;
    let current = sha256_hex(&before);
    let Request::Replace {
        request_id,
        expected_sha256,
        page_base64,
        ..
    } = &request
    else {
        fence()?;
        verify_catalog()?;
        return Ok(if expected.is_some_and(|sha| sha != current) {
            reply("stale", current, None)
        } else {
            reply("read", current, Some(&before))
        });
    };
    if !canonical_uuid(request_id) {
        return Err(invalid("expected a lowercase request UUID"));
    }
    let next = STANDARD
        .decode(page_base64)
        .map_err(|_| invalid("invalid page base64"))?;
    if next.len() > MAX_PAGE {
        return Err(invalid("replacement page exceeds size limit"));
    }
    check_page(&next)?;
    let next_sha256 = sha256_hex(&next);
    if next_sha256 == *expected_sha256 {
        return Err(invalid("replacement must differ from the expected page"));
    }
    let mut intent = Intent {
        version: 1,
        doc: doc.clone(),
        page: page.clone(),
        store: store.to_owned(),
        replica: replica.clone(),
        catalog_sha256: catalog.clone(),
        store_device: store_info.dev(),
        store_inode: store_info.ino(),
        original_device: before_info.dev(),
        original_inode: before_info.ino(),
        original_changed_at: (before_info.ctime(), before_info.ctime_nsec()),
        expected_sha256: expected_sha256.clone(),
        next_sha256,
    };
    let operation = journal.join(request_id);
    let receipt = operation.join("installed");
    match operation.symlink_metadata() {
        Ok(_) => {
            verify_directory(&operation, true)?;
            let (saved, _) = bounded_read(&operation.join("intent.json"), 4096)?;
            let saved: Intent = serde_json::from_slice(&saved)?;
            intent.original_device = saved.original_device;
            intent.original_inode = saved.original_inode;
            intent.original_changed_at = saved.original_changed_at;
            if saved != intent {
                return Err(invalid(
                    "request UUID already has a different immutable intent",
                ));
            }
            check_retained(&operation, &intent)?;
            match bounded_read(&receipt, 64) {
                Ok((bytes, _)) if bytes == intent.next_sha256.as_bytes() => {
                    fence()?;
                    verify_catalog()?;
                    sync_directory(&operation)?;
                    return Ok(reply(
                        if current == intent.next_sha256 {
                            "installed"
                        } else {
                            "superseded"
                        },
                        current,
                        None,
                    ));
                }
                Ok(_) => return Err(invalid("corrupt exchange receipt")),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
            // A previously published journal entry can have reached rename
            // before its directory sync or receipt. Check the live bytes first.
            sync_directory(journal)?;
            if current == intent.next_sha256 {
                fence()?;
                verify_catalog()?;
                sync_directory(&document)?;
                require_free(journal, FS_ALLOWANCE)?;
                atomic_write_durable(&receipt, current.as_bytes())?;
                return Ok(reply("installed", current, None));
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            if current != *expected_sha256 {
                return Ok(reply("stale", current, None));
            }
            let journal_needed = before.len() as u64 + next.len() as u64 + FS_ALLOWANCE;
            require_journal_capacity(journal_usage(journal)?, journal_needed, JOURNAL_CAP)?;
            let native_needed = next.len() as u64 + FS_ALLOWANCE;
            if journal.metadata()?.dev() == document_info.dev() {
                require_free(journal, journal_needed + native_needed)?;
            } else {
                require_free(journal, journal_needed)?;
                require_free(&document, native_needed)?;
            }
            create_intent(journal, &operation, &intent, &before, &next)?;
        }
        Err(error) => return Err(error),
    }
    if current != *expected_sha256
        || before_info.dev() != intent.original_device
        || before_info.ino() != intent.original_inode
        || (before_info.ctime(), before_info.ctime_nsec()) != intent.original_changed_at
    {
        return Ok(reply("stale", current, None));
    }
    require_free(&document, next.len() as u64 + FS_ALLOWANCE)?;
    require_free(journal, FS_ALLOWANCE)?;
    atomic_write_checked(&source, &next, true, |temp| {
        temp.set_permissions(fs::Permissions::from_mode(before_info.mode() & 0o777))?;
        let temp_info = temp.metadata()?;
        if temp_info.uid() != before_info.uid() || temp_info.gid() != before_info.gid() {
            return Err(invalid("replacement file ownership would change"));
        }
        temp.sync_all()?;
        fence()?;
        verify_catalog()?;
        check_no_assets(&assets)?;
        let (last, info) = bounded_read(&source, MAX_PAGE)?;
        if info.dev() != intent.original_device
            || info.ino() != intent.original_inode
            || (info.ctime(), info.ctime_nsec()) != intent.original_changed_at
            || last != before
        {
            return Err(invalid("native predecessor changed before publication"));
        }
        Ok(())
    })?;
    fence()?;
    verify_catalog()?;
    atomic_write_durable(&receipt, intent.next_sha256.as_bytes())?;
    Ok(reply("installed", intent.next_sha256, None))
}

pub(crate) fn run(store: &Path, journal: &Path) -> io::Result<()> {
    let live = Path::new(crate::native_capture::LIVE_ROOT);
    let on_tablet = store == live
        || !live
            .symlink_metadata()
            .is_err_and(|e| e.kind() == io::ErrorKind::NotFound);
    if on_tablet && (store != live || journal != Path::new(TABLET_JOURNAL)) {
        return Err(invalid(
            "tablet exchange requires the fixed live store and journal paths",
        ));
    }
    let max_input = (MAX_PAGE.div_ceil(3) * 4 + 2048) as u64;
    let mut input = Vec::new();
    io::stdin()
        .lock()
        .take(max_input + 1)
        .read_to_end(&mut input)?;
    if input.len() as u64 > max_input {
        return Err(invalid("exchange request exceeds size limit"));
    }
    let request = serde_json::from_slice(&input)?;
    let reply = exchange(store, journal, request, || {
        if on_tablet {
            tablet_fence()
        } else {
            Ok(())
        }
    })?;
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, &reply)?;
    out.write_all(b"\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn admission_accounts_for_unresolved_and_abandoned_journal_entries() {
        let dir = tempfile::tempdir().unwrap();
        let pending = dir.path().join("pending");
        let abandoned = dir.path().join(".preparing-fixture");
        fs::create_dir(&pending).unwrap();
        fs::create_dir(&abandoned).unwrap();
        fs::write(pending.join("before.rm"), vec![7u8; 8192]).unwrap();
        fs::write(abandoned.join("next.rm"), vec![8u8; 8192]).unwrap();
        let used = journal_usage(dir.path()).unwrap();
        assert!(used >= 24 * 1024);
        assert!(require_journal_capacity(used, 4096, used + 4096).is_ok());
        assert!(require_journal_capacity(used, 4096, used + 4095).is_err());
        assert!(pending.exists() && abandoned.exists());
    }

    #[test]
    fn fence_loss_or_catalogue_change_after_intent_keeps_original_page() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let store = root.join("store");
        let journal = root.join("journal");
        let doc = "11111111-1111-4111-a111-111111111111";
        let page = "22222222-2222-4222-a222-222222222222";
        let request_id = "33333333-3333-4333-a333-333333333333";
        let source = store.join(doc).join(format!("{page}.rm"));
        fs::create_dir_all(source.parent().unwrap()).unwrap();
        fs::create_dir(&journal).unwrap();
        fs::set_permissions(&journal, fs::Permissions::from_mode(0o700)).unwrap();
        fs::write(&source, HEADER).unwrap();
        fs::write(
            store.join(format!("{doc}.metadata")),
            br#"{"type":"DocumentType","parent":""}"#,
        )
        .unwrap();
        fs::write(
            store.join(format!("{doc}.content")),
            serde_json::to_vec(&serde_json::json!({
                "fileType": "notebook", "formatVersion": 2, "cPages": { "pages": [{ "id": page }] }
            }))
            .unwrap(),
        )
        .unwrap();
        let mut next = HEADER.to_vec();
        next.extend([1, 0, 0, 0, 0, 1, 1, 5, 0]);
        let request = || Request::Replace {
            doc: doc.into(),
            page: page.into(),
            request_id: request_id.into(),
            expected_sha256: sha256_hex(HEADER),
            expected_replica: None,
            expected_catalog_sha256: None,
            page_base64: STANDARD.encode(&next),
        };
        let calls = Cell::new(0);
        let result = exchange(&store, &journal, request(), || {
            let count = calls.replace(calls.get() + 1);
            if count == 1 {
                Err(invalid("fixture lost fence"))
            } else {
                Ok(())
            }
        });
        assert!(result.is_err());
        assert_eq!(fs::read(&source).unwrap(), HEADER);
        assert_eq!(
            fs::read(journal.join(request_id).join("before.rm")).unwrap(),
            HEADER
        );
        assert!(!journal.join(request_id).join("installed").exists());
        let content = store.join(format!("{doc}.content"));
        let original_catalogue = fs::read(&content).unwrap();
        let checks = Cell::new(0);
        let result = exchange(&store, &journal, request(), || {
            if checks.replace(checks.get() + 1) == 1 {
                let mut changed: serde_json::Value = serde_json::from_slice(&original_catalogue)?;
                changed["cPages"]["pages"][0]["idx"] = serde_json::json!({ "value": "b" });
                fs::write(&content, serde_json::to_vec(&changed)?)?;
            }
            Ok(())
        });
        assert!(result
            .err()
            .unwrap()
            .to_string()
            .contains("catalogue changed"));
        assert_eq!(fs::read(&source).unwrap(), HEADER);
        assert!(!journal.join(request_id).join("installed").exists());
        fs::write(&content, original_catalogue).unwrap();
        assert_eq!(
            exchange(&store, &journal, request(), || Ok(()))
                .unwrap()
                .status,
            "installed"
        );
        assert_eq!(fs::read(source).unwrap(), next);
    }
}
