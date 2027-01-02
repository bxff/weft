//! Display order for a v6 scene or text sequence. File order and page-local
//! author numbers are not sequence positions.
use std::cmp::Reverse;
use std::collections::{BTreeMap, BinaryHeap};

/// UUID bytes as stored in the author table, followed by the native clock.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct Id(pub [u8; 16], pub u64);

/// Native field registers and linked pen/photo placements prefer the largest
/// clock, then the smallest wire UUID. This differs from sequence priority.
/// Callers decide whether an identical stamp is a physical repeat or a conflict.
pub(crate) fn register_rank<A>((author, clock): (A, u64)) -> (u64, Reverse<A>) {
    (clock, Reverse(author))
}

/// Concurrent memberships of one group in a parent prefer the larger
/// wire UUID at equal clocks, unlike field registers.
pub(crate) fn membership_rank<A>((author, clock): (A, u64)) -> (u64, A) {
    (clock, author)
}

#[derive(Clone, Copy, Debug)]
pub struct Item {
    pub id: Id,
    pub left: Option<Id>,
    pub right: Option<Id>,
    /// A live scene item occupies one clock. A compact deletion occupies the
    /// whole interval, including implicit IDs which other items can reference.
    pub len: u64,
}

// Only the native page reader can distinguish an actual pen from a
// photo, an opaque extension, a move, or a generated retirement.
#[cfg_attr(target_arch = "wasm32", allow(dead_code))]
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum SceneRow {
    ErasedPen,
    PlainPen,
    Other,
}

const END: usize = usize::MAX;

struct Node {
    item: Item,
    next: usize,
    seen: usize,
    linked: bool,
    right_before_left: bool,
    // Rechecking a long sibling gap can visit a node many times. Only a
    // link to an exact interval start is permanent. A split leaves the
    // start in place, whereas an interior or missing ID can still move.
    // A compact index fits beside the flag, even on a 64-bit build.
    exact_left: u32,
}

struct List {
    nodes: Vec<Node>,
    // The join often supplies disjoint ranges in ID order. Their starts
    // never move, even when an interval is split during replay.
    sorted: usize,
    starts: BTreeMap<Id, usize>,
    positions: Vec<usize>,
    walked: usize,
    head: usize,
    tail_erase: Option<(Id, Id)>,
}

impl List {
    fn find(&self, origin: Option<Id>) -> usize {
        let Some(id) = origin else { return END };
        if self.sorted != 0 {
            let end = self.nodes[..self.sorted].partition_point(|v| v.item.id <= id);
            if end != 0 {
                let node = &self.nodes[end - 1];
                let start = node.item.id;
                if start.0 == id.0 && id.1 - start.1 < node.item.len {
                    // A physical reader can refer to a later frame. It
                    // isn't visible until its turn in the replay.
                    return if node.linked { end - 1 } else { END };
                }
            }
            // A suffix created by a split has its own dynamic start.
        }
        let Some((&start, &i)) = self.starts.range(..=id).next_back() else {
            return END;
        };
        if start.0 == id.0 && id.1 - start.1 < self.nodes[i].item.len {
            i
        } else {
            END
        }
    }

    fn origin(&self, node: &Node) -> usize {
        if node.exact_left == u32::MAX {
            return self.find(node.item.left);
        }
        let index = node.exact_left as usize;
        debug_assert_eq!(self.find(node.item.left), index);
        index
    }

    fn next(&self, index: usize) -> usize {
        if index == END {
            self.head
        } else {
            self.nodes[index].next
        }
    }

