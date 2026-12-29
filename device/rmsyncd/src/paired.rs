use std::{
    fs::{self, File},
    io::{self, Read},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures_util::StreamExt;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::sync::{watch, Mutex, MutexGuard, Notify};
use zbus::{fdo, names::OwnedUniqueName, Connection, Proxy};

use crate::{
    dbus::StockControl,
    stock_worker::{Lease, Library, Shutdown, Worker},
};

pub(crate) type Auth = (bool, Vec<u8>, ((i32,), String));
type Error = Box<dyn std::error::Error + Send + Sync>;
const PATH: &str = "/Synchronizer";
const INTERFACE: &str = "no.remarkable.sync.Synchronizer";
const CALL_TIMEOUT: Duration = Duration::from_secs(3);
const POLL: Duration = Duration::from_secs(30);

fn private_config(path: &Path) -> io::Result<(File, Vec<u8>)> {
    let (file, bytes) = crate::encrypted::read_config(path)?;
    let info = file.metadata()?;
    if path.canonicalize()? != path || info.uid() != 0 || info.mode() & 0o077 != 0 || info.nlink() != 1 {
        return Err(io::Error::other("paired sync requires a private root-owned configuration file"));
    }
    Ok((file, bytes))
}

#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Profile {
    version: u8,
    working_library: PathBuf,
    account_sha256: String,
    stock_binary_sha256: String,
    editor_config_sha256: String,
    stock_library_identity: (u64, u64),
    seed: crate::native_capture::migration::StockSeed,
}

impl Profile {
    fn binary() -> io::Result<(File, String)> {
        let binary = File::open("/usr/bin/rm-sync")?;
        let info = binary.metadata()?;
        if !info.is_file() || info.uid() != 0 || info.mode() & 0o022 != 0 {
            return Err(io::Error::other("untrusted stock binary"));
        }
        let mut bytes = (&binary).take(64 << 20);
        let mut hash = Sha256::new();
        io::copy(&mut bytes, &mut hash)?;
        if bytes.limit() == 0 {
            return Err(io::Error::other("unexpected stock binary size"));
        }
        Ok((binary, hex::encode(hash.finalize())))
    }

    pub(crate) fn prepare(
        receipt: crate::native_capture::migration::Receipt,
        account_sha256: String,
    ) -> io::Result<Self> {
        let (working_library, seed) = receipt.pairing()?;
        let live = Path::new(crate::native_capture::LIVE_ROOT);
        let library = Library::open(&working_library, live)?;
        let (_, bytes) = private_config(Path::new("/home/root/weft/cloud.json"))?;
        if !crate::native_capture::is_digest(&account_sha256)
            || !matches!(crate::encrypted::config_object(&bytes)?, crate::encrypted::Profile::Directory { .. })
        {
            return Err(io::Error::other("expected an encrypted directory and a reMarkable account digest"));
        }
        Ok(Self {
            version: 2,
            account_sha256,
            working_library,
            seed,
            stock_library_identity: library.recovery_identity()?,
            editor_config_sha256: crate::encrypted::pairing_digest(&bytes)?,
            stock_binary_sha256: Self::binary()?.1,
        })
    }

    fn open_hardware(&self, live: &Path) -> io::Result<(Library, File)> {
        let (binary, hash) = Self::binary()?;
        if hash != self.stock_binary_sha256 {
            return Err(io::Error::other("stock binary does not match paired profile"));
        }
        let library = Library::open(&self.working_library, live)?;
        if library.recovery_identity()? != self.stock_library_identity {
            return Err(io::Error::other("stock library does not match the paired profile"));
        }
        Ok((library, binary))
    }
}

