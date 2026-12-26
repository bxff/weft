//! Run the provisioner against a disposable systemd tree, never the host's units.
use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::Path;
use std::process::Command;

const PREFIX: &str = "weft-tablet-private-";
const STAMP: &str = "# Managed by the private weft-tablet tool\n";
const UNITS: &str = "usr/lib/systemd/system";

fn fixture() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join(UNITS).join("multi-user.target.wants")).unwrap();
    for (name, text) in [
        ("sys/devices/soc0/machine", "reMarkable Ferrari"),
        ("home/root/.config/weft-tablet/vps_relay_ed25519", "fixture"),
        ("etc/dropbear/dropbear_ed25519_host_key", "fixture"),
        ("home/root/.ssh/authorized_keys", "fixture"),
        ("home/root/.ssh/known_hosts", "fixture"),
        ("home/root/.local/bin/weft-tablet", "#!/bin/sh\nexit 1\n"),
        ("usr/bin/systemd-inhibit", "#!/bin/sh\nexit 1\n"),
        ("id", "#!/bin/sh\necho 0\n"),
        (
            "systemctl",
            r#"#!/bin/sh
echo "$*" >> "$TABLET/calls"
if [ "$1" = show ]; then
  for arg do unit=$arg; done
  if [ -f "$TABLET/override-$unit" ]; then
    echo "$TABLET/etc/systemd/system/$unit"
  elif [ -f "$TABLET/usr/lib/systemd/system/$unit" ]; then
    echo "$TABLET/usr/lib/systemd/system/$unit"
  fi
fi
"#,
        ),
    ] {
        let path = root.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, text).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let mut script = include_str!("../provision-paper-pro.sh").to_owned();
    for path in [
        "/sys/devices/",
        "/home/root/",
        "/etc/dropbear/",
        "/usr/lib/systemd/",
        "/usr/bin/systemd-inhibit",
    ] {
        script = script.replace(path, &format!("{}{path}", root.display()));
    }
    fs::write(root.join("provision"), script).unwrap();
    dir
}

fn run(root: &Path, options: &[&str], should_pass: bool) {
    provision(root, "weft@example.invalid", options, should_pass);
}

fn provision(root: &Path, target: &str, options: &[&str], should_pass: bool) {
    let out = Command::new("sh")
        .arg(root.join("provision"))
        .arg(target)
        .args(options)
        .env("TABLET", root)
        .env("PATH", format!("{}:/usr/bin:/bin", root.display()))
        .output()
        .unwrap();
    assert_eq!(out.status.success(), should_pass, "{out:?}");
}

#[test]
fn tunnel_reconnects_only_after_real_resume_without_sleep_locks() {
    let dir = fixture();
    let root = dir.path();
    let units = root.join(UNITS);
    for options in [&["120"][..], &["3600"], &["0", "120"]] {
        run(root, options, false);
    }
    assert!(!root.join("calls").exists());
    run(root, &[], true);
    let resume = fs::read_to_string(units.join(format!("{PREFIX}resume.service"))).unwrap();
    assert!(resume.contains("suspend_stats/success"));
    assert!(resume.contains("--no-block restart weft-tablet-private-tunnel.service"));
    for f in fs::read_dir(&units)
        .unwrap()
        .flatten()
        .filter(|f| f.path().is_file())
    {
        let body = fs::read_to_string(f.path()).unwrap();
        for denied in [
            "WakeSystem",
            "wake_lock",
            "systemd-inhibit",
            "weft-tablet-private-recovery.service",
        ] {
            assert!(!body.contains(denied), "{body}");
        }
    }
    assert!(!units.join(format!("{PREFIX}wake.timer")).exists());
}

