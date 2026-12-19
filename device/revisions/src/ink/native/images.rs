//! The revision history proves the asset bytes. The scene must also prove
//! that the filename, registration, and placement describe one new image.
use super::*;

const REGISTRY: Header = [0, 3, 3, 14];

// Most pages contain only ink. Walk their block headers without allocating
// a scene or decoding stroke points. Only a live placement needs an asset.
pub(in crate::ink) fn bindings(ink: &[u8]) -> Option<Vec<String>> {
    let mut data = ink.strip_prefix(HEADER)?;
    let mut slots = None;
    let mut names = Table::new();
    let mut page = Page::default();
    let mut referenced = BTreeSet::new();
    let mut unfamiliar = false;
    let mut remaining = MAX_RECORDS;
    while !data.is_empty() {
        let start = data;
        let (kind, _, body) = block(&mut data)?;
        if !matches!(kind, 14 | 15) {
            unfamiliar |= !matches!(kind, 0..=5 | 7..=10 | 13) || start[4] != 0;
            continue;
        }
        remaining = remaining.checked_sub(1)?;
        if slots.is_none() {
            names = authors(ink)?;
            slots = Some(Slots::new(&names, &names)?);
            names.insert(0, [0; 16]);
        }
        let s = slots.as_ref()?;
        let header = start[4..8].try_into().ok()?;
        if kind == 14 {
            page.images
                .push(Registry::read(header, body, s, &mut remaining)?);
        } else {
            match Item::read(header, body, s)?.0.value {
                Value::Image(p) => {
                    referenced.insert(p.id);
                }
                Value::Opaque(_, asset) => {
                    unfamiliar = true;
                    referenced.extend(asset);
                }
                _ => (),
            }
        }
    }
    // A future value can refer to an old registration from an otherwise
    // familiar frame. When a registration appears unused, inspect all
    // such frames before allowing the caller to release its asset.
    if !unfamiliar && page.images.iter().map(Registry::records).sum::<usize>() > referenced.len() {
        unfamiliar = Page::read(ink, slots.as_ref()?).is_none_or(|p| p.opaque_bytes());
    }
    if referenced.is_empty() && !unfamiliar {
        return Some(Vec::new());
    }
    page.images = Registry::file(page.images, &names)?;
    let entries = page.registry()?;
    if unfamiliar {
        referenced.extend(entries.keys().copied());
    }
    referenced
        .into_iter()
        .map(|id| {
            require(id != [0; 16])?;
            let name = entries.get(&id)?.2.name;
            valid_name(name).then(|| name.to_owned())
        })
        .collect()
}

fn valid_name(name: &str) -> bool {
    !name.is_empty() && !matches!(name, "." | "..") && !name.contains(['/', '\\', '\0'])
}

#[derive(Clone, Copy, PartialEq)]
struct Entry<'a> {
    id: Uuid,
    name: &'a str,
    filename: Register<'a>,
    flags: Register<'a>,
}

#[derive(Clone, PartialEq)]
pub(super) struct Registry<'a> {
    header: Header,
    entries: Vec<Entry<'a>>,
    extra: &'a [u8],
}

fn bytes<'a>(b: &mut &'a [u8], code: u8, s: &Slots) -> Option<Register<'a>> {
    let mut data = sub(b, code)?;
    let r = Register::read(&mut data, s, 0x2c)?;
    require(data.is_empty())?;
    Some(r)
}

impl<'a> Registry<'a> {
    pub(super) fn keep_linked(&mut self, ids: &HashSet<Uuid>) {
        self.entries.retain(|e| ids.contains(&e.id));
    }