pub(crate) struct Peer {
    library: Library,
    account: String,
    binary: File,
    lease: Lease,
    session: Mutex<Session>,
    editor: Arc<watch::Sender<EditorState>>,
    worker_controls: Arc<watch::Sender<Option<WorkerControls>>>,
    requested: Notify,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Editor {
    sender: OwnedUniqueName,
    pid: u32,
    started: u64,
}

impl Editor {
    fn is_running(&self) -> bool {
        process_start(self.pid) == Some(self.started)
    }
}

#[derive(Clone, Default)]
struct EditorState {
    process: Option<Editor>,
    auth: Option<Auth>,
    auth_order: u32,
    credentials_order: u32,
    auth_scope: u32,
    flag: Option<u32>,
    flag_order: u32,
    protocol_scope: u32,
    disk_space: Option<(u32, i64)>,
    network: Option<(u32, bool)>,
}

impl StockControl {
    pub(crate) async fn send(self, stock: &Proxy<'_>) -> zbus::Result<()> {
        match self {
            Self::ReleaseEntryLock(id) => stock.call("releaseEntryLock", &(id,)).await,
            Self::AbortAndCleanup => stock.call("requestAbortAndCleanup", &()).await,
            Self::DiskSpace(available) => stock.call("setAvailableDiskSpace", &(available,)).await,
            Self::Network(available) => {
                stock
                    .call("networkAvailabilityChanged", &(available,))
                    .await
            }
        }
    }
}

#[derive(Clone)]
pub(crate) struct ObservationAdmission {
    editor: Arc<watch::Sender<EditorState>>,
    process: Editor,
    auth_scope: u32,
    protocol_scope: u32,
}

impl ObservationAdmission {
    fn matches(&self, state: &EditorState) -> bool {
        state.auth.is_some()
            && state.flag.is_some()
            && state.process.as_ref() == Some(&self.process)
            && state.auth_scope == self.auth_scope
            && state.protocol_scope == self.protocol_scope
            && self.process.is_running()
    }

    pub(crate) fn current(&self) -> bool {
        self.matches(&self.editor.borrow())
    }

    fn require_current(&self) -> io::Result<()> {
        self.current()
            .then_some(())
            .ok_or_else(|| io::Error::other("editor handoff changed"))
    }
}

impl EditorState {
    fn record_auth(&mut self, order: u32, auth: Option<Auth>) -> bool {
        if order <= self.auth_order {
            return false;
        }
        self.auth_order = order;
        // This state contains credentials only for the approved account.
        // A refresh changes the credential, while sign-out revokes its scope.
        if self.auth.is_some() != auth.is_some() {
            self.auth_scope = order;
        }
        if self.auth != auth {
            self.credentials_order = order;
            self.auth = auth;
        }
        true
    }

    fn record_flag(&mut self, order: u32, flag: u32) -> bool {
        if order <= self.flag_order {
            return false;
        }
        self.flag_order = order;
        if self.flag != Some(flag) {
            self.protocol_scope = order;
            self.flag = Some(flag);
        }
        true
    }

    fn select(&mut self, editor: Editor) -> bool {
        if !editor.is_running() {
            return false;
        }
        if self.process.as_ref() != Some(&editor) {
            if self.process.as_ref().is_some_and(Editor::is_running) {
                return false;
            }
            *self = Self {
                process: Some(editor),
                ..Self::default()
            };
        }
        true
    }
}

#[cfg(test)]
impl Peer {
    // Exercise the normal project guard with real directory handles. No
    // account, executable or global worker lease is used by the test.
    pub(crate) fn stopped_for_test(working: &Path, live: &Path) -> io::Result<Self> {
        let pid = std::process::id();
        let mut state = EditorState {
            process: Some(Editor {
                sender: ":1.1".try_into().unwrap(),
                pid,
                started: process_start(pid).unwrap(),
            }),
            ..EditorState::default()
        };
        state.record_auth(1, Some((true, vec![1], ((0,), String::new()))));
        state.record_flag(2, 5);
        Ok(Self {
            library: Library::open(working, live)?,
            account: String::new(),
            binary: tempfile::tempfile()?,
            lease: Lease::isolated()?,
            session: Mutex::default(),
            editor: Arc::new(watch::Sender::new(state)),
            worker_controls: Arc::new(watch::Sender::new(None)),
            requested: Notify::new(),
        })
    }

    pub(crate) fn test_baseline(&self) -> io::Result<()> {
        let mut guard = self.project()?;
        guard.session.baseline = Some(guard.admission.clone());
        Ok(())
    }

    pub(crate) fn test_receipt(&self) -> bool {
        self.session.try_lock().unwrap().has_capture()
    }

