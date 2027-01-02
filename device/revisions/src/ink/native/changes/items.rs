//! Keep original insertions separate from observed erases and from the
//! deletions generated while resolving rival moves for native display.
use super::*;
use crate::order::membership_rank;
use indexmap::map::Entry;
use std::borrow::Cow;

#[derive(Clone, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
pub(super) struct Detached {
    link: Id,
    node: Option<Id>,
    header: Header,
    covered: BTreeSet<Id>,
}

impl Detached {
    // protect_layers can reattach a deleted membership only if it knows
    // the node. A fresh pen or a text edit cannot supply that identity.
    pub(super) fn can_reattach(&self) -> bool {
        self.node.is_some()
    }
}

pub(super) fn bounded(links: &[Detached]) -> bool {
    links.len() <= MAX_RECORDS
        && links.iter().map(|d| d.covered.len()).sum::<usize>() <= MAX_RECORDS
}

pub(super) fn origin(item: &Item) -> Option<Key> {
    match item.value {
        Value::Image(p) => p.origin(),
        Value::Line(_, _, moved) => moved,
        _ => None,
    }
}

// A deleted value is empty on disk. Capture any move link that the editor
// actually saw, even if the erase reaches a different peer before the move.
// Index the observed ranges once. Erasing a long selection must not rescan
// the whole page for every retired pen.
pub(super) fn witness(
    old: &Page,
    page: &Page,
    table: &Table,
    evidence: &mut Evidence,
) -> Option<()> {
    let mut removals = BTreeMap::new();
    for (&key, tomb) in &page.items {
        if tomb.value == Value::Empty && old.items.get(&key) != Some(tomb) {
            removals.insert((tomb.parent, key.0, key.1), tomb);
        }
    }
    if removals.is_empty() {
        return Some(());
    }
    // A nested deletion cannot shorten an enclosing interval.
    let mut last = None;
    removals.retain(|&(parent, slot, _), item| {
        if last.is_some_and(|(p, s, end)| parent == p && slot == s && end >= item.end()) {
            return false;
        }
        last = Some((parent, slot, item.end()));
        true
    });
    let mut detached = BTreeMap::new();
    for (&key, item) in &old.items {
        if !matches!(item.value, Value::Group(..)) && origin(item).is_none() {
            continue;
        }
        let Some((&(parent, slot, _), &tomb)) =
            removals.range(..=(item.parent, key.0, key.1)).next_back()
        else {
            continue;
        };
        if parent != item.parent || key.0 != slot || key.1 >= tomb.end() {
            continue;
        }
        let id = resolved(key, table);
        if let Some(first) = origin(item) {
            evidence.winners.push((resolved(first, table), id));
        } else if let Value::Group(node) = item.value {
            require(tomb.links.deleted == 1 && item.erase(tomb.header) == *tomb)?;
            let link = Detached {
                link: id,
                node: Some(resolved(node, table)),
                header: item.header,
                covered: BTreeSet::new(),
            };
            require(detached.insert(node, link).is_none())?;
        }
    }
    coverage(page, Some(old), table, detached.into_values(), evidence)
}

// A first observation may already contain an erased group. The tombstone
// identifies the membership, but no longer names its layer. Keep the IDs
// present in that observation and wait for an actual live membership with
// the same ID. Do not infer the missing layer from its name or position.
pub(super) fn initial_layers(page: &Page, table: &Table, evidence: &mut Evidence) -> Option<()> {
    let links = page
        .items
        .values()
        .filter(|i| i.header[3] == 4 && i.links.deleted == 1)
        .map(|i| Detached {
            link: resolved(i.links.id, table),
            node: None,
            header: i.header,
            covered: BTreeSet::new(),
        });
    coverage(page, None, table, links, evidence)
}

