//! A run owns one clock per Unicode scalar, deletion or formatting command.
//! Compare at character granularity, but keep intact native runs on disk.
use super::*;

#[derive(Clone, Copy, PartialEq)]
struct Run<'a> {
    links: Links,
    wire: &'a [u8],
    value: &'a str,
    format: Option<u32>,
    opaque: bool,
    len: u64,
}

#[derive(Clone, Copy, PartialEq)]
enum Character {
    Text(char),
    Other(Option<u32>),
    Deleted,
}

impl<'a> Run<'a> {
    fn read(mut b: &'a [u8], s: &Slots) -> Option<Self> {
        let links = Links::read(&mut b, s)?;
        let wire = b;
        let mut value = "";
        let mut format = None;
        let mut opaque = false;
        if !b.is_empty() {
            let mut raw = sub(&mut b, 0x6c)?;
            require(b.is_empty())?;
            value = string(&mut raw)?;
            if let Some(decoded) = value.strip_prefix('\u{feff}') {
                opaque = true;
                value = decoded;
            }
            if !raw.is_empty() {
                opaque |= !value.is_empty();
                value = "";
                tag(&mut raw, 0x24)?;
                format = Some(number(&mut raw)?);
                require(raw.is_empty())?;
            }
        }
        let len = if links.deleted > 0 {
            require(value.is_empty() && format.is_none())?;
            u64::from(links.deleted)
        } else {
            value.chars().count().max(1) as u64
        };
        require(links.id.1 + len <= LIMIT)?;
        Some(Self {
            links,
            wire,
            value,
            format,
            opaque,
            len,
        })
    }
    fn end(&self) -> u64 {
        self.links.id.1 + self.len
    }
    fn chars(&self) -> impl Iterator<Item = (Links, Character)> + '_ {
        let mut chars = self.value.chars();
        let (slot, start) = self.links.id;
        (start..self.end()).map(move |clock| {
            let mut l = self.links;
            l.id = (slot, clock);
            if clock > start {
                l.left = (slot, clock - 1)
            }
            if clock + 1 < self.end() {
                l.right = (slot, clock + 1)
            }
            let value = if l.deleted > 0 {
                Character::Deleted
            } else {
                chars
                    .next()
                    .map(Character::Text)
                    .unwrap_or(Character::Other(self.format))
            };
            (l, value)
        })
    }
}

#[derive(Clone, PartialEq)]
struct Shell<'a> {
    header: Header,
    id: Key,
    before: &'a [u8],
    stamp: Option<Key>,
    after: &'a [u8],
    clean: bool,
}

impl<'a> Shell<'a> {
    fn read(header: Header, id: Key, mut b: &'a [u8], s: &Slots) -> Option<Self> {
        let bytes = b;
        let mut xy = sub(&mut b, 0x3c)?;
        for _ in 0..2 {
            require(f64::from_le_bytes(xy.split_off(..8)?.try_into().ok()?).is_finite())?
        }
        require(xy.is_empty())?;
        tag(&mut b, 0x44)?;
        require(f32::from_bits(number(&mut b)?).is_finite())?;
        let mut shell = Self {
            header,
            id,
            before: bytes,
            stamp: None,
            after: &[],
            clean: true,
        };
        if b.first() == Some(&0x5c) {
            let mut width = sub(&mut b, 0x5c)?;
            if width.first() == Some(&0x1c) {
                let mut reg = sub(&mut width, 0x1c)?;
                if reg.first() == Some(&0x1f) {
                    let end = b.len() + width.len();
                    shell.before = &bytes[..bytes.len() - reg.len() - end];
                    shell.stamp = Some(s.key(&mut reg, 0x1f)?);
                    shell.after = &bytes[bytes.len() - reg.len() - end..];
                }
                if reg.first() == Some(&0x24) {
                    tag(&mut reg, 0x24)?;
                    require(f32::from_bits(number(&mut reg)?).is_finite())?;
                }
                shell.clean = reg.is_empty();
            }
            shell.clean &= width.is_empty();
        }
        shell.clean &= b.is_empty();
        Some(shell)
    }
}

#[derive(Clone, Default)]
struct Runs<'a>(IndexMap<Key, Run<'a>>);

impl PartialEq for Runs<'_> {
    fn eq(&self, other: &Self) -> bool {
        self.0.values().eq(other.0.values())
    }
}

