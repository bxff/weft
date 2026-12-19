//! Offsets into the authenticated export. The tar is never extracted and
//! only ciphertext needed by the selected notebook is held in memory.
use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use std::collections::{BTreeMap, BTreeSet};
use weft_revisions::log::{self, Have, Objects, Save};

#[derive(Clone, Copy)]
struct Slice {
    offset: u64,
    len: usize,
}

impl Slice {
    fn bytes(self, file: &File) -> io::Result<Vec<u8>> {
        let mut bytes = vec![0; self.len];
        file.read_exact_at(&mut bytes, self.offset)?;
        Ok(bytes)
    }

    fn saves(self, file: &File) -> io::Result<Vec<Save>> {
        let rows: Vec<Save> = serde_json::from_slice(&self.bytes(file)?).map_err(|_| invalid())?;
        if rows.is_empty()
            || rows.len() > 500
            || !rows
                .windows(2)
                .all(|w| (&w[0].writer, w[0].seq) < (&w[1].writer, w[1].seq))
        {
            return Err(invalid());
        }
        Ok(rows)
    }
}

#[derive(Deserialize)]
struct Inventory {
    version: u8,
    have: Vec<Have>,
    tag: String,
    checkpoints: Vec<String>,
    shared: bool,
}

fn object_id(value: &str) -> io::Result<String> {
    let id = URL_SAFE_NO_PAD.decode(value).map_err(|_| invalid())?;
    if id.len() != 32 {
        return Err(invalid());
    }
    Ok(hex::encode(id))
}

fn number(value: &str) -> io::Result<usize> {
    let n: usize = value.parse().map_err(|_| invalid())?;
    if value != n.to_string() {
        return Err(invalid());
    }
    Ok(n)
}

#[derive(Default)]
pub(super) struct Stream {
    legacy: Vec<(Route, Slice)>,
    inventory: Option<Slice>,
    saves: BTreeMap<usize, Slice>,
    objects: HashMap<String, Slice>,
    checkpoints: BTreeSet<String>,
    prior: BTreeSet<usize>,
}

impl Stream {
    pub(super) fn take_prefix(&mut self) -> Option<Self> {
        (!self.legacy.is_empty()).then(|| Self {
            legacy: std::mem::take(&mut self.legacy),
            ..Self::default()
        })
    }

    pub(super) fn empty(&self) -> bool {
        self.inventory.is_none()
            && self.legacy.is_empty()
            && self.saves.is_empty()
            && self.objects.is_empty()
            && self.checkpoints.is_empty()
            && self.prior.is_empty()
    }

    pub(super) fn original(&mut self, route: Route, offset: u64, len: usize) {
        self.legacy.push((route, Slice { offset, len }));
    }

    pub(super) fn pack(&mut self, name: &str, offset: u64, size: u64) -> io::Result<()> {
        let data = Slice {
            offset,
            len: size.try_into().map_err(|_| invalid())?,
        };
        let accepted = if let Some(id) = name.strip_prefix("objects/") {
            size <= 4 << 20 && self.objects.insert(object_id(id)?, data).is_none()
        } else {
            let path = name.strip_suffix(".json").ok_or_else(invalid)?;
            match path.split_once('/') {
                None if path == "inventory" => {
                    size <= 4 << 20 && self.inventory.replace(data).is_none()
                }
                Some(("saves", n)) => {
                    size <= 8 << 20 && self.saves.insert(number(n)?, data).is_none()
                }
                // Superseded storage and optional acceleration metadata are
                // never substitutes for an active signed save or its objects.
                Some(("prior", n)) => size <= 8 << 20 && self.prior.insert(number(n)?),
                Some(("checkpoint", id)) => {
                    size <= 512 << 10 && self.checkpoints.insert(object_id(id)?)
                }
                _ => false,
            }
        };
        if size == 0 || !accepted {
            return Err(invalid());
        }
        Ok(())
    }

    pub(super) fn contains(&self, file: &File, anchor: &str) -> io::Result<bool> {
        for s in self.saves.values() {
            if s.saves(file)?.iter().any(|save| save.commitment == anchor) {
                return Ok(true);
            }
        }
        Ok(self.legacy.iter().any(|(r, _)| r.id == anchor))
    }

    fn originals(
        self,
        file: &File,
    ) -> impl Iterator<Item = io::Result<(String, String, String, Vec<u8>)>> + '_ {
        self.legacy
            .into_iter()
            .map(|(route, packet)| Ok((route.branch, route.parent, route.id, packet.bytes(file)?)))
    }

    pub(super) fn prefix(self, file: &File, dir: &Path, vault: Vault) -> io::Result<()> {
        if self.inventory.is_some() || !self.saves.is_empty() {
            return Err(invalid());
        }
        Journal::retain_legacy_prefix(dir, vault, self.originals(file))
    }

    pub(super) fn open(self, file: &File, dir: &Path, vault: Vault) -> io::Result<Journal> {
        let mut log = Journal::open(dir, vault)?;
        let mut generation = 0;
        if let Some(data) = self.inventory {
            let manifest: Inventory =
                serde_json::from_slice(&data.bytes(file)?).map_err(|_| invalid())?;
            if manifest.version != 3
                || manifest.shared
                || self.saves.is_empty()
                || manifest
                    .checkpoints
                    .iter()
                    .any(|id| !self.checkpoints.contains(id))
                || self.saves.keys().copied().ne(0..self.saves.len())
            {
                return Err(invalid());
            }
            for pack in self.saves.values() {
                for save in pack.saves(file)? {
                    save.verify_route(&log.log().scope())
                        .map_err(io::Error::other)?;
                    if log.contains(&save.commitment) {
                        return Err(invalid());
                    }
                    generation = generation.max(save.generation);
                    let mut objects = Objects::new();
                    let mut remaining = log::MAX_OBJECT_BYTES;
                    for id in &save.objects {
                        let data = self.objects.get(id).ok_or_else(invalid)?;
                        remaining = remaining.checked_sub(data.len).ok_or_else(invalid)?;
                        objects.insert(id.clone(), data.bytes(file)?);
                    }
                    log.receive(&save, &objects)?;
                }
            }
            let actual = log.inventory();
            if manifest.have != actual.have || manifest.tag != actual.tag {
                return Err(invalid());
            }
        } else if !self.saves.is_empty()
            || !self.objects.is_empty()
            || !self.prior.is_empty()
            || !self.checkpoints.is_empty()
        {
            return Err(invalid());
        }
        if self.legacy.iter().any(|(r, _)| !log.contains(&r.id)) {
            log.import_legacy(self.originals(file))?;
        }
        if log.ids().len() == 0 {
            return Err(invalid());
        }
        let mut inventory = log.inventory();
        inventory.generation = generation;
        log.confirm(&inventory)?;
        Ok(log)
    }
}
