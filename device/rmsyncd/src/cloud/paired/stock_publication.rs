//! Confirm the exact relay head before handing a durable stock write to the broker.

use super::{publication, *};
use crate::{
    stock_broker::{RelayWrites, StockJob, StockWork, StockWrite},
    stock_intake::uuid,
    stock_observer::paired_asset_free_page,
};
use tokio::sync::mpsc;

pub(super) struct Publisher<'a> {
    writes: &'a RelayWrites,
    sender: Option<&'a mpsc::Sender<Vec<StockWork>>>,
    after: Option<(String, String)>,
    previous: Option<CloudState>,
    state_path: PathBuf,
}

impl<'a> Publisher<'a> {
    pub(super) fn new(
        writes: &'a RelayWrites,
        sender: Option<&'a mpsc::Sender<Vec<StockWork>>>,
        config_path: &Path,
        previous_identity: &str,
    ) -> Self {
        let state_path = config_path.with_file_name("cloud-state.json");
        let previous = publication::read_json::<CloudState>(&state_path, RECOVERY_RESPONSE_LIMIT)
            .ok()
            .flatten()
            .filter(|state| state.cloud_identity == previous_identity);
        Self {
            writes,
            sender,
            after: None,
            previous,
            state_path,
        }
    }

    fn imported_base(&self, key: &str) -> Option<NativeBasis> {
        let state = self.previous.as_ref()?;
        let basis = state.accepted_native.get(key)?;
        if state.revisions.get(key) != Some(&basis.revision)
            || state.pushed.get(key) != Some(&basis.sha256)
            || asset_install::Intents::has_saved_page_intent(
                &self.state_path,
                &state.cloud_identity,
                key,
            )
            .ok()?
        {
            return None;
        }
        Some(basis.clone())
    }

    pub(super) async fn advance(
        &mut self,
        client: &reqwest::Client,
        config: &CloudConfig,
        cloud: &CloudState,
    ) -> io::Result<()> {
        if self.sender.is_some_and(|sender| sender.capacity() == 0) {
            return Ok(());
        }
        self.writes.check()?;
        let mut pages = self
            .writes
            .pending()?
            .into_iter()
            .collect::<std::collections::BTreeSet<_>>();
        pages.extend(cloud.protected.keys().filter_map(|key| {
            let (doc, page) = key.split_once('/')?;
            (uuid(doc) && uuid(page)).then(|| (doc.to_owned(), page.to_owned()))
        }));
        let mut batch = Vec::new();
        let mut examined = None;
        let deadline = tokio::time::Instant::now() + RECOVERY_TIMEOUT;
        let ordered = pages
            .iter()
            .filter(|key| self.after.as_ref().is_none_or(|after| *key > after))
            .chain(
                pages
                    .iter()
                    .filter(|key| self.after.as_ref().is_some_and(|after| *key <= after)),
            );
        for (doc, page) in ordered.take(8) {
            if tokio::time::Instant::now() >= deadline {
                break;
            }
            match self
                .prepare(client, config, cloud, doc, page, deadline)
                .await
            {
                Ok(Some((job, install))) => batch.push(StockWork::Page(StockWrite {
                    doc: doc.clone(),
                    page: page.clone(),
                    job,
                    install,
                })),
                Ok(None) => (),
                Err(error) => eprintln!("paired relay publication {doc}/{page}: {error}"),
            }
            examined = Some((doc.clone(), page.clone()));
        }
        if examined.is_some() {
            self.after = examined;
        }
        if let Some(sender) = self.sender.filter(|_| !batch.is_empty()) {
            self.writes.check()?;
            let _ = sender.try_send(batch);
        }
        Ok(())
    }