    pub(super) fn records(&self) -> usize {
        self.entries.len()
    }
    pub(super) fn read(
        header: Header,
        mut b: &'a [u8],
        s: &Slots,
        remaining: &mut usize,
    ) -> Option<Self> {
        let mut body = sub(&mut b, 0x1c)?;
        let mut entries = Vec::new();
        for _ in 0..count(&mut body, remaining)? {
            let mut data = sub(&mut body, 0x0c)?;
            let id = data.split_off(..16)?.try_into().ok()?;
            let filename = bytes(&mut data, 0x1c, s)?;
            let Field::Raw(raw) = filename.value else {
                return None;
            };
            let mut label = &raw[5..];
            let name = string(&mut label)?;
            let flags = bytes(&mut data, 0x2c, s)?;
            require(data.is_empty() && label.is_empty())?;
            entries.push(Entry {
                id,
                name,
                filename,
                flags,
            });
        }
        require(body.is_empty())?;
        Some(Self {
            header,
            entries,
            extra: b,
        })
    }
    pub(super) fn write(&self, w: &mut Writer) {
        w.frame(&self.header, |w| {
            w.sub(0x1c, |w| {
                w.var(self.entries.len() as u64);
                for e in &self.entries {
                    w.sub(0x0c, |w| {
                        w.data.extend(e.id);
                        w.sub(0x1c, |w| e.filename.write(w));
                        w.sub(0x2c, |w| e.flags.write(w));
                    })
                }
            });
            w.data.extend(self.extra);
        })
    }
}

#[derive(Clone, Copy, PartialEq)]
pub(super) struct Placement<'a> {
    stamp: Key,
    id: Uuid,
    time: Key,
    geometry: &'a [u8],
    origin: Option<Key>,
}

impl<'a> Placement<'a> {
    pub(super) fn read(b: &mut &'a [u8], s: &Slots, unbound: &mut Option<Slot>) -> Option<Self> {
        tag(b, 7)?;
        let mut reg = sub(b, 0x1c)?;
        let (stamp, missing) = s.stamp(&mut reg, 0x1f)?;
        let id = sub(&mut reg, 0x2c)?.try_into().ok()?;
        let (time, other) = s.stamp(b, 0x2f)?;
        require(reg.is_empty() && missing == other)?;
        let geometry = *b;
        sub(b, 0x3c)?;
        sub(b, 0x4c)?;
        let item = Self {
            stamp,
            id,
            time,
            geometry: &geometry[..geometry.len() - b.len()],
            origin: if let Some(key) = crate::codec::image_origin(b).ok()? {
                let (id, None) = s.resolve(key)? else {
                    return None;
                };
                Some(id)
            } else {
                None
            },
        };
        item.check_mesh()?;
        if let Some(slot) = missing {
            require(item.origin?.0 != 0 && id != [0; 16])?;
            item.verify()?;
            *unbound = Some(slot);
        }
        Some(item)
    }
    pub(super) fn write(&self, w: &mut Writer) {
        w.data.push(7);
        w.sub(0x1c, |w| {
            w.key(0x1f, self.stamp);
            w.sub(0x2c, |w| w.data.extend(self.id));
        });
        w.key(0x2f, self.time);
        w.data.extend(self.geometry);
        if let Some(origin) = self.origin {
            w.key(0x5f, origin);
        }
    }
    fn verify(&self) -> Option<()> {
        let mut b = self.geometry;
        let mut vertices = sub(&mut b, 0x3c)?;
        require(var(&mut vertices)? == 16)?;
        for _ in 0..16 {
            require(f32::from_bits(number(&mut vertices)?).is_finite())?;
        }
        let mut indices = sub(&mut b, 0x4c)?;
        require(var(&mut indices)? == 6)?;
        for i in [0, 1, 2, 2, 3, 0] {
            require(number(&mut indices)? == i)?;
        }
        require(vertices.is_empty() && indices.is_empty() && b.is_empty())
    }
}

type Registration<'a> = (Header, &'a [u8], Entry<'a>);
type Entries<'a> = IndexMap<Uuid, Registration<'a>>;

fn verified_entry((header, extra, e): &Registration, verified: &HashSet<&str>) -> Option<()> {
    require(
        *header == REGISTRY
            && extra.is_empty()
            && e.id != [0; 16]
            && rectangle(e.flags.value).is_some(),
    )?;
    let (name, ext) = e.name.rsplit_once('.')?;
    require(matches!(ext, "png" | "jpg" | "jpeg") && verified.contains(e.name))?;
    require(name == uuid_string(uuid(e.id)))
}

