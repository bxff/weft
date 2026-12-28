//! Both editors select the first lower-layer pen. Keep these fixed rows
//! separate from the independently generated histories. WEFT_OVERLAP_EXPORT
//! writes the shared selections and their materialized pages to a fresh JSONL file.
use super::*;
pub(super) const ORDERS: [[usize; 3]; 6] = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
];

#[derive(Clone, Copy, Debug, Serialize)]
enum Selection {
    Delete,
    Drag(Layer, u64),
}
use Selection::*;

impl Selection {
    fn apply(self, writer: Slot) -> Scene {
        let mut scene = Scene::shared();
        match self {
            Delete => scene.retire((2, 18)),
            Drag(layer, clock) => scene.translate(
                0,
                (writer, clock),
                layer,
                if writer == 3 { 12. } else { -18. },
            ),
        }
        scene
    }
}

#[track_caller]
fn same(expected: &NativeCheckpoint, actual: Option<NativeCheckpoint>) {
    let actual = actual.unwrap();
    assert_eq!(actual.page(), expected.page());
    assert_eq!(actual.normalized_hash(), expected.normalized_hash());
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "UPPERCASE")]
struct Pair {
    wpl: String,
    pwl: String,
}

// In these two orders the tablet writes a complete page that still displays
// the rival. A standalone file cannot supply the missing movement witness.
fn returns(visible: &Scene, erased: &Scene, pair: Option<Pair>) -> Vec<(Vec<u8>, Scene)> {
    let mut cases = Vec::new();
    let pages = match pair {
        None => vec![visible.file(true)],
        Some(pair) => [pair.wpl, pair.pwl]
            .map(|p| STANDARD.decode(p).unwrap())
            .to_vec(),
    };
    for page in pages {
        let mut tablet = visible.clone();
        // An erased anchor may be stored before or after a live sibling.
        // Check the complete resolved sequence, then sign the unmodified
        // file, including its physical order and its reader metadata.
        tablet.check(reopen(&page).unwrap().page()).unwrap();
        let with_pen = tablet.draw_on_return(&page);
        tablet.check(reopen(&with_pen).unwrap().page()).unwrap();
        let mut kept = erased.clone();
        kept.edit((3, 24), Draw(Lower, 91), &mut Vec::new());
        cases.push((page, erased.clone()));
        cases.push((with_pen, kept));
    }
    cases
}

