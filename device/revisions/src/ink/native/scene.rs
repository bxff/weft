//! Three-way reconciliation after all IDs have been mapped to live slots.
//! Keep the live record order, insert declarations before new operations,
//! then verify each affected layer and sequence in the resulting scene.
use super::*;

// A pen list can contain a legacy erase spanning IDs in the root list.
fn layer_crossings(base: &Page, projection: bool) -> Option<Ranges> {
    let spans: Ranges = base
        .items
        .iter()
        .filter(|(id, i)| id.0 != 0 && i.header[3] == 5 && i.links.deleted > 1)
        .map(|(&id, i)| (id, i.end()))
        .collect();
    let hit = |key| covering(&spans, key);
    if spans.is_empty() || !base.layers.keys().any(|&id| hit(id).is_some()) {
        return Some(Ranges::new());
    }
    disjoint(&spans)?;
    require(
        base.text.is_none()
            && base.images.is_empty()
            && base.unbound.is_empty()
            && base
                .opaque
                .iter()
                .all(|r| matches!(r, Opaque::Migration(..))),
    )?;
    // A collision must be an intact, unambiguous root membership pair.
    let mut covered = HashSet::new();
    for (&id, item) in &base.items {
        require(matches!(
            item.value,
            Value::Empty | Value::Group(_) | Value::Line(..)
        ))?;
        let Some(start) = hit(id).filter(|&k| k != id) else {
            continue;
        };
        // A redundant physical tombstone inside the same pen interval
        // has the same predecessor as its implicit native clock. It does
        // not cover a pen by a different author at the same clock.
        let outer = base.items[&start];
        if projection
            && item.links.deleted == 1
            && matches!(item.header[3], 5 | 8)
            && item.parent == outer.parent
            && item.value == Value::Empty
            && item.links.left == (id.0, id.1 - 1)
            && item.links.right == outer.links.right
        {
            continue;
        }
        let Value::Group(layer) = item.value else {
            return None;
        };
        require(
            item.parent == ROOT
                && id.1 + 1 < spans[&start]
                && layer.1 + 1 < spans[&start]
                && base.trees.get(&layer)?.parent == ROOT
                && hit(layer) == Some(start)
                && !base.items.contains_key(&layer)
                && base.items[&start].parent != ROOT
                && covered.insert(layer),
        )?;
    }
    for &id in base.layers.keys().chain(base.trees.keys()) {
        require(hit(id).is_none() || covered.contains(&id))?;
    }
    Some(
        covered
            .into_iter()
            .filter_map(hit)
            .map(|id| (id, spans[&id]))
            .collect(),
    )
}

fn collapse(page: &mut Page, spans: &Ranges, count: usize) {
    // Collapse only overlaps in the temporary index. The layer IDs and
    // membership IDs belong to the root list, not the erased pen list.
    // Links to an erase's implicit tail still refer to that same erase.
    for item in page.items.values_mut().take(count) {
        if spans.contains_key(&item.links.id) {
            item.links.deleted = 1;
        }
        for end in [&mut item.links.left, &mut item.links.right] {
            if let Some(id) = covering(spans, *end).filter(|id| end.1 + 1 == spans[id]) {
                *end = id;
            }
        }
    }
}

// Overlay ownership is a read-only query. Use the same list boundaries
// as the merger without interpreting a crossed erase as a missing pen.
pub(super) fn projection_ranges(page: &mut Page) -> Option<()> {
    // The freshly parsed item map already proves unique keys. With no
    // root text and only singleton intervals, distinct keys cannot overlap.
    // check_ranges(Display) adds just the distinct non-system layer/tree
    // IDs; their only possible conflict is an existing item key. Do not
    // build a second sorted copy of the entire pen list to prove this.
    if page.text.is_none()
        && page.items.iter().all(|(id, item)| {
            id.1.checked_add(1).is_some_and(|end| item.end() == end)
        })
    {
        return require(
            page.layers.keys().chain(page.trees.keys())
                .all(|id| id.0 == 0 || !page.items.contains_key(id)),
        );
    }
    projection_ranges_full(page)
}

// Wide tombstones, root text and legacy layer crossings still need the
// complete range logic, including its temporary index repair.
pub(super) fn projection_ranges_full(page: &mut Page) -> Option<()> {
    if let Some(spans) = ranges(&page.items) {
        return page.check_ranges(spans, RangeUse::Display);
    }
    let spans = layer_crossings(page, true)?;
    require(!spans.is_empty())?;
    // The temporary projection collapses the enclosing span. Keep a
    // duplicate single tombstone connected to its surviving predecessor.
    for (&key, item) in &mut page.items {
        if item.links.deleted == 1 {
            if let Some(outer) = covering(&spans, key) {
                item.links.left = outer;
            }
        }
    }
    collapse(page, &spans, page.items.len());
    page.distinct(ranges(&page.items)?)?;
    page.verify(
        &page.items.keys().copied().collect::<Vec<_>>(),
        HashSet::new(),
    )
}

