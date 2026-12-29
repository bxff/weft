//! A stored root-text snapshot already carries display order. A checkpoint
//! produced by replay may look identical, but must not become fresh evidence
//! about the order of edits previously unseen by another peer.
use super::*;
use serde::{Deserialize, Serialize};

type Span = (Uuid, u64, u64);

#[derive(Clone, Debug, Default, Eq, PartialEq, Hash, Serialize, Deserialize)]
pub(in crate::ink::native) struct TextOrder {
    snapshots: BTreeSet<Vec<Span>>,
    // A physical split written as a left-only suffix was originally one
    // run. Reconnect the pieces before replaying later interior insertions.
    split: BTreeSet<Portable>,
}

impl TextOrder {
    pub(in crate::ink::native) fn observe(&mut self, text: &Text, table: &Table) {
        if text.runs.stored(table) {
            self.snapshots.insert(
                text.runs
                    .0
                    .iter()
                    .map(|(&(slot, clock), r)| (table[&slot], clock, r.len))
                    .collect(),
            );
        }
    }

    pub(in crate::ink::native) fn include(
        &mut self,
        text: &mut Text,
        prior: &Self,
        table: &Table,
    ) -> Option<()> {
        if !prior.split.is_empty() {
            let mut found = 0;
            for run in text.runs.0.values_mut() {
                let slot = run.links.id.0;
                let boundary = (table[&slot], run.end());
                if prior.split.contains(&boundary) {
                    require(run.links.right == END)?;
                    run.links.right = (slot, run.end());
                    self.split.insert(boundary);
                    found += 1;
                }
            }
            require(found == prior.split.len())?;
        }
        self.snapshots.extend(prior.snapshots.iter().cloned());
        Some(())
    }

    pub(super) fn link_split(&mut self, (slot, clock): Key, table: &Table) {
        self.split.insert((table[&slot], clock));
    }

    pub(in crate::ink::native) fn bounded(&self) -> bool {
        self.split.len() <= MAX_RECORDS
            && self.snapshots.iter().map(Vec::len).sum::<usize>() <= MAX_RECORDS
    }

    // Different snapshots can have different run boundaries. Compare the
    // stable IDs in physical order and keep all compatible constraints.
    // A pair of crossed orders on shared IDs requires the original inputs.
    fn pinned(&self, runs: &Runs, table: &Table) -> Option<Vec<usize>> {
        if self.snapshots.is_empty() {
            return Some(Vec::new());
        }
        let mut order = BTreeMap::new();
        for (i, &(slot, clock)) in runs.0.keys().enumerate() {
            order.insert((table[&slot], clock), i);
        }
        let mut edges = vec![Vec::new(); runs.0.len()];
        let mut incoming = BTreeMap::<usize, usize>::new();
        let mut budget = MAX_RECORDS.checked_mul(2)?;
        for snapshot in &self.snapshots {
            let mut prior: Option<usize> = None;
            for &(owner, start, len) in snapshot {
                let end = start.checked_add(len)?;
                require(len != 0 && end <= LIMIT)?;
                let mut clock = start;
                while clock < end {
                    budget = budget.checked_sub(1)?;
                    let index = *order.get(&(owner, clock))?;
                    let count = incoming.entry(index).or_default();
                    if let Some(previous) = prior {
                        edges[previous].push(index);
                        *count += 1;
                    }
                    prior = Some(index);
                    clock = runs.0.get_index(index)?.1.end();
                }
                require(clock == end)?;
            }
        }
        let by_id = |i: usize| {
            let &(slot, clock) = runs.0.get_index(i).unwrap().0;
            (clock, table[&slot], i)
        };
        let mut ready: BTreeSet<_> = incoming
            .iter()
            .filter(|(_, n)| **n == 0)
            .map(|(&i, _)| by_id(i))
            .collect();
        let mut result = Vec::with_capacity(incoming.len());
        while let Some((_, _, index)) = ready.pop_first() {
            result.push(index);
            for &i in &edges[index] {
                let n = incoming.get_mut(&i)?;
                *n = n.checked_sub(1)?;
                if *n == 0 {
                    ready.insert(by_id(i));
                }
            }
        }
        (result.len() == incoming.len()).then_some(result)
    }