fn compare(a: Selection, b: Selection, pair: Option<Pair>, export: &mut Option<BufWriter<File>>) {
    let base = reopen(&Scene::shared().file(false)).unwrap();
    let mut branches = [a.apply(3), b.apply(4)];
    let files = [branches[0].file(false), branches[1].file(true)];
    let edits = files
        .each_ref()
        .map(|file| native_changes(Some(base.page()), file).unwrap());
    let heads = edits
        .each_ref()
        .map(|op| native_apply(Some(&base), std::slice::from_ref(op)).unwrap());
    let mut expected = Scene::join(branches[0].clone(), branches[1].clone());
    // A deletion of the old placement doesn't observe an independent move.
    // Rival moves use the highest clock, then the smaller wire UUID.
    let (winner, index) = match (a, b) {
        (Drag(_, x), Drag(_, y)) if y > x => {
            expected.retire((3, x));
            ((4, y), 1)
        }
        (Drag(_, x), Drag(_, y)) => {
            expected.retire((4, y));
            ((3, x), 0)
        }
        (Drag(_, x), Delete) => ((3, x), 0),
        (Delete, Drag(_, y)) => ((4, y), 1),
        (Delete, Delete) => unreachable!(),
    };
    let joined = native_merge(&heads[0], &heads[1]).unwrap();
    expected.check(joined.page()).unwrap();
    let file_hash = native_hash(joined.page()).unwrap();
    assert_eq!(native_hash(&expected.file(true)), Some(file_hash));
    same(&joined, native_merge(&heads[1], &heads[0]));
    same(&joined, native_apply(Some(&base), &edits));
    same(
        &joined,
        native_apply(Some(&base), &[edits[1].clone(), edits[0].clone()]),
    );
    for old in &heads {
        same(&joined, native_merge(&joined, old));
    }

    // Erase the chosen pen, then receive either stale placement again.
    expected.retire(winner);
    let erase = native_changes(Some(joined.page()), &expected.file(true)).unwrap();
    let cleared = native_apply(Some(&joined), &[erase]).unwrap();
    expected.check(cleared.page()).unwrap();
    for old in [&heads[0], &heads[1], &joined] {
        same(&cleared, native_merge(&cleared, old));
        same(&cleared, native_merge(old, &cleared));
    }

    // Compare an erase made offline before seeing the other branch. The
    // earlier move is witnessed by the checkpoint. A file alone has no
    // such evidence until that move arrives.
    branches[index].retire(winner);
    let partial = branches[index].file(index == 1);
    let erased = native_changes(Some(&files[index]), &partial).unwrap();
    let witnessed = native_apply(Some(&heads[index]), &[erased]).unwrap();
    same(&cleared, native_merge(&witnessed, &heads[1 - index]));
    same(&cleared, native_merge(&heads[1 - index], &witnessed));
    let partial_head = reopen(&partial).unwrap();
    let incomplete = native_merge(&partial_head, &heads[1 - index]).unwrap();
    let visible = Scene::join(branches[0].clone(), branches[1].clone());
    visible.check(incomplete.page()).unwrap();
    same(&cleared, native_merge(&incomplete, &heads[index]));

    // The standalone delete has no link to the original. Preserve evidence
    // from the other two complete files in every delivery order, including
    // when the losing move arrives after the winner and its deletion.
    let pages = [
        reopen(&files[0]).unwrap(),
        reopen(&files[1]).unwrap(),
        partial_head,
    ];
    for [i, j, k] in ORDERS {
        let pair = native_merge(&pages[i], &pages[j]).unwrap();
        let encoded = postcard::to_allocvec(&pair).unwrap();
        let resumed = postcard::from_bytes(&encoded).unwrap();
        same(&cleared, native_merge(&resumed, &pages[k]));
    }

    exchange::check([&files[0], &files[1]], joined.page()).unwrap();
    let reports = if matches!((a, b), (Drag(..), Drag(..))) {
        returns(&visible, &expected, pair)
    } else {
        vec![]
    };
    exchange::report_erase([&files[0], &files[1], &partial], cleared.page(), &reports).unwrap();
    if let Some(out) = export {
        let row = serde_json::json!({
            "actions": [a,b], "winner": index,
            "left": STANDARD.encode(&files[0]), "right": STANDARD.encode(&files[1]),
            "joined": STANDARD.encode(joined.page()), "cleared": STANDARD.encode(cleared.page()),
            "partial": STANDARD.encode(&partial), "incomplete": STANDARD.encode(incomplete.page()),
            "fileHash": hex::encode(file_hash),
            "checkpointHash": hex::encode(joined.normalized_hash())
        });
        writeln!(out, "{row}").unwrap();
    }
}

#[test]
fn overlapping_selections() {
    let mut export = env::var_os("WEFT_OVERLAP_EXPORT")
        .map(|path| BufWriter::new(File::create_new(path).expect("new JSONL path")));
    let choices = [
        Delete,
        Drag(Lower, 22),
        Drag(Upper, 22),
        Drag(Lower, 23),
        Drag(Upper, 23),
    ];
    let mut saved = env::var_os("WEFT_OVERLAP_RETURNS").map(|path| {
        let file = File::open(path).unwrap();
        assert!(file.metadata().unwrap().len() <= 1 << 20);
        serde_json::from_reader::<_, std::collections::BTreeMap<usize, Pair>>(file).unwrap()
    });
    let mut row = 0;
    for a in choices {
        for b in choices {
            if !matches!((a, b), (Delete, Delete)) {
                eprintln!("left {a:?}, right {b:?}");
                let pair = match (a, b, &mut saved) {
                    (Drag(..), Drag(..), Some(rows)) => {
                        Some(rows.remove(&row).expect("missing reader pair"))
                    }
                    _ => None,
                };
                compare(a, b, pair, &mut export);
                row += 1;
            }
        }
    }
    assert!(
        saved.is_none_or(|rows| rows.is_empty()),
        "unexpected reader pair"
    );
    if let Some(mut out) = export {
        out.flush().unwrap();
    }
}

