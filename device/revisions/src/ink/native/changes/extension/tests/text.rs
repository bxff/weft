use super::*;
use crate::ink::native::tests::photo;
use Token::*;

#[derive(Clone, Copy)]
enum Token {
    Literal(&'static str),
    Format(u32),
    Erased,
}

// Row IDs and links are in slot 2, except 0 for the boundary.
fn column(scene: &[u8], rows: &[(u64, u64, u64, Token)], style: (u64, u8)) -> Vec<u8> {
    let mut w = Writer {
        data: scene.to_vec(),
        ..Default::default()
    };
    let key = |n| if n == 0 { END } else { (2, n) };
    w.frame(&[0, 1, 1, 7], |w| {
        w.key(0x1f, END);
        w.sub(0x2c, |w| {
            w.sub(0x1c, |w| {
                w.sub(0x1c, |w| {
                    w.var(rows.len() as u64);
                    for &(id, left, right, token) in rows {
                        w.sub(12, |w| {
                            Links {
                                id: key(id),
                                left: key(left),
                                right: key(right),
                                deleted: matches!(token, Erased).into(),
                            }
                            .write(w);
                            match token {
                                Literal(s) => w.sub(0x6c, |w| {
                                    w.var(s.len() as u64);
                                    w.data.push(1);
                                    w.data.extend(s.as_bytes());
                                }),
                                Format(code) => w.sub(0x6c, |w| {
                                    w.data.extend([0, 1, 0x24]);
                                    w.data.extend(code.to_le_bytes());
                                }),
                                Erased => {}
                            }
                        });
                    }
                });
            });
            w.sub(0x2c, |w| {
                w.sub(0x1c, |w| {
                    w.var(1);
                    w.key(0, END);
                    w.key(0x1f, key(style.0));
                    w.sub(0x2c, |w| w.data.extend([17, style.1]));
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
fn text_after_photo_preserves_snapshot_order_and_the_next_pen_window() {
    let mut base = blank(&[[1; 16], [2; 16]]);
    stroke(&mut base, (1, 14), END, 3, false);
    let mut photo_page = Writer {
        data: photo(),
        ..Default::default()
    };
    stroke(&mut photo_page, (1, 14), END, 3, false);
    let scene = rewrite(&photo_page.data, |p| p.items[&(2, 15)].links.left = (1, 14));
    // The complete snapshot puts 22 before 21. Inserting ahead of that
    // tombstone must not turn the displayed order into another snapshot.
    let mut rows = vec![
        (20, 0, 0, Literal("A")),
        (22, 20, 21, Literal("B")),
        (21, 20, 0, Erased),
    ];
    let mut style = (23, 1);
    let seed = column(&base.data, &rows, style);
    let mut history = vec![
        native_changes(None, &seed).unwrap(),
        native_changes(Some(&seed), &column(&scene, &rows, style)).unwrap(),
    ];
    let (mut page, mut proof) = joined(&history.iter().collect::<Vec<_>>());
    let order = page.view.evidence.text.clone();
    assert_ne!(order, Default::default());
    for step in ["type", "bold", "paragraph", "unbold", "draw", "erase"] {
        match step {
            "type" => rows.insert(2, (24, 22, 21, Literal("🖋"))),
            "bold" => {
                rows.insert(2, (26, 22, 24, Format(1)));
                rows.insert(4, (27, 25, 21, Format(2)));
            }
            "paragraph" => style = (28, 2),
            "unbold" => {
                rows[2].3 = Erased;
                rows[4].3 = Erased;
            }
            _ => {}
        }
        let edit = match step {
            "draw" => append(page.page(), (2, 15), 29..=31),
            "erase" => {
                let mut after = page.page().to_vec();
                retire_lines(&mut after, HashSet::from([([2; 16], 30)])).unwrap();
                native_changes(Some(page.page()), &after).unwrap()
            }
            _ => native_changes(Some(page.page()), &column(&scene, &rows, style)).unwrap(),
        };
        assert!(!edit.is_empty(), "{step}");
        let eager = native_apply(Some(&page), std::slice::from_ref(&edit)).unwrap();
        history.push(edit);
        let all = history.iter().collect::<Vec<_>>();
        let (fresh, expected) = joined(&all);
        PEN_READS.set(0);
        (page, proof) = proof
            .extend(page, &all)
            .unwrap_or_else(|| panic!("replayed {step}"));
        if !matches!(step, "draw" | "erase") {
            assert_eq!(PEN_READS.get(), 0, "{step}");
        }
        assert_eq!(page, fresh, "{step}");
        assert_eq!(page, eager, "{step}");
        assert_eq!(page.view.evidence.text, order);
        assert_eq!(proof.runs, expected.runs);
        assert!(proof
            .runs
            .iter()
            .all(|r| r.last.0 != [2; 16] || r.first.1 >= 29));
    }
    assert_eq!(page.max_clock(), 31);
    let ink = live_lines(page.page()).unwrap();
    assert_eq!(ink.len(), 3);
    for id in [([1; 16], 14), ([2; 16], 29), ([2; 16], 31)] {
        assert!(ink.contains_key(&id));
    }
    assert!(live_placements(page.page())
        .unwrap()
        .contains(&([2; 16], 15)));
    history.reverse();
    assert_eq!(native_apply(None, &history).unwrap(), page);
}

#[test]
fn first_column_is_inserted_before_ink_only_with_a_proven_sparse_source() {
    let raw = blank(&[[1; 16], [2; 16]]).data;
    let seed = native_changes(None, &raw).unwrap();
    let ink = append(&raw, END, 14..=15);
    let (page, proof) = joined(&[&seed, &ink]);
    let create = |rows: &[_]| {
        native_changes(Some(page.page()), &column(page.page(), rows, (23, 1))).unwrap()
    };
    let text = create(&[(20, 0, 0, Literal("ABC"))]);
    let apply = |change: &NativeChange| proof.clone().extend(page.clone(), &[&seed, &ink, change]);
    let (actual, updated) = apply(&text).unwrap();
    let (fresh, expected) = joined(&[&seed, &ink, &text]);
    assert_eq!(actual, fresh);
    assert_eq!(updated.runs, expected.runs);
    let next = append(actual.page(), (2, 15), 24..=25);
    let all = [&seed, &ink, &text, &next];
    let (actual, updated) = updated.extend(actual, &all).unwrap();
    let (fresh, expected) = joined(&all);
    assert_eq!(actual, fresh);
    assert_eq!(updated.runs, expected.runs);

    let mut understated = text.clone();
    understated.records.evidence.clock = 22;
    assert!(apply(&understated).is_none());
    let mut extra = text.clone();
    extra.records.evidence.clock = 24;
    assert!(apply(&extra).is_none());
    let mut extended = text.clone();
    let start = proof.tail.as_ref().unwrap().prefix;
    extended.records.bytes[start + 4] = 1;
    extended.records.bytes.insert(start + 8, 42);
    assert!(apply(&extended).is_none());
    let mut relabeled = text.clone();
    let names = &mut relabeled.records.bytes[..start];
    let at = names.windows(16).position(|id| id == [2; 16]).unwrap();
    names[at..at + 16].fill(3);
    assert!(apply(&relabeled).is_none());
    let future = create(&[(19, 0, 20, Format(1)), (20, 0, 0, Literal("A"))]);
    assert!(apply(&future).is_none());
    let mut mixed = Writer {
        data: column(page.page(), &[(20, 0, 0, Literal("ABC"))], (23, 1)),
        ..Default::default()
    };
    stroke(&mut mixed, (2, 24), (2, 15), 3, false);
    let mixed = native_changes(Some(page.page()), &mixed.data).unwrap();
    assert!(apply_borrowed(None, &[&seed, &ink, &mixed]).is_some());
    assert!(apply(&mixed).is_none());
}

#[test]
fn shrinking_text_preserves_the_recent_pen_erase_and_next_insertion_origin() {
    let raw = blank(&[[1; 16], [2; 16]]).data;
    let seed = column(&raw, &[(20, 0, 0, Literal("A"))], (21, 1));
    let mut history = vec![
        native_changes(None, &seed).unwrap(),
        append(&seed, END, 22..=22),
    ];
    let (mut page, mut proof) = joined(&history.iter().collect::<Vec<_>>());
    for step in ["draw", "shrink", "erase", "append"] {
        let before = page.page();
        let edit = match step {
            "draw" => append(before, (2, 22), 23..=23),
            "shrink" => {
                let scene = rewrite(before, |p| {
                    p.text = None;
                    p.order.retain(|r| *r != Record::Text);
                });
                let after = column(&scene, &[(20, 0, 0, Erased)], (21, 1));
                native_changes(Some(before), &after).unwrap()
            }
            "erase" => {
                let mut after = before.to_vec();
                retire_lines(&mut after, HashSet::from([([2; 16], 23)])).unwrap();
                let (captured, pens) = proof.capture_pens(before, &after).unwrap();
                assert!(pens.retired(([2; 16], 23)));
                assert_eq!(captured, native_changes(Some(before), &after).unwrap());
                captured
            }
            _ => append(before, (2, 23), 24..=24),
        };
        let length = before.len();
        history.push(edit);
        let all = history.iter().collect::<Vec<_>>();
        (page, proof) = proof.extend(page, &all).unwrap_or_else(|| panic!("{step}"));
        let (fresh, expected) = joined(&all);
        assert_eq!(page, fresh, "{step}");
        assert_eq!(proof.runs, expected.runs, "{step}");
        if step == "shrink" {
            assert!(page.page().len() < length);
            assert_eq!(page.max_clock(), 23);
        }
    }
    history.reverse();
    assert_eq!(page, native_apply(None, &history).unwrap());
}

#[test]
fn splitting_a_live_literal_cannot_reuse_an_interior_pen_id() {
    let mut raw = blank(&[[1; 16], [2; 16]]);
    let old = [(20, 0, 0, Literal("ABC"))];
    let initial = column(&raw.data, &old, (23, 1));
    let seed = native_changes(None, &initial).unwrap();
    let pen = append(&initial, END, 21..=21);
    let (page, proof) = joined(&[&seed, &pen]);
    assert!(proof.can_extend());
    stroke(&mut raw, (2, 21), END, 3, false);
    let split = [(20, 0, 0, Literal("A")), (21, 20, 0, Literal("BC"))];
    let change = |rows: &[_], style| {
        native_changes(Some(page.page()), &column(&raw.data, rows, style)).unwrap()
    };
    let cut = change(&split, (23, 1));
    // The split itself is legal. Only the original scene exposes the collision.
    assert!(apply_borrowed(None, &[&seed, &cut]).is_some());
    for edit in [cut, change(&old, (23, 2))] {
        let all = [&seed, &pen, &edit];
        assert!(apply_borrowed(None, &all).is_none());
        assert!(proof.clone().extend(page.clone(), &all).is_none());
    }
}

#[test]
fn text_beside_a_compact_erase_reopens_on_a_reverse_signed_peer() -> Result<(), &'static str> {
    use crate::log::{Batch, Log, WriteContext};
    const INK: &str = "11111111-1111-4111-8111-111111111111/ink";
    let mut base = blank(&[[1; 16], [2; 16]]);
    stroke(&mut base, (2, 14), END, 0, true);
    let base = rewrite(&base.data, |p| p.items[&(2, 14)].links.deleted = 4);
    let start = column(&base, &[(20, 0, 0, Literal("A"))], (21, 1));
    let seed = native_changes(None, &start).unwrap();
    let pen = append(&start, (2, 14), 19..=19);
    let (page, proof) = joined(&[&seed, &pen]);
    let mut scene = Writer {
        data: base,
        ..Default::default()
    };
    stroke(&mut scene, (2, 19), (2, 14), 3, false);
    let insert = |id| {
        column(
            &scene.data,
            &[(20, 0, 0, Literal("A")), (id, 20, 0, Literal("B"))],
            (21, 1),
        )
    };
    // 16 has no physical row but belongs to the old [14,18) erase.
    let collision = native_changes(Some(page.page()), &insert(16)).unwrap();
    let bad = [&seed, &pen, &collision];
    assert!(apply_borrowed(None, &bad).is_none());
    assert!(proof.clone().extend(page.clone(), &bad).is_none());
    let added = insert(22);
    let edit = native_changes(Some(page.page()), &added).unwrap();
    let good = [&seed, &pen, &edit];
    let (fresh, expected) = joined(&good);
    let (result, updated) = proof.extend(page.clone(), &good).unwrap();
    assert_eq!(result, fresh);
    assert_eq!(updated.runs, expected.runs);

    let vault = crate::Vault::new(&[1; 16], &[2; 32])?;
    let mut sender = Log::new(vault.clone());
    let mut packets = Vec::new();
    let read_ink = |log: &Log| log.read("", INK, |_| Err("external ink"));
    for bytes in [start, page.page().to_vec(), added] {
        let seq = packets.len() as u64 + 1;
        let mut batch = Batch::default();
        batch.put(INK.into(), read_ink(&sender)?, Some(bytes))?;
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
    }
    assert_eq!(read_ink(&sender)?.as_deref(), Some(fresh.page()));
    let mut cold = Log::new(vault);
    for packet in packets.iter().rev() {
        assert!(cold.receive(&packet.save, &packet.objects)?);
    }
    assert_eq!(cold.state_hash()?, sender.state_hash()?);
    assert_eq!(read_ink(&cold)?.as_deref(), Some(fresh.page()));
    Ok(())
}
