//! Validate a divergent complete observation against what the signer
//! actually saw. A predecessor may itself be a join of earlier files.
//! Replay that selection iteratively, reusing the checks already made
//! for those assignments in rank order.
use super::*;

fn direct(rank: &Rank, row: &Located, log: &Log) -> R<()> {
    if row.archive
        || row.publications.len() != 1
        || !row.publications.contains(rank)
        || rank.stream != log.scope()
    {
        return Err(UNREADABLE);
    }
    Ok(())
}

pub(super) fn observed<'a>(
    log: &'a Log,
    name: &str,
    removed: Option<&Rank>,
    rank: &Rank,
    row: &Located,
) -> R<&'a [Have]> {
    direct(rank, row, log)?;
    let seen = &log.timeline.get(rank).ok_or(UNREADABLE)?.seen;
    let paper = log.paper_scope(Some(seen))?;
    if row.imported.is_some()
        || paper.expand.contains(name)
        || removed.is_some_and(|at| at.stream == rank.stream && !at.in_set(seen))
    {
        return Err(UNREADABLE);
    }
    if let Some(selected) = paper.for_key(name) {
        // A removal can isolate a prior author's offline pen even when
        // the new page contains identical bytes. Keep that pen at its old
        // pin. Only an author who saw the new lifetime can continue it.
        let cut = removed.filter(|at| at.in_set(selected)).ok_or(UNREADABLE)?;
        for (at, hidden) in log.paths.get(name).ok_or(UNREADABLE)? {
            if at > cut && hidden.visible(Some(seen)) && !hidden.visible(Some(selected)) {
                direct(at, hidden, log)?;
                if cut.in_set(&log.timeline.get(at).ok_or(UNREADABLE)?.seen) {
                    return Err(UNREADABLE);
                }
            }
        }
    }
    Ok(seen)
}

pub(super) fn concurrent<'a>(
    log: &Log,
    name: &str,
    removed: Option<&Rank>,
    rows: impl Iterator<Item = (&'a Rank, &'a Located)>,
    current: &[u8],
    budget: &mut usize,
) -> R<Vec<u8>> {
    let mut rows: Vec<_> = rows.collect();
    let (rank, row) = rows.pop().ok_or(UNREADABLE)?;
    let seen = observed(log, name, removed, rank, row)?;
    let Change::Opaque(Some(prior), file) = &row.data else {
        return Err(UNREADABLE);
    };
    let Selection {
        base,
        observed,
        history,
    } = selection(log, name, &rows, seen, prior, budget)?;
    let incoming = file.retained(log).ok_or(UNREADABLE)?;
    // The observed selection can differ from the installed selection by
    // several offline pens. Its own edits still require an exact proof.
    ink::retained_replay(&observed, &observed, incoming, &[], budget).ok_or(UNREADABLE)?;
    // Always assign author slots against the same enrollment, including
    // intermediate joins reconstructed for a later observer.
    ink::retained_replay(base, current, incoming, &history, budget).ok_or(UNREADABLE)
}

struct Selection<'a> {
    base: &'a [u8],
    observed: std::borrow::Cow<'a, [u8]>,
    history: Vec<&'a [u8]>,
}

