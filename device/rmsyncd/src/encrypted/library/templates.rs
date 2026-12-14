//! Publish one bounded attachment independently of notebook edits.
use super::*;
use std::time::Instant;
use weft_revisions::directory::templates::{Templates, FILE_LIMIT};

fn collect(path: &Path, publisher: &str, prior: Option<&[u8]>) -> Option<Vec<u8>> {
    let dir = crate::native_capture::directory(path).ok()?;
    let mut templates = Templates::open(publisher, prior.unwrap_or_default()).ok()?;
    let mut names = BTreeSet::new();
    for entry in fs::read_dir(path).ok()?.take(1024).flatten() {
        let file = entry.file_name();
        if let Some((name, "template" | "svg" | "png")) =
            file.to_str().and_then(|f| f.rsplit_once('.'))
        {
            if templates.accepts(name) {
                names.insert(name.to_owned());
            }
        }
    }
    for name in names {
        for kind in ["template", "svg", "png"] {
            let path = format!("{name}.{kind}");
            let data = regular_file(&dir, path.as_ref(), FILE_LIMIT as u64)
                .and_then(|f| crate::store::read_stable(&f, FILE_LIMIT as u64, None));
            if data.is_ok_and(|bytes| templates.add(&name, kind, &bytes)) {
                break;
            }
        }
    }
    let next = templates.finish()?;
    (Some(next.as_slice()) != prior).then_some(next)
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
    use weft_revisions::directory::{templates::Bundle, TEMPLATE_LIMIT};
    let scratch = tempfile::tempdir()?;
    let root = scratch.path().canonicalize()?;
    let grid = root.join("Grid.template");
    fs::write(&grid, br#"{"items":[]}"#)?;
    fs::write(root.join("Grid.svg"), "<svg/>")?;
    fs::write(root.join("Blank.svg"), "<svg/>")?;
    std::os::unix::fs::symlink(&grid, root.join("Linked.template"))?;
    let imported = collect(&root, "", None).unwrap();
    let first = collect(&root, "one", Some(&imported)).unwrap();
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