// New registrations with no surviving placement need proof from their
// own insert revision. Keep only their stamps and candidate tombstones,
// in the same author slots as the merge. Never retain the prior pages.
#[derive(Default)]
pub(crate) struct PhotoErases {
    table: Table,
    pending: BTreeMap<String, (Uuid, Key, Key)>,
    erased: HashMap<Key, (Key, Links)>,
}

impl PhotoErases {
    #[cfg(test)]
    pub(crate) fn check(&mut self, bytes: &[u8], names: &[String]) -> Option<()> {
        let prior = Page::read(bytes, &Slots::new(&authors(bytes)?, &self.table)?)?;
        prior.distinct(ranges(&prior.items)?)?;
        let registry = prior.registry()?;
        let files = names.iter().map(String::as_str).collect();
        let ids = names
            .iter()
            .map(|name| self.pending.get(name).map(|r| r.0))
            .collect::<Option<_>>()?;
        let placements = prior.placements(&ids);
        for name in names {
            let &(id, filename, flags) = self.pending.get(name)?;
            let entry = registry.get(&id)?;
            verified_entry(entry, &files)?;
            let e = entry.2;
            require(e.name == name && e.filename.stamp == filename && e.flags.stamp == flags)?;
            let items = placements.get(&id)?;
            require(items.len() == 1)?;
            let (key, item) = items.iter().next()?;
            let Value::Image(p) = item.value else {
                return None;
            };
            p.verify()?;
            require(
                item.header == [0, 2, 2, 15]
                    && p.time == *key
                    && p.origin.is_none()
                    && item.links.right == END
                    && self.erased.remove(key)
                        == Some((item.parent, item.erase(item.header).links)),
            )?;
        }
        Some(())
    }
}

