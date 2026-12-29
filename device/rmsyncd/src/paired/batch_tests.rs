// Run the real park/capture boundary with a private bus and a child that
// responds to SIGTERM like rm-sync. No vendor installation or cloud needed.
use super::*;
use std::os::unix::fs::PermissionsExt;
use tokio::process::Command;

async fn dispatch(peer: &Peer) -> Result<Option<Connection>, Error> {
    let Some((bus, address)) = crate::dbus::tests::private_bus().await else {
        return Ok(None);
    };
    let server = zbus::connection::Builder::address(address.as_str())?
        .build()
        .await?;
    let connection = zbus::connection::Builder::address(address.as_str())?
        .build()
        .await?;
    let owner = server.unique_name().unwrap().clone();
    let admission = peer.project()?.admission.clone();
    let editor = admission.process.clone();
    let mut stock = Command::new("sleep");
    stock.arg("60").kill_on_drop(true);
    let worker = Worker::spawn(stock, bus, tempfile::tempdir()?)?;
    let mut session = peer.session.lock().await;
    assert!(session.has_capture());
    session.captured = None;
    peer.worker_controls.send_replace(Some(WorkerControls {
        connection: connection.clone(),
        owner: owner.clone(),
        editor: editor.clone(),
    }));
    session.active = Some(Active {
        worker,
        connection,
        owner,
        editor,
        admission,
        controls: peer.worker_controls.clone(),
        environment: Environment::default(),
        dispatched: true,
        status: None,
        refresh: tokio::spawn(std::future::pending()),
    });
    Ok(Some(server))
}

fn fixture() -> Result<(tempfile::TempDir, Peer), Error> {
    let dir = tempfile::tempdir()?;
    let live = dir.path().join("editor");
    let stock = dir.path().join("working");
    fs::create_dir(&live)?;
    fs::create_dir(&stock)?;
    fs::set_permissions(&stock, fs::Permissions::from_mode(0o700))?;
    fs::write(stock.join(".tree"), b"previous index")?;
    let peer = Peer::stopped_for_test(&stock, &live)?;
    peer.test_baseline()?;
    peer.project()?.captured();
    Ok((dir, peer))
}

#[tokio::test]
async fn an_unconfirmed_stop_needs_a_new_scan_and_a_successful_batch() -> Result<(), Error> {
    let (_dir, peer) = fixture()?;
    let Some(_stock) = dispatch(&peer).await? else {
        return Ok(());
    };
    assert_eq!(
        peer.project().err().unwrap().kind(),
        io::ErrorKind::WouldBlock
    );
    let page = peer.library.working.join("page.rm");
    fs::write(&page, b"unobserved ink")?;
    peer.session.lock().await.stop(&peer.library, None).await?;
    assert!(peer.worker_controls().is_none());
    assert!(peer
        .session
        .lock()
        .await
        .retry_after
        .is_some_and(|t| t > tokio::time::Instant::now()));
    assert!(!peer.test_receipt());
    assert_eq!(fs::read(&page)?, b"unobserved ink");
    {
        let mut guard = peer.project()?;
        assert!(!guard.has_baseline());
        guard.begin_capture();
        assert!(!guard.captured());
    }
    let _next = dispatch(&peer).await?.unwrap();
    peer.session
        .lock()
        .await
        .stop(&peer.library, Some(1))
        .await?;
    assert!(peer.project()?.has_baseline());
    assert!(!peer.test_receipt());
    Ok(())
}

// Use the bus as a fence. A stale terminal signal that was queued before
// execute replied must not let the new worker write an index.
async fn barrier(conn: &Connection) -> Result<zbus::message::Sequence, Error> {
    Ok(conn
        .call_method(
            Some("org.freedesktop.DBus"),
            "/org/freedesktop/DBus",
            Some("org.freedesktop.DBus"),
            "GetId",
            &(),
        )
        .await?
        .recv_position())
}

async fn listen(
    peer: &Peer,
    server: &Connection,
    quiet: Duration,
) -> Result<tokio::task::JoinHandle<Option<i32>>, Error> {
    let current = peer.worker_controls().unwrap();
    let proxy = Proxy::new(&current.connection, current.owner.as_str(), PATH, INTERFACE).await?;
    let stream = proxy.receive_all_signals().await?;
    status(server, 1).await?;
    barrier(server).await?;
    let ack = barrier(&current.connection).await?;
    let task = tokio::spawn(batch_status(stream, ack, Some(true), quiet));
    status(server, 0).await?;
    Ok(task)
}

async fn status(server: &Connection, value: i32) -> zbus::Result<()> {
    server
        .emit_signal(
            None::<&str>,
            PATH,
            INTERFACE,
            "syncStatusChanged",
            &((value,), ""),
        )
        .await
}

async fn progress(server: &Connection, done: i32) -> zbus::Result<()> {
    server
        .emit_signal(
            None::<&str>,
            PATH,
            INTERFACE,
            "syncProgressChanged",
            &((5, 0, f64::from(done) / 5., done, 0, false, 3),),
        )
        .await
}

