//! Synthetic byte controls from the Paper Pro 3.29 page reader and writer.
//! The archived ARM64 checks supplied the file header and stubbed device I/O.
//! Raw regression inputs contain only the previously captured test pages.
use sha2::{Digest, Sha256};
use weft_revisions::codec::{
    convert_legacy, decode_page, encode_page, image_origin, page_version, read_frame, read_id,
    read_var, split_lines, write_var, Fields, PageGeometry, Reader, HEADER,
};

const BEFORE: Reader = Reader::PaperPro326;
const CURRENT: Reader = Reader::PaperPro329;

fn reencode(page: &[u8]) -> Vec<u8> {
    let mut model = Fields::default();
    decode_page(page, CURRENT, true, &mut model).unwrap();
    let mut output = Fields::default();
    encode_page(&model, &mut output).unwrap();
    output.bytes
}

#[test]
fn author_slots_and_clocks_match_the_126_native_id_encodings() {
    let mut wire = Vec::new();
    for slot in [0, 1, 127, 128, 255, 256, 16383, 16384, 65535] {
        for clock in [
            0,
            1,
            127,
            128,
            255,
            256,
            16383,
            16384,
            1 << 31,
            1 << 32,
            1 << 42,
            (1 << 48) - 3,
            (1 << 48) - 2,
            (1 << 48) - 1,
        ] {
            let at = wire.len();
            write_var(&mut wire, slot);
            write_var(&mut wire, clock);
            let mut input = &wire[at..];
            assert_eq!(read_id(&mut input), Some((slot as u16, clock)));
            assert!(input.is_empty());
        }
    }
    assert_eq!(
        hex::encode(Sha256::digest(wire)),
        "0bd2ac7ee5a65d5fe3e6b23edbed959d03cf75b369963eee0b6eba2e1a163405"
    );
    for bad in [
        &[128][..],
        &[129, 0],
        &[255; 8],
        &[128, 128, 128, 128, 128, 128, 64],
    ] {
        assert_eq!(read_var(&mut &*bad), None);
    }
    assert_eq!(read_id(&mut &[128, 128, 4, 1][..]), None);
}

#[test]
fn all_body_tags_follow_the_native_gate_and_failure_is_atomic() {
    let mut decisions = Sha256::new();
    let mut output = Fields::default();
    let versions = [0, 1, 2, 3, 4, 254, 255];
    let mut input = HEADER.to_vec();
    // A page info record ends the prelude. A later tag 0 is a body record.
    input.extend([0, 0, 0, 0, 0, 0, 1, 10]);
    for kind in 0..=255 {
        for current in versions {
            for min in versions.into_iter().filter(|m| *m <= current) {
                let start = input.len();
                input.extend([2, 0, 0, 0, 3, min, current, kind, 1, 2, 3, 4, 5]);
                let expected = CURRENT.supports(kind, min);
                // The capture path only needs framing. Installation must
                // agree with the appropriate reader on every body tag.
                assert!(weft_revisions::ink::framed(&input));
                for reader in [BEFORE, CURRENT] {
                    assert_eq!(
                        weft_revisions::ink::framed_for(&input, Some(reader)),
                        reader.supports(kind, min),
                    );
                    assert_eq!(
                        weft_revisions::ink::tablet_page_compatible(&input, reader),
                        Some(reader.supports(kind, min)),
                    );
                }
                decisions.update([u8::from(expected)]);
                assert_eq!(
                    decode_page(&input, CURRENT, true, &mut output).is_ok(),
                    expected
                );
                if expected {
                    assert_eq!(reencode(&input), input);
                } else {
                    assert!(output.numbers.is_empty() && output.bytes.is_empty());
                }
                assert_eq!(
                    BEFORE.supports(kind, min),
                    match kind {
                        14 => min <= 2,
                        15 => min == 0,
                        _ => expected,
                    }
                );
                input.truncate(start);
            }
        }
    }
    assert_eq!(
        hex::encode(decisions.finalize()),
        "361340cf18f352e15d032a6bff47ff52073bed89f9e6a3f6be724847d6b737c2"
    );
}

