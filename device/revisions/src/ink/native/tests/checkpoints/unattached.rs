use super::*;
use crate::{
    legacy::Importer,
    log::{Batch, Log, Objects, Package, WriteContext},
    Kind, Vault,
};
use sha2::{Digest, Sha256};

const INK: &str = "10000000-1111-4111-8111-111111111111/ink";
const OVERLAY: &str = "10000000-1111-4111-8111-111111111111/overlay";
const LIVE: &str = "01010101010101010101010101010101";
const LAYER: Key = (0, 11);
const ORPHAN: Key = (2, 9);

fn pen(w: &mut Writer, id: Key, parent: Key, deleted: bool) {
    let mut sample = page(2);
    stroke(&mut sample, id, END, 1, deleted);
    let mut mark = read(&sample.data).items[&id];
    mark.parent = parent;
    mark.write(w);
}

fn attach(raw: &[u8], parents: &[Key]) -> Writer {
    let names = authors(raw).unwrap();
    let mut scene = read(raw);
    for &parent in parents {
        let link = (parent.0, parent.1 + 1);
        scene.trees.insert(parent, scene.trees[&LAYER]);
        scene.layers.insert(parent, scene.layers[&LAYER].clone());
        let mut group = scene.items[&(0, 13)];
        group.links.id = link;
        group.value = Value::Group(parent);
        scene.items.insert(link, group);
        scene.order.extend([
            Record::Tree(parent),
            Record::Layer(parent),
            Record::Item(link),
        ]);
    }
    Writer {
        data: scene.write(&names, &names, 0).unwrap(),
        ..Default::default()
    }
}

struct Archive {
    log: Log,
    objects: Objects,
    pins: Vec<String>,
    saves: Vec<Package>,
}

impl Archive {
    fn read(&self, pin: &str) -> Vec<u8> {
        self.log
            .read(pin, INK, |id| {
                self.objects.get(id).cloned().ok_or(crate::INVALID)
            })
            .unwrap()
            .unwrap()
    }

    fn edit(&mut self, next: Vec<u8>) {
        let mut batch = Batch::default();
        batch
            .put(INK.to_owned(), Some(self.read("")), Some(next))
            .unwrap();
        let pkg = self
            .log
            .prepare(WriteContext::new(&[9; 32], 1, (0, 0), 12, 0), "edit", batch)
            .unwrap();
        self.log.receive(&pkg.save, &pkg.objects).unwrap();
        self.objects.extend(pkg.objects);
    }
}

fn vault() -> Vault {
    Vault::new(&[1; 16], &[2; 32]).unwrap()
}

fn archive(pages: &[(Vec<u8>, bool)]) -> Archive {
    archive_with_binding(pages, None)
}

fn archive_with_binding(pages: &[(Vec<u8>, bool)], binding: Option<(usize, &[u8])>) -> Archive {
    let mut input = Importer::new(vault());
    let mut pins = vec![];
    let mut previous: Option<&[u8]> = None;
    let fingerprint =
        |bytes: &[u8]| -> ([u8; 32], u32) { (Sha256::digest(bytes).into(), bytes.len() as u32) };
    let mut prior = "new".to_owned();
    for (next, appended) in pages {
        let n = if *appended {
            previous.unwrap().len()
        } else {
            0
        };
        let change = (
            previous.map(fingerprint),
            Some(fingerprint(next)),
            n as u32,
            0u32,
            &next[n..],
        );
        let mut changes = vec![(INK, change)];
        if let Some((_, sheet)) = binding.filter(|(index, _)| *index == pins.len()) {
            changes.push((OVERLAY, (None, Some(fingerprint(sheet)), 0, 0, sheet)));
        }
        let packet = postcard::to_allocvec(&((LIVE, &prior, 0u8, ""), changes)).unwrap();
        let sealed = vault().seal(Kind::Revision, &packet).unwrap();
        prior = Vault::id(&sealed);
        input.ingest(&prior, &sealed, false).unwrap();
        pins.push(prior.clone());
        previous = Some(next);
    }
    let mut log = Log::new(vault());
    let mut saves = vec![];
    let mut objects = Objects::new();
    input
        .finish(0, |pkg| {
            log.receive(&pkg.save, &pkg.objects)?;
            objects.extend(pkg.objects.clone());
            saves.push(pkg);
            Ok(())
        })
        .unwrap();
    Archive {
        log,
        objects,
        pins,
        saves,
    }
}

