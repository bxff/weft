//! Ask the paired tablet editor to resolve an immutable stock observation.
//! A stale relay head retries the original observation, never the scratch result.
use super::super::{
    bounded_bytes, send_paced, stock_observation_approved, valid_ops_revision, CloudConfig,
    CloudState, CLIENT_ID,
};
use super::{capture_stock_recovery_bytes, read_exact_local, sibling::ASSET_DIGESTS};
use crate::{
    native_capture::{MAX_ASSET_BYTES, MAX_PAGE_BYTES},
    recovery::is_digest,
    store::{sha256_hex, valid_asset_filename, NativeConflictAsset},
};
use reqwest::{Client, Response};
use std::{collections::BTreeMap, fmt, io, path::PathBuf};

const CAPABILITY: &str = "x-weft-editor-native-result";
const CAPTURE: &str = "x-weft-stock-capture-id";
const SHA: &str = "x-weft-native-sha256";
const EDITOR_OUTPUT_SHA: &str = "x-weft-editor-output-sha256";
const RESULT_REPLAYED: &str = "x-weft-editor-result-replayed";
const RESULT_RETAINED_AFTER_RESTORE: &str = "x-weft-editor-result-retained-after-restore";
const HEAD_ASSETS: &str = "x-weft-editor-head-assets";
const OUTPUT_ASSETS: &str = "x-weft-editor-output-asset-digests";
const ASSET_PREDECESSORS: &str = "x-weft-editor-asset-predecessors";
const MAX_ASSETS: usize = 128;
const MAX_ASSET_PROOF: usize = 8 * 1024;

fn valid_asset_proof(proof: &BTreeMap<String, String>) -> bool {
    proof.len() <= MAX_ASSETS
        && proof
            .iter()
            .all(|(name, digest)| valid_asset_filename(name) && is_digest(digest))
}

fn head_asset_proof(proof: &str) -> Option<BTreeMap<String, String>> {
    use serde::de::{Deserializer, Error, MapAccess, Visitor};

    struct AssetProof;
    impl<'de> Visitor<'de> for AssetProof {
        type Value = BTreeMap<String, String>;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("a map of unique asset filenames to SHA-256 digests")
        }

        fn visit_map<M: MapAccess<'de>>(self, mut entries: M) -> Result<Self::Value, M::Error> {
            let mut proof = BTreeMap::new();
            while let Some((name, digest)) = entries.next_entry()? {
                if proof.insert(name, digest).is_some() {
                    return Err(M::Error::custom("duplicate asset filename"));
                }
            }
            Ok(proof)
        }
    }

    if proof.len() > MAX_ASSET_PROOF {
        return None;
    }
    let mut parser = serde_json::Deserializer::from_str(proof);
    let proof = parser.deserialize_map(AssetProof).ok()?;
    parser.end().ok()?;
    valid_asset_proof(&proof).then_some(proof)
}

fn acknowledges_output(headers: &reqwest::header::HeaderMap, output_sha: &str) -> bool {
    headers
        .get(SHA)
        .and_then(|value| value.to_str().ok())
        .is_some_and(is_digest)
        && (headers
            .get(RESULT_REPLAYED)
            .is_some_and(|value| value == "1")
            || headers
                .get(EDITOR_OUTPUT_SHA)
                .and_then(|value| value.to_str().ok())
                == Some(output_sha))
}

/// Apply the ordinary stock asset choice independently of Xochitl's scene merge.
/// Only a captured predecessor equal to head proves an incoming replacement.
fn asset_bindings(
    head: &BTreeMap<String, String>,
    incoming: &BTreeMap<String, String>,
    previous: Option<&BTreeMap<String, String>>,
) -> (BTreeMap<String, String>, BTreeMap<String, String>) {
    let mut output = head.clone();
    let mut predecessors = BTreeMap::new();
    for (name, digest) in incoming {
        if let Some(head_digest) = head.get(name) {
            if head_digest == digest
                || previous.and_then(|prior| prior.get(name)) != Some(head_digest)
            {
                continue;
            }
            predecessors.insert(name.clone(), head_digest.clone());
        }
        output.insert(name.clone(), digest.clone());
    }
    (output, predecessors)
}

