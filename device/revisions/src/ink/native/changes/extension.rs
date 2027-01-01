//! A verified, complete join already established the parent order, attachments
//! and occupancy of every earlier ID. Later pens can extend one parent without
//! resolving the rest of that page again. This proof lives for one cache entry.
use super::*;

#[cfg(test)]
mod tests;

#[derive(Clone)]
pub(crate) struct Emission {
    pub runs: Vec<PenRun>,
    tail: Option<Tail>,
}

#[derive(Clone)]
struct Tail {
    parent: Key,
    last: Key,
    run: usize,
    prefix: usize,
    offset: usize,
    remaining: usize,
    plain: bool,
    // End of the last complete join. Only pens introduced by this
    // extension, strictly after that clock, can later be retired here.
    fresh: Option<(u64, usize)>,
}

/// Local proof for exactly the two pages being compared. A hole in an
/// earlier pen run is not evidence that its old owner survived this edit.
pub(crate) struct PenEdit<'a> {
    earlier: &'a [PenRun],
    retired: Vec<Portable>,
    last: Portable,
    clock: u64,
}

impl PenEdit<'_> {
    pub(crate) fn kept(&self, id: Portable) -> bool {
        let at = self.earlier.partition_point(|r| r.last < id);
        self.earlier.get(at).is_some_and(|r| r.first <= id) && !self.retired(id)
    }

    pub(crate) fn added(&self, id: Portable) -> bool {
        id.0 == self.last.0 && self.last.1 < id.1 && id.1 <= self.clock
    }

    pub(crate) fn retired(&self, id: Portable) -> bool {
        self.retired.binary_search(&id).is_ok()
    }
}

// Author, sequence and unchanged bytes come from the verified layer.
// An erase never borrows a hidden move, an older tomb or a group.
fn erase_pen(
    frame: crate::codec::Block<'_>,
    slots: &Slots,
    id: Key,
    out: &mut Writer,
) -> Option<Links> {
    let (item, _) = Item::read(frame.header, frame.payload, slots)?;
    require(item.links.id == id && matches!(item.value, Value::Line(_, time, None) if time == id))?;
    let tomb = item.erase(frame.header);
    tomb.write(out);
    Some(tomb.links)
}

impl Tail {
    /// An observed single-pen erase retains its insertion links. Compare
    /// against the actual previous items, never an inferred erase range.
    /// Sending an erase twice or modifying older ink uses ordinary replay.
    fn retire(
        &mut self,
        page: &mut NativeCheckpoint,
        slots: &Slots,
        data: &mut &[u8],
    ) -> Option<()> {
        let mut retired = BTreeMap::new();
        while !data.is_empty() {
            let mut rest = *data;
            let block = read_block(&mut rest)?;
            require(block.header[3] == 5 && block.extension.is_empty())?;
            let mut body = block.payload;
            require(slots.key(&mut body, 0x1f)? == self.parent)?;
            let links = Links::read(&mut body, slots)?;
            if links.deleted == 0 {
                break;
            }
            let (floor, _) = self.fresh?;
            require(
                body.is_empty()
                    && links.deleted == 1
                    && links.id.0 == self.last.0
                    && links.id.1 > floor
                    && links.id.1 <= self.last.1
                    && retired.insert(links.id, (block.header, links)).is_none(),
            )?;
            *data = rest;
        }
        if retired.is_empty() {
            return Some(());
        }
        let (floor, start) = self.fresh?;
        let mut old = page.page().get(start..self.offset)?;
        let mut revised = Writer::default();
        let mut removed = Vec::with_capacity(retired.len());
        for n in floor + 1..=self.last.1 {
            let before = old;
            let frame = read_block(&mut old)?;
            let id = (self.last.0, n);
            if let Some((header, links)) = retired.remove(&id) {
                require(
                    header == frame.header && erase_pen(frame, slots, id, &mut revised)? == links,
                )?;
                removed.push(id);
            } else {
                revised
                    .data
                    .extend_from_slice(&before[..before.len() - old.len()]);
            }
        }
        require(old.is_empty() && retired.is_empty())?;
        // Checkpoints distinguish observed ordinary erasures from the
        // hidden losers of a move. These are local keys, in slot order.
        if matches!(page.rules, CheckpointRules::Original) {
            page.rules = CheckpointRules::Moves(vec![MoveEvidence::default()]);
        }
        let CheckpointRules::Moves(groups) = &mut page.rules else {
            return None;
        };
        let [moves] = groups.as_mut_slice() else {
            return None;
        };
        let plain = moves.plain.get_or_insert_with(Vec::new);
        require(plain.len() + removed.len() <= MAX_RECORDS)?;
        plain.extend(removed);
        plain.sort_unstable();
        let end = start + revised.data.len();
        page.view.bytes.splice(start..self.offset, revised.data);
        self.offset = end;
        Some(())
    }

