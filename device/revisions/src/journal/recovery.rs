//! Recover a previously installed physical spelling without rewriting
//! the original signed history or ciphertext.
use super::*;

#[cfg(test)]
mod installed;

// An ordinary observation can change the physical spelling but leave the
// selected saves untouched. Mark just the observation that proved an old
// projection so idle polls need not decrypt or rematerialize every page.
pub(super) fn prior_observation(writer: &str, tag: &str) -> String {
    Vault::id(format!("weft/prior-format/3/{writer}/{tag}").as_bytes())
}

// A prior projection of a *held* page belongs to the older per-page
// selection. Capture verifies that pin before replacing it with the actual
// bytes. Bind the acknowledgement to the complete encrypted receipt so
// unrelated exact observations never acquire authority to retry an install.
pub(super) fn prior_held(writer: &str, view: &View) -> String {
    let input = ("weft/prior-held/3", writer, &view.basis, &view.files);
    Vault::id(&postcard::to_allocvec(&input).expect("serializable local receipt"))
}

pub(super) fn correcting(writer: &str, view: &View) -> bool {
    !view.files.is_empty() && view.id == prior_observation(writer, &view.basis.tag)
}

impl Journal {
    // A marker only tells us to look. Match this file to the exact old
    // output derived from its own selected saves, including hidden rows.
    pub(super) fn prior_entry(
        &self,
        view: &View,
        key: &str,
    ) -> io::Result<Option<crate::ink::NativeCheckpoint>> {
        if !key.ends_with("/ink") || !matches!(view.files.get(key), Some(Value::Exact(_))) {
            return Ok(None);
        }
        let Ok(page) = self.log.archived_ink(&view.basis.tag, key) else {
            return Ok(None);
        };
        let Some(prior) = page.prior_projection() else {
            return Ok(None);
        };
        Ok(self.verify_entry(&view.id, key, &prior)?.then_some(page))
    }

    // Require the exact historical output of these signed inputs. A page
    // that merely renders the same text is still a new observation.
    pub(super) fn prior_ink(
        &self,
        pin: &str,
        key: &str,
        projected: &[u8],
        observed: &[u8],
        parent: Option<&[u8]>,
    ) -> Option<Vec<u8>> {
        if observed.len() < projected.len() || observed.starts_with(projected) {
            return None;
        }
        // Ordinary pen saves must not trigger a second replay of the
        // installed page. A displaced command changes the order of rows
        // without changing their size. An omitted command shortens the
        // frame. Neither case is authoritative without the signed replay.
        fn column(bytes: &[u8]) -> Option<&[u8]> {
            let mut rest = bytes.strip_prefix(crate::codec::HEADER)?;
            while let Some(frame) = crate::codec::read_frame(&mut rest) {
                if frame.header[3] == 7 {
                    return Some(frame.payload);
                }
            }
            None
        }
        let old = column(observed)?;
        let new = column(projected)?;
        if old.len() < new.len() || old == new {
            return None;
        }
        let signed = self.log.archived_ink(pin, key).ok()?;
        if signed.delivery_bytes().as_ref() != projected {
            return None;
        }
        let prior = signed.prior_projection()?;
        if observed != prior {
            // An absent predecessor can prove the first installation only.
            // A continuation also needs the previous occupied clocks.
            crate::ink::appended_to(Some(parent?), &prior, observed)?;
        }
        Some(prior)
    }
}

const CHECK: &str = ".pending-v2-pages";
const PURPOSE: &str = "v2-pages/3";

impl Journal {
    // An optimization only. An absent or non-matching marker always
    // falls back to authenticating the original archive again.
    pub(super) fn cache_unchanged_v2(&self, checked: &BTreeMap<String, String>) {
        if !checked.is_empty() {
            if let Ok(bytes) = postcard::to_allocvec(checked) {
                let _ = self.disk.store_secret(
                    self.log.vault(),
                    CHECK,
                    PURPOSE,
                    &Sha256::digest(bytes),
                );
            }
        }
    }

    pub(super) fn legacy_value(
        &self,
        key: &str,
        raw: &[u8],
        aliases: &crate::legacy::Revivals,
    ) -> io::Result<Value> {
        Ok(Value::Legacy(
            self.physical_chunks(key, raw)?,
            self.physical_chunks(
                &format!("revivals/{key}"),
                &postcard::to_allocvec(aliases).map_err(io::Error::other)?,
            )?,
        ))
    }

    fn installed_pin(&self, writer: &str, copy: &CopyState) -> Option<&str> {
        let author = crate::legacy::disk::converted_writer(self.log.vault(), writer);
        self.rows
            .iter()
            .filter(|(_, row)| {
                row.writer == author && log::includes(&copy.view.basis.have, &author, row.seq)
            })
            .max_by_key(|(_, row)| row.seq)
            .and_then(|(id, _)| self.log.legacy_pin(id))
    }

