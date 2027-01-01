//! The tablet companion records encrypted history, watches native files and
//! answers the editor on D-Bus. Only the local health check uses HTTP here.

mod ab_survival;
mod dbus;
mod encrypted;
mod native_capture;
#[cfg(target_os = "linux")]
mod paired;
mod server;
#[cfg(target_os = "linux")]
mod stock_worker;
mod store;
mod timing;
mod watch;

use futures_util::TryStreamExt;
use std::path::{Path, PathBuf};
use tokio::sync::broadcast;

const CLOUD_CONFIG: &str = "/home/root/weft/cloud.json";

fn arg(name: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1).cloned())
}

fn flag(name: &str) -> bool {
    std::env::args().any(|a| a == name)
}

fn stock_writer_excluded(show: &str) -> bool {
    let field = |key: &str| {
        let mut values = show.lines().filter_map(|line| {
            let (name, value) = line.split_once('=')?;
            (name == key).then_some(value)
        });
        values.next().filter(|_| values.next().is_none())
    };
    matches!(field("UnitFileState"), Some("masked" | "masked-runtime"))
        && field("ActiveState") == Some("inactive")
        && field("MainPID") == Some("0")
        && field("ControlPID") == Some("0")
}

fn stock_service_excluded() -> bool {
    std::process::Command::new("/usr/bin/systemctl")
        .args([
            "show",
            "--property=UnitFileState,ActiveState,MainPID,ControlPID",
            "rm-sync.service",
        ])
        .output()
        .is_ok_and(|result| {
            result.status.success()
                && std::str::from_utf8(&result.stdout).is_ok_and(stock_writer_excluded)
        })
}

// Setup holds this lock until the service, bus owner and editor pass
// their checks. A failed installation must not start exchanging notes.
fn setup_pending(path: &Path) -> bool {
    if path.with_extension("busy").try_exists().unwrap_or(true) {
        return true;
    }
    match std::fs::File::open(path.with_extension("lock")) {
        Ok(lock) => lock.try_lock_shared().is_err(),
        Err(error) => error.kind() != std::io::ErrorKind::NotFound,
    }
}

