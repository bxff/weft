//! The expected sheet order is kept separately from the native position
//! registers. A misplaced note must not silently shift a printed background.
use super::*;
use serde_json::json;

pub(super) const SECOND: &str = "50000000-1111-4222-a333-444444444444";
const THIRD: &str = "60000000-1111-4222-a333-444444444444";
const NOTE: &str = "40000000-1111-4222-a333-444444444444";
const NEXT: &str = "70000000-1111-4222-a333-444444444444";

#[derive(Clone)]
struct Sheet {
    id: &'static str,
    pos: &'static str,
    paper: i32,
    template: &'static str,
    ink: Vec<u8>,
}

#[derive(Clone)]
pub(super) struct Document {
    pub content: Vec<u8>,
    source: Option<Vec<u8>>,
    sheets: Vec<Sheet>,
}

impl Document {
    pub fn initial(
        layout: Option<u64>,
        before: &'static [u8],
        spare: &mut impl Iterator<Item = &'static [u8]>,
    ) -> Self {
        let mut sheets = vec![Sheet {
            id: PAGE,
            pos: "ba",
            paper: 0,
            template: "Blank",
            ink: before.to_vec(),
        }];
        let mut content = json!({"fileType":"notebook","pages":[PAGE]});
        let source = layout.map(|layout| {
            if layout != 0 {
                // A position in the list is not necessarily its page in the PDF.
                for (id, pos, paper) in [(SECOND, "bc", 2), (THIRD, "be", 1)] {
                    sheets.push(Sheet {
                        id,
                        pos,
                        paper,
                        template: "Blank",
                        ink: spare.next().unwrap().to_vec(),
                    });
                }
            }
            let n = sheets.len();
            content = json!({"fileType":"pdf", "formatVersion":1, "originalPageCount":n,
                "pageCount":n, "pages":sheets.iter().map(|p|p.id).collect::<Vec<_>>(),
                "redirectionPageMap":sheets.iter().map(|p|p.paper).collect::<Vec<_>>(),
                "coverPageNumber":n-1});
            source_pdf(n, 600)
        });
        Self {
            content: content.to_string().into_bytes(),
            source,
            sheets,
        }
    }

    pub fn write(&mut self, page: &str, ink: &[u8]) {
        self.sheets.iter_mut().find(|p| p.id == page).unwrap().ink = ink.to_vec();
    }

    pub fn upgrade(&mut self, layout: u64, ink: &[u8]) {
        // Layouts 5..7 already installed layout 4 in the same journal.
        let insertion = match layout {
            0 => Some((1, "bb", "Blank")),
            1 => None,
            2 | 5 => Some((0, "az", "Lined")),
            3 | 6 => Some((1, "bb", "Grid")),
            4 => Some((3, "bf", "Blank")),
            7 => Some((4, "bg", "Grid")),
            _ => unreachable!(),
        };
        let mut opened = PAGE;
        if let Some((at, pos, template)) = insertion {
            opened = if layout >= 5 { NEXT } else { NOTE };
            self.sheets.insert(
                at,
                Sheet {
                    id: opened,
                    pos,
                    template,
                    paper: -1,
                    ink: if layout == 0 {
                        weft_revisions::ink::empty_page(opened).unwrap()
                    } else {
                        ink.to_vec()
                    },
                },
            );
        }
        let printed = self.sheets.iter().filter(|p| p.paper >= 0).count();
        let cover = self.sheets.iter().rposition(|p| p.paper >= 0).unwrap();
        let pages = self
            .sheets
            .iter()
            .map(|s| {
                let stamp = if s.id == NEXT { "1:6" } else { "1:2" };
                let mut row = json!({"id":s.id,"idx":{"timestamp":stamp,"value":s.pos},
                "template":{"timestamp":stamp,"value":s.template}});
                if s.paper >= 0 {
                    row["redir"] = json!({"timestamp":stamp,"value":s.paper});
                }
                row
            })
            .collect::<Vec<_>>();
        let pen = if layout >= 5 { "pencil" } else { "marker" };
        self.content = json!({"fileType":"pdf","formatVersion":2,"pageCount":pages.len(),
            "extraMetadata":{"LastPen":pen},
            "coverPageNumber":cover,"cPages":{"original":{"timestamp":"1:1","value":printed},
                "lastOpened":{"timestamp":if layout>=5 {"1:7"} else {"1:4"},"value":opened},
                "uuids":[{"first":DOC,"second":1}],"pages":pages}})
        .to_string()
        .into_bytes();
    }

