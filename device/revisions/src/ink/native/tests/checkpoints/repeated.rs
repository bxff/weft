use super::*;

type Row<'a> = (u64, Key, Key, u32, &'a str);

fn root(rows: &[Row], width: f32, stamp: Option<Key>) -> Vec<u8> {
    let bytes = runs(2, rows, width, stamp);
    bytes[page(2).data.len()..].to_owned()
}

fn single(text: &str) -> Vec<u8> {
    root(&[(40, END, END, 0, text)], 500., None)
}

fn many(roots: &[&[u8]]) -> Vec<u8> {
    let mut bytes = page(2).data;
    for root in roots {
        bytes.extend_from_slice(root);
    }
    bytes
}

#[test]
fn tablet_page_checks_native_text_at_the_decoder_boundary() {
    use crate::codec::Reader::PaperPro329;
    assert!(tablet_text_compatible(HEADER));
    assert_eq!(tablet_page_compatible(HEADER, PaperPro329), None);
    // Adjacent clocks can concatenate two individually small text frames.
    let first = single(&"a".repeat(4096));
    for (n, tail, safe) in [(4095, "é", false), (4096, "é", true), (4096, "\u{feff}", false)] {
        let suffix = "b".repeat(n) + tail;
        let second = root(&[(4136, (2, 4135), END, 0, &suffix)], 500., None);
        let whole = single(&("a".repeat(4096) + &suffix));
        for ink in [many(&[&first, &second]), many(&[&whole])] {
            assert!(crate::ink::framed_for(&ink, Some(PaperPro329)));
            assert_eq!(tablet_text_compatible(&ink), safe);
            assert_eq!(tablet_page_compatible(&ink, PaperPro329), Some(safe));
        }
    }
}

fn screen(roots: &[&[u8]]) -> String {
    let bytes = many(roots);
    let document = checkpoint(&bytes);
    let text = read_runs(document.page()).0;
    assert_eq!(checkpoint(document.page()), document);
    assert_eq!(native_merge(&document, &document), Some(document.clone()));
    // The fresh enrollment still has the exact input bytes, even when a
    // later native record repeats a character or hides an earlier value.
    assert_eq!(initial(&bytes).original().unwrap(), bytes);
    text
}

// Direct 3.29 reader + writer controls. Within a single file the first
// live value of a character wins. This does not authorize choosing one
// of two conflicting independently observed pages.
#[test]
fn physical_roots_integrate_once_and_first_character_payload_wins() {
    for (a, b, ab, ba) in [
        ("A", "B", "A", "B"),
        ("ABCD", "AX", "ABCD", "AXCD"),
        ("AXYZ", "AB", "AXYZ", "ABYZ"),
        ("MNO", "PRIJK", "MNOJK", "PRIJK"),
    ] {
        let first = single(a);
        let second = single(b);
        assert_eq!(screen(&[&first, &second]), ab);
        assert_eq!(screen(&[&second, &first]), ba);
        assert!(native_merge(
            &checkpoint(&many(&[&first])),
            &checkpoint(&many(&[&second]))
        )
        .is_none());
    }
    // The second UTF-16 unit of a surrogate pair is never a valid slice.
    assert!(native_changes(None, &many(&[&single("AB"), &single("A🌱")])).is_none());
}

#[test]
fn physical_erase_splits_and_interior_insertions_match_native_reopen() {
    let full = single("ABCD");
    let inserted = root(&[(44, (2, 41), (2, 42), 0, "X")], 500., None);
    assert_eq!(screen(&[&full, &inserted]), "ABXCD");
    let split = root(
        &[
            (40, END, END, 0, "A"),
            (41, (2, 40), END, 2, ""),
            (43, (2, 42), END, 0, "D"),
        ],
        500.,
        None,
    );
    let deleted = root(&[(40, END, END, 4, "")], 500., None);
    let edge = root(&[(40, END, END, 2, "")], 500., None);
    for (frame, expected) in [(split, "AD"), (deleted, ""), (edge, "CD")] {
        assert_eq!(screen(&[&frame, &full]), expected);
        assert_eq!(screen(&[&full, &frame]), expected);
    }
    let inverted = root(
        &[(42, END, END, 0, "AB"), (40, END, END, 0, "CD")],
        500.,
        None,
    );
    let empty = root(&[], 500., None);
    assert_eq!(screen(&[&inverted, &empty]), "ABCD");
    assert_eq!(screen(&[&empty, &inverted]), "CDAB");
}

