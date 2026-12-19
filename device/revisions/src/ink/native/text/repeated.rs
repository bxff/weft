//! A file can contain several root lists. The native reader loads the
//! first and integrates subsequent lists in physical order. This happens
//! before the result competes with any independently observed document.
use super::*;
use crate::{
    codec::roots::{assemble, Frame},
    order::Id,
};

impl<'a> Text<'a> {
    pub(in crate::ink::native) fn repeated(roots: Vec<Self>, table: &Table) -> Option<Self> {
        let id = |(slot, clock): Key| Id(if slot == 0 { [0; 16] } else { table[&slot] }, clock);
        let mut shell = roots.first()?.shell.clone();
        let mut frames = Vec::with_capacity(roots.len());
        for t in &roots {
            // Combining two sets of fields whose semantics are unknown
            // could erase an extension. Keep the input pending instead.
            require(!t.has_extra() && t.shell.header[0] == 0 && t.shell.before.len() == 26)?;
            shell.header[1] = shell.header[1].max(t.shell.header[1]);
            shell.header[2] = shell.header[2].max(t.shell.header[2]);
            let width = if let Some(stamp) = t.shell.stamp {
                let value = t.shell.after.strip_prefix(&[0x24])?;
                Some((id(stamp), f32::from_le_bytes(value.try_into().ok()?)))
            } else {
                None
            };
            let runs = t
                .runs
                .0
                .values()
                .map(|run| {
                    (
                        changes::sequence_item(run.links, run.len, table),
                        run.links.deleted != 0,
                    )
                })
                .collect();
            let styles = t
                .styles
                .iter()
                .map(|(&target, style)| (id(target), id(style.stamp)))
                .collect();
            frames.push(Frame {
                runs,
                styles,
                width,
            });
        }
        let result = assemble(&frames).ok()?;
        let mut styles = IndexMap::new();
        for (frame, index) in result.styles {
            let (&target, &style) = roots.get(frame)?.styles.get_index(index)?;
            require(styles.insert(target, style).is_none())?;
        }

        // The first frame supplies the block ID and initial geometry.
        // A changed width register re-centres the native text column.
        if let Some(frame) = result.width {
            let source = &roots.get(frame)?.shell;
            shell.stamp = source.stamp;
            shell.after = source.after.clone();
        } else {
            shell.stamp = None;
            shell.after = Cow::Borrowed(&[]);
        }
        let width = result
            .width
            .and_then(|i| frames.get(i)?.width)
            .map_or(0., |(_, v)| v);
        if result.center {
            let before = shell.before.to_mut();
            before[5..13].copy_from_slice(&(-f64::from(width) / 2.).to_le_bytes());
            before[13..21].copy_from_slice(&234_f64.to_le_bytes());
        }
        if result.center || width > 0. {
            shell.before.to_mut()[22..].copy_from_slice(&width.to_le_bytes());
        }

        // Cut only selected spans at validated UTF-16 boundaries. Work
        // scales with actual records, not the range of native clocks.
        let mut cuts = vec![BTreeSet::new(); roots.len()];
        let mut selected = Vec::with_capacity(result.runs.len());
        let mut total = 0u64;
        for (frame, piece) in result.runs {
            let run = roots.get(frame)?.runs.0.get_index(piece.index)?.1;
            let (slot, at) = run.links.id;
            let first = at.checked_add(piece.offset)?;
            let end = first.checked_add(piece.len)?;
            total = total.checked_add(piece.len)?;
            require(
                piece.len != 0
                    && end <= run.end()
                    && total <= 500_000
                    && selected.len() < MAX_RECORDS,
            )?;
            if piece.offset != 0 {
                cuts[frame].insert((slot, first));
            }
            if end != run.end() {
                cuts[frame].insert((slot, end));
            }
            selected.push((frame, (slot, first), piece.len));
        }
        let sources = roots
            .into_iter()
            .zip(cuts)
            .map(|(t, cut)| {
                if cut.is_empty() {
                    Some(t.runs)
                } else {
                    t.runs.partition(&cut, true)
                }
            })
            .collect::<Option<Vec<_>>>()?;
        let mut runs = Runs::default();
        for (frame, key, len) in selected {
            let run = *sources[frame].0.get(&key)?;
            require(run.len == len && runs.0.insert(key, run).is_none())?;
        }
        let out = Self {
            shell,
            runs,
            styles,
        };
        disjoint(&out.spans().collect())?;
        Some(out)
    }
}
