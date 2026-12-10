//! Archive native page and image bytes observed together. These captures do
//! not establish which version the editor, stock sync, or relay accepted.

use super::{
    check_payload, create_draft, discard_draft, free_bytes, invalid, manifest_bytes,
    optional_directory, regular_file, rename_new, serialize_stage_manifest, sync_inbox,
    verify_existing, verify_frozen, write_manifest, Branch, Capture, CaptureDirectory, FrozenPage,
    MANIFEST_NAME, STOCK_FREE_RESERVE,
};
use crate::{
    recovery::{Budget, STORAGE_LIMIT},
    store::{sha256_hex, FileStamp},
};
use std::{collections::HashMap, ffi::OsStr, fs, io, path::Path};

type Stamps = Vec<(FileStamp, u64)>;

struct Retained {
    id: String,
    stamps: Stamps,
}

pub(crate) struct StockAssetArchive {
    root: CaptureDirectory,
    library: CaptureDirectory,
    budget: Budget,
    seen: HashMap<(String, String), Retained>,
}

impl StockAssetArchive {
    pub(crate) fn open(path: &Path, library: &Path) -> io::Result<Self> {
        let root = CaptureDirectory::open(path)?;
        super::check_roots(&[&root], library)?;
        super::require_private(&root.file, "stock asset archive must be private")?;
        recover_drafts(&root)?;
        let budget = Budget::open(&root.path)?;
        Ok(Self {
            root,
            library: CaptureDirectory::open(library)?,
            budget,
            seen: HashMap::new(),
        })
    }

    pub(crate) fn check_library(&self, root: &std::fs::File) -> io::Result<()> {
        super::check_directory_identity(root, &self.library.file)
    }

    pub(crate) fn retain(
        &mut self,
        doc: &str,
        page: &str,
        check_catalogue: impl Fn() -> io::Result<()>,
    ) -> io::Result<bool> {
        if !super::uuid(doc) || !super::uuid(page) {
            return Err(invalid("invalid stock asset capture identity"));
        }
        self.root.check_path()?;
        self.library.check_path()?;
        let view = FrozenPage::open(&self.library, doc, page, false)?;
        if view.asset_directory.is_none() {
            return Ok(false);
        }
        let page_dir = &view
            .document
            .as_ref()
            .ok_or_else(|| invalid("missing native document"))?
            .file;
        match regular_file(page_dir, OsStr::new(&view.page_name), super::MAX_PAGE_BYTES) {
            Ok(_) => (),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(true),
            Err(error) => return Err(error),
        }
        let mut capture = Capture {
            version: 3,
            capture_id: "00000000-0000-8000-a000-000000000000".into(),
            doc: doc.to_owned(),
            page: page.to_owned(),
            local: view.inventory("local")?,
            incoming: Branch {
                page: None,
                assets: Vec::new(),
            },
        };
        capture.payloads(OsStr::new(MANIFEST_NAME))?;
        let stamps = read_stamps(&view, &capture.local)?;
        let key = (doc.to_owned(), page.to_owned());
        if let Some(prior) = self.seen.get(&key) {
            if prior.stamps == stamps
                && optional_directory(&self.root.file, OsStr::new(&prior.id))?.is_some()
            {
                return Ok(true);
            }
        }
        let check_generation = |branch: &Branch| -> io::Result<()> {
            self.library.check_path()?;
            view.verify_inventory(page, branch)?;
            if read_stamps(&view, branch)? != stamps {
                return Err(invalid("stock page or assets changed during capture"));
            }
            check_catalogue()
        };

        let size = stamps.iter().fold(
            serialize_stage_manifest(&capture)?.len() as u64,
            |total, (_, size)| total.saturating_add(*size),
        );
        if size > STORAGE_LIMIT {
            return Err(invalid("stock asset capture exceeds the archive limit"));
        }
        view.hash(&mut capture.local)?;
        check_generation(&capture.local)?;
        // Include asset names and digests even if the native page did not
        // change. An existing image can be replaced at the same path.
        let digest = sha256_hex(&serde_json::to_vec(&(doc, page, &capture.local))?);
        capture.capture_id = format!(
            "{}-{}-8{}-a{}-{}",
            &digest[..8],
            &digest[8..12],
            &digest[13..16],
            &digest[17..20],
            &digest[20..32]
        );
        let manifest = serialize_stage_manifest(&capture)?;
        let payloads = capture.payloads(OsStr::new(MANIFEST_NAME))?;
        let name = format!("capture-{}", capture.capture_id);
        let filename = OsStr::new(&name);
        let mut retained = verify_existing(&self.root.file, filename, &manifest, &payloads)?;
        let reserve = STOCK_FREE_RESERVE.saturating_add(size);
        if !retained && (!self.budget.fits(size) || free_bytes(&self.root.file)? < reserve) {
            recover_drafts(&self.root)?;
            self.budget.recount(&self.root.path)?;
            retained = verify_existing(&self.root.file, filename, &manifest, &payloads)?;
        }
        if !retained {
            if free_bytes(&self.root.file)? < reserve {
                return Err(io::Error::other(
                    "not enough free space for stock asset recovery",
                ));
            }
            let result = self.budget.write(&self.root.path.join(filename), size, || {
                let (draft_name, draft) = create_draft(&self.root.file)?;
                let draft_name = OsStr::new(&draft_name);
                write_manifest(&draft, MANIFEST_NAME, &manifest)?;
                view.copy(&draft, &capture.local)?;
                check_generation(&capture.local)?;
                draft.sync_all()?;
                self.root.check_path()?;
                rename_new(&self.root.file, draft_name, filename)?;
                sync_inbox(&self.root.file)
            });
            if result.is_err() {
                self.budget.recount(&self.root.path)?;
            }
            result?;
        }
        check_generation(&capture.local)?;
        self.seen.insert(key, Retained { id: name, stamps });
        Ok(true)
    }
}

