//! The drawing decoder reads a small number of independent paths. A
//! compressed-byte limit alone does not bound the allocation for a list
//! of very short entries. Check each count before reserving its storage.
use serde::de::{Deserialize, Deserializer, Error, SeqAccess, Visitor};
use std::marker::PhantomData;

pub(crate) const LIMIT: usize = 4096;

pub(crate) fn read<'de, D, T>(d: D) -> Result<Vec<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    read_with(d, Some)
}

pub(crate) fn read_with<'de, D, T, U, F>(d: D, map: F) -> Result<Vec<U>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
    F: FnMut(T) -> Option<U>,
{
    struct Rows<T, F>(PhantomData<T>, F);
    impl<'de, T: Deserialize<'de>, U, F: FnMut(T) -> Option<U>> Visitor<'de> for Rows<T, F> {
        type Value = Vec<U>;
        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "at most {LIMIT} drawing rows")
        }
        fn visit_seq<A: SeqAccess<'de>>(mut self, mut rows: A) -> Result<Vec<U>, A::Error> {
            // In postcard an absent hint means there are fewer remaining
            // bytes than rows. Every row here occupies at least one byte.
            let n = rows
                .size_hint()
                .ok_or_else(|| A::Error::custom("truncated drawing rows"))?;
            if n > LIMIT {
                return Err(A::Error::invalid_length(n, &self));
            }
            let mut out = Vec::with_capacity(n);
            while let Some(row) = rows.next_element::<T>()? {
                if out.len() >= LIMIT {
                    return Err(A::Error::invalid_length(out.len() + 1, &self));
                }
                out.push((self.1)(row).ok_or_else(|| A::Error::custom("invalid drawing row"))?);
            }
            Ok(out)
        }
    }
    d.deserialize_seq(Rows(PhantomData, map))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn check_declared_count_before_reading_rows() {
        #[derive(serde::Deserialize)]
        struct Many(#[serde(deserialize_with = "read")] Vec<String>);
        let bytes = postcard::to_allocvec(&vec![String::new(); LIMIT]).unwrap();
        assert_eq!(postcard::from_bytes::<Many>(&bytes).unwrap().0.len(), LIMIT);
        // The list header alone must be enough to reject this length.
        let bytes = postcard::to_allocvec(&(LIMIT + 1)).unwrap();
        assert!(matches!(
            postcard::from_bytes::<Many>(&bytes),
            Err(postcard::Error::SerdeDeCustom)
        ));
    }
}
