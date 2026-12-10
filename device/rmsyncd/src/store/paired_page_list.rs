use super::*;
use crate::native_capture::rename_new_between;
use crate::recovery::{is_digest, AssetDigest};
use crate::stock_intake::uuid;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PageListOffer {
    pub doc: String,
    pub previous: Vec<String>,
    pub previous_sha256: String,
    pub order: Vec<String>,
    pub pages: Vec<AddedPage>,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct AddedPage {
    pub id: String,
    pub template: Option<String>,
    pub sha256: String,
    pub assets: Vec<AssetDigest>,
}

impl PageListOffer {
    pub(crate) fn valid(&self) -> bool {
        let previous: HashSet<_> = self.previous.iter().collect();
        let next: HashSet<_> = self.order.iter().collect();
        uuid(&self.doc)
            && is_digest(&self.previous_sha256)
            && !self.previous.is_empty()
            && self.order.len() <= 8192
            && self.order != self.previous
            && self.previous.len() == previous.len()
            && self.order.len() == next.len()
            && previous.is_subset(&next)
            && next.iter().all(|id| uuid(id))
            && self
                .order
                .iter()
                .filter(|id| !previous.contains(id))
                .eq(self.pages.iter().map(|page| &page.id))
            && self.pages.iter().all(|page| {
                let mut files = HashSet::new();
                is_digest(&page.sha256)
                    && page
                        .template
                        .as_ref()
                        .is_none_or(|name| !name.is_empty() && name.len() <= 256)
                    && page.assets.iter().all(|asset| {
                        valid_asset_filename(&asset.name)
                            && is_digest(&asset.sha256)
                            && files.insert(asset.name.to_ascii_lowercase())
                    })
            })
    }

    fn payloads(&self) -> impl Iterator<Item = (&str, PathBuf, &str)> {
        self.pages.iter().flat_map(|page| {
            page.assets
                .iter()
                .map(move |asset| {
                    (
                        page.id.as_str(),
                        Path::new(&page.id).join(&asset.name),
                        asset.sha256.as_str(),
                    )
                })
                .chain(std::iter::once((
                    page.id.as_str(),
                    PathBuf::from(format!("{}.rm", page.id)),
                    page.sha256.as_str(),
                )))
        })
    }

    pub(crate) fn record_staged_payloads(
        &self,
        directory: &Path,
    ) -> io::Result<BTreeMap<PathBuf, FileStamp>> {
        self.payloads()
            .map(|(_, name, _)| {
                let path = directory.join(&name);
                let stamp = ExistingPage::open(&path)?.stamp.ok_or_else(held)?;
                Ok((name, stamp))
            })
            .collect()
    }
}

pub(super) fn live_order(content: &Value) -> Option<Vec<&str>> {
    if content["fileType"] != "notebook" || content["formatVersion"].as_u64() != Some(2) {
        return None;
    }
    let mut previous = "";
    let mut seen = HashSet::new();
    let mut order = Vec::new();
    for page in content.pointer("/cPages/pages")?.as_array()? {
        let id = page["id"]
            .as_str()
            .filter(|id| uuid(id) && seen.insert(*id))?;
        match deleted(page)? {
            true => continue,
            false => {}
        }
        let key = position(page)?;
        if key <= previous {
            return None;
        }
        previous = key;
        order.push(id);
    }
    (!order.is_empty()).then_some(order)
}

fn deleted(page: &Value) -> Option<bool> {
    match page.get("deleted") {
        None => Some(false),
        Some(register) => match register["value"].as_u64()? {
            0 => Some(false),
            1 => Some(true),
            _ => None,
        },
    }
}

fn position(page: &Value) -> Option<&str> {
    page.pointer("/idx/value")?
        .as_str()
        .filter(|key| (2..=64).contains(&key.len()) && key.bytes().all(|c| c.is_ascii_lowercase()))
}

fn clock(register: &Value) -> Option<(u64, u64)> {
    let (author, counter) = register["timestamp"].as_str()?.split_once(':')?;
    Some((author.parse().ok()?, counter.parse().ok()?))
}

fn next_position(key: &mut String) -> Option<()> {
    let mut bytes = key.as_bytes().to_vec();
    if let Some(index) = bytes.iter().rposition(|c| *c != b'z') {
        bytes[index] += 1;
        bytes[index + 1..].fill(b'a');
    } else if bytes.len() < 64 {
        bytes.push(b'm');
    } else {
        return None;
    }
    *key = String::from_utf8(bytes).ok()?;
    Some(())
}

fn revised(mut content: Value, offer: &PageListOffer, actor: &str) -> Option<Value> {
    let before = live_order(&content)?;
    if !before
        .iter()
        .copied()
        .eq(offer.previous.iter().map(String::as_str))
        || !uuid(actor)
    {
        return None;
    }
    let cover = content["coverPageNumber"]
        .as_u64()
        .and_then(|index| before.get(index as usize))
        .copied();
    let cover = cover.and_then(|id| offer.order.iter().position(|page| page == id));
    let cp = content.get_mut("cPages")?;
    let mut entries = std::mem::take(cp.get_mut("pages")?).as_array()?.clone();
    let mut previous = std::collections::HashMap::new();
    let mut tombstones = std::collections::VecDeque::new();
    let mut keys = Vec::new();
    let mut seen_clock_slots = HashSet::new();
    let mut last = "ba".to_string();
    for (index, entry) in entries.drain(..).enumerate() {
        let id = entry["id"].as_str()?.to_owned();
        if let Some(key) = position(&entry) {
            if key > last.as_str() {
                last = key.to_owned();
            }
        }
        if deleted(&entry)? {
            if offer.order.iter().any(|page| page == &id) {
                return None;
            }
            tombstones.push_back((index, entry));
        } else {
            let (slot, _) = clock(&entry["idx"])?;
            if slot == 0 {
                return None;
            }
            seen_clock_slots.insert(slot);
            keys.push(position(&entry)?.to_owned());
            previous.insert(id, entry);
        }
    }
    let registry = cp.get_mut("uuids")?.as_array_mut()?;
    let mut slots = HashSet::new();
    let mut authors = HashSet::new();
    let mut author = None;
    for entry in registry.iter() {
        let id = entry["first"]
            .as_str()
            .filter(|id| uuid(id) && authors.insert(*id))?;
        let slot = entry["second"]
            .as_u64()
            .filter(|slot| (1..=u64::from(u16::MAX)).contains(slot) && slots.insert(*slot))?;
        if id == actor {
            author = Some(slot);
        }
    }
    if !seen_clock_slots.is_subset(&slots) {
        return None;
    }
    let author = match author {
        Some(slot) => slot,
        None => {
            let slot = slots.iter().copied().max().unwrap_or_default() + 1;
            if slot > u64::from(u16::MAX) {
                return None;
            }
            registry.push(json!({"first":actor,"second":slot}));
            slot
        }
    };
    let mut added = offer.pages.iter();
    for _ in &offer.pages {
        next_position(&mut last)?;
        keys.push(last.clone());
    }
    let mut output = Vec::with_capacity(offer.order.len() + tombstones.len());
    for (id, key) in offer.order.iter().zip(keys) {
        while tombstones
            .front()
            .is_some_and(|(index, _)| *index == output.len())
        {
            output.push(tombstones.pop_front()?.1);
        }
        let mut page = if let Some(existing) = previous.remove(id) {
            existing
        } else {
            let addition = added.next().filter(|page| page.id == *id)?;
            json!({"id":id,"template":{"value":addition.template.as_deref().unwrap_or("Blank"),"timestamp":format!("{author}:1")}})
        };
        if position(&page) != Some(key.as_str()) {
            // Keep any fields in an existing register that this writer does not use.
            let counter = clock(&page["idx"])
                .map_or(1, |(_, value)| value)
                .checked_add(1)?;
            if counter >= 1 << 48 {
                return None;
            }
            page["idx"]["value"] = key.into();
            page["idx"]["timestamp"] = format!("{author}:{counter}").into();
        }
        output.push(page);
    }
    output.extend(tombstones.into_iter().map(|(_, entry)| entry));
    cp["pages"] = output.into();
    content["pageCount"] = offer.order.len().into();
    if let Some(cover) = cover {
        content["coverPageNumber"] = cover.into();
    }
    Some(content)
}

impl Store {
    pub(crate) fn paired_page_list_matches(&self, doc: &str, target: &[String]) -> bool {
        self.paired_page_list_matches_at(doc, target, None)
    }

    pub(crate) fn paired_page_list_matches_at(
        &self,
        doc: &str,
        target: &[String],
        expected: Option<&str>,
    ) -> bool {
        uuid(doc)
            && read_inventory_bytes(&self.xochitl_dir.join(format!("{doc}.content")), 32 << 20)
                .is_ok_and(|raw| {
                    expected.is_none_or(|sha| sha256_hex(&raw) == sha)
                        && parse_inventory_object(&raw).ok().is_some_and(|content| {
                            live_order(&content).is_some_and(|order| {
                                order.into_iter().eq(target.iter().map(String::as_str))
                            })
                        })
                })
    }

    pub(crate) fn apply_paired_page_list(
        &self,
        offer: &PageListOffer,
        actor: &str,
        staged: &Path,
        excluded: &HashSet<String>,
        authorize: impl Fn() -> bool,
        journal: impl FnOnce(String) -> io::Result<()>,
    ) -> io::Result<()> {
        if !offer.valid() {
            return Err(held());
        }
        let doc = &offer.doc;
        let locks = qt_lock::NotebookLocks::acquire(doc)?;
        let allowed = || authorize() && self.paired_document_is_live(doc, excluded);
        let path = self.xochitl_dir.join(format!("{doc}.content"));
        let existing = ExistingPage::open(&path)?;
        let original = existing.read()?;
        if !allowed() || sha256_hex(&original) != offer.previous_sha256 {
            return Err(held());
        }
        let next = revised(parse_inventory_object(&original)?, offer, actor).ok_or_else(held)?;
        if !offer.pages.is_empty() {
            install_additions(staged, &self.xochitl_dir.join(doc), &offer.pages, &allowed)?;
            sync_directory(&self.xochitl_dir)?;
        }
        let bytes = serde_json::to_vec(&next)?;
        atomic_write_checked(&path, &bytes, true, |temp| {
            temp.set_permissions(existing.file.metadata()?.permissions())?;
            temp.sync_all()?;
            journal(sha256_hex(&bytes))?;
            locks.verify()?;
            if !allowed() || existing.read()? != original {
                return Err(held());
            }
            for (_, file, digest) in offer.payloads() {
                let path = self.xochitl_dir.join(doc).join(file);
                if sha256_hex(&ExistingPage::open(&path)?.read()?) != digest {
                    return Err(held());
                }
            }
            locks.verify()?;
            if !allowed() || existing.read()? != original {
                return Err(held());
            }
            Ok(())
        })
    }

    pub(crate) fn withdraw_unlisted_payloads(
        &self,
        offer: &PageListOffer,
        staged: &Path,
        source_stamps: &BTreeMap<PathBuf, FileStamp>,
        authorize: impl Fn() -> bool,
    ) -> io::Result<()> {
        if offer.pages.is_empty() {
            return Ok(());
        }
        let doc = &offer.doc;
        let locks = qt_lock::NotebookLocks::acquire(doc)?;
        let catalogue = self.xochitl_dir.join(format!("{doc}.content"));
        let current = ExistingPage::open(&catalogue)?;
        let raw = current.read()?;
        let content = parse_inventory_object(&raw)?;
        live_order(&content).ok_or_else(held)?;
        let attached: HashSet<_> = content
            .pointer("/cPages/pages")
            .and_then(Value::as_array)
            .ok_or_else(held)?
            .iter()
            .filter_map(|page| page["id"].as_str())
            .collect();
        for (page, name, digest) in offer.payloads() {
            if attached.contains(page) {
                continue;
            }
            let Some(expected) = source_stamps.get(&name) else {
                continue;
            };
            let live = self.xochitl_dir.join(doc).join(&name);
            let metadata = match fs::symlink_metadata(&live) {
                Ok(metadata) if metadata.is_file() => metadata,
                Ok(_) => continue,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error),
            };
            let Some(stamp) =
                FileStamp::from_metadata(&metadata).filter(|stamp| stamp.installed_from(expected))
            else {
                continue;
            };
            let installed = ExistingPage::open(&live)?;
            if installed.stamp.as_ref() != Some(&stamp) || sha256_hex(&installed.read()?) != digest
            {
                continue;
            }
            let source = directory(live.parent().ok_or_else(held)?, false)?;
            let private = staged.join(&name);
            let destination = directory(private.parent().ok_or_else(held)?, false)?;
            locks.verify()?;
            verify_installed_page_path(&live, &Some(stamp))?;
            if !authorize() || current.read()? != raw {
                return Err(held());
            }
            let filename = name.file_name().ok_or_else(held)?;
            rename_new_between(&source, filename, &destination, filename)?;
            source.sync_all()?;
            destination.sync_all()?;
        }
        Ok(())
    }

    pub(crate) fn touch_paired_page_list_metadata(
        &self,
        doc: &str,
        order: &[String],
        excluded: &HashSet<String>,
        authorize: impl Fn() -> bool,
    ) -> io::Result<()> {
        let locks = qt_lock::NotebookLocks::acquire(doc)?;
        let current = || {
            authorize()
                && self.paired_document_is_live(doc, excluded)
                && self.paired_page_list_matches(doc, order)
        };
        if !current() {
            return Err(held());
        }
        let path = self.xochitl_dir.join(format!("{doc}.metadata"));
        let named = ExistingPage::open(&path)?;
        let raw = named.read()?;
        let mut metadata = parse_inventory_object(&raw)?;
        if let Some(page) =
            read_inventory_file(&self.xochitl_dir.join(format!("{doc}.content")), 32 << 20)?
                .pointer("/cPages/lastOpened/value")
                .and_then(Value::as_str)
        {
            if let Some(index) = order.iter().position(|id| id == page) {
                metadata["lastOpenedPage"] = index.into();
            }
        }
        bump_metadata_version(&mut metadata)?;
        atomic_write_checked(&path, &serde_json::to_vec(&metadata)?, true, |temp| {
            temp.set_permissions(named.file.metadata()?.permissions())?;
            temp.sync_all()?;
            locks.verify()?;
            if !current() || named.read()? != raw {
                return Err(held());
            }
            Ok(())
        })
    }
}

