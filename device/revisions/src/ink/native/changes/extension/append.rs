use super::*;

impl Tail {
    // All new IDs follow every old origin and erase range. Appending to
    // the last item of a parent leaves every following parent intact.
    pub(super) fn append(
        &mut self,
        page: &mut NativeCheckpoint,
        runs: &mut Vec<PenRun>,
        mut data: &[u8],
        mut table: Table,
        change: &Evidence,
    ) -> Option<()> {
        let clock = change.clock;
        require(clock - self.clock <= self.remaining as u64)?;
        let slots = Slots::new(&table, &table)?;
        if !change.winners.is_empty() || !self.in_suffix(data, &slots)? {
            return self.revise(page, runs, data, &table, change, &slots);
        }
        let retired = self.retire(page, &slots, &mut data)?;
        let mut budget = MAX_RECORDS.checked_sub(2 + retired)?; // dictionary and migration
        let mut out = Writer::default();
        let mut assets = Page::default();
        let mut first_image = None;
        let mut last_image_end = 0;
        let mut gaps = Vec::new();
        let mut previous = self.clock;
        let mut added = 0;
        while !data.is_empty() {
            let before = data;
            let block = read_block(&mut data)?;
            budget = budget.checked_sub(1)?;
            if block.header[3] == 14 {
                require(block.extension.is_empty() && self.column.is_some())?;
                let registry = Registry::read(block.header, block.payload, &slots, &mut budget)?;
                require(!registry.has_extra())?;
                assets.images.push(registry);
                continue;
            }
            let item = append_item(block, &slots, self.parent, self.last)?;
            let id = item.links.id;
            require(previous < id.1 && id.1 <= clock)?;
            let start = out.data.len();
            item.write(&mut out);
            require(out.data[start..] == before[..before.len() - data.len()])?;
            if matches!(item.value, Value::Image(_)) {
                // A non-pen successor ends the terminal pen exception
                // for legacy backwards erases, just like a retirement.
                self.fresh?;
                assets.items.insert(id, item);
                first_image.get_or_insert(start);
                last_image_end = out.data.len();
                gaps.push((previous + 1, id.1));
            } else {
                require(id.1 == previous + 1)?;
            }
            self.last = id;
            previous = id.1;
            added += 1;
        }
        require(previous.max(slots.1.get()) == clock)?;
        self.remaining = self.remaining.checked_sub(added)?;
        let trailing = out.data.len() - last_image_end;
        if !assets.images.is_empty() || first_image.is_some() {
            table.insert(0, SYSTEM);
            self.register(page, assets, &table, &slots, first_image, &mut out)?;
        }
        require(page.page().len() + out.data.len() <= MAX_BYTES)?;
        let at = self.offset;
        self.offset += out.data.len();
        page.view.bytes.splice(at..at, out.data);
        self.clock = clock;
        page.view.evidence.clock = clock;
        if added + retired > 0 {
            self.update_runs(page, runs, &gaps)?;
        }
        // Never scan through a registry or an image when observing a
        // later pen erase. Only the final consecutive pen run survives.
        if clock > previous {
            self.first.1 = clock + 1;
            self.fresh = self.fresh.map(|_| (clock, self.offset));
        } else if let Some(&(_, last)) = gaps.last() {
            self.first.1 = last + 1;
            self.fresh = Some((last, self.offset - trailing));
        }
        #[cfg(test)]
        crate::ink::EXTENDED_PENS.set(crate::ink::EXTENDED_PENS.get() + added - gaps.len());
        Some(())
    }

    // A joined dictionary contains every prior UUID and the winning
    // registers. Reuse those winners, preserving physical ties within
    // this observation and rejecting unresolved ties between observations.
    fn register(
        &mut self,
        page: &mut NativeCheckpoint,
        assets: Page<'_>,
        table: &Table,
        slots: &Slots,
        first_image: Option<usize>,
        out: &mut Writer,
    ) -> Option<()> {
        let (start, end, registry) = self.join_registry(page.page(), assets, table, slots)?;
        let size = registry.len();
        require(page.page().len() - (end - start) + size + out.data.len() <= MAX_BYTES)?;
        if let Some(at) = first_image.filter(|_| self.offset <= start) {
            page.view.bytes.drain(start..end);
            out.data.splice(at..at, registry);
        } else {
            if start < self.offset {
                let shift = |at: usize| at.checked_sub(end).map(|n| n + start + size);
                self.offset = shift(self.offset)?;
                if let Some((_, ref mut at)) = self.fresh {
                    *at = shift(*at)?;
                }
            }
            page.view.bytes.splice(start..end, registry);
        }
        Some(())
    }

    fn join_registry<'a>(
        &mut self,
        raw: &'a [u8],
        mut assets: Page<'a>,
        table: &Table,
        slots: &Slots,
    ) -> Option<(usize, usize, Vec<u8>)> {
        if assets.images.len() > 1 {
            assets.images = Registry::file(assets.images, table)?;
        }
        // Context::emit places the dictionary before the first type 15
        // (even a tombstone), or at the end. Walk only frame lengths.
        let mut body = &raw[self.prefix..];
        while !body.is_empty() && !matches!(body.get(7), Some(14 | 15)) {
            read_block(&mut body)?;
        }
        let start = raw.len() - body.len();
        if body.get(7) == Some(&14) {
            let frame = read_block(&mut body)?;
            let mut remaining = MAX_RECORDS;
            let prior = Registry::read(frame.header, frame.payload, slots, &mut remaining)?;
            self.remaining += 1 + prior.records();
            assets.images.push(prior);
        }
        let end = raw.len() - body.len();
        assets.images = Registry::join(assets.images, table)?;
        // This union cannot remove an old binding. Check all new links,
        // and check name collisions across the entire merged dictionary.
        assets.verify_placements()?;
        let mut registry = Writer::default();
        for entry in &assets.images {
            self.remaining = self.remaining.checked_sub(1 + entry.records())?;
            entry.write(&mut registry);
        }
        Some((start, end, registry.data))
    }
}
