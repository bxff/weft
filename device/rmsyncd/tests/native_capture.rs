use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

const CAPTURE: &str = "11111111-1111-4111-a111-111111111111";
const OTHER_CAPTURE: &str = "44444444-4444-4444-a444-444444444444";
const FIRST_CAPTURE: &str = "55555555-5555-4555-a555-555555555555";
const CONFLICT_CAPTURE: &str = "66666666-6666-4666-a666-666666666666";
const DOC: &str = "22222222-2222-4222-a222-222222222222";
const PAGE: &str = "33333333-3333-4333-a333-333333333333";
const SAMPLES: [(&str, &[u8]); 4] = [
    ("local.rm", b"editor ink"),
    ("incoming.rm", b"independent native ink"),
    ("local-photo.png", b"editor pixels"),
    ("incoming-photo.png", b"independent pixels"),
];

fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

struct Fixture {
    _root: tempfile::TempDir,
    live: PathBuf,
    ready: PathBuf,
    spool: PathBuf,
    manifest: Value,
}

impl Fixture {
    fn new() -> Self {
        use std::os::unix::fs::DirBuilderExt;
        let root = tempfile::tempdir().unwrap();
        let live = root.path().join("live");
        let ready = root.path().join("ready");
        let spool = root.path().join("recovery");
        fs::create_dir_all(live.join(DOC)).unwrap();
        fs::create_dir(&ready).unwrap();
        fs::DirBuilder::new().mode(0o700).create(&spool).unwrap();
        fs::write(
            live.join(DOC).join(format!("{PAGE}.rm")),
            b"active library page",
        )
        .unwrap();
        for (name, bytes) in SAMPLES {
            fs::write(ready.join(name), bytes).unwrap();
        }
        let side = |page: usize, asset: usize| {
            json!({
                "page": {"file": SAMPLES[page].0, "sha256": digest(SAMPLES[page].1)},
                "assets": [{"name": "photo.png", "file": SAMPLES[asset].0, "sha256": digest(SAMPLES[asset].1)}],
            })
        };
        let manifest = json!({"version":1, "captureId":CAPTURE, "doc":DOC, "page":PAGE,
            "local":side(0, 2), "incoming":side(1, 3)});
        Self {
            _root: root,
            live,
            ready,
            spool,
            manifest,
        }
    }

    fn command(&self, ready: &Path, spool: &Path) -> Command {
        let manifest = self.write_manifest(ready);
        let mut command = Command::new(env!("CARGO_BIN_EXE_rmsyncd"));
        command
            .arg("--receive-native-capture")
            .arg(manifest)
            .arg("--capture-spool")
            .arg(spool)
            .arg("--xochitl-dir")
            .arg(&self.live);
        command
    }

    fn write_manifest(&self, ready: &Path) -> PathBuf {
        let manifest = ready.join("ready.json");
        fs::write(
            &manifest,
            serde_json::to_vec_pretty(&self.manifest).unwrap(),
        )
        .unwrap();
        manifest
    }

    fn inbox(&self) -> PathBuf {
        use std::os::unix::fs::DirBuilderExt;
        let inbox = self._root.path().join("inbox");
        fs::DirBuilder::new().mode(0o700).create(&inbox).unwrap();
        inbox
    }

    fn populate_job(&self, ready: &Path, id: &str) {
        fs::create_dir(ready).unwrap();
        let mut manifest = self.manifest.clone();
        manifest["captureId"] = json!(id);
        fs::write(
            ready.join("ready.json"),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
        for (name, bytes) in SAMPLES {
            fs::write(ready.join(name), bytes).unwrap();
        }
    }

    fn watch(&self, inbox: &Path) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_rmsyncd"));
        command
            .arg("--watch-native-captures")
            .arg(inbox)
            .arg("--capture-spool")
            .arg(&self.spool)
            .arg("--xochitl-dir")
            .arg(&self.live)
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        command
    }

