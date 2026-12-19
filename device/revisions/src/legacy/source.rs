use super::*;
pub(super) const CHUNK: usize = (128 << 20) / 8;
const PIECES: usize = 8;
const RECORD: usize = 36;

pub(super) fn part(key: &str, i: usize) -> String {
    if i == 0 {
        key.into()
    } else {
        format!("{key}.{i}")
    }
}

pub(super) fn logical(key: &str) -> &str {
    match key.split_once('.') {
        Some((name @ ("pdf" | "epub"), "parts" | "1" | "2" | "3" | "4" | "5" | "6" | "7")) => name,
        _ => key,
    }
}

pub(super) fn keys(files: &Files) -> Vec<String> {
    files
        .keys()
        .map(|key| logical(key))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .map(str::to_owned)
        .collect()
}

fn record(list: &mut Vec<u8>, value: Fingerprint) {
    list.extend(value.len.to_le_bytes());
    list.extend(value.digest);
}

impl History {
    pub(super) fn check_sources(&self, h: &Header, files: &Files) -> Result<(), &'static str> {
        if h.action == Action::Part {
            return Ok(());
        }
        for key in ["pdf", "epub"] {
            if !files.keys().any(|k| logical(k) == key) {
                continue;
            }
            let value = |k: &str| {
                files
                    .get(k)
                    .map_or_else(|| self.version(&h.parent, k), |f| f.value)
            };
            let name = format!("{key}.parts");
            let marker = value(&name);
            let count = marker.map_or(0, |v| v.len as usize).div_ceil(RECORD);
            if (count.max(1)..PIECES).any(|i| value(&part(key, i)).is_some_and(|v| v.len > 0)) {
                return Err(INVALID);
            }
            if count == 0 {
                continue;
            }
            if !(3..=PIECES).contains(&count) {
                return Err(INVALID);
            }
            let mut list = Vec::new();
            for i in 0..count {
                let f = value(&part(key, i)).ok_or(INVALID)?;
                if !(1..=CHUNK).contains(&(f.len as usize))
                    || i + 1 < count && f.len as usize != CHUNK
                {
                    return Err(INVALID);
                }
                record(&mut list, f);
            }
            if hash(Some(&list)) != marker {
                return Err(INVALID);
            }
        }
        Ok(())
    }
}
