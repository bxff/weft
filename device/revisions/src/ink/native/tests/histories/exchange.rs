//! Send both complete tablet observations through the real signed log.
//! A relay can deliver either writer first. Drop all local state after
//! receiving one writer, then try the other writer and a duplicate.
use super::*;
use crate::log::{Batch, Log, Package, WriteContext};
use crate::Vault;

const INK: &str = "11111111-1111-1111-1111-111111111111/ink";
const PHOTO: &str = "11111111-1111-1111-1111-111111111111/de000000-0000-4000-a000-000000000001.png";
type Result<T> = std::result::Result<T, &'static str>;

fn save(log: &Log, writer: u8, old: Option<&[u8]>, page: &[u8]) -> Result<Package> {
    let mut batch = Batch::default();
    batch.put(INK.into(), old.map(<[u8]>::to_vec), Some(page.to_vec()))?;
    if old.is_none()
        && !crate::ink::images(page)
            .ok_or("unreadable photo registry")?
            .is_empty()
    {
        batch.put(PHOTO.into(), None, Some(photo_png()))?;
    }
    log.prepare(
        WriteContext::new(
            &[writer; 32],
            1,
            (0, 0),
            if old.is_some() { 2 } else { 1 },
            0,
        ),
        "edit",
        batch,
    )
}

fn receive(log: &mut Log, package: &Package) -> Result<()> {
    log.receive(&package.save, &package.objects)?;
    Ok(())
}

fn page(log: &Log) -> Result<Vec<u8>> {
    log.read("", INK, |_| Err("unexpected external page"))?
        .ok_or("no ink after delivery")
}

pub(super) fn check(inputs: [&[u8]; 2], expected: &[u8]) -> Result<()> {
    check_from(&Scene::shared().file(false), inputs, expected)
}

pub(super) fn check_from(input: &[u8], inputs: [&[u8]; 2], expected: &[u8]) -> Result<()> {
    let vault = Vault::new(&[61; 16], &[62; 32])?;
    let mut base = Log::new(vault.clone());
    let photos = crate::ink::images(input).ok_or("missing input registry")?;
    let asset = (!photos.is_empty()).then(photo_png);
    let first = save(&base, 1, None, input)?;
    receive(&mut base, &first)?;
    let before = page(&base)?;
    if before != input {
        return Err("the initial signed save changed the original bytes");
    }
    let make = |(i, bytes): (usize, &[u8])| {
        if native_hash(&before).ok_or("base hash")? == native_hash(bytes).ok_or("input hash")? {
            return Ok(None);
        }
        save(&base, 2 + i as u8, Some(&before), bytes).map(Some)
    };
    let messages = [make((0, inputs[0]))?, make((1, inputs[1]))?];
    // A single untouched native save keeps its exact wire bytes. Even
    // when writer slots normalize alike, a no-op must not rewrite them.
    let expected = if messages.iter().all(Option::is_none) {
        if reopen(input)?.page() != expected {
            return Err("an untouched file was rewritten");
        }
        input
    } else {
        expected
    };
    let saves: Vec<_> = std::iter::once(&first)
        .chain(messages.iter().flatten())
        .collect();
    let mut reference = None;
    for [a, b] in [[0, 1], [1, 0]] {
        let mut live = Log::new(vault.clone());
        receive(&mut live, &first)?;
        if let Some(left) = &messages[a] {
            receive(&mut live, left)?;
        }
        let (cp, objects) = live.checkpoint(&[9; 32], 0)?;
        let mut resumed = Log::new(vault.clone());
        resumed.resume(&cp.id, &objects)?;
        if resumed.state_hash()? != live.state_hash()? || page(&live)? != page(&resumed)? {
            return Err("intermediate checkpoint changed the page");
        }
        for peer in [&mut live, &mut resumed] {
            if let Some(right) = &messages[b] {
                receive(peer, right)?;
            }
            let state = (peer.state_hash()?, peer.tag());
            if peer.read("", PHOTO, |_| Err("unexpected external asset"))? != asset
                || crate::ink::images(expected).as_ref() != Some(&photos)
            {
                return Err("lost photo bytes or changed registry");
            }
            if page(peer)? != expected {
                return Err("encrypted history changed the page");
            }
            if reference.get_or_insert(state.clone()) != &state {
                return Err("delivery order changed the state or version");
            }
            if !peer.pending().is_empty()
                || peer.versions().len() != saves.len()
                || saves.iter().any(|s| !peer.contains(&s.save.commitment))
            {
                return Err("signed saves do not match the delivered observations");
            }
            for retry in &saves {
                if peer.receive(&retry.save, &retry.objects)? {
                    return Err("duplicate delivery counted as a new save");
                }
            }
            if state != (peer.state_hash()?, peer.tag()) || page(peer)? != expected {
                return Err("duplicate delivery changed the result");
            }
        }
    }
    Ok(())
}

