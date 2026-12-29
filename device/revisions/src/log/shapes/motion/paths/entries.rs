//! Put like fields next to one another before compressing. Scales and
//! times often repeat for the entire paste. Shape IDs usually do not.
use super::*;
use crate::drawing_rows::read;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;

#[derive(Serialize, Deserialize)]
enum Id {
    Packed([u8; 16]),
    Literal(String),
}

impl Id {
    // tldraw's generated suffix contains 21 six-bit symbols. One zero
    // symbol supplies the last two bits and the four Base64 padding bits.
    // Other IDs, including older documents and user IDs, stay literal.
    fn capture(id: String) -> Self {
        if let Some(suffix) = id.strip_prefix("shape:").filter(|s| s.len() == 21) {
            let mut name = [b'A'; 22];
            name[..21].copy_from_slice(suffix.as_bytes());
            let mut bytes = [0; 16];
            if URL_SAFE_NO_PAD.decode_slice(name, &mut bytes) == Ok(16) {
                return Self::Packed(bytes);
            }
        }
        Self::Literal(id)
    }

    fn expand(self) -> Option<String> {
        match self {
            Self::Packed(bytes) if bytes[15] & 3 == 0 => {
                let name = URL_SAFE_NO_PAD.encode(bytes);
                Some(format!("shape:{}", &name[..21]))
            }
            Self::Packed(_) => None,
            Self::Literal(id) => Some(id),
        }
    }
}

#[derive(Serialize, Deserialize, Default)]
pub(super) struct Entries {
    #[serde(deserialize_with = "read")]
    styles: Vec<u16>,
    #[serde(deserialize_with = "read")]
    scales: Vec<f64>,
    #[serde(deserialize_with = "read")]
    ids: Vec<Id>,
    #[serde(deserialize_with = "read")]
    indices: Vec<String>,
    #[serde(deserialize_with = "read")]
    x: Vec<f64>,
    #[serde(deserialize_with = "read")]
    y: Vec<f64>,
    #[serde(deserialize_with = "read")]
    times: Vec<u64>,
    #[serde(deserialize_with = "read")]
    groups: Vec<u32>,
}

impl Entries {
    pub(super) fn push(&mut self, e: Entry) {
        self.styles.push(e.style);
        self.scales.push(e.scale);
        self.ids.push(Id::capture(e.id));
        self.indices.push(e.index);
        self.x.push(e.origin[0]);
        self.y.push(e.origin[1]);
        self.times.push(e.time);
        self.groups.push(e.groups);
    }

    pub(super) fn rows(self) -> Option<Vec<Entry>> {
        let n = self.ids.len();
        if !(1..=MAX_SHAPES).contains(&n)
            || [
                self.styles.len(),
                self.scales.len(),
                self.indices.len(),
                self.x.len(),
                self.y.len(),
                self.times.len(),
                self.groups.len(),
            ] != [n; 7]
        {
            return None;
        }
        self.ids
            .into_iter()
            .zip(self.indices)
            .enumerate()
            .map(|(i, (id, index))| {
                Some(Entry {
                    style: self.styles[i],
                    scale: self.scales[i],
                    id: id.expand()?,
                    index,
                    origin: [self.x[i], self.y[i]],
                    time: self.times[i],
                    groups: self.groups[i],
                })
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_the_existing_shape_id_in_both_forms() {
        for ch in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".chars() {
            let id = format!("shape:{}", ch.to_string().repeat(21));
            let encoded = Id::capture(id.clone());
            assert!(matches!(encoded, Id::Packed(_)));
            assert_eq!(encoded.expand().unwrap(), id);
        }
        for id in [
            "shape:a",
            "shape:他の形",
            "shape:01234567890123456789!",
            "012345678901234567890",
        ] {
            let encoded = Id::capture(id.into());
            assert!(matches!(encoded, Id::Literal(_)));
            assert_eq!(encoded.expand().unwrap(), id);
        }
        assert!(Id::Packed([255; 16]).expand().is_none());
    }

    #[test]
    fn never_truncate_a_longer_column_or_infer_missing_values() {
        for longer in [true, false] {
            let mut entries = Entries::default();
            entries.push(Entry {
                style: 0,
                scale: 1.,
                id: "shape:a".into(),
                index: "a1".into(),
                origin: [1., 2.],
                time: 1,
                groups: 2,
            });
            if longer {
                entries.times.push(2)
            } else {
                entries.indices.clear()
            }
            assert!(entries.rows().is_none());
        }
    }
}
