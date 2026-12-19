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
