//! Bind every forwarded public operation to the exact state seen by that
//! editor. A public save is untrusted even when its envelope is valid.
use super::*;
use hmac::{Hmac, Mac};
use serde_json::Value;

/// A new file at the same page ID is a different page lifetime. Bind the
/// private removal set into the existing encrypted application receipt.
/// Neither private IDs nor a stable cross-link identifier go to the reader.
pub(super) fn observation(
    key: &[u8; 32],
    removals: &[u8; 32],
    stream: &str,
    writer: &str,
    seq: u64,
) -> [u8; 32] {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("fixed length");
    mac.update(b"weft/public-lifetime/3");
    mac.update(stream.as_bytes());
    mac.update(writer.as_bytes());
    mac.update(&seq.to_be_bytes());
    mac.update(removals);
    mac.finalize().into_bytes().into()
}

impl Log {
    pub(super) fn removal_digest(&self) -> [u8; 32] {
        let mut digest = Sha256::new();
        for rank in &self.removals {
            digest.update(self.timeline[rank].id.as_bytes());
        }
        digest.finalize().into()
    }

    #[cfg(target_arch = "wasm32")]
    pub(super) fn current_projection(&self, source: &Self, seen: &[Have]) -> bool {
        self.witnessed(source, seen, None)
    }

    fn witnessed(&self, source: &Self, seen: &[Have], required: Option<&Rank>) -> bool {
        let Some((at, receipt)) = source
            .timeline
            .iter()
            .rev()
            .find(|(r, _)| r.in_set(seen) && self.projected_by(source, r))
        else {
            return false;
        };
        let Some(Intent::Request(proof)) = receipt.intent else {
            return self.removals.is_empty();
        };
        let matches = |digest| {
            proof
                == observation(
                    &self.vault.keys[0].check,
                    &digest,
                    &at.stream,
                    &at.writer,
                    at.seq,
                )
        };
        // An exact earlier prefix is sufficient when every later removal
        // affected other pages. Never infer coverage from a wall clock.
        let mut digest = Sha256::new();
        for rank in &self.removals {
            if required.is_some_and(|last| last < rank) && matches(digest.clone().finalize().into())
            {
                return true;
            }
            digest.update(self.timeline[rank].id.as_bytes());
        }
        matches(digest.finalize().into())
    }
}

fn zoom(paper: &timeline::Background) -> R<[Option<f64>; 5]> {
    if paper.documents.iter().all(Option::is_none) {
        return Ok([None; 5]);
    }
    let data: Value = serde_json::from_slice(&paper.content).map_err(|_| INVALID)?;
    Ok([
        "customZoomCenterX",
        "customZoomCenterY",
        "customZoomPageWidth",
        "customZoomPageHeight",
        "customZoomScale",
    ]
    .map(|key| data[key].as_f64()))
}

/// A public editor has its own assignment history. The latest projection
/// can predate a private paper change, or already hide an offline edit.
/// Compare each editor's observed assignment with the actual recipient.
/// Import a whole receipt or leave its identity available for a later retry.
pub(super) fn matching(target: &Log, source: &Log, have: &[Have]) -> R<Vec<Have>> {
    let current = target.background(&target.index.have)?.ok_or(INVALID)?;
    let current_zoom = zoom(&current)?;
    let mut retired = BTreeMap::new();
    for at in &target.removals {
        for page in target.timeline[at]
            .removed
            .iter()
            .filter_map(|key| key.strip_suffix("/ink"))
        {
            retired.insert(page, at);
        }
    }
    let mut accepted = Vec::new();
    for (rank, receipt) in &source.timeline {
        if !rank.in_set(have) || target.projected_by(source, rank) {
            continue;
        }
        let identity = (rank.stream.clone(), rank.writer.clone(), rank.seq);
        if let Some(prior) = target.origins.get(&identity) {
            if source.origins.get(&identity) != Some(prior) {
                return Err(REUSE);
            }
            continue;
        }
        let seen = source.background(&receipt.seen)?.ok_or(INVALID)?;
        let pages = receipt
            .changed
            .iter()
            .filter_map(|key| key.split_once('/').map(|(page, _)| page));
        let required = pages.clone().filter_map(|p| retired.get(p).copied()).max();
        if seen.documents == current.documents
            && zoom(&seen)? == current_zoom
            && (required.is_none() || target.witnessed(source, &receipt.seen, required))
            && crate::catalogue::same_background(&seen.content, &current.content, pages).is_ok()
        {
            inventory::add(&mut accepted, &rank.writer, rank.seq);
        }
    }
    Ok(accepted)
}