fn coverage(
    page: &Page,
    old: Option<&Page>,
    table: &Table,
    links: impl Iterator<Item = Detached>,
    evidence: &mut Evidence,
) -> Option<()> {
    let mut links = links.peekable();
    if links.peek().is_none() {
        return Some(());
    }
    // An initial snapshot can contain retired links from earlier restores.
    // Only unreachable descendants can be attributed to those deletions.
    let mut reachable = BTreeSet::new();
    if old.is_none() {
        let mut groups = BTreeMap::<Key, Vec<Key>>::new();
        for item in page.items.values() {
            if let Value::Group(node) = item.value {
                groups.entry(item.parent).or_default().push(node);
            }
        }
        let mut visit = vec![ROOT];
        while let Some(node) = visit.pop() {
            if reachable.insert(node) {
                visit.extend(groups.remove(&node).unwrap_or_default());
            }
        }
    }
    // A deletion also covers any marks in this save and child links that
    // were removed together. Omitting old marks is not an explicit erase.
    let covered = page
        .items
        .values()
        .chain(old.into_iter().flat_map(|p| p.items.values()))
        .filter(|item| {
            if item.links.deleted == 0 {
                !reachable.contains(&item.parent)
            } else {
                item.header[3] == 4
            }
        })
        .map(|item| resolved(item.links.id, table))
        .collect::<BTreeSet<_>>();
    let mut budget = MAX_RECORDS;
    for mut link in links {
        budget = budget.checked_sub(covered.len())?;
        link.covered.clone_from(&covered);
        link.covered.remove(&link.link);
        evidence.detached.push(link);
    }
    Some(())
}

fn check_placement(item: Item<'_>, original: Id, table: &Table) -> Option<()> {
    if item.value == Value::Empty {
        require(matches!(item.header[3], 5 | 8 | 15))
    } else {
        require(resolved(origin(&item)?, table) == original)
    }
}

struct Erase<'a> {
    item: Item<'a>,
    implicit: bool,
}

#[cfg(test)]
mod ordered;
#[cfg(test)]
mod partition;

// Only a compact erase can have an interior cut. Collect the boundaries
// once per parent and author, then scan sorted slices for every erase.
#[derive(Default)]
struct EraseCuts(HashMap<(Key, Slot), Vec<u64>>);

impl EraseCuts {
    fn add(points: &mut Vec<u64>, item: &Item) {
        // A history can repeat the same erasures in many snapshots. Grow
        // with distinct cuts, not the number of times each was observed.
        if points.len() + 2 > points.capacity() {
            points.sort_unstable();
            points.dedup();
            points.reserve(points.len().max(2));
        }
        points.extend([item.links.id.1, item.end()]);
    }

    fn new<'a>(erases: &[Erase<'a>], values: &Items<'a>) -> Self {
        let mut cuts = Self::default();
        for erase in erases {
            let item = &erase.item;
            if item.links.deleted > 1 {
                let scope = (item.parent, item.links.id.0);
                Self::add(cuts.0.entry(scope).or_default(), item);
            }
        }
        if !cuts.0.is_empty() {
            let singles = erases
                .iter()
                .filter(|e| e.item.links.deleted == 1)
                .map(|e| &e.item);
            for item in singles.chain(values.values()) {
                if let Some(points) = cuts.0.get_mut(&(item.parent, item.links.id.0)) {
                    Self::add(points, item);
                }
            }
            for points in cuts.0.values_mut() {
                points.sort_unstable();
                points.dedup();
            }
        }
        cuts
    }

    fn ends(&self, item: &Item) -> impl Iterator<Item = u64> + '_ {
        let (slot, first) = item.links.id;
        let last = item.end();
        let inner = if item.links.deleted > 1 {
            let points = &self.0[&(item.parent, slot)];
            &points[points.partition_point(|&p| p <= first)..]
        } else {
            &[][..]
        };
        inner
            .iter()
            .copied()
            .take_while(move |&p| p < last)
            .chain([last])
    }
}

#[derive(Default)]
pub(super) struct ItemsById<'a> {
    values: Items<'a>,
    erases: Vec<Erase<'a>>,
    generated: BTreeSet<Id>,
    winners: BTreeMap<Id, Id>,
    origins: BTreeMap<Id, Id>,
    plain: BTreeSet<Key>,
    detached: BTreeMap<Id, Detached>,
    disputed: BTreeSet<Key>,
}

