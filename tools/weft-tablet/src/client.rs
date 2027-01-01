use crate::{awake_duration, document_id, geometry, lease_id, process, valid_destination};
use anyhow::{bail, ensure, Context, Result};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tempfile::NamedTempFile;
use tokio::{io, process::Command, time::Instant};

const HELPER: &str = "/home/root/.local/bin/weft-tablet";
// The optional helper has its own lifetime. Never replace a symlink, a
// directory or an unrelated executable, and never run an existing file
// to identify it. The help banner is also present in older ARM builds.
const HELPER_PATH: &str = r#"set -eu
umask 077
[ "$(id -u)" -eq 0 ] || { echo 'Use the tablet root account.' >&2; exit 1; }
dir=/home/root/.local/bin
target=$dir/weft-tablet
recognized() {
    [ -f "$1" ] && [ ! -L "$1" ] &&
    LC_ALL=C tr '\000' '\n' <"$1" | LC_ALL=C grep -qF 'weft-tablet [--host SSH_ALIAS]'
}
if [ -L /home/root/.local ] || [ -L "$dir" ] ||
   { { [ -e "$target" ] || [ -L "$target" ]; } && { [ ! -x "$target" ] || ! recognized "$target"; }; }; then
    echo 'Refusing to change an unrecognized weft-tablet path.' >&2
    exit 1
fi
"#;
const SSH_OPTS: &[&str] = &[
    "-a",
    "-x",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ConnectionAttempts=1",
    "-o",
    "ServerAliveInterval=10",
    "-o",
    "ServerAliveCountMax=2",
];

pub const HELP: &str =
    "weft-tablet [--host SSH_ALIAS] [--wait 180s] [--rotate auto|0|90|180|270] COMMAND

  doctor                         Report tablet, Wi-Fi wake and input capabilities
  status                         Check SSH once and print JSON
  orientation                    Print the current clockwise capture rotation
  display-state                  Print Xochitl's display power state
  power-log                      Show kernel suspend counters and recent events
  keep-awake DURATION            Hold kernel and system sleep locks for 1s to 24h
  allow-suspend ID               Release a timed wake lock early
  wake [--ssh-only]              Wait for SSH and optionally wake the display
  sleep                          Ask Xochitl for normal sleep
  ssh [COMMAND ...]              Open a shell or run an SSH command
  install TABLET_BINARY          Install or update the optional tablet helper
  uninstall                      Remove only the optional tablet helper
  screenshot [FILE.png|-]        Capture the tablet's screen as PNG
  ui INSPECTOR.py PORT ACTION     Native Qt screen controls (explicit debug forward)
  documents [FOLDER_ID]          List native documents as JSON
  export-pdf DOC_ID [FILE.pdf|-]  Export a PDF using the tablet's stock renderer
  tap X Y                        Touch one point
  hold X Y                       Press and hold
  swipe X1 Y1 X2 Y2              Swipe between two points
  pen X Y [X2 Y2 ...]            Draw with the emulated pen
  zoom in|out [X Y]              Perform a two-finger pinch around a point

Coordinates are fractions of the screenshot, with (0,0) at the top left.
The default OpenSSH alias is weft-tablet. See README.md for setup and wake behavior.
";

pub struct Options {
    host: String,
    wait: Duration,
    rotation: String,
}