#[test]
fn an_archived_binding_after_a_pending_run_uses_the_verified_conversion() {
    let mut w = page(2);
    pen(&mut w, (2, 14), LAYER, false);
    let mut pages = vec![(w.data.clone(), false)];
    for clock in 15..24 {
        pen(&mut w, (2, clock), ORPHAN, false);
        pages.push((w.data.clone(), clock > 16));
    }
    let mut resolved = attach(&w.data, &[ORPHAN]);
    pages.push((resolved.data.clone(), false));
    pen(&mut resolved, (2, 40), LAYER, false);
    pages.push((resolved.data.clone(), true));
    // This missing layer occupies a live pen's ID. These edits need
    // pending splices until a complete valid drawing replaces them.
    let mut held = Writer {
        data: resolved.data.clone(),
        ..Default::default()
    };
    for clock in 50..55 {
        pen(&mut held, (2, clock), (2, 40), false);
        assert!(!crate::ink::unattached_ink(&held.data));
        assert!(crate::ink::held_replacement(&held.data));
        pages.push((held.data.clone(), true));
    }
    pages.push((resolved.data.clone(), false));
    pen(&mut resolved, (2, 100), LAYER, false);
    let bound = pages.len();
    pages.push((resolved.data.clone(), true));
    crate::ink::retire_lines(&mut resolved.data, [([2; 16], 100)].into()).unwrap();
    pages.push((resolved.data.clone(), false));
    let sheet = br#"{"shapes":[{"shapeId":"pen","kind":"draw-native","state":"live",
        "props":{},"version":{"actor":"a","ts":1},"x":0,"y":0,"rotation":0,
        "renderRevision":"x","rendered":[{"partKey":"ink","contentHash":"a",
        "items":[{"authorUuid":"02020202-0202-0202-0202-020202020202","clock":100}]}]}]}"#;
    let finished = archive_with_binding(&pages, Some((bound, sheet)));
    let mut reversed = Log::new(vault());
    for pkg in finished.saves.iter().rev() {
        reversed.receive(&pkg.save, &pkg.objects).unwrap();
    }
    for log in [&finished.log, &reversed] {
        let read = |pin: &str| -> serde_json::Value {
            let bytes = log.read(pin, OVERLAY, |_| unreachable!()).unwrap().unwrap();
            serde_json::from_slice(&bytes).unwrap()
        };
        assert_eq!(read(&finished.pins[bound])["shapes"][0]["shapeId"], "pen");
        let next = read("");
        assert_eq!(next["shapes"], serde_json::json!([]));
        assert_eq!(next["tombstones"]["pen"]["ts"], 1);
        assert!(log.pending().is_empty());
    }
}

#[test]
fn singleton_erase_stays_pending_until_the_signed_file_declares_its_parent() {
    for count in [1, 73] {
        let mut w = page(2);
        let mut pages = vec![(w.data.clone(), false)];
        for id in 14..14 + count {
            pen(&mut w, (2, id), ORPHAN, false);
        }
        assert!(crate::ink::unattached_ink(&w.data));
        pages.push((w.data, false));
        let mut retired = page(2);
        for id in 14..14 + count {
            pen(&mut retired, (2, id), ORPHAN, id == 14);
        }
        assert!(!crate::ink::unattached_ink(&retired.data));
        assert!(native_apply(None, &[initial(&retired.data)]).is_none());
        pages.push((retired.data.clone(), false));

        let mut unresolved = archive(&pages);
        assert_eq!(unresolved.log.pending(), [INK]);
        assert_eq!(unresolved.read(""), retired.data);
        let mut recovered = false;
        assert!(unresolved
            .log
            .read_archived("", INK, &pages[1].0, &mut recovered)
            .is_err());
        assert!(!recovered);
        let mut attached = attach(&retired.data, &[ORPHAN]);
        unresolved.edit(attached.data.clone());
        assert!(unresolved.log.pending().is_empty());
        assert_eq!(unresolved.read(""), attached.data);
        pages.push((attached.data.clone(), false));
        pen(&mut attached, (2, 100), LAYER, false);
        pages.push((attached.data.clone(), true));
        let mut finished = archive(&pages);
        assert!(finished.log.pending().is_empty());
        for (pin, (expected, _)) in finished.pins.iter().zip(&pages).skip(1).take(3) {
            assert_eq!(finished.read(pin), *expected);
        }
        let mut w = Writer {
            data: finished.read(""),
            ..Default::default()
        };
        pen(&mut w, (2, 101), LAYER, false);
        finished.edit(w.data);
        assert_eq!(
            live_lines(&finished.read("")).unwrap().len(),
            count as usize + 1
        );
    }
}