#[test]
fn hidden_pen_payload_survives_checkpoint() {
    // Two reports reuse one placement ID for different point samples. The
    // other writer's stronger move hides that ID, but doesn't erase it.
    for layer in [Lower, Upper] {
        let mut low = Scene::shared();
        low.translate(0, (4, 22), layer, 12.);
        let mut different = Scene::shared();
        different.translate(0, (4, 22), layer, 18.);
        let mut high = Scene::shared();
        high.translate(0, (3, 23), Lower, -12.);
        let sheets = [low.file(false), high.file(false), different.file(true)];
        let reports = sheets.each_ref().map(|x| native_changes(None, x).unwrap());
        let pair = native_apply(None, &reports[..2]).unwrap();
        assert!(!pair.needs_original_replay());
        let encoded = postcard::to_allocvec(&pair).unwrap();
        let cached: NativeCheckpoint = postcard::from_bytes(&encoded).unwrap();
        assert_eq!(cached, pair);
        for order in ORDERS {
            assert!(native_apply(None, &order.map(|i| reports[i].clone())).is_none());
        }
        assert!(native_apply(Some(&cached), &reports[2..]).is_none());
        let other = native_apply(None, &reports[1..]).unwrap();
        assert!(native_merge(&cached, &other).is_none());
        assert!(native_merge(&other, &cached).is_none());
        let repeat = native_changes(None, &low.file(true)).unwrap();
        assert_eq!(native_apply(Some(&cached), &[repeat]).unwrap(), pair);

        let mut old = serde_json::to_value(&cached).unwrap();
        let mut broken = old.clone();
        broken["rules"]["Moves"][0]["hidden"]
            .as_array_mut()
            .unwrap()
            .pop();
        let broken = serde_json::from_value(broken).unwrap();
        assert!(native_apply(Some(&broken), &[]).is_none());
        old["rules"] = "Original".into();
        let old: NativeCheckpoint = serde_json::from_value(old).unwrap();
        assert!(old.needs_original_replay());
        assert!(native_apply(Some(&old), &[]).is_none());
        assert_eq!(old.normalized_hash(), cached.normalized_hash());
        assert_eq!(postcard::to_allocvec(&old).unwrap()[0], 1);
        assert_eq!(encoded[0], 2);

        low.retire((4, 22));
        let erased = native_changes(None, &low.file(true)).unwrap();
        let mut full = reports.to_vec();
        full.push(erased.clone());
        let expected = native_apply(None, &full).unwrap();
        for tail in [
            [reports[2].clone(), erased.clone()],
            [erased, reports[2].clone()],
        ] {
            assert_eq!(native_apply(Some(&cached), &tail).unwrap(), expected);
        }
        exchange::dispute(sheets.each_ref().map(Vec::as_slice), &low.file(true)).unwrap();
    }
}

#[test]
fn hidden_move_requires_its_complete_author_context() {
    let mut low = Scene::shared();
    low.translate(0, (4, 22), Upper, 12.);
    let mut legacy = low.file(false);
    let at = legacy.windows(3).rposition(|v| v == [0x6f, 4, 22]).unwrap();
    legacy[at + 1] = 5; // A missing timestamp author, not a missing placement author.
    let mut high = Scene::shared();
    high.translate(0, (3, 23), Lower, -12.);
    let merged = native_merge(
        &reopen(&legacy).unwrap(),
        &reopen(&high.file(true)).unwrap(),
    )
    .unwrap();
    assert_eq!(native_apply(Some(&merged), &[]).unwrap(), merged);
    let mut inflated = serde_json::to_value(&merged).unwrap();
    let raw = inflated["rules"]["Moves"][0]["hidden"]
        .as_array_mut()
        .unwrap();
    let clock = raw
        .windows(3)
        .rposition(|row| row[0] == 0x6f && row[1] == 5 && row[2] == 22)
        .unwrap();
    raw[clock + 2] = 120.into();
    let forged = serde_json::from_value(inflated).unwrap();
    assert!(native_apply(Some(&forged), &[]).is_none());

    let mut absent = serde_json::to_value(&merged).unwrap();
    absent["view"]["evidence"]["winners"][0][1][1] = 24.into();
    let incomplete = serde_json::from_value(absent).unwrap();
    let mut stronger = Scene::shared();
    stronger.translate(0, (3, 25), Lower, 25.);
    let later = reopen(&stronger.file(false)).unwrap();
    assert!(native_merge(&incomplete, &later).is_none());
    assert!(native_merge(&merged, &later).is_some());
    for slot in [2, 4, 5] {
        let mut json = serde_json::to_value(&merged).unwrap();
        let pins = json["view"]["evidence"]["pinned"].as_array_mut().unwrap();
        let index = pins.iter().position(|p| p[0] == slot).unwrap();
        pins.remove(index);
        let incomplete = serde_json::from_value(json).unwrap();
        assert!(
            native_apply(Some(&incomplete), &[]).is_none(),
            "missing slot {slot}"
        );
    }
}