    // The cursor counts allocated IDs, even if the newest stroke was
    // erased. Keep holes out of both the proof and future browser claims.
    fn update_runs(&self, page: &NativeCheckpoint, runs: &mut Vec<PenRun>) -> Option<()> {
        let mut r = runs[self.run];
        let limit = (page.page().len() / (8 * size_of::<PenRun>())).max(64);
        let end = runs.partition_point(|p| p.first <= (r.first.0, self.last.1));
        let mut remaining = limit.checked_sub(runs.len() - (end - self.run))?;
        let erases = match (&page.rules, self.fresh) {
            (CheckpointRules::Moves(groups), Some((floor, _))) => {
                let all = groups.first()?.plain.as_deref().unwrap_or_default();
                let lo = all.partition_point(|k| *k <= (self.last.0, floor));
                let hi = all.partition_point(|k| *k <= self.last);
                &all[lo..hi]
            }
            _ => &[],
        };
        if erases.is_empty() {
            require(remaining > 0 && end == self.run + 1)?;
            runs[self.run].last.1 = self.last.1;
            return Some(());
        }
        let mut new = Vec::new();
        for &(_, n) in erases {
            if r.first.1 < n {
                remaining = remaining.checked_sub(1)?;
                r.last.1 = n - 1;
                new.push(r);
            }
            r.first.1 = n + 1;
        }
        if r.first.1 <= self.last.1 {
            require(remaining > 0)?;
            r.last.1 = self.last.1;
            new.push(r);
        }
        runs.splice(self.run..end, new);
        if runs.capacity() > limit {
            runs.shrink_to_fit();
        }
        require(runs.capacity() <= limit)
    }

