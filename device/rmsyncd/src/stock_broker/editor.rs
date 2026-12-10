//! Bind the sync connection to the editor process running this session.

use std::{fs, io, sync::Arc, time::Duration};
use tokio::sync::{OnceCell, Semaphore};
use zbus::{fdo, message::Type, names::OwnedUniqueName, Connection, Message};

use super::{close_on_editor_departure, watch_name_owner, Executable, IFACE, PATH};

#[derive(Clone, Copy)]
pub(crate) struct EditorProcess {
    pid: u32,
    started: u64,
    image: Executable,
}

impl EditorProcess {
    pub(super) fn pid(self) -> u32 {
        self.pid
    }

    pub(crate) fn wrote_event(self, pid: i32) -> bool {
        u32::try_from(pid) == Ok(self.pid) && self.is_current()
    }

    pub(super) async fn current(image: Executable) -> io::Result<Self> {
        let result = tokio::process::Command::new("/usr/bin/systemctl")
            .args(["show", "--property=MainPID", "--value", "xochitl.service"])
            .kill_on_drop(true)
            .output()
            .await?;
        let pid = result
            .status
            .success()
            .then(|| {
                std::str::from_utf8(&result.stdout)
                    .ok()?
                    .trim()
                    .parse::<u32>()
                    .ok()
            })
            .flatten()
            .filter(|pid| *pid > 1)
            .ok_or_else(|| io::Error::other("Xochitl has no running main process"))?;
        Self::pin(pid, image)
    }

    pub(super) fn pin(pid: u32, image: Executable) -> io::Result<Self> {
        let process = Self {
            pid,
            started: start_time(pid)?,
            image,
        };
        if !process.is_current() {
            return Err(io::Error::other("unexpected Xochitl process"));
        }
        Ok(process)
    }

    #[cfg(test)]
    pub(crate) fn fixture() -> Self {
        Self::pin(
            std::process::id(),
            Executable::at(std::path::Path::new("/proc/self/exe")).unwrap(),
        )
        .unwrap()
    }

    pub(crate) fn invocation(self) -> Option<String> {
        let path = format!("/proc/{}/environ", self.pid);
        let data = fs::read(path).ok()?;
        let id = data
            .split(|byte| *byte == 0)
            .find_map(|field| field.strip_prefix(b"INVOCATION_ID="))?;
        if id.len() != 32 || !id.iter().all(u8::is_ascii_hexdigit) || !self.is_current() {
            return None;
        }
        String::from_utf8(id.to_vec()).ok()
    }

    pub(crate) fn is_current(self) -> bool {
        start_time(self.pid).is_ok_and(|start| start == self.started)
            && Executable::at(std::path::Path::new(&format!("/proc/{}/exe", self.pid)))
                .is_ok_and(|image| image == self.image)
    }

    pub(super) async fn watch(self, front: Connection, admission: Arc<Semaphore>) {
        while !admission.is_closed() {
            if !self.is_current() {
                admission.close();
                let _ = front.close().await;
                return;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }
}

fn start_time(pid: u32) -> io::Result<u64> {
    let stat = fs::read(format!("/proc/{pid}/stat"))?;
    // The process name can contain whitespace and parentheses.
    stat.rsplit(|byte| *byte == b')')
        .next()
        .and_then(|fields| {
            fields
                .split(|byte| byte.is_ascii_whitespace())
                .filter(|field| !field.is_empty())
                .nth(19)
        })
        .and_then(|start| std::str::from_utf8(start).ok()?.parse().ok())
        .ok_or_else(|| io::Error::other("invalid Xochitl process identity"))
}

pub(super) struct EditorPeer {
    pub(super) pinned: OnceCell<OwnedUniqueName>,
    process: EditorProcess,
}

impl EditorPeer {
    pub(super) fn discover(process: EditorProcess) -> Self {
        Self {
            pinned: OnceCell::new(),
            process,
        }
    }

    pub(super) fn destination(&self) -> Option<&OwnedUniqueName> {
        self.pinned.get().filter(|_| self.process.is_current())
    }

    pub(super) fn process(&self) -> EditorProcess {
        self.process
    }

    pub(super) async fn authorize(
        &self,
        front: &Connection,
        request: &Message,
        admission: &Arc<Semaphore>,
    ) -> fdo::Result<()> {
        let denied = || fdo::Error::AccessDenied("unexpected editor sync peer".into());
        let header = request.header();
        let sender: OwnedUniqueName = header.sender().ok_or_else(denied)?.to_owned().into();
        let matches = |peer: &OwnedUniqueName| peer.as_str() == sender.as_str();
        if admission.is_closed() {
            return Err(denied());
        }
        if let Some(peer) = self.pinned.get() {
            return (matches(peer) && self.process.is_current())
                .then_some(())
                .ok_or_else(denied);
        }
        let process = self.process;
        let may_bind = candidate(request).ok_or_else(denied)?;
        let verified = async {
            let bus = fdo::DBusProxy::new(front).await?;
            let credentials = bus.get_connection_credentials((&sender).into()).await?;
            if credentials.unix_user_id() != Some(0)
                || credentials.process_id() != Some(process.pid)
                || !process.is_current()
            {
                return Err(denied());
            }
            if may_bind {
                let pinned = self
                    .pinned
                    .get_or_try_init(|| async {
                        let departure = watch_name_owner(front, sender.as_str()).await?;
                        if !bus.name_has_owner((&sender).into()).await?
                            || !process.is_current()
                            || admission.is_closed()
                        {
                            return Err(denied());
                        }
                        tokio::spawn(close_on_editor_departure(
                            front.clone(),
                            admission.clone(),
                            departure,
                        ));
                        Ok::<_, fdo::Error>(sender.clone())
                    })
                    .await?;
                return matches(pinned).then_some(()).ok_or_else(denied);
            }
            if self.pinned.get().is_some_and(|peer| !matches(peer)) {
                return Err(denied());
            }
            Ok(())
        };
        tokio::time::timeout(Duration::from_secs(2), verified)
            .await
            .map_err(|_| denied())?
    }
}

// The startup hints can reach stock, but cannot select the editor peer.
fn candidate(message: &Message) -> Option<bool> {
    let header = message.header();
    if message.message_type() != Type::MethodCall
        || header.path()?.as_str() != PATH
        || header.interface()?.as_str() != IFACE
    {
        return None;
    }
    let body = message.body();
    if body.len() > 65_536 || !body.data().fds().is_empty() {
        return None;
    }
    match (header.member()?.as_str(), body.signature()?.as_str()) {
        ("authTokenChanged", "(bay((i)s))" | "(bay(is))") | ("execute", "(asasasb)") => Some(true),
        ("networkAvailabilityChanged", "b")
        | ("setAvailableDiskSpace", "x")
        | ("setProtocolFlag", "u") => Some(false),
        _ => None,
    }
}