#[test]
fn multiple_missing_layers_preserve_tombstones_writers_and_later_appends() {
    let mut w = page(2);
    for id in 1000..1430 {
        pen(&mut w, (2, id), LAYER, false);
    }
    let mut pages = vec![(w.data.clone(), false)];
    pen(&mut w, (2, 1500), ORPHAN, false);
    assert!(w.data.len() > 32 << 10);
    pages.push((w.data.clone(), false));
    let parents = (0..47).map(|i| (2, 9 + 2 * i)).collect::<Vec<_>>();
    pen(&mut w, (2, 1501), parents[1], false);
    pages.push((w.data.clone(), false));
    for (i, &parent) in parents.iter().enumerate().skip(2) {
        let writer = if i % 5 == 0 { 1 } else { 2 };
        pen(&mut w, (writer, 1500 + i as u64), parent, i % 3 == 0);
        pages.push((w.data.clone(), true));
    }
    let mut held = archive(&pages);
    assert_eq!(held.log.pending(), [INK]);
    assert_eq!(held.read(""), w.data);
    // The first unregistered layer is an opaque file large enough for
    // external chunks. Authenticate its raw assignment directly, including
    // on a cache hit. No second full history fold or asset fetch is needed.
    let raw = &pages[1].0;
    let mut recovered = false;
    let (bytes, checkpoint) = held
        .log
        .read_archived(&held.pins[1], INK, raw, &mut recovered)
        .unwrap();
    assert_eq!(bytes.as_ref(), Some(raw));
    assert!(checkpoint.is_none() && !recovered);
    let mut changed = raw.clone();
    *changed.last_mut().unwrap() ^= 1;
    for wrong in [changed.as_slice(), &raw[..raw.len() - 1]] {
        assert!(held
            .log
            .read_archived(&held.pins[1], INK, wrong, &mut recovered)
            .is_err());
        assert!(!recovered);
    }
    // Rewind, extend and rewind the same cached opaque boundary. A
    // previous pin's real bytes must never validate a different selection.
    for i in [8, 21, 8, 47, 3] {
        let mut recovered = false;
        assert!(held
            .log
            .read_archived(&held.pins[i], INK, &pages[i - 1].0, &mut recovered)
            .is_err());
        assert!(!recovered);
        held.log
            .read_archived(&held.pins[i], INK, &pages[i].0, &mut recovered)
            .unwrap();
        assert!(recovered);
    }
    let (snapshot, objects) = held.log.checkpoint(&[7; 32], 0).unwrap();
    let mut resumed = Log::new(vault());
    resumed.resume(&snapshot.id, &objects).unwrap();
    assert_eq!(resumed.pending(), [INK]);
    for index in [8, pages.len() - 1] {
        assert_eq!(
            resumed
                .read(&held.pins[index], INK, |_| unreachable!())
                .unwrap()
                .unwrap(),
            pages[index].0
        );
    }
    let mut reverse = Log::new(vault());
    for pkg in held.saves.iter().rev() {
        reverse.receive(&pkg.save, &pkg.objects).unwrap();
    }
    assert_eq!(
        reverse.state_hash().unwrap(),
        held.log.state_hash().unwrap()
    );
    for index in [1, 2, 8, 21, 47] {
        assert_eq!(held.read(&held.pins[index]), pages[index].0);
    }
    let attached = attach(&w.data, &parents);
    held.edit(attached.data.clone());
    assert!(held.log.pending().is_empty());
    assert_eq!(held.read(""), attached.data);
}

#[test]
fn signed_replacements_after_a_long_native_prefix_preserve_each_selection() {
    let mut w = page(2);
    let mut pages = vec![(w.data.clone(), false)];
    for clock in 100..280 {
        pen(&mut w, (2, clock), LAYER, false);
        pages.push((w.data.clone(), true));
    }
    pen(&mut w, (2, 300), ORPHAN, false);
    let first = pages.len();
    pages.push((w.data.clone(), false));
    pen(&mut w, (2, 301), (2, 11), false);
    pages.push((w.data.clone(), false));
    for clock in 302..315 {
        pen(&mut w, (2, clock), (2, 11), false);
        pages.push((w.data.clone(), true));
    }
    let names = authors(&w.data).unwrap();
    let mut scene = read(&w.data);
    let mark = scene.items.get_mut(&(2, 305)).unwrap();
    *mark = mark.erase(mark.header);
    let erased = scene.write(&names, &names, 0).unwrap();
    pages.push((erased.clone(), false));
    let mut resolved = attach(&erased, &[ORPHAN, (2, 11)]);
    let last = pages.len();
    pages.push((resolved.data.clone(), false));
    for clock in 315..318 {
        pen(&mut resolved, (2, clock), LAYER, false);
        pages.push((resolved.data.clone(), true));
    }
    let finished = archive(&pages);
    assert!(finished.log.pending().is_empty());
    assert_eq!(live_lines(&finished.read("")).unwrap().len(), 197);
    for index in [first, first + 1, first + 2, last - 1, last] {
        assert_eq!(finished.read(&finished.pins[index]), pages[index].0);
    }
    // The repaired file starts a native run. Jump across the pending
    // and converted revisions, including reverse delivery and a rewind.
    let mut reversed = Log::new(vault());
    for pkg in finished.saves.iter().rev() {
        reversed.receive(&pkg.save, &pkg.objects).unwrap();
    }
    for index in [last, last + 1, last + 3, last + 1, last - 1, last, last + 2] {
        let pin = &finished.pins[index];
        let expected = finished.read(pin);
        for log in [&finished.log, &reversed] {
            let mut recovered = false;
            let (live, proof) = log
                .read_archived(pin, INK, &pages[index].0, &mut recovered)
                .unwrap();
            assert_eq!(live.as_deref(), Some(expected.as_slice()));
            assert_eq!(recovered, index == last - 1);
            if index > last {
                assert_eq!(proof.unwrap(), log.archived_ink(pin, INK).unwrap());
            }
        }
    }
    // Physical replacements and appends remain much smaller than the whole
    // selection. This checks the sealed frames, including receipt overhead.
    for pkg in &finished.saves[first + 2..last - 1] {
        let size = pkg.objects.values().map(Vec::len).sum::<usize>() + pkg.save.body.len();
        assert!(size < 2048, "unexpectedly large pending edit {size}");
    }
}