    // A legacy backwards erase can rely on unrelated, terminal pens
    // between its anchors. A new erase makes its left chain nonterminal.
    // Require the entire affected chain to be a physical suffix, outside
    // every earlier bound. A compact erase is never a plain pen ancestor.
    fn isolated(page: &Page, mut id: Key, mut index: usize) -> bool {
        while let Some(item) = page.items.get(&id) {
            if item.links.right != END || !matches!(item.value, Value::Line(_, _, None)) {
                break;
            }
            if !matches!(page.order.get(index), Some(Record::Item(k)) if *k == id) {
                return false;
            }
            id = item.links.left;
            index = index.saturating_sub(1);
        }
        true
    }
    fn capture(
        page: &Page,
        evidence: &Evidence,
        table: &Table,
        raw: &[u8],
        runs: &[PenRun],
    ) -> Option<Self> {
        // A new live descendant can revive an erased membership. Signed
        // move witnesses can also name clocks outside the encoded page.
        let clock = evidence.clock;
        require(
            evidence.detached.is_empty()
                && evidence
                    .winners
                    .iter()
                    .all(|&((_, origin), (_, winner))| origin <= clock && winner <= clock),
        )?;

        // emit groups all items by their direct parent, in native sequence
        // order. A layer can end well before the end of the file.
        let (index, last) =
            page.order
                .iter()
                .enumerate()
                .rev()
                .find_map(|(i, rec)| match *rec {
                    Record::Item(id) if id.1 == clock && id.0 != 0 => Some((i, id)),
                    _ => None,
                })?;
        let pen = page.items.get(&last)?;
        let parent = pen.parent;
        require(
            parent.0 == 0
                && parent != ROOT
                && pen.links.right == END
                && matches!(pen.value, Value::Line(_, time, None) if time == last)
                && !page.order[index + 1..]
                    .iter()
                    .any(|rec| matches!(rec, Record::Item(id) if page.items[id].parent == parent)),
        )?;
        let id = (uuid(*table.get(&last.0)?), clock);
        let run = runs.partition_point(|r| r.last < id);
        require(runs.get(run)?.last == id && runs[run].parent == (SYSTEM, parent.1))?;
        // Re-observing a file must not borrow a hidden move or a text
        // layout from the checkpoint. Only ordinary pens on the unanchored
        // parent can prove their display from this interval alone.
        let plain = page
            .layers
            .get(&parent)
            .is_some_and(|layer| layer.target(0x7c).is_none())
            && (runs[run].first.1..=clock).all(|n| {
                let id = (last.0, n);
                matches!(page.items.get(&id).map(|item|item.value),
                    Some(Value::Line(_, time, None)) if time == id)
            });

        // Read frame lengths only, once. Confirm the actual boundary in
        // the encoding, including any counters, root text and registries.
        let mut body = raw.strip_prefix(HEADER)?;
        require(
            index >= 2
                && read_block(&mut body)?.header[3] == 9
                && read_block(&mut body)?.header[3] == 0,
        )?;
        let prefix = raw.len() - body.len();
        for _ in 2..index {
            read_block(&mut body)?;
        }
        let frame = read_block(&mut body)?;
        let mut data = frame.payload;
        let slots = Slots::new(table, table)?;
        require(
            frame.header == pen.header
                && slots.key(&mut data, 0x1f)? == parent
                && Links::read(&mut data, &slots)? == pen.links,
        )?;
        Some(Self {
            parent,
            last,
            run,
            prefix,
            offset: raw.len() - body.len(),
            remaining: MAX_RECORDS.checked_sub(page.record_count())?,
            plain,
            fresh: Self::isolated(page, last, index).then_some((clock, raw.len() - body.len())),
        })
    }
}

impl Emission {
    pub(super) fn new(
        page: &Page,
        evidence: &Evidence,
        table: &Table,
        raw: &[u8],
        runs: Vec<PenRun>,
        joined: bool,
    ) -> Self {
        let tail = if joined {
            Tail::capture(page, evidence, table, raw, &runs)
        } else {
            None
        };
        Self { tail, runs }
    }

    pub(crate) fn can_extend(&self) -> bool {
        self.tail.is_some()
    }

