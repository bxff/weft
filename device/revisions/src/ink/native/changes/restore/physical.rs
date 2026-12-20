// A v2 installation may still refer to the original IDs after a restore.
// Translate both observations without changing either physical receipt.
use super::*;
use std::cell::{LazyCell, OnceCell};

pub(crate) fn rebind_physical<'a>(
    before: &'a [u8],
    after: &'a [u8],
    aliases: &BTreeMap<Portable, Portable>,
    installed: impl FnOnce() -> Option<NativeCheckpoint>,
) -> Option<(Vec<u8>, Vec<u8>)> {
    let checkpoint = LazyCell::new(installed);
    let generated = LazyCell::new(|| {
        let page = identity_apply(&[native_changes(None, before)?])?;
        Some(page.view.evidence.generated)
    });
    let mut retained = BTreeMap::new();
    let mut hidden = BTreeMap::new();
    let mut families = BTreeMap::new();
    let mut rivals = BTreeSet::new();
    let mut endings = BTreeMap::new();
    let mut erased = false;
    let mut bind = |bytes: &'a [u8], prior: bool| {
        let source = OnceCell::new();
        rebind(bytes, aliases, true, |raw, row, table| {
            let key = row.links.id;
            let old = resolved(raw.links.id, table);
            let reassigned = key != raw.links.id;
            let moved = reassigned && matches!(raw.value, Value::Line(_, _, Some(_)));
            let changed = row.links.left != raw.links.left;
            let forward = (changed || reassigned) && row.links.left.1 >= key.1;
            require(
                (!reassigned && row.links.right == raw.links.right) || row.links.right.1 < key.1,
            )?;
            let corrected = retained.contains_key(&old);
            let loser = hidden.contains_key(&old);
            let origin = match raw.value {
                Value::Line(_, _, placement) => placement,
                Value::Image(image) => image.origin(),
                _ => None,
            }
            .map(|key| resolved(key, table));
            // Mapping a winner also clears its movement link. A new
            // competitor could otherwise become a second independent pen.
            if !prior && !loser && !families.is_empty() {
                if let Some(&winner) = origin.and_then(|source| families.get(&source)) {
                    if winner != old {
                        require(!reassigned && rank(old) > rank(winner))?;
                        rivals.insert(winner);
                    }
                }
                if reassigned && raw.links.deleted == 1 {
                    endings.insert(old, true);
                }
            }
            if !forward && !moved && !loser && !corrected {
                return Some(());
            }

            // Only consult the immutable signed installation, never the
            // current merged head or the writer's newest unsent observation.
            let signed = checkpoint.as_ref()?;
            let live = source
                .get_or_init(|| {
                    let names = authors(signed.page())?;
                    extend_authors(table, &names)?;
                    Page::view(signed.page(), &Slots::new(&names, table)?, table)
                })
                .as_ref()?;
            let saved = live.items.get(&key)?;
            require(saved.parent == row.parent)?;

            // Rebinding a revived pen clears its original move family. An
            // older rival must remain hidden even if the winner is erased.
            if moved && saved.value == Value::Empty || loser {
                require(
                    saved.value == Value::Empty && saved.links.deleted == 1 && saved.header[3] == 5,
                )?;
                if let Value::Line(pen, stamp, Some(origin)) = raw.value {
                    require(origin.1 > 0)?;
                    let family = resolved(origin, table);
                    let evidence = (
                        pen,
                        raw.header,
                        resolved(stamp, table),
                        family,
                        resolved(raw.links.left, table),
                        resolved(raw.links.right, table),
                    );
                    if prior {
                        let winners = &signed.view.evidence.winners;
                        let higher = winners
                            .binary_search_by_key(&family, |pair| pair.0)
                            .is_ok_and(|i| rank(winners[i].1) > rank(old));
                        require(higher || generated.as_ref()?.binary_search(&old).is_ok())?;
                        hidden.insert(old, evidence);
                    } else {
                        require(hidden.get(&old) == Some(&evidence))?;
                    }
                } else {
                    require(raw.value == Value::Empty && raw.links.deleted == 1)?;
                }
                row.value = Value::Empty;
                row.links = saved.links;
                row.header = saved.header;
                return Some(());
            }

            if moved {
                let family = origin?;
                require(family.1 > 0 && saved.value == row.value)?;
                if prior {
                    require(families.insert(family, old).is_none())?;
                } else {
                    require(families.get(&family) == Some(&old))?;
                    endings.insert(old, false);
                }
            }

            // A repaired append may have kept its ID and the genuine
            // predecessor instead of an alias with a later native clock.
            // Its single-item erase must use those same insertion links.
            if forward || corrected {
                require(
                    forward
                        && !reassigned
                        && row.links.right == END
                        && matches!(row.header[3], 5 | 8)
                        && raw.links.left == saved.links.left
                        && saved.links.left.1 < key.1
                        && saved.links.right == END
                        && matches!(saved.value, Value::Line(..))
                        && (saved.value == row.value
                            || row.value == Value::Empty && row.links.deleted == 1),
                )?;
                let empty = row.value == Value::Empty;
                if prior {
                    retained.insert(old, empty);
                } else {
                    let retired = *retained.get(&old)?;
                    require(!retired || empty)?;
                    erased |= empty && !retired;
                }
                row.links.left = saved.links.left;
            }
            Some(())
        })
    };
    let old = bind(before, true)?;
    let new = bind(after, false)?;
    for winner in families.values() {
        // Omission cannot retire a placement. Losing its original
        // family here would let a later rival appear alongside it.
        if *endings.get(winner)? {
            erased = true;
        } else {
            require(!rivals.contains(winner))?;
        }
    }
    if erased {
        let change = native_changes(Some(&old), &new)?;
        require(!change.initial && !change.is_empty())?;
        native_apply(Some(checkpoint.as_ref()?), &[change])?;
    }
    Some((old, new))
}
