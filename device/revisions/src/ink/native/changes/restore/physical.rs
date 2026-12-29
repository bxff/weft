// A v2 installation may still refer to the original IDs after a restore.
// Translate both observations without changing either physical receipt.
use super::*;
use std::cell::{LazyCell, OnceCell};

mod index;
mod rewrite;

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
    let mut preserved = BTreeMap::new();
    let mut proved = BTreeSet::new();
    let mut live_origins = BTreeSet::new();
    let mut rivals = BTreeSet::new();
    let mut endings = BTreeMap::new();
    let mut erased = false;
    let earlier = OnceCell::new();
    let mut late_rival = false;
    let mut retired_gap = None;
    let mut bind = |bytes: &'a [u8], prior: bool| {
        let source = OnceCell::new();
        let installed = |table: &mut Table| {
            let signed = checkpoint.as_ref()?;
            source
                .get_or_init(|| {
                    let names = authors(signed.page())?;
                    extend_authors(table, &names)?;
                    Page::view(signed.page(), &Slots::new(&names, table)?, table)
                })
                .as_ref()
        };
        let result = rebind(bytes, aliases, |raw, row, table, page, ids| {
            let key = row.links.id;
            let old = resolved(raw.links.id, table);
            let reassigned = key != raw.links.id;
            let previous = |table: &mut Table, live: &Page| {
                earlier
                    .get_or_init(|| {
                        let names = authors(before)?;
                        extend_authors(table, &names)?;
                        let previous = Page::view(before, &Slots::new(&names, table)?, table)?;
                        let prior = ranges(&previous.items)?;
                        Some((previous, prior, ranges(&page.items)?, ranges(&live.items)?))
                    })
                    .as_ref()
            };
            // The original singleton and its independent copy have
            // different insertion links. Only an exact physical retirement
            // of this origin can erase the copy at its installed position.
            let active = live_origins.contains(&old);
            if !prior && active {
                require(
                    proved.remove(&old)
                        && preserved.get(&old)
                            == Some(&(resolved(key, table), resolved(raw.parent, table))),
                )?;
            }
            if !prior
                && retired_gap != Some(old)
                && (active
                    || reassigned
                        && raw.value == Value::Empty
                        && checkpoint
                            .as_ref()
                            .is_some_and(|cp| family_winner(cp, old).is_some()))
            {
                let signed = checkpoint.as_ref()?;
                let live = installed(table)?;
                let original = live.items.get(&raw.links.id);
                // A missing original has no installed insertion links.
                // Authenticate the actual previous pen and its direct copy
                // before translating an exact singleton retirement.
                let mut retire = active;
                if original.is_none() {
                    let first = raw.links.id;
                    let (previous, prior_spans, next_spans, held_spans) = previous(table, live)?;
                    let source = previous.items.get(&first)?;
                    if source.value == Value::Empty {
                        // An unchanged physical tombstone authors no erase.
                        require(!active && *source == raw)?;
                    } else {
                        direct_copy(aliases, old, resolved(key, table))?;
                        require(
                            covering(prior_spans, first) == Some(first)
                                && covering(next_spans, first) == Some(first)
                                && covering(held_spans, key) == Some(key)
                                && (*source == raw || source.erase(source.header) == raw),
                        )?;
                        original_family(signed, previous, live, table, first, key, raw.parent)?;
                        if !active {
                            let winner = family_winner(signed, old)?;
                            let id =
                                erased_winner(signed, live, previous, page, table, first, winner)?;
                            require(
                                [prior_spans, next_spans, held_spans]
                                    .iter()
                                    .all(|spans| covering(spans, id) == Some(id)),
                            )?;
                        }
                        retire = true;
                    }
                }
                if raw.value == Value::Empty && retire {
                    let copy = live.items.get(&key)?;
                    require(
                        raw.links.deleted == 1
                            && raw.header == copy.header
                            && original.is_none_or(|i| raw.erase(i.header) == *i),
                    )?;
                    row.links = copy.erase(raw.header).links;
                    erased = true;
                    return Some(());
                }
                if original.is_some() && active {
                    original_family(signed, page, live, table, raw.links.id, key, raw.parent)?;
                }
            }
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
            // A restored origin can have a later clock than a signed
            // movement. A physical rival must keep the installed family,
            // never switch to the alias and leave both movements live.
            if let (Value::Line(_, t, Some(first)), Value::Line(_, _, Some(bound))) =
                (raw.value, row.value)
            {
                let family = resolved(first, table);
                if first != bound {
                    let signed = checkpoint.as_ref()?;
                    if let Some(winner) = family_winner(signed, family) {
                        let mapped = resolved(bound, table);
                        require(
                            family_winner(signed, mapped).is_none()
                                && t == key
                                && first.0 != 0
                                && first.1 > 0
                                && first.1 < key.1,
                        )?;
                        let assignment = (mapped, resolved(raw.parent, table));
                        if prior {
                            require(
                                preserved
                                    .insert(family, assignment)
                                    .is_none_or(|a| a == assignment),
                            )?;
                            if winner == old {
                                let live = installed(table)?;
                                require(live.items.get(&key) == Some(&raw))?;
                                let source = page.items.get(&first)?;
                                if source.value == Value::Empty && !live.items.contains_key(&first)
                                {
                                    // The copy was already retired on the tablet.
                                    // No pen payload remains at the original ID.
                                    // Only accept an exact erase of this signed
                                    // winner, with the alias completely unchanged.
                                    direct_copy(aliases, family, mapped)?;
                                    absent_origins(live, &BTreeMap::from([(first, raw.parent)]))?;
                                    let copy = live.items.get(&bound)?;
                                    let evidence = &signed.view.evidence;
                                    require([family, mapped].iter().all(|id| {
                                        evidence.generated.binary_search(id).is_err()
                                            && !evidence.implicit.contains(id)
                                            && evidence
                                                .winners
                                                .iter()
                                                .all(|(_, winner)| winner != id)
                                    }))?;
                                    require(
                                        source.links.deleted == 1
                                            && bound.0 != 0
                                            && bound.1 > first.1
                                            && covering(&ranges(&page.items)?, first)
                                                == Some(first)
                                            && source.parent == raw.parent
                                            && copy.parent == raw.parent
                                            && matches!(source.header, [0, 0 | 2, 2, 5])
                                            && copy.header == source.header
                                            && matches!(copy.value, Value::Line(_, stamp, None) if stamp == bound),
                                    )?;
                                    let mut retired = before.to_vec();
                                    retire_lines(&mut retired, [(uuid(old.0), old.1)].into())?;
                                    require(retired == after)?;
                                    retired_gap = Some(family);
                                } else {
                                    original_family(
                                        signed, page, live, table, first, bound, raw.parent,
                                    )?;
                                    if source.value != Value::Empty {
                                        live_origins.insert(family);
                                    }
                                }
                                proved.insert(family);
                            } else {
                                require(
                                    signed.view.evidence.generated.binary_search(&old).is_ok()
                                        && installed(table)?.items.get(&key)
                                            == Some(&raw.erase(raw.header)),
                                )?;
                            }
                        } else if !preserved.contains_key(&family) {
                            let live = installed(table)?;
                            let (previous, prior_spans, next_spans, held_spans) =
                                previous(table, live)?;
                            late_rival = true;
                            let id =
                                erased_winner(signed, live, previous, page, table, first, winner)?;
                            let portable = |id: Id| (uuid(id.0), id.1);
                            direct_copy(aliases, family, mapped)?;
                            let win = portable(winner);
                            require(
                                covering(prior_spans, key).is_none()
                                    && covering(held_spans, key).is_none()
                                    && previous.items.get(&first) == page.items.get(&first)
                                    && covering(prior_spans, first) == Some(first)
                                    && covering(next_spans, first) == Some(first)
                                    && covering(held_spans, first).is_none_or(|id| id == first)
                                    && [prior_spans, next_spans, held_spans]
                                        .iter()
                                        .all(|spans| covering(spans, id) == Some(id))
                                    && !aliases.contains_key(&win)
                                    && aliases
                                        .values()
                                        .all(|to| *to != win && *to != portable(old)),
                            )?;
                            original_family(signed, page, live, table, first, bound, raw.parent)?;
                        } else {
                            require(preserved.get(&family) == Some(&assignment))?;
                            // An omitted or altered origin must never let
                            // a later rival quietly switch to another family.
                            if !live_origins.contains(&family) && proved.remove(&family) {
                                let live = installed(table)?;
                                original_family(
                                    signed, page, live, table, first, bound, raw.parent,
                                )?;
                            }
                        }
                        row.value = raw.value;
                    }
                }
            }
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
            let live = installed(table)?;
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
        })?;
        if prior {
            require(proved.len() == preserved.len())?;
        }
        Some(result)
    };
    let old = bind(before, true)?;
    let new = bind(after, false)?;
    require(live_origins.is_disjoint(&proved))?;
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
    let exact = late_rival || retired_gap.is_some();
    if erased || repeated || exact {
        // A different migration would replay the whole compact erase.
        let change = native_changes(Some(&old), &new)?;
        require(!change.initial)?;
        if exact {
            // Rebinding must leave the complete signed result unchanged,
            // including the rank of a winner that is no longer visible.
            let signed = checkpoint.as_ref()?;
            let direct = native_changes(Some(before), after)?;
            require(
                !direct.initial
                    && !direct.is_empty()
                    && !change.is_empty()
                    && native_apply(Some(signed), &[direct])?
                        == native_apply(Some(signed), &[change])?,
            )?;
        } else if erased {
            require(!change.is_empty())?;
            native_apply(Some(checkpoint.as_ref()?), &[change])?;
        }
    }
    Some((old, new))
}

