//! Run from device with `cargo test -p weft-revisions --lib ordinary_edit_histories -- --nocapture`.
//! WEFT_HISTORY_TRACE=1 prints the two writers' operations and the placements they affect.
//! WEFT_HISTORY_SEED=42 selects one decimal seed. WEFT_HISTORY_CASES=1000
//! checks consecutive seeds. WEFT_HISTORY_REPLAY accepts the reduced JSON
//! printed on failure. WEFT_HISTORY_EXPORT creates a fresh JSONL file for
//! separate readers. No export or external program is needed for CI.
use super::*;
use crate::ink::{
    native_apply, native_changes, native_hash, native_merge, NativeChange, NativeCheckpoint,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::{
    env,
    fs::File,
    io::{BufWriter, Write},
};

mod columns;
mod exchange;
mod late;
pub(super) use exchange::retired;
mod overlap;
mod scene;
use scene::Scene;
use Edit::*;
use Layer::*;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
enum Layer {
    Lower,
    Upper,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
enum Edit {
    Draw(Layer, u8),
    // Indices select a live pen in this writer’s current selection list.
    Move(u8, Layer),
    Erase(u8),
    Hide(Layer),
}

type History = [Vec<Edit>; 2];

// Small stable generator. Replaying one seed never depends on earlier runs.
fn generate(mut seed: u64) -> History {
    let mut next = || {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (seed >> 56) as u8
    };
    let layer = |n| if n % 2 == 0 { Lower } else { Upper };
    std::array::from_fn(|_| {
        let mut edits = Vec::new();
        let mut live = 2;
        for _ in 0..3 + next() % 6 {
            let op = match next() % 5 {
                0 if live > 0 => {
                    let index = next() % live;
                    live -= 1;
                    Erase(index)
                }
                1 | 2 if live > 0 => Move(next() % live, layer(next())),
                _ => {
                    live += 1;
                    Draw(layer(next()), next())
                }
            };
            edits.push(op);
        }
        if next() % 3 == 0 {
            edits.push(Hide(layer(next())));
        }
        edits
    })
}

// Shrinking must not turn an edit into an operation on a missing pen.
fn legal(history: &History) -> bool {
    history.iter().all(|edits| {
        let mut live = 2;
        edits.len() <= 64
            && edits.iter().enumerate().all(|(i, op)| match *op {
                Draw(..) => {
                    live += 1;
                    true
                }
                Move(index, _) => index < live,
                Erase(index) if index < live => {
                    live -= 1;
                    true
                }
                Erase(_) => false,
                Hide(_) => i + 1 == edits.len(),
            })
    })
}

fn shrink(mut history: History, fails: impl Fn(&History) -> bool) -> History {
    'again: loop {
        for branch in 0..2 {
            for i in 0..history[branch].len() {
                let mut candidate = history.clone();
                candidate[branch].remove(i);
                if legal(&candidate) && fails(&candidate) {
                    history = candidate;
                    continue 'again;
                }
            }
        }
        return history;
    }
}

fn reopen(file: &[u8]) -> Result<NativeCheckpoint, &'static str> {
    let edit = native_changes(None, file).ok_or("read full page")?;
    native_apply(None, &[edit]).ok_or("materialize full page")
}

struct Branch {
    model: Scene,
    file: Vec<u8>,
    head: NativeCheckpoint,
    edits: Vec<NativeChange>,
}

fn steps(index: usize, ops: &[Edit]) -> impl Iterator<Item = (Key, Edit)> + '_ {
    ops.iter()
        .enumerate()
        .map(move |(offset, &op)| ((3 + index as u16, 22 + offset as u64), op))
}

fn branch(base: &NativeCheckpoint, index: usize, ops: &[Edit]) -> Result<Branch, &'static str> {
    let mut model = Scene::shared();
    let mut file = model.file(index == 1);
    let mut head = base.clone();
    let mut edits = Vec::new();
    let mut owned = vec![index, index + 2];
    for (id, op) in steps(index, ops) {
        model.edit(id, op, &mut owned);
        file = model.file(index == 1);
        let delta = native_changes(Some(head.page()), &file).ok_or("record edit")?;
        if delta.is_empty() {
            return Err("lost edit");
        }
        head = native_apply(Some(&head), std::slice::from_ref(&delta)).ok_or("apply local edit")?;
        model.check(head.page())?;
        edits.push(delta);
    }
    model.check(&file)?;
    Ok(Branch {
        model,
        file,
        head,
        edits,
    })
}