    /// Observe changes in the same order as a complete file comparison.
    /// Only explicit, exact erasures of this session's pens and a consecutive
    /// append may differ. The dictionary, migration and every other byte,
    /// including the following layers, must match the selected signed page.
    pub(crate) fn capture_pens(
        &self,
        before: &[u8],
        after: &[u8],
    ) -> Option<(NativeChange, PenEdit<'_>)> {
        let tail = self.tail.as_ref()?;
        require(tail.plain && after.len() <= MAX_BYTES)?;
        let prefix = before.get(..tail.prefix)?;
        let table = authors(prefix)?;
        let slots = Slots::new(&table, &table)?;
        let last = (self.runs[tail.run].last.0, tail.last.1);
        let mut retired = Vec::new();
        let mut out = Writer::default();
        let (left, right) = before.split_at_checked(tail.offset)?;
        let rest = if let Some(rest) = after.strip_prefix(left) {
            rest
        } else {
            // Match existing recent frames one for one. Do not treat an
            // absent frame or a new successor as proof of an erasure.
            let (floor, start) = tail.fresh?;
            let mut old = left.get(start..)?;
            let mut next = after.strip_prefix(&left[..start])?;
            for n in floor + 1..=last.1 {
                let frame = read_block(&mut old)?;
                let original = next;
                if frame != read_block(&mut next)? {
                    let off = out.data.len();
                    erase_pen(frame, &slots, (tail.last.0, n), &mut out)?;
                    require(out.data[off..] == original[..original.len() - next.len()])?;
                    retired.push((last.0, n));
                }
            }
            require(old.is_empty())?;
            next
        };
        let data = rest
            .strip_suffix(right)
            .or_else(|| rest.strip_prefix(right))?;
        let mut frames = data;
        let mut clock = last.1;
        while !frames.is_empty() {
            read_block(&mut frames)?;
            clock = clock.checked_add(1)?;
        }
        require(clock < LIMIT && clock - last.1 <= tail.remaining as u64)?;
        let start = out.data.len();
        let mut prior = tail.last;
        append_run(data, &slots, tail.parent, clock, &mut prior, &mut out)?;
        require(
            !out.data.is_empty()
                && &out.data[start..] == data
                && prefix.len() + out.data.len() <= MAX_BYTES,
        )?;
        let edit = NativeChange {
            rules: RULES,
            initial: false,
            records: Records {
                bytes: [prefix, &out.data].concat(),
                evidence: Evidence {
                    clock,
                    ..Default::default()
                },
            },
        };
        let end = self.runs.partition_point(|p| p.first <= last);
        Some((
            edit,
            PenEdit {
                earlier: &self.runs[tail.run..end],
                retired,
                last,
                clock,
            },
        ))
    }

    // The caller supplies the same unprojected checkpoint and exactly one
    // newly selected final row. An unsuccessful attempt consumes only a
    // disposable cache entry. Ordinary replay still decides admissibility.
    pub(crate) fn extend(
        mut self,
        mut page: NativeCheckpoint,
        edits: &[&NativeChange],
    ) -> Option<(NativeCheckpoint, Self)> {
        let tail = self.tail.as_mut()?;
        // Counting repeats as distinct is conservative. Never relax a
        // history limit just because some rows no longer need decoding.
        require(edits.len() <= MAX_RECORDS)?;
        edits
            .iter()
            .try_fold(MAX_INPUT, |n, e| n.checked_sub(e.records.bytes.len()))?;
        let edit = edits.last()?;
        let records = &edit.records;
        let clock = records.evidence.clock;
        require(
            edit.rules == RULES
                && !edit.initial
                && clock >= tail.last.1
                && clock < LIMIT
                && records.evidence
                    == Evidence {
                        clock,
                        ..Default::default()
                    },
        )?;
        let added = usize::try_from(clock - tail.last.1).ok()?;
        tail.remaining = tail.remaining.checked_sub(added)?;
        let prefix = &page.page()[..tail.prefix];
        let mut data = records.bytes.strip_prefix(prefix)?;
        require(!data.is_empty() && data.len() <= MAX_BYTES - page.page().len())?;
        let table = authors(prefix)?;
        let slots = Slots::new(&table, &table)?;
        tail.retire(&mut page, &slots, &mut data)?;
        let mut out = Writer::default();
        append_run(data, &slots, tail.parent, clock, &mut tail.last, &mut out)?;
        require(out.data == data)?;
        // The new clocks follow every old ID, origin and erase range.
        // Each has its predecessor as left origin and no right origin.
        // Native replay therefore inserts them together after this layer's
        // last item and leaves the following parents byte-for-byte intact.
        page.view.bytes.splice(tail.offset..tail.offset, out.data);
        tail.offset += data.len();
        page.view.evidence.clock = clock;
        tail.update_runs(&page, &mut self.runs)?;
        #[cfg(test)]
        crate::ink::EXTENDED_PENS.set(crate::ink::EXTENDED_PENS.get() + added);
        Some((page, self))
    }
}