impl Runs<'_> {
    fn sorted(&self) -> Vec<&Run<'_>> {
        let mut runs: Vec<_> = self.0.values().collect();
        runs.sort_unstable_by_key(|r| r.links.id);
        runs
    }

    fn stored(&self, table: &Table) -> bool {
        !self
            .0
            .keys()
            .map(|&(slot, clock)| (clock, table[&slot]))
            .is_sorted()
    }

    fn validate(&self, old: &Self) -> Option<()> {
        for (id, run) in &old.0 {
            if run.opaque {
                require(self.0.get(id) == Some(run))?
            }
        }
        let sorted = self.sorted();
        let mut spans = Ranges::new();
        let mut total = 0;
        for run in &sorted {
            total += run.len;
            require(total <= 500_000)?;
            spans.insert(run.links.id, run.end());
        }
        disjoint(&spans)?;
        let mut edges = Vec::new();
        let mut refs = BTreeSet::new();
        for run in &sorted {
            let l = run.links;
            for id in [l.left, l.right] {
                if id == END {
                    continue;
                }
                if old.0.get(&l.id) != Some(run) {
                    require(covering(&spans, id).is_some())?
                }
                refs.insert(id);
            }
        }
        // Interior characters without external references form simple chains.
        // Retain only junctions in the graph, even on long deletion ranges.
        for run in &sorted {
            let l = run.links;
            let mut link = l;
            let end = (l.id.0, run.end());
            for &id in refs.range(l.id..end) {
                if id == l.id {
                    continue;
                }
                edges.push(Links { right: id, ..link });
                link = Links { id, left: END, ..l };
            }
            edges.push(link);
        }
        acyclic(edges)?;
        let mut next = sorted.iter().flat_map(|r| r.chars()).peekable();
        for (prior, value) in old.sorted().iter().flat_map(|r| r.chars()) {
            while next.peek().is_some_and(|(l, _)| l.id < prior.id) {
                next.next();
            }
            let (after, current) = next.next()?;
            require(
                prior.id == after.id
                    && (current == Character::Deleted || current == value)
                    && prior.left == after.left,
            )?;
            if prior.right != after.right {
                let adjacent = (prior.id.0, prior.id.1 + 1);
                let (continuation, _) = next.peek()?;
                require(
                    prior.right == adjacent
                        && after.right == END
                        && continuation.id == adjacent
                        && continuation.left == prior.id,
                )?;
            }
        }
        Some(())
    }

    // A deletion cuts a native string into runs. The two editors need
    // not cut at the same clocks. Keep the wire bytes for every intact run.
    fn partition(&self, cuts: &BTreeSet<Key>, stored: bool) -> Option<Self> {
        let mut result = Self::default();
        for mut run in self.0.values().copied() {
            let start = run.links.id;
            for &id in cuts.range((start.0, start.1 + 1)..(start.0, run.end())) {
                require(!run.opaque && run.format.is_none())?;
                let len = id.1 - run.links.id.1;
                let mut front = run;
                front.len = len;
                // Display-order snapshots use the tablet's left-only split.
                front.links.right = if stored { END } else { id };
                run.len -= len;
                run.links.id = id;
                run.links.left = (id.0, id.1 - 1);
                if front.links.deleted > 0 {
                    front.links.deleted = len.try_into().ok()?;
                    run.links.deleted -= front.links.deleted;
                } else {
                    let at = run.value.char_indices().nth(len as usize)?.0;
                    (front.value, run.value) = run.value.split_at(at);
                    require(!run.value.starts_with('\u{feff}'))?;
                    front.wire = &[];
                    run.wire = &[];
                }
                result.0.insert(front.links.id, front);
            }
            result.0.insert(run.links.id, run);
        }
        Some(result)
    }

    fn combine(&self, old: &Self, head: &Self, table: &Table) -> Option<Self> {
        self.validate(old)?;
        if self == head || self == old {
            return Some(head.clone());
        }
        if head == old {
            if old.stored(table) {
                require(self.stored(table))?;
                let spans: Ranges = old.0.iter().map(|(&id, r)| (id, r.end())).collect();
                let previous = old.0.values().flat_map(|r| r.chars().map(|(l, _)| l.id));
                let retained = self
                    .0
                    .values()
                    .flat_map(|r| r.chars().map(|(l, _)| l.id))
                    .filter(|id| covering(&spans, *id).is_some());
                require(previous.eq(retained))?;
            }
            return Some(self.clone());
        }
        head.validate(old)?;
        let (live_order, draft_order) = (head.stored(table), self.stored(table));
        let stored = live_order || draft_order;
        let cuts = [old, self, head]
            .into_iter()
            .flat_map(|page| {
                page.0
                    .values()
                    .flat_map(|r| [r.links.id, (r.links.id.0, r.end())])
            })
            .collect();
        let spans: Ranges = old.0.iter().map(|(&id, r)| (id, r.end())).collect();
        let mut result = head.partition(&cuts, stored)?;
        let mut edits = self.partition(&cuts, stored)?;
        // Splitting a prefix can put a page in physical display order.
        // Preserve it. If both editors use display order, their shared
        // runs must occur in the same order before any peer additions.
        if draft_order && !live_order {
            std::mem::swap(&mut result, &mut edits);
        } else if draft_order && live_order {
            let prefix = |page: &Self, peer: &Self| {
                let mut ids = peer.0.keys();
                page.0
                    .keys()
                    .filter(|id| peer.0.contains_key(*id))
                    .all(|id| ids.next() == Some(id))
            };
            if !prefix(&result, &edits) {
                require(prefix(&edits, &result))?;
                std::mem::swap(&mut result, &mut edits);
            }
        }
        for (id, run) in edits.0 {
            if let Some(peer) = result.0.get(&id) {
                if peer == &run {
                    continue;
                }
                // Both inputs already validated every original character
                // and its origins. A new identity still has to agree exactly.
                require(covering(&spans, id).is_some() && peer.len == run.len)?;
                if peer.links.deleted > 0 || run.links.deleted == 0 {
                    continue;
                }
            } else if stored {
                // Deletions keep their position. Only a direct text append
                // can add to this order without guessing an insertion gap.
                let tail = result.0.last()?.1;
                require(
                    run.links.left == (tail.links.id.0, tail.end() - 1)
                        && run.links.right == END
                        && !run.value.is_empty()
                        && !run.opaque,
                )?;
            }
            result.0.insert(id, run);
        }
        if stored {
            require(result.stored(table))?;
        } else {
            result
                .0
                .sort_by_cached_key(|&(slot, clock), _| (clock, table[&slot]));
        }
        result.validate(old)?;
        Some(result)
    }
}

