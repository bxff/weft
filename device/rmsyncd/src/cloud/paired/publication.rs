//! Publish an exact Weft ink revision to a notebook that stock already has.

use super::editor_merge::{self, Enrollment, EnrollmentResult, MergeResult, Origin, Receipt};
use super::editor_saves::{Batch, EditorSaves, Moves};
use super::*;
use crate::native_capture::{free_bytes, STOCK_FREE_RESERVE};
use crate::stock_broker::{EditorCreationPermit, EditorProcess, PageNotifications, StockInstallPermit};
use crate::stock_observer::{ancestry_header, paired_asset_free_page, paired_ink_scope};
use crate::store::{atomic_write_durable, sha256_hex, FileStamp, StockIndexedPage};
use std::{
    fs::{File, OpenOptions},
    os::unix::fs::OpenOptionsExt,
};

#[derive(Deserialize, Serialize)]
struct Publication {
    scope: String,
    #[serde(default)]
    ordered_scope: bool,
    base: NativeBasis,
    preimage: FileStamp,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    staged: Option<FileStamp>,
    #[serde(default)]
    receipt_install: bool,
    target: NativeBasis,
    pending_install: bool,
    editor_notified: bool,
    stock_requested: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stock_indexed: Option<StockIndexedPage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    origin: Option<Origin>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    capture: Option<InkCapture>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    local_base: Option<String>,
}

impl Publication {
    fn installed_sha(&self) -> &str {
        self.origin
            .as_ref()
            .map_or(&self.target.sha256, |origin| &origin.marked_sha256)
    }

    fn preimage_sha(&self) -> &str {
        self.local_base.as_deref().unwrap_or(&self.base.sha256)
    }

    fn canonical_origin(&self) -> bool {
        self.origin.as_ref().is_some_and(|origin| origin.enrollment.canonical())
    }

    fn canonical_install(&self) -> bool {
        self.receipt_install || self.canonical_origin()
    }

    fn names_install(&self, local: &str, generation: &FileStamp) -> bool {
        local == self.installed_sha()
            && self.staged.as_ref().map_or(!self.canonical_install(), |staged| {
                generation.installed_from(staged)
            })
    }
}

#[derive(Deserialize, Serialize)]
struct InkCapture {
    id: String,
    sha256: String,
    stamp: FileStamp,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    receipt: Option<Receipt>,
    #[serde(default)]
    held: bool,
}

struct ArmedSave {
    scope: String,
    publication: NativeBasis,
    directory: PathBuf,
    merge_allowed: bool,
    observed: bool,
    moves: Option<i32>,
}

#[derive(Serialize)]
struct RetainedSave<'a> {
    // The publication that armed this watch. A later close event does not
    // prove that the editor based its save on those bytes.
    paired_revision: &'a NativeBasis,
    sha256: &'a str,
    named_generation: Option<&'a FileStamp>,
}

#[derive(Clone, Copy)]
pub(super) enum Destination<'a> {
    Shared(&'a PageNotifications),
    Isolated(&'a PageNotifications),
}

impl<'a> Destination<'a> {
    fn notifications(self) -> &'a PageNotifications {
        match self {
            Self::Shared(link) | Self::Isolated(link) => link,
        }
    }

    fn isolated(self) -> bool {
        matches!(self, Self::Isolated(_))
    }
}

#[derive(Clone, Copy)]
enum InstallPermit<'a> {
    Shared(&'a StockInstallPermit),
    Isolated(&'a EditorCreationPermit),
}

impl InstallPermit<'_> {
    fn is_current(self) -> bool {
        match self {
            Self::Shared(permit) => permit.is_current(),
            Self::Isolated(permit) => permit.is_current(),
        }
    }
}

pub(super) struct Publisher<'a> {
    config_path: &'a Path,
    config_bytes: &'a [u8],
    previous: Option<CloudState>,
    destination: Destination<'a>,
    done: HashMap<String, (String, String)>,
    // Only observe transitions from writes made in this broker session.
    index_before_write: HashMap<String, (NativeBasis, StockIndexedPage)>,
    saves: Option<EditorSaves>,
    moves: Option<Moves>,
    armed: HashMap<String, ArmedSave>,
    editor: Option<EditorProcess>,
    witnessed: HashSet<String>,
    after: Option<String>,
}

impl<'a> Publisher<'a> {
    pub(super) fn new(
        config_path: &'a Path,
        config_bytes: &'a [u8],
        previous_identity: String,
        destination: Destination<'a>,
    ) -> Self {
        let previous = read_json::<CloudState>(
            &config_path.with_file_name("cloud-state.json"),
            RECOVERY_RESPONSE_LIMIT,
        )
        .ok()
        .flatten()
        .filter(|state| state.cloud_identity == previous_identity);
        Self {
            config_path,
            config_bytes,
            previous,
            destination,
            done: HashMap::new(),
            index_before_write: HashMap::new(),
            saves: EditorSaves::new().ok(),
            moves: Moves::new().ok(),
            armed: HashMap::new(),
            editor: None,
            witnessed: HashSet::new(),
            after: None,
        }
    }

    pub(super) async fn advance(
        &mut self,
        store: &Store,
        client: &reqwest::Client,
        config: &CloudConfig,
        cloud: &mut CloudState,
    ) {
        let (editor, shared, isolated);
        let permit = match self.destination {
            Destination::Shared(link) => {
                let Some(ready) = link.ready().await else { return };
                editor = ready.editor;
                shared = ready.install;
                shared.as_ref().map(InstallPermit::Shared)
            }
            Destination::Isolated(link) => {
                let Some(permit) = link.first_creation().await else { return };
                editor = permit.editor();
                isolated = permit;
                Some(InstallPermit::Isolated(&isolated))
            }
        };
        self.editor = Some(editor);
        if self.armed.values().any(|save| save.observed && save.merge_allowed) {
            let invalid = self.moves.as_ref().and_then(|moves| moves.invalidated().ok());
            self.invalidate_idle_observations(store, |save, page| {
                invalid.as_ref().is_none_or(|keys| {
                    save.moves.is_none_or(|wd| keys.contains(&(wd, page.to_owned())))
                })
            });
        }
        let mut pages = cloud
            .protected
            .keys()
            .filter(|key| {
                self.done.get(*key) != cloud.protected.get(*key) || self.witnessed.contains(*key)
            })
            .cloned()
            .collect::<Vec<_>>();
        pages.sort_unstable();
        let start = self.after.as_ref().map_or(0, |after| {
            pages.partition_point(|key| key <= after) % pages.len().max(1)
        });
        let deadline = tokio::time::Instant::now() + RECOVERY_TIMEOUT;
        let mut ordered = pages
            .iter()
            .cycle()
            .skip(start)
            .take(pages.len())
            .collect::<Vec<_>>();
        ordered.sort_by_key(|key| !self.witnessed.contains(*key));
        for key in ordered.into_iter().take(8) {
            if tokio::time::Instant::now() >= deadline {
                break;
            }
            self.after = Some(key.clone());
            let Some((doc, page)) = key.split_once('/') else {
                continue;
            };
            let Some(dir) = recovery_dir(cloud, doc, page) else {
                continue;
            };
            let Some(marker) = cloud.protected.get(key) else {
                continue;
            };
            let Some(checkpoint) = recovery::load(&dir).filter(|saved| {
                saved.head.revision == marker.0 && saved.asset_revision == marker.1
            }) else {
                continue;
            };
            let Some(budget) = cloud.recovery_budget.as_mut() else {
                continue;
            };
            match self
                .publish(
                    store,
                    client,
                    config,
                    &cloud.exclusions,
                    key,
                    doc,
                    page,
                    &dir,
                    checkpoint,
                    budget,
                    deadline,
                    permit,
                )
                .await
            {
                Ok(true) => {
                    self.done.insert(key.clone(), marker.clone());
                }
                Ok(false) => (),
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => (),
                Err(error) => eprintln!("paired publication {key}: {error}"),
            }
        }
    }

