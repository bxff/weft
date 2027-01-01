//! Native edits for one page lifetime. Transport retries and multiple Connect
//! reports can contain the same operation. Its author UUID and native clock
//! survive both changes to the slot table and checkpoint compaction.
//!
//! All entry points return None on an unsupported combination. Retain the
//! signed originals and leave the installed page alone in that case.
use super::*;
use crate::codec::read_block;
use crate::order::register_rank as rank;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Reverse;

mod items;
mod motion;
pub(crate) use motion::{Series, Shift, Trace, Translation};
mod restore;
pub use restore::native_restore;
#[cfg(test)]
pub(crate) use restore::restore_annotation;
pub(super) use restore::Restore;
pub(crate) use restore::{
    append_projected, archive_append, covered_tail, import_snapshot, rebind_snapshot,
    recorded_restore, selected_snapshot,
};
#[cfg(unix)]
pub(crate) use restore::{covered_append, installed_tail, rebind_physical};
mod materialize;
pub(super) use materialize::sequence_item;

const RULES: u8 = 1;
const MAX_INPUT: usize = MAX_BYTES * 8;
const SYSTEM: Uuid = [0; 16];

// These UUIDs are in native wire order, including when stored outside .rm.
// The overlay uses textual UUID order instead. Never compare local slots.
type Id = (Uuid, u64);
type Move = (Id, Id);

#[derive(Clone, Debug, Default, Eq, PartialEq, Hash, Serialize, Deserialize)]
struct Evidence {
    // Record the winning move even if an erase took its last value.
    winners: Vec<Move>,
    // A hidden rival is a materialization decision, not a user deletion.
    generated: Vec<Id>,
    // Singletons cut from a compact erase may lack actual insertion links.
    implicit: Vec<Id>,
    // Slot numbers referenced by uninterpreted bytes cannot be changed.
    // A nonzero slot with the zero UUID reserves a missing legacy stamp.
    pinned: Vec<(Slot, Uuid)>,
    // An erased membership can be reattached to protect concurrent ink.
    detached: Vec<items::Detached>,
    text: text::TextOrder,
    clock: u64,
}

#[derive(Clone, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
struct Records {
    #[serde(with = "serde_bytes")]
    bytes: Vec<u8>,
    evidence: Evidence,
}

/// A set of actual v6 frames, including its own author dictionary. A delta
/// need not contain the rest of the scene or any unchanged stroke points.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct NativeChange {
    rules: u8,
    initial: bool,
    records: Records,
}

impl NativeChange {
    // Only an actual row of a signed observation is erase evidence. A
    // materialized checkpoint can also contain hidden competing strokes.
    pub(crate) fn erased_pens(
        &self,
        ids: &HashSet<Portable>,
    ) -> Option<HashMap<Portable, Portable>> {
        if self.initial || !self.records.evidence.generated.is_empty() {
            return None;
        }
        erased_pen_layers(&self.records.bytes, ids)
    }

    /// Exact source bytes are available for an initial enrollment only.
    pub fn original(&self) -> Option<&[u8]> {
        self.initial.then_some(self.records.bytes.as_slice())
    }

    // Avoid parsing the page or resolving its paper branch on the first
    // pen edit unless a root can contain a four-byte UTF-8 code point.
    pub(crate) fn may_split(&self, before: &[u8]) -> bool {
        if self.original() != Some(before) {
            return false;
        }
        let Some(mut data) = before.strip_prefix(HEADER) else {
            return false;
        };
        while let Some(block) = read_block(&mut data) {
            if block.header[3] == 7 {
                return block.payload.windows(4).any(|bytes| {
                    matches!(bytes, [0xf0..=0xf4, 0x80..=0xbf, 0x80..=0xbf, 0x80..=0xbf])
                });
            }
        }
        false
    }

    // Read a single, untouched column only. Page::read rejects repeated
    // roots. Exact recapture verifies the rules and hidden witnesses too.
    pub(crate) fn split_original(&self) -> Option<&[u8]> {
        let raw = self.original()?;
        let mut table = authors(raw)?;
        table.insert(0, SYSTEM);
        let page = Page::read(raw, &Slots::new(&table, &table)?)?;
        require(!page.opaque_bytes() && page.images.is_empty() && page.unbound.is_empty())?;
        require(page.text.as_ref()?.split_literal(&table))?;
        (native_changes(None, raw)? == *self).then_some(raw)
    }

    // A first observation contains the original. A chain of pen appends
    // also has to match an independently authenticated full-file digest:
    // the old archive at selection or the replacement's signed predecessor.
    // Never expose an inferred concatenation as an original.
    pub(crate) fn held_original(
        edits: &[&Self],
        expected: Option<[u8; 32]>,
        converted: bool,
    ) -> Option<Vec<u8>> {
        let (&first, tail) = edits.split_first()?;
        let raw = first.original()?;
        if tail.is_empty() {
            require(expected.is_none_or(|hash| <[u8; 32]>::from(Sha256::digest(raw)) == hash))?;
            // A complete conversion already matched its exact predecessor.
            // Recapture every record and witness before exposing its bytes.
            // The older enrollment and sparse append rules stay unchanged.
            let check = if converted {
                observe(None, raw, |p| p.unattached_ink() || p.missing_pen_layer())
            } else {
                observe(None, raw, |p| p.unattached_ink())
            };
            require(check? == *first)?;
            return Some(raw.to_vec());
        }
        let expected = expected?;
        require(native_changes(None, raw)? == *first)?;
        // A pen-only delta repeats the initial author and migration records.
        let mut data = raw.strip_prefix(HEADER)?;
        let mut prefix = HEADER.to_vec();
        while !data.is_empty() {
            let before = data;
            if matches!(read_block(&mut data)?.header[3], 0 | 9) {
                prefix.extend_from_slice(&before[..before.len() - data.len()]);
            }
        }
        let mut original = raw.to_vec();
        let mut budget = MAX_INPUT;
        for &edit in tail {
            let mut extra = edit.records.bytes.strip_prefix(prefix.as_slice())?;
            let end = original.len().checked_add(extra.len())?;
            budget = budget.checked_sub(end)?;
            require(!edit.initial && !extra.is_empty() && end <= MAX_BYTES)?;
            let start = original.len();
            original.extend_from_slice(extra);
            while !extra.is_empty() {
                require(read_block(&mut extra)?.header[3] == 5)?;
            }
            require(native_changes(Some(&original[..start]), &original)? == *edit)?;
        }
        require(<[u8; 32]>::from(Sha256::digest(&original)) == expected)?;
        observe(None, &original, |p| p.unattached_ink())?;
        Some(original)
    }

    pub fn is_empty(&self) -> bool {
        self.records.bytes.is_empty()
    }
}

// Postcard writes the enum tag as the old one-byte rules field. Only a
// checkpoint which actually projects a competing placement needs extra
// frames. Signed NativeChange records never use this envelope.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
enum CheckpointRules {
    Reserved,
    Original,
    Moves(Vec<MoveEvidence>),
    // A native save can omit a rejected formatting command. Keep
    // that one row per conversion outside the installable bytes.
    // Earlier tags keep their original encoding.
    Formatting(Vec<MoveEvidence>, Vec<serde_bytes::ByteBuf>),
    // Every future format command was seen in chronological order with
    // its original column. Older reduced views can lack that evidence.
    Chronological(Vec<MoveEvidence>),
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Hash, Serialize, Deserialize)]
struct MoveEvidence {
    // An observed erase removes the value. Keep only the link if it
    // cannot be recovered from the winners already in the projection.
    #[serde(with = "serde_bytes")]
    hidden: Vec<u8>,
    retired: Vec<Move>,
    // Local slots in the checkpoint dictionary keep this small. A bare
    // deletion doesn't tell us whether it retired an insertion or a move.
    // Some([]) means we checked the erasures and saw no plain insertions.
    plain: Option<Vec<Key>>,
}

static NO_MOVES: MoveEvidence = MoveEvidence {
    hidden: Vec::new(),
    retired: Vec::new(),
    plain: None,
};

/// Deterministic native view plus facts that the native writer cannot encode.
/// Keep it with the verified save coverage. A .rm alone is not a checkpoint.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct NativeCheckpoint {
    rules: CheckpointRules,
    view: Records,
    // Independent conversions are exceptional. Keep each distinct migration
    // branch in this case only. Otherwise combining a partial checkpoint
    // could make a legacy drawing win or lose due to grouping alone.
    conversions: Vec<Records>,
}

impl NativeCheckpoint {
    pub fn page(&self) -> &[u8] {
        &self.view.bytes
    }

    // Old signatures include the canonical frame order. A different
    // spelling on disk must reproduce this entire checkpoint on capture,
    // including evidence that is invisible in the exported .rm.
    fn physical_order(&self) -> Option<Vec<u8>> {
        require(matches!(self.rules, CheckpointRules::Chronological(_)))?;
        let bytes = self.view.evidence.text.chronology(self.page())?;
        let observation = native_changes(Some(self.page()), &bytes)?;
        require(native_apply(Some(self), &[observation])?.eq(self))?;
        Some(bytes)
    }

