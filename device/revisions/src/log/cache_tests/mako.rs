#![cfg(unix)]

use super::*;
use crate::codec::{read_block, write_var, HEADER};
use crate::Journal;
use serde_json::{json, Value};

mod paired;
mod recreations;

const MAKO: &[u8] = include_bytes!("../../../../../fixtures/mako-p1.rm");
const SHEET: &str = "11111111-1111-4111-8111-111111111111/overlay";
const AUTHOR: [u8; 16] = [7; 16];
const FIRST: u64 = 54_776;

// Use the Chromium pen fixture and the seven glyph intervals of “Hello 24”.
// The first pen follows the implicit end of a compact erase in the root layer.
// The first join moves this new author from physical slot 3 to slot 1.
fn paste(log: &mut Log, index: u64) -> R<Package> {
    paste_on(log, EDITED, index)
}

fn paste_on(log: &mut Log, key: &str, index: u64) -> R<Package> {
    let (page, sheet) = proposal(log, key, index)?;
    save(
        log,
        &[(key, &page), (&key.replace("/ink", "/overlay"), &sheet)],
    )
}

fn proposal(log: &Log, key: &str, index: u64) -> R<(Vec<u8>, Vec<u8>)> {
    let overlay = key.replace("/ink", "/overlay");
    let mut page = log.read("", key, |_| Err(MISSING))?.unwrap();
    let mut sheet: Value = log
        .read("", &overlay, |_| Err(MISSING))?
        .map(|v| serde_json::from_slice(&v).unwrap())
        .unwrap_or_else(|| json!({"shapes":[]}));
    let slot = if index == 0 {
        let mut data = &page[HEADER.len()..];
        let table = read_block(&mut data).unwrap();
        assert_eq!(table.header, [0, 1, 1, 9]);
        assert_eq!(table.payload[0], 2);
        let end = page.len() - data.len();
        let size = (table.payload.len() + 24) as u32;
        page[HEADER.len()..HEADER.len() + 4].copy_from_slice(&size.to_le_bytes());
        page[HEADER.len() + 8] = 3;
        let mut entry = vec![12, 19, 0, 0, 0, 16];
        entry.extend(AUTHOR);
        entry.extend([3, 0]);
        page.splice(end..end, entry);
        3
    } else {
        1
    };
    let mut clock = FIRST + 22 * index;
    let mut rendered = Vec::new();
    for (glyph, count) in [(0, 5), (1, 5), (2, 2), (3, 2), (4, 2), (6, 3), (7, 3)] {
        let mut items = Vec::new();
        for _ in 0..count {
            let mut pen = drawing_fixture::pen((clock % 4) as u8);
            pen.extend([0x6f, slot]);
            write_var(&mut pen, clock);
            let mut row = vec![0x1f, 0, 11, 0x2f, slot];
            write_var(&mut row, clock);
            row.extend([0x3f, if clock == FIRST { 1 } else { slot }]);
            write_var(&mut row, if clock == FIRST { 54_691 } else { clock - 1 });
            row.extend([0x4f, 0, 0, 0x54, 0, 0, 0, 0, 0x6c]);
            row.extend((pen.len() as u32).to_le_bytes());
            row.extend(pen);
            page.extend((row.len() as u32).to_le_bytes());
            page.extend([0, 0, 2, 5]);
            page.extend(row);
            items.push(json!({"authorUuid":ink::uuid_string(AUTHOR),"clock":clock}));
            clock += 1;
        }
        rendered.push(json!({"partKey":format!("glyph:{glyph}"),"contentHash":"a","items":items}));
    }
    let paragraph = json!({"type":"paragraph","content":[{"type":"text","text":"Hello 24"}]});
    sheet["shapes"].as_array_mut().unwrap().push(json!({
        "shapeId":format!("shape:paste-{index}"),"kind":"text","coordinateSpace":"page",
        "props":{"color":"black","size":"m","w":104.765625,"font":"draw","textAlign":"middle",
          "autoSize":true,"scale":1,"richText":{"type":"doc","content":[paragraph]}},
        "x":1,"y":index,"rotation":0,"version":{"actor":"writer","ts":index+1},
        "state":"live","renderRevision":"a","rendered":rendered
    }));
    Ok((page, sheet.to_string().into_bytes()))
}