    fn same_pairing(&self) -> bool {
        self.destination.notifications().is_live()
            && fs::read(self.config_path).is_ok_and(|bytes| bytes == self.config_bytes)
    }

    fn imported_base(&self, key: &str, local: &str) -> Option<NativeBasis> {
        let state = self.previous.as_ref()?;
        let basis = state.accepted_native.get(key)?;
        if basis.sha256 != local
            || state.revisions.get(key) != Some(&basis.revision)
            || state.pushed.get(key) != Some(&basis.sha256)
            || asset_install::Intents::has_saved_page_intent(
                &self.config_path.with_file_name("cloud-state.json"),
                &state.cloud_identity,
                key,
            )
            .ok()?
        {
            return None;
        }
        Some(basis.clone())
    }

    async fn publish(
        &mut self,
        store: &Store,
        client: &reqwest::Client,
        config: &CloudConfig,
        excluded: &[String],
        key: &str,
        doc: &str,
        page: &str,
        dir: &Path,
        checkpoint: recovery::Checkpoint,
        budget: &mut recovery::Budget,
        deadline: tokio::time::Instant,
        permit: Option<InstallPermit<'_>>,
    ) -> io::Result<bool> {
        let supported = supported_publication(&checkpoint.head, &checkpoint.asset_revision);
        let journal = dir.join("paired-publication.json");
        let mut saved = read_json::<Publication>(&journal, 4096)?;
        if !supported && !saved.as_ref().is_some_and(|record| record.pending_install) {
            return Ok(true);
        }
        let isolated = self.destination.isolated();
        let scope = || paired_ink_scope(&store.xochitl_dir, doc, page, excluded)
            .map(|(parents, files)| if isolated { ancestry_header(&files) } else { parents });
        let Some(parents) = scope() else {
            return Ok(false);
        };
        let (before, generation) = store.read_paired_page(doc, page)?;
        let local = sha256_hex(&before);
        let target = NativeBasis {
            revision: checkpoint.head.revision.clone(),
            sha256: checkpoint.head.native_sha256.clone(),
        };
        let mut confirmed = None;
        if let Some(record) = saved.as_mut().filter(|record| {
            record.scope != parents || record.ordered_scope != isolated
        }) {
            // A move can carry the same installed editor generation. Keep
            // its enrollment intact, and never move an attempted capture.
            let known = if record.pending_install {
                record.editor_notified && record.capture.is_none()
                    && record.staged.is_some() && record.names_install(&local, &generation)
            } else {
                record.target.sha256 == local
            };
            if !isolated || !supported || !known || !paired_asset_free_page(&before)
                || !permit.is_some_and(InstallPermit::is_current)
            {
                return Ok(false);
            }
            let Some(timeout) = deadline.checked_duration_since(tokio::time::Instant::now()) else {
                return Ok(false);
            };
            confirmed = confirm_target(client, config, doc, page, &record.target, &target,
                timeout, Some(&parents)).await;
            let Some((authority, _)) = &confirmed else { return Ok(false) };
            if record.origin.as_ref().is_some_and(|origin| {
                authority.as_ref() != Some(&origin.enrollment.authority)
            }) || tokio::time::Instant::now() >= deadline || !self.same_pairing() || !permit.is_some_and(InstallPermit::is_current)
                || scope().as_ref() != Some(&parents)
                || !store.read_paired_page(doc, page).is_ok_and(|(bytes, stamp)| {
                    stamp == generation && sha256_hex(&bytes) == local
                })
            {
                return Ok(false);
            }
            record.scope = parents.clone();
            record.ordered_scope = true;
            save_record(&journal, record)?;
            if let Some(armed) = self.armed.get_mut(key) {
                armed.scope = parents.clone();
            }
        }
        let observed = saved.as_ref().is_some_and(|record| {
            record.origin.as_ref().is_some_and(|origin| origin.enrollment.observed)
                && record.capture.is_none() && record.names_install(&local, &generation)
        });
        if isolated && supported && local == target.sha256 && !self.armed.contains_key(key)
            && saved.as_ref().is_none_or(|record| !record.pending_install || observed)
        {
            let Some(permit) = permit.filter(|permit| permit.is_current()) else { return Ok(false) };
            return self.observe_existing(
                store, client, config, key, doc, page, dir, &journal, budget, deadline,
                permit, &scope, parents, target, generation, &before,
            ).await;
        }
        if let Some(record) = saved
            .as_ref()
            .filter(|record| record.origin.is_some() && record.pending_install)
        {
            if !self.armed.contains_key(key)
                && self
                    .saves
                    .as_mut()
                    .is_some_and(|saves| saves.watch(&store.xochitl_dir.join(doc)).is_ok())
            {
                self.armed.insert(
                    key.to_owned(),
                    ArmedSave {
                        scope: record.scope.clone(),
                        publication: record.target.clone(),
                        directory: dir.to_owned(),
                        merge_allowed: false,
                        observed: record.origin.as_ref().is_some_and(|origin| origin.enrollment.observed),
                        moves: None,
                    },
                );
            }
        }
        if let Some(record) = saved.as_mut().filter(|record| record.pending_install) {
            if let Some((written, previous)) = self.index_before_write.get(key) {
                if written == &record.target
                    && local == record.installed_sha()
                    && self.same_pairing()
                {
                    if let Ok(Some(indexed)) =
                        store.observe_stock_index(doc, page, &local, previous).await
                    {
                        if self.same_pairing() && scope().as_ref() == Some(&record.scope) {
                            // This proves only that the native page and stock index agree.
                            record.stock_indexed = Some(indexed);
                            save_record(&journal, record)?;
                            self.index_before_write.remove(key);
                        }
                    }
                } else {
                    self.index_before_write.remove(key);
                }
            }
        }
        let mut accepted = None;
        let mut installed_base = None;
        if let Some(record) = saved.as_mut().filter(|record| record.pending_install) {
            self.merge_capture(
                store, client, config, key, doc, page, &journal, record, &scope, permit,
            )
            .await?;
            accepted = record.capture.as_ref().and_then(|capture| {
                let receipt = capture.receipt.as_ref()?;
                (capture.sha256 == local && capture.stamp == generation).then(|| NativeBasis {
                    revision: receipt.revision.clone(),
                    sha256: receipt.native_sha256.clone(),
                })
            });
            if record.names_install(&local, &generation) {
                if !paired_asset_free_page(&before) {
                    return Ok(false);
                }
                let canonical = record.canonical_install();
                let target_is_current = record.target == target || (canonical && supported && local == target.sha256
                    && !regressed_revision(Some(&record.target.revision), &target.revision));
                let available_base = canonical && record.capture.is_none()
                    && supported && target.sha256 != local;
                let previous = available_base.then(|| record.target.clone());
                let notified = self
                    .notify(store, doc, page, &journal, record, &scope)
                    .await?;
                if !notified || previous.is_none() {
                    return Ok(notified
                        && (target_is_current || !supported)
                        && !self.index_before_write.contains_key(key)
                        && (canonical || !self.armed.contains_key(key)));
                }
                installed_base = previous;
            }
            // A journal can reach disk even if the final rename never happened.
            // Reuse its retained base only while the original inode is unchanged.
            if accepted.is_none() && installed_base.is_none()
                && (record.preimage_sha() != local
                    || record.preimage != generation
                    || record.editor_notified
                    || record.stock_requested
                    || record.stock_indexed.is_some())
            {
                return Ok(false);
            }
        }
        if !supported {
            return Ok(true);
        }
        let interrupted_record = saved.as_ref().filter(|record| {
            record.canonical_install() && record.pending_install && record.target == target &&
                record.preimage == generation && record.preimage_sha() == local
        });
        let retry_receipt_install = interrupted_record.is_some();
        let interrupted = interrupted_record.and_then(|record| record.origin.clone());
        if local == target.sha256 && accepted.is_none() && !retry_receipt_install {
            // A byte-identical relay checkpoint supplies a common base. This
            // records no local install and sends no notification.
            let record = Publication {
                scope: parents,
                ordered_scope: isolated,
                base: target.clone(),
                preimage: generation,
                staged: None,
                receipt_install: false,
                target,
                pending_install: false,
                editor_notified: true,
                stock_requested: !self.destination.isolated(),
                stock_indexed: None,
                origin: None,
                capture: None,
                local_base: None,
            };
            if self.same_pairing() {
                save_record(&journal, &record)?;
            }
            return Ok(true);
        }
        let Some(permit) = permit.filter(|permit| permit.is_current()) else {
            return Ok(false);
        };
        let receipt_base = accepted.clone();
        let receipt_authority = saved.as_ref().and_then(|record| {
            receipt_base.as_ref()?;
            Some(record.origin.as_ref()?.enrollment.authority.clone())
        });
        let receipt_continuation = saved.as_ref().and_then(|record| {
            receipt_base.as_ref()?;
            Some(record.origin.as_ref()?.continued_by(record.capture.as_ref()?.receipt.as_ref()?))
        });
        let base = accepted.or(installed_base).or_else(|| match saved {
            Some(record) if !record.pending_install && record.target.sha256 == local => {
                Some(record.target)
            }
            Some(record) if record.preimage_sha() == local && record.preimage == generation => {
                Some(record.base)
            }
            None => self.imported_base(key, &local),
            _ => None, // A native save or stock transfer produced different bytes.
        });
        let Some(base) = base else { return Ok(false) };
        if (target.revision == base.revision && target.sha256 != base.sha256)
            || regressed_revision(Some(&base.revision), &target.revision)
        {
            return Ok(false);
        }
        let Some(incoming) = recovery::read_verified_native(dir, &checkpoint) else {
            return Ok(false);
        };
        if !paired_asset_free_page(&before) || !paired_asset_free_page(&incoming) {
            return Ok(true);
        }
        let confirmation = deadline.checked_duration_since(tokio::time::Instant::now());
        let Some(timeout) = confirmation else {
            return Ok(false);
        };
        let ancestry = isolated.then_some(parents.as_str());
        let proof = match confirmed {
            Some(proof) => Some(proof),
            None => confirm_target(client, config, doc, page, &base, &target, timeout, ancestry).await,
        };
        let Some((authority, can_continue)) = proof else {
            return Ok(false);
        };
        if receipt_authority.is_some() && receipt_authority != authority {
            return Ok(false);
        }
        let native_directory = store.xochitl_dir.join(doc);
        let watched = match &mut self.saves {
            Some(saves) => match saves.watch(&native_directory) {
                Ok(()) => true,
                Err(error) => {
                    eprintln!("paired editor saves: {error}");
                    false
                }
            },
            None => false,
        };
        let mut marked = None;
        let mut origin = interrupted;
        if origin.as_ref().is_some_and(|existing| !watched || !can_continue || authority.as_ref() != Some(&existing.enrollment.authority)) {
            self.unwatch_idle(store, doc);
            return Ok(false);
        }
        if let Some(authority) = authority.filter(|_| !retry_receipt_install && origin.is_none() && (receipt_base.as_ref() != Some(&target) || can_continue)) {
            if !watched {
                return Ok(false);
            }
            let context = serde_json::to_string(&generation)?;
            let pairing = sha256_hex(self.config_bytes);
            let inputs = [
                pairing.as_str(),
                doc,
                page,
                &target.revision,
                &target.sha256,
                &authority,
                &context,
                parents.as_str(),
            ];
            let request_id = editor_merge::derived_id(if isolated { &inputs } else { &inputs[..inputs.len() - 1] });
            let journal_anchor = editor_merge::derived_id(&["editor-save", &request_id]);
            let continuation = if receipt_base.as_ref() == Some(&target) {
                let Some(continuation) = receipt_continuation else {
                    self.unwatch_idle(store, doc);
                    return Ok(false);
                };
                Some(continuation)
            } else {
                None
            };
            let enrollment = Enrollment {
                request_id,
                journal_anchor,
                base_revision: target.revision.clone(),
                base_sha256: target.sha256.clone(),
                authority,
                continuation,
                observed: false,
            };
            let enrolled = tokio::time::timeout_at(
                deadline,
                editor_merge::enroll(client, config, doc, page, enrollment, ancestry),
            )
            .await;
            match enrolled {
                Ok(Some(EnrollmentResult::Ready(issued, bytes))) if paired_asset_free_page(&bytes) => {
                    if !issued.enrollment.canonical() {
                        marked = Some(bytes);
                    }
                    origin = Some(issued);
                }
                Ok(Some(EnrollmentResult::Unsupported)) => (),
                _ => {
                    self.unwatch_idle(store, doc);
                    return Ok(false);
                }
            }
        }
        if self.destination.isolated() && origin.is_none()
            && !(retry_receipt_install || receipt_base.as_ref() == Some(&target))
        {
            self.unwatch_idle(store, doc);
            return Ok(false);
        }
        let mut move_watch = None;
        if origin.is_some() {
            move_watch = self
                .moves
                .as_ref()
                .and_then(|moves| moves.arm(&native_directory, page).ok());
            if move_watch.is_none() {
                self.unwatch_idle(store, doc);
                return Ok(false);
            }
        }
        let mut index_before = if self.destination.isolated() {
            None
        } else {
            store
                .stock_index_page(doc, page)
                .ok()
                .flatten()
                .filter(|indexed| hex::encode(indexed.sha256) == local)
        };
        let mut record = Publication {
            scope: parents,
            ordered_scope: isolated,
            local_base: (base.sha256 != local).then(|| local.clone()),
            base,
            preimage: generation,
            staged: None,
            receipt_install: retry_receipt_install || receipt_base.as_ref() == Some(&target),
            target,
            pending_install: true,
            editor_notified: false,
            stock_requested: false,
            stock_indexed: None,
            origin,
            capture: None,
        };
        let expected_scope = record.scope.clone();
        let authorize = || {
            if scope().as_ref() == Some(&expected_scope) && self.same_pairing() && permit.is_current()
                && (!isolated || tokio::time::Instant::now() < deadline)
            {
                Ok(())
            } else {
                Err(io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "paired scope changed before publication",
                ))
            }
        };
        let result = store
            .write_paired_page(
                doc,
                page,
                &local,
                marked.as_deref().unwrap_or(&incoming),
                |stamp, staged| {
                    authorize()?;
                    if *stamp != record.preimage {
                        return Err(io::Error::new(
                            io::ErrorKind::WouldBlock,
                            "paired page changed before publication",
                        ));
                    }
                    let reserve =
                        before.len() + incoming.len() + marked.as_ref().map_or(0, Vec::len) + 4096;
                    if self.destination.isolated() || record.canonical_install() {
                        record.staged = Some(staged.clone());
                    }
                    budget.write(dir, reserve as u64, || {
                        retain(dir, record.preimage_sha(), &before)?;
                        retain(dir, &record.target.sha256, &incoming)?;
                        if let Some(marked) = &marked {
                            retain(dir, record.installed_sha(), marked)?;
                        }
                        save_record(&journal, &record)
                    })?;
                    index_before = index_before
                        .take()
                        .filter(|indexed| store.stock_index_still_named(indexed));
                    Ok(())
                },
                authorize,
            )
            .await
            .map_err(|error| match error {
                WriteError::Io(error) => error,
                WriteError::StaleRevision { .. } => io::Error::new(
                    io::ErrorKind::WouldBlock,
                    "paired page changed before write",
                ),
            });
        if watched {
            if result.is_ok() {
                self.armed.insert(
                    key.to_owned(),
                    ArmedSave {
                        scope: record.scope.clone(),
                        publication: record.target.clone(),
                        directory: dir.to_owned(),
                        merge_allowed: record.origin.is_some(),
                        observed: false,
                        moves: move_watch,
                    },
                );
            } else {
                if let Some((moves, wd)) = self.moves.as_ref().zip(move_watch) {
                    moves.remove(wd, page);
                }
                self.unwatch_idle(store, doc);
            }
        }
        result?;
        if let Some(index_before) = index_before {
            self.index_before_write
                .insert(key.to_owned(), (record.target.clone(), index_before));
        }
        let notified = self
            .notify(store, doc, page, &journal, &mut record, &scope)
            .await?;
        Ok(notified && !self.index_before_write.contains_key(key) && !self.armed.contains_key(key))
    }

    // The editor can publish a save from a shared exact page even if the
    // companion has never written its file. Install the watches before the
    // final digest and generation check, and leave the editor's file alone.
    async fn observe_existing(
        &mut self, store: &Store, client: &reqwest::Client, config: &CloudConfig,
        key: &str, doc: &str, page: &str, dir: &Path, journal: &Path,
        budget: &mut recovery::Budget, deadline: tokio::time::Instant, permit: InstallPermit<'_>,
        scope: &impl Fn() -> Option<String>, parents: String, basis: NativeBasis, generation: FileStamp,
        before: &[u8],
    ) -> io::Result<bool> {
        if !paired_asset_free_page(before) {
            return Ok(true);
        }
        let Some(timeout) = deadline.checked_duration_since(tokio::time::Instant::now()) else {
            return Ok(false);
        };
        let Some((Some(authority), true)) = confirm_target(
            client, config, doc, page, &basis, &basis, timeout, Some(&parents),
        ).await else {
            return Ok(false);
        };
        let document = store.xochitl_dir.join(doc);
        let Some(saves) = &mut self.saves else { return Ok(false) };
        if saves.watch(&document).is_err() { return Ok(false); }
        let Some(moves) = &self.moves else {
            self.unwatch_idle(store, doc);
            return Ok(false);
        };
        let wd = match moves.arm_existing(&document, page) {
            Ok(wd) => wd,
            Err(error) => {
                self.unwatch_idle(store, doc);
                return Err(error);
            }
        };
        let result = async {
            let writer = self.editor.and_then(EditorProcess::invocation);
            let Some(writer) = writer else { return Ok(false) };
            let stamped = serde_json::to_string(&generation)?;
            let pairing = sha256_hex(self.config_bytes);
            let request_id = editor_merge::derived_id(&[
                "observe-editor", &pairing, doc, page, &basis.revision, &basis.sha256,
                &authority, &parents, &stamped, &writer,
            ]);
            let enrollment = Enrollment {
                journal_anchor: editor_merge::derived_id(&["editor-save", &request_id]),
                request_id, base_revision: basis.revision.clone(), base_sha256: basis.sha256.clone(),
                authority, continuation: None, observed: true,
            };
            let enrolled = tokio::time::timeout_at(deadline,
                editor_merge::enroll(client, config, doc, page, enrollment, Some(&parents))).await;
            let origin = match enrolled {
                Ok(Some(EnrollmentResult::Ready(origin, bytes))) if bytes == before => origin,
                Ok(Some(EnrollmentResult::Unsupported)) => return Ok(true),
                _ => return Ok(false),
            };
            if tokio::time::Instant::now() >= deadline || !self.same_pairing() || !permit.is_current()
                || scope().as_ref() != Some(&parents)
                || !store.read_paired_page(doc, page).is_ok_and(|(bytes, stamp)| stamp == generation && bytes == before)
            {
                return Ok(false);
            }
            let record = Publication {
                scope: parents.clone(), ordered_scope: true, base: basis.clone(), target: basis.clone(),
                preimage: generation.clone(), staged: Some(generation), receipt_install: false,
                pending_install: true, editor_notified: true, stock_requested: false, stock_indexed: None,
                origin: Some(origin), capture: None, local_base: None,
            };
            budget.write(dir, 4096, || save_record(journal, &record))?;
            self.armed.insert(key.to_owned(), ArmedSave {
                scope: parents, publication: basis, directory: dir.to_owned(), merge_allowed: true,
                observed: true, moves: Some(wd),
            });
            Ok(true)
        }.await;
        if !self.armed.contains_key(key) {
            if let Some(moves) = &self.moves { moves.remove(wd, page); }
            self.unwatch_idle(store, doc);
        }
        result
    }

    fn unwatch_idle(&mut self, store: &Store, doc: &str) {
        if self
            .armed
            .keys()
            .any(|key| key.split_once('/').is_some_and(|(id, _)| id == doc))
        {
            return;
        }
        if let Some(saves) = &mut self.saves {
            let _ = saves.unwatch(&store.xochitl_dir.join(doc));
        }
    }

    async fn merge_capture(
        &mut self,
        store: &Store,
        client: &reqwest::Client,
        config: &CloudConfig,
        key: &str,
        doc: &str,
        page: &str,
        journal: &Path,
        record: &mut Publication,
        scope: &impl Fn() -> Option<String>,
        permit: Option<InstallPermit<'_>>,
    ) -> io::Result<()> {
        let (Some(origin), Some(capture)) = (&record.origin, &mut record.capture) else {
            return Ok(());
        };
        if capture.receipt.is_some() || capture.held || !self.same_pairing() {
            return Ok(());
        }
        let current = || {
            self.witnessed.contains(key)
                && (!self.destination.isolated() || permit.is_some_and(InstallPermit::is_current))
                && self.editor.is_some_and(EditorProcess::is_current)
                && self.same_pairing()
                && scope().as_ref() == Some(&record.scope)
                && self
                    .moves
                    .as_ref()
                    .zip(self.armed.get(key).and_then(|armed| armed.moves))
                    .is_some_and(|(moves, wd)| moves.witnessed(wd, page))
                && store
                    .read_paired_page(doc, page)
                    .is_ok_and(|(bytes, stamp)| {
                        stamp == capture.stamp && sha256_hex(&bytes) == capture.sha256
                    })
        };
        let bytes = if current() {
            store.read_paired_page(doc, page)?.0
        } else {
            // A historical receipt is safe to query after restart.
            Vec::new()
        };
        let result = tokio::time::timeout(
            RECOVERY_TIMEOUT,
            editor_merge::merge(
                client,
                config,
                doc,
                page,
                origin,
                &capture.id,
                &capture.sha256,
                bytes,
                self.destination.isolated().then_some(record.scope.as_str()),
                current,
            ),
        )
        .await;
        match result {
            Ok(Ok(MergeResult::Committed(receipt))) => capture.receipt = Some(receipt),
            Ok(Ok(MergeResult::Held)) => capture.held = true,
            Ok(Ok(MergeResult::Waiting)) | Err(_) => return Ok(()),
            Ok(Err(error)) => return Err(error),
        }
        if self.same_pairing() {
            save_record(journal, record)?;
            self.witnessed.remove(key);
            if let Some(armed) = self.armed.get_mut(key) {
                if let Some((moves, wd)) = self.moves.as_ref().zip(armed.moves.take()) {
                    moves.remove(wd, page);
                }
            }
        }
        Ok(())
    }

    async fn notify(
        &self,
        store: &Store,
        doc: &str,
        page: &str,
        journal: &Path,
        record: &mut Publication,
        scope: &impl Fn() -> Option<String>,
    ) -> io::Result<bool> {
        let isolated = self.destination.isolated();
        let link = self.destination.notifications();
        if record.editor_notified && (isolated || record.stock_requested) {
            return Ok(true);
        }
        let installed_sha = record.installed_sha().to_owned();
        let canonical = record.canonical_install();
        let marked_origin = record.origin.is_some() && !record.canonical_origin();
        let isolation_permit = if isolated {
            let Some(permit) = link.first_creation().await else { return Ok(false) };
            Some(permit)
        } else {
            None
        };
        let device_generation = if canonical || isolated {
            let (bytes, stamp) = store.read_paired_page(doc, page)?;
            if !record.names_install(&sha256_hex(&bytes), &stamp) {
                return Ok(false);
            }
            Some(stamp)
        } else {
            None
        };
        let expected_scope = record.scope.clone();
        let current = || {
            self.same_pairing()
                && scope().as_ref() == Some(&expected_scope)
                && (!canonical || self.editor.is_some_and(EditorProcess::is_current))
                && isolation_permit.as_ref().is_none_or(EditorCreationPermit::is_current)
                && store
                    .read_paired_page(doc, page)
                    .is_ok_and(|(bytes, stamp)| {
                        sha256_hex(&bytes) == installed_sha
                            && device_generation.as_ref().is_none_or(|expected| expected == &stamp)
                    })
        };
        if !current()
            || (!isolated && link.ready().await.is_none())
            || store
                .certify_paired_page(doc, page, &installed_sha)
                .await
                .is_err()
            || !current()
        {
            return Ok(false);
        }
        if !record.editor_notified {
            if !matches!(
                tokio::time::timeout(Duration::from_secs(2), link.editor(doc, page, &current))
                    .await,
                Ok(Ok(()))
            ) {
                return Ok(false);
            }
            if !self.same_pairing() || scope().as_ref() != Some(&record.scope) {
                return Ok(false);
            }
            record.editor_notified = true;
            save_record(journal, &record)?;
        }
        // A later canonical install requests stock sync. Avoid advertising
        // the temporary enrollment marker with a supplemental stock request.
        if isolated || marked_origin {
            return Ok(true);
        }
        if !record.stock_requested
            && current()
            && matches!(
                tokio::time::timeout(Duration::from_secs(3), link.stock(doc, &current)).await,
                Ok(Ok(()))
            )
        {
            record.stock_requested = true;
            save_record(journal, &record)?;
        }
        Ok(record.stock_requested)
    }

    fn invalidate_idle_observations(&mut self, store: &Store, invalid: impl Fn(&ArmedSave, &str) -> bool) {
        let lost = self.armed.iter()
            .filter(|(key, save)| save.observed && save.merge_allowed
                && key.split_once('/').is_some_and(|(_, page)| invalid(save, page)))
            .map(|(key, _)| key.clone())
            .collect::<Vec<_>>();
        for key in lost {
            let Some((doc, page)) = key.split_once('/') else { continue };
            if let Some(save) = self.armed.remove(&key) {
                if let Some((moves, wd)) = self.moves.as_ref().zip(save.moves) {
                    moves.remove(wd, page);
                }
            }
            self.done.remove(&key);
            self.unwatch_idle(store, doc);
        }
    }

    pub(super) fn retain_editor_saves(
        &mut self,
        store: &Store,
        boundary: &File,
        cloud: &mut CloudState,
        batch: io::Result<Batch>,
    ) -> bool {
        let Some(mut saves) = self.saves.take() else {
            return false;
        };
        let Some(editor) = self.editor else {
            self.saves = Some(saves);
            return false;
        };
        let Some(budget) = cloud.recovery_budget.as_mut() else {
            self.saves = Some(saves);
            return false;
        };
        let mut completed = Vec::new();
        let result = batch.map(|batch| {
            saves.captures(
                batch,
                |pid| editor.wrote_event(pid),
                |doc, page| self.armed.contains_key(&format!("{doc}/{page}")),
                |save| {
                    let key = format!("{}/{}", save.doc, save.page);
                    let Some(armed) = self.armed.get(&key) else {
                        return Ok(());
                    };
                    if !self.same_pairing() {
                        return Ok(());
                    }
                    let digest = sha256_hex(&save.bytes);
                    if digest == armed.publication.sha256 {
                        return Ok(());
                    }
                    let journal = armed.directory.join(format!("editor-save-{digest}.json"));
                    if journal.try_exists()? {
                        let retained = armed.directory.join(format!("paired-{digest}.rm"));
                        return match retained_page_present(&retained, &save.bytes)? {
                            true => Ok(()),
                            false => {
                                Err(io::Error::other("editor save journal has no retained page"))
                            }
                        };
                    }
                    let named_generation = save.named_generation.as_ref().filter(|_| {
                        paired_ink_scope(
                            &store.xochitl_dir,
                            &save.doc,
                            &save.page,
                            &cloud.exclusions,
                        )
                        .is_some_and(|(parents, files)| {
                            if self.destination.isolated() { ancestry_header(&files) == armed.scope }
                            else { parents == armed.scope }
                        }) && paired_asset_free_page(&save.bytes)
                    });
                    let saved = serde_json::to_vec(&RetainedSave {
                        paired_revision: &armed.publication,
                        sha256: &digest,
                        named_generation,
                    })?;
                    let bytes = (save.bytes.len() + 4096) as u64;
                    if free_bytes(boundary)? <= STOCK_FREE_RESERVE.saturating_add(bytes) {
                        return Err(io::Error::other(
                            "insufficient space for retained editor save",
                        ));
                    }
                    budget.write(&armed.directory, bytes, || {
                        retain(&armed.directory, &digest, &save.bytes)?;
                        atomic_write_durable(&journal, &saved)
                    })?;
                    if let Some(stamp) = named_generation {
                        completed.push((key, save.doc, digest, stamp.clone()));
                    }
                    Ok(())
                },
            )
        });
        let mut queued = false;
        self.saves = Some(saves);
        match result {
            Ok(gap) => {
                if gap {
                    eprintln!("paired editor saves: capture gap");
                    self.witnessed.clear();
                    self.invalidate_idle_observations(store, |_, _| true);
                    for armed in self.armed.values_mut() {
                        armed.merge_allowed = false;
                    }
                }
                for (key, doc, digest, stamp) in completed {
                    let Some(armed) = self.armed.get_mut(&key) else {
                        continue;
                    };
                    let page = key.split_once('/').map(|(_, page)| page).unwrap_or("");
                    let Some((moves, wd)) = self.moves.as_ref().zip(armed.moves) else {
                        if !armed.merge_allowed {
                            self.armed.remove(&key);
                            self.unwatch_idle(store, &doc);
                        }
                        continue;
                    };
                    if !armed.merge_allowed || !moves.witnessed(wd, page) {
                        continue;
                    }
                    let journal = armed.directory.join("paired-publication.json");
                    let saved = read_json::<Publication>(&journal, 4096).and_then(|record| {
                        let Some(mut record) = record.filter(|record| {
                            record.target == armed.publication
                                && record.capture.is_none()
                                && record.pending_install
                                && record.editor_notified
                                && (!record.canonical_origin() || record.staged.is_some())
                        }) else {
                            return Ok(false);
                        };
                        let Some(origin) = &record.origin else {
                            return Ok(false);
                        };
                        let id =
                            editor_merge::derived_id(&[&origin.enrollment.request_id, &digest]);
                        record.capture = Some(InkCapture {
                            id,
                            sha256: digest,
                            stamp,
                            receipt: None,
                            held: false,
                        });
                        budget.write(&armed.directory, 4096, || save_record(&journal, &record))?;
                        Ok(true)
                    });
                    match saved {
                        Ok(true) => {
                            armed.merge_allowed = false;
                            self.witnessed.insert(key);
                            queued = true;
                        }
                        Ok(false) => (),
                        Err(error) => eprintln!("paired editor saves: {error}"),
                    }
                }
            }
            Err(error) => {
                self.invalidate_idle_observations(store, |_, _| true);
                self.armed.clear();
                self.witnessed.clear();
                self.saves = EditorSaves::new().ok();
                eprintln!("paired editor saves: {error}");
            }
        }
        queued
    }
}

