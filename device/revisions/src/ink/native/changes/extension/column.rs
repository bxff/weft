//! Replay the signed text sources, never treating the displayed root as a
//! new snapshot. The other frames already have a complete direct join.
use super::*;

impl Tail {
    pub(super) fn extend_column(
        &mut self,
        page: &mut NativeCheckpoint,
        edits: &[&NativeChange],
        mut table: Table,
    ) -> Option<()> {
        let start = self.column?;
        let clock = edits.last()?.records.evidence.clock;
        table.insert(0, SYSTEM);
        let by_uuid = table.iter().map(|(&slot, &name)| (name, slot)).collect();
        let mut order = text::TextOrder::default();
        let mut roots = Vec::new();
        let mut seen = HashSet::new();
        let mut budget = MAX_RECORDS - 3; // dictionary, migration, root
        for edit in edits.iter().filter(|e| !e.is_empty()) {
            let records = &edit.records;
            let mut body = records.bytes.strip_prefix(HEADER)?;
            let mut dictionary = None;
            let mut root = None;
            while !body.is_empty() {
                let frame = read_block(&mut body)?;
                match frame.header[3] {
                    9 => dictionary = Some(&records.bytes[..records.bytes.len() - body.len()]),
                    7 => require(frame.extension.is_empty() && root.replace(frame).is_none())?,
                    _ => {}
                }
            }
            let Some(frame) = root else { continue };
            // Repeated observations use the regular deduplication rules.
            require(seen.insert((frame.header, frame.payload)))?;
            let slots = Slots::aligned(&authors(dictionary?)?, &by_uuid)?;
            let mut t = Text::read(frame.header, frame.payload, &slots, &mut budget)?;
            t.canonicalize_width();
            // Future formatting commands can need the original layer anchors
            // and projection omissions. Leave those histories to compose.
            require(slots.1.get() <= clock && !t.has_extra() && t.future_marks().next().is_none())?;
            order.include(&mut t, &records.evidence.text, &table)?;
            roots.push(t);
        }
        // The final source is sparse, so this is never an intact observation.
        let next = Text::join(roots, &table, &mut order, None, &mut Default::default())??;
        require(clock == self.clock || next.uses_clock(clock))?;
        let mut body = page.page().get(start..self.offset)?;
        let old = if body.get(7) == Some(&7) {
            let frame = read_block(&mut body)?;
            let slots = Slots::aligned(&table, &by_uuid)?;
            let mut remaining = MAX_RECORDS;
            Some(Text::read(
                frame.header,
                frame.payload,
                &slots,
                &mut remaining,
            )?)
        } else {
            None
        };
        // A live pen or complete layer may already occupy the interior of
        // a literal. A split or deletion can invalidate that exception.
        // Keep every old boundary and only admit new IDs above the scene.
        let mut spans: Ranges = next.spans().collect();
        disjoint(&spans)?;
        if let Some(prior) = &old {
            for (id, end) in prior.spans() {
                require(spans.remove(&id) == Some(end))?;
                require(end == id.1 + 1 || prior.live_string(id) == next.live_string(id))?;
            }
        }
        require(
            spans
                .iter()
                .all(|(id, &end)| id.1 > self.clock && end <= clock + 1),
        )?;
        let end = self.offset - body.len();
        let mut out = Writer::default();
        next.write(&mut out);
        require(page.page().len() - (end - start) + out.data.len() <= MAX_BYTES)?;
        self.remaining = (self.remaining + old.as_ref().map_or(0, |t| 1 + t.records()))
            .checked_sub(1 + next.records())?;
        let shift = |at: usize| at - (end - start) + out.data.len();
        self.offset = shift(self.offset);
        if clock > self.clock {
            // The physical left origin is unchanged. Text now separates
            // the next pen run from all previously allocated strokes.
            self.first.1 = clock + 1;
            self.fresh = self.fresh.map(|_| (clock, self.offset));
        } else {
            self.fresh = self.fresh.map(|(floor, at)| (floor, shift(at)));
        }
        self.clock = clock;
        page.view.evidence.clock = clock;
        page.view.evidence.text = order;
        page.view.bytes.splice(start..end, out.data);
        Some(())
    }
}
