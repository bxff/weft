//! Paragraph size and indentation are independent properties, not a single
//! enum. Keep an unrecognized suffix in its original position after edits.

fn property(data: &[u8]) -> Option<(u8, u32)> {
    let [0x21, key, 0x34, a, b, c, d, ..] = *data else {
        return None;
    };
    Some((key, u32::from_le_bytes([a, b, c, d])))
}

pub fn properties(mut data: &[u8]) -> impl Iterator<Item = (u8, u32)> + '_ {
    std::iter::from_fn(move || {
        let field = property(data)?;
        data = &data[7..];
        Some(field)
    })
}

/// Only known size and indentation properties can be safely superseded
/// when competing paragraph records are consolidated.
pub fn known(mut data: &[u8]) -> bool {
    while let Some((2 | 3, _)) = property(data) {
        data = &data[7..];
    }
    data.is_empty()
}

fn put(out: &mut Vec<u8>, key: u8, value: Option<u32>) {
    if let Some(n) = value {
        out.extend([0x21, key, 0x34]);
        out.extend(n.to_le_bytes());
    }
}

pub fn encode(size: u32, indent: Option<u32>) -> Vec<u8> {
    let mut out = Vec::new();
    put(&mut out, 2, (size != 0).then_some(size));
    put(&mut out, 3, indent);
    out
}

/// Omitted indent preserves its bytes. Some(None) clears it.
pub fn update(mut previous: &[u8], changes: &[u8], indent: Option<Option<u32>>) -> Vec<u8> {
    if !changes.is_empty() && !(changes.len() == 7 && matches!(property(changes), Some((2, _)))) {
        return changes.to_owned();
    }
    let mut out = Vec::new();
    let mut size = changes;
    let mut depth = indent.flatten();
    while let Some((key, _)) = property(previous) {
        match key {
            2 => out.extend(std::mem::take(&mut size)),
            3 if indent.is_some() => put(&mut out, 3, depth.take()),
            _ => out.extend(&previous[..7]),
        }
        previous = &previous[7..];
    }
    out.extend(size);
    put(&mut out, 3, depth);
    out.extend(previous);
    out
}
