use super::*;
use crate::ink::native::tests::photo;

fn draw(page: &[u8], mut left: Key, clocks: std::ops::RangeInclusive<u64>) -> Vec<u8> {
    let mut w = Writer {
        data: page.to_vec(),
        ..Default::default()
    };
    for c in clocks {
        stroke(&mut w, (2, c), left, 3, false);
        left = (2, c);
    }
    w.data
}

// One newline at 18. Only the paragraph style mentions 41, so inspecting
// either the last mark or the end of the text run would reuse a clock.
fn heading(before: &[u8]) -> Vec<u8> {
    let mut w = Writer {
        data: before.to_vec(),
        ..Default::default()
    };
    w.frame(&[0, 1, 1, 7], |w| {
        w.key(0x1f, END);
        w.sub(0x2c, |w| {
            w.sub(0x1c, |w| {
                w.sub(0x1c, |w| {
                    w.var(1);
                    w.sub(0x0c, |w| {
                        Links {
                            id: (2, 18),
                            left: END,
                            right: END,
                            deleted: 0,
                        }
                        .write(w);
                        w.sub(0x6c, |w| w.data.extend([1, 1, b'\n']));
                    });
                });
            });
            w.sub(0x2c, |w| {
                w.sub(0x1c, |w| {
                    w.var(1);
                    w.key(0, (2, 18));
                    w.key(0x1f, (2, 41));
                    w.sub(0x2c, |w| w.data.extend([17, 2]));
                });
            });
        });
        w.sub(0x3c, |w| w.data.extend([0; 16]));
        w.data.push(0x44);
        w.data.extend(710f32.to_le_bytes());
    });
    w.data
}

#[test]
fn a_style_stamp_reserves_clocks_after_every_new_pen_is_erased() -> Result<(), &'static str> {
    use crate::log::{Batch, Log, WriteContext};
    const INK: &str = "11111111-1111-4111-8111-111111111111/ink";
    let base = draw(&blank(&[[1; 16], [2; 16]]).data, END, 14..=15);
    let text = heading(&base);
    let mut history = vec![
        native_changes(None, &base).unwrap(),
        native_changes(Some(&base), &text).unwrap(),
    ];
    let (mut page, mut proof) = joined(&history.iter().collect::<Vec<_>>());
    assert_eq!(page.max_clock(), 41);
    assert_eq!(read(page.page()).items.last().unwrap().0, &(2, 15));
    for (left, id) in [((2, 41), 42), ((2, 15), 16), ((2, 15), 19), ((2, 15), 43)] {
        let wrong = draw(page.page(), left, id..=id);
        assert!(proof.capture_pens(page.page(), &wrong).is_none());
        let bad = native_changes(Some(page.page()), &wrong).unwrap();
        assert!(proof
            .clone()
            .extend(page.clone(), &[&history[0], &history[1], &bad])
            .is_none());
    }

    let vault = crate::Vault::new(&[1; 16], &[2; 32])?;
    let mut sender = Log::new(vault.clone());
    let mut packets = Vec::new();
    let current = |log: &Log| log.read("", INK, |_| Err("external ink"));
    let mut send = |bytes: &[u8]| -> Result<Vec<u8>, &'static str> {
        let seq = packets.len() as u64 + 1;
        let mut batch = Batch::default();
        batch.put(INK.into(), current(&sender)?, Some(bytes.to_vec()))?;
        if seq == 1 {
            batch.put(
                INK.replace("/ink", "/overlay"),
                None,
                Some(br#"{"shapes":[]}"#.to_vec()),
            )?;
        }
        let ctx = WriteContext::new(&[7; 32], seq, sender.clock(), seq, 0);
        let packet = sender.prepare(ctx, "edit", batch)?;
        assert!(sender.receive(&packet.save, &packet.objects)?);
        packets.push(packet);
        Ok(current(&sender)?.unwrap())
    };
    send(&base)?;
    assert_eq!(send(&text)?, page.page());
    for step in 0..3 {
        let after = match step {
            0 => draw(page.page(), (2, 15), 42..=44),
            1 => {
                let mut erased = page.page().to_vec();
                retire_lines(&mut erased, (42..=44).map(|id| ([2; 16], id)).collect()).unwrap();
                erased
            }
            // The last explicit tomb remains the insertion origin.
            _ => draw(page.page(), (2, 44), 45..=46),
        };
        let (captured, pens) = proof.capture_pens(page.page(), &after).unwrap();
        assert_eq!(
            Some(&captured),
            native_changes(Some(page.page()), &after).as_ref()
        );
        assert!(pens.kept(([2; 16], 15)));
        for id in 16..=41 {
            let key = ([2; 16], id);
            assert!(!pens.kept(key) && !pens.added(key) && !pens.retired(key));
        }
        for id in 42..=44 {
            let key = ([2; 16], id);
            assert!(!pens.kept(key) && !pens.placed(key));
            assert_eq!(pens.added(key), step == 0);
            assert_eq!(pens.retired(key), step == 1);
        }
        let eager = native_apply(Some(&page), std::slice::from_ref(&captured)).unwrap();
        history.push(captured);
        (page, proof) = proof
            .extend(page, &history.iter().collect::<Vec<_>>())
            .unwrap();
        assert_eq!(page, eager);
        assert_eq!(page, native_apply(None, &history).unwrap());
        assert_eq!(page.max_clock(), if step == 2 { 46 } else { 44 });
        assert_eq!(send(&after)?, page.page());
    }
    let mut cold = Log::new(vault);
    for packet in packets.iter().rev() {
        assert!(cold.receive(&packet.save, &packet.objects)?);
    }
    assert_eq!(cold.state_hash()?, sender.state_hash()?);
    assert_eq!(current(&cold)?.unwrap(), page.page());
    Ok(())
}

