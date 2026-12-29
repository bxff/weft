//! Keep shape identity, props order and pen samples losslessly. A shared
//! template holds everything that is identical across multiple shapes.
//! The full JSON and the native strokes are verified before this is used.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::value::RawValue;

const STAMPS: [&str; 5] = [
    "browserIndexVersion",
    "propsVersion",
    "poseVersion",
    "opacityVersion",
    "version",
];
use crate::drawing_rows::LIMIT as MAX_SHAPES;
const MAX_SAMPLES: usize = 131_072;

mod entries;
use entries::Entries;

struct Entry {
    style: u16,
    scale: f64,
    id: String,
    index: String,
    origin: [f64; 2],
    time: u64,
    groups: u32,
}

#[derive(Serialize, Deserialize)]
pub(in crate::log) struct Paths {
    #[serde(deserialize_with = "crate::drawing_rows::read")]
    styles: Vec<String>,
    entries: Entries,
    #[serde(with = "serde_bytes")]
    columns: Vec<u8>,
}

pub(in crate::log) struct Outlines {
    shapes: Vec<Shape>,
    pub(in crate::log) paths: Vec<ink::Trace>,
}

fn brush(props: &Value) -> Option<(f64, bool)> {
    if props["dash"] != "draw"
        || props["isComplete"] != true
        || props["segments"].as_array()?.len() != 1
        || props["segments"][0]["type"] != "free"
        || props["segments"][0].get("dim").is_some_and(|v| v != 3)
        || ["scaleX", "scaleY"]
            .iter()
            .any(|k| props.get(k).is_some_and(|v| v.as_f64() != Some(1.)))
    {
        return None;
    }
    let width = match props["size"].as_str()? {
        "s" => 3.,
        "m" => 4.5,
        "l" => 6.,
        "xl" => 11.,
        _ => return None,
    };
    let pen = props["isPen"].as_bool()?;
    let size = width * props["scale"].as_f64()?;
    Some((if pen { 1. + size * 1.2 } else { size }, pen))
}

#[derive(Deserialize)]
struct Segment<'a> {
    #[serde(borrow)]
    path: &'a RawValue,
}

#[derive(Deserialize)]
struct Tokens<'a> {
    #[serde(borrow)]
    segments: [Segment<'a>; 1],
    scale: &'a RawValue,
}

// Patch only the two brush fields in the original JSON. Unknown properties
// can contain nested paths or scales and must round-trip verbatim.
fn brush_fields(shape: &mut Shape, old: &str, new: &str, scale: f64) -> Option<()> {
    let raw = shape.props.get();
    let tokens: Tokens = serde_json::from_str(raw).ok()?;
    let path = tokens.segments[0].path;
    if serde_json::from_str::<&str>(path.get()).ok()? != old {
        return None;
    }
    let next = fields::replace(
        raw,
        &mut [
            (path, serde_json::to_string(new).ok()?),
            (tokens.scale, number(scale)?.to_string()),
        ],
    )?;
    shape.props = RawValue::from_string(next).ok()?;
    Some(())
}

fn fields(shape: &mut Shape, time: u64, clock: u64, hash: String) -> Option<()> {
    for key in STAMPS {
        *shape.data.get_mut(key)?.get_mut("ts")? = time.into();
    }
    let stroke = shape.data.get_mut("rendered")?.get_mut(0)?;
    *stroke.get_mut("contentHash")? = hash.into();
    *stroke.get_mut("items")?.get_mut(0)?.get_mut("clock")? = clock.into();
    Some(())
}

impl Paths {
    pub(in crate::log) fn capture(update: &Update) -> Option<Self> {
        let count = update.pasted()?;
        let mut sorted = Vec::with_capacity(count);
        for (id, (_, record)) in &update.edits {
            let shape = record.read(id).ok()??;
            sorted.push((clock(&shape)?, shape));
        }
        sorted.sort_unstable_by_key(|p| p.0);
        let mut styles = BTreeMap::<String, u16>::new();
        let mut entries = Entries::default();
        let mut samples = Vec::new();
        for (_, mut s) in sorted {
            let props: Value = serde_json::from_str(s.props.get()).ok()?;
            brush(&props)?;
            let path = props["segments"][0]["path"].as_str()?;
            let payload = STANDARD.decode(path).ok()?;
            if payload.len() < 12 || payload.len() % 6 != 0 {
                return None;
            }
            let ts = s.data["version"]["ts"].as_u64()?;
            let mut entry = Entry {
                scale: props["scale"].as_f64()?,
                id: std::mem::take(&mut s.id),
                index: s.data["browserIndex"].as_str()?.to_owned(),
                origin: [s.data["x"].as_f64()?, s.data["y"].as_f64()?],
                time: ts,
                groups: (payload.len() / 6) as u32,
                style: 0,
            };
            brush_fields(&mut s, path, "", 1.)?;
            fields(&mut s, 0, 0, String::new())?;
            s.data["x"] = 0.into();
            s.data["y"] = 0.into();
            s.data["browserIndex"] = "".into();
            s.data["renderRevision"] = "".into();
            let style = serde_json::to_string(&s).ok()?;
            let n = styles.len() as u16;
            entry.style = *styles.entry(style).or_insert(n);
            entries.push(entry);
            samples.extend(payload);
        }
        let mut templates = vec![String::new(); styles.len()];
        for (style, index) in styles {
            templates[usize::from(index)] = style;
        }
        // XYZ half deltas form six interleaved byte streams. Keep the
        // first full-precision point in the same layout (two groups).
        let columns = (0..6)
            .flat_map(|i| samples[i..].iter().step_by(6).copied())
            .collect();
        Some(Self {
            styles: templates,
            entries,
            columns,
        })
    }

