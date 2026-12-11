//! Return additive ink from the editor and the isolated stock copy.

use super::*;
use crate::{
    cloud::{bounded_json, regressed_revision, valid_ops_revision},
    stock_broker::{CaptureBasis, EditorProcess, RelayWrites, StockAnchor},
    store::atomic_write_durable,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const AUTHORITY: &str = "x-weft-snapshot-authority";
const PARENTS: &str = "x-weft-native-parents";
const MAX_PROOF: u64 = 16 << 10;

pub(super) struct NativeReturn {
    writes: Arc<RelayWrites>,
    editor: Option<EditorProcess>,
    invocation: Option<String>,
    client: reqwest::Client,
}

#[derive(Clone, Deserialize, Serialize)]
struct Attempt {
    head: String,
    authority: String,
}

#[derive(Deserialize, Serialize)]
struct Pending {
    base: CaptureBasis,
    attempt: Option<Attempt>,
    accepted: Option<Ack>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Ack {
    revision: String,
    branch_sha256: String,
    authority: String,
}

#[derive(Deserialize)]
struct Refusal {
    error: String,
}

impl NativeReturn {
    pub(super) fn new(writes: Arc<RelayWrites>, editor: Option<EditorProcess>) -> io::Result<Self> {
        if editor.is_none() != writes.stock_epoch().is_some() {
            return Err(invalid(
                "native return role does not match the working copy",
            ));
        }
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(io::Error::other)?;
        Ok(Self {
            writes,
            editor,
            invocation: editor.and_then(EditorProcess::invocation),
            client,
        })
    }

    fn role(&self) -> &'static str {
        if self.editor.is_some() {
            "editor"
        } else {
            "stock"
        }
    }

    // Only a fresh canonical read in the current catalogue can carry a basis.
    // Stock writes are retained immediately, but only a stock completion wakes
    // a fresh read for publication.
    pub(super) fn capture(
        &self,
        outbox: &mut Outbox,
        library: &File,
        doc: &str,
        page: &str,
        parents: &str,
        context: &str,
        bytes: &[u8],
        stamp: &FileStamp,
        canonical: bool,
    ) -> io::Result<()> {
        let digest = sha256_hex(bytes);
        let name = format!("{doc}.{page}.{digest}.{context}");
        let role = self.role();
        let stock = role == "stock";
        if stock
            && (self.writes.owns_capture(doc, page, &digest, context)
                || outbox
                    .recovery
                    .as_ref()
                    .is_some_and(|recovery| recovery.suppresses(&name)))
        {
            return Ok(());
        }
        let body = if stock {
            format!("{STOCK_BRANCH}{name}")
        } else {
            name.clone()
        };
        if read_stable(
            &outbox.directory,
            &format!("{doc}.{page}.{role}-delivered"),
            256,
        )
        .is_ok_and(|(_, recorded)| recorded == name.as_bytes())
        {
            return remove_capture(&outbox.directory, &outbox.files.join(&body));
        }
        let held = outbox.files.join(format!("{body}.held-{role}"));
        if held.try_exists()? {
            return Ok(());
        }
        let basis = if canonical && paired_asset_free_page(bytes) {
            self.writes.check()?;
            self.writes.check_library(library)?;
            self.writes.capture_base(doc, page)?
        } else {
            None
        };
        let Some(base) = basis.filter(|base| {
            self.invocation == base.invocation
                && (stock
                    || self.invocation.is_some()
                        && self.editor.is_some_and(EditorProcess::is_current))
                && digest != base.anchor.basis.sha256
                && sha256_hex(base.anchor.scope.parents.as_bytes()) == context
                && self.writes.scope(doc, page, &[]).as_ref() == Some(&base.anchor.scope)
        }) else {
            return outbox.stage(doc, page, parents, context, bytes);
        };
        if !self.writes.matches(doc, page, &digest)? {
            return outbox.stage(doc, page, parents, context, bytes);
        }
        outbox.stage_frame(&body, &digest, parents, context, bytes)?;
        if stock && !outbox.stock_finished(doc, page, stamp) {
            return Ok(());
        }
        let proof = outbox.files.join(format!("{body}.{role}"));
        if proof.try_exists()? {
            return Ok(());
        }
        if outbox.used.saturating_add(MAX_PROOF) > MAX_OUTBOX {
            outbox.used = outbox.count_bytes()?;
            if outbox.used.saturating_add(MAX_PROOF) > MAX_OUTBOX {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "native proof outbox is full",
                ));
            }
        }
        let pending = Pending {
            base,
            attempt: None,
            accepted: None,
        };
        let bytes = serde_json::to_vec(&pending)?;
        let save = || atomic_write_durable(&proof, &bytes);
        if stock {
            if !outbox.stock_proof(doc, page, stamp, save)? {
                return Ok(());
            }
        } else {
            save()?;
        }
        outbox.used += (bytes.len() as u64).max(4096);
        Ok(())
    }

    pub(super) async fn deliver(
        &self,
        root: &File,
        outbox: &Path,
        mut after: Option<String>,
    ) -> io::Result<Option<String>> {
        self.writes.check()?;
        check_directory_path(root, outbox)?;
        let files = PathBuf::from(format!("/proc/self/fd/{}", root.as_raw_fd()));
        let role = self.role();
        let proof_suffix = format!(".{role}");
        let mut entries = Vec::new();
        for item in fs::read_dir(&files)? {
            let item = item?;
            let filename = item.file_name();
            let Some(filename) = filename.to_str() else {
                continue;
            };
            if role == "stock" {
                if let Some(body) = filename
                    .strip_suffix(".held-stock")
                    .filter(|body| files.join(body).is_file())
                {
                    if let Err(error) = self.release_stock_capture(root, &files, body) {
                        eprintln!("stock recovery: {error}");
                    }
                }
            }
            if let Some(body) = filename
                .strip_suffix(&proof_suffix)
                .filter(|body| self.capture_parts(body).is_some())
            {
                entries.push(body.to_owned());
            }
        }
        entries.sort_unstable();
        let split = after.as_ref().map_or(0, |previous| {
            entries.partition_point(|name| name <= previous)
        });
        entries.rotate_left(split);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        for name in entries.into_iter().take(12) {
            let result =
                tokio::time::timeout_at(deadline, self.deliver_one(root, outbox, &files, &name))
                    .await;
            after = Some(name);
            match result {
                Ok(Ok(())) => (),
                Ok(Err(error)) => eprintln!("editor return: {error}"),
                Err(_) => break,
            }
        }
        Ok(after)
    }

    async fn deliver_one(
        &self,
        root: &File,
        outbox: &Path,
        files: &Path,
        name: &str,
    ) -> io::Result<()> {
        let Some((doc, page, digest, context)) = self.capture_parts(name) else {
            return Ok(());
        };
        let role = self.role();
        let proof = format!("{name}.{role}");
        let mut pending: Pending =
            serde_json::from_slice(&read_stable(root, &proof, MAX_PROOF)?.1)?;
        if !self.writes.matches_capture_epoch(&pending.base)
            || sha256_hex(pending.base.anchor.scope.parents.as_bytes()) != context
        {
            return Ok(());
        }
        let config = self.writes.pairing()?;
        let url = format!(
            "{}/api/documents/{doc}/pages/{page}/native-branch-v3",
            config.url
        );
        if let Some(ack) = &pending.accepted {
            return self
                .finish(
                    root,
                    files,
                    name,
                    doc,
                    page,
                    digest,
                    &url,
                    &config.token,
                    &pending.base,
                    ack,
                )
                .await;
        }
        if self.writes.scope(doc, page, &[]).as_ref() != Some(&pending.base.anchor.scope) {
            return Ok(());
        }
        let (_, frame) = read_stable(root, name, MAX_CAPTURE)?;
        let offset = body_offset(&frame, digest, context)
            .ok_or_else(|| invalid("native capture digest changed"))?;
        let save = |pending: &Pending| {
            atomic_write_durable(&files.join(&proof), &serde_json::to_vec(pending)?)
        };
        if pending.attempt.is_none() {
            let Some((attempt, page)) = self.relay_page(&url, &config.token).await else {
                return Ok(());
            };
            let base = &pending.base.anchor;
            if attempt.authority != base.authority
                && (attempt.head != base.basis.revision
                    || page_digest(page).await.as_deref() != Some(base.basis.sha256.as_str()))
            {
                return Ok(());
            }
            pending.attempt = Some(attempt);
            save(&pending)?;
        }
        let attempt = pending.attempt.as_ref().expect("persisted request");
        self.writes.check()?;
        check_directory_path(root, outbox)?;
        if self.writes.scope(doc, page, &[]).as_ref() != Some(&pending.base.anchor.scope) {
            return Ok(());
        }
        let response = self
            .client
            .put(&url)
            .header("x-device-token", &config.token)
            .header("x-base-revision", &pending.base.anchor.basis.revision)
            .header(
                "x-weft-native-base-sha256",
                &pending.base.anchor.basis.sha256,
            )
            .header("if-match", format!("\"{}\"", attempt.head))
            .header(AUTHORITY, &attempt.authority)
            .header(PARENTS, &pending.base.anchor.scope.parents)
            .body(frame[offset..].to_vec())
            .send()
            .await
            .map_err(io::Error::other)?;
        let status = response.status();
        if status == reqwest::StatusCode::OK {
            let Some(ack) = bounded_json::<Ack>(response, 4096).await.filter(|ack| {
                ack.branch_sha256 == digest
                    && ack.authority == attempt.authority
                    && valid_ops_revision(&ack.revision)
            }) else {
                return Err(invalid("invalid native publication receipt"));
            };
            self.writes.check()?;
            check_directory_path(root, outbox)?;
            pending.accepted = Some(ack);
            save(&pending)?;
            if let Some(ack) = &pending.accepted {
                self.finish(
                    root,
                    files,
                    name,
                    doc,
                    page,
                    digest,
                    &url,
                    &config.token,
                    &pending.base,
                    ack,
                )
                .await?;
            }
        } else if let Some(denial) = bounded_json::<Refusal>(response, 4096).await {
            match (status.as_u16(), denial.error.as_str()) {
                (409, "native-authority-changed") | (412, "native-head-changed") => {
                    // The relay looked for the old receipt before reporting
                    // either condition. A later send can use a fresh head.
                    pending.attempt = None;
                }
                (422, "unsupported-native-branch" | "native-base-unproven") => {
                    fs::rename(
                        files.join(&proof),
                        files.join(format!("{name}.held-{role}")),
                    )?;
                    root.sync_all()?;
                    if role == "stock" {
                        self.release_stock_capture(root, files, name)?;
                    }
                    return Ok(());
                }
                _ => return Ok(()),
            }
            save(&pending)?;
        }
        Ok(())
    }

    async fn finish(
        &self,
        root: &File,
        files: &Path,
        name: &str,
        doc: &str,
        page: &str,
        digest: &str,
        url: &str,
        token: &str,
        base: &CaptureBasis,
        ack: &Ack,
    ) -> io::Result<()> {
        let Some(anchor) = self.readback(url, token, ack, &base.anchor, digest).await else {
            return Ok(());
        };
        if let Some(anchor) = anchor {
            self.writes.advance_capture(doc, page, base, &anchor)?;
        }
        self.writes.check()?;
        let role = self.role();
        atomic_write_durable(
            &files.join(format!("{doc}.{page}.{role}-delivered")),
            name.strip_prefix(STOCK_BRANCH).unwrap_or(name).as_bytes(),
        )?;
        remove_capture(root, &files.join(name))?;
        remove_capture(root, &files.join(format!("{name}.{role}")))
    }

    fn capture_parts<'a>(&self, body: &'a str) -> Option<(&'a str, &'a str, &'a str, &'a str)> {
        capture_parts(if self.role() == "stock" {
            body.strip_prefix(STOCK_BRANCH)?
        } else {
            body
        })
    }

    // A crash or another save may leave a body without a live proof.
    // Only the capture task calls this, so it cannot race proof creation.
    pub(super) fn release_unclaimed(
        &self,
        outbox: &Outbox,
        completed: Option<&crate::stock_events::CompletedPages>,
        minimum_age: Option<Duration>,
    ) -> io::Result<bool> {
        if self.role() != "stock"
            || (minimum_age.is_none() && completed.is_none_or(BTreeMap::is_empty))
        {
            return Ok(false);
        }
        let mut released = false;
        for entry in fs::read_dir(&outbox.files)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(body) = name.to_str() else { continue };
            let Some((doc, page, _, _)) = self.capture_parts(body) else {
                continue;
            };
            let finished = completed
                .and_then(|docs| docs.get(doc))
                .is_some_and(|pages| pages.contains_key(page));
            let old = minimum_age.is_some_and(|age| {
                age.is_zero()
                    || entry
                        .metadata()
                        .and_then(|meta| meta.modified())
                        .is_ok_and(|modified| {
                            modified.elapsed().is_ok_and(|elapsed| elapsed >= age)
                        })
            });
            if (finished || old)
                && !outbox.files.join(format!("{body}.stock")).try_exists()?
                && !outbox
                    .files
                    .join(format!("{body}.held-stock"))
                    .try_exists()?
            {
                match self.release_stock_capture(&outbox.directory, &outbox.files, body) {
                    Ok(()) => released = true,
                    Err(error) => eprintln!("stock recovery: could not release {body}: {error}"),
                }
            }
        }
        Ok(released)
    }

    fn release_stock_capture(&self, root: &File, files: &Path, body: &str) -> io::Result<()> {
        let Some(raw) = body.strip_prefix(STOCK_BRANCH) else {
            return Ok(());
        };
        let Some((_, _, digest, context)) = capture_parts(raw) else {
            return Ok(());
        };
        let captured = &read_stable(root, body, MAX_CAPTURE)?.1;
        if body_offset(captured, digest, context).is_none() {
            return Err(invalid("held stock capture changed"));
        }
        // A refused live frame becomes a normal recovery capture. No sender
        // can read the recovery name until it owns the complete retained body.
        match crate::native_capture::rename_new_between(
            root,
            OsStr::new(body),
            root,
            OsStr::new(raw),
        ) {
            Ok(()) => root.sync_all(),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                let (_, existing) = read_stable(root, raw, MAX_CAPTURE)?;
                if &existing != captured {
                    return Err(invalid("held stock recovery bytes diverged"));
                }
                remove_capture(root, &files.join(body))
            }
            Err(error) => Err(error),
        }
    }

    async fn relay_page(&self, url: &str, token: &str) -> Option<(Attempt, reqwest::Response)> {
        let response = self
            .client
            .get(url)
            .header("x-device-token", token)
            .send()
            .await
            .ok()?;
        if response.status() != reqwest::StatusCode::OK {
            return None;
        }
        let header = |key| {
            response
                .headers()
                .get(key)?
                .to_str()
                .ok()
                .map(str::to_owned)
        };
        let head = header("x-rm-revision").filter(|revision| valid_ops_revision(revision))?;
        let authority = header(AUTHORITY).filter(|value| uuid(value))?;
        Some((Attempt { head, authority }, response))
    }

    async fn readback(
        &self,
        url: &str,
        token: &str,
        ack: &Ack,
        base: &StockAnchor,
        digest: &str,
    ) -> Option<Option<StockAnchor>> {
        let (head, response) = self.relay_page(url, token).await?;
        let retains_ack =
            head.authority == ack.authority && !regressed_revision(Some(&ack.revision), &head.head);
        if head.head != ack.revision || page_digest(response).await? != digest {
            return retains_ack.then_some(None);
        }
        let mut anchor = base.clone();
        anchor.basis.revision = head.head;
        anchor.basis.sha256 = digest.to_owned();
        anchor.authority = head.authority;
        Some(Some(anchor))
    }
}

