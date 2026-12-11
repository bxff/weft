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
use tokio::sync::{watch, Mutex, Notify};
use zbus::{fdo, names::OwnedUniqueName, Connection, Proxy};

use crate::stock_worker::{Lease, Library, Worker};

pub(crate) type Auth = (bool, Vec<u8>, ((i32,), String));
type Error = Box<dyn std::error::Error + Send + Sync>;
const PATH: &str = "/Synchronizer";
const INTERFACE: &str = "no.remarkable.sync.Synchronizer";
const CALL_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Profile {
    pub working_library: PathBuf,
    pub state_dir: PathBuf,
    pub replica_token: String,
    account_sha256: String,
    stock_binary_sha256: String,
}

impl Profile {
    pub(crate) fn load(path: &Path) -> Result<Self, Error> {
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
            return Err(
                io::Error::other("paired profile requires a private root-owned file").into(),
            );
        }
        let mut bytes = Vec::new();
        let mut input = file.take(16 * 1024 + 1);
        input.read_to_end(&mut bytes)?;
        if input.limit() == 0 {
            return Err(io::Error::other("paired profile is too large").into());
        }
        let profile: Self = serde_json::from_slice(&bytes)
            .map_err(|_| io::Error::other("invalid paired profile"))?;
        if profile.replica_token.is_empty()
            || profile.account_sha256.len() != 64
            || profile.stock_binary_sha256.len() != 64
        {
            return Err(io::Error::other(
                "paired profile is missing its account or firmware binding",
            )
            .into());
        }
        Ok(profile)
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
    account: String,
    binary: File,
    lease: Lease,
    session: Mutex<Session>,
    editor: Arc<watch::Sender<EditorState>>,
    pub(crate) recovery_held: Arc<AtomicBool>,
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
    flag: Option<u32>,
    flag_order: u32,
    ready: bool,
}

#[derive(Clone)]
pub(crate) struct ObservationAdmission {
    editor: Arc<watch::Sender<EditorState>>,
    process: Editor,
    auth_order: u32,
    flag_order: u32,
}

impl ObservationAdmission {
    fn matches(&self, state: &EditorState) -> bool {
        state.auth.is_some()
            && state.flag.is_some()
            && state.process.as_ref() == Some(&self.process)
            && state.auth_order == self.auth_order
            && state.flag_order == self.flag_order
            && self.process.is_running()
    }