impl<'a> ItemsById<'a> {
    fn moved(&mut self, original: Id, id: Id) -> Option<()> {
        require(
            original != (SYSTEM, 0) && id != (SYSTEM, 0) && original.1 < LIMIT && id.1 < LIMIT,
        )?;
        require(
            self.origins
                .insert(id, original)
                .is_none_or(|old| old == original)
                && self.origins.len() <= MAX_RECORDS,
        )?;
        let winner = self.winners.entry(original).or_insert(id);
        if rank(id) > rank(*winner) {
            *winner = id;
        }
        Some(())
    }

    pub(super) fn collect(
        &mut self,
        page: &Page<'a>,
        source: &Source<'a>,
        incoming: &Slots,
        table: &Table,
        slots: &BTreeMap<Uuid, Slot>,
    ) -> Option<()> {
        let e = &source.records.evidence;
        for &(original, id) in &e.winners {
            self.moved(original, id)?;
        }
        let mut generated: BTreeSet<Id> = e.generated.iter().copied().collect();
        let mut implicit: BTreeSet<Id> = e.implicit.iter().copied().collect();
        require(generated.len() == e.generated.len() && implicit.len() == e.implicit.len())?;
        if source.checkpoint && !e.winners.is_empty() {
            // Check each source independently. A valid higher move from
            // another input must not excuse a missing checkpoint winner.
            let mut spans = None;
            let mut lookup = |id: Id| {
                let key = (*slots.get(&id.0)?, id.1);
                if let Some(item) = page.items.get(&key) {
                    return Some(*item);
                }
                if spans.is_none() {
                    spans = Some(ranges(&page.items)?);
                }
                page.items.get(&covering(spans.as_ref()?, key)?).copied()
            };
            require(e.winners.windows(2).all(|p| p[0].0 < p[1].0))?;
            for &(original, id) in &e.winners {
                require(!generated.contains(&id))?;
                check_placement(lookup(id)?, original, table)?;
            }
            require(source.moves.retired.windows(2).all(|p| p[0].1 < p[1].1))?;
            for &(original, id) in &source.moves.retired {
                let i = e.winners.binary_search_by_key(&original, |m| m.0).ok()?;
                let item = lookup(id)?;
                require(
                    item.value == Value::Empty
                        && !generated.contains(&id)
                        && rank(e.winners[i].1) > rank(id),
                )?;
                check_placement(item, original, table)?;
                self.moved(original, id)?;
            }
        } else {
            require(source.moves.retired.is_empty())?;
        }
        if let Some(keys) = &source.moves.plain {
            require(keys.windows(2).all(|w| w[0] < w[1]))?;
            for &local in keys {
                let (key, missing) = incoming.resolve(local)?;
                let item = page.items.get(&key)?;
                require(
                    missing.is_none()
                        && item.value == Value::Empty
                        && item.links.deleted == 1
                        && matches!(item.header[3], 5 | 8 | 15)
                        && !generated.contains(&resolved(key, table))
                        && !implicit.contains(&resolved(key, table)),
                )?;
                self.plain.insert(key);
            }
            require(self.plain.len() <= MAX_RECORDS)?;
        }
        // The exported page shows a deletion for each losing placement.
        // Rejoin its insertion so an inconsistent later report receives
        // the same payload comparison as it would during full replay.
        let mut moves = BTreeMap::new();
        let mut frames = source.moves.hidden.as_slice();
        while !frames.is_empty() {
            let frame = read_block(&mut frames)?;
            require(frame.extension.is_empty() && matches!(frame.header[3], 5 | 15))?;
            let (mut item, missing) = Item::read(frame.header, frame.payload, incoming)?;
            require(incoming.1.get() <= e.clock)?;
            if let Some(slot) = missing {
                let mut pinned = Table::new();
                item.pin_stamp(slot, table, &mut pinned)?;
                require(
                    pinned
                        .into_iter()
                        .all(|p| e.pinned.binary_search(&p).is_ok()),
                )?;
            }
            let key = item.links.id;
            let id = resolved(key, table);
            let first = resolved(origin(&item)?, table);
            let winner = e.winners.binary_search_by_key(&first, |m| m.0).ok()?;
            let tomb = page.items.get(&key)?;
            // Extensions stay with the visible frame in the page.
            item.header[0] = tomb.header[0];
            require(
                generated.remove(&id)
                    && rank(e.winners[winner].1) > rank(id)
                    && item.erase(item.header) == *tomb
                    && moves.insert(key, item).is_none(),
            )?;
        }
        let mut hidden = BTreeMap::new();
        for link in &e.detached {
            // The native page can show only one membership per layer.
            // Replay any other live candidates before joining real erases.
            if generated.contains(&link.link) {
                let (author, clock) = link.node?;
                let node = (*slots.get(&author)?, clock);
                require(
                    link.header[3] == 4
                        && link.header[0] == 0
                        && link.covered.is_empty()
                        && node != ROOT
                        && node != END
                        && clock < LIMIT
                        && hidden.insert(link.link, (node, link.header)).is_none(),
                )?;
                continue;
            }
            let old = self
                .detached
                .entry(link.link)
                .or_insert_with(|| link.clone());
            require(
                link.header[3] == 4
                    && old.header[0] == link.header[0]
                    && (old.node.is_none() || link.node.is_none() || old.node == link.node),
            )?;
            old.node = old.node.or(link.node);
            old.header = old.header.max(link.header);
            old.covered.extend(&link.covered);
        }
        // Even overlapping sources need space for the largest input, but
        // a second snapshot may contain exactly the same insertions.
        self.values
            .reserve(page.items.len().saturating_sub(self.values.len()));
        for (&key, item) in &page.items {
            let mut item = moves.remove(&key).unwrap_or(*item);
            let id = resolved(key, table);
            if let Some((node, header)) = hidden.remove(&id) {
                require(
                    item.value == Value::Empty
                        && item.links.deleted == 1
                        && item.header == header
                        && node != item.parent
                        && generated.remove(&id),
                )?;
                item.value = Value::Group(node);
                item.links.deleted = 0;
            }
            if item.value == Value::Empty {
                let implicit = implicit.remove(&id);
                require(!implicit || item.links.deleted == 1)?;
                if source.checkpoint
                    && item.links.deleted == 1
                    && matches!(item.header[3], 5 | 8 | 15)
                {
                    require(source.moves.plain.is_some())?;
                }
                self.erases.push(Erase { item, implicit });
                continue;
            }
            if let Some(original) = origin(&item) {
                self.moved(resolved(original, table), id)?;
            }
            let old = match self.values.entry(key) {
                Entry::Vacant(slot) => {
                    slot.insert(item);
                    continue;
                }
                Entry::Occupied(slot) => slot.into_mut(),
            };
            require(
                old.parent == item.parent
                    && old.links == item.links
                    && old.header[3] == item.header[3],
            )?;
            if old.value != item.value {
                // Only a real observed tombstone can remove a payload
                // dispute. An invented deletion hiding a rival move
                // cannot stand in for that observation.
                require(
                    origin(old) == origin(&item)
                        && matches!(
                            (old.value, item.value),
                            (Value::Line(..), Value::Line(..))
                                | (Value::Glyph(_), Value::Glyph(_))
                                | (Value::Image(_), Value::Image(_))
                        ),
                )?;
                self.disputed.insert(key);
            }
            old.header = old.header.max(item.header);
        }
        require(
            hidden.is_empty()
                && generated.is_empty()
                && implicit.is_empty()
                && self.values.len() <= MAX_RECORDS,
        )
    }