    async fn prepare(
        &self,
        client: &reqwest::Client,
        config: &CloudConfig,
        cloud: &CloudState,
        doc: &str,
        page: &str,
        deadline: tokio::time::Instant,
    ) -> io::Result<Option<(crate::stock_broker::StockJob, bool)>> {
        let Some(scope) = self.writes.scope(doc, page, &cloud.exclusions) else {
            return Ok(None);
        };
        let ancestry = scope.ancestry();
        let mut previous = self.writes.job_header(doc, page)?;
        if let Some(job) = previous.as_ref().filter(|job| scope == job.base.scope) {
            // An already installed target can be certified locally. This
            // observation never permits a second replacement after parking.
            if self.writes.matches(doc, page, &job.target.sha256)? {
                return Ok(Some((job.clone(), false)));
            }
            if let Some(authority) = confirm(
                client,
                config,
                doc,
                page,
                &job.base.basis,
                &job.target,
                deadline,
                &ancestry,
            )
            .await
            {
                if authority == job.authority {
                    return Ok(Some((job.clone(), true)));
                }
                // An ordinary relay restart fences old approvals. Bind the
                // same exact base and target to the new confirmation.
                let Some((_, bytes)) = self.writes.job(doc, page)? else {
                    return Ok(None);
                };
                let renewed = StockJob {
                    authority,
                    ..job.clone()
                };
                if self
                    .writes
                    .enqueue(doc, page, &renewed, &bytes, Some(job))?
                {
                    return Ok(Some((renewed, true)));
                }
            }
        }
        let Some(dir) = recovery_dir(cloud, doc, page) else {
            return Ok(None);
        };
        let key = format!("{doc}/{page}");
        let Some(saved) = recovery::load(&dir).filter(|saved| {
            cloud.protected.get(&key).is_some_and(|(revision, assets)| {
                revision == &saved.head.revision && assets == &saved.asset_revision
            }) && publication::supported_publication(&saved.head, &saved.asset_revision)
        }) else {
            return Ok(None);
        };
        let target = NativeBasis {
            revision: saved.head.revision.clone(),
            sha256: saved.head.native_sha256.clone(),
        };
        if !valid_ops_revision(&target.revision) && target.revision != target.sha256 {
            return Ok(None);
        }
        let Some(body) = recovery::read_verified_native(&dir, &saved)
            .filter(|body| paired_asset_free_page(body))
        else {
            return Ok(None);
        };
        let mut existing = self.writes.anchor(doc, page)?;
        if existing.as_ref().is_some_and(|anchor| {
            regressed_revision(Some(&anchor.basis.revision), &target.revision)
                || (target.revision == anchor.basis.revision
                    && target.sha256 != anchor.basis.sha256)
        }) {
            return Ok(None);
        }
        let mut confirmed = None;
        if let Some(prior) = existing.as_ref().filter(|anchor| anchor.scope != scope) {
            let Some(stamp) = self.writes.matching_page(doc, page, &prior.basis.sha256)? else {
                return Ok(None);
            };
            let Some(authority) = confirm(client, config, doc, page, &prior.basis, &target, deadline, &ancestry).await else {
                return Ok(None);
            };
            let next = crate::stock_broker::StockAnchor {
                basis: prior.basis.clone(),
                scope: scope.clone(),
                authority: authority.clone(),
            };
            if !self.writes.rebind(doc, page, prior, &next, &stamp, &cloud.exclusions, deadline.into_std())? {
                return Ok(None);
            }
            existing = Some(next);
            previous = None;
            confirmed = Some(authority);
        }
        if previous.as_ref().is_some_and(|job| {
            job.base.scope != scope || job.target.revision == target.revision
                || regressed_revision(Some(&job.target.revision), &target.revision)
        }) {
            return Ok(None);
        }
        if previous.is_none() && self.writes.matches(doc, page, &target.sha256)? {
            if existing
                .as_ref()
                .is_none_or(|anchor| anchor.basis != target)
                || self.writes.needs_stock_basis(doc, page)
            {
                if let Some(authority) =
                    confirm(client, config, doc, page, &target, &target, deadline, &ancestry).await
                {
                    self.writes.adopt_current(
                        doc,
                        page,
                        &crate::stock_broker::StockAnchor {
                            basis: target,
                            scope,
                            authority,
                        },
                    )?;
                }
            }
            return Ok(None);
        }
        let basis = match &existing {
            Some(base) => base.basis.clone(),
            None => {
                let Some(basis) = self.imported_base(&key) else {
                    return Ok(None);
                };
                if regressed_revision(Some(&basis.revision), &target.revision)
                    || (basis.revision == target.revision && basis.sha256 != target.sha256)
                    || !self.writes.matches(doc, page, &basis.sha256)?
                {
                    return Ok(None);
                }
                basis
            }
        };
        let confirmed = match confirmed {
            Some(authority) => Some(authority),
            None => confirm(client, config, doc, page, &basis, &target, deadline, &ancestry).await,
        };
        let Some(authority) = confirmed else {
            return Ok(None);
        };
        let base = if let Some(base) = existing {
            base
        } else {
            let base = crate::stock_broker::StockAnchor {
                basis,
                scope,
                authority: authority.clone(),
            };
            self.writes.adopt(doc, page, &base)?;
            if self.writes.anchor(doc, page)?.as_ref() != Some(&base) {
                return Ok(None);
            }
            base
        };
        let job = StockJob {
            base,
            target,
            authority,
        };
        Ok(self
            .writes
            .enqueue(doc, page, &job, &body, previous.as_ref())?
            .then_some((job, true)))
    }
}

async fn confirm(
    client: &reqwest::Client,
    config: &CloudConfig,
    doc: &str,
    page: &str,
    base: &NativeBasis,
    target: &NativeBasis,
    deadline: tokio::time::Instant,
    ancestry: &str,
) -> Option<String> {
    let remaining = deadline.checked_duration_since(tokio::time::Instant::now())?;
    publication::confirm_target(client, config, doc, page, base, target, remaining, Some(ancestry))
        .await?
        .0
}

pub(crate) async fn revalidate(
    writes: &RelayWrites,
    client: &reqwest::Client,
    doc: &str,
    page: &str,
    job: &StockJob,
) -> Option<Vec<String>> {
    let config = writes.pairing().ok()?;
    let verify = async {
        let excluded = fetch_exclusions(client, &config)
            .await?
            .into_iter()
            .collect::<Vec<_>>();
        if writes.scope(doc, page, &excluded).as_ref() != Some(&job.base.scope) {
            return None;
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        (confirm(
            client,
            &config,
            doc,
            page,
            &job.base.basis,
            &job.target,
            deadline,
            &job.base.scope.ancestry(),
        )
        .await
        .as_deref()
            == Some(job.authority.as_str()))
        .then_some(excluded)
    };
    tokio::time::timeout(Duration::from_secs(3), verify)
        .await
        .ok()
        .flatten()
}
