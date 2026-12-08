//! Passive wakeups from the stock synchronizer. A wakeup supplies no revision
//! or proof that the corresponding files form a coherent view.

use std::collections::BTreeSet;
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use tokio::sync::Notify;
use tokio::task::JoinHandle;
use zbus::{fdo::DBusProxy, message, Connection, MatchRule, MessageStream};

use crate::dbus::Profile;

const SERVICE: &str = "no.remarkable.sync";
const PATH: &str = "/Synchronizer";
const INTERFACE: &str = "no.remarkable.sync.Synchronizer";
const DOCUMENT_LIMIT: usize = 64;
const RETRY: Duration = Duration::from_secs(2);

#[derive(Debug, PartialEq, Eq)]
pub enum StockWake {
    FullScan,
    Documents(BTreeSet<String>),
}

#[derive(Default)]
struct Pending {
    wake: Mutex<Option<StockWake>>,
    ready: Notify,
}

impl Pending {
    fn push(&self, document: Option<String>) {
        let mut pending = self.wake.lock().unwrap();
        match (&mut *pending, document) {
            (Some(StockWake::FullScan), _) => return,
            (_, None) => *pending = Some(StockWake::FullScan),
            (None, Some(id)) => *pending = Some(StockWake::Documents(BTreeSet::from([id]))),
            (Some(StockWake::Documents(ids)), Some(id)) => {
                ids.insert(id);
                if ids.len() > DOCUMENT_LIMIT {
                    *pending = Some(StockWake::FullScan);
                }
            }
        }
        self.ready.notify_one();
    }

    async fn next(&self) -> StockWake {
        loop {
            if let Some(wake) = self.wake.lock().unwrap().take() {
                return wake;
            }
            self.ready.notified().await;
        }
    }
}

pub struct StockEvents {
    pending: Arc<Pending>,
    worker: JoinHandle<()>,
}

impl StockEvents {
    pub fn file_waker(&self) -> impl Fn(Option<String>) + Send + 'static {
        let queue = Arc::clone(&self.pending);
        move |doc| queue.push(doc)
    }

    pub async fn next(&self) -> StockWake {
        self.pending.next().await
    }
}

impl Drop for StockEvents {
    fn drop(&mut self) {
        self.worker.abort();
    }
}

pub fn start(stock_binary: &Path) -> io::Result<StockEvents> {
    // Pin the profiled image's identity. A firmware update or a different
    // executable owning the name must not inherit this listener's trust.
    let before = std::fs::metadata(stock_binary)?;
    if Profile::detect(stock_binary)? != Profile::Current {
        return Err(io::Error::other("unsupported stock sync interface"));
    }
    let after = std::fs::metadata(stock_binary)?;
    if (before.dev(), before.ino()) != (after.dev(), after.ino()) {
        return Err(io::Error::other(
            "stock sync binary changed during detection",
        ));
    }
    let image = (after.dev(), after.ino());
    let pending = Arc::new(Pending::default());
    pending.push(None);
    let queue = pending.clone();
    let worker = tokio::spawn(async move {
        loop {
            if let Ok(Ok(connection)) = tokio::time::timeout(RETRY, Connection::system()).await {
                let result = listen(&connection, &queue, ExpectedOwner::Image(image)).await;
                if let Err(error) = result {
                    eprintln!("stock sync events: {error}");
                }
                queue.push(None);
            }
            tokio::time::sleep(RETRY).await;
        }
    });
    Ok(StockEvents { pending, worker })
}

enum ExpectedOwner {
    Image((u64, u64)),
    #[cfg(all(test, not(target_os = "linux")))]
    Fixture(String),
}

async fn listen(
    connection: &Connection,
    pending: &Pending,
    expected: ExpectedOwner,
) -> zbus::Result<()> {
    let bus = DBusProxy::new(connection).await?;
    // Subscribe before looking up the owner. A transition during setup then
    // invalidates these subscriptions and causes a rescan.
    let mut owners = bus
        .receive_name_owner_changed_with_args(&[(0, SERVICE)])
        .await?;
    let service = SERVICE.try_into().expect("valid stock service name");
    let owner = match bus.get_name_owner(service).await {
        Ok(owner) => owner,
        Err(zbus::fdo::Error::NameHasNoOwner(_)) => {
            owners.next().await;
            return Ok(());
        }
        Err(error) => return Err(error.into()),
    };
    let genuine = match expected {
        ExpectedOwner::Image(image) => {
            let pid = bus
                .get_connection_unix_process_id(owner.inner().clone().into())
                .await?;
            std::fs::metadata(format!("/proc/{pid}/exe"))
                .is_ok_and(|exe| (exe.dev(), exe.ino()) == image)
        }
        #[cfg(all(test, not(target_os = "linux")))]
        ExpectedOwner::Fixture(name) => owner.as_str() == name,
    };
    if !genuine {
        owners.next().await;
        return Ok(());
    }

    let matches = |member: &'static str| {
        MatchRule::builder()
            .msg_type(message::Type::Signal)
            .sender(owner.inner().clone())?
            .path(PATH)?
            .interface(INTERFACE)?
            .member(member)
            .map(|rule| rule.build())
    };
    let mut documents =
        MessageStream::for_match_rule(matches("documentFinished")?, connection, Some(32)).await?;
    let mut deletions =
        MessageStream::for_match_rule(matches("pathsDeleted")?, connection, Some(8)).await?;
    pending.push(None);
    loop {
        tokio::select! {
            biased;
            _ = owners.next() => return Ok(()),
            message = documents.next() => {
                let Some(message) = message else { return Ok(()) };
                pending.push(document_id(&message?));
            }
            message = deletions.next() => {
                let Some(message) = message else { return Ok(()) };
                message?;
                pending.push(None);
            }
        }
    }
}

