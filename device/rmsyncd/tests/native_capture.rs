use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const CAPTURE: &str = "11111111-1111-4111-a111-111111111111";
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
        let manifest = ready.join("ready.json");
        fs::write(
            &manifest,
            serde_json::to_vec_pretty(&self.manifest).unwrap(),
        )
        .unwrap();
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
