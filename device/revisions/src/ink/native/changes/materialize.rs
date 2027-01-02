use super::*;
use crate::order;

type NodeConflicts = Conflicts<(Option<Key>, u8)>;

fn merge_node<'a>(
    target: &mut Node<'a>,
    incoming: &Node<'a>,
    table: &Table,
    node: Option<Key>,
    conflicts: &mut NodeConflicts,
) -> Option<()> {
    require(target.header[3] == incoming.header[3] && target.extra == incoming.extra)?;
    target.header = target.header.max(incoming.header);
    for (&code, &value) in &incoming.fields {
        if let Some(old) = target.fields.get_mut(&code) {
            conflicts.update((node, code), old, value, table);
        } else {
            target.fields.insert(code, value);
        }
    }
    Some(())
}

impl<'a> Page<'a> {
    // Optional records are byte-preserved in runs immediately after
    // their known predecessor. A moved run can refer to a different
    // object even if every byte in the run is unchanged.
    fn anchored(&self) -> impl Iterator<Item = (After<'a>, Record<'a>)> + '_ {
        let mut anchor = After::Header;
        self.order.iter().copied().map(move |record| {
            let before = anchor;
            if !matches!(record, Record::Unknown(_)) {
                anchor = After::anchor(record);
            }
            (before, record)
        })
    }

    // Merging repeated rows erases the distinction between them. An
    // optional frame attached to one particular row must stay pending.
    pub(in crate::ink::native) fn check_anchors(&self) -> Option<()> {
        let mut attached = BTreeMap::new();
        for (anchor, record) in self.anchored() {
            if matches!(record, Record::Unknown(_)) {
                match anchor {
                    After::Prefix(9)
                    | After::Record(Record::Info | Record::Text | Record::Layer(_)) => {
                        attached.insert(anchor, false);
                    }
                    After::Record(Record::Images(_)) => require(self.images.len() == 1)?,
                    _ => (),
                }
            }
        }
        if !attached.is_empty() {
            for &record in &self.order {
                if let Some(seen) = attached.get_mut(&After::anchor(record)) {
                    require(!*seen)?;
                    *seen = true;
                }
            }
        }
        Some(())
    }

    pub(super) fn same_unknown(&self, old: &Self) -> bool {
        let unknown = |(_, r): &(_, _)| matches!(r, Record::Unknown(_));
        self.anchored()
            .filter(unknown)
            .eq(old.anchored().filter(unknown))
    }

    fn integrate_structure(
        &mut self,
        page: &Self,
        table: &Table,
        conflicts: &mut NodeConflicts,
    ) -> Option<()> {
        for (&id, tree) in &page.trees {
            let t = self.trees.entry(id).or_insert(*tree);
            require(t.node == tree.node && t.parent == tree.parent && t.update == tree.update)?;
            t.header = t.header.max(tree.header);
        }
        for (&id, node) in &page.layers {
            if let Some(current) = self.layers.get_mut(&id) {
                merge_node(current, node, table, Some(id), conflicts)?;
            } else {
                self.layers.insert(id, node.clone());
            }
        }
        if let Some(info) = &page.info {
            if let Some(current) = &mut self.info {
                merge_node(current, info, table, None, conflicts)?;
            } else {
                self.info = Some(info.clone());
            }
        }
        Some(())
    }

    pub(in crate::ink::native) fn display_order(&self, table: &Table) -> Option<Vec<Key>> {
        self.ordered_items(table, &Evidence::default())
    }

    // The per-parent list does not see raw SceneTextItem envelopes,
    // cross-parent links or placement origins. Keep their targets out of
    // the terminal append exception, including moves known only by receipt.
    fn referenced_pens(&self, table: &Table, evidence: &Evidence) -> HashSet<Id> {
        let mut targets = HashSet::new();
        for &(source, winner) in &evidence.winners {
            targets.extend([source, winner]);
        }
        for row in self.items.values() {
            for key in [row.links.left, row.links.right] {
                if key != END
                    && (row.header[3] == 6
                        || self
                            .items
                            .get(&key)
                            .is_some_and(|other| other.parent != row.parent))
                {
                    targets.insert(resolved(key, table));
                }
            }
            if let Some(key) = items::origin(row) {
                targets.insert(resolved(key, table));
            }
        }
        targets
    }

    fn ordered_items(&self, table: &Table, evidence: &Evidence) -> Option<Vec<Key>> {
        let mut groups = BTreeMap::<Key, Vec<&Item>>::new();
        let mut opaque = 0;
        for item in self.items.values() {
            // SceneTextItem is emitted through its preserved raw frame.
            if item.header[3] == 6 {
                opaque += 1;
                continue;
            }
            groups.entry(item.parent).or_default().push(item);
        }
        let referenced = std::cell::OnceCell::new();
        let mut out = Vec::with_capacity(self.items.len());
        for (parent, group) in groups {
            require(self.declared_parent(parent))?;
            let sequence_items = group
                .iter()
                .map(|item| sequence_item(item.links, u64::from(item.links.deleted.max(1)), table))
                .collect::<Vec<_>>();
            let ordered = order::native_scene_order(&sequence_items, |i| {
                let row = group[i];
                if !self.pen_slot(row)
                    || self.extensions.contains_key(&Record::Item(row.links.id))
                    || evidence
                        .generated
                        .binary_search(&resolved(row.links.id, table))
                        .is_ok()
                {
                    return order::SceneRow::Other;
                }
                match row.value {
                    Value::Empty if row.links.deleted > 0 => order::SceneRow::ErasedPen,
                    Value::Line(_, _, None)
                        if row.links.deleted == 0
                            && !self.unbound.contains_key(&row.links.id)
                            && !referenced
                                .get_or_init(|| self.referenced_pens(table, evidence))
                                .contains(&resolved(row.links.id, table)) =>
                    {
                        order::SceneRow::PlainPen
                    }
                    _ => order::SceneRow::Other,
                }
            })
            .ok()?;
            for i in ordered {
                out.push(group[i].links.id);
            }
        }
        require(out.len() + opaque == self.items.len())?;
        Some(out)
    }
}