pub(super) async fn next_editor_saves(publisher: Option<&Publisher<'_>>) -> io::Result<Batch> {
    match publisher.and_then(|publisher| publisher.saves.as_ref()) {
        Some(saves) => saves.next().await,
        None => std::future::pending().await,
    }
}

pub(super) fn supported_publication(head: &recovery::Head, asset_revision: &str) -> bool {
    asset_revision.is_empty()
        && head.assets.is_empty()
        && head.native_overlay_refs_verified.unwrap_or_else(|| {
            head.overlay.get("shapes").and_then(|shapes| shapes.as_array()).is_some_and(Vec::is_empty)
        })
}

pub(super) async fn confirm_target(
    client: &reqwest::Client,
    config: &CloudConfig,
    doc: &str,
    page: &str,
    base: &NativeBasis,
    target: &NativeBasis,
    timeout: Duration,
    ancestry: Option<&str>,
) -> Option<(Option<String>, bool)> {
    let request = client
        .get(format!(
            "{}/api/documents/{doc}/pages/{page}/rm",
            config.url
        ))
        .header("x-device-token", &config.token)
        .header(PAIRED_INBOX, "1")
        .header("x-weft-recovery", "1")
        .header("x-weft-native-sha256", &target.sha256)
        .header("x-base-revision", &base.revision)
        .header("x-weft-native-base-sha256", &base.sha256)
        .timeout(timeout);
    let request = if let Some(ancestry) = ancestry {
        request.header("x-weft-native-ancestry", ancestry)
    } else {
        request
    };
    let Ok(response) = request.send().await else {
        return None;
    };
    if !response.status().is_success()
        || ancestry.is_some_and(|ancestry| {
            !response.headers().get("x-weft-native-ancestry").is_some_and(|value| value == ancestry)
        })
        || ![PAIRED_INBOX, NATIVE_BASE_VERIFIED].iter().all(|key| {
            response
                .headers()
                .get(*key)
                .is_some_and(|value| value == "1")
        })
    {
        return None;
    }
    let authority = response
        .headers()
        .get(editor_merge::AUTHORITY)
        .and_then(|value| value.to_str().ok())
        .filter(|value| crate::stock_intake::uuid(value))
        .map(str::to_owned);
    let can_continue = response.headers().get(editor_merge::CONTINUATION).is_some_and(|value| value == "1");
    bounded_json::<recovery::Response>(response, RECOVERY_RESPONSE_LIMIT)
        .await
        .is_some_and(|head| {
            head.head.revision == target.revision
                && head.head.native_sha256 == target.sha256
                && head.missing_assets.is_empty()
                && supported_publication(&head.head, &head.asset_revision)
        })
        .then_some((authority, can_continue))
}