// Some older erases span the IDs of a layer in a different list. We can
// append independent pens when all three inputs have an identical past.
// Never use one of these spans to infer an erase, a move or an Undo.
pub(super) fn isolate_erasures<'a>(
    (base, old, previous): (&mut Page<'a>, &'a [u8], &Table),
    (local, incoming, names): (&mut Page<'a>, &'a [u8], &Table),
    (live, current, head): (&mut Page<'a>, &'a [u8], &Table),
) -> Option<()> {
    let spans = layer_crossings(base, false)?;
    if spans.is_empty() {
        return Some(());
    }
    require(
        head.values()
            .chain(names.values())
            .all(|id| id[7] >> 4 != 8),
    )?;
    let parent = local.items.last()?.1.parent;
    let anchor = base.items.values().rev().find(|row| row.parent == parent)?;
    require(
        parent != ROOT
            && covering(&spans, parent).is_none()
            && spans.keys().all(|id| base.items[id].parent == parent)
            && anchor.links.deleted == 1
            && anchor.links.right == END
            && matches!(anchor.header[3], 5 | 8)
            && base.layers.get(&parent)?.target(0x7c).is_none(),
    )?;
    let next = base.items.values().map(Item::end).max()?;
    // A retry may extend or repeat an author's chain, never fork it.
    let mut chains = HashMap::new();
    for (page, data, authors) in [(&*local, incoming, names), (&*live, current, head)] {
        let start = pen_tail((old, previous), (page, data, authors), false)?;
        require(start == base.items.len())?;
        let mut ends = HashMap::new();
        for (&id, pen) in page.items.iter().skip(start) {
            let from = ends.insert(id.0, id).unwrap_or(anchor.links.id);
            require(
                !previous.contains_key(&id.0)
                    && id.1 >= next
                    && id.1 > from.1
                    && pen.parent == parent
                    && pen.links.left == from
                    && pen.links.right == END
                    && chains
                        .insert((id.0, from), pen)
                        .is_none_or(|old| old == pen),
            )?;
        }
    }
    let count = base.items.len();
    for page in [&mut *base, local, &mut *live] {
        collapse(page, &spans, count);
    }
    base.verify(
        &base.items.keys().copied().collect::<Vec<_>>(),
        HashSet::new(),
    )?;
    // Keep the complete original records in the output.
    for (slot, record) in live.order.iter_mut().zip(rows(current)) {
        *slot = Record::Raw(record);
    }
    Some(())
}

// Accept extra author declarations, but every old slot and every
// non-author record must survive byte for byte before the new strokes.
fn line_tail(
    (before, old): (&[u8], &Table),
    (scene, after, names): (&Page, &[u8], &Table),
) -> Option<usize> {
    require(old.iter().all(|(k, v)| names.get(k) == Some(v)))?;
    // Adding a previously absent author can silently change an old stroke's
    // timestamp even if the stroke's bytes stayed exactly the same.
    if old.len() < names.len() {
        let previous = Page::read(before, &Slots::new(old, names)?)?;
        require(scene.same_unbound(&previous))?;
    }
    let records = |bytes| rows(bytes).filter(|row| row[7] != 9);
    let mut input = records(after);
    require(records(before).all(|row| Some(row) == input.next()))?;
    let mut start = scene.items.len();
    for row in input {
        require(row[7] == 5)?;
        start = start.checked_sub(1)?;
    }
    require(start < scene.items.len())?;
    Some(start)
}

fn pen_tail(
    base: (&[u8], &Table),
    next: (&Page, &[u8], &Table),
    installed_continuation: bool,
) -> Option<usize> {
    let start = line_tail(base, next)?;
    let scene = next.0;
    for (&id, pen) in scene.items.iter().skip(start) {
        let Value::Line((mut payload, _), time, None) = pen.value else {
            return None;
        };
        // On a delivered page the editor can leave a new pen's time at
        // (0, 1). Its identity still comes from its own links. Only accept
        // that spelling when both the installed prefix and the earlier
        // page's occupied IDs can be checked below.
        require(id.0 != 0 && !scene.unbound.contains_key(&id))?;
        require(time == id || installed_continuation && time == ROOT)?;
        pen_payload(&mut payload, pen.header[2], false)?;
    }
    Some(start)
}

