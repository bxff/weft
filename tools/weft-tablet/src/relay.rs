use crate::{process, valid_destination};
use anyhow::{ensure, Context, Result};
use std::future::poll_fn;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{symlink, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{self, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpStream, UnixListener, UnixStream};
use tokio::task::JoinSet;
use tokio_util::compat::{Compat, FuturesAsyncReadCompatExt, TokioAsyncReadCompatExt};
use yamux::{Config, Connection, Mode, Stream};

const RELAY_COMMAND: &str = "weft-tablet-relay-v1";
const SOCKET: &str = "tablet.sock";
const OPEN_TIMEOUT: Duration = Duration::from_secs(8);

pub async fn run(command: &str, args: &[String]) -> Result<()> {
    match (command, args) {
        ("reverse-client", [target]) if valid_destination(target) && target.contains('@') => {
            let mut child = process::command("/usr/bin/dbclient")
                .args([
                    "-T",
                    "-K",
                    "15",
                    "-W",
                    "524288",
                    "-o",
                    "BatchMode=yes",
                    "-o",
                    "StrictHostKeyChecking=yes",
                    "-i",
                    "/home/root/.config/weft-tablet/vps_relay_ed25519",
                    target,
                    RELAY_COMMAND,
                ])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()?;
            let incoming = child.stdout.take().context("missing Dropbear stdout")?;
            let outgoing = child.stdin.take().context("missing Dropbear stdin")?;
            let mut terminate =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
            tokio::select! {
                result = serve_tablet(connection(io::join(incoming, outgoing), Mode::Server), "127.0.0.1:22022") => result,
                _ = terminate.recv() => Ok(()),
                status = child.wait() => anyhow::bail!("tablet-to-VPS SSH ended: {}", status?),
            }
        }
        ("reverse-listen", []) => {
            ensure!(
                std::env::var("SSH_ORIGINAL_COMMAND").as_deref() == Ok(RELAY_COMMAND),
                "expected the dedicated tablet SSH key and relay command"
            );
            let pipe = io::join(io::stdin(), io::stdout());
            serve_vps(connection(pipe, Mode::Client), &relay_directory()?).await
        }
        ("reverse-dial", []) => {
            let socket = dial_relay(&relay_directory()?).await?;
            let (mut reader, mut writer) = socket.into_split();
            let incoming = async {
                io::copy(&mut io::stdin(), &mut writer).await?;
                writer.shutdown().await
            };
            let outgoing = async {
                let mut stdout = io::stdout();
                io::copy(&mut reader, &mut stdout).await?;
                stdout.flush().await
            };
            tokio::pin!(outgoing);
            tokio::select! {
                result = incoming => { result?; outgoing.await?; }
                result = &mut outgoing => result?,
            }
            Ok(())
        }
        _ => anyhow::bail!("invalid private relay command or destination"),
    }
}

fn connection<T: AsyncRead + AsyncWrite + Unpin>(pipe: T, mode: Mode) -> Connection<Compat<T>> {
    let mut config = Config::default();
    config.set_max_num_streams(64);
    Connection::new(pipe.compat(), config, mode)
}

async fn serve_tablet<T: AsyncRead + AsyncWrite + Unpin>(
    mut mux: Connection<Compat<T>>,
    target: &str,
) -> Result<()> {
    let mut tasks = JoinSet::new();
    loop {
        tokio::select! {
            stream = poll_fn(|cx| mux.poll_next_inbound(cx)) => {
                let Some(stream) = stream.transpose()? else { return Ok(()) };
                let target = target.to_owned();
                tasks.spawn(async move {
                    if let Ok(Ok(socket)) = tokio::time::timeout(Duration::from_secs(3), TcpStream::connect(target)).await {
                        bridge(socket, stream).await;
                    }
                });
            }
            _ = tasks.join_next(), if !tasks.is_empty() => {}
        }
    }
}

async fn serve_vps<T: AsyncRead + AsyncWrite + Unpin>(
    mut mux: Connection<Compat<T>>,
    dir: &Path,
) -> Result<()> {
    verify_tablet(&mut mux).await?;
    let attempt = tempfile::Builder::new().prefix("s-").tempdir_in(dir)?;
    let socket = attempt.path().join(SOCKET);
    let listener = UnixListener::bind(&socket)?;
    let published = Route::publish(dir, socket.strip_prefix(dir)?.to_owned())?;
    let mut tasks = JoinSet::new();
    loop {
        tokio::select! {
            event = poll_fn(|cx| mux.poll_next_inbound(cx)) => {
                if event.transpose()?.is_none() { break; }
            }
            endpoint = listener.accept() => {
                let (socket, _) = endpoint?;
                match tokio::time::timeout(OPEN_TIMEOUT, poll_fn(|cx| mux.poll_new_outbound(cx))).await {
                    Ok(Ok(stream)) => { tasks.spawn(bridge(socket, stream)); }
                    Ok(Err(error)) => return Err(error.into()),
                    Err(_) => continue,
                }
            }
            _ = tasks.join_next(), if !tasks.is_empty() => {}
        }
    }
    drop(published);
    Ok(())
}

async fn verify_tablet<T: AsyncRead + AsyncWrite + Unpin>(
    mux: &mut Connection<Compat<T>>,
) -> Result<()> {
    let stream =
        tokio::time::timeout(OPEN_TIMEOUT, poll_fn(|cx| mux.poll_new_outbound(cx))).await??;
    let verify = async {
        let mut probe = stream.compat();
        // Send the first SSH identification line to open the lazy Yamux stream.
        // Verify the stock service before publishing a route for operator traffic.
        probe.write_all(b"SSH-2.0-weft-tablet-probe\r\n").await?;
        probe.flush().await?;
        let mut banner = [0; 8];
        probe.read_exact(&mut banner).await?;
        ensure!(
            &banner == b"SSH-2.0-",
            "tablet did not answer the SSH readiness probe"
        );
        Ok(())
    };
    tokio::select! {
        result = tokio::time::timeout(OPEN_TIMEOUT, verify) => result.context("tablet SSH readiness probe timed out")?,
        _ = poll_fn(|cx| mux.poll_next_inbound(cx)) => anyhow::bail!("tablet connection closed during SSH readiness probe"),
    }
}

async fn bridge<T: AsyncRead + AsyncWrite + Unpin>(mut endpoint: T, stream: Stream) {
    let _ = io::copy_bidirectional(&mut endpoint, &mut stream.compat()).await;
}

fn relay_directory() -> Result<PathBuf> {
    let home = std::env::var_os("HOME").context("HOME is not set")?;
    let directory = PathBuf::from(home).join(".config/weft-tablet-relay");
    if let Some(parent) = directory.parent() {
        std::fs::create_dir_all(parent)?;
    }
    use std::os::unix::fs::DirBuilderExt;
    match std::fs::DirBuilder::new().mode(0o700).create(&directory) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.into()),
    }
    let details = std::fs::symlink_metadata(&directory)?;
    // No symlink or other user's directory may be used for the private route.
    let user = unsafe { libc::geteuid() };
    ensure!(
        details.is_dir() && details.uid() == user && details.permissions().mode() & 0o077 == 0,
        "private relay directory must be accessible only to its owner"
    );
    Ok(directory)
}

