//! Run the vendor sync service on its own library, even though it uses the
//! editor's fixed path. Neither the private bus nor the mount is shared.

use std::{
    ffi::{CStr, CString, OsStr},
    fs::{self, File, OpenOptions},
    io,
    os::{
        fd::AsRawFd,
        unix::{
            ffi::OsStrExt,
            fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
            process::CommandExt,
        },
    },
    path::{Path, PathBuf},
    process::{ExitStatus, Stdio},
    time::Duration,
};
use tokio::process::{Child, Command};
use zbus::{connection::Builder, fdo, names::OwnedUniqueName, Connection};

const STOCK: &str = "/usr/bin/rm-sync";
const SERVICE: &str = "no.remarkable.sync";
const STARTUP: Duration = Duration::from_secs(5);
type StartError = Box<dyn std::error::Error + Send + Sync>;

type Inode = (libc::dev_t, libc::ino_t);

fn inode(metadata: &fs::Metadata) -> Inode {
    (metadata.dev(), metadata.ino())
}

pub(crate) struct Library {
    pub(crate) working: PathBuf,
    live: PathBuf,
    source: File,
    target: File,
}

impl Library {
    pub(crate) fn open(working: &Path, live: &Path) -> io::Result<Self> {
        let (source, target) = crate::native_capture::open_stock_library(working, live)?;
        let pinned = PathBuf::from(format!("/proc/self/fd/{}", source.as_raw_fd()));
        verify_members(pinned)?;
        Ok(Self {
            working: working.into(),
            live: live.into(),
            source,
            target,
        })
    }

    // An interrupted batch can leave an entirely new generation of files.
    // Repeat startup's checks, without ever adopting different roots.
    pub(super) async fn revalidate(&self) -> io::Result<()> {
        self.check_roots()?;
        let (path, live) = (self.working.clone(), self.live.clone());
        let checked = tokio::task::spawn_blocking(move || Self::open(&path, &live)).await??;
        checked.check_roots()?;
        self.check_roots()
    }

    pub(super) fn recovery_identity(&self) -> io::Result<(u64, u64)> {
        let metadata = self.source.metadata()?;
        Ok((metadata.dev(), metadata.ino()))
    }

    pub(super) fn sync_previous_index(&self) -> io::Result<()> {
        let index =
            crate::native_capture::regular_file(&self.source, OsStr::new(".tree"), u64::MAX)?;
        if index.metadata()?.len() == 0 {
            return Err(io::Error::other("empty stock sync index"));
        }
        index.sync_all()?;
        self.source.sync_all()
    }

    pub(super) fn check_roots(&self) -> io::Result<()> {
        if inode(&self.working.symlink_metadata()?) != inode(&self.source.metadata()?)
            || inode(&self.live.symlink_metadata()?) != inode(&self.target.metadata()?)
        {
            return Err(io::Error::other("paired library changed"));
        }
        Ok(())
    }

    fn mount(&self) -> io::Result<Mount> {
        self.check_roots()?;
        Ok(Mount {
            source: CString::new(self.working.as_os_str().as_bytes())?,
            target: CString::new(self.live.as_os_str().as_bytes())?,
            stock: inode(&self.source.metadata()?),
            editor: inode(&self.target.metadata()?),
        })
    }

    fn verify_child(&self, pid: u32) -> io::Result<()> {
        let process = PathBuf::from(format!("/proc/{pid}"));
        let path = self.live.strip_prefix("/").map_err(io::Error::other)?;
        if inode(&process.join("root").join(path).metadata()?) != inode(&self.source.metadata()?)
            || inode(&self.live.metadata()?) != inode(&self.target.metadata()?)
            || inode(&process.join("ns/mnt").metadata()?)
                == inode(&fs::metadata("/proc/self/ns/mnt")?)
        {
            return Err(io::Error::other(
                "stock worker did not keep its private library",
            ));
        }
        Ok(())
    }
}

fn verify_members(root: PathBuf) -> io::Result<()> {
    let owner = unsafe { libc::geteuid() };
    let mut directories = vec![root.clone()];
    while let Some(dir) = directories.pop() {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            let info = path.symlink_metadata()?;
            if info.is_symlink()
                && info.uid() == owner
                && is_private_page_link(&root, &path, &info)?
            {
                continue;
            }
            if info.uid() != owner
                || info.mode() & 0o022 != 0
                || !(info.is_dir() || (info.is_file() && info.nlink() == 1))
            {
                return Err(io::Error::other(
                    "stock working copy contains an aliased or shared file",
                ));
            }
            if info.is_dir() {
                directories.push(path);
            }
        }
    }
    Ok(())
}

fn is_private_page_link(root: &Path, path: &Path, link: &fs::Metadata) -> io::Result<bool> {
    let (_, target) = crate::native_capture::migration::linked_image(root, path)?;
    Ok(target.dev() == link.dev() && target.uid() == link.uid() && target.mode() & 0o022 == 0)
}