fn next_edit(log: &Log, index: u64) -> R<Batch> {
    let (page, sheet) = proposal(log, EDITED, index)?;
    let mut edit = Batch::default();
    for (key, after) in [(EDITED, page), (SHEET, sheet)] {
        edit.put(
            key.into(),
            log.read("", key, |_| Err(MISSING))?,
            Some(after),
        )?;
    }
    Ok(edit)
}

#[test]
fn a_new_drawing_is_signed_from_its_new_pens_only() -> R<()> {
    let mut log = Log::new(Vault::new(&[1; 16], &[2; 32])?);
    save(&mut log, &[(EDITED, MAKO)])?;
    paste(&mut log, 0)?;
    for i in 1..=2 {
        let mut batch = next_edit(&log, i)?;
        // An older writer puts the pens at EOF. The current writer inserts
        // them at the physical layer boundary used by the signed reader.
        if i == 2 {
            let mut writer = log.clone();
            paste(&mut writer, i)?;
            batch.entries.get_mut(EDITED).unwrap().1 = Some(full(&writer).page().to_vec());
        }
        let ctx = WriteContext::new(&[7; 32], i + 2, log.clock(), i + 2, 0);
        ink::PEN_READS.set(0);
        ink::LINE_PROJECTIONS.set(0);
        let packet = log.prepare(ctx, "edit", batch.clone())?;
        let reads = ink::PEN_READS.get();
        let projected = ink::LINE_PROJECTIONS.get();
        let mut control = log.clone();
        std::sync::Arc::make_mut(control.cache.get_mut().get_mut(EDITED).unwrap()).emitted = None;
        ink::PEN_READS.set(0);
        let ordinary = control.prepare(ctx, "edit", batch)?;
        assert!(ink::PEN_READS.get() > 3_287);
        let body = |p: &Package| wire::encode(&p.save.open(&log.vault, &p.objects)?.1);
        assert_eq!(body(&packet)?, body(&ordinary)?);
        assert!(log.receive(&packet.save, &packet.objects)?);
        check(&log, &full(&log), 0..i + 1)?;
        assert_eq!((reads, projected), (22, 0));
    }
    Ok(())
}

#[test]
fn loading_a_page_during_commit_cannot_certify_a_stale_journal(
) -> Result<(), Box<dyn std::error::Error>> {
    let vault = Vault::new(&[1; 16], &[2; 32])?;
    let mut source = Log::new(vault.clone());
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("receiver");
    std::fs::create_dir(&root)?;
    let mut receiver = Journal::open(&root, vault.clone())?;
    let page = EDITED.strip_suffix("/ink").unwrap();
    for packet in [
        save(&mut source, &[(EDITED, MAKO)])?,
        paste(&mut source, 0)?,
    ] {
        receiver.receive(&packet.save, &packet.objects)?;
    }
    receiver.log().warm_page_projection(page);
    let bytes = receiver.read("", EDITED)?.unwrap();
    let digest = Sha256::digest(&bytes).into();
    assert_eq!(
        receiver.log().page_export(EDITED).map(|e| e.digest),
        Some(digest)
    );
    let switched = dir.path().join("moved");
    std::fs::rename(&root, &switched)?;
    assert!(receiver.check_page("", page).is_err());
    std::fs::rename(&switched, &root)?;
    receiver.check_page("", page)?;
    let next = paste(&mut source, 1)?;
    receiver.receive(&next.save, &next.objects)?;
    assert_ne!(
        receiver.log().page_export(EDITED).map(|e| e.digest),
        Some(digest)
    );
    receiver.log().warm_page_projection(page);
    let after = full(&source);
    assert_eq!(
        receiver.log().page_export(EDITED).map(|e| e.digest),
        Some(Sha256::digest(after.page()).into())
    );
    drop(receiver);
    let cold = Journal::open(&root, vault)?;
    assert!(cold.log().page_export(EDITED).map(|e| e.digest).is_none());
    cold.check_page("", page)?;
    check(cold.log(), &after, 0..2)?;
    Ok(())
}

// Replay every signed contribution without consulting the current projection.
// Equality includes hidden move and erase evidence absent from the .rm export.
fn full(log: &Log) -> ink::NativeCheckpoint {
    let edits: Vec<_> = log.paths[EDITED]
        .values()
        .map(|row| match &row.data {
            Change::Native(edit) => edit,
            _ => panic!("expected a direct native row"),
        })
        .collect();
    ink::apply_borrowed(None, &edits).unwrap()
}

