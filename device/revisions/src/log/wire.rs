//! Only routing, signed commitments and ciphertext are exposed. A save's
//! commitment stays fixed when an unlocked client replaces its packaging.
mod motion;
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
pub(super) use motion::{Cache as DrawingCache, Opening as DrawingOpening};
use serde::de::DeserializeOwned;

pub type Objects = BTreeMap<String, Vec<u8>>;
pub const PIECE: usize = 4 * 1024 * 1024 - 128;
const MAX_SAVES_BYTES: usize = 128 << 20;
const MAX_HEADER: usize = 64 << 10;
const MAX_OBJECTS: usize = 4096;

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Save {
    pub writer: String,
    pub seq: u64,
    pub commitment: String,
    pub signature: String,
    pub generation: u32,
    pub sealer: String,
    pub seal: String,
    pub header: String,
    pub body: String,
    pub objects: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Package {
    pub save: Save,
    pub objects: Objects,
    pub clock: Clock,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Checkpoint {
    pub id: String,
    pub objects: Vec<String>,
    pub generation: u32,
    pub writer: String,
    pub signature: String,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct Header {
    pub version: u8,
    pub clock: Clock,
    pub device_ms: u64,
    pub kind: String,
    pub digest: [u8; 32],
    pub salt: [u8; 32],
    pub origin: Option<[u8; 32]>,
}

pub fn writer(seed: &[u8; 32]) -> String {
    hex::encode(SigningKey::from_bytes(seed).verifying_key().as_bytes())
}

pub(super) fn sign(seed: &[u8; 32], data: &str) -> String {
    hex::encode(
        SigningKey::from_bytes(seed)
            .sign(data.as_bytes())
            .to_bytes(),
    )
}

pub(super) fn raw<const N: usize>(hex: &str) -> R<[u8; N]> {
    if !identifier(hex, N * 2) {
        return Err(INVALID);
    }
    let mut result = [0; N];
    hex::decode_to_slice(hex, &mut result).map_err(|_| INVALID)?;
    Ok(result)
}
pub(super) fn verify(public: &str, data: &str, sig: &str) -> R<()> {
    VerifyingKey::from_bytes(&raw(public)?)
        .map_err(|_| INVALID)?
        .verify_strict(data.as_bytes(), &Signature::from_bytes(&raw(sig)?))
        .map_err(|_| INVALID)
}

pub(super) fn encode<T: Serialize>(data: &T) -> R<Vec<u8>> {
    postcard::to_allocvec(data).map_err(|_| INVALID)
}
pub(super) fn decode<T: DeserializeOwned>(data: &[u8]) -> R<T> {
    postcard::take_from_bytes(data)
        .ok()
        .filter(|(_, tail)| tail.is_empty())
        .map(|(t, _)| t)
        .ok_or(INVALID)
}
fn unbase(s: &str, max: usize) -> R<Vec<u8>> {
    if s.len() > max.div_ceil(3) * 4 {
        return Err(INVALID);
    }
    STANDARD
        .decode(s)
        .ok()
        .filter(|v| v.len() <= max)
        .ok_or(INVALID)
}

pub(super) fn compress(input: &[u8]) -> R<Vec<u8>> {
    if input.len() > MAX_SAVES_BYTES {
        return Err("Edit exceeds capture limit");
    }
    // 0 = raw. 1 = LZ4 with bounded little-endian decoded length.
    if input.len() > 96 {
        let packed = lz4_flex::compress_prepend_size(input);
        if packed.len() < input.len() {
            return Ok([&[1u8][..], &packed].concat());
        }
    }
    Ok([&[0u8][..], input].concat())
}
pub(super) fn expand(packed: &[u8]) -> R<Vec<u8>> {
    expand_limit(packed, MAX_SAVES_BYTES)
}
fn expand_limit(packed: &[u8], limit: usize) -> R<Vec<u8>> {
    match packed {
        [0, bytes @ ..] if bytes.len() <= limit => Ok(bytes.to_vec()),
        [1, p @ ..] if p.len() >= 4 => {
            let size = u32::from_le_bytes(p[..4].try_into().unwrap()) as usize;
            if size > limit || size > p.len().saturating_mul(256) {
                return Err(INVALID);
            }
            lz4_flex::decompress(&p[4..], size)
                .ok()
                .filter(|v| v.len() == size)
                .ok_or(INVALID)
        }
        _ => Err(INVALID),
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Chunks {
    pub len: u64,
    pub digest: [u8; 32],
    pub ids: Vec<String>,
}
#[derive(Default)]
pub(super) struct Cursor {
    position: usize,
    hash: Sha256,
    loaded: Option<Vec<u8>>,
}
pub(super) enum Step {
    Loaded,
    Plaintext(Vec<u8>),
    Complete,
}

impl Chunks {
    pub fn store(vault: &Vault, kind: &str, bytes: &[u8], objects: &mut Objects) -> R<Self> {
        let mut ids = Vec::new();
        for chunk in bytes.chunks(PIECE) {
            let sealed = vault.encrypt(Kind::Data, chunk, kind)?;
            let id = Vault::id(&sealed);
            objects.insert(id.clone(), sealed);
            ids.push(id);
        }
        Ok(Self {
            len: bytes.len() as u64,
            digest: Sha256::digest(bytes).into(),
            ids,
        })
    }
    fn size(&self) -> R<usize> {
        if self.len > MAX_SAVES_BYTES as u64 + 1
            || self.len.div_ceil(PIECE as u64) != self.ids.len() as u64
        {
            return Err(INVALID);
        }
        Ok(self.len as usize)
    }

    pub(super) fn checked_as_paper(&self, paper: Option<&Option<(Self, Vec<u8>)>>) -> bool {
        paper
            .and_then(Option::as_ref)
            .is_some_and(|(ready, _)| ready == self)
    }

    // The same object authentication and complete-file digest for both
    // synchronous consumers and the browser's cooperative paper replay.
    pub(super) fn next(
        &self,
        cursor: &mut Cursor,
        vault: &Vault,
        kind: &str,
        mut fetch: impl FnMut(&str) -> R<Vec<u8>>,
    ) -> R<Step> {
        let total = self.size()?;
        let Some(id) = self.ids.get(cursor.position) else {
            if self.digest != <[u8; 32]>::from(cursor.hash.clone().finalize()) {
                return Err(INVALID);
            }
            return Ok(Step::Complete);
        };
        let Some(bytes) = cursor.loaded.take() else {
            if !identifier(id, 64) {
                return Err(INVALID);
            }
            let bytes = fetch(id)?;
            if bytes.len() > 4 << 20 || Vault::id(&bytes) != *id {
                return Err(INVALID);
            }
            cursor.loaded = Some(bytes);
            return Ok(Step::Loaded);
        };
        let chunk = vault.decrypt(Kind::Data, &bytes, kind)?;
        if chunk.len() != (total - cursor.position * PIECE).min(PIECE) {
            return Err(INVALID);
        }
        cursor.position += 1;
        cursor.hash.update(&chunk);
        Ok(Step::Plaintext(chunk))
    }

    pub(super) fn visit(
        &self,
        vault: &Vault,
        kind: &str,
        mut fetch: impl FnMut(&str) -> R<Vec<u8>>,
        mut emit: impl FnMut(&[u8]) -> R<()>,
    ) -> R<()> {
        let mut cursor = Cursor::default();
        loop {
            match self.next(&mut cursor, vault, kind, &mut fetch)? {
                Step::Loaded => (),
                Step::Plaintext(chunk) => emit(&chunk)?,
                Step::Complete => return Ok(()),
            }
        }
    }

    pub fn verify(
        &self,
        vault: &Vault,
        kind: &str,
        fetch: impl FnMut(&str) -> R<Vec<u8>>,
    ) -> R<()> {
        self.visit(vault, kind, fetch, |_| Ok(()))
    }

    pub fn read(
        &self,
        vault: &Vault,
        kind: &str,
        fetch: impl FnMut(&str) -> R<Vec<u8>>,
    ) -> R<Vec<u8>> {
        let mut all = Vec::with_capacity(self.size()?);
        self.visit(vault, kind, fetch, |chunk| {
            all.extend_from_slice(chunk);
            Ok(())
        })?;
        Ok(all)
    }
}

impl Log {
    /// Deliver large files one authenticated piece at a time. The caller
    /// must only publish its temporary output after the final digest passes.
    pub fn read_into(
        &self,
        version: &str,
        key: &str,
        fetch: impl FnMut(&str) -> R<Vec<u8>>,
        mut emit: impl FnMut(&[u8]) -> R<()>,
    ) -> R<bool> {
        use delta::{Cached, File};
        let selected = self.selected(version)?;
        let view = self.view(key, selected.as_deref())?;
        match &view {
            Cached::Absent => return Ok(false),
            Cached::Page(page) => emit(&page.delivery_bytes())?,
            Cached::Original(bytes, _) => emit(bytes)?,
            Cached::File(file) | Cached::Opaque(file) => match file {
                File::Inline(bytes) => emit(bytes)?,
                File::External(data) => {
                    let vault = if data
                        .ids
                        .first()
                        .is_some_and(|id| self.inherited_assets.contains(id))
                    {
                        self.linked.as_ref().unwrap_or(&self.vault)
                    } else {
                        &self.vault
                    };
                    data.visit(vault, delta::ASSET, fetch, emit)?;
                }
            },
        }
        Ok(true)
    }
}

#[derive(Serialize, Deserialize)]
enum Frame {
    Inline(#[serde(with = "serde_bytes")] Vec<u8>),
    Indirect(Chunks),
    // Both refer to the sole file in the signed object list.
    Motion(#[serde(with = "serde_bytes")] Vec<u8>),
    Drawing,
}

pub(super) fn frame(
    vault: &Vault,
    binding: &str,
    value: &[u8],
    objects: &mut Objects,
) -> R<Vec<u8>> {
    let packed = compress(value)?;
    let frame = pack(vault, packed, objects)?;
    vault.encrypt(Kind::Revision, &encode(&frame)?, binding)
}

fn pack(vault: &Vault, packed: Vec<u8>, objects: &mut Objects) -> R<Frame> {
    Ok(if packed.len() <= PIECE {
        Frame::Inline(packed)
    } else {
        Frame::Indirect(Chunks::store(vault, "weft/frame/3", &packed, objects)?)
    })
}
pub(super) fn unframe(
    vault: &Vault,
    binding: &str,
    sealed: &[u8],
    objects: &Objects,
) -> R<(Vec<u8>, Vec<String>)> {
    unframe_with(
        vault,
        binding,
        sealed,
        &[],
        |id| objects.get(id).cloned().ok_or(MISSING),
        &mut motion::Opening::default(),
    )
}

fn unframe_with(
    vault: &Vault,
    binding: &str,
    sealed: &[u8],
    files: &[String],
    mut fetch: impl FnMut(&str) -> R<Vec<u8>>,
    opening: &mut motion::Opening,
) -> R<(Vec<u8>, Vec<String>)> {
    let bytes = vault.decrypt(Kind::Revision, sealed, binding)?;
    match decode(&bytes)? {
        Frame::Inline(data) => Ok((expand(&data)?, vec![])),
        Frame::Indirect(chunks) => {
            let raw = chunks.read(vault, "weft/frame/3", fetch)?;
            Ok((expand(&raw)?, chunks.ids))
        }
        frame @ (Frame::Motion(_) | Frame::Drawing) => {
            let [id] = files else {
                return Err(INVALID);
            };
            let patch = match frame {
                Frame::Motion(bytes) => Some(bytes),
                _ => None,
            };
            let bytes = opening.unpack(vault, id, fetch(id)?, patch)?;
            Ok((bytes, vec![id.clone()]))
        }
    }
}

pub(super) fn valid_ids(ids: &[String]) -> bool {
    ids.len() <= MAX_OBJECTS
        && ids.iter().all(|id| identifier(id, 64))
        && ids.windows(2).all(|w| w[0] < w[1])
}
impl Save {
    pub(super) fn origin(&self, scope: &str) -> String {
        format!(
            "weft/save/3\n{scope}\n{}\n{}\n{}",
            self.writer, self.seq, self.commitment
        )
    }
    fn header_key(&self, scope: &str) -> String {
        format!("{}\n{}\nheader", self.origin(scope), self.generation)
    }
    fn body_key(&self, scope: &str) -> String {
        format!("{}\n{}\nbody", self.origin(scope), self.generation)
    }
    fn envelope(&self, scope: &str, header: &[u8], body_hash: &str) -> String {
        format!(
            "weft/seal/3\n{scope}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}",
            self.writer,
            self.seq,
            self.commitment,
            self.generation,
            self.sealer,
            Vault::id(header),
            body_hash,
            self.objects.join(",")
        )
    }
    fn valid(&self, scope: &str, head: &[u8], body_hash: &str) -> R<()> {
        #[cfg(all(test, unix, feature = "relay"))]
        super::ROUTES.set(super::ROUTES.get() + 1);
        if !identifier(scope, 32)
            || !identifier(&self.commitment, 64)
            || !identifier(body_hash, 64)
            || !(1..=MAX_SEQ).contains(&self.seq)
            || !valid_ids(&self.objects)
        {
            return Err(INVALID);
        }
        verify(&self.writer, &self.origin(scope), &self.signature)?;
        verify(
            &self.sealer,
            &self.envelope(scope, head, body_hash),
            &self.seal,
        )
    }
    pub(super) fn wrap(
        log: &Log,
        ctx: WriteContext<'_>,
        head: &Header,
        data: &[u8],
        objects: Objects,
        refs: Vec<String>,
    ) -> R<Package> {
        let WriteContext {
            seed,
            seq,
            generation,
            ..
        } = ctx;
        if !(1..=MAX_SEQ).contains(&seq) {
            return Err(INVALID);
        }
        let scope = log.scope();
        let who = writer(seed);
        let mut save = Self {
            writer: who.clone(),
            seq,
            commitment: Vault::id(&encode(head)?),
            signature: String::new(),
            generation,
            sealer: who,
            seal: String::new(),
            header: String::new(),
            body: String::new(),
            objects: refs,
        };
        save.signature = sign(seed, &save.origin(&scope));
        save.package(log, seed, head, data, objects, None)
    }

    pub(super) fn package(
        mut self,
        log: &Log,
        seed: &[u8; 32],
        head: &Header,
        data: &[u8],
        mut objects: Objects,
        prior: Option<DrawingOpening>,
    ) -> R<Package> {
        let vault = &log.vault;
        let scope = log.scope();
        self.sealer = writer(seed);
        let raw = encode(head)?;
        let mut body = decode::<Body>(data)?;
        if self.commitment != Vault::id(&raw) || head.digest != body.digest(data)? {
            return Err(INVALID);
        }
        let h = vault.encrypt(Kind::Revision, &raw, &self.header_key(&scope))?;
        let binding = self.body_key(&scope);
        let compact = if let Some(opening) = prior {
            opening.reseal(log, self.generation, &mut objects)?
        } else if head.kind == "edit" && objects.is_empty() {
            Some(motion::package(
                log,
                self.generation,
                &body,
                data,
                &mut objects,
            )?)
        } else {
            None
        };
        let b = if let Some(packed) = compact {
            vault.encrypt(Kind::Revision, &encode(&packed)?, &binding)?
        } else {
            frame(vault, &binding, data, &mut objects)?
        };
        self.objects.extend(objects.keys().cloned());
        self.objects.sort_unstable();
        self.objects.dedup();
        if !valid_ids(&self.objects) || h.len() > MAX_HEADER || b.len() > 4 << 20 {
            return Err(INVALID);
        }
        self.seal = sign(seed, &self.envelope(&scope, &h, &Vault::id(&b)));
        self.header = STANDARD.encode(h);
        self.body = STANDARD.encode(b);
        Ok(Package {
            save: self,
            objects,
            clock: head.clock,
        })
    }
    pub(super) fn open_header(&self, vault: &Vault, body_hash: &str) -> R<Header> {
        let head = unbase(&self.header, MAX_HEADER)?;
        let scope = hex::encode(vault.scope);
        self.valid(&scope, &head, body_hash)?;
        self.decrypt_header(vault, &scope, &head)
    }

    fn decrypt_header(&self, vault: &Vault, scope: &str, head: &[u8]) -> R<Header> {
        let raw = vault.decrypt(Kind::Revision, head, &self.header_key(scope))?;
        if self.commitment != Vault::id(&raw) {
            return Err(INVALID);
        }
        let h: Header = decode(&raw)?;
        if h.version != 3 || h.device_ms > h.clock.0 || h.clock.0 > MAX_SEQ || h.kind.len() > 40 {
            return Err(INVALID);
        }
        Ok(h)
    }
    pub(super) fn open(&self, vault: &Vault, objects: &Objects) -> R<(Header, Body, Vec<String>)> {
        self.open_with(
            vault,
            |id| objects.get(id).cloned().ok_or(MISSING),
            &mut motion::Opening::default(),
        )
    }

    pub(super) fn open_with(
        &self,
        vault: &Vault,
        fetch: impl FnMut(&str) -> R<Vec<u8>>,
        opening: &mut motion::Opening,
    ) -> R<(Header, Body, Vec<String>)> {
        Incoming::from(self).open_with(vault, fetch, opening)
    }
}

// A relay verifies routing before following object references. Keep the
// proof attached to that exact immutable borrow through journal acceptance.
// Never store it in the mutable public Save or retain another page of bytes.
pub(crate) struct Incoming<'a> {
    save: &'a Save,
    verified_for: Option<&'a str>,
}

impl<'a> From<&'a Save> for Incoming<'a> {
    fn from(save: &'a Save) -> Self {
        Self {
            save,
            verified_for: None,
        }
    }
}

impl<'a> Incoming<'a> {
    pub(crate) fn save(&self) -> &'a Save {
        self.save
    }

    pub(super) fn open_with(
        self,
        vault: &Vault,
        fetch: impl FnMut(&str) -> R<Vec<u8>>,
        opening: &mut motion::Opening,
    ) -> R<(Header, Body, Vec<String>)> {
        let save = self.save;
        let sealed = unbase(&save.body, 4 << 20)?;
        let scope = hex::encode(vault.scope);
        let h = match self.verified_for {
            None => save.open_header(vault, &Vault::id(&sealed))?,
            Some(bound) if bound == scope => {
                save.decrypt_header(vault, &scope, &unbase(&save.header, MAX_HEADER)?)?
            }
            Some(_) => return Err(INVALID),
        };
        let (bytes, refs) = unframe_with(
            vault,
            &save.body_key(&scope),
            &sealed,
            if h.kind == "edit" { &save.objects } else { &[] },
            fetch,
            opening,
        )?;
        // Authenticate the decoded body once. digest restores every
        // external object reference before the caller validates it.
        let mut body: Body = decode(&bytes)?;
        if h.digest != body.digest(&bytes)? {
            return Err(INVALID);
        }
        Ok((h, body, refs))
    }
}

impl Save {
    pub(crate) fn legacy_origin(&self, vault: &Vault, objects: &Objects) -> R<[u8; 32]> {
        self.open(vault, objects)?.0.origin.ok_or(INVALID)
    }
    #[cfg(all(unix, feature = "relay"))]
    pub(crate) fn routed<'a>(&'a self, scope: &'a str) -> R<Incoming<'a>> {
        self.verify_route(scope)?;
        Ok(Incoming {
            save: self,
            verified_for: Some(scope),
        })
    }

    pub fn verify_route(&self, scope: &str) -> R<()> {
        let h = unbase(&self.header, MAX_HEADER)?;
        let body = unbase(&self.body, 4 << 20)?;
        if h.len() < 41 || body.len() < 41 {
            return Err(INVALID);
        }
        self.valid(scope, &h, &Vault::id(&body))
    }
}

pub(super) fn frame_refs(vault: &Vault, binding: &str, sealed: &[u8]) -> R<Vec<String>> {
    let bytes = vault.decrypt(Kind::Revision, sealed, binding)?;
    match decode(&bytes)? {
        Frame::Inline(_) => Ok(vec![]),
        Frame::Indirect(chunks)
            if chunks.len <= MAX_SAVES_BYTES as u64 + 1
                && chunks.len.div_ceil(PIECE as u64) == chunks.ids.len() as u64
                && chunks.ids.iter().all(|id| identifier(id, 64)) =>
        {
            Ok(chunks.ids)
        }
        _ => Err(INVALID),
    }
}
