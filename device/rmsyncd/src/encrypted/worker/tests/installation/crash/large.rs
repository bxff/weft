use super::*;

// Copy a recorded V6 pen into the same layer at a new vertical offset.
// Preserve every sample channel and the native writer's default stamp.
fn append(page: &mut Vec<u8>, pen: &[u8], slot: u8, clock: u64, dy: f32) {
    let mut row = vec![0x1f, 0, 11, 0x2f, slot];
    codec::write_var(&mut row, clock);
    row.extend([0x3f, slot]);
    codec::write_var(&mut row, clock - 1);
    row.extend([0x4f, 0, 0, 0x54, 0, 0, 0, 0, 0x6c]);
    row.extend((pen.len() as u32 + 3).to_le_bytes());
    let points = row.len() + 30;
    row.extend(pen);
    for point in row[points..].chunks_exact_mut(14) {
        let y = f32::from_le_bytes(point[4..8].try_into().unwrap());
        point[4..8].copy_from_slice(&(y + dy).to_le_bytes());
    }
    row.extend([0x6f, 0, 1]);
    page.extend((row.len() as u32).to_le_bytes());
    page.extend([0, 1, 2, 5]);
    page.extend(row);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn large_page_stages_one_pen_privately_and_recovers_a_later_save_offline() -> io::Result<()> {
    let cuts = recordings();
    let recording = drawing(cuts[13]);
    let pens = &recording.pens[drawing(cuts[0]).pens.len()..];
    let mut remote = cuts[0].to_vec();
    let mut clock = 68;
    // Build a long notebook page, reserving two distinct strokes for the
    // incoming edit and the unreported local save after publication.
    for line in 0..300 {
        for &(pen, _) in &pens[..11] {
            clock += 1;
            append(&mut remote, pen, 1, clock, 40.0 * line as f32);
        }
    }
    let prior = ink::native_apply(None, &[ink::native_changes(None, &remote).unwrap()]).unwrap();
    append(&mut remote, pens[11].0, 1, clock + 1, 0.0);
    let f = Fixture::with_install("notebook", prior.page(), &remote, None)?;
    assert!(prior.page().len() > 2 << 20 && f.projection.len() > 2 << 20);
    assert!(drawing(&f.projection) == drawing(&remote));
    let root = f._temp.path().canonicalize()?;
    let page = f.page();
    let index = root.join("native/.tree");
    fs::write(&index, tree(prior.page()))?;
    let key = format!("{PAGE}/ink");
    let (pending, saves) = {
        let log = f.book.journal.lock().unwrap();
        (
            log.delivery(WRITER, false)?.unwrap(),
            log.ids().cloned().collect::<Vec<_>>(),
        )
    };
    assert_eq!(pending.keys, [key.clone()]);
    drop(f.book);

    // Exit the real worker after staging and before any publication.
    // The serial fallback has a receipt at this cut but no private page.
    let path = format!("{DOC}/{PAGE}.rm");
    interrupt(&root, "stage", &[&path]).await?;
    assert!(fs::read(&page)? == prior.page());
    assert_eq!(fs::read(&index)?, tree(prior.page()));
    assert!(open(&root)?.delivery(WRITER, true)?.as_ref() == Some(&pending));
    let mut temps = fs::read_dir(page.parent().unwrap())?
        .map(|entry| entry.unwrap().path())
        .filter(|p| {
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(crate::store::DURABLE_TEMP_PREFIX)
        });
    let temp = temps.next().expect("large page was not privately staged");
    assert!(temps.next().is_none() && fs::read(temp)? == f.projection);

    // A second process publishes the page, then exits with the old index.
    // Save one real pen with the installed author's current file-local slot.
    interrupt(&root, "before-index", &[&path]).await?;
    let mut saved = fs::read(&page)?;
    assert!(saved == f.projection);
    let mut rows = saved.strip_prefix(codec::HEADER).unwrap();
    let mut last = None;
    while !rows.is_empty() {
        last = Some(codec::read_frame(&mut rows).unwrap());
    }
    let mut id = last
        .unwrap()
        .payload
        .strip_prefix(&[0x1f, 0, 11, 0x2f])
        .unwrap();
    let (slot, n) = codec::read_id(&mut id).unwrap();
    assert_eq!(n, clock + 1);
    append(&mut saved, pens[12].0, slot.try_into().unwrap(), n + 1, 0.0);
    fs::write(page.with_extension("rm.tmp"), &saved)?;
    fs::rename(&page, page.with_extension("rm.backup"))?;
    finish_stock_save(&page)?;
    assert_eq!(fs::read(&index)?, tree(prior.page()));
    assert!(open(&root)?.delivery(WRITER, true)?.as_ref() == Some(&pending));

    let mut captured = None;
    for _ in 0..2 {
        advance(&root, None).await?;
        let log = open(&root)?;
        assert!(log.delivery(WRITER, true)?.is_none());
        assert!(log.ids().take(saves.len()).eq(&saves));
        assert_eq!(log.ids().len(), saves.len() + 1);
        let id = log.ids().last().unwrap();
        assert_eq!(&*captured.get_or_insert_with(|| id.clone()), id);
        assert_eq!(log.log().kind(id), Some("tablet"));
        assert!(log.verify_entry(&log.head(WRITER).unwrap(), &key, &saved)?);
        assert!(drawing(&log.read("", &key)?.unwrap()) == drawing(&saved));
        assert!(fs::read(&page)? == saved);
        assert_eq!(fs::read(&index)?, tree(&saved));
    }
    Ok(())
}
