//! Apply queued Weft pages before systemd launches the native editor.

use super::{Executable, RelayWrites};
use crate::{cloud::paired::revalidate_page_write, store::NotebookLocks};
use std::{
    env,
    fs::{self, File, OpenOptions},
    io,
    os::{
        fd::AsRawFd,
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
    path::Path,
    time::{Duration, Instant},
};

const EDITOR: &str = "/usr/bin/xochitl";
const STOCK: &str = "/usr/bin/rm-sync";
const STARTUP_BUDGET: Duration = Duration::from_secs(5);

pub(crate) fn writer_lease() -> io::Result<File> {
    let file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open("/run/weft-editor-writer.lock")?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.nlink() != 1 || meta.uid() != 0 || meta.mode() & 0o077 != 0 {
        return Err(io::Error::other("untrusted editor writer lease"));
    }
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(file)
}

pub(crate) async fn apply(library: &Path, config: &Path) -> io::Result<()> {
    let deadline = Instant::now() + STARTUP_BUDGET;
    let _writer = writer_lease()?;
    let invocation = check_startup(deadline).await?;
    let pairing = fs::read(config)?;
    let writes = RelayWrites::editor(library, config, &pairing)?.for_editor_startup(invocation);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(io::Error::other)?;

    for (doc, page) in writes.startup_batch()? {
        if Instant::now() >= deadline {
            break;
        }
        let result = async {
            let Some(job) = writes.job_header(&doc, &page)? else {
                return Ok(());
            };
            let exclusions = if writes.matches(&doc, &page, &job.target.sha256)? {
                // Finish an interrupted receipt without a second page replacement.
                None
            } else {
                if !writes.matches(&doc, &page, &job.base.basis.sha256)? {
                    // The tablet has a newer page. Keep the queue and let the
                    // normal observer retain the tablet version independently.
                    return Ok(());
                }
                let Some(exclusions) = tokio::time::timeout_at(
                    deadline.into(),
                    revalidate_page_write(&writes, &client, &doc, &page, &job),
                )
                .await
                .ok()
                .flatten() else {
                    return Ok(());
                };
                Some(exclusions)
            };
            check_startup(deadline).await?;
            let locks = NotebookLocks::acquire(&doc)?;
            let scope = exclusions.as_deref().map(|excluded| (excluded, deadline));
            writes.apply(&doc, &page, &job, scope, || {
                Instant::now() < deadline && locks.verify().is_ok()
            })?;
            Ok::<_, io::Error>(())
        }
        .await;
        if let Err(error) = result {
            eprintln!("paired editor startup {doc}/{page}: {error}");
        }
        writes.set_startup_cursor(&doc, &page)?;
    }
    Ok(())
}

async fn check_startup(deadline: Instant) -> io::Result<String> {
    tokio::time::timeout_at(deadline.into(), require_prestart())
        .await
        .map_err(io::Error::other)?
}

async fn require_prestart() -> io::Result<String> {
    let invocation = env::var("INVOCATION_ID").unwrap_or_default();
    let own_cgroup = fs::read_to_string("/proc/self/cgroup")?;
    let editor = unit_properties("xochitl.service", "Id,ActiveState,SubState,MainPID,ControlPID,InvocationID,ControlGroup,ExecStart,RootDirectory,RootImage,PrivateMounts,PrivateTmp,ProtectHome,BindPaths,BindReadOnlyPaths,TemporaryFileSystem,KillMode").await?;
    let weft = unit_properties("weft.service", "ActiveState,MainPID,ControlPID").await?;
    let stock = unit_properties(
        "rm-sync.service",
        "UnitFileState,ActiveState,MainPID,ControlPID",
    )
    .await?;
    let weft_idle = matches!(field(&weft, "ActiveState"), Some("inactive" | "failed"))
        && field(&weft, "MainPID") == Some("0")
        && field(&weft, "ControlPID") == Some("0");
    let same_namespace = |name: &str| {
        let read = |pid| fs::read_link(format!("/proc/{pid}/ns/{name}"));
        read("self")
            .and_then(|ours| read("1").map(|host| host == ours))
            .is_ok_and(|same| same)
    };
    let host = fs::metadata("/proc/1/root")?;
    let root = fs::metadata("/")?;
    if !prestart(&editor, &invocation, std::process::id(), &own_cgroup)
        || (host.dev(), host.ino()) != (root.dev(), root.ino())
        || !weft_idle
        || !crate::stock_writer_excluded(&stock)
        || unsafe { libc::geteuid() } != 0
        || !same_namespace("mnt")
        || !same_namespace("pid")
    {
        return Err(io::Error::other(
            "Xochitl startup does not own the editor library",
        ));
    }

    let editor_image = Executable::at(Path::new(EDITOR))?;
    let stock_image = Executable::at(Path::new(STOCK))?;
    let group =
        service_cgroup(&own_cgroup).ok_or_else(|| io::Error::other("missing editor cgroup"))?;
    for entry in fs::read_dir("/proc")? {
        let entry = entry?;
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<u32>().ok())
        else {
            continue;
        };
        if pid == std::process::id() {
            continue;
        }
        match fs::read_to_string(entry.path().join("cgroup")) {
            Ok(cgroups) => {
                if service_cgroup(&cgroups).is_some_and(|path| {
                    path == group
                        || path
                            .strip_prefix(group)
                            .is_some_and(|suffix| suffix.starts_with('/'))
                }) {
                    return Err(io::Error::other(
                        "another editor service process is still running",
                    ));
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        }
        let image = entry.path().join("exe");
        match fs::read_link(&image) {
            Ok(path)
                if path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| {
                        matches!(
                            name.strip_suffix(" (deleted)").unwrap_or(name),
                            "xochitl" | "rm-sync" | "rmsyncd"
                        )
                    })
                    || Executable::at(&image)
                        .is_ok_and(|running| running == editor_image || running == stock_image) =>
            {
                return Err(io::Error::other(
                    "another tablet library writer is still running",
                ));
            }
            Ok(_) => (),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error),
        }
    }
    Ok(invocation)
}