#[tokio::test]
async fn a_long_download_keeps_its_turn_but_needs_a_real_completion() -> Result<(), Error> {
    let (_dir, peer) = fixture()?;
    let Some(stock) = dispatch(&peer).await? else {
        return Ok(());
    };
    peer.session.lock().await.baseline = None;
    let quiet = Duration::from_millis(350);
    let listener = listen(&peer, &stock, quiet).await?;
    for n in 1..=5 {
        tokio::time::sleep(quiet / 3).await;
        progress(&stock, n).await?;
        assert!(!listener.is_finished());
    }
    status(&stock, 1).await?;
    let result = listener.await?;
    assert_eq!(result, Some(1));
    peer.session
        .lock()
        .await
        .stop(&peer.library, result)
        .await?;
    assert!(peer.project()?.has_baseline());
    Ok(())
}

#[tokio::test]
async fn neither_status_zero_nor_duplicate_progress_can_hold_the_writer() -> Result<(), Error> {
    let (_dir, peer) = fixture()?;
    let Some(stock) = dispatch(&peer).await? else {
        return Ok(());
    };
    let quiet = Duration::from_millis(240);
    let listener = listen(&peer, &stock, quiet).await?;
    for i in 0..12 {
        progress(&stock, i % 2 + 1).await?;
        stock
            .emit_signal(
                None::<&str>,
                PATH,
                INTERFACE,
                "documentProgress",
                &((vec![1u8 + (i % 2) as u8],), 0.35, (0,)),
            )
            .await?;
        stock
            .emit_signal(None::<&str>, PATH, INTERFACE, "syncProgressChanged", &(i,))
            .await?;
        status(&stock, 0).await?;
        tokio::time::sleep(quiet / 4).await;
        if listener.is_finished() {
            break;
        }
    }
    assert!(listener.is_finished());
    let result = listener.await?;
    assert_eq!(result, None);
    peer.session
        .lock()
        .await
        .stop(&peer.library, result)
        .await?;
    assert!(!peer.project()?.has_baseline());
    assert!(!peer.test_receipt());
    Ok(())
}

#[tokio::test]
async fn closed_status_stream_is_not_a_success() -> Result<(), Error> {
    let (_dir, peer) = fixture()?;
    let Some(stock) = dispatch(&peer).await? else {
        return Ok(());
    };
    let listener = listen(&peer, &stock, Duration::from_secs(90)).await?;
    peer.worker_controls().unwrap().connection.close().await?;
    let result = tokio::time::timeout(CALL_TIMEOUT, listener).await??;
    assert_eq!(result, None);
    peer.session
        .lock()
        .await
        .stop(&peer.library, result)
        .await?;
    assert!(!peer.project()?.has_baseline());
    Ok(())
}

#[tokio::test]
async fn a_reaped_writer_cannot_certify_an_aliased_page() -> Result<(), Error> {
    let (dir, peer) = fixture()?;
    let Some(_stock) = dispatch(&peer).await? else {
        return Ok(());
    };
    let original = dir.path().join("editor/page.rm");
    let link = peer.library.working.join("page.rm");
    fs::write(&original, b"recent pen edit")?;
    fs::hard_link(&original, &link)?;
    let _ = peer.session.lock().await.stop(&peer.library, None).await;
    assert!(peer.project().is_err());
    assert!(!peer.test_receipt());
    assert_eq!(fs::read(&original)?, b"recent pen edit");
    fs::remove_file(link)?;
    peer.session.lock().await.validate(&peer.library).await;
    assert!(!peer.project()?.has_baseline());
    assert!(!peer.test_receipt());
    Ok(())
}

// rm-sync can emit more signals than a listener's buffer during startup.
// The Execute reply must still be delivered, and an old success must lose
// to a failure emitted after that reply.
#[tokio::test]
async fn a_burst_before_the_reply_cannot_block_or_certify_the_new_request() -> Result<(), Error> {
    let Some((_bus, address)) = crate::dbus::tests::private_bus().await else {
        return Ok(());
    };
    struct Busy;
    #[zbus::interface(name = "no.remarkable.sync.Synchronizer")]
    impl Busy {
        #[zbus(name = "execute")]
        async fn execute(
            &self,
            _work: (Vec<String>, Vec<String>, Vec<String>, bool),
            #[zbus(connection)] conn: &Connection,
        ) {
            for i in 0..256 {
                progress(conn, i % 5).await.unwrap();
            }
            status(conn, 1).await.unwrap();
        }
    }
    let server = zbus::connection::Builder::address(address.as_str())?
        .serve_at(PATH, Busy)?
        .build()
        .await?;
    let conn = zbus::connection::Builder::address(address.as_str())?
        .build()
        .await?;
    let proxy = Proxy::new(
        &conn,
        server.unique_name().unwrap().as_str(),
        PATH,
        INTERFACE,
    )
    .await?;
    let signals = proxy.receive_all_signals().await?;
    let (stream, ack) = tokio::time::timeout(CALL_TIMEOUT, execute(&proxy, signals)).await??;
    status(&server, 2).await?;
    assert_eq!(batch_status(stream, ack, None, CALL_TIMEOUT).await, Some(2));
    Ok(())
}