struct Mount {
    source: CString,
    target: CString,
    stock: Inode,
    editor: Inode,
}

impl Mount {
    // Runs between fork and exec. Use only direct syscalls.
    fn enter(&self) -> io::Result<()> {
        let null = std::ptr::null();
        unsafe {
            if libc::unshare(libc::CLONE_NEWNS) != 0
                || libc::mount(
                    null,
                    c"/".as_ptr(),
                    null,
                    libc::MS_PRIVATE | libc::MS_REC,
                    null.cast(),
                ) != 0
            {
                return Err(io::Error::last_os_error());
            }
        }
        if stat(&self.source)? != self.stock || stat(&self.target)? != self.editor {
            return Err(io::Error::from_raw_os_error(libc::ESTALE));
        }
        if unsafe {
            libc::mount(
                self.source.as_ptr(),
                self.target.as_ptr(),
                null,
                libc::MS_BIND,
                null.cast(),
            )
        } != 0
        {
            return Err(io::Error::last_os_error());
        }
        if stat(&self.target)? != self.stock {
            return Err(io::Error::from_raw_os_error(libc::ESTALE));
        }
        Ok(())
    }
}

fn stat(path: &CStr) -> io::Result<Inode> {
    let mut data = std::mem::MaybeUninit::<libc::stat>::uninit();
    if unsafe { libc::stat(path.as_ptr(), data.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let data = unsafe { data.assume_init() };
    Ok((data.st_dev, data.st_ino))
}

/// Held by the supervisor and inherited by the worker. After a crash, a new
/// supervisor can start only once the old writer has released the lease.
pub(crate) struct Lease(File);

impl Lease {
    #[cfg(test)]
    pub(crate) fn isolated() -> io::Result<Self> {
        tempfile::tempfile().map(Self)
    }

    pub(crate) fn acquire() -> io::Result<Self> {
        let file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open("/run/weft-stock-worker.lock")?;
        let info = file.metadata()?;
        if !info.is_file() || info.uid() != 0 || info.nlink() != 1 || info.mode() & 0o077 != 0 {
            return Err(io::Error::other("invalid stock worker lease"));
        }
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(file))
    }
}

pub(super) enum Shutdown {
    Parked,
    Interrupted,
}

pub(crate) struct Worker {
    descendants: tokio::net::unix::pipe::Receiver,
    stock: Child,
    bus: Child,
    _runtime: tempfile::TempDir,
}

impl Worker {
    // The supervisor owns a copy of the service lease too, so holding it
    // alone cannot prove a forked writer is gone. EOF on this pipe requires
    // every inherited writer to have closed its end.
    pub(super) fn spawn(
        mut command: Command,
        bus: Child,
        runtime: tempfile::TempDir,
    ) -> io::Result<Self> {
        let (writer, descendants) = tokio::net::unix::pipe::pipe()?;
        let fd = writer.as_raw_fd();
        unsafe {
            command.pre_exec(move || {
                if libc::fcntl(fd, libc::F_SETFD, 0) == -1 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let stock = command.spawn()?;
        Ok(Self {
            stock,
            bus,
            descendants,
            _runtime: runtime,
        })
    }

    pub(crate) async fn start(
        library: &Library,
        lease: &Lease,
        verified_binary: &File,
    ) -> Result<(Self, Connection), StartError> {
        let mount = library.mount()?;
        let runtime = tempfile::Builder::new()
            .prefix("weft-stock-")
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir_in("/run")?;
        let settings = runtime.path().join("remarkable");
        fs::create_dir(&settings)?;
        fs::write(
            settings.join("xochitl.conf"),
            "[Experimental]\nLatestSchemaVersion=true\n",
        )?;
        let socket = runtime.path().join("stock.bus");
        let address = format!("unix:path={}", socket.display());
        let config = runtime.path().join("bus.conf");
        fs::write(
            &config,
            format!(
                r#"<busconfig>
            <type>session</type><listen>{address}</listen><auth>EXTERNAL</auth>
            <policy context="default">
                <allow send_destination="*"/><allow receive_sender="*"/><allow own="*"/>
            </policy>
        </busconfig>"#
            ),
        )?;

        let mut bus = child("/usr/bin/dbus-daemon", None)
            .arg("--nofork")
            .arg("--config-file")
            .arg(&config)
            .spawn()?;
        let upstream = tokio::time::timeout(STARTUP, async {
            loop {
                if bus.try_wait()?.is_some() {
                    return Err(io::Error::other("private stock bus exited").into());
                }
                match socket.symlink_metadata() {
                    Ok(info) if info.file_type().is_socket() && info.uid() == 0 => {
                        return Ok::<_, StartError>(
                            Builder::address(address.as_str())?.build().await?,
                        );
                    }
                    Ok(_) => return Err(io::Error::other("invalid private stock socket").into()),
                    Err(error) if error.kind() == io::ErrorKind::NotFound => (),
                    Err(error) => return Err(error.into()),
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await??;

        // Resolve the already verified inode at exec, keeping the vendor argv[0].
        let executable = format!("/proc/self/fd/{}", verified_binary.as_raw_fd());
        let mut command = child(&executable, Some((mount, lease.0.as_raw_fd())));
        command.as_std_mut().arg0(STOCK);
        command
            .current_dir("/home/root")
            .env("HOME", "/home/root")
            .env("XDG_DATA_HOME", "/home/root/.local/share")
            .env("XDG_CONFIG_HOME", runtime.path())
            .env("TMPDIR", runtime.path())
            .env("DBUS_SYSTEM_BUS_ADDRESS", &address)
            .env("DBUS_SESSION_BUS_ADDRESS", &address)
            .env_remove("DBUS_STARTER_ADDRESS")
            .env_remove("DBUS_STARTER_BUS_TYPE");
        Ok((Self::spawn(command, bus, runtime)?, upstream))
    }

    pub(super) async fn owner(
        &mut self,
        upstream: &Connection,
        library: &Library,
        lease: &Lease,
        verified_binary: &File,
    ) -> Result<OwnedUniqueName, StartError> {
        tokio::time::timeout(STARTUP, async {
            let bus = fdo::DBusProxy::new(upstream).await?;
            let pid = self
                .stock
                .id()
                .ok_or_else(|| io::Error::other("no stock worker PID"))?;
            let name: zbus::names::BusName<'_> = SERVICE.try_into().expect("stock service name");
            loop {
                if self.stock.try_wait()?.is_some() || self.bus.try_wait()?.is_some() {
                    return Err(io::Error::other("stock session exited during startup").into());
                }
                if bus.name_has_owner(name.clone()).await? {
                    let owner = bus.get_name_owner(name.clone()).await?;
                    if bus
                        .get_connection_unix_process_id(owner.as_ref().into())
                        .await?
                        != pid
                        || inode(&fs::metadata(format!("/proc/{pid}/exe"))?)
                            != inode(&verified_binary.metadata()?)
                        || inode(&fs::metadata(format!(
                            "/proc/{pid}/fd/{}",
                            lease.0.as_raw_fd()
                        ))?) != inode(&lease.0.metadata()?)
                    {
                        return Err(io::Error::other("unexpected stock process").into());
                    }
                    library.verify_child(pid)?;
                    return Ok::<_, StartError>(owner);
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await?
    }

    pub(super) async fn stop(&mut self, batch_ended: bool) -> io::Result<Shutdown> {
        let stock = stop(&mut self.stock, Duration::from_secs(90)).await;
        stop(&mut self.bus, Duration::from_secs(2)).await?;
        let (status, signalled) = stock?;
        use tokio::io::AsyncReadExt;
        if tokio::time::timeout(Duration::from_secs(2), self.descendants.read(&mut [0])).await??
            != 0
        {
            return Err(io::Error::other("unexpected stock descendant pipe data"));
        }
        classify_shutdown(status, signalled, batch_ended)
    }
}

fn child(path: &str, writer: Option<(Mount, libc::c_int)>) -> Command {
    let mut command = Command::new(path);
    command.stdin(Stdio::null()).kill_on_drop(true);
    let parent = unsafe { libc::getpid() };
    unsafe {
        command.pre_exec(move || {
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
                return Err(io::Error::last_os_error());
            }
            if libc::getppid() != parent {
                return Err(io::Error::from_raw_os_error(libc::ESRCH));
            }
            if let Some((mount, lease)) = &writer {
                if libc::fcntl(*lease, libc::F_SETFD, 0) != 0
                    || libc::setpriority(libc::PRIO_PROCESS, 0, 19) != 0
                {
                    return Err(io::Error::last_os_error());
                }
                mount.enter()?;
            }
            Ok(())
        });
    }
    command
}

fn classify_shutdown(
    status: ExitStatus,
    signalled: bool,
    batch_ended: bool,
) -> io::Result<Shutdown> {
    use std::os::unix::process::ExitStatusExt;
    if !batch_ended && (status.success() || signalled && status.signal() == Some(libc::SIGTERM)) {
        return Ok(Shutdown::Interrupted);
    }
    clean_stock_exit(status, batch_ended && signalled)?;
    Ok(Shutdown::Parked)
}

fn clean_stock_exit(status: ExitStatus, parked_after_batch: bool) -> io::Result<()> {
    use std::os::unix::process::ExitStatusExt;
    // Genuine stock can exit by SIGTERM when asked to park after ending a
    // batch. Only accept our own request, and still inspect the parked files.
    if !status.success() && !(parked_after_batch && status.signal() == Some(libc::SIGTERM)) {
        return Err(io::Error::other(format!(
            "stock worker exited without a clean shutdown: {status}"
        )));
    }
    Ok(())
}

async fn stop(child: &mut Child, grace: Duration) -> io::Result<(ExitStatus, bool)> {
    if let Some(status) = child.try_wait()? {
        return Ok((status, false));
    }
    let pid = child
        .id()
        .ok_or_else(|| io::Error::other("missing stock process PID"))?;
    let signalled = unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) } == 0;
    if !signalled {
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(libc::ESRCH) {
            return Err(error);
        }
    }
    match tokio::time::timeout(grace, child.wait()).await {
        Ok(result) => result.map(|status| (status, signalled)),
        Err(_) => {
            tokio::time::timeout(Duration::from_secs(2), child.kill()).await??;
            Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "stock writer did not shut down cleanly",
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_requested_sigterm_after_completion_allows_a_stock_checkpoint() {
        use std::os::unix::process::ExitStatusExt;
        assert!(clean_stock_exit(ExitStatus::from_raw(0), false).is_ok());
        let terminated = ExitStatus::from_raw(libc::SIGTERM);
        assert!(clean_stock_exit(terminated, true).is_ok());
        assert!(clean_stock_exit(terminated, false).is_err());
        assert!(clean_stock_exit(ExitStatus::from_raw(1 << 8), true).is_err());
        assert!(clean_stock_exit(ExitStatus::from_raw(libc::SIGKILL), true).is_err());
        assert!(classify_shutdown(terminated, false, false).is_err());
        assert!(classify_shutdown(ExitStatus::from_raw(libc::SIGKILL), true, false).is_err());
        assert!(matches!(
            classify_shutdown(terminated, true, false),
            Ok(Shutdown::Interrupted)
        ));
        assert!(matches!(
            classify_shutdown(ExitStatus::from_raw(0), false, false),
            Ok(Shutdown::Interrupted)
        ));
        assert!(matches!(
            classify_shutdown(terminated, true, true),
            Ok(Shutdown::Parked)
        ));
    }

    #[tokio::test]
    async fn a_surviving_writer_cannot_earn_a_checkpoint() -> io::Result<()> {
        // Simulate a descendant retaining the write end after the
        // registered worker and bus exit. There is no writer in the test
        // accessing the filesystem or global lease.
        let mut stock = Command::new("sleep");
        stock.arg("60").kill_on_drop(true);
        let bus = Command::new("sleep").arg("60").kill_on_drop(true).spawn()?;
        let mut worker = Worker::spawn(stock, bus, tempfile::tempdir()?)?;
        let (_inherited, pipe) = tokio::net::unix::pipe::pipe()?;
        worker.descendants = pipe;
        assert_eq!(
            worker.stop(true).await.err().unwrap().kind(),
            io::ErrorKind::TimedOut
        );
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires Linux CAP_SYS_ADMIN for the stock mount namespace"]
    async fn child_writes_only_to_the_stock_library() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let live = root.join("editor");
        let working = root.join("stock");
        fs::create_dir(&live).unwrap();
        fs::create_dir(&working).unwrap();
        fs::set_permissions(&working, fs::Permissions::from_mode(0o700)).unwrap();
        fs::write(live.join("note"), b"editor page").unwrap();
        fs::hard_link(live.join("note"), working.join("note")).unwrap();
        assert!(Library::open(&working, &live).is_err());
        fs::remove_file(working.join("note")).unwrap();
        fs::write(working.join("note"), b"stock page").unwrap();
        let page = working
            .join("aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa/bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb");
        fs::create_dir_all(&page).unwrap();
        let image = page.join("image.png");
        std::os::unix::fs::symlink(live.join("note"), &image).unwrap();
        assert!(Library::open(&working, &live).is_err());
        fs::remove_file(&image).unwrap();
        fs::write(page.join("original.png"), b"image").unwrap();
        std::os::unix::fs::symlink("original.png", image).unwrap();

        let library = Library::open(&working, &live).unwrap();
        assert_eq!(
            library.sync_previous_index().unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
        fs::write(working.join(".tree"), []).unwrap();
        assert!(library.sync_previous_index().is_err());
        fs::write(working.join(".tree"), b"previous index").unwrap();
        library.sync_previous_index().unwrap();
        let lease = File::open(&live).unwrap();
        let status = child(
            "/bin/sh",
            Some((library.mount().unwrap(), lease.as_raw_fd())),
        )
        .args(["-c", "printf 'new stock page' > \"$1/note\"", "sh"])
        .arg(&live)
        .status()
        .await
        .unwrap();
        assert!(status.success());
        assert_eq!(fs::read(live.join("note")).unwrap(), b"editor page");
        assert_eq!(fs::read(working.join("note")).unwrap(), b"new stock page");
    }
}
