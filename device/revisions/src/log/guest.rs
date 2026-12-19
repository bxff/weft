//! Bind every forwarded public operation to the exact state seen by that
//! editor. A public save is untrusted even when its envelope is valid.
use super::*;
use serde_json::Value;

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