#[test]
fn repeated_roots_replay_the_same_projection_after_a_delta_and_a_checkpoint() {
    let first = root(&[(40, END, END, 0, "A")], 500., None);
    let second = root(&[(41, END, END, 0, "B")], 600., None);
    let third = root(&[(42, END, END, 0, "C")], 700., Some((2, 52)));
    let base = many(&[&first]);
    let edited = many(&[&first, &second]);
    let last = many(&[&first, &second, &third]);
    let a = native_changes(Some(&base), &edited).unwrap();
    let b = native_changes(Some(&edited), &last).unwrap();
    let from_blank = native_changes(Some(&page(2).data), &last).unwrap();
    let before = checkpoint(&base);
    let observed = checkpoint(&last);
    assert_eq!(
        read_runs(observed.page()),
        ("ABC".into(), 700., Some((2, 52)))
    );
    let delta = native_apply(Some(&before), std::slice::from_ref(&a)).unwrap();
    assert_eq!(read_runs(delta.page()), ("AB".into(), 500., None));
    assert_eq!(
        native_apply(Some(&delta), std::slice::from_ref(&b)).unwrap(),
        observed
    );
    assert_eq!(native_apply(Some(&before), &[b, a]).unwrap(), observed);
    assert_eq!(
        native_apply(Some(&checkpoint(&page(2).data)), &[from_blank]).unwrap(),
        observed
    );
    assert!(native_changes(Some(&last), observed.page())
        .unwrap()
        .is_empty());
    assert!(live_lines(&last).unwrap().is_empty());
}

#[test]
fn a_nonpositive_repeated_width_stays_on_the_wire_after_projection() {
    let first = root(&[], 700., Some((2, 101)));
    let last = root(&[], -200., Some((2, 102)));
    let projected = checkpoint(&many(&[&first, &last]));
    assert_eq!(
        read_runs(projected.page()),
        (String::new(), -200., Some((2, 102)))
    );
    assert_eq!(checkpoint(projected.page()), projected);
}

#[test]
fn repeating_an_unknown_native_text_extension_cannot_discard_it() {
    let f = single("A");
    let mut ext = f.clone();
    ext[4] = 1;
    ext.insert(8, 0x88);
    for (first, second) in [(&ext, &f), (&f, &ext), (&ext, &ext)] {
        assert!(native_changes(None, &many(&[first, second])).is_none());
    }
}

#[test]
fn an_empty_width_wrapper_has_no_register_to_compete_with_a_projection() {
    let a = single("A");
    let b = root(&[(41, END, END, 0, "B")], 500., None);
    let input = many(&[&a, &b]);
    let mut c = root(
        &[
            (40, END, END, 0, "A"),
            (41, END, END, 0, "B"),
            (42, (2, 41), END, 0, "C"),
        ],
        500.,
        None,
    );
    c.extend([0x5c, 0, 0, 0, 0]);
    let size = (c.len() - 8) as u32;
    c[..4].copy_from_slice(&size.to_le_bytes());
    let updated = many(&[&c]);
    let delta = native_changes(Some(&input), &updated).unwrap();
    let result = native_apply(Some(&checkpoint(&input)), &[delta]).unwrap();
    assert_eq!(read_runs(result.page()), ("ABC".into(), 500., None));
}

