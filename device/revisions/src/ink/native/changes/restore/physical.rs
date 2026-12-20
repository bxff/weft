// A v2 installation may still refer to the original IDs after a restore.
// Translate both observations without changing either physical receipt.
use super::*;
use std::cell::{LazyCell, OnceCell};

pub(crate) fn rebind_physical<'a>(
    before: &'a [u8],
    after: &'a [u8],
    aliases: &BTreeMap<Portable, Portable>,
    installed: impl FnOnce() -> Option<NativeCheckpoint>,
) -> Option<(Vec<u8>, Vec<u8>)> {
    let checkpoint = LazyCell::new(installed);
    let generated = LazyCell::new(|| {
        let page = identity_apply(&[native_changes(None, before)?])?;
        Some(page.view.evidence.generated)
    });
    let mut compact = None;
    let mut repeated = false;
    let mut retained = BTreeMap::new();
    let mut hidden = BTreeMap::new();
    let mut families = BTreeMap::new();
    let mut rivals = BTreeSet::new();
    let mut endings = BTreeMap::new();
    let mut erased = false;
    let mut bind = |bytes: &'a [u8], prior: bool| {
        let source = OnceCell::new();
        rebind(bytes, aliases, |raw, row, table, page, ids| {
            let key = row.links.id;
            let old = resolved(raw.links.id, table);
            let reassigned = key != raw.links.id;
            let moved = reassigned && matches!(raw.value, Value::Line(_, _, Some(_)));
            let changed = row.links.left != raw.links.left;
            let forward = (changed || reassigned) && row.links.left.1 >= key.1;
            require(
                (!reassigned && row.links.right == raw.links.right) || row.links.right.1 < key.1,
            )?;
            let corrected = retained.contains_key(&old);
            let loser = hidden.contains_key(&old);
            let origin = match raw.value {
                Value::Line(_, _, placement) => placement,
                Value::Image(image) => image.origin(),
                _ => None,
            }
            .map(|key| resolved(key, table));
            // Mapping a winner also clears its movement link. A new
            // competitor could otherwise become a second independent pen.
            if !prior && !loser && !families.is_empty() {
                if let Some(&winner) = origin.and_then(|source| families.get(&source)) {
                    if winner != old {
                        require(!reassigned && rank(old) > rank(winner))?;
                        rivals.insert(winner);
                    }
                }
                if reassigned && raw.links.deleted == 1 {
                    endings.insert(old, true);
                }
            }
            // A new compact erase of an old ID cannot retire the replacement.
            // Only a proven, unchanged interval can be left in both observations.
            let crossing =
                raw.links.deleted > 1 && ids.range(key..(key.0, raw.end())).next().is_some();
            if !forward && !moved && !loser && !corrected && !crossing {
                return Some(());
            }

            // Only consult the immutable signed installation, never the
            // current merged head or the writer's newest unsent observation.
            let signed = checkpoint.as_ref()?;
            let live = source
                .get_or_init(|| {
                    let names = authors(signed.page())?;
                    extend_authors(table, &names)?;
                    Page::view(signed.page(), &Slots::new(&names, table)?, table)
                })
                .as_ref()?;
            if crossing {
                require(prior == compact.is_none() && raw == *row)?;
                let proof = (
                    old,
                    raw.header,
                    resolved(raw.parent, table),
                    resolved(raw.links.left, table),
                    raw.end(),
                );
                if prior {
                    compact = Some(proof);
                } else {
                    require(compact.take()? == proof)?;
                    repeated = true;
                }
                return old_erase(raw, page, ids, aliases, table, signed, live);
            }
            let saved = live.items.get(&key)?;
            require(saved.parent == row.parent)?;

            // Rebinding a revived pen clears its original move family. An
            // older rival must remain hidden even if the winner is erased.
            if moved && saved.value == Value::Empty || loser {
                require(
                    saved.value == Value::Empty && saved.links.deleted == 1 && saved.header[3] == 5,
                )?;
                if let Value::Line(pen, stamp, Some(origin)) = raw.value {
                    require(origin.1 > 0)?;
                    let family = resolved(origin, table);
                    let evidence = (
                        pen,
                        raw.header,
                        resolved(stamp, table),
                        family,
                        resolved(raw.links.left, table),
                        resolved(raw.links.right, table),
                    );
                    if prior {
                        let winners = &signed.view.evidence.winners;
                        let higher = winners
                            .binary_search_by_key(&family, |pair| pair.0)
                            .is_ok_and(|i| rank(winners[i].1) > rank(old));
                        require(higher || generated.as_ref()?.binary_search(&old).is_ok())?;
                        hidden.insert(old, evidence);
                    } else {
                        require(hidden.get(&old) == Some(&evidence))?;
                    }
                } else {
                    require(raw.value == Value::Empty && raw.links.deleted == 1)?;
                }
                row.value = Value::Empty;
                row.links = saved.links;
                row.header = saved.header;
                return Some(());
            }

            if moved {
                let family = origin?;
                require(family.1 > 0 && saved.value == row.value)?;
                if prior {
                    require(families.insert(family, old).is_none())?;
                } else {
                    require(families.get(&family) == Some(&old))?;
                    endings.insert(old, false);
                }
            }

            // A repaired append may have kept its ID and the genuine
            // predecessor instead of an alias with a later native clock.
            // Its single-item erase must use those same insertion links.
            if forward || corrected {
                require(
                    forward
                        && !reassigned
                        && row.links.right == END
                        && matches!(row.header[3], 5 | 8)
                        && raw.links.left == saved.links.left
                        && saved.links.left.1 < key.1
                        && saved.links.right == END
                        && matches!(saved.value, Value::Line(..))
                        && (saved.value == row.value
                            || row.value == Value::Empty && row.links.deleted == 1),
                )?;
                let empty = row.value == Value::Empty;
                if prior {
                    retained.insert(old, empty);
                } else {
                    let retired = *retained.get(&old)?;
                    require(!retired || empty)?;
                    erased |= empty && !retired;
                }
                row.links.left = saved.links.left;
            }
            Some(())
        })
    };
    let old = bind(before, true)?;
    let new = bind(after, false)?;
    require(compact.is_none())?;
    for winner in families.values() {
        // Omission cannot retire a placement. Losing its original
        // family here would let a later rival appear alongside it.
        if *endings.get(winner)? {
            erased = true;
        } else {
            require(!rivals.contains(winner))?;
        }
    }
    if erased || repeated {
        // A different migration would replay the whole compact erase.
        let change = native_changes(Some(&old), &new)?;
        require(!change.initial)?;
        if erased {
            require(!change.is_empty())?;
            native_apply(Some(checkpoint.as_ref()?), &[change])?;
        }
    }
    Some((old, new))
}