pub(in crate::ink::native) fn sequence_item(links: Links, len: u64, table: &Table) -> order::Item {
    let map = |(slot, clock): Key| order::Id(if slot == 0 { SYSTEM } else { table[&slot] }, clock);
    order::Item {
        id: map(links.id),
        left: (links.left != END).then(|| map(links.left)),
        right: (links.right != END).then(|| map(links.right)),
        len,
    }
}

#[derive(Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
enum After<'a> {
    Header,
    Prefix(u8),
    Record(Record<'a>),
}

impl<'a> After<'a> {
    fn anchor(record: Record<'a>) -> Self {
        match record {
            Record::Raw(raw) => Self::Prefix(raw[7]),
            _ => Self::Record(record),
        }
    }
}

#[derive(Default)]
struct Context<'a> {
    authors: Option<(Header, &'a [u8])>,
    migration: Option<(Header, &'a [u8], Key, &'a [u8])>,
    counters: Option<&'a [u8]>,
    unknown: Vec<(After<'a>, &'a [u8])>,
}

impl<'a> Context<'a> {
    fn include(&mut self, page: &Page<'a>, use_migration: bool) -> Option<()> {
        let mut unknown = Vec::new();
        for (anchor, record) in page.anchored() {
            if let Record::Unknown(raw) = record {
                unknown.push((anchor, raw));
                continue;
            }
            if let Record::Raw(raw) = record {
                let frame = read_block(&mut &*raw)?;
                let ext = frame.extension;
                match frame.header[3] {
                    9 => {
                        if let Some((old, extra)) = self.authors {
                            require(extra == ext)?;
                            self.authors = Some((old.max(frame.header), ext));
                        } else {
                            self.authors = Some((frame.header, ext));
                        }
                    }
                    0 if use_migration => {
                        let Opaque::Migration(header, key, tail) = page.migration()? else {
                            return None;
                        };
                        let incoming = (*header, ext, *key, *tail);
                        if let Some(old) = self.migration {
                            require(old.1 == ext && old.2 == *key)?;
                            if old.3 != *tail {
                                require(
                                    matches!(old.3, [0x21, _] | [0x21, _, 0x31, 0])
                                        && matches!(*tail, [0x21, _] | [0x21, _, 0x31, 0]),
                                )?;
                            }
                        }
                        self.migration =
                            Some(self.migration.map_or(incoming, |old| old.max(incoming)));
                    }
                    0 => (),
                    10 => {
                        if let Some(old) = self.counters {
                            let prior = read_block(&mut &*old)?;
                            let tail = |b: &'a [u8]| {
                                b.get(if b.get(20) == Some(&0x54) { 25 } else { 20 }..)
                            };
                            require(
                                prior.extension == ext
                                    && tail(prior.payload) == tail(frame.payload),
                            )?;
                        }
                        // Load and merge counts are local statistics. Keep a
                        // single deterministic intact record, including tails.
                        self.counters = Some(self.counters.map_or(raw, |old| old.max(raw)));
                    }
                    _ => {
                        unknown.push((anchor, raw));
                        continue;
                    }
                }
            }
        }
        if !unknown.is_empty() {
            if self.unknown.is_empty() {
                self.unknown = unknown;
            } else {
                require(self.unknown == unknown)?;
            }
        }
        Some(())
    }

    fn prefix(&self, table: &Table) -> (Vec<u8>, Vec<u8>) {
        let (header, ext) = self.authors.unwrap_or(([0, 1, 1, 9], &[]));
        let mut authors = Writer::default();
        authors.frame(&[&header[..], ext].concat(), |w| {
            w.var((table.len() - 1) as u64);
            for (&slot, &name) in table.range(1..) {
                w.sub(12, |w| {
                    w.data.push(16);
                    w.data.extend(name);
                    w.data.extend(slot.to_le_bytes());
                });
            }
        });
        let mut migration = Writer::default();
        if let Some((header, ext, key, tail)) = self.migration {
            migration.frame(&[&header[..], ext].concat(), |w| {
                w.key(0x1f, key);
                w.data.extend(tail);
            });
        }
        (authors.data, migration.data)
    }

    fn emit(
        self,
        mut page: Page<'a>,
        table: &Table,
        usage: RangeUse,
        evidence: &Evidence,
        runs: Option<(&mut Option<Emission>, bool)>,
    ) -> Option<Vec<u8>> {
        let (authors, migration) = self.prefix(table);
        let mut order = vec![Record::Raw(&authors)];
        if !migration.is_empty() {
            order.push(Record::Raw(&migration));
        }
        if let Some(raw) = self.counters {
            order.push(Record::Raw(raw));
        }
        if page.info.is_some() {
            order.push(Record::Info)
        }
        page.trees.sort_unstable_keys();
        page.layers.sort_unstable_keys();
        order.extend(page.trees.keys().copied().map(Record::Tree));
        order.extend(page.layers.keys().copied().map(Record::Layer));
        if page.text.is_some() {
            order.push(Record::Text)
        }
        let items = page.ordered_items(table, evidence)?;
        let image = items
            .iter()
            .position(|id| page.items[id].header[3] == 15)
            .unwrap_or(items.len());
        order.extend(items[..image].iter().copied().map(Record::Item));
        order.extend((0..page.images.len()).map(Record::Images));
        order.extend(items[image..].iter().copied().map(Record::Item));
        // Unknown records may depend on one another and on their
        // preceding record. If sorting the known scene would invert
        // them, leave that observation pending with its exact bytes.
        let expected = self.unknown.iter().map(|(_, raw)| *raw).collect::<Vec<_>>();
        let mut pending = BTreeMap::<_, Vec<_>>::new();
        for (anchor, raw) in self.unknown {
            // A body frame would turn the generated dictionary into a
            // late registration or hide an incoming migration record.
            if anchor == After::Header || (anchor == After::Prefix(9) && !migration.is_empty()) {
                require(prelude_frame(raw[7], raw[5]))?;
            }
            pending
                .entry(anchor)
                .or_default()
                .push(Record::Unknown(raw));
        }
        let mut output = pending.remove(&After::Header).unwrap_or_default();
        for record in order {
            output.push(record);
            if let Some(extra) = pending.remove(&After::anchor(record)) {
                output.extend(extra);
            }
        }
        require(
            pending.is_empty()
                && output
                    .iter()
                    .filter_map(|r| match r {
                        Record::Unknown(raw) => Some(*raw),
                        _ => None,
                    })
                    .eq(expected),
        )?;
        // The generated author and migration records only live for this write.
        let scene = Page {
            order: output,
            ..page
        };
        let direct_ranges = scene.valid_ranges(usage)?;
        let attached = scene.attached(scene.layers.keys().copied())?;
        let raw = scene.write(table, table, 0)?;
        if let Some((out, joined)) = runs {
            *out = emitted_runs(&scene, table, &attached, raw.len()).map(|pens| {
                Emission::new(
                    &scene,
                    evidence,
                    table,
                    &raw,
                    pens,
                    joined.then_some((&attached, direct_ranges)),
                )
            });
        }
        Some(raw)
    }
}

