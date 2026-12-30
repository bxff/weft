//! A fresh append always has one signer. Group adjacent saves from that
//! writer without needing a shared dictionary or a new inventory lookup.
//! Keep the identity, signatures and encrypted bytes exactly as received.
use super::*;

fn part(data: &str, limit: usize) -> R<Vec<u8>> {
    if data.len() > limit.div_ceil(3) * 4 {
        return Err(INVALID);
    }
    STANDARD
        .decode(data)
        .ok()
        .filter(|b| (41..=limit).contains(&b.len()))
        .ok_or(INVALID)
}

impl Save {
    pub(crate) fn append_bytes(saves: &[Self]) -> R<Vec<u8>> {
        let generation = saves.first().ok_or(INVALID)?.generation;
        if saves.len() > 500 {
            return Err(INVALID);
        }
        let mut out = encode(&generation)?;
        for run in
            saves.chunk_by(|a, b| a.writer == b.writer && a.seq.checked_add(1) == Some(b.seq))
        {
            let first = &run[0];
            out = postcard::to_extend(&(raw::<32>(&first.writer)?, first.seq, run.len()), out)
                .map_err(|_| INVALID)?;
            for save in run {
                if save.generation != generation
                    || save.writer != save.sealer
                    || !(1..=MAX_SEQ).contains(&save.seq)
                    || !valid_ids(&save.objects)
                {
                    return Err(INVALID);
                }
                out.extend(raw::<32>(&save.commitment)?);
                out.extend(raw::<64>(&save.signature)?);
                out.extend(raw::<64>(&save.seal)?);
                let header = part(&save.header, MAX_HEADER)?;
                let body = part(&save.body, 4 << 20)?;
                out = postcard::to_extend(
                    &(
                        serde_bytes::Bytes::new(&header),
                        serde_bytes::Bytes::new(&body),
                        save.objects.len(),
                    ),
                    out,
                )
                .map_err(|_| INVALID)?;
                for id in &save.objects {
                    out.extend(raw::<32>(id)?);
                }
                if out.len() > 8 << 20 {
                    return Err(INVALID);
                }
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Save {
        let data: serde_json::Value =
            serde_json::from_str(include_str!("../../../previous-format.fixture.json")).unwrap();
        serde_json::from_value(data["saves"][0].clone()).unwrap()
    }

    #[test]
    fn one_writer_per_contiguous_run_preserves_old_bytes() {
        let a = sample();
        let mut b = a.clone();
        b.seq += 1;
        let one = Save::append_bytes(std::slice::from_ref(&a)).unwrap();
        assert_eq!(&one[1..33], raw::<32>(&a.writer).unwrap());
        assert_eq!(&one[33..35], &[a.seq as u8, 1]);
        assert_eq!(&one[35..67], raw::<32>(&a.commitment).unwrap());
        assert_eq!(&one[67..131], raw::<64>(&a.signature).unwrap());
        assert_eq!(&one[131..195], raw::<64>(&a.seal).unwrap());
        let ((head, body, objects), tail) =
            postcard::take_from_bytes::<(&[u8], &[u8], usize)>(&one[195..]).unwrap();
        assert_eq!(head, STANDARD.decode(&a.header).unwrap());
        assert_eq!(body, STANDARD.decode(&a.body).unwrap());
        assert_eq!(objects, a.objects.len());
        assert_eq!(hex::encode(tail), a.objects.concat());
        let two = Save::append_bytes(&[a.clone(), b.clone()]).unwrap();
        assert_eq!(two[34], 2);
        assert_eq!(two.len(), 2 * one.len() - 35);
        b.seq += 1;
        assert_eq!(
            Save::append_bytes(&[a.clone(), b.clone()]).unwrap().len(),
            two.len() + 34
        );
        b.seq -= 1;
        b.writer = "ff".repeat(32);
        b.sealer.clone_from(&b.writer);
        assert_eq!(Save::append_bytes(&[a, b]).unwrap().len(), two.len() + 34);
    }

    #[test]
    fn never_hide_ineligible_or_invalid_values_in_an_implicit_field() {
        let a = sample();
        assert!(Save::append_bytes(&[]).is_err());
        assert!(Save::append_bytes(&vec![a.clone(); 501]).is_err());
        for change in [
            |s: &mut Save| s.generation += 1,
            |s: &mut Save| s.sealer = "ab".repeat(32),
            |s: &mut Save| s.writer = s.writer.to_uppercase(),
            |s: &mut Save| s.commitment = "0".repeat(63),
            |s: &mut Save| s.seal.clear(),
            |s: &mut Save| s.header = STANDARD.encode([0; 40]),
            |s: &mut Save| s.body.push_str("=="),
            |s: &mut Save| s.seq = MAX_SEQ + 1,
            |s: &mut Save| s.seq = 0,
            |s: &mut Save| s.objects = vec!["12".repeat(32); 2],
        ] {
            let mut b = a.clone();
            b.seq += 1;
            change(&mut b);
            assert!(Save::append_bytes(&[a.clone(), b]).is_err());
        }
    }
}
