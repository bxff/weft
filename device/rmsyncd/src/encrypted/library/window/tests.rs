use super::*;
use serde_json::json;

#[test]
fn a_disputed_pin_stays_held_and_gets_one_turn_without_delaying_other_scopes() {
    let mut window = Window::default();
    window.connected(true);
    let now = Instant::now();
    let later = now + Duration::from_secs(60);
    let rows = ["fresh", "first", "second", "last"].map(|scope| Item {
        scope,
        anchor: "original",
        action: Action::Resume,
        legacy: matches!(scope, "first" | "second").then_some("old"),
        opened: 0,
    });
    let due = |window: &Window, at| {
        window
            .batches(&rows, at)
            .map(|batch| batch.iter().map(|i| i.scope).collect::<Vec<_>>())
    };
    window.defer_pins(&["first", "second"], now);
    // Neither an old grant nor a later status-only response authorizes a
    // writer whose migration survey has yet to succeed.
    window.status.insert("first".into(), Some(State::Upload));
    window.status.insert("second".into(), None);
    assert!(window.held("first") && window.held("second") && !window.available("second"));
    window.status.insert("first".into(), Some(State::Tablet));
    assert!(!window.tablet_only("first"));
    assert_eq!(due(&window, now), [vec!["fresh", "last"], vec!["first"]]);
    // The oldest journal is busy on this pass. Its Seen probe would
    // succeed even for an unbound pin. The next claimant should run.
    let mut busy = rows;
    busy[1].legacy = None;
    busy[1].action = Action::Seen;
    let [ordinary, retry] = window.batches(&busy, now);
    assert!(ordinary.iter().all(|i| i.scope != "first"));
    assert_eq!(
        retry.iter().map(|i| i.scope).collect::<Vec<_>>(),
        ["second"]
    );
    window.defer_pins(&["first"], now);
    assert_eq!(due(&window, later), [vec!["fresh", "last"], vec!["second"]]);
    window.disputed.remove("second");
    assert!(window.available("second"));
    assert_eq!(due(&window, now), [vec!["fresh", "second", "last"], vec![]]);
    assert_eq!(
        due(&window, later),
        [vec!["fresh", "second", "last"], vec!["first"]]
    );
}

#[tokio::test]
async fn repeated_surveys_isolate_refusals_at_either_batch_boundary() -> io::Result<()> {
    use axum::{
        http::StatusCode,
        routing::{get, post},
        Json, Router,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};

    const DISPUTED: [&str; 2] = [
        "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        "ffffffffffffffffffffffffffffffff",
    ];
    let home = tempfile::tempdir()?;
    let scope = "01".repeat(16);
    let mut log = Journal::open(home.path(), Vault::new(&[1; 16], &[2; 32]).unwrap())?;
    log.capture(
        &scope,
        [Ok(("directory".into(), b"[]".to_vec()))],
        || Ok(()),
    )?;
    let pin = log.initial().unwrap().to_owned();
    let inventory = log.inventory();
    let head = log.log().tag();
    let server = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let connection: relay::Connection = serde_json::from_value(json!({
        "relay": format!("http://{}", server.local_addr()?),
        "token": format!("che_{}", "1".repeat(64)), "replica": "2".repeat(32)
    }))?;
    let mut remote = connection.connect(&scope, Some(pin.clone()))?;
    let requests = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&requests);
    let inventory = get(move || async move {
        (
            [("x-weft-window", "1"), ("x-weft-legacy-import", "retired")],
            Json(inventory),
        )
    });
    let survey = post(move |Json(body): Json<serde_json::Value>| async move {
        count.fetch_add(1, Ordering::Relaxed);
        if body["items"].as_array().is_some_and(|rows| {
            rows.iter()
                .any(|row| DISPUTED.iter().any(|&scope| row[0] == scope))
        }) {
            return (StatusCode::CONFLICT, Json(json!({})));
        }
        (
            StatusCode::OK,
            Json(json!({
                "free": true, "limit": 0, "paused": false, "capacity": false,
                "status": [], "checks": []
            })),
        )
    });
    let app = Router::new()
        .route(&format!("/api/encrypted/v3/{scope}/inventory"), inventory)
        .route(&format!("/api/encrypted/v3/{scope}/window"), survey);
    let task = tokio::spawn(async move { axum::serve(server, app).await });
    remote.bootstrap(&Mutex::new(log), &pin).await?;
    assert!(remote.window_enabled());

    let scopes: Vec<_> = (0..513).map(|i| format!("{i:032x}")).collect();
    let old = "1".repeat(64);
    for (batch, refused) in [
        (512, &[377][..]),
        (512, &[511]),
        (512, &[512]),
        (48, &[47]),
        (48, &[48]),
        (48, &[9, 47]),
    ] {
        let mut window = Window::default();
        window.connected(true);
        let mut rows: Vec<_> = scopes[..=batch]
            .iter()
            .map(|scope| Item {
                scope,
                anchor: &pin,
                action: Action::Resume,
                legacy: Some(&old),
                opened: 0,
            })
            .collect();
        for (&index, scope) in refused.iter().zip(DISPUTED) {
            rows[index].scope = scope;
        }
        // At most nine splits per refusal. Keep returning every healthy
        // reservation too, as a real relay may still be waiting for space.
        for _ in 0..(1 + 18 * refused.len()) {
            for chunk in rows.chunks(batch) {
                window.check_items(&remote, &head, chunk).await?;
                // One ordinary group, one retry group, revalidate only
                // groups containing a refused pin.
                assert!(requests.swap(0, Ordering::Relaxed) <= 2 + refused.len());
                assert!(refused.iter().all(|&i| window.held(rows[i].scope)));
            }
        }
        assert_eq!(
            rows.iter().filter(|r| window.available(r.scope)).count(),
            rows.len() - refused.len()
        );
    }
    task.abort();
    Ok(())
}