    fn link(&mut self, prev: usize, i: usize) -> Result<(), &'static str> {
        let next = self.next(prev);
        let node = &mut self.nodes[i];
        if node.linked || (i >= self.sorted && self.starts.insert(node.item.id, i).is_some()) {
            return Err("Duplicate native sequence ID");
        }
        node.linked = true;
        node.next = next;
        if prev == END {
            self.head = i;
        } else {
            self.nodes[prev].next = i;
        }
        Ok(())
    }

    // Both origins can name the inside of a single run. Keep an interval for
    // each side of that gap. A billion deleted clocks need only two nodes.
    fn split(&mut self, i: usize, after: Id) -> Result<usize, &'static str> {
        let mut item = self.nodes[i].item;
        let prefix = after.1 - item.id.1 + 1;
        if prefix >= item.len {
            return Err("Inverted native sequence origins");
        }
        self.nodes[i].item.len = prefix;
        item.id.1 += prefix;
        item.left = Some(after);
        item.len -= prefix;
        let suffix = self.nodes.len();
        self.nodes.push(Node {
            item,
            next: END,
            seen: END,
            linked: false,
            right_before_left: self.nodes[i].right_before_left,
            exact_left: u32::MAX,
        });
        self.link(i, suffix)?;
        Ok(suffix)
    }

    fn before(&mut self, mut first: usize, last: usize) -> bool {
        if first == END || last == END || first == last {
            return first != END;
        }
        // Many siblings can compare the same long spans. Index the linked
        // nodes only after uncached walks have paid for a full traversal.
        // Inserting a link (including a split suffix) never reorders old
        // links. A new node has no position until the next traversal.
        if self.walked >= self.nodes.len() {
            self.positions.resize(self.nodes.len(), 0);
            let mut cursor = self.head;
            let mut position = 1;
            while cursor != END {
                self.positions[cursor] = position;
                position += 1;
                cursor = self.nodes[cursor].next;
            }
            self.walked = 0;
        }
        if let (Some(&a), Some(&b)) = (self.positions.get(first), self.positions.get(last)) {
            if a != 0 && b != 0 {
                return a < b;
            }
        }
        while first != END {
            if first == last {
                return true;
            }
            self.walked += 1;
            first = self.nodes[first].next;
        }
        false
    }

    fn integrate(
        &mut self,
        i: usize,
        previous: usize,
        native_text: bool,
    ) -> Result<(), &'static str> {
        let item = self.nodes[i].item;
        let left = self.find(item.left);
        let mut right = self.find(item.right);
        if left != END && Some(self.nodes[left].item.id) == item.left {
            self.nodes[i].exact_left = u32::try_from(left).unwrap_or(u32::MAX);
        }
        if let Some((_, target)) = self.tail_erase.filter(|&(id, _)| id == item.id) {
            // At the last clock C96090 returns the unsplit node. C9F1B4
            // takes its predecessor and the forward scan finds this same
            // node immediately. Keep both original links for later siblings.
            if left == END
                || left == self.head
                || right != left
                || self.nodes[left].item.id != target
                || target.1.checked_add(self.nodes[left].item.len - 1) != item.left.map(|id| id.1)
            {
                return Err("Missing text erase target");
            }
            let mut prev = self.head;
            while self.nodes[prev].next != left {
                prev = self.nodes[prev].next;
                if prev == END {
                    return Err("Missing native predecessor");
                }
            }
            return self.link(prev, i);
        }
        if left != END && right == left {
            let after = item.left.unwrap();
            if item.right.unwrap().1 > after.1 {
                right = self.split(left, after)?;
            } else {
                right = END;
            }
        }
        let mut cursor = self.next(left);
        if cursor == right {
            return self.link(left, i);
        }
        // Large pages often contain thousands of consecutive independent
        // tombstones in one gap. The last sibling is already at the boundary.
        if previous != END {
            let last = &self.nodes[previous];
            if last.next == right
                && last.item.left == item.left
                && last.item.right == item.right
                && last.item.id < item.id
            {
                return self.link(previous, i);
            }
        }

        // The 3.29 text reader looks for the right origin only FORWARD
        // from the resolved left (C9F1C8 -> C9B1D0). A distinct older
        // run before that left is out of range. Keep the original edge
        // for later sibling comparisons and serialization.
        if native_text
            && left != END
            && right != END
            && item.left.is_some_and(|id| id.1 > 0 && id.1 < item.id.1)
            && item.right.is_some_and(|id| id.1 > 0 && id.1 < item.id.1)
            && !self.before(cursor, right)
        {
            self.nodes[i].right_before_left = true;
            right = END;
        }

        // At the start the first item also acts as the comparison anchor.
        // This is observable: A and B at the start, C after A, can give ABC.
        // The same edits after a real prefix L give LACB.
        let anchor = if left == END { self.head } else { left };
        let mut after = left;
        let mut held = false;
        while cursor != right && cursor != END {
            let sibling = self.nodes[cursor].item;
            let origin = self.origin(&self.nodes[cursor]);
            let origin = if origin == END { self.head } else { origin };
            if origin == anchor {
                let bound = self.find(sibling.right);
                if bound == right {
                    // A nonzero, missing right origin is distinct from an
                    // explicit end when examining an existing sibling.
                    if (bound != END || sibling.right.is_none()) && item.id < sibling.id {
                        break;
                    }
                    held = false;
                } else {
                    // Hold the gap before a more tightly bounded branch,
                    // including its descendants, until another sibling wins.
                    held = self.before(bound, right);
                }
            } else if self.nodes[origin].seen != i {
                // Its origin precedes the start of the current gap.
                break;
            }
            if !held {
                after = cursor
            }
            self.nodes[cursor].seen = i;
            cursor = self.nodes[cursor].next;
        }
        self.link(after, i)
    }

    // A late browser label can sort inside an old erase even though no
    // erase depends on it. Find terminal trees of plain pen appends. None
    // has a right origin. If any other record uses either end of a tree,
    // protect its entire path back to the root. Each pen is marked at most
    // once. All records and all live constraints still go through validate.
    fn terminal_pens(&self, rows: &[SceneRow]) -> Vec<bool> {
        let mut terminal: Vec<_> = self
            .nodes
            .iter()
            .zip(rows)
            .map(|(n, kind)| {
                *kind == SceneRow::PlainPen
                    && n.item.right.is_none()
                    && n.item.len == 1
                    && self.origin(n) != END
            })
            .collect();
        for (i, node) in self.nodes.iter().enumerate() {
            if terminal[i] {
                continue;
            }
            for mut at in [self.origin(node), self.find(node.item.right)] {
                while at != END && terminal[at] {
                    terminal[at] = false;
                    at = self.origin(&self.nodes[at]);
                }
            }
        }
        terminal
    }

    // An erased singleton can follow the tail of a compact erase with a
    // right origin pointing BACK to an older erased pen. The forward scan
    // cannot reach it. Both anchors must be erased pens, with only erased
    // pens or independent terminal appends between them. Keep both links.
    fn pen_bounds(&mut self, order: &[usize], row: &dyn Fn(usize) -> SceneRow) {
        let rows: Vec<_> = (0..self.nodes.len()).map(row).collect();
        let terminal = self.terminal_pens(&rows);
        let mut start = 0;
        let mut erased_from = vec![END; self.nodes.len()];
        for (position, &i) in order.iter().enumerate() {
            if terminal[i] {
                continue;
            }
            if rows[i] != SceneRow::ErasedPen {
                start = position + 1;
                continue;
            }
            erased_from[i] = start;
            let item = self.nodes[i].item;
            let (Some(left), Some(right)) = (item.left, item.right) else {
                continue;
            };
            let anchor = self.find(Some(left));
            let (Some(range), Some(older)) = (
                self.nodes.get(anchor),
                self.nodes.get(self.find(Some(right))),
            ) else {
                continue;
            };
            if item.len == 1
                && range.item.id.1 + (range.item.len - 1) == left.1
                && older.item.id == right
                && older.item.len == 1
                && erased_from[anchor] <= older.seen
                && older.seen < range.seen
                && range.seen < position
            {
                self.nodes[i].right_before_left = true;
            }
        }
    }

    fn validate(&self, skip: impl Fn(Id) -> bool) -> Result<(), &'static str> {
        for node in self
            .nodes
            .iter()
            .filter(|node| node.item.len != 0 && !skip(node.item.id))
        {
            let left = self.origin(node);
            let right = self.find(node.item.right);
            if (left != END
                && self.tail_erase.is_none_or(|(id, _)| id != node.item.id)
                && self.nodes[left].seen >= node.seen)
                || (right != END && !node.right_before_left && self.nodes[right].seen <= node.seen)
            {
                return Err("Cyclic CRDT sequence origins");
            }
        }
        Ok(())
    }
}

