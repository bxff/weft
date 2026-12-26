//! A prior editor index can still name the last page before the first
//! orientation-aware save. This is a read-only proof for that exact file.
//! Never install a derived page or infer a deletion from a missing record.
use super::*;
use crate::ink::native::Writer;

impl NativeCheckpoint {
    pub(crate) fn earlier_index(&self, physical: &[u8], digest: &[u8], size: u64) -> Option<()> {
        // The editor may have opened the compact physical copy once more
        // than the signed split page. Normalize only this counter, on a
        // scratch copy. Both the exact indexed hash and the complete signed
        // checkpoint must still agree. Never write the scratch page back.
        let mut names = authors(physical)?;
        let current = authors(self.page())?;
        require(current.len() == names.len() && self.conversions.is_empty())?;
        let mut adjusted;
        let counter = |bytes: &[u8]| {
            let mut offset = HEADER.len();
            let mut found = None;
            for frame in scene::rows(bytes) {
                if frame.get(7) == Some(&10) {
                    require(frame.get(8) == Some(&0x14) && found.is_none())?;
                    let loads = u32::from_le_bytes(frame.get(9..13)?.try_into().ok()?);
                    found = Some((offset + 9, loads));
                }
                offset += frame.len();
            }
            found
        };
        let (offset, loads) = counter(physical)?;
        let (_, signed_loads) = counter(self.page())?;
        let physical = if signed_loads.checked_add(1) == Some(loads) {
            adjusted = physical.to_vec();
            adjusted[offset..offset + 4].copy_from_slice(&signed_loads.to_le_bytes());
            &adjusted
        } else {
            physical
        };
        let old = Page::read(physical, &Slots::new(&names, &names)?)?;
        let signed = Page::read(self.page(), &Slots::new(&current, &names)?)?;
        names.insert(0, SYSTEM);
        let (&last, pen) = old
            .items
            .iter()
            .rev()
            .find(|(_, row)| row.value != Value::Empty)?;
        require(last.0 != 0 && matches!(pen.value, Value::Line(..)))?;
        // Both spellings must contain every prior item, including move
        // origins, erases and layer membership. Only the terminal run may
        // be split into multiple records, or contain more retired clocks.
        let tail = |page: &Page| {
            require(
                !page.opaque_bytes()
                    && page.unbound.is_empty()
                    && page.images.is_empty()
                    && page.text.is_none()
                    && page.trees.len() == 1
                    && page.trees.contains_key(&pen.parent)
                    && page.layers == old.layers
                    && page.trees == old.trees
                    && page.info == old.info
                    && page.format == old.format
                    && page.opaque == old.opaque,
            )?;
            page.distinct(ranges(&page.items)?)?;
            page.verify_placements()?;
            let mut next = last.1 + 1;
            for (&id, row) in &page.items {
                if id.1 <= last.1 {
                    require(
                        row.end() <= last.1 + 1 && old.items.get(&id) == signed.items.get(&id),
                    )?;
                    continue;
                }
                require(
                    id == (last.0, next)
                        && row.header[3] == 5
                        && row.value == Value::Empty
                        && row.parent == pen.parent
                        && row.links.left == (last.0, next - 1)
                        && row.links.right == END,
                )?;
                next = row.end();
            }
            require(next > last.1 + 1)?;
            Some(next)
        };
        require(tail(&old)? <= tail(&signed)?)?;
        let order = ordering(&old, &names, true)?;
        require(
            order == ordering(&old, &names, false)?
                && order == ordering(&signed, &names, true)?
                && order == ordering(&signed, &names, false)?,
        )?;

        // The older spelling is the exact physical prefix with one fewer
        // load and without the initial system orientation register. Use
        // only that single candidate. Keep all other frames byte for byte.
        let mut prior = Writer::default();
        prior.data.extend(HEADER);
        let mut found = false;
        for (&record, frame) in old.order.iter().zip(scene::rows(physical)) {
            if found {
                require(matches!(record, Record::Item(id) if id.1 > last.1))?;
                continue;
            }
            match record {
                Record::Raw(raw) if raw[7] == 10 => {
                    let loads = u32::from_le_bytes(raw.get(9..13)?.try_into().ok()?);
                    prior.data.extend(&raw[..9]);
                    prior.data.extend(loads.checked_sub(1)?.to_le_bytes());
                    prior.data.extend(&raw[13..]);
                }
                Record::Info => {
                    let mut info = old.info.clone()?;
                    let orientation = info.fields.remove(&0x9c)?;
                    require(orientation.stamp.0 == 0 && orientation.stamp.1 > 0)?;
                    info.write(&mut prior, None);
                }
                _ => {
                    require(!matches!(record, Record::Item(id) if id.1 > last.1))?;
                    prior.data.extend(frame);
                    found = record == Record::Item(last);
                }
            }
        }
        require(
            found
                && old.format.is_some()
                && old.info.is_some()
                && prior.data.len() as u64 == size
                && Sha256::digest(&prior.data).as_slice() == digest,
        )?;
        // No insertion, time or placement can already refer to those
        // future clocks. Replaying the exact physical observation must
        // reproduce even the signed checkpoint's hidden movement evidence.
        let indexed = native_changes(None, &prior.data)?;
        require(indexed.records.evidence.clock == last.1)?;
        identity_apply(&[indexed])?;
        let delta = native_changes(Some(physical), self.page())?;
        require(!delta.initial)?;
        require(identity_apply(&[native_changes(None, physical)?, delta])? == *self)
    }
}