#[test]
fn merging_a_newer_compatible_root_does_not_downgrade_its_reader_gate() {
    let mut older = single("A");
    older[6] = 3;
    let mut required = root(&[(41, END, END, 0, "B")], 500., None);
    required[5..7].copy_from_slice(&[2, 2]);
    let merged = checkpoint(&many(&[&older, &required]));
    let mut blocks = &merged.page()[HEADER.len()..];
    while !blocks.is_empty() {
        let frame = crate::codec::read_block(&mut blocks).unwrap();
        if frame.header[3] == 7 {
            assert_eq!(frame.header, [0, 2, 3, 7]);
            return;
        }
    }
    panic!("root was lost")
}

fn only_root(bytes: &[u8]) -> &[u8] {
    let mut data = &bytes[HEADER.len()..];
    let mut found = None;
    while !data.is_empty() {
        let before = data;
        if block(&mut data).unwrap().0 == 7 {
            assert!(found
                .replace(&before[..before.len() - data.len()])
                .is_none());
        }
    }
    found.unwrap()
}

#[test]
fn a_concurrent_insert_after_an_erased_astral_character_keeps_both_clock_ranges() {
    let base = many(&[&single("🌱b")]);
    let erased = runs(
        2,
        &[(40, END, END, 2, ""), (42, (2, 41), END, 0, "b")],
        500.,
        None,
    );
    let mut extra = root(&[(43, (2, 41), (2, 42), 0, "𠀀")], 500., None);
    // The second physical root was written by a different author.
    let id = extra.windows(3).position(|v| v == [0x2f, 2, 43]).unwrap();
    extra[id + 1] = 3;
    let mut inserted = [base.as_slice(), &extra].concat();
    add_authors(&mut inserted, vec![(3, [3; 16])]).unwrap();
    let before = checkpoint(&base);
    let remove = native_changes(Some(&base), &erased).unwrap();
    let add = native_changes(Some(&base), &inserted).unwrap();
    let both = native_apply(Some(&before), &[remove.clone(), add.clone()]).unwrap();
    assert_eq!(read_runs(both.page()).0, "𠀀b");
    assert_eq!(both.max_clock(), 44);
    let page = read(both.page());
    let text = page.text.unwrap();
    assert_eq!(text.deleted_spans().collect::<Vec<_>>(), [((2, 40), 42)]);
    assert!(text.spans().any(|span| span == ((3, 43), 45)));
    assert_eq!(
        native_apply(Some(&before), &[add, remove]).as_ref(),
        Some(&both)
    );
    for (a, b) in [(&erased, &inserted), (&inserted, &erased)] {
        assert_eq!(
            native_merge(&checkpoint(a), &checkpoint(b)).unwrap().page(),
            both.page()
        );
    }
}

fn styled(source: &[u8], stamp: Key, value: u8) -> Vec<u8> {
    let mut layout = &source[8..];
    assert_eq!(layout.split_off(..3).unwrap(), [0x1f, 0, 0]);
    let mut body = sub(&mut layout, 0x2c).unwrap();
    let items = sub(&mut body, 0x1c).unwrap();
    let mut w = Writer::default();
    w.frame(&[0, 1, 1, 7], |w| {
        w.key(0x1f, END);
        w.sub(0x2c, |w| {
            w.sub(0x1c, |w| w.data.extend(items));
            w.sub(0x2c, |w| {
                w.sub(0x1c, |w| {
                    w.var(1);
                    w.key(0, END);
                    w.key(0x1f, stamp);
                    w.sub(0x2c, |w| w.data.extend([0x11, value]));
                })
            });
        });
        w.data.extend(layout);
    });
    w.data
}

