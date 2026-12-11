use super::{EntryId, ExecuteRequest, Paths, StockControl, PATH};
use zbus::message::Header;
use zbus::{interface, Connection, SignalContext};

type AuthResult = (bool, Vec<u8>, ((i32,), String));
type ProgressStats = (i32, i32, f64, i32, i32, bool, i32);

#[derive(Default)]
pub(super) struct Synchronizer {
    #[cfg(target_os = "linux")]
    pub(super) peer: Option<std::sync::Arc<crate::paired::Peer>>,
}

impl Synchronizer {
    async fn stock_control(
        &self,
        conn: &Connection,
        header: &Header<'_>,
        control: StockControl,
    ) -> zbus::fdo::Result<()> {
        #[cfg(target_os = "linux")]
        if let Some(peer) = &self.peer {
            let worker = peer.worker_controls();
            let editor = authorize(conn, header).await?;
            return peer
                .control(editor, header.primary().serial_num().get(), control, worker)
                .await
                .map_err(|_| zbus::fdo::Error::Failed("stock sync control failed".into()));
        }
        let _ = (conn, header, control);
        // Weft-only mode has no stock worker or stock entry locks.
        Ok(())
    }
}

#[cfg(target_os = "linux")]
async fn authorize(
    conn: &Connection,
    header: &Header<'_>,
) -> zbus::fdo::Result<crate::paired::Editor> {
    if let Some(sender) = header.sender() {
        if let Some(editor) = crate::paired::editor_sender(conn, sender).await {
            return Ok(editor);
        }
    }
    Err(zbus::fdo::Error::AccessDenied(
        "editor sender required".into(),
    ))
}

#[interface(name = "no.remarkable.sync.Synchronizer")]
#[allow(dead_code)] // The editor discovers the available signals through introspection.
impl Synchronizer {
    #[zbus(name = "authTokenChanged")]
    async fn auth_token_changed(
        &self,
        result: AuthResult,
        #[zbus(connection)] conn: &Connection,
        #[zbus(header)] header: Header<'_>,
    ) -> zbus::fdo::Result<()> {
        #[cfg(target_os = "linux")]
        if let Some(peer) = &self.peer {
            let editor = authorize(conn, &header).await?;
            peer.handoff(editor, header.primary().serial_num().get(), result)
                .map_err(|error| zbus::fdo::Error::Failed(error.to_string()))?;
            return Ok(());
        }
        let _ = (result, conn, header);
        Ok(())
    }

    #[zbus(name = "execute")]
    async fn execute(
        &self,
        _request: ExecuteRequest,
        #[zbus(connection)] conn: &Connection,
        #[zbus(header)] header: Header<'_>,
    ) -> zbus::fdo::Result<()> {
        #[cfg(target_os = "linux")]
        if let Some(peer) = &self.peer {
            authorize(conn, &header).await?;
            // Editor requests describe the live library. Stock scans its own
            // reconciled library once the current checkpoint has been saved.
            peer.request();
            return Ok(());
        }
        let _ = (conn, header);
        Ok(())
    }

    #[zbus(name = "releaseEntryLock")]
    async fn release_entry_lock(
        &self,
        id: EntryId,
        #[zbus(connection)] conn: &Connection,
        #[zbus(header)] header: Header<'_>,
    ) -> zbus::fdo::Result<()> {
        self.stock_control(conn, &header, StockControl::ReleaseEntryLock(id))
            .await
    }

    #[zbus(name = "requestAbortAndCleanup")]
    async fn request_abort_and_cleanup(
        &self,
        #[zbus(connection)] conn: &Connection,
        #[zbus(header)] header: Header<'_>,
    ) -> zbus::fdo::Result<()> {
        self.stock_control(conn, &header, StockControl::AbortAndCleanup)
            .await
    }