fn integrate(
    items: Vec<Item>,
    order: &mut [usize],
    stored: &[usize],
    native_text: bool,
    tail_erase: Option<(Id, Id)>,
) -> Result<List, &'static str> {
    // Overlapping, empty or unordered input needs the original insertion
    // index. In particular, an unlinked start mustn't hide a compact erase.
    let mut end = None;
    let sorted = items.iter().all(|item| {
        let Id(author, clock) = item.id;
        let Some(last) = item.len.checked_sub(1).and_then(|n| clock.checked_add(n)) else {
            return false;
        };
        end.replace(Id(author, last)).is_none_or(|id| id < item.id)
    });
    let mut list = List {
        tail_erase,
        head: END,
        sorted: if sorted { items.len() } else { 0 },
        nodes: items
            .into_iter()
            .map(|item| Node {
                item,
                next: END,
                seen: END,
                linked: false,
                right_before_left: false,
                exact_left: u32::MAX,
            })
            .collect(),
        starts: BTreeMap::new(),
        positions: Vec::new(),
        walked: 0,
    };
    let mut prior = END;
    for &i in stored {
        list.link(prior, i)?;
        prior = i;
    }
    let mut pending = &mut order[..];
    while let Some(&first) = pending.first() {
        let item = list.nodes[first].item;
        let count = pending
            .iter()
            .take_while(|&&i| {
                let other = &list.nodes[i].item;
                other.left == item.left && other.right == item.right
            })
            .count();
        let (group, rest) = pending.split_at_mut(count);
        pending = rest;
        // A batch of concurrent siblings in an empty gap is already
        // completely ordered by identity. Alternating authors otherwise
        // require a scan of the whole gap for each new tombstone.
        if group.len() > 1 {
            let right = list.find(item.right);
            if (right != END || item.right.is_none()) && list.next(list.find(item.left)) == right {
                group.sort_unstable_by_key(|&i| list.nodes[i].item.id);
            }
        }
        let mut previous = END;
        for &i in group.iter() {
            list.integrate(i, previous, native_text)?;
            previous = i;
        }
    }
    Ok(list)
}

fn replay(
    items: Vec<Item>,
    order: &mut [usize],
    expanded: Option<&BTreeMap<Id, usize>>,
    strict: bool,
    native_text: bool,
    scene: Option<&dyn Fn(usize) -> SceneRow>,
) -> Result<Vec<usize>, &'static str> {
    let count = items.len();
    let mut list = integrate(items, order, &[], native_text, None)?;
    let mut out = Vec::with_capacity(count);
    let mut cursor = list.head;
    let mut position = 0;
    while cursor != END {
        if let Some(ids) = expanded {
            // Expand only the input IDs, including any moved to a suffix.
            let item = list.nodes[cursor].item;
            let end = Id(item.id.0, item.id.1 + (item.len - 1));
            out.extend(ids.range(item.id..=end).map(|(_, &index)| index));
        } else if cursor < count {
            // A compact tombstone's suffix has no separate source record.
            out.push(cursor);
        }
        list.nodes[cursor].seen = position;
        position += 1;
        cursor = list.nodes[cursor].next;
    }
    if out.len() != count {
        return Err("Overlapping native sequence ranges");
    }
    if strict {
        if let Err(error) = list.validate(|_| false) {
            // A split introduces nodes without their own typed source.
            let classify = scene.filter(|_| list.nodes.len() == count).ok_or(error)?;
            list.pen_bounds(&out, classify);
            list.validate(|_| false)?;
        }
    }
    Ok(out)
}

/// Check the physical record order as xochitl would read it, without the
/// chronological sort used when joining independently received records.
#[cfg_attr(
    target_arch = "wasm32",
    allow(dead_code, reason = "The standalone page codec omits archive imports")
)]
pub(crate) fn file_sequence(items: Vec<Item>) -> Result<Vec<usize>, &'static str> {
    let mut indices: Vec<_> = (0..items.len()).collect();
    replay(items, &mut indices, None, false, true, None)
}

/// Ordered input indices, tombstones included. Valid native operations have
/// strictly older origins. Replay by clock then mapped UUID so a divergent
/// native arrival order cannot change the result after sync or reopening.
pub fn sequence(source: &[Item], reject_cycles: bool) -> Result<Vec<usize>, &'static str> {
    sequence_with_bounds(source, reject_cycles, false, None)
}

/// The native page reader can identify real pen tombstones, unlike the
/// generic scene and text ordering APIs.
#[cfg_attr(
    target_arch = "wasm32",
    allow(
        dead_code,
        reason = "The standalone page codec has no typed erase evidence"
    )
)]
pub(crate) fn native_scene_order(
    source: &[Item],
    scene: impl Fn(usize) -> SceneRow,
) -> Result<Vec<usize>, &'static str> {
    sequence_with_bounds(source, true, false, Some(&scene))
}

fn sequence_with_bounds(
    source: &[Item],
    reject_cycles: bool,
    native_text: bool,
    scene: Option<&dyn Fn(usize) -> SceneRow>,
) -> Result<Vec<usize>, &'static str> {
    let mut items = source.to_vec();
    let mut chronological: Vec<_> = (0..items.len()).collect();
    chronological.sort_unstable_by_key(|&i| (items[i].id.1, items[i].id.0));
    for item in &mut items {
        item.len = item.len.max(1);
        if item.id.1.checked_add(item.len - 1).is_none() {
            return Err("Invalid native sequence range");
        }
    }
    if items.iter().any(forward) {
        let by_id: BTreeMap<_, _> = items
            .iter()
            .enumerate()
            .map(|(i, item)| (item.id, i))
            .collect();
        if by_id.len() != source.len() {
            return Err("Duplicate native sequence ID");
        }
        coalesce(&mut items, &mut chronological, &by_id, &[])?;
        if chronological.iter().any(|&i| forward(&items[i])) {
            return projected_order(source, &by_id, reject_cycles);
        }
        return replay(
            items,
            &mut chronological,
            Some(&by_id),
            reject_cycles,
            native_text,
            None,
        );
    }
    replay(
        items,
        &mut chronological,
        None,
        reject_cycles,
        native_text,
        scene,
    )
}

