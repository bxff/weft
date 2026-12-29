//! Rebuild the public view of one materialized v6 page. Never export a
//! private checkpoint, a detached layer, or an obsolete image registration.
//! Empty sequence entries must survive so peers can address the same gaps.
use super::*;

#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn guest_ink(bytes: &[u8]) -> Result<Vec<u8>, String> {
    project(bytes).ok_or_else(|| "Unshareable native page".into())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn guest_assets(bytes: &[u8]) -> Result<Vec<String>, String> {
    images::bindings(bytes).ok_or_else(|| "Invalid image reference".into())
}

fn project(bytes: &[u8]) -> Option<Vec<u8>> {
    let names = authors(bytes)?;
    let page = Page::read(bytes, &Slots::new(&names, &names)?)?;
    export(names, page, bytes.len())
}

// A one-shot picture never accepts updates addressed to its marks. Only
// copy an entirely visible scene whose erased rows are unreferenced gaps.
#[cfg(any(test, target_arch = "wasm32"))]
pub(crate) fn recovered_preview(bytes: &[u8]) -> Option<Vec<u8>> {
    changes::recovered_pen(bytes)?;
    let mut names = authors(bytes)?;
    let mut page = Page::read(bytes, &Slots::new(&names, &names)?)?;
    require(
        page.images.is_empty() && page.text.iter().all(|t| t.deleted_spans().next().is_none()),
    )?;
    require(
        page.attached(
            page.layers
                .keys()
                .copied()
                .chain(page.items.values().map(|i| i.parent)),
        )?
        .values()
        .all(|&live| live),
    )?;
    let mut order = page.display_order(&names)?;
    let mut moved = None;
    for (&id, item) in &mut page.items {
        match item.value {
            Value::Line(pen, time, origin) if time == id && id.0 != 0 => {
                if let Some(old) = origin {
                    require(page.layers.contains_key(&old) && moved.replace(old).is_none())?;
                }
                item.value = Value::Line(pen, id, None);
            }
            Value::Empty if item.header[3] == 5 && item.links.deleted == 1 => (),
            Value::Group(_) => (),
            _ => return None,
        }
    }
    page.items.retain(|_, item| item.value != Value::Empty);
    order.retain(|id| page.items.contains_key(id));
    page.order
        .retain(|r| !matches!(r, Record::Item(id) if !page.items.contains_key(id)));
    for item in page.items.values() {
        for edge in [item.links.left, item.links.right] {
            require(edge == END || page.items.get(&edge)?.parent == item.parent)?;
        }
    }
    // A portable ID is its author UUID and clock. Fresh names in the same
    // order retain layer and pen ordering without exporting old identities.
    let mut used: HashSet<_> = names.values().copied().collect();
    let mut fresh = Vec::with_capacity(names.len());
    for _ in 0..names.len() {
        let name = crate::random::<16>().ok()?;
        require(name != [0; 16] && used.insert(name))?;
        fresh.push(name);
    }
    fresh.sort_unstable();
    let mut slots: Vec<_> = names.values_mut().collect();
    slots.sort_unstable_by_key(|v| **v);
    for (slot, name) in slots.into_iter().zip(fresh) {
        *slot = name;
    }
    let picture = export(names.clone(), page.clone(), bytes.len())?;
    let check = aligned(Some(&picture), &names)?;
    require(
        check.display_order(&names)? == order
            && check.items == page.items
            && check.layers == page.layers
            && check.trees == page.trees
            && check.text == page.text
            && check.info == page.info,
    )?;
    Some(picture)
}

fn export(names: Table, mut page: Page<'_>, size: usize) -> Option<Vec<u8>> {
    require(!page.opaque_bytes() && page.unbound.is_empty())?;
    // A legacy compact erase can overlap a layer membership. The index
    // used to associate overlays is approximate for such pages and must
    // never replace a physical interval in a serialized publication.
    page.distinct(ranges(&page.items)?)?;
    let attached = page.attached(
        page.layers
            .keys()
            .copied()
            .chain(page.items.values().map(|item| item.parent)),
    )?;
    let live = |key: &Key| attached.get(key) == Some(&true);
    // Silently exposing hidden ink would be a disclosure. Dropping the
    // layer would break editable shapes bound to those same native IDs.
    for (&id, layer) in &page.layers {
        if live(&id) {
            require(matches!(
                layer.fields.get(&0x3c)?.value,
                Field::Raw([0x21, 1])
            ))?;
        }
    }
    page.items.retain(|_, item| live(&item.parent));
    page.layers.retain(|id, _| live(id));
    page.trees.retain(|id, _| live(id));
    let linked = page
        .items
        .values()
        .filter_map(|item| match item.value {
            Value::Image(photo) => Some(photo.asset()),
            _ => None,
        })
        .collect();
    for registry in &mut page.images {
        registry.keep_linked(&linked);
    }
    // Clear device-local counters. Rebuild the author table from the
    // remaining records only. The migration frame has a raw timestamp so
    // account for its slot separately before Page::write tracks the rest.
    let mut retained = Table::new();
    for entry in &page.opaque {
        if let Opaque::Migration(_, (slot, _), _) = entry {
            if *slot != 0 {
                retained.insert(*slot, *names.get(slot)?);
            }
        }
    }
    let mut header = Writer::default();
    header.frame(&[0, 1, 1, 9], |w| {
        w.var(retained.len() as u64);
        for (slot, name) in &retained {
            w.sub(12, |w| {
                w.data.push(16);
                w.data.extend(name);
                w.data.extend(slot.to_le_bytes());
            });
        }
    });
    let mut order = vec![Record::Raw(&header.data)];
    for record in page.order {
        let keep = match record {
            Record::Raw(raw) => raw[7] == 0,
            Record::Layer(id) | Record::Tree(id) => live(&id),
            Record::Item(id) => page.items.contains_key(&id),
            Record::Info => page.info.as_ref()?.target(0x1c).is_some_and(|id| live(&id)),
            Record::Images(i) => page.images[i].records() > 0,
            Record::Text => true,
            Record::Unknown(_) => return None,
        };
        if keep {
            order.push(record);
        }
    }
    let page = Page { order, ..page };
    let bytes = page.write(&retained, &names, size)?;
    let view = changes::identity_apply(&[changes::native_changes(None, &bytes)?])?;
    let public = view.delivery_bytes();
    images::bindings(&public)?;
    Some(public.into_owned())
}

