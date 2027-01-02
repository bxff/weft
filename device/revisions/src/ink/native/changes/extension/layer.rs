//! Reapply sequence links only in the parents touched by a pen edit. Keep
//! unchanged frames (including samples) in their exact native representation.
use super::*;

struct Row<'a> {
    links: Links,
    change: Option<&'a [u8]>,
    pen: bool,
    old: Option<std::ops::Range<usize>>,
}

#[derive(Default)]
struct Layer<'a> {
    rows: Vec<Row<'a>>,
    span: Option<std::ops::Range<usize>>,
}

fn portable(key: Key, table: &Table) -> Portable {
    (uuid(resolved(key, table).0), key.1)
}

impl Tail {
    // A consecutive append or a retirement wholly in the known suffix
    // cannot change the relative order of any other row.
    pub(super) fn in_suffix(&self, mut data: &[u8], slots: &Slots) -> Option<bool> {
        while data.get(7) == Some(&5) {
            let mut body = read_block(&mut data)?.payload;
            let parent = slots.key(&mut body, 0x1f)?;
            let links = Links::read(&mut body, slots)?;
            if parent != self.parent {
                return Some(false);
            }
            if links.deleted == 0 {
                return Some(links.left == self.last && links.right == END);
            }
            if links.id.0 != self.last.0 || self.fresh.is_none_or(|(n, _)| links.id.1 <= n) {
                return Some(false);
            }
        }
        Some(true)
    }