fn install_additions(
    staged: &Path,
    destination: &Path,
    pages: &[AddedPage],
    allowed: &impl Fn() -> bool,
) -> io::Result<()> {
    let book = directory(destination, true)?;
    let source = directory(staged, false)?;
    for page in pages {
        if !allowed() {
            return Err(held());
        }
        if !page.assets.is_empty() {
            let input = staged.join(&page.id);
            let output = destination.join(&page.id);
            let input_dir = directory(&input, false)?;
            let output_dir = directory(&output, true)?;
            for asset in &page.assets {
                install_payload(
                    &input,
                    &input_dir,
                    &output,
                    &output_dir,
                    &asset.name,
                    &asset.sha256,
                )?;
            }
            output_dir.sync_all()?;
            input_dir.sync_all()?;
        }
        let filename = format!("{}.rm", page.id);
        install_payload(staged, &source, destination, &book, &filename, &page.sha256)?;
    }
    book.sync_all()?;
    source.sync_all()
}

fn install_payload(
    from: &Path,
    input: &File,
    to: &Path,
    output: &File,
    name: &str,
    digest: &str,
) -> io::Result<()> {
    let target = to.join(name);
    match ExistingPage::open(&target) {
        Ok(existing) if sha256_hex(&existing.read()?) == digest => return existing.file.sync_all(),
        Ok(_) => return Err(held()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
        Err(error) => return Err(error),
    }
    let source = from.join(name);
    if sha256_hex(&ExistingPage::open(&source)?.read()?) != digest {
        return Err(held());
    }
    rename_new_between(input, OsStr::new(name), output, OsStr::new(name))
}

fn directory(path: &Path, create: bool) -> io::Result<File> {
    if create {
        match fs::create_dir(path) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
            result => result?,
        }
    }
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(path)
}

fn held() -> io::Error {
    io::Error::new(
        io::ErrorKind::WouldBlock,
        "paired notebook page list changed",
    )
}
