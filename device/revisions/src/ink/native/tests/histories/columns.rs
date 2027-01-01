//! Generate records below the editor's legality checks. An origin is two
//! numbers on disk. It needn't be one of the currently visible characters.
use super::*;

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
struct Column {
    word: usize,
    gap: u64,
    bold: bool,
    right: bool,
    clock: u64,
    origin: u64,
    anchor: bool,
    layout: u8,
    heading: bool,
    photo: bool,
    pen: bool,
    erased: bool,
}

const WORDS: &[&str] = &[
    "AB",
    "Ωβ",
    "a🙂b",
    "هلا",
    "e\u{301}tf",
    "字\n文",
    "a\r\nb",
    "🖊📝",
];

impl Column {
    fn generate(seed: u64) -> Self {
        let mut state = seed;
        let mut next = || {
            state = state
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (state >> 56) as u8
        };
        let word = usize::from(next()) % WORDS.len();
        let s = WORDS[word];
        let gap = s
            .chars()
            .take(1 + usize::from(next()) % (s.chars().count() - 1))
            .map(|c| c.len_utf16() as u64)
            .sum();
        let clock = [300, 126, 127, 128, 16383, 16384][usize::from(next()) % 6];
        // Exercise both directions at each clock boundary in every block.
        let origin = match seed % 4 {
            0 => 13 + s.encode_utf16().count() as u64,
            1 => clock,
            2 => clock + 1,
            _ => clock + 2 + u64::from(next()),
        };
        Self {
            word,
            gap,
            bold: next() % 2 == 0,
            right: seed % 8 >= 4,
            clock,
            origin,
            anchor: next() % 2 == 0,
            layout: next() % 4,
            heading: next() % 2 == 0,
            photo: next() % 2 == 0,
            pen: next() % 2 == 0,
            erased: next() % 2 == 0,
        }
    }

    fn shrink(self, fails: impl Fn(Self) -> bool) -> Self {
        let mut best = self;
        macro_rules! reduce {
            ($($k:ident:$v:expr),+) => {{
                let simpler=Self { $($k:$v,)+ ..best };
                if fails(simpler) {best=simpler;}
            }};
        }
        reduce!(photo:false);
        reduce!(anchor:false);
        reduce!(heading:false);
        reduce!(layout:0);
        reduce!(erased:false);
        reduce!(pen:false);
        reduce!(word:0, gap:1);
        reduce!(bold:true);
        reduce!(right:false);
        reduce!(clock:300, origin:301);
        best
    }

    fn file(self) -> Vec<u8> {
        self.build(None)
    }

    fn build(self, boundary: Option<(u64, bool)>) -> Vec<u8> {
        let styles: &[(Key, Key, &[u8])] = if self.heading {
            &[(END, (1, 501), &[17, 2])]
        } else {
            &[]
        };
        self.styled(boundary, page(2), 2, styles)
    }

