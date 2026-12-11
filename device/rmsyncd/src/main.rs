//! rmsyncd — the Weft tablet daemon. A pure sync agent (D-Bus rm-sync shim,
//! file watching, mirroring to the hosted store in cloud.rs); not an app/API
//! server. The only HTTP surface is a loopback health endpoint for `weft doctor`.

mod ab_survival;
mod cloud;
mod dbus;
mod native_capture;
mod recovery;
mod server;
#[cfg(all(feature = "paired-broker", target_os = "linux"))]
mod stock_broker;
mod stock_events;
mod stock_observer;
mod stock_intake;
mod store;
#[cfg(any(test, feature = "legacy-relay-updates"))]
mod update;
mod watch;

use futures_util::TryStreamExt;
use std::path::{Path, PathBuf};
use tokio::sync::broadcast;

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

/// Older installed service units may still lack the boot condition.
fn restore_stock_for_old_unit() {
    if std::env::var_os("INVOCATION_ID").is_none()
        || !std::env::current_exe().is_ok_and(|path| path == Path::new("/home/root/weft/rmsyncd"))
    {
        return;
    }
    let own_pid = std::process::id().to_string();
    let owner = std::process::Command::new("/usr/bin/systemctl")
        .args(["show", "--property=MainPID", "--value", "weft.service"])
        .output();
    if !owner.is_ok_and(|result| {
        result.status.success() && String::from_utf8_lossy(&result.stdout).trim() == own_pid
    }) {
        return;
    }
    restore_stock_and_stop_weft(|args| {
        std::process::Command::new("/usr/bin/systemctl")
            .args(args)
            .status()
            .is_ok_and(|status| status.success())
    });
}

fn restore_stock_and_stop_weft(mut systemctl: impl FnMut(&[&str]) -> bool) {
    if !systemctl(&["is-active", "--quiet", "rm-sync.service"]) {
        for args in [
            &["unmask", "rm-sync.service"][..],
            &["unmask", "--runtime", "rm-sync.service"],
            &["start", "--no-block", "rm-sync.service"],
        ] {
            if !systemctl(args) {
                eprintln!("dbus: stock service recovery failed at {}", args.join(" "));
            }
        }
    }
    // Queue this last. systemd can terminate this process as soon as it accepts
    // the stop. An explicit stop also suppresses the old unit's Restart=always.
    if !systemctl(&["stop", "--no-block", "weft.service"]) {
        eprintln!("dbus: could not stop the incompatible Weft service");
    }
}

#[cfg(test)]
mod incompatible_unit_tests {
    use super::{restore_stock_and_stop_weft, stock_writer_excluded};