// Independent peers can report the two moves and the offline erase in
// any order. The relay keeps their original signed save identities.
pub(super) fn report_erase(
    inputs: [&[u8]; 3],
    expected: &[u8],
    returns: &[(Vec<u8>, Scene)],
) -> Result<()> {
    let vault = Vault::new(&[61; 16], &[62; 32])?;
    let mut base = Log::new(vault.clone());
    let input = Scene::shared().file(false);
    let first = save(&base, 1, None, &input)?;
    receive(&mut base, &first)?;
    let before = page(&base)?;
    let observations = [
        save(&base, 2, Some(&before), inputs[0])?,
        save(&base, 3, Some(&before), inputs[1])?,
        save(&base, 4, Some(&before), inputs[2])?,
    ];
    let mut reference = None;
    let mut reports = Vec::new();
    for [a, b, c] in super::overlap::ORDERS {
        let mut prior = Log::new(vault.clone());
        for report in [&first, &observations[a], &observations[b]] {
            receive(&mut prior, report)?;
        }
        let (cp, objects) = prior.checkpoint(&[9; 32], 0)?;
        let mut resumed = Log::new(vault.clone());
        resumed.resume(&cp.id, &objects)?;
        for peer in [&mut prior, &mut resumed] {
            receive(peer, &observations[c])?;
            let state = (peer.state_hash()?, peer.tag());
            if page(peer)? != expected || reference.get_or_insert(state.clone()) != &state {
                return Err("erased movement changed with delivery order");
            }
        }
        if returns.is_empty() {
            continue;
        }
        // One tablet still has the original page. Another has installed
        // the cleared result. Sign each report once, then give those exact
        // bytes to every delivery order and both checkpoint positions.
        if reports.is_empty() {
            for (raw, model) in returns {
                for (kind, sender) in [("stock", &base), ("tablet", &prior)] {
                    let mut batch = Batch::default();
                    batch.put(INK.into(), Some(page(sender)?), Some(raw.clone()))?;
                    let package = sender
                        .prepare_if_changed_at(
                            WriteContext::new(&[5; 32], 1, (0, 0), 3, 0),
                            kind,
                            batch,
                            &sender.have(),
                        )?
                        .ok_or("tablet observation skipped")?;
                    reports.push((package, model, None));
                }
            }
        }
        let (all, objects) = prior.checkpoint(&[9; 32], 0)?;
        let mut complete = Log::new(vault.clone());
        complete.resume(&all.id, &objects)?;
        for (package, model, agreed) in &mut reports {
            let mut check = |mut peer: Log| -> Result<()> {
                let installed = page(&peer)?;
                model.check(&installed)?;
                let state = (installed, peer.state_hash()?, peer.tag());
                if agreed.get_or_insert(state.clone()) != &state {
                    return Err("returned tablet page changed with checkpoint or delivery order");
                }
                let versions = peer.versions();
                if versions.len() != 5
                    || !versions.contains(&package.save.commitment)
                    || !versions.contains(&first.save.commitment)
                    || observations
                        .iter()
                        .any(|input| !versions.contains(&input.save.commitment))
                {
                    return Err("lost one of the signed observations");
                }
                if peer.receive(&package.save, &package.objects)?
                    || (page(&peer)?, peer.state_hash()?, peer.tag()) != state
                {
                    return Err("repeated tablet report changed the result");
                }
                Ok(())
            };
            for (i, source) in [&prior, &resumed, &complete].into_iter().enumerate() {
                let mut peer = source.clone();
                receive(&mut peer, package)?;
                if i == 0 {
                    let (cp, objects) = peer.checkpoint(&[9; 32], 0)?;
                    let mut reopened = Log::new(vault.clone());
                    reopened.resume(&cp.id, &objects)?;
                    check(reopened)?;
                }
                check(peer)?;
            }
            // The fourth report can also reach a new reader before some or
            // all of its inputs. Insert it in each remaining delivery slot.
            for slot in 0..3 {
                let mut peer = base.clone();
                for (i, input) in [a, b, c].into_iter().enumerate() {
                    if i == slot {
                        receive(&mut peer, package)?;
                    }
                    receive(&mut peer, &observations[input])?;
                }
                check(peer)?;
            }
        }
    }
    Ok(())
}