struct Case {
    files: [Vec<u8>; 2],
    joined: NativeCheckpoint,
    file_hash: [u8; 32],
}

fn check(history: &History) -> Result<Case, String> {
    checked(|| compare(history))
}

fn checked<T, E: Into<String>>(
    run: impl FnOnce() -> Result<T, E> + std::panic::UnwindSafe,
) -> Result<T, String> {
    // Assertion failures in either the model or the implementation must
    // carry the same reproduction as an ordinary disagreement.
    std::panic::catch_unwind(run)
        .map_err(|panic| {
            let message = panic
                .downcast_ref::<String>()
                .map(String::as_str)
                .or_else(|| panic.downcast_ref::<&str>().copied())
                .unwrap_or("no message");
            format!("panic: {message}")
        })?
        .map_err(Into::into)
}

fn compare(history: &History) -> Result<Case, String> {
    let base = reopen(&Scene::shared().file(false))?;
    let mut a = branch(&base, 0, &history[0]).map_err(|e| format!("left branch {e}"))?;
    let b = branch(&base, 1, &history[1]).map_err(|e| format!("right branch {e}"))?;
    let model = Scene::join(a.model, b.model);
    let joined = native_merge(&a.head, &b.head).ok_or("join branches")?;
    model.check(joined.page())?;
    let commitment = joined.normalized_hash();
    let bytes = postcard::to_allocvec(&a.head).unwrap();
    let resumed = postcard::from_bytes(&bytes).map_err(|_| "resume checkpoint")?;
    a.edits.extend(b.edits);
    let batch = native_apply(Some(&base), &a.edits);
    a.edits.reverse();
    for (route, path) in [
        ("reversed checkpoints", native_merge(&b.head, &resumed)),
        ("checkpoint retry", native_merge(&joined, &a.head)),
        ("batched edits", batch),
        ("reversed edits", native_apply(Some(&base), &a.edits)),
        ("edit retry", native_apply(Some(&joined), &a.edits)),
    ] {
        let result = path.ok_or(route)?;
        if result.page() != joined.page() {
            return Err(format!("{route} changed canonical bytes"));
        }
        if result.normalized_hash() != commitment {
            return Err(format!("{route} changed checkpoint commitment"));
        }
    }
    // Files may omit move evidence retained by the checkpoint. Compare
    // file commitments between equivalent complete observations only.
    let file_hash = native_hash(joined.page()).ok_or("file commitment")?;
    let report = native_merge(&reopen(&a.file)?, &reopen(&b.file)?).ok_or("merge files")?;
    model.check(report.page())?;
    if report.page() != joined.page() {
        return Err("full observations disagree with edits".into());
    }
    if native_hash(&model.file(true)) != Some(file_hash) {
        return Err("slot remapping changed file commitment".into());
    }
    if reopen(joined.page())?.page() != joined.page() {
        return Err("unstable reopen".into());
    }
    exchange::check([&a.file, &b.file], joined.page())?;
    Ok(Case {
        files: [a.file, b.file],
        joined,
        file_hash,
    })
}