    fn native_sources(&self) -> [PathBuf; 2] {
        let sources = [
            self._root.path().join("local-view"),
            self._root.path().join("stock-view"),
        ];
        for (index, root) in sources.iter().enumerate() {
            let assets = root.join(DOC).join(PAGE);
            fs::create_dir_all(&assets).unwrap();
            fs::write(root.join(DOC).join(format!("{PAGE}.rm")), SAMPLES[index].1).unwrap();
            fs::write(assets.join("photo.png"), SAMPLES[index + 2].1).unwrap();
        }
        sources
    }

    fn stage(&self, inbox: &Path, sources: &[PathBuf; 2]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_rmsyncd"));
        command
            .arg("--stage-native-capture")
            .arg(inbox)
            .arg("--capture-local")
            .arg(&sources[0])
            .arg("--capture-incoming")
            .arg(&sources[1])
            .args([
                "--capture-id",
                CAPTURE,
                "--capture-doc",
                DOC,
                "--capture-page",
                PAGE,
            ])
            .arg("--xochitl-dir")
            .arg(&self.live);
        command
    }

    fn run(&self, ready: &Path, spool: &Path) -> Output {
        self.command(ready, spool).output().unwrap()
    }

    fn held(&self) -> PathBuf {
        let output = self.run(&self.ready, &self.spool);
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let result: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(result["status"], "held");
        assert_eq!(result["reason"], "unverified-producer-base");
        PathBuf::from(result["directory"].as_str().unwrap())
    }
}

struct Worker(Child);