// The same placement changes its origin on a late peer. The real erase
// retires its coordinates, but cannot bind the ID to another stroke.
#[test]
fn a_retired_move_cannot_change_its_original_after_restart() {
    let mut low = Scene::shared();
    low.translate(0, (4, 22), Lower, -18.);
    let mut high = Scene::shared();
    high.translate(0, (3, 23), Lower, 12.);
    let mut other = Scene::shared();
    other.translate(1, (4, 22), Lower, 12.);
    let before = low.file(false);
    low.retire((4, 22));
    let sheets = [before, high.file(true), low.file(false), other.file(false)];
    let initial = Scene::shared().file(false);
    let base = reopen(&initial).unwrap();
    for source in [None, Some(initial.as_slice())] {
        let edits = sheets
            .each_ref()
            .map(|file| native_changes(source, file).unwrap());
        assert!(native_apply(Some(&base), &edits).is_none());
        for ids in ORDERS {
            let earlier = ids.map(|i| edits[i].clone());
            let state = native_apply(Some(&base), &earlier).unwrap();
            let bytes = postcard::to_allocvec(&state).unwrap();
            let loaded = postcard::from_bytes(&bytes).unwrap();
            assert_eq!(state, loaded);
            assert!(native_apply(Some(&loaded), &edits[3..]).is_none());
            assert_eq!(native_apply(Some(&loaded), &edits[..1]).unwrap(), state);
        }
    }
    exchange::retired(&initial, sheets.each_ref().map(Vec::as_slice)).unwrap();
}

#[test]
fn a_retired_pen_keeps_its_identity_as_an_original_or_a_move() {
    let mut moved = Scene::shared();
    moved.translate(0, (4, 22), Lower, -18.);
    let mut drawn = Scene::shared();
    drawn.edit((4, 22), Draw(Lower, 91), &mut vec![]);
    for (first, last) in [(moved.clone(), &drawn), (drawn.clone(), &moved)] {
        for clock in [22, 23] {
            let mut second = Scene::shared();
            second.translate(0, (3, clock), Lower, 12.);
            let mut erased = first.clone();
            erased.retire((4, 22));
            let pages = [
                first.file(true),
                second.file(true),
                erased.file(false),
                last.file(false),
            ];
            let reports = pages.each_ref().map(|x| native_changes(None, x).unwrap());
            assert!(native_apply(None, &reports).is_none());
            let early = native_apply(None, &reports[..3]).unwrap();
            let loaded = postcard::from_bytes(&postcard::to_allocvec(&early).unwrap()).unwrap();
            assert!(native_apply(Some(&loaded), &reports[3..]).is_none());
            assert_eq!(native_apply(Some(&loaded), &reports[..1]).unwrap(), early);
            // A deletion alone has no insertion record. It must still
            // accept a late first observation from either side.
            let tomb = reopen(&pages[2]).unwrap();
            for insert in [0, 3] {
                assert!(native_apply(Some(&tomb), &reports[insert..=insert]).is_some());
            }
            exchange::retired(
                &Scene::shared().file(false),
                pages.each_ref().map(Vec::as_slice),
            )
            .unwrap();
        }
    }
}