impl<'a> Page<'a> {
    fn registry(&self) -> Option<Entries<'a>> {
        require(!self.opaque.iter().any(|r| matches!(r, Opaque::Raw(_))))?;
        let mut entries = IndexMap::new();
        let mut names = HashSet::new();
        for r in &self.images {
            for &e in &r.entries {
                require(
                    names.insert(e.name.to_lowercase())
                        && entries.insert(e.id, (r.header, r.extra, e)).is_none(),
                )?;
            }
        }
        Some(entries)
    }

    // One file can have several live placements. Compare all of them by
    // item identity so an unchanged sibling never stands in for a move.
    fn placements(&self, affected: &HashSet<Uuid>) -> HashMap<Uuid, HashMap<Key, &Item<'a>>> {
        let mut placed = HashMap::new();
        for (&id, item) in &self.items {
            if let Value::Image(p) = item.value {
                if affected.contains(&p.id) {
                    placed
                        .entry(p.id)
                        .or_insert_with(HashMap::new)
                        .insert(id, item);
                }
            }
        }
        placed
    }

    pub(super) fn images(
        &mut self,
        base: &Self,
        local: &Self,
        live_page: &Self,
        new: &[Key],
        (verified, mut proof): (&[String], Option<&mut PhotoErases>),
        (observed, table): (bool, &Table),
    ) -> Option<()> {
        let mut placed = HashSet::new();
        for id in new {
            let item = &self.items[id];
            if let Value::Image(p) = item.value {
                let links = item.links;
                require(
                    item.header == [0, 2, 2, 15]
                        && id.0 != 0
                        // merge_items has verified any interior replacement gap.
                        && (links.right == END || (!observed && p.time == *id))
                        && (links.left == END || links.left.1 < id.1),
                )?;
                p.verify()?;
                placed.insert(p.id);
            }
        }
        // An erase must name the original placement exactly. No inference
        // from a missing block or two visually similar photographs.
        let mut erased = HashSet::new();
        let mut origins = HashMap::new();
        for (id, item) in &local.items {
            if item.header[3] != 15
                || item.value != Value::Empty
                || base.items.get(id) == Some(item)
            {
                continue;
            }
            let Some(old) = base.items.get(id) else {
                // Insert then drag, or drag twice offline. A placement born
                // and retired on the same writer cannot erase a peer's image.
                require(
                    id.0 != 0
                        && item.header == [0, 2, 2, 15]
                        && item.links.deleted == 1
                        && live_page.items.get(id).is_none_or(|prior| prior == item),
                )?;
                continue;
            };
            let Value::Image(p) = old.value else {
                return None;
            };
            let current = live_page.items.get(id)?;
            require(
                old.header == [0, 2, 2, 15]
                    && old.erase(old.header) == *item
                    && (old == current || item == current),
            )?;
            p.verify()?;
            erased.insert(p.id);
            // A tablet move may still name the first placement. Never
            // infer a native predecessor from an ambiguous lineage.
            origins
                .entry((p.id, old.parent, p.stamp, p.origin.unwrap_or(*id)))
                .and_modify(|source| *source = None)
                .or_insert(Some(*id));
        }
        // An unbound image can only keep the same verified registration.
        let mut pinned = self
            .unbound
            .keys()
            .filter_map(|id| match self.items[id].value {
                Value::Image(p) => Some(p.id),
                _ => None,
            })
            .peekable();
        if pinned.peek().is_none()
            && placed.is_empty()
            && erased.is_empty()
            && (local.images == self.images || local.images == base.images)
        {
            return Some(());
        }
        let verified: HashSet<_> = verified.iter().map(String::as_str).collect();
        let old = base.registry()?;
        let live = self.registry()?;
        let incoming = local.registry()?;
        for id in pinned {
            let binding = old.get(&id)?;
            require(
                incoming.get(&id) == Some(binding)
                    && live.get(&id) == Some(binding)
                    && verified.contains(binding.2.name),
            )?;
        }
        require(old.keys().all(|id| incoming.contains_key(id)))?;
        for (i, block) in local.images.iter().enumerate() {
            if block.entries.is_empty() || !block.extra.is_empty() {
                require(base.images.get(i) == Some(block) || self.images.get(i) == Some(block))?;
            }
        }
        let affected = placed.union(&erased).copied().collect();
        let prior = base.placements(&affected);
        let current = live_page.placements(&affected);
        let next = local.placements(&affected);
        for id in affected {
            if let Some(binding) = old.get(&id) {
                require(live.get(&id) == Some(binding) && incoming.get(&id) == Some(binding))?;
                if current.get(&id) == next.get(&id) {
                    continue;
                }
                if current.get(&id) != prior.get(&id) {
                    // The file can appear several times. Two writers can edit
                    // separate placements if each preserves the other's input.
                    // A missing item is not a verified erase.
                    require(!observed && current.contains_key(&id) && next.contains_key(&id))?;
                    for (key, &item) in prior.get(&id)? {
                        let a = local.items.get(key)?;
                        let b = live_page.items.get(key)?;
                        let other = if a == item {
                            b
                        } else {
                            require(b == item)?;
                            a
                        };
                        require(other == item || *other == item.erase(item.header))?;
                    }
                }
                if !placed.remove(&id) {
                    continue;
                }
                verified_entry(binding, &verified)?;
            } else {
                // Never activate an existing orphan with a fresh registration.
                require(
                    !erased.contains(&id) && !prior.contains_key(&id) && !current.contains_key(&id),
                )?;
                if next.get(&id)?.len() == 1 {
                    continue;
                }
            }
            // Browser moves, copies and Undo all append fresh items. Their
            // shared UUID stamp identifies the file, not the erased item.
            // Exact tombstones were checked independently above.
            require(!observed)?;
            for (&key, item) in next.get(&id)? {
                if base.items.contains_key(&key) {
                    continue;
                }
                let Value::Image(p) = item.value else {
                    return None;
                };
                require(p.time == key)?;
                if let Some(origin) = p.origin {
                    let from = origins.remove(&(id, item.parent, p.stamp, origin))??;
                    require(key.1 > from.1)?;
                }
            }
        }
        let names: HashSet<_> = old
            .values()
            .chain(live.values())
            .map(|(_, _, e)| e.name.to_lowercase())
            .collect();
        let mut added = Vec::new();
        for (&id, r) in &incoming {
            if old.get(&id) == Some(r) || live.get(&id) == Some(r) {
                continue;
            }
            let e = r.2;
            require(!old.contains_key(&id) && !live.contains_key(&id) && !names.contains(e.name))?;
            verified_entry(r, &verified)?;
            if !placed.remove(&id) {
                proof
                    .as_mut()?
                    .pending
                    .insert(e.name.to_owned(), (id, e.filename.stamp, e.flags.stamp));
            }
            added.push(e);
        }
        require(placed.is_empty())?;
        if let Some(proof) = proof.filter(|p| !p.pending.is_empty()) {
            // A newly registered name must never activate an orphan. Its
            // original placement must be a fresh, exact erase on this writer.
            let ids = proof.pending.values().map(|entry| entry.0).collect();
            require(
                base.placements(&ids).is_empty()
                    && live_page.placements(&ids).is_empty()
                    && self.placements(&ids).is_empty(),
            )?;
            proof.table = table.clone();
            for key in new {
                let item = &self.items[key];
                if item.header == [0, 2, 2, 15]
                    && item.value == Value::Empty
                    && !base.items.contains_key(key)
                    && !live_page.items.contains_key(key)
                    && local.items.get(key) == Some(item)
                {
                    proof.erased.insert(*key, (item.parent, item.links));
                }
            }
            require(proof.erased.len() >= proof.pending.len())?;
        }
        if added.is_empty() {
            return Some(());
        }
        if self.images.is_empty() {
            let at = self
                .order
                .iter()
                .position(|r| matches!(r, Record::Item(_)))
                .unwrap_or(self.order.len());
            self.order.insert(at, Record::Images(0));
            self.images.push(Registry {
                header: REGISTRY,
                entries: added,
                extra: &[],
            });
        } else {
            self.images
                .iter_mut()
                .find(|r| r.header == REGISTRY && r.extra.is_empty())?
                .entries
                .extend(added);
        }
        Some(())
    }
}