    pub(crate) fn test_disconnect(&self) {
        self.editor.send_replace(EditorState::default());
    }
}

mod batch;
use batch::{batch_status, execute};

#[cfg(test)]
mod batch_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn worker_rechecks_connectivity_before_dispatch() -> Result<(), Error> {
        let Some((_bus, address)) = crate::dbus::tests::private_bus().await else {
            return Ok(());
        };
        let pid = std::process::id();
        let process = Editor {
            sender: ":1.1".try_into()?,
            pid,
            started: process_start(pid).unwrap(),
        };
        let mut state = EditorState {
            process: Some(process.clone()),
            ..EditorState::default()
        };
        state.record_auth(1, Some((true, vec![1], ((0,), String::new()))));
        state.record_flag(2, 5);
        let admission = ObservationAdmission {
            process,
            auth_scope: state.auth_scope,
            protocol_scope: state.protocol_scope,
            editor: Arc::new(watch::Sender::new(state)),
        };
        struct Stock(ObservationAdmission, Arc<std::sync::Mutex<Vec<bool>>>);
        #[zbus::interface(name = "no.remarkable.sync.Synchronizer")]
        impl Stock {
            #[zbus(name = "authTokenChanged")]
            fn auth(&self, _auth: Auth) {}

            #[zbus(name = "networkAvailabilityChanged")]
            fn network(&self, online: bool) {
                self.1.lock().unwrap().push(online);
                if !online {
                    // The editor comes online while the old value is in flight.
                    self.0.editor.send_modify(|s| s.network = Some((4, true)));
                }
            }
        }
        let calls = Arc::new(std::sync::Mutex::new(Vec::new()));
        let _server = zbus::connection::Builder::address(address.as_str())?
            .name("no.remarkable.sync")?
            .serve_at(PATH, Stock(admission.clone(), calls.clone()))?
            .build()
            .await?;
        let client = zbus::connection::Builder::address(address.as_str())?
            .build()
            .await?;
        let stock = Proxy::new(&client, "no.remarkable.sync", PATH, INTERFACE).await?;
        let mut applied = Environment::default();
        tokio::time::timeout(CALL_TIMEOUT, async {
            assert_eq!(applied.apply(&stock, &admission).await?, None);
            admission
                .editor
                .send_modify(|s| s.network = Some((3, false)));
            assert_eq!(applied.apply(&stock, &admission).await?, Some(true));
            assert_eq!(applied.apply(&stock, &admission).await?, Some(true));
            assert_eq!(*calls.lock().unwrap(), [false, true]);
            admission.editor.send_modify(|s| {
                s.record_auth(5, None);
            });
            assert!(applied.apply(&stock, &admission).await.is_err());
            Ok::<_, Error>(())
        })
        .await?
    }

    #[test]
    fn refresh_keeps_admission_but_sign_out_and_protocol_change_revoke_it() {
        let pid = std::process::id();
        let process = Editor {
            sender: ":1.1".try_into().unwrap(),
            pid,
            started: process_start(pid).unwrap(),
        };
        let first = (true, vec![1], ((0,), String::new()));
        let refreshed = (true, vec![2], ((0,), String::new()));
        let mut state = EditorState {
            process: Some(process.clone()),
            ..EditorState::default()
        };
        assert!(state.record_auth(1, Some(first.clone())));
        assert!(state.record_flag(2, 5));
        let admission = ObservationAdmission {
            editor: Arc::new(watch::Sender::new(state.clone())),
            process,
            auth_scope: state.auth_scope,
            protocol_scope: state.protocol_scope,
        };
        assert!(state.record_auth(3, Some(refreshed.clone())));
        assert!(state.record_auth(4, Some(refreshed.clone())));
        assert!(!state.record_auth(3, Some(first)));
        assert!(state.record_flag(5, 5));
        assert_eq!(state.credentials_order, 3);
        assert!(admission.matches(&state));
        admission.editor.send_replace(state.clone());
        let mut session = Session::default();
        assert!(!session.has_baseline());
        session.baseline = Some(admission.clone());
        assert!(session.has_baseline());
        session.captured = Some(admission.clone());
        assert!(session.has_capture());

        let mut changed_protocol = state.clone();
        assert!(changed_protocol.record_flag(6, 6));
        assert!(changed_protocol.record_flag(7, 5));
        assert!(!admission.matches(&changed_protocol));
        assert!(state.record_auth(6, None));
        assert!(state.record_auth(7, Some(refreshed)));
        assert!(!admission.matches(&state));
        admission.editor.send_replace(state);
        assert!(!session.has_baseline());
        assert!(!session.has_capture());
    }
}

#[derive(Default)]
struct Session {
    active: Option<Active>,
    failed: bool,
    recheck: bool,
    retry_after: Option<tokio::time::Instant>,
    captured: Option<ObservationAdmission>,
    requested: bool,
    baseline: Option<ObservationAdmission>,
}