// Replacing a label leaves newly allocated, already erased pens in the
// draft. Keep them as sequence anchors. The unchanged prefix, disjoint
// ranges and full desktop edit check exclude erasures of desktop ink.
// Only the live additions can become the projection of a copied shape.
#[cfg(any(test, target_arch = "wasm32"))]
pub(in crate::ink) fn added_pens(before: &[u8], after: &[u8]) -> Option<HashSet<Portable>> {
    let names = authors(after)?;
    let scene = Page::read(after, &Slots::new(&names, &names)?)?;
    let previous = authors(before)?;
    let start = line_tail((before, &previous), (&scene, after, &names))?;
    let fresh: Vec<_> = scene.items.keys().skip(start).copied().collect();
    scene.distinct(ranges(&scene.items)?)?;
    scene.verify(&fresh, HashSet::new())?;
    // Undo can also leave an exact prefix. An old, unbased Mac draft
    // can only vouch for its own new writer, never another writer's ink.
    let writer = fresh.first()?.0;
    require(writer != 0 && !previous.contains_key(&writer))?;
    let mut added = HashSet::new();
    for id in fresh {
        require(id.0 == writer && !scene.unbound.contains_key(&id))?;
        let item = scene.items[&id];
        match item.value {
            Value::Empty if item.links.deleted > 0 => continue,
            Value::Line((mut payload, _), time, None) if time == id => {
                pen_payload(&mut payload, item.header[2], false)?;
                added.insert((uuid(*names.get(&id.0)?), id.1));
            }
            _ => return None,
        }
    }
    (!added.is_empty()).then_some(added)
}

// During delivery the editor may have extended the old file. Only
// withdraw the install if these are fresh pens unique to that copy and
// the normal scene merge can retain them alongside the delivered page.
#[cfg(unix)]
pub(crate) fn extended_parent(parent: &[u8], installed: &[u8], after: &[u8]) -> Option<()> {
    let names = authors(after)?;
    let scene = Page::read(after, &Slots::new(&names, &names)?)?;
    let first = pen_tail((parent, &authors(parent)?), (&scene, after, &names), false)?;
    let pens: Vec<_> = scene
        .items
        .keys()
        .skip(first)
        .map(|&(slot, clock)| (uuid(names[&slot]), clock))
        .collect();
    require(pens.iter().all(|id| id.0 == pens[0].0))?;
    unused_aliases(installed, &pens)?;
    super::merge(parent, after, installed, Origin::Writer, &[])?;
    Some(())
}

// Prove that a save after an interrupted delivery includes the installed ink.
#[cfg(unix)]
pub(crate) fn appended_to(parent: Option<&[u8]>, target: &[u8], after: &[u8]) -> Option<()> {
    let names = authors(after)?;
    let old = authors(target)?;
    let scene = Page::read(after, &Slots::new(&names, &names)?)?;
    let Some(start) = pen_tail((target, &old), (&scene, after, &names), parent.is_some()) else {
        return reanchored(parent?, target, &old, scene, &names);
    };
    let fresh: Vec<_> = scene.items.keys().skip(start).copied().collect();
    if let Some(parent) = parent {
        let page = Page::read(parent, &Slots::new(&authors(parent)?, &names)?)?;
        let prior = ranges(&page.items)?;
        require(fresh.iter().all(|&id| covering(&prior, id).is_none()))?;
        // A layer or text run can disappear from the installed scene. Its
        // identifiers still belong to the previous version of this page.
        page.distinct(
            fresh
                .iter()
                .map(|&id| (id, scene.items[&id].end()))
                .collect(),
        )?;
    }
    scene.distinct(ranges(&scene.items)?)?;
    scene.verify(&fresh, HashSet::new())
}