#[test]
fn a_converted_anchor_needs_a_verified_full_record_and_unambiguous_missing_ids() {
    let mut w = page(2);
    pen(&mut w, (2, 14), ORPHAN, true);
    let file = initial(&w.data);
    let digest = Sha256::digest(&w.data).into();
    assert_eq!(
        NativeChange::held_original(&[&file], Some(digest), true),
        Some(w.data.clone())
    );
    assert!(NativeChange::held_original(&[&file], Some(digest), false).is_none());
    assert!(NativeChange::held_original(&[&file], Some([0; 32]), true).is_none());
    let mut later = Writer {
        data: w.data.clone(),
        ..Default::default()
    };
    pen(&mut later, (2, 15), ORPHAN, false);
    let edit = native_changes(Some(&w.data), &later.data).unwrap();
    assert!(NativeChange::held_original(
        &[&file, &edit],
        Some(Sha256::digest(&later.data).into()),
        true
    )
    .is_none());
    for parent in [(0, 15), (2, 0), (2, 14)] {
        let mut bad = page(2);
        pen(&mut bad, (2, 14), parent, true);
        assert!(!crate::ink::pending_ink(&bad.data));
    }
    let scene = read(&w.data);
    let mut compact = scene.items[&(2, 14)];
    compact.links.deleted = 2;
    let mut bad = page(2);
    compact.write(&mut bad);
    assert!(!crate::ink::pending_ink(&bad.data));
    let mut cycle = scene.items[&(2, 14)];
    for (neighbor, valid) in [
        (cycle.links.id, false),
        ((1, 14), true),
        ((2, 16), true),
        ((1, 12), true),
    ] {
        cycle.links.left = neighbor;
        let mut looped = page(2);
        cycle.write(&mut looped);
        assert_eq!(crate::ink::pending_ink(&looped.data), valid);
    }
    let mut group = scene.items[&(0, 13)];
    group.links.id = (2, 19);
    group.value = Value::Group(ORPHAN);
    group.write(&mut later);
    assert!(!crate::ink::pending_ink(&later.data));
}