pub(crate) struct Projection<'a> {
    session: MutexGuard<'a, Session>,
    pub(crate) admission: ObservationAdmission,
}

impl Projection<'_> {
    // A failed or cancelled installation must revoke the previous scan.
    pub(crate) fn begin_capture(&mut self) {
        self.session.captured = None;
    }

    pub(crate) fn captured(&mut self) -> bool {
        self.session.captured = self.admission.current().then(|| self.admission.clone());
        self.session.captured.is_some() && std::mem::take(&mut self.session.requested)
    }

    pub(crate) fn has_baseline(&self) -> bool {
        self.session.has_baseline()
    }
}

struct Active {
    worker: Worker,
    connection: Connection,
    owner: OwnedUniqueName,
    editor: Editor,
    admission: ObservationAdmission,
    controls: Arc<watch::Sender<Option<WorkerControls>>>,
    environment: Environment,
    dispatched: bool,
    status: Option<tokio::task::JoinHandle<Option<i32>>>,
    refresh: tokio::task::JoinHandle<()>,
}

#[derive(Clone)]
pub(crate) struct WorkerControls {
    connection: Connection,
    owner: OwnedUniqueName,
    editor: Editor,
}

#[derive(Default)]
struct Environment {
    credentials: Option<u32>,
    disk: Option<u32>,
    network: Option<u32>,
}

impl Environment {
    // Apply one change per reply. Each call can let the editor change the
    // network, disk space or credentials before this worker executes.
    async fn apply(
        &mut self,
        stock: &Proxy<'_>,
        admission: &ObservationAdmission,
    ) -> Result<Option<bool>, Error> {
        loop {
            let state = admission.editor.borrow().clone();
            if !admission.matches(&state) {
                return Err(io::Error::other("editor handoff changed").into());
            }
            if self.credentials != Some(state.credentials_order) {
                let auth = state.auth.expect("admitted credentials");
                stock.call::<_, _, ()>("authTokenChanged", &(auth,)).await?;
                self.credentials = Some(state.credentials_order);
            } else if let Some((order, bytes)) =
                state.disk_space.filter(|(n, _)| self.disk != Some(*n))
            {
                StockControl::DiskSpace(bytes).send(stock).await?;
                self.disk = Some(order);
            } else if let Some((order, online)) =
                state.network.filter(|(n, _)| self.network != Some(*n))
            {
                StockControl::Network(online).send(stock).await?;
                self.network = Some(order);
            } else {
                return Ok(state.network.map(|(_, online)| online));
            }
        }
    }
}

impl Drop for Active {
    fn drop(&mut self) {
        self.controls.send_replace(None);
        self.refresh.abort();
        if let Some(status) = &self.status {
            status.abort();
        }
    }
}

pub(crate) enum Activation {
    Install,
    Check,
    Start,
}

// The updater needs the same authenticated local inputs as startup,
// without opening (or creating) a journal or starting an exchange.
struct Installation {
    profile: Profile,
    file: File,
    directory: crate::encrypted::Profile,
    library: Library,
    binary: File,
    lease: Lease,
}

impl Installation {
    fn verify(path: &Path, config: &Path, live: &Path) -> io::Result<Self> {
        let (_, opt_in) = private_config(path)?;
        let profile: Profile = crate::encrypted::config_object(&opt_in)?;
        let (file, bytes) = private_config(config)?;
        if profile.version != 2
            || !crate::native_capture::is_digest(&profile.account_sha256)
            || profile.editor_config_sha256 != crate::encrypted::pairing_digest(&bytes)?
        {
            return Err(io::Error::other("paired profile does not match the encrypted library"));
        }
        let directory = crate::encrypted::config_object(&bytes)?;
        if !matches!(directory, crate::encrypted::Profile::Directory { .. }) {
            return Err(io::Error::other("paired sync requires an encrypted directory"));
        }
        let lease = Lease::acquire()?;
        let (library, binary) = profile.open_hardware(live)?;
        let home = config.parent().ok_or_else(|| io::Error::other("missing profile directory"))?;
        if !path.starts_with(home) || config != Path::new("/home/root/weft/cloud.json") {
            return Err(io::Error::other("paired profiles must stay with the installed encrypted library"));
        }
        crate::native_capture::check_replica_state_roots(home, &profile.working_library)?;
        Ok(Self { profile, file, directory, library, binary, lease })
    }
}