// A v2 selection could already have retired the entire original range
// and every replacement. Require explicit evidence for both identities.
// Never infer retirement from an absent item or a hidden movement rival.
fn old_erase(
    erase: Item,
    page: &Page,
    ids: &BTreeMap<Key, Key>,
    aliases: &BTreeMap<Portable, Portable>,
    table: &Table,
    signed: &NativeCheckpoint,
    live: &Page,
) -> Option<()> {
    let start = erase.links.id;
    let end = erase.end();
    require(
        (page.migration() == live.migration() || ordinary_native(page) && ordinary_native(live))
            && start.0 != 0
            && erase.header[3] == 5
            && erase.parent != ROOT
            && erase.links.left.1 < start.1
            && erase.links.right == END
            && live.attached([erase.parent])?.get(&erase.parent) == Some(&true),
    )?;
    let retired = |item: &Item| {
        item.value == Value::Empty
            && item.header[3] == 5
            && item.parent == erase.parent
            && signed
                .view
                .evidence
                .generated
                .binary_search(&resolved(item.links.id, table))
                .is_err()
    };

    // Implicit singleton cuts are recorded in slot order. Pinned slots need
    // not follow UUID order in the materialized checkpoint.
    let implicit = signed
        .view
        .evidence
        .implicit
        .iter()
        .copied()
        .collect::<BTreeSet<_>>();
    // Materialization cuts the source erase at known insertion boundaries.
    // Walk signed records, never the individual clocks.
    let mut key = start;
    while key.1 < end {
        let saved = live.items.get(&key)?;
        require(
            retired(saved)
                && saved.header == erase.header
                && saved.end() <= end
                && saved.links.right == END
                && (key != start || saved.links.left == erase.links.left)
                && (key == start
                    || saved.links.deleted == 1 && !implicit.contains(&resolved(key, table))
                    || saved.links.left == (key.0, key.1 - 1)),
        )?;
        key.1 = saved.end();
    }
    // Inspect the whole receipt, including authors missing from this file.
    // A later stroke must not rebind to an already retired destination.
    let author = uuid(table[&start.0]);
    let original = (author, start.1)..(author, end);
    let mut other = BTreeSet::new();
    for (from, to) in aliases {
        require(!original.contains(to))?;
        if !original.contains(from) {
            other.insert(*to);
        }
    }
    let span = start..(start.0, end);
    let mut targets = Ranges::new();
    for (&source, &target) in ids.range(span.clone()) {
        let saved = live.items.get(&target)?;
        let id = resolved(target, table);
        let portable = (uuid(id.0), id.1);
        require(
            source != start
                && source.1 + 1 < end
                && !aliases.contains_key(&portable)
                && !other.contains(&portable)
                && targets.insert(target, target.1 + 1).is_none()
                && retired(saved)
                && saved.links.deleted == 1
                && !implicit.contains(&id),
        )?;
    }
    // A nested value or a reference into the rebound part of the interval
    // could change which record a reader sees. Require an isolated erase.
    let refers = |id: Key| span.contains(&id) && ids.contains_key(&id) || targets.contains_key(&id);
    for node in page.layers.values().chain(page.info.iter()) {
        require(
            node.fields
                .values()
                .all(|r| !matches!(r.value, Field::Ref(id) if refers(id))),
        )?;
    }
    for (&id, item) in &page.items {
        let origin = match item.value {
            Value::Group(node) => Some(node),
            Value::Line(_, _, origin) => origin,
            Value::Image(image) => image.origin(),
            _ => None,
        };
        require(
            (id == start || id.0 != start.0 || id.1 >= end || item.end() <= start.1)
                && targets.range(id..(id.0, item.end())).next().is_none()
                && !refers(item.parent)
                && !refers(item.links.left)
                && !refers(item.links.right)
                && !origin.is_some_and(refers),
        )?;
    }
    // Layer and tree IDs and the interiors of text runs also occupy clocks.
    page.distinct(targets)
}
