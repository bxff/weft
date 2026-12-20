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

fn compare(a: Selection, b: Selection, export: &mut Option<BufWriter<File>>) {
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
    Scene::join(branches[0].clone(), branches[1].clone())
        .check(incomplete.page())
        .unwrap();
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
    exchange::report_erase([&files[0], &files[1], &partial], cleared.page()).unwrap();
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
    for a in choices {
        for b in choices {
            if !matches!((a, b), (Delete, Delete)) {
                eprintln!("left {a:?}, right {b:?}");
                compare(a, b, &mut export);
            }
        }
    }
    if let Some(mut out) = export {
        out.flush().unwrap();
    }
}
