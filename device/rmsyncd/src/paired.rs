use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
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
    stock_worker::{Lease, Library, Worker},
};

pub(crate) type Auth = (bool, Vec<u8>, ((i32,), String));
type Error = Box<dyn std::error::Error + Send + Sync>;
const PATH: &str = "/Synchronizer";
const INTERFACE: &str = "no.remarkable.sync.Synchronizer";
const CALL_TIMEOUT: Duration = Duration::from_secs(3);

fn read_private_config(path: &Path) -> io::Result<Vec<u8>> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let info = file.metadata()?;
    if path.canonicalize()? != path
        || !info.is_file()
        || info.uid() != 0
        || info.mode() & 0o077 != 0
        || info.nlink() != 1
    {
        return Err(io::Error::other(
            "paired sync requires a private root-owned configuration file",
        ));
    }
    let mut bytes = Vec::new();
    let mut input = file.take(16 * 1024 + 1);
    input.read_to_end(&mut bytes)?;
    if input.limit() == 0 {
        return Err(io::Error::other("paired configuration is too large"));
    }
    Ok(bytes)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Profile {
    pub working_library: PathBuf,
    pub state_dir: PathBuf,
    pub replica_token: String,
    account_sha256: String,
    stock_binary_sha256: String,
    editor_config_sha256: Option<String>,
    stock_library_identity: Option<(u64, u64)>,
    seed: Option<crate::native_capture::migration::StockSeed>,
}

impl Profile {
    pub(crate) fn load(path: &Path) -> Result<Self, Error> {
        let profile: Self = crate::cloud::config_object(&read_private_config(path)?)
            .map_err(|_| io::Error::other("invalid paired profile"))?;
        if !crate::cloud::ordinary_token(&profile.replica_token)
            || !crate::recovery::is_digest(&profile.account_sha256)
            || !crate::recovery::is_digest(&profile.stock_binary_sha256)
            || profile
                .editor_config_sha256
                .as_deref()
                .is_some_and(|hash| !crate::recovery::is_digest(hash))
        {
            return Err(io::Error::other(
                "paired profile is missing its account or firmware binding",
            )
            .into());
        }
        Ok(profile)
    }

    pub(crate) fn editor_config(&self, path: &Path) -> io::Result<crate::cloud::CloudConfig> {
        let bytes = read_private_config(path)?;
        if self
            .editor_config_sha256
            .as_ref()
            .is_some_and(|hash| *hash != crate::store::sha256_hex(&bytes))
        {
            return Err(io::Error::other("editor pairing does not match the paired profile"));
        }
        crate::cloud::parse_config(path, &bytes)
    }

    fn open_hardware(&self, live: &Path) -> io::Result<(Library, File)> {
        let binary = File::open("/usr/bin/rm-sync")?;
        let info = binary.metadata()?;
        if !info.is_file() || info.uid() != 0 || info.mode() & 0o022 != 0 {
            return Err(io::Error::other("untrusted stock binary"));
        }
        let mut bytes = (&binary).take(64 << 20);
        let mut hash = Sha256::new();
        io::copy(&mut bytes, &mut hash)?;
        if bytes.limit() == 0 || hex::encode(hash.finalize()) != self.stock_binary_sha256 {
            return Err(io::Error::other("stock binary does not match paired profile"));
        }
        let library = Library::open(&self.working_library, live)?;
        if let Some(identity) = self.stock_library_identity {
            if library.recovery_identity()? != identity {
                return Err(io::Error::other("stock library does not match the paired profile"));
            }
        }
        Ok((library, binary))
    }