    fn styled(
        self,
        boundary: Option<(u64, bool)>,
        mut w: Writer,
        mut author: Slot,
        styles: &[(Key, Key, &[u8])],
    ) -> Vec<u8> {
        if self.photo {
            w.data = photo();
        }
        if self.anchor {
            let bytes = w.data;
            let table = authors(&bytes).unwrap();
            let mut p = read(&bytes);
            let fields = &mut p.layers.get_mut(&(0, 11)).unwrap().fields;
            for (code, value) in [
                (0x7c, Field::Ref((1, 14))),
                (0x8c, Field::Raw(&[0x21, 2])),
                (0x9c, Field::Raw(&[0x24, 0, 0, 0, 0])),
                (0xac, Field::Raw(&[0x24, 0, 0, 0, 0])),
            ] {
                fields.insert(
                    code,
                    Register {
                        stamp: (1, 500),
                        value,
                    },
                );
            }
            w.data = p.write(&table, &table, 0).unwrap();
        }
        if self.layout != 0 {
            w.data.extend(checkpoints::scene_info::scene(
                [(1, 601); 6],
                [0, self.layout % 2, 0, 1, self.layout, self.layout / 2],
            ));
        }
        if self.pen || self.anchor {
            stroke(&mut w, (1, 800), END, 0, self.erased);
        }
        let s = WORDS[self.word];
        let first = (1, 14);
        let after = (1, 14 + self.gap);
        let style = if self.bold { 1u32 } else { 3 };
        let origin = (1, self.origin);
        let (l, r) = if self.right {
            (END, origin)
        } else {
            (origin, END)
        };
        // Keep the original unbounded cases reproducible. The second
        // family moves one end of a bounded range outside its literal.
        let mut ends = [(1, after.1 - 1), after, l, r];
        let bounded;
        let mut body = s;
        let mut extra = None;
        if let Some((seed, whole)) = boundary {
            let side = (seed % 4) as usize;
            author = 1 + (seed / 4 % 2) as Slot;
            let kind = seed / 8 % 4;
            let tail = first.1 + s.encode_utf16().count() as u64;
            bounded = format!("{s}!");
            body = &bounded;
            if whole {
                ends = [END, first, (1, tail), END];
            } else {
                ends[2] = (1, tail - 1);
                ends[3] = (1, tail);
            }
            let clock = if kind == 3 && author != 1 {
                // UUID 1 sorts before UUID 2 at the same clock.
                self.clock + (side / 2) as u64
            } else {
                self.clock + 2 + seed % 23
            };
            ends[side] = (1, clock);
            if kind != 0 {
                let literal = if kind == 2 { "" } else { "D" };
                extra = Some((ends[side], (1, tail), END, literal, None));
            }
        }
        let mut rows = vec![
            (first, END, END, body, None),
            ((author, self.clock), ends[0], ends[1], "", Some(style)),
            (
                (author, self.clock + 1),
                ends[2],
                ends[3],
                "",
                Some(style + 1),
            ),
        ];
        if let Some(row) = extra {
            rows.push(row);
            rows.sort_by_key(|&((slot, clock), ..)| (clock, slot));
        }
        w.frame(&[0, 1, 1, 7], |w| {
            w.key(0x1f, END);
            w.sub(0x2c, |w| {
                w.sub(0x1c, |w| {
                    w.sub(0x1c, |w| {
                        w.var(rows.len() as u64);
                        for (id, left, right, value, format) in rows {
                            w.sub(12, |w| {
                                let erased = value.is_empty() && format.is_none();
                                Links {
                                    id,
                                    left,
                                    right,
                                    deleted: erased.into(),
                                }
                                .write(w);
                                if erased {
                                    return;
                                }
                                w.sub(0x6c, |w| {
                                    w.var(value.len() as u64);
                                    w.data.push(1);
                                    w.data.extend(value.as_bytes());
                                    if let Some(code) = format {
                                        w.data.push(0x24);
                                        w.data.extend(code.to_le_bytes());
                                    }
                                })
                            })
                        }
                    })
                });
                w.sub(0x2c, |w| {
                    w.sub(0x1c, |w| {
                        w.var(styles.len() as u64);
                        for &(target, stamp, value) in styles {
                            w.key(0, target);
                            w.key(0x1f, stamp);
                            w.sub(0x2c, |w| w.data.extend_from_slice(value));
                        }
                    })
                });
            });
            w.sub(0x3c, |w| {
                w.data.extend((-468f64).to_le_bytes());
                w.data.extend((233. + f64::from(self.layout)).to_le_bytes());
            });
            w.data.push(0x44);
            w.data.extend((936. - f32::from(self.layout)).to_le_bytes());
        });
        w.data
    }
}

#[test]
fn anchored_edit_layout_ignores_local_slots_and_style_order_only() {
    let column = Column {
        word: 5, // 字\n文. The newline has ID (1, 15).
        gap: 1,
        clock: 40,
        origin: 16,
        right: false,
        anchor: true,
        erased: false,
        layout: 0,
        photo: false,
        ..Column::generate(0)
    };
    let make = |slot, writer, reverse, style: &[u8]| {
        let mut w = page(0);
        add_authors(&mut w.data, vec![(slot, [writer; 16])]).unwrap();
        let mut styles = [(END, (1, 501), &[17, 2][..]), ((1, 15), (slot, 502), style)];
        if reverse {
            styles.reverse();
        }
        column.styled(None, w, slot, &styles)
    };
    let anchor = |bytes: &[u8]| edit_lines(bytes).unwrap()[&([1; 16], 800)].2.unwrap();
    let original = make(2, 2, false, &[17, 3]);
    let expected = anchor(&original);
    for (slot, reverse) in [(128, false), (2, true), (128, true)] {
        let moved = make(slot, 2, reverse, &[17, 3]);
        assert_eq!(expected, anchor(&moved));
        // Historical imports must retain the original comparison.
        assert!(live_lines(&original).unwrap() != live_lines(&moved).unwrap());
    }
    assert_ne!(expected, anchor(&make(2, 3, false, &[17, 3])));
    assert_ne!(expected, anchor(&make(2, 2, false, &[17, 4])));
    let mut changed = original.clone();
    let at = changed
        .windows(3)
        .position(|b| b == "字".as_bytes())
        .unwrap();
    changed[at..at + 3].copy_from_slice("文".as_bytes());
    assert_ne!(expected, anchor(&changed));
    // Unknown paragraph properties must keep the original wire comparison.
    let extra = &[17, 3, 0x21, 99];
    assert_ne!(
        anchor(&make(2, 2, false, extra)),
        anchor(&make(128, 2, true, extra))
    );
}