#[test]
fn an_image_needs_its_own_live_parent_even_if_its_author_has_other_pens() {
    let names = [[1; 16], [2; 16]];
    let mut fields = Fields::default();
    fields.blank(&names, None);
    fields.layer((1., 4.), (0., 0.), false);
    let mut encoded = Fields::default();
    encode_page(&fields, &mut encoded).unwrap();
    let two = draw(&encoded.bytes, END, 14..=14);
    for attached in [false, true] {
        let base = rewrite(&two, |page| {
            page.items[&(2, 14)].parent = (1, 4);
            if !attached {
                // Keep the tree, layer and actual image. Omit only its
                // membership, without supplying a separate erase witness.
                page.items.shift_remove(&(0, 13)).unwrap();
                page.order.retain(|r| !matches!(r, Record::Item((0, 13))));
            }
        });
        let mut with_photo = base.clone();
        with_photo.extend_from_slice(photo().strip_prefix(blank(&names).data.as_slice()).unwrap());
        let seed = native_changes(None, &base).unwrap();
        let image = native_changes(Some(&base), &with_photo).unwrap();
        let (page, proof) = apply_with_runs(None, &[&seed, &image]).unwrap();
        let live = live_placements(page.page()).unwrap();
        assert!(live.contains(&([2; 16], 14)));
        assert_eq!(live.contains(&([2; 16], 15)), attached);
        assert_eq!(page.max_clock(), 15);
        let after = draw(page.page(), (2, 15), 16..=17);
        let edit = native_changes(Some(page.page()), &after).unwrap();
        let all = [&seed, &image, &edit];
        let full = apply_borrowed(None, &all).unwrap();
        assert_eq!(
            live_placements(full.page())
                .unwrap()
                .contains(&([2; 16], 16)),
            attached
        );
        if !attached {
            if let Some(proof) = proof {
                assert!(proof.capture_pens(page.page(), &after).is_none());
                assert!(proof.extend(page, &all).is_none());
            }
            continue;
        }
        let proof = proof.unwrap();
        let (captured, pens) = proof.capture_pens(page.page(), &after).unwrap();
        assert_eq!(edit, captured);
        assert!(pens.placed(([2; 16], 14)), "live non-owning target");
        assert!(!pens.kept(([2; 16], 14)), "owner is on a different layer");
        assert!(!pens.placed(([2; 16], 15)), "the image cannot act as a pen");
        assert!(pens.added(([2; 16], 16)));
        assert_eq!(proof.extend(page, &all).unwrap().0, full);
    }
}