#[test]
fn a_repaired_page_can_acquire_a_new_missing_layer_named_like_a_pen() {
    let mut w = page(2);
    let mut pages = vec![(w.data.clone(), false)];
    pen(&mut w, (2, 14), ORPHAN, false);
    pages.push((w.data, false));
    let mut erased = page(2);
    pen(&mut erased, (2, 14), ORPHAN, true);
    pages.push((erased.data.clone(), false));
    let mut repaired = attach(&erased.data, &[ORPHAN]);
    pen(&mut repaired, (2, 19), LAYER, false);
    pages.push((repaired.data.clone(), false));
    let clean = repaired.data.clone();
    pen(&mut repaired, (2, 27), (2, 19), false);
    assert!(!crate::ink::unattached_ink(&repaired.data));
    assert!(crate::ink::held_replacement(&repaired.data));
    pages.push((repaired.data.clone(), true));
    pen(&mut repaired, (1, 28), (2, 19), false);
    pages.push((repaired.data.clone(), true));
    // A full rewrite can change the pen occupying this ID without
    // resolving which object is meant by the prior missing reference.
    let mut rewritten = attach(&erased.data, &[ORPHAN]);
    stroke(&mut rewritten, (2, 19), END, 3, false);
    pen(&mut rewritten, (2, 27), (2, 19), false);
    pen(&mut rewritten, (1, 28), (2, 19), false);
    let mut declared = attach(&rewritten.data, &[(2, 19)]);
    pages.push((declared.data.clone(), false));
    pen(&mut declared, (2, 40), LAYER, false);
    pages.push((declared.data.clone(), true));
    let names = authors(&declared.data).unwrap();
    let mut scene = read(&declared.data);
    let occupying = scene.items[&(2, 19)];
    scene
        .items
        .insert((2, 19), occupying.erase(occupying.header));
    let mut retired = Writer {
        data: scene.write(&names, &names, 0).unwrap(),
        ..Default::default()
    };
    assert!(!crate::ink::pending_successor(
        &rewritten.data,
        &retired.data
    ));
    pages.push((retired.data.clone(), false));
    pen(&mut retired, (2, 41), LAYER, false);
    pages.push((retired.data.clone(), true));
    let mut different = occupying.erase(occupying.header);
    different.links.left = (2, 14);
    scene.items.insert((2, 19), different);
    let changed = scene.write(&names, &names, 0).unwrap();
    assert!(!crate::ink::pending_successor(&declared.data, &changed));
    assert!(!crate::ink::pending_successor(&retired.data, &changed));
    let mut held = archive(&pages);
    assert_eq!(held.log.pending(), [INK]);
    for index in [3, 4, 5, 6, 7, 8, 9] {
        assert_eq!(held.read(&held.pins[index]), pages[index].0);
    }
    held.edit(clean.clone());
    assert_eq!(held.read(""), clean);
    assert!(held.log.pending().is_empty());
}

#[test]
fn occupied_layer_reattachment_needs_an_exact_pen_witness() {
    let mut w = page(2);
    pen(&mut w, (2, 19), LAYER, false);
    pen(&mut w, (2, 27), (2, 19), false);
    assert!(crate::ink::held_replacement(&w.data));
    let collided = attach(&w.data, &[(2, 19)]);
    assert!(native_changes(None, &collided.data).is_some());
    assert!(native_apply(None, &[initial(&collided.data)]).is_none());
    assert!(!crate::ink::pending_ink(&collided.data));
    assert!(crate::ink::pending_successor(&w.data, &collided.data));
    assert!(!crate::ink::pending_successor(
        &page(2).data,
        &collided.data
    ));
    let mut altered = page(2);
    pen(&mut altered, (2, 19), LAYER, true);
    pen(&mut altered, (2, 27), (2, 19), false);
    assert!(!crate::ink::pending_successor(
        &altered.data,
        &collided.data
    ));
}

#[test]
fn a_mixed_page_must_prove_both_the_collision_and_every_undeclared_list() {
    let mut old = page(2);
    pen(&mut old, (2, 14), ORPHAN, false);
    let without_collision = old.data.clone();
    pen(&mut old, (2, 19), LAYER, false);
    pen(&mut old, (2, 27), (2, 19), false);
    let mut mixed = attach(&old.data, &[(2, 19)]);
    assert!(crate::ink::pending_successor(&old.data, &mixed.data));
    assert!(!crate::ink::pending_successor(
        &without_collision,
        &mixed.data
    ));
    assert!(!crate::ink::held_replacement(&mixed.data));
    let mut compact = read(&mixed.data).items[&(2, 19)];
    compact = compact.erase(compact.header);
    compact.links.id = (2, 18);
    compact.links.deleted = 3;
    let mut overlapping = Writer {
        data: mixed.data.clone(),
        ..Default::default()
    };
    compact.write(&mut overlapping);
    assert!(!crate::ink::pending_successor(&old.data, &overlapping.data));
    pen(&mut mixed, (2, 40), (2, 40), false);
    assert!(!crate::ink::pending_successor(&old.data, &mixed.data));
}