// Check spans without expanding a native range into individual clocks.
fn covered(spans: &Ranges, (slot, mut clock): Key, end: u64) -> Option<()> {
    while clock < end {
        let start = covering(spans, (slot, clock))?;
        clock = spans[&start];
    }
    Some(())
}

fn aligned<'a>(bytes: Option<&'a [u8]>, table: &Table) -> Option<Page<'a>> {
    let Some(bytes) = bytes else {
        return Some(Page::default());
    };
    let page = Page::read(bytes, &Slots::new(&authors(bytes)?, table)?)?;
    page.distinct(ranges(&page.items)?)?;
    Some(page)
}

// Recompute from authorized snapshots. A submitted delta can contain
// speculative erases or move witnesses invisible in its resulting picture.
// They must never become private native evidence.
pub(crate) fn guest_delta(
    before: Option<&[u8]>,
    after: &[u8],
    private: Option<&[u8]>,
) -> Option<changes::NativeChange> {
    let visible = project(after)?;
    let previous = match before {
        Some(bytes) => Some(project(bytes)?),
        None => None,
    };
    let mut names = authors(&visible)?;
    for bytes in previous.as_deref().into_iter().chain(private) {
        extend_authors(&mut names, &authors(bytes)?)?;
    }
    let old = aligned(previous.as_deref(), &names)?;
    let next = aligned(Some(&visible), &names)?;
    let current = aligned(private, &names)?;

    // Sparse PDF pages acquire the stock root and initial layer on the
    // first annotation. Editors cannot change the existing layer tree.
    if previous.is_none() {
        require(
            next.layers.len() == 2
                && next.layers.contains_key(&ROOT)
                && next.layers.contains_key(&(0, 11))
                && next.trees.len() == 1
                && next.trees.contains_key(&(0, 11)),
        )?;
    } else {
        require(next.layers == old.layers && next.trees == old.trees && next.info == old.info)?;
        require(old.items.keys().all(|id| next.items.contains_key(id)))?;
    }
    let mut reserved = ranges(&current.items)?;
    for &id in current.layers.keys() {
        reserved.insert(id, id.1 + 1);
    }
    if let Some(text) = &current.text {
        reserved.extend(text.spans());
    }
    for (&id, item) in &next.items {
        if let Some(prior) = old.items.get(&id) {
            if item == prior {
                continue;
            }
            require(
                matches!(item.value, Value::Empty)
                    && item.links.deleted == 1
                    && matches!(prior.value, Value::Line(..) | Value::Image(_))
                    && prior.parent == item.parent,
            )?;
            continue;
        }
        if previous.is_none()
            && id == (0, 13)
            && item.parent == ROOT
            && matches!(item.value, Value::Group((0, 11)))
        {
            continue;
        }
        require(id.0 != 0 && covering(&reserved, id).is_none())?;
        let origin = match item.value {
            Value::Line(_, _, origin) => origin,
            Value::Image(photo) => photo.origin(),
            _ => return None,
        };
        if let Some(origin) = origin {
            require(old.items.contains_key(&origin))?;
        }
    }
    if let Some(text) = &next.text {
        let prior: Ranges = old.text.iter().flat_map(Text::spans).collect();
        for (id, end) in text.deleted_spans() {
            covered(&prior, id, end)?;
        }
        // A private run can overlap a submitted one only over units already
        // visible to this editor. Reject guesses inside a longer private run.
        for (id, end) in text.spans() {
            if let Some(&start) = covering(&reserved, id).as_ref() {
                covered(&prior, id, end.min(reserved[&start]))?;
            }
            for (&start, &stop) in reserved.range(id..(id.0, end)) {
                covered(&prior, start, end.min(stop))?;
            }
        }
    }
    let edit = changes::native_changes(previous.as_deref(), &visible)?;
    require(previous.is_none() || edit.original().is_none())?;
    Some(edit)
}