    // Partition on observed boundaries, never on the size of a clock gap.
    // An erase covering a billion IDs and one later pen needs at most three
    // records. Keep each known pen's actual insertion origins. If we split
    // off a single clock without its insertion, remember that its left link
    // is inferred so the real insertion can refine it after a checkpoint.
    fn erase_ranges(&mut self, table: &Table, evidence: &mut Evidence) -> Option<()> {
        if self.erases.is_empty() {
            return Some(());
        }
        let cuts = EraseCuts::new(&self.erases, &self.values);
        let mut budget = MAX_RECORDS.checked_add(self.erases.len())?;
        let mut implicit = BTreeSet::new();
        for erased in &self.erases {
            let (slot, first) = erased.item.links.id;
            let mut start = first;
            for end in cuts.ends(&erased.item) {
                budget = budget.checked_sub(1)?;
                let key = (slot, start);
                let mut tomb = erased.item;
                tomb.links.id = key;
                tomb.links.deleted = u32::try_from(end - start).ok()?;
                if start != first {
                    tomb.links.left = (slot, start - 1)
                }
                let mut inferred = erased.implicit || erased.item.links.deleted > 1;
                let entry = self.values.entry(key);
                if let Entry::Occupied(slot) = &entry {
                    let peer = slot.get();
                    require(
                        peer.parent == tomb.parent
                            && peer.end() == end
                            && (peer.header[3] == tomb.header[3]
                                || peer.header[3] == 8
                                || tomb.header[3] == 8),
                    )?;
                    if peer.value == Value::Empty {
                        let peer_inferred = implicit.contains(&key) || peer.links.deleted > 1;
                        if peer_inferred == inferred {
                            require(peer.links == tomb.links)?;
                        } else if !peer_inferred {
                            tomb.links = peer.links;
                            inferred = false;
                        }
                        tomb.header = peer.header.max(tomb.header);
                    } else {
                        require(!matches!(peer.value, Value::Opaque(..)))?;
                        if !inferred {
                            require(peer.erase(tomb.header) == tomb)?;
                        }
                        if matches!(peer.value, Value::Line(..) | Value::Image(_))
                            && origin(peer).is_none()
                        {
                            self.plain.insert(key);
                        }
                        tomb = peer.erase(tomb.header);
                        inferred = false;
                    }
                }
                if inferred && tomb.links.deleted == 1 {
                    implicit.insert(key);
                } else {
                    implicit.remove(&key);
                }
                entry.insert_entry(tomb);
                start = end;
            }
        }
        evidence.implicit = implicit.into_iter().map(|id| resolved(id, table)).collect();
        Some(())
    }