    pub(crate) fn matches_delivery_digest(&self, digest: &[u8]) -> bool {
        Sha256::digest(self.page()).as_slice() == digest
            || self
                .physical_order()
                .is_some_and(|bytes| Sha256::digest(bytes).as_slice() == digest)
    }

    // Keep the signed text inputs in the log summary for these rare pages.
    // Without them an older summary cannot prove either physical order.
    pub(crate) fn retain_column(&self) -> bool {
        matches!(self.rules, CheckpointRules::Chronological(_))
            || self.conversions.is_empty()
                && !self.has_omitted_format()
                && self.view.evidence.text.chronology(self.page()).is_some()
    }

    pub(crate) fn delivery_bytes(&self) -> std::borrow::Cow<'_, [u8]> {
        self.physical_order()
            .map_or_else(|| self.page().into(), Into::into)
    }

    // Empty rows generated for hidden rivals or split from a compact
    // erase do not certify an independent retirement of a revived pen.
    pub(crate) fn explicit_alias_erases(
        &self,
        aliases: &BTreeMap<Portable, Portable>,
    ) -> Option<()> {
        let ids = aliases
            .iter()
            .flat_map(|(&a, &b)| [a, b])
            .map(|(name, clock)| (uuid(name), clock))
            .collect::<HashSet<_>>();
        self.check_move_evidence(&ids)
    }

    fn check_move_evidence(&self, ids: &HashSet<Id>) -> Option<()> {
        let e = &self.view.evidence;
        require(
            !self.selected_conversion()
                && !e
                    .generated
                    .iter()
                    .chain(&e.implicit)
                    .any(|p| ids.contains(p))
                && !e
                    .winners
                    .iter()
                    .any(|(a, b)| ids.contains(a) || ids.contains(b)),
        )
    }

    /// Domain-separated input to the caller's keyed, encrypted receipt.
    /// Includes winners after erasure, generated tombstones and pending data.
    pub fn normalized_hash(&self) -> [u8; 32] {
        Sha256::new()
            .chain_update(b"weft/native-checkpoint/1")
            // Existing signed archive appends commit to this projection. The
            // checkpoint signature separately covers the additional frames.
            .chain_update(
                postcard::to_allocvec(&(RULES, &self.view, &self.conversions))
                    .expect("infallible native data"),
            )
            .finalize()
            .into()
    }

    /// The caller also accounts for uncommitted reservations across drafts.
    pub fn max_clock(&self) -> u64 {
        self.view.evidence.clock
    }

    /// Different legacy conversions can force a native drawing choice.
    /// Surface this in History and keep the originals available for review.
    pub fn selected_conversion(&self) -> bool {
        if self.conversions.len() < 2 {
            return false;
        }
        // A missing clock integrates into every migration. Keeping it as
        // a separate component protects subsequent merges, but only a
        // genuine scene choice should raise a notice in History.
        let mut chosen = None;
        for record in &self.conversions {
            let Some(source) = Source::read(record, true, Some((&NO_MOVES, &[], false))) else {
                return true;
            };
            let migration = source.migration;
            if migration.id.1 != 0 {
                if let Some(old) = chosen {
                    if migration.combine(old) != Include::All {
                        return true;
                    }
                }
                chosen = Some(migration);
            }
        }
        false
    }

    fn inputs(&self) -> Option<impl Iterator<Item = Input<'_>>> {
        let records = if self.conversions.is_empty() {
            std::slice::from_ref(&self.view)
        } else {
            &self.conversions
        };
        let (moves, omitted) = match &self.rules {
            CheckpointRules::Reserved => return None,
            CheckpointRules::Original => {
                require(records.iter().all(|r| r.evidence.winners.is_empty()))?;
                (None, None)
            }
            CheckpointRules::Moves(groups) | CheckpointRules::Chronological(groups) => {
                (Some(groups), None)
            }
            CheckpointRules::Formatting(groups, rows) => {
                require(rows.len() == records.len() && rows.iter().any(|row| !row.is_empty()))?;
                (Some(groups), Some(rows))
            }
        };
        require(moves.is_none_or(|v| v.len() == records.len()))?;
        Some(records.iter().enumerate().map(move |(i, r)| {
            let m = moves.map_or(&NO_MOVES, |groups| &groups[i]);
            let row = omitted.map_or(&[][..], |rows| rows[i].as_ref());
            (
                r,
                true,
                Some((
                    m,
                    row,
                    matches!(self.rules, CheckpointRules::Chronological(_)),
                )),
            )
        }))
    }

    // Recognize an installed file written before the formatter was
    // corrected. Only the verified selection can supply the omitted row.
    // This spelling is never an alternative history or agreement hash.
    #[cfg(unix)]
    pub(crate) fn prior_projection(&self) -> Option<Vec<u8>> {
        if !self.has_omitted_format() {
            self.physical_order()?;
            return Some(self.page().to_vec());
        }
        require(native_apply(Some(self), &[]).as_ref() == Some(self))?;
        let sources = self
            .inputs()?
            .map(|(r, initial, frames)| Source::read(r, initial, frames))
            .collect::<Option<Vec<_>>>()?;
        let bytes = materialize::prior_page(&sources)?;
        (bytes != self.page()).then_some(bytes)
    }

    pub(crate) fn has_omitted_format(&self) -> bool {
        matches!(self.rules, CheckpointRules::Formatting(..))
    }

    // Checkpoint envelopes before the move and text extensions didn't
    // carry all the evidence needed to resume a merge. This is only an
    // idle-work hint, never permission to accept or replace a page.
    #[cfg(any(target_arch = "wasm32", all(unix, feature = "relay")))]
    pub(crate) fn extended_evidence(&self) -> bool {
        matches!(self.rules, CheckpointRules::Moves(_) | CheckpointRules::Formatting(..) | CheckpointRules::Chronological(_))
            // A subsequent edit may have supplied the missing origin.
            // The split survives even though the omitted row is live again.
            || self.view.evidence.text.has_split()
            || self.conversions.iter().any(|r| r.evidence.text.has_split())
    }

    // V1 forgot which placement an erase retired. Its native bytes can
    // still be read, but only the original saves can reconstruct the link.
    pub(crate) fn predates_move_evidence(&self) -> bool {
        matches!(self.rules, CheckpointRules::Original)
            && std::iter::once(&self.view)
                .chain(&self.conversions)
                .any(|r| {
                    !r.evidence.winners.is_empty() || without_erased_placements(&r.bytes).is_none()
                })
            && native_hash(self.page()).is_some()
    }

    // Refetch the signed inputs of a summary that cannot establish
    // whether an erased placement or a formatting marker was live.
    pub(crate) fn needs_original_replay(&self) -> bool {
        let Some(mut inputs) = self.inputs() else {
            return true;
        };
        let original = matches!(self.rules, CheckpointRules::Original);
        if self.retain_column() && !matches!(self.rules, CheckpointRules::Chronological(_)) {
            return true;
        }
        inputs.any(|(r, _, _)| {
            original && without_erased_placements(&r.bytes).is_none()
                || r.evidence.text.check_cached_text(&r.bytes).is_none()
        }) || !original && native_apply(Some(self), &[]).as_ref() != Some(self)
    }
}

// Check v1 summaries without materializing every pen on notebook open.
// The last field of an erased item is the deleted length. A live value
// can coincidentally end in those bytes, so check the links as well.
fn without_erased_placements(bytes: &[u8]) -> Option<()> {
    let mut data = bytes.strip_prefix(HEADER)?;
    while !data.is_empty() {
        let frame = read_block(&mut data)?;
        let mut body = frame.payload;
        if matches!(frame.header[3], 5 | 8 | 15) && body.ends_with(&[0x54, 1, 0, 0, 0]) {
            let names = authors(bytes)?;
            let slots = Slots::new(&names, &names)?;
            slots.key(&mut body, 0x1f)?;
            require(Links::read(&mut body, &slots)?.deleted != 1)?;
        }
    }
    Some(())
}

fn resolved((slot, clock): Key, table: &Table) -> Id {
    (if slot == 0 { SYSTEM } else { table[&slot] }, clock)
}

pub(super) fn prefer(a: Key, b: Key, table: &Table) -> bool {
    rank(resolved(a, table)) > rank(resolved(b, table))
}

// Only an unresolved disagreement at the highest native stamp blocks a
// register. A stronger value replaces every lower assignment, including a
// disagreement. This is independent of delivery order and lets a checkpoint
// without obsolete value history reach the same decision as a full replay.
#[derive(Default)]
pub(super) struct Conflicts<K>(BTreeSet<K>);

