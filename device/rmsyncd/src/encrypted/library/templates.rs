//! A bounded library attachment, independent of both listings and notebook edits.
//! Only the original publishing tablet updates a given stem. Peers may add
//! custom stems, but different firmware bundles must not replace each other.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{io::Read, time::Instant};
use weft_revisions::{
    catalogue::{template_name, valid_image},
    directory::TEMPLATE_LIMIT,
};

type Bundle = BTreeMap<String, (String, String, String)>;

fn collect(path: &Path, publisher: &str, prior: Option<&[u8]>) -> Option<Vec<u8>> {
    let dir = crate::native_capture::directory(path).ok()?;
    let mut files: Bundle = match prior {
        Some(b) => serde_json::from_slice(b).ok()?,
        None => BTreeMap::new(),
    };
    let mut used = prior.map_or(2, <[u8]>::len);
    let mut names = BTreeSet::new();
    for entry in fs::read_dir(path).ok()?.take(1024).flatten() {
        let file = entry.file_name();
        if let Some((name, "template" | "svg" | "png")) =
            file.to_str().and_then(|f| f.rsplit_once('.'))
        {
            if template_name(name) && name != "Blank" {
                names.insert(name.to_string());
            }
        }
    }
    for name in names {
        let previous = files.get(&name);
        if previous.is_some_and(|(owner, _, _)| owner != publisher) {
            continue;
        }
        let file = ["template", "svg", "png"].into_iter().find_map(|kind| {
            let file = regular_file(&dir, format!("{name}.{kind}").as_ref(), 512 * 1024).ok()?;
            let mut bytes = Vec::new();
            file.take(512 * 1024 + 1).read_to_end(&mut bytes).ok()?;
            if bytes.len() > 512 * 1024 {
                return None;
            }
            let valid = match kind {
                "template" => {
                    serde_json::from_slice::<serde_json::Value>(&bytes).ok()?["items"].is_array()
                }
                "svg" => std::str::from_utf8(&bytes).ok()?.contains("<svg"),
                _ => valid_image("page.png", &bytes),
            };
            valid.then(|| {
                (
                    publisher.to_owned(),
                    kind.to_owned(),
                    STANDARD.encode(bytes),
                )
            })
        });
        let Some(file) = file else { continue };
        let size = |v| serde_json::to_vec(v).ok().map(|b| b.len());
        let next = if let Some(previous) = previous {
            used - size(previous)?
        } else {
            used + serde_json::to_vec(&name).ok()?.len() + 2
        } + size(&file)?;
        if next <= TEMPLATE_LIMIT {
            used = next;
            files.insert(name, file);
        }
    }
    let next = serde_json::to_vec(&files).ok()?;
    (!files.is_empty() && Some(next.as_slice()) != prior).then_some(next)
}

impl Directory {
    pub(super) async fn share_templates(&mut self, head: &str) -> io::Result<bool> {
        if self.templates_due > Instant::now() {
            return Ok(false);
        }
        self.templates_due = Instant::now() + Duration::from_secs(60);
        let path = crate::arg("--templates-dir")
            .unwrap_or_else(|| "/usr/share/remarkable/templates".into());
        let prior = self.journal.lock().unwrap().read(head, "templates")?;
        let next = tokio::task::block_in_place(|| {
            collect(Path::new(&path), &self.relay.writer, prior.as_deref())
        });
        let changed = next.is_some();
        if let Some(bytes) = next {
            let sealed = self.relay.prepare_templates(&self.journal, head, bytes)?;
            self.relay
                .publish_directory(&self.journal, head.into(), sealed)
                .await?;
        }
        self.templates_due = Instant::now() + Duration::from_secs(3600);
        Ok(changed)
    }
}

#[test]
fn templates_use_one_source_per_stem_and_bound_the_collection() -> io::Result<()> {
    let scratch = tempfile::tempdir()?;
    let root = scratch.path().canonicalize()?;
    let grid = root.join("Grid.template");
    fs::write(&grid, br#"{"items":[]}"#)?;
    fs::write(root.join("Grid.svg"), "<svg/>")?;
    fs::write(root.join("Blank.svg"), "<svg/>")?;
    std::os::unix::fs::symlink(&grid, root.join("Linked.template"))?;
    let first = collect(&root, "one", None).unwrap();
    let files: Bundle = serde_json::from_slice(&first)?;
    assert_eq!(files.len(), 1);
    assert_eq!(files["Grid"].1, "template");
    fs::write(grid, br#"{"name":"New","items":[]}"#)?;
    assert!(collect(&root, "two", Some(&first)).is_none());
    let revised = collect(&root, "one", Some(&first)).unwrap();
    assert!(collect(&root, "one", Some(&revised)).is_none());
    for i in 0..9 {
        fs::write(
            root.join(format!("{i}.svg")),
            format!("<svg>{}</svg>", " ".repeat(500_000)),
        )?;
    }
    let full = collect(&root, "two", Some(&revised)).unwrap();
    assert!(full.len() <= TEMPLATE_LIMIT);
    let files: Bundle = serde_json::from_slice(&full)?;
    assert!(files.len() > 1 && files.len() < 10);
    assert_eq!(files["Grid"].0, "one");
    Ok(())
}
