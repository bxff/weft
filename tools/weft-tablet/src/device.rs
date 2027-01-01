use crate::{
    awake_duration,
    capture::{self, Model},
    document_id, geometry, input, lease_id, process,
};
use anyhow::{bail, ensure, Context, Result};
use futures::StreamExt;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::time::Duration;
use tokio::{io::AsyncWriteExt, time::Instant};

pub async fn run(command: &str, args: &[String]) -> Result<()> {
    let model = tablet_model()?;
    match (command, args) {
        ("device-check", []) => println!("Tablet model verified."),
        ("request-sleep" | "request-wake", []) => {
            change_display(command == "request-sleep").await?
        }
        ("read-display-state", []) => println!("{}", display_state().await?),
        ("read-orientation", []) => println!("{}", rotation(model, "auto").await?),
        ("watch-idle", [duration]) => {
            if let Ok(result) = tokio::time::timeout(awake_duration(duration)?, watch_idle()).await
            {
                result?;
            }
        }
        ("hold-awake" | "hold-kernel-awake", [duration]) => {
            acquire_wake_lock(awake_duration(duration)?).await?
        }
        ("release-kernel-awake", [id]) if lease_id(id) => release_wake_lock(id).await?,
        ("kernel-power-log", []) => power_log().await?,
        ("native-export", _) => native_export(args).await?,
        ("capture", [] | [_]) => {
            let degrees = rotation(model, args.first().map_or("auto", String::as_str)).await?;
            capture::capture(model, degrees)?;
        }
        ("input", [first, rest @ ..]) => {
            let (setting, args) = if geometry::rotation(first).is_ok() {
                (first.as_str(), rest)
            } else {
                ("0", args)
            };
            let (kind, coordinates) = args.split_first().context("missing input gesture")?;
            let points = geometry::points(kind, coordinates)?;
            let degrees = rotation(model, setting).await?;
            input::inject(
                model,
                kind,
                points
                    .into_iter()
                    .map(|p| geometry::tablet_point(p, degrees))
                    .collect(),
            )?;
        }
        _ => bail!("invalid arguments for {command}"),
    }
    Ok(())
}

fn tablet_model() -> Result<Model> {
    let arch = std::env::consts::ARCH;
    for path in [
        "/sys/devices/soc0/machine",
        "/sys/firmware/devicetree/base/model",
    ] {
        let Ok(name) = fs::read_to_string(path) else {
            continue;
        };
        let name = name
            .trim_matches(|c: char| c == '\0' || c.is_whitespace())
            .to_ascii_lowercase();
        if arch == "arm" && (name.contains("remarkable 2") || name.contains("zero-sugar")) {
            return Ok(Model::Remarkable2);
        }
        if arch == "aarch64" && (name == "remarkable paper pro" || name.contains("ferrari")) {
            return Ok(Model::PaperPro);
        }
    }
    bail!("unsupported tablet model ({arch})")
}

async fn rotation(model: Model, value: &str) -> Result<u32> {
    if let Some(value) = geometry::rotation(value)? {
        return Ok(value);
    }
    if model == Model::Remarkable2 {
        return Ok(0);
    }
    // Read the orientation selected by Xochitl, including the rotation lock.
    let line = log_line(r#"/rm.orientationmodule.*Setting new orientation / { print; exit }"#)
        .await
        .context("read Xochitl orientation (use --rotate 0 for the native frame)")?;
    Ok(match token(&line, "Setting new orientation ") {
        Some("Landscape") => 270,
        Some("InvertedLandscape") => 90,
        Some("InvertedPortrait") => 180,
        _ => 0,
    })
}

fn token<'a>(line: &'a str, prefix: &str) -> Option<&'a str> {
    line.split_once(prefix)?
        .1
        .split(|c: char| !c.is_ascii_alphabetic())
        .next()
}

async fn display_state() -> Result<&'static str> {
    let line =
        log_line(r#"/rm.batterymanager.*Changing display state from / { print; exit }"#).await?;
    let (_, change) = line
        .split_once("Changing display state from ")
        .context("no Xochitl display state in the log")?;
    match token(change, " to ") {
        Some("Normal") => Ok("Normal"),
        Some("LightSleep") => Ok("LightSleep"),
        Some("DeepSleep") => Ok("DeepSleep"),
        _ => bail!("no recognized Xochitl display state in the log"),
    }
}