#[test]
fn upgrade_removes_only_the_private_timer_and_implicit_locks() {
    let dir = fixture();
    let root = dir.path();
    let units = root.join(UNITS);
    let timer = format!("{PREFIX}wake.timer");
    let link = units.join("multi-user.target.wants").join(&timer);
    let legacy = ["wake.timer", "wake.service", "recovery.service"];
    for part in legacy {
        fs::write(units.join(format!("{PREFIX}{part}")), STAMP).unwrap();
    }
    symlink(format!("../{timer}"), &link).unwrap();
    fs::write(units.join("unrelated.timer"), "unrelated").unwrap();
    run(root, &["0"], true);
    run(root, &[], true);
    let calls = fs::read_to_string(root.join("calls")).unwrap();
    for part in legacy {
        let name = format!("{PREFIX}{part}");
        assert!(!units.join(&name).exists());
        assert_eq!(
            calls
                .lines()
                .filter(|l| *l == format!("stop {name}"))
                .count(),
            1
        );
    }
    assert!(!link.is_symlink());
    assert_eq!(
        fs::read_to_string(units.join("unrelated.timer")).unwrap(),
        "unrelated"
    );
}

#[test]
fn reject_foreign_timer_or_wants_link_before_any_changes() {
    let dir = fixture();
    let root = dir.path();
    let units = root.join(UNITS);
    let name = format!("{PREFIX}wake.timer");
    let timer = units.join(&name);
    fs::write(&timer, "foreign\n").unwrap();
    run(root, &[], false);
    assert_eq!(fs::read_to_string(&timer).unwrap(), "foreign\n");
    fs::remove_file(&timer).unwrap();
    symlink("missing", &timer).unwrap();
    run(root, &[], false);
    assert!(timer.is_symlink());
    fs::remove_file(&timer).unwrap();
    let link = units.join("multi-user.target.wants").join(&name);
    symlink("../foreign.timer", &link).unwrap();
    run(root, &[], false);
    assert_eq!(
        fs::read_link(&link).unwrap().to_str().unwrap(),
        "../foreign.timer"
    );
    assert!(!units.join(format!("{PREFIX}tunnel.service")).exists());
    assert!(!fs::read_to_string(root.join("calls"))
        .unwrap()
        .contains("stop "));
}

#[test]
fn protected_startup_paths_and_overrides_leave_old_setup_untouched() {
    for scenario in ["tunnel", "resume", "wants", "ssh", "override", "recovery"] {
        let dir = fixture();
        let root = dir.path();
        let units = root.join(UNITS);
        let timer = units.join(format!("{PREFIX}wake.timer"));
        fs::write(&timer, STAMP).unwrap();
        let folder = units.join("sleep.target.wants");
        match scenario {
            "tunnel" => fs::write(
                units
                    .join("multi-user.target.wants")
                    .join(format!("{PREFIX}tunnel.service")),
                "manual",
            )
            .unwrap(),
            "resume" => {
                fs::create_dir(&folder).unwrap();
                symlink("../manual", folder.join(format!("{PREFIX}resume.service"))).unwrap();
            }
            "wants" => symlink(root, &folder).unwrap(),
            _ => {
                let part = if scenario == "override" {
                    "tunnel"
                } else {
                    scenario
                };
                fs::write(
                    root.join(format!("override-{PREFIX}{part}.service")),
                    "manual",
                )
                .unwrap();
            }
        }
        run(root, &[], false);
        assert_eq!(fs::read_to_string(&timer).unwrap(), STAMP);
        assert!(!units.join(format!("{PREFIX}ssh.service")).exists());
        let calls = fs::read_to_string(root.join("calls")).unwrap_or_default();
        assert!(
            calls.lines().all(|line| line.starts_with("show ")),
            "{calls}"
        );
    }
}

#[test]
fn reject_unusable_destinations_before_changing_a_running_installation() {
    let dir = fixture();
    let root = dir.path();
    let timer = root.join(UNITS).join(format!("{PREFIX}wake.timer"));
    fs::write(&timer, STAMP).unwrap();
    for target in [
        "@host",
        "user@",
        "user@other@host",
        "-option@host",
        "user@host name",
    ] {
        provision(root, target, &[], false);
        assert_eq!(fs::read_to_string(&timer).unwrap(), STAMP);
    }
    assert!(!root.join("calls").exists());
}