#[cfg(unix)]
fn reanchored<'a>(
    prior: &[u8],
    target: &'a [u8],
    old: &Table,
    scene: Page<'a>,
    names: &Table,
) -> Option<()> {
    // The first pen save can move strokes into new text anchors. Only
    // accept this when the delivery added pens and each previous record
    // is intact or has a unique, explicit successor in the saved page.
    let installed = Page::read(target, &Slots::new(old, names)?)?;
    pen_tail((prior, &authors(prior)?), (&installed, target, old), false)?;
    let moves = scene.translations(&installed)?;
    require(
        !moves.verified.is_empty()
            && installed.items.iter().all(|(k, item)| {
                scene.items.get(k) == Some(item) || moves.verified.contains_key(k)
            })
            && installed
                .layers
                .iter()
                .all(|(k, v)| scene.layers.get(k) == Some(v))
            && installed
                .trees
                .iter()
                .all(|(k, v)| scene.trees.get(k) == Some(v))
            && (installed.info.is_none() || installed.info == scene.info)
            && scene.same_unbound(&installed)
            && scene.images == installed.images
            && scene.opaque == installed.opaque
            && scene.format == installed.format
            && scene.text.as_ref()?.reflow_of(installed.text.as_ref()?),
    )?;
    let mut pen = false;
    for (id, item) in &scene.items {
        if installed.items.contains_key(id) {
            continue;
        }
        match item.value {
            Value::Line(_, _, None) if id.0 != 0 => pen = true,
            Value::Line(_, _, Some(from)) => {
                require(moves.verified.get(&moves.predecessor(*id, from))?.0 == *id)?
            }
            Value::Group(layer) if !installed.layers.contains_key(&layer) => (),
            _ => return None,
        }
    }
    require(pen)?;
    merge(
        installed.clone(),
        scene,
        installed,
        names,
        Origin::Mirror,
        (&[], None),
        false,
    )?;
    Some(())
}

pub(super) fn rows(data: &[u8]) -> impl Iterator<Item = &[u8]> {
    let mut rest = &data[HEADER.len()..];
    std::iter::from_fn(move || {
        let row = rest;
        block(&mut rest)?;
        Some(&row[..row.len() - rest.len()])
    })
}

pub(super) fn merge<'a>(
    base: Page<'a>,
    mut local: Page<'a>,
    mut live: Page<'a>,
    table: &Table,
    origin: Origin,
    verified: (&[String], Option<&mut images::PhotoErases>),
    shared: bool,
) -> Option<Page<'a>> {
    let observed = matches!(origin, Origin::Mirror | Origin::Recheck);
    if [&base, &local, &live]
        .iter()
        .any(|page| page.layers.values().any(|n| n.target(0x7c).is_some()))
    {
        let text = base.text.as_ref().filter(|old| {
            [&local, &live].iter().all(|p| {
                p.text
                    .as_ref()
                    .is_some_and(|t| t == *old || t.reflow_of(old))
            })
        });
        local.anchors(&base, text)?;
        live.anchors(&base, text)?;
    }
    if observed {
        local.input_ranges(&[&base.items, &live.items])?;
    } else {
        local.infer_undo(&base, &live)?;
        // Either writer can Undo by dropping a line. Keep its identity as
        // an origin for the other writer only when both saw this page.
        if shared {
            live.infer_undo(&base, &local)?;
        }
    }
    let mut result = live.clone();
    let mut touched = HashSet::new();
    result.structure(&base, &local, table, observed, &mut touched)?;
    let mut new = result.merge_items(&base, &local, &live, origin)?;
    result.follow_erases(&base, &local, &live, origin)?;
    result.images(&base, &local, &live, &new, verified, (observed, table))?;
    result.keep_edited_layers(&base, &local, &live, &mut touched)?;
    // A changed selection or group link must be reachable, whichever
    // input supplied it. Unchanged, deliberately retired layers can stay.
    let selected = |page: &Page| page.info.as_ref().and_then(|i| i.target(0x1c));
    if let Some(node) = selected(&result) {
        if node != END
            && (selected(&base) != Some(node) || base.layers.get(&node) != result.layers.get(&node))
        {
            touched.insert(node);
        }
    }
    new.extend(live.items.iter().filter_map(|(&id, item)| {
        (matches!(item.value, Value::Group(_)) && !base.items.contains_key(&id)).then_some(id)
    }));
    result.verify(&new, touched)?;
    result.distinct(shared_ranges(
        &result.items,
        &[&base.items, &local.items, &live.items],
    )?)?;
    Some(result)
}