// The log accepts a signed observation even when the page cannot yet be
// installed. A checkpoint must not silently resolve a payload disagreement.
pub(super) fn dispute(inputs: [&[u8]; 3], erased: &[u8]) -> Result<()> {
    let vault = Vault::new(&[61; 16], &[62; 32])?;
    let mut base = Log::new(vault.clone());
    let first = save(&base, 1, None, &Scene::shared().file(false))?;
    receive(&mut base, &first)?;
    let before = page(&base)?;
    let mut live = base.clone();
    for (index, file) in inputs[..2].iter().enumerate() {
        receive(
            &mut live,
            &save(&base, 2 + index as u8, Some(&before), file)?,
        )?;
    }
    let (cp, objects) = live.checkpoint(&[9; 32], 0)?;
    let mut resumed = Log::new(vault);
    resumed.resume(&cp.id, &objects)?;
    let variant = save(&base, 4, Some(&before), inputs[2])?;
    let undo = save(&base, 5, Some(&before), erased)?;
    for peer in [&mut live, &mut resumed] {
        receive(peer, &variant)?;
        assert!(peer.contains(&variant.save.commitment));
        assert!(page(peer).is_err());
        receive(peer, &undo)?;
    }
    assert_eq!(page(&live)?, page(&resumed)?);
    assert_eq!(live.state_hash()?, resumed.state_hash()?);
    Ok(())
}

pub(in super::super) fn retired(initial: &[u8], inputs: [&[u8]; 4]) -> Result<()> {
    let vault = Vault::new(&[61; 16], &[62; 32])?;
    let mut base = Log::new(vault.clone());
    let first = save(&base, 1, None, initial)?;
    receive(&mut base, &first)?;
    let before = page(&base)?;
    let packages = inputs
        .iter()
        .enumerate()
        .map(|(i, file)| save(&base, 2 + i as u8, Some(&before), file))
        .collect::<Result<Vec<_>>>()?;
    for at in [2, 3] {
        let mut live = base.clone();
        for edit in &packages[..at] {
            receive(&mut live, edit)?;
        }
        let (checkpoint, objects) = live.checkpoint(&[9; 32], 0)?;
        let mut resumed = Log::new(vault.clone());
        resumed.resume(&checkpoint.id, &objects)?;
        assert_eq!(page(&resumed)?, page(&live)?);
        for peer in [&mut live, &mut resumed] {
            for edit in &packages[at..] {
                receive(peer, edit)?;
            }
            assert_eq!(peer.versions().len(), 5);
            assert!(page(peer).is_err() && peer.state_hash().is_err());
        }
        assert_eq!(live.versions(), resumed.versions());
    }
    Ok(())
}