impl<K: Ord> Conflicts<K> {
    pub(super) fn update<'a>(
        &mut self,
        key: K,
        chosen: &mut Register<'a>,
        incoming: Register<'a>,
        table: &Table,
    ) -> bool {
        if incoming.stamp == chosen.stamp {
            if incoming.value != chosen.value {
                self.0.insert(key);
            }
        } else if prefer(incoming.stamp, chosen.stamp, table) {
            self.0.remove(&key);
            *chosen = incoming;
            return true;
        }
        false
    }

    pub(super) fn resolved(&self) -> Option<()> {
        require(self.0.is_empty())
    }
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
enum Conversion {
    Missing,
    Native,
    Independent(Id),
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
struct Migration {
    id: Id,
    device: bool,
    legacy: bool,
}

impl Migration {
    fn read(body: &mut &[u8], table: &Table) -> Option<Self> {
        tag(body, 0x1f)?;
        let (slot, clock) = read_id(body)?;
        require(clock < LIMIT)?;
        let name = if slot == 0 {
            SYSTEM
        } else {
            *table.get(&slot)?
        };
        tag(body, 0x21)?;
        let device = *body.split_off_first()?;
        let legacy = if body.first() == Some(&0x31) {
            tag(body, 0x31)?;
            *body.split_off_first()?
        } else {
            0
        };
        require(device <= 1 && legacy <= 1)?;
        Some(Self {
            id: (name, clock),
            device: device != 0,
            legacy: legacy != 0,
        })
    }

    fn rank(self) -> (u64, bool, Reverse<Uuid>) {
        (self.id.1, self.device, Reverse(self.id.0))
    }

    fn conversion(self) -> Conversion {
        match self.id.1 {
            0 => Conversion::Missing,
            1 if !self.legacy => Conversion::Native,
            _ => Conversion::Independent(self.id),
        }
    }

    fn combine(self, other: Self) -> Include {
        if self.id.1 == 0 || other.id.1 == 0 || self.id == other.id {
            Include::All
        } else if self.id.1.max(other.id.1) > 1 {
            Include::None
        } else if self.legacy || other.legacy {
            Include::Text
        } else {
            Include::All
        }
    }
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Include {
    All,
    Text,
    None,
}

// The last component is absent for a signed edit and present for a
// checkpoint, even when that checkpoint contains no hidden movements.
type Witnesses<'a> = (&'a MoveEvidence, &'a [u8], bool);
type Input<'a> = (&'a Records, bool, Option<Witnesses<'a>>);

struct Source<'a> {
    records: &'a Records,
    names: Table,
    migration: Migration,
    initial: bool,
    checkpoint: bool,
    chronological: bool,
    moves: &'a MoveEvidence,
    omitted: &'a [u8],
}

impl<'a> Source<'a> {
    fn read(records: &'a Records, initial: bool, frames: Option<Witnesses<'a>>) -> Option<Self> {
        let checkpoint = frames.is_some();
        let (moves, omitted, chronological) = frames.unwrap_or((&NO_MOVES, &[], false));
        let names = authors(&records.bytes)?;
        let mut data = records.bytes.strip_prefix(HEADER)?;
        let mut migration = None;
        while !data.is_empty() {
            let frame = read_block(&mut data)?;
            if frame.header[3] == 0 {
                migration = Some(Migration::read(&mut &*frame.payload, &names)?);
            }
            if !prelude_frame(frame.header[3], frame.header[1]) {
                break;
            }
        }
        let e = &records.evidence;
        require(
            e.clock < LIMIT
                && e.winners.len() <= MAX_RECORDS
                && e.generated.len() <= MAX_RECORDS
                && e.implicit.len() <= MAX_RECORDS
                && items::bounded(&e.detached)
                && e.text.bounded()
                && (checkpoint || (e.generated.is_empty() && e.implicit.is_empty()))
                && e.pinned.len() <= usize::from(Slot::MAX)
                && e.pinned.windows(2).all(|p| p[0].0 < p[1].0),
        )?;
        Some(Self {
            records,
            names,
            migration: migration.unwrap_or_default(),
            initial,
            checkpoint,
            chronological,
            moves,
            omitted,
        })
    }
}

struct Dictionary {
    table: Table,
    by_uuid: BTreeMap<Uuid, Slot>,
    pinned: Vec<(Slot, Uuid)>,
}

fn combined_table(sources: &[Source]) -> Option<Dictionary> {
    let mut fixed = Table::new();
    let mut names = BTreeSet::new();
    for source in sources {
        names.extend(source.names.values().copied());
        for &(slot, uuid) in &source.records.evidence.pinned {
            let expected = (uuid != SYSTEM).then_some(&uuid);
            require(
                slot != 0
                    && source.names.get(&slot) == expected
                    && fixed.insert(slot, uuid).is_none_or(|old| old == uuid),
            )?;
        }
    }
    let pinned = fixed.iter().map(|(&s, &id)| (s, id)).collect();
    let reserved = fixed
        .iter()
        .filter_map(|(&slot, &uuid)| (uuid == SYSTEM).then_some(slot))
        .collect();
    fixed.retain(|_, id| *id != SYSTEM);
    let mut table = fixed;
    table.insert(0, SYSTEM);
    assign(&mut table, names, &reserved)?;
    let by_uuid: BTreeMap<_, _> = table.iter().map(|(&s, &id)| (id, s)).collect();
    require(by_uuid.len() == table.len())?;
    Some(Dictionary {
        table,
        by_uuid,
        pinned,
    })
}

impl Item<'_> {
    // Only the metadata stamps of known legacy pens and photos may
    // lack authors. Reserve those holes and preserve all bound references
    // on the affected records. A real item ID or link must always resolve.
    fn pin_stamp(&self, slot: Slot, table: &Table, pins: &mut Table) -> Option<()> {
        require(!table.contains_key(&slot))?;
        pins.insert(slot, SYSTEM);
        let origin = match self.value {
            Value::Line(_, _, id) => id,
            Value::Image(p) => p.origin(),
            _ => return None,
        };
        for (s, _) in [
            self.links.id,
            self.parent,
            self.links.left,
            self.links.right,
        ]
        .into_iter()
        .chain(origin)
        {
            if s != 0 {
                pins.insert(s, *table.get(&s)?);
            }
        }
        Some(())
    }
}

impl<'a> Page<'a> {
    // A pen can reference a layer never declared in this complete file.
    // The reader tries both the node and tree dictionaries before it stops.
    // There is no authoritative layer to attach these strokes to. Keep this
    // distinct from a retired layer, or a sparse edit omitting its parent.
    fn unattached_ink(&self) -> bool {
        let mut missing = None;
        for item in self.items.values() {
            let parent = item.parent;
            if item.header[3] == 6 || self.declared_parent(parent) {
                continue;
            }
            if missing.replace(parent).is_some_and(|old| old != parent)
                || item.header[0] != 0
                || item.links.id.0 != parent.0
                || !matches!(item.value, Value::Line(..))
            {
                return false;
            }
        }
        let Some(id) = missing else { return false };
        id.0 != 0
            && id.1 != 0
            && !self.trees.is_empty()
            && !self.items.contains_key(&id)
            && !self.trees.values().any(|node| node.parent == id)
            && !self
                .items
                .values()
                .any(|item| matches!(item.value, Value::Group(node) if node == id))
            && self.info.as_ref().and_then(|i| i.target(0x1c)) != Some(id)
            && !self.text.as_ref().is_some_and(|t| {
                t.spans()
                    .any(|((s, c), end)| s == id.0 && (c..end).contains(&id.1))
            })
    }

    // Complete replacements can retain any number of pen lists on
    // missing layers, including strokes by other writers and singleton
    // tombstones. An absent node supplies no membership or visibility.
    // Keep the older enrollment test separate: changing it would change
    // existing import commitments.
    fn missing_pen_layer(&self) -> bool {
        self.valid_undeclared_pens(false) && self.occupied_layers().next().is_none()
    }

