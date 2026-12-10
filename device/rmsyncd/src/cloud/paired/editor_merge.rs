//! Use the relay's exact-base native ink enrollment and receipt protocol.

use super::*;
use crate::{stock_intake::uuid, store::sha256_hex};
use sha2::{Digest, Sha256};

const MAX_NATIVE: usize = 32 << 20;
pub(super) const AUTHORITY: &str = "x-weft-snapshot-authority";
pub(super) const CONTINUATION: &str = "x-weft-native-continuation";
const ENROLLMENT: &str = "x-weft-native-enrollment";
const CAPTURE: &str = "x-weft-stock-capture";
const DIGEST: &str = "x-weft-stock-sha256";

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Enrollment {
    pub request_id: String,
    pub journal_anchor: String,
    pub base_revision: String,
    pub base_sha256: String,
    pub authority: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuation: Option<Continuation>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub observed: bool,
}

impl Enrollment {
    pub(super) fn canonical(&self) -> bool {
        self.observed || self.continuation.is_some()
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Continuation {
    enrollment_id: String,
    capture_id: String,
    capture_sha256: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct Origin {
    pub enrollment: Enrollment,
    pub marked_sha256: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Receipt {
    status: String,
    capture_id: String,
    sha256: String,
    pub revision: String,
    pub native_sha256: String,
}

impl Origin {
    pub(super) fn continued_by(&self, receipt: &Receipt) -> Continuation {
        Continuation {
            enrollment_id: self.enrollment.request_id.clone(),
            capture_id: receipt.capture_id.clone(),
            capture_sha256: receipt.sha256.clone(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Grant {
    grant_id: String,
    ancestry: Option<String>,
}

pub(super) enum MergeResult {
    Committed(Receipt),
    Waiting,
    Held,
}

pub(super) enum EnrollmentResult {
    Ready(Origin, Vec<u8>),
    Unsupported,
}

pub(super) fn derived_id(parts: &[&str]) -> String {
    let mut digest = Sha256::new();
    for part in parts {
        digest.update((part.len() as u64).to_be_bytes());
        digest.update(part.as_bytes());
    }
    let mut digest = digest.finalize();
    digest[6] = (digest[6] & 0x0f) | 0x80;
    digest[8] = (digest[8] & 0x3f) | 0x80;
    format!(
        "{}-{}-{}-{}-{}",
        hex::encode(&digest[..4]),
        hex::encode(&digest[4..6]),
        hex::encode(&digest[6..8]),
        hex::encode(&digest[8..10]),
        hex::encode(&digest[10..16])
    )
}

fn endpoint(config: &CloudConfig, doc: &str, page: &str) -> String {
    format!(
        "{}/api/documents/{doc}/pages/{page}/native-ink-origin",
        config.url
    )
}

pub(super) async fn enroll(
    client: &reqwest::Client,
    config: &CloudConfig,
    doc: &str,
    page: &str,
    enrollment: Enrollment,
    ancestry: Option<&str>,
) -> Option<EnrollmentResult> {
    let canonical = enrollment.canonical();
    let url = if canonical {
        format!("{}/api/documents/{doc}/pages/{page}/native-ink-continuation", config.url)
    } else {
        endpoint(config, doc, page)
    };
    let request = client.post(url).header("x-device-token", &config.token).json(&enrollment);
    let mut response = with_ancestry(request, ancestry).send().await.ok()?;
    if canonical && response.status() == reqwest::StatusCode::UNPROCESSABLE_ENTITY {
        return Some(EnrollmentResult::Unsupported);
    }
    if response.status() != reqwest::StatusCode::OK {
        return None;
    }
    let header = |name| response.headers().get(name)?.to_str().ok();
    if header(ENROLLMENT)? != enrollment.request_id
        || header(AUTHORITY)? != enrollment.authority
        || header("x-rm-revision")? != enrollment.base_revision
        || (header(CONTINUATION) == Some("1")) != canonical
        || (header("x-weft-native-observed") == Some("1")) != enrollment.observed
        || ancestry.is_some_and(|expected| header("x-weft-native-ancestry") != Some(expected))
    {
        return None;
    }
    let marked_sha256 = header("x-weft-native-marked-sha256")?.to_owned();
    if !recovery::is_digest(&marked_sha256) || (marked_sha256 == enrollment.base_sha256) != canonical {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if chunk.len() > MAX_NATIVE - bytes.len() {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    if sha256_hex(&bytes) != marked_sha256 {
        return None;
    }
    Some(EnrollmentResult::Ready(
        Origin {
            enrollment,
            marked_sha256,
        },
        bytes,
    ))
}

pub(super) async fn merge(
    client: &reqwest::Client,
    config: &CloudConfig,
    doc: &str,
    page: &str,
    origin: &Origin,
    capture: &str,
    sha256: &str,
    bytes: Vec<u8>,
    ancestry: Option<&str>,
    still_current: impl Fn() -> bool,
) -> io::Result<MergeResult> {
    let url = endpoint(config, doc, page);
    let identified = |method| {
        client
            .request(method, &url)
            .header("x-device-token", &config.token)
            .header(ENROLLMENT, &origin.enrollment.request_id)
            .header(CAPTURE, capture)
            .header(DIGEST, sha256)
    };
    let read_receipt = |response| async move {
        bounded_json::<Receipt>(response, 4096)
            .await
            .filter(|receipt| {
                receipt.status == "merged"
                    && receipt.capture_id == capture
                    && receipt.sha256 == sha256
                    && parse_ops_revision(&receipt.revision).is_some()
                    && recovery::is_digest(&receipt.native_sha256)
            })
            .map(MergeResult::Committed)
            .ok_or_else(|| io::Error::other("invalid native merge receipt"))
    };
    let status = |error| io::Error::other(error);
    let query = identified(reqwest::Method::GET)
        .send()
        .await
        .map_err(status)?;
    match query.status() {
        reqwest::StatusCode::OK => return read_receipt(query).await,
        reqwest::StatusCode::NO_CONTENT => (),
        _ => return Ok(MergeResult::Waiting),
    }
    // Restart recovery stops here if the original publisher lost continuity.
    if !still_current() || sha256_hex(&bytes) != sha256 {
        return Ok(MergeResult::Waiting);
    }
    let grant = client.patch(&url)
        .header("x-device-token", &config.token)
        .json(&serde_json::json!({
            "enrollmentId": origin.enrollment.request_id,
            "journalAnchor": origin.enrollment.journal_anchor,
            "authority": origin.enrollment.authority,
            "captureId": capture,
            "captureSha256": sha256,
            "generation": 1,
            "witness": "editor-current-v1",
        }));
    let grant = with_ancestry(grant, ancestry).send().await.map_err(status)?;
    if !grant.status().is_success() {
        return Ok(MergeResult::Waiting);
    }
    let grant: Grant = bounded_json(grant, 4096)
        .await
        .filter(|grant: &Grant| uuid(&grant.grant_id) && grant.ancestry.as_deref() == ancestry)
        .ok_or_else(|| io::Error::other("invalid native merge grant"))?;
    if !still_current() {
        return Ok(MergeResult::Waiting);
    }
    let request = identified(reqwest::Method::PUT).header("x-weft-native-grant", grant.grant_id).body(bytes);
    let response = with_ancestry(request, ancestry).send()
        .await
        .map_err(status)?;
    match response.status() {
        reqwest::StatusCode::OK => read_receipt(response).await,
        reqwest::StatusCode::UNPROCESSABLE_ENTITY => Ok(MergeResult::Held),
        _ => Ok(MergeResult::Waiting),
    }
}

fn parse_ops_revision(revision: &str) -> Option<(u64, u64)> {
    let (op, snapshot) = revision.strip_prefix("ops:")?.split_once('+')?;
    Some((op.parse().ok()?, snapshot.parse().ok()?))
}

fn with_ancestry(request: reqwest::RequestBuilder, ancestry: Option<&str>) -> reqwest::RequestBuilder {
    match ancestry {
        Some(ancestry) => request.header("x-weft-native-ancestry", ancestry),
        None => request,
    }
}
