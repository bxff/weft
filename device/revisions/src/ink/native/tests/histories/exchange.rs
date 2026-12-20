//! Send both complete tablet observations through the real signed log.
//! A relay can deliver either writer first. Drop all local state after
//! receiving one writer, then try the other writer and a duplicate.
use super::*;
use crate::log::{Batch, Log, Package, WriteContext};
use crate::Vault;

const INK: &str = "11111111-1111-1111-1111-111111111111/ink";
type Result<T> = std::result::Result<T, &'static str>;

fn save(log: &Log, writer: u8, old: Option<&[u8]>, page: &[u8]) -> Result<Package> {
    let mut batch = Batch::default();
    batch.put(INK.into(), old.map(<[u8]>::to_vec), Some(page.to_vec()))?;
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
    let vault = Vault::new(&[61; 16], &[62; 32])?;
    let mut base = Log::new(vault.clone());
    let input = Scene::shared().file(false);
    let first = save(&base, 1, None, &input)?;
    receive(&mut base, &first)?;
    let before = page(&base)?;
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
        if before != input || reopen(&input)?.page() != expected {
            return Err("an untouched file was rewritten");
        }
        &input
    } else {
        expected
    };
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
            if page(peer)? != expected {
                return Err("encrypted history changed the page");
            }
            if reference.get_or_insert(state.clone()) != &state {
                return Err("delivery order changed the state or version");
            }
            for retry in messages.iter().flatten() {
                receive(peer, retry)?;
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
pub(super) fn report_erase(inputs: [&[u8]; 3], expected: &[u8]) -> Result<()> {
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
    }
    Ok(())
}