fn names(bytes: Option<&[u8]>) -> R<(BTreeSet<String>, BTreeSet<String>)> {
    let Some(bytes) = bytes else {
        return Ok(Default::default());
    };
    let data: Value = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    let mut active = BTreeSet::new();
    for shape in data["shapes"].as_array().ok_or(INVALID)? {
        active.insert(shape["shapeId"].as_str().ok_or(INVALID)?.to_owned());
    }
    let deleted = data
        .get("tombstones")
        .and_then(Value::as_object)
        .map(|v| v.keys().cloned().collect())
        .unwrap_or_default();
    Ok((active, deleted))
}

pub(super) fn checked(
    target: &Log,
    source: &Log,
    name: &str,
    at: &Rank,
    change: &Change,
) -> R<Change> {
    let receipt = source.timeline.get(at).ok_or(INVALID)?;
    let seen = &receipt.seen;
    if !source.complete(seen)
        || !source
            .timeline
            .keys()
            .rev()
            .any(|r| r.in_set(seen) && target.projected_by(source, r))
    {
        return Err(INVALID);
    }
    let prior = |key| {
        source
            .view(key, Some(seen))?
            .bytes(source, |_| Err(MISSING))
    };
    let resulting = |key| {
        source
            .read(&receipt.id, key, |_| Err(MISSING))?
            .ok_or(INVALID)
    };
    let (page, field) = name.split_once('/').ok_or(INVALID)?;
    let content = prior("content")?.ok_or(INVALID)?;
    if !crate::catalogue::document_pages(&content)?
        .iter()
        .any(|p| p == page)
    {
        return Err(INVALID);
    }
    if matches!(change, Change::File(_)) {
        // An edit may introduce a fresh photo, never replace another
        // registration, including a private one outside the shared snapshot.
        if target.view(name, None)?.present()
            || source.view(name, Some(seen))?.present()
            || !ink::images(&resulting(&format!("{page}/ink"))?)
                .ok_or(INVALID)?
                .iter()
                .any(|f| f == field)
        {
            return Err(INVALID);
        }
        return Ok(change.clone());
    }
    let before = prior(name)?;
    let after = resulting(name)?;
    let private = target.read("", name, |_| Err(MISSING))?;
    match change {
        Change::Native(_) => {
            let edit =
                ink::guest_delta(before.as_deref(), &after, private.as_deref()).ok_or(INVALID)?;
            Ok(Change::Native(edit))
        }
        Change::Shapes(_) => {
            let (old, deleted) = names(before.as_deref())?;
            let (live, retired) = names(Some(&after))?;
            let (reserved, hidden) = names(private.as_deref())?;
            if !deleted.is_subset(&retired)
                || retired.difference(&deleted).any(|id| !old.contains(id))
                || live.difference(&old).any(|id| {
                    !deleted.contains(id) && (reserved.contains(id) || hidden.contains(id))
                })
            {
                return Err(INVALID);
            }
            // Generate genuine old claims ourselves. Never forward a forced
            // replacement or an alleged prior shape supplied by the guest.
            Ok(Change::Shapes(shapes::Update::capture(
                before.as_deref(),
                &after,
                false,
            )?))
        }
        _ => Err(INVALID),
    }
}
