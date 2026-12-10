//! Return additive ink from the isolated editor to the paired relay.

use super::*;
use crate::{
    cloud::{bounded_json, regressed_revision, valid_ops_revision},
    stock_broker::{EditorBasis, EditorProcess, RelayWrites, StockAnchor},
    store::atomic_write_durable,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const AUTHORITY: &str = "x-weft-snapshot-authority";
const PARENTS: &str = "x-weft-native-parents";
const MAX_PROOF: u64 = 16 << 10;

pub(super) struct EditorReturn {
    writes: Arc<RelayWrites>,
    editor: EditorProcess,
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
    base: EditorBasis,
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

impl EditorReturn {
    pub(super) fn new(
        writes: Arc<RelayWrites>,
        editor: EditorProcess,
    ) -> Result<Self, reqwest::Error> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Self {
            writes,
            editor,
            invocation: editor.invocation(),
            client,
        })
    }

    // A historical file in the outbox cannot create a proof. This is called
    // only while scanning the canonical editor file in its current catalogue.
    pub(super) fn capture(
        &self,
        outbox: &mut Outbox,
        library: &File,
        doc: &str,
        page: &str,
        parents: &str,
        context: &str,
        bytes: &[u8],
        canonical: bool,
    ) -> io::Result<()> {
        let digest = sha256_hex(bytes);
        let name = format!("{doc}.{page}.{digest}.{context}");
        if read_stable(
            &outbox.directory,
            &format!("{doc}.{page}.editor-delivered"),
            256,
        )
        .is_ok_and(|(_, recorded)| recorded == name.as_bytes())
        {
            return remove_capture(&outbox.directory, &outbox.files.join(&name));
        }
        outbox.stage(doc, page, parents, context, bytes)?;
        if !canonical || !paired_asset_free_page(bytes) {
            return Ok(());
        }
        let proof = outbox.files.join(format!("{name}.editor"));
        if proof.try_exists()?
            || outbox
                .files
                .join(format!("{name}.held-editor"))
                .try_exists()?
        {
            return Ok(());
        }

        self.writes.check()?;
        let Some(base) = self.writes.editor_base(doc, page)? else {
            return Ok(());
        };
        if self.invocation.as_ref() != Some(&base.invocation)
            || !self.editor.is_current()
            || digest == base.anchor.basis.sha256
            || sha256_hex(base.anchor.scope.parents.as_bytes()) != context
            || self.writes.scope(doc, page, &[]).as_ref() != Some(&base.anchor.scope)
            || !self.writes.matches(doc, page, &digest)?
        {
            return Ok(());
        }
        self.writes.check_library(library)?;
        let (_, saved) = read_stable(&outbox.directory, &name, MAX_CAPTURE)?;
        if body_offset(&saved, &digest, context).is_none() {
            return Err(invalid("editor outbox bytes changed"));
        }
        if outbox.used.saturating_add(MAX_PROOF) > MAX_OUTBOX {
            outbox.used = outbox.count_bytes()?;
            if outbox.used.saturating_add(MAX_PROOF) > MAX_OUTBOX {
                return Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "editor proof outbox is full",
                ));
            }
        }
        let pending = Pending {
            base,
            attempt: None,
            accepted: None,
        };
        let bytes = serde_json::to_vec(&pending)?;
        atomic_write_durable(&proof, &bytes)?;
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
        let mut entries = Vec::new();
        for item in fs::read_dir(&files)? {
            if let Some(name) = item?
                .file_name()
                .to_str()
                .and_then(|name| name.strip_suffix(".editor"))
                .filter(|name| capture_parts(name).is_some())
            {
                entries.push(name.to_owned());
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
        let Some((doc, page, digest, context)) = capture_parts(name) else {
            return Ok(());
        };
        let proof = format!("{name}.editor");
        let mut pending: Pending =
            serde_json::from_slice(&read_stable(root, &proof, MAX_PROOF)?.1)?;
        if sha256_hex(pending.base.anchor.scope.parents.as_bytes()) != context {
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
            .ok_or_else(|| invalid("editor capture digest changed"))?;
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
                return Err(invalid("invalid editor publication receipt"));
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
                        files.join(format!("{name}.held-editor")),
                    )?;
                    return root.sync_all();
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
        base: &EditorBasis,
        ack: &Ack,
    ) -> io::Result<()> {
        let Some(anchor) = self.readback(url, token, ack, &base.anchor, digest).await else {
            return Ok(());
        };
        if let Some(anchor) = anchor {
            self.writes.advance_editor(doc, page, base, &anchor)?;
        }
        self.writes.check()?;
        atomic_write_durable(
            &files.join(format!("{doc}.{page}.editor-delivered")),
            name.as_bytes(),
        )?;
        remove_capture(root, &files.join(name))?;
        remove_capture(root, &files.join(format!("{name}.editor")))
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
        let sender = EditorReturn::new(writes.clone(), EditorProcess::fixture()).unwrap();
        sender
            .deliver(&queue.directory, &outbox, None)
            .await
            .unwrap();
        assert_eq!(puts.load(Ordering::SeqCst), 0);
        let proof = Pending {
            base: EditorBasis {
                anchor: StockAnchor {
                    basis: NativeBasis {
                        revision: "ops:1+1".into(),
                        sha256: sha256_hex(b"base"),
                    },
                    authority: DOC.into(),
                    scope: writes.scope(DOC, PAGE, &[]).unwrap(),
                },
                invocation: "test-invocation".into(),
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
        let reopened = EditorReturn::new(writes.clone(), EditorProcess::fixture()).unwrap();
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
        EditorReturn::new(writes, EditorProcess::fixture())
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