    pub(super) fn revise(
        &mut self,
        page: &mut NativeCheckpoint,
        runs: &mut Vec<PenRun>,
        mut data: &[u8],
        table: &Table,
        change: &Evidence,
        slots: &Slots,
    ) -> Option<()> {
        let start = self.column?;
        let mut size = page.page().len().checked_add(data.len())?;
        let mut layers = BTreeMap::<Key, Layer>::new();
        let mut removed = BTreeMap::new();
        let mut canonical = Writer::default();
        let mut high = self.clock;
        let mut budget = MAX_RECORDS - 2;
        while !data.is_empty() {
            budget = budget.checked_sub(1)?;
            let before = data;
            let frame = read_block(&mut data)?;
            require(frame.header[3] == 5 && frame.extension.is_empty())?;
            let (item, None) = Item::read(frame.header, frame.payload, slots)? else {
                return None;
            };
            let id = item.links.id;
            let bytes = &before[..before.len() - data.len()];
            canonical.data.clear();
            item.write(&mut canonical);
            require(canonical.data == bytes && id.0 != 0)?;
            let layer = layers.entry(item.parent).or_default();
            match item.value {
                Value::Line(_, stamp, None) => {
                    // All allocated ranges, move witnesses and unresolved
                    // references of the prior view end at or below its clock.
                    require(stamp == id && id.1 == high + 1 && id.0 == self.last.0)?;
                    high = id.1;
                    layer.rows.push(Row {
                        links: item.links,
                        change: Some(bytes),
                        pen: true,
                        old: None,
                    });
                }
                Value::Empty => {
                    require(
                        item.links.deleted == 1
                            && id.1 <= self.clock
                            && removed.insert(id, (item, bytes)).is_none(),
                    )?;
                }
                _ => return None,
            }
        }
        require(high == change.clock && slots.1.get() <= high)?;
        self.remaining = self.remaining.checked_sub((high - self.clock) as usize)?;

        // Only an already attached parent may gain new children. A removed
        // group or an orphan must be reconciled with its original history.
        let parents = layers
            .keys()
            .map(|&k| portable(k, table))
            .collect::<HashSet<_>>();
        let mut unseen = parents.clone();
        runs.retain(|r| {
            unseen.remove(&r.parent);
            !parents.contains(&r.parent)
        });
        require(unseen.is_empty())?;
        let raw = page.page();
        let mut body = &raw[start..];
        if body.get(7) == Some(&7) {
            let frame = read_block(&mut body)?;
            if !removed.is_empty() {
                // Only live pen values can occupy the interior of a text
                // literal. A replacement tombstone has no such exception.
                let mut limit = MAX_RECORDS;
                let spans = Text::read(frame.header, frame.payload, slots, &mut limit)?
                    .spans()
                    .collect();
                require(removed.keys().all(|&id| covering(&spans, id).is_none()))?;
            }
        }
        let mut witnesses = Vec::new();
        let mut ordinary = Vec::new();
        let erasing = !removed.is_empty();
        let mut registry = None;
        while !body.is_empty() {
            let at = raw.len() - body.len();
            let frame = read_block(&mut body)?;
            if frame.header[3] == 14 {
                registry.get_or_insert(at);
                continue;
            }
            let first = registry.take().unwrap_or(at);
            let mut payload = frame.payload;
            let parent = slots.key(&mut payload, 0x1f)?;
            let Some(layer) = layers.get_mut(&parent) else {
                continue;
            };
            let links = Links::read(&mut payload, slots)?;
            let end = raw.len() - body.len();
            let span = layer.span.get_or_insert(first..first);
            require(span.end == first)?;
            span.end = end;
            let mut row = Row {
                links,
                change: None,
                old: Some(first..end),
                pen: frame.header[3] == 5 && links.deleted == 0 && links.id.0 != 0,
            };
            if let Some((tomb, bytes)) = removed.remove(&links.id) {
                require(row.pen && tomb.header == frame.header)?;
                let (pen, _) = Item::read(frame.header, frame.payload, slots)?;
                require(pen.erase(frame.header) == tomb)?;
                if let Some(origin) = items::origin(&pen) {
                    let pair = (resolved(origin, table), resolved(links.id, table));
                    require(page.view.evidence.winners.binary_search(&pair).is_ok())?;
                    witnesses.push(pair);
                } else {
                    ordinary.push(links.id);
                }
                row.links = tomb.links;
                row.change = Some(bytes);
                size = size.checked_sub(end - first)?;
                row.pen = false;
            }
            layer.rows.push(row);
        }
        witnesses.sort_unstable();
        require(removed.is_empty() && witnesses == change.winners)?;
        require(size <= MAX_BYTES)?;
        let limit = (size / (8 * size_of::<PenRun>())).max(64);
        let mut patches = Vec::new();
        let mut offset = self.offset;
        for (parent, mut layer) in layers {
            let span = layer.span?;
            let mut cursor = span.start;
            // Identical input ordering to the complete join, including
            // tombstones. Legacy backwards bounds require full evidence.
            layer.rows.sort_unstable_by_key(|r| r.links.id);
            // Even a link ignored by this sequence can change the validity
            // of a backwards erase in a different layer. No unexamined
            // parent may gain a new reference here.
            for row in layer.rows.iter().filter(|r| r.old.is_none()) {
                for origin in [row.links.left, row.links.right] {
                    if origin != END {
                        let at = layer
                            .rows
                            .binary_search_by_key(&origin, |r| r.links.id)
                            .ok()?;
                        require(origin.1 < row.links.id.1 && layer.rows[at].links.deleted <= 1)?;
                    }
                }
            }
            let keys = layer
                .rows
                .iter()
                .map(|r| sequence_item(r.links, u64::from(r.links.deleted.max(1)), table))
                .collect::<Vec<_>>();
            let ordered = crate::order::sequence(&keys, true).ok()?;
            require(self.parent != parent || span.end == self.offset)?;
            for index in ordered {
                let row = &layer.rows[index];
                let at = cursor;
                if let Some(old) = &row.old {
                    // An insertion may separate old rows but cannot reorder them.
                    require(old.start == cursor)?;
                    cursor = old.end;
                } else if self.parent == parent && cursor == span.end {
                    // Mixed erases and appends must still append from the
                    // physical end, even when another pen has a higher ID.
                    require(row.links.left == self.last && row.links.right == END)?;
                    self.last = row.links.id;
                }
                if let Some(bytes) = row.change {
                    patches.push((at..cursor, bytes));
                    if span.end <= self.offset {
                        offset = offset.checked_sub(cursor - at)?.checked_add(bytes.len())?;
                    }
                }
                if row.pen {
                    materialize::record_pen(
                        runs,
                        portable(row.links.id, table),
                        portable(parent, table),
                        limit,
                    )?;
                }
            }
            require(cursor == span.end)?;
        }
        runs.sort_unstable_by_key(|r| r.first);
        require(!runs.is_empty() && runs.windows(2).all(|p| p[0].last < p[1].first))?;
        // Leave the rest of the page in place. Multiple replacements
        // copy only the gaps between them, once, in physical order.
        let first = patches.first()?.0.start;
        let end = patches.last()?.0.end;
        let len = size.checked_sub(raw.len() - (end - first))?;
        let mut out = Vec::with_capacity(len);
        let mut at = first;
        for (range, bytes) in patches {
            out.extend_from_slice(raw.get(at..range.start)?);
            out.extend_from_slice(bytes);
            at = range.end;
        }
        require(out.len() == len)?;
        page.view.bytes.splice(first..end, out);
        if erasing {
            Self::record_erasures(page, ordinary)?;
        }
        page.view.evidence.clock = high;
        self.clock = high;
        self.first.1 = high + 1;
        if self.last.1 == high {
            let id = portable(self.last, table);
            if let Some(r) = runs.get(runs.partition_point(|r| r.last < id)) {
                if r.last == id && r.parent == portable(self.parent, table) {
                    self.first = r.first;
                }
            }
        }
        self.offset = offset;
        self.fresh = self.fresh.map(|_| (high, offset));
        Some(())
    }
}