impl<'a> Page<'a> {
    // A move and a deletion both retire the old ID. Verify the successor
    // against that exact predecessor before deciding which erase applies.
    fn follow_erases(
        &mut self,
        base: &Self,
        local: &Self,
        live: &Self,
        origin: Origin,
    ) -> Option<()> {
        let mut moved = None;
        let mut erase = Vec::new();
        for (&id, line) in &self.items {
            let Value::Line(_, _, Some(from)) = line.value else {
                continue;
            };
            let Some((source, other)) = [(local, live), (live, local)]
                .into_iter()
                .find(|(_, p)| !p.items.contains_key(&id))
            else {
                continue;
            };
            let moves = moved
                .get_or_insert_with(|| self.translations(base))
                .as_ref()?;
            let from = moves.predecessor(id, from);
            let (Some(old), Some(mark)) = (base.items.get(&from), other.items.get(&from)) else {
                continue;
            };
            if mark.value != Value::Empty {
                continue;
            }
            match old.value {
                Value::Line(..) if !base.items.contains_key(&id) => {
                    require(
                        source.items.get(&from) == Some(&old.erase(old.header))
                            && *mark == old.erase(mark.header)
                            && moves.verified.get(&from)?.0 == id,
                    )?;
                    // The eraser never saw this concurrent placement. Only
                    // a recheck of an earlier undo can extend the retirement.
                    if origin != Origin::Recheck {
                        continue;
                    }
                }
                // A later checkpoint can already contain either retirement.
                // Only a match against a live predecessor can authorize it.
                Value::Empty if origin == Origin::Recheck => {
                    require(
                        old == mark
                            && source.items.get(&from) == Some(old)
                            && base.items.get(&id).is_none_or(|i| i == line),
                    )?;
                }
                _ => continue,
            }
            erase.push(id);
        }
        for id in erase {
            let pen = self.items.get_mut(&id)?;
            *pen = pen.erase(pen.header);
        }
        Some(())
    }

    fn structure(
        &mut self,
        base: &Self,
        local: &Self,
        table: &Table,
        observed: bool,
        touched: &mut HashSet<Key>,
    ) -> Option<()> {
        require(local.opaque == base.opaque || local.opaque == self.opaque)?;
        require(local.format == base.format || local.format == self.format)?;
        let mut added = Vec::new();
        let existing_trees = self.trees.len();
        for (&id, tree) in &local.trees {
            let old = base.trees.get(&id);
            let head = self.trees.get(&id);
            if old == Some(tree) || head == Some(tree) {
                continue;
            }
            require(old.is_none() && head.is_none() && tree.header[2] == 1)?;
            self.trees.insert(id, *tree);
            added.push(Record::Tree(id));
            touched.insert(id);
        }
        for (&id, node) in &local.layers {
            let old = base.layers.get(&id);
            let head = self.layers.get(&id);
            if old == Some(node) || head == Some(node) {
                continue;
            }
            require(node.header[2] <= 2 && node.extra.is_empty())?;
            let next = if let Some(current) = head {
                // Two independently created layers cannot share one operation ID.
                require(old.is_some())?;
                node.combine(old, current, table, observed)?
            } else {
                require(
                    old.is_none()
                        && (node.target(0x7c).is_none()
                            || self
                                .trees
                                .get_index_of(&id)
                                .is_some_and(|index| index >= existing_trees)),
                )?;
                added.push(Record::Layer(id));
                node.clone()
            };
            if head != Some(&next) {
                self.layers.insert(id, next);
                touched.insert(id);
            }
        }
        if let Some(node) = local
            .info
            .as_ref()
            .filter(|_| local.info != self.info && local.info != base.info)
        {
            require(node.header[2] <= 1)?;
            let next = if let Some(head) = &self.info {
                node.combine(base.info.as_ref(), head, table, observed)?
            } else {
                require(base.info.is_none())?;
                require(node.extra.is_empty())?;
                added.push(Record::Info);
                node.clone()
            };
            next.target(0x1c)?;
            self.info = Some(next);
        }
        if !observed {
            require(base.text.is_none() || local.text.is_some())?
        }
        if let Some(text) = local
            .text
            .as_ref()
            .filter(|_| local.text != self.text && local.text != base.text)
        {
            if self.text.is_none() {
                added.push(Record::Text)
            }
            self.text = Some(text.combine(base.text.as_ref(), self.text.as_ref(), table)?);
        }
        let at = self
            .order
            .iter()
            .position(|r| matches!(r, Record::Item(_)))
            .unwrap_or(self.order.len());
        self.order.splice(at..at, added);
        Some(())
    }
}

// Check the two origin constraints of each operation without recursion.
pub(super) fn acyclic(links: Vec<Links>) -> Option<()> {
    // Appends and forward-only chains already have a valid topological order.
    if links
        .iter()
        .all(|l| (l.left == END || l.left.1 < l.id.1) && (l.right == END || l.right.1 > l.id.1))
    {
        return Some(());
    }
    let mut graph = IndexMap::<Key, (usize, Vec<usize>)>::new();
    for l in links {
        for (from, to) in [(l.left, l.id), (l.id, l.right)] {
            if from == END || to == END {
                continue;
            }
            let dest = graph.entry(to).or_default();
            dest.0 += 1;
            let index = graph.get_index_of(&to)?;
            graph.entry(from).or_default().1.push(index);
        }
    }
    let mut ready: Vec<_> = graph
        .values()
        .enumerate()
        .filter_map(|(i, (n, _))| (*n == 0).then_some(i))
        .collect();
    let mut count = 0;
    while let Some(index) = ready.pop() {
        count += 1;
        for i in std::mem::take(&mut graph[index].1) {
            graph[i].0 -= 1;
            if graph[i].0 == 0 {
                ready.push(i)
            }
        }
    }
    require(count == graph.len())
}