pub(crate) fn check_installed(path: &Path, config: &Path, live: &Path) -> io::Result<()> {
    let installed = Installation::verify(path, config, live)?;
    let home = config.parent().ok_or_else(|| io::Error::other("missing profile directory"))?;
    let deployment = path.parent().ok_or_else(|| io::Error::other("missing paired deployment"))?;
    if deployment.parent() != Some(home.join("paired").as_path())
        || !deployment.file_name().and_then(|id| id.to_str()).is_some_and(crate::native_capture::uuid)
        || path != deployment.join("profile.json")
    {
        return Err(io::Error::other("invalid paired deployment"));
    }
    installed.directory.check_installed_pairing(home, live, &serde_json::to_vec(&installed.profile)?)?;
    installed.library.check_roots()
}

impl Peer {
    pub(crate) async fn open(
        path: &Path,
        config: &Path,
        live: &Path,
        activation: Activation,
    ) -> io::Result<crate::encrypted::EnrollmentSet> {
        let Installation { profile, file, directory, library, binary, lease } =
            Installation::verify(path, config, live)?;
        let mut books = crate::encrypted::open(config, live, &file, directory)?;
        let (receipt, binding) = books.pairing_receipt(&serde_json::to_vec(&profile)?)?;
        let new = match private_config(&receipt) {
            Ok((_, bytes)) if bytes == binding.as_bytes() => false,
            Err(e) if e.kind() == io::ErrorKind::NotFound && matches!(activation, Activation::Install) => {
                profile.seed.verify(&profile.working_library, live)?;
                true
            }
            _ => return Err(io::Error::other("paired sync requires a verified installation")),
        };
        if !matches!(activation, Activation::Start) {
            books.verify_directory().await?;
            if new {
                crate::store::install_new_file(&receipt, binding.as_bytes(), 0o600, || library.check_roots())?;
            }
        }
        books.peer = Some(Arc::new(Self {
            library,
            account: profile.account_sha256,
            binary,
            lease,
            session: Mutex::default(),
            editor: Arc::new(watch::Sender::new(EditorState::default())),
            worker_controls: Arc::new(watch::Sender::new(None)),
            requested: Notify::new(),
        }));
        Ok(books)
    }

    pub(crate) fn attach(self: &Arc<Self>, editor: &crate::server::AppState) -> crate::server::AppState {
        let front = editor.dbus.as_ref().expect("paired editor bus").connection();
        let events = editor.events.clone();
        self.clone().run(front.clone(), move || {
            let _ = events.send(crate::watch::Change::Directory);
        });
        crate::server::AppState {
            store: crate::store::Store::new(self.library.working.clone()).with_stock_index(),
            dbus: None,
            events: tokio::sync::broadcast::channel(1).0,
            ..editor.clone()
        }
    }

    pub(crate) fn request(&self) {
        self.requested.notify_one();
    }

    pub(crate) fn set_protocol_flag(&self, editor: Editor, order: u32, flag: u32) {
        self.editor
            .send_if_modified(|state| state.select(editor) && state.record_flag(order, flag));
        self.request();
    }

    pub(crate) async fn control(
        &self,
        editor: Editor,
        order: u32,
        control: StockControl,
        worker: Option<WorkerControls>,
    ) -> Result<(), Error> {
        if matches!(
            control,
            StockControl::DiskSpace(_) | StockControl::Network(_)
        ) {
            self.editor.send_if_modified(|state| {
                if !state.select(editor) {
                    return false;
                }
                match control {
                    StockControl::DiskSpace(bytes)
                        if state
                            .disk_space
                            .is_none_or(|(previous, _)| order > previous) =>
                    {
                        state.disk_space = Some((order, bytes));
                    }
                    StockControl::Network(available)
                        if state.network.is_none_or(|(previous, _)| order > previous) =>
                    {
                        state.network = Some((order, available));
                    }
                    _ => return false,
                }
                true
            });
            self.request();
            return Ok(());
        }
        // Use this worker's private connection even while Execute or shutdown
        // is awaiting its reply. A later worker owns a different connection.
        if let Some(target) = worker.filter(|target| target.editor == editor) {
            let current =
                self.editor.borrow().process.as_ref() == Some(&editor) && editor.is_running();
            if current {
                let stock =
                    Proxy::new(&target.connection, target.owner.as_str(), PATH, INTERFACE).await?;
                tokio::time::timeout(CALL_TIMEOUT, control.send(&stock)).await??;
            }
        }
        Ok(())
    }

