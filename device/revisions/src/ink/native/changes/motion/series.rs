//! One path supplies both the editable browser geometry and the native
//! pen samples. Only line framing, original pen settings and links travel
//! alongside it. Any projection mismatch uses the ordinary frame.
use super::*;

#[derive(Serialize, Deserialize)]
pub(crate) struct Series {
    #[serde(with = "serde_bytes")]
    prefix: Vec<u8>,
    first: Key,
    left: Key,
    #[serde(deserialize_with = "crate::drawing_rows::read")]
    pens: Vec<(Key, [u8; 26])>,
}

impl Series {
    pub(crate) fn capture(edit: &NativeChange, count: usize) -> Option<Self> {
        let source = Lines::read(edit, count, false, None)?;
        let first = source.strokes[0].links;
        let mut pens = Vec::with_capacity(count);

        for &item in &source.strokes {
            let p = pen(item)?;
            pens.push((item.parent, p[..26].try_into().ok()?));
        }
        Some(Self {
            prefix: source.prefix.to_vec(),
            first: first.id,
            left: first.left,
            pens,
        })
    }

    pub(crate) fn clock(&self) -> u64 {
        self.first.1
    }

    pub(crate) fn expand(self, paths: &[Trace]) -> Option<(NativeChange, Vec<u32>)> {
        let count = paths.len();
        require((1..=4096).contains(&count) && self.pens.len() == count)?;
        let mut remaining = 131_072;
        require(self.first.0 != 0 && self.first.1.checked_add(count as u64)? <= LIMIT)?;
        require(self.prefix.len() <= 8192)?;
        let mut raw = self.prefix.strip_prefix(HEADER)?;
        while !raw.is_empty() {
            require(matches!(read_block(&mut raw)?.header[3], 9 | 0))?;
        }
        let mut out = Writer {
            data: self.prefix,
            ..Default::default()
        };

        let mut hashes = Vec::with_capacity(count);
        let mut left = self.left;
        for (i, (&trace_id, path)) in self.pens.iter().zip(paths).enumerate() {
            let (parent, header) = trace_id;
            let mut data = header.to_vec();
            path.projection([1., 1.], &mut remaining)?
                .write(path.origin(), &mut data)?;
            hashes.push(content(&data)?);
            let id = (self.first.0, self.first.1 + i as u64);
            Item {
                header: [0, 0, 2, 5],
                parent,
                links: Links {
                    id,
                    left,
                    right: END,
                    deleted: 0,
                },
                value: Value::Line((&data, None), id, None),
            }
            .write(&mut out);
            left = id;
        }
        let evidence = Evidence {
            clock: left.1,
            ..Default::default()
        };
        Some((
            NativeChange {
                rules: RULES,
                initial: false,
                records: Records {
                    bytes: out.data,
                    evidence,
                },
            },
            hashes,
        ))
    }
}