    fn occupied_layers(&self) -> impl Iterator<Item = Key> + '_ {
        self.layers
            .keys()
            .chain(self.trees.keys())
            .filter(|id| self.items.contains_key(*id))
            .copied()
    }

    fn valid_undeclared_pens(&self, allow_empty: bool) -> bool {
        let mut missing = BTreeSet::new();
        for item in self.items.values() {
            let parent = item.parent;
            if item.header[3] == 6 || self.declared_parent(parent) {
                continue;
            }
            if parent.0 == 0
                || parent.1 == 0
                || item.header[0] != 0
                || item.header[3] != 5
                || parent == item.links.id
                // The native reader stops at a missing parent before
                // ordering this list. Keep dangling and rewritten links
                // byte-for-byte. Never use them to resolve the parent.
                || item.links.id.1 == 0
                || item.links.left == item.links.id
                || item.links.right == item.links.id
                || !(matches!(item.value, Value::Line(..))
                    || matches!(item.value, Value::Empty) && item.links.deleted == 1)
            {
                return false;
            }
            missing.insert(parent);
        }
        // Check range interiors across *all* affected IDs. Membership
        // references, in contrast, are expected on the declared layers.
        let mut guarded = missing.clone();
        if allow_empty {
            guarded.extend(self.occupied_layers());
        }
        let occupied = |start: Key, end: u64| {
            guarded
                .range(start..)
                .next()
                .is_some_and(|id| id.0 == start.0 && id.1 < end)
        };
        (allow_empty || !missing.is_empty())
            && !self.trees.is_empty()
            && !self
                .trees
                .values()
                .any(|node| missing.contains(&node.parent))
            && !self.items.values().any(|item| {
                matches!(item.value, Value::Group(node) if missing.contains(&node))
                    // A different ordinary pen can use this exact ID.
                    // It is never a layer. Reject overlapping ranges and
                    // membership IDs rather than interpreting either one.
                    || occupied(item.links.id, item.end())
                        && !self.occupying_pen(item)
                        && !(allow_empty && !missing.contains(&item.links.id)
                            && self.occupying_erase(item))
            })
            && !self
                .info
                .as_ref()
                .and_then(|i| i.target(0x1c))
                .is_some_and(|id| missing.contains(&id))
            && !self
                .text
                .as_ref()
                .is_some_and(|t| t.spans().any(|(start, end)| occupied(start, end)))
    }

    // 3.29 indexes the layer declaration separately from the pen list.
    // A pending splice already proved the original pen and its exact
    // retirement. Require its single surviving move and a complete,
    // independently reachable layer. Never use this for global ID lookup.
    pub(super) fn recovered_layer(&self, id: Key) -> Option<()> {
        let old = self.items.get(&id)?;
        require(
            id.0 != 0
                && self.occupying_erase(old)
                && !self.opaque_bytes()
                && self.unbound.is_empty(),
        )?;
        let mut declared = HashSet::from([ROOT]);
        let mut moved = None;
        let mut child = false;
        for &record in &self.order {
            match record {
                Record::Tree(node) | Record::Layer(node) => {
                    declared.insert(node);
                }
                Record::Item(key) => {
                    let item = self.items.get(&key)?;
                    // The reader skips rows preceding both declarations.
                    require(
                        declared.contains(&item.parent)
                            && item.links.left != id
                            && item.links.right != id,
                    )?;
                    if item.parent == id {
                        require(self.occupying_erase(item))?;
                        child = true;
                    }
                    if matches!(item.value, Value::Line(_, _, Some(origin)) if origin == id) {
                        require(
                            item.parent != old.parent
                                && item.parent != id
                                && self.occupying_pen(item)
                                && moved.replace(item.parent).is_none(),
                        )?;
                    }
                }
                _ => (),
            }
        }
        require(child)?;
        let attached = self.attached([id, old.parent, moved?])?;
        require(attached.values().all(|&live| live))?;
        for item in self.items.values() {
            if let Value::Group(node) = item.value {
                if attached.contains_key(&node) {
                    require(self.trees.get(&node)?.parent == item.parent)?;
                }
            }
        }
        Some(())
    }

    fn occupying_pen(&self, item: &Item) -> bool {
        self.pen_slot(item) && matches!(item.value, Value::Line(..))
    }

    fn occupying_erase(&self, item: &Item) -> bool {
        self.pen_slot(item) && item.links.deleted == 1 && item.value == Value::Empty
    }

    fn pen_slot(&self, item: &Item) -> bool {
        item.header[0] == 0
            && item.header[3] == 5
            && item.parent != item.links.id
            && item.links.id.1 != 0
            && item.links.id != item.links.left
            && item.links.id != item.links.right
            && self.declared_parent(item.parent)
    }

    fn declared_parent(&self, id: Key) -> bool {
        id == ROOT || self.layers.contains_key(&id) || self.trees.contains_key(&id)
    }

    fn max_clock(&self, slots: &Slots) -> u64 {
        self.items
            .values()
            .map(|v| v.end() - 1)
            .chain(
                self.text
                    .iter()
                    .flat_map(|t| t.spans().map(|(_, end)| end - 1)),
            )
            .chain(std::iter::once(slots.1.get()))
            .max()
            .unwrap()
    }

    pub(super) fn opaque_bytes(&self) -> bool {
        !self.extensions.is_empty()
            || self.opaque.iter().any(|o| matches!(o, Opaque::Raw(_)))
            || self.items.values().any(|i| matches!(i.value, Value::Opaque(..)))
            || self.order.iter().any(|r| matches!(r, Record::Raw(raw) if raw[4] != 0))
            || self.layers.values().chain(self.info.iter()).any(|n| !n.extra.is_empty())
            || self.images.iter().any(Registry::has_extra)
            || self.text.as_ref().is_some_and(Text::has_extra)
            || self.format.is_some_and(|(_, _, rest)| !rest.is_empty())
            || self.opaque.iter().any(|o| matches!(o,
                Opaque::Migration(_, _, rest) if !matches!(rest, [0x21, _] | [0x21, _, 0x31, 0..=1])))
    }

    fn pin_stamps(&self, table: &Table, pins: &mut Table) -> Option<()> {
        for (&key, &slot) in &self.unbound {
            self.items.get(&key)?.pin_stamp(slot, table, pins)?;
        }
        Some(())
    }

    fn valid_ranges(&self, usage: RangeUse) -> Option<()> {
        if let Some(spans) = ranges(&self.items) {
            return self.check_ranges(spans, usage);
        }
        // A legacy pen-list erase can span a membership in the root
        // sequence. Validate the projected lists and write the originals.
        scene::projection_ranges(&mut self.clone())
    }

    fn migration(&self) -> Option<&Opaque<'a>> {
        self.opaque
            .iter()
            .find(|r| matches!(r, Opaque::Migration(..)))
    }

    fn raw_extensions(&self) -> impl Iterator<Item = (u8, &'a [u8])> + '_ {
        self.order.iter().filter_map(|r| match r {
            Record::Raw(raw) if raw[4] != 0 => Some((raw[7], &raw[8..8 + usize::from(raw[4])])),
            _ => None,
        })
    }

    fn compatible_raw(&self, old: &Self) -> bool {
        // The four or five known counters are local. New trailing
        // properties still belong to their original document.
        let tail = |page: &Self| page.format.map_or(&[][..], |(_, _, tail)| tail);
        self.same_unknown(old)
            && tail(self) == tail(old)
            && self.raw_extensions().eq(old.raw_extensions())
            && self.extensions == old.extensions
            && old.items.iter().all(|(id, item)| {
                !matches!(item.value, Value::Opaque(..)) || self.items.get(id) == Some(item)
            })
    }

    fn changed(&self, old: &Self, record: Record<'_>, images_changed: bool) -> bool {
        self.extensions.get(&record) != old.extensions.get(&record)
            || match record {
                Record::Unknown(_) => false,
                Record::Raw(raw) => match raw[7] {
                    0 | 9 => false,
                    10 => self.format != old.format,
                    _ => false,
                },
                Record::Tree(id) => self.trees.get(&id) != old.trees.get(&id),
                Record::Layer(id) => self.layers.get(&id) != old.layers.get(&id),
                Record::Info => self.info != old.info,
                Record::Text => self.text != old.text,
                // A repeated registration is resolved within the complete
                // observed file before it competes with an independent edit.
                Record::Images(_) => images_changed,
                Record::Item(id) => self.items.get(&id) != old.items.get(&id),
            }
    }
}

/// Compare a stable observation with exactly what the editor was given.
/// Missing native records alone never prove erasure. A rewritten author
/// table does not turn an echo into a new user edit.
pub fn native_changes(installed: Option<&[u8]>, observed: &[u8]) -> Option<NativeChange> {
    observe(installed, observed, |_| true)
}

pub(crate) fn unattached_ink(raw: &[u8]) -> bool {
    observe(None, raw, |page| page.unattached_ink()).is_some()
}

pub(crate) fn pending_ink(raw: &[u8]) -> bool {
    observe(None, raw, |page| page.missing_pen_layer()).is_some()
}

// A subsequent save may finally declare the layer but keep the pen
// that already used that ID. The normal identity check must still fail.
// Require a signed pen occupying that slot on both sides and an actual
// layer, tree and membership. Its payload and stamp can be rewritten.
// Do not infer that these are equivalent strokes or merge their bytes.
pub(crate) fn pending_successor(old: &[u8], new: &[u8]) -> bool {
    if pending_ink(new) {
        return true;
    }
    fn continued(old: &[u8], new: &[u8]) -> Option<()> {
        let names = authors(new)?;
        let mut table = names.clone();
        table.insert(0, SYSTEM);
        let next = Page::view(new, &Slots::new(&names, &table)?, &table)?;
        let ids = next.occupied_layers().collect::<BTreeSet<_>>();
        require(!ids.is_empty() && next.valid_undeclared_pens(true))?;
        let prior_names = authors(old)?;
        extend_authors(&mut table, &prior_names)?;
        let prior = Page::view(old, &Slots::new(&prior_names, &table)?, &table)?;
        let previous = prior
            .items
            .values()
            .filter(|i| i.header[3] == 5)
            .map(|i| i.parent)
            .collect::<BTreeSet<_>>();
        let members = next
            .items
            .values()
            .filter_map(|i| match i.value {
                Value::Group(node) => Some(node),
                _ => None,
            })
            .collect::<BTreeSet<_>>();
        for id in ids {
            let pen = next.items.get(&id)?;
            let old = prior.items.get(&id)?;
            let established = prior.layers.contains_key(&id) && prior.trees.contains_key(&id);
            // A singleton deletion cannot initiate the collision. It must
            // retire a previously proven occupant with identical header,
            // parent and insertion links, or repeat that exact tombstone.
            let live = next.occupying_pen(pen) && prior.occupying_pen(old);
            let retired = established
                && next.occupying_erase(pen)
                && (prior.occupying_pen(old) && old.erase(old.header) == *pen
                    || prior.occupying_erase(old) && old == pen);
            require(
                id.0 != 0
                    && id.1 != 0
                    && next.trees.contains_key(&id)
                    && next.layers.contains_key(&id)
                    && members.contains(&id)
                    && (live || retired)
                    && (established || !prior.declared_parent(id) && previous.contains(&id)),
            )?;
        }
        native_changes(None, new)?;
        Some(())
    }
    continued(old, new).is_some()
}

