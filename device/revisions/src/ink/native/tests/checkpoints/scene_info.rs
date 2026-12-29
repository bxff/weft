use super::*;

// Independent 3.29 reader/writer controls for layer selection, background,
// root visibility, camera, sheet dimensions and orientation. The two older
// size fields must track the selected field 8, including fractional sizes.
pub(in crate::ink::native::tests) fn scene(stamps: [Key; 6], values: [u8; 6]) -> Vec<u8> {
    let mut w = Writer::default();
    w.frame(&[0, 0, 1, 13], |w| {
        w.sub(0x1c, |w| {
            w.key(0x1f, stamps[0]);
            w.key(0x2f, (0, 11 + u64::from(values[0])));
        });
        for (index, code, flag) in [(1, 0x2c, values[1]), (2, 0x3c, 1 - values[2])] {
            w.sub(code, |w| {
                w.key(0x1f, stamps[index]);
                w.data.extend([0x21, flag]);
            });
        }
        let size = i32::from(values[4]);
        w.sub(0x5c, |w| {
            w.data.extend((1200 + size).to_le_bytes());
            w.data.extend((1573 + size).to_le_bytes());
        });
        w.sub(0x6c, |w| {
            w.key(0x1f, stamps[3]);
            w.sub(0x2c, |w| {
                for n in [1.125, 2.25, 600.5, 880.75] {
                    w.data.extend((n + f64::from(values[3])).to_le_bytes());
                }
            });
        });
        let doubles = |w: &mut Writer| {
            for n in [1200.125, 1572.875] {
                w.data.extend((n + f64::from(size)).to_le_bytes());
            }
        };
        w.sub(0x7c, doubles);
        w.sub(0x8c, |w| {
            w.key(0x1f, stamps[4]);
            w.sub(0x2c, doubles);
        });
        w.sub(0x9c, |w| {
            w.key(0x1f, stamps[5]);
            w.sub(0x2c, |w| w.var(1 + u64::from(values[5])));
        });
    });
    w.data
}

fn page_with(scenes: &[&[u8]]) -> Vec<u8> {
    let mut w = blank(&[[1; 16], [2; 16], [3; 16]]);
    for s in scenes {
        w.data.extend_from_slice(s);
    }
    w.data
}

fn only_scene(bytes: &[u8]) -> &[u8] {
    let mut frames = &bytes[HEADER.len()..];
    let mut found = None;
    while !frames.is_empty() {
        let before = frames;
        if block(&mut frames).unwrap().0 == 13 {
            assert!(found
                .replace(&before[..before.len() - frames.len()])
                .is_none());
        }
    }
    found.unwrap()
}

#[test]
fn scene_info_fields_resolve_independently_in_physical_and_log_replay() {
    let a = (2, 15);
    let b = (3, 15);
    let c = (3, 16);
    let first = scene([a, a, a, a, c, a], [0; 6]);
    let second = scene([b, c, c, b, a, c], [1; 6]);
    let expected = scene([a, c, c, a, c, c], [0, 1, 1, 0, 0, 1]);
    let both = page_with(&[&first, &second]);
    let combined = checkpoint(&both);
    assert_eq!(only_scene(combined.page()), expected);
    assert_eq!(initial(&both).original(), Some(both.as_slice()));
    assert_eq!(checkpoint(&page_with(&[&second, &first])), combined);
    assert!(native_changes(Some(&both), combined.page())
        .unwrap()
        .is_empty());
    assert_eq!(
        merge(&both, combined.page(), combined.page(), true, &[]).unwrap(),
        combined.page()
    );
    for [left, right] in [[&first, &second], [&second, &first]] {
        let before = page_with(&[left]);
        let after = page_with(&[right]);
        let prior = checkpoint(&before);
        let edit = native_changes(Some(&before), &both).unwrap();
        assert_eq!(native_apply(Some(&prior), &[edit]).unwrap(), combined);
        assert_eq!(native_merge(&prior, &checkpoint(&after)).unwrap(), combined);
    }
}

#[test]
fn only_one_physical_file_can_break_an_exact_scene_info_tie() {
    let first = scene([(2, 15); 6], [0; 6]);
    let second = scene([(2, 15); 6], [1; 6]);
    for [a, b] in [[&first, &second], [&second, &first]] {
        let cp = checkpoint(&page_with(&[a, b]));
        assert_eq!(only_scene(cp.page()), b);
        let left = checkpoint(&page_with(&[a]));
        let right = checkpoint(&page_with(&[b]));
        assert!(native_merge(&left, &right).is_none());
    }
}

#[test]
fn restoring_a_resize_stamps_the_size_once_and_writes_both_fallbacks() {
    let desired = page_with(&[&scene([(2, 15); 6], [0; 6])]);
    let current = page_with(&[&scene([(3, 20); 6], [0, 0, 0, 0, 1, 0])]);
    let (saved, _) = crate::ink::native_restore(&current, &desired, [4; 16], 40).unwrap();
    let target = scene(
        [(3, 20), (3, 20), (3, 20), (3, 20), (4, 41), (3, 20)],
        [0; 6],
    );
    assert_eq!(only_scene(&saved), target);
    let edit = native_changes(Some(&current), &saved).unwrap();
    let logged = native_apply(Some(&checkpoint(&current)), &[edit]).unwrap();
    assert_eq!(only_scene(logged.page()), target);
    assert_eq!(logged.max_clock(), 41);
}

#[test]
fn scene_info_with_unproven_layout_or_extra_fields_stays_pending() {
    let first = scene([(2, 15); 6], [0; 6]);
    let mut unknown = first.clone();
    unknown[4] = 1;
    unknown.insert(8, 0x77);
    let mut conflicting = first.clone();
    let width = conflicting
        .windows(4)
        .position(|b| b == 1200i32.to_le_bytes())
        .unwrap();
    conflicting[width] ^= 1;
    let mut truncated = first.clone();
    truncated.pop();
    let mut omitted = Writer::default();
    omitted.frame(&[0, 0, 1, 13], |w| {
        w.sub(0x1c, |w| {
            w.key(0x1f, (2, 20));
            w.key(0x2f, (0, 11));
        })
    });
    for other in [unknown, conflicting, truncated, omitted.data] {
        for [a, b] in [[&first, &other], [&other, &first]] {
            let input = page_with(&[a, b]);
            assert!(native_changes(None, &input).is_none());
            assert!(native_hash(&input).is_none());
        }
    }
}