// Promote complete work after a crash. Partial payloads may be the last
// remaining copy. Only discard them after finding a verified committed copy.
fn recover_drafts(root: &CaptureDirectory) -> io::Result<()> {
    root.check_path()?;
    for entry in fs::read_dir(&root.path)?.collect::<io::Result<Vec<_>>>()? {
        let name = entry.file_name();
        if !name
            .to_str()
            .and_then(|name| name.strip_prefix(".preparing-"))
            .and_then(|name| name.split_once('-'))
            .is_some_and(|(pid, attempt)| {
                pid.parse::<u32>().is_ok() && attempt.parse::<u64>().is_ok()
            })
        {
            continue;
        }
        let Some(draft) = optional_directory(&root.file, &name)? else {
            continue;
        };
        super::check_inbox_entry(&root.file, &name, &draft)?;
        let contents = fs::read_dir(entry.path())?.collect::<io::Result<Vec<_>>>()?;
        if contents
            .iter()
            .all(|file| file.file_name() == MANIFEST_NAME)
        {
            discard_draft(&root.file, &name, &draft, std::iter::empty(), MANIFEST_NAME);
            continue;
        }
        let Ok(manifest) = manifest_bytes(&draft, OsStr::new(MANIFEST_NAME), true) else {
            continue;
        };
        let Ok(capture) = serde_json::from_slice::<Capture>(&manifest) else {
            continue;
        };
        if capture.version != 3 {
            continue;
        }
        let Ok(payloads) = capture.payloads(OsStr::new(MANIFEST_NAME)) else {
            continue;
        };
        let target = format!("capture-{}", capture.capture_id);
        let target = OsStr::new(&target);
        if verify_existing(&root.file, target, &manifest, &payloads)? {
            let duplicate = contents
                .iter()
                .filter(|file| file.file_name() != MANIFEST_NAME)
                .all(|file| {
                    let name = file.file_name();
                    payloads
                        .iter()
                        .find(|payload| name == payload.file)
                        .is_some_and(|payload| check_payload(&draft, payload, None, true).is_ok())
                });
            if duplicate {
                discard_draft(
                    &root.file,
                    &name,
                    &draft,
                    payloads.iter().map(|payload| payload.file),
                    MANIFEST_NAME,
                );
            }
        } else if verify_frozen(&draft, MANIFEST_NAME, &manifest, &payloads).is_ok() {
            super::check_inbox_entry(&root.file, &name, &draft)?;
            rename_new(&root.file, &name, target)?;
            sync_inbox(&root.file)?;
        }
    }
    Ok(())
}

fn read_stamps(view: &FrozenPage<'_>, branch: &Branch) -> io::Result<Stamps> {
    view.resolve_payloads(branch)
        .map(|(dir, name, payload)| {
            let metadata = regular_file(dir, OsStr::new(name), payload.limit)?.metadata()?;
            let stamp = FileStamp::from_metadata(&metadata)
                .ok_or_else(|| invalid("stock asset check requires a file identity"))?;
            Ok((stamp, metadata.len()))
        })
        .collect()
}
