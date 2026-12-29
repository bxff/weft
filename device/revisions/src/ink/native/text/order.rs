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

impl Runs<'_> {
    // The reader checks both endpoints against the insertion clock,
    // even if the referenced row is present at the end of the file.
    // Establish the other end of the range from a matching command.
    fn interior_marker(&self, marker: &Run, spans: &Ranges, future: Key) -> Option<()> {
        let Links {
            id, left, right, ..
        } = marker.links;
        let code = marker.format?;
        let opening = matches!(code, 1 | 3);
        let (clock, expected) = if opening {
            (id.1 + 1, code + 1)
        } else {
            (id.1.checked_sub(1)?, code - 1)
        };
        let mate = self.0.get(&(id.0, clock))?;
        let a = mate.links.left;
        let b = mate.links.right;
        let known = if left == future { right } else { left };
        let body = covering(spans, known)?;
        require(mate.format == Some(expected) && !self.0[&body].value.is_empty())?;
        if opening && b == END {
            // The style ends at the last character, so there is no
            // interior cut. Require both ends of the original literal
            // and the independent row appended to it below.
            require(
                left == future
                    && known == body
                    && a == (body.0, spans[&body] - 1)
                    && self.0.contains_key(&future),
            )?;
        } else if !opening && right == future && b == body && self.0[&body].links.left == a {
            // The opener is between adjacent literals, not inside one.
            // Check the two sides meet at the same character boundary.
            let previous = covering(spans, a)?;
            require(
                previous != body
                    && !self.0[&previous].value.is_empty()
                    && a.1 + 1 == spans[&previous]
                    && self.0[&previous].links.right == END
                    && covering(spans, future).is_none(),
            )?;
        } else {
            require(
                b == (a.0, a.1 + 1)
                    && covering(spans, a) == Some(body)
                    && covering(spans, b) == Some(body)
                    && if opening { known <= a } else { known >= b },
            )?;
        }
        if let Some(start) = covering(spans, future) {
            // Only an independent literal or deletion appended after
            // the body. No reciprocal link or command dependencies.
            let row = &self.0[&start];
            require(
                start == future
                    && row.format.is_none()
                    && row.links.left == (body.0, spans[&body] - 1)
                    && row.links.right == END,
            )?;
        }
        Some(())
    }

    // The two known format pairs are 1/2 and 3/4. Require the
    // immediately preceding command to open the same style inside
    // a single literal. An arbitrary dangling edge proves nothing.
    fn pair_inside_literal(&self, close: &Run) -> Option<()> {
        let id = close.links.id;
        let open = self.0.get(&(id.0, id.1.checked_sub(1)?))?;
        let Links { left, right, .. } = open.links;
        require(
            matches!(close.format, Some(2 | 4))
                && open.format? == close.format? - 1
                && left.0 != 0
                && right == (left.0, left.1 + 1)
                && self.0.values().any(|r| {
                    !r.value.is_empty()
                        && r.links.id.0 == left.0
                        && r.links.id.1 <= left.1
                        && right.1 < r.end()
                }),
        )
    }
}