#[test]
fn paragraph_stamps_compare_wire_uuids_and_reject_ambiguous_independent_writes() {
    let source = single("Styled paragraph");
    let style = |clock, value| styled(&source, (3, clock), value);
    let mut first = [0; 16];
    first[1] = 1;
    let mut second = [0; 16];
    second[0] = 1;
    assert!(first < second && uuid(first) > uuid(second));
    let authored = |frames: &[&[u8]], name| {
        let mut bytes = many(frames);
        add_authors(&mut bytes, vec![(3, name)]).unwrap();
        bytes
    };
    let winner = style(100, 2);
    let plain = style(100, 1);
    let a = authored(&[&winner], first);
    let b = authored(&[&plain], second);
    let later = authored(&[&style(101, 1)], second);
    for (peer, expected, extra) in [(&b, &a, second), (&later, &later, first)] {
        let mut expected = expected.clone();
        add_authors(&mut expected, vec![(4, extra)]).unwrap();
        let selected = checkpoint(&expected);
        for (left, right) in [(&a, peer), (peer, &a)] {
            assert_eq!(
                native_merge(&checkpoint(left), &checkpoint(right)).as_ref(),
                Some(&selected)
            );
        }
    }
    // Only two physical frames in one observation establish a last row.
    let conflicting = authored(&[&plain], first);
    assert_eq!(
        checkpoint(&authored(&[&winner, &plain], first)),
        checkpoint(&conflicting)
    );
    assert!(native_merge(&checkpoint(&a), &checkpoint(&conflicting)).is_none());
    let edits = [initial(&a), initial(&conflicting), initial(&later)];
    assert_eq!(
        native_apply(None, &edits),
        native_merge(&checkpoint(&a), &checkpoint(&later))
    );
}

#[test]
fn text_origins_and_stamps_cannot_borrow_a_slot_from_another_observation() {
    let mut prior = page(2).data;
    add_authors(&mut prior, vec![(3, [3; 16])]).unwrap();
    for incoming in [
        many(&[&styled(&single("paragraph"), (3, 100), 2)]),
        runs(2, &[(40, (3, 27), END, 0, "origin")], 500., None),
        runs(2, &[(40, END, END, 0, "width")], 700., Some((3, 101))),
    ] {
        assert!(native_changes(None, &incoming).is_none());
        assert!(native_changes(Some(&prior), &incoming).is_none());
        let mut registered = incoming;
        add_authors(&mut registered, vec![(3, [3; 16])]).unwrap();
        assert!(native_changes(Some(&prior), &registered).is_some());
    }
}

#[test]
fn a_paragraph_stamp_reserves_clocks_before_allocating_a_restored_scalar() {
    let doc = |source: &[u8]| many(&[&styled(source, (2, LIMIT - 2), 1)]);
    let before = doc(&root(&[], 500., None));
    let saved = checkpoint(&before);
    assert_eq!(saved.max_clock(), LIMIT - 2);
    assert!(crate::ink::native_restore(&before, &doc(&single("𠀀")), [4; 16], 0).is_none());
    assert_eq!(checkpoint(&before), saved);
    let (after, ids) = crate::ink::native_restore(&before, &doc(&single("a")), [4; 16], 0).unwrap();
    assert_eq!(ids[&([2; 16], 40)], ([4; 16], LIMIT - 1));
    assert_eq!(read_runs(checkpoint(&after).page()).0, "a");
}

#[test]
fn a_new_width_stamp_keeps_the_fallback_and_both_nested_extensions() {
    let original = single("column");
    let column = |stamp, suffix| {
        let mut w = page(2);
        w.frame(&[0, 1, 1, 7], |w| {
            w.data.extend(&original[8..]);
            w.sub(0x5c, |w| {
                w.sub(0x1c, |w| {
                    w.key(0x1f, stamp);
                    w.data.push(0x24);
                    w.data.extend(700_f32.to_le_bytes());
                    w.data.extend([0x31, 34]);
                });
                w.data.extend([0x21, suffix]);
            });
            w.data.extend([0x61, 78]);
        });
        w.data
    };
    let prior = checkpoint(&column((2, 100), 56));
    let later = column((2, 101), 56);
    let selected = checkpoint(&later);
    assert_eq!(only_root(selected.page()), only_root(&later));
    assert_eq!(selected.max_clock(), 101);
    for (a, b) in [(&prior, &selected), (&selected, &prior)] {
        assert_eq!(native_merge(a, b).as_ref(), Some(&selected));
    }
    let incompatible = checkpoint(&column((2, 102), 57));
    assert!(native_merge(&prior, &incompatible).is_none());
}