// Check physical order and canonical re-emission. Only a checked pending
// chain may select this view in signed history. A new document may instead
// use it to verify the source before assigning an independent group ID.
pub(crate) fn recovered_pen(raw: &[u8]) -> Option<NativeCheckpoint> {
    let edit = observe(None, raw, |page| {
        page.occupied_layers().next().is_some()
            && ranges(&page.items)
                .and_then(|spans| page.check_ranges(spans, RangeUse::Recovered))
                .is_some()
    })?;
    apply(None, std::iter::once(&edit), RangeUse::Recovered)
}

// A new page must stand on its own. Framing and parsing its tree alone
// cannot tell us whether the first signed save can actually be replayed.
// Return no replacement for an ordinary page, keeping the original bytes.
#[cfg(any(test, target_arch = "wasm32"))]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn prepare_ink_import(raw: &[u8]) -> Result<Option<Vec<u8>>, String> {
    // Match the first-read paths in log/delta.rs. A complete text
    // column may still be readable as an original. After a native
    // capture, only an exact split-column observation can use that path.
    let readable = match native_changes(None, raw) {
        Some(edit) => {
            native_apply(None, std::slice::from_ref(&edit)).is_some()
                || edit.split_original().is_some() && retained_page(raw)
        }
        None => retained_page(raw),
    };
    if readable {
        return Ok(None);
    }
    import_moved_group(raw)
        .map(Some)
        .ok_or_else(|| "This page needs an earlier edit or an updated reader".into())
}

// Only on fresh import, never for a signed predecessor or a merged page.
// A moved pen's singleton erasure can also name an independent group.
// Keep the pen's complete history. Give only the group a new identity.
#[cfg(any(test, target_arch = "wasm32"))]
fn import_moved_group(raw: &[u8]) -> Option<Vec<u8>> {
    let checked = recovered_pen(raw)?;
    let names = authors(raw)?;
    let slots = Slots::new(&names, &names)?;
    let mut page = Page::read(raw, &slots)?;
    let old = page.occupied_layers().next()?;
    let mut last = checked
        .max_clock()
        .max(page.max_clock(&slots))
        .max(page.text.as_ref().map_or(0, Text::last_utf16_clock));
    let clock = crate::codec::reserve_clock(&mut last, 1)?;
    let new = (old.0, clock);
    // This group has only erased pen children. Reject extra parent
    // references and any rewrite that would alter unrelated frames.
    require(
        page.trees.get(&old)?.node == END
            && !page.trees.values().any(|t| t.parent == old)
            && !page
                .info
                .as_ref()
                .is_some_and(|n| n.target(0x1c) == Some(old))
            && page.write(&names, &names, raw.len())? == raw,
    )?;
    let tree = page.trees.shift_remove(&old)?;
    let layer = page.layers.shift_remove(&old)?;
    require(page.trees.insert(new, tree).is_none() && page.layers.insert(new, layer).is_none())?;
    for row in &mut page.order {
        match row {
            Record::Tree(id) | Record::Layer(id) if *id == old => *id = new,
            _ => (),
        }
    }
    // Auxiliary scene-tree records refer to the group by node ID.
    for t in page.trees.values_mut() {
        if t.node == old {
            t.node = new;
        }
    }
    for item in page.items.values_mut() {
        if item.value == Value::Group(old) {
            item.value = Value::Group(new);
        }
        if item.parent == old {
            item.parent = new;
        }
    }
    let out = page.write(&names, &names, raw.len())?;
    let edit = native_changes(None, &out)?;
    native_apply(None, std::slice::from_ref(&edit))?;
    identity_apply(&[edit])?;
    Some(out)
}

pub(crate) fn held_replacement(raw: &[u8]) -> bool {
    observe(None, raw, |page| {
        page.missing_pen_layer() && !page.unattached_ink()
    })
    .is_some()
}

// Both arguments are complete files here. Never turn an unsupported
// snapshot into a sparse edit which no longer contains its original bytes.
pub(crate) fn snapshot_changes(installed: Option<&[u8]>, observed: &[u8]) -> Option<NativeChange> {
    observe(installed, observed, |p| !p.unattached_ink())
}

fn observe(
    installed: Option<&[u8]>,
    observed: &[u8],
    accept: fn(&Page) -> bool,
) -> Option<NativeChange> {
    let names = authors(observed)?;
    let mut table = names.clone();
    table.insert(0, SYSTEM);
    let previous = if let Some(data) = installed {
        let old = authors(data)?;
        extend_authors(&mut table, &old)?;
        let page = Page::view(data, &Slots::new(&old, &table)?, &table)?;
        page.source_placements()?;
        require(accept(&page))?;
        Some((old, page))
    } else {
        None
    };
    let slots = Slots::new(&names, &table)?;
    let page = Page::view(observed, &slots, &table)?;
    page.source_placements()?;
    require(accept(&page))?;
    let mut change = NativeChange {
        rules: RULES,
        initial: true,
        records: Records {
            bytes: Vec::new(),
            evidence: Evidence::default(),
        },
    };
    let evidence = &mut change.records.evidence;
    evidence.clock = page.max_clock(&slots);
    if let Some((old_names, old)) = previous {
        require(page.same_unbound(&old))?;
        if page.opaque_bytes() || old.opaque_bytes() {
            require(
                page.compatible_raw(&old) && old_names.iter().all(|(s, u)| names.get(s) == Some(u)),
            )?;
        }
        if page.migration() == old.migration() {
            change.initial = false;
            let mut data = observed.strip_prefix(HEADER)?;
            let mut bytes = HEADER.to_vec();
            let mut any = false;
            let images_changed = page.images != old.images;
            let mut emitted_text = false;
            let full_text = page.text.as_ref().is_some_and(|t| {
                old.text
                    .as_ref()
                    .is_none_or(|prior| t.introduces_format(prior))
            });
            for &record in &page.order {
                let before = data;
                let frame = read_block(&mut data)?;
                if matches!(record, Record::Unknown(_)) {
                    continue;
                }
                let changed = page.changed(&old, record, images_changed);
                if !changed && !matches!(frame.header[3], 0 | 9) {
                    continue;
                }
                any |= changed;
                if matches!(record, Record::Text) && frame.extension.is_empty() {
                    // Repeated roots integrate in physical order within this
                    // observation. Emit their joint delta exactly once.
                    if !emitted_text {
                        let mut writer = Writer::default();
                        let text = page.text.as_ref()?;
                        match &old.text {
                            Some(prior) if !full_text => text.difference(prior).write(&mut writer),
                            _ => text.write(&mut writer),
                        }
                        bytes.extend(writer.data);
                        emitted_text = true;
                    }
                    continue;
                }
                bytes.extend_from_slice(&before[..before.len() - data.len()]);
            }
            if any {
                // A body author table remains opaque in the original file.
                // Carry any genuinely new bindings it supplied in the
                // delta's leading dictionary so the delta stands alone.
                if page
                    .order
                    .iter()
                    .any(|record| matches!(record,Record::Unknown(raw) if raw[7] == 9))
                {
                    let included = authors(&bytes)?;
                    let extra = names
                        .iter()
                        .filter(|(s, _)| !included.contains_key(*s))
                        .map(|(&s, &name)| (s, name))
                        .collect();
                    add_authors(&mut bytes, extra)?;
                }
                items::witness(&old, &page, &table, evidence)?;
                if full_text {
                    if let Some(t) = &page.text {
                        evidence.text.observe(t, &table);
                    }
                }
                change.records.bytes = bytes;
            } else {
                change.records.evidence = Evidence::default();
                return Some(change);
            }
        }
    }
    if change.initial {
        items::initial_layers(&page, &table, evidence)?;
        if let Some(t) = &page.text {
            evidence.text.observe(t, &table);
        }
        change.records.bytes = observed.to_vec();
    }
    let mut fixed = Table::new();
    if page.opaque_bytes()
        && (change.initial || Page::view(&change.records.bytes, &slots, &table)?.opaque_bytes())
    {
        fixed.clone_from(&names);
    }
    if change.initial {
        page.pin_stamps(&table, &mut fixed)?;
    }
    evidence.pinned = fixed.into_iter().collect();
    Some(change)
}