// Only prove the complete set of live IDs and direct parents. Anchors
// affect geometry, which still needs binding_lines for layout comparisons.
// valid_ranges(Display) has already checked compact erases, including the
// legacy projection repair that changes links but never pen membership.
fn emitted_runs(
    scene: &Page,
    table: &Table,
    attached: &HashMap<Key, bool>,
    page_bytes: usize,
) -> Option<Vec<PenRun>> {
    require(!scene.opaque_bytes() && scene.unbound.is_empty())?;
    let portable = |(slot, clock): Key| Some((uuid(*table.get(&slot)?), clock));
    // Keep the small-page allowance. Larger proofs share a budget of one
    // eighth of the cached page, including the vector's spare capacity.
    let limit = (page_bytes / (8 * size_of::<PenRun>())).max(64);
    let mut out: Vec<PenRun> = Vec::new();
    let mut count = 0;
    for &record in &scene.order {
        if matches!(record, Record::Unknown(_)) {
            return None;
        }
        let Record::Item(key) = record else { continue };
        let item = &scene.items[&key];
        count += 1;
        require(key == item.links.id)?;
        match item.value {
            Value::Line(..) if key.0 != 0 => {}
            Value::Line(..) | Value::Image(_) => {
                // live_placements checks these parents too. A tree without
                // a layer can lie outside emit's attachment walk.
                attached.get(&item.parent)?;
                continue;
            }
            _ => continue,
        }
        require(item.links.deleted == 0 && attached.get(&item.parent) == Some(&true))?;
        let id = portable(key)?;
        let parent = portable(item.parent)?;
        record_pen(&mut out, id, parent, limit)?;
    }
    require(!out.is_empty() && count == scene.items.len())?;
    out.sort_unstable_by_key(|r| r.first);
    require(out.windows(2).all(|pair| pair[0].last < pair[1].first))?;
    Some(out)
}

