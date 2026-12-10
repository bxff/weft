//! Relay publication of page bytes retained by the stock sync observer.

use crate::cloud::CloudConfig;
use reqwest::{Client, Url};
use serde::Deserialize;
use std::time::Duration;

const MAX_PAGE_BYTES: usize = 32 * 1024 * 1024;
pub(crate) type IntakeError = Box<dyn std::error::Error + Send + Sync>;

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum IntakeStatus {
    Accepted,
    Held,
}

pub(crate) enum Preflight {
    Upload,
    Received(IntakeStatus),
    UnknownPage,
}

#[derive(PartialEq, Eq)]
pub(crate) struct DiscoveryMetadata {
    pub(crate) title: String,
    pub(crate) times: [Option<u64>; 3],
}

#[derive(Deserialize)]
struct Rejection {
    reason: String,
}

#[derive(Deserialize)]
struct DiscoveryReceipt {
    id: String,
    page: String,
    sha256: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    status: IntakeStatus,
    capture_id: String,
    sha256: String,
}

pub(crate) struct StockIntake {
    client: Client,
    relay: String,
    token: String,
}

pub(crate) fn uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_digit() || matches!(byte, b'a'..=b'f')
            }
        })
}

pub(crate) fn relay_url(config: &CloudConfig) -> Result<String, IntakeError> {
    let relay = Url::parse(&config.url)?;
    if !matches!(relay.scheme(), "http" | "https")
        || !relay.username().is_empty()
        || relay.password().is_some()
        || relay.query().is_some()
        || relay.fragment().is_some()
        || config.token.is_empty()
    {
        return Err("invalid Weft relay pairing".into());
    }

    Ok(relay.as_str().trim_end_matches('/').to_owned())
}