    pub(in crate::log) fn expand(self) -> Option<Outlines> {
        let entries = self.entries.rows()?;
        let count = entries.len();
        let n = self.columns.len() / 6;
        if self.styles.len() > count || n > MAX_SAMPLES || self.columns.len() != n * 6 {
            return None;
        }
        let mut budget = 3usize << 20;
        let mut left = MAX_SAMPLES;
        let mut paths = Vec::with_capacity(count);
        let mut shapes = Vec::with_capacity(count);
        let mut pos = 0usize;
        for e in entries {
            let style = self.styles.get(usize::from(e.style))?;
            let end = pos.checked_add(e.groups as usize)?;
            if end > n
                || e.groups < 2
                || e.time > MAX_SEQ
                || !e.origin.iter().all(|v| v.abs() <= 10_000_000.)
            {
                return None;
            }
            // Account for repetitions before copying templates or escaping text.
            budget = budget.checked_sub(
                style.len() + 6 * (e.id.len() + e.index.len()) + 8 * (end - pos) + 256,
            )?;
            let mut shape: Shape = serde_json::from_str(style).ok()?;
            if shape.data["kind"] != "draw-native" {
                return None;
            }
            let mut bytes = Vec::with_capacity(6 * (end - pos));
            for i in pos..end {
                for j in 0..6 {
                    bytes.push(self.columns[j * n + i]);
                }
            }
            pos = end;
            brush_fields(&mut shape, "", &STANDARD.encode(&bytes), e.scale)?;
            let props: Value = serde_json::from_str(shape.props.get()).ok()?;
            paths.push(ink::Trace::decode(
                &bytes,
                e.origin,
                brush(&props)?,
                &mut left,
            )?);
            shape.id = e.id;
            let [x, y] = e.origin;
            shape.data["x"] = number(x)?;
            shape.data["y"] = number(y)?;
            shape.data["browserIndex"] = e.index.into();
            shape.data["renderRevision"] = revision(shape.props.get(), x, y).into();
            fields(&mut shape, e.time, 0, String::new())?;
            shapes.push(shape);
        }
        (pos == n).then_some(Outlines { shapes, paths })
    }
}

impl Outlines {
    pub(in crate::log) fn finish(
        self,
        first: u64,
        hashes: Vec<u32>,
    ) -> Option<(Update, Vec<ink::Trace>)> {
        if hashes.len() != self.shapes.len() {
            return None;
        }
        let mut edits = BTreeMap::new();
        for (i, (mut shape, hash)) in self.shapes.into_iter().zip(hashes).enumerate() {
            let ts = shape.data["version"]["ts"].as_u64()?;
            fields(
                &mut shape,
                ts,
                first.checked_add(i as u64)?,
                format!("2:{hash:x}"),
            )?;
            let value = Record {
                shape: Some(serde_json::to_string(&shape).ok()?),
                deleted: None,
            };
            if edits.insert(shape.id, (Record::default(), value)).is_some() {
                return None;
            }
        }
        Some((
            Update {
                edits,
                force: false,
            },
            self.paths,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn nested_brush_properties_are_never_replaced() {
        let props =
            r#"{"custom":{"path":"sample","scale":3},"segments":[{"path":"sample"}], "scale":1}"#;
        let mut shape: Shape =
            serde_json::from_str(&format!(r#"{{"shapeId":"shape:a","props":{props}}}"#)).unwrap();
        brush_fields(&mut shape, "sample", "", 2.).unwrap();
        assert_eq!(
            shape.props.get(),
            r#"{"custom":{"path":"sample","scale":3},"segments":[{"path":""}], "scale":2}"#
        );
        assert!(brush_fields(&mut shape, "sample", "abc", 2.).is_none());
        brush_fields(&mut shape, "", "sample", 1.).unwrap();
        assert_eq!(shape.props.get(), props);
    }

    #[test]
    fn expanded_template_size_counts_escaped_characters() {
        let style = String::from(
            r#"{"shapeId":"","props":{"dash":"draw","isComplete":true,"segments":[{"type":"free","path":""}],"size":"m","isPen":false,"scale":1},"kind":"draw-native","browserIndex":"","x":0,"y":0,"renderRevision":"","browserIndexVersion":{"ts":0},"propsVersion":{"ts":0},"poseVersion":{"ts":0},"opacityVersion":{"ts":0},"version":{"ts":0},"rendered":[{"contentHash":"","items":[{"clock":0}]}]}"#,
        );
        let paths = |index| Paths {
            styles: vec![style.clone()],
            columns: vec![0; 12],
            entries: {
                let mut entries = Entries::default();
                entries.push(Entry {
                    style: 0,
                    scale: 1.,
                    id: "shape:a".to_owned(),
                    index,
                    origin: [0.; 2],
                    time: 0,
                    groups: 2,
                });
                entries
            },
        };
        assert!(paths("a".to_owned()).expand().is_some());
        let paths = paths("\0".repeat(600_000));
        assert!(paths.expand().is_none());
    }
}
