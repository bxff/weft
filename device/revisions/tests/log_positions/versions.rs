use super::*;
fn change(m: &Value, i: u8) -> Value {
    let mut v = m.clone();
    match i {
        0 => {
            v["visibleName"] = "C".into();
            v["version"] = 2.into();
        }
        1 => {
            v["visibleName"] = "D".into();
            v["lastModified"] = "15".into();
        }
        2 => {
            v["parent"] = id(61).into();
            v["version"] = 3.into();
            v["lastModified"] = "11".into();
        }
        3 => {
            v["parent"] = id(62).into();
            v["lastModified"] = "12".into();
        }
        4 => {
            v["lastOpened"] = "25".into();
            v["lastOpenedPage"] = 0.into();
        }
        5 => {
            v["lastOpened"] = "26".into();
            v["version"] = 4.into();
        }
        6 => {
            v["lastOpened"] = "27".into();
            v["lastModified"] = "16".into();
        }
        7 => {
            v["pinned"] = true.into();
        }
        8 => {
            v["new"] = false.into();
            v["lastOpened"] = "18".into();
            v["lastModified"] = "18".into();
        }
        9 => {
            v["new"] = false.into();
            v["lastOpened"] = "20".into();
            v["version"] = 2.into();
        }
        _ => unreachable!(),
    }
    assert!(catalogue::metadata_parent(&bytes(m), &bytes(&v)).is_some());
    v
}
fn all_compatible(base: &Log, m: &Value, comb: &[u8]) -> Vec<(usize, Value, Value)> {
    let packets: Vec<_> = comb
        .iter()
        .enumerate()
        .map(|(j, &i)| {
            save(
                base,
                j as u8 + 2,
                1,
                20 + j as u64,
                &[("metadata", Some(m), &change(m, i))],
            )
        })
        .collect();
    let mut failures = Vec::new();
    let mut output = base.clone();
    for p in packets.iter().rev() {
        accept(&mut output, p);
    }
    let complete = field(&output, "metadata");
    for j in 1..(1 << packets.len()) - 1 {
        let mut tip = base.clone();
        for (k, p) in packets.iter().enumerate() {
            if j & (1 << k) != 0 {
                accept(&mut tip, p)
            }
        }
        let before = field(&tip, "metadata");
        if catalogue::metadata_parent(&bytes(&before), &bytes(&complete)).is_none() {
            failures.push((j, before, complete.clone()));
        }
    }
    failures
}
#[test]
fn all_versioned_merge_subsets_remain_installable() {
    let m = md();
    let base = first(&doc(&[1, 2]), &m);
    let mut pairs = vec![];
    let mut triads = vec![];
    for a in 0..10 {
        for b in 0..10 {
            let list = all_compatible(&base, &m, &[a, b]);
            if !list.is_empty() {
                pairs.push([a, b]);
            }
            for c in 0..10 {
                let list = all_compatible(&base, &m, &[a, b, c]);
                if !list.is_empty() {
                    triads.push([a, b, c]);
                    if triads.len() < 5 {
                        eprintln!("triad={a},{b},{c} => {list:?}");
                    }
                }
            }
        }
    }
    eprintln!(
        "incompatible pairs={}/100 {pairs:?}, triads={}/1000",
        pairs.len(),
        triads.len()
    );
    assert!(pairs.is_empty() && triads.is_empty());
}

#[test]
fn concurrent_initial_signed_listings_are_installable() {
    let mut a = md();
    a["version"] = 4.into();
    a["lastModified"] = "13".into();
    let mut b = md();
    b["visibleName"] = "B".into();
    b["version"] = 2.into();
    b["lastModified"] = "11".into();
    let mut log = mainlog();
    let x = save(&log, 2, 1, 20, &[("metadata", None, &a)]);
    let y = save(&log, 3, 1, 30, &[("metadata", None, &b)]);
    accept(&mut log, &x);
    let prior = field(&log, "metadata");
    accept(&mut log, &y);
    let merged = field(&log, "metadata");
    assert!(
        catalogue::metadata_parent(&bytes(&prior), &bytes(&merged)).is_some(),
        "{prior} -> {merged}"
    );
}
#[test]
fn unversioned_concurrent_rename_and_new_version_initialization() {
    let mut a = md();
    a.as_object_mut().unwrap().remove("version");
    let mut rename = a.clone();
    rename["visibleName"] = "B".into();
    let mut turn = a.clone();
    turn["version"] = 1.into();
    turn["lastOpened"] = "20".into();
    for m in [&turn, &rename] {
        assert!(catalogue::metadata_parent(&bytes(&a), &bytes(m)).is_some());
    }
    let mut log = first(&doc(&[1, 2]), &a);
    let x = save(&log, 2, 1, 20, &[("metadata", Some(&a), &turn)]);
    let y = save(&log, 3, 1, 30, &[("metadata", Some(&a), &rename)]);
    accept(&mut log, &x);
    let prior = field(&log, "metadata");
    accept(&mut log, &y);
    let merged = field(&log, "metadata");
    assert!(
        catalogue::metadata_parent(&bytes(&prior), &bytes(&merged)).is_some(),
        "{prior} -> {merged}"
    );
}
#[test]
fn exact_same_independent_listing_observation_interleaved_with_open() {
    let a = md();
    let mut rename = a.clone();
    rename["visibleName"] = "B".into();
    rename["version"] = 2.into();
    let mut turn = a.clone();
    turn["version"] = 3.into();
    turn["lastOpened"] = "20".into();
    let mut log = first(&doc(&[1, 2]), &a);
    let x = save(&log, 2, 1, 20, &[("metadata", Some(&a), &rename)]);
    let y = save(&log, 3, 1, 30, &[("metadata", Some(&a), &turn)]);
    let z = save(&log, 4, 1, 40, &[("metadata", Some(&a), &rename)]);
    accept(&mut log, &x);
    accept(&mut log, &y);
    let prior = field(&log, "metadata");
    accept(&mut log, &z);
    let merged = field(&log, "metadata");
    assert!(
        catalogue::metadata_parent(&bytes(&prior), &bytes(&merged)).is_some(),
        "{prior} -> {merged}"
    );
    assert_eq!(prior["visibleName"], merged["visibleName"]);
    assert_eq!(prior["lastOpened"], merged["lastOpened"]);
}