fn check(c: Column) -> Result<[Vec<u8>; 5], &'static str> {
    check_page(c.file())
}

fn check_page(raw: Vec<u8>) -> Result<[Vec<u8>; 5], &'static str> {
    let edit = native_changes(None, &raw).ok_or("read record")?;
    if edit.original() != Some(&raw) {
        return Err("original bytes changed");
    }
    let cp = native_apply(None, std::slice::from_ref(&edit)).ok_or("materialize full page")?;
    if native_apply(Some(&cp), &[]).as_ref() != Some(&cp)
        || native_merge(&cp, &cp).as_ref() != Some(&cp)
        || native_apply(Some(&cp), &[edit]).as_ref() != Some(&cp)
    {
        return Err("checkpoint cannot resume");
    }
    let [a, b] = [1, 2].map(|writer| {
        let mut w = Writer {
            data: raw.clone(),
            ..Default::default()
        };
        stroke(&mut w, (writer, 901), END, writer as u8, false);
        w.data
    });
    let da = native_changes(Some(&raw), &a).ok_or("record left pen")?;
    let db = native_changes(Some(&raw), &b).ok_or("record right pen")?;
    if da.is_empty() || db.is_empty() {
        return Err("missing append");
    }
    let combined =
        native_apply(Some(&cp), &[da.clone(), db.clone()]).ok_or("concurrent appends")?;
    let left = native_apply(Some(&cp), &[da]).ok_or("append left")?;
    let right = native_apply(Some(&cp), &[db]).ok_or("append right")?;
    for (i, j) in [(&left, &right), (&right, &left)] {
        if native_merge(i, j).as_ref() != Some(&combined) {
            return Err("branch order changed checkpoint");
        }
    }
    let joined = combined.delivery_bytes().into_owned();
    exchange::check_from(&raw, [&a, &b], &joined)?;
    Ok([raw, cp.delivery_bytes().into_owned(), a, b, joined])
}

// A complete column can point beyond the current insertion clock even
// when the referenced character is present in the final page. Vary which
// side, writer, reference and style independently of the rest of the scene.
#[test]
fn format_boundary_histories() {
    let number = |key| env::var(key).ok().map(|s| s.parse::<u64>().unwrap());
    let first = number("WEFT_HISTORY_SEED");
    let count = number("WEFT_HISTORY_CASES").unwrap_or(if first.is_some() { 1 } else { 64 });
    assert!(count > 0);
    for offset in 0..count {
        let seed = first.unwrap_or(0).wrapping_add(offset);
        let mut c = Column::generate(seed);
        c.bold = seed / 32 % 2 == 0;
        for whole in [false, true] {
            let [raw, checkpoint, _, _, joined] = check_page(c.build(Some((seed, whole))))
                .unwrap_or_else(|why| panic!("boundary seed {seed} whole {whole}: {why}"));
            let before = read(&raw);
            for bytes in [&checkpoint, &joined] {
                assert!(
                    before.text == read(bytes).text,
                    "changed column in seed {seed} whole {whole}"
                );
            }
        }
    }
}

// The default run must exercise every clock boundary with each origin on both sides.
const DEFAULT_COLUMNS: u64 = 96;

#[test]
fn generated_origins_cover_both_sides_of_every_clock_boundary() {
    let cases = (0..DEFAULT_COLUMNS)
        .map(|seed| {
            let c = Column::generate(seed);
            let distance = c.origin.saturating_sub(c.clock).min(2);
            (c.clock, c.right, c.origin < c.clock, distance)
        })
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(cases.len(), 6 * 2 * 4);
}

