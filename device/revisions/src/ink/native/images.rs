//! The revision history proves the asset bytes. The scene must also prove
//! that the filename, registration, and placement describe one new image.
use super::*;

const REGISTRY: Header = [0, 3, 3, 14];

// Most pages contain only ink. Walk their block headers without allocating
// a scene or decoding stroke points. Only a live placement needs an asset.
pub(in crate::ink) fn bindings(ink: &[u8]) -> Option<Vec<String>> {
    let mut data = ink.strip_prefix(HEADER)?;
    let mut slots = None;
    let mut page = Page::default();
    let mut referenced = HashSet::new();
    let mut remaining = MAX_RECORDS;
    while !data.is_empty() {
        let start = data;
        let (kind, _, body) = block(&mut data)?;
        if !matches!(kind, 14 | 15) {
            continue;
        }
        remaining = remaining.checked_sub(1)?;
        if slots.is_none() {
            let table = authors(ink)?;
            slots = Some(Slots::new(&table, &table)?);
        }
        let s = slots.as_ref()?;
        let header = start[4..8].try_into().ok()?;
        if kind == 14 {
            page.images
                .push(Registry::read(header, body, s, &mut remaining)?);
        } else if let Value::Image(p) = Item::read(header, body, s)?.0.value {
            referenced.insert(p.id);
        }
    }
    if referenced.is_empty() {
        return Some(Vec::new());
    }
    let entries = page.registry()?;
    referenced
        .into_iter()
        .map(|id| {
            require(id != [0; 16])?;
            Some(entries.get(&id)?.2.name.to_owned())
        })
        .collect()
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
    pub(super) fn read(b: &mut &'a [u8], s: &Slots, unbound: &mut Option<u8>) -> Option<Self> {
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
            origin: if b.is_empty() {
                None
            } else {
                Some(s.key(b, 0x5f)?)
            },
        };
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
            && e.flags.value == Field::Raw(&[0x2c, 2, 0, 0, 0, 17, 0]),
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
    pub(crate) fn names(&self) -> impl Iterator<Item = &str> {
        self.pending.keys().map(String::as_str)
    }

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