    pub(crate) fn current(&self) -> bool {
        self.matches(&self.editor.borrow())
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

#[derive(Default)]
struct Session {
    active: Option<Active>,
    failed: bool,
}

struct Active {
    worker: Worker,
    connection: Connection,
    owner: OwnedUniqueName,
    editor: Editor,
    auth_order: u32,
    protocol_flag: Option<u32>,
    status: Option<tokio::task::JoinHandle<bool>>,
    refresh: tokio::task::JoinHandle<()>,
}

impl Drop for Active {
    fn drop(&mut self) {
        self.refresh.abort();
        if let Some(status) = &self.status {
            status.abort();
        }
    }
}

impl Peer {
    pub(crate) fn open(profile: &Profile, live: &Path) -> io::Result<Self> {
        let binary = File::open("/usr/bin/rm-sync")?;
        let info = binary.metadata()?;
        if !info.is_file() || info.uid() != 0 || info.mode() & 0o022 != 0 {
            return Err(io::Error::other("untrusted stock binary"));
        }
        let mut bytes = (&binary).take(64 << 20);
        let mut hash = Sha256::new();
        io::copy(&mut bytes, &mut hash)?;
        if bytes.limit() == 0 || hex::encode(hash.finalize()) != profile.stock_binary_sha256 {
            return Err(io::Error::other(
                "stock binary does not match paired profile",
            ));
        }
        Ok(Self {
            library: Library::open(&profile.working_library, live)?,
            account: profile.account_sha256.clone(),
            binary,
            lease: Lease::acquire()?,
            session: Mutex::default(),
            editor: Arc::new(watch::Sender::new(EditorState::default())),
            recovery_held: Arc::new(AtomicBool::new(false)),
            requested: Notify::new(),
        })
    }

    pub(crate) fn request(&self) {
        self.requested.notify_one();
    }

    pub(crate) fn set_protocol_flag(&self, editor: Editor, order: u32, flag: u32) {
        self.editor.send_if_modified(|state| {
            if !state.select(editor) || order <= state.flag_order {
                return false;
            }
            state.flag_order = order;
            state.flag = Some(flag);
            true
        });
        self.request();
    }

    pub(crate) fn handoff(&self, editor: Editor, order: u32, auth: Auth) -> io::Result<()> {
        let approved = auth.0 && account_fingerprint(&auth.1).as_deref() == Some(&self.account);
        self.editor.send_if_modified(|state| {
            if !state.select(editor) || order <= state.auth_order {
                return false;
            }
            state.auth_order = order;
            state.auth = approved.then_some(auth);
            state.ready &= approved;
            true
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

    pub(crate) async fn wait_ready(&self) {
        let _ = self.editor.subscribe().wait_for(|state| state.ready).await;
    }

    pub(crate) fn observation_scope(&self, relay_identity: &str) -> io::Result<String> {
        let (device, inode) = self.library.recovery_identity()?;
        Ok(crate::store::sha256_hex(
            format!("{relay_identity}:{}:{device}:{inode}", self.account).as_bytes(),
        ))
    }

    // A journal was created after a genuine successful stock batch. On a
    // restart, replay those observations before running any new stock work.
    pub(crate) async fn recover_observations(
        &self,
    ) -> io::Result<(impl Drop + '_, ObservationAdmission)> {
        let mut editor = self.editor.subscribe();
        let approved = |state: &EditorState| {
            state.auth.is_some()
                && state.flag.is_some()
                && state.process.as_ref().is_some_and(Editor::is_running)
        };
        loop {
            editor.wait_for(&approved).await.map_err(io::Error::other)?;
            let session = self.session.lock().await;
            if session.failed
                || session.active.is_some()
                || !self.recovery_held.load(Ordering::Acquire)
            {
                return Err(io::Error::other(
                    "cannot replay stock observations with an active writer",
                ));
            }
            let state = editor.borrow();
            if approved(&state) {
                let admission = ObservationAdmission {
                    editor: self.editor.clone(),
                    process: state.process.clone().expect("approved editor"),
                    auth_order: state.auth_order,
                    flag_order: state.flag_order,
                };
                return Ok((session, admission));
            }
        }
    }

    // A relay pass can transfer several pages and assets under one writer
    // boundary. The stock worker resumes only after the pass releases it.
    pub(crate) async fn project(&self) -> io::Result<impl Drop + '_> {
        let mut session = self.session.lock().await;
        let ready = {
            let state = self.editor.borrow();
            state.ready && state.process.as_ref().is_some_and(Editor::is_running)
        };
        if !ready
            || session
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
        session.stop().await?;
        if !self.editor.borrow().ready {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "stock sign-in changed",
            ));
        }
        Ok(session)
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
        let (Some(editor), Some(auth), Some(flag)) = (state.process, state.auth, state.flag) else {
            session.stop().await?;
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
                .is_some_and(|active| active.editor != editor)
        {
            session.stop().await?;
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
        if let Some(active) = session.active.as_mut() {
            if active
                .status
                .as_ref()
                .is_some_and(|status| !status.is_finished())
            {
                return Ok(());
            }
            if let Some(status) = active.status.take() {
                if !status.await.unwrap_or(false) {
                    session.stop().await?;
                }
            }
        }
        if session.active.is_none() {
            if !crate::stock_service_excluded() {
                return Err(io::Error::other("stock system unit is not held").into());
            }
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
                auth_order: 0,
                protocol_flag: None,
                status: None,
                refresh,
            });
        }
        let active = session.active.as_mut().expect("stock worker started");
        let proxy = Proxy::new(&active.connection, active.owner.as_str(), PATH, INTERFACE).await?;
        let request = tokio::time::timeout(CALL_TIMEOUT, async {
            let still_approved = |current: &EditorState| {
                current.process.as_ref() == Some(&editor)
                    && current.auth.is_some()
                    && current.auth_order == state.auth_order
                    && current.flag_order == state.flag_order
                    && editor.is_running()
            };
            if !still_approved(&self.editor.borrow()) {
                return Err(io::Error::other("editor handoff changed").into());
            }
            if Some(flag) != active.protocol_flag {
                proxy.call::<_, _, ()>("setProtocolFlag", &(flag,)).await?;
                active.protocol_flag = Some(flag);
            }
            if state.auth_order != active.auth_order {
                proxy.call::<_, _, ()>("authTokenChanged", &(auth,)).await?;
                active.auth_order = state.auth_order;
            }
            let statuses = proxy.receive_signal("syncStatusChanged").await?;
            self.editor.send_if_modified(|current| {
                if still_approved(current) && current.ready {
                    current.ready = false;
                    true
                } else {
                    false
                }
            });
            if !still_approved(&self.editor.borrow()) {
                return Err(io::Error::other("editor handoff changed").into());
            }
            let work = (
                Vec::<String>::new(),
                Vec::<String>::new(),
                Vec::<String>::new(),
                false,
            );
            let ack = proxy.call_method("execute", &(work,)).await?;
            Ok::<_, Error>((statuses, ack.recv_position()))
        })
        .await;
        let Ok(Ok((mut statuses, acknowledged))) = request else {
            session.stop().await?;
            return Err(io::Error::other("stock did not accept the request").into());
        };
        let editor_state = self.editor.clone();
        active.status = Some(tokio::spawn(async move {
            let synced = tokio::time::timeout(Duration::from_secs(90), async {
                while let Some(message) = statuses.next().await {
                    if message.recv_position() > acknowledged
                        && message
                            .body()
                            .deserialize::<((i32,), String)>()
                            .is_ok_and(|((status,), _)| status == 1)
                    {
                        return true;
                    }
                }
                false
            })
            .await
            .unwrap_or(false);
            if synced {
                editor_state.send_if_modified(|current| {
                    if current.process.as_ref() == Some(&editor)
                        && current.auth_order == state.auth_order
                        && current.flag_order == state.flag_order
                        && current.auth.is_some()
                        && editor.is_running()
                    {
                        current.ready = true;
                        true
                    } else {
                        false
                    }
                });
            }
            synced
        }));
        Ok(())
    }
}

impl Session {
    async fn stop(&mut self) -> io::Result<()> {
        if self.failed {
            return Err(io::Error::other(
                "stock writer did not reach a verified checkpoint",
            ));
        }
        if let Some(active) = self.active.as_mut() {
            if let Err(error) = active.worker.stop().await {
                self.failed = true;
                return Err(error);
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