pub(super) fn record_pen(
    out: &mut Vec<PenRun>,
    id: Portable,
    parent: Portable,
    limit: usize,
) -> Option<()> {
    if let Some(prev) = out.last_mut() {
        if prev.parent == parent && prev.last.0 == id.0 && prev.last.1 + 1 == id.1 {
            prev.last = id;
            return Some(());
        }
    }
    require(out.len() < limit)?;
    if out.len() == out.capacity() && out.len() > limit / 2 {
        out.try_reserve_exact(limit - out.len()).ok()?;
    }
    out.push(PenRun {
        first: id,
        last: id,
        parent,
    });
    Some(())
}

pub(super) fn join(
    sources: &[Source],
    usage: RangeUse,
    runs: Option<&mut Option<Emission>>,
) -> Option<(Records, MoveEvidence, Vec<u8>, bool)> {
    compose(sources, usage, false, runs)
}

#[cfg(unix)]
pub(super) fn prior_page(sources: &[Source]) -> Option<Vec<u8>> {
    Some(compose(sources, RangeUse::Display, true, None)?.0.bytes)
}

fn compose(
    sources: &[Source],
    mut usage: RangeUse,
    prior_format: bool,
    mut runs: Option<&mut Option<Emission>>,
) -> Option<(Records, MoveEvidence, Vec<u8>, bool)> {
    let winner = sources
        .iter()
        .map(|s| s.migration)
        .max_by_key(|m| (m.rank(), m.legacy))?;
    let Dictionary {
        table,
        by_uuid,
        pinned,
    } = combined_table(sources)?;
    let mut evidence = Evidence {
        pinned,
        ..Evidence::default()
    };
    let mut result = Page::default();
    let mut conflicts = NodeConflicts::default();
    let mut context = Context::default();
    let mut items = items::ItemsById::default();
    let mut text = Vec::new();
    let mut witnessed_text = true;
    let mut witnessed_marks = BTreeSet::new();
    let mut projection = text::Projection::default();
    let mut registries = Vec::new();
    for source in sources {
        let mode = winner.combine(source.migration);
        evidence.clock = evidence.clock.max(source.records.evidence.clock);
        if mode == Include::None {
            continue;
        }
        let slots = Slots::aligned(&source.names, &by_uuid)?;
        let page = Page::view(&source.records.bytes, &slots, &table)?;
        let opaque = page.opaque_bytes();
        if runs.is_some()
            && (mode != Include::All
                || opaque
                || !page.unbound.is_empty()
                || source.checkpoint
                || (matches!(winner.conversion(), Conversion::Independent(_))
                    && source.migration != winner)
                || !source.omitted.is_empty())
        {
            runs = None;
        }
        if !page.unbound.is_empty() {
            let mut pinned = Table::new();
            page.pin_stamps(&table, &mut pinned)?;
            require(
                pinned
                    .into_iter()
                    .all(|p| source.records.evidence.pinned.binary_search(&p).is_ok()),
            )?;
            if mode == Include::All {
                for (&id, &slot) in &page.unbound {
                    require(
                        result
                            .unbound
                            .insert(id, slot)
                            .is_none_or(|old| old == slot),
                    )?;
                }
            }
        }
        if page.images.len() > 1 {
            // Combining registries cannot combine unknown per-frame fields.
            require(
                !page.images.iter().any(Registry::has_extra)
                    && !page
                        .extensions
                        .keys()
                        .any(|r| matches!(r, Record::Images(_))),
            )?;
        }
        // Optional records are emitted from Context, separately from
        // the typed index. Keep their original identity checks.
        if opaque && mode == Include::All {
            usage = RangeUse::Identity;
        }
        // A checkpoint's pinned dictionary names just the original
        // opaque context. Authors of later understood additions can move.
        if !source.checkpoint && opaque {
            require(source.names.iter().all(|(&slot, &uuid)| {
                source
                    .records
                    .evidence
                    .pinned
                    .binary_search(&(slot, uuid))
                    .is_ok()
                    && table.get(&slot) == Some(&uuid)
            }))?;
        }
        evidence.clock = evidence.clock.max(page.max_clock(&slots));
        for (&key, &ext) in &page.extensions {
            if mode == Include::All || key == Record::Text {
                require(
                    result
                        .extensions
                        .insert(key, ext)
                        .is_none_or(|old| old == ext),
                )?;
            }
        }
        if mode == Include::All {
            context.include(&page, source.migration == winner)?;
            result.integrate_structure(&page, &table, &mut conflicts)?;
            items.collect(&page, source, &slots, &table, &by_uuid)?;
            if page.images.len() <= 1 {
                registries.extend(page.images);
            } else {
                registries.extend(Registry::file(page.images, &table)?);
            }
        }
        if !source.checkpoint
            && (source.initial || source.records.evidence.text != text::TextOrder::default())
        {
            // Only an observation can attest original display order.
            // Never accept snapshot pins to IDs from a different file.
            let mut observed = text::TextOrder::default();
            if let Some(t) = &page.text {
                observed.observe(t, &table);
            }
            require(observed == source.records.evidence.text)?;
        }
        require(source.omitted.is_empty() || page.text.is_some())?;
        if let Some(mut t) = page.text {
            let complete = source.initial
                && mode == Include::All
                && page
                    .order
                    .iter()
                    .filter(|r| matches!(r, Record::Text))
                    .count()
                    == 1;
            witnessed_text &= complete;
            if !source.checkpoint || source.chronological {
                t.witnessed_marks(&table, complete, &mut witnessed_marks);
            }
            if !source.omitted.is_empty() {
                let id = t.reinstate(source.omitted, &slots)?;
                require(slots.1.get() <= source.records.evidence.clock)?;
                if !prior_format {
                    projection.ignored.insert(id);
                }
            } else if complete && sources.len() > 1 {
                if let Some(close) =
                    source
                        .records
                        .evidence
                        .text
                        .ignored_close(&t, &table, &page.layers)
                {
                    projection.ignored.insert(close);
                }
            }
            evidence
                .text
                .include(&mut t, &source.records.evidence.text, &table)?;
            text.push(t);
        }
    }
    conflicts.resolved()?;
    if let Some(info) = &mut result.info {
        info.bind_size()?;
    }
    // A retry can supply the same complete root again alongside
    // different pen edits. Never infer its order from a sparse delta.
    projection.intact = witnessed_text && text.windows(2).all(|t| t[0] == t[1]);
    result.text = Text::join(
        text,
        &table,
        &mut evidence.text,
        (usage == RangeUse::Display).then_some(&result.layers),
        &mut projection,
    )?;
    result.images = Registry::join(registries, &table)?;
    let hidden;
    (result.items, hidden) = items.finish(&table, &by_uuid, &mut evidence)?;
    result.unbound.retain(|id, _| {
        result
            .items
            .get(id)
            .is_some_and(|i| i.value != Value::Empty)
    });
    result.verify_placements()?;
    let chronological = !witnessed_marks.is_empty()
        && evidence.text == text::TextOrder::default()
        && result.text.as_ref().is_some_and(|t| {
            t.future_marks().next().is_some()
                && t.future_marks().all(|id| witnessed_marks.contains(&id))
        });
    let runs = runs
        .filter(|_| usage == RangeUse::Display && !chronological && projection.omitted.is_empty());
    // A second distinct observation can change how the trailing text
    // style is projected. Only extend an already joined observation.
    let bytes = context.emit(
        result,
        &table,
        usage,
        &evidence,
        runs.map(|r| (r, sources.len() > 1)),
    )?;
    Some((
        Records { bytes, evidence },
        hidden,
        projection.omitted,
        chronological,
    ))
}