    // A checkpoint can retain an origin after its payload disappears.
    // Preserve every displaced link whose own erase really occurred.
    fn retired(&self, table: &Table, slots: &BTreeMap<Uuid, Slot>) -> Option<Vec<Move>> {
        let mut retired = Vec::new();
        for (&id, &original) in &self.origins {
            let key = (*slots.get(&id.0)?, id.1);
            let end = self.values.partition_point(|&k, _| k <= key);
            let (&first, item) = self.values.get_index(end.checked_sub(1)?)?;
            require(first.0 == key.0 && key.1 < item.end())?;
            check_placement(*item, original, table)?;
            if item.value == Value::Empty && self.winners.get(&original) != Some(&id) {
                retired.push((original, id));
            }
        }
        Some(retired)
    }

    fn resolve_layers(&mut self, table: &Table, slots: &BTreeMap<Uuid, Slot>) -> Option<()> {
        for record in self.detached.values_mut() {
            let key = (*slots.get(&record.link.0)?, record.link.1);
            if let Some(item) = self.values.get(&key) {
                let Value::Group(node) = item.value else {
                    return None;
                };
                let node = resolved(node, table);
                require(record.node.is_none_or(|id| id == node))?;
                record.node = Some(node);
                record.header = record.header.max(item.header);
            }
        }
        Some(())
    }

