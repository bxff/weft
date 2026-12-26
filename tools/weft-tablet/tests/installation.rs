//! Drive the actual host CLI and its remote shell, confined to a fake tablet.
use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::Path;
use std::process::{Command, Output};

fn fixture() -> tempfile::TempDir {
    let tablet = tempfile::tempdir().unwrap();
    let root = tablet.path();
    fs::create_dir_all(root.join("home/root/weft")).unwrap();
    fs::write(root.join("home/root/weft/journal.v3"), b"pending").unwrap();
    fs::write(root.join("id"), "#!/bin/sh\necho 0\n").unwrap();
    fs::write(
        root.join("ssh"),
        r#"#!/bin/sh
set -eu
if [ "$1" = -G ]; then
    if [ "$2" = usb ]; then echo 'hostname 10.11.99.1'; else echo 'hostname 192.0.2.11'; fi
    exit
fi
while [ "$#" -gt 1 ] && [ "$1" != /home/root/.local/bin/weft-tablet ]; do shift; done
if [ "$1" = /home/root/.local/bin/weft-tablet ]; then
    echo "$2 $3" >> "$TABLET/leases"
    exit
fi
remote=$1
case "$remote" in
    true) exit ;;
    'set -eu'*) ;;
    *) echo 'unexpected remote operation' >&2; exit 1 ;;
esac
script=$(printf '%s' "$remote" | sed -e "s|/home/root|$TABLET/home/root|g" \
    -e "s|/usr/lib/systemd|$TABLET/usr/lib/systemd|g" \
    -e "s|/etc/systemd|$TABLET/etc/systemd|g" -e "s|/run/systemd|$TABLET/run/systemd|g")
exec /bin/sh -c "$script"
"#,
    )
    .unwrap();
    for file in ["id", "ssh"] {
        fs::set_permissions(root.join(file), fs::Permissions::from_mode(0o700)).unwrap();
    }
    tablet
}

const HELPER: &str = "home/root/.local/bin/weft-tablet";
const GOOD: &str = "#!/bin/sh\n# weft-tablet [--host SSH_ALIAS]\ntest \"$1\" = device-check && echo 'Tablet model verified.'\n";

fn command(root: &Path, args: &[&str], success: bool) -> Output {
    let run = Command::new(env!("CARGO_BIN_EXE_weft-tablet"))
        .args(args)
        .env("PATH", format!("{}:/usr/bin:/bin", root.display()))
        .env("WEFT_TABLET_HOST", "test-wifi")
        .env("TABLET", root)
        .current_dir(root)
        .output()
        .unwrap();
    assert_eq!(run.status.success(), success, "{args:?}: {run:?}");
    assert_eq!(
        fs::read(root.join("home/root/weft/journal.v3")).unwrap(),
        b"pending"
    );
    run
}

#[test]
fn explicit_install_update_and_removal() {
    let tablet = fixture();
    let root = tablet.path();
    let helper = root.join(HELPER);
    let status = command(root, &["status"], true);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&status.stdout).unwrap()["reachable"],
        true
    );
    assert!(!helper.exists());
    fs::write(root.join("arm"), GOOD).unwrap();
    command(root, &["--host", "usb", "install", "arm"], false);
    assert!(!helper.exists());
    command(root, &["install", "arm"], true);
    assert_eq!(
        fs::metadata(&helper).unwrap().permissions().mode() & 0o777,
        0o700
    );
    for invalid in [
        "not a helper",
        "#!/bin/sh\n# weft-tablet [--host SSH_ALIAS]\nexit 1\n",
        "#!/bin/sh\n# weft-tablet [--host SSH_ALIAS]\necho wrong\n",
    ] {
        fs::write(root.join("arm"), invalid).unwrap();
        command(root, &["install", "arm"], false);
        assert_eq!(fs::read_to_string(&helper).unwrap(), GOOD);
        assert_eq!(fs::read_dir(helper.parent().unwrap()).unwrap().count(), 1);
    }
    let upgrade = format!("{GOOD}# upgrade\n");
    fs::write(root.join("arm"), &upgrade).unwrap();
    command(root, &["install", "arm"], true);
    assert_eq!(fs::read_to_string(&helper).unwrap(), upgrade);
    command(root, &["uninstall", "extra"], false);
    assert!(helper.exists());
    command(root, &["uninstall"], true);
    assert!(!helper.exists());
    command(root, &["uninstall"], true);
}

#[test]
fn unknown_files_links_and_private_services_are_preserved() {
    let tablet = fixture();
    let root = tablet.path();
    let helper = root.join(HELPER);
    fs::create_dir_all(helper.parent().unwrap()).unwrap();
    fs::write(root.join("arm"), GOOD).unwrap();
    fs::write(&helper, "unrelated").unwrap();
    command(root, &["install", "arm"], false);
    command(root, &["uninstall"], false);
    assert_eq!(fs::read_to_string(&helper).unwrap(), "unrelated");
    fs::write(&helper, "weft-tablet [--host SSH_ALIAS] help text").unwrap();
    command(root, &["install", "arm"], false);
    command(root, &["uninstall"], false);
    fs::remove_file(&helper).unwrap();
    symlink(root.join("arm"), &helper).unwrap();
    command(root, &["install", "arm"], false);
    command(root, &["uninstall"], false);
    assert!(helper.is_symlink());
    fs::remove_file(&helper).unwrap();
    command(root, &["install", "arm"], true);
    let unit = root.join("usr/lib/systemd/system/weft-tablet-private-tunnel.service");
    fs::create_dir_all(unit.parent().unwrap()).unwrap();
    fs::write(&unit, "private").unwrap();
    command(root, &["uninstall"], false);
    assert_eq!(fs::read_to_string(&unit).unwrap(), "private");
    assert_eq!(fs::read_to_string(&helper).unwrap(), GOOD);
}

#[test]
fn only_an_explicit_hold_acquires_a_bounded_lease() {
    let tablet = fixture();
    let root = tablet.path();
    let leases = root.join("leases");
    let id = "weft-tablet-123456789012345678901234";
    command(root, &["wake", "--ssh-only"], true);
    for duration in ["0s", "999ms", "25h"] {
        command(root, &["keep-awake", duration], false);
    }
    command(root, &["allow-suspend", "unrelated"], false);
    assert!(!leases.exists());
    command(root, &["keep-awake", "90s"], true);
    command(root, &["allow-suspend", id], true);
    assert_eq!(
        fs::read_to_string(leases).unwrap(),
        format!("hold-awake 90000000000ns\nrelease-kernel-awake {id}\n")
    );
}