    // A legacy format marker can name a missing future origin. The
    // chronological reader (C94860) ignores that row. The snapshot reader
    // would retain it, potentially changing the styling. Keep all records
    // in their original order only if both readings agree on every other
    // clock, including deletion and formatting.
    fn intact(&self, runs: &Runs, table: &Table, anchors: Anchors<'_>) -> Option<()> {
        require(self.snapshots.is_empty() && self.split.is_empty() && !runs.stored(table))?;
        let spans: Ranges = runs.0.iter().map(|(&k, r)| (k, r.end())).collect();
        let mut cuts = BTreeSet::new();
        let mut exception = None;
        for run in runs.0.values() {
            let Links {
                id, left, right, ..
            } = run.links;
            require(
                id.0 != 0
                    && left.1 < id.1
                    && run.encoding == Encoding::Plain
                    && (run.links.deleted != 0
                        || !run.value.is_empty()
                        || matches!(run.format, Some(1..=4))),
            )?;
            if right.1 >= id.1 {
                require(
                    matches!(run.format, Some(1..=4))
                        && right.0 != id.0
                        && covering(&spans, right).is_none(),
                )?;
                require(exception.replace((id, None)).is_none())?;
                continue;
            }
            if left == END || right == END {
                continue;
            }
            let Some(target) = covering(&spans, left) else {
                continue;
            };
            if covering(&spans, right) != Some(target) {
                continue;
            }
            let body = runs.0.get(&target)?;
            require(body.links.right == END && !body.value.is_empty())?;
            if right == (left.0, left.1 + 1) {
                cuts.insert(right);
            } else {
                require(
                    run.links.deleted == 1
                        && id.0 == target.0
                        && target.1 < right.1
                        && right.1 < left.1
                        && left.1 + 1 == body.end(),
                )?;
                // A continuous neighbor may already have joined the target
                // in the native reader, changing the position of its end.
                require(!runs.0.values().any(|r| {
                    r.links.id.0 == target.0
                        && r.links.right == END
                        && !r.value.is_empty()
                        && ((r.end() == target.1 && body.links.left == (target.0, target.1 - 1))
                            || (r.links.id.1 == body.end() && r.links.left == left))
                }))?;
                require(exception.replace((id, Some(target))).is_none())?;
            }
        }
        let (id, target) = exception?;
        // Even a hidden position can determine the placement of a
        // paragraph or handwriting attached to the text column.
        require(
            !anchors.styles.contains_key(&id)
                && !anchors
                    .layers
                    .values()
                    .any(|node| node.target(0x7c) == Some(id)),
        )?;
        require(target.is_some() || !cuts.is_empty())?;
        for run in runs.0.values() {
            let l = run.links;
            for (origin, after) in [(l.left, true), (l.right, false)] {
                if origin == END || (target.is_none() && l.id == id && !after) {
                    continue;
                }
                require(origin != id)?;
                let start = covering(&spans, origin)?;
                if target.is_none() {
                    // The browser uses individual UTF-16 positions in the
                    // projected graph. Keep a compact chain only between
                    // consecutive junctions, including one-sided origins.
                    let gap = (origin.0, origin.1 + u64::from(after));
                    if gap.1 > start.1 && gap.1 < spans[&start] {
                        cuts.insert(gap);
                    }
                }
            }
        }
        let key = |id: Key| crate::order::Id(table[&id.0], id.1);
        let item = |r: &Run| changes::sequence_item(r.links, r.len, table);
        let ordinary = runs
            .0
            .values()
            .filter(|r| r.links.id != id)
            .map(item)
            .collect::<Vec<_>>();
        // Both compatibility paths must prove every possible split. An
        // earlier insertion elsewhere can otherwise cut a surrogate pair
        // or expose a leading U+FEFF even when the exception itself cannot.
        require(runs.0.len() + cuts.len() <= MAX_RECORDS)?;
        let split = runs.partition(&cuts, false)?;
        let expected = crate::order::native_text_runs(&ordinary, &[]).ok()?;
        let (rows, order) = if let Some(target) = target {
            let rows = runs.0.values().map(item).collect::<Vec<_>>();
            let order = crate::order::native_tail_erase(&rows, key(id), key(target)).ok()?;
            (rows, order)
        } else {
            let rows = split.0.values().map(item).collect::<Vec<_>>();
            let order = crate::order::native_text_runs(&rows, &[]).ok()?;
            (rows, order)
        };
        require(expected.len() <= MAX_RECORDS && order.len() <= MAX_RECORDS)?;
        let ids = |p: &crate::order::Run, rows: &[crate::order::Item]| {
            let id = rows[p.index].id;
            (p.offset..p.offset + p.len).map(move |j| (id.0, id.1 + j))
        };
        let actual = order.iter().filter(|p| rows[p.index].id != key(id));
        require(
            actual
                .flat_map(|r| ids(r, &rows))
                .eq(expected.iter().flat_map(|r| ids(r, &ordinary))),
        )
    }