    // A restore creates a new link to the same layer. If two restores
    // compete, keep all children and show only the native winning link.
    // An erase that saw that winner and its hidden alternatives retires
    // all of them. An independent erase must leave the other restore live.
    fn layer_choices(&mut self, table: &Table) -> Option<()> {
        let mut groups = BTreeMap::<Id, BTreeMap<Id, Key>>::new();
        for (&key, item) in &self.values {
            if let Value::Group(node) = item.value {
                let id = resolved(key, table);
                if !self.detached.contains_key(&id) {
                    groups
                        .entry(resolved(node, table))
                        .or_default()
                        .insert(id, key);
                }
            }
        }
        let mut retired = BTreeSet::new();
        for old in self.detached.values() {
            let Some(links) = old.node.and_then(|node| groups.get(&node)) else {
                continue;
            };
            for &id in &old.covered {
                if membership_rank(id) < membership_rank(old.link) && links.contains_key(&id) {
                    retired.insert(id);
                }
            }
        }
        for (node, links) in groups {
            let winner = links
                .keys()
                .copied()
                .filter(|id| !retired.contains(id))
                .max_by_key(|id| membership_rank(*id));
            if links.len() == 1 && winner.is_some() {
                continue;
            }
            let mut parent = None;
            for (link, key) in links {
                let item = self.values.get_mut(&key)?;
                require(
                    item.header[0] == 0
                        && parent
                            .replace(item.parent)
                            .is_none_or(|old| old == item.parent),
                )?;
                if winner != Some(link) {
                    self.generated.insert(link);
                    self.detached.insert(
                        link,
                        Detached {
                            link,
                            node: Some(node),
                            header: item.header,
                            covered: BTreeSet::new(),
                        },
                    );
                    *item = item.erase(item.header);
                }
            }
        }
        Some(())
    }

