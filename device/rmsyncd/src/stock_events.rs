//! Passive wakeups from the stock synchronizer. A wakeup supplies no revision
//! or proof that the corresponding files form a coherent view.

use std::collections::{BTreeMap, BTreeSet};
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
    // None selects the whole document, including changes to its catalogue.
    Documents(BTreeMap<String, Option<BTreeSet<String>>>),
}

#[derive(Default)]
struct Pending {
    wake: Mutex<Option<StockWake>>,
    ready: Notify,
}

impl Pending {
    fn push(&self, document: Option<String>, page: Option<String>) {
        let mut pending = self.wake.lock().unwrap();
        if let Some(doc) = document {
            let StockWake::Documents(docs) =
                pending.get_or_insert_with(|| StockWake::Documents(BTreeMap::new()))
            else {
                return;
            };
            let pages = docs.entry(doc).or_insert_with(|| Some(BTreeSet::new()));
            match (pages.as_mut(), page) {
                (Some(ids), Some(id)) => {
                    ids.insert(id);
                    if ids.len() > DOCUMENT_LIMIT {
                        *pages = None;
                    }
                }
                (_, None) => *pages = None,
                (None, Some(_)) => (),
            }
            if docs.len() > DOCUMENT_LIMIT {
                *pending = Some(StockWake::FullScan);
            }
        } else {
            *pending = Some(StockWake::FullScan);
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
    worker: Option<JoinHandle<()>>,
    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    completed: Arc<StockCompletions>,
}

#[cfg(all(feature = "paired-broker", target_os = "linux"))]
pub(crate) type CompletedPages = BTreeMap<String, BTreeMap<String, crate::store::FileStamp>>;

#[cfg(all(feature = "paired-broker", target_os = "linux"))]
#[derive(Default)]
pub(crate) struct StockCompletions(Mutex<(u64, CompletedPages)>);

#[cfg(all(feature = "paired-broker", target_os = "linux"))]
impl StockCompletions {
    fn record(&self, doc: &str, changed: BTreeMap<String, crate::store::FileStamp>, deleted: &BTreeSet<&str>) {
        if changed.is_empty() && deleted.is_empty() {
            return;
        }
        let mut pending = self.0.lock().unwrap();
        if !deleted.is_empty() {
            // A scan may already hold a snapshot of the previous completions.
            pending.0 += 1;
            if let Some(pages) = pending.1.get_mut(doc) {
                pages.retain(|page, _| !deleted.contains(page.as_str()));
            }
        }
        if !changed.is_empty() {
            pending.1.entry(doc.to_owned()).or_default().extend(changed);
        } else if pending.1.get(doc).is_some_and(BTreeMap::is_empty) {
            pending.1.remove(doc);
        }
    }

    pub(crate) fn take(&self) -> (u64, CompletedPages) {
        let mut pending = self.0.lock().unwrap();
        (pending.0, std::mem::take(&mut pending.1))
    }

    pub(crate) fn is_current(&self, generation: u64) -> bool {
        self.0.lock().unwrap().0 == generation
    }

    pub(crate) fn while_current<T>(&self, generation: u64, publish: impl FnOnce() -> T) -> Option<T> {
        let pending = self.0.lock().unwrap();
        (pending.0 == generation).then(publish)
    }

    pub(crate) fn reset(&self) {
        let mut pending = self.0.lock().unwrap();
        pending.0 += 1;
        pending.1.clear();
    }
}

impl StockEvents {
    pub fn file_waker(&self) -> impl Fn(Option<String>, Option<String>) + Send + 'static {
        let queue = Arc::clone(&self.pending);
        move |doc, page| queue.push(doc, page)
    }

    pub async fn next(&self) -> StockWake {
        self.pending.next().await
    }

    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    pub(crate) fn completions(&self) -> Arc<StockCompletions> {
        self.completed.clone()
    }
}

impl Drop for StockEvents {
    fn drop(&mut self) {
        if let Some(worker) = &self.worker {
            worker.abort();
        }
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
    pending.push(None, None);
    let queue = pending.clone();
    let worker = tokio::spawn(async move {
        loop {
            if let Ok(Ok(connection)) = tokio::time::timeout(RETRY, Connection::system()).await {
                let result = listen(&connection, &queue, ExpectedOwner::Image(image)).await;
                if let Err(error) = result {
                    eprintln!("stock sync events: {error}");
                }
                queue.push(None, None);
            }
            tokio::time::sleep(RETRY).await;
        }
    });
    Ok(StockEvents {
        pending, worker: Some(worker),
        #[cfg(all(feature = "paired-broker", target_os = "linux"))]
        completed: Arc::default(),
    })
}

#[cfg(all(feature = "paired-broker", target_os = "linux"))]
pub(crate) fn broker_wakes(root: Option<std::fs::File>) -> (StockEvents, impl Fn(&zbus::Message) + Send + Sync) {
    let pending = Arc::new(Pending::default());
    pending.push(None, None);
    let queue = pending.clone();
    let completed = Arc::new(StockCompletions::default());
    let completed_docs = completed.clone();
    let receive = move |message: &zbus::Message| {
        match message.header().member().map(|member| member.as_str()) {
            Some("documentFinished") => {
                if let Some((doc, changed, deleted)) = document_finished(message) {
                    let removed = deleted.iter().filter_map(|path| canonical_page(&doc, path)).collect::<BTreeSet<_>>();
                    let pages = root.as_ref().map_or_else(BTreeMap::new, |root| {
                        changed.iter().filter_map(|path| canonical_page(&doc, path))
                            .filter(|page| !removed.contains(page))
                            .filter_map(|page| Some((page.to_owned(), completed_page_stamp(root, &doc, page)?)))
                            .collect()
                    });
                    completed_docs.record(&doc, pages, &removed);
                    queue.push(Some(doc), None);
                } else {
                    queue.push(None, None);
                }
            }
            Some("pathsDeleted") => {
                completed_docs.reset();
                queue.push(None, None);
            }
            _ => {}
        }
    };
    (StockEvents { pending, worker: None, completed }, receive)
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
    pending.push(None, None);
    loop {
        tokio::select! {
            biased;
            _ = owners.next() => return Ok(()),
            message = documents.next() => {
                let Some(message) = message else { return Ok(()) };
                pending.push(document_id(&message?), None);
            }
            message = deletions.next() => {
                let Some(message) = message else { return Ok(()) };
                message?;
                pending.push(None, None);
            }
        }
    }
}

type Paths = Vec<Vec<u8>>;

fn document_finished(message: &zbus::Message) -> Option<(String, Paths, Paths)> {
    type Entry = (Vec<u8>,);
    let body = message.body();
    let (id, changed, deleted) = body.deserialize::<(Entry, (Paths,), (Paths,))>()
        .map(|((id,), (changed,), (deleted,))| (id, changed, deleted))
        .or_else(|_| body.deserialize::<(Entry, Vec<Entry>, Vec<Entry>)>()
            .map(|((id,), changed, deleted)| {
                let paths = |entries: Vec<Entry>| entries.into_iter().map(|(path,)| path).collect();
                (id, paths(changed), paths(deleted))
            }))
        .ok()?;
    let doc = String::from_utf8(id).ok()?;
    crate::stock_intake::uuid(&doc).then_some((doc, changed, deleted))
}

fn document_id(message: &zbus::Message) -> Option<String> {
    document_finished(message).map(|(doc, _, _)| doc)
}

#[cfg(all(feature = "paired-broker", target_os = "linux"))]
fn canonical_page<'a>(doc: &str, path: &'a [u8]) -> Option<&'a str> {
    let path = std::str::from_utf8(path).ok()?;
    let path = path.strip_prefix(crate::native_capture::LIVE_ROOT)
        .and_then(|relative| relative.strip_prefix('/'))
        .unwrap_or(path);
    let filename = if let Some((parent, filename)) = path.split_once('/') {
        (parent == doc).then_some(filename)?
    } else {
        path
    };
    filename.strip_suffix(".rm").filter(|page| crate::stock_intake::uuid(page))
}