pub(in crate::cloud) enum Publication {
    Accepted(Response),
    ReconcileAtRelay,
    Retry,
}

pub(in crate::cloud) struct Input<'a> {
    pub doc: &'a str,
    pub page: &'a str,
    pub basis: (&'a str, &'a str),
    pub bytes: &'a [u8],
    pub sha: &'a str,
    pub capture: &'a str,
    pub assets: &'a BTreeMap<String, String>,
    /// Last common asset bindings witnessed when this source was frozen.
    pub previous_assets: Option<&'a BTreeMap<String, String>>,
}

pub(in crate::cloud) async fn publish(
    client: &Client,
    config: &CloudConfig,
    cloud: &CloudState,
    input: Input<'_>,
    actual_editor: bool,
    frozen_directory: impl FnOnce() -> Option<PathBuf>,
) -> Publication {
    use Publication::*;
    let url = format!(
        "{}/api/documents/{}/pages/{}/rm-editor-result",
        config.url, input.doc, input.page
    );
    let Ok(proof) = serde_json::to_string(input.assets) else {
        return Retry;
    };
    if !valid_asset_proof(input.assets)
        || proof.len() > MAX_ASSET_PROOF
        || input
            .previous_assets
            .is_some_and(|proof| !valid_asset_proof(proof))
        || input.bytes.is_empty()
        || input.bytes.len() as u64 > MAX_PAGE_BYTES
        || sha256_hex(input.bytes) != input.sha
    {
        return Retry;
    }
    let source_headers = |request: reqwest::RequestBuilder| {
        request
            .header("x-device-token", &config.token)
            .header(CAPTURE, input.capture)
            .header("x-weft-native-input-base-revision", input.basis.0)
            .header("x-weft-native-input-base-sha256", input.basis.1)
            .header("x-weft-native-input-sha256", input.sha)
            .header(ASSET_DIGESTS, &proof)
    };
    let Ok(head) = send_paced(source_headers(client.get(&url))).await else {
        return Retry;
    };
    let capability = head.headers().get(CAPABILITY);
    if capability.is_none() && matches!(head.status().as_u16(), 404 | 405) {
        return ReconcileAtRelay;
    }
    if capability.is_none_or(|value| value != "1") || head.status().as_u16() != 200 {
        return Retry;
    }
    if head
        .headers()
        .get(RESULT_REPLAYED)
        .is_some_and(|v| v == "1")
    {
        return if head.headers().get(CAPTURE).and_then(|v| v.to_str().ok()) == Some(input.capture)
            && head
                .headers()
                .get(SHA)
                .and_then(|v| v.to_str().ok())
                .is_some_and(is_digest)
        {
            Accepted(head)
        } else {
            Retry
        };
    }
    let header = |name| {
        head.headers()
            .get(name)
            .and_then(|h| h.to_str().ok())
            .map(str::to_owned)
    };
    let Some(revision) = header("x-rm-revision").filter(|v| valid_ops_revision(v) || is_digest(v))
    else {
        return Retry;
    };
    let Some(sha) = header(SHA).filter(|v| is_digest(v)) else {
        return Retry;
    };
    if head.headers().get_all(HEAD_ASSETS).iter().count() != 1 {
        return Retry;
    }
    let Some(raw_head_proof) = header(HEAD_ASSETS) else {
        return Retry;
    };
    let Some(head_assets) = head_asset_proof(&raw_head_proof) else {
        return Retry;
    };
    let (output_assets, predecessors) =
        asset_bindings(&head_assets, input.assets, input.previous_assets);
    let (Ok(output_proof), Ok(predecessor_proof)) = (
        serde_json::to_string(&output_assets),
        serde_json::to_string(&predecessors),
    ) else {
        return Retry;
    };
    if output_assets.len() > MAX_ASSETS
        || output_proof.len() > MAX_ASSET_PROOF
        || predecessor_proof.len() > MAX_ASSET_PROOF
    {
        return Retry;
    }
    let Some(local) = bounded_bytes(head, MAX_PAGE_BYTES as usize).await else {
        return Retry;
    };
    if sha256_hex(&local) != sha || !stock_observation_approved(cloud) {
        return Retry;
    }

    let direct_save = actual_editor && revision == input.basis.0 && sha == input.basis.1;
    let needs_scratch = local != input.bytes && !direct_save;
    let needs_bundle = input
        .assets
        .iter()
        .any(|(name, digest)| head_assets.get(name) != Some(digest));

    let mut remaining = MAX_PAGE_BYTES as usize;
    let mut frozen = BTreeMap::new();
    if !input.assets.is_empty() && (needs_scratch || needs_bundle) {
        let Some(directory) = frozen_directory() else {
            return Retry;
        };
        for (name, digest) in input.assets {
            let Ok(bytes) =
                read_exact_local(&directory, name, (remaining as u64).min(MAX_ASSET_BYTES))
            else {
                return Retry;
            };
            if bytes.is_empty() || bytes.len() > remaining || sha256_hex(&bytes) != *digest {
                return Retry;
            }
            remaining -= bytes.len();
            frozen.insert(name.clone(), bytes);
        }
    }
    let bundle = if needs_bundle {
        let names = input.assets.keys().cloned().collect::<Vec<_>>();
        let Ok(bundle) = capture_stock_recovery_bytes(
            input.doc,
            input.page,
            input.basis.0,
            input.bytes,
            input.sha,
            &names,
            |name, limit| {
                frozen
                    .get(name)
                    .filter(|bytes| bytes.len() <= limit)
                    .cloned()
                    .ok_or_else(|| io::Error::other("missing frozen editor input asset"))
            },
        ) else {
            return Retry;
        };
        bundle.body
    } else {
        Vec::new()
    };

    let output = if local == input.bytes {
        local
    } else if direct_save {
        // At the exact basis the ordinary editor has already produced the native result.
        input.bytes.to_vec()
    } else {
        let Some((store, bus)) = &cloud.native_editor else {
            return Retry;
        };
        for (name, digest) in &head_assets {
            if output_assets.get(name) != Some(digest) || input.assets.get(name) == Some(digest) {
                continue;
            }
            // The suffix already contains the immutable incoming capture.
            // Only the selected version of this path belongs in the scratch.
            if let Some(original) = frozen.remove(name) {
                remaining += original.len();
            }
            let asset_url = format!(
                "{}/api/documents/{}/pages/{}/assets/{name}",
                config.url, input.doc, input.page,
            );
            let Ok(response) = send_paced(
                client
                    .get(asset_url)
                    .header("x-device-token", &config.token),
            )
            .await
            else {
                return Retry;
            };
            if response.status() != reqwest::StatusCode::OK {
                return Retry;
            }
            let Some(bytes) =
                bounded_bytes(response, remaining.min(MAX_ASSET_BYTES as usize)).await
            else {
                return Retry;
            };
            if bytes.is_empty() || sha256_hex(&bytes) != *digest {
                return Retry;
            }
            remaining -= bytes.len();
            frozen.insert(name.clone(), bytes);
        }
        if !stock_observation_approved(cloud) {
            return Retry;
        }
        let assets = frozen
            .iter()
            .map(|(name, bytes)| NativeConflictAsset { name, bytes })
            .collect::<Vec<_>>();
        match store
            .resolve_native_conflict(bus, &local, input.bytes, &assets)
            .await
        {
            Ok(bytes) => bytes,
            Err(error) => {
                eprintln!(
                    "cloud: native resolution unavailable for {}/{} ({error})",
                    input.doc, input.page
                );
                return Retry;
            }
        }
    };
    if !stock_observation_approved(cloud) {
        return Retry;
    }
    let output_sha = sha256_hex(&output);
    let mut body = Vec::with_capacity(input.bytes.len() + output.len() + bundle.len());
    body.extend_from_slice(input.bytes);
    body.extend_from_slice(&output);
    body.extend_from_slice(&bundle);
    let request = source_headers(client.put(url))
        .header("x-client-id", CLIENT_ID)
        .header("x-base-revision", revision)
        .header("x-weft-native-base-sha256", sha)
        .header("x-weft-native-input-length", input.bytes.len())
        .header("x-weft-native-output-length", output.len())
        .header(HEAD_ASSETS, raw_head_proof)
        .header(OUTPUT_ASSETS, output_proof);
    let request = if direct_save {
        request.header("x-weft-editor-direct-save", "1")
    } else {
        request
    };
    let request = if predecessors.is_empty() {
        request
    } else {
        request.header(ASSET_PREDECESSORS, predecessor_proof)
    };
    let Ok(response) = send_paced(request.body(body)).await else {
        return Retry;
    };
    if response.headers().get(CAPABILITY).is_none_or(|v| v != "1")
        || response
            .headers()
            .get(CAPTURE)
            .and_then(|v| v.to_str().ok())
            != Some(input.capture)
    {
        return Retry;
    }
    if response.status().as_u16() == 200 && acknowledges_output(response.headers(), &output_sha) {
        if response
            .headers()
            .get(RESULT_RETAINED_AFTER_RESTORE)
            .is_some_and(|value| value == "1")
        {
            eprintln!(
                "cloud: preserved frozen page {}/{} after a relay restore",
                input.doc, input.page
            );
        }
        Accepted(response)
    } else {
        Retry
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn head_asset_proof_requires_unique_valid_names_and_digests() {
        let digest = "a".repeat(64);
        let proof = format!(r#"{{"image.png":"{digest}"}}"#);
        assert_eq!(
            head_asset_proof(&proof),
            Some(BTreeMap::from([("image.png".into(), digest.clone())]))
        );
        assert_eq!(head_asset_proof("{}"), Some(BTreeMap::new()));
        assert!(head_asset_proof("[]").is_none());
        assert!(head_asset_proof(&(proof + "{}")).is_none());
        assert!(head_asset_proof(&format!(
            r#"{{"image.png":"{digest}","image.png":"{digest}"}}"#
        ))
        .is_none());
        assert!(head_asset_proof(&format!(r#"{{"../image.png":"{digest}"}}"#)).is_none());
        assert!(head_asset_proof(r#"{"image.png":"wrong"}"#).is_none());
    }
    #[test]
    fn asset_bindings_replace_only_when_the_frozen_predecessor_is_head() {
        let head = BTreeMap::from([
            ("same.png".into(), "head".into()),
            ("head.png".into(), "only-head".into()),
        ]);
        let incoming = BTreeMap::from([
            ("same.png".into(), "input".into()),
            ("input.png".into(), "only-input".into()),
        ]);
        for previous in [
            None,
            Some(BTreeMap::from([("same.png".into(), "old".into())])),
            Some(incoming.clone()),
        ] {
            let (chosen, predecessors) = asset_bindings(&head, &incoming, previous.as_ref());
            assert_eq!(chosen["same.png"], "head");
            assert_eq!(chosen["head.png"], "only-head");
            assert_eq!(chosen["input.png"], "only-input");
            assert!(predecessors.is_empty());
        }
        let (chosen, predecessors) = asset_bindings(&head, &incoming, Some(&head));
        assert_eq!(chosen["same.png"], "input");
        assert_eq!(
            predecessors,
            BTreeMap::from([("same.png".into(), "head".into())])
        );
    }
    #[test]
    fn acknowledgement_validates_editor_output_and_canonical_digests_separately() {
        use reqwest::header::{HeaderMap, HeaderValue};
        let canonical = "a".repeat(64);
        let output = "b".repeat(64);
        let mut headers = HeaderMap::new();
        headers.insert(SHA, HeaderValue::from_str(&canonical).unwrap());
        assert!(!acknowledges_output(&headers, &output));

        headers.insert(EDITOR_OUTPUT_SHA, HeaderValue::from_str(&output).unwrap());
        assert!(acknowledges_output(&headers, &output));
        assert!(!acknowledges_output(&headers, &canonical));

        headers.insert(SHA, HeaderValue::from_static("not-a-digest"));
        assert!(!acknowledges_output(&headers, &output));
        headers.insert(SHA, HeaderValue::from_str(&canonical).unwrap());
        headers.insert(RESULT_REPLAYED, HeaderValue::from_static("1"));
        assert!(acknowledges_output(&headers, &canonical));
    }
}