    pub(super) fn installed_ink(
        &self,
        writer: &str,
        key: &str,
    ) -> Option<crate::ink::NativeCheckpoint> {
        let copy = self.state.copies.get(writer)?;
        let pin = self.installed_pin(writer, copy)?;
        // A partial delivery can advance the overall selection while
        // retaining a page. Never use that later join as an installation.
        if self.selection(pin).ok()? != copy.view.basis {
            return None;
        }
        self.log.archived_ink(pin, key).ok()
    }

    // 0.3.0 remembered the selected version but not restored native ID aliases.
    // Reconstruct local receipts only while that exact v2 selection remains
    // the physical installation. A later delivery is already in v3 IDs.
    pub(super) fn recover_v2_views(&mut self) -> io::Result<()> {
        let mut expected = BTreeMap::new();
        for (writer, copy) in &self.state.copies {
            if copy.latest.is_none()
                || self.log.kind(&copy.origin) != Some("import")
                || copy.view.id == copy.view.basis.tag
                || copy
                    .view
                    .files
                    .values()
                    .any(|v| matches!(v, Value::Legacy(..)))
            {
                continue;
            }
            let pin = self.installed_pin(writer, copy);
            if let Some(pin) = pin {
                // A newly attached v3 copy can use the commitment for the
                // old registration and already have its own later edit.
                if self.commitment(pin) != self.commitment(&copy.origin)
                    && self.selection(pin)? == copy.view.basis
                {
                    expected.insert(writer.clone(), pin.to_owned());
                }
            }
        }
        if expected.is_empty() {
            return Ok(());
        }
        // A cache miss only repeats verification. This marker may certify
        // the absence of aliases, never supply an alias or select a page.
        let digest = Sha256::digest(postcard::to_allocvec(&expected).map_err(io::Error::other)?);
        if self
            .disk
            .secret(self.log.vault(), CHECK, PURPOSE)
            .is_ok_and(|marker| marker.as_deref() == Some(&digest[..]))
        {
            return Ok(());
        }
        let mut pages = match crate::legacy::disk::recover(self, &expected) {
            Ok(pages) => pages,
            Err(e) => {
                eprintln!(
                    "Could not verify the earlier tablet installation. Its pages are pending. {}",
                    e.kind()
                );
                for (writer, pin) in expected {
                    let ink = self
                        .log
                        .keys(&pin)
                        .map_err(io::Error::other)?
                        .into_iter()
                        .filter(|key| key.ends_with("/ink"))
                        .collect();
                    self.unverified_v2.insert(writer, ink);
                }
                return Ok(());
            }
        };
        if pages.values().all(BTreeMap::is_empty) {
            self.cache_unchanged_v2(&expected);
            return Ok(());
        }
        let mut changed = false;
        for (writer, pin) in expected {
            let Some(files) = pages.remove(&pin).filter(|files| !files.is_empty()) else {
                continue;
            };
            let copy = &self.state.copies[&writer];
            let mut queued = copy.pending.clone();
            if let Some(d) = queued.as_ref().filter(|d| !d.committed) {
                if d.parent != copy.view.id
                    || d.previous != copy.view
                    || d.source != d.selection.tag
                {
                    self.unverified_v2
                        .insert(writer, files.into_keys().collect());
                    continue;
                }
            }
            let mut view = copy.view.clone();
            let mut held = copy.stale.clone();
            for (key, (raw, ids)) in files {
                if let Some(d) = queued.as_mut().filter(|d| !d.committed) {
                    if !d.keys.contains(&key) {
                        d.held.insert(key.clone());
                    }
                }
                if held.contains(&key) {
                    continue;
                }
                // Never overwrite a later physical observation. An erase
                // already recorded against the old IDs needs explicit review.
                if view.files.contains_key(&key)
                    && self.read(&view.id, &key)?.as_deref() != Some(&raw)
                {
                    held.insert(key);
                } else {
                    view.files
                        .insert(key.clone(), self.legacy_value(&key, &raw, &ids)?);
                }
                changed = true;
            }
            if view.id == pin && !view.files.is_empty() {
                view.id = capture::observation(&writer, &pin);
            }
            if let Some(d) = queued.as_mut().filter(|d| !d.committed) {
                // Resume against exactly the physical before-image. Keep the
                // staged destination and affected files. Never install across
                // a physical change that already needs explicit review.
                d.parent = view.id.clone();
                d.previous = view.clone();
            }
            let target = self.state.copies.get_mut(&writer).unwrap();
            target.pending = queued;
            target.view = view;
            target.stale = held;
        }
        if changed {
            self.commit()?;
        }
        Ok(())
    }
}