impl TextOrder {
    // A chronologically written column can contain a style operation
    // that was ignored at insertion time. Reordering the commands around
    // their letters can make it look like a stored (already styled) snapshot.
    // Recover only the physical order, never a replacement command.
    pub(in crate::ink::native) fn chronology(&self, bytes: &[u8]) -> Option<Vec<u8>> {
        require(self.snapshots.is_empty() && self.split.is_empty())?;
        let mut rest = bytes.strip_prefix(HEADER)?;
        // Skip ink-only pages without decoding any strokes.
        let (start, end, root) = loop {
            let start = bytes.len() - rest.len();
            let frame = crate::codec::read_frame(&mut rest)?;
            if frame.header[3] == 7 {
                break (start, bytes.len() - rest.len(), frame);
            }
        };
        let table = authors(bytes)?;
        let slots = Slots::new(&table, &table)?;
        let mut remaining = MAX_RECORDS;
        let mut text = Text::read(root.header, root.payload, &slots, &mut remaining)?;
        require(!text.has_extra() && text.runs.0.keys().all(|(slot, _)| table.contains_key(slot)))?;
        require(text.runs.stored(&table))?;
        // No marker is removed. Even a command used as an anchor must
        // retain its exact clock, payload and links.
        require(text.runs.0.values().any(|r| {
            let Links {
                id, left, right, ..
            } = r.links;
            matches!(r.format, Some(1..=4)) && (left.1 >= id.1 || right.1 >= id.1)
        }))?;
        let mut writer = Writer::default();
        text.write(&mut writer);
        require(writer.data == bytes[start..end])?;
        text.runs
            .0
            .sort_unstable_by_key(|&(slot, clock), _| (clock, table[&slot]));
        let mut out = Writer::default();
        out.data.extend_from_slice(&bytes[..start]);
        text.write(&mut out);
        require(out.data.len() == end)?;
        out.data.extend_from_slice(&bytes[end..]);
        Some(out.data)
    }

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