#[test]
fn ordinary_edit_histories() {
    let first = env::var("WEFT_HISTORY_SEED")
        .ok()
        .map(|s| s.parse::<u64>().expect("decimal seed"));
    let replay = env::var("WEFT_HISTORY_REPLAY")
        .ok()
        .map(|s| serde_json::from_str::<History>(&s).expect("JSON edit lists"));
    let count = env::var("WEFT_HISTORY_CASES")
        .map(|s| s.parse::<u64>().expect("decimal case count"))
        .unwrap_or(if first.is_some() || replay.is_some() {
            1
        } else {
            32
        });
    assert!(count > 0 && (replay.is_none() || count == 1));
    let mut export = env::var_os("WEFT_HISTORY_EXPORT")
        .map(|path| BufWriter::new(File::create_new(path).expect("new JSONL path")));
    let trace = env::var("WEFT_HISTORY_TRACE").as_deref() == Ok("1");
    let start = first.unwrap_or(0);
    let mut edits = 0;
    for i in 0..count {
        let seed = start.wrapping_add(i);
        let history = replay.clone().unwrap_or_else(|| generate(seed));
        assert!(legal(&history), "invalid edit list for seed {seed}");
        edits += history.iter().map(Vec::len).sum::<usize>();
        if trace {
            let heading = if replay.is_some() {
                "replay".into()
            } else {
                format!("seed {seed}")
            };
            eprintln!("{}", scene::trace(heading, &history));
        }
        let case = check(&history).unwrap_or_else(|reason| {
            let short = shrink(history.clone(), |h| {
                check(h).err().as_ref() == Some(&reason)
            });
            panic!(
                "seed {seed}, {reason}\nWEFT_HISTORY_REPLAY='{}'",
                serde_json::to_string(&short).unwrap()
            );
        });
        if let Some(out) = &mut export {
            let row = serde_json::json!({
                "seed": seed.to_string(),
                "history": history,
                "left": STANDARD.encode(&case.files[0]),
                "right": STANDARD.encode(&case.files[1]),
                "joined": STANDARD.encode(case.joined.page()),
                "fileHash": hex::encode(case.file_hash),
                "checkpointHash": hex::encode(case.joined.normalized_hash())
            });
            writeln!(out, "{row}").unwrap();
        }
    }
    if let Some(mut out) = export {
        out.flush().unwrap();
    }
    eprintln!("checked {count} histories, {edits} edits, first seed {start}");
}

#[test]
fn erased_moves_keep_their_checkpoint_evidence() {
    let trace = [
        vec![
            Draw(Lower, 41),
            Draw(Lower, 133),
            Draw(Upper, 20),
            Hide(Upper),
        ],
        vec![Move(0, Upper), Move(0, Upper), Erase(0)],
    ];
    assert_eq!(generate(340), trace);
    let result = check(&trace).unwrap();
    // The erased move disappears from the file, but stays in the receipt.
    assert_eq!(
        hex::encode(result.file_hash),
        "ab34be6f5c8415c7db0b49d5e8c30f232c99d74368c127a11e542ceacf0a558f"
    );
    assert_eq!(
        hex::encode(result.joined.normalized_hash()),
        "e2fb395947bab4fde1d67bae16396cbd047eac479eadf221d04e10d51c096604"
    );
}

#[test]
fn the_model_distinguishes_different_valid_edits() {
    let base = reopen(&Scene::shared().file(false)).unwrap();
    let first = branch(&base, 0, &[Draw(Lower, 8)]).unwrap();
    for (writer, edit, reason) in [
        (0, Draw(Lower, 12), "stroke data"),
        (1, Draw(Lower, 8), "layer order and pen identity"),
        (0, Move(0, Lower), "pen erasure"),
    ] {
        let other = branch(&base, writer, &[edit]).unwrap();
        assert_eq!(first.model.check(&other.file), Err(reason));
    }
    let hidden = branch(&base, 1, &[Hide(Upper)]).unwrap();
    assert_eq!(Scene::shared().check(&hidden.file), Err("layer visibility"));
}

#[test]
fn replay_and_reduce_legal_histories() {
    check(&[vec![], vec![]]).unwrap();
    let input = [
        vec![Draw(Lower, 1), Move(2, Upper), Erase(1)],
        vec![Hide(Upper)],
    ];
    let json = serde_json::to_string(&input).unwrap();
    let replay = serde_json::from_str::<History>(&json).unwrap();
    assert_eq!(replay, input);
    let reduced = shrink(replay, |h| h[0].contains(&Move(2, Upper)));
    assert_eq!(reduced, [vec![Draw(Lower, 1), Move(2, Upper)], vec![]]);
}