fn forward(item: &Item) -> bool {
    item.left.is_some_and(|id| id.1 >= item.id.1) || item.right.is_some_and(|id| id.1 >= item.id.1)
}

fn coalesce(
    items: &mut [Item],
    chronological: &mut Vec<usize>,
    by_id: &BTreeMap<Id, usize>,
    pinned: &[bool],
) -> Result<(), &'static str> {
    // Expanded text uses reciprocal links within each native run.
    // Reconstitute those intervals before replay: a single left origin
    // inside a run inserts after the whole run. Only two interior
    // origins cause the native reader to split it.
    for &i in chronological.iter().rev() {
        let item = items[i];
        if let Some(right) = item.right {
            if item.id.0 == right.0 && item.id.1.checked_add(item.len) == Some(right.1) {
                if let Some(&j) = by_id.get(&right) {
                    if !pinned.get(j).copied().unwrap_or(false)
                        && items[j].left == Some(Id(item.id.0, right.1 - 1))
                    {
                        items[i].right = items[j].right;
                        items[i].len = items[i]
                            .len
                            .checked_add(items[j].len)
                            .ok_or("Invalid native sequence range")?;
                        items[j].len = 0;
                    }
                }
            }
        }
    }
    chronological.retain(|&i| items[i].len > 0);
    Ok(())
}

/// A physical slice of the original text run. Offsets and lengths are
/// native clocks (UTF-16 units for strings), not UTF-8 bytes.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Run {
    pub index: usize,
    pub offset: u64,
    pub len: u64,
}

/// Preserve a witnessed display snapshot and replay only subsequent edits.
/// `stored` contains distinct source indices in their original display order.
/// A canonical checkpoint produced by replay is not a new witness. Supply
/// an empty slice for a chronological source or an ordinary collection of
/// operations. The result includes all parts of a split run, including
/// erased portions, without enumerating its clocks.
pub fn sequence_runs(source: &[Item], stored: &[usize]) -> Result<Vec<Run>, &'static str> {
    ordered_runs(source, stored, Replay::Shared, None, None)
}

/// Chronological native text uses a directional right lookup. A witnessed
/// snapshot or an unverified combination of repeated roots stays strict.
pub fn native_text_runs(source: &[Item], stored: &[usize]) -> Result<Vec<Run>, &'static str> {
    ordered_runs(
        source,
        stored,
        if stored.is_empty() {
            Replay::Native
        } else {
            Replay::Shared
        },
        None,
        None,
    )
}

// Only the page reader can prove the value types of the erased row
// and its target. Ordinary scene and text sequences remain strict.
pub fn native_tail_erase(
    source: &[Item],
    erased: Id,
    target: Id,
) -> Result<Vec<Run>, &'static str> {
    // The browser coalesces reciprocal character links before replay.
    // It can place this hidden row on the opposite side of the target.
    // Reject any effect on the order of the remaining positions.
    let native = ordered_runs(source, &[], Replay::Native, Some((erased, target)), None)?;
    let browser = ordered_runs(source, &[], Replay::Native, None, Some(erased))?;
    let visible = |r: &&Run| source[r.index].id != erased;
    if !native
        .iter()
        .filter(visible)
        .eq(browser.iter().filter(visible))
    {
        return Err("Unstable text erase order");
    }
    Ok(native)
}

/// Verify native UTF-16 split positions before editing. Coalesce reciprocal
/// neighbors first, then hold unresolved forward links.
pub fn edit_slices(source: &[Item], check_splits: bool) -> Result<Vec<Run>, &'static str> {
    ordered_runs(source, &[], Replay::Edit { check_splits }, None, None)
}

#[derive(Clone, Copy, PartialEq)]
enum Replay {
    Shared,
    Native,
    Edit { check_splits: bool },
}

fn run_index(source: &[Item]) -> Result<BTreeMap<Id, usize>, &'static str> {
    let by_id: BTreeMap<_, _> = source
        .iter()
        .enumerate()
        .map(|(i, it)| (it.id, i))
        .collect();
    if by_id.len() != source.len() {
        return Err("Duplicate native sequence ID");
    }
    let mut previous = None;
    for (&id, &i) in &by_id {
        if previous.is_some_and(|end| end >= id) {
            return Err("Overlapping native sequence ranges");
        }
        let last = source[i]
            .len
            .checked_sub(1)
            .and_then(|n| id.1.checked_add(n))
            .ok_or("Invalid native sequence range")?;
        previous = Some(Id(id.0, last));
    }

    Ok(by_id)
}