#[tokio::main]
async fn main() {
    if let Some(result) = timing::history::command(
        &std::env::args_os().skip(1).collect::<Vec<_>>(),
        Path::new(CLOUD_CONFIG),
    ) {
        if result.is_err() {
            eprintln!("Cannot access local timings. Use --timing-history or --clear-timing-history [--cloud-config ABSOLUTE_PATH] alone.");
            std::process::exit(2);
        }
        return;
    }
    // A failed worker must not leave a healthy-looking daemon.
    let default_panic = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        default_panic(info);
        eprintln!("rmsyncd: panic in a task; exiting for systemd relaunch");
        std::process::exit(101);
    }));
    // Paired and Weft-only binaries share one journal. The profile format
    // alone cannot tell setup whether switching back will still work.
    if std::env::args_os().len() == 2 && flag("--check-journal-format") {
        println!("weft-journal=v3");
        return;
    }
    if std::env::args_os().any(|arg| {
        let flag = arg.as_encoded_bytes();
        flag == b"--check-encrypted-profile" || flag.starts_with(b"--check-encrypted-profile=")
    }) {
        if encrypted::preflight(&std::env::args_os().skip(1).collect::<Vec<_>>()).is_err() {
            eprintln!("Invalid encrypted profile or a different tablet pairing");
            std::process::exit(78);
        }
        println!("weft-encrypted-profile=v1");
        return;
    }
    if std::env::args().any(|arg| arg.split('=').next() == Some("--publish-native-branch")) {
        eprintln!("Staged page uploads have been retired. Keep both local files.");
        std::process::exit(2);
    }
    let xochitl_dir = PathBuf::from(
        arg("--xochitl-dir").unwrap_or_else(|| native_capture::LIVE_ROOT.to_string()),
    );
    let live_root = Path::new(native_capture::LIVE_ROOT);
    // An in-place update must be possible offline. The enrollment check
    // below can bootstrap and write history, so it is never a fallback.
    if std::env::args_os().any(|arg| {
        let flag = arg.as_encoded_bytes();
        flag == b"--check-installed-pairing" || flag.starts_with(b"--check-installed-pairing=")
    }) {
        #[cfg(target_os = "linux")]
        {
            let args: Vec<_> = std::env::args_os().skip(1).collect();
            if let [check, profile, cloud, config] = args.as_slice() {
                if check == "--check-installed-pairing"
                    && cloud == "--cloud-config"
                    && stock_service_excluded()
                    && paired::check_installed(Path::new(profile), Path::new(config), live_root)
                        .is_ok()
                {
                    println!("weft-installed-pairing=v2");
                    return;
                }
            }
        }
        eprintln!("Could not verify the installed paired companion locally.");
        std::process::exit(78);
    }
    #[cfg(target_os = "linux")]
    if flag("--check-paired-profile") {
        let check = async {
            let profile = arg("--check-paired-profile").ok_or("missing paired profile")?;
            let config = arg("--cloud-config").ok_or("missing editor pairing")?;
            if flag("--no-dbus")
                || flag("--stock-sync-binary")
                || xochitl_dir != live_root
                || dbus::Profile::detect(Path::new("/usr/bin/rm-sync"))? != dbus::Profile::Current
            {
                return Err(
                    "paired sync requires the live tablet and current firmware interface".into(),
                );
            }
            let activation = if flag("--require-paired-seed") {
                paired::Activation::Install
            } else {
                paired::Activation::Check
            };
            paired::Peer::open(
                Path::new(&profile),
                Path::new(&config),
                live_root,
                activation,
            )
            .await?;
            Ok::<_, Box<dyn std::error::Error + Send + Sync>>(())
        }
        .await;
        match check {
            Ok(()) => println!("weft-paired-profile=v2"),
            Err(error) => {
                eprintln!("paired sync preflight: {error}");
                std::process::exit(78);
            }
        }
        return;
    }
    if flag("--paired-account-sha256")
        && (!cfg!(target_os = "linux")
            || !flag("--prepare-paired-migration")
            || !flag("--stock-working")
            || xochitl_dir != live_root
            || !arg("--paired-account-sha256")
                .as_deref()
                .is_some_and(native_capture::is_digest))
    {
        eprintln!("The account digest requires a paired migration on the tablet.");
        std::process::exit(2);
    }
    if flag("--prepare-paired-migration") {
        if flag("--paired-profile")
            || flag("--stage-native-capture")
            || flag("--watch-native-captures")
            || flag("--receive-native-capture")
        {
            eprintln!("Paired migration preparation is a separate command");
            std::process::exit(2);
        }
        let (Some(output), Some(editor), Some(stock), Some(id)) = (
            arg("--prepare-paired-migration"),
            arg("--editor-snapshot"),
            arg("--stock-snapshot"),
            arg("--migration-id"),
        ) else {
            eprintln!("Usage: rmsyncd --prepare-paired-migration DIRECTORY --editor-snapshot DIRECTORY --stock-snapshot DIRECTORY --migration-id UUID [--stock-working DIRECTORY]");
            std::process::exit(2);
        };
        let stock_working = arg("--stock-working");
        if flag("--stock-working") && stock_working.is_none() {
            eprintln!("--stock-working requires a directory");
            std::process::exit(2);
        }
        match native_capture::migration::prepare(
            Path::new(&output),
            Path::new(&editor),
            Path::new(&stock),
            &xochitl_dir,
            &id,
        )
        .and_then(|mut receipt| {
            if let Some(working) = stock_working {
                receipt.stage_stock(
                    Path::new(&working),
                    Path::new(&editor),
                    Path::new(&stock),
                    &xochitl_dir,
                )?;
            }
            #[cfg(target_os = "linux")]
            if let Some(account) = arg("--paired-account-sha256") {
                return Ok(serde_json::json!(paired::Profile::prepare(
                    receipt, account
                )?));
            }
            Ok(serde_json::json!(receipt))
        }) {
            Ok(receipt) => println!("{receipt}"),
            Err(error) => {
                eprintln!("paired migration: {error}");
                std::process::exit(1);
            }
        }
        return;
    }
    if flag("--stage-native-capture") {
        if flag("--watch-native-captures") || flag("--receive-native-capture") {
            eprintln!("Native capture staging and recovery are separate commands");
            std::process::exit(2);
        }
        let (Some(inbox), Some(local), Some(incoming), Some(capture), Some(doc), Some(page)) = (
            arg("--stage-native-capture"),
            arg("--capture-local"),
            arg("--capture-incoming"),
            arg("--capture-id"),
            arg("--capture-doc"),
            arg("--capture-page"),
        ) else {
            eprintln!("Usage: rmsyncd --stage-native-capture INBOX --capture-local LOCAL_ROOT --capture-incoming INCOMING_ROOT --capture-id UUID --capture-doc UUID --capture-page UUID [--capture-absent-side local|incoming] [--xochitl-dir DIRECTORY]");
            std::process::exit(2);
        };
        let absent = match arg("--capture-absent-side").as_deref() {
            Some("local") => Some(native_capture::AbsentSide::Local),
            Some("incoming") => Some(native_capture::AbsentSide::Incoming),
            None if !flag("--capture-absent-side") => None,
            _ => {
                eprintln!("--capture-absent-side must be local or incoming");
                std::process::exit(2);
            }
        };
        match native_capture::stage(
            Path::new(&inbox),
            (Path::new(&local), Path::new(&incoming)),
            &xochitl_dir,
            &capture,
            &doc,
            &page,
            absent,
        ) {
            Ok(receipt) => println!(
                "{}",
                serde_json::json!({
                    "status": receipt.status,
                    "directory": receipt.directory.display().to_string(),
                    "manifestSha256": receipt.manifest_sha256,
                })
            ),
            Err(error) => {
                eprintln!("native capture: could not stage the page versions: {error}");
                std::process::exit(1);
            }
        }
        return;
    }
    if flag("--watch-native-captures") {
        if flag("--receive-native-capture") {
            eprintln!("Native capture watch and one-shot recovery are separate commands");
            std::process::exit(2);
        }
        let (Some(inbox), Some(spool)) = (arg("--watch-native-captures"), arg("--capture-spool"))
        else {
            eprintln!("Usage: rmsyncd --watch-native-captures INBOX --capture-spool DIRECTORY [--xochitl-dir DIRECTORY]");
            std::process::exit(2);
        };
        if let Err(error) =
            native_capture::watch_inbox(Path::new(&inbox), Path::new(&spool), &xochitl_dir)
        {
            eprintln!("native capture inbox: could not run inbox watcher: {error}");
            std::process::exit(1);
        }
        return;
    }
    if flag("--receive-native-capture") {
        let (Some(manifest), Some(spool)) =
            (arg("--receive-native-capture"), arg("--capture-spool"))
        else {
            eprintln!("Usage: rmsyncd --receive-native-capture MANIFEST --capture-spool DIRECTORY --xochitl-dir DIRECTORY");
            std::process::exit(2);
        };
        match native_capture::receive(Path::new(&manifest), Path::new(&spool), &xochitl_dir) {
            Ok(directory) => println!(
                "{}",
                serde_json::json!({
                    "status": "held",
                    "reason": "unverified-producer-base",
                    "directory": directory.display().to_string(),
                })
            ),
            Err(error) => {
                eprintln!("native capture: could not retain the page versions: {error}");
                std::process::exit(1);
            }
        }
        return;
    }
    let port: u16 = arg("--port").and_then(|p| p.parse().ok()).unwrap_or(9000);
    let no_dbus = flag("--no-dbus");

    let stock_override = arg("--stock-sync-binary");
    let stock_path = Path::new(stock_override.as_deref().unwrap_or("/usr/bin/rm-sync"));
    if flag("--check-dbus-profile") {
        match dbus::Profile::detect(stock_path) {
            Ok(profile) => println!("{}", profile.preflight_receipt()),
            Err(error) => {
                eprintln!("FIRMWARE MISMATCH: {error}");
                std::process::exit(78);
            }
        }
        return;
    }

    // A second apparent store could reference the live library through
    // descendants. Keep the headless development entry point off tablets.
    let on_tablet = xochitl_dir == live_root
        || !std::fs::symlink_metadata(live_root)
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound);
    if no_dbus && on_tablet {
        eprintln!("rmsyncd: --no-dbus is unavailable on a tablet with a live library");
        std::process::exit(78);
    }

    let firmware = std::fs::read_to_string("/etc/version")
        .unwrap_or_default()
        .trim()
        .to_string();
    let model = std::fs::read_to_string("/sys/devices/soc0/machine")
        .unwrap_or_default()
        .trim()
        .to_string();

    let cloud_config_path =
        PathBuf::from(arg("--cloud-config").unwrap_or_else(|| CLOUD_CONFIG.to_string()));
    let enrollment = async {
        #[cfg(not(target_os = "linux"))]
        if flag("--paired-profile") {
            return Err("paired sync requires a tablet".into());
        }
        #[cfg(target_os = "linux")]
        if flag("--paired-profile") {
            let path = arg("--paired-profile")
                .filter(|_| !no_dbus && stock_override.is_none() && xochitl_dir == live_root)
                .ok_or("paired sync: a profile requires the live tablet service")?;
            let books = paired::Peer::open(
                Path::new(&path),
                &cloud_config_path,
                live_root,
                paired::Activation::Start,
            )
            .await?;
            return Ok(Some(books));
        }
        let (file, bytes) = match encrypted::read_config(&cloud_config_path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && !on_tablet => return Ok(None),
            other => other?,
        };
        let profile = encrypted::config_object(&bytes)?;
        let books = encrypted::open(&cloud_config_path, &xochitl_dir, &file, profile)?;
        Ok::<_, Box<dyn std::error::Error + Send + Sync>>(Some(books))
    }
    .await
    .unwrap_or_else(|error| {
        eprintln!("rmsyncd: {error}");
        std::process::exit(78);
    });
    let dbus = if no_dbus {
        None
    } else {
        let profile = match dbus::Profile::detect(stock_path) {
            Ok(profile) => profile,
            Err(error) => {
                eprintln!("FIRMWARE MISMATCH: {error}");
                std::process::exit(78);
            }
        };
        if on_tablet && !stock_service_excluded() {
            eprintln!("rmsyncd: tablet sync held because rm-sync.service is not confirmed masked and inactive");
            std::process::exit(78);
        }
        #[cfg(target_os = "linux")]
        let service = if let Some(encrypted::EnrollmentSet {
            peer: Some(peer), ..
        }) = &enrollment
        {
            if profile != dbus::Profile::Current {
                eprintln!("paired sync: unsupported editor protocol");
                std::process::exit(78);
            }
            dbus::start_paired(peer.clone()).await
        } else {
            dbus::start(profile).await
        };
        #[cfg(not(target_os = "linux"))]
        let service = dbus::start(profile).await;
        match service {
            Ok(conn) => Some(conn),
            Err(error) => {
                eprintln!("rmsyncd: cannot claim the editor D-Bus service: {error}");
                std::process::exit(1);
            }
        }
    };

    if let Some(bus) = &dbus {
        let mut messages = zbus::MessageStream::from(bus.connection());
        tokio::spawn(async move {
            loop {
                match messages.try_next().await {
                    Ok(Some(_)) => continue,
                    Ok(None) => eprintln!("dbus: connection closed; exiting for systemd relaunch"),
                    Err(error) => {
                        eprintln!("dbus: connection lost ({error}); exiting for systemd relaunch")
                    }
                }
                std::process::exit(1);
            }
        });
    }

    let (events, _) = broadcast::channel(256);
    let state = server::AppState {
        store: store::Store::new(xochitl_dir),
        dbus,
        events,
        firmware,
        model,
    };

    if flag("--sync-timings") {
        timing::enable();
    }
    let watcher = match watch::start(&state) {
        Ok(w) => Some(w),
        Err(e) => {
            eprintln!("watch: failed to start ({e}); change events disabled");
            None
        }
    };

    let offline = enrollment
        .as_ref()
        .and_then(encrypted::EnrollmentSet::offline_history);
    if let Some(books) = enrollment {
        if !flag("--no-timing-history") {
            timing::history::start(&cloud_config_path, &state.store.xochitl_dir);
        }
        let tablet = state.clone();
        let watching = watcher.is_some();
        tokio::spawn(async move {
            while on_tablet && setup_pending(Path::new("/run/weft-setup-activation")) {
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            }
            encrypted::spawn(books, &tablet, watching);
        });
    }

    // A/B firmware-update survival (opt-in, off until device-verified on a real
    // OTA). Injects weft's unit into a staged OTA's inactive slot before the
    // reboot switch, with fsck-abort safety. See ab_survival.rs.
    if flag("--ota-survival") {
        let install_dir = cloud_config_path
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| PathBuf::from("/home/root/weft"));
        ab_survival::spawn(install_dir);
    }

    // Loopback only: health endpoint for `weft doctor`.
    let app = server::health_router(state, offline);
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    // The health endpoint must never kill the daemon: a bind failure (stale
    // instance holding the port) or serve error previously panicked the whole
    // process, taking the sync + watch tasks down with it. Log and keep running;
    // sync is the daemon's real job.
    match tokio::net::TcpListener::bind(addr).await {
        Ok(listener) => {
            let bound = listener.local_addr().unwrap_or(addr);
            eprintln!("rmsyncd health on http://{bound} (sync agent; no app/API server)");
            if let Err(e) = axum::serve(listener, app).await {
                eprintln!("rmsyncd: health server exited ({e}); sync continues");
            }
        }
        Err(e) => {
            eprintln!("rmsyncd: health bind {addr} failed ({e}); doctor probe off, sync continues")
        }
    }
    // Park so the process (and its background sync/watch tasks) stays alive if
    // the health server never bound or later exited.
    std::future::pending::<()>().await;
}