    pub fn files(&self) -> impl Iterator<Item = (String, &[u8])> {
        std::iter::once(("content".into(), self.content.as_slice()))
            .chain(self.source.as_deref().map(|s| ("pdf".into(), s)))
            .chain(
                self.sheets
                    .iter()
                    .map(|p| (format!("{}/ink", p.id), p.ink.as_slice())),
            )
    }

    fn path(root: &Path, key: &str) -> PathBuf {
        if let Some(id) = key.strip_suffix("/ink") {
            root.join(DOC).join(format!("{id}.rm"))
        } else {
            root.join(format!("{DOC}.{key}"))
        }
    }

    pub fn paths<'a>(&'a self, root: &'a Path) -> impl Iterator<Item = PathBuf> + 'a {
        self.files()
            .map(|(key, _)| Self::path(root, &key))
            .chain(std::iter::once(root.join(format!("{DOC}.metadata"))))
    }

    pub fn save(&self, editor: &Path, previous: Option<&Self>) -> io::Result<()> {
        for (key, bytes) in self.files() {
            if !previous.is_some_and(|old| old.files().any(|(k, b)| k == key && b == bytes)) {
                fs::write(Self::path(editor, &key), bytes)?;
            }
        }
        Ok(())
    }

    pub fn verify(
        &self,
        root: &Path,
        editor: &Path,
        log: &Journal,
        writers: [&str; 2],
    ) -> io::Result<Vec<i32>> {
        assert!(log.fully_confirmed(), "a scan added an unconfirmed edit");
        let tips = writers.map(|w| {
            assert!(!log.needs_install(w), "missing install for {w}");
            log.head(w).expect("no writer receipt")
        });
        let content = fs::read(root.join(format!("{DOC}.content")))?;
        let ids = self.sheets.iter().map(|p| p.id).collect::<Vec<_>>();
        assert_eq!(
            weft_revisions::catalogue::document_pages(&content).unwrap(),
            ids
        );
        let mut paper = Vec::new();
        if self.source.is_some() {
            for p in &self.sheets {
                let index = weft_revisions::catalogue::page_index(&content, p.id).unwrap();
                assert_eq!(index, p.paper, "{}", p.id);
                paper.push(index);
            }
        }
        let confirmed = log.inventory().tag;
        for (key, expected) in self.files() {
            for (dir, tip) in [root, editor].into_iter().zip(&tips) {
                let got = fs::read(Self::path(dir, &key))?;
                assert!(
                    log.verify_entry(tip, &key, &got)?,
                    "receipt differs on {key}"
                );
                if dir == root {
                    assert!(
                        log.verify_entry(&confirmed, &key, &got)?,
                        "unconfirmed {key}"
                    );
                }
                if let Some(id) = key.strip_suffix("/ink") {
                    let recorded = strokes(expected);
                    if recorded.is_empty() {
                        assert_eq!(id, NOTE);
                        assert_eq!(expected, weft_revisions::ink::empty_page(id).unwrap());
                    }
                    assert!(strokes(&got) == recorded, "changed strokes on {key}");
                    let hash = weft_revisions::ink::native_hash(&got).unwrap();
                    assert_eq!(
                        Some(hash),
                        weft_revisions::ink::native_hash(expected),
                        "{key}"
                    );
                } else {
                    assert!(got == expected, "changed {key}");
                }
            }
        }
        Ok(paper)
    }
}

// A small, self-contained PDF with a different page width at each index.
pub(super) fn source_pdf(n: usize, width: usize) -> Vec<u8> {
    let kids = (3..3 + n)
        .map(|id| format!("{id} 0 R "))
        .collect::<String>();
    let mut objects = vec![
        "/Type /Catalog /Pages 2 0 R".to_owned(),
        format!("/Type /Pages /Count {n} /Kids [{kids}]"),
    ];
    for w in width..width + n {
        objects.push(format!(
            "/Type /Page /Parent 2 0 R /MediaBox [0 0 {w} 800] /Resources <<>>"
        ));
    }
    let mut pdf = String::from("%PDF-1.7\n");
    let mut offsets = String::from("0000000000 65535 f \n");
    for (i, body) in objects.iter().enumerate() {
        offsets.push_str(&format!("{:010} 00000 n \n", pdf.len()));
        pdf.push_str(&format!("{} 0 obj\n<<{body}>>\nendobj\n", i + 1));
    }
    let size = objects.len() + 1;
    let xref = pdf.len();
    pdf.push_str(&format!("xref\n0 {size}\n{offsets}trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n"));
    pdf.into_bytes()
}
