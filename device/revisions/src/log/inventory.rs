//! Delivery counts are scoped to one writer and stream. A number after a gap
//! is positive evidence about that number alone.
use super::*;
use std::cell::{Cell, OnceCell};

pub const MAX_SEQ: u64 = (1 << 53) - 1;
pub type Clock = (u64, u32);

pub(super) fn tick(now: u64, local: Clock, observed: Clock) -> R<Clock> {
    let high = local.max(observed);
    if now.max(high.0) > MAX_SEQ {
        return Err(INVALID);
    }
    if now > high.0 {
        return Ok((now, 0));
    }
    let counter = high.1.checked_add(1).ok_or(INVALID)?;
    Ok((high.0, counter))
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Have {
    pub writer: String,
    pub ranges: Vec<(u64, u64)>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Inventory {
    pub version: u32,
    pub generation: u32,
    pub have: Vec<Have>,
    pub checkpoints: Vec<String>,
    pub tag: String,
}

pub(super) fn check(have: &[Have]) -> R<()> {
    if have.len() > 4096
        || have.iter().any(|h| h.ranges.len() > 4096)
        || have.iter().map(|h| h.ranges.len()).sum::<usize>() > 32768
    {
        return Err(INVALID);
    }
    valid(have)
}

// Subtraction can split a range around every gap in its counterpart.
// Requests are paged to the wire limit separately from this arithmetic.
fn valid(have: &[Have]) -> R<()> {
    if have.len() > 4096 {
        return Err(INVALID);
    }
    let mut last = None;
    for h in have {
        if !identifier(&h.writer, 64)
            || last.is_some_and(|p| p >= h.writer.as_str())
            || h.ranges.is_empty()
        {
            return Err(INVALID);
        }
        last = Some(h.writer.as_str());
        let mut previous = 0;
        for &(first, end) in &h.ranges {
            if first <= previous || end < first || end > MAX_SEQ {
                return Err(INVALID);
            }
            previous = end;
        }
    }
    Ok(())
}

pub fn includes(have: &[Have], writer: &str, seq: u64) -> bool {
    let Ok(i) = have.binary_search_by(|h| h.writer.as_str().cmp(writer)) else {
        return false;
    };
    let ranges = &have[i].ranges;
    let pos = ranges.partition_point(|&(_, end)| end < seq);
    ranges.get(pos).is_some_and(|&(start, _)| start <= seq)
}

/// Subtract sorted inclusive ranges without allocating one entry per save.
pub fn missing(available: &[Have], held: &[Have]) -> R<Vec<Have>> {
    valid(available)?;
    valid(held)?;
    let mut result = Vec::new();
    let mut cursor = 0;
    for source in available {
        while held.get(cursor).is_some_and(|h| h.writer < source.writer) {
            cursor += 1
        }
        let Some(peer) = held.get(cursor).filter(|h| h.writer == source.writer) else {
            result.push(source.clone());
            continue;
        };
        let mut skipped = peer.ranges.iter().copied().peekable();
        let mut ranges = Vec::new();
        for &(mut next, end) in &source.ranges {
            while let Some(&(low, high)) = skipped.peek() {
                if low > end {
                    break;
                }
                if low > next {
                    ranges.push((next, low - 1))
                }
                next = next.max(high + 1);
                if high >= end {
                    break;
                }
                skipped.next();
            }
            if next <= end {
                ranges.push((next, end))
            }
        }
        if !ranges.is_empty() {
            result.push(Have {
                writer: source.writer.clone(),
                ranges,
            });
        }
    }
    Ok(result)
}

pub(crate) fn add(have: &mut Vec<Have>, writer: &str, n: u64) {
    let index = have
        .binary_search_by(|h| h.writer.as_str().cmp(writer))
        .unwrap_or_else(|i| {
            have.insert(
                i,
                Have {
                    writer: writer.to_owned(),
                    ranges: vec![],
                },
            );
            i
        });
    let ranges = &mut have[index].ranges;
    let pos = ranges.partition_point(|&(_, end)| end + 1 < n);
    if pos == ranges.len() || ranges[pos].0 > n + 1 {
        ranges.insert(pos, (n, n));
        return;
    }
    let (first, end) = ranges[pos];
    ranges[pos] = (first.min(n), end.max(n));
    if pos + 1 < ranges.len() && ranges[pos].1 + 1 >= ranges[pos + 1].0 {
        ranges[pos].1 = ranges[pos + 1].1;
        ranges.remove(pos + 1);
    }
}

pub(super) fn union(a: &[Have], b: &[Have]) -> Vec<Have> {
    let mut all: BTreeMap<&str, Vec<(u64, u64)>> = BTreeMap::new();
    for h in a.iter().chain(b) {
        all.entry(&h.writer)
            .or_default()
            .extend_from_slice(&h.ranges);
    }
    all.into_iter()
        .map(|(writer, mut spans)| {
            spans.sort_unstable();
            let mut ranges: Vec<(u64, u64)> = Vec::new();
            for (a, b) in spans {
                if let Some(t) = ranges.last_mut().filter(|t| t.1 + 1 >= a) {
                    t.1 = t.1.max(b)
                } else {
                    ranges.push((a, b))
                }
            }
            Have {
                writer: writer.to_owned(),
                ranges,
            }
        })
        .collect()
}

#[derive(Clone)]
pub(super) struct Proof {
    clock: Clock,
    pub commitment: String,
    pub signature: String,
}

#[derive(Clone, Default)]
struct Writer {
    rows: BTreeMap<u64, Proof>,
    // Same fixed 500-slot buckets as the relay. A late save dirties only
    // its own bucket and the root, even when it joins two ranges.
    blocks: BTreeMap<u64, Block>,
}

#[derive(Clone, Default)]
struct Block {
    entries: u64,
    digest: OnceCell<[u8; 32]>,
    last_prefix: Cell<Option<(u64, [u8; 32])>>,
}

#[derive(PartialEq, Eq)]
enum Selection {
    Whole,
    Prefix,
    Subset,
}

#[derive(Clone, Default)]
pub(super) struct Index {
    pub have: Vec<Have>,
    writers: BTreeMap<String, Writer>,
    tag: OnceCell<String>,
}

impl Index {
    pub fn get(&self, writer: &str, seq: u64) -> Option<&Proof> {
        self.writers.get(writer)?.rows.get(&seq)
    }

    pub fn insert(&mut self, r: &Rank, receipt: &Receipt) {
        let writer = self.writers.entry(r.writer.clone()).or_default();
        writer.rows.insert(
            r.seq,
            Proof {
                clock: r.clock,
                commitment: receipt.id.clone(),
                signature: receipt.signature.clone(),
            },
        );
        let block = writer.blocks.entry((r.seq - 1) / 500).or_default();
        block.entries += 1;
        block.digest.take();
        block.last_prefix.take();
        self.tag.take();
        add(&mut self.have, &r.writer, r.seq);
    }

    pub fn check_clock(&self, r: &Rank) -> R<()> {
        let Some(writer) = self.writers.get(&r.writer) else {
            return Ok(());
        };
        let previous = writer.rows.range(..r.seq).next_back();
        let next = writer.rows.range(r.seq..).next();
        if previous.is_some_and(|(_, p)| p.clock >= r.clock)
            || next.is_some_and(|(_, p)| p.clock <= r.clock)
        {
            return Err(REUSE);
        }
        Ok(())
    }

    // check_clock enforces strictly increasing ranks *within* each writer.
    // A History cut can therefore truncate at most one run per writer. Use
    // the full rank so two writers in the same millisecond keep their order.
    pub fn through(&self, scope: &str, end: &Rank) -> (Vec<Have>, String) {
        let mut selected = Vec::new();
        for h in &self.have {
            let rows = &self.writers[&h.writer].rows;
            let before = |n| (rows[&n].clock, &h.writer, n) <= (end.clock, &end.writer, end.seq);
            let count = h.ranges.partition_point(|&(_, stop)| before(stop));
            let mut ranges = h.ranges[..count].to_vec();
            if let Some(&(start, stop)) = h.ranges.get(count) {
                // Find the first excluded save, including a cutoff in a gap.
                let (mut lo, mut hi) = (start, stop);
                while lo < hi {
                    let mid = lo + (hi - lo) / 2;
                    if before(mid) {
                        lo = mid + 1
                    } else {
                        hi = mid
                    }
                }
                if lo > start {
                    ranges.push((start, lo - 1))
                }
            }
            if !ranges.is_empty() {
                selected.push(Have {
                    writer: h.writer.clone(),
                    ranges,
                });
            }
        }
        let tag = if selected == self.have {
            self.tag(scope, None)
        } else {
            self.digest(scope, &selected, Selection::Prefix)
        };
        (selected, tag)
    }

    pub fn tag(&self, scope: &str, filter: Option<&[Have]>) -> String {
        match filter {
            None => self
                .tag
                .get_or_init(|| self.digest(scope, &self.have, Selection::Whole))
                .clone(),
            Some(have) => self.digest(scope, have, Selection::Subset),
        }
    }

    // Callers have already checked that the requested ranges are a subset
    // of this inventory. Only the boundary buckets need a partial digest.
    fn digest(&self, scope: &str, selected: &[Have], mode: Selection) -> String {
        let mut root = Sha256::new().chain_update(format!("weft/index/3\n{scope}\n"));
        for h in selected {
            let writer = &self.writers[&h.writer];
            let mut ranges = h.ranges.as_slice();
            for (&bucket, cached) in &writer.blocks {
                let start = bucket * 500 + 1;
                let end = start + 499;
                ranges = &ranges[ranges.partition_point(|&(_, b)| b < start)..];
                let Some(&(a, _)) = ranges.first() else { break };
                if a > end {
                    continue;
                }
                // A writer can have holes in *every* block. Comparing the
                // counts of a verified subset reuses sparse blocks as well.
                let whole = mode == Selection::Whole
                    || cached.entries
                        == ranges
                            .iter()
                            .take_while(|&&(lo, _)| lo <= end)
                            .map(|&(lo, hi)| hi.min(end) + 1 - lo.max(start))
                            .sum::<u64>();
                // Adjacent History cuts usually change only one writer.
                // Only through() proves that every earlier known number is
                // included. A branch can omit any of them, even at the same end.
                let prefix = !whole && mode == Selection::Prefix;
                let stop = if prefix {
                    h.ranges.last().unwrap().1
                } else {
                    end
                };
                let hash = || {
                    let mut block = Sha256::new()
                        .chain_update(format!("weft/block/3\n{scope}\n{}\n", h.writer));
                    let mut proof = [0; 96];
                    for (&seq, row) in writer.rows.range(start..=stop) {
                        if !whole && !prefix && !includes(selected, &h.writer, seq) {
                            continue;
                        }
                        block.update(seq.to_be_bytes());
                        hex::decode_to_slice(&row.commitment, &mut proof[..32])
                            .expect("verified commitment");
                        hex::decode_to_slice(&row.signature, &mut proof[32..])
                            .expect("verified signature");
                        block.update(proof);
                    }
                    block.finalize().into()
                };
                if whole {
                    root.update(cached.digest.get_or_init(hash))
                } else if prefix {
                    if let Some((_, digest)) = cached.last_prefix.get().filter(|(n, _)| *n == stop)
                    {
                        root.update(digest)
                    } else {
                        let digest = hash();
                        cached.last_prefix.set(Some((stop, digest)));
                        root.update(digest)
                    }
                } else {
                    root.update(hash())
                }
            }
        }
        hex::encode(root.finalize())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn from_mask(m: u32) -> Vec<Have> {
        let mut have = vec![];
        for n in [3, 2, 1, 7, 8, 5, 6, 4] {
            if m & (1 << (n - 1)) != 0 {
                add(&mut have, &"a".repeat(64), n)
            }
        }
        have
    }
    #[test]
    fn all_eight_position_inventories() {
        for offered in 0..256 {
            for held in 0..256 {
                assert_eq!(
                    missing(&from_mask(offered), &from_mask(held)).unwrap(),
                    from_mask(offered & !held)
                );
            }
        }
    }
    #[test]
    fn endpoints_of_sparse_ranges_are_inclusive_and_bounded() {
        let h = |ranges| {
            vec![Have {
                writer: "a".repeat(64),
                ranges,
            }]
        };
        assert_eq!(
            missing(&h(vec![(1, MAX_SEQ)]), &h(vec![(2, MAX_SEQ - 1)])).unwrap(),
            h(vec![(1, 1), (MAX_SEQ, MAX_SEQ)])
        );
        assert!(missing(&h(vec![(0, 1)]), &[]).is_err());
        assert!(missing(&h(vec![(1, 5), (4, 6)]), &[]).is_err());
        assert!(missing(&[], &h(vec![(1, MAX_SEQ + 1)])).is_err());
        assert_eq!(tick(40, (54, 6), (54, 8)).unwrap(), (54, 9));
        assert_eq!(tick(100, (54, 6), (54, 8)).unwrap(), (100, 0));
        assert!(tick(1, (2, u32::MAX), (1, 1)).is_err());
    }
}

#[cfg(test)]
mod history_index {
    use super::*;

    // Fixed valid receipt lengths and gapped writer counters. Registration is
    // outside the timed queries. Network and signature checks have their own tests.
    fn sample(count: u64) -> Log {
        let mut log = Log::new(Vault::new(&[9; 16], &[3; 32]).unwrap());
        let stream = log.scope();
        for n in (1..=count).rev() {
            let author = (n - 1) % 3;
            let local = (n - 1) / 3 + 1;
            let rank = Rank {
                clock: (local, 0),
                stream: stream.clone(),
                writer: hex::encode([author as u8; 32]),
                seq: local + local / 349,
            };
            let receipt = Receipt {
                id: format!("{n:064x}"),
                time: local,
                kind: "edit".into(),
                signature: format!("{n:0128x}"),
                seen: vec![],
                changed: vec![],
                removed: vec![],
                legacy: vec![],
                named_draft: None,
                intent: None,
                owner: None,
            };
            log.register(rank, receipt);
        }
        log
    }

    #[test]
    fn legacy_alias_cannot_change_the_clock_or_shadow_a_signed_save() {
        let blank = || Log::new(Vault::new(&[42; 16], &[17; 32]).unwrap());
        let create = |a: u8, seq: u64, now: u64, alias: Option<&str>| {
            let mut batch = Batch::default();
            batch.put("api/test".into(), None, Some(vec![a])).unwrap();
            if let Some(id) = alias {
                batch.import(id, [9; 32], [8; 32]).unwrap()
            }
            let kind = if alias.is_some() { "import" } else { "edit" };
            blank()
                .prepare(
                    crate::log::WriteContext::new(&[a; 32], seq, (0, 0), now, 0),
                    kind,
                    batch,
                )
                .unwrap()
        };
        let latest = create(7, 2, 70, None);
        let early = create(6, 1, 10, Some(&latest.save.commitment));
        let middle = create(4, 1, 40, None);
        let earlier_own = create(7, 1, 60, None);
        let mut prefix = blank();
        for p in [&early, &middle] {
            prefix.receive(&p.save, &p.objects).unwrap();
        }
        for items in [[&latest, &middle, &early], [&early, &middle, &latest]] {
            let mut log = blank();
            for p in items {
                log.receive(&p.save, &p.objects).unwrap();
            }
            log.receive(&earlier_own.save, &earlier_own.objects)
                .unwrap();
            let (snapshot, objects) = log.checkpoint(&[7; 32], 1).unwrap();
            let mut reopened = blank();
            reopened.resume(&snapshot.id, &objects).unwrap();
            for candidate in [&mut log, &mut reopened] {
                assert_eq!(
                    candidate.until(&middle.save.commitment).unwrap(),
                    prefix.tag()
                );
                assert_eq!(
                    candidate.until(&latest.save.commitment).unwrap(),
                    candidate.tag()
                );
            }
        }
    }

    #[test]
    fn a_sparse_branch_and_a_late_arrival_do_not_reuse_the_same_prefix() {
        let mut log = sample(18);
        let (rank, receipt) = log.timeline.iter().nth(6).unwrap();
        let (rank, receipt) = (rank.clone(), receipt.clone());
        let mut incomplete = Log::new(log.vault.clone());
        for (other, entry) in &log.timeline {
            if other != &rank {
                incomplete.register(other.clone(), entry.clone());
            }
        }
        let end = format!("{:064x}", 14);
        let fork = incomplete.until(&end).unwrap();
        let frozen = incomplete.selection(&fork).unwrap();
        let prefix = log.until(&end).unwrap();
        assert_ne!(prefix, fork);
        assert_eq!(log.fingerprint(&frozen).unwrap(), fork);
        assert_eq!(log.until(&end).unwrap(), prefix);
        incomplete.register(rank, receipt);
        assert_eq!(incomplete.until(&end).unwrap(), prefix);
        assert_eq!(incomplete.fingerprint(&frozen).unwrap(), fork);
        assert_eq!(incomplete.selection(&fork).unwrap(), frozen);
    }

    #[test]
    fn stable_prefixes_across_blocks_gaps_ties_and_cached_appends() {
        let mut full = sample(3100);
        let head = full.tag();
        let mut incremental = Log::new(full.vault.clone());
        for (i, (r, receipt)) in full.timeline.clone().into_iter().enumerate() {
            incremental.register(r, receipt.clone());
            if [
                0, 1, 2, 1041, 1043, 1047, 1496, 1497, 1499, 1501, 1503, 2999, 3051, 3099,
            ]
            .contains(&i)
            {
                let tag = full.until(&receipt.id).unwrap();
                assert_eq!(full.selection(&tag).unwrap(), incremental.have());
                assert_eq!(tag, incremental.tag());
                assert_eq!(full.tag(), head);
            }
        }
    }

    #[ignore = "manual latency comparison, use --release --nocapture"]
    #[test]
    fn benchmark_history_queries() {
        use std::{hint::black_box, time::Instant};
        let mut log = sample(12_000);
        let tag = log.tag();
        let start = Instant::now();
        for _ in 0..2_000 {
            black_box(log.tag());
        }
        let tags = start.elapsed();
        let start = Instant::now();
        for i in 1..=30 {
            let name = format!("{:064x}", 12_000 - i);
            black_box(log.until(&name).unwrap());
        }
        eprintln!(
            "12k saves / 2k head reads {tags:?} / 30 history cuts {:?} / {tag}",
            start.elapsed()
        );
        assert_eq!(log.tag(), tag);
    }
}