#[test]
fn early_causal_rename_at_same_version_still_advances_after_late_high_modified_open() {
    let initial = md();
    let mut log = first(&doc(&[1, 2]), &initial);
    let mut moved = initial.clone();
    moved["parent"] = id(61).into();
    moved["version"] = 8.into();
    moved["lastModified"] = "11".into();
    let mut renamed = moved.clone();
    renamed["visibleName"] = "B".into();
    renamed["lastModified"] = "12".into();
    let mut opened = initial.clone();
    opened["version"] = 2.into();
    opened["lastOpened"] = "21".into();
    opened["lastModified"] = "14".into();
    for (left, right) in [(&initial, &moved), (&moved, &renamed), (&initial, &opened)] {
        assert!(catalogue::metadata_parent(&bytes(left), &bytes(right)).is_some());
    }
    let y = save(&log, 2, 1, 20, &[("metadata", Some(&initial), &moved)]);
    let x = save(&log, 3, 1, 40, &[("metadata", Some(&initial), &opened)]);
    accept(&mut log, &y);
    let z = save(&log, 2, 2, 30, &[("metadata", Some(&moved), &renamed)]);
    accept(&mut log, &x);
    let prior = field(&log, "metadata");
    for mut out in [log.clone(), checkpoint(&log)] {
        accept(&mut out, &z);
        let merged = field(&out, "metadata");
        assert_eq!(merged["visibleName"], "B");
        assert!(
            catalogue::metadata_parent(&bytes(&prior), &bytes(&merged)).is_some(),
            "{prior} -> {merged}"
        );
    }
}

#[test]
fn concurrent_initial_high_and_low_aliases() {
    let mut a = md();
    a["version"] = 4.into();
    a["lastModified"] = "13".into();
    let mut b = md();
    b["visibleName"] = "B".into();
    b["version"] = 2.into();
    b["lastModified"] = "11".into();
    let mut c = b.clone();
    c["version"] = 11.into();
    let mut log = mainlog();
    let x = save(&log, 2, 1, 20, &[("metadata", None, &a)]);
    let y = save(&log, 3, 1, 30, &[("metadata", None, &b)]);
    let z = save(&log, 4, 1, 40, &[("metadata", None, &c)]);
    accept(&mut log, &x);
    accept(&mut log, &z);
    let prior = field(&log, "metadata");
    accept(&mut log, &y);
    let merged = field(&log, "metadata");
    assert!(
        catalogue::metadata_parent(&bytes(&prior), &bytes(&merged)).is_some(),
        "{prior} -> {merged}"
    );
}

#[test]
fn a_late_rename_cannot_lower_the_version_between_repeated_page_turns() {
    let original = md();
    let base = first(&doc(&[1, 2]), &original);
    let mut rename = original.clone();
    rename["visibleName"] = "B".into();
    rename["version"] = 2.into();
    let mut open = original.clone();
    open["lastOpened"] = "26".into();
    open["version"] = 2.into();
    let edits = [&rename, &open, &open, &rename];
    let packets = edits
        .iter()
        .enumerate()
        .map(|(i, v)| {
            save(
                &base,
                2 + i as u8,
                1,
                20 + i as u64,
                &[("metadata", Some(&original), v)],
            )
        })
        .collect::<Vec<_>>();
    let mut log = base;
    for p in &packets[1..] {
        accept(&mut log, p);
    }
    let before = field(&log, "metadata");
    accept(&mut log, &packets[0]);
    let after = field(&log, "metadata");
    assert!(
        catalogue::metadata_parent(&bytes(&before), &bytes(&after)).is_some(),
        "{before} -> {after}"
    );
}