impl Placement<'_> {
    pub(super) fn asset(&self) -> Uuid {
        self.id
    }

    pub(super) fn origin(&self) -> Option<Key> {
        self.origin
    }

    // Preserve arbitrary native meshes, including cropped placements. Bounds
    // are checked on the encoded counts before walking either array.
    fn check_mesh(&self) -> Option<()> {
        let mut bytes = self.geometry;
        let mut vertices = sub(&mut bytes, 0x3c)?;
        let floats = usize::try_from(var(&mut vertices)?).ok()?;
        require(
            floats >= 12 && floats.is_multiple_of(4) && vertices.len() == floats.checked_mul(4)?,
        )?;
        while !vertices.is_empty() {
            require(f32::from_bits(number(&mut vertices)?).is_finite())?;
        }
        let mut indices = sub(&mut bytes, 0x4c)?;
        let count = usize::try_from(var(&mut indices)?).ok()?;
        require(count != 0 && count.is_multiple_of(3) && indices.len() == count.checked_mul(4)?)?;
        while !indices.is_empty() {
            require((number(&mut indices)? as usize) < floats / 4)?;
        }
        require(bytes.is_empty() && self.id != [0; 16])
    }
}

// The second register is an optional signed rectangle. Keep its exact
// x/y/width/height bytes; converting to a Qt right/bottom edge and back
// introduces an off-by-one for inclusive coordinates.
fn rectangle(value: Field<'_>) -> Option<()> {
    let Field::Raw(mut b) = value else {
        return None;
    };
    let mut body = sub(&mut b, 0x2c)?;
    require(b.is_empty())?;
    tag(&mut body, 0x11)?;
    match body.split_off_first()? {
        0 => (),
        1 => {
            for key in [0x24, 0x34, 0x44, 0x54] {
                tag(&mut body, key)?;
                number(&mut body)?;
            }
        }
        _ => return None,
    }
    require(body.is_empty())
}

impl<'a> Registry<'a> {
    pub(super) fn has_extra(&self) -> bool {
        !self.extra.is_empty()
    }

    pub(super) fn file(all: Vec<Self>, table: &Table) -> Option<Vec<Self>> {
        Self::resolve(all, table, true)
    }

    pub(super) fn join(all: Vec<Self>, table: &Table) -> Option<Vec<Self>> {
        Self::resolve(all, table, false)
    }