fn ordered_runs(
    source: &[Item],
    stored: &[usize],
    mode: Replay,
    tail_erase: Option<(Id, Id)>,
    browser_erase: Option<Id>,
) -> Result<Vec<Run>, &'static str> {
    let mut pinned = vec![false; source.len()];
    for &i in stored {
        let slot = pinned.get_mut(i).ok_or("Invalid stored text index")?;
        if *slot {
            return Err("Duplicate stored text index");
        }
        *slot = true;
    }
    let by_id = match mode {
        Replay::Edit { check_splits } => {
            let index = run_index(source)
                .map_err(|_| "Overlapping native text IDs require recovery before editing")?;
            if !check_splits {
                return Ok(Vec::new());
            }
            index
        }
        _ => run_index(source)?,
    };
    let mut items = source.to_vec();
    let mut order = (0..source.len())
        .filter(|&i| !pinned[i])
        .collect::<Vec<_>>();
    order.sort_unstable_by_key(|&i| (source[i].id.1, source[i].id.0));
    coalesce(&mut items, &mut order, &by_id, &pinned)?;
    if order.iter().any(|&i| forward(&items[i])) {
        if matches!(mode, Replay::Edit { .. }) {
            return Err("Cannot verify native text splits across forward links");
        }
        // An older projection may explicitly constrain future IDs. Keep
        // that compatibility path, with the witnessed order as a chain.
        let mut projected = source.to_vec();
        let mut left = None;
        for &i in stored {
            projected[i].left = left;
            projected[i].right = None;
            left = Some(projected[i].id);
        }
        return Ok(projected_order(&projected, &by_id, true)?
            .into_iter()
            .map(|index| Run {
                index,
                offset: 0,
                len: source[index].len,
            })
            .collect());
    }
    let mut list = integrate(
        items,
        &mut order,
        stored,
        mode != Replay::Shared,
        tail_erase,
    )?;
    let mut out = Vec::with_capacity(source.len());
    let mut cursor = list.head;
    let mut position = 0;
    while cursor != END {
        let node = &mut list.nodes[cursor];
        node.seen = position;
        position += 1;
        // A reciprocal chain may cover several input fragments. Conversely
        // a split's suffix can begin partway through one original fragment.
        let mut id = node.item.id;
        let mut left = node.item.len;
        while left != 0 {
            let (&start, &index) = by_id.range(..=id).next_back().ok_or("Missing text run")?;
            let offset = id.1 - start.1;
            let len = left.min(
                source[index]
                    .len
                    .checked_sub(offset)
                    .filter(|&n| n > 0)
                    .ok_or("Missing text run")?,
            );
            out.push(Run { index, offset, len });
            left -= len;
            if left != 0 {
                id.1 += len;
            }
        }
        cursor = node.next;
    }
    list.validate(|id| {
        browser_erase == Some(id)
            || (!stored.is_empty()
                && by_id
                    .range(..=id)
                    .next_back()
                    .is_some_and(|(_, &i)| pinned[i]))
    })?;
    Ok(out)
}

// Old projections can contain references to future clocks. They cannot be
// replayed as native insertions. Preserve their explicit constraints. On a
// broken cycle a view can still emit every mark once, a strict edit refuses.
fn projected_order(
    items: &[Item],
    by_id: &BTreeMap<Id, usize>,
    reject_cycles: bool,
) -> Result<Vec<usize>, &'static str> {
    let mut indegree = vec![0usize; items.len()];
    let mut children = vec![Vec::new(); items.len()];
    let resolve = |id: Id| {
        let (&start, &i) = by_id.range(..=id).next_back()?;
        (start.0 == id.0 && id.1 - start.1 < items[i].len.max(1)).then_some(i)
    };
    for (i, item) in items.iter().enumerate() {
        if let Some(left) = item.left.and_then(resolve) {
            indegree[i] += 1;
            children[left].push(i);
        }
        if let Some(right) = item.right.and_then(resolve) {
            indegree[right] += 1;
            children[i].push(right);
        }
    }
    let mut ready = BinaryHeap::new();
    for (i, &count) in indegree.iter().enumerate() {
        if count == 0 {
            ready.push(Reverse((items[i].id, i)));
        }
    }
    let mut out = Vec::with_capacity(items.len());
    let mut remaining = by_id.values();
    while out.len() < items.len() {
        let i = if let Some(Reverse((_, i))) = ready.pop() {
            i
        } else if reject_cycles {
            return Err("Cyclic CRDT sequence origins");
        } else {
            *remaining
                .find(|&&i| indegree[i] != END)
                .ok_or("Duplicate native sequence ID")?
        };
        indegree[i] = END;
        out.push(i);
        for &j in &children[i] {
            if indegree[j] == END {
                continue;
            }
            indegree[j] -= 1;
            if indegree[j] == 0 {
                ready.push(Reverse((items[j].id, j)));
            }
        }
    }
    Ok(out)
}

/// Canonical reopening of one parent's scene items. A compact deletion
/// covers even a separately stored mark with a later ID inside that range.
/// Keep each input block intact for serialization. Text runs have different
/// overlap rules and use `sequence` directly.
pub fn scene_sequence(source: &[Item], reject_cycles: bool) -> Result<Vec<usize>, &'static str> {
    let mut erased = BTreeMap::<Id, u64>::new();
    for item in source.iter().filter(|item| item.len > 1) {
        let end = item
            .id
            .1
            .checked_add(item.len - 1)
            .ok_or("Invalid native scene range")?;
        erased.insert(item.id, end);
    }
    if erased.is_empty() {
        return sequence(source, reject_cycles);
    }

    // A long interval can contain a shorter one. Track the furthest covered
    // clock at each start without expanding even a four-billion-clock erase.
    let mut through = Id([0; 16], 0);
    for (&start, end) in &mut erased {
        if start.0 == through.0 {
            *end = (*end).max(through.1);
        }
        through = Id(start.0, *end);
    }
    let mut items = Vec::with_capacity(source.len());
    let mut indices = Vec::with_capacity(source.len());
    for (index, &item) in source.iter().enumerate() {
        if item.len <= 1
            && erased
                .range(..=item.id)
                .next_back()
                .is_some_and(|(start, &end)| start.0 == item.id.0 && item.id.1 <= end)
        {
            continue;
        }
        items.push(item);
        indices.push(index);
    }
    Ok(sequence(&items, reject_cycles)?
        .into_iter()
        .map(|i| indices[i])
        .collect())
}