struct Route {
    directory: PathBuf,
    target: PathBuf,
}

fn lock_route(dir: &Path) -> Result<std::fs::File> {
    let lock = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(dir.join("lock"))?;
    // Keep the descriptor open while swapping or removing the current route.
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX) } == -1 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(lock)
}

impl Route {
    fn publish(directory: &Path, target: PathBuf) -> Result<Self> {
        let _lock = lock_route(directory)?;
        let temporary = directory.join(&target).with_file_name("current");
        symlink(&target, &temporary)?;
        std::fs::rename(temporary, directory.join("current"))?;
        Ok(Self {
            directory: directory.into(),
            target,
        })
    }
}

impl Drop for Route {
    fn drop(&mut self) {
        let Ok(_lock) = lock_route(&self.directory) else {
            return;
        };
        let current = self.directory.join("current");
        if std::fs::read_link(&current).is_ok_and(|target| target == self.target) {
            let _ = std::fs::remove_file(current);
        }
    }
}

async fn dial_relay(dir: &Path) -> Result<UnixStream> {
    let target =
        std::fs::read_link(dir.join("current")).context("tablet has no active VPS connection")?;
    let components: Vec<_> = target.iter().collect();
    ensure!(
        components.len() == 2
            && components[0]
                .to_str()
                .is_some_and(|name| name.starts_with("s-"))
            && components[1] == SOCKET,
        "invalid private relay path"
    );
    Ok(tokio::time::timeout(
        Duration::from_secs(3),
        UnixStream::connect(dir.join(target)),
    )
    .await??)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn fresh_session_replaces_stale_route_and_transports_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let fake_ssh = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = fake_ssh.local_addr().unwrap().to_string();
        let server = tokio::spawn(async move {
            loop {
                let (mut socket, _) = fake_ssh.accept().await.unwrap();
                tokio::spawn(async move {
                    socket.write_all(b"SSH-2.0-test\r\n").await?;
                    let mut input = Vec::new();
                    socket.read_to_end(&mut input).await?;
                    socket.write_all(&input).await
                });
            }
        });
        let start =
            |directory: PathBuf, address: String| {
                let (a, b) = io::duplex(256 * 1024);
                let tablet = tokio::spawn(async move {
                    serve_tablet(connection(a, Mode::Server), &address).await
                });
                let relay = tokio::spawn(async move {
                    serve_vps(connection(b, Mode::Client), &directory).await
                });
                (tablet, relay)
            };
        let base = dir.path();
        let wait_for_route = |previous: Option<PathBuf>| async move {
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if let Ok(target) = std::fs::read_link(base.join("current")) {
                        if previous.as_ref() != Some(&target) {
                            return target;
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .unwrap()
        };
        let (old_tablet, old_relay) = start(dir.path().into(), address.clone());
        let first = wait_for_route(None).await;
        let (tablet, relay) = start(dir.path().into(), address);
        let latest = wait_for_route(Some(first)).await;
        old_tablet.abort();
        let _ = tokio::time::timeout(Duration::from_secs(2), old_relay)
            .await
            .unwrap();
        assert_eq!(
            std::fs::read_link(dir.path().join("current")).unwrap(),
            latest
        );

        let mut socket = dial_relay(dir.path()).await.unwrap();
        socket.write_all(b"native\0bytes\xff").await.unwrap();
        socket.shutdown().await.unwrap();
        let mut received = Vec::new();
        tokio::time::timeout(Duration::from_secs(2), socket.read_to_end(&mut received))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(received, b"SSH-2.0-test\r\nnative\0bytes\xff");

        let mut idle = dial_relay(dir.path()).await.unwrap();
        let mut banner = [0; 14];
        // Open the stream and leave it idle after its banner.
        idle.write_all(b"hello").await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), idle.read_exact(&mut banner))
            .await
            .unwrap()
            .unwrap();
        tablet.abort();
        let _ = tokio::time::timeout(Duration::from_secs(2), relay)
            .await
            .unwrap();
        assert!(tokio::time::timeout(Duration::from_secs(2), idle.read_u8())
            .await
            .unwrap()
            .is_err());
        assert!(!dir.path().join("current").is_symlink());
        server.abort();
    }
}