impl<'a> Page<'a> {
    fn parents(&self) -> BTreeMap<Key, Option<Key>> {
        let mut map = BTreeMap::new();
        for item in self.items.values() {
            if let Value::Group(id) = item.value {
                if map.insert(id, Some(item.parent)).is_some() {
                    map.insert(id, None);
                }
            }
        }
        map
    }

    pub(super) fn attached(
        &self,
        targets: impl IntoIterator<Item = Key>,
    ) -> Option<HashMap<Key, bool>> {
        let parents = self.parents();
        let mut seen = HashMap::from([(ROOT, true)]);
        for mut node in targets {
            if seen.contains_key(&node) {
                continue;
            }
            let mut path = HashSet::new();
            while !seen.contains_key(&node) {
                require(path.insert(node))?;
                let Some(parent) = parents.get(&node) else {
                    break;
                };
                require(self.layers.contains_key(&node) && self.trees.contains_key(&node))?;
                node = (*parent)?;
            }
            let live = seen.get(&node).copied().unwrap_or(false);
            seen.extend(path.into_iter().map(|key| (key, live)));
        }
        Some(seen)
    }

    pub(super) fn verify(&self, new: &[Key], mut touched: HashSet<Key>) -> Option<()> {
        if new.is_empty() && touched.is_empty() {
            return Some(());
        }
        let spans = ranges(&self.items)?;
        let mut sequences = BTreeMap::new();
        for id in new {
            let item = self.items.get(id)?;
            touched.insert(item.parent);
            sequences.insert(item.parent, Vec::new());
            if let Value::Group(node) = item.value {
                touched.insert(node);
            }
            for origin in [item.links.left, item.links.right] {
                if origin != END {
                    require(self.items[&covering(&spans, origin)?].parent == item.parent)?
                }
            }
        }
        require(self.attached(touched)?.values().all(|&live| live))?;
        for item in self.items.values() {
            if let Some(sequence) = sequences.get_mut(&item.parent) {
                sequence.push(item.links);
            }
        }
        for sequence in sequences.into_values() {
            acyclic(sequence)?;
        }
        Some(())
    }

    fn anchors(&self, base: &Self, text: Option<&Text>) -> Option<()> {
        let parents = self.parents();
        let mut touched = HashSet::new();
        let mut targets = HashSet::new();
        for (&id, node) in &self.layers {
            let old = base.layers.get(&id);
            if node.target(0x7c).is_none() && old.and_then(|n| n.target(0x7c)).is_none() {
                continue;
            }
            if let Some(parent) = parents.get(&id) {
                require(*parent == Some(self.trees.get(&id)?.parent))?
            }
            if let Some(prev) = old {
                require(base.trees.get(&id) == self.trees.get(&id))?;
                if node.fields.range(0x7c..).eq(prev.fields.range(0x7c..)) {
                    continue;
                }
            }
            require(text.is_some() && node.header[2] == 2 && node.extra.is_empty())?;
            for (&k, r) in node.fields.range(0x7c..) {
                require(r.stamp.1 < LIMIT)?;
                if let Some(old) = old {
                    let previous = old.fields.get(&k)?;
                    require(r.value == previous.value && r.stamp.1 >= previous.stamp.1)?;
                }
            }
            let anchor = node.target(0x7c)?;
            if anchor.0 != 0 || anchor.1 < LIMIT {
                targets.insert(anchor);
            }
            touched.insert(id);
        }
        if let Some(text) = text {
            text.targets(targets, false)?;
        }
        let new: Vec<_> = self
            .items
            .keys()
            .copied()
            .filter(|id| !base.items.contains_key(id))
            .collect();
        self.verify(&new, touched)
    }

    fn infer_undo(&mut self, base: &Self, live: &Self) -> Option<()> {
        let spans = self.input_ranges(&[&base.items, &live.items])?;
        let mut parents = HashSet::new();
        for (&id, item) in &base.items {
            if item.links.deleted != 0 || covering(&spans, id).is_some() {
                continue;
            }
            require(matches!(item.value, Value::Line(..)))?;
            if live.items.contains_key(&id) {
                parents.insert(item.parent);
                self.items.insert(id, item.erase(item.header));
                self.order.push(Record::Item(id));
            }
        }
        self.verify(&[], parents)
    }