fn direct_copy(aliases: &BTreeMap<Portable, Portable>, first: Id, copy: Id) -> Option<()> {
    let source = (uuid(first.0), first.1);
    let alias = (uuid(copy.0), copy.1);
    require(
        aliases.get(&source) == Some(&alias)
            && !aliases.contains_key(&alias)
            && aliases
                .iter()
                .all(|(&from, &to)| to != source && (to != alias || from == source)),
    )
}

// Once all movement rows are erased, no origin link survives in the file.
// Keep the signed family only if both observations contain the same winner
// tombstone. The caller separately verifies the original pen or its erase.
fn erased_winner(
    signed: &NativeCheckpoint,
    live: &Page,
    previous: &Page,
    page: &Page,
    table: &Table,
    first: Key,
    winner: Id,
) -> Option<Key> {
    let slot = table.iter().find(|(_, u)| **u == winner.0)?.0;
    let id = (*slot, winner.1);
    let saved = live.items.get(&id)?;
    let tomb = previous.items.get(&id)?;
    let source = previous.items.get(&first)?;
    require(
        saved.parent == source.parent
            && matches!(saved.header, [0, 0 | 2, 2, 5])
            && *tomb == saved.erase(saved.header)
            && page.items.get(&id) == Some(tomb)
            && match saved.value {
                Value::Line(_, stamp, Some(from)) => stamp == id && from == first,
                Value::Empty => {
                    let evidence = &signed.view.evidence;
                    saved.links.deleted == 1
                        && evidence.generated.binary_search(&winner).is_err()
                        && !evidence.implicit.contains(&winner)
                }
                _ => false,
            },
    )?;
    Some(id)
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

// The physical v2 installation may still contain a glyph inside its
// compact erase. Only translate a literal, independent pen append after
// the signed installation has retired every replacement identity.
pub(crate) fn covered_append(
    before: &[u8],
    after: &[u8],
    aliases: &BTreeMap<Portable, Portable>,
    signed: &NativeCheckpoint,
) -> Option<(Vec<u8>, Vec<u8>)> {
    require(signed.conversions.is_empty())?;
    let tail = after.strip_prefix(before)?;
    let mut suffix = tail;
    let frame = read_block(&mut suffix)?;
    require(frame.header[3] == 5 && frame.extension.is_empty() && suffix.is_empty())?;
    let names = authors(after)?;
    let raw = Page::read(after, &Slots::new(&names, &names)?)?;
    let (&key, item) = raw.items.last()?;
    require(
        raw.order.last() == Some(&Record::Item(key))
            && matches!(item.value, Value::Line(_, stamp, None) if stamp == key)
            && item.links.right == END
            && item.links.left.1 < key.1
            && item.links.left.0 != 0,
    )?;
    let pen = (uuid(*names.get(&key.0)?), key.1);
    let left = (uuid(*names.get(&item.links.left.0)?), item.links.left.1);
    require(
        !aliases.contains_key(&pen)
            && !aliases.contains_key(&left)
            && !aliases.values().any(|id| *id == pen || *id == left),
    )?;

    let (projected, pens) = covered_tail(before, &BTreeMap::new(), before)?;
    let ink = signed.page();
    unused_aliases(ink, &[pen])?;
    require(!aliases.values().any(|id| pens.contains(id)))?;
    let layer = covered_glyph(&projected, before, &pens, &[], ink, aliases)?;
    let missing = pens
        .iter()
        .map(|id| Some((*id, *aliases.get(id)?)))
        .collect::<Option<BTreeMap<_, _>>>()?;
    signed.explicit_alias_erases(&missing)?;
    vacant_covered_pens(ink, &missing, aliases)?;
    let gone = erased_pen_layers(ink, &missing.values().copied().collect())?;
    require(missing.values().all(|id| gone.get(id) == Some(&layer)))?;

    // Leave both physical observations alone. The sparse edit on the raw
    // bytes must produce the same checkpoint as the normalized spelling.
    let mut next = projected.clone();
    next.extend_from_slice(tail);
    appended_to(None, &projected, &next)?;
    let active = aliases
        .iter()
        .filter(|(id, _)| !pens.contains(*id))
        .map(|(a, b)| (*a, *b))
        .collect();
    let (old, new) = rebind_physical(&projected, &next, &active, || Some(signed.clone()))?;
    let edit = native_changes(Some(&old), &new)?;
    let original = native_changes(Some(before), after)?;
    // A change of migration would enroll the whole page. Reject that,
    // and any re-encoding which would submit a second changed record.
    let apply = |delta: NativeChange| {
        require(!delta.initial)?;
        let mut bytes = delta.records.bytes.strip_prefix(HEADER)?;
        while !bytes.is_empty() {
            match read_block(&mut bytes)?.header[3] {
                0 | 9 => (),
                5 if bytes.is_empty() => return native_apply(Some(signed), &[delta]),
                _ => return None,
            }
        }
        None
    };
    let expected = apply(original)?;
    let captured = native_changes(Some(ink), expected.page())?;
    require(apply(edit)? == expected && apply(captured)? == expected)?;
    let mut lines = live_lines(ink)?;
    let after_lines = live_lines(expected.page())?;
    let added = *after_lines.get(&pen)?;
    require(
        lines.get(&left)?.1 == added.1
            && lines == live_lines(&old)?
            && lines.insert(pen, added).is_none()
            && lines == after_lines
            && after_lines == live_lines(&new)?,
    )?;
    // Follow the tablet's order before any ID substitution. Both the
    // installed page and the new one must keep it under either reader.
    let mut table = authors(&next)?;
    let page = Page::view(&next, &Slots::new(&table, &table)?, &table)?;
    table.insert(0, SYSTEM);
    let mut rows = BTreeMap::new();
    for (parent, row) in ordering(&page, &table, true)? {
        let ids = row
            .into_iter()
            .map(|(slot, clock)| {
                let id = (uuid(table[&slot]), clock);
                aliases.get(&id).copied().unwrap_or(id)
            })
            .collect::<Vec<_>>();
        rows.insert(parent, ids);
    }
    let mut failed = BTreeSet::new();
    signed_order(expected.page(), &rows, &mut failed)?;
    let row = rows.get_mut(&added.1)?;
    require(row.pop() == Some(pen) && row.last() == Some(&left))?;
    signed_order(ink, &rows, &mut failed)?;
    require(failed.is_empty())?;
    Some((ink.to_vec(), expected.page().to_vec()))
}

pub(crate) struct Tail {
    pub ids: BTreeSet<Portable>,
    pub saved: NativeCheckpoint,
    pub merged: NativeCheckpoint,
}

// An interrupted v2 install can be followed by more writing before the
// upgrade. The first save may update PageInfo counters, use the native
// default timestamp, and coalesce *new* erased pens into runs. No existing
// record, origin, extension or author declaration may change.
pub(crate) fn installed_tail(
    before: &[u8],
    after: &[u8],
    signed: &NativeCheckpoint,
    current: &NativeCheckpoint,
    parents: [&[u8]; 2],
) -> Option<Tail> {
    let mut table = authors(before)?;
    require(table == authors(after)?)?;
    let slots = Slots::new(&table, &table)?;
    let old = Page::read(before, &slots)?;
    let new = Page::read(after, &slots)?;
    // xochitl can consolidate or reorder the author dictionary.
    require(old.extensions == new.extensions && old.opaque == new.opaque)?;
    let body = |b| scene::rows(b).filter(|r| r[7] != 9);
    let mut rows = body(after);
    for row in body(before) {
        let saved = rows.next()?;
        require(row == saved || (row[7] == 10 && saved[7] == 10 && old.format == new.format))?;
    }
    let mut count = 0;
    for row in rows {
        require(row[7] == 5)?;
        count += 1;
    }
    let start = old.items.len();
    require(count > 0 && new.items.len() == start + count)?;
    let (&first, initial) = new.items.get_index(start)?;
    let author = uuid(*table.get(&first.0)?);
    require(first.0 != 0 && author != SYSTEM && initial.parent != ROOT)?;
    let mut left = initial.links.left;
    require(left.1 < first.1 && old.items.get(&left)?.parent == initial.parent)?;
    let mut ids = BTreeSet::new();
    let mut pens = BTreeSet::new();
    let mut next = first;
    for (&id, item) in new.items.iter().skip(start) {
        require(
            id == next
                && item.parent == initial.parent
                && item.links.left == left
                && item.links.right == END,
        )?;
        match item.value {
            Value::Empty if item.links.deleted > 0 => (),
            Value::Line((mut payload, _), stamp, None) if stamp == (0, 1) || stamp == id => {
                pen_payload(&mut payload, item.header[2], false)?;
                pens.insert((author, id.1));
            }
            _ => return None,
        }
        next.1 = item.end();
        // Keep range expansion bounded even for a single large erase.
        require(next.1 > id.1 && next.1 - first.1 <= 65536)?;
        ids.extend((id.1..next.1).map(|t| (author, t)));
        left = (id.0, next.1 - 1);
    }
    require(!pens.is_empty())?;
    let names = ids.iter().copied().collect::<Vec<_>>();
    let wire = names
        .iter()
        .map(|&(name, clock)| (uuid(name), clock))
        .collect();
    for view in [signed, current] {
        view.check_move_evidence(&wire)?;
        unused_aliases(view.page(), &names)?;
    }
    for parent in parents {
        unused_aliases(parent, &names)?;
    }
    let change = native_changes(Some(before), after)?;
    require(!change.initial)?;
    let mut frames = change.records.bytes.strip_prefix(HEADER)?;
    let mut added = 0;
    while !frames.is_empty() {
        match read_block(&mut frames)?.header[3] {
            0 | 9 => (),
            5 => added += 1,
            _ => return None,
        }
    }
    require(added == count)?;
    // Replaying the actual sparse edit and the converted spelling must
    // agree, including hidden erasures. Only capture the sparse one.
    let normalized = native_changes(Some(signed.page()), after)?;
    require(!normalized.initial)?;
    let apply = |base| {
        let result = native_apply(Some(base), std::slice::from_ref(&change))?;
        require(native_apply(Some(base), std::slice::from_ref(&normalized))? == result)?;
        Some(result)
    };
    let saved = apply(signed)?;
    let merged = apply(current)?;
    table.insert(0, SYSTEM);
    for (source, materialized, page) in [(before, signed.page(), old), (after, saved.page(), new)] {
        require(
            live_lines(source)? == live_lines(materialized)?
                && live_line_origins(source)? == live_line_origins(materialized)?,
        )?;
        let order = ordering(&page, &table, true)?
            .into_iter()
            .map(|(parent, row)| {
                (
                    parent,
                    row.into_iter()
                        .map(|(slot, t)| (uuid(table[&slot]), t))
                        .collect(),
                )
            })
            .collect();
        let mut failed = BTreeSet::new();
        signed_order(materialized, &order, &mut failed)?;
        require(failed.is_empty())?;
    }
    let mut expected = live_lines(current.page())?;
    let visible = live_lines(after)?;
    for pen in pens {
        require(expected.insert(pen, *visible.get(&pen)?).is_none())?;
    }
    require(live_lines(merged.page())? == expected)?;
    Some(Tail { ids, saved, merged })
}

// The editor can keep a page of compact erasures while replay expands
// them into singletons. A later save may grow the final erase before adding
// pens. Prove both spellings of the old page and the exact new checkpoint.
impl NativeCheckpoint {
    pub(crate) fn coalesced_parent(&self, before: &[u8], after: &[u8]) -> Option<Self> {
        let mut table = authors(before)?;
        require(table == authors(after)? && table == authors(self.page())?)?;
        let slots = Slots::new(&table, &table)?;
        let old = Page::read(before, &slots)?;
        let new = Page::read(after, &slots)?;
        let signed = Page::read(self.page(), &slots)?;
        for page in [&old, &new, &signed] {
            require(
                page.text.is_none()
                    && page.images.is_empty()
                    && page.unbound.is_empty()
                    && !page.opaque_bytes()
                    && page.extensions.is_empty()
                    && page.layers == old.layers
                    && page.trees == old.trees
                    && page.format == old.format
                    && page.info == old.info
                    && page.opaque == old.opaque,
            )?;
            let spans = ranges(&page.items)?;
            require(spans.len() == page.items.len())?;
            page.distinct(spans)?;
        }
        let (&last, tail) = old.items.last()?;
        let extended = new.items.get(&last)?;
        require(
            last.0 != 0
                && tail.links.deleted == 1
                && tail.links.right == END
                && tail.parent != ROOT
                && extended.links.deleted > 1
                && extended.erase(extended.header) == *tail
                && old.order.last() == Some(&Record::Item(last)),
        )?;
        // All original frames except the lengthened terminal tombstone
        // must still be byte-for-byte present, including local PageInfo.
        let mut rows = scene::rows(after);
        require(
            scene::rows(before)
                .take(old.order.len() - 1)
                .all(|row| Some(row) == rows.next()),
        )?;
        require(rows.all(|row| matches!(row[7], 5 | 8)))?;

        // The signed page must consist of exactly the same memberships and
        // deleted pen positions, including insertion links inside each run.
        let mut count = 0;
        for (&id, item) in &old.items {
            if matches!(item.value, Value::Group(_)) {
                require(signed.items.get(&id) == Some(item))?;
                count += 1;
                continue;
            }
            require(
                item.header[3] == 5
                    && item.value == Value::Empty
                    && item.parent == tail.parent
                    && id.0 == last.0
                    && item.end() <= tail.end(),
            )?;
            let mut single = item.erase(item.header);
            for clock in id.1..item.end() {
                single.links.id = (id.0, clock);
                require(signed.items.get(&single.links.id) == Some(&single))?;
                count += 1;
                single.links.left = single.links.id;
            }
        }
        require(count == signed.items.len() && count > old.items.len())?;

        // One contiguous clock run, including erased clocks. A deleted
        // insertion between two erased positions does not move the pen tip.
        let mut next = extended.end();
        let mut left = (last.0, next - 1);
        let mut pens = 0;
        for (&id, item) in new.items.iter().skip(old.items.len()) {
            require(id == (last.0, next) && item.parent == tail.parent)?;
            next = item.end();
            match item.value {
                Value::Empty if item.links.right != END => {
                    let (a, t) = item.links.left;
                    require(
                        item.links.deleted == 1
                            && a == last.0
                            && t >= tail.end()
                            && item.links.right == (a, t + 1)
                            && t < left.1
                            && new.items.get(&item.links.right)?.links.left == item.links.left
                            && pens == 0,
                    )?;
                    continue;
                }
                Value::Empty => (),
                Value::Line((mut data, _), stamp, None) if stamp == ROOT || stamp == id => {
                    pen_payload(&mut data, item.header[2], false)?;
                    pens += 1;
                }
                _ => return None,
            }
            require(item.links.left == left && item.links.right == END)?;
            left = (id.0, next - 1);
        }
        require(pens > 0 && next - tail.end() <= 65536)?;
        let author = *table.get(&last.0)?;
        self.check_move_evidence(&(last.1..next).map(|t| (author, t)).collect())?;

        // Compare hidden evidence as well as visible lines. The actual
        // capture will submit only the delta against the physical parent.
        let apply = |base| {
            let edit = native_changes(Some(base), after)?;
            require(!edit.initial)?;
            native_apply(Some(self), &[edit])
        };
        let result = apply(before)?;
        // A detached layer can still have a valid tree and pen records.
        // The parent had no live lines, so all new pens must be visible.
        let visible = live_lines(after)?;
        require(
            visible.len() == pens
                && result == apply(self.page())?
                && live_lines(result.page())? == visible
                && live_line_origins(result.page())? == live_line_origins(after)?,
        )?;
        table.insert(0, SYSTEM);
        let order = ordering(&new, &table, true)?
            .into_iter()
            .map(|(parent, row)| {
                (
                    parent,
                    row.into_iter().map(|(s, t)| (uuid(table[&s]), t)).collect(),
                )
            })
            .collect();
        let mut failed = BTreeSet::new();
        signed_order(result.page(), &order, &mut failed)?;
        require(failed.is_empty())?;
        Some(result)
    }
}