async fn page_digest(mut response: reqwest::Response) -> Option<String> {
    let mut sha = Sha256::new();
    let mut len = 0_u64;
    while let Some(chunk) = response.chunk().await.ok()? {
        len += chunk.len() as u64;
        if len > MAX_PAGE {
            return None;
        }
        sha.update(chunk);
    }
    Some(hex::encode(sha.finalize()))
}

fn remove_capture(root: &File, path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => root.sync_all(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::NativeBasis;
    use axum::{body::Bytes, http::HeaderMap, response::IntoResponse, routing::get, Json, Router};
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn stock_capture_waits_for_current_worker_and_keeps_refused_bytes() {
        const DOC: &str = "11111111-1111-4111-a111-111111111111";
        const PAGE: &str = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
        const BASE: &[u8] = include_bytes!("../../../../fixtures/ferrari-bridge-real-page.rm");
        const NEXT: &[u8] = include_bytes!("../../../../fixtures/ferrari-text-sizes-numbered.rm");
        let fixture = tempfile::tempdir().unwrap();
        let home = fixture.path().canonicalize().unwrap();
        let library = home.join("stock");
        let outbox = home.join("outbox");
        private_directory(&library).unwrap();
        fs::create_dir(library.join(DOC)).unwrap();
        fs::write(
            library.join(format!("{DOC}.metadata")),
            br#"{"type":"DocumentType","parent":""}"#,
        )
        .unwrap();
        fs::write(
            library.join(format!("{DOC}.content")),
            format!(r#"{{"fileType":"notebook","pages":["{PAGE}"]}}"#),
        )
        .unwrap();
        let native = library.join(DOC).join(format!("{PAGE}.rm"));
        fs::write(&native, BASE).unwrap();
        let config = home.join("cloud.json");
        let pairing = br#"{"url":"http://127.0.0.1:1","token":"fixture"}"#;
        fs::write(&config, pairing).unwrap();
        let writes = Arc::new(RelayWrites::stock_fixture(&library, &config, pairing).unwrap());
        let chosen = StockAnchor {
            basis: NativeBasis {
                revision: "ops:1+1".into(),
                sha256: sha256_hex(BASE),
            },
            authority: DOC.into(),
            scope: writes.scope(DOC, PAGE, &[]).unwrap(),
        };
        writes.adopt(DOC, PAGE, &chosen).unwrap();
        assert!(writes.capture_base(DOC, PAGE).unwrap().is_none());
        writes.adopt_current(DOC, PAGE, &chosen).unwrap();
        let basis = writes.capture_base(DOC, PAGE).unwrap().unwrap();
        assert!(basis.stock_epoch.is_some() && basis.invocation.is_none());
        fs::write(&native, NEXT).unwrap();

        let live = directory(&library).unwrap();
        let mut queue = Outbox::open(outbox.clone()).unwrap();
        let publisher = NativeReturn::new(writes, None).unwrap();
        let context = sha256_hex(b"root");
        let name = format!("{DOC}.{PAGE}.{}.{context}", sha256_hex(NEXT));
        let frame = format!("{STOCK_BRANCH}{name}");
        let proof = outbox.join(format!("{frame}.stock"));
        let stamp = file_stamp(&File::open(&native).unwrap(), MAX_PAGE).unwrap();
        let capture = |queue: &mut Outbox| {
            publisher
                .capture(
                    queue, &live, DOC, PAGE, "root", &context, NEXT, &stamp, true,
                )
                .unwrap()
        };
        capture(&mut queue);
        assert!(outbox.join(&frame).exists());
        assert!(!proof.exists());
        assert!(!outbox.join(&name).exists());

        let fence = Arc::new(crate::stock_events::StockCompletions::default());
        let (generation, _) = fence.take();
        let docs = BTreeMap::from([(
            DOC.to_owned(),
            BTreeMap::from([(PAGE.to_owned(), stamp.clone())]),
        )]);
        queue.stock_completed = Some((fence.clone(), generation, docs.clone()));
        fence.reset();
        capture(&mut queue);
        assert!(!proof.exists());
        let (generation, _) = fence.take();
        queue.stock_completed = Some((fence, generation, docs));
        capture(&mut queue);
        assert!(proof.exists());
        assert!(!outbox.join(&name).exists());

        let older_digest = sha256_hex(BASE);
        let earlier = format!("{DOC}.{PAGE}.{older_digest}.{context}");
        let orphan = format!("{STOCK_BRANCH}{earlier}");
        queue
            .stage_frame(&orphan, &older_digest, "root", &context, BASE)
            .unwrap();
        assert!(publisher
            .release_unclaimed(&queue, None, Some(Duration::ZERO))
            .unwrap());
        assert!(proof.exists() && outbox.join(&frame).exists());
        assert!(outbox.join(earlier).exists() && !outbox.join(orphan).exists());

        fs::rename(&proof, outbox.join(format!("{frame}.held-stock"))).unwrap();
        publisher
            .release_stock_capture(&queue.directory, &queue.files, &frame)
            .unwrap();
        assert!(!outbox.join(&frame).exists());
        let (_, retained) = read_stable(&queue.directory, &name, MAX_CAPTURE).unwrap();
        assert_eq!(
            &retained[body_offset(&retained, &sha256_hex(NEXT), &context).unwrap()..],
            NEXT
        );
    }

    #[tokio::test]
    async fn retries_the_saved_attempt_before_fetching_a_new_head() {
        const DOC: &str = "11111111-1111-4111-a111-111111111111";
        const PAGE: &str = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
        const BODY: &[u8] = include_bytes!("../../../../fixtures/ferrari-bridge-real-page.rm");
        let digest = sha256_hex(BODY);
        let puts = Arc::new(AtomicUsize::new(0));
        let reviewer = puts.clone();
        let readbacks = Arc::new(AtomicUsize::new(0));
        let route = Router::new().route(
            "/api/documents/{doc}/pages/{page}/native-branch-v3",
            get(move || {
                let now = reviewer.load(Ordering::SeqCst);
                let readback = (now == 2).then(|| readbacks.fetch_add(1, Ordering::SeqCst));
                async move {
                    if readback == Some(0) {
                        return reqwest::StatusCode::SERVICE_UNAVAILABLE.into_response();
                    }
                    let revision = match readback {
                        None => "ops:2+1",
                        Some(1) => "ops:1+1",
                        _ => "ops:3+1",
                    };
                    let authority = if readback.is_some_and(|attempt| attempt >= 1) {
                        PAGE
                    } else {
                        DOC
                    };
                    ([(AUTHORITY, authority), ("x-rm-revision", revision)], BODY).into_response()
                }
            })
            .put({
                let digest = digest.clone();
                let seen = puts.clone();
                move |headers: HeaderMap, body: Bytes| {
                    let digest = digest.clone();
                    let seen = seen.clone();
                    async move {
                        assert_eq!(headers[AUTHORITY], DOC);
                        assert_eq!(headers[PARENTS], "root");
                        assert_eq!(headers["if-match"], "\"ops:2+1\"");
                        assert_eq!(headers["x-base-revision"], "ops:1+1");
                        assert_eq!(body.as_ref(), BODY);
                        if seen.fetch_add(1, Ordering::SeqCst) == 0 {
                            return (reqwest::StatusCode::BAD_GATEWAY, "lost reply")
                                .into_response();
                        }
                        Json(serde_json::json!({
                            "revision": "ops:3+1", "branchSha256": digest, "authority": DOC,
                        }))
                        .into_response()
                    }
                }
            }),
        );
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", socket.local_addr().unwrap());
        let server = tokio::spawn(async { axum::serve(socket, route).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        let library = home.join("library");
        let outbox = home.join("outbox");
        private_directory(&library).unwrap();
        private_directory(&outbox).unwrap();
        fs::create_dir(library.join(DOC)).unwrap();
        fs::write(
            library.join(format!("{DOC}.metadata")),
            br#"{"type":"DocumentType","parent":""}"#,
        )
        .unwrap();
        fs::write(
            library.join(format!("{DOC}.content")),
            format!(r#"{{"fileType":"notebook","pages":["{PAGE}"]}}"#),
        )
        .unwrap();
        fs::write(library.join(DOC).join(format!("{PAGE}.rm")), BODY).unwrap();
        let config = home.join("cloud.json");
        let pairing =
            serde_json::to_vec(&serde_json::json!({ "url": url, "token": "test" })).unwrap();
        fs::write(&config, &pairing).unwrap();
        let writes = Arc::new(RelayWrites::editor(&library, &config, &pairing).unwrap());
        let mut queue = Outbox::open(outbox.clone()).unwrap();
        let context = sha256_hex(b"root");
        let name = format!("{DOC}.{PAGE}.{digest}.{context}");
        queue.stage(DOC, PAGE, "root", &context, BODY).unwrap();
        let editor_process = tokio::process::Command::new("/bin/sleep")
            .arg("30")
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let editor = EditorProcess::fixture(editor_process.id().unwrap());
        let sender = NativeReturn::new(writes.clone(), Some(editor)).unwrap();
        sender
            .deliver(&queue.directory, &outbox, None)
            .await
            .unwrap();
        assert_eq!(puts.load(Ordering::SeqCst), 0);
        let proof = Pending {
            base: CaptureBasis {
                anchor: StockAnchor {
                    basis: NativeBasis {
                        revision: "ops:1+1".into(),
                        sha256: sha256_hex(b"base"),
                    },
                    authority: DOC.into(),
                    scope: writes.scope(DOC, PAGE, &[]).unwrap(),
                },
                invocation: Some("test-invocation".into()),
                stock_epoch: None,
            },
            attempt: None,
            accepted: None,
        };
        atomic_write_durable(
            &outbox.join(format!("{name}.editor")),
            &serde_json::to_vec(&proof).unwrap(),
        )
        .unwrap();

        sender
            .deliver(&queue.directory, &outbox, None)
            .await
            .unwrap();
        assert!(outbox.join(&name).exists());
        let reopened = NativeReturn::new(writes.clone(), Some(editor)).unwrap();
        reopened
            .deliver(&queue.directory, &outbox, None)
            .await
            .unwrap();
        assert_eq!(puts.load(Ordering::SeqCst), 2);
        assert!(outbox.join(&name).exists());
        reopened
            .deliver(&queue.directory, &outbox, None)
            .await
            .unwrap();
        assert!(outbox.join(&name).exists());
        NativeReturn::new(writes, Some(editor))
            .unwrap()
            .deliver(&queue.directory, &outbox, None)
            .await
            .unwrap();
        assert_eq!(puts.load(Ordering::SeqCst), 2);
        assert!(!outbox.join(&name).exists());
        assert!(outbox
            .join(format!("{DOC}.{PAGE}.editor-delivered"))
            .exists());
        server.abort();
    }
}