impl Worker {
    fn wait_for(&mut self, path: &Path) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !path.is_dir() {
            assert_eq!(self.0.try_wait().unwrap(), None, "watcher exited early");
            assert!(Instant::now() < deadline, "missing {}", path.display());
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn assert_success(output: Output) {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn frozen_sources_flow_through_concurrent_staging_and_the_inbox_watcher() {
    let fixture = Fixture::new();
    let inbox = fixture.inbox();
    let sources = fixture.native_sources();
    let retained = inbox.join(format!("retained-{CAPTURE}"));
    let archive = fixture.spool.join(format!("capture-{CAPTURE}"));
    let mut worker = Worker(fixture.watch(&inbox).spawn().unwrap());
    let first_receipts = std::thread::scope(|scope| {
        let first = scope.spawn(|| fixture.stage(&inbox, &sources).output().unwrap());
        let second = scope.spawn(|| fixture.stage(&inbox, &sources).output().unwrap());
        [first.join().unwrap(), second.join().unwrap()]
    });
    worker.wait_for(&retained);
    let read_receipt = |output: Output| {
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    };
    let retry_receipt = read_receipt(fixture.stage(&inbox, &sources).output().unwrap());
    assert_eq!(retry_receipt["status"], "retained");
    assert_eq!(
        retry_receipt["directory"],
        retained.canonicalize().unwrap().display().to_string()
    );
    assert_eq!(fs::read_dir(&fixture.spool).unwrap().count(), 1);
    assert!(!inbox.join(format!("ready-{CAPTURE}")).exists());
    let manifest_bytes = fs::read(archive.join("capture.json")).unwrap();
    let manifest_sha = digest(&manifest_bytes);
    for receipt in first_receipts.into_iter().map(read_receipt).chain([retry_receipt]) {
        assert_eq!(receipt["manifestSha256"], manifest_sha);
    }
    let manifest: Value = serde_json::from_slice(&manifest_bytes).unwrap();
    assert_eq!(manifest["captureId"], CAPTURE);
    assert_eq!(manifest["doc"], DOC);
    assert_eq!(manifest["page"], PAGE);
    for (index, side) in ["local", "incoming"].iter().enumerate() {
        let asset = &manifest[side]["assets"][0];
        assert_eq!(asset["name"], "photo.png");
        assert_eq!(
            fs::read(archive.join(asset["file"].as_str().unwrap())).unwrap(),
            SAMPLES[index + 2].1
        );
        assert_eq!(
            fs::read(archive.join(manifest[side]["page"]["file"].as_str().unwrap())).unwrap(),
            SAMPLES[index].1
        );
    }
    fs::write(
        sources[1].join(DOC).join(PAGE).join("photo.png"),
        b"new pixels",
    )
    .unwrap();
    assert!(!fixture
        .stage(&inbox, &sources)
        .output()
        .unwrap()
        .status
        .success());
    assert_eq!(fs::read_dir(&fixture.spool).unwrap().count(), 1);
    assert!(!inbox.join(format!("ready-{CAPTURE}")).exists());
    assert_eq!(
        fs::read(archive.join(manifest["incoming"]["assets"][0]["file"].as_str().unwrap()))
            .unwrap(),
        SAMPLES[3].1
    );
}

#[test]
fn explicitly_absent_native_page_is_retained_and_retried_without_synthesizing_bytes() {
    for (absent, side, present) in [(0, "local", "incoming"), (1, "incoming", "local")] {
        let fixture = Fixture::new();
        let inbox = fixture.inbox();
        let sources = fixture.native_sources();
        let absent_page = sources[absent].join(DOC).join(format!("{PAGE}.rm"));
        fs::remove_file(&absent_page).unwrap();
        if absent == 0 {
            let assets = sources[absent].join(DOC).join(PAGE);
            fs::remove_file(assets.join("photo.png")).unwrap();
            fs::remove_dir(assets).unwrap();
            fs::remove_dir(sources[absent].join(DOC)).unwrap();
        }
        assert!(!fixture
            .stage(&inbox, &sources)
            .output()
            .unwrap()
            .status
            .success());
        let stage = || {
            fixture
                .stage(&inbox, &sources)
                .args(["--capture-absent-side", side])
                .output()
                .unwrap()
        };
        let initial = stage();
        assert!(
            initial.status.success(),
            "{}",
            String::from_utf8_lossy(&initial.stderr)
        );
        let initial: Value = serde_json::from_slice(&initial.stdout).unwrap();
        assert_eq!(initial["status"], "ready");
        let ready_manifest = inbox.join(format!("ready-{CAPTURE}")).join("ready.json");
        let retained = inbox.join(format!("retained-{CAPTURE}"));
        let archive = fixture.spool.join(format!("capture-{CAPTURE}"));
        // Commit the archive without acknowledging the inbox. A fresh
        // watcher must verify it and move the existing ready job.
        assert_success(
            Command::new(env!("CARGO_BIN_EXE_rmsyncd"))
                .arg("--receive-native-capture")
                .arg(ready_manifest)
                .arg("--capture-spool")
                .arg(&fixture.spool)
                .arg("--xochitl-dir")
                .arg(&fixture.live)
                .output()
                .unwrap(),
        );
        assert!(!retained.exists());
        assert!(archive.is_dir());
        let mut worker = Worker(fixture.watch(&inbox).spawn().unwrap());
        worker.wait_for(&retained);
        let retried = stage();
        assert!(
            retried.status.success(),
            "{}",
            String::from_utf8_lossy(&retried.stderr)
        );
        let retried: Value = serde_json::from_slice(&retried.stdout).unwrap();
        let archived = fs::read(archive.join("capture.json")).unwrap();
        let manifest: Value = serde_json::from_slice(&archived).unwrap();
        assert_eq!(initial["manifestSha256"], digest(&archived));
        assert_eq!(retried["manifestSha256"], initial["manifestSha256"]);
        assert_eq!(retried["status"], "retained");
        assert_eq!(manifest["version"], 2);
        assert_eq!(manifest[side]["page"], Value::Null);
        assert!(manifest[side].get("page").is_some());
        assert!(!archive.join(format!("{side}.rm")).exists());
        assert_eq!(
            fs::read(archive.join(format!("{present}.rm"))).unwrap(),
            SAMPLES[1 - absent].1
        );
        if absent == 1 {
            let asset = manifest[side]["assets"][0]["file"].as_str().unwrap();
            assert_eq!(fs::read(archive.join(asset)).unwrap(), SAMPLES[3].1);
        }
        fs::create_dir_all(absent_page.parent().unwrap()).unwrap();
        fs::write(&absent_page, b"now materialized").unwrap();
        assert!(!stage().status.success());
        assert!(!fixture
            .stage(&inbox, &sources)
            .output()
            .unwrap()
            .status
            .success());
        assert_eq!(fs::read(archive.join("capture.json")).unwrap(), archived);
        assert_eq!(fs::read_dir(&fixture.spool).unwrap().count(), 1);
    }
}

#[test]
fn receiver_checks_version_and_explicit_page_presence() {
    let mut fixture = Fixture::new();
    fixture.manifest["local"]["page"] = Value::Null;
    assert!(!fixture.run(&fixture.ready, &fixture.spool).status.success());

    fixture.manifest["version"] = json!(2);
    fixture.manifest["local"]
        .as_object_mut()
        .unwrap()
        .remove("page");
    assert!(!fixture.run(&fixture.ready, &fixture.spool).status.success());

    fixture.manifest["local"]["page"] = Value::Null;
    fixture.manifest["incoming"]["page"] = Value::Null;
    assert!(!fixture.run(&fixture.ready, &fixture.spool).status.success());
    assert!(fs::read_dir(&fixture.spool).unwrap().next().is_none());
}

#[test]
fn staging_rejects_active_store_and_aliased_or_unavailable_source_files() {
    let fixture = Fixture::new();
    let inbox = fixture.inbox();
    let sources = fixture.native_sources();
    let live_page = fixture.live.join(DOC).join(format!("{PAGE}.rm"));
    let from_live = [fixture.live.clone(), sources[1].clone()];
    assert!(!fixture
        .stage(&inbox, &from_live)
        .output()
        .unwrap()
        .status
        .success());
    assert!(!fixture
        .stage(&inbox, &[sources[0].clone(), sources[0].clone()])
        .output()
        .unwrap()
        .status
        .success());

    let incoming = sources[1].join(DOC).join(format!("{PAGE}.rm"));
    fs::remove_file(&incoming).unwrap();
    assert!(!fixture
        .stage(&inbox, &sources)
        .output()
        .unwrap()
        .status
        .success());
    std::os::unix::fs::symlink(&live_page, &incoming).unwrap();
    assert!(!fixture
        .stage(&inbox, &sources)
        .output()
        .unwrap()
        .status
        .success());
    fs::remove_file(&incoming).unwrap();
    fs::write(&incoming, b"branch").unwrap();
    let photo = sources[1].join(DOC).join(PAGE).join("photo.png");
    fs::remove_file(&photo).unwrap();
    fs::hard_link(&live_page, &photo).unwrap();
    assert!(!fixture
        .stage(&inbox, &sources)
        .output()
        .unwrap()
        .status
        .success());

    assert!(!inbox.join(format!("ready-{CAPTURE}")).exists());
    assert!(!inbox.join(format!("retained-{CAPTURE}")).exists());
    assert_eq!(fs::read(live_page).unwrap(), b"active library page");
}

#[test]
fn staging_accepts_a_page_without_an_asset_directory() {
    let fixture = Fixture::new();
    let inbox = fixture.inbox();
    let sources = fixture.native_sources();
    fs::remove_file(sources[1].join(DOC).join(PAGE).join("photo.png")).unwrap();
    fs::remove_dir(sources[1].join(DOC).join(PAGE)).unwrap();
    assert_success(fixture.stage(&inbox, &sources).output().unwrap());
    let manifest: Value = serde_json::from_slice(
        &fs::read(inbox.join(format!("ready-{CAPTURE}")).join("ready.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(manifest["incoming"]["assets"], json!([]));
}

#[test]
fn watcher_acknowledges_a_complete_job_and_leaves_a_bad_sibling_ready() {
    let fixture = Fixture::new();
    let inbox = fixture.inbox();
    let draft = inbox.join(".preparing-first");
    let ready = inbox.join(format!("ready-{CAPTURE}"));
    let retained = inbox.join(format!("retained-{CAPTURE}"));
    let wrong_id = inbox.join(format!("ready-{OTHER_CAPTURE}"));
    let first = inbox.join(format!("ready-{FIRST_CAPTURE}"));
    let conflicting_ready = inbox.join(format!("ready-{CONFLICT_CAPTURE}"));
    let archive = fixture.spool.join(format!("capture-{CAPTURE}"));
    let conflicting_ack = inbox.join(format!("retained-{CONFLICT_CAPTURE}"));

    fixture.write_manifest(&fixture.ready);
    fs::rename(&fixture.ready, &draft).unwrap();
    fixture.populate_job(&wrong_id, CAPTURE);
    fixture.populate_job(&first, FIRST_CAPTURE);
    fixture.populate_job(&conflicting_ready, CONFLICT_CAPTURE);
    fs::create_dir(&conflicting_ack).unwrap();
    fs::write(conflicting_ack.join("untouched"), b"prior input").unwrap();
    let delayed = draft.join(SAMPLES[3].0);
    fs::remove_file(&delayed).unwrap();
    let mut worker = Worker(fixture.watch(&inbox).spawn().unwrap());
    worker.wait_for(&inbox.join(format!("retained-{FIRST_CAPTURE}")));
    assert!(!archive.exists());

    // A complete manifest from a mismatched job must not claim this ID.
    // Publish the real job only when its delayed asset is available.
    fs::write(&delayed, SAMPLES[3].1).unwrap();
    fs::rename(&draft, &ready).unwrap();
    worker.wait_for(&retained);
    assert!(!ready.exists());
    assert!(wrong_id.is_dir());
    assert!(conflicting_ready.is_dir());
    assert!(!inbox.join(format!("retained-{OTHER_CAPTURE}")).exists());
    assert_eq!(
        fs::read(conflicting_ack.join("untouched")).unwrap(),
        b"prior input"
    );
    assert!(!fixture
        .spool
        .join(format!("capture-{OTHER_CAPTURE}"))
        .exists());
    assert!(!fixture
        .spool
        .join(format!("capture-{CONFLICT_CAPTURE}"))
        .exists());
    for (name, bytes) in SAMPLES {
        assert_eq!(fs::read(archive.join(name)).unwrap(), bytes);
        assert_eq!(fs::read(retained.join(name)).unwrap(), bytes);
    }
    assert_eq!(
        fs::read(fixture.live.join(DOC).join(format!("{PAGE}.rm"))).unwrap(),
        b"active library page"
    );
}

#[test]
fn watcher_recovers_a_ready_job_after_the_archive_was_committed() {
    let fixture = Fixture::new();
    let archive = fixture.held();
    let inbox = fixture.inbox();
    let ready = inbox.join(format!("ready-{CAPTURE}"));
    let retained = inbox.join(format!("retained-{CAPTURE}"));
    let manifest = fs::read(archive.join("capture.json")).unwrap();
    fs::rename(&fixture.ready, &ready).unwrap();

    // The first receiver stopped after committing the archive, before the
    // inbox move. No notification arrives for this pre-existing ready job.
    let mut restarted = Worker(fixture.watch(&inbox).spawn().unwrap());
    restarted.wait_for(&retained);
    drop(restarted);
    assert!(!ready.exists());
    assert_eq!(fs::read(retained.join("ready.json")).unwrap(), manifest);
    assert_eq!(fs::read(archive.join("capture.json")).unwrap(), manifest);
    assert_eq!(fs::read_dir(&fixture.spool).unwrap().count(), 1);
}

#[test]
fn watcher_refuses_a_live_inbox_even_when_it_has_no_jobs() {
    use std::os::unix::fs::DirBuilderExt;
    let fixture = Fixture::new();
    let inbox = fixture.live.join("inbox");
    fs::DirBuilder::new().mode(0o700).create(&inbox).unwrap();
    let mut worker = Worker(fixture.watch(&inbox).spawn().unwrap());
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if let Some(status) = worker.0.try_wait().unwrap() {
            assert!(!status.success());
            break;
        }
        assert!(Instant::now() < deadline, "watcher accepted a live inbox");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn receiver_retains_both_versions_and_reissues_the_same_local_receipt() {
    let mut fixture = Fixture::new();
    let archive = fixture.held();
    assert_eq!(
        archive.parent(),
        Some(fixture.spool.canonicalize().unwrap().as_path())
    );
    assert_eq!(
        fs::read(archive.join("capture.json")).unwrap(),
        fs::read(fixture.ready.join("ready.json")).unwrap()
    );
    for (name, bytes) in SAMPLES {
        assert_eq!(fs::read(archive.join(name)).unwrap(), bytes);
        assert_eq!(fs::read(fixture.ready.join(name)).unwrap(), bytes);
    }
    assert_eq!(fixture.held(), archive);
    assert_eq!(fs::read_dir(&fixture.spool).unwrap().count(), 1);

    fs::write(fixture.ready.join("incoming.rm"), b"another saved edit").unwrap();
    assert!(!fixture.run(&fixture.ready, &fixture.spool).status.success());
    fixture.manifest["incoming"]["page"]["sha256"] = json!(digest(b"another saved edit"));
    assert!(!fixture.run(&fixture.ready, &fixture.spool).status.success());
    assert_eq!(fs::read(archive.join("incoming.rm")).unwrap(), SAMPLES[1].1);
    assert_eq!(
        fs::read(fixture.live.join(DOC).join(format!("{PAGE}.rm"))).unwrap(),
        b"active library page"
    );
}

#[test]
fn simultaneous_identical_receivers_return_one_archive() {
    let fixture = Fixture::new();
    let mut first = fixture.command(&fixture.ready, &fixture.spool);
    let mut second = fixture.command(&fixture.ready, &fixture.spool);
    let (first, second) = std::thread::scope(|scope| {
        let first = scope.spawn(|| first.output().unwrap());
        let second = second.output().unwrap();
        (first.join().unwrap(), second)
    });
    assert!(
        first.status.success(),
        "{}",
        String::from_utf8_lossy(&first.stderr)
    );
    assert!(
        second.status.success(),
        "{}",
        String::from_utf8_lossy(&second.stderr)
    );
    assert_eq!(first.stdout, second.stdout);
    assert_eq!(fs::read_dir(&fixture.spool).unwrap().count(), 1);
}

#[test]
fn receiver_refuses_wrong_digests_and_local_file_aliases() {
    let fixture = Fixture::new();
    let incoming = fixture.ready.join("incoming.rm");
    fs::write(&incoming, b"edit replaced after sealing").unwrap();
    assert!(!fixture.run(&fixture.ready, &fixture.spool).status.success());
    fs::remove_file(&incoming).unwrap();
    let outside_file = fixture.live.join("outside.rm");
    fs::write(&outside_file, SAMPLES[1].1).unwrap();
    fs::hard_link(&outside_file, &incoming).unwrap();
    assert!(!fixture.run(&fixture.ready, &fixture.spool).status.success());
    fs::remove_file(&incoming).unwrap();
    std::os::unix::fs::symlink(&outside_file, &incoming).unwrap();
    assert!(!fixture.run(&fixture.ready, &fixture.spool).status.success());
    assert_eq!(fs::read_dir(&fixture.spool).unwrap().count(), 0);
    assert_eq!(fs::read(&outside_file).unwrap(), SAMPLES[1].1);
}

#[test]
fn receiver_refuses_source_or_archive_inside_the_watched_library() {
    use std::os::unix::fs::DirBuilderExt;
    let fixture = Fixture::new();
    assert!(!fixture.run(&fixture.live, &fixture.spool).status.success());
    let inside = fixture.live.join("inside");
    fs::DirBuilder::new().mode(0o700).create(&inside).unwrap();
    assert!(!fixture.run(&fixture.ready, &inside).status.success());
    assert_eq!(fs::read_dir(&inside).unwrap().count(), 0);
    assert_eq!(fs::read_dir(&fixture.spool).unwrap().count(), 0);
}