#[test]
fn a_format_code_with_text_keeps_its_wire_bytes_beside_independent_edits() {
    let shell = root(&[], 500., None);
    let mut layout = &shell[8..];
    assert_eq!(layout.split_off(..3).unwrap(), [0x1f, 0, 0]);
    sub(&mut layout, 0x2c).unwrap();
    let formatted = |text: &str, property| {
        let mut w = page(2);
        w.frame(&[0, 1, 1, 7], |w| {
            w.key(0x1f, END);
            w.sub(0x2c, |w| {
                w.sub(0x1c, |w| {
                    w.sub(0x1c, |w| {
                        w.var(1);
                        w.sub(0x0c, |w| {
                            Links {
                                id: (2, 40),
                                left: END,
                                right: END,
                                deleted: 0,
                            }
                            .write(w);
                            w.sub(0x6c, |w| {
                                w.var(text.len() as u64);
                                w.data.push(1);
                                w.data.extend(text.as_bytes());
                                w.data.push(property);
                                w.data.extend(1u32.to_le_bytes());
                            });
                        });
                    })
                });
                w.sub(0x2c, |w| w.sub(0x1c, |w| w.var(0)));
            });
            w.data.extend(layout);
        });
        w.data
    };
    let input = formatted("kept as wire bytes", 0x24);
    let protected = checkpoint(&input);
    assert_eq!(only_root(protected.page()), only_root(&input));
    assert_eq!(protected.max_clock(), 40);
    for other in ["", "different payload"] {
        let same_code = checkpoint(&formatted(other, 0x24));
        assert!(native_merge(&same_code, &protected).is_none());
        assert!(native_merge(&protected, &same_code).is_none());
    }
    assert!(native_changes(None, &formatted("opaque", 0x34)).is_none());
    let peer = checkpoint(&runs(3, &[(41, END, END, 0, "next")], 500., None));
    let result = native_merge(&protected, &peer).unwrap();
    let value = b"kept as wire bytes\x24\x01\x00\x00\x00";
    assert!(result.page().windows(value.len()).any(|s| s == value));
    assert_eq!(result.max_clock(), 44);
    assert!(read(result.page())
        .text
        .unwrap()
        .spans()
        .any(|span| span == ((3, 41), 45)));
    assert_eq!(native_merge(&peer, &protected).as_ref(), Some(&result));
    assert_eq!(checkpoint(result.page()).page(), result.page());
}

#[test]
fn competing_edits_of_repeated_roots_keep_the_first_block_id() {
    let numbered = |rows: &[Row]| {
        let mut bytes = root(rows, 500., None);
        bytes[9..11].copy_from_slice(&[1, 37]);
        bytes
    };
    let first = (40, END, END, 0, "A");
    let last = (42, END, END, 0, "Z");
    let a = numbered(&[first]);
    let z = root(&[last], 700., None);
    let input = many(&[&a, &z]);
    let browser = (50, (2, 40), (2, 42), 0, " browser");
    let tablet = (60, (2, 40), (2, 42), 0, " tablet");
    let change = |row| {
        let after = many(&[&a, &z, &root(&[row], 500., None)]);
        native_changes(Some(&input), &after).unwrap()
    };
    let base = checkpoint(&input);
    let expected = numbered(&[first, browser, tablet, last]);
    for (x, y) in [(browser, tablet), (tablet, browser)] {
        let merged = native_apply(Some(&base), &[change(x), change(y)]).unwrap();
        assert_eq!(only_root(merged.page()), expected);
        assert_eq!(native_merge(&merged, &base).as_ref(), Some(&merged));
    }
}