fn restored_move_files() -> Vec<(Vec<u8>, bool)> {
    // Start from an actual held selection, repair it, then acquire
    // another missing layer whose key already names a different pen.
    let blank = || runs(2, &[(55, END, END, 0, "Example")], 500., None);
    let mut first = Writer {
        data: blank(),
        ..Default::default()
    };
    let mut pages = vec![(first.data.clone(), false)];
    pen(&mut first, (2, 14), ORPHAN, false);
    pages.push((first.data, false));
    let mut erased = Writer {
        data: blank(),
        ..Default::default()
    };
    pen(&mut erased, (2, 14), ORPHAN, true);
    pages.push((erased.data, false));
    let mut initial = attach(&blank(), &[ORPHAN]);
    pen(&mut initial, (2, 14), ORPHAN, true);
    pen(&mut initial, (2, 15), ORPHAN, false);
    let id = (2, 19);
    let mut sample = page(2);
    stroke(&mut sample, id, (2, 15), 1, false);
    let mut prior = read(&sample.data).items[&id];
    prior.parent = ORPHAN;
    prior.write(&mut initial);
    pages.push((initial.data.clone(), false));
    let mut live = attach(&initial.data, &[id]);
    for child in [(2, 27), (1, 28)] {
        pen(&mut initial, child, id, false);
        pages.push((initial.data.clone(), true));
        pen(&mut live, child, id, true);
    }
    pages.push((live.data.clone(), false));
    let table = authors(&live.data).unwrap();
    let mut scene = read(&live.data);
    scene.items.insert(id, prior.erase(prior.header));
    let mut moved = prior;
    moved.parent = LAYER;
    moved.links.id = (2, 32);
    moved.links.left = END;
    let Value::Line((bytes, color), _, _) = prior.value else {
        unreachable!()
    };
    let mut translated = bytes.to_vec();
    translated[30..34].copy_from_slice(&42f32.to_le_bytes());
    moved.value = Value::Line((&translated, color), moved.links.id, Some(id));
    scene.items.insert(moved.links.id, moved);
    scene.order.push(Record::Item(moved.links.id));
    pages.push((scene.write(&table, &table, 0).unwrap(), false));
    pages
}

#[test]
fn a_declared_layer_and_its_independently_moved_pen_replay() {
    let pages = restored_move_files();
    let raw = &pages.last().unwrap().0;
    let full = native_changes(None, raw).unwrap();
    assert!(native_apply(None, std::slice::from_ref(&full)).is_none());
    assert!(crate::ink::identity_apply(&[full]).is_none());
    let mut held = archive(&pages);
    for (i, (data, _)) in pages.iter().enumerate() {
        assert_eq!(held.read(&held.pins[i]), *data);
    }
    assert_eq!(held.read(""), *raw);
    assert!(held.log.pending().is_empty());
    // Frozen from the same eight signed saves before recovery was added.
    assert_eq!(
        held.log.state_hash().unwrap(),
        "d6313e09b2927a475d4ac37d2e6452897da00bcf3158aae0cd2e66d8ff86a3b1"
    );
    let mut reversed = Log::new(vault());
    for pkg in held.saves.iter().rev() {
        reversed.receive(&pkg.save, &pkg.objects).unwrap();
    }
    let (checkpoint, objects) = held.log.checkpoint(&[7; 32], 0).unwrap();
    let mut resumed = Log::new(vault());
    resumed.resume(&checkpoint.id, &objects).unwrap();
    for log in [&reversed, &resumed] {
        assert!(log.pending().is_empty());
        assert_eq!(log.state_hash().unwrap(), held.log.state_hash().unwrap());
        for i in [7, 6, 5, 7] {
            let mut recovered = false;
            let (page, proof) = log
                .read_archived(&held.pins[i], INK, &pages[i].0, &mut recovered)
                .unwrap();
            assert_eq!(page.as_deref(), Some(pages[i].0.as_slice()));
            assert!(recovered && proof.is_none());
        }
    }
    // A second edit must still bind to the entire signed predecessor.
    let mut appended = Writer {
        data: raw.clone(),
        ..Default::default()
    };
    pen(&mut appended, (1, 80), LAYER, false);
    held.edit(appended.data.clone());
    assert_eq!(held.read(""), appended.data);
    assert!(held.log.pending().is_empty());
}

#[test]
fn identical_signed_pending_edits_survive_both_delivery_orders_and_archive_cuts() {
    let held = archive(&restored_move_files());
    let old = held.read("");
    let append = |bytes: &[u8], clock| {
        let mut page = Writer {
            data: bytes.to_vec(),
            ..Writer::default()
        };
        pen(&mut page, (1, clock), LAYER, false);
        page.data
    };
    let edit = |log: &Log, writer, before: &[u8], next: &[u8]| {
        let mut batch = Batch::default();
        batch
            .put(INK.to_owned(), Some(before.to_vec()), Some(next.to_vec()))
            .unwrap();
        let now = log.clock().0 + u64::from(writer);
        log.prepare(
            WriteContext::new(&[writer; 32], 1, (0, 0), now, 0),
            "edit",
            batch,
        )
        .unwrap()
    };
    let next = append(&old, 80);
    let first = edit(&held.log, 8, &old, &next);
    let second = edit(&held.log, 9, &old, &next);
    let other = edit(&held.log, 10, &old, &append(&old, 81));
    assert!(first.clock < second.clock);
    let archived = |log: &Log, pin, page: &[u8]| {
        let mut recovered = false;
        let (bytes, proof) = log.read_archived(pin, INK, page, &mut recovered).unwrap();
        assert!(recovered && proof.is_none());
        assert_eq!(bytes.as_deref(), Some(page));
    };
    for saves in [[&first, &second], [&second, &first]] {
        let mut log = held.log.clone();
        for package in saves {
            log.receive(&package.save, &package.objects).unwrap();
        }
        let read = |log: &Log, pin| log.read(pin, INK, |_| Err(crate::INVALID));
        // Prime the archive cut at the first writer, then replay just the
        // repeated splice. A cold ordinary read reaches the same result.
        archived(&log, &first.save.commitment, &next);
        archived(&log, "", &next);
        for pin in ["", &first.save.commitment, &second.save.commitment] {
            assert_eq!(read(&log, pin).unwrap().as_deref(), Some(next.as_slice()));
        }
        let mut conflict = log.clone();
        conflict.receive(&other.save, &other.objects).unwrap();
        assert!(read(&conflict, "").is_err());
        let mut recovered = false;
        assert!(conflict
            .read_archived("", INK, &next, &mut recovered)
            .is_err());
        let more = append(&next, 82);
        let following = edit(&log, 11, &next, &more);
        log.receive(&following.save, &following.objects).unwrap();
        archived(&log, "", &more);
        assert_eq!(read(&log, "").unwrap(), Some(more));
    }
}