    pub(crate) fn worker_controls(&self) -> Option<WorkerControls> {
        self.worker_controls.borrow().clone()
    }

    pub(crate) fn handoff(&self, editor: Editor, order: u32, auth: Auth) -> io::Result<()> {
        let approved = auth.0 && account_fingerprint(&auth.1).as_deref() == Some(&self.account);
        self.editor.send_if_modified(|state| {
            state.select(editor) && state.record_auth(order, approved.then_some(auth))
        });
        self.request();
        if approved {
            Ok(())
        } else {
            Err(io::Error::other(
                "stock sign-in does not match the paired account",
            ))
        }
    }

    // Starting or parking the stock worker may take longer than a tablet
    // save. Leave that work on the broker task and let the editor continue.
    pub(crate) fn project(&self) -> io::Result<Projection<'_>> {
        let session = self.session.try_lock().map_err(|_| io::ErrorKind::WouldBlock)?;
        if session.failed {
            return Err(io::Error::other("stock worker did not stop cleanly"));
        }
        if session.recheck {
            return Err(io::Error::other("stock files require revalidation"));
        }
        if session.active.is_some() {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        self.library.check_roots()?;
        let state = self.editor.borrow();
        let admission = state
            .process
            .clone()
            .map(|process| ObservationAdmission {
                editor: self.editor.clone(),
                process,
                auth_scope: state.auth_scope,
                protocol_scope: state.protocol_scope,
            })
            .filter(|admission| admission.matches(&state))
            .ok_or_else(|| {
                io::Error::new(io::ErrorKind::WouldBlock, "stock editor handoff is pending")
            })?;
        Ok(Projection { session, admission })
    }

    fn run(self: Arc<Self>, front: Connection, scan: impl Fn() + Send + Sync + 'static) {
        tokio::spawn(async move {
            let mut poll = tokio::time::interval(POLL);
            poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let owner_proxy = match fdo::DBusProxy::new(&front).await {
                Ok(proxy) => proxy,
                Err(_) => return,
            };
            let mut owners = match owner_proxy.receive_name_owner_changed().await {
                Ok(owners) => owners,
                Err(_) => return,
            };
            let observer = self.clone();
            tokio::spawn(async move {
                while let Some(signal) = owners.next().await {
                    let Ok(args) = signal.args() else { continue };
                    if args.new_owner().is_none()
                        && observer.editor.send_if_modified(|state| {
                            if state.process.as_ref().is_some_and(|editor| {
                                editor.sender.as_str() == args.name().as_str()
                            }) {
                                *state = EditorState::default();
                                true
                            } else {
                                false
                            }
                        })
                    {
                        observer.request();
                    }
                }
            });
            loop {
                // Only this task starts and stops workers. No scan may
                // touch the private library until shutdown has completed.
                let completion = async {
                    let mut session = self.session.lock().await;
                    if let Some(status) = session.active.as_mut().and_then(|a| a.status.as_mut()) {
                        return status.await.unwrap_or(None);
                    }
                    drop(session);
                    std::future::pending().await
                };
                tokio::select! {
                    biased;
                    ended = completion => {
                        let stopped = self.session.lock().await.stop(&self.library, ended).await;
                        if stopped.is_err() {
                            return;
                        }
                        scan();
                        continue;
                    }
                    _ = poll.tick() => {
                        if self.editor.borrow().auth.is_none() {
                            let _ = front.emit_signal(None::<&str>, PATH, INTERFACE, "requestTokenRefresh", &()).await;
                        }
                    }
                    _ = self.requested.notified() => (),
                }
                if self.sync(&front, &scan).await.is_err() {
                    // Qt and transport errors can include token-bearing bodies.
                    eprintln!("paired sync: stock request failed");
                }
            }
        });
    }