impl Options {
    pub fn parse(mut args: &[String]) -> Result<(Self, &[String])> {
        let mut options = Self {
            host: std::env::var("WEFT_TABLET_HOST")
                .ok()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "weft-tablet".into()),
            wait: Duration::from_secs(180),
            rotation: "auto".into(),
        };
        while let Some((argument, rest)) = args.split_first() {
            match argument.as_str() {
                "--" => return Ok((options, rest)),
                "--help" | "-h" => return Ok((options, &[])),
                _ if !argument.starts_with('-') => break,
                _ => {}
            }
            let (flag, value) = if let Some((flag, value)) = argument.split_once('=') {
                args = rest;
                (flag, value)
            } else {
                let (value, tail) = rest
                    .split_first()
                    .with_context(|| format!("missing value for {argument}"))?;
                args = tail;
                (argument.as_str(), value.as_str())
            };
            match flag {
                "--host" | "-host" => options.host = value.into(),
                "--wait" | "-wait" => options.wait = humantime::parse_duration(value)?,
                "--rotate" | "-rotate" => options.rotation = value.into(),
                _ => bail!("unknown option {flag}"),
            }
        }
        Ok((options, args))
    }

    fn ssh(&self, args: &[&str]) -> Command {
        let mut command = process::command("ssh");
        command.args(SSH_OPTS).args(["-T", &self.host]).args(args);
        command
    }

    async fn check_route(&self) -> Result<()> {
        let response = process::output(
            process::command("ssh").args(["-G", &self.host]),
            Duration::from_secs(4),
        )
        .await
        .context("read OpenSSH configuration")?;
        ensure!(
            response.status.success(),
            "read OpenSSH configuration: {}",
            String::from_utf8_lossy(&response.stderr).trim()
        );
        let config = String::from_utf8_lossy(&response.stdout);
        ensure!(
            !config
                .lines()
                .any(|line| line.starts_with("hostname 10.11.99.")),
            "use the tablet's Wi-Fi address or its VPS SSH alias"
        );
        Ok(())
    }

    async fn probe(&self, wait: Duration) -> Result<()> {
        let output =
            process::output(&mut self.ssh(&["true"]), wait.min(Duration::from_secs(14))).await?;
        ensure!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
        Ok(())
    }

    async fn wait_for_ssh(&self) -> Result<()> {
        let started = Instant::now();
        let mut announced = false;
        loop {
            let error = match self
                .probe(self.wait.saturating_sub(started.elapsed()))
                .await
            {
                Ok(()) => return Ok(()),
                Err(error) => error,
            };
            let message = format!("{error:#}");
            if [
                "Host key verification failed",
                "REMOTE HOST IDENTIFICATION HAS CHANGED",
                "Permission denied (",
                "no matching host key type",
                "Could not resolve hostname",
                "Bad configuration option",
            ]
            .iter()
            .any(|reason| message.contains(reason))
            {
                return Err(error.context(format!("SSH setup for {}", self.host)));
            }
            let remaining = self.wait.saturating_sub(started.elapsed());
            if remaining.is_zero() {
                return Err(error.context(format!(
                    "tablet SSH unavailable after {}",
                    humantime::format_duration(self.wait)
                )));
            }
            if !announced {
                eprintln!("Waiting for the tablet to wake and accept SSH.");
                announced = true;
            }
            tokio::time::sleep(remaining.min(Duration::from_millis(1250))).await;
        }
    }

    async fn call(&self, args: &[&str]) -> Result<()> {
        process::check(self.ssh(args).stdin(Stdio::null()), Duration::from_secs(25)).await
    }

    async fn download(
        &self,
        args: &[&str],
        path: &str,
        max: u64,
        seconds: u64,
        verify: fn(&mut File) -> Result<()>,
    ) -> Result<()> {
        let output = Path::new(path);
        let mut file = if path == "-" {
            NamedTempFile::new()?
        } else {
            let parent = output
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new("."));
            NamedTempFile::new_in(parent)?
        };
        let upload = file.reopen()?;
        let child = self
            .ssh(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()?;
        process::bounded(
            child,
            Duration::from_secs(seconds),
            |mut child| async move {
                let mut writer = tokio::fs::File::from_std(upload);
                let stdout = child.stdout.take().context("missing SSH stdout")?;
                let count =
                    io::copy(&mut io::AsyncReadExt::take(stdout, max + 1), &mut writer).await?;
                ensure!(count <= max, "download exceeded its size limit");
                io::AsyncWriteExt::flush(&mut writer).await?;
                let status = child.wait().await?;
                ensure!(status.success(), "SSH download failed: {status}");
                Ok::<_, anyhow::Error>(())
            },
        )
        .await??;
        let contents = file.as_file_mut();
        contents.seek(SeekFrom::Start(0))?;
        verify(contents)?;
        if path == "-" {
            contents.seek(SeekFrom::Start(0))?;
            std::io::copy(contents, &mut std::io::stdout().lock())?;
        } else {
            file.persist(output)?;
        }
        Ok(())
    }

    async fn install(&self, path: &str) -> Result<()> {
        let file = File::open(path)?;
        let metadata = file.metadata()?;
        ensure!(
            metadata.is_file() && (1..=32 << 20).contains(&metadata.len()),
            "expected a tablet executable file between 1 byte and 32 MiB"
        );
        let script = format!(
            r#"{HELPER_PATH}
mkdir -p "$dir"
tmp=$(mktemp "$dir/.weft-tablet.XXXXXX")
trap 'rm -f "$tmp"' EXIT
cat >"$tmp"
[ "$(wc -c <"$tmp")" -eq {} ]
recognized "$tmp" || {{ echo 'Expected a weft-tablet executable.' >&2; exit 1; }}
chmod 700 "$tmp"
check=$("$tmp" device-check)
[ "$check" = 'Tablet model verified.' ] || {{ echo 'Tablet helper check failed.' >&2; exit 1; }}
mv -f "$tmp" "$target"
echo 'Tablet model verified. Installed weft-tablet.'
"#,
            metadata.len()
        );
        process::check(
            self.ssh(&[&script]).stdin(Stdio::from(file)),
            Duration::from_secs(90),
        )
        .await
    }

    async fn uninstall(&self) -> Result<()> {
        self.call(&[&format!(
            r#"{HELPER_PATH}
if [ ! -e "$target" ]; then
    echo 'The tablet helper is already absent.'
    exit 0
fi
for base in /usr/lib/systemd/system /etc/systemd/system /run/systemd/system; do
    for unit in "$base"/weft-tablet-private-* "$base"/*.wants/weft-tablet-private-*; do
        if [ -e "$unit" ] || [ -L "$unit" ]; then
            echo 'Remove the private weft-tablet services from a separate Wi-Fi SSH session first. See the weft-tablet README.' >&2
            exit 1
        fi
    done
done
rm -f "$target"
echo 'Removed the tablet helper.'
"#
        )])
        .await
    }
}

fn ui_adapter_arguments(host: &str, args: &[String]) -> Result<Vec<String>> {
    ensure!(
        args.len() >= 3,
        "usage: ui INSPECTOR.py PORT snapshot|find|click|scroll|actions|interactive ..."
    );
    let script = Path::new(&args[0]);
    ensure!(
        script.is_absolute() && script.file_name().and_then(|name| name.to_str()) == Some("weft_backend.py"),
        "provide the absolute path to your reviewed paperpro-qemu ui-inspector/weft_backend.py"
    );
    let port: u16 = args[1].parse().context("invalid local Qt debugger port")?;
    ensure!(port != 0, "local Qt debugger port must be nonzero");
    ensure!(
        matches!(args[2].as_str(), "snapshot" | "find" | "click" | "scroll" | "actions" | "interactive"),
        "unsupported native UI command"
    );
    let mut call = vec![
        args[0].clone(), "--host".into(), host.into(), "--local-port".into(), port.to_string(),
    ];
    call.extend_from_slice(&args[2..]);
    Ok(call)
}

pub async fn run(options: Options, command: &str, args: &[String]) -> Result<()> {
    ensure!(
        valid_destination(&options.host) && options.wait >= Duration::from_secs(1),
        "a valid SSH alias and a wait of at least one second are required"
    );
    geometry::rotation(&options.rotation)?;
    if command == "ui" {
        ensure!(
            matches!(options.rotation.as_str(), "auto" | "0"),
            "native Qt UI currently supports portrait only"
        );
        let call = ui_adapter_arguments(&options.host, args)?;
        ensure!(Path::new(&call[0]).is_file(), "native Qt inspector script not found");
        options.check_route().await?;
        // An explicit, already-authenticated loopback forward is a prerequisite.
        // Do not enable the debugger, wake the tablet or install any dependency.
        // Replace this local process so streaming JSON and exit status stay intact.
        return Err(std::process::Command::new("python3").args(call).exec().into());
    }
    match command {
        "doctor" | "sleep" | "status" | "orientation" | "display-state" | "power-log"
        | "uninstall" => {
            ensure!(args.is_empty(), "usage: {command}")
        }
        "keep-awake" | "allow-suspend" | "install" => {
            ensure!(args.len() == 1, "usage: {command} ARGUMENT")
        }
        "wake" => ensure!(
            args.is_empty() || args == ["--ssh-only"],
            "usage: wake [--ssh-only]"
        ),
        "screenshot" => ensure!(args.len() <= 1, "usage: screenshot [FILE.png|-]"),
        "tap" | "hold" | "swipe" | "pen" | "zoom" => {
            geometry::points(command, args)?;
        }
        "documents" => ensure!(
            args.is_empty() || (args.len() == 1 && document_id(&args[0])),
            "usage: documents [FOLDER_ID]"
        ),
        "export-pdf" => ensure!(
            (1..=2).contains(&args.len()) && document_id(&args[0]),
            "usage: export-pdf DOC_ID [FILE.pdf|-]"
        ),
        "ssh" => {}
        _ => bail!("unknown command {command}; see --help"),
    }
    let duration = (command == "keep-awake")
        .then(|| awake_duration(&args[0]))
        .transpose()?;
    if command == "allow-suspend" {
        ensure!(lease_id(&args[0]), "invalid wake-lock ID");
    }
    options.check_route().await?;
    if command == "status" {
        let result = options.probe(Duration::from_secs(14)).await;
        let mut status = serde_json::json!({"host": options.host, "reachable": result.is_ok()});
        if let Err(error) = &result {
            status["error"] = format!("{error:#}").into();
        }
        println!("{status}");
        return result.context("tablet SSH unavailable");
    }
    if !matches!(command, "doctor" | "sleep") {
        options.wait_for_ssh().await?;
    }
    match command {
        "doctor" => options.call(&[include_str!("diagnostics.sh")]).await,
        "ssh" => Err(std::process::Command::new("ssh")
            .args(SSH_OPTS)
            .arg(&options.host)
            .args(args)
            .exec()
            .into()),
        "wake" if args.is_empty() => {
            options.call(&[HELPER, "request-wake"]).await?;
            println!("Tablet SSH and display are ready.");
            Ok(())
        }
        "wake" => {
            println!("Tablet SSH is ready.");
            Ok(())
        }
        "sleep" => options.call(&[HELPER, "request-sleep"]).await,
        "orientation" => options.call(&[HELPER, "read-orientation"]).await,
        "display-state" => options.call(&[HELPER, "read-display-state"]).await,
        "power-log" => options.call(&[HELPER, "kernel-power-log"]).await,
        "keep-awake" => {
            let nanoseconds = duration.context("missing duration")?.as_nanos();
            options
                .call(&[HELPER, "hold-awake", &format!("{nanoseconds}ns")])
                .await
                .context("keep-awake needs the current weft-tablet helper on the tablet")
        }
        "allow-suspend" => {
            options
                .call(&[HELPER, "release-kernel-awake", &args[0]])
                .await
        }
        "documents" => {
            let mut call = vec![HELPER, "native-export", "documents"];
            call.extend(args.iter().map(String::as_str));
            options.call(&call).await
        }
        "export-pdf" => {
            let default = format!("{}.pdf", args[0]);
            let path = args.get(1).unwrap_or(&default);
            options
                .download(
                    &[HELPER, "native-export", "pdf", &args[0]],
                    path,
                    256 << 20,
                    300,
                    validate_pdf,
                )
                .await
        }
        "screenshot" => {
            options
                .download(
                    &[HELPER, "capture", &options.rotation],
                    args.first().map_or("tablet.png", String::as_str),
                    24 << 20,
                    45,
                    validate_png,
                )
                .await
        }
        "install" => options.install(&args[0]).await,
        "uninstall" => options.uninstall().await,
        _ => {
            let mut call = vec![HELPER, "input", &options.rotation, command];
            call.extend(args.iter().map(String::as_str));
            options.call(&call).await
        }
    }
}

fn validate_png(file: &mut File) -> Result<()> {
    let mut reader = png::Decoder::new(file).read_info()?;
    let size = reader.info().size();
    ensure!(
        (1..=3000).contains(&size.0) && (1..=3000).contains(&size.1),
        "invalid screenshot dimensions"
    );
    reader.next_frame(&mut vec![0; reader.output_buffer_size()])?;
    reader.finish()?;
    Ok(())
}

fn validate_pdf(file: &mut File) -> Result<()> {
    let mut header = [0; 5];
    file.read_exact(&mut header)?;
    ensure!(&header == b"%PDF-", "tablet did not return a PDF");
    let len = file.metadata()?.len().min(4096);
    file.seek(SeekFrom::End(-(len as i64)))?;
    let mut trailer = Vec::with_capacity(len as usize);
    file.read_to_end(&mut trailer)?;
    while trailer.last().is_some_and(u8::is_ascii_whitespace) {
        trailer.pop();
    }
    ensure!(
        trailer.ends_with(b"%%EOF"),
        "tablet returned an incomplete PDF"
    );
    Ok(())
}

#[cfg(test)]
mod native_ui_arguments_tests {
    use super::ui_adapter_arguments;

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|arg| (*arg).to_owned()).collect()
    }

    #[test]
    fn forwards_explicit_host_port_and_literal_arguments() {
        let call = ui_adapter_arguments("my-tablet", &args(&[
            "/tmp/my inspector/weft_backend.py", "3768", "find", "--label", "Quick sheets",
        ])).unwrap();
        assert_eq!(call, args(&[
            "/tmp/my inspector/weft_backend.py", "--host", "my-tablet", "--local-port",
            "3768", "find", "--label", "Quick sheets",
        ]));
    }

    #[test]
    fn rejects_missing_or_invalid_adapter_arguments() {
        for invalid in [
            args(&[]),
            args(&["weft_backend.py", "3768", "snapshot"]),
            args(&["/tmp/other.py", "3768", "snapshot"]),
            args(&["/tmp/weft_backend.py", "0", "snapshot"]),
            args(&["/tmp/weft_backend.py", "65536", "snapshot"]),
            args(&["/tmp/weft_backend.py", "3768", "shell"]),
        ] {
            assert!(ui_adapter_arguments("my-tablet", &invalid).is_err());
        }
    }
}