    fn merge_items(
        &mut self,
        base: &Self,
        local: &Self,
        live: &Self,
        origin: Origin,
    ) -> Option<Vec<Key>> {
        let before = base.input_ranges(&[&local.items, &live.items])?;
        let current = live.input_ranges(&[&base.items, &local.items])?;
        let mut new = Vec::new();
        let mut gaps = HashSet::new();
        for (&id, item) in &local.items {
            if base.items.get(&id) == Some(item) {
                continue;
            }
            let old = covering(&before, id).map(|k| &base.items[&k]);
            let head = covering(&current, id).map(|k| &live.items[&k]);
            if head == Some(item) {
                continue;
            }
            // Another checkpoint must match the exact pen. This one may
            // predate the pen or contain only the same erase as the live page.
            if origin == Origin::Recheck
                && matches!(item.value, Value::Line(..))
                && (old.is_none() || old == head)
                && head.is_some_and(|h| matches!(h.header[3], 5 | 8) && *h == item.erase(h.header))
            {
                continue;
            }
            let kind = item.header[3];
            require(item.header[2] <= if matches!(kind, 5 | 15) { 2 } else { 1 })?;
            match item.value {
                Value::Opaque(..) | Value::Glyph(_) => return None,
                Value::Image(_) | Value::Group(_) | Value::Line(..) => {
                    require(old.is_none() && head.is_none())?
                }
                Value::Empty if head.is_some() => {
                    // Ranges are evidence only for identities present in the
                    // checkpoint. Keep each surviving peer's exact origins.
                    let mut clock = id.1;
                    while clock < item.end() {
                        let key = covering(&current, (id.0, clock))?;
                        let peer = &live.items[&key];
                        require(peer.parent == item.parent)?;
                        if peer.value != Value::Empty {
                            require(
                                (matches!(peer.value, Value::Line(..) | Value::Group(_))
                                    || (kind == 15 && matches!(peer.value, Value::Image(_))))
                                    && (kind == 8 || kind == peer.header[3])
                                    && base.items.get(&key) == Some(peer),
                            )?;
                            self.items.insert(key, peer.erase(item.header));
                        }
                        clock = peer.end();
                    }
                    continue;
                }
                Value::Empty => {
                    if let Some(old) = old {
                        require(old.parent == item.parent && item.links.deleted == 1)?
                    }
                }
            }
            self.items.insert(id, *item);
            let Links { left, right, .. } = item.links;
            if right != END
                && (kind == 15
                    || (kind == 5
                        && [left, right].iter().any(|k| {
                            local
                                .items
                                .get(k)
                                .is_some_and(|old| old.header[3] == 5 && old.links.deleted == 1)
                        })))
            {
                gaps.insert(id);
            } else {
                self.order.push(Record::Item(id));
            }
            new.push(id);
        }
        if !gaps.is_empty() {
            self.restore_gaps(base, local, live, gaps)?;
        }
        Some(new)
    }

