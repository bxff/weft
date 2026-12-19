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

    pub(super) fn arrange<'a>(&mut self, runs: Runs<'a>, table: &Table) -> Option<Runs<'a>> {
        require(self.bounded())?;
        let items = runs
            .0
            .values()
            .map(|r| changes::sequence_item(r.links, r.len, table))
            .collect::<Vec<_>>();
        let pinned = self.pinned(&runs, table)?;
        let sequence = crate::order::native_text_runs(&items, &pinned).ok()?;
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
        Some(Runs(sorted))
    }
}