#[cfg(all(feature = "paired-broker", target_os = "linux"))]
fn completed_page_stamp(root: &std::fs::File, doc: &str, page: &str) -> Option<crate::store::FileStamp> {
    use crate::native_capture::{open_at, regular_file, require_same_mount};
    use std::ffi::OsStr;
    let folder = open_at(root, OsStr::new(doc), libc::O_RDONLY | libc::O_DIRECTORY).ok()?;
    require_same_mount(root, &folder).ok()?;
    let name = format!("{page}.rm");
    let file = regular_file(&folder, OsStr::new(&name), 32 << 20).ok()?;
    crate::store::FileStamp::from_metadata(&file.metadata().ok()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOCUMENT: &str = "11111111-1111-4111-a111-111111111111";
    const TIMEOUT: Duration = Duration::from_secs(5);

    #[cfg(all(feature = "paired-broker", target_os = "linux"))]
    #[test]
    fn stock_completion_names_only_changed_canonical_pages() {
        const A: &str = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
        const B: &str = "bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb";
        const C: &str = "cccccccc-cccc-4ccc-accc-cccccccccccc";
        let fixture = tempfile::tempdir().unwrap();
        let folder = fixture.path().join(DOCUMENT);
        std::fs::create_dir(&folder).unwrap();
        for page in [A, B, C] {
            std::fs::write(folder.join(format!("{page}.rm")), b"fixture").unwrap();
        }
        let (events, receive) = broker_wakes(Some(std::fs::File::open(fixture.path()).unwrap()));
        let changed = vec![
            format!("{DOCUMENT}/{A}.rm").into_bytes(),
            format!("{B}.rm.remote").into_bytes(),
            format!("{C}.rm").into_bytes(),
        ];
        let deleted = vec![format!("{DOCUMENT}/{C}.rm").into_bytes()];
        let message = zbus::Message::signal(PATH, INTERFACE, "documentFinished")
            .unwrap()
            .build(&((DOCUMENT.as_bytes().to_vec(),), (changed,), (deleted,)))
            .unwrap();
        receive(&message);
        let completions = events.completions();
        let (earlier, completed) = completions.take();
        assert_eq!(completed.len(), 1);
        assert_eq!(completed[DOCUMENT].keys().map(String::as_str).collect::<Vec<_>>(), vec![A]);
        receive(&message);
        let deleted = vec![format!("{A}.rm").into_bytes()];
        let removal = zbus::Message::signal(PATH, INTERFACE, "documentFinished")
            .unwrap()
            .build(&((DOCUMENT.as_bytes().to_vec(),), (Vec::<Vec<u8>>::new(),), (deleted,)))
            .unwrap();
        receive(&removal);
        assert!(!completions.is_current(earlier));
        assert!(completions.take().1.is_empty());
    }

    #[tokio::test]
    async fn pending_wake_deduplicates_and_bounds_documents() {
        let queue = Pending::default();
        for page in ["a", "b", "a"] {
            queue.push(Some(DOCUMENT.into()), Some(page.into()));
        }
        assert_eq!(
            queue.next().await,
            StockWake::Documents(BTreeMap::from([(
                DOCUMENT.into(),
                Some(BTreeSet::from(["a".into(), "b".into()]))
            )]))
        );
        queue.push(Some(DOCUMENT.into()), Some("a".into()));
        queue.push(Some(DOCUMENT.into()), None);
        queue.push(Some(DOCUMENT.into()), Some("b".into()));
        assert_eq!(
            queue.next().await,
            StockWake::Documents(BTreeMap::from([(DOCUMENT.into(), None)]))
        );
        for number in 0..=DOCUMENT_LIMIT {
            queue.push(Some(DOCUMENT.into()), Some(number.to_string()));
        }
        assert_eq!(
            queue.next().await,
            StockWake::Documents(BTreeMap::from([(DOCUMENT.into(), None)]))
        );
        for number in 0..=DOCUMENT_LIMIT {
            queue.push(Some(number.to_string()), None);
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
                StockWake::Documents(BTreeMap::from([(DOCUMENT.into(), None)]))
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