#[test]
fn malformed_lengths_and_truncations_cannot_escape_a_frame() {
    let record = [4, 0, 0, 0, 2, 0, 12, 211, 255, 254, 1, 2, 3, 4];
    for end in 0..record.len() {
        let mut bytes = &record[..end];
        assert!(read_frame(&mut bytes).is_none());
        assert_eq!(bytes, &record[..end]);
    }
    let frame = read_frame(&mut &record[..]).unwrap();
    assert_eq!(frame.extension, &[255, 254]);
    assert_eq!(frame.payload, &[1, 2, 3, 4]);
    let page = [HEADER, &record].concat();
    for end in 0..page.len() {
        assert_eq!(
            decode_page(&page[..end], CURRENT, true, &mut Fields::default()).is_ok(),
            end == HEADER.len()
        );
    }
    let bad = [HEADER, &[255, 255, 255, 255, 0, 0, 1, 4]].concat();
    assert!(decode_page(&bad, CURRENT, false, &mut Fields::default()).is_err());
}

fn sample(version: u8, layers: &[&[(u32, u32)]]) -> Vec<u8> {
    let mut input = format!("reMarkable .lines file, version={version}          ").into_bytes();
    input.extend((layers.len() as u32).to_le_bytes());
    for layer in layers {
        input.extend((layer.len() as u32).to_le_bytes());
        for (j, &(tool, count)) in layer.iter().enumerate() {
            input.extend(tool.to_le_bytes());
            input.extend((j as u32 % 8).to_le_bytes());
            input.extend((1.5 + j as f64 / 8.).to_le_bytes());
            if version == 5 {
                input.extend((0.25 * j as f32).to_le_bytes());
            }
            input.extend(count.to_le_bytes());
            for i in 0..count {
                let angle = if i % 2 == 0 {
                    std::f64::consts::PI
                } else {
                    0.17
                };
                let i = i as f64;
                for value in [
                    20. + i * 3. + j as f64 * 17.,
                    30. + i * 4. + j as f64,
                    10. + i * 2.875,
                    angle,
                    2.5 + i * 0.5,
                    0.5 - i * 0.011,
                ] {
                    input.extend((value as f32).to_le_bytes());
                }
            }
        }
    }
    input
}

#[test]
fn first_save_matches_all_288_native_legacy_pages() {
    let variants: &[&[&[(u32, u32)]]] = &[
        &[],
        &[&[]],
        &[&[(2, 1), (6, 2), (2, 3), (3, 4)]],
        &[
            &[(2, 4), (6, 2), (2, 3), (3, 4)],
            &[(17, 7)],
            &[(12, 3), (2, 4)],
        ],
        &[&[], &[(6, 0)], &[(2, 2), (3, 4)], &[]],
        &[&[(8, 3), (9, 3), (10, 3), (11, 3), (22, 3), (13, 4)]],
    ];
    let mut pages = Sha256::new();
    for version in 3..=5 {
        for (width, height, landscape) in [
            (1404., 1872., false),
            (1872., 1404., true),
            (612., 792., false),
            (792., 612., true),
            (1000., 1000., false),
            (1404., 1872., true),
            (1872., 1404., false),
            (1910., 1300., true),
        ] {
            for &layers in variants {
                let input = sample(version, layers);
                for start in [0, 16] {
                    let mut uuid = std::array::from_fn(|i| start + i as u8);
                    uuid[..4].reverse();
                    uuid[4..6].reverse();
                    uuid[6..8].reverse();
                    let geometry = PageGeometry {
                        width,
                        height,
                        landscape,
                    };
                    let page = convert_legacy(&input, uuid, geometry).unwrap();
                    assert_eq!(page_version(&page), Some(6));
                    assert_eq!(reencode(&page), page);
                    pages.update(&page);
                }
            }
        }
    }
    assert_eq!(
        hex::encode(pages.finalize()),
        "09a6f279547df7dee2255f94deb6b74eafe4073092b49c4b2f26716a33bd5189"
    );
}