#[derive(Clone, PartialEq)]
pub(super) struct Text<'a> {
    shell: Shell<'a>,
    runs: Runs<'a>,
    styles: IndexMap<Key, Register<'a>>,
}

impl<'a> Text<'a> {
    // A first pen save can split runs at existing insertions and write the
    // previously implicit default width. Check the characters and origins.
    pub(super) fn reflow_of(&self, old: &Self) -> bool {
        let shell = &self.shell;
        let prior = &old.shell;
        if self.styles != old.styles
            || shell != prior
                && !(prior.clean
                    && prior.stamp.is_none()
                    && shell.clean
                    && shell.header == prior.header
                    && shell.id == prior.id
                    && shell.before.starts_with(prior.before)
                    && shell.stamp == Some(END)
                    && shell.after == [0x24, 0, 0, 0, 0])
        {
            return false;
        }
        let id = |(links, value): (Links, Character)| (links.id, value);
        self.runs.validate(&old.runs).is_some()
            && self
                .runs
                .sorted()
                .into_iter()
                .flat_map(Run::chars)
                .map(id)
                .eq(old.runs.sorted().into_iter().flat_map(Run::chars).map(id))
    }

    pub(super) fn records(&self) -> usize {
        self.runs.0.len() + self.styles.len()
    }
    pub(super) fn read(
        header: Header,
        mut b: &'a [u8],
        s: &Slots,
        remaining: &mut usize,
    ) -> Option<Self> {
        let id = s.key(&mut b, 0x1f)?;
        let mut body = sub(&mut b, 0x2c)?;
        let mut list = sub(&mut body, 0x1c)?;
        let mut raw = sub(&mut list, 0x1c)?;
        let mut runs = Runs::default();
        let mut total = 0;
        for _ in 0..count(&mut raw, remaining)? {
            let run = Run::read(sub(&mut raw, 0x0c)?, s)?;
            total += run.len;
            require(total <= 500_000 && runs.0.insert(run.links.id, run).is_none())?;
        }
        require(list.is_empty() && raw.is_empty())?;
        let mut paragraph = sub(&mut body, 0x2c)?;
        let mut styles_raw = sub(&mut paragraph, 0x1c)?;
        let mut styles = IndexMap::new();
        for _ in 0..count(&mut styles_raw, remaining)? {
            let target = s.key(&mut styles_raw, 0)?;
            let style = Register::read(&mut styles_raw, s, 0x2c)?;
            let Field::Raw(value) = style.value else {
                return None;
            };
            require(value.len() >= 7 && value[5] == 17 && styles.insert(target, style).is_none())?;
        }
        require(styles_raw.is_empty() && paragraph.is_empty() && body.is_empty())?;
        let shell = Shell::read(header, id, b, s)?;
        let text = Self {
            shell,
            runs,
            styles,
        };
        disjoint(&text.spans().collect())?;
        Some(text)
    }