#[cfg(test)]
mod incompatible_unit_tests {
    use super::stock_writer_excluded;

    #[test]
    fn encrypted_sync_waits_for_setup_to_finish() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("setup");
        assert!(!super::setup_pending(&path));
        let lock = std::fs::File::create(path.with_extension("lock")).unwrap();
        lock.lock().unwrap();
        assert!(super::setup_pending(&path));
        // Another parallel test can still be between fork and exec.
        lock.unlock().unwrap();
        assert!(!super::setup_pending(&path));
        std::fs::create_dir(path.with_extension("busy")).unwrap();
        assert!(super::setup_pending(&path));
    }

    #[test]
    fn stock_service_must_be_masked_and_idle() {
        let safe = "MainPID=0\nControlPID=0\nActiveState=inactive\nUnitFileState=masked\n";
        assert!(stock_writer_excluded(safe));
        assert!(stock_writer_excluded(
            &safe.replace("masked", "masked-runtime")
        ));
        for unsafe_state in [
            safe.replace("masked", "disabled"),
            safe.replace("inactive", "deactivating"),
            safe.replace("MainPID=0", "MainPID=500"),
            safe.replace("ControlPID=0", "ControlPID=500"),
            safe.replace("ControlPID=0\n", ""),
            format!("{safe}MainPID=500\n"),
        ] {
            assert!(!stock_writer_excluded(&unsafe_state));
        }
    }
}
