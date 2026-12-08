use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    os::unix::fs::PermissionsExt,
    path::PathBuf,
    process::{Command, Output, Stdio},
};

const DOC: &str = "11111111-1111-4111-a111-111111111111";
const PAGE: &str = "22222222-2222-4222-a222-222222222222";
const REQUEST: &str = "33333333-3333-4333-a333-333333333333";

fn page(block_tag: u8, payload: &[u8]) -> Vec<u8> {
    let mut output = b"reMarkable .lines file, version=6          ".to_vec();
    output.extend((payload.len() as u32).to_le_bytes());
    output.extend([0, 1, 1, block_tag]);
    output.extend(payload);
    output
}

fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

struct Fixture {
    _root: tempfile::TempDir,
    store: PathBuf,
    journal: PathBuf,
    live_page: PathBuf,
    before: Vec<u8>,
}

impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let canonical = root.path().canonicalize().unwrap();
        let store = canonical.join("store");
        let journal = canonical.join("journal");
        let document = store.join(DOC);
        fs::create_dir_all(&document).unwrap();
        fs::create_dir(&journal).unwrap();
        fs::set_permissions(&journal, fs::Permissions::from_mode(0o700)).unwrap();
        let live_page = document.join(format!("{PAGE}.rm"));
        let before = page(0x05, b"before");
        fs::write(&live_page, &before).unwrap();
        fs::write(store.join(".tree"), b"native index").unwrap();
        fs::write(
            store.join(format!("{DOC}.metadata")),
            br#"{"type":"DocumentType","parent":"","visibleName":"Fixture"}"#,
        )
        .unwrap();
        fs::write(store.join(format!("{DOC}.content")), serde_json::to_vec(&json!({
            "fileType": "notebook", "formatVersion": 2, "cPages": { "pages": [{ "id": PAGE, "idx": { "value": "a" } }] }
        })).unwrap()).unwrap();
        Self {
            _root: root,
            store,
            journal,
            live_page,
            before,
        }
    }

    fn run(&self, request: Value) -> Output {
        let mut child = Command::new(env!("CARGO_BIN_EXE_rmsyncd"))
            .arg("--exchange-closed-page")
            .arg(&self.journal)
            .arg("--xochitl-dir")
            .arg(&self.store)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&serde_json::to_vec(&request).unwrap())
            .unwrap();
        child.wait_with_output().unwrap()
    }

    fn request(&self, request: Value) -> Value {
        let result = self.run(request);
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        serde_json::from_slice(&result.stdout).unwrap()
    }

    fn replace(&self, next: &[u8]) -> Value {
        json!({"op":"replace","doc":DOC,"page":PAGE,"requestId":REQUEST,
            "expectedSha256":sha(&self.before),"pageBase64":STANDARD.encode(next)})
    }
}

#[test]
fn conditionally_reads_and_installs_while_preserving_native_index() {
    let fixture = Fixture::new();
    let first = fixture.request(json!({"op":"read","doc":DOC,"page":PAGE}));
    let replica = first["replica"].as_str().unwrap();
    let catalog = first["catalogSha256"].as_str().unwrap();
    assert_eq!(replica.len(), 64);
    assert_eq!(
        first,
        json!({"status":"read","replica":replica,"catalogSha256":catalog,"sha256":sha(&fixture.before),"pageBase64":STANDARD.encode(&fixture.before)})
    );
    assert_eq!(
        fixture.request(json!({"op":"read","doc":DOC,"page":PAGE,"expectedSha256":"0".repeat(64)})),
        json!({"status":"stale","replica":replica,"catalogSha256":catalog,"sha256":sha(&fixture.before)})
    );
    let next = page(0x07, b"next");
    let mut request = fixture.replace(&next);
    request["expectedReplica"] = json!("0".repeat(64));
    assert_eq!(
        fixture.request(request.clone()),
        json!({"status":"replica-changed","replica":replica})
    );
    assert!(!fixture.journal.join(REQUEST).exists());
    request["expectedReplica"] = json!(replica);
    request["expectedCatalogSha256"] = json!(catalog);
    let installed =
        json!({"status":"installed","replica":replica,"catalogSha256":catalog,"sha256":sha(&next)});
    assert_eq!(fixture.request(request.clone()), installed);
    assert_eq!(fs::read(&fixture.live_page).unwrap(), next);
    assert_eq!(
        fs::read(fixture.store.join(".tree")).unwrap(),
        b"native index"
    );
    assert_eq!(
        fs::read(fixture.store.join(format!("{DOC}.metadata"))).unwrap(),
        br#"{"type":"DocumentType","parent":"","visibleName":"Fixture"}"#
    );
    let op = fixture.journal.join(REQUEST);
    assert_eq!(fs::read(op.join("before.rm")).unwrap(), fixture.before);
    assert_eq!(fs::read(op.join("next.rm")).unwrap(), next);
    // Resume the write that reached native rename but lost its receipt.
    fs::remove_file(op.join("installed")).unwrap();
    assert_eq!(fixture.request(request.clone()), installed);
    assert!(op.join("installed").exists());
    let later = page(0x05, b"beyond");
    fs::write(&fixture.live_page, &later).unwrap();
    assert_eq!(
        fixture.request(request),
        json!({"status":"superseded","replica":replica,"catalogSha256":catalog,"sha256":sha(&later)})
    );
    assert_eq!(fs::read(&fixture.live_page).unwrap(), later);
    assert!(!fixture
        .run(fixture.replace(&page(0x07, b"different")))
        .status
        .success());
}