    pub(crate) async fn check(
        &self,
        live: &Path,
        config_path: &Path,
        require_seed: bool,
    ) -> Result<(), Error> {
        let config = self.editor_config(config_path)?;
        let (library, _) = self.open_hardware(live)?;
        let editor_state = config_path
            .parent()
            .filter(|dir| !dir.as_os_str().is_empty())
            .ok_or_else(|| io::Error::other("editor pairing requires an absolute state directory"))?;
        library.verify_replica_separation(live, &self.working_library, editor_state, &self.state_dir)?;
        if require_seed {
            if self.editor_config_sha256.is_none() || self.stock_library_identity.is_none() {
                return Err(io::Error::other(
                    "first activation requires the editor pairing digest and stock library identity",
                )
                .into());
            }
            self.seed
                .as_ref()
                .ok_or_else(|| io::Error::other("first activation requires a verified stock seed"))?
                .verify(&self.working_library, live)?;
        }
        let replica = crate::cloud::CloudConfig {
            url: config.url.clone(),
            token: self.replica_token.clone(),
        };
        crate::cloud::check_paired_observations(
            &self.state_dir,
            &library,
            &self.account_sha256,
            &replica,
        )?;
        crate::cloud::verify_paired_credentials(&config, &self.replica_token).await
    }

    pub(crate) async fn attach(
        self,
        peer: Arc<Peer>,
        editor: crate::server::AppState,
        config: crate::cloud::CloudConfig,
        state_path: PathBuf,
    ) -> Result<notify::RecommendedWatcher, Error> {
        let front = editor
            .dbus
            .as_ref()
            .ok_or_else(|| io::Error::other("editor bus is missing"))?
            .connection()
            .clone();
        let stock = crate::server::AppState {
            store: crate::store::Store::new(self.working_library),
            dbus: None,
            events: tokio::sync::broadcast::channel(256).0,
            firmware: editor.firmware.clone(),
            model: editor.model.clone(),
            templates_dir: editor.templates_dir.clone(),
        };
        let watcher = crate::watch::start(stock.clone())?;
        let replica = crate::cloud::CloudConfig {
            url: config.url.clone(),
            token: self.replica_token,
        };
        crate::cloud::spawn_paired(
            (editor, config, state_path),
            (stock, replica, self.state_dir.join("cloud-state.json")),
            peer.clone(),
        )
        .await?;
        peer.run(front);
        Ok(watcher)
    }
}

pub(crate) struct Peer {
    pub library: Library,
    pub(crate) account: String,
    binary: File,
    lease: Lease,
    session: Mutex<Session>,
    editor: Arc<watch::Sender<EditorState>>,
    pub(crate) recovery_held: Arc<AtomicBool>,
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

    pub(crate) async fn revoked(&self) {
        let _ = self
            .editor
            .subscribe()
            .wait_for(|state| !self.matches(state))
            .await;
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
mod tests {
    use super::*;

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
    captured: Option<ObservationAdmission>,
    baseline: Option<ObservationAdmission>,
}

pub(crate) struct Projection<'a> {
    session: MutexGuard<'a, Session>,
    pub(crate) admission: ObservationAdmission,
}

impl Projection<'_> {
    pub(crate) fn needs_capture(&self) -> bool {
        !self.session.has_capture()
    }

    // A failed or cancelled installation must revoke the previous scan.
    pub(crate) fn begin_capture(&mut self) {
        self.session.captured = None;
    }