#[test]
fn native_record_histories() {
    let first = env::var("WEFT_HISTORY_SEED")
        .ok()
        .map(|s| s.parse::<u64>().unwrap());
    let replay = env::var("WEFT_RECORD_REPLAY")
        .ok()
        .map(|s| serde_json::from_str::<Column>(&s).unwrap());
    let count = env::var("WEFT_HISTORY_CASES")
        .map(|s| s.parse::<u64>().unwrap())
        .unwrap_or(if first.is_some() || replay.is_some() {
            1
        } else {
            DEFAULT_COLUMNS
        });
    let start = first.unwrap_or(0);
    assert!(count > 0 && (replay.is_none() || count == 1));
    let export = env::var_os("WEFT_RECORD_EXPORT");
    if let Some(path) = env::var_os("WEFT_RECORD_OBSERVATIONS") {
        assert!(export.is_none() && replay.is_none());
        replay_saves(File::open(path).unwrap(), start, count);
        return;
    }
    let mut export = export.map(|p| BufWriter::new(File::create_new(p).unwrap()));
    for offset in 0..count {
        let seed = start.wrapping_add(offset);
        let column = replay.unwrap_or_else(|| Column::generate(seed));
        let run = |case| checked(|| check(case));
        let [raw, checkpoint, left, right, joined] = run(column).unwrap_or_else(|reason| {
            let reduced = column.shrink(|s| run(s).as_ref().err() == Some(&reason));
            panic!(
                "seed {seed}, {reason}\nWEFT_RECORD_REPLAY='{}'",
                serde_json::to_string(&reduced).unwrap()
            );
        });
        if let Some(out) = &mut export {
            writeln!(out,"{}",serde_json::json!({
                "seed": seed.to_string(), "column":column,
                "raw":STANDARD.encode(raw), "checkpoint":STANDARD.encode(checkpoint),
                "left":STANDARD.encode(left),"right":STANDARD.encode(right),"joined":STANDARD.encode(joined)
            })).unwrap()
        }
    }
    if let Some(mut out) = export {
        out.flush().unwrap()
    }
    eprintln!("checked {count} native record histories, first seed {start}");
}

fn read_save(
    previous: &[u8],
    head: &NativeCheckpoint,
    saved: &[u8],
) -> Result<NativeCheckpoint, &'static str> {
    let update = native_changes(Some(previous), saved).ok_or("observe native save")?;
    let next = native_apply(Some(head), &[update]).ok_or("replay native save")?;
    if native_apply(Some(&next), &[]).as_ref() != Some(&next) {
        return Err("resume after native save");
    }
    Ok(next)
}

// Only the external reader supplies these saves. A missing row must
// never pass as a successful check of an empty or partial range.
fn replay_saves(input: File, start: u64, count: u64) {
    use std::io::{BufRead, BufReader};
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Saved {
        seed: String,
        raw: String,
        first: String,
        again: String,
        merged: String,
    }
    let mut rows = BufReader::new(input).lines();
    let mut out =
        BufWriter::new(File::create_new(env::var_os("WEFT_AFTER_REWRITE").unwrap()).unwrap());
    for offset in 0..count {
        let seed = start.wrapping_add(offset);
        let line = rows.next().expect("missing native save").unwrap();
        let row: Saved = serde_json::from_str(&line).unwrap();
        assert_eq!(row.seed, seed.to_string());
        let [raw, first, again, merged] = [row.raw, row.first, row.again, row.merged]
            .map(|field| STANDARD.decode(field).unwrap());
        assert_eq!(
            raw,
            Column::generate(seed).file(),
            "reader used a different input at {seed}"
        );
        let mut head = reopen(&raw).unwrap();
        for (stage, previous, saved) in [
            ("first", &raw, &first),
            ("again", &first, &again),
            ("merged", &again, &merged),
        ] {
            head = read_save(previous, &head, saved)
                .unwrap_or_else(|reason| panic!("seed {seed} {stage}: {reason}"));
            writeln!(
                &mut out,
                "{}",
                serde_json::json!({
                    "id":format!("{seed}/{stage}"), "pages":[STANDARD.encode(head.page())],
                })
            )
            .unwrap();
        }
    }
    assert!(rows.next().is_none(), "extra native save");
    out.flush().unwrap();
    eprintln!("checked {count} native rewrites, first seed {start}");
}

#[test]
fn a_reduced_record_keeps_the_cross_writer_origin() {
    // Shrink the unreachable style pair while preserving just the
    // structural condition that the retired reader rejected.
    let case = Column::generate(2);
    assert!(case.photo && case.pen && WORDS[case.word].len() > 2);
    let reduced = case.shrink(|c| c.origin > c.clock);
    let raw = include_bytes!("../../../../../../../fixtures/format-origin.rm");
    assert_eq!(reduced.file(), raw);
    check(reduced).unwrap();
}