fn check(log: &Log, expected: &ink::NativeCheckpoint, labels: std::ops::Range<u64>) -> R<()> {
    assert!(log.pending().is_empty());
    assert!(matches!(log.view(EDITED, None)?, delta::Cached::Page(cp) if &cp == expected));
    assert!(log.read("", EDITED, |_| Err(MISSING))?.unwrap() == expected.delivery_bytes().as_ref());
    let bytes = log.read("", SHEET, |_| Err(MISSING))?.unwrap();
    let sheet = crate::overlay::Overlay::read(Some(&bytes)).unwrap();
    assert_eq!(sheet.shapes.len() as u64, labels.end - labels.start);
    for i in labels {
        let name = format!("shape:paste-{i}");
        let shape = sheet.shapes.iter().find(|s| s.id == name).unwrap();
        let mut ids = vec![];
        shape
            .projections(|id| {
                ids.push(id);
                true
            })
            .unwrap();
        let start = FIRST + 22 * i;
        assert!(ids.into_iter().eq((start..start + 22).map(|c| (AUTHOR, c))));
    }
    Ok(())
}

#[test]
fn resuming_a_complete_page_path_and_reading_another_key_preserves_the_append(
) -> Result<(), Box<dyn std::error::Error>> {
    let vault = Vault::new(&[1; 16], &[2; 32])?;
    let mut source = Log::new(vault.clone());
    save(&mut source, &[(EDITED, MAKO), (OTHER, MAKO)])?;
    paste(&mut source, 0)?;
    paste_on(&mut source, OTHER, 0)?;
    let (index, objects) = source.checkpoint(&[7; 32], 0)?;
    let mut resumed = Log::new(vault);
    resumed.resume(&index.id, &objects)?;
    assert!(resumed.prefix.is_some() && resumed.base(EDITED).is_none());
    check(&resumed, &full(&source), 0..1)?;
    let packet = paste(&mut source, 1)?;
    ink::EXTENDED_PENS.set(0);
    assert!(resumed.receive(&packet.save, &packet.objects)?);
    // A background read of a sibling key cannot borrow or consume this page.
    resumed.cache.get_mut().remove(OTHER);
    assert!(
        resumed.read("", OTHER, |_| Err(MISSING))?.unwrap()
            == source.read("", OTHER, |_| Err(MISSING))?.unwrap()
    );
    check(&resumed, &full(&source), 0..2)?;
    assert_eq!(ink::EXTENDED_PENS.get(), 22);
    Ok(())
}