async fn unit_properties(unit: &str, properties: &str) -> io::Result<String> {
    let output = tokio::time::timeout(
        Duration::from_millis(500),
        tokio::process::Command::new("/usr/bin/systemctl")
            .env_clear()
            .args(["--system", "show", "--all", "--property", properties, unit])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(io::Error::other)??;
    if !output.status.success() {
        return Err(io::Error::other("could not check tablet services"));
    }
    String::from_utf8(output.stdout).map_err(io::Error::other)
}

fn field<'a>(properties: &'a str, name: &str) -> Option<&'a str> {
    let mut matching = properties.lines().filter_map(|line| {
        let (key, value) = line.split_once('=')?;
        (key == name).then_some(value.trim())
    });
    matching.next().filter(|_| matching.next().is_none())
}

fn service_cgroup(cgroups: &str) -> Option<&str> {
    cgroups
        .lines()
        .find_map(|line| line.split_once(":name=systemd:").map(|(_, path)| path))
        .or_else(|| cgroups.lines().find_map(|line| line.strip_prefix("0::")))
}

fn prestart(properties: &str, invocation: &str, pid: u32, cgroup: &str) -> bool {
    let get = |name| field(properties, name);
    let group = get("ControlGroup").filter(|path| path.ends_with("/xochitl.service"));
    get("Id") == Some("xochitl.service")
        && get("ActiveState") == Some("activating")
        && get("SubState") == Some("start-pre")
        && get("MainPID") == Some("0")
        && get("ControlPID").and_then(|value| value.parse::<u32>().ok()) == Some(pid)
        && invocation.len() == 32
        && invocation.bytes().all(|byte| byte.is_ascii_hexdigit())
        && get("InvocationID") == Some(invocation)
        && group.is_some_and(|path| service_cgroup(cgroup) == Some(path))
        && get("ExecStart").is_some_and(|start| {
            let mut commands = start.match_indices("path=");
            commands.next().is_some_and(|(index, _)| {
                start[index + 5..].split(';').next().map(str::trim) == Some(EDITOR)
            }) && commands.next().is_none()
        })
        && get("KillMode") == Some("control-group")
        && get("PrivateMounts") == Some("no")
        && get("PrivateTmp") == Some("no")
        && get("ProtectHome") == Some("no")
        && [
            "RootDirectory",
            "RootImage",
            "BindPaths",
            "BindReadOnlyPaths",
            "TemporaryFileSystem",
        ]
        .iter()
        .all(|name| get(name) == Some(""))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_current_xochitl_start_hook_is_a_writer() {
        const ID: &str = "1234567890abcdef1234567890abcdef";
        const GROUP: &str = "0::/system.slice/xochitl.service\n";
        let properties = format!(
            "Id=xochitl.service\nActiveState=activating\nSubState=start-pre\nMainPID=0\nControlPID=42\nInvocationID={ID}\nControlGroup=/system.slice/xochitl.service\nExecStart={{ path=/usr/bin/xochitl ; argv[]=/usr/bin/xochitl ; }}\nKillMode=control-group\nPrivateMounts=no\nPrivateTmp=no\nProtectHome=no\nRootDirectory=\nRootImage=\nBindPaths=\nBindReadOnlyPaths=\nTemporaryFileSystem=\n"
        );
        assert!(prestart(&properties, ID, 42, GROUP));
        assert!(!prestart(&properties, ID, 43, GROUP));
        assert!(!prestart(&properties, "stale", 42, GROUP));
        assert!(!prestart(
            &properties,
            ID,
            42,
            "0::/user.slice/session.scope\n"
        ));
        for (from, to) in [
            ("MainPID=0", "MainPID=43"),
            ("SubState=start-pre", "SubState=start"),
            ("KillMode=control-group", "KillMode=process"),
            ("RootImage=", "RootImage=/tmp/image"),
        ] {
            assert!(!prestart(&properties.replace(from, to), ID, 42, GROUP));
        }
    }
}