    // Place a replacement at its native origins without rearranging peer
    // records. A tablet can serialize by author, so replay the intervals
    // split by each move instead of using the order in the incoming file.
    fn restore_gaps(
        &mut self,
        base: &Self,
        local: &Self,
        live: &Self,
        gaps: HashSet<Key>,
    ) -> Option<()> {
        let mut split = HashMap::new();
        let mut roots = HashMap::new();
        for key in &gaps {
            let added = &local.items[key];
            let Links { left, right, .. } = added.links;
            let a = if left == END {
                None
            } else {
                Some(local.items.get(&left)?)
            };
            let b = local.items.get(&right)?;
            let mut origins = a.into_iter().chain([b]);
            require(
                origins.clone().all(|x| {
                    // A group or a compact erase is a boundary only at its
                    // explicit ID. It must be the same record on both sides.
                    let paint = matches!(x.header[3], 5 | 15);
                    let stable = x.links.id == right
                        && (matches!(x.value, Value::Group(_))
                            || (paint && matches!(x.value, Value::Empty)))
                        && base.items.get(&right) == Some(x)
                        && live.items.get(&right) == Some(x)
                        && self.items.get(&right) == Some(x);
                    x.parent == added.parent && ((paint && x.links.deleted <= 1) || stable)
                }) && (b.links.left == left || a.is_some_and(|a| a.links.right == right))
                    && origins.any(|x| {
                        x.header[3] == added.header[3]
                            && x.links.deleted == 1
                            && self.items.get(&x.links.id) == Some(x)
                    })
                    && split.insert((left, right), *key).is_none(),
            )?;
            if !gaps.contains(&left) && !gaps.contains(&right) {
                require(roots.insert(right, left).is_none())?;
            }
        }
        // A tablet can reserialize every placement by author and clock.
        // Otherwise keep the shared predecessor or require adjacency.
        let by_author = live
            .items
            .iter()
            .filter(|(_, item)| item.header[3] != 4)
            .map(|(id, _)| id)
            .is_sorted();
        let mut last = HashMap::new();
        let mut before = HashMap::new();
        for (&id, item) in &base.items {
            let prior = last.insert(item.parent, id);
            if roots.contains_key(&id) {
                before.insert(id, prior);
            }
        }
        last.clear();
        let mut ordered = Vec::with_capacity(self.order.len() + gaps.len());
        for &record in &self.order {
            if let Record::Item(id) = record {
                let prior = last.insert(self.items.get(&id)?.parent, id);
                if let Some(&left) = roots.get(&id) {
                    require(
                        prior.unwrap_or(END) == left
                            || before.get(&id) == Some(&prior)
                            || by_author,
                    )?;
                    let mut stack = vec![(left, id)];
                    while let Some((a, b)) = stack.pop() {
                        if let Some(mid) = split.remove(&(a, b)) {
                            stack.push((mid, b));
                            stack.push((a, mid));
                        } else if b != id {
                            ordered.push(Record::Item(b));
                        }
                    }
                }
            }
            ordered.push(record);
        }
        require(split.is_empty())?;
        self.order = ordered;
        Some(())
    }

    fn keep_edited_layers(
        &mut self,
        base: &Self,
        local: &Self,
        live: &Self,
        touched: &mut HashSet<Key>,
    ) -> Option<()> {
        let mut erased = BTreeMap::new();
        for (&id, item) in &base.items {
            if let Value::Group(node) = item.value {
                if self.items.get(&id).is_some_and(|i| i.value == Value::Empty) {
                    require(erased.insert(node, item).is_none())?;
                }
            }
        }
        if erased.is_empty() {
            return Some(());
        }
        let mut parents = self.parents();
        for (side, other) in [(local, live), (live, local)] {
            let fresh: Vec<_> = side
                .items
                .iter()
                .filter_map(|(&id, item)| {
                    (matches!(item.value, Value::Line(..) | Value::Image(_))
                        && !base.items.contains_key(&id)
                        && !other.items.contains_key(&id))
                    .then_some(id)
                })
                .collect();
            side.verify(&fresh, HashSet::new())?;
            let mut seen = HashSet::from([ROOT]);
            for id in fresh {
                let mut node = side.items[&id].parent;
                touched.insert(node);
                while seen.insert(node) {
                    // Follow moves before restoring the old group link.
                    if let Some(next) = parents.get(&node) {
                        node = (*next)?;
                        continue;
                    }
                    let link = *erased.get(&node)?;
                    let key = link.links.id;
                    let tombstone = self.items.get(&key)?;
                    require(
                        side.items.get(&key) == Some(link)
                            && tombstone.links.deleted == 1
                            && tombstone.parent == link.parent,
                    )?;
                    self.items.insert(key, *link);
                    parents.insert(node, Some(link.parent));
                    node = link.parent;
                }
            }
        }
        let mut removed = Vec::new();
        let mut children = BTreeMap::<Key, Vec<&Item>>::new();
        for (&id, item) in &live.items {
            if item.links.deleted != 0 {
                continue;
            }
            children.entry(item.parent).or_default().push(item);
            if let Value::Group(node) = item.value {
                if self.items[&id].links.deleted > 0 && !parents.contains_key(&node) {
                    removed.push(node)
                }
            }
        }
        let mut seen = HashSet::new();
        while let Some(node) = removed.pop() {
            if !seen.insert(node) {
                continue;
            }
            require(base.layers.get(&node) == live.layers.get(&node))?;
            // A move can hide and detach its old parent in the same save.
            if erased.contains_key(&node) {
                touched.remove(&node);
            }
            for &item in children.get(&node).into_iter().flatten() {
                let key = item.links.id;
                if let Value::Group(child) = item.value {
                    if self.items[&key].links.deleted > 0 && parents.contains_key(&child) {
                        continue;
                    }
                    removed.push(child);
                }
                require(base.items.get(&key) == Some(item))?;
            }
        }
        Some(())
    }
}