#[test]
fn a_declared_layer_stays_held_without_one_unambiguous_move() {
    let mut pages = restored_move_files();
    let (raw, _) = pages.pop().unwrap();
    let id = (2, 19);
    let moved = (2, 32);
    let child = (2, 27);
    let scene = read(&raw);
    let names = authors(&raw).unwrap();
    let valid = |p: &Page| {
        ranges(&p.items)
            .and_then(|spans| p.check_ranges(spans, RangeUse::Recovered))
            .is_some()
    };
    assert!(valid(&scene));
    assert_eq!(archive(&pages).log.pending(), [INK]);
    let held = |p: &Page| {
        assert!(!valid(p));
        let mut trial = pages.clone();
        let bytes = p.write(&names, &names, 0).unwrap();
        trial.push((bytes.clone(), false));
        let log = archive(&trial);
        assert_eq!(log.log.pending(), [INK]);
        assert_eq!(log.read(""), bytes);
    };
    let mut absent = scene.clone();
    let Value::Line(_, _, origin) = &mut absent.items.get_mut(&moved).unwrap().value else {
        unreachable!()
    };
    *origin = None;
    held(&absent);
    let mut early = scene.clone();
    let pos = early
        .order
        .iter()
        .position(|r| *r == Record::Item(child))
        .unwrap();
    early.order.remove(pos);
    let at = early
        .order
        .iter()
        .position(|r| *r == Record::Tree(id))
        .unwrap();
    early.order.insert(at, Record::Item(child));
    held(&early);

    let mut duplicate = scene.clone();
    let mut second = scene.items[&moved];
    second.links.id = (1, 80);
    duplicate.items.insert(second.links.id, second);
    duplicate.order.push(Record::Item(second.links.id));
    assert!(!valid(&duplicate));
    let mut linked = scene.clone();
    linked.items.get_mut(&moved).unwrap().links.left = id;
    assert!(!valid(&linked));
    let mut cross = scene.clone();
    cross.trees.get_mut(&id).unwrap().parent = LAYER;
    assert!(!valid(&cross));
    let mut unknown = scene.clone();
    unknown.opaque.push(Opaque::Raw(&[]));
    assert!(!valid(&unknown));
    let mut broad = scene.clone();
    broad.items.get_mut(&id).unwrap().links.deleted = 2;
    assert!(!valid(&broad));
}

#[test]
fn recovered_preview_uses_fresh_placements_and_never_edits_the_source() {
    let pages = restored_move_files();
    let original = &pages.last().unwrap().0;
    let held = archive(&pages);
    assert!(crate::ink::guest_ink(original).is_err());
    assert!(held.log.preview_ink(&held.pins[6], INK).is_err());
    let preview = held.log.preview_ink(&held.pins[7], INK).unwrap();
    assert_eq!(crate::ink::guest_ink(&preview).unwrap(), preview);
    assert_eq!(held.read(""), *original);
    assert_eq!(read_runs(&preview), read_runs(original));
    let private = authors(original).unwrap();
    let fresh = authors(&preview).unwrap();
    assert!(fresh
        .values()
        .all(|name| !private.values().any(|n| n == name)));
    let source = read(original);
    let public = read(&preview);
    for (&id, item) in &source.items {
        match item.value {
            Value::Empty => assert!(!public.items.contains_key(&id)),
            Value::Line(pen, _, _) => {
                let exported = public.items[&id];
                assert_eq!(exported.parent, item.parent);
                assert!(matches!(exported.value, Value::Line(payload, stamp, None)
                    if payload == pen && stamp == id));
            }
            Value::Group(..) => assert!(public.items[&id] == *item),
            _ => unreachable!(),
        }
    }
}