fn retain(dir: &Path, sha: &str, bytes: &[u8]) -> io::Result<()> {
    let file = dir.join(format!("paired-{sha}.rm"));
    if retained_page_present(&file, bytes)? {
        return Ok(());
    }
    atomic_write_durable(&file, bytes)
}

fn retained_page_present(file: &Path, bytes: &[u8]) -> io::Result<bool> {
    match fs::symlink_metadata(file) {
        Ok(meta)
            if meta.is_file() && meta.len() == bytes.len() as u64 && fs::read(file)? == bytes =>
        {
            Ok(true)
        }
        Ok(_) => Err(io::Error::other("retained paired page differs")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn save_record(path: &Path, record: &Publication) -> io::Result<()> {
    atomic_write_durable(path, &serde_json::to_vec(record)?)
}

pub(super) fn read_json<T: serde::de::DeserializeOwned>(path: &Path, limit: usize) -> io::Result<Option<T>> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > limit as u64 {
        return Err(io::Error::other("invalid paired state file"));
    }
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(io::Error::other("paired state exceeds its size limit"));
    }
    Ok(Some(serde_json::from_slice(&bytes)?))
}

#[cfg(test)]
pub(crate) async fn test_publish(
    store: &Store,
    notifications: &PageNotifications,
    editor: &zbus::Connection,
    doc: &str,
    page: &str,
    before: &[u8],
    target: &[u8],
) {
    use axum::{http::HeaderMap, routing::get, Json, Router};
    use futures_util::StreamExt;
    use std::sync::atomic::{AtomicU8, Ordering};

    let old = sha256_hex(before);
    let new = sha256_hex(target);
    let base_sha = old.clone();
    let target_sha = new.clone();
    let current = Arc::new(AtomicU8::new(0));
    let correct = current.clone();
    let (revoked, sign_out) = StockInstallPermit::fixture();
    let sign_out = Arc::new(sign_out);
    let relay = Router::new().route("/api/documents/{doc}/pages/{page}/rm", get(move |headers: HeaderMap| async move {
        assert_eq!(headers["x-base-revision"], "ops:1+1");
        assert_eq!(headers["x-weft-native-base-sha256"], base_sha);
        assert_eq!(headers["x-weft-native-sha256"], target_sha);
        let phase = correct.load(Ordering::Relaxed);
        if phase == 1 { sign_out(); }
        let revision = if phase != 0 { "ops:2+1" } else { "ops:3+1" };
        ([(PAIRED_INBOX, "1"), (NATIVE_BASE_VERIFIED, "1")], Json(serde_json::json!({
            "revision": revision, "snapshotSeq": 1, "opSeq": 2, "assetRevision": "", "assets": [],
            "nativeSha256": target_sha, "nativeBase64": null,
            "overlay": {"shapes": [{"shapeId": "shape:browser"}]}, "nativeOverlayRefsVerified": true,
        })))
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let config = CloudConfig {
        url: format!("http://{}", listener.local_addr().unwrap()),
        token: "fixture".into(),
    };
    let server = tokio::spawn(async move { axum::serve(listener, relay).await.unwrap() });
    let scratch = tempfile::tempdir_in("/work").unwrap();
    let config_path = scratch.path().join("cloud.json");
    let config_bytes =
        serde_json::to_vec(&serde_json::json!({"url": config.url, "token": config.token})).unwrap();
    fs::write(&config_path, &config_bytes).unwrap();
    let key = format!("{doc}/{page}");
    let identity = cloud_identity(&config);
    let mut previous = CloudState {
        cloud_identity: identity.clone(),
        ..CloudState::default()
    };
    previous.remember_native(&key, "ops:1+1".into(), Some(old.clone()));
    previous.pushed.insert(key.clone(), old.clone());
    fs::write(
        config_path.with_file_name("cloud-state.json"),
        serde_json::to_vec(&previous).unwrap(),
    )
    .unwrap();
    let mut publisher = Publisher::new(&config_path, &config_bytes, identity, Destination::Shared(notifications));
    let checkpoint = || recovery::Checkpoint {
        version: 1,
        etag: "fixture".into(),
        asset_revision: String::new(),
        head: recovery::Head {
            revision: "ops:2+1".into(),
            snapshot_seq: 1,
            op_seq: 2,
            native_sha256: new.clone(),
            overlay: serde_json::json!({"shapes": [{"shapeId": "shape:browser"}]}),
            native_overlay_refs_verified: Some(true),
            assets: Vec::new(),
        },
    };
    let base = scratch.path().join("inbox");
    let dir = base.join(doc).join(page);
    let mut budget = recovery::Budget::open(&base).unwrap();
    recovery::commit(
        &dir,
        scratch.path(),
        checkpoint(),
        target,
        Some(&mut budget),
    )
    .unwrap();
    let client = reqwest::Client::new();
    store.write_stock_index_fixture(doc, page, before);
    // Recover a journal that was persisted before its write reached the page.
    retain(&dir, &old, before).unwrap();
    let interrupted = fs::read("/work/baseline.rm").unwrap();
    let interrupted_sha = sha256_hex(&interrupted);
    assert_ne!(interrupted_sha, new);
    retain(&dir, &interrupted_sha, &interrupted).unwrap();
    save_record(
        &dir.join("paired-publication.json"),
        &Publication {
            ordered_scope: false,
            scope: "root".into(),
            base: NativeBasis {
                revision: "ops:1+1".into(),
                sha256: old.clone(),
            },
            preimage: store.read_paired_page(doc, page).unwrap().1,
            staged: None,
            receipt_install: false,
            target: NativeBasis {
                revision: "ops:1+2".into(),
                sha256: interrupted_sha.clone(),
            },
            pending_install: true,
            editor_notified: false,
            stock_requested: false,
            stock_indexed: None,
            origin: None,
            capture: None,
            local_base: None,
        },
    )
    .unwrap();
    let (authorized, _keep_authorized) = StockInstallPermit::fixture();
    for phase in [0, 1, 2] {
        current.store(phase, Ordering::Relaxed);
        let permit = if phase == 1 { &revoked } else { &authorized };
        let result = publisher
            .publish(
                store,
                &client,
                &config,
                &[],
                &key,
                doc,
                page,
                &dir,
                checkpoint(),
                &mut budget,
                tokio::time::Instant::now() + RECOVERY_TIMEOUT,
                Some(InstallPermit::Shared(permit)),
            )
            .await;
        if phase == 1 {
            assert!(matches!(result, Err(error) if error.kind() == io::ErrorKind::WouldBlock));
        } else {
            assert!(!result.unwrap());
        }
        assert_eq!(
            store.read_paired_page(doc, page).unwrap().0,
            if phase == 2 { target } else { before }
        );
    }
    assert_eq!(
        fs::read(dir.join(format!("paired-{interrupted_sha}.rm"))).unwrap(),
        interrupted
    );
    let pending = read_json::<Publication>(&dir.join("paired-publication.json"), 4096)
        .unwrap()
        .unwrap();
    assert_eq!(pending.base.sha256, old);
    assert_eq!(pending.target.sha256, new);
    assert!(!pending.editor_notified && !pending.stock_requested);
    assert!(pending.stock_indexed.is_none());
    assert_eq!(
        fs::read(dir.join(format!("paired-{old}.rm"))).unwrap(),
        before
    );
    assert_eq!(
        fs::read(dir.join(format!("paired-{new}.rm"))).unwrap(),
        target
    );
    let mut newer = checkpoint();
    newer.head.revision = "ops:3+1".into();
    newer.head.native_sha256 = old.clone();
    newer.head.overlay = serde_json::json!({"shapes": [{}]});
    newer.head.native_overlay_refs_verified = Some(false);
    recovery::commit(&dir, scratch.path(), newer, before, Some(&mut budget)).unwrap();
    let editor_proxy = zbus::Proxy::new(
        editor,
        "no.remarkable.sync",
        "/Synchronizer",
        "no.remarkable.sync.Synchronizer",
    )
    .await
    .unwrap();
    let mut reloads = editor_proxy
        .receive_signal("documentFinished")
        .await
        .unwrap();
    let logged_out = (false, Vec::<u8>::new(), ((0_i32,), String::new()));
    editor_proxy
        .call::<_, _, ()>("authTokenChanged", &(logged_out,))
        .await
        .unwrap();
    let ready = notifications.ready().await.unwrap();
    assert!(ready.install.is_none());
    publisher.editor = Some(ready.editor);
    for index_updated in [false, true] {
        if index_updated {
            store.write_stock_index_fixture(doc, page, target);
        }
        assert!(!publisher
            .publish(
                store,
                &client,
                &config,
                &[],
                &key,
                doc,
                page,
                &dir,
                recovery::load(&dir).unwrap(),
                &mut budget,
                tokio::time::Instant::now() + RECOVERY_TIMEOUT,
                None,
            )
            .await
            .unwrap());
        let next = tokio::time::timeout(Duration::from_millis(200), reloads.next()).await;
        if index_updated {
            assert!(next.is_err());
        } else {
            type Reload = ((Vec<u8>,), (Vec<Vec<u8>>,), (Vec<Vec<u8>>,));
            let (entry, paths, deleted): Reload =
                next.unwrap().unwrap().body().deserialize().unwrap();
            assert_eq!(entry.0, doc.as_bytes());
            assert_eq!(paths.0, [format!("{doc}/{page}.rm").into_bytes()]);
            assert!(deleted.0.is_empty());
        }
    }
    assert_eq!(store.read_paired_page(doc, page).unwrap().0, target);
    let pending = read_json::<Publication>(&dir.join("paired-publication.json"), 4096)
        .unwrap()
        .unwrap();
    assert_eq!(pending.target.sha256, new);
    assert!(pending.pending_install);
    assert!(pending.editor_notified && !pending.stock_requested);
    assert_eq!(hex::encode(pending.stock_indexed.unwrap().sha256), new);
    println!("Paired publication recovered an interrupted install and retried the installed page reload once after a newer head arrived");
    if std::env::var_os("WEFT_TEST_EDITOR_SAVES").is_some() {
        let native = store.xochitl_dir.join(doc).join(format!("{page}.rm"));
        let temp = native.with_extension("rm.tmp");
        let mut cloud = CloudState {
            recovery_budget: Some(budget),
            ..CloudState::default()
        };
        assert!(
            publisher.armed.contains_key(&key),
            "kernel watch was not armed"
        );
        let foreign = b"foreign fixture write";
        let status = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                "printf '%s' \"$1\" > \"$2\" && mv \"$2\" \"$3\"",
                "sh",
            ])
            .arg(std::str::from_utf8(foreign).unwrap())
            .arg(&temp)
            .arg(&native)
            .status()
            .unwrap();
        assert!(status.success());
        for save in [before, &interrupted] {
            fs::write(&temp, save).unwrap();
            fs::rename(&temp, &native).unwrap();
        }
        for _ in 0..8 {
            let batch = tokio::time::timeout(
                Duration::from_millis(250),
                next_editor_saves(Some(&publisher)),
            )
            .await;
            match batch {
                Ok(batch) => {
                    publisher.retain_editor_saves(
                        store,
                        &File::open(&base).unwrap(),
                        &mut cloud,
                        batch,
                    );
                }
                Err(_) => break,
            }
            if dir.join(format!("editor-save-{old}.json")).is_file()
                && dir
                    .join(format!("editor-save-{interrupted_sha}.json"))
                    .is_file()
            {
                break;
            }
        }
        let saved = |sha: &str| {
            serde_json::from_slice::<serde_json::Value>(
                &fs::read(dir.join(format!("editor-save-{sha}.json"))).unwrap(),
            )
            .unwrap()
        };
        assert!(saved(&old)["named_generation"].is_null());
        assert!(saved(&interrupted_sha)["named_generation"].is_object());
        assert!(!dir
            .join(format!("editor-save-{}.json", sha256_hex(foreign)))
            .exists());
        assert_eq!(
            fs::read(dir.join(format!("paired-{old}.rm"))).unwrap(),
            before
        );
        assert_eq!(
            fs::read(dir.join(format!("paired-{interrupted_sha}.rm"))).unwrap(),
            interrupted
        );
        println!("Kernel close-write descriptors preserved both editor saves, including the displaced file");
    }
    server.abort();
    if std::env::var_os("WEFT_TEST_LIVE_EDITOR_MERGE").is_some() {
        test_live_merge(store, notifications, doc, page).await;
    }
}

#[cfg(test)]
async fn test_live_merge(store: &Store, notices: &PageNotifications, doc: &str, page: &str) {
    let config_path = Path::new("/work/merge-relay/cloud.json");
    let config_bytes = fs::read(config_path).unwrap();
    let config: CloudConfig = serde_json::from_slice(&config_bytes).unwrap();
    let native = store.xochitl_dir.join(doc).join(format!("{page}.rm"));
    let baseline = fs::read(config_path.with_file_name("before.rm")).unwrap();
    let local_sha = sha256_hex(&baseline);
    fs::write(&native, baseline).unwrap();
    let key = format!("{doc}/{page}");
    let identity = cloud_identity(&config);
    let mut previous = CloudState {
        cloud_identity: identity.clone(),
        ..CloudState::default()
    };
    previous.remember_native(
        &key,
        fs::read_to_string(config_path.with_file_name("revision")).unwrap(),
        Some(local_sha.clone()),
    );
    previous.pushed.insert(key.clone(), local_sha);
    fs::write(
        config_path.with_file_name("cloud-state.json"),
        serde_json::to_vec(&previous).unwrap(),
    )
    .unwrap();
    let scratch = tempfile::tempdir_in("/work").unwrap();
    let root = scratch.path();
    let dir = root.join(doc).join(page);
    let mut cloud = CloudState {
        recovery_root: Some(root.to_owned()),
        recovery_budget: Some(recovery::Budget::open(root).unwrap()),
        ..CloudState::default()
    };
    let state = AppState {
        store: store.clone(),
        dbus: None,
        events: tokio::sync::broadcast::channel(1).0,
        firmware: String::new(),
        model: String::new(),
        templates_dir: PathBuf::new(),
    };
    let headers = reqwest::header::HeaderMap::from_iter([(
        reqwest::header::HeaderName::from_static(PAIRED_INBOX),
        reqwest::header::HeaderValue::from_static("1"),
    )]);
    let client = reqwest::Client::builder()
        .default_headers(headers)
        .timeout(RECOVERY_TIMEOUT)
        .build()
        .unwrap();
    let journal = dir.join("paired-publication.json");
    let new_publisher = || Publisher::new(config_path, &config_bytes, identity.clone(), Destination::Shared(notices));
    let mut publisher = new_publisher();
    let (permit, _keep_permit) = StockInstallPermit::fixture();
    let mut etag = None;
    super::sweep(&state, &client, &config, &mut cloud, &mut etag).await;
    publisher.editor = notices.ready().await.map(|ready| ready.editor);
    let checkpoint = recovery::load(&dir).unwrap();
    let browser_sha = checkpoint.head.native_sha256.clone();
    publisher
        .publish(
            store,
            &client,
            &config,
            &[],
            &key,
            doc,
            page,
            &dir,
            checkpoint,
            cloud.recovery_budget.as_mut().unwrap(),
            tokio::time::Instant::now() + RECOVERY_TIMEOUT,
            Some(InstallPermit::Shared(&permit)),
        )
        .await
        .unwrap();
    let marked = fs::read(&native).unwrap();
    let enrolled = read_json::<Publication>(&journal, 4096).unwrap().unwrap();
    assert_eq!(enrolled.origin.unwrap().marked_sha256, sha256_hex(&marked));
    assert_ne!(sha256_hex(&marked), browser_sha);
    assert!(enrolled.editor_notified);

    let pen = client
        .post("http://127.0.0.1:45182/pen")
        .body(marked)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .bytes()
        .await
        .unwrap();
    let pen_sha = sha256_hex(&pen);
    let temp = native.with_extension("rm.tmp");
    fs::write(&temp, &pen).unwrap();
    fs::rename(temp, &native).unwrap();
    let boundary = File::open(root).unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let batch = next_editor_saves(Some(&publisher)).await;
            if publisher.retain_editor_saves(store, &boundary, &mut cloud, batch) {
                break;
            }
        }
    })
    .await
    .unwrap();
    publisher.advance(store, &client, &config, &mut cloud).await;
    let mut journaled = read_json::<Publication>(&journal, 4096).unwrap().unwrap();
    let capture = journaled.capture.as_mut().unwrap();
    let receipt = capture.receipt.take().unwrap();
    assert_eq!(capture.sha256, pen_sha);
    assert_ne!(receipt.native_sha256, pen_sha);
    save_record(&journal, &journaled).unwrap();
    publisher = new_publisher();
    publisher.advance(store, &client, &config, &mut cloud).await;
    let recovered = read_json::<Publication>(&journal, 4096)
        .unwrap()
        .unwrap()
        .capture
        .unwrap()
        .receipt
        .unwrap();
    assert_eq!(recovered.revision, receipt.revision);
    assert_eq!(recovered.native_sha256, receipt.native_sha256);
    super::sweep(&state, &client, &config, &mut cloud, &mut etag).await;
    let merged = recovery::load(&dir).unwrap();
    assert_eq!(merged.head.native_sha256, receipt.native_sha256);
    publisher
        .publish(
            store,
            &client,
            &config,
            &[],
            &key,
            doc,
            page,
            &dir,
            merged,
            cloud.recovery_budget.as_mut().unwrap(),
            tokio::time::Instant::now() + RECOVERY_TIMEOUT,
            Some(InstallPermit::Shared(&permit)),
        )
        .await
        .unwrap();
    assert_eq!(
        sha256_hex(&fs::read(&native).unwrap()),
        receipt.native_sha256
    );
    let installed = read_json::<Publication>(&journal, 4096).unwrap().unwrap();
    assert!(installed.receipt_install);
    assert!(installed.names_install(&receipt.native_sha256, &store.read_paired_page(doc, page).unwrap().1));
    assert_eq!(
        fs::read(dir.join(format!("paired-{pen_sha}.rm"))).unwrap(),
        &pen[..]
    );
    println!("Paired editor save merged with concurrent browser ink, recovered its receipt after restart, and installed the exact relay result");
}