#[cfg(test)]
#[test]
fn v2_receipt_missing_on_an_already_imported_tablet() -> io::Result<()> {
    use crate::ink;
    use base64::{engine::general_purpose::STANDARD, Engine};
    let packets: BTreeMap<String, Vec<String>> =
        serde_json::from_str(include_str!("../../tests/fixtures/restore-v2.json"))?;
    let key = "10000000-1111-4111-8111-111111111111/ink";
    let writer = "88".repeat(16);
    for mode in [
        "untouched",
        "observed",
        "erased",
        "missing",
        "interrupted",
        "pending",
        "pending-scan",
        "delivered",
        "remote",
        "remote-commit",
    ] {
        let tmp = tempfile::tempdir()?;
        let open = || Journal::open(tmp.path(), Vault::new(&[1; 16], &[2; 32]).unwrap());
        let mut pins = vec![];
        for (i, row) in packets["paired"].iter().enumerate() {
            let bytes = STANDARD.decode(row).unwrap();
            let id = Vault::id(&bytes);
            fs::write(tmp.path().join(format!("{i:016x}.{id}")), bytes)?;
            pins.push(id);
        }
        let mut j = open()?;
        let raw = j.read(&pins[0], key)?.unwrap();
        let erase = j.read(&pins[1], key)?.unwrap();
        let projection = j.read(&pins[4], key)?.unwrap();
        assert_ne!(raw, projection);
        // The 0.3.0 copy remembered only the public installed pin.
        let copy = j.state.copies.get_mut(&writer).unwrap();
        copy.view.files.clear();
        copy.view.id = pins[4].clone();
        j.commit()?;
        if matches!(mode, "observed" | "erased" | "pending-scan") {
            j.capture(&writer, [Ok((key.into(), raw.clone()))], || Ok(()))?;
        }
        if mode == "erased" {
            j.capture(&writer, [Ok((key.into(), erase.clone()))], || Ok(()))?;
        }
        if matches!(mode, "pending" | "pending-scan" | "delivered") {
            j.state.migrated = true;
            j.confirm(&j.inventory())?;
            let d = j.delivery(&writer, false)?.unwrap();
            j.stage_delivery(&d)?;
            if mode == "delivered" {
                j.finish_delivery(&d, || Ok(()))?;
            }
        }
        if mode.starts_with("remote") {
            j.state.copies.clear();
            if mode == "remote-commit" {
                let id = j.commitment(&pins[4]).unwrap().to_owned();
                j.attach(&writer, Provenance::Editor, Some(&id))?;
                j.capture(&writer, [Ok(("title".into(), b"New".to_vec()))], || Ok(()))?;
            } else {
                j.attach(&writer, Provenance::Editor, Some(&pins[4]))?;
            }
        }
        let count = j.ids().len();
        let prior = j.inventory().tag;
        drop(j);
        let path = tmp.path().join(format!("0000000000000000.{}", pins[0]));
        let first = fs::read(&path)?;
        if matches!(
            mode,
            "missing" | "interrupted" | "remote" | "remote-commit" | "delivered"
        ) {
            fs::remove_file(&path)?;
        }
        let mut j = open()?;
        assert_eq!(j.inventory().tag, prior);
        if matches!(mode, "delivered" | "remote" | "remote-commit") {
            assert_eq!(j.read(&j.head(&writer).unwrap(), key)?, Some(projection));
            assert!(j.pending_keys().is_empty());
            continue;
        }
        if mode.starts_with("pending") {
            let d = j.delivery(&writer, true)?.unwrap();
            assert_eq!(j.read(&d.parent, key)?, Some(raw.clone()));
            assert_eq!(j.read(&d.source, key)?, Some(projection.clone()));
            if mode == "pending" {
                j.finish_delivery(&d, || Ok(()))?;
                drop(j);
                let j = open()?;
                assert_eq!(j.read(&j.head(&writer).unwrap(), key)?, Some(projection));
                assert!(j.pending_keys().is_empty());
                continue;
            }
            j.cancel_delivery(&d)?;
        }
        if mode == "interrupted" {
            assert!(j.pending_keys().contains(key));
            drop(j);
            fs::write(&path, first)?;
            j = open()?;
        }
        if matches!(mode, "erased" | "missing") {
            assert!(j.pending_keys().contains(key));
            assert!(j.delivery(&writer, false)?.is_none());
        } else {
            assert_eq!(j.read(&j.head(&writer).unwrap(), key)?.unwrap(), raw);
            j.capture(&writer, [Ok((key.into(), raw.clone()))], || Ok(()))?;
            assert!(j.pending_keys().is_empty());
        }
        assert_eq!(j.ids().len(), count);
        drop(j);
        let mut j = open()?;
        j.capture_observed(
            &writer,
            [Ok((key.into(), erase.clone()))],
            || Ok(()),
            || Ok(()),
        )?;
        drop(j);
        let j = open()?;
        assert_eq!(j.read(&j.head(&writer).unwrap(), key)?, Some(erase));
        assert_eq!(j.read(&pins[4], key)?, Some(projection));
        let held = matches!(mode, "missing" | "erased");
        assert_eq!(j.pending_keys().contains(key), held);
        assert_eq!(j.ids().len(), count + usize::from(!held));
        assert_eq!(
            ink::live_lines(&j.read("", key)?.unwrap()).unwrap().len(),
            usize::from(held)
        );
    }
    Ok(())
}