#[test]
fn all_legacy_tools_and_colors_match_native_empty_and_nonempty_lines() {
    let uuid = [3, 2, 1, 0, 5, 4, 7, 6, 8, 9, 10, 11, 12, 13, 14, 15];
    let mut pages = Sha256::new();
    for version in 3..=5 {
        for count in [0, 3] {
            for pen in 0..=24 {
                for color in 0u32..=17 {
                    let mut input = sample(version, &[&[(pen, count)]]);
                    input[55..59].copy_from_slice(&color.to_le_bytes());
                    let page = convert_legacy(&input, uuid, PageGeometry::default()).unwrap();
                    assert_eq!(reencode(&page), page);
                    pages.update(page);
                }
            }
        }
    }
    assert_eq!(
        hex::encode(pages.finalize()),
        "c03661b5f0290c5531ce3eaebb30e5ca0c4bfea2c7a3789c427efd88bbf37c5c"
    );
}

#[test]
fn image_origins_consume_only_the_single_optional_link() {
    let mut bytes = &[0x5f, 0, 0, 0x6c, 1][..];
    assert_eq!(image_origin(&mut bytes), Ok(None));
    assert_eq!(bytes, [0x6c, 1]);
    let mut bytes = &[0x5f, 0x80, 2, 99, 0x6c, 1][..];
    assert_eq!(image_origin(&mut bytes), Ok(Some((256, 99))));
    assert_eq!(bytes, [0x6c, 1]);
    for partial in [&[0x5f, 1][..], &[0x5f, 0, 0, 0x5f, 1, 1]] {
        let mut rest = partial;
        assert!(image_origin(&mut rest).is_err());
        assert_eq!(rest, partial);
    }
}