// A writer may have seen a join that never existed as a single file.
// Replay just the observations that belong to its signed selection.
fn selection<'a>(
    log: &'a Log,
    name: &str,
    rows: &[(&'a Rank, &'a Located)],
    seen: &[Have],
    prior: &[u8; 32],
    budget: &mut usize,
) -> R<Selection<'a>> {
    // A migration establishes a complete signed starting point. A later
    // pen edit cannot bridge a reset, conversion or an unobserved import.
    let frozen = rows
        .iter()
        .take_while(|(_, v)| v.publications.is_empty())
        .count();
    let (base, start) = if frozen > 0 && log.linked_retained.contains_key(name) {
        (
            log.linked_retained.get(name).ok_or(UNREADABLE)?.as_ref(),
            frozen,
        )
    } else {
        let start = rows
            .iter()
            .rposition(|(_, value)| {
                value.imported.is_some() || !matches!(value.data, Change::Opaque(Some(_), _))
            })
            .ok_or(UNREADABLE)?;
        if rows[..=start].iter().any(|(_, v)| !v.visible(Some(seen))) {
            return Err(UNREADABLE);
        }
        let base = match &rows[start].1.data {
            Change::Opaque(_, file) => file.retained(log),
            Change::Native(edit) => edit.split_original(),
            _ => None,
        }
        .ok_or(UNREADABLE)?;
        (base, start + 1)
    };
    let mut observed = std::borrow::Cow::Borrowed(base);
    let mut selected = Vec::new();
    let mut history = Vec::new();
    for &(at, earlier) in &rows[start..] {
        direct(at, earlier, log)?;
        let Change::Opaque(Some(before), file) = &earlier.data else {
            return Err(UNREADABLE);
        };
        let raw = file.retained(log).ok_or(UNREADABLE)?;
        history.push(raw);
        if !at.in_set(seen) {
            continue;
        }
        if !missing(&log.timeline.get(at).ok_or(UNREADABLE)?.seen, seen)?.is_empty() {
            return Err(UNREADABLE);
        }
        *budget = budget.checked_sub(observed.len()).ok_or(UNREADABLE)?;
        if Sha256::digest(&observed)[..] == *before {
            observed = std::borrow::Cow::Borrowed(raw);
        } else if observed.as_ref() != raw {
            let bytes =
                ink::retained_replay(base, &observed, raw, &selected, budget).ok_or(UNREADABLE)?;
            observed = std::borrow::Cow::Owned(bytes);
        }
        selected.push(raw);
    }
    if Sha256::digest(&observed)[..] != *prior {
        return Err(UNREADABLE);
    }
    Ok(Selection {
        base,
        observed,
        history,
    })
}

// Before conversion two retained copies use the ordinary retained join.
// After conversion the active page also contains native-only witnesses.
// Old clients sent the same stock return as a complete opaque file.
pub(super) fn parallel_return(
    log: &Log,
    incoming: &Change,
    current: Option<&File>,
    converted: bool,
) -> bool {
    match incoming {
        Change::Converted(prior, _) => converted || current.is_some_and(|f| f.digest() != *prior),
        Change::Opaque(Some(prior), next) => {
            converted
                || current.is_some_and(|f| {
                    f.digest() != *prior
                        && f.retained(log).is_some_and(ink::retired_erasures)
                        && next
                            .retained(log)
                            .is_some_and(|raw| !ink::retired_erasures(raw))
                })
        }
        _ => false,
    }
}

// A predecessor fingerprint alone cannot establish which edits the
// signer received. Check the selection and the contents independently.
pub(super) fn verified_return<'a>(
    log: &'a Log,
    name: &str,
    removed: Option<&Rank>,
    mut entries: impl Iterator<Item = (&'a Rank, &'a Located)>,
    budget: &mut usize,
) -> R<(&'a [u8], ink::NativeCheckpoint)> {
    let (rank, row) = entries.next().ok_or(UNREADABLE)?;
    let seen = observed(log, name, removed, rank, row)?;
    let (prior, next, declared) = match &row.data {
        Change::Converted(old, full) => (old, full.original(), Some(full)),
        Change::Opaque(Some(old), file) => (old, file.retained(log), None),
        _ => return Err(UNREADABLE),
    };
    let next = next.ok_or(UNREADABLE)?;
    let mut rows = vec![];
    let mut concurrent = false;
    for (at, earlier) in entries {
        if earlier.visible(Some(seen)) {
            rows.push((at, earlier));
        } else {
            direct(at, earlier, log)?;
            concurrent = true;
        }
    }
    if !concurrent {
        return Err(UNREADABLE);
    }
    rows.reverse();
    let Selection { base, observed, .. } = selection(log, name, &rows, seen, prior, budget)?;
    *budget = budget
        .checked_sub(observed.len() + next.len())
        .ok_or(UNREADABLE)?;
    if declared.is_none() && !ink::retired_erasures(&observed) && ink::retired_erasures(base) {
        // An older writer saw a proved stock return but missed a peer's
        // intervening pen. Its own input is already in ordinary format.
        let page = ink::continued_return(None, &observed, next).ok_or(UNREADABLE)?;
        return Ok((base, page));
    }
    let checked = ink::retired_edit(&observed, next).ok_or(UNREADABLE)?;
    if declared.is_some() && checked.conversion.as_ref() != declared {
        return Err(UNREADABLE);
    }
    Ok((base, checked.next))
}
