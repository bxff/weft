//! Borrow just the fields that move. A path can be hundreds of kilobytes.
//! Rebuilding two complete JSON trees to change a few scalars dominates
//! replay on the tablet. The ordinary validator still checks every record.
use super::*;
use serde_json::value::RawValue as Raw;

#[derive(Deserialize)]
struct Stamp<'a> {
    #[serde(borrow)]
    ts: &'a Raw,
}
#[derive(Deserialize)]
struct Item<'a> {
    #[serde(borrow)]
    clock: &'a Raw,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Binding<'a> {
    #[serde(borrow)]
    items: [Item<'a>; 1],
    content_hash: &'a Raw,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Row<'a> {
    kind: &'a str,
    shape_id: &'a str,
    x: &'a Raw,
    y: &'a Raw,
    props: &'a Raw,
    #[serde(borrow)]
    rendered: [Binding<'a>; 1],
    render_revision: &'a Raw,
    #[serde(borrow)]
    pose_version: Stamp<'a>,
    #[serde(borrow)]
    props_version: Option<Stamp<'a>>,
    #[serde(borrow)]
    version: Stamp<'a>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Scale<'a> {
    #[serde(borrow)]
    scale_x: Option<&'a Raw>,
    #[serde(borrow)]
    scale_y: Option<&'a Raw>,
}

// All slices come from serde's borrowed JSON tokens. Only replace exact
// token boundaries, never a matching number or key inside another field.
// Keep unknown fields, property order and unrelated number spellings.
pub(super) fn replace(raw: &str, changes: &mut [(&Raw, String)]) -> Option<String> {
    let mut out = String::with_capacity(raw.len() + 64);
    changes.sort_unstable_by_key(|(token, _)| token.get().as_ptr());
    let mut pos = 0;
    for (token, value) in changes {
        let s = token.get();
        let offset = (s.as_ptr() as usize).checked_sub(raw.as_ptr() as usize)?;
        out.push_str(raw.get(pos..offset)?);
        out.push_str(value);
        pos = offset.checked_add(s.len())?;
    }
    out.push_str(raw.get(pos..)?);
    Some(out)
}

impl<'a> Row<'a> {
    pub(super) fn read(record: &'a Record, id: &str) -> Option<Self> {
        let raw = record.shape.as_deref()?;
        let r: Self = serde_json::from_str(raw).ok()?;
        (r.kind == "draw-native" && r.shape_id == id && raw.starts_with('{')).then_some(r)
    }
    pub(super) fn position(&self) -> Option<[f64; 2]> {
        Some([self.x.get().parse().ok()?, self.y.get().parse().ok()?])
    }
    pub(super) fn scale(&self) -> Option<[f64; 2]> {
        let scale: Scale = serde_json::from_str(self.props.get()).ok()?;
        let value = |x: Option<&Raw>| x.map_or(Some(1.), |v| v.get().parse::<f64>().ok());
        Some([value(scale.scale_x)?, value(scale.scale_y)?])
    }
    pub(super) fn stamps(&self) -> Option<(u64, Option<u64>)> {
        let ts = self.version.ts.get().parse().ok()?;
        Some((
            ts,
            match &self.props_version {
                Some(t) => Some(t.ts.get().parse().ok()?),
                None => None,
            },
        ))
    }
    pub(super) fn clock(&self) -> Option<u64> {
        self.rendered[0].items[0].clock.get().parse().ok()
    }
    pub(super) fn write(
        &self,
        raw: &str,
        [x, y]: [f64; 2],
        scale: [f64; 2],
        clock: u64,
        (ts, props_ts): (u64, Option<u64>),
        hash: u32,
    ) -> Option<Record> {
        let mut fields = vec![
            (self.x, number(x)?.to_string()),
            (self.y, number(y)?.to_string()),
            (self.pose_version.ts, ts.to_string()),
            (self.version.ts, ts.to_string()),
            (self.rendered[0].content_hash, format!(r#""2:{hash:x}""#)),
            (self.rendered[0].items[0].clock, clock.to_string()),
        ];
        if let Some(t) = props_ts {
            fields.push((self.props_version.as_ref()?.ts, t.to_string()));
        }
        let props = self.props.get();
        let rev = if scale == [1.; 2] {
            revision(props, x, y)
        } else {
            let s: Scale = serde_json::from_str(props).ok()?;
            let updated = replace(
                props,
                &mut [
                    (s.scale_x?, number(scale[0])?.to_string()),
                    (s.scale_y?, number(scale[1])?.to_string()),
                ],
            )?;
            let rev = revision(&updated, x, y);
            fields.push((self.props, updated));
            rev
        };
        fields.push((self.render_revision, format!(r#""{rev}""#)));
        Some(Record {
            shape: Some(replace(raw, &mut fields)?),
            deleted: None,
        })
    }
}