#[test]
fn signed_mako_pastes_extend_only_the_current_tail_and_survive_replay(
) -> Result<(), Box<dyn std::error::Error>> {
    let vault = Vault::new(&[1; 16], &[2; 32])?;
    let mut source = Log::new(vault.clone());
    let seed = save(&mut source, &[(EDITED, MAKO)])?;
    let first = paste(&mut source, 0)?;
    let pin = source.pin();
    let opening = source.read("", EDITED, |_| Err(MISSING))?.unwrap();
    let old = ink::edit_lines(MAKO).unwrap();
    let mut anchored: Vec<_> = old
        .iter()
        .filter_map(|(&id, (_, _, a))| a.is_some().then_some(id))
        .collect();
    anchored.sort_unstable();
    let (keep, remove) = (anchored[0], anchored[1]);

    // A different writer saves an erase after paste 1. Hold it until after
    // paste 3, so the missing contribution lands inside the proved prefix.
    let mut erased = opening.clone();
    ink::retire_lines(&mut erased, [remove].into()).unwrap();
    let mut batch = Batch::default();
    batch.put(EDITED.into(), Some(opening.clone()), Some(erased))?;
    let late = source.prepare(WriteContext::new(&[9; 32], 1, (0, 0), 2, 0), "edit", batch)?;
    let second = paste(&mut source, 1)?;
    let third = paste(&mut source, 2)?;
    let dir = tempfile::tempdir()?;
    let open = || Journal::open(dir.path(), vault.clone());
    let mut receiver = open()?;
    for packet in [&seed, &first] {
        receiver.receive(&packet.save, &packet.objects)?;
    }
    let page = EDITED.strip_suffix("/ink").unwrap();
    receiver.check_page("", page)?;
    let mut extended = Vec::new();
    for (i, packet) in [(2, &second), (3, &third)] {
        ink::EXTENDED_PENS.set(0);
        receiver.receive(&packet.save, &packet.objects)?;
        receiver.check_page("", page)?;
        extended.push(ink::EXTENDED_PENS.get());
        let cp = full(receiver.log());
        check(receiver.log(), &cp, 0..i)?;
        let live = ink::edit_lines(cp.page()).unwrap();
        assert_eq!(live.len(), old.len() + 22 * i as usize);
        assert!(old.iter().all(|(id, line)| live.get(id) == Some(line)));
        let cache = receiver.log().cache.borrow();
        let runs = &cache[EDITED].emitted.as_ref().unwrap().runs;
        assert!(runs.windows(2).all(|w| w[0].last < w[1].first));
        assert_eq!(
            runs.iter().map(|r| r.last.1 - r.first.1 + 1).sum::<u64>(),
            live.len() as u64
        );
        for (id, (_, parent, _)) in &live {
            let run = runs[runs.partition_point(|r| r.last < *id)];
            assert!(run.first <= *id && run.first.0 == run.last.0 && run.parent == *parent);
        }
    }
    assert!(source.read(&pin, EDITED, |_| Err(MISSING))?.unwrap() == opening);
    // Restart directly from the incremental sequence, before a fallback can
    // repair an incorrect cached selection. A retransmission is idempotent.
    drop(receiver);
    let mut cold = open()?;
    cold.receive(&third.save, &third.objects)?;
    check(cold.log(), &full(&source), 0..3)?;
    assert!(cold.read(&first.save.commitment, EDITED)?.unwrap() == opening);
    ink::EXTENDED_PENS.set(0);
    cold.receive(&late.save, &late.objects)?;
    cold.check_page("", page)?;
    assert_eq!(ink::EXTENDED_PENS.get(), 0);
    assert!(source.receive(&late.save, &late.objects)?);
    assert!(source.ids[&first.save.commitment] < source.ids[&late.save.commitment]);
    assert!(source.ids[&late.save.commitment] < source.ids[&second.save.commitment]);
    let merged = full(&source);
    let live = ink::edit_lines(merged.page()).unwrap();
    assert_eq!(live.get(&keep), old.get(&keep));
    assert!(!live.contains_key(&remove));
    check(cold.log(), &merged, 0..3)?;
    let mut reversed = Log::new(vault.clone());
    for packet in [&third, &second, &late, &first] {
        assert!(reversed.receive(&packet.save, &packet.objects)?);
    }
    assert!(reversed.read("", EDITED, |_| Err(MISSING)).is_err());
    assert!(reversed.receive(&seed.save, &seed.objects)?);
    check(&reversed, &merged, 0..3)?;

    // Delete the first complete label natively, leaving both later labels.
    let mut after = merged.page().to_vec();
    ink::retire_lines(
        &mut after,
        (FIRST..FIRST + 22).map(|c| (AUTHOR, c)).collect(),
    )
    .unwrap();
    let mut deletion = Batch::default();
    deletion.put(EDITED.into(), Some(merged.page().to_vec()), Some(after))?;
    let erase = source.prepare(
        WriteContext::new(&[9; 32], 2, source.clock(), 5, 0),
        "edit",
        deletion,
    )?;
    assert!(source.receive(&erase.save, &erase.objects)?);
    ink::EXTENDED_PENS.set(0);
    cold.receive(&erase.save, &erase.objects)?;
    cold.check_page("", page)?;
    assert_eq!(ink::EXTENDED_PENS.get(), 0);
    let expected = full(&source);
    let remaining = ink::edit_lines(expected.page()).unwrap();
    assert_eq!(remaining.len() + 22, live.len());
    for (id, line) in &live {
        if id.0 == AUTHOR && (FIRST..FIRST + 22).contains(&id.1) {
            assert!(!remaining.contains_key(id));
        } else {
            assert!(remaining.get(id) == Some(line));
        }
    }
    check(cold.log(), &expected, 1..3)?;
    assert!(reversed.receive(&erase.save, &erase.objects)?);
    check(&reversed, &expected, 1..3)?;
    assert!(cold.read(&first.save.commitment, EDITED)?.unwrap() == opening);
    // Keep this last so a control build also runs all semantic checks.
    assert_eq!(extended, [22, 22], "warm pastes rejoined the old page");
    Ok(())
}
