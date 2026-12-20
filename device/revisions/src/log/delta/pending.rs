//! A byte-exact continuation of a proven missing-layer selection. A
//! sparse native change cannot prove physical ordering or omission.
use super::*;

const LIMIT: usize = 32 << 20;

// Keep one checked replacement boundary while replaying the old archive.
// A rank has one immutable signed assignment within a log. A publication
// can still change which rows are visible, so match the entire active
// prefix in order, including every writer. Never serialize this cache.
#[derive(Clone)]
pub(in crate::log) struct ArchiveCut {
    name: String,
    pub(super) rows: Vec<Rank>,
    // Only a pending splice needs assembled bytes. Opaque files and
    // conversions remain available at their original signed rank.
    pub(super) pending: Option<Vec<u8>>,
}

impl ArchiveCut {
    pub(super) fn matches<'a>(
        &self,
        name: &str,
        path: impl Iterator<Item = (&'a Rank, &'a Located)>,
    ) -> bool {
        name == self.name
            && path
                .take(self.rows.len())
                .map(|(rank, _)| rank)
                .eq(&self.rows)
    }

    pub(super) fn record<'a>(
        slot: &mut Option<Self>,
        name: &str,
        path: impl Iterator<Item = (&'a Rank, &'a Located)>,
        skip: usize,
        through: &Rank,
        pending: Option<&[u8]>,
    ) {
        // These are optional memory limits. Longer histories use the
        // original full replay with exactly the same checks.
        const ROWS: usize = 32_768;
        if pending.is_some_and(|bytes| bytes.len() > LIMIT) {
            return;
        }
        let mut rows = slot
            .take()
            .filter(|_| skip != 0)
            .map(|cut| cut.rows)
            .unwrap_or_default();
        for (rank, _) in path.skip(skip).take_while(|(r, _)| *r <= through) {
            if rows.len() == ROWS {
                return;
            }
            rows.push(rank.clone());
        }
        *slot = Some(Self {
            name: name.to_owned(),
            rows,
            pending: pending.map(<[u8]>::to_vec),
        });
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(in crate::log) struct PenPatch {
    pub(in crate::log) before: [u8; 32],
    pub(in crate::log) after: [u8; 32],
    prefix: u32,
    suffix: u32,
    #[serde(with = "serde_bytes")]
    insert: Vec<u8>,
}

impl PenPatch {
    pub(super) fn capture(old: &[u8], new: &[u8]) -> R<Self> {
        if old.len() > LIMIT || new.len() > LIMIT {
            return Err(INVALID);
        }
        let prefix = old.iter().zip(new).take_while(|(a, b)| a == b).count();
        let suffix = old[prefix..]
            .iter()
            .rev()
            .zip(new[prefix..].iter().rev())
            .take_while(|(a, b)| a == b)
            .count();
        Ok(Self {
            before: Sha256::digest(old).into(),
            after: Sha256::digest(new).into(),
            prefix: prefix as u32,
            suffix: suffix as u32,
            insert: new[prefix..new.len() - suffix].to_vec(),
        })
    }

    pub(super) fn validate(&self) -> R<()> {
        if self.before == self.after
            || u64::from(self.prefix) + u64::from(self.suffix) + self.insert.len() as u64
                > LIMIT as u64
        {
            return Err(INVALID);
        }
        Ok(())
    }

    // Only a literal append preserves the complete preceding byte prefix.
    // Carry that hash state within this fold only. Check both signed
    // digests even when this assignment's structural parse is cached.
    pub(super) fn apply(
        &self,
        page: &mut Vec<u8>,
        hash: &mut Sha256,
        checked: &std::cell::Cell<bool>,
        previous: Option<&Self>,
    ) -> R<()> {
        self.validate()?;
        let current = <[u8; 32]>::from(hash.clone().finalize());
        // Two writers can sign the same splice against the same bytes.
        // Only the immediately preceding verified splice can justify a
        // repeat. Do not cache an independent parse for the skipped row.
        if current == self.after && previous == Some(self) {
            return Ok(());
        }
        if current != self.before {
            return Err(UNREADABLE);
        }
        let start = self.prefix as usize;
        let end = page
            .len()
            .checked_sub(self.suffix as usize)
            .ok_or(UNREADABLE)?;
        if start > end {
            return Err(UNREADABLE);
        }
        // An append retains its complete predecessor in the resulting
        // buffer. Only an unchecked rewrite needs the previous bytes too.
        let prior = (!checked.get() && start != page.len()).then(|| page.clone());
        if start == page.len() {
            page.extend_from_slice(&self.insert);
            hash.update(&self.insert);
        } else {
            page.splice(start..end, self.insert.iter().copied());
            *hash = Sha256::new().chain_update(&*page);
        }
        if <[u8; 32]>::from(hash.clone().finalize()) != self.after {
            return Err(UNREADABLE);
        }
        if !checked.get() {
            let old = prior.as_deref().unwrap_or(&page[..start]);
            if !ink::pending_successor(old, page) {
                return Err(UNREADABLE);
            }
            checked.set(true);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn each_cached_archive_boundary_requires_the_complete_active_prefix() {
        let rows = (1..=4)
            .map(|seq| Rank {
                clock: (seq, 0),
                stream: "aa".repeat(16),
                writer: "bb".repeat(32),
                seq,
            })
            .collect::<Vec<_>>();
        let row = Located {
            data: Change::Opaque(None, File::Inline(vec![7])),
            archive: false,
            imported: None,
            publications: Default::default(),
            checked_pen: Cell::new(false),
        };
        let active = || rows.iter().map(|r| (r, &row));
        let mut cached = None;
        ArchiveCut::record(&mut cached, "ink", active(), 0, &rows[1], None);
        let cut = cached.as_ref().unwrap();
        assert!(cut.matches("ink", active().take(2)));
        assert!(cut.matches("ink", active()));
        assert!(!cut.matches("other", active()));
        assert!(!cut.matches("ink", active().take(1)));
        assert!(!cut.matches("ink", active().skip(1)));
        assert!(!cut.matches("ink", active().step_by(2)));
        assert!(!cut.matches("ink", active().rev()));
        let mut different = rows.clone();
        different[0].writer = "cc".repeat(32);
        assert!(!cut.matches("ink", different.iter().map(|r| (r, &row))));
        ArchiveCut::record(&mut cached, "ink", active(), 2, &rows[3], Some(&[2]));
        let extended = cached.unwrap();
        assert_eq!(extended.rows, rows);
        assert_eq!(extended.pending, Some(vec![2]));
    }

    #[test]
    fn a_repeated_result_still_requires_the_identical_splice() {
        let next = b"prefix new suffix";
        let prior = PenPatch::capture(b"prefix old suffix", next).unwrap();
        let checked = Cell::new(false);
        let repeat = |patch: &PenPatch, previous: Option<&PenPatch>| {
            patch.apply(
                &mut next.to_vec(),
                &mut Sha256::new().chain_update(next),
                &checked,
                previous,
            )
        };
        assert_eq!(repeat(&prior, Some(&prior)), Ok(()));
        assert!(!checked.get());
        assert_eq!(repeat(&prior, None), Err(UNREADABLE));
        let mut other = prior.clone();
        other.before[0] ^= 1;
        assert_eq!(repeat(&other, Some(&prior)), Err(UNREADABLE));
        other = prior.clone();
        other.insert[0] ^= 1;
        assert_eq!(repeat(&other, Some(&prior)), Err(UNREADABLE));
        // Even another encoding of the same byte replacement must prove
        // its own predecessor before it can be used.
        other = prior.clone();
        other.prefix -= 1;
        other.insert.insert(0, b' ');
        assert_eq!(repeat(&other, Some(&prior)), Err(UNREADABLE));
    }

    #[test]
    fn malformed_splice_or_wrong_result_never_reuses_a_prior_parse() {
        let old = b"prefix, old, suffix";
        let next = b"prefix, a different pen, suffix";
        let valid = PenPatch::capture(old, next).unwrap();
        assert_eq!(valid.insert, b"a different pen");
        let checked = Cell::new(false);
        let apply = |patch: &PenPatch| {
            patch.apply(
                &mut old.to_vec(),
                &mut Sha256::new().chain_update(old),
                &checked,
                None,
            )
        };
        // Even matching digests cannot make unrelated bytes a held page.
        assert!(apply(&valid).is_err());
        assert!(!checked.get());
        // Model a valid cached structural parse. Every application still
        // checks its own bounds and the hash of its newly assembled bytes.
        checked.set(true);
        let mut wrong = valid.clone();
        wrong.insert[0] ^= 1;
        assert!(apply(&wrong).is_err());
        wrong = valid.clone();
        wrong.suffix = old.len() as u32;
        assert!(apply(&wrong).is_err());
        wrong.suffix = u32::MAX;
        assert!(wrong.validate().is_err());
        wrong = valid.clone();
        wrong.before[0] ^= 1;
        assert!(apply(&wrong).is_err());
        wrong.before = wrong.after;
        assert!(wrong.validate().is_err());
    }
}