    pub(super) fn spans(&self) -> impl Iterator<Item = (Key, u64)> + '_ {
        self.runs.0.iter().map(|(&id, r)| (id, r.end()))
    }
    pub(super) fn targets(&self, mut ids: HashSet<Key>, paragraph: bool) -> Option<()> {
        if ids.is_empty() {
            return Some(());
        }
        for (l, c) in self.runs.0.values().flat_map(Run::chars) {
            if c != Character::Deleted && (!paragraph || c == Character::Text('\n')) {
                ids.remove(&l.id);
                if ids.is_empty() {
                    return Some(());
                }
            }
        }
        None
    }

    // A deletion on either side can orphan a concurrent paragraph edit.
    fn check_styles(&self, base: Option<&Self>) -> Option<()> {
        let changed = self.styles.iter().filter_map(|(&id, style)| {
            (id != END && base.and_then(|t| t.styles.get(&id)) != Some(style)).then_some(id)
        });
        self.targets(changed.collect(), true)
    }

    pub(super) fn combine(
        &self,
        base: Option<&Self>,
        head: Option<&Self>,
        table: &Table,
    ) -> Option<Self> {
        require(self.shell.header[2] <= 1)?;
        let Some(current) = head else {
            require(base.is_none() && self.shell.clean)?;
            self.runs.validate(&Runs::default())?;
            self.check_styles(base)?;
            return Some(self.clone());
        };
        if base == head && self.shell != current.shell {
            if self.reflow_of(current) {
                return Some(self.clone());
            }
            if current.reflow_of(self) {
                return Some(current.clone());
            }
        }
        require(self.shell.id == current.shell.id && base.unwrap_or(current).shell == self.shell)?;
        let empty = Runs::default();
        let old = base.map_or(&empty, |t| &t.runs);
        let mut result = current.clone();
        result.runs = self.runs.combine(old, &current.runs, table)?;
        for (&id, style) in &self.styles {
            if style.wins(
                base.and_then(|t| t.styles.get(&id)),
                current.styles.get(&id),
                table,
            )? {
                result.styles.insert(id, *style);
            }
        }
        result.check_styles(base)?;
        Some(result)
    }

    pub(super) fn write(&self, w: &mut Writer) {
        let shell = &self.shell;
        w.frame(&shell.header, |w| {
            w.key(0x1f, shell.id);
            w.sub(0x2c, |w| {
                w.sub(0x1c, |w| {
                    w.sub(0x1c, |w| {
                        w.var(self.runs.0.len() as u64);
                        for run in self.runs.0.values() {
                            w.sub(0x0c, |w| {
                                run.links.write(w);
                                if run.wire.is_empty() && !run.value.is_empty() {
                                    w.sub(0x6c, |w| {
                                        w.var(run.value.len() as u64);
                                        w.data.push(1);
                                        w.data.extend(run.value.as_bytes());
                                    });
                                } else {
                                    w.data.extend(run.wire)
                                }
                            });
                        }
                    })
                });
                w.sub(0x2c, |w| {
                    w.sub(0x1c, |w| {
                        w.var(self.styles.len() as u64);
                        for (&target, style) in &self.styles {
                            w.key(0, target);
                            style.write(w);
                        }
                    })
                });
            });
            w.data.extend(shell.before);
            if let Some(stamp) = shell.stamp {
                w.key(0x1f, stamp);
            }
            w.data.extend(shell.after);
        });
    }
}