#[test]
fn stale_and_unsupported_requests_leave_native_bytes_and_journal_untouched() {
    let fixture = Fixture::new();
    let first = fixture.request(json!({"op":"read","doc":DOC,"page":PAGE}));
    let replica = first["replica"].as_str().unwrap();
    let catalog = first["catalogSha256"].as_str().unwrap();
    let next = page(0x05, b"next");
    let mut request = fixture.replace(&next);
    request["expectedSha256"] = json!("0".repeat(64));
    assert_eq!(
        fixture.request(request),
        json!({"status":"stale","replica":replica,"catalogSha256":catalog,"sha256":sha(&fixture.before)})
    );
    assert!(!fixture
        .run(fixture.replace(&page(0x0f, b"image")))
        .status
        .success());
    assert!(!fixture
        .run(fixture.replace(&next[..next.len() - 1]))
        .status
        .success());
    let assets = fixture.live_page.with_extension("");
    fs::create_dir(&assets).unwrap();
    assert!(!fixture.run(fixture.replace(&next)).status.success());
    fs::remove_dir(assets).unwrap();
    assert_eq!(fs::read(&fixture.live_page).unwrap(), fixture.before);
    let moved = fixture.live_page.with_extension("backup");
    fs::rename(&fixture.live_page, &moved).unwrap();
    std::os::unix::fs::symlink(&moved, &fixture.live_page).unwrap();
    assert!(!fixture.run(fixture.replace(&next)).status.success());
    assert!(!fixture.journal.join(REQUEST).exists());
}

#[test]
fn catalog_must_prove_unique_live_membership_and_the_expected_order() {
    let fixture = Fixture::new();
    let first = fixture.request(json!({"op":"read","doc":DOC,"page":PAGE}));
    let old_catalog = first["catalogSha256"].as_str().unwrap();
    let metadata = fixture.store.join(format!("{DOC}.metadata"));
    let content = fixture.store.join(format!("{DOC}.content"));
    let set_pages = |pages| {
        fs::write(
            &content,
            serde_json::to_vec(&json!({
                "fileType":"notebook","formatVersion":2,"cPages":{"pages":pages}
            }))
            .unwrap(),
        )
        .unwrap()
    };
    set_pages(json!([{ "id": PAGE, "idx": { "value": "z" } }]));
    let mut request = fixture.replace(&page(0x05, b"next"));
    request["expectedCatalogSha256"] = json!(old_catalog);
    let changed = fixture.request(request.clone());
    assert_eq!(changed["status"], "catalog-changed");
    assert_ne!(changed["catalogSha256"], old_catalog);
    assert!(changed.get("pageBase64").is_none());
    set_pages(json!([{ "id": PAGE }, { "id": PAGE }]));
    assert!(!fixture.run(request.clone()).status.success());
    set_pages(json!([{ "id": PAGE, "deleted": { "value": 1 } }]));
    assert!(!fixture.run(request.clone()).status.success());
    set_pages(json!([]));
    assert!(!fixture.run(request.clone()).status.success());
    set_pages(json!([{ "id": PAGE }]));
    fs::write(metadata, br#"{"type":"DocumentType","parent":"trash"}"#).unwrap();
    assert!(!fixture.run(request).status.success());
    assert!(!fixture.journal.join(REQUEST).exists());
    assert_eq!(fs::read(fixture.live_page).unwrap(), fixture.before);
}