    async fn sync(&self, front: &Connection, scan: &(impl Fn() + Sync)) -> Result<(), Error> {
        let mut session = self.session.lock().await;
        if session.failed || session.retry_after.is_some_and(|t| tokio::time::Instant::now() < t) {
            return Ok(());
        }
        if session.recheck {
            session.validate(&self.library).await;
            if session.recheck {
                return Ok(());
            }
        }
        session.retry_after = None;
        let state = self.editor.borrow().clone();
        let (Some(editor), Some(_), Some(flag)) =
            (state.process.clone(), state.auth.as_ref(), state.flag)
        else {
            session.stop(&self.library, None).await?;
            return Ok(());
        };
        let owner = fdo::DBusProxy::new(front).await?;
        let current_editor = owner
            .get_connection_unix_process_id(editor.sender.as_ref().into())
            .await
            .is_ok_and(|pid| pid == editor.pid)
            && editor.is_running();
        if !current_editor
            || session
                .active
                .as_ref()
                .is_some_and(|active| active.editor != editor || !active.admission.current())
        {
            session.stop(&self.library, None).await?;
            if !current_editor {
                self.editor.send_if_modified(|state| {
                    if state.process.as_ref() != Some(&editor) {
                        return false;
                    }
                    *state = EditorState::default();
                    true
                });
                return Ok(());
            }
        }
        let admission = ObservationAdmission {
            editor: self.editor.clone(),
            process: editor.clone(),
            auth_scope: state.auth_scope,
            protocol_scope: state.protocol_scope,
        };
        // A successful reply and a timeout both leave a generation to inspect.
        // The first run also scans any generation left by a daemon restart.
        if let Some(active) = session.active.as_mut() {
            if active.status.is_some() {
                let stock =
                    Proxy::new(&active.connection, active.owner.as_str(), PATH, INTERFACE).await?;
                tokio::time::timeout(CALL_TIMEOUT, active.environment.apply(&stock, &admission))
                    .await??;
            } else {
                session.stop(&self.library, None).await?;
            }
            return Ok(());
        }
        if !session.has_capture() {
            // Remember the request that arrived before the scan. A failed
            // batch also needs a scan, but must wait for the next request.
            session.requested = true;
            scan();
            return Ok(());
        }
        if !crate::stock_service_excluded() {
            return Err(io::Error::other("stock system unit is not held").into());
        }
        session.captured = None;
        session.requested = false;
        let (mut worker, connection) =
            Worker::start(&self.library, &self.lease, &self.binary).await?;
        // From spawn until Active takes ownership, any failure must reap
        // both children before a scan may touch their private generation.
        session.failed = true;
        let prepared = async {
            let owner = worker.owner(&connection, &self.library, &self.lease, &self.binary).await?;
            let proxy = Proxy::new(&connection, owner.as_str(), PATH, INTERFACE).await?;
            let refreshes = proxy.receive_signal("requestTokenRefresh").await?;
            Ok::<_, Error>((owner, refreshes))
        }.await;
        let (owner, mut refreshes) = match prepared {
            Ok(pair) => pair,
            Err(error) => {
                worker.stop(true).await?;
                session.failed = false;
                return Err(error);
            }
        };
        let front = front.clone();
        let refresh = tokio::spawn(async move {
            while refreshes.next().await.is_some() {
                let _ = front
                    .emit_signal(None::<&str>, PATH, INTERFACE, "requestTokenRefresh", &())
                    .await;
            }
        });
        session.active = Some(Active {
            worker,
            connection,
            owner,
            editor: editor.clone(),
            admission: admission.clone(),
            controls: self.worker_controls.clone(),
            environment: Environment::default(),
            dispatched: false,
            status: None,
            refresh,
        });
        session.failed = false;
        let active = session.active.as_mut().expect("stock worker started");
        let connection = active.connection.clone();
        let owner = active.owner.clone();
        let request = tokio::time::timeout(CALL_TIMEOUT, async {
            let proxy = Proxy::new(&connection, owner.as_str(), PATH, INTERFACE).await?;
            admission.require_current()?;
            proxy.call::<_, _, ()>("setProtocolFlag", &(flag,)).await?;
            let network = active.environment.apply(&proxy, &admission).await?;
            let statuses = proxy.receive_all_signals().await?;
            self.worker_controls.send_replace(Some(WorkerControls {
                connection: connection.clone(),
                owner: owner.clone(),
                editor: editor.clone(),
            }));
            active.dispatched = true;
            let (signals, ack) = execute(&proxy, statuses).await?;
            Ok::<_, Error>((signals, ack, network))
        })
        .await;
        let Ok(Ok((statuses, acknowledged, network))) = request else {
            session.stop(&self.library, None).await?;
            return Err(io::Error::other("stock did not accept the request").into());
        };
        active.status = Some(tokio::spawn(batch_status(
            statuses, acknowledged, network, Duration::from_secs(90),
        )));
        Ok(())
    }
}