/// Join verified changes in any delivery order, including explicit erases
/// that precede the records they retire. Verify referenced assets before
/// installation. None means a dependency or decoder is still needed.
pub fn native_apply(
    base: Option<&NativeCheckpoint>,
    changes: &[NativeChange],
) -> Option<NativeCheckpoint> {
    apply(base, changes.iter(), RangeUse::Display)
}

// Legacy proofs and shared projections depend on globally unique IDs.
pub(crate) fn identity_apply(changes: &[NativeChange]) -> Option<NativeCheckpoint> {
    apply(None, changes.iter(), RangeUse::Identity)
}

pub(crate) fn identity_hash(initial: NativeChange) -> Option<[u8; 32]> {
    Some(identity_apply(&[initial])?.normalized_hash())
}

// A journal path owns all of its source bytes and witnesses already.
// Avoid copying an entire page's history each time a pin is materialized.
pub(crate) fn apply_borrowed(
    base: Option<&NativeCheckpoint>,
    changes: &[&NativeChange],
) -> Option<NativeCheckpoint> {
    apply(base, changes.iter().copied(), RangeUse::Display)
}

// On a plain page, a run of consecutive new pens needs no general scene
// merge. Use the normal engine for the opening rows (including any author
// remap), then require its exact dictionary and migration on every suffix.
// The boolean belongs to ONE immutable signed row. It never certifies its
// position in a selected history, which we check again on every read.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct PenRun {
    pub first: Portable,
    pub last: Portable,
    pub parent: Portable,
}

// One bounded pure opening proof per Log. It names the exact immutable
// initial contribution (not a hash or just a clock); never serialized and
// never authorizes a suffix on its own.
#[derive(Clone, Copy)]
struct OpeningProof {
    prefix: usize,
    remaining: usize,
    last: Key,
    parent: Key,
    run: Option<PenRun>,
}
struct DenseOpeningCache {
    input: NativeChange,
    proof: OpeningProof,
}

// Like the expanded drawing cache, retain only the last hot opening on
// each worker. Other books can evict it without affecting signed state.
type OpeningSlot = std::sync::Mutex<Option<DenseOpeningCache>>;
struct LastOpening(std::sync::Weak<OpeningSlot>);

impl Drop for LastOpening {
    fn drop(&mut self) {
        if let Some(slot) = self.0.upgrade() {
            let previous = slot.lock().unwrap().take();
            drop(previous);
        }
    }
}

#[derive(Clone, Default)]
pub(crate) struct DenseOpeningSlot(std::sync::Arc<OpeningSlot>);

impl DenseOpeningSlot {
    fn lookup(&self, input: &NativeChange) -> Option<OpeningProof> {
        self.0
            .lock()
            .unwrap()
            .as_ref()
            .filter(|row| row.input == *input)
            .map(|row| row.proof)
    }

    fn store(&self, input: &NativeChange, proof: OpeningProof) {
        use std::sync::{Arc, Weak};
        thread_local! {
            static LAST: std::cell::RefCell<LastOpening> =
                const { std::cell::RefCell::new(LastOpening(Weak::new())) };
        }
        LAST.with(|slot| {
            let weak = Arc::downgrade(&self.0);
            let mut last = slot.borrow_mut();
            if !Weak::ptr_eq(&last.0, &weak) {
                *last = LastOpening(weak);
            }
        });
        *self.0.lock().unwrap() = Some(DenseOpeningCache {
            input: input.clone(),
            proof,
        });
    }
}

#[cfg(test)]
pub(crate) fn append_pens<'a>(
    rows: impl Iterator<Item = Option<(&'a NativeChange, &'a std::cell::Cell<bool>)>>,
) -> Option<(NativeCheckpoint, Option<PenRun>)> {
    append_pens_cached(rows, None)
}

pub(crate) fn append_pens_cached<'a>(
    mut rows: impl Iterator<Item = Option<(&'a NativeChange, &'a std::cell::Cell<bool>)>>,
    cached: Option<&DenseOpeningSlot>,
) -> Option<(NativeCheckpoint, Option<PenRun>)> {
    let (a, _) = rows.next()??;
    let (b, opening_checked) = rows.next()??;
    let opening = a.records.bytes.len().checked_add(b.records.bytes.len())?;
    require(a.initial && !b.initial && b.rules == RULES)?;
    // An imported or first browser save may already contain a dense page.
    // Establish its exact native opening normally, then run the same
    // conservative suffix proof on the following edit and all later rows.
    let dense_initial = a.records.bytes.len() > 64 << 10;
    let plain = |e: &Evidence| {
        *e == Evidence {
            clock: e.clock,
            ..Default::default()
        }
    };

    // A large first edit can be the run itself. Resolve the actual initial
    // page and the first pen normally, including author remaps. Only a
    // proved chain on that same layer may extend this temporary opening.
    let mut continuation = None;
    let first;
    let start = if dense_initial {
        None
    } else if opening <= 64 << 10 {
        Some(b)
    } else {
        let raw = &b.records.bytes;
        require(raw.len() <= MAX_BYTES && plain(&b.records.evidence))?;
        let mut tail = raw.strip_prefix(HEADER)?;
        require(read_block(&mut tail)?.header[3] == 9 && read_block(&mut tail)?.header[3] == 0)?;
        let offset = raw.len() - tail.len();
        let line = read_block(&mut tail)?;
        require(line.header[3] == 5 && line.extension.is_empty() && !tail.is_empty())?;
        let n = raw.len() - tail.len();
        require(a.records.bytes.len() + n <= 64 << 10)?;
        let names = authors(&raw[..n])?;
        let (pen, None) = Item::read(line.header, line.payload, &Slots::new(&names, &names)?)?
        else {
            return None;
        };
        let id = pen.links.id;
        require(pen.links.right == END && matches!(pen.value, Value::Line(_, t, None) if t == id))?;
        // This row may be selected as a later suffix in another history.
        // Its first frame must also be canonical before marking the row.
        let mut encoded = Writer::default();
        if !opening_checked.get() {
            pen.write(&mut encoded);
        }
        let exact = opening_checked.get() || encoded.data == raw[offset..n];
        continuation = Some((tail, names, id, pen.parent, exact));
        first = NativeChange {
            rules: RULES,
            initial: false,
            records: Records {
                bytes: raw[..n].to_vec(),
                evidence: Evidence {
                    clock: id.1,
                    ..Default::default()
                },
            },
        };
        Some(&first)
    };
    let cached_proof = dense_initial.then(|| cached?.lookup(a)).flatten();
    let mut cp = if cached_proof.is_some() {
        // The stored proof exists only if the normal engine returned this
        // precise canonical byte sequence and evidence without conversion.
        NativeCheckpoint { rules: CheckpointRules::Original, view: a.records.clone(), conversions: Vec::new() }
    } else if let Some(start) = start {
        apply_borrowed(None, &[a, start])?
    } else {
        apply_borrowed(None, &[a])?
    };
    require(
        cp.rules == CheckpointRules::Original
            && cp.conversions.is_empty()
            && plain(&cp.view.evidence),
    )?;
    let table = authors(cp.page())?;
    let slots = Slots::new(&table, &table)?;
    let OpeningProof {prefix,mut remaining,last,parent,run} = if let Some(proof)=cached_proof {
        proof
    } else {
        let mut body = cp.page().strip_prefix(HEADER)?;
        require(read_block(&mut body)?.header[3] == 9 && read_block(&mut body)?.header[3] == 0)?;
        let prefix = cp.page().len() - body.len();
        let page = Page::view(cp.page(), &slots, &table)?;
        require(
            page.text.is_none()
                && page.images.is_empty()
                && !page.opaque_bytes()
                && page.unbound.is_empty(),
        )?;
        let remaining = MAX_RECORDS.checked_sub(page.order.len() + page.layers.len() * 3)?;
        let (&last, final_pen) = page.items.last()?;
        let parent = final_pen.parent;
        require(last.0 != 0 && last.1 == cp.max_clock() && parent.0 == 0 && parent != ROOT)?;
        let mut prior = END;
        let mut first = None;
        let mut contiguous = true;
        for (&id, row) in &page.items {
            if matches!(row.value, Value::Group(_)) && row.parent == ROOT {
                contiguous &= id.0 == 0;
                continue;
            }
            contiguous &= id.0 == last.0 && (prior == END || id.1 == prior.1 + 1);
            first.get_or_insert(id.1);
            require(
                row.parent == parent
                    && row.links.left == prior
                    && row.links.right == END
                    && row.links.id.1 > prior.1
                    && matches!(row.value, Value::Line(_, time, None) if time == id),
            )?;
            prior = id;
        }
        require(prior == last)?;
        // Optional exact ownership proof. Nonzero layer/tree/membership clocks
        // could otherwise collide with subsequent pens. Never reject an append
        // merely because this stronger proof is unavailable.
        let run = (contiguous
            && parent.0 == 0
            && page
                .layers
                .keys()
                .chain(page.trees.keys())
                .all(|id| id.0 == 0)
            && page.layers.values().all(|node| node.target(0x7c).is_none())
            && page
                .attached([parent])
                .is_some_and(|a| a.get(&parent) == Some(&true)))
        .then(|| PenRun {
            first: (uuid(table[&last.0]), first.unwrap()),
            last: (uuid(table[&last.0]), last.1),
            parent: (SYSTEM, parent.1),
        });
        drop(page);
        let proof=OpeningProof {prefix,remaining,last,parent,run};
        if dense_initial && a.records.bytes.len() <= 2 << 20 && cp.view == a.records {
            if let Some(cache)=cached { cache.store(a,proof); }
        }
        proof
    };
    let mut prior=last;
    // Check later edges against the claimed end before rebuilding a large
    // opening. The opening must still prove that exact end below.
    let continuation = if let Some((tail, names, id, layer, exact)) = continuation {
        let map = Slots::new(&names, &table)?;
        require(map.resolve(id)? == (last, None) && map.resolve(layer)? == (parent, None))?;
        let clock = b.records.evidence.clock;
        require(clock > prior.1 && clock < LIMIT)?;
        remaining = remaining.checked_sub(usize::try_from(clock - prior.1).ok()?)?;
        prior.1 = clock;
        Some((tail, map, clock, exact && id == last && layer == parent))
    } else {
        None
    };
    let mut budget = MAX_INPUT.checked_sub(if dense_initial { a.records.bytes.len() } else { opening })?;
    let mut canonical = Writer::default();
    let mut spans = Vec::new();
    let mut size = cp.page().len();
    for source in dense_initial.then_some(Some((b,opening_checked))).into_iter().chain(rows) {
        let (edit, checked) = source?;
        let records = &edit.records;
        let clock = records.evidence.clock;
        require(
            edit.rules == RULES
                && !edit.initial
                && clock > prior.1
                && clock < LIMIT
                && plain(&records.evidence),
        )?;
        budget = budget.checked_sub(records.bytes.len())?;
        remaining = remaining.checked_sub(usize::try_from(clock - prior.1).ok()?)?;
        let bytes = records.bytes.strip_prefix(&cp.page()[..prefix])?;
        require(bytes.len() <= MAX_BYTES - size)?;
        size += bytes.len();
        spans.push(bytes);
        let mut data = bytes;
        if checked.get() {
            // Revalidate the edge to this selection. No prior samples need
            // decoding again, even for a large pen in a one-row assignment.
            let mut first = read_block(&mut data)?.payload;
            require(slots.key(&mut first, 0x1f)? == parent)?;
            let edge = Links::read(&mut first, &slots)?;
            // An opening can begin after a gap or change of author. A
            // suffix must still be consecutive in this selection.
            require(edge.left == prior && edge.id == (prior.0, prior.1 + 1))?;
            prior.1 = clock;
            continue;
        }
        canonical.data.clear();
        append_run(data, &slots, parent, clock, &mut prior, &mut canonical)?;
        require(canonical.data == bytes)?;
        checked.set(true);
    }
    // A late non-append must not build and discard another whole page.
    drop(canonical);
    let suffix = size - cp.view.bytes.len();
    if let Some((tail, map, clock, exact)) = continuation {
        let mut out = Writer {
            data: std::mem::take(&mut cp.view.bytes),
            ..Default::default()
        };
        if exact && opening_checked.get() {
            // Every pen in this verified chain uses the same author and
            // layer. A slot move still requires a rewrite.
            require(tail.len() <= MAX_BYTES - size)?;
            out.data.reserve(tail.len() + suffix);
            out.data.extend_from_slice(tail);
        } else {
            let start = out.data.len();
            let mut cursor = last;
            append_run(tail, &map, parent, clock, &mut cursor, &mut out)?;
            if exact && out.data[start..] == *tail {
                opening_checked.set(true);
            }
        }
        // Remapped author slots can change the encoded length.
        require(out.data.len() <= MAX_BYTES - suffix)?;
        cp.view.bytes = out.data;
    }
    cp.view.bytes.reserve(suffix);
    for span in spans {
        cp.view.bytes.extend_from_slice(span);
    }
    cp.view.evidence.clock = prior.1;
    Some((
        cp,
        run.map(|mut r| {
            r.last.1 = prior.1;
            r
        }),
    ))
}