async fn log_line(pattern: &str) -> Result<String> {
    let script = format!(
        // The service owns the running editor, even when an optional
        // developer-mode Qt helper launches it through the dynamic loader.
        // Query the exact current main PID rather than guessing by comm/name.
        r#"pid=$(systemctl show -p MainPID --value xochitl.service) || exit 1
case "$pid" in ''|0|*[!0-9]*) exit 1;; esac
line=$(journalctl -b -r "_PID=$pid" -o cat --no-pager --quiet | awk '{pattern}') || exit 1
test "$(systemctl show -p MainPID --value xochitl.service)" = "$pid" || exit 1
printf '%s\n' "$line""#
    );
    let out = process::output(
        process::command("sh").args(["-c", &script]),
        Duration::from_secs(3),
    )
    .await?;
    ensure!(out.status.success(), "could not read Xochitl journal");
    Ok(String::from_utf8(out.stdout)?)
}

async fn change_display(sleep: bool) -> Result<()> {
    let _lock = input::lock()?;
    if (display_state().await? != "Normal") == sleep {
        return Ok(());
    }
    input::press_power()?;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if display_state()
            .await
            .is_ok_and(|state| (state != "Normal") == sleep)
        {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    bail!("power-button press sent, but the requested display state was not observed")
}

// Xochitl can blank the display even though Linux stays awake. Follow only
// new events and recheck the current display under the normal input lock.
async fn watch_idle() -> Result<()> {
    use tokio::io::{AsyncBufReadExt, BufReader};
    let mut journal = process::command("journalctl")
        .args([
            "-b",
            "-u",
            "xochitl.service",
            "-f",
            "-n0",
            "-o",
            "json",
            "--output-fields=MESSAGE,_PID",
        ])
        .stdout(std::process::Stdio::piped())
        .spawn()?;
    let mut lines = BufReader::new(journal.stdout.take().context("no journal stream")?).lines();
    let mut idle = crate::idle::Idle::default();
    while let Some(line) = lines.next_line().await? {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_micros() as u64;
        if idle.wake(&line, now) {
            if let Err(error) = change_display(false).await {
                eprintln!("could not restore the display after idle sleep: {error}");
            }
        }
    }
    bail!("display journal stopped")
}

async fn acquire_wake_lock(duration: Duration) -> Result<()> {
    let mut random = [0_u8; 12];
    File::open("/dev/urandom")?.read_exact(&mut random)?;
    let id = format!(
        "weft-tablet-{}",
        random
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    );
    // A missing or zero timeout is permanent in sysfs. The CLI validates a positive duration.
    kernel_attribute(
        "/sys/power/wake_lock",
        &format!("{id} {}", duration.as_nanos()),
    )?;
    if let Err(error) = inhibit_sleep(&id, duration).await {
        // Listing inhibitors can itself be the failing operation. Always
        // attempt both halves of rollback, even if one is unavailable.
        let stopped = stop_inhibitor(&id).await;
        let unlocked = release_kernel(&id);
        if let Err(cleanup) = stopped.and(unlocked) {
            return Err(error.context(format!(
                "could not inhibit sleep or confirm cleanup for {id}: {cleanup:#}"
            )));
        }
        return Err(error.context("could not inhibit system sleep"));
    }
    println!(
        "{}",
        serde_json::json!({"id": id, "duration": humantime::format_duration(duration).to_string()})
    );
    Ok(())
}

// Xochitl can ask logind to suspend even with a kernel wake lock. Give each
// caller an independent timed service so holds survive SSH disconnects.
async fn inhibit_sleep(id: &str, duration: Duration) -> Result<()> {
    process::check(
        process::command("systemd-run").args([
            "--quiet",
            "--collect",
            "--service-type=exec",
            &format!("--unit={id}"),
            &format!("--property=RuntimeMaxSec={}", duration.as_secs() + 2),
            "/usr/bin/systemd-inhibit",
            "--what=idle:sleep",
            "--mode=block",
            &format!("--who={id}"),
            "--why=Weft tablet session",
            std::env::current_exe()?
                .to_str()
                .context("invalid helper path")?,
            "watch-idle",
            &format!("{}ns", duration.as_nanos()),
        ]),
        Duration::from_secs(5),
    )
    .await?;
    // The service can start before logind has granted the lock.
    for _ in 0..10 {
        if inhibited(id).await? {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
    bail!("no sleep inhibitor registered for {id}")
}

async fn inhibited(id: &str) -> Result<bool> {
    let result = process::output(
        process::command("systemd-inhibit").args(["--list", "--no-pager"]),
        Duration::from_secs(2),
    )
    .await?;
    ensure!(result.status.success(), "could not list sleep inhibitors");
    Ok(String::from_utf8_lossy(&result.stdout)
        .lines()
        .any(|line| line.split_whitespace().next() == Some(id)))
}

fn release_kernel(id: &str) -> Result<()> {
    // Older leases only held the kernel lock. Either half may already have expired.
    if fs::read_to_string("/sys/power/wake_lock")?
        .split_whitespace()
        .any(|s| s == id)
    {
        kernel_attribute("/sys/power/wake_unlock", id)?;
    }
    Ok(())
}

async fn stop_inhibitor(id: &str) -> Result<()> {
    process::check(
        process::command("systemctl").args(["stop", &format!("{id}.service")]),
        Duration::from_secs(5),
    )
    .await
}

async fn release_wake_lock(id: &str) -> Result<()> {
    let unlocked = release_kernel(id);
    if inhibited(id).await.unwrap_or(true) {
        stop_inhibitor(id).await?;
    }
    unlocked
}

fn kernel_attribute(path: &str, value: &str) -> Result<()> {
    // sysfs interprets each write as a separate request.
    OpenOptions::new()
        .write(true)
        .open(path)
        .context("kernel wake locks are unavailable")?
        .write_all(format!("{value}\n").as_bytes())
        .context("apply kernel wake lock")
}

async fn power_log() -> Result<()> {
    println!("Kernel suspend counters (since boot)");
    for name in ["success", "fail", "last_failed_dev", "last_failed_errno"] {
        if let Ok(value) = fs::read_to_string(format!("/sys/power/suspend_stats/{name}")) {
            println!("{name}: {}", value.trim());
        }
    }
    if let Ok(holds) = fs::read_to_string("/sys/power/wake_lock") {
        for id in holds
            .split_whitespace()
            .filter(|id| lease_id(id) || *id == "weft-tablet-recovery")
        {
            println!("active developer wake lock: {id}");
        }
    }
    println!("System sleep inhibitors");
    process::check(
        process::command("systemd-inhibit").args(["--list", "--no-pager"]),
        Duration::from_secs(3),
    )
    .await?;
    println!("Recent kernel power events");
    process::check(process::command("sh").args(["-c", r#"journalctl -k -b -o short-iso --no-pager --quiet |
awk '/PM: suspend|PM: Triggering wakeup|sleep-monitor: Exit|PM: hibernation/ {print}' | tail -n 20"#]),
        Duration::from_secs(5)).await
}

const STOCK_IP: [u8; 4] = [10, 11, 99, 1];

fn stock_address_is_local() -> Result<bool> {
    let mut head = std::ptr::null_mut();
    // getifaddrs owns the list until freeifaddrs. Check each address family before casting.
    unsafe {
        if libc::getifaddrs(&mut head) != 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        let mut entry = head;
        let mut local = false;
        while let Some(interface) = entry.as_ref() {
            if let Some(address) = interface.ifa_addr.as_ref() {
                if i32::from(address.sa_family) == libc::AF_INET {
                    let inet = &*interface.ifa_addr.cast::<libc::sockaddr_in>();
                    if inet.sin_addr.s_addr.to_ne_bytes() == STOCK_IP {
                        local = true;
                        break;
                    }
                }
            }
            entry = interface.ifa_next;
        }
        libc::freeifaddrs(head);
        Ok(local)
    }
}

async fn native_export(args: &[String]) -> Result<()> {
    let (path, catalogue) = match args {
        [command] if command == "documents" => ("/documents/".into(), true),
        [command, id] if command == "documents" && document_id(id) => {
            (format!("/documents/{id}"), true)
        }
        [command, id] if command == "pdf" && document_id(id) => {
            (format!("/download/{id}/pdf"), false)
        }
        _ => bail!("expected documents [FOLDER_ID] or pdf DOC_ID"),
    };
    ensure!(
        stock_address_is_local()?,
        "the stock document interface has no local address"
    );
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(240))
        .build()?;
    let response = client.get(format!("http://{}{path}", std::net::Ipv4Addr::from(STOCK_IP))).send().await
        .context("stock document interface unavailable; check USB web interface in tablet Storage settings")?;
    ensure!(
        response.status() == reqwest::StatusCode::OK,
        "stock document interface returned {}",
        response.status()
    );
    let mut stream = response.bytes_stream();
    let mut stdout = tokio::io::stdout();
    if catalogue {
        let mut bytes = Vec::new();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk?;
            ensure!(
                bytes.len() + chunk.len() <= 8 << 20,
                "oversized native document response"
            );
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice::<serde_json::Value>(&bytes)?;
        stdout.write_all(&bytes).await?;
    } else {
        while let Some(chunk) = stream.next().await {
            stdout.write_all(&chunk?).await?;
        }
    }
    stdout.flush().await?;
    Ok(())
}