    #[cfg(any(target_arch = "wasm32", all(unix, feature = "relay")))]
    pub(in crate::ink::native) fn has_split(&self) -> bool {
        !self.split.is_empty()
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

    // A chronological reader ignores a marker that depends on the
    // future. Prove that the complete input contains the matching
    // opener inside one literal. Never infer this from a sparse edit
    // or an already ordered snapshot.
    pub(in crate::ink::native) fn ignored_close(
        &self,
        text: &Text,
        table: &Table,
        layers: &IndexMap<Key, Node<'_>>,
    ) -> Option<Key> {
        let runs = &text.runs;
        let (&id, close) = runs.0.iter().find(|(_, r)| {
            let Links {
                id, left, right, ..
            } = r.links;
            matches!(r.format, Some(2 | 4))
                && ((left.1 >= id.1 && right == END) || (right.1 >= id.1 && left == END))
        })?;
        runs.pair_inside_literal(close)?;
        let count = self.intact(
            runs,
            table,
            Anchors {
                layers,
                styles: &text.styles,
            },
        )?;
        // Omission on a later native rewrite proves just one pair.
        require(count == 1)?;
        Some(id)
    }

    // Keep only markers that no author uses as a position.
    // A chronological omission is different from a stored snapshot,
    // a paragraph anchor or an edit still waiting for its predecessor.
    fn unused(
        &self,
        candidates: &mut BTreeSet<Key>,
        runs: &Runs,
        table: &Table,
        anchors: Anchors<'_>,
    ) -> Option<()> {
        for run in runs.0.values() {
            candidates.remove(&run.links.left);
            candidates.remove(&run.links.right);
        }
        for node in anchors.layers.values() {
            if let Some(id) = node.target(0x7c) {
                candidates.remove(&id);
            }
        }
        candidates.retain(|id| !anchors.styles.contains_key(id));
        if !candidates.is_empty() && !self.snapshots.is_empty() {
            let slots = table
                .iter()
                .map(|(&slot, &name)| (name, slot))
                .collect::<BTreeMap<_, _>>();
            for &(owner, start, len) in self.snapshots.iter().flatten() {
                let slot = *slots.get(&owner)?;
                let span = (slot, start)..(slot, start.checked_add(len)?);
                while let Some(&id) = candidates.range(span.clone()).next() {
                    candidates.remove(&id);
                }
            }
        }
        Some(())
    }

    // A native save splits the literal and records its opener as a
    // one-position deletion. A later erase preserves each position.
    fn rewritten_pair(&self, runs: &Runs, spans: &Ranges, table: &Table, id: Key) -> Option<()> {
        let opener = runs.0.get(&(id.0, id.1.checked_sub(1)?))?.links;
        require(
            opener.deleted == 1
                && opener.left.0 != 0
                && opener.right == (opener.left.0, opener.left.1 + 1)
                && self
                    .split
                    .contains(&(*table.get(&opener.right.0)?, opener.right.1)),
        )?;
        let before = &runs.0[&covering(spans, opener.left)?];
        let end = runs.0.get(&opener.right)?;
        let close = runs.0.get(&id)?.links;
        let future = if close.left == END {
            close.right
        } else {
            close.left
        };
        require(
            close.deleted == 0
                && (!before.value.is_empty() || before.links.deleted > 0)
                && (!end.value.is_empty() || end.links.deleted > 0)
                && before.end() == opener.right.1
                && end.links.left == opener.left
                && covering(spans, future).is_none(),
        )
    }

    // Reinserting the rejected command produces an extra deletion on
    // the next native save. Keep it in the checkpoint until a later
    // edit supplies the missing origin or makes the command necessary.
    pub(super) fn reopened(
        &self,
        id: Key,
        runs: &mut Runs,
        table: &Table,
        anchors: Anchors<'_>,
    ) -> Option<Vec<u8>> {
        let spans = runs.0.iter().map(|(&k, r)| (k, r.end())).collect();
        if self.rewritten_pair(runs, &spans, table, id).is_none() {
            return Some(Vec::new());
        }
        let mut pending = BTreeSet::from([id]);
        self.unused(&mut pending, runs, table, anchors)?;
        if pending.is_empty() {
            return Some(Vec::new());
        }
        let removed = runs.0.shift_remove(&id)?;
        let mut w = Writer::default();
        removed.links.write(&mut w);
        w.data.extend(removed.wire);
        Some(w.data)
    }

    // A prior checkpoint can contain the original future-right marker
    // after a native rewrite deleted its opener. Only the signed originals
    // tell us whether the two commands actually matched. Check all
    // candidates together so a large column still takes one pass.
    pub(in crate::ink::native) fn check_cached_text(&self, bytes: &[u8]) -> Option<()> {
        if self.split.is_empty() {
            return Some(());
        }
        let table = authors(bytes)?;
        let page = Page::view(bytes, &Slots::new(&table, &table)?, &table)?;
        let text = page.text.as_ref()?;
        let mut candidates = text
            .runs
            .0
            .values()
            .filter_map(|r| {
                let Links {
                    id, left, right, ..
                } = r.links;
                (matches!(r.format, Some(2 | 4))
                    && left == END
                    && right.0 != 0
                    && right.0 != id.0
                    && right.1 >= id.1)
                    .then_some(id)
            })
            .collect::<BTreeSet<_>>();
        if !candidates.is_empty() {
            self.unused(
                &mut candidates,
                &text.runs,
                &table,
                Anchors {
                    layers: &page.layers,
                    styles: &text.styles,
                },
            )?;
            let spans = text.spans().collect();
            require(candidates.into_iter().all(|id| {
                self.rewritten_pair(&text.runs, &spans, &table, id)
                    .is_none()
            }))?;
        }
        Some(())
    }

    // A legacy format marker can name an equal or later origin. The
    // chronological reader (C94860) ignores that row. The snapshot reader
    // would retain it, potentially changing the styling. Keep all records
    // in their original order only if both readings agree on every other
    // clock, including deletion and formatting.
    fn intact(&self, runs: &Runs, table: &Table, anchors: Anchors<'_>) -> Option<usize> {
        require(self.snapshots.is_empty() && self.split.is_empty() && !runs.stored(table))?;
        let spans: Ranges = runs.0.iter().map(|(&k, r)| (k, r.end())).collect();
        let mut cuts = BTreeSet::new();
        let mut interior = false;
        let mut exceptions = BTreeSet::new();
        let mut erase = None;
        let mut single_only = false;
        for run in runs.0.values() {
            let Links {
                id, left, right, ..
            } = run.links;
            require(
                id.0 != 0
                    && run.encoding == Encoding::Plain
                    && (run.links.deleted != 0
                        || !run.value.is_empty()
                        || matches!(run.format, Some(1..=4))),
            )?;
            if left.1 >= id.1 || right.1 >= id.1 {
                // One noncausal edge per command. An absent older neighbour
                // cannot turn a different, incomplete row into evidence.
                let future = if left.1 >= id.1 { left } else { right };
                require(
                    matches!(run.format, Some(1..=4))
                        && (left.1 < id.1 || right.1 < id.1)
                        && future.0 != 0
                        && future != id,
                )?;
                exceptions.insert(id);
                if left == future && right == END {
                    require(covering(&spans, future).is_none())?;
                    runs.pair_inside_literal(run)?;
                } else if left == future || future.0 == id.0 || covering(&spans, future).is_some() {
                    runs.interior_marker(run, &spans, future)?;
                    interior = true;
                } else {
                    // The older cross-author recovery proves just one
                    // command. Keep the stricter check for compound cases.
                    single_only = true;
                }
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
                require(erase.replace((id, target)).is_none())?;
                exceptions.insert(id);
            }
        }
        let count = exceptions.len();
        require(count != 0 && (count == 1 || (erase.is_none() && !single_only)))?;
        // Even a hidden position can determine the placement of a
        // paragraph or handwriting attached to the text column.
        self.unused(&mut exceptions, runs, table, anchors)?;
        require(exceptions.len() == count)?;
        require(erase.is_some() || interior || !cuts.is_empty())?;
        for run in runs.0.values() {
            let l = run.links;
            for (origin, after) in [(l.left, true), (l.right, false)] {
                if origin == END
                    || (erase.is_none() && exceptions.contains(&l.id) && origin.1 >= l.id.1)
                {
                    continue;
                }
                let start = covering(&spans, origin)?;
                if erase.is_none() {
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
            .filter(|r| !exceptions.contains(&r.links.id))
            .map(item)
            .collect::<Vec<_>>();
        // Both compatibility paths must prove every possible split. An
        // earlier insertion elsewhere can otherwise cut a surrogate pair
        // or expose a leading U+FEFF even when the exception itself cannot.
        require(runs.0.len() + cuts.len() <= MAX_RECORDS)?;
        let split = runs.partition(&cuts, false)?;
        let expected = crate::order::native_text_runs(&ordinary, &[]).ok()?;
        let (rows, order) = if let Some((id, target)) = erase {
            let rows = runs.0.values().map(item).collect::<Vec<_>>();
            let order = crate::order::native_tail_erase(&rows, key(id), key(target)).ok()?;
            (rows, order)
        } else {
            let rows = split.0.values().map(item).collect::<Vec<_>>();
            // A future left origin can close a cycle through the literal.
            // Compare the browser's *display* order against strict replay
            // without the unused commands. Never serialize that order.
            let order = match crate::order::native_text_runs(&rows, &[]) {
                Err("Cyclic CRDT sequence origins") if interior => {
                    crate::order::sequence(&rows, false)
                        .ok()?
                        .into_iter()
                        .map(|index| crate::order::Run {
                            index,
                            offset: 0,
                            len: rows[index].len,
                        })
                        .collect()
                }
                other => other.ok()?,
            };
            (rows, order)
        };
        require(expected.len() <= MAX_RECORDS && order.len() <= MAX_RECORDS)?;
        let ids = |p: &crate::order::Run, rows: &[crate::order::Item]| {
            let id = rows[p.index].id;
            (p.offset..p.offset + p.len).map(move |j| (id.0, id.1 + j))
        };
        let omitted = exceptions.into_iter().map(key).collect::<BTreeSet<_>>();
        let actual = order
            .iter()
            .filter(|p| !omitted.contains(&rows[p.index].id));
        require(
            actual
                .flat_map(|r| ids(r, &rows))
                .eq(expected.iter().flat_map(|r| ids(r, &ordinary))),
        )?;
        Some(count)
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
        Some(Runs(sorted))
    }
}
