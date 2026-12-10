//! One genuine stock worker and its private bus per broker session.

use std::{
    fs::{self, File, OpenOptions},
    io,
    os::{
        fd::AsRawFd,
        unix::{
            fs::{FileTypeExt, MetadataExt, OpenOptionsExt},
            process::CommandExt,
        },
    },
    path::Path,
    process::Stdio,
    time::Duration,
};
use tempfile::TempDir;
use tokio::process::{Child, Command};
use zbus::{connection::Builder, fdo, Connection};

use super::{
    cloud_link::CloudLink,
    library::{LibraryMount, StockLibrary},
    NAME,
};

const STARTUP: Duration = Duration::from_secs(5);
const STOCK_STOP: Duration = Duration::from_secs(90);
const BUS_STOP: Duration = Duration::from_secs(2);

pub(super) struct Lease(File);

pub(super) struct Session {
    stock: Child,
    bus: Child,
    _runtime: TempDir,
}

impl Session {
    pub(super) async fn start(
        path: &Path,
        lease: &Lease,
        library: Option<&StockLibrary>,
        cloud: Option<(&CloudLink, &File)>,
    ) -> Result<(Self, Connection, u32), Box<dyn std::error::Error + Send + Sync>> {
        let network = cloud.is_some();
        let approval = cloud.map(|(approval, _)| approval);
        let library_mount = library
            .map(|library| library.prepare(network))
            .transpose()?;
        let runtime = tempfile::Builder::new()
            .prefix("weft-stock-")
            .tempdir_in("/run")?;
        if let Some(approval) = approval {
            approval.prepare_settings(runtime.path())?;
        }
        let socket = runtime.path().join("stock.bus");
        let address = format!("unix:path={}", socket.display());
        let config = runtime.path().join("bus.conf");
        fs::write(
            &config,
            format!(
                r#"<busconfig>
                <type>session</type>
                <listen>{address}</listen>
                <auth>EXTERNAL</auth>
                <policy context="default">
                    <allow send_destination="*"/>
                    <allow receive_sender="*"/>
                    <allow own="*"/>
                </policy>
            </busconfig>"#
            ),
        )?;
        let mut bus = child("/usr/bin/dbus-daemon", None, None);
        let mut bus = bus
            .arg("--nofork")
            .arg("--config-file")
            .arg(&config)
            .spawn()?;
        let connect = async {
            loop {
                if bus.try_wait()?.is_some() {
                    return Err(io::Error::other("private stock bus exited").into());
                }
                match fs::symlink_metadata(&socket) {
                    Ok(meta) if meta.file_type().is_socket() && meta.uid() == 0 => {
                        return Ok::<_, Box<dyn std::error::Error + Send + Sync>>(
                            Builder::address(address.as_str())?.build().await?,
                        );
                    }
                    Ok(_) => return Err(io::Error::other("invalid private stock socket").into()),
                    Err(error) if error.kind() == io::ErrorKind::NotFound => (),
                    Err(error) => return Err(error.into()),
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        };
        let upstream = tokio::select! {
            biased;
            error = CloudLink::wait_for_revocation(approval) => Err(error.into()),
            result = tokio::time::timeout(STARTUP, connect) => result.map_err(Into::into).and_then(|result| result),
        };
        let upstream = match upstream {
            Ok(connection) => connection,
            Err(error) => {
                if let Err(cleanup) = stop_child(&mut bus, BUS_STOP).await {
                    eprintln!("stock bus cleanup: {cleanup}");
                }
                return Err(error);
            }
        };

        // The kernel resolves this descriptor to the verified executable when
        // the child execs it. Keep the regular argv[0] and close the FD on exec.
        let executable = cloud.map(|(_, binary)| format!("/proc/self/fd/{}", binary.as_raw_fd()));
        let executable = executable.as_deref().map(Path::new).unwrap_or(path);
        let mut stock = child(executable, Some(&lease.0), library_mount);
        stock.as_std_mut().arg0(path);
        stock
            .current_dir("/home/root")
            .env("HOME", "/home/root")
            .env("XDG_DATA_HOME", "/home/root/.local/share")
            .env("XDG_CONFIG_HOME", "/home/root/.config")
            .env("DBUS_SYSTEM_BUS_ADDRESS", &address)
            .env("DBUS_SESSION_BUS_ADDRESS", &address)
            .env_remove("DBUS_STARTER_ADDRESS")
            .env_remove("DBUS_STARTER_BUS_TYPE");
        if library.is_some() {
            stock
                .env("XDG_CONFIG_HOME", runtime.path())
                .env("TMPDIR", runtime.path());
        }
        if let Some(approval) = approval {
            if let Err(error) = approval.check_files() {
                if let Err(cleanup) = stop_child(&mut bus, BUS_STOP).await {
                    eprintln!("stock bus cleanup: {cleanup}");
                }
                return Err(error.into());
            }
        }
        let stock = match stock.spawn() {
            Ok(stock) => stock,
            Err(error) => {
                stop_child(&mut bus, BUS_STOP).await?;
                return Err(error.into());
            }
        };
        let mut session = Self {
            stock,
            bus,
            _runtime: runtime,
        };
        let verify = async {
            let pid = session
                .stock
                .id()
                .ok_or_else(|| io::Error::other("missing stock worker PID"))?;
            tokio::time::timeout(STARTUP, session.wait_owner(&upstream, pid)).await??;
            if let Some(library) = library {
                library.verify_child(pid, network)?;
            }
            let fd = lease.0.as_raw_fd();
            let actual = fs::metadata(format!("/proc/{pid}/fd/{fd}"))?;
            let expected = lease.0.metadata()?;
            if (actual.dev(), actual.ino()) != (expected.dev(), expected.ino()) {
                return Err(
                    io::Error::other("stock worker did not retain its writer lease").into(),
                );
            }
            Ok::<_, Box<dyn std::error::Error + Send + Sync>>(pid)
        };
        let ready = tokio::select! {
            biased;
            error = CloudLink::wait_for_revocation(approval) => Err(error.into()),
            result = verify => result,
        };
        if let Err(error) = ready {
            if let Err(cleanup) = session.stop().await {
                eprintln!("stock startup cleanup: {cleanup}");
            }
            return Err(error);
        }
        Ok((session, upstream, ready?))
    }

    async fn wait_owner(&mut self, upstream: &Connection, expected: u32) -> zbus::Result<()> {
        let bus = fdo::DBusProxy::new(upstream).await?;
        let name: zbus::names::BusName<'_> = NAME.try_into().expect("valid stock name");
        loop {
            if self.stock.try_wait()?.is_some() || self.bus.try_wait()?.is_some() {
                return Err(io::Error::other("stock session exited during startup").into());
            }
            if bus.name_has_owner(name.clone()).await? {
                let owner = bus.get_name_owner(name.clone()).await?;
                if bus
                    .get_connection_unix_process_id(owner.as_ref().into())
                    .await?
                    == expected
                {
                    return Ok(());
                }
                return Err(io::Error::other("unexpected owner on private stock bus").into());
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    pub(super) async fn wait(&mut self) -> io::Result<()> {
        tokio::select! {
            result = self.stock.wait() => {
                result?;
                Err(io::Error::other("stock worker exited"))
            }
            result = self.bus.wait() => {
                result?;
                Err(io::Error::other("private stock bus exited"))
            }
        }
    }

    pub(super) async fn stop(&mut self) -> io::Result<()> {
        let stock = stop_child(&mut self.stock, STOCK_STOP).await;
        let bus = stop_child(&mut self.bus, BUS_STOP).await;
        stock.and(bus)
    }

    #[cfg(test)]
    pub(super) fn stock_is_running(&mut self) -> io::Result<bool> {
        self.stock.try_wait().map(|exit| exit.is_none())
    }

    #[cfg(test)]
    pub(super) fn stock_pid(&self) -> u32 {
        self.stock.id().expect("running fixture worker")
    }

    #[cfg(test)]
    pub(super) fn bus_pid(&self) -> u32 {
        self.bus.id().expect("running fixture bus")
    }
}

impl Lease {
    pub(super) fn acquire() -> io::Result<Self> {
        let lease = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open("/run/weft-stock-worker.lock")?;
        let info = lease.metadata()?;
        if !info.is_file() || info.uid() != 0 || info.nlink() != 1 || info.mode() & 0o077 != 0 {
            return Err(io::Error::other("untrusted stock worker lease"));
        }
        // The file descriptor remains open in the parent and the stock worker.
        if unsafe { libc::flock(lease.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(lease))
    }
}

fn child(
    path: impl AsRef<std::ffi::OsStr>,
    lease: Option<&File>,
    library_mount: Option<LibraryMount>,
) -> Command {
    let mut command = Command::new(path);
    command.stdin(Stdio::null()).kill_on_drop(true);
    let parent = unsafe { libc::getpid() };
    let lease_fd = lease.map(AsRawFd::as_raw_fd);
    // The child uses only async-signal-safe syscalls before exec. Recheck the
    // parent after prctl to cover death between fork and setting the signal.
    unsafe {
        command.pre_exec(move || {
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
                return Err(io::Error::last_os_error());
            }
            if libc::getppid() != parent {
                return Err(io::Error::from_raw_os_error(libc::ESRCH));
            }
            if let Some(fd) = lease_fd {
                if libc::fcntl(fd, libc::F_SETFD, 0) != 0 {
                    return Err(io::Error::last_os_error());
                }
                // Match the stock unit's scheduling priority so it yields to the editor.
                if libc::setpriority(libc::PRIO_PROCESS, 0, 19) != 0 {
                    return Err(io::Error::last_os_error());
                }
            }
            if let Some(mount) = &library_mount {
                mount.enter()?;
            }
            Ok(())
        });
    }
    command
}

async fn stop_child(child: &mut Child, grace: Duration) -> io::Result<()> {
    if child.try_wait()?.is_some() {
        return Ok(());
    }
    let pid = child
        .id()
        .ok_or_else(|| io::Error::other("missing stock session child PID"))?;
    // Child owns the PID until it is reaped. SIGTERM matches stock's service.
    if unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) } != 0 {
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(libc::ESRCH) {
            return Err(error);
        }
    }
    match tokio::time::timeout(grace, child.wait()).await {
        Ok(result) => result.map(|_| ()),
        Err(_) => {
            eprintln!("stock session: child did not exit after SIGTERM");
            tokio::time::timeout(BUS_STOP, child.kill()).await??;
            Ok(())
        }
    }
}
