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
}

impl Tail {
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

    /// The current page is already decoded. Prove that the proposal is
    /// exactly that page with consecutive pens inserted, either in layer
    /// order or at EOF. No ID, parent, erase, placement or text can change
    /// in the existing bytes. This is the same dictionary, migration and
    /// new frames that observe would emit, with no deletion witnesses.
    pub(crate) fn capture_pens(
        &self,
        before: &[u8],
        after: &[u8],
    ) -> Option<(NativeChange, PenRun, PenRun)> {
        let tail = self.tail.as_ref()?;
        require(tail.plain && after.len() > before.len() && after.len() <= MAX_BYTES)?;
        let (left, right) = before.split_at_checked(tail.offset)?;
        let rest = after.strip_prefix(left)?;
        let data = rest
            .strip_suffix(right)
            .or_else(|| rest.strip_prefix(right))?;
        let mut frames = data;
        let mut clock = tail.last.1;
        while !frames.is_empty() {
            read_block(&mut frames)?;
            clock = clock.checked_add(1)?;
        }
        require(clock < LIMIT && clock - tail.last.1 <= tail.remaining as u64)?;
        let prefix = &before[..tail.prefix];
        let table = authors(prefix)?;
        let mut prior = tail.last;
        let mut out = Writer::default();
        append_run(
            data,
            &Slots::new(&table, &table)?,
            tail.parent,
            clock,
            &mut prior,
            &mut out,
        )?;
        require(out.data == data)?;
        let edit = NativeChange {
            rules: RULES,
            initial: false,
            records: Records {
                bytes: [prefix, data].concat(),
                evidence: Evidence {
                    clock,
                    ..Default::default()
                },
            },
        };
        let old = self.runs[tail.run];
        let added = PenRun {
            first: (old.last.0, old.last.1 + 1),
            last: (old.last.0, clock),
            parent: old.parent,
        };
        Some((edit, old, added))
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
                && clock > tail.last.1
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
        let data = records.bytes.strip_prefix(prefix)?;
        require(data.len() <= MAX_BYTES - page.page().len())?;
        let table = authors(prefix)?;
        let slots = Slots::new(&table, &table)?;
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
        self.runs[tail.run].last.1 = clock;
        #[cfg(test)]
        crate::ink::EXTENDED_PENS.set(crate::ink::EXTENDED_PENS.get() + added);
        Some((page, self))
    }
}
