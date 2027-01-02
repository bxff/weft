//! A verified, complete join already established the parent order, attachments
//! and occupancy of every earlier ID. Later items can extend one parent without
//! resolving the rest of that page again. This proof lives for one cache entry.
use super::*;

mod append;
mod column;
mod layer;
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
    // The allocation frontier and the physical left origin can differ.
    clock: u64,
    first: Portable,
    prefix: usize,
    // Canonical root text precedes all scene items, even on first insertion.
    column: Option<usize>,
    offset: usize,
    remaining: usize,
    plain: bool,
    // Start of the consecutive pen suffix. Only pens introduced by this
    // extension, strictly after that clock, can later be retired here.
    fresh: Option<(u64, usize)>,
}

/// Local proof for exactly the two pages being compared. A hole in an
/// earlier pen run is not evidence that its old owner survived this edit.
pub(crate) struct PenEdit<'a> {
    earlier: &'a [PenRun],
    parent: Portable,
    retired: Vec<Portable>,
    last: Portable,
    clock: u64,
}

impl PenEdit<'_> {
    fn prior(&self, id: Portable) -> Option<&PenRun> {
        let at = self.earlier.partition_point(|r| r.last < id);
        self.earlier
            .get(at)
            .filter(|r| r.first <= id && !self.retired(id))
    }

    pub(crate) fn kept(&self, id: Portable) -> bool {
        id.0 == self.last.0 && self.prior(id).is_some_and(|r| r.parent == self.parent)
    }

    pub(crate) fn placed(&self, id: Portable) -> bool {
        self.prior(id).is_some()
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
    ) -> Option<usize> {
        let mut retired = BTreeMap::new();
        while data.get(7) == Some(&5) {
            let mut rest = *data;
            let block = read_block(&mut rest)?;
            require(block.extension.is_empty())?;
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
            return Some(0);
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
        let count = removed.len();
        Self::record_erasures(page, removed)?;
        let end = start + revised.data.len();
        page.view.bytes.splice(start..self.offset, revised.data);
        self.offset = end;
        Some(count)
    }

    fn record_erasures(page: &mut NativeCheckpoint, removed: Vec<Key>) -> Option<()> {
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
        Some(())
    }

    // The cursor counts allocated IDs, even if the newest stroke was
    // erased. Keep holes out of both the proof and future browser claims.
    fn update_runs(
        &self,
        page: &NativeCheckpoint,
        runs: &mut Vec<PenRun>,
        gaps: &[(u64, u64)],
    ) -> Option<()> {
        let mut r = PenRun {
            first: self.first,
            last: self.first,
            parent: (SYSTEM, self.parent.1),
        };
        let limit = (page.page().len() / (8 * size_of::<PenRun>())).max(64);
        let start = runs.partition_point(|p| p.first < r.first);
        let end = runs.partition_point(|p| p.first <= (r.first.0, self.last.1));
        let mut remaining = limit.checked_sub(runs.len() - (end - start))?;
        let erases = match (&page.rules, self.fresh) {
            (CheckpointRules::Moves(groups), Some((floor, _))) => {
                let all = groups.first()?.plain.as_deref().unwrap_or_default();
                let lo = all.partition_point(|k| *k <= (self.last.0, floor));
                let hi = all.partition_point(|k| *k <= self.last);
                &all[lo..hi]
            }
            _ => &[],
        };
        if erases.is_empty() && gaps.is_empty() && end == start + 1 {
            require(remaining > 0)?;
            runs[start].last.1 = self.last.1;
            return Some(());
        }
        let mut new = Vec::new();
        // Older retirements precede every new item. Registration stamps
        // and image placements in the suffix cannot certify a pen.
        for (n, last) in erases
            .iter()
            .map(|&(_, n)| (n, n))
            .chain(gaps.iter().copied())
        {
            if r.first.1 < n {
                remaining = remaining.checked_sub(1)?;
                r.last.1 = n - 1;
                new.push(r);
            }
            r.first.1 = last + 1;
        }
        if r.first.1 <= self.last.1 {
            require(remaining > 0)?;
            r.last.1 = self.last.1;
            new.push(r);
        }
        runs.splice(start..end, new);
        Some(())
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
        attached: &HashMap<Key, bool>,
        direct_ranges: bool,
    ) -> Option<Self> {
        // A new live descendant can revive an erased membership. Signed
        // move witnesses can also name clocks outside the encoded page.
        let clock = evidence.clock;
        require(
            !evidence.detached.iter().any(items::Detached::can_reattach)
                && evidence
                    .winners
                    .iter()
                    .all(|&((_, origin), (_, winner))| origin <= clock && winner <= clock),
        )?;

        // File order decides the left origin. Allocation follows the whole
        // page clock, which can belong to text or a mark in the middle.
        // The writer groups items by direct parent; take only the final
        // physical record of each group, never the last *visible* pen.
        let mut previous = None;
        let mut high = false;
        let mut candidate = None;
        let mut bounded_erase = false;
        for (index, record) in page.order.iter().enumerate().rev() {
            let Record::Item(id) = *record else { continue };
            let item = &page.items[&id];
            // Only a singleton erase with both origins can rely on
            // order::pen_bounds. New items and their explicit retirements
            // always have right = END, so cannot introduce such a bound.
            bounded_erase |= item.header[3] == 5
                && item.links.deleted == 1
                && item.links.left != END
                && item.links.right != END;
            let end = previous.replace(item.parent) != Some(item.parent);
            // Even an inferred or superseded singleton retains a physical
            // position. Use that ID only as a left origin, never as proof
            // of a live pen, an observed erase, or the end of a range.
            let origin = match item.value {
                Value::Line(_, stamp, None) => stamp == id && item.links.deleted == 0,
                Value::Image(image) => image.origin().is_none() && item.links.deleted == 0,
                Value::Empty => {
                    end && page.occupying_erase(item) && item.links.right == END && id.1 == clock
                }
                _ => false,
            };
            if !origin || id.0 == 0 {
                continue;
            }
            high |= id.1 == clock;
            if end
                && item.parent.0 == 0
                && item.parent != ROOT
                && item.links.right == END
                && candidate.is_none_or(|(_, old): (usize, Key)| id.1 > old.1)
            {
                candidate = Some((index, id));
            }
        }
        // A hidden witness, dangling reference or compact erase above the
        // last insertion cannot stand in for an observed allocation.
        require(
            high || page
                .text
                .as_ref()
                .is_some_and(|text| text.uses_clock(clock)),
        )?;
        let (index, last) = candidate?;
        let pen = &page.items[&last];
        let parent = pen.parent;
        let author = uuid(*table.get(&last.0)?);
        let layer = (SYSTEM, parent.1);
        let id = (author, clock);
        // An image alone need not be on an attached layer.
        require(attached.get(&parent) == Some(&true))?;
        let first = if last.1 == clock && matches!(pen.value, Value::Line(..)) {
            let run = runs.get(runs.partition_point(|r| r.last < id))?;
            require(run.last == id && run.parent == layer)?;
            run.first
        } else {
            (author, clock.checked_add(1)?)
        };
        // Earlier confirmed projections can span more than one run after
        // an erase. Accept only ordinary strokes of this author and parent.
        let plain = page
            .layers
            .get(&parent)
            .is_some_and(|layer| layer.target(0x7c).is_none())
            && page.items.iter().all(|(&id, item)| {
                id.0 != last.0
                    || item.parent != parent
                    || match item.value {
                        Value::Line(_, stamp, origin) => stamp == id && origin.is_none(),
                        _ => true,
                    }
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
        let mut column = prefix;
        for record in &page.order[2..index] {
            read_block(&mut body)?;
            if matches!(
                record,
                Record::Raw(_) | Record::Info | Record::Layer(_) | Record::Tree(_)
            ) {
                column = raw.len() - body.len();
            }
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
            first,
            clock,
            prefix,
            // Legacy layer crossings can only be certified on a page with
            // neither text nor images. Adding its first root needs full replay.
            column: direct_ranges.then_some(column),
            offset: raw.len() - body.len(),
            remaining: MAX_RECORDS.checked_sub(page.record_count())?,
            plain,
            fresh: (!bounded_erase || Self::isolated(page, last, index))
                .then_some((clock, raw.len() - body.len())),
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
        joined: Option<(&HashMap<Key, bool>, bool)>,
    ) -> Self {
        let tail = joined.and_then(|(attached, direct)| {
            Tail::capture(page, evidence, table, raw, &runs, attached, direct)
        });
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
        let last = (tail.first.0, tail.clock);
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
        append_run(
            data,
            &slots,
            tail.parent,
            tail.clock..clock,
            &mut prior,
            &mut out,
        )?;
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
        Some((
            edit,
            PenEdit {
                earlier: &self.runs,
                parent: (SYSTEM, tail.parent.1),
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
        require(edit.rules == RULES && !edit.initial && clock >= tail.clock && clock < LIMIT)?;
        let evidence = &records.evidence;
        require(
            evidence.generated.is_empty()
                && evidence.implicit.is_empty()
                && evidence.detached.is_empty()
                && evidence.pinned.is_empty()
                && evidence.text == text::TextOrder::default(),
        )?;
        let prefix = &page.page()[..tail.prefix];
        let mut data = records.bytes.strip_prefix(prefix)?;
        require(!data.is_empty() && records.bytes.len() <= MAX_BYTES)?;
        let table = authors(prefix)?;
        if data.get(7) == Some(&7) {
            require(evidence.winners.is_empty())?;
            read_block(&mut data)?;
            require(data.is_empty())?;
            tail.extend_column(&mut page, edits, table)?;
        } else {
            tail.append(&mut page, &mut self.runs, data, table, evidence)?;
        }
        // A shorter registry or text column can shrink the page even
        // while adding ink. Bound the allocation after every edit.
        let limit = (page.page().len() / (8 * size_of::<PenRun>())).max(64);
        require(self.runs.len() <= limit)?;
        if self.runs.capacity() > limit {
            self.runs.shrink_to_fit();
            require(self.runs.capacity() <= limit)?;
        }
        Some((page, self))
    }
}