    fn resolve(all: Vec<Self>, table: &Table, same_file: bool) -> Option<Vec<Self>> {
        let mut sources = all.into_iter();
        let Some(mut result) = sources.next() else {
            return Some(Vec::new());
        };
        let mut entries = BTreeMap::<Uuid, Entry>::new();
        let mut conflicts = changes::Conflicts::default();
        let first = std::mem::take(&mut result.entries);
        let mut rows = vec![first];
        for r in sources {
            require(r.extra == result.extra && r.header[0] == result.header[0])?;
            result.header = result.header.max(r.header);
            rows.push(r.entries);
        }
        // A native frame is a dictionary. Duplicate UUIDs within one
        // frame take the last physical row, even if its stamps are older.
        // Only then do the independent frame dictionaries compete by stamp.
        for e in rows.into_iter().flat_map(|frame| {
            frame
                .into_iter()
                .map(|e| (e.id, e))
                .collect::<BTreeMap<_, _>>()
                .into_values()
        }) {
            require(e.id != [0; 16] && valid_name(e.name))?;
            rectangle(e.flags.value)?;
            if let Some(old) = entries.get_mut(&e.id) {
                // Within one file native equal-stamp ties use the last
                // physical frame. Independent files have no such ordering.
                if same_file && old.filename.stamp == e.filename.stamp {
                    old.filename = e.filename;
                    old.name = e.name;
                } else if conflicts.update((e.id, false), &mut old.filename, e.filename, table) {
                    old.name = e.name;
                }
                if same_file && old.flags.stamp == e.flags.stamp {
                    old.flags = e.flags;
                } else {
                    conflicts.update((e.id, true), &mut old.flags, e.flags, table);
                }
            } else {
                entries.insert(e.id, e);
            }
        }
        conflicts.resolved()?;
        result.entries = entries.into_values().collect();
        Some(vec![result])
    }
}

impl Placement<'_> {
    pub(super) fn copy(mut self, id: Key) -> Self {
        self.time = id;
        self.origin = None;
        self
    }

    pub(super) fn rebind_origin(&mut self, map: impl FnOnce(Key) -> Key) {
        self.origin = self.origin.map(map);
    }
}

impl<'a> Page<'a> {
    // Check the full observation before extracting sparse native edits.
    // A registration delivered concurrently on a different device cannot
    // supply a missing binding in an unrelated source image.
    pub(super) fn source_placements(&self) -> Option<()> {
        let ids = self
            .images
            .iter()
            .flat_map(|r| r.entries.iter().map(|e| e.id))
            .collect::<HashSet<_>>();
        require(self.items.values().all(|item| match item.value {
            Value::Image(p) => ids.contains(&p.id),
            Value::Opaque(_, Some(id)) => ids.contains(&id),
            _ => true,
        }))
    }

    pub(super) fn verify_placements(&self) -> Option<()> {
        self.registry()?;
        self.source_placements()
    }

    pub(super) fn restore_images(
        &mut self,
        target: &Self,
        restore: &mut changes::Restore,
    ) -> Option<()> {
        let current = self.registry()?;
        let desired = target.registry()?;
        let mut added = Vec::new();
        for (&id, &(_, _, mut entry)) in &desired {
            if current.contains_key(&id) {
                let old = self
                    .images
                    .iter_mut()
                    .flat_map(|r| r.entries.iter_mut())
                    .find(|e| e.id == id)?;
                if old.filename.value != entry.filename.value {
                    old.name = entry.name;
                    old.filename = Register {
                        stamp: restore.next()?,
                        value: entry.filename.value,
                    };
                }
                if old.flags.value != entry.flags.value {
                    old.flags = Register {
                        stamp: restore.next()?,
                        value: entry.flags.value,
                    };
                }
            } else {
                entry.filename.stamp = restore.next()?;
                entry.flags.stamp = restore.next()?;
                added.push(entry);
            }
        }
        if !added.is_empty() {
            if let Some(registry) = self.images.first_mut() {
                require(registry.extra.is_empty())?;
                registry.entries.extend(added);
            } else {
                self.order.push(Record::Images(0));
                self.images.push(Registry {
                    header: REGISTRY,
                    entries: added,
                    extra: &[],
                });
            }
        }
        Some(())
    }
}
