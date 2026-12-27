// Exercise the actual preparation command, with no device, account or service.
use serde_json::Value;
use std::{
    fs,
    os::unix::fs::{symlink, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Command,
};

const DOC: &str = "11111111-1111-4111-8111-111111111111";
const PAGE: &str = "22222222-2222-4222-8222-222222222222";
const ID: &str = "33333333-3333-4333-8333-333333333333";

fn private(path: &Path) {
    fs::create_dir(path).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

fn setup() -> (tempfile::TempDir, PathBuf) {
    let home = tempfile::tempdir().unwrap();
    let root = home.path().canonicalize().unwrap();
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
    private(&root.join("live"));
    private(&root.join("archive"));
    for name in ["editor", "stock"] {
        private(&root.join("archive").join(name));
    }
    (home, root)
}

fn prepare(root: &Path, output: &str) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_rmsyncd"));
    cmd.arg("--xochitl-dir")
        .arg(root.join("live"))
        .arg("--prepare-paired-migration")
        .arg(root.join(output));
    cmd
}

fn frozen(root: &Path) -> Command {
    let mut cmd = prepare(root, "archive");
    cmd.arg("--use-frozen-archive")
        .arg("--stock-working")
        .arg(root.join("working"));
    cmd
}

fn receipt(cmd: &mut Command) -> Value {
    let result = cmd.output().unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    serde_json::from_slice(&result.stdout).unwrap()
}

fn rejected(cmd: &mut Command) {
    let result = cmd.output().unwrap();
    assert!(matches!(result.status.code(), Some(1 | 2)));
    assert!(result.stdout.is_empty());
}

// Include the directories themselves so creating and then removing a
// temporary manifest would also change the observed metadata. Omit atime.
fn preview(root: &Path, cmd: &mut Command, valid: bool) -> Value {
    fn snapshot(dir: &Path) -> Vec<(PathBuf, u64, u64, i64, i64)> {
        let meta = dir.symlink_metadata().unwrap();
        let mut files = vec![(
            dir.into(),
            meta.ino(),
            meta.len(),
            meta.ctime(),
            meta.ctime_nsec(),
        )];
        if meta.is_dir() {
            for entry in dir.read_dir().unwrap() {
                files.extend(snapshot(&entry.unwrap().path()));
            }
        }
        files.sort_unstable();
        files
    }
    let before = snapshot(root);
    cmd.arg("--dry-run");
    let result = if valid {
        receipt(cmd)
    } else {
        rejected(cmd);
        Value::Null
    };
    assert_eq!(before, snapshot(root));
    result
}

fn count(dir: &Path, size: bool) -> u64 {
    fs::read_dir(dir)
        .unwrap()
        .map(|entry| {
            let path = entry.unwrap().path();
            let info = path.symlink_metadata().unwrap();
            if info.is_dir() {
                count(&path, size)
            } else if info.is_file() {
                if size {
                    info.len()
                } else {
                    1
                }
            } else {
                0
            }
        })
        .sum()
}

#[test]
fn both_setup_paths_retain_identical_recovery_and_independent_stock() {
    let (_home, root) = setup();
    let archive = root.join("archive");
    let editor = archive.join("editor");
    let stock = archive.join("stock");
    let pdf = format!("{DOC}.pdf");
    let photo = Path::new(DOC).join(PAGE).join("image.png");
    let alias = photo.with_file_name("alias.png");
    for (i, dir) in [&editor, &stock].iter().enumerate() {
        fs::write(
            dir.join(format!("{DOC}.metadata")),
            br#"{"type":"DocumentType","parent":""}"#,
        )
        .unwrap();
        fs::write(dir.join(format!("{DOC}.content")), br#"{"fileType":"pdf"}"#).unwrap();
        fs::write(dir.join(&pdf), vec![i as u8; 2 << 20]).unwrap();
        fs::create_dir_all(dir.join(DOC).join(PAGE)).unwrap();
        fs::write(dir.join(&photo), vec![19; 96 << 10]).unwrap();
        symlink("image.png", dir.join(&alias)).unwrap();
        fs::write(dir.join(".tree"), vec![i as u8; 64 << 10]).unwrap();
    }
    let input = count(&archive, true);
    let files = count(&archive, false);
    let original = fs::metadata(stock.join(&pdf)).unwrap().ino();
    let estimate = preview(&root, &mut frozen(&root), true);
    let originals = root.join("copies");
    private(&originals);
    let copied = receipt(
        prepare(&root, "copies")
            .arg("--editor-snapshot")
            .arg(&editor)
            .arg("--stock-snapshot")
            .arg(&stock)
            .arg("--migration-id")
            .arg(ID)
            .arg("--stock-working")
            .arg(root.join("reference")),
    );
    let before = count(&originals, true) + count(&root.join("reference"), true);
    let current = receipt(&mut frozen(&root));
    let working = root.join("working");
    let after = count(&archive, true) - input + count(&working, true);
    let before_files = count(&originals, false) + count(&root.join("reference"), false);
    let after_files = count(&archive, false) - files + count(&working, false);
    assert_eq!((before_files, after_files, files), (15, 5, 10));
    eprintln!("additional regular file bytes: copied={before} frozen={after} avoided={input}");
    assert_eq!(before - after, input);
    // Only aggregate sizes and counts belong in a report. No paths,
    // document IDs, plaintext fingerprints or profile fields.
    assert_eq!(
        estimate,
        serde_json::json!({
            "dryRun": true,
            "editorBytes": count(&editor, true),
            "stockBytes": count(&stock, true),
            "stockIndexBytes": 64 << 10,
            "workingBytes": count(&working, true),
            "manifestBytes": fs::metadata(archive.join("migration.json")).unwrap().len(),
            "frozenAdditionalBytes": after,
            "copiedAdditionalBytes": before,
            "avoidedBytes": input,
            "stockReserveBytes": 64 << 20,
            "archiveAvailableBytes": estimate["archiveAvailableBytes"].as_u64().unwrap(),
            "workingAvailableBytes": estimate["workingAvailableBytes"].as_u64().unwrap(),
            "equalLocal": 0,
            "divergent": 1,
            "held": 0,
            "editorOnly": 0,
            "stockOnly": 0
        })
    );
    assert!(current.get("dryRun").is_none());
    preview(&root, &mut frozen(&root), false);
    assert_eq!(fs::metadata(stock.join(&pdf)).unwrap().ino(), original);
    assert_eq!(
        fs::read(archive.join("migration.json")).unwrap(),
        fs::read(originals.join(format!("migration-{ID}/migration.json"))).unwrap()
    );
    let mut equivalent = copied;
    for field in ["directory", "workingDirectory"] {
        equivalent[field] = current[field].clone();
    }
    assert_eq!(current, equivalent);
    assert_eq!(current["divergent"], 1);
    assert_eq!(current["directory"], archive.to_str().unwrap());
    assert_eq!(current["workingDirectory"], working.to_str().unwrap());
    assert_eq!(current, receipt(&mut frozen(&root)));
    assert_eq!(fs::read(stock.join(".tree")).unwrap(), vec![1; 64 << 10]);
    assert!(!working.join(".tree").exists());
    for path in [Path::new(&pdf), &photo, &alias] {
        let name = working.join(path);
        let saved = stock.join(path);
        let info = fs::metadata(&name).unwrap();
        assert_eq!(info.nlink(), 1);
        assert_ne!(info.ino(), fs::metadata(&saved).unwrap().ino());
        assert_eq!(fs::read(name).unwrap(), fs::read(saved).unwrap());
    }
    fs::write(working.join(&alias), b"stock edit").unwrap();
    rejected(&mut frozen(&root));
    assert_eq!(fs::read(stock.join(&photo)).unwrap(), vec![19; 96 << 10]);
    assert_eq!(fs::read(working.join(&photo)).unwrap(), b"stock edit");
    assert_eq!(fs::read(editor.join(&pdf)).unwrap(), vec![0; 2 << 20]);
}

#[test]
fn preview_requires_a_new_seed_and_never_authorizes_later_inputs() {
    let (_home, root) = setup();
    let archive = root.join("archive");
    let stock = archive.join("stock");
    let dry = |valid| preview(&root, &mut frozen(&root), valid);
    let empty = dry(true);
    assert_eq!(empty["avoidedBytes"], 0);
    assert_eq!(empty["frozenAdditionalBytes"], empty["manifestBytes"]);
    assert_eq!(empty["stockIndexBytes"], 0);
    assert_eq!(empty["workingBytes"], 0);
    private(&stock.join("other"));
    fs::write(stock.join("other/.tree"), b"retain me").unwrap();
    fs::write(stock.join(".tree"), b"index").unwrap();
    fs::write(stock.join(".hidden"), b"raw").unwrap();
    let updated = dry(true);
    assert_eq!(updated["stockBytes"], 17);
    assert_eq!(updated["stockIndexBytes"], 5);
    assert_eq!(updated["workingBytes"], 12);
    assert_eq!(updated["avoidedBytes"], 17);

    fs::hard_link(stock.join(".hidden"), archive.join("editor/alias")).unwrap();
    dry(false);
    rejected(&mut frozen(&root));
    assert!(!archive.join("migration.json").exists());
    assert!(!root.join("working").exists());
    fs::remove_file(archive.join("editor/alias")).unwrap();
    fs::write(stock.join(".hidden"), b"changed after report").unwrap();
    let saved = receipt(&mut frozen(&root));
    assert_eq!(
        saved["workingDirectory"],
        root.join("working").to_str().unwrap()
    );
    assert_eq!(
        fs::read(root.join("working/.hidden")).unwrap(),
        b"changed after report"
    );
    assert_eq!(
        fs::read(root.join("working/other/.tree")).unwrap(),
        b"retain me"
    );
}

#[test]
fn invalid_preview_options_or_targets_leave_no_output() {
    let (_home, root) = setup();
    let invalid = |cmd: &mut Command| {
        preview(&root, cmd, false);
    };
    invalid(prepare(&root, "archive").arg("--use-frozen-archive"));
    invalid(frozen(&root).arg("--dry-run"));
    invalid(frozen(&root).args(["--paired-account-sha256", &"0".repeat(64)]));
    for target in [
        "live/new",
        "archive/new",
        "archive/editor",
        "migration.json",
    ] {
        invalid(
            prepare(&root, "archive")
                .args(["--use-frozen-archive", "--stock-working"])
                .arg(root.join(target)),
        );
    }
    let stock = root.join("archive/stock");
    let dry = || invalid(&mut frozen(&root));
    fs::set_permissions(&stock, fs::Permissions::from_mode(0o755)).unwrap();
    dry();
    fs::set_permissions(&stock, fs::Permissions::from_mode(0o700)).unwrap();
    private(&stock.join(".tree"));
    dry();
    fs::remove_dir(stock.join(".tree")).unwrap();
    symlink("../../live", stock.join("outside")).unwrap();
    dry();
    fs::remove_file(stock.join("outside")).unwrap();
    private(&root.join("working"));
    dry();
    fs::remove_dir(root.join("working")).unwrap();
    // Even a valid existing manifest is a retry, never a fresh estimate.
    receipt(prepare(&root, "archive").arg("--use-frozen-archive"));
    dry();
    assert!(!root.join("working").exists());
}

#[test]
fn interrupted_or_altered_archives_never_replace_a_sealed_manifest() {
    let (_home, root) = setup();
    let archive = root.join("archive");
    let saved = archive.join("migration.json");
    let file = archive.join("editor/note");
    fs::write(&file, b"first").unwrap();
    fs::write(archive.join(".paired-manifest-interrupted"), b"torn").unwrap();
    let initial = receipt(prepare(&root, "archive").arg("--use-frozen-archive"));
    assert!(!root.join("working").exists());
    let sealed = fs::read(&saved).unwrap();
    fs::write(&file, b"other").unwrap();
    rejected(&mut frozen(&root));
    assert!(!root.join("working").exists());
    assert_eq!(fs::read(&saved).unwrap(), sealed);
    fs::write(&file, b"first").unwrap();
    let retry = receipt(&mut frozen(&root));
    assert_eq!(initial["manifestSha256"], retry["manifestSha256"]);
    fs::write(&saved, b"torn").unwrap();
    rejected(&mut frozen(&root));
    assert_eq!(fs::read(saved).unwrap(), b"torn");
}

#[test]
fn frozen_setup_rejects_live_inputs_aliases_and_ambiguous_arguments() {
    let (_home, root) = setup();
    let archive = root.join("archive");
    let file = archive.join("editor/note");
    fs::write(&file, b"frozen").unwrap();
    for option in ["--editor-snapshot", "--stock-snapshot", "--migration-id"] {
        rejected(frozen(&root).arg(option).arg(ID));
    }
    rejected(
        Command::new(env!("CARGO_BIN_EXE_rmsyncd"))
            .arg("--prepare-paired-migration")
            .arg(&archive)
            .arg("--use-frozen-archive")
            .arg("--xochitl-dir")
            .arg(archive.join("stock")),
    );
    fs::set_permissions(&archive, fs::Permissions::from_mode(0o755)).unwrap();
    rejected(&mut frozen(&root));
    fs::set_permissions(&archive, fs::Permissions::from_mode(0o700)).unwrap();
    let other = root.join("live/note");
    fs::hard_link(&file, &other).unwrap();
    rejected(&mut frozen(&root));
    fs::remove_file(other).unwrap();
    symlink(&file, archive.join("stock/other")).unwrap();
    rejected(&mut frozen(&root));
    fs::remove_file(archive.join("stock/other")).unwrap();
    fs::remove_dir(archive.join("stock")).unwrap();
    symlink(root.join("live"), archive.join("stock")).unwrap();
    rejected(&mut frozen(&root));
    assert_eq!(fs::read(file).unwrap(), b"frozen");
    assert!(!archive.join("migration.json").exists());
    assert!(!root.join("working").exists());
}

#[test]
fn only_the_regular_top_level_stock_index_is_discarded() {
    let (_home, root) = setup();
    let library = root.join("archive/stock");
    private(&library.join(".tree"));
    rejected(&mut frozen(&root));
    assert!(!root.join("working").exists());
    assert!(library.join(".tree").is_dir());
    assert!(!root.join("archive/migration.json").exists());
    fs::remove_dir(library.join(".tree")).unwrap();
    private(&library.join(DOC));
    fs::write(library.join(".tree"), b"old").unwrap();
    fs::write(library.join(DOC).join(".tree"), b"keep").unwrap();
    receipt(&mut frozen(&root));
    assert_eq!(
        fs::read(root.join("working").join(DOC).join(".tree")).unwrap(),
        b"keep"
    );
    assert!(!root.join("working/.tree").exists());
    fs::write(library.join(".tree"), b"new").unwrap();
    rejected(&mut frozen(&root));
}

#[test]
fn command_and_path_errors_do_not_publish_or_start_a_service() {
    let (_home, root) = setup();
    let archive = root.join("archive");
    for flag in [
        "--use-frozen-archive",
        "--use-frozen-archive=1",
        "--prepare-paired-migration",
        "--stock-working",
        "--paired-account-sha256",
        "--xochitl-dir",
        "--paired-profile",
    ] {
        rejected(frozen(&root).arg(flag).arg(root.join("wrong")));
    }
    rejected(Command::new(env!("CARGO_BIN_EXE_rmsyncd")).arg("--use-frozen-archive"));
    rejected(prepare(&root, "archive").args(["--use-frozen-archive", "--stock-working"]));
    for target in ["editor", "stock", "stock/other", "another"] {
        rejected(
            prepare(&root, "archive")
                .args(["--use-frozen-archive", "--stock-working"])
                .arg(archive.join(target)),
        );
    }
    for target in ["live", "live/child", "missing/child"] {
        rejected(
            prepare(&root, "archive")
                .args(["--use-frozen-archive", "--stock-working"])
                .arg(root.join(target)),
        );
    }
    private(&root.join("working"));
    rejected(&mut frozen(&root));
    fs::remove_dir(root.join("working")).unwrap();
    symlink(root.join("other"), root.join("working")).unwrap();
    rejected(&mut frozen(&root));
    assert!(root.join("working").is_symlink());
    fs::remove_file(root.join("working")).unwrap();
    fs::set_permissions(archive.join("editor"), fs::Permissions::from_mode(0o755)).unwrap();
    rejected(&mut frozen(&root));
    assert!(!archive.join("migration.json").exists());
    assert!(!root.join("working").exists());
}

#[test]
fn a_manifest_cannot_be_redirected_and_concurrent_retries_agree() {
    let (_home, root) = setup();
    let manifest = root.join("archive/migration.json");
    let other = root.join("other");
    fs::write(&other, b"unrelated").unwrap();
    symlink(&other, &manifest).unwrap();
    rejected(&mut frozen(&root));
    assert_eq!(fs::read(other).unwrap(), b"unrelated");
    assert!(manifest.is_symlink());
    fs::remove_file(&manifest).unwrap();
    let begin = std::sync::Barrier::new(2);
    std::thread::scope(|s| {
        let run = || {
            begin.wait();
            receipt(&mut frozen(&root))
        };
        let also = s.spawn(run);
        assert_eq!(run(), also.join().unwrap());
    });
    assert_eq!(fs::metadata(manifest).unwrap().nlink(), 1);
}

#[test]
fn receipt_distinguishes_complete_held_and_one_sided_inputs() {
    let (_home, root) = setup();
    for dir in ["editor", "stock"] {
        let side = root.join("archive").join(dir);
        fs::write(
            side.join(format!("{DOC}.metadata")),
            br#"{"type":"CollectionType","parent":""}"#,
        )
        .unwrap();
        // Both trees have the same raw, incomplete entry. It cannot be
        // interpreted as agreement or become someone else's deletion.
        fs::write(side.join(format!("{PAGE}.metadata")), b"incomplete").unwrap();
        let id = if dir == "editor" {
            ID
        } else {
            "44444444-4444-4444-8444-444444444444"
        };
        fs::write(side.join(format!("{id}.tombstone")), dir).unwrap();
    }
    let estimate = preview(&root, &mut frozen(&root), true);
    let saved = receipt(&mut frozen(&root));
    for name in ["equalLocal", "editorOnly", "stockOnly", "held"] {
        assert_eq!(saved[name], 1, "{name}");
        assert_eq!(estimate[name], saved[name], "{name}");
    }
    assert_eq!(saved["divergent"], 0);
    assert_eq!(estimate["divergent"], 0);
    assert_eq!(saved, receipt(&mut frozen(&root)));
}

#[test]
fn existing_v1_archive_is_verified_in_place() {
    let (_home, root) = setup();
    let file = root.join("archive/migration.json");
    let old = br#"{"version":1,"editor":{},"stock":{},"documents":{}}"#;
    fs::write(&file, old).unwrap();
    let inode = fs::metadata(&file).unwrap().ino();
    let output = receipt(&mut frozen(&root));
    assert_eq!(fs::metadata(&file).unwrap().ino(), inode);
    assert_eq!(fs::read(file).unwrap(), old);
    assert_eq!(output["equalLocal"], 0);
    assert!(root.join("working").is_dir());
}

#[test]
fn all_migration_options_require_an_unambiguous_preparation_command() {
    let (_home, root) = setup();
    for flag in [
        "--stock-working",
        "--editor-snapshot",
        "--stock-snapshot",
        "--migration-id",
        "--prepare-paired-migration=archive",
        "--use-frozen-archive=1",
        "--dry-run",
        "--dry-run=true",
    ] {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_rmsyncd"));
        // A command accidentally falling through to service mode must
        // have no device or user data to open.
        cmd.args(["--no-dbus", "--xochitl-dir"])
            .arg(root.join("live"))
            .arg(flag)
            .arg(root.join("wrong"));
        let mut child = cmd.stderr(std::process::Stdio::null()).spawn().unwrap();
        let limit = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            if let Some(status) = child.try_wait().unwrap() {
                assert_eq!(status.code(), Some(2), "{flag}");
                break;
            }
            if std::time::Instant::now() > limit {
                child.kill().unwrap();
                child.wait().unwrap();
                panic!("incomplete command did not return for {flag}");
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    let copies = root.join("copies");
    private(&copies);
    for flag in ["--stock-working=ignored", "--editor-snapshot", "--dry-run"] {
        let failure = prepare(&root, "copies")
            .arg("--editor-snapshot")
            .arg(root.join("archive/editor"))
            .arg("--stock-snapshot")
            .arg(root.join("archive/stock"))
            .args(["--migration-id", ID, flag])
            .output()
            .unwrap();
        assert_eq!(failure.status.code(), Some(2));
        assert_eq!(fs::read_dir(&copies).unwrap().count(), 0);
    }
}

#[test]
fn working_names_cannot_turn_the_parent_into_a_rollback_archive() {
    for name in ["migration.json", "reconciliation.json", "Migration.JSON"] {
        let (_home, root) = setup();
        rejected(
            prepare(&root, "archive")
                .args(["--use-frozen-archive", "--stock-working"])
                .arg(root.join(name)),
        );
        assert!(!root.join(name).exists());
        assert!(!root.join("archive/migration.json").exists());
        receipt(&mut frozen(&root));
        receipt(&mut frozen(&root));
    }
}

#[test]
fn archive_markers_cannot_become_the_stock_root() {
    for name in ["migration.json", "reconciliation.json", "Migration.JSON"] {
        let (_home, root) = setup();
        let archive = root.join("archive");
        let stock = archive.join("stock");
        fs::write(stock.join(name), b"keep").unwrap();
        preview(&root, &mut frozen(&root), false);
        rejected(&mut frozen(&root));
        assert!(!archive.join("migration.json").exists());
        assert!(!root.join("working").exists());
        private(&stock.join(DOC));
        fs::rename(stock.join(name), stock.join(DOC).join(name)).unwrap();
        preview(&root, &mut frozen(&root), true);
        receipt(&mut frozen(&root));
        assert_eq!(
            fs::read(root.join("working").join(DOC).join(name)).unwrap(),
            b"keep"
        );
    }
}

#[test]
fn preparing_inside_an_older_rollback_tree_never_alters_it() {
    for marker in ["migration.json", "reconciliation.json"] {
        let (_home, root) = setup();
        let outer = root.join("archive");
        let inner = outer.join("editor/inner");
        private(&inner);
        private(&inner.join("editor"));
        private(&inner.join("stock"));
        fs::write(outer.join(marker), b"retain").unwrap();
        rejected(prepare(&root, "archive/editor/inner").arg("--use-frozen-archive"));
        assert!(!inner.join("migration.json").exists());
        assert_eq!(fs::read(outer.join(marker)).unwrap(), b"retain");
    }
}

#[test]
fn a_missing_live_root_cannot_alias_the_proposed_stock_directory() {
    let (_home, root) = setup();
    symlink(&root, root.join("alias")).unwrap();
    symlink(root.join("working"), root.join("dangling")).unwrap();
    let prepare_missing = |path: &str| {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_rmsyncd"));
        cmd.arg("--xochitl-dir")
            .arg(root.join(path))
            .arg("--prepare-paired-migration")
            .arg(root.join("archive"))
            .args(["--use-frozen-archive", "--stock-working"])
            .arg(root.join("working"));
        cmd
    };
    for path in [
        "alias/working",
        "alias/working/child",
        "alias/Working",
        "dangling",
        "dangling/",
        "dangling/.",
        "dangling/nested",
        "alias/unknown/../working",
    ] {
        rejected(&mut prepare_missing(path));
        assert!(!root.join("archive/migration.json").exists());
        assert!(!root.join("working").exists());
    }
    receipt(&mut prepare_missing("alias/not-created/editor"));
    receipt(&mut prepare_missing("alias/not-created/editor"));
}

#[test]
fn absent_unicode_names_on_a_case_insensitive_volume_are_not_proof_of_separation() {
    let (_home, root) = setup();
    if !root.join("LIVE").is_dir() {
        return;
    }
    rejected(
        Command::new(env!("CARGO_BIN_EXE_rmsyncd"))
            .arg("--xochitl-dir")
            .arg(root.join("Éditeur"))
            .arg("--prepare-paired-migration")
            .arg(root.join("archive"))
            .args(["--use-frozen-archive", "--stock-working"])
            .arg(root.join("éditeur")),
    );
    assert!(!root.join("archive/migration.json").exists());
    assert!(!root.join("éditeur").exists());
}

#[test]
fn a_different_spelling_of_the_stock_index_must_not_alias_it() {
    let (_home, root) = setup();
    let stock = root.join("archive/stock");
    let working = root.join("working");
    fs::write(stock.join(".TREE"), b"retained").unwrap();
    if stock.join(".tree").exists() {
        rejected(&mut frozen(&root));
        assert!(!working.exists());
        assert!(!root.join("archive/migration.json").exists());
        // A v1 manifest can predate the working-copy checks.
        receipt(prepare(&root, "archive").arg("--use-frozen-archive"));
        private(&working);
        fs::write(working.join(".TREE"), b"retained").unwrap();
        rejected(&mut frozen(&root));
        assert_eq!(fs::read(working.join(".TREE")).unwrap(), b"retained");
    } else {
        receipt(&mut frozen(&root));
        receipt(&mut frozen(&root));
        assert_eq!(fs::read(working.join(".TREE")).unwrap(), b"retained");
        assert!(!working.join(".tree").exists());
    }
    assert_eq!(fs::read(stock.join(".TREE")).unwrap(), b"retained");
}