    #[zbus(name = "setAvailableDiskSpace")]
    async fn set_available_disk_space(
        &self,
        available: i64,
        #[zbus(connection)] conn: &Connection,
        #[zbus(header)] header: Header<'_>,
    ) -> zbus::fdo::Result<()> {
        self.stock_control(conn, &header, StockControl::DiskSpace(available))
            .await
    }

    #[zbus(name = "setProtocolFlag")]
    async fn set_protocol_flag(
        &self,
        flag: u32,
        #[zbus(connection)] conn: &Connection,
        #[zbus(header)] header: Header<'_>,
    ) -> zbus::fdo::Result<()> {
        #[cfg(target_os = "linux")]
        if let Some(peer) = &self.peer {
            let editor = authorize(conn, &header).await?;
            peer.set_protocol_flag(editor, header.primary().serial_num().get(), flag);
            return Ok(());
        }
        let _ = (flag, conn, header);
        Ok(())
    }

    #[zbus(name = "networkAvailabilityChanged")]
    async fn network_availability_changed(
        &self,
        available: bool,
        #[zbus(connection)] conn: &Connection,
        #[zbus(header)] header: Header<'_>,
    ) -> zbus::fdo::Result<()> {
        self.stock_control(conn, &header, StockControl::Network(available))
            .await
    }

    #[zbus(name = "triggerReload")]
    async fn trigger_reload(
        &self,
        doc_id: &str,
        changed_paths: Vec<String>,
        #[zbus(connection)] conn: &Connection,
    ) -> zbus::fdo::Result<()> {
        emit_reload(conn, doc_id, &changed_paths)
            .await
            .map_err(|error| zbus::fdo::Error::Failed(error.to_string()))
    }

    #[zbus(signal, name = "documentFinished")]
    async fn document_finished(
        ctxt: &SignalContext<'_>,
        id: EntryId,
        paths: Paths,
        deleted_paths: Paths,
    ) -> zbus::Result<()>;

    #[zbus(signal, name = "documentProgress")]
    async fn document_progress(
        ctxt: &SignalContext<'_>,
        id: EntryId,
        progress: f64,
        direction: (i32,),
    ) -> zbus::Result<()>;

    #[zbus(signal, name = "pathsDeleted")]
    async fn paths_deleted(ctxt: &SignalContext<'_>, paths: Paths) -> zbus::Result<()>;

    #[zbus(signal, name = "inactiveEntriesChanged")]
    async fn inactive_entries_changed(
        ctxt: &SignalContext<'_>,
        ids: Vec<EntryId>,
    ) -> zbus::Result<()>;

    #[zbus(signal, name = "syncProgressChanged")]
    async fn sync_progress_changed(
        ctxt: &SignalContext<'_>,
        stats: ProgressStats,
    ) -> zbus::Result<()>;

    #[zbus(signal, name = "syncStatusChanged")]
    async fn sync_status_changed(
        ctxt: &SignalContext<'_>,
        status: (i32,),
        detail: &str,
    ) -> zbus::Result<()>;

    #[zbus(signal, name = "entryFailed")]
    async fn entry_failed(ctxt: &SignalContext<'_>, id: EntryId) -> zbus::Result<()>;

    #[zbus(signal, name = "requestTokenRefresh")]
    async fn request_token_refresh(ctxt: &SignalContext<'_>) -> zbus::Result<()>;

    #[zbus(signal, name = "updateRequired")]
    async fn update_required(ctxt: &SignalContext<'_>) -> zbus::Result<()>;
}

pub(super) async fn emit_reload(
    conn: &Connection,
    doc_id: &str,
    changed_paths: &[String],
) -> zbus::Result<()> {
    if changed_paths.is_empty() {
        return Ok(());
    }
    let ctxt = SignalContext::new(conn, PATH)?;
    let id = (doc_id.as_bytes().to_vec(),);
    let paths = (changed_paths
        .iter()
        .map(|path| path.as_bytes().to_vec())
        .collect(),);
    Synchronizer::document_finished(&ctxt, id, paths, (Vec::new(),)).await
}