/// Browser ABI. Each row holds three (slot:16 | clock-high:16, clock-low:32)
/// pairs, then the run length. Authors carry a little-endian slot and 16 raw
/// UUID bytes. Use dense ranks internally to keep unmapped slots distinct.
pub fn sequence_order(
    items: &[u32],
    authors: &[u8],
    reject_cycles: bool,
    ranked: bool,
    scene: bool,
) -> Result<Vec<u32>, &'static str> {
    if !items.len().is_multiple_of(7) || !authors.len().is_multiple_of(18) {
        return Err("Invalid native sequence layout");
    }
    let mut actors = BTreeMap::<u16, [u8; 16]>::new();
    for item in items.chunks_exact(7) {
        for i in [0, 2, 4] {
            actors.entry((item[i] >> 16) as u16).or_default();
        }
    }
    for row in authors.chunks_exact(18) {
        let slot = u16::from_le_bytes([row[0], row[1]]);
        if slot != 0 {
            actors.insert(slot, row[2..].try_into().unwrap());
        }
    }
    let mut slots: Vec<_> = actors.keys().copied().collect();
    // System and unresolved authors compare as zero on the tablet. Isolated
    // sequences without an author table keep their historical slot fallback.
    slots.sort_unstable_by_key(|&slot| (actors[&slot], slot != 0, Reverse(slot)));
    for (rank, slot) in slots.into_iter().enumerate() {
        actors.insert(slot, (rank as u128).to_be_bytes());
    }
    let id = |hi: u32, lo: u32| {
        Id(
            actors[&((hi >> 16) as u16)],
            ((hi & 0xffff) as u64) << 32 | lo as u64,
        )
    };
    let mut rows = Vec::with_capacity(items.len() / 7);
    for row in items.chunks_exact(7) {
        rows.push(Item {
            id: id(row[0], row[1]),
            left: ((row[2] & 0xffff) | row[3] != 0).then(|| id(row[2], row[3])),
            right: ((row[4] & 0xffff) | row[5] != 0).then(|| id(row[4], row[5])),
            len: u64::from(row[6]),
        });
    }
    // The SDK can supply explicit topological priorities for non-page data.
    let order = if ranked {
        let by_id = rows
            .iter()
            .enumerate()
            .map(|(i, row)| (row.id, i))
            .collect();
        projected_order(&rows, &by_id, reject_cycles)?
    } else if scene {
        scene_sequence(&rows, reject_cycles)?
    } else {
        sequence_with_bounds(&rows, reject_cycles, !reject_cycles, None)?
    };
    Ok(order.into_iter().map(|i| i as u32).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(author: u8, clock: u64) -> Id {
        Id([author; 16], clock)
    }

    fn item(id: Id, left: Option<Id>, right: Option<Id>) -> Item {
        Item {
            id,
            left,
            right,
            len: 1,
        }
    }

    #[test]
    fn unlinked_starts_never_mask_a_split_or_provide_a_future_origin() {
        let mut first = item(id(1, 1), Some(id(1, 2)), None);
        let second = item(id(1, 2), None, None);
        assert_eq!(file_sequence(vec![first, second]).unwrap(), [0, 1]);
        first.left = None;
        first.len = 4;
        let collision = item(id(1, 3), Some(id(1, 2)), Some(id(1, 3)));
        assert_eq!(
            file_sequence(vec![first, collision]),
            Err("Duplicate native sequence ID")
        );
        let split = item(id(1, 5), Some(id(1, 2)), Some(id(1, 3)));
        let mut list = integrate(vec![first, split], &mut [0, 1], &[], false, None).unwrap();
        assert_eq!(list.find(Some(id(1, 1))), 0);
        assert_eq!(list.find(Some(id(1, 2))), 0);
        assert_eq!(list.find(Some(id(1, 4))), 2);
        let suffix = list.split(2, id(1, 3)).unwrap();
        assert_eq!(list.find(Some(id(1, 3))), 2);
        assert_eq!(list.find(Some(id(1, 4))), suffix);
        assert_eq!(list.find(Some(id(1, 5))), 1);
    }

    #[test]
    fn two_interior_edits_split_a_stored_run_in_either_backing_order() {
        let a = Item {
            len: 8,
            ..item(id(1, 1), None, None)
        };
        let b = item(id(1, 9), None, None);
        let x = item(id(2, 10), Some(id(1, 2)), Some(id(1, 3)));
        let y = item(id(2, 11), Some(id(1, 5)), Some(id(1, 6)));
        let slices = |items: &[Item], stored: &[usize]| {
            sequence_runs(items, stored)
                .unwrap()
                .into_iter()
                .map(|r| (items[r.index].id, r.offset, r.len))
                .collect::<Vec<_>>()
        };
        let expected = [
            (b.id, 0, 1),
            (a.id, 0, 2),
            (x.id, 0, 1),
            (a.id, 2, 3),
            (y.id, 0, 1),
            (a.id, 5, 3),
        ];
        assert_eq!(slices(&[a, b, x, y], &[1, 0]), expected);
        assert_eq!(slices(&[y, x, b, a], &[2, 3]), expected);
    }

    #[test]
    fn physical_and_chronological_replay_are_independent_of_index_storage_order() {
        // Give the same delivery to the ordered input and to a reverse
        // backing array. Keep the same IDs, links, widths and arrival order.
        let mut seed = 0xa4b1_d4c3_024e_c2a9_u64;
        let mut next = |n| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed % n
        };
        for trial in 0..256 {
            let count = 2 + next(52) as usize;
            let mut rows = Vec::new();
            for at in 0..count {
                let key = id((at / 14 + 1) as u8, 5 * (at % 14) as u64 + 1);
                let mut origin = || match next(6) {
                    0 | 1 => None,
                    2 => Some(id(9, next(100))),
                    _ => Some(id(1 + next(4) as u8, 1 + next(70))),
                };
                let row = item(key, origin(), origin());
                rows.push(Item {
                    len: 1 + next(5),
                    ..row
                });
            }
            let reversed = rows.iter().copied().rev().collect::<Vec<_>>();
            let mut order: Vec<_> = (0..count).collect();
            for i in 1..count {
                order.swap(i, next(i as u64 + 1) as usize);
            }
            for (strict, text) in [(false, true), (true, false)] {
                let mut back: Vec<_> = order.iter().map(|&i| count - 1 - i).collect();
                let expected = replay(reversed.clone(), &mut back, None, strict, text, None)
                    .map(|v| v.into_iter().map(|i| count - 1 - i).collect::<Vec<_>>());
                let actual = replay(rows.clone(), &mut order.clone(), None, strict, text, None);
                assert_eq!(actual, expected, "trial {trial} strict {strict}");
            }
        }
    }

    #[test]
    fn terminal_pen_branches_do_not_excuse_live_erase_dependencies() {
        use SceneRow::{ErasedPen, Other, PlainPen};
        let old = item(id(1, 14), None, None);
        let mut anchor = item(id(3, 15), Some(old.id), None);
        anchor.len = 2;
        let back = item(id(1, 17), Some(id(3, 16)), Some(old.id));
        let mut rows = vec![old, anchor, back];
        let mut left = old.id;
        for clock in 15..37 {
            let next = item(id(2, clock), Some(left), None);
            rows.push(next);
            left = next.id;
        }
        let classify = |it: &Item| match it.id.0[0] {
            2 => PlainPen,
            4 => Other,
            _ => ErasedPen,
        };
        let order = |rows: &[Item]| native_scene_order(rows, |i| classify(&rows[i]));
        let expected = [old.id]
            .into_iter()
            .chain(rows[3..].iter().map(|it| it.id))
            .chain([anchor.id, back.id])
            .collect::<Vec<_>>();
        for shift in 0..rows.len() {
            let mut rotated = rows.clone();
            rotated.rotate_left(shift);
            if shift % 2 == 1 {
                rotated.reverse();
            }
            assert!(sequence(&rotated, true).is_err());
            let actual = order(&rotated)
                .unwrap()
                .into_iter()
                .map(|i| rotated[i].id)
                .collect::<Vec<_>>();
            assert_eq!(actual, expected);
        }

        // A photo, generated placement, extension or unknown item cannot
        // provide the evidence that this is a terminal pen branch.
        for opaque in 0..rows.len() {
            assert!(native_scene_order(&rows, |i| {
                if i == opaque {
                    Other
                } else {
                    classify(&rows[i])
                }
            })
            .is_err());
        }
        // Even a dependency outside the interval protects the entire path.
        for attached in [
            item(id(4, 37), Some(left), None),
            item(id(4, 37), Some(back.id), Some(left)),
        ] {
            let mut linked = rows.clone();
            linked.push(attached);
            assert!(order(&linked).is_err());
        }
        let mut through_ink = rows.clone();
        through_ink[1].left = Some(rows[3].id);
        through_ink[1].id.1 = 37;
        through_ink[2] = item(id(1, 39), Some(id(3, 38)), Some(old.id));
        assert!(order(&through_ink).is_err());
        let mut missing = rows.clone();
        missing[3].left = Some(id(1, 13));
        assert!(order(&missing).is_err());
    }

    #[test]
    fn head_is_a_comparison_anchor() {
        let a = item(id(b'A', 2), None, None);
        let b = item(id(b'B', 2), None, None);
        let c = item(id(b'C', 3), Some(a.id), None);
        assert_eq!(sequence(&[c, b, a], true).unwrap(), [2, 1, 0]);

        let prefix = item(id(b'Z', 1), None, None);
        let left = Some(prefix.id);
        let with_prefix = [c, Item { left, ..b }, Item { left, ..a }, prefix];
        assert_eq!(sequence(&with_prefix, true).unwrap(), [3, 2, 0, 1]);
    }

    #[test]
    fn canonical_replay_resolves_two_distinct_native_deliveries() {
        let a = item(id(b'A', 1), None, None);
        let b = item(id(b'B', 1), None, None);
        let c = item(id(b'C', 1), None, None);
        let d = item(id(b'D', 2), Some(b.id), None);
        let items = vec![a, b, c, d];
        // The 3.26 and 3.29 insertion routines give ABDC for ABCD delivery,
        // but ABCD for BCDA. Weft always replays the same chronological set.
        assert_eq!(
            replay(items.clone(), &mut [0, 1, 2, 3], None, true, false, None).unwrap(),
            [0, 1, 3, 2]
        );
        assert_eq!(
            replay(items.clone(), &mut [1, 2, 3, 0], None, true, false, None).unwrap(),
            [0, 1, 2, 3]
        );
        // D's left origin is permanent only when B has already arrived.
        let known = integrate(items.clone(), &mut [0, 1, 2, 3], &[], false, None).unwrap();
        assert_eq!(known.nodes[3].exact_left, 1);
        let late = integrate(items.clone(), &mut [3, 0, 1, 2], &[], false, None).unwrap();
        assert_eq!(late.nodes[3].exact_left, u32::MAX);
        assert_eq!(late.origin(&late.nodes[3]), 1);

        assert_eq!(sequence(&items, true).unwrap(), [0, 1, 3, 2]);
        assert_eq!(sequence(&[b, c, d, a], true).unwrap(), [3, 0, 2, 1]);
    }

    #[test]
    fn deleted_intervals_include_the_last_clock_and_split_without_expansion() {
        let span = Item {
            len: 1_000_000_000,
            ..item(id(2, 40), None, None)
        };
        let last = id(2, 1_000_000_039);
        let after = item(id(1, 2_000_000_000), Some(last), None);
        let before = item(id(1, 2_000_000_000), Some(id(2, last.1 + 1)), None);
        assert_eq!(sequence(&[span, after], true).unwrap(), [0, 1]);
        assert_eq!(sequence(&[span, before], true).unwrap(), [1, 0]);
        let middle = item(id(1, 1_500_000_000), Some(id(2, 46)), Some(id(2, 47)));
        assert_eq!(sequence(&[after, span, middle], true).unwrap(), [1, 2, 0]);

        // An origin inside the erase belongs to the new suffix after a split.
        let mut list = integrate(vec![span, after, middle], &mut [0, 1], &[], false, None).unwrap();
        for _ in 0..4 {
            assert!(!list.before(1, 0));
        }
        assert_eq!(list.positions, [1, 2, 0]);
        list.integrate(2, END, false).unwrap();
        assert_eq!(list.nodes[1].exact_left, u32::MAX);
        assert_eq!(list.origin(&list.nodes[1]), 3);
        // Old links retain their relative order. A new node and suffix
        // must use the actual links until the next index is built.
        let order = [0, 2, 3, 1, END];
        for (i, &left) in order.iter().enumerate() {
            for (j, &right) in order.iter().enumerate() {
                assert_eq!(list.before(left, right), i <= j && left != END);
            }
        }
    }

    #[test]
    fn only_a_bounded_interior_insert_splits_a_text_run() {
        let start = id(2, 14);
        let end = id(2, 15);
        let a = item(start, None, Some(end));
        let b = item(end, Some(start), None);
        let x = id(1, 16);
        let order = |left, right| sequence(&[a, b, item(x, left, right)], true).unwrap();
        assert_eq!(order(Some(start), None), [0, 1, 2]);
        assert_eq!(order(None, Some(end)), [2, 0, 1]);
        assert_eq!(order(Some(start), Some(end)), [0, 2, 1]);
    }

    #[test]
    fn projected_edges_keep_range_dependencies_and_strict_edits_reject_cycles() {
        let span = Item {
            len: 4,
            ..item(id(2, 40), None, None)
        };
        let after = item(id(1, 1), Some(id(2, 43)), None);
        assert_eq!(sequence(&[after, span], true).unwrap(), [1, 0]);
        let cycle = [
            after,
            Item {
                left: Some(after.id),
                ..span
            },
        ];
        assert!(sequence(&cycle, true).is_err());
        assert_eq!(sequence(&cycle, false).unwrap(), [0, 1]);
        assert!(sequence(&[after, after], false).is_err());
        assert!(sequence(
            &[Item {
                len: 2,
                ..item(id(3, u64::MAX), None, None)
            }],
            false
        )
        .is_err());
    }

    #[test]
    fn witnessed_snapshots_keep_order_and_accept_new_interior_splits() {
        let ab = Item {
            len: 2,
            ..item(id(2, 44), None, None)
        };
        let cd = Item {
            len: 2,
            ..item(id(2, 40), None, None)
        };
        let x = item(id(3, 46), Some(ab.id), Some(id(2, 45)));
        let result = |pins: &[usize]| {
            sequence_runs(&[cd, x, ab], pins)
                .unwrap()
                .into_iter()
                .map(|r| (r.index, r.offset, r.len))
                .collect::<Vec<_>>()
        };
        assert_eq!(result(&[]), [(0, 0, 2), (2, 0, 1), (1, 0, 1), (2, 1, 1)]);
        assert_eq!(
            result(&[2, 0]),
            [(2, 0, 1), (1, 0, 1), (2, 1, 1), (0, 0, 2)]
        );
        assert!(sequence_runs(&[ab], &[1]).is_err());
        assert!(sequence_runs(&[ab], &[0, 0]).is_err());
        assert!(sequence_runs(&[ab, item(id(2, 45), None, None)], &[]).is_err());
    }

    #[test]
    fn native_text_right_lookup_cannot_reach_an_earlier_run() {
        // Existing extra-middle-1 IDs and lengths. Check only the lookup
        // after chronological integration. The two-root file itself has
        // an unresolved later origin and still fails consolidation.
        let rows = [
            item(id(3, 47), Some(id(2, 43)), Some(id(2, 40))),
            Item {
                len: 2,
                ..item(id(2, 42), None, None)
            },
            Item {
                len: 2,
                ..item(id(2, 40), None, None)
            },
        ];
        let runs = native_text_runs(&rows, &[]).unwrap();
        assert_eq!(
            runs.iter()
                .map(|r| (r.index, r.offset, r.len))
                .collect::<Vec<_>>(),
            [(2, 0, 2), (1, 0, 2), (0, 0, 1)]
        );
        assert!(sequence_runs(&rows, &[]).is_err());
        assert!(scene_sequence(&rows, true).is_err());
    }

    #[test]
    fn run_slices_keep_one_sided_insertions_outside_compact_and_reciprocal_runs() {
        let abcd = Item {
            len: 4,
            ..item(id(2, 40), None, None)
        };
        let ab = Item {
            len: 2,
            right: Some(id(2, 42)),
            ..abcd
        };
        let cd = Item {
            len: 2,
            ..item(id(2, 42), Some(id(2, 41)), None)
        };
        let x = item(id(2, 44), Some(id(2, 41)), Some(id(2, 42)));
        let y = item(id(2, 45), Some(id(2, 42)), Some(id(2, 43)));
        let parts = |src: &[Item]| {
            sequence_runs(src, &[])
                .unwrap()
                .into_iter()
                .map(|r| (r.index, r.offset, r.len))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            parts(&[abcd, x, y]),
            [(0, 0, 2), (1, 0, 1), (0, 2, 1), (2, 0, 1), (0, 3, 1)]
        );
        assert_eq!(
            parts(&[ab, cd, x, y]),
            [(0, 0, 2), (2, 0, 1), (1, 0, 1), (3, 0, 1), (1, 1, 1)]
        );
        let right_only = Item { left: None, ..x };
        assert_eq!(
            parts(&[ab, cd, right_only]),
            [(2, 0, 1), (0, 0, 2), (1, 0, 2)]
        );
        let huge = Item {
            len: 1_000_000_000,
            ..abcd
        };
        let mid = Item {
            id: id(3, 2_000_000_000),
            ..x
        };
        assert_eq!(
            parts(&[huge, mid]),
            [(0, 0, 2), (1, 0, 1), (0, 2, 999_999_998)]
        );
    }

    #[test]
    fn browser_rows_preserve_all_slot_and_clock_bits() {
        let source = [
            0xffff_ffff,
            0xffff_fff0,
            0,
            0,
            0,
            0,
            1,
            0xfffe_ffff,
            0xffff_fff0,
            0,
            0,
            0,
            0,
            1,
            0xffff_ffff,
            0xffff_fff1,
            0xffff_ffff,
            0xffff_fff0,
            0,
            0,
            1,
        ];
        let table = [
            0xffffu16.to_le_bytes().as_slice(),
            &[2; 16],
            &0xfffeu16.to_le_bytes(),
            &[1; 16],
        ]
        .concat();
        assert_eq!(
            sequence_order(&source, &table, true, false, false).unwrap(),
            [1, 0, 2]
        );
        assert!(sequence_order(&source[1..], &table, false, false, false).is_err());
        assert!(sequence_order(&source, &table[1..], false, false, false).is_err());
    }
}