fn document_id(message: &zbus::Message) -> Option<String> {
    type Entry = (Vec<u8>,);
    type Paths = (Vec<Vec<u8>>,);
    let ((id,), _, _) = message.body().deserialize::<(Entry, Paths, Paths)>().ok()?;
    if id.len() != 36
        || !id.iter().enumerate().all(|(i, byte)| match i {
            8 | 13 | 18 | 23 => *byte == b'-',
            _ => byte.is_ascii_digit() || (b'a'..=b'f').contains(byte),
        })
    {
        return None;
    }
    String::from_utf8(id).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOCUMENT: &str = "11111111-1111-4111-a111-111111111111";
    const TIMEOUT: Duration = Duration::from_secs(5);

    #[tokio::test]
    async fn pending_wake_deduplicates_and_bounds_documents() {
        let queue = Pending::default();
        queue.push(Some(DOCUMENT.into()));
        queue.push(Some(DOCUMENT.into()));
        assert_eq!(
            queue.next().await,
            StockWake::Documents(BTreeSet::from([DOCUMENT.into()]))
        );
        for number in 0..=DOCUMENT_LIMIT {
            queue.push(Some(number.to_string()));
        }
        assert_eq!(queue.next().await, StockWake::FullScan);
    }

    #[tokio::test]
    #[ignore = "requires dbus-daemon for an isolated private bus"]
    async fn listens_passively_and_resubscribes_to_replacement_owner() {
        use std::process::Stdio;
        use tokio::io::{AsyncBufReadExt, BufReader};
        use zbus::connection::Builder;

        let temp = tempfile::tempdir().unwrap();
        let socket = format!("unix:path={}", temp.path().join("dbus").display());
        let mut bus = tokio::process::Command::new("dbus-daemon")
            .args(["--session", "--nofork", "--print-address=1", "--address"])
            .arg(socket)
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut address = String::new();
        tokio::time::timeout(
            TIMEOUT,
            BufReader::new(bus.stdout.take().unwrap()).read_line(&mut address),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(
            !address.trim().is_empty(),
            "private bus did not announce its address"
        );
        let connect = || Builder::address(address.trim()).unwrap().build();
        let expected = |connection: &Connection| {
            #[cfg(target_os = "linux")]
            {
                let _ = connection;
                let image = std::fs::metadata("/proc/self/exe").unwrap();
                ExpectedOwner::Image((image.dev(), image.ino()))
            }
            #[cfg(not(target_os = "linux"))]
            ExpectedOwner::Fixture(connection.unique_name().unwrap().to_string())
        };
        let old = connect().await.unwrap();
        old.request_name(SERVICE).await.unwrap();
        let unrelated = connect().await.unwrap();
        let subscriber = connect().await.unwrap();
        let pending = Pending::default();
        let mut listener = Box::pin(listen(&subscriber, &pending, expected(&old)));

        let wake = async {
            assert_eq!(pending.next().await, StockWake::FullScan);
            let id = (DOCUMENT.as_bytes().to_vec(),);
            let paths = (Vec::<Vec<u8>>::new(),);
            unrelated
                .emit_signal(None::<&str>, PATH, INTERFACE, "pathsDeleted", &(&paths,))
                .await
                .unwrap();
            assert!(
                tokio::time::timeout(Duration::from_millis(100), pending.next())
                    .await
                    .is_err()
            );
            old.emit_signal(
                None::<&str>,
                PATH,
                INTERFACE,
                "documentFinished",
                &(&id, &paths, &paths),
            )
            .await
            .unwrap();
            assert_eq!(
                pending.next().await,
                StockWake::Documents(BTreeSet::from([DOCUMENT.into()]))
            );
            old.release_name(SERVICE).await.unwrap();
            Ok::<(), zbus::Error>(())
        };
        tokio::time::timeout(TIMEOUT, async {
            tokio::try_join!(&mut listener, wake).unwrap();
        })
        .await
        .unwrap();

        let replacement = connect().await.unwrap();
        replacement.request_name(SERVICE).await.unwrap();
        let mut next_listener = Box::pin(listen(&subscriber, &pending, expected(&replacement)));
        let wake = async {
            assert_eq!(pending.next().await, StockWake::FullScan);
            let paths = (Vec::<Vec<u8>>::new(),);
            replacement
                .emit_signal(None::<&str>, PATH, INTERFACE, "pathsDeleted", &(&paths,))
                .await
                .unwrap();
            assert_eq!(pending.next().await, StockWake::FullScan);
        };
        tokio::time::timeout(TIMEOUT, async {
            tokio::select! {
                result = &mut next_listener => panic!("replacement listener exited: {result:?}"),
                _ = wake => {}
            }
        })
        .await
        .unwrap();

        bus.kill().await.unwrap();
        let _ = tokio::time::timeout(TIMEOUT, next_listener).await.unwrap();
    }
}