#[tokio::test]
async fn an_interrupted_child_commit_keeps_its_reservation_without_holding_the_folder(
) -> io::Result<()> {
    let home = tempfile::tempdir()?;
    let live = tempfile::tempdir()?;
    let sync = serde_json::from_value(json!({
        "relay":"http://127.0.0.1:1", "token":format!("che_{}", "1".repeat(64)), "replica":"2".repeat(32)
    }))?;
    let mut dir = Key {
        library: "a".repeat(32),
        key: "b".repeat(64),
        from: "c".repeat(64),
        pins: None,
    }
    .open(
        &sync,
        &home.path().canonicalize()?,
        &live.path().canonicalize()?,
    )?;
    let scope = "01".repeat(16);
    let mut pending: discover::Pending = serde_json::from_value(json!({
        "library":scope,"key":"02".repeat(32),"kind":"notebook"
    }))?;
    let path = dir.path.join(&scope);
    fs::create_dir(&path)?;
    let open = || Journal::open(&path, Vault::new(&[1; 16], &[2; 32]).unwrap());
    let mut log = open()?;
    log.capture(&scope, [Ok(("title".into(), b"first".to_vec()))], || Ok(()))?;
    let first = log.initial().unwrap().to_owned();
    let state = path.join("journal.v3");
    let prior = path.join("prior");
    // The save frame reaches disk but its durable boundary can't advance.
    fs::rename(&state, &prior)?;
    assert!(log
        .capture(&scope, [Ok(("title".into(), b"next".to_vec()))], || Ok(()))
        .is_err());
    assert!(log.live_head(&scope).is_none());
    pending.log = Some(Arc::new(Mutex::new(log)));
    dir.local.books.insert("book".into(), pending);
    dir.local.deferred.insert(scope.clone(), 1);
    let folder: Entry = serde_json::from_value(json!({"document":"folder","metadata":"{}"}))?;
    let book: Entry = serde_json::from_value(json!({"document":"book","metadata":"{}", "book":{
        "library":scope,"key":"02".repeat(32),"kind":"notebook","revision":first
    }}))?;
    let mut ready = vec![book.clone(), folder];
    dir.reserve("", &mut ready).await?;
    assert_eq!(ready.len(), 1);
    assert_eq!(ready[0].document, "folder");
    assert!(dir.local.deferred.contains_key(&scope));
    drop(dir.local.books.get_mut("book").unwrap().log.take());
    fs::rename(prior, state)?;
    let log = open()?;
    assert_eq!(log.initial(), Some(first.as_str()));
    assert_eq!(log.ids().len(), 1);
    dir.local.books.get_mut("book").unwrap().log = Some(Arc::new(Mutex::new(log)));
    ready.push(book.clone());
    dir.reserve("", &mut ready).await?;
    assert!(!dir.local.deferred.contains_key(&scope));
    assert_eq!(ready.len(), 1);
    ready.push(book);
    dir.reserve("", &mut ready).await?;
    assert_eq!(ready[1].book.as_ref().unwrap().revision, first);
    Ok(())
}