impl NativeCheckpoint {
    /// Extend the ownership proof of an exact, cached current plain page.
    /// The ordinary materializer has already checked this checkpoint and
    /// its input budgets; this deliberately only proves a preserved raw
    /// prefix and an exact canonical suffix of fresh, adjacent pens.
    pub(crate) fn extended_pen_run(&self, before: &[u8], old: PenRun) -> Option<PenRun> {
        let clock = self.max_clock();
        require(
            self.rules == CheckpointRules::Original
                && self.conversions.is_empty()
                && self.view.evidence == (Evidence { clock, ..Default::default() })
                && old.first.0 == old.last.0
                && old.first.1 <= old.last.1
                && old.parent.0 == SYSTEM
                && old.parent.1 > ROOT.1
                && clock > old.last.1
                && clock < LIMIT
                && self.page().len() <= MAX_BYTES,
        )?;
        let suffix = self.page().strip_prefix(before)?;
        require(!suffix.is_empty())?;
        let table = authors(before)?;
        let (&slot, _) = table.iter().find(|(_, name)| uuid(**name) == old.last.0)?;
        require(slot != 0)?;
        let slots = Slots::new(&table, &table)?;
        let mut cursor = (slot, old.last.1);
        let mut encoded = Writer::default();
        append_run(suffix, &slots, (0, old.parent.1), clock, &mut cursor, &mut encoded)?;
        require(encoded.data == suffix && slots.1.get() <= clock)?;
        Some(PenRun { last: (old.last.0, clock), ..old })
    }
}

fn append_run(
    mut data: &[u8],
    slots: &Slots,
    parent: Key,
    clock: u64,
    prior: &mut Key,
    out: &mut Writer,
) -> Option<()> {
    while !data.is_empty() {
        let block = read_block(&mut data)?;
        require(block.header[3] == 5 && block.extension.is_empty())?;
        let (item, missing) = Item::read(block.header, block.payload, slots)?;
        let next = (prior.0, prior.1 + 1);
        require(
            next.1 <= clock
                && item.parent == parent
                && item.links.left == *prior
                && item.links.right == END
                && item.links.id == next
                && missing.is_none()
                && matches!(item.value, Value::Line(_, time, None) if time == next),
        )?;
        item.write(out);
        require(out.data.len() <= MAX_BYTES)?;
        *prior = next;
    }
    require(prior.1 == clock)
}

fn apply<'a>(
    base: Option<&'a NativeCheckpoint>,
    changes: impl Iterator<Item = &'a NativeChange> + Clone,
    usage: RangeUse,
) -> Option<NativeCheckpoint> {
    let old = if let Some(cp) = base {
        Some(cp.inputs()?)
    } else {
        None
    };
    require(changes.clone().all(|c| c.rules == RULES))?;
    combine(
        old.into_iter().flatten().chain(
            changes
                .filter(|c| !c.is_empty())
                .map(|c| (&c.records, c.initial, None)),
        ),
        usage,
    )
}

pub fn native_merge(a: &NativeCheckpoint, b: &NativeCheckpoint) -> Option<NativeCheckpoint> {
    combine(a.inputs()?.chain(b.inputs()?), RangeUse::Display)
}

/// Hash only facts recoverable from a native page. Use the checkpoint method
/// when comparing two peers that have retained the original move evidence.
pub fn native_hash(page: &[u8]) -> Option<[u8; 32]> {
    Some(native_apply(None, &[native_changes(None, page)?])?.normalized_hash())
}

fn combine<'a>(
    inputs: impl Iterator<Item = Input<'a>>,
    usage: RangeUse,
) -> Option<NativeCheckpoint> {
    let mut groups = BTreeMap::<Conversion, Vec<Source>>::new();
    let mut budget = MAX_INPUT;
    let mut seen = HashSet::new();
    for (records, initial, checkpoint) in inputs {
        if !seen.insert((records, initial, checkpoint)) {
            continue;
        }
        require(seen.len() <= MAX_RECORDS)?;
        budget = budget
            .checked_sub(records.bytes.len())?
            .checked_sub(checkpoint.map_or(0, |(m, _, _)| m.hidden.len()))?;
        if let Some((m, row, _)) = checkpoint {
            // Three bounded IDs, one deletion length and one format field.
            require(row.len() <= 64)?;
            budget = budget.checked_sub(row.len())?;
            require(m.retired.len() <= MAX_RECORDS && m.hidden.len() <= MAX_BYTES)?;
            budget = budget.checked_sub(m.retired.len() * size_of::<Move>())?;
            if let Some(keys) = &m.plain {
                require(keys.len() <= MAX_RECORDS)?;
                budget = budget.checked_sub(keys.len() * size_of::<Key>())?;
            }
        }
        let source = Source::read(records, initial, checkpoint)?;
        groups
            .entry(source.migration.conversion())
            .or_default()
            .push(source);
    }
    let mut conversions = Vec::new();
    let mut frames = Vec::new();
    let mut omitted = Vec::new();
    let mut chronological = false;
    for sources in groups.into_values() {
        require(sources.iter().any(|s| s.initial))?;
        let (page, hidden, row, observed) = materialize::join(&sources, usage)?;
        chronological |= observed;
        omitted.push(serde_bytes::ByteBuf::from(row));
        conversions.push(page);
        frames.push(hidden);
    }
    let view = if conversions.len() == 1 {
        conversions.pop()?
    } else {
        let sources = conversions
            .iter()
            .zip(&frames)
            .zip(&omitted)
            .map(|((r, hidden), row)| Source::read(r, true, Some((hidden, row, false))))
            .collect::<Option<Vec<_>>>()?;
        materialize::join(&sources, usage)?.0
    };
    Some(NativeCheckpoint {
        rules: if omitted.iter().any(|row| !row.is_empty()) {
            CheckpointRules::Formatting(frames, omitted)
        } else if chronological && conversions.is_empty() {
            CheckpointRules::Chronological(frames)
        } else if frames.iter().any(|m| m.plain.is_some())
            || !view.evidence.winners.is_empty()
            || conversions.iter().any(|r| !r.evidence.winners.is_empty())
        {
            CheckpointRules::Moves(frames)
        } else {
            CheckpointRules::Original
        },
        view,
        conversions,
    })
}