#[test]
fn invalid_old_pages_are_never_partly_converted() {
    let convert = |bytes: &[u8]| convert_legacy(bytes, [42; 16], PageGeometry::default());
    let page = sample(5, &[&[(2, 3)]]);
    for end in 0..page.len() {
        assert!(convert(&page[..end]).is_err());
    }
    for (offset, value) in [
        (43, 11u32),
        (47, 131072),
        (51, 25),
        (55, 18),
        (71, 30001),
        (75, f32::NAN.to_bits()),
    ] {
        let mut bad = page.clone();
        bad[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
        assert!(convert(&bad).is_err(), "accepted invalid field at {offset}");
    }
    for v in [1, 2, 6, 7] {
        let other = sample(v, &[]);
        assert_eq!(page_version(&other), Some(v));
        assert!(convert(&other).is_err());
    }
    assert!(convert_legacy(&page, [0; 16], PageGeometry::default()).is_err());
    assert!(convert_legacy(
        &page,
        [42; 16],
        PageGeometry {
            width: 0.,
            ..Default::default()
        }
    )
    .is_err());
    assert!(convert(&[page, vec![1]].concat()).is_err());
}

#[test]
fn combined_raw_tilt_document_recreates_native_brush_samples() {
    let mut input = b"reMarkable lines with selections and layers".to_vec();
    for n in [1u32, 1, 19] {
        input.extend(n.to_le_bytes());
    }
    for pen in (0u32..8).chain(12..22).chain([23]) {
        input.extend(pen.to_le_bytes());
        input.extend(0u32.to_le_bytes());
        input.extend(1.5f64.to_le_bytes());
        input.extend(4u32.to_le_bytes());
        for sample in [
            [20., 30., 0.3f32, 0.2, 0.8],
            [23., 34., 0.75, 0.1, 0.2],
            [12., 34., 0.87, 0.7, 0.6],
            [11., 30., 1., 0.5, 0.5],
        ] {
            for n in sample {
                input.extend(n.to_le_bytes());
            }
        }
    }
    let pages = split_lines(&input).unwrap();
    assert_eq!(pages.len(), 1);
    // 3.29 ARM64 with its external atan2f@GLIBC_2.43. The third sample
    // moves exactly left. Its unsmoothed heading packs to 128. Using the
    // emulation host's Apple atan2f instead gave 127 on eight brushes.
    assert_eq!(
        hex::encode(Sha256::digest(&pages[0])),
        "01d36196153ff755807ab0fea0f41a137b3a7bb3402ed398123b19b363e940a7"
    );
}

fn assert_brush_sample(tool: u32, thickness: f32, raw: &[[f32; 5]], packed: [u16; 4]) {
    let mut input = b"reMarkable lines with selections and layers".to_vec();
    for n in [1, 1, 1, tool, 0] {
        input.extend(n.to_le_bytes());
    }
    input.extend((thickness as f64).to_le_bytes());
    input.extend((raw.len() as u32).to_le_bytes());
    for value in raw.iter().flatten() {
        input.extend(value.to_le_bytes());
    }
    let pages = split_lines(&input).unwrap();
    // The v5 writer expands each packed sample into six floats. Compare
    // the four brush values of the final point against the ARM64 reader.
    let page = &pages[0];
    let [speed, width, direction, pressure] = packed.map(f32::from);
    let expected = [
        speed / 4.,
        direction * std::f32::consts::TAU / 255.,
        width / 4.,
        pressure / 255.,
    ];
    let bytes = expected.map(f32::to_le_bytes);
    assert_eq!(
        &page[page.len() - 16..],
        bytes.as_flattened(),
        "tool={tool}, samples={raw:?}"
    );
}

#[test]
fn leftward_tilt_headings_match_the_arm_half_step_on_both_sides() {
    // A tiny positive Y step eventually crosses the packing boundary.
    for (dy, heading) in [
        (0., 128),
        (-0., 128),
        (1e-7, 128),
        (-1e-7, 128),
        (1e-6, 127),
        (-1e-6, 128),
    ] {
        assert_brush_sample(
            13,
            1.5,
            &[[11., 0., 0.5, 0., 0.], [0., dy, 0.5, 0., 0.]],
            [44, 18, heading, 217],
        );
    }
}

#[test]
fn native_pressure_speed_and_width_rounding_survive_half_steps() {
    let point = |x, y, p| [x, y, p, 0., 0.];
    let start = point(0., 0., 0.5);
    assert_brush_sample(
        14,
        1.5,
        &[point(0., 0., 0.), point(1., 0., 0.5)],
        [4, 13, 0, 25],
    );
    assert_brush_sample(
        23,
        1.5,
        &[start, point(7., 0., 0.5), point(9., 0., 0.5)],
        [4, 68, 0, 128],
    );
    assert_brush_sample(
        13,
        1.5,
        &[start, point(10.8592205, 1.7542337, 0.5)],
        [44, 18, 6, 217],
    );
    assert_brush_sample(
        0,
        7.118378,
        &[[0., 0., 0.8125813, -0.958462, -0.51517415]],
        [0, 312, 0, 207],
    );
    assert_brush_sample(
        14,
        2.7545033,
        &[[0., 0., 0.6187762, -0.713249, 0.33430323]],
        [0, 74, 0, 158],
    );
}

#[cfg(unix)]
#[test]
fn combined_import_publishes_only_a_verified_set_and_never_replaces_the_original() {
    use std::{
        fs,
        os::unix::fs::{symlink, PermissionsExt},
    };
    use weft_revisions::codec::import_lines;

    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("original.lines");
    let target = tmp.path().join("converted");
    let mut document = b"reMarkable .lines file, version=2          ".to_vec();
    document.extend(2u32.to_le_bytes());
    document.extend(&sample(4, &[&[(2, 4)]])[HEADER.len()..]);
    document.extend(&sample(4, &[&[(6, 2)], &[(1, 5)]])[HEADER.len()..]);
    for at in 0..document.len() {
        assert!(split_lines(&document[..at]).is_err());
    }
    fs::write(&source, &document[..document.len() - 1]).unwrap();
    assert!(import_lines(&source, &target).is_err());
    assert!(!target.exists());

    fs::write(&source, &document).unwrap();
    let interrupted = tmp.path().join(".pending-lines-interrupted");
    fs::create_dir(&interrupted).unwrap();
    fs::write(interrupted.join("0.rm"), b"incomplete").unwrap();
    assert_eq!(import_lines(&source, &target).unwrap(), 2);
    assert_eq!(import_lines(&source, &target).unwrap(), 2);
    assert_eq!(fs::read(target.join("source.lines")).unwrap(), document);
    assert_eq!(fs::read(&source).unwrap(), document);
    assert_eq!(target.metadata().unwrap().permissions().mode() & 0o077, 0);
    let pages = split_lines(&document).unwrap();
    for (i, page) in pages.iter().enumerate() {
        assert_eq!(&fs::read(target.join(format!("{i}.rm"))).unwrap(), page);
        let converted = convert_legacy(page, [42; 16], PageGeometry::default()).unwrap();
        assert_eq!(reencode(&converted), converted);
    }
    let link = tmp.path().join("alias");
    symlink(&target, &link).unwrap();
    assert!(import_lines(&source, &link).is_err());
    let other = tmp.path().join("unrelated");
    fs::create_dir(&other).unwrap();
    assert!(import_lines(&source, &other).is_err());
    assert!(fs::read_dir(&other).unwrap().next().is_none());

    let mut replacement = document.clone();
    replacement[59] = 1;
    fs::write(&source, &replacement).unwrap();
    assert!(import_lines(&source, &target).is_err());
    assert_eq!(fs::read(target.join("source.lines")).unwrap(), document);
    fs::write(&source, &document).unwrap();
    fs::write(target.join("1.rm"), b"changed").unwrap();
    assert!(import_lines(&source, &target).is_err());
    assert_eq!(fs::read(target.join("1.rm")).unwrap(), b"changed");
    assert_eq!(fs::read(&source).unwrap(), document);
}

#[test]
fn repeated_native_roots_pin_only_an_inverted_first_snapshot() {
    use weft_revisions::codec::roots::{assemble, Frame};
    use weft_revisions::order::{Id, Item};
    let frame = |clocks: &[u64]| Frame {
        runs: clocks
            .iter()
            .map(|&clock| {
                (
                    Item {
                        id: Id([2; 16], clock),
                        len: 2,
                        left: None,
                        right: None,
                    },
                    false,
                )
            })
            .collect(),
        ..Frame::default()
    };
    let clocks = |frames: &[Frame]| {
        assemble(frames)
            .unwrap()
            .runs
            .into_iter()
            .map(|(f, slice)| frames[f].runs[slice.index].0.id.1)
            .collect::<Vec<_>>()
    };
    assert_eq!(clocks(&[frame(&[42, 40]), frame(&[38])]), [38, 42, 40]);
    assert_eq!(clocks(&[frame(&[38]), frame(&[42, 40])]), [38, 40, 42]);
    assert_eq!(clocks(&[frame(&[]), frame(&[42, 40])]), [40, 42]);
    assert!(assemble(&[frame(&[40]), frame(&[41])]).is_err());
    assert!(assemble(&[frame(&[40, 41]), frame(&[])]).is_err());
}

#[test]
fn repeated_root_slices_keep_erasures_compact_across_an_interior_insert() {
    use weft_revisions::codec::roots::{assemble, Frame};
    use weft_revisions::order::{Id, Item, Run};
    let actor = |clock| Id([2; 16], clock);
    let base = Item {
        id: actor(40),
        len: 1_000_000_000,
        left: None,
        right: None,
    };
    let insert = Item {
        id: Id([3; 16], 1_000_000_090),
        len: 1,
        left: Some(actor(41)),
        right: Some(actor(42)),
    };
    let frames = [
        Frame {
            runs: vec![(base, true)],
            ..Frame::default()
        },
        Frame {
            runs: vec![(insert, false)],
            ..Frame::default()
        },
    ];
    assert_eq!(
        assemble(&frames).unwrap().runs,
        vec![
            (
                0,
                Run {
                    index: 0,
                    offset: 0,
                    len: 2
                }
            ),
            (
                1,
                Run {
                    index: 0,
                    offset: 0,
                    len: 1
                }
            ),
            (
                0,
                Run {
                    index: 0,
                    offset: 2,
                    len: base.len - 2
                }
            ),
        ]
    );
}

// Existing captures from the 3.29 reader. The SDK checks the corresponding
// displayed characters and IDs in this same corpus. A missing expectation
// means the input conflicts, drops a value or changes on native reopen.
#[test]
fn repeated_root_captures_preserve_sources_and_reopen_stably() {
    use base64::prelude::*;
    use weft_revisions::ink::{native_apply, native_changes};
    #[derive(serde::Deserialize)]
    struct Capture {
        page: String,
        text: Option<String>,
    }
    let cases: std::collections::BTreeMap<String, Capture> =
        serde_json::from_str(include_str!("fixtures/repeated-roots.json")).unwrap();
    for (name, capture) in cases {
        let bytes = BASE64_STANDARD.decode(capture.page).unwrap();
        assert_eq!(reencode(&bytes), bytes, "{name}");
        let input = native_changes(None, &bytes);
        if capture.text.is_none() {
            assert!(input.is_none(), "{name}");
            continue;
        }
        let input = input.expect(&name);
        assert_eq!(input.original(), Some(bytes.as_slice()), "{name}");
        let first = native_apply(None, &[input]).expect(&name);
        let reopened = native_changes(None, first.page()).expect(&name);
        let second = native_apply(None, &[reopened]).expect(&name);
        assert_eq!(first, second, "{name}");
        assert!(
            native_changes(Some(&bytes), first.page())
                .expect(&name)
                .is_empty(),
            "{name}"
        );
    }
}

#[test]
fn native_text_decoders_restart_on_byte_boundaries() {
    use weft_revisions::codec::text_spans;
    let prefix = "a".repeat(8191);
    for (tail, units) in [("é", 1), ("中", 1), ("🌱", 2), ("a\u{feff}", 2)] {
        assert_eq!(
            text_spans(&format!("{prefix}{tail}"), 0),
            Ok((false, vec![8191, units]))
        );
    }
    assert_eq!(text_spans("a", 8191), Ok((true, vec![1])));
    assert_eq!(text_spans("abc", 20), Ok((false, vec![3])));
    assert_eq!(text_spans(&"a".repeat(8192), 0), Ok((false, vec![8192])));
    assert!(text_spans(&format!("a{}", "\u{feff}".repeat(2731)), 0).is_err());
}

#[test]
fn old_literal_cuts_preserve_unicode_on_the_next_open() {
    use weft_revisions::codec::{continued_bytes, safe_literal, text_spans};
    for tail in ["é", "中", "🌱"] {
        let before = format!("{}{tail}", "a".repeat(8192));
        assert!(safe_literal(before.as_bytes()));
        assert!(!safe_literal(&before.as_bytes()[1..]));
        assert!(continued_bytes(8191, tail).is_none());
        assert!(continued_bytes(8192, tail).is_some());
        let signed = format!("\u{feff}{}", &before[1..]);
        assert!(!safe_literal(signed.as_bytes()));
    }
    let marker = format!("{}\u{feff}", "a".repeat(8193));
    assert!(safe_literal(marker.as_bytes()));
    assert!(!safe_literal(&marker.as_bytes()[1..]));
    assert_eq!(text_spans("\n", 2730), Ok((false, vec![1])));
    assert_eq!(text_spans("\n", 2731), Ok((true, vec![1])));
}