    fn protect_layers(&mut self, table: &Table, slots: &BTreeMap<Uuid, Slot>) -> Option<()> {
        self.layer_choices(table)?;
        if self.detached.is_empty() {
            return Some(());
        }
        // A detached link without a known node cannot be rescued. Still
        // walk every nested group to reject cycles.
        let can_rescue = self.detached.values().any(Detached::can_reattach);
        let mut children = BTreeMap::<Key, Vec<(Id, Option<Key>)>>::new();
        let mut active = BTreeSet::new();
        for (&key, item) in &self.values {
            if !can_rescue && !matches!(item.value, Value::Group(_)) {
                continue;
            }
            let id = resolved(key, table);
            if item.header[3] == 6 || item.links.deleted != 0 || self.detached.contains_key(&id) {
                continue;
            }
            let child = if let Value::Group(node) = item.value {
                active.insert(node);
                Some(node)
            } else {
                None
            };
            children.entry(item.parent).or_default().push((id, child));
        }
        // An ancestor can itself be detached at the same time as a child.
        // Decide reachability from the deepest groups up. A rescued child
        // participates in the decision for each of its possible parents.
        let mut parents = BTreeMap::<Key, BTreeSet<Key>>::new();
        for (&parent, items) in &children {
            for (_, nested) in items {
                if let Some(node) = nested {
                    parents.entry(*node).or_default().insert(parent);
                }
            }
        }
        // Concurrent removals each cover the descendants they observed.
        // Reconnect the highest-ranked membership for a truly unseen child.
        struct Removal<'a> {
            key: Key,
            link: Id,
            covered: Cow<'a, BTreeSet<Id>>,
        }
        let mut candidates = BTreeMap::<Key, Removal>::new();
        for record in self.detached.values() {
            let key = (*slots.get(&record.link.0)?, record.link.1);
            let item = self.values.get_mut(&key)?;
            require(
                item.links.deleted <= 1
                    && matches!(item.header[3], 4 | 8)
                    && item.header[0] == record.header[0]
                    && matches!(item.value, Value::Group(_) | Value::Empty),
            )?;
            let Some(id) = record.node else {
                require(item.value == Value::Empty)?;
                continue;
            };
            let node = (*slots.get(&id.0)?, id.1);
            *item = item.erase(record.header);
            if !active.contains(&node) && !self.generated.contains(&record.link) {
                candidates
                    .entry(node)
                    .and_modify(|old| {
                        old.covered.to_mut().extend(&record.covered);
                        if membership_rank(record.link) > membership_rank(old.link) {
                            old.key = key;
                            old.link = record.link;
                        }
                    })
                    .or_insert(Removal {
                        key,
                        link: record.link,
                        covered: Cow::Borrowed(&record.covered),
                    });
                parents.entry(node).or_default().insert(item.parent);
            }
        }
        let mut pending = BTreeMap::<Key, usize>::new();
        for parent in parents.values().flatten() {
            *pending.entry(*parent).or_default() += 1;
        }
        let mut next = parents
            .keys()
            .filter(|node| !pending.contains_key(*node))
            .copied()
            .collect::<Vec<_>>();
        let mut budget = MAX_RECORDS.checked_mul(2)?;
        while let Some(node) = next.pop() {
            if let Some(record) = candidates.remove(&node) {
                // A mark added inside a nested group needs the ancestors
                // too. Only consult IDs actually seen on the deleting side.
                let mut visit = vec![node];
                let mut seen = BTreeSet::new();
                let mut independent = false;
                while let Some(parent) = visit.pop() {
                    require(seen.insert(parent))?;
                    for &(child, nested) in children.get(&parent).into_iter().flatten() {
                        budget = budget.checked_sub(1)?;
                        if !record.covered.contains(&child) {
                            independent = true;
                            break;
                        }
                        if let Some(group) = nested {
                            visit.push(group)
                        }
                    }
                    if independent {
                        break;
                    }
                }
                if independent {
                    let item = self.values.get_mut(&record.key)?;
                    item.links.deleted = 0;
                    item.value = Value::Group(node);
                    children
                        .entry(item.parent)
                        .or_default()
                        .push((record.link, Some(node)));
                }
            }
            for parent in parents.remove(&node).unwrap_or_default() {
                let count = pending.get_mut(&parent)?;
                *count = count.checked_sub(1)?;
                if *count == 0 {
                    next.push(parent)
                }
            }
        }
        require(parents.is_empty() && candidates.is_empty())?;
        Some(())
    }

    pub(super) fn finish(
        mut self,
        table: &Table,
        slots: &BTreeMap<Uuid, Slot>,
        evidence: &mut Evidence,
    ) -> Option<(Items<'a>, MoveEvidence)> {
        let mut moves = Writer::default();
        self.resolve_layers(table, slots)?;
        // An observed erase can settle differences in the payload, but
        // never turn an insertion into a move or change its origin.
        for (&id, &original) in &self.origins {
            let key = (*slots.get(&id.0)?, id.1);
            require(!self.plain.contains(&key))?;
            if let Some(item) = self.values.get(&key) {
                check_placement(*item, original, table)?;
            }
        }
        self.erase_ranges(table, evidence)?;
        // One index from ingestion to output. Sort only after partitioning
        // erases, for predecessor queries and deterministic hidden frames.
        self.values.sort_unstable_keys();
        // All deletions here are observed. Only after resolving payload
        // disputes may the display hide a losing move or layer membership.
        require(self.disputed.iter().all(|key| {
            self.values
                .get(key)
                .is_some_and(|item| item.value == Value::Empty)
        }))?;
        require(self.plain.len() <= MAX_RECORDS)?;
        let plain = self
            .values
            .values()
            .any(|item| {
                item.value == Value::Empty
                    && item.links.deleted == 1
                    && matches!(item.header[3], 5 | 8 | 15)
            })
            .then(|| std::mem::take(&mut self.plain).into_iter().collect());
        let retired = self.retired(table, slots)?;
        for (&key, item) in &mut self.values {
            if let Some(original) = origin(item) {
                let id = resolved(key, table);
                if self.winners.get(&resolved(original, table)) != Some(&id) {
                    self.generated.insert(id);
                    let mut original = *item;
                    original.header[0] = 0;
                    original.write(&mut moves);
                    require(moves.data.len() <= MAX_BYTES)?;
                    *item = item.erase(item.header);
                }
            }
        }
        self.protect_layers(table, slots)?;
        // Both generators select live items only, before any layer rescue.
        evidence.generated = self.generated.into_iter().collect();
        evidence.winners = self.winners.into_iter().collect();
        evidence.detached = self.detached.into_values().collect();
        require(bounded(&evidence.detached))?;
        Some((
            self.values,
            MoveEvidence {
                hidden: moves.data,
                retired,
                plain,
            },
        ))
    }
}