    pub(crate) fn captured(&mut self) {
        self.session.captured = self.admission.current().then(|| self.admission.clone());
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
    credentials_order: Option<u32>,
    disk_order: Option<u32>,
    network_order: Option<u32>,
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

impl Active {
    async fn refresh_credentials(
        credentials_order: &mut Option<u32>,
        stock: &Proxy<'_>,
        admission: &ObservationAdmission,
    ) -> Result<(), Error> {
        let (order, auth) = {
            let state = admission.editor.borrow();
            if !admission.matches(&state) {
                return Err(io::Error::other("editor handoff changed").into());
            }
            let order = state.credentials_order;
            if Some(order) == *credentials_order {
                return Ok(());
            }
            (order, state.auth.clone().expect("admitted credentials"))
        };
        tokio::time::timeout(
            CALL_TIMEOUT,
            stock.call::<_, _, ()>("authTokenChanged", &(auth,)),
        )
        .await??;
        *credentials_order = Some(order);
        Ok(())
    }

    async fn apply_environment(
        &mut self,
        state: &EditorState,
        admission: &ObservationAdmission,
    ) -> Result<(), Error> {
        let stock = Proxy::new(&self.connection, self.owner.as_str(), PATH, INTERFACE).await?;
        Self::refresh_credentials(&mut self.credentials_order, &stock, admission).await?;
        if let Some((order, available)) = state
            .disk_space
            .filter(|(order, _)| Some(*order) != self.disk_order)
        {
            admission.require_current()?;
            tokio::time::timeout(
                CALL_TIMEOUT,
                StockControl::DiskSpace(available).send(&stock),
            )
            .await??;
            self.disk_order = Some(order);
        }
        if let Some((order, available)) = state
            .network
            .filter(|(order, _)| Some(*order) != self.network_order)
        {
            admission.require_current()?;
            tokio::time::timeout(CALL_TIMEOUT, StockControl::Network(available).send(&stock))
                .await??;
            self.network_order = Some(order);
        }
        Ok(())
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

impl Peer {
    pub(crate) fn open(profile: &Profile, live: &Path) -> io::Result<Self> {
        let (library, binary) = profile.open_hardware(live)?;
        Ok(Self {
            library,
            account: profile.account_sha256.clone(),
            binary,
            lease: Lease::acquire()?,
            session: Mutex::default(),
            editor: Arc::new(watch::Sender::new(EditorState::default())),
            recovery_held: Arc::new(AtomicBool::new(false)),
            worker_controls: Arc::new(watch::Sender::new(None)),
            requested: Notify::new(),
        })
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

    pub(crate) async fn wait_for_editor(&self) {
        let _ = self
            .editor
            .subscribe()
            .wait_for(|state| {
                state.auth.is_some()
                    && state.flag.is_some()
                    && state.process.as_ref().is_some_and(Editor::is_running)
            })
            .await;
    }

    // A relay pass can transfer several pages and assets under one writer
    // boundary. The stock worker resumes only after the pass releases it.
    pub(crate) async fn project(&self) -> io::Result<Projection<'_>> {
        let mut session = self.session.lock().await;
        if session
            .active
            .as_ref()
            .and_then(|active| active.status.as_ref())
            .is_some_and(|status| !status.is_finished())
        {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "stock sync is still running",
            ));
        }
        session.stop(&self.library).await?;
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

    pub(crate) fn run(self: Arc<Self>, front: Connection) {
        tokio::spawn(async move {
            let mut poll = tokio::time::interval(Duration::from_secs(30));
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
                tokio::select! {
                    _ = poll.tick() => {
                        if self.editor.borrow().auth.is_none() {
                            let _ = front.emit_signal(None::<&str>, PATH, INTERFACE, "requestTokenRefresh", &()).await;
                        }
                    }
                    _ = self.requested.notified() => (),
                }
                if self.sync(&front).await.is_err() {
                    // Qt and transport errors can include token-bearing bodies.
                    eprintln!("paired sync: stock request failed");
                }
            }
        });
    }

    async fn sync(&self, front: &Connection) -> Result<(), Error> {
        let mut session = self.session.lock().await;
        if session.failed || self.recovery_held.load(Ordering::Acquire) {
            return Ok(());
        }
        let state = self.editor.borrow().clone();
        let (Some(editor), Some(_), Some(flag)) =
            (state.process.clone(), state.auth.as_ref(), state.flag)
        else {
            session.stop(&self.library).await?;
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
            session.stop(&self.library).await?;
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
            if active
                .status
                .as_ref()
                .is_some_and(|status| !status.is_finished())
            {
                active.apply_environment(&state, &admission).await?;
            }
            return Ok(());
        }
        if !session.has_capture() {
            return Ok(());
        }
        if !crate::stock_service_excluded() {
            return Err(io::Error::other("stock system unit is not held").into());
        }
        session.captured = None;
        let (worker, connection, owner) =
            Worker::start(&self.library, &self.lease, &self.binary).await?;
        let proxy = Proxy::new(&connection, owner.as_str(), PATH, INTERFACE).await?;
        let mut refreshes = proxy.receive_signal("requestTokenRefresh").await?;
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
            credentials_order: None,
            disk_order: None,
            network_order: None,
            dispatched: false,
            status: None,
            refresh,
        });
        let active = session.active.as_mut().expect("stock worker started");
        let connection = active.connection.clone();
        let owner = active.owner.clone();
        let proxy = Proxy::new(&connection, owner.as_str(), PATH, INTERFACE).await?;
        let request = tokio::time::timeout(CALL_TIMEOUT, async {
            admission.require_current()?;
            proxy.call::<_, _, ()>("setProtocolFlag", &(flag,)).await?;
            active.apply_environment(&state, &admission).await?;
            let statuses = proxy.receive_signal("syncStatusChanged").await?;
            let work = (
                Vec::<String>::new(),
                Vec::<String>::new(),
                Vec::<String>::new(),
                false,
            );
            loop {
                Active::refresh_credentials(&mut active.credentials_order, &proxy, &admission)
                    .await?;
                let latest = self.editor.borrow();
                if !admission.matches(&latest) {
                    return Err(io::Error::other("editor handoff changed").into());
                }
                if active.credentials_order == Some(latest.credentials_order) {
                    break;
                }
            }
            self.worker_controls.send_replace(Some(WorkerControls {
                connection: connection.clone(),
                owner: owner.clone(),
                editor: editor.clone(),
            }));
            active.dispatched = true;
            let ack = proxy.call_method("execute", &(work,)).await?;
            Ok::<_, Error>((statuses, ack.recv_position()))
        })
        .await;
        let Ok(Ok((mut statuses, acknowledged))) = request else {
            session.stop(&self.library).await?;
            return Err(io::Error::other("stock did not accept the request").into());
        };
        active.status = Some(tokio::spawn(async move {
            let ended = tokio::time::timeout(Duration::from_secs(90), async {
                while let Some(message) = statuses.next().await {
                    if message.recv_position() <= acknowledged {
                        continue;
                    }
                    let Ok(((status,), _)) = message.body().deserialize::<((i32,), String)>()
                    else {
                        continue;
                    };
                    // The firmware reports 0 while syncing, then 1 for
                    // success or 2–9 for an aborted or failed batch. A
                    // terminal error still lets us park and inspect the files.
                    if (1..=9).contains(&status) {
                        if status != 1 {
                            eprintln!("paired sync: stock batch ended with status {status}");
                        }
                        return Some(status);
                    }
                }
                None
            })
            .await
            .unwrap_or(None);
            if ended.is_none() {
                eprintln!("paired sync: stock batch ended without reporting completion");
            }
            ended
        }));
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

    async fn stop(&mut self, library: &Library) -> io::Result<()> {
        if self.failed {
            return Err(io::Error::other(
                "stock writer did not reach a verified checkpoint",
            ));
        }
        let has_baseline = self.has_baseline();
        if let Some(active) = self.active.as_mut() {
            let batch_ended = match active.status.take() {
                Some(status) if status.is_finished() => status.await.unwrap_or(None),
                Some(status) => {
                    status.abort();
                    None
                }
                None => None,
            };
            // A worker parked before dispatch has no accepted batch to
            // interrupt. Its private files still go through the next scan.
            if let Err(error) = active.worker.stop(!active.dispatched || batch_ended.is_some()).await {
                eprintln!("paired sync: could not stop stock at a verified checkpoint ({error})");
                self.failed = true;
                return Err(error);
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
