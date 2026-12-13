use super::*;

// An independent addition on a clone can reuse the same author and clock.
// Before adoption the branch still has raw IDs. The live alias must match the
// last incorporated source exactly, including its parent and sequence origins.
pub(super) fn align<'a>(
    base: &mut Page<'a>,
    local: &mut Page<'a>,
    live: &Page,
    table: &mut Table,
    origin: Origin,
    aliases: &mut Vec<Portable>,
) -> Option<()> {
    use sha2::{Digest, Sha256};
    let Origin::Replica {
        scope,
        raw,
        bare,
        previous,
    } = origin
    else {
        return Some(());
    };
    let proof = match previous {
        Some(data) => Some(Page::read(data, &Slots::new(&authors(data)?, table)?)?),
        None => None,
    };
    // The same native line can arrive from any number of cloned tablets.
    // Reuse its exact slot, and share that slot across noncolliding clocks.
    let mut slots: BTreeMap<_, _> = table.iter().map(|(&slot, &name)| (name, slot)).collect();
    let mut names = BTreeMap::new();
    let has_aliases = table.values().any(|name| name[7] >> 4 == 8);
    let current = ranges(&live.items)?;
    let before = ranges(&base.items)?;
    let mut mapped = BTreeMap::new();
    let mut variant = |id: Key, pen: Option<Pen>, fresh: bool| -> Option<Key> {
        let author = *table.get(&id.0)?;
        let mut erased = Vec::new();
        let mut vacant = None;
        let mut occupied = false;
        for n in 0..=u8::MAX {
            let name = *names.entry((id.0, n)).or_insert_with(|| {
                if n == 0 {
                    return author;
                }
                let digest = Sha256::new()
                    .chain_update(scope)
                    .chain_update(author)
                    .chain_update([n])
                    .finalize();
                let mut name: Uuid = digest[..16].try_into().unwrap();
                name[7] = name[7] & 15 | 128;
                name[8] = name[8] & 63 | 128;
                name
            });
            let Some(&slot) = slots.get(&name) else {
                // An empty original slot alongside a surviving alias is an
                // Undo, not an invitation to put the original mark back.
                require(!occupied || vacant != Some(id))?;
                if !fresh {
                    return match erased.as_slice() {
                        [] if vacant == Some(id) => Some(id),
                        [only] => Some(*only),
                        _ => None,
                    };
                }
                require(erased.is_empty())?;
                if vacant.is_some() {
                    return vacant;
                }
                let slot = (1..=255).find(|s| !table.contains_key(s))?;
                table.insert(slot, name);
                slots.insert(name, slot);
                return Some((slot, id.1));
            };
            let key = (slot, id.1);
            if key != id && covering(&before, key).is_some() {
                continue;
            }
            if covering(&current, key).is_none() {
                vacant.get_or_insert(key);
                continue;
            }
            occupied = true;
            match live.items.get(&key)?.value {
                Value::Line(other, ..) if pen == Some(other) => return Some(key),
                Value::Empty => erased.push(key),
                Value::Line(..) => {}
                _ => return None,
            }
        }
        None
    };
    if raw {
        for (&id, item) in &base.items {
            if id.0 == 0 || !matches!(item.header[3], 5 | 8) || live.items.get(&id) == Some(item) {
                continue;
            }
            let pen = match item.value {
                Value::Line(p, ..) => Some(p),
                Value::Empty => None,
                _ => continue,
            };
            let prior = variant(id, pen, false)?;
            if prior != id {
                mapped.insert(id, prior);
            }
        }
    }
    for (&id, item) in &local.items {
        let peer = live.items.get(&id);
        if Some(item) == peer || covering(&before, id).is_some() {
            continue;
        }
        let item = if item.value == Value::Empty
            && matches!(peer.map(|p| p.value), Some(Value::Line(..)))
        {
            let mark = proof.as_ref()?.items.get(&id)?;
            require(matches!(item.header[3], 5 | 8) && mark.erase(item.header) == *item)?;
            mark
        } else {
            item
        };
        let Value::Line(pen, time, moved) = item.value else {
            continue;
        };
        match peer.map(|p| (p.value, p.parent)) {
            Some((Value::Line(other, clock, None), parent)) => {
                require(
                    id.0 != 0
                        && pen != other
                        && time == id
                        && clock == id
                        && moved.is_none()
                        && item.parent == parent
                        && base.layers.contains_key(&parent),
                )?;
            }
            // Undo can drop the original record or leave a tombstone. Either
            // way, another tablet can still send the surviving aliased pen.
            None | Some((Value::Empty, _)) if has_aliases && id.0 != 0 => {}
            _ => continue,
        }
        let prior = variant(id, Some(pen), true)?;
        if prior != id {
            mapped.insert(id, prior);
        }
    }
    if mapped.is_empty() {
        return Some(());
    }
    require(bare)?;
    for page in [&*base, &*local, live].into_iter().chain(proof.as_ref()) {
        require(
            page.unbound.is_empty()
                && page.text.is_none()
                && page.images.is_empty()
                && page
                    .opaque
                    .iter()
                    .all(|o| matches!(o, Opaque::Migration(..))),
        )?;
        require(
            page.items
                .values()
                .all(|i| matches!(i.value, Value::Group(_) | Value::Line(..) | Value::Empty)),
        )?;
        page.distinct(ranges(&page.items)?)?;
    }
    let rename = |k: Key| mapped.get(&k).copied().unwrap_or(k);
    for page in [&mut *base, &mut *local] {
        // Only the live page's record order is emitted. The merge reads the
        // other two item maps and appends any new records in their input order.
        for mut item in std::mem::take(&mut page.items).into_values() {
            let l = &mut item.links;
            require(l.deleted <= 1)?;
            l.id = rename(l.id);
            l.left = rename(l.left);
            l.right = rename(l.right);
            if let Value::Line(_, time, moved) = &mut item.value {
                *time = rename(*time);
                *moved = moved.map(rename);
            }
            require(page.items.insert(l.id, item).is_none())?;
        }
    }
    for id in mapped.values() {
        let Some(peer) = live.items.get(id) else {
            if matches!(local.items.get(id)?.value, Value::Line(..)) {
                aliases.push((uuid(table[&id.0]), id.1));
            }
            continue;
        };
        if let Some(old) = base.items.get(id) {
            require(old == peer || old.erase(peer.header) == *peer)?;
        } else {
            require(local.items.get(id) == Some(peer))?;
        }
    }
    Some(())
}
