//! A small, replaceable diagnostic, outside the edit log. Only unlocked
//! peers compare notebook contents. The relay sees a coverage tag and
//! encrypted bytes. It cannot use the report as a content fingerprint.
use super::*;

// Bump when the same signed saves can legitimately produce a different
// result. Version 3 preserves chronological formatting in the delivered
// page. Save and checkpoint encodings are unchanged.
const AGREEMENT_RULES: u8 = 3;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Agreement {
    pub generation: u32,
    pub tag: String,
    pub writer: String,
    pub sealed: String,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum Comparison {
    DifferentVersion,
    Equal,
    NormalizedOnly,
    Conflict,
}

#[derive(Serialize, Deserialize)]
struct ResultHashes {
    rules: u8,
    normalized: [u8; 32],
    exact: [u8; 32],
}

impl Agreement {
    fn binding(&self, scope: &str) -> String {
        format!(
            "weft/agreement/3\n{scope}\n{}\n{}\n{}",
            self.generation, self.tag, self.writer
        )
    }
}

impl Log {
    // Include the native record identities and hidden erasures in the state
    // digest. Compute the exact byte digest separately. An untouched export
    // may have a different author-slot layout from a normalized checkpoint.
    fn result_hashes(&self) -> R<ResultHashes> {
        use hmac::{Hmac, Mac};
        if self.timeline.is_empty() || !self.waiting.is_empty() {
            return Err(MISSING);
        }
        let normalized = wire::raw(&self.state_hash()?)?;
        let mut exact =
            Hmac::<Sha256>::new_from_slice(&self.vault.keys.last().ok_or(INVALID)?.check)
                .map_err(|_| INVALID)?;
        exact.update(b"weft/native-files/3");
        exact.update(&self.vault.scope);
        for name in self.keys("")?.iter().filter(|k| k.ends_with("/ink")) {
            let digest = self.inspect(name, None, |value| match value {
                delta::Cached::Page(p) => Ok(Sha256::digest(p.delivery_bytes()).into()),
                delta::Cached::Original(bytes, _) => Ok(Sha256::digest(bytes).into()),
                delta::Cached::Opaque(file) => Ok(file.digest()),
                _ => Err(INVALID),
            })?;
            exact.update(&(name.len() as u64).to_be_bytes());
            exact.update(name.as_bytes());
            exact.update(&digest);
        }
        Ok(ResultHashes {
            rules: AGREEMENT_RULES,
            normalized,
            exact: exact.finalize().into_bytes().into(),
        })
    }

    pub fn agreement(&self, seed: &[u8; 32], generation: u32) -> R<Agreement> {
        let mut report = Agreement {
            generation,
            writer: writer(seed),
            tag: self.tag(),
            sealed: String::new(),
        };
        let binding = report.binding(&self.scope());
        let data = self.result_hashes()?;
        let signature = wire::sign(
            seed,
            &format!("{binding}\n{}", Vault::id(&wire::encode(&data)?)),
        );
        report.sealed = hex::encode(self.vault.encrypt(
            Kind::Data,
            &wire::encode(&(data, signature))?,
            &binding,
        )?);
        Ok(report)
    }

    pub fn compare(&self, peer: &Agreement) -> R<Comparison> {
        if peer.tag != self.tag() {
            return Ok(Comparison::DifferentVersion);
        }
        if peer.sealed.len() > 1024 || !identifier(&peer.writer, 64) {
            return Err(INVALID);
        }
        let binding = peer.binding(&self.scope());
        let sealed = hex::decode(&peer.sealed).map_err(|_| INVALID)?;
        if self.vault.generation(&sealed)? != self.vault.keys.len() - 1 {
            return Ok(Comparison::DifferentVersion);
        }
        let (data, signature): (ResultHashes, String) =
            wire::decode(&self.vault.decrypt(Kind::Data, &sealed, &binding)?)?;
        wire::verify(
            &peer.writer,
            &format!("{binding}\n{}", Vault::id(&wire::encode(&data)?)),
            &signature,
        )?;
        if data.rules != AGREEMENT_RULES {
            return Ok(Comparison::DifferentVersion);
        }
        let local = self.result_hashes()?;
        Ok(if data.normalized != local.normalized {
            Comparison::Conflict
        } else if data.exact != local.exact {
            Comparison::NormalizedOnly
        } else {
            Comparison::Equal
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn warm_agreement_checks_actual_exports_without_copying_the_scenes() -> R<()> {
        use hmac::{Hmac, Mac};
        let mut log = cache_tests::notebook()?;
        let mut exact =
            Hmac::<Sha256>::new_from_slice(&log.vault.keys.last().unwrap().check).unwrap();
        exact.update(b"weft/native-files/3");
        exact.update(&log.vault.scope);
        for name in log.keys("")? {
            let exported = log.read("", &name, |_| Err(MISSING))?.unwrap();
            exact.update(&(name.len() as u64).to_be_bytes());
            exact.update(name.as_bytes());
            exact.update(&Sha256::digest(exported));
        }
        let expected: [u8; 32] = exact.finalize().into_bytes().into();
        cache_tests::COPIED.set(0);
        let hashes = log.result_hashes()?;
        assert_eq!(hashes.exact, expected);
        assert_eq!(hex::encode(hashes.normalized), log.state_hash()?);
        let report = log.agreement(&[3; 32], 0)?;
        assert_eq!(log.compare(&report)?, Comparison::Equal);
        // Keep the normalized checkpoint digest, change only the export.
        let raw = log
            .cache
            .get_mut()
            .values_mut()
            .find_map(|value| match &mut Arc::make_mut(value).value {
                delta::Cached::Original(bytes, _) => Some(bytes),
                _ => None,
            })
            .unwrap();
        raw.push(0);
        assert_eq!(log.compare(&report)?, Comparison::NormalizedOnly);
        assert_eq!(cache_tests::COPIED.get(), 0);
        Ok(())
    }

    #[test]
    fn compare_the_same_selection_across_replay_checkpoint_and_wrong_results() {
        let make = || Log::new(Vault::new(&[0x25; 16], &[0xaa; 32]).unwrap());
        let mut left = make();
        let mut right = make();
        let key = "659740a7-c208-4789-80b8-2b48ccb8cb12";
        let mut edit = Batch::default();
        edit.put(
            format!("{key}/ink"),
            None,
            Some(ink::empty_page(key).unwrap()),
        )
        .unwrap();
        edit.put("pdf".into(), None, Some(vec![11; 40961])).unwrap();
        let p = left
            .prepare(
                crate::log::WriteContext::new(&[1; 32], 1, (0, 0), 74, 0),
                "edit",
                edit,
            )
            .unwrap();
        left.receive(&p.save, &p.objects).unwrap();
        let report = left.agreement(&[3; 32], 0).unwrap();
        assert_eq!(right.compare(&report), Ok(Comparison::DifferentVersion));
        right.receive(&p.save, &p.objects).unwrap();
        assert_eq!(right.compare(&report), Ok(Comparison::Equal));
        let (cp, bytes) = right.checkpoint(&[2; 32], 0).unwrap();
        let mut fast = make();
        fast.resume(&cp.id, &bytes).unwrap();
        assert_eq!(fast.compare(&report), Ok(Comparison::Equal));
        assert_eq!(
            left.compare(&fast.agreement(&[2; 32], 0).unwrap()),
            Ok(Comparison::Equal)
        );
        // Model a faulty renderer or damaged cache under the same signed log.
        right.cache.borrow_mut().insert(
            "pdf".to_string(),
            delta::CacheRow {
                value: delta::Cached::File(delta::File::Inline(vec![0])),
                overlay_checked: false,
                pen_run: None,
                emitted: None,
                #[cfg(unix)]
                export: None,
            }
            .into(),
        );
        assert_eq!(right.compare(&report), Ok(Comparison::Conflict));
        let mut tampered = report.clone();
        tampered.sealed.replace_range(
            20..22,
            if &report.sealed[20..22] == "00" {
                "01"
            } else {
                "00"
            },
        );
        assert!(left.compare(&tampered).is_err());
        let mut rebound = report.clone();
        rebound.writer = writer(&[56; 32]);
        assert!(left.compare(&rebound).is_err());
        rebound = report;
        rebound.generation = 1;
        assert!(left.compare(&rebound).is_err());
    }
}