impl StockIntake {
    pub(crate) fn new(config: &CloudConfig) -> Result<Self, IntakeError> {
        let relay = relay_url(config)?;
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(60))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Self {
            client,
            relay,
            token: config.token.clone(),
        })
    }

    fn endpoint(
        &self,
        doc: &str,
        page: &str,
        capture: &str,
        digest: &str,
        path: &str,
    ) -> Result<String, IntakeError> {
        if ![doc, page, capture].into_iter().all(uuid)
            || digest.len() != 64
            || !digest
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err("invalid stock page capture".into());
        }
        Ok(format!(
            "{}/api/documents/{doc}/pages/{page}/{path}",
            self.relay
        ))
    }

    fn require_scope(response: &reqwest::Response) -> Result<(), IntakeError> {
        if response
            .headers()
            .get("x-weft-stock-scope")
            .is_some_and(|h| h == "parents-v2")
        {
            Ok(())
        } else {
            Err("relay did not confirm stock ancestry enforcement".into())
        }
    }

    async fn receipt(
        response: reqwest::Response,
        capture: &str,
        digest: &str,
    ) -> Result<IntakeStatus, IntakeError> {
        if response.status() != reqwest::StatusCode::OK {
            return Err("stock page intake did not return a receipt".into());
        }
        let receipt: Receipt = crate::cloud::bounded_json(response, 4096)
            .await
            .ok_or("invalid stock page intake receipt")?;
        if receipt.capture_id != capture || receipt.sha256 != digest {
            return Err("stock page intake receipt does not match the capture".into());
        }
        Ok(receipt.status)
    }

    /// A prior receipt avoids opening or transmitting the retained body.
    pub(crate) async fn preflight(
        &self,
        doc: &str,
        page: &str,
        capture: &str,
        digest: &str,
        parents: &str,
    ) -> Result<Preflight, IntakeError> {
        let response = self
            .client
            .get(self.endpoint(doc, page, capture, digest, "stock-native")?)
            .header("x-device-token", &self.token)
            .header("x-weft-stock-capture", capture)
            .header("x-weft-stock-sha256", digest)
            .header("x-weft-stock-parents", parents)
            .send()
            .await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            Self::require_scope(&response)?;
            let denial: Rejection = crate::cloud::bounded_json(response, 4096)
                .await
                .ok_or("untyped stock page rejection")?;
            if denial.reason == "unknown-page" {
                return Ok(Preflight::UnknownPage);
            }
            return Err("stock page admission refused".into());
        }
        let response = response.error_for_status()?;
        Self::require_scope(&response)?;
        if response.status() == reqwest::StatusCode::NO_CONTENT {
            return Ok(Preflight::Upload);
        }
        Ok(Preflight::Received(Self::receipt(response, capture, digest).await?))
    }

    fn discovery_request(
        &self,
        method: reqwest::Method,
        doc: &str,
        page: &str,
        capture: &str,
        digest: &str,
    ) -> Result<reqwest::RequestBuilder, IntakeError> {
        Ok(self
            .client
            .request(
                method,
                self.endpoint(doc, page, capture, digest, "stock-new")?,
            )
            .header("x-device-token", &self.token)
            .header("x-weft-stock-capture", capture)
            .header("x-weft-stock-sha256", digest)
            .header("x-weft-stock-parents", "root")
            .header("x-weft-stock-template", "Blank"))
    }

    async fn confirm_discovery(
        response: reqwest::Response,
        doc: &str,
        page: &str,
        digest: &str,
    ) -> Result<(), IntakeError> {
        let receipt: DiscoveryReceipt = crate::cloud::bounded_json(response, 4096)
            .await
            .ok_or("invalid stock discovery receipt")?;
        if receipt.id != doc || receipt.page != page || receipt.sha256 != digest {
            return Err("stock discovery receipt does not match the capture".into());
        }
        Ok(())
    }

    pub(crate) async fn preflight_discovery(
        &self,
        doc: &str,
        page: &str,
        capture: &str,
        digest: &str,
    ) -> Result<(), IntakeError> {
        let response = self
            .discovery_request(reqwest::Method::GET, doc, page, capture, digest)?
            .send()
            .await?
            .error_for_status()?;
        Self::require_scope(&response)?;
        if response.status() == reqwest::StatusCode::NO_CONTENT {
            Ok(())
        } else {
            Err("stock discovery preflight was not confirmed".into())
        }
    }

    pub(crate) async fn submit_discovery(
        &self,
        doc: &str,
        page: &str,
        capture: &str,
        digest: &str,
        metadata: &DiscoveryMetadata,
        bytes: Vec<u8>,
    ) -> Result<(), IntakeError> {
        if bytes.is_empty() || bytes.len() > MAX_PAGE_BYTES {
            return Err("invalid stock discovery capture".into());
        }
        let title = metadata
            .title
            .as_bytes()
            .iter()
            .flat_map(|b| {
                const HEX: &[u8; 16] = b"0123456789ABCDEF";
                [b'%', HEX[(b >> 4) as usize], HEX[(b & 15) as usize]]
            })
            .collect::<Vec<_>>();
        let mut request = self
            .discovery_request(reqwest::Method::PUT, doc, page, capture, digest)?
            .header("x-weft-stock-title", title)
            .header(reqwest::header::CONTENT_TYPE, "application/octet-stream");
        if metadata.times.iter().any(Option::is_some) {
            request = request.header(
                "x-weft-stock-times",
                serde_json::to_string(&metadata.times)?,
            );
        }
        let response = request.body(bytes).send().await?.error_for_status()?;
        Self::require_scope(&response)?;
        if response.status() != reqwest::StatusCode::CREATED {
            return Err("stock discovery did not return a receipt".into());
        }
        Self::confirm_discovery(response, doc, page, digest).await
    }

    /// A passive file capture supplies no trustworthy editor predecessor.
    pub(crate) async fn submit_historical(
        &self,
        doc: &str,
        page: &str,
        capture: &str,
        digest: &str,
        parents: &str,
        bytes: Vec<u8>,
    ) -> Result<IntakeStatus, IntakeError> {
        if bytes.is_empty() || bytes.len() > MAX_PAGE_BYTES {
            return Err("invalid stock page capture".into());
        }
        let response = self
            .client
            .put(self.endpoint(doc, page, capture, digest, "stock-native")?)
            .header("x-device-token", &self.token)
            .header("x-weft-stock-capture", capture)
            .header("x-weft-stock-sha256", digest)
            .header("x-weft-stock-parents", parents)
            .header("x-weft-stock-historical", "1")
            .body(bytes)
            .send()
            .await?
            .error_for_status()?;
        Self::require_scope(&response)?;
        Self::receipt(response, capture, digest).await
    }
}