#[test]
fn recovered_preview_refuses_hidden_ink_and_unrepresentable_placements() {
    let pages = restored_move_files();
    let raw = &pages.last().unwrap().0;
    let names = authors(raw).unwrap();
    let rejected = |scene: &Page| {
        let bytes = scene.write(&names, &names, 0).unwrap();
        assert!(crate::ink::recovered_pen(&bytes).is_some());
        assert!(crate::ink::recovered_preview(&bytes).is_none());
    };
    let mut hidden = read(raw);
    hidden
        .layers
        .get_mut(&LAYER)
        .unwrap()
        .fields
        .get_mut(&0x3c)
        .unwrap()
        .value = Field::Raw(&[0x21, 0]);
    rejected(&hidden);
    let mut dangling = read(raw);
    dangling.items.get_mut(&(2, 15)).unwrap().links.left = (2, 14);
    rejected(&dangling);
    let mut extra = read(raw);
    let Value::Line(_, _, origin) = &mut extra.items.get_mut(&(2, 15)).unwrap().value else {
        unreachable!()
    };
    *origin = Some((2, 14));
    rejected(&extra);
}

#[test]
fn a_new_import_can_separate_one_retired_pen_from_its_group() {
    let (raw, _) = restored_move_files().pop().unwrap();
    let mut original = read(&raw);
    let id = (2, 19);
    let shifted = (2, 32);
    let names = authors(&raw).unwrap();
    let auxiliary = (1, 110);
    let mut reference = original.trees[&id];
    reference.node = id;
    reference.update = 0;
    original.trees.insert(auxiliary, reference);
    original.order.push(Record::Tree(auxiliary));
    let stamp = original
        .layers
        .get_mut(&id)
        .unwrap()
        .fields
        .values_mut()
        .next()
        .unwrap();
    stamp.stamp = (2, 900);
    let serialize = |p: &Page| p.write(&names, &names, 0).unwrap();
    let bytes = serialize(&original);
    let mapped = changes::prepare_ink_import(&bytes).unwrap().unwrap();
    assert!(changes::prepare_ink_import(&mapped).unwrap().is_none());
    let after = read(&mapped);
    let new = after.trees[&auxiliary].node;
    assert_eq!(new, (2, 901));
    assert!(!after.layers.contains_key(&id) && !after.trees.contains_key(&id));
    assert!(after.layers[&new] == original.layers[&id] && after.trees[&new] == original.trees[&id]);
    assert!(
        after.items[&id] == original.items[&id]
            && after.items[&shifted] == original.items[&shifted]
    );
    for child in [(2, 27), (1, 28)] {
        let mut expected = original.items[&child];
        expected.parent = new;
        assert!(after.items[&child] == expected);
    }
    assert!(after.items[&(2, 20)].value == Value::Group(new));
    assert_eq!(after.items.len(), original.items.len());
    assert_eq!(after.order.len(), original.order.len());
    assert_eq!(read_runs(&mapped), read_runs(&bytes));
    assert!(crate::ink::identity_apply(&[initial(&mapped)]).is_some());
    assert!(native_apply(None, &[initial(&mapped)]).is_some());
    // A tree or membership alone cannot establish the old layer.
    let mut incomplete = original.clone();
    incomplete.layers.shift_remove(&id);
    incomplete.order.retain(|r| *r != Record::Layer(id));
    assert!(changes::prepare_ink_import(&serialize(&incomplete)).is_err());
    incomplete.trees.shift_remove(&id);
    incomplete.order.retain(|r| *r != Record::Tree(id));
    assert!(changes::prepare_ink_import(&serialize(&incomplete)).is_err());
    assert!(native_apply(None, &[initial(&bytes)]).is_none());

    let mut exhausted = original.clone();
    exhausted
        .layers
        .get_mut(&id)
        .unwrap()
        .fields
        .values_mut()
        .next()
        .unwrap()
        .stamp = (1, LIMIT - 1);
    assert!(changes::prepare_ink_import(&serialize(&exhausted)).is_err());
    let mut no_witness = original.clone();
    let Value::Line(_, _, origin) = &mut no_witness.items.get_mut(&shifted).unwrap().value else {
        unreachable!()
    };
    *origin = None;
    assert!(changes::prepare_ink_import(&serialize(&no_witness)).is_err());
    let mut child = original;
    child.trees.get_mut(&auxiliary).unwrap().parent = id;
    assert!(changes::prepare_ink_import(&serialize(&child)).is_err());
}