impl Session {
    fn has_capture(&self) -> bool {
        self.captured.as_ref().is_some_and(ObservationAdmission::current)
    }

    fn has_baseline(&self) -> bool {
        self.baseline.as_ref().is_some_and(ObservationAdmission::current)
    }

    // No capture until validation succeeds. A transient file error can
    // clear on the next poll, and a closed bus cannot cause a spawn loop.
    async fn validate(&mut self, library: &Library) {
        self.recheck = true;
        self.recheck = library.revalidate().await.is_err();
        self.retry_after = Some(tokio::time::Instant::now() + POLL);
        if self.recheck {
            eprintln!("paired sync: waiting for a valid stock library after interruption");
        } else {
            eprintln!("paired sync: interrupted stock batch, scanning before retry");
        }
    }

    async fn stop(&mut self, library: &Library, batch_ended: Option<i32>) -> io::Result<()> {
        if self.failed {
            return Err(io::Error::other(
                "stock writer did not reach a verified checkpoint",
            ));
        }
        let has_baseline = self.has_baseline();
        if let Some(active) = self.active.as_mut() {
            // A worker parked before dispatch has no accepted batch to
            // interrupt. Its private files still go through the next scan.
            let stopped = active.worker.stop(!active.dispatched || batch_ended.is_some()).await;
            match stopped {
                Err(error) => {
                    eprintln!("paired sync: could not verify stock shutdown ({error})");
                    self.failed = true;
                    return Err(error);
                }
                Ok(Shutdown::Interrupted) => {
                    // Both processes exited, but we have no result for this
                    // batch. Treat the on-disk copy exactly like a cold start.
                    self.active = None;
                    self.captured = None;
                    self.baseline = None;
                    self.requested = false;
                    self.validate(library).await;
                    return Ok(());
                }
                Ok(Shutdown::Parked) => {}
            }
            if !has_baseline && batch_ended == Some(1) && active.admission.current() {
                match library.sync_previous_index() {
                    Ok(()) => self.baseline = Some(active.admission.clone()),
                    Err(error) => eprintln!("paired sync: stock index is unavailable ({error})"),
                }
            }
            self.active = None;
        }
        Ok(())
    }
}

pub(crate) async fn editor_sender(
    connection: &Connection,
    sender: &zbus::names::UniqueName<'_>,
) -> Option<Editor> {
    let verify = async {
        let bus = fdo::DBusProxy::new(connection).await.ok()?;
        let pid = bus
            .get_connection_unix_process_id(sender.clone().into())
            .await
            .ok()?;
        let editor = tokio::process::Command::new("/usr/bin/systemctl")
            .args(["show", "--property=MainPID", "--value", "xochitl.service"])
            .kill_on_drop(true)
            .output()
            .await
            .ok()?;
        if pid <= 1
            || !editor.status.success()
            || std::str::from_utf8(&editor.stdout)
                .ok()?
                .trim()
                .parse::<u32>()
                .ok()?
                != pid
        {
            return None;
        }
        let actual = fs::metadata(format!("/proc/{pid}/exe")).ok()?;
        let expected = fs::metadata("/usr/bin/xochitl").ok()?;
        if actual.dev() != expected.dev() || actual.ino() != expected.ino() {
            return None;
        }
        Some(Editor {
            sender: sender.to_owned().into(),
            pid,
            started: process_start(pid)?,
        })
    };
    tokio::time::timeout(CALL_TIMEOUT, verify)
        .await
        .ok()
        .flatten()
}

fn process_start(pid: u32) -> Option<u64> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    stat.rsplit_once(')')?
        .1
        .split_whitespace()
        .nth(19)?
        .parse()
        .ok()
}

fn account_fingerprint(token: &[u8]) -> Option<String> {
    if token.len() > 65_536 {
        return None;
    }
    let mut fields = token.split(|byte| *byte == b'.');
    fields.next().filter(|field| !field.is_empty())?;
    let payload = fields.next()?;
    fields.next().filter(|field| !field.is_empty())?;
    if fields.next().is_some() {
        return None;
    }
    // Only bind the handoff to the opted-in account. Stock authenticates the token.
    let claims: serde_json::Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()?;
    let user = claims.pointer("/auth0-profile/UserID")?.as_str()?;
    (!user.is_empty()).then(|| crate::store::sha256_hex(user.as_bytes()))
}