// The legacy proof path must preserve the old journal's exact bytes and
// physical slot assignments. Route native decisions it did not implement
// through the new engine. Never synthesize a photo link by comparing pixels.
pub(in crate::ink) fn needs_native_pair(base: &[u8], incoming: &[u8], live: &[u8]) -> Option<bool> {
    fn profile(bytes: &[u8], table: &Table) -> Option<(Migration, bool, bool, bool)> {
        let mut data = bytes.strip_prefix(HEADER)?;
        let mut migration = Migration::default();
        let mut image = false;
        let mut possible_move = false;
        let mut roots = 0;
        let mut infos = 0;
        let mut prelude = true;
        while !data.is_empty() {
            let frame = read_block(&mut data)?;
            match frame.header[3] {
                0 if prelude => migration = Migration::read(&mut &*frame.payload, table)?,
                14 | 15 => image = true,
                7 => roots += 1,
                13 => infos += 1,
                // Only an optional ID and a fixed-width attribute can
                // follow the pen move tag. A match needs a full parse.
                5 => possible_move |= frame.payload.iter().rev().take(17).any(|&v| v == 0x7f),
                1..=4 | 8 | 10 => (),
                9 if prelude => (),
                // Scene text, opaque records and late author tables
                // need the same checks as a signed native delta.
                _ => return Some((migration, image, possible_move, true)),
            }
            prelude &= prelude_frame(frame.header[3], frame.header[1]);
        }
        Some((migration, image, possible_move, roots > 1 || infos > 1))
    }
    let a = authors(incoming)?;
    let mut b = authors(live)?;
    let (left, a_image, a_pen, a_native) = profile(incoming, &a)?;
    let (right, b_image, b_pen, b_native) = profile(live, &b)?;
    // Both editors can have already flattened a repeated source frame.
    if a_native || b_native || left.id != right.id || profile(base, &authors(base)?)?.3 {
        return Some(true);
    }
    if !(a_image || b_image || (a_pen && b_pen)) {
        return Some(false);
    }
    let current = Page::view(live, &Slots::new(&b, &b)?, &b)?;
    extend_authors(&mut b, &a)?;
    let draft = Page::view(incoming, &Slots::new(&a, &b)?, &b)?;
    if a_pen && b_pen {
        let moved = |p: &Page| {
            p.items
                .values()
                .filter_map(|i| match i.value {
                    Value::Line(_, _, Some(first)) => Some(first),
                    _ => None,
                })
                .collect::<BTreeSet<_>>()
        };
        if !moved(&draft).is_disjoint(&moved(&current)) {
            return Some(true);
        }
    }
    let linked = |page: &Page| {
        page.items
            .values()
            .any(|i| matches!(i.value, Value::Image(p) if p.origin().is_some()))
    };
    let placements = |page: &Page| {
        page.items
            .iter()
            .filter_map(|(&key, item)| matches!(item.value, Value::Image(_)).then_some(key))
            .collect::<BTreeSet<_>>()
    };
    let x = placements(&draft);
    let y = placements(&current);
    let copies = !x.is_disjoint(&y)
        && x.iter().any(|id| !current.items.contains_key(id))
        && y.iter().any(|id| !draft.items.contains_key(id));
    Some(
        linked(&draft)
            || linked(&current)
            || copies
            || (!current.images.is_empty()
                && !draft.images.is_empty()
                && current.images != draft.images),
    )
}

#[cfg(test)]
mod reference;

// The tablet can pack a run of erased pens into a single row. A merge
// still has the individual boundaries from the installed copy. Verify
// those ranges without expanding a possibly very long deletion.
impl NativeCheckpoint {
    pub(super) fn packed_erases_match(&self, stock: &Self) -> Option<()> {
        require(self.conversions.is_empty() && stock.conversions.is_empty())?;
        // An erased pen no longer carries its value on disk. Retain the
        // original insertion evidence only for IDs in matching erasures.
        let mut plain = BTreeSet::new();
        let mut moves = BTreeSet::new();
        let mut check_links = |prior: &[Move], observed: &[Move]| -> Option<()> {
            let mut remaining: BTreeSet<_> = prior.iter().copied().collect();
            for pair in observed {
                require(remaining.remove(pair))?;
            }
            for (origin, target) in remaining {
                moves.extend([origin, target]);
            }
            Some(())
        };
        if self.rules != stock.rules {
            let (CheckpointRules::Moves(a), CheckpointRules::Moves(b)) =
                (&self.rules, &stock.rules)
            else {
                return None;
            };
            let ([a], [b]) = (a.as_slice(), b.as_slice()) else {
                return None;
            };
            require(a.hidden == b.hidden)?;
            check_links(&a.retired, &b.retired)?;
            plain.extend(a.plain.as_ref()?.iter().copied());
            for key in b.plain.as_ref()? {
                require(plain.remove(key))?;
            }
        }
        let mut evidence = self.view.evidence.clone();
        // Moving a pen and then erasing it leaves two empty rows on
        // disk. Keep the witnessed move only if both rows are erased.
        check_links(&evidence.winners, &stock.view.evidence.winners)?;
        evidence.winners.clone_from(&stock.view.evidence.winners);
        let mut implicit: BTreeSet<_> =
            std::mem::take(&mut evidence.implicit).into_iter().collect();
        for id in &stock.view.evidence.implicit {
            require(implicit.remove(id))?;
        }
        evidence.implicit.clone_from(&stock.view.evidence.implicit);
        require(evidence == stock.view.evidence)?;
        let names = authors(self.page())?;
        require(names == authors(stock.page())?)?;
        let slots = Slots::new(&names, &names)?;
        let earlier = Page::read(self.page(), &slots)?;
        let later = Page::read(stock.page(), &slots)?;
        require(
            earlier.extensions.is_empty()
                && later.extensions.is_empty()
                && earlier.format == later.format,
        )?;
        let erased = |i: &Item| {
            matches!(i.header[3], 5 | 8) && i.value == Value::Empty && i.links.deleted != 0
        };
        // Repacking pens can reorder existing group tombstones. A group
        // tombstone must still match in full, including its exact range.
        // PageInfo load statistics can change on opening. Its header,
        // fields and any extension bytes must still agree (format above).
        let stable = |p: &Page, row: &Record| match row {
            Record::Raw(bytes) if bytes[7] == 10 => false,
            Record::Item(key) if p.items.get(key).is_some_and(erased) => false,
            _ => true,
        };
        let a = scene::rows(self.page())
            .zip(&earlier.order)
            .filter(|(_, r)| stable(&earlier, r))
            .map(|(b, _)| b);
        let b = scene::rows(stock.page())
            .zip(&later.order)
            .filter(|(_, r)| stable(&later, r))
            .map(|(b, _)| b);
        require(a.eq(b))?;
        let mut parts: HashMap<_, _> = earlier
            .items
            .values()
            .filter(|i| erased(i))
            .map(|i| (i.links.id, i))
            .collect();
        for run in later.items.values().filter(|i| erased(i)) {
            let mut key = run.links.id;
            let mut left = run.links.left;
            while key.1 < run.end() {
                let part = parts.remove(&key)?;
                require(
                    (run.header[3] == 5 || part.links.deleted == run.links.deleted)
                        && part.parent == run.parent
                        && part.header == run.header
                        && part.links.left == left
                        && part.links.right == run.links.right
                        && part.end() <= run.end(),
                )?;
                if run.header[3] == 5 {
                    if part.links.deleted == 1 {
                        plain.remove(&key);
                        moves.remove(&resolved(key, &names));
                    }
                    if run.links.deleted > 1 {
                        implicit.remove(&resolved(key, &names));
                    }
                }
                key.1 = part.end();
                left = (key.0, key.1 - 1);
            }
        }
        require(parts.is_empty() && implicit.is_empty() && plain.is_empty() && moves.is_empty())
    }
}