    pub(super) fn arrange<'a>(
        &mut self,
        runs: Runs<'a>,
        table: &Table,
        anchors: Option<Anchors<'_>>,
    ) -> Option<Runs<'a>> {
        require(self.bounded())?;
        let items = runs
            .0
            .values()
            .map(|r| changes::sequence_item(r.links, r.len, table))
            .collect::<Vec<_>>();
        let pinned = self.pinned(&runs, table)?;
        let sequence = match crate::order::native_text_runs(&items, &pinned) {
            Err("Cyclic CRDT sequence origins") if pinned.is_empty() => {
                self.intact(&runs, table, anchors?)?;
                return Some(runs);
            }
            other => other.ok()?,
        };
        require(sequence.len() <= MAX_RECORDS)?;
        let mut cuts = BTreeSet::new();
        let mut keys = Vec::with_capacity(sequence.len());
        for piece in sequence {
            let &(slot, first) = runs.0.get_index(piece.index)?.0;
            let start = first.checked_add(piece.offset)?;
            if piece.offset > 0 {
                cuts.insert((slot, start));
                self.split.insert((table[&slot], start));
            }
            keys.push(((slot, start), piece.len));
        }
        let mut runs = if cuts.is_empty() {
            runs
        } else {
            runs.partition(&cuts, false)?
        };
        let mut sorted = IndexMap::with_capacity(keys.len());
        let mut splits = BTreeSet::new();
        for (key, len) in keys {
            let mut run = runs.0.swap_remove(&key)?;
            require(run.len == len)?;
            let boundary = (table[&key.0], run.end());
            if self.split.contains(&boundary) && run.links.right == (key.0, run.end()) {
                run.links.right = END;
                splits.insert(boundary);
            }
            sorted.insert(key, run);
        }
        self.split = splits;
        require(runs.0.is_empty())?;
        // Preserve chronology if replay used a row the tablet skips. An
        // empty literal occupies a wire ID but supplies no character for
        // a peer to address. A display snapshot can move that peer or
        // revive a payload whose original origin is in the future.
        if pinned.is_empty()
            && sorted.values().any(|r| {
                r.format.is_none()
                    && ((r.value.is_empty() && r.links.deleted == 0)
                        || r.links.left.1 >= r.links.id.1
                        || r.links.right.1 >= r.links.id.1)
            })
        {
            sorted.sort_by_cached_key(|&(slot, clock), _| (clock, table[&slot]));
        }
        Some(Runs(sorted))
    }
}