    #[test]
    fn stock_service_must_be_masked_and_idle() {
        let safe = "MainPID=0\nControlPID=0\nActiveState=inactive\nUnitFileState=masked\n";
        assert!(stock_writer_excluded(safe));
        assert!(stock_writer_excluded(&safe.replace("masked", "masked-runtime")));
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

    #[test]
    fn fallback_leaves_stock_running_and_stops_the_old_restart_loop() {
        for stock_active in [true, false] {
            let mut calls = Vec::new();
            restore_stock_and_stop_weft(|args| {
                calls.push(args.join(" "));
                args[0] != "is-active" || stock_active
            });
            let mut expected = vec!["is-active --quiet rm-sync.service"];
            if !stock_active {
                expected.extend([
                    "unmask rm-sync.service",
                    "unmask --runtime rm-sync.service",
                    "start --no-block rm-sync.service",
                ]);
            }
            expected.push("stop --no-block weft.service");
            assert_eq!(calls, expected);
        }
    }
}

#[tokio::main]
async fn main() {
    // A panicked tokio task must never leave a half-alive daemon (e.g. WS
    // keepalive alive while the sync loop is dead = silently stops syncing).
    // Fail fast: log, exit, systemd relaunches, startup reconcile self-heals.
    let default_panic = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        default_panic(info);
        eprintln!("rmsyncd: panic in a task; exiting for systemd relaunch");
        std::process::exit(101);
    }));
    if flag("--paired-profile") || flag("--check-paired-profile") {
        #[cfg(all(feature = "paired-broker", target_os = "linux"))]
        {
            let args = std::env::args_os().skip(1).collect::<Vec<_>>();
            if let [mode, path] = args.as_slice() {
                if mode == "--paired-profile" || mode == "--check-paired-profile" {
                    match stock_broker::service::Profile::read(Path::new(path)) {
                        Ok(profile) if mode == "--paired-profile" => {
                            if let Err(error) = profile.start().await {
                                eprintln!("paired sync: {error}");
                                if error.downcast_ref::<std::io::Error>().is_some_and(|error| {
                                    error.kind() == std::io::ErrorKind::PermissionDenied
                                }) {
                                    std::process::exit(78);
                                }
                                std::process::exit(1);
                            }
                            return;
                        }
                        Ok(profile) => {
                            if let Err(error) = profile.check_installation() {
                                eprintln!("paired profile: {error}");
                                std::process::exit(78);
                            }
                            println!("weft-paired-profile=v1");
                            return;
                        }
                        Err(error) => {
                            eprintln!("paired profile: {error}");
                            std::process::exit(78);
                        }
                    }
                }
            }
        }
        eprintln!("paired service requires the opt-in build and a single profile path");
        std::process::exit(78);
    }
    let xochitl_dir = PathBuf::from(
        arg("--xochitl-dir").unwrap_or_else(|| native_capture::LIVE_ROOT.to_string()),
    );
    if flag("--reconcile-paired-migration") {
        let (Some(output), Some(base), Some(base_sha), Some(observed), Some(observed_sha), Some(id)) = (
            arg("--reconcile-paired-migration"), arg("--base-migration"), arg("--base-sha256"),
            arg("--observed-migration"), arg("--observed-sha256"), arg("--reconciliation-id"),
        ) else {
            eprintln!("Usage: rmsyncd --reconcile-paired-migration DIRECTORY --base-migration DIRECTORY --base-sha256 SHA256 --observed-migration DIRECTORY --observed-sha256 SHA256 --reconciliation-id UUID");
            std::process::exit(2);
        };
        match native_capture::migration::reconcile(
            Path::new(&output), (Path::new(&base), &base_sha), (Path::new(&observed), &observed_sha), &xochitl_dir, &id,
        ) {
            Ok((path, journal)) => println!("{}", serde_json::json!({"directory":path,"reconciliation":journal})),
            Err(error) => {
                eprintln!("paired reconciliation: {error}");
                std::process::exit(1);
            }
        }
        return;
    }
    if flag("--prepare-paired-migration") {
        let (Some(output), Some(editor), Some(stock), Some(id)) = (
            arg("--prepare-paired-migration"), arg("--editor-snapshot"),
            arg("--stock-snapshot"), arg("--migration-id"),
        ) else {
            eprintln!("Usage: rmsyncd --prepare-paired-migration DIRECTORY --editor-snapshot DIRECTORY --stock-snapshot DIRECTORY --migration-id UUID");
            std::process::exit(2);
        };
        match native_capture::migration::prepare(
            Path::new(&output), Path::new(&editor), Path::new(&stock), &xochitl_dir, &id,
        ) {
            Ok(receipt) => println!("{}", serde_json::json!(receipt)),
            Err(error) => {
                eprintln!("paired migration: {error}");
                std::process::exit(1);
            }
        }
        return;
    }
    if flag("--stock-account-fingerprint") {
        #[cfg(all(feature = "paired-broker", target_os = "linux"))]
        {
            use std::io::Read;
            let mut bytes = Vec::new();
            if std::io::stdin().take(65_537).read_to_end(&mut bytes).is_ok() {
                let end = bytes.iter().rposition(|byte| !byte.is_ascii_whitespace()).map_or(0, |index| index + 1);
                if let Some(fingerprint) = stock_broker::cloud_link::account_fingerprint(&bytes[..end]) {
                    println!("{fingerprint}");
                    return;
                }
            }
        }
        eprintln!("stock account fingerprint requires a supported broker build and token on stdin");
        std::process::exit(78);
    }

    if flag("--stage-native-capture") {
        if flag("--watch-native-captures")
            || flag("--receive-native-capture")
            || flag("--publish-native-branch")
        {
            eprintln!("Native capture staging, recovery and publication are separate commands");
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
            Path::new(&inbox), Path::new(&local), Path::new(&incoming), &xochitl_dir, &capture, &doc, &page, absent,
        ) {
            Ok(receipt) => println!("{}", serde_json::json!({
                "status": receipt.status,
                "directory": receipt.directory.display().to_string(),
                "manifestSha256": receipt.manifest_sha256,
            })),
            Err(error) => {
                eprintln!("native capture: could not stage the page versions: {error}");
                std::process::exit(1);
            }
        }
        return;
    }
    if flag("--watch-native-captures") {
        if flag("--receive-native-capture") || flag("--publish-native-branch") {
            eprintln!("Native capture watch, one-shot recovery and branch publication are separate commands");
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
        let (Some(manifest), Some(spool)) = (arg("--receive-native-capture"), arg("--capture-spool")) else {
            eprintln!("Usage: rmsyncd --receive-native-capture MANIFEST --capture-spool DIRECTORY --xochitl-dir DIRECTORY");
            std::process::exit(2);
        };
        if flag("--publish-native-branch") {
            eprintln!("Native capture recovery and branch publication are separate commands");
            std::process::exit(2);
        }
        match native_capture::receive(Path::new(&manifest), Path::new(&spool), &xochitl_dir) {
            Ok(directory) => println!("{}", serde_json::json!({
                "status": "held",
                "reason": "unverified-producer-base",
                "directory": directory.display().to_string(),
            })),
            Err(error) => {
                eprintln!("native capture: could not retain the page versions: {error}");
                std::process::exit(1);
            }
        }
        return;
    }
    if flag("--publish-native-branch") {
        let (Some(manifest), Some(config)) =
            (arg("--publish-native-branch"), arg("--cloud-config"))
        else {
            eprintln!("Usage: rmsyncd --publish-native-branch MANIFEST --cloud-config CONFIG");
            std::process::exit(2);
        };
        let manifest = std::path::Path::new(&manifest);
        match cloud::publish_native_branch(manifest, &config.into(), &xochitl_dir).await {
            Ok(receipt) => println!("{receipt}"),
            Err(error) => {
                eprintln!("cloud: native branch was not confirmed: {error}");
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
    let live_root = Path::new(native_capture::LIVE_ROOT);
    let on_tablet = xochitl_dir == live_root
        || !std::fs::symlink_metadata(live_root)
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound);
    if no_dbus && on_tablet {
        eprintln!("rmsyncd: --no-dbus is unavailable on a tablet with a live library");
        std::process::exit(78);
    }

    if flag("--apply-editor-startup") {
        #[cfg(all(feature = "paired-broker", target_os = "linux"))]
        if xochitl_dir == live_root && stock_override.is_none() {
            let config = PathBuf::from(arg("--cloud-config")
                .unwrap_or_else(|| "/home/root/weft/cloud.json".into()));
            if let Err(error) = stock_broker::editor_startup::apply(live_root, &config).await {
                eprintln!("paired editor startup deferred: {error}");
            }
            return;
        }
        eprintln!("editor page delivery requires the paired tablet build");
        std::process::exit(78);
    }

    if flag("--check-stock-library") {
        #[cfg(all(feature = "paired-broker", target_os = "linux"))]
        if xochitl_dir == live_root && stock_override.is_none() && stock_service_excluded() {
            if let Some(path) = arg("--check-stock-library").filter(|path| Path::new(path).is_absolute()) {
                match stock_broker::verify_library(stock_path, Path::new(&path), live_root).await {
                    Ok(()) => println!("Stock opened its isolated library"),
                    Err(error) => {
                        eprintln!("rmsyncd: stock library check failed: {error}");
                        std::process::exit(1);
                    }
                }
                return;
            }
        }
        eprintln!("rmsyncd: --check-stock-library requires an absolute working-copy path and inactive stock sync");
        std::process::exit(78);
    }

    if flag("--paired-stock-creations") && !flag("--paired-editor-creations") {
        eprintln!("rmsyncd: --paired-stock-creations requires paired editor creations");
        std::process::exit(78);
    }
    if flag("--paired-editor-creations") && !flag("--apply-stock-migration") {
        eprintln!("rmsyncd: --paired-editor-creations requires a verified stock migration");
        std::process::exit(78);
    }
    if flag("--archive-stock-recovery") && !flag("--apply-stock-migration") {
        eprintln!("rmsyncd: --archive-stock-recovery requires a verified stock migration");
        std::process::exit(78);
    }
    if flag("--apply-stock-migration")
        && !(flag("--stock-broker") && flag("--isolated-stock-library"))
    {
        eprintln!("rmsyncd: --apply-stock-migration requires an isolated stock broker");
        std::process::exit(78);
    }
    if flag("--isolated-stock-library") && !flag("--stock-broker") {
        eprintln!("rmsyncd: --isolated-stock-library requires --stock-broker");
        std::process::exit(78);
    }

    let stock_cloud = arg("--stock-cloud-approval").map(PathBuf::from);
    if flag("--stock-cloud-approval")
        && !(stock_cloud.as_deref().is_some_and(Path::is_absolute)
            && flag("--apply-stock-migration") && flag("--publish-stock-ink"))
    {
        eprintln!("rmsyncd: --stock-cloud-approval requires an absolute approval path and verified stock ink sync");
        std::process::exit(78);
    }

    if flag("--publish-stock-ink")
        && !(flag("--apply-stock-migration") && flag("--paired-page-publication"))
    {
        eprintln!("rmsyncd: --publish-stock-ink requires a verified stock migration and paired page publication");
        std::process::exit(78);
    }

    if flag("--paired-live-editor")
        && !(flag("--apply-stock-migration") && flag("--paired-page-publication")
            && !flag("--stage-editor-pages"))
    {
        eprintln!("rmsyncd: --paired-live-editor requires isolated page publication without startup editor return");
        std::process::exit(78);
    }

    if flag("--stage-editor-pages")
        && !(flag("--stock-broker") && flag("--apply-stock-migration"))
    {
        eprintln!("rmsyncd: --stage-editor-pages requires an isolated stock migration");
        std::process::exit(78);
    }

    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    let _editor_writer = on_tablet.then(|| {
        stock_broker::editor_startup::writer_lease().unwrap_or_else(|error| {
            eprintln!("rmsyncd: editor writer lease unavailable: {error}");
            std::process::exit(1);
        })
    });

    if flag("--stock-broker") {
        #[cfg(all(feature = "paired-broker", target_os = "linux"))]
        {
            if !no_dbus && !flag("--stock-owner") && stock_override.is_none()
                && xochitl_dir == live_root && stock_service_excluded()
            {
                let config = PathBuf::from(arg("--cloud-config")
                    .unwrap_or_else(|| "/home/root/weft/cloud.json".into()));
                if flag("--editor-peer") {
                    eprintln!("stock broker detects the editor peer automatically");
                    std::process::exit(78);
                }
                let isolated = arg("--isolated-stock-library").map(PathBuf::from);
                if flag("--isolated-stock-library") && !isolated.as_deref().is_some_and(Path::is_absolute) {
                    eprintln!("rmsyncd: --isolated-stock-library requires an absolute working-copy path");
                    std::process::exit(78);
                }
                let migration = flag("--apply-stock-migration").then(|| {
                    let (Some(base), Some(base_sha256), Some(observed), Some(observed_sha256)) = (
                        arg("--base-migration"), arg("--base-sha256"),
                        arg("--observed-migration"), arg("--observed-sha256"),
                    ) else {
                        eprintln!("rmsyncd: --apply-stock-migration requires both migration paths and SHA-256 digests");
                        std::process::exit(78);
                    };
                    native_capture::migration::StockMigration {
                        base: base.into(), base_sha256,
                        observed: observed.into(), observed_sha256,
                    }
                });
                let options = stock_broker::BrokerOptions {
                    publish_pages: flag("--paired-page-publication"),
                    working_copy: isolated.as_deref(),
                    migration,
                    recover_to_relay: flag("--archive-stock-recovery"),
                    create_in_editor: flag("--paired-editor-creations"),
                    create_in_stock: flag("--paired-stock-creations"),
                    stage_editor_pages: flag("--stage-editor-pages"),
                    publish_live_editor: flag("--paired-live-editor"),
                    publish_stock_ink: flag("--publish-stock-ink"),
                    cloud_approval: stock_cloud.as_deref(),
                    ready: None,
                };
                if let Err(error) = stock_broker::observe(stock_path, live_root, &config, options).await {
                    eprintln!("stock broker stopped: {error}");
                    if stock_cloud.is_some()
                        && error.downcast_ref::<std::io::Error>().is_some_and(|error| error.kind() == std::io::ErrorKind::PermissionDenied)
                    {
                        std::process::exit(78);
                    }
                    std::process::exit(1);
                }
                return;
            }
        }
        eprintln!("stock broker requires the opt-in build and the supervised tablet services");
        std::process::exit(78);
    }

    if flag("--stock-owner") {
        let config = PathBuf::from(arg("--cloud-config").unwrap_or_else(|| "/home/root/weft/cloud.json".into()));
        if no_dbus || (on_tablet && (stock_override.is_some() || xochitl_dir != live_root)) {
            eprintln!("stock observation requires the stock tablet library and D-Bus service");
            std::process::exit(78);
        }
        let result = match stock_events::start(stock_path) {
            Ok(events) => stock_observer::run(&xochitl_dir, &config, events).await,
            Err(error) => Err(error.into()),
        };
        if let Err(error) = result {
            eprintln!("stock observation stopped: {error}");
            std::process::exit(1);
        }
        return;
    }

    let firmware = std::fs::read_to_string("/etc/version")
        .unwrap_or_default()
        .trim()
        .to_string();
    let model = std::fs::read_to_string("/sys/devices/soc0/machine")
        .unwrap_or_default()
        .trim()
        .to_string();

    let dbus = if no_dbus {
        None
    } else {
        let profile = match dbus::Profile::detect(stock_path) {
            Ok(profile) => profile,
            Err(error) => {
                eprintln!("FIRMWARE MISMATCH: {error}");
                if stock_override.is_none() {
                    restore_stock_for_old_unit();
                }
                std::process::exit(78);
            }
        };
        if on_tablet && !stock_service_excluded() {
            eprintln!("rmsyncd: tablet sync held because rm-sync.service is not confirmed masked and inactive");
            std::process::exit(78);
        }
        match dbus::start(profile).await {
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

    let templates_dir = PathBuf::from(
        arg("--templates-dir").unwrap_or_else(|| "/usr/share/remarkable/templates".to_string()),
    );

    let (events, _) = broadcast::channel(256);
    let state = server::AppState {
        store: store::Store::new(xochitl_dir),
        dbus,
        events,
        firmware,
        model,
        templates_dir,
    };

    let _watcher = match watch::start(state.clone()) {
        Ok(w) => Some(w),
        Err(e) => {
            eprintln!("watch: failed to start ({e}); change events disabled");
            None
        }
    };

    // cloud sync (enabled by `weft link` writing cloud.json)
    let cloud_config_path = PathBuf::from(
        arg("--cloud-config").unwrap_or_else(|| "/home/root/weft/cloud.json".to_string()),
    );
    if let Some(config) = cloud::load_config(&cloud_config_path) {
        let state_path = cloud_config_path.with_file_name("cloud-state.json");
        #[cfg(feature = "legacy-relay-updates")]
        let update_config = config.clone();
        cloud::spawn(state.clone(), config, state_path);
        // Keep the legacy relay updater for source/relay builds only.
        #[cfg(feature = "legacy-relay-updates")]
        update::spawn(update_config);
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
    let app = server::health_router(state);
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    eprintln!("rmsyncd health on http://{addr} (sync agent; no app/API server)");
    // The health endpoint must never kill the daemon: a bind failure (stale
    // instance holding the port) or serve error previously panicked the whole
    // process, taking the sync + watch tasks down with it. Log and keep running;
    // sync is the daemon's real job.
    match tokio::net::TcpListener::bind(addr).await {
        Ok(listener) => {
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
