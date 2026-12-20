use super::*;
use crate::{legacy::Importer, log::Log, Vault};
use base64::{engine::general_purpose::STANDARD, Engine};

const PAGE: &str = "10000000-1111-4111-8111-111111111111";
const INK: &str = "10000000-1111-4111-8111-111111111111/ink";

// Sealed by cfc14857 with disposable keys. These histories use the old
// History::prepare_restore and Journal::prepare_merge, including references
// with no literal payload. No legacy writer is linked into this reader.
fn import(name: &str) -> (Log, Vec<String>) {
    let fixtures: BTreeMap<String, Vec<String>> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/restore-v2.json"
    )))
    .unwrap();
    let vault = Vault::new(&[1; 16], &[2; 32]).unwrap();
    let mut input = Importer::new(vault.clone());
    let mut pins = vec![];
    for packet in &fixtures[name] {
        let sealed = STANDARD.decode(packet).unwrap();
        let id = Vault::id(&sealed);
        input.ingest(&id, &sealed, pins.len() % 2 == 0).unwrap();
        pins.push(id);
    }
    let mut saves = vec![];
    input
        .finish(0, |package| {
            saves.push(package);
            Ok(())
        })
        .unwrap();
    let mut log = Log::new(vault);
    for p in saves.into_iter().rev() {
        log.receive(&p.save, &p.objects).unwrap();
    }
    assert!(log.pending().is_empty(), "{name}");
    for pin in &pins {
        assert!(log.contains(pin));
    }
    assert_eq!(
        file(&log, pins.last().unwrap(), INK),
        file(&log, "", INK),
        "{name}"
    );
    (log, pins)
}

fn file(log: &Log, pin: &str, key: &str) -> Option<Vec<u8>> {
    log.read(pin, key, |_| unreachable!()).unwrap()
}

mod missing_predecessor {
    use super::*;
    use crate::ink::append_projected;
    const A: Key = (1, 14);
    const B: Key = (1, 15);
    const GAP: Key = (1, 40);
    const KEY: Key = (1, 41);

    type Aliases = BTreeMap<Portable, Portable>;

    // The signed fixture erases B beside A. Restore B under an author
    // whose native UUID sorts before A's writer in an unresolved gap.
    fn restored() -> (Vec<u8>, NativeCheckpoint, Aliases) {
        let (log, pins) = import("siblings");
        let before = file(&log, &pins[0], INK).unwrap();
        let erased = log.archived_ink(&pins[1], INK).unwrap();
        let mut author = [0; 16];
        author[15] = 1;
        let (restored, aliases) =
            crate::ink::import_snapshot(erased.page(), &before, author).unwrap();
        let restore = native_changes(Some(erased.page()), &restored).unwrap();
        let signed = native_apply(Some(&erased), &[restore]).unwrap();
        assert_eq!(aliases.len(), 1);
        (before, signed, aliases)
    }

    fn append(prefix: &[u8], item: Item) -> Vec<u8> {
        let mut w = Writer {
            data: prefix.to_vec(),
            ..Writer::default()
        };
        item.write(&mut w);
        w.data
    }

    fn line(before: &[u8], key: Key, left: Key, origin: Option<Key>) -> Item<'_> {
        let mut item = read(before).items[&A];
        let Value::Line(pen, ..) = item.value else {
            unreachable!()
        };
        item.links.id = key;
        item.links.left = left;
        item.value = Value::Line(pen, key, origin);
        item
    }

    fn replay(
        before: &[u8],
        after: &[u8],
        prior: &NativeCheckpoint,
        aliases: &Aliases,
    ) -> NativeCheckpoint {
        let (edit, bytes, source, target) =
            append_projected(before, after, prior, aliases).unwrap();
        assert_eq!(source, ([1; 16], read(after).items.last().unwrap().0 .1));
        assert_eq!(source, target);
        assert!(!edit.is_empty() && edit.original().is_none());
        let output = native_apply(Some(prior), &[round_trip(&edit)]).unwrap();
        assert_eq!(bytes, output.page());
        let raw = native_changes(Some(before), after).unwrap();
        assert_eq!(output, native_apply(Some(prior), &[raw]).unwrap());
        assert_eq!(output, native_apply(Some(&output), &[edit]).unwrap());
        assert_eq!(output, native_merge(&output, prior).unwrap());
        #[cfg(unix)]
        {
            let (prev, next) =
                crate::ink::rebind_physical(before, after, aliases, || Some(prior.clone()))
                    .unwrap();
            let physical = native_changes(Some(&prev), &next).unwrap();
            assert_eq!(output, native_apply(Some(prior), &[physical]).unwrap());
        }
        output
    }

    fn label(keys: &[Portable]) -> Vec<u8> {
        let items=keys.iter().map(|(author,clock)| serde_json::json!({"authorUuid":uuid_string(*author),"clock":clock})).collect::<Vec<_>>();
        serde_json::to_vec(&serde_json::json!({"shapes":[{"shapeId":"a","kind":"geo","props":{},"state":"live","x":1,"y":0,"rotation":0,"renderRevision":"a","version":{"ts":1,"actor":"a"},"rendered":[{"partKey":"a","contentHash":"x","items":items}]}]})).unwrap()
    }

    #[test]
    fn an_erased_claim_can_precede_or_follow_its_layer_witness() {
        let (log, pins) = import("siblings");
        let raw = file(&log, &pins[0], INK).unwrap();
        let erased = file(&log, &pins[1], INK).unwrap();
        let live = live_lines(&erased).unwrap();
        let &a = live.keys().next().unwrap();
        let &b = live_lines(&raw)
            .unwrap()
            .keys()
            .find(|id| !live.contains_key(*id))
            .unwrap();
        let covered = BTreeSet::from([b]);
        for order in [[a, b], [b, a]] {
            let overlay = label(&order);
            assert!(
                crate::overlay::excludes_pens(
                    Some(&overlay),
                    &covered,
                    Some(&erased),
                    Some(&erased)
                )
                .is_some(),
                "{order:?}"
            );
            for (before, after) in [(&raw, &erased), (&erased, &raw)] {
                assert!(crate::overlay::excludes_pens(
                    Some(&overlay),
                    &covered,
                    Some(after),
                    Some(before)
                )
                .is_none());
            }
        }
        assert!(crate::overlay::excludes_pens(
            Some(&label(&[b])),
            &covered,
            Some(&erased),
            Some(&erased)
        )
        .is_none());
    }

    #[test]
    fn archived_pen_rebinding_must_retire_the_same_layer_and_payload() {
        let (old, signed, aliases) = restored();
        let (source, target) = aliases.iter().next().map(|(a, b)| (*a, *b)).unwrap();
        let (log, pins) = import("siblings");
        let desired = file(&log, &pins[1], INK).unwrap();
        let (second, _) = crate::ink::import_snapshot(signed.page(), &desired, [9; 16]).unwrap();
        let (next, reissued) = crate::ink::import_snapshot(&second, &old, [10; 16]).unwrap();
        let &replacement = reissued.get(&source).unwrap();
        let overlay = label(&[target]);
        crate::legacy::check_archived_position(
            &overlay,
            source,
            target,
            replacement,
            signed.page(),
            &next,
        );
    }
    #[test]
    fn an_original_move_keeps_both_links_and_its_identity() {
        let (before, signed, aliases) = restored();
        for left in [GAP, (1, 39), (2, 40)] {
            let tail = line(&before, KEY, left, Some(A));
            let after = append(&before, tail);
            let output = replay(&before, &after, &signed, &aliases);
            let mut table = authors(&before).unwrap();
            let names = authors(output.page()).unwrap();
            extend_authors(&mut table, &names).unwrap();
            let result =
                Page::view(output.page(), &Slots::new(&names, &table).unwrap(), &table).unwrap();
            assert!(result.items.get(&KEY) == Some(&tail));
            assert!(!result.items.contains_key(&left));
            assert_eq!(live_lines(output.page()).unwrap().len(), 3);
        }
    }

    #[test]
    fn selected_movements_keep_native_priority_on_late_delivery() {
        let (before, prior, aliases) = restored();
        let raw = append(&before, line(&before, KEY, GAP, Some(A)));
        let movement = native_changes(Some(&before), &raw).unwrap();
        let expected = native_apply(Some(&prior), std::slice::from_ref(&movement)).unwrap();
        let key = ([1; 16], KEY.1);
        for prefix in [Some(before.as_slice()), None] {
            let (page, remap) =
                crate::ink::selected_snapshot(&prior, &raw, &aliases, [8; 16], prefix, None)
                    .unwrap();
            assert!(!remap.contains_key(&key));
            let edit = native_changes(Some(prior.page()), &page).unwrap();
            let output = native_apply(Some(&prior), &[round_trip(&edit)]).unwrap();
            assert_eq!(output, expected);
            assert_eq!(
                live_line_origins(output.page()).unwrap().get(&key),
                Some(&([1; 16], A.1))
            );
            for clock in [39, 43] {
                let rival = append(&before, line(&before, (1, clock), (1, clock - 1), Some(A)));
                let rival = native_changes(Some(&before), &rival).unwrap();
                let direct =
                    native_apply(Some(&prior), &[movement.clone(), rival.clone()]).unwrap();
                assert_eq!(
                    direct,
                    native_apply(Some(&output), std::slice::from_ref(&rival)).unwrap()
                );
                assert_eq!(
                    direct,
                    native_apply(Some(&prior), &[rival, edit.clone()]).unwrap()
                );
                let marks = live_lines(direct.page()).unwrap();
                assert_eq!(marks.contains_key(&key), clock < KEY.1);
                assert_eq!(marks.contains_key(&([1; 16], clock)), clock > KEY.1);
            }
        }
    }

    #[test]
    fn selected_movements_distinguish_generated_and_authored_retirements() {
        let (before, prior, aliases) = restored();
        let old = line(&before, KEY, GAP, Some(A));
        let later = line(&before, (1, 43), (1, 42), Some(A));
        let first = append(&before, old);
        let both = append(&first, later);
        let erased = append(&before, old.erase(old.header));
        let replaced = append(&erased, later);
        let delta = |a: &[u8], b: &[u8]| native_changes(Some(a), b).unwrap();
        let apply = |cp: &NativeCheckpoint, a: &[u8], b: &[u8]| {
            native_apply(Some(cp), &[delta(a, b)]).unwrap()
        };
        let first_cp = apply(&prior, &before, &first);
        let hidden = apply(&first_cp, &first, &both);
        let explicit = apply(&first_cp, &first, &replaced);
        assert_eq!(hidden.page(), explicit.page());
        assert_ne!(hidden, explicit);
        let project = |cp: &NativeCheckpoint, raw: &[u8], prefix: Option<&[u8]>| {
            let (returned, ids) =
                crate::ink::selected_snapshot(cp, raw, &aliases, [8; 16], prefix, None).unwrap();
            assert!(ids.is_empty());
            apply(cp, cp.page(), &returned)
        };
        assert_eq!(project(&prior, &both, None), hidden);
        assert_eq!(project(&first_cp, &both, Some(&first)), hidden);
        assert_eq!(project(&first_cp, &both, None), hidden);
        assert_eq!(project(&first_cp, &replaced, None), explicit);
        assert_eq!(project(&hidden, &both, None), hidden);
        let stripped = checkpoint(hidden.page());
        assert_eq!(hidden.page(), stripped.page());
        assert!(
            crate::ink::selected_snapshot(&stripped, &both, &aliases, [8; 16], None, None)
                .is_none()
        );
        assert_ne!(apply(&hidden, &both, &replaced), hidden);
        assert!(
            crate::ink::selected_snapshot(&hidden, &replaced, &aliases, [8; 16], None, None)
                .is_none()
        );
        let with_parent = |previous| {
            crate::ink::selected_snapshot(
                &hidden,
                &replaced,
                &aliases,
                [8; 16],
                None,
                Some(previous),
            )
        };
        let (echo, ids) = with_parent(&replaced).unwrap();
        assert!(ids.is_empty());
        assert_eq!(apply(&hidden, hidden.page(), &echo), hidden);
        assert!(with_parent(&both).is_none());
        assert!(with_parent(&before).is_none());
        let mut tomb = old.erase([0, 0, 1, 8]);
        let typed = append(&before, tomb);
        assert_eq!(
            project(&first_cp, &typed, None),
            apply(&first_cp, &first, &typed)
        );
        let blank = append(&append(&before, tomb), later);
        assert!(with_parent(&blank).is_none());
        assert!(
            crate::ink::selected_snapshot(&hidden, &blank, &aliases, [8; 16], None, None).is_none()
        );
        let mut other = tomb;
        other.links.id = (2, 50);
        other.links.left = A;
        let redirected = append(&append(&before, other), later);
        let mut reverse = aliases.clone();
        reverse.insert((uuid(authors(&before).unwrap()[&2]), 50), ([1; 16], KEY.1));
        assert!(crate::ink::rebind_snapshot(&redirected, &reverse).is_some());
        assert!(
            crate::ink::selected_snapshot(&hidden, &redirected, &reverse, [8; 16], None, None)
                .is_none()
        );
        tomb.links.id = (1, 39);
        tomb.links.left = A;
        tomb.links.deleted = 3;
        for kind in [5, 8] {
            tomb.header[3] = kind;
            let compact = append(&before, tomb);
            assert!(crate::ink::selected_snapshot(
                &first_cp, &compact, &aliases, [8; 16], None, None
            )
            .is_none());
            let interval = append(&append(&before, tomb), later);
            for base in [&first_cp, &hidden] {
                assert!(crate::ink::selected_snapshot(
                    base, &interval, &aliases, [8; 16], None, None
                )
                .is_none());
            }
        }

        let retired = project(&first_cp, &erased, None);
        assert_eq!(retired, apply(&first_cp, &first, &erased));
        let rival = append(&before, line(&before, (1, 39), (1, 38), Some(A)));
        let late = apply(&retired, &before, &rival);
        assert_eq!(live_lines(late.page()), live_lines(prior.page()));
        assert!(crate::ink::selected_snapshot(
            &retired,
            &rival,
            &aliases,
            [8; 16],
            Some(&before),
            None
        )
        .is_none());
    }

    fn revived_movement() -> (Vec<u8>, NativeCheckpoint, Aliases, Portable) {
        let (before, prior, mut aliases) = restored();
        let old = line(&before, KEY, GAP, Some(A));
        let first = append(&before, old);
        let both = append(&first, line(&before, (1, 43), (1, 42), Some(A)));
        let delta = native_changes(Some(&before), &both).unwrap();
        let hidden = native_apply(Some(&prior), &[delta]).unwrap();
        let desired = crate::ink::rebind_snapshot(&first, &aliases).unwrap();
        let (bytes, ids) = crate::ink::import_snapshot(hidden.page(), &desired, [8; 16]).unwrap();
        let revived_id = ids[&([1; 16], KEY.1)];
        aliases.extend(ids);
        let cp = native_apply(
            Some(&hidden),
            &[native_changes(Some(hidden.page()), &bytes).unwrap()],
        )
        .unwrap();
        (before, cp, aliases, revived_id)
    }

    #[test]
    fn selected_movements_identify_an_erase_of_an_independent_revival() {
        let (before, cp, aliases, revived_id) = revived_movement();
        let old = line(&before, KEY, GAP, Some(A));
        let erased = append(&before, old.erase(old.header));
        let (result, ids) =
            crate::ink::selected_snapshot(&cp, &erased, &aliases, [9; 16], None, None).unwrap();
        assert!(ids.is_empty());
        let mut expected = cp.page().to_vec();
        crate::ink::retire_lines(&mut expected, HashSet::from([revived_id])).unwrap();
        let apply = |page| {
            native_apply(Some(&cp), &[native_changes(Some(cp.page()), page).unwrap()]).unwrap()
        };
        assert_eq!(apply(&result), apply(&expected));
        assert_ne!(apply(&result), checkpoint(&expected));
    }

    #[test]
    fn an_unchanged_compact_erase_preserves_the_revived_movement_evidence() {
        let (before, cp, aliases, revived_id) = revived_movement();
        let mut retired = cp.page().to_vec();
        crate::ink::retire_lines(&mut retired, HashSet::from([revived_id])).unwrap();
        let signed = native_apply(
            Some(&cp),
            &[native_changes(Some(cp.page()), &retired).unwrap()],
        )
        .unwrap();
        // The native writer retained a six-position erase across saves.
        // The fourth ID is a generated loser whose independent revival
        // was already explicitly retired in the signed checkpoint.
        let mut erase = line(&before, (1, 38), B, None);
        erase = erase.erase(erase.header);
        erase.links.deleted = 6;
        let last = line(&before, (1, 43), (1, 42), Some(A));
        let prior = append(&append(&before, erase), last.erase(last.header));
        let (same, remap) =
            crate::ink::selected_snapshot(&signed, &prior, &aliases, [9; 16], None, Some(&prior))
                .unwrap();
        assert!(remap.is_empty());
        let echo = native_changes(Some(signed.page()), &same).unwrap();
        assert_eq!(signed, native_apply(Some(&signed), &[echo]).unwrap());
        let pen = line(&before, (1, 60), KEY, None);
        let raw = append(&prior, pen);
        let project = |current, aliases: &Aliases, previous| {
            crate::ink::selected_snapshot(current, &raw, aliases, [9; 16], None, previous)
        };
        let (result, ids) = project(&signed, &aliases, Some(&prior)).unwrap();
        // This already-supported singleton must yield the same authored
        // bytes and bind only the newly inserted ordinary mark.
        let old = line(&before, KEY, GAP, Some(A));
        let single = append(&append(&before, old.erase(old.header)), pen);
        let (expected, mapped) =
            crate::ink::selected_snapshot(&signed, &single, &aliases, [9; 16], None, None).unwrap();
        assert_eq!(ids, mapped);
        assert_eq!(ids.keys().copied().collect::<Vec<_>>(), [([1; 16], 60)]);
        assert_eq!(result, expected);
        let delta = native_changes(Some(signed.page()), &result).unwrap();
        let end = native_apply(Some(&signed), &[round_trip(&delta)]).unwrap();
        assert_eq!(end, native_merge(&end, &signed).unwrap());
        assert_eq!(end, native_merge(&signed, &end).unwrap());
        assert_ne!(end, checkpoint(end.page()));
        for clock in [39, 45] {
            let late = line(&before, (1, clock), (1, clock - 1), Some(A));
            let rival = native_changes(Some(&before), &append(&before, late)).unwrap();
            let next = native_apply(Some(&end), std::slice::from_ref(&rival)).unwrap();
            assert_eq!(
                next,
                native_apply(Some(&signed), &[rival, delta.clone()]).unwrap()
            );
            assert_eq!(
                live_lines(next.page())
                    .unwrap()
                    .contains_key(&([1; 16], clock)),
                clock > 43
            );
        }
        assert!(project(&cp, &aliases, Some(&prior)).is_none());
        assert!(project(&signed, &aliases, None).is_none());
        assert!(project(&signed, &aliases, Some(&before)).is_none());
        let mut changed = erase;
        changed.links.left = A;
        let changed = append(&before, changed);
        assert!(project(&signed, &aliases, Some(&changed)).is_none());
        let nested = append(&prior, old.erase(old.header));
        assert!(project(&signed, &aliases, Some(&nested)).is_none());
        let with_nested = |base: &[u8]| {
            crate::ink::selected_snapshot(
                &signed,
                &append(base, pen),
                &aliases,
                [9; 16],
                None,
                Some(base),
            )
        };
        assert_eq!(with_nested(&nested).unwrap(), (expected, mapped));
        let mut conflicting = old.erase(old.header);
        conflicting.links.left = A;
        assert!(with_nested(&append(&prior, conflicting)).is_none());
        let reused = append(&prior, line(&before, (1, 70), B, Some(KEY)));
        assert!(project(&signed, &aliases, Some(&reused)).is_none());
        let mut unbound = aliases.clone();
        unbound.remove(&([1; 16], KEY.1));
        assert!(project(&signed, &unbound, Some(&prior)).is_none());
        let mut shared = aliases;
        shared.insert(([1; 16], 90), revived_id);
        assert!(project(&signed, &shared, Some(&prior)).is_none());
    }

    #[test]
    fn a_compact_erase_at_a_generated_placement_requires_its_exact_links() {
        let (before, cp, mut aliases) = restored();
        let first = line(&before, KEY, GAP, Some(A));
        let later = line(&before, (1, 49), (1, 48), Some(A));
        // Seven losing placements. The first remains at its original ID.
        // The other six have explicitly retired independent restorations
        // and matching nested tombstones in the physical file.
        let mut all = append(&before, first);
        let mut desired = before.clone();
        let mut nested = vec![];
        for clock in 42..48 {
            let left = (1, clock - 1);
            let item = line(&before, (1, clock), left, Some(A));
            all = append(&all, item);
            desired = append(&desired, line(&before, (1, clock), left, None));
            nested.push(item.erase(item.header));
        }
        let all = append(&all, later);
        let apply = |cp, from, to| {
            native_apply(Some(cp), &[native_changes(Some(from), to).unwrap()]).unwrap()
        };
        let hidden = apply(&cp, &before, &all);
        let desired = crate::ink::rebind_snapshot(&desired, &aliases).unwrap();
        let (restored, copies) =
            crate::ink::import_snapshot(hidden.page(), &desired, [8; 16]).unwrap();
        assert_eq!(copies.len(), nested.len());
        let revived = apply(&hidden, hidden.page(), &restored);
        let mut retired = revived.page().to_vec();
        crate::ink::retire_lines(&mut retired, copies.values().copied().collect()).unwrap();
        let signed = apply(&revived, revived.page(), &retired);
        aliases.extend(copies);
        let mut erase = first.erase(first.header);
        erase.links.deleted = 7;
        let snapshot = |row| {
            nested
                .iter()
                .fold(append(&before, row), |p, &r| append(&p, r))
        };
        let raw = snapshot(erase);
        let project = |raw, previous| {
            crate::ink::selected_snapshot(&signed, raw, &aliases, [9; 16], None, Some(previous))
        };
        let (same, remap) = project(&raw, &raw).unwrap();
        assert!(remap.is_empty());
        let delta = native_changes(Some(signed.page()), &same).unwrap();
        assert_eq!(signed, native_apply(Some(&signed), &[delta]).unwrap());
        let mut different = erase;
        different.links.left = A;
        let changed = snapshot(different);
        assert!(project(&changed, &changed).is_none());
        assert!(project(&raw, &all).is_none());
    }

    #[test]
    fn selected_movements_preserve_only_proven_archived_stamps_and_origins() {
        let (before, prior, aliases) = restored();
        for (stamp, from) in [((0, 1), A), (KEY, (1, 19))] {
            let mut item = line(&before, KEY, GAP, Some(from));
            let Value::Line(pen, ..) = item.value else {
                unreachable!()
            };
            item.value = Value::Line(pen, stamp, Some(from));
            let raw = append(&before, item);
            let known = native_apply(
                Some(&prior),
                &[native_changes(Some(&before), &raw).unwrap()],
            )
            .unwrap();
            let project = |current| {
                crate::ink::selected_snapshot(current, &raw, &aliases, [8; 16], None, None)
            };
            assert!(project(&prior).is_none());
            let (result, ids) = project(&known).unwrap();
            assert!(ids.is_empty());
            assert!(native_changes(Some(known.page()), &result)
                .unwrap()
                .is_empty());
        }
    }

    #[test]
    fn selected_movements_keep_an_unbound_native_family_without_inventing_a_pen() {
        let (before, prior, aliases) = restored();
        let family = (1, 19);
        let raw = append(&before, line(&before, KEY, GAP, Some(family)));
        let project = |raw: &[u8], previous: &[u8], prefix: Option<&[u8]>| {
            crate::ink::selected_snapshot(&prior, raw, &aliases, [8; 16], prefix, Some(previous))
        };
        let delta = |raw: &[u8]| native_changes(Some(&before), raw).unwrap();
        let direct = native_apply(Some(&prior), &[delta(&raw)]).unwrap();
        for prefix in [None, Some(before.as_slice())] {
            let (page, ids) = project(&raw, &before, prefix).unwrap();
            assert!(ids.is_empty());
            let edit = native_changes(Some(prior.page()), &page).unwrap();
            let installed = native_apply(Some(&prior), &[edit]).unwrap();
            assert_eq!(installed, direct);
            assert!(!live_lines(installed.page())
                .unwrap()
                .contains_key(&([1; 16], family.1)));
            for clock in [39, 43] {
                let rival = append(
                    &before,
                    line(&before, (1, clock), (1, clock - 1), Some(family)),
                );
                let late = native_apply(Some(&installed), &[delta(&rival)]).unwrap();
                assert_eq!(
                    late,
                    native_apply(Some(&prior), &[delta(&rival), delta(&raw)]).unwrap()
                );
                assert_eq!(
                    live_lines(late.page())
                        .unwrap()
                        .contains_key(&([1; 16], KEY.1)),
                    clock < KEY.1
                );
            }
        }
        let mark = line(&before, (1, 18), B, None);
        let mut compact = mark.erase(mark.header);
        compact.links.deleted = 3;
        let covering = append(&before, compact);
        assert!(project(&raw, &covering, None).is_none());
        compact.links.id = (1, 39);
        assert!(project(&raw, &append(&before, compact), None).is_none());
        let mut foreign = compact;
        foreign.links.deleted = 1;
        foreign.parent = ROOT;
        foreign.links.left = family;
        assert!(project(&raw, &append(&before, foreign), None).is_none());
        assert!(project(&raw, &raw, Some(&before)).is_none());
        let different_author = append(&before, line(&before, KEY, GAP, Some((2, 19))));
        assert!(project(&different_author, &before, None).is_none());
    }

    #[test]
    fn selected_movements_cannot_swap_two_fixed_origins_to_match_a_physical_order() {
        let (before, prior, aliases) = restored();
        let mut scene = read(&before);
        let names = authors(&before).unwrap();
        scene.items[&B].links.right = (2, 12);
        let with_moves = |page: &Page| {
            let prefix = page.write(&names, &names, 0).unwrap();
            let a = append(&prefix, line(&before, KEY, GAP, Some(A)));
            append(&a, line(&before, (1, 43), (1, 42), Some(B)))
        };
        let ordered = with_moves(&scene);
        let [a, b] = [A, B].map(|k| {
            scene
                .order
                .iter()
                .position(|r| *r == Record::Item(k))
                .unwrap()
        });
        scene.order.swap(a, b);
        let reversed = with_moves(&scene);
        assert_eq!(checkpoint(&ordered), checkpoint(&reversed));
        let selection = |raw| {
            crate::ink::selected_snapshot(&prior, raw, &aliases, [8; 16], None, Some(&before))
        };
        assert!(selection(&ordered).is_some());
        assert!(selection(&reversed).is_none());
    }

    #[test]
    fn selected_movements_release_an_independent_revival_when_reopening_reorders_a_highlight() {
        let (before, _, _) = restored();
        let mut base = before.clone();
        // Sort the highlight author before the two existing writers.
        let mut author = [0; 16];
        author[15] = 2;
        add_authors(&mut base, vec![(3, author)]).unwrap();
        let names = authors(&base).unwrap();
        let mut page = read(&base);
        for id in [A, B] {
            page.items[&id].links.left = END;
            page.items[&id].links.right = END;
        }
        let base = page.write(&names, &names, 0).unwrap();

        // First restore the highlight between A and B. Erasing B later
        // leaves this right link in the replacement. The original highlight
        // has an open right boundary and otherwise identical contents.
        let (pdf, pins) = import("pdf");
        let printed = file(&pdf, &pins[1], INK).unwrap();
        let mut highlight = *read(&printed)
            .items
            .values()
            .find(|item| matches!(item.value, Value::Glyph(_)))
            .unwrap();
        highlight.links = Links {
            id: (3, 16),
            left: A,
            right: END,
            deleted: 0,
        };
        highlight.parent = page.items[&A].parent;
        let added = append(&base, highlight);
        let removed = append(&base, highlight.erase(highlight.header));
        let erased = checkpoint(&removed);
        let (observed, mut aliases) =
            crate::ink::import_snapshot(erased.page(), &added, [4; 16]).unwrap();
        let delta = native_changes(Some(erased.page()), &observed).unwrap();
        let revived = native_apply(Some(&erased), &[delta]).unwrap();

        let erase = |cp: &NativeCheckpoint, (s, c): Key| {
            let mut gone = cp.page().to_vec();
            crate::ink::retire_lines(&mut gone, HashSet::from([(uuid(names[&s]), c)])).unwrap();
            let delta = native_changes(Some(cp.page()), &gone).unwrap();
            native_apply(Some(cp), &[delta]).unwrap()
        };
        let with_highlight = erase(&revived, B);
        let b = page.items[&B];
        page.items[&B] = b.erase(b.header);
        let base = page.write(&names, &names, 0).unwrap();

        // The replacement of a retired move keeps pointing to that highlight.
        let moved = line(&before, (2, 18), highlight.links.id, Some(A));
        let first = append(&base, highlight);
        let prefix = append(&first, moved);
        let rebound = |bytes| crate::ink::rebind_snapshot(bytes, &aliases).unwrap();
        let delta = native_changes(Some(&rebound(&first)), &rebound(&prefix)).unwrap();
        let original = native_apply(Some(&with_highlight), &[delta]).unwrap();
        let erased = erase(&original, moved.links.id);
        let (observed, retired) =
            crate::ink::import_snapshot(erased.page(), original.page(), [5; 16]).unwrap();
        aliases.extend(retired);
        let delta = native_changes(Some(erased.page()), &observed).unwrap();
        let installed = native_apply(Some(&erased), &[delta]).unwrap();

        // The two ordinary retries reopen with the highlight behind the
        // revived pen. Only the verified independent replacement can move.
        let tail = line(&before, (2, 19), moved.links.id, None);
        let raw = append(&prefix, tail);
        let id = |(s, c): Key| (uuid(names[&s]), c);
        let old = aliases[&id(moved.links.id)];
        let select = |author, base, prior| {
            crate::ink::selected_snapshot(&installed, &raw, &aliases, author, base, prior)
        };
        let parent = Some(prefix.as_slice());
        let writer = [6; 16];
        assert!(select(writer, parent, None).is_none());

        // A complete rewrite can store the two root siblings in a
        // different order. Its revived move still has the exact prior frame.
        let mut scene = read(&raw);
        let [a, b] = [A, B].map(|id| {
            scene
                .order
                .iter()
                .position(|r| *r == Record::Item(id))
                .unwrap()
        });
        scene.order.swap(a, b);
        let rewritten = scene.write(&names, &names, 0).unwrap();
        assert!(!rewritten.starts_with(&prefix));
        let full = |cp, prior| {
            crate::ink::selected_snapshot(cp, &rewritten, &aliases, writer, None, prior)
        };
        assert!(full(&installed, None).is_none());
        let mut changed = read(&prefix);
        changed.items[&moved.links.id].links.left = A;
        let changed = changed.write(&names, &names, 0).unwrap();
        assert!(full(&installed, Some(&changed)).is_none());

        // A child remains a dependency after its own placement is erased.
        let table = authors(installed.page()).unwrap();
        let slot = |name| *table.iter().find(|(_, u)| **u == name).unwrap().0;
        let child = line(
            &before,
            (slot(names[&2]), 30),
            (slot(names[&A.0]), A.1),
            Some((slot(uuid(old.0)), old.1)),
        );
        let appended = append(installed.page(), child);
        let change = native_changes(Some(installed.page()), &appended).unwrap();
        let live = native_apply(Some(&installed), &[change]).unwrap();
        let hidden = erase(&live, (2, 30));
        assert!(full(&hidden, parent).is_none());
        assert!(
            crate::ink::selected_snapshot(&hidden, &raw, &aliases, writer, parent, parent)
                .is_none()
        );

        // A writer whose ordinary rebuild already fits must keep that assignment.
        let mut early = [0; 16];
        early[15] = 4;
        let (stable_page, stable) = select(early, parent, parent).unwrap();
        assert!(!stable.contains_key(&old));
        assert_eq!(select(early, None, parent), Some((stable_page, stable)));

        // An omitted live movement has no explicit erase in the rewrite.
        let extra = line(&before, (2, 31), A, Some(B));
        let prior = append(&prefix, extra);
        let added = native_changes(Some(&prefix), &prior).unwrap();
        let other = native_apply(Some(&installed), &[added]).unwrap();
        assert!(full(&other, Some(&prior)).is_none());
        let retained = append(&rewritten, extra);
        let (page, keys) =
            crate::ink::selected_snapshot(&other, &retained, &aliases, writer, None, Some(&prior))
                .unwrap();
        assert!(keys.contains_key(&old));
        assert!(!keys.contains_key(&id(extra.links.id)));
        assert_eq!(live_line_origins(&page), live_line_origins(other.page()));

        let (observed, mut ids) = select(writer, parent, parent).unwrap();
        let (page, replacements) = full(&installed, parent).unwrap();
        assert_eq!(replacements, ids);
        assert_eq!(page, observed);
        let edit = native_changes(Some(installed.page()), &observed).unwrap();
        let result = native_apply(Some(&installed), &[round_trip(&edit)]).unwrap();
        assert_eq!(native_merge(&result, &installed).unwrap(), result);
        for target in aliases.values_mut() {
            *target = ids.remove(target).unwrap();
        }
        ids.extend(aliases);
        let (again, unchanged) =
            crate::ink::selected_snapshot(&result, &raw, &ids, [7; 16], None, Some(&raw)).unwrap();
        assert!(unchanged.is_empty());
        assert!(native_changes(Some(result.page()), &again)
            .unwrap()
            .is_empty());

        let expected = [A, highlight.links.id, moved.links.id, tail.links.id].map(|k| ids[&id(k)]);
        for bytes in [observed.as_slice(), result.page()] {
            let table = authors(bytes).unwrap();
            let view = read(bytes);
            let items = view
                .items
                .values()
                .filter(|row| row.parent == moved.parent)
                .collect::<Vec<_>>();
            assert_eq!(
                items
                    .iter()
                    .filter(|row| row.value == highlight.value && row.header == highlight.header)
                    .count(),
                1
            );
            let seq = items
                .iter()
                .map(|row| changes::sequence_item(row.links, 1, &table))
                .collect::<Vec<_>>();
            for order in [
                crate::order::sequence(&seq, true).unwrap(),
                crate::order::file_sequence(seq).unwrap(),
            ] {
                let visible = order
                    .into_iter()
                    .filter_map(|i| {
                        let row = items[i];
                        let (s, c) = row.links.id;
                        (row.value != Value::Empty).then(|| (uuid(table[&s]), c))
                    })
                    .collect::<Vec<_>>();
                assert_eq!(visible, expected);
            }
        }

        // The original native winner still defeats a late rival.
        let late = append(&first, line(&before, (2, 17), A, Some(A)));
        let rival = native_changes(Some(&first), &late).unwrap();
        let after = native_apply(Some(&result), std::slice::from_ref(&rival)).unwrap();
        assert_eq!(
            after,
            native_apply(Some(&installed), &[rival, edit]).unwrap()
        );
        assert!(!live_lines(after.page()).unwrap().contains_key(&id((2, 17))));
        #[cfg(unix)]
        {
            let (prev, next) =
                crate::ink::rebind_physical(&raw, &raw, &ids, || Some(result.clone())).unwrap();
            assert!(native_changes(Some(&prev), &next).unwrap().is_empty());
        }
    }

    #[test]
    fn selected_movements_preserve_an_existing_crossing_assignment() {
        let (before, prior, mut aliases) = restored();
        let first = line(&before, KEY, B, Some(A));
        let mut next = line(&before, (1, 43), B, Some(B));
        next.links.right = (2, 12);
        let previous = append(&append(&before, first), next);
        let raw = append(&append(&before, next), first);
        let base = crate::ink::rebind_snapshot(&before, &aliases).unwrap();
        let target = crate::ink::rebind_snapshot(&previous, &aliases).unwrap();
        let one = crate::ink::rebind_snapshot(&append(&before, next), &aliases).unwrap();
        let movement = native_changes(Some(&base), &one).unwrap();
        let installed = native_apply(Some(&prior), &[movement]).unwrap();
        let mut gone = installed.page().to_vec();
        crate::ink::retire_lines(&mut gone, HashSet::from([([1; 16], 43)])).unwrap();
        let erasure = native_changes(Some(installed.page()), &gone).unwrap();
        let erased = native_apply(Some(&installed), &[erasure]).unwrap();
        let (page, replacements) =
            crate::ink::import_snapshot(erased.page(), &target, [8; 16]).unwrap();
        let restore = native_changes(Some(erased.page()), &page).unwrap();
        let revived = native_apply(Some(&erased), &[restore]).unwrap();
        aliases.extend(replacements);
        let (_, ids) =
            crate::ink::selected_snapshot(&revived, &raw, &aliases, [9; 16], None, Some(&previous))
                .unwrap();
        assert!(ids.contains_key(&aliases[&([1; 16], KEY.1)]));
        assert!(!ids.contains_key(&aliases[&([1; 16], 43)]));
    }

    #[test]
    fn selected_movements_reorder_only_replacements_of_erased_native_winners() {
        reorder_erased_winners(0, None, false).unwrap();
        reorder_erased_winners(0, Some([0, 2, 2, 5]), false).unwrap();
        reorder_erased_winners(2, Some([0, 0, 2, 5]), false).unwrap();
        for header in [[0, 1, 2, 5], [0, 0, 1, 5], [0, 0, 3, 5], [0, 0, 1, 8]] {
            assert!(reorder_erased_winners(0, Some(header), false).is_none());
        }
        assert!(reorder_erased_winners(1, Some([0, 2, 2, 5]), false).is_none());
    }

    #[test]
    fn selected_movements_keep_the_old_mixed_erase_assignment() {
        reorder_erased_winners(0, Some([0, 2, 2, 5]), true).unwrap();
    }

    fn reorder_erased_winners(minimum: u8, header: Option<[u8; 4]>, mixed: bool) -> Option<()> {
        let (before, prior, mut aliases) = restored();
        let pen = |key, left, origin| {
            let mut row = line(&before, key, left, Some(origin));
            row.header = [0, minimum, 2, 5];
            row
        };
        let second = (1, 43);
        let first = pen(KEY, B, A);
        let mut next = pen(second, B, B);
        next.links.right = (2, 12);
        let child = pen((1, 45), KEY, (1, 19));
        let previous = append(&append(&append(&before, first), next), child);
        let raw = append(&append(&append(&before, next), first), child);
        let base = crate::ink::rebind_snapshot(&before, &aliases).unwrap();
        let desired = crate::ink::rebind_snapshot(&previous, &aliases).unwrap();
        let moves = native_changes(Some(&base), &desired).unwrap();
        let installed = native_apply(Some(&prior), &[moves]).unwrap();
        let mut gone = installed.page().to_vec();
        let winners = HashSet::from([([1; 16], KEY.1), ([1; 16], second.1), ([1; 16], 45)]);
        crate::ink::retire_lines(&mut gone, winners.clone()).unwrap();
        if let Some(header) = header {
            let names = authors(&gone).unwrap();
            let mut page = read(&gone);
            for (&(slot, clock), row) in &mut page.items {
                if slot != 0
                    && winners.contains(&(uuid(names[&slot]), clock))
                    && (!mixed || clock == second.1)
                {
                    assert!(row.value == Value::Empty && row.links.deleted == 1);
                    row.header = header;
                }
            }
            gone = page.write(&names, &names, 0).unwrap();
        }
        let erasure = native_changes(Some(installed.page()), &gone).unwrap();
        let erased = native_apply(Some(&installed), &[erasure]).unwrap();
        let (page, replacements) =
            crate::ink::import_snapshot(erased.page(), &desired, [8; 16]).unwrap();
        let restore = native_changes(Some(erased.page()), &page).unwrap();
        let revived = native_apply(Some(&erased), &[restore]).unwrap();
        assert_eq!(replacements.len(), 3);
        aliases.extend(replacements.clone());
        let (page, ids) = crate::ink::selected_snapshot(
            &revived,
            &raw,
            &aliases,
            [9; 16],
            None,
            Some(&previous),
        )?;
        assert!(!ids.is_empty());
        if mixed {
            assert!(ids.contains_key(&aliases[&([1; 16], KEY.1)]));
            assert!(!ids.contains_key(&aliases[&([1; 16], second.1)]));
        }
        assert!(ids
            .keys()
            .all(|id| replacements.values().any(|old| old == id)));
        let delta = native_changes(Some(revived.page()), &page).unwrap();
        let output = native_apply(Some(&revived), &[round_trip(&delta)]).unwrap();
        assert_eq!(native_merge(&output, &erased).unwrap(), output);
        if let Some(header) = header {
            let names = authors(output.page()).unwrap();
            let observed = read(output.page());
            let originals = observed.items.iter().filter(|&(&(slot, clock), _)| {
                slot != 0 && winners.contains(&(uuid(names[&slot]), clock))
            });
            assert_eq!(originals.clone().count(), winners.len());
            for (_, row) in originals {
                if !mixed || row.links.id.1 == second.1 {
                    assert_eq!(row.header, header);
                }
                assert!(row.value == Value::Empty && row.links.deleted == 1);
            }
        }
        let late = append(&before, line(&before, (1, 39), B, Some(A)));
        let edit = native_changes(Some(&before), &late).unwrap();
        let after = native_apply(Some(&output), std::slice::from_ref(&edit)).unwrap();
        assert_eq!(after, native_apply(Some(&revived), &[edit, delta]).unwrap());
        let visible = live_lines(after.page()).unwrap();
        assert!(!visible.contains_key(&([1; 16], 39)));
        assert!(winners.iter().all(|id| !visible.contains_key(id)));
        let mut composed = aliases.clone();
        for id in composed.values_mut() {
            *id = ids.get(id).copied().unwrap_or(*id);
        }
        let (unchanged, no_op) =
            crate::ink::selected_snapshot(&output, &raw, &composed, [10; 16], None, Some(&raw))
                .unwrap();
        assert!(no_op.is_empty());
        assert!(native_changes(Some(output.page()), &unchanged)
            .unwrap()
            .is_empty());
        #[cfg(unix)]
        {
            let (prev, next) =
                crate::ink::rebind_physical(&raw, &raw, &composed, || Some(output.clone()))
                    .unwrap();
            assert!(native_changes(Some(&prev), &next).unwrap().is_empty());
        }
        // The next signed append can still name the old winner. The
        // replacement must survive both native replay and a fresh read.
        let mut stroke = line(&before, (1, 46), (1, 45), None);
        stroke.header = [0, minimum, 2, 5];
        let extended = append(&raw, stroke);
        let (observed, next_ids) = crate::ink::selected_snapshot(
            &output,
            &extended,
            &composed,
            [10; 16],
            Some(&raw),
            Some(&raw),
        )
        .unwrap();
        assert_eq!(next_ids.len(), 1);
        let new_id = next_ids[&([1; 16], 46)];
        let delta = native_changes(Some(output.page()), &observed).unwrap();
        let appended = native_apply(Some(&output), &[round_trip(&delta)]).unwrap();
        let visible = live_lines(appended.page()).unwrap();
        assert!(visible.contains_key(&new_id));
        assert_eq!(visible.len(), live_lines(output.page()).unwrap().len() + 1);
        assert_eq!(
            live_line_origins(output.page()),
            live_line_origins(appended.page())
        );
        assert_eq!(native_merge(&appended, &erased).unwrap(), appended);
        #[cfg(unix)]
        {
            let mut following = composed.clone();
            following.extend(next_ids);
            let (prev, next) =
                crate::ink::rebind_physical(&extended, &extended, &following, || {
                    Some(appended.clone())
                })
                .unwrap();
            assert!(native_changes(Some(&prev), &next).unwrap().is_empty());
        }
        // Rebinding erases the origin field from both pen payloads. Swapped
        // family claims therefore look identical after projection.
        let first = pen(KEY, B, B);
        let mut next = pen(second, B, A);
        next.links.right = (2, 12);
        let switched = append(&append(&append(&before, first), next), child);
        let reversed = append(&append(&append(&before, next), first), child);
        assert!(crate::ink::selected_snapshot(
            &revived,
            &reversed,
            &aliases,
            [9; 16],
            None,
            Some(&switched),
        )
        .is_none());
        Some(())
    }

    #[test]
    fn selected_movements_can_reorder_verified_independent_revivals() {
        let (before, prior, mut aliases) = restored();
        let second = (1, 43);
        let first = line(&before, KEY, B, Some(A));
        let mut next = line(&before, second, B, Some(B));
        next.links.right = (2, 12);
        let previous = append(&append(&before, first), next);
        let raw = append(&append(&before, next), first);
        assert_eq!(checkpoint(&raw), checkpoint(&previous));
        let desired = crate::ink::rebind_snapshot(&previous, &aliases).unwrap();
        let (page, replacements) =
            crate::ink::import_snapshot(prior.page(), &desired, [8; 16]).unwrap();
        let restore = native_changes(Some(prior.page()), &page).unwrap();
        let revived = native_apply(Some(&prior), &[restore]).unwrap();
        assert_eq!(replacements.len(), 2);
        aliases.extend(replacements.clone());
        let project = |raw: &[u8], previous: Option<&[u8]>| {
            crate::ink::selected_snapshot(&revived, raw, &aliases, [9; 16], None, previous)
        };
        assert!(project(&previous, Some(&previous)).unwrap().1.is_empty());
        assert!(project(&raw, None).is_none());
        assert!(project(&raw, Some(&before)).is_none());
        let (page, ids) = project(&raw, Some(&previous)).unwrap();
        assert!(!ids.is_empty());
        assert!(ids
            .keys()
            .all(|old| replacements.values().any(|id| id == old)));
        let change = native_changes(Some(revived.page()), &page).unwrap();
        let end = native_apply(Some(&revived), &[round_trip(&change)]).unwrap();
        assert_eq!(native_merge(&end, &revived).unwrap(), end);
        // Even if both replacements look independent on disk, a winner
        // erased since then still depends on its original family.
        let names = authors(revived.page()).unwrap();
        let mut moved = revived.page().to_vec();
        let mut children = HashSet::new();
        for &(author, clock) in replacements.values() {
            let slot = names.iter().find(|(_, u)| uuid(**u) == author).unwrap().0;
            let origin = (*slot, clock);
            let id = (*slot, clock + 10);
            let mut next = read(revived.page()).items[&origin];
            let Value::Line(pen, ..) = next.value else {
                panic!()
            };
            next.value = Value::Line(pen, id, Some(origin));
            next.links.id = id;
            next.links.left = origin;
            next.links.right = END;
            moved = append(&moved, next);
            children.insert((author, id.1));
        }
        let installed = native_apply(
            Some(&revived),
            &[native_changes(Some(revived.page()), &moved).unwrap()],
        )
        .unwrap();
        let mut erased = installed.page().to_vec();
        crate::ink::retire_lines(&mut erased, children).unwrap();
        let expired = native_apply(
            Some(&installed),
            &[native_changes(Some(installed.page()), &erased).unwrap()],
        )
        .unwrap();
        let select =
            |cp| crate::ink::selected_snapshot(cp, &raw, &aliases, [9; 16], None, Some(&previous));
        assert!(select(&expired).is_none());
        assert!(select(&checkpoint(expired.page())).is_some());
        // An actual movement can keep a translated insertion link to the
        // first replacement. Do not strand that link on a second restore.
        for left in [KEY, second] {
            let incoming = append(&raw, line(&before, (1, 60), left, Some((1, 19))));
            let (page, moved) = project(&incoming, Some(&previous)).unwrap();
            assert!(!moved.contains_key(&aliases[&([1; 16], left.1)]));
            let edit = native_changes(Some(revived.page()), &page).unwrap();
            let output = native_apply(Some(&revived), &[edit]).unwrap();
            let mut continued = aliases.clone();
            for id in continued.values_mut() {
                *id = moved.get(id).copied().unwrap_or(*id);
            }
            let (same, next) = crate::ink::selected_snapshot(
                &output,
                &incoming,
                &continued,
                [9; 16],
                None,
                Some(&incoming),
            )
            .unwrap();
            assert!(next.is_empty());
            assert!(native_changes(Some(output.page()), &same)
                .unwrap()
                .is_empty());
        }
        for id in aliases.values_mut() {
            *id = ids.get(id).copied().unwrap_or(*id);
        }
        let (again, ids) =
            crate::ink::selected_snapshot(&end, &raw, &aliases, [9; 16], None, Some(&raw)).unwrap();
        assert!(ids.is_empty());
        assert!(native_changes(Some(end.page()), &again).unwrap().is_empty());
        #[cfg(unix)]
        {
            let (prev, next) =
                crate::ink::rebind_physical(&raw, &raw, &aliases, || Some(end.clone())).unwrap();
            assert!(native_changes(Some(&prev), &next).unwrap().is_empty());
        }
    }

    #[test]
    fn selected_movements_keep_older_links_when_the_origin_was_rebound_later() {
        let (before, prior, aliases) = restored();
        let raw = append(&before, line(&before, KEY, B, Some(B)));
        let delta = native_changes(Some(&before), &raw).unwrap();
        let known = native_apply(Some(&prior), &[delta]).unwrap();
        let (page, ids) =
            crate::ink::selected_snapshot(&known, &raw, &aliases, [8; 16], None, None).unwrap();
        assert!(ids.is_empty());
        assert!(native_changes(Some(known.page()), &page)
            .unwrap()
            .is_empty());
        assert_eq!(
            live_line_origins(&page).unwrap()[&([1; 16], KEY.1)],
            ([1; 16], B.1)
        );
        // The physical mapping would put this rival in a different family.
        // Erasing the old placement by hand cannot resolve that discrepancy.
        let rival = append(&raw, line(&before, (1, 43), (1, 42), Some(B)));
        assert!(
            crate::ink::selected_snapshot(&known, &rival, &aliases, [8; 16], Some(&raw), None)
                .is_none()
        );
    }

    #[test]
    fn selected_movements_keep_chained_moves_in_either_record_order() {
        let (before, prior, aliases) = restored();
        let first = line(&before, KEY, GAP, Some(A));
        let second = line(&before, (1, 43), (1, 42), Some(KEY));
        for [one, two] in [[first, second], [second, first]] {
            let raw = append(&append(&before, one), two);
            let (page, ids) =
                crate::ink::selected_snapshot(&prior, &raw, &aliases, [8; 16], None, None).unwrap();
            assert!(ids.is_empty());
            let project = |old: &[u8], after: &[u8]| {
                native_apply(Some(&prior), &[native_changes(Some(old), after).unwrap()]).unwrap()
            };
            assert_eq!(project(prior.page(), &page), project(&before, &raw));
        }
    }

    #[test]
    fn selected_movements_require_a_real_source_and_a_proven_alias() {
        let (before, prior, aliases) = restored();
        let project = |raw: &[u8], ids: &Aliases| {
            crate::ink::selected_snapshot(&prior, raw, ids, [8; 16], None, None)
        };
        for bad in [KEY, GAP, (0, 11), (1, 43), (2, 14)] {
            let raw = append(&before, line(&before, KEY, GAP, Some(bad)));
            assert!(project(&raw, &aliases).is_none());
        }
        let first = line(&before, (1, 20), B, None);
        let mut compact = first.erase(first.header);
        compact.links.deleted = 3;
        for clock in [20, 21, 22] {
            let raw = append(
                &append(&before, compact),
                line(&before, KEY, GAP, Some((1, clock))),
            );
            assert!(project(&raw, &aliases).is_none());
        }
        let earlier = append(&before, compact);
        let delta = native_changes(Some(&before), &earlier).unwrap();
        let old = native_apply(Some(&prior), &[delta]).unwrap();
        let singleton = append(&before, first.erase(first.header));
        let raw = append(&singleton, line(&before, KEY, GAP, Some((1, 20))));
        assert!(crate::ink::selected_snapshot(&old, &raw, &aliases, [8; 16], None, None).is_none());
        // A previous restore already gave B a new placement. A move of
        // B competes in that exact family with the original move ID.
        let raw = append(&before, line(&before, KEY, B, Some(B)));
        let (page, ids) = project(&raw, &aliases).unwrap();
        assert!(ids.is_empty());
        assert_eq!(
            live_line_origins(&page).unwrap().get(&([1; 16], KEY.1)),
            aliases.get(&([1; 16], B.1))
        );
        #[cfg(unix)]
        {
            let (old, next) =
                crate::ink::rebind_physical(&before, &raw, &aliases, || Some(prior.clone()))
                    .unwrap();
            let apply = |old, after| {
                native_apply(Some(&prior), &[native_changes(Some(old), after).unwrap()]).unwrap()
            };
            assert_eq!(apply(&old, &next), apply(prior.page(), &page));
        }
        let forward = append(&before, line(&before, (1, 16), B, Some(A)));
        assert!(project(&forward, &aliases).is_none());
        let mut broken = aliases.clone();
        broken.insert(([1; 16], B.1), ([3; 16], 23));
        assert!(project(&raw, &broken).is_none());
        let mut collision = aliases.clone();
        collision.insert(([1; 16], KEY.1), ([4; 16], 22));
        assert!(project(&raw, &collision).is_none());
        let plain = append(&before, line(&before, KEY, GAP, Some(A)));
        for clock in [KEY.1, A.1, GAP.1] {
            let mut stale = aliases.clone();
            stale.insert(([9; 16], 99), ([1; 16], clock));
            assert!(project(&plain, &stale).is_none());
        }
        let rebound = aliases[&([1; 16], B.1)];
        let mut stale = aliases.clone();
        stale.insert(([9; 16], 99), rebound);
        assert!(project(&raw, &stale).is_none());
        let mut chained = aliases.clone();
        chained.insert(rebound, ([9; 16], 99));
        assert!(project(&raw, &chained).is_none());
    }

    #[test]
    fn selected_movements_restore_the_physical_link_after_a_later_alias() {
        let (before, prior, mut aliases) = restored();
        let previous = append(&before, line(&before, KEY, GAP, Some(A)));
        let desired = crate::ink::rebind_snapshot(&previous, &aliases).unwrap();
        let mut author = [0; 16];
        author[15] = 2;
        let (restored, replacement) =
            crate::ink::import_snapshot(prior.page(), &desired, author).unwrap();
        let bound = replacement[&([1; 16], KEY.1)];
        aliases.extend(replacement);
        let restore = native_changes(Some(prior.page()), &restored).unwrap();
        let revived = native_apply(Some(&prior), &[restore]).unwrap();
        let key = (1, KEY.1 + 1);
        assert!(bound.1 >= key.1);
        let raw = append(&previous, line(&before, key, KEY, Some((1, 19))));
        let project = |cp, base| {
            crate::ink::selected_snapshot(cp, &raw, &aliases, [9; 16], base, Some(&previous))
        };
        let (page, ids) = project(&revived, Some(previous.as_slice())).unwrap();
        assert!(ids.is_empty());
        let edit = native_changes(Some(revived.page()), &page).unwrap();
        let result = native_apply(Some(&revived), &[edit]).unwrap();
        let delta = native_changes(Some(&previous), &raw).unwrap();
        assert_eq!(result, native_apply(Some(&revived), &[delta]).unwrap());
        assert!(project(&revived, None).is_none());
        assert!(project(&prior, Some(previous.as_slice())).is_none());
        #[cfg(unix)]
        {
            let (prev, next) =
                crate::ink::rebind_physical(&raw, &raw, &aliases, || Some(result.clone())).unwrap();
            assert!(native_changes(Some(&prev), &next).unwrap().is_empty());
        }
    }

    #[test]
    fn archive_move_preserves_a_live_independent_copy_at_a_later_clock() {
        let (base, _, _) = restored();
        let mut source = read(&base);
        let names = authors(&base).unwrap();
        // The archival pen uses an older stamp. Its earlier erase may
        // declare a different minimum version from the restored pen.
        let Value::Line(pen, _, None) = source.items[&B].value else {
            unreachable!()
        };
        source.items[&B].value = Value::Line(pen, (0, 1), None);
        source.items[&B].header = [0, 2, 2, 5];
        let before = source.write(&names, &names, 0).unwrap();
        source.items[&B] = source.items[&B].erase([0, 0, 2, 5]);
        let erased = checkpoint(&source.write(&names, &names, 0).unwrap());
        let mut author = [0; 16];
        author[15] = 1;
        let (restored, aliases) =
            crate::ink::import_snapshot(erased.page(), &before, author).unwrap();
        let edit = native_changes(Some(erased.page()), &restored).unwrap();
        let prior = native_apply(Some(&erased), &[edit]).unwrap();
        let key = (1, B.1 + 1);
        let original = ([1; 16], B.1);
        let copy = aliases[&original];
        assert!(copy.1 >= key.1);
        let raw = append(&before, line(&before, key, (1, 8), Some(B)));
        let delta = native_changes(Some(&before), &raw).unwrap();
        let exact = native_apply(Some(&prior), std::slice::from_ref(&delta)).unwrap();
        assert!(live_lines(exact.page()).unwrap().contains_key(&copy));
        assert!(live_lines(&raw).unwrap().contains_key(&original));
        assert_eq!(
            live_line_origins(exact.page()).unwrap()[&([1; 16], key.1)],
            original
        );
        let (page, ids) = crate::ink::selected_snapshot(
            &prior,
            &raw,
            &aliases,
            [9; 16],
            Some(&before),
            Some(&before),
        )
        .unwrap();
        assert!(ids.is_empty());
        let edit = native_changes(Some(prior.page()), &page).unwrap();
        let result = native_apply(Some(&prior), &[edit]).unwrap();
        assert_eq!(result, exact);
        let rival = append(&raw, line(&before, (1, 44), (1, 43), Some(B)));
        let archived = native_changes(Some(&raw), &rival).unwrap();
        let expected = native_apply(Some(&result), std::slice::from_ref(&archived)).unwrap();
        assert_eq!(
            native_apply(Some(&prior), &[archived, delta]).unwrap(),
            expected
        );
        assert!(live_lines(expected.page()).unwrap().contains_key(&copy));
        let (selection, more) = crate::ink::selected_snapshot(
            &result,
            &rival,
            &aliases,
            [9; 16],
            Some(&raw),
            Some(&raw),
        )
        .expect("a later rival must keep the original family");
        assert!(more.is_empty());
        let next = native_changes(Some(result.page()), &selection).unwrap();
        assert_eq!(native_apply(Some(&result), &[next]).unwrap(), expected);
        let project = |cp: &NativeCheckpoint,
                       raw: &[u8],
                       map: &Aliases,
                       prefix: Option<&[u8]>,
                       prior: Option<&[u8]>| {
            crate::ink::selected_snapshot(cp, raw, map, [9; 16], prefix, prior)
        };
        let (again, unchanged) = project(&result, &raw, &aliases, None, Some(&raw)).unwrap();
        assert!(unchanged.is_empty());
        assert!(native_changes(Some(result.page()), &again)
            .unwrap()
            .is_empty());
        assert!(project(&prior, &raw, &aliases, None, Some(&before)).is_none());
        assert!(project(&prior, &raw, &aliases, Some(&before), None).is_none());
        assert!(project(&erased, &raw, &aliases, Some(&before), Some(&before)).is_none());
        let mut ambiguous = aliases.clone();
        ambiguous.insert(([4; 16], 25), copy);
        assert!(project(&prior, &raw, &ambiguous, Some(&before), Some(&before)).is_none());
        let mut retired_source = raw.clone();
        crate::ink::retire_lines(&mut retired_source, [original].into()).unwrap();
        let mut retired_copy = result.page().to_vec();
        crate::ink::retire_lines(&mut retired_copy, [copy].into()).unwrap();
        let erase_copy = native_changes(Some(result.page()), &retired_copy).unwrap();
        let only_move = native_apply(Some(&result), &[erase_copy]).unwrap();
        let (selected, ids) =
            project(&result, &retired_source, &aliases, None, Some(&raw)).unwrap();
        assert!(ids.is_empty());
        let erase = native_changes(Some(result.page()), &selected).unwrap();
        assert_eq!(native_apply(Some(&result), &[erase]).unwrap(), only_move);
        for payload in [true, false] {
            let mut altered = read(&before);
            let row = &mut altered.items[&B];
            if payload {
                row.value = Value::Line((pen.0, Some(7)), (0, 1), None);
            } else {
                row.links.left = if row.links.left == END { A } else { END };
            }
            let forged = altered.write(&names, &names, 0).unwrap();
            let changed = append(&forged, line(&before, key, (1, 8), Some(B)));
            let suffix = native_changes(Some(&forged), &changed).unwrap();
            assert_eq!(native_apply(Some(&prior), &[suffix]).unwrap(), exact);
            assert!(project(&prior, &changed, &aliases, Some(&forged), Some(&forged)).is_none());
        }
        #[cfg(unix)]
        {
            let (prev, next) =
                crate::ink::rebind_physical(&raw, &rival, &aliases, || Some(result.clone()))
                    .unwrap();
            let physical = native_changes(Some(&prev), &next).unwrap();
            assert_eq!(native_apply(Some(&result), &[physical]).unwrap(), expected);
            let mut retired = raw.clone();
            crate::ink::retire_lines(&mut retired, [([1; 16], key.1)].into()).unwrap();
            let erase = native_changes(Some(&raw), &retired).unwrap();
            let exact = native_apply(Some(&result), &[erase]).unwrap();
            let (prev, next) =
                crate::ink::rebind_physical(&raw, &retired, &aliases, || Some(result.clone()))
                    .unwrap();
            let physical = native_changes(Some(&prev), &next).unwrap();
            assert_eq!(native_apply(Some(&result), &[physical]).unwrap(), exact);
            assert!(live_lines(exact.page()).unwrap().contains_key(&copy));
            // After both movements are physically erased there is no
            // live movement row to carry the original family. The tablet
            // still has its signed installation and the same aliases.
            let mut gone = rival.clone();
            crate::ink::retire_lines(&mut gone, [([1; 16], key.1), ([1; 16], 44)].into()).unwrap();
            let (prev, next) =
                crate::ink::rebind_physical(&rival, &gone, &aliases, || Some(expected.clone()))
                    .unwrap();
            let erase = native_changes(Some(&prev), &next).unwrap();
            let cleared = native_apply(Some(&expected), &[erase]).unwrap();
            let direct = native_changes(Some(&rival), &gone).unwrap();
            assert_eq!(cleared, native_apply(Some(&expected), &[direct]).unwrap());
            let arrive = |base: &[u8], clock| {
                append(base, line(&before, (1, clock), (1, clock - 1), Some(B)))
            };
            for clock in [43, 45] {
                let late = arrive(&gone, clock);
                let raw_change = native_changes(Some(&gone), &late).unwrap();
                let exact = native_apply(Some(&cleared), &[raw_change]).unwrap();
                let id = ([1; 16], clock);
                assert_eq!(
                    live_lines(exact.page()).unwrap().contains_key(&id),
                    clock > 44
                );
                for signed in [&expected, &cleared] {
                    let (prev, next) = crate::ink::rebind_physical(&gone, &late, &aliases, || {
                        Some(signed.clone())
                    })
                    .expect("the signed tombstone identifies this rival's original family");
                    let edit = native_changes(Some(&prev), &next).unwrap();
                    let actual = native_apply(Some(&cleared), &[edit]).unwrap();
                    assert_eq!(
                        live_lines(actual.page()).unwrap().contains_key(&id),
                        clock > 44,
                        "an erased winner must continue to suppress a lower rival"
                    );
                    assert_eq!(actual, exact);
                }
            }
            let late = arrive(&gone, 43);
            assert!(crate::ink::rebind_physical(&gone, &late, &aliases, || None).is_none());
            let check = |prev: &[u8], next: &[u8], map| {
                crate::ink::rebind_physical(prev, next, map, || Some(expected.clone()))
            };
            assert!(check(&gone, &late, &ambiguous).is_none());
            let mut altered = read(&gone);
            altered.items[&(1, 44)].links.left = A;
            let changed = altered.write(&names, &names, 0).unwrap();
            assert!(check(&changed, &arrive(&changed, 43), &aliases).is_none());
            assert!(check(&gone, &arrive(&changed, 43), &aliases).is_none());
            altered.items.shift_remove(&(1, 44)).unwrap();
            altered.order.retain(|r| *r != Record::Item((1, 44)));
            let omitted = altered.write(&names, &names, 0).unwrap();
            assert!(check(&omitted, &arrive(&omitted, 43), &aliases).is_none());
            assert!(check(&gone, &arrive(&omitted, 43), &aliases).is_none());
            let (prev, next) = crate::ink::rebind_physical(&raw, &retired_source, &aliases, || {
                Some(result.clone())
            })
            .expect("explicitly retiring the independent copy must preserve the move");
            let physical = native_changes(Some(&prev), &next).unwrap();
            assert_eq!(native_apply(Some(&result), &[physical]).unwrap(), only_move);
            let mut altered = read(&retired_source);
            let left = &mut altered.items[&B].links.left;
            *left = if *left == END { A } else { END };
            let changed = altered.write(&names, &names, 0).unwrap();
            assert!(
                crate::ink::rebind_physical(&raw, &changed, &aliases, || Some(result.clone()),)
                    .is_none()
            );
            altered.items.shift_remove(&B).unwrap();
            altered.order.retain(|r| *r != Record::Item(B));
            let omitted = altered.write(&names, &names, 0).unwrap();
            assert!(
                crate::ink::rebind_physical(&raw, &omitted, &aliases, || Some(result.clone()),)
                    .is_none()
            );
        }
    }

    #[test]
    fn a_restored_page_can_contain_the_copy_without_the_original_singleton() {
        let (before, signed, aliases) = restored();
        let original = ([1; 16], B.1);
        let copy = aliases[&original];
        let names = authors(signed.page()).unwrap();
        let mut installed = read(signed.page());
        // The archived prefix still has B. The installed page only kept
        // the new identity minted for it by an earlier restoration.
        let slot = *names
            .iter()
            .find(|(_, u)| uuid(**u) == original.0)
            .unwrap()
            .0;
        let retired = (slot, B.1);
        installed.items.shift_remove(&retired).unwrap();
        installed.order.retain(|r| *r != Record::Item(retired));
        let prior = checkpoint(&installed.write(&names, &names, 0).unwrap());
        let key = (1, B.1 + 1);
        assert!(copy.1 >= key.1);
        let raw = append(&before, line(&before, key, (1, 8), Some(B)));
        let delta = native_changes(Some(&before), &raw).unwrap();
        let exact = native_apply(Some(&prior), &[delta]).unwrap();
        let select = |cp: &NativeCheckpoint, names: &Aliases, previous: Option<&[u8]>| {
            crate::ink::selected_snapshot(cp, &raw, names, [9; 16], Some(&before), previous)
        };
        let (page, ids) = select(&prior, &aliases, Some(&before))
            .expect("the original ID is free and the exact copy survives");
        assert!(ids.is_empty());
        let edit = native_changes(Some(prior.page()), &page).unwrap();
        let applied = native_apply(Some(&prior), std::slice::from_ref(&edit)).unwrap();
        assert_eq!(applied, exact);
        assert_eq!(native_apply(Some(&applied), &[edit]).unwrap(), exact);
        assert_eq!(
            live_line_origins(applied.page()).unwrap()[&([1; 16], key.1)],
            original
        );
        assert!(live_lines(applied.page()).unwrap().contains_key(&copy));
        assert!(!read(applied.page()).items.contains_key(&retired));
        assert!(select(&prior, &aliases, None).is_none());
        let mut ambiguous = aliases.clone();
        ambiguous.insert(([8; 16], 25), copy);
        assert!(select(&prior, &ambiguous, Some(&before)).is_none());
        #[cfg(unix)]
        {
            let project = |old: &[u8], new: &[u8], signed: &NativeCheckpoint| {
                let (old, new) =
                    crate::ink::rebind_physical(old, new, &aliases, || Some(signed.clone()))?;
                native_changes(Some(&old), &new)
            };
            let apply = |cp: &NativeCheckpoint, old: &[u8], new: &[u8]| {
                native_apply(Some(cp), &[native_changes(Some(old), new).unwrap()]).unwrap()
            };
            let clear = |raw: &[u8], id| {
                let mut page = raw.to_vec();
                crate::ink::retire_lines(&mut page, [id].into()).unwrap();
                page
            };
            assert!(project(&raw, &raw, &applied).unwrap().is_empty());
            let rival = append(&raw, line(&before, (1, 44), (1, 43), Some(B)));
            let expected = apply(&applied, &raw, &rival);
            let edit = project(&raw, &rival, &applied).unwrap();
            assert_eq!(native_apply(Some(&applied), &[edit]).unwrap(), expected);
            let erased_copy = clear(applied.page(), copy);
            let only_move = apply(&applied, applied.page(), &erased_copy);
            let retired_source = clear(&raw, original);
            let erase = project(&raw, &retired_source, &applied)
                .expect("retire a copy without an installed original");
            assert_eq!(native_apply(Some(&applied), &[erase]).unwrap(), only_move);
            let active = ([1; 16], key.1);
            let gone = clear(&raw, active);
            let only_copy = apply(&applied, &raw, &gone);
            let erase = project(&raw, &gone, &applied).unwrap();
            assert_eq!(native_apply(Some(&applied), &[erase]).unwrap(), only_copy);
            let both = clear(&gone, original);
            let expected_gone = apply(&only_copy, only_copy.page(), &clear(only_copy.page(), copy));
            let erase = project(&gone, &both, &applied).expect("retire the remaining copy");
            assert_eq!(
                native_apply(Some(&only_copy), &[erase]).expect("installed copy links"),
                expected_gone
            );
            let erase =
                project(&retired_source, &both, &applied).expect("retire the remaining movement");
            assert_eq!(
                native_apply(Some(&only_move), &[erase]).unwrap(),
                expected_gone
            );
            assert!(project(&both, &both, &applied).unwrap().is_empty());
            let extra = append(&both, line(&before, (1, 47), (1, 8), None));
            let delta = project(&both, &extra, &applied).unwrap();
            assert_eq!(
                native_apply(Some(&expected_gone), &[delta]).unwrap(),
                apply(&expected_gone, &both, &extra)
            );
            let mut forged = read(&retired_source);
            let left = &mut forged.items[&B].links.left;
            *left = if *left == END { A } else { END };
            let physical = authors(&raw).unwrap();
            let changed = forged.write(&physical, &physical, 0).unwrap();
            assert!(project(&raw, &changed, &applied).is_none());
            forged.items.shift_remove(&B).unwrap();
            forged.order.retain(|r| *r != Record::Item(B));
            let omitted = forged.write(&physical, &physical, 0).unwrap();
            assert!(project(&raw, &omitted, &applied).is_none());
            assert!(
                crate::ink::rebind_physical(&raw, &retired_source, &ambiguous, || Some(
                    applied.clone()
                ))
                .is_none()
            );
            // Clearing the true winner and its rival removes both
            // movement links. Their original family still ranks late moves.
            let ended = clear(&clear(&rival, active), ([1; 16], 44));
            let cleared = apply(&expected, &rival, &ended);
            let edit = project(&rival, &ended, &expected).unwrap();
            assert_eq!(native_apply(Some(&expected), &[edit]).unwrap(), cleared);
            for clock in [43, 45] {
                let late = append(&ended, line(&before, (1, clock), (1, clock - 1), Some(B)));
                let exact = apply(&cleared, &ended, &late);
                for signed in [&expected, &cleared] {
                    let edit = project(&ended, &late, signed).expect("preserve the erased winner");
                    let actual = native_apply(Some(&cleared), &[edit]).unwrap();
                    assert_eq!(
                        live_lines(actual.page())
                            .unwrap()
                            .contains_key(&([1; 16], clock)),
                        clock > 44
                    );
                    assert_eq!(actual, exact);
                }
            }
        }
        let target = installed
            .items
            .values_mut()
            .find(|row| row.links.id.1 == copy.1 && row.links.id.0 != slot)
            .unwrap();
        let Value::Line(pen, stamp, None) = target.value else {
            panic!()
        };
        target.value = Value::Line((pen.0, Some(7)), stamp, None);
        let altered = checkpoint(&installed.write(&names, &names, 0).unwrap());
        assert!(select(&altered, &aliases, Some(&before)).is_none());
    }

    #[test]
    fn archive_move_preserves_an_earlier_physical_family() {
        let (before, prior, aliases) = restored();
        let bound = aliases[&([1; 16], B.1)];
        let names = authors(prior.page()).unwrap();
        let mut live = read(prior.page());
        let original = *live
            .items
            .keys()
            .find(|&&id| id.0 != 0 && (uuid(names[&id.0]), id.1) == ([1; 16], B.1))
            .unwrap();
        // v2 permits the same singleton with a different minimum reader.
        let mut header = live.items[&original].header;
        header[1] ^= 2;
        let (_, alias) = live
            .items
            .iter_mut()
            .find(|(&id, _)| id.0 != 0 && (uuid(names[&id.0]), id.1) == bound)
            .unwrap();
        *alias = alias.erase(header);
        let gone = live.write(&names, &names, 0).unwrap();
        let erase = native_changes(Some(prior.page()), &gone).unwrap();
        let revived = native_apply(Some(&prior), &[erase]).unwrap();
        let names = authors(&before).unwrap();
        let mut source = read(&before);
        source.items[&B] = source.items[&B].erase(header);
        let previous = source.write(&names, &names, 0).unwrap();
        let key = (1, B.1 + 1);
        assert!(bound.1 >= key.1);
        let raw = append(&previous, line(&before, key, (1, 8), Some(B)));
        let project = |cp, base, older| {
            crate::ink::selected_snapshot(cp, &raw, &aliases, [9; 16], base, older)
        };
        // Even an unused registration belongs to the authenticated edit.
        let mut extra = previous.clone();
        add_authors(&mut extra, vec![(3, [7; 16])]).unwrap();
        assert_eq!(extra[HEADER.len() + 7], 9);
        extra[HEADER.len() + 6] += 1;
        let with_extra = append(&extra, line(&before, key, (1, 8), Some(B)));
        let (observed, names_changed) = crate::ink::selected_snapshot(
            &revived,
            &with_extra,
            &aliases,
            [9; 16],
            Some(&extra),
            Some(&extra),
        )
        .unwrap();
        assert!(names_changed.is_empty());
        let archived = native_changes(Some(&extra), &with_extra).unwrap();
        let projected = native_changes(Some(revived.page()), &observed).unwrap();
        assert_eq!(
            native_apply(Some(&revived), &[archived]).unwrap(),
            native_apply(Some(&revived), &[projected]).unwrap(),
        );
        let (page, ids) = project(&revived, Some(&previous), Some(&previous)).unwrap();
        assert!(ids.is_empty());
        let edit = native_changes(Some(revived.page()), &page).unwrap();
        let result = native_apply(Some(&revived), &[edit]).unwrap();
        let delta = native_changes(Some(&previous), &raw).unwrap();
        assert_eq!(result, native_apply(Some(&revived), &[delta]).unwrap());
        assert_eq!(
            live_line_origins(result.page()).unwrap()[&([1; 16], key.1)],
            ([1; 16], B.1)
        );
        assert!(project(&revived, None, Some(&previous)).is_none());
        assert!(project(&revived, Some(&previous), None).is_none());
        assert!(project(&revived, Some(&previous), Some(&before)).is_none());
        // The payload and the appended frame still match. Changing one
        // link in the predecessor must invalidate the original proof.
        let mut altered = read(&previous);
        let left = &mut altered.items[&B].links.left;
        *left = if *left == END { A } else { END };
        let wrong = altered.write(&names, &names, 0).unwrap();
        let forged = append(&wrong, line(&before, key, (1, 8), Some(B)));
        let original_delta = native_changes(Some(&wrong), &forged).unwrap();
        assert_eq!(
            native_apply(Some(&revived), &[original_delta]).unwrap(),
            result
        );
        assert!(crate::ink::selected_snapshot(
            &revived,
            &forged,
            &aliases,
            [9; 16],
            Some(&wrong),
            Some(&wrong)
        )
        .is_none());
        assert!(project(&prior, Some(&previous), Some(&previous)).is_none());
        #[cfg(unix)]
        {
            assert!(
                crate::ink::rebind_physical(&raw, &forged, &aliases, || Some(result.clone()))
                    .is_none()
            );
            let mut lost = read(&raw);
            lost.items.shift_remove(&B).unwrap();
            lost.order.retain(|r| *r != Record::Item(B));
            let lost = lost.write(&names, &names, 0).unwrap();
            assert!(
                crate::ink::rebind_physical(&raw, &lost, &aliases, || Some(result.clone()))
                    .is_none()
            );
        }
        let mut reverse = vec![native_changes(Some(&previous), &raw).unwrap()];
        let mut current = result;
        let mut physical = raw;
        for clock in [44, 46, 48] {
            let rival = append(
                &physical,
                line(&before, (1, clock), (1, clock - 1), Some(B)),
            );
            let archived = native_changes(Some(&physical), &rival).unwrap();
            reverse.insert(0, archived.clone());
            let expected = native_apply(Some(&current), &[archived]).unwrap();
            assert_eq!(native_apply(Some(&revived), &reverse).unwrap(), expected);
            let (new, ids) = crate::ink::selected_snapshot(
                &current,
                &rival,
                &aliases,
                [9; 16],
                Some(&physical),
                Some(&physical),
            )
            .unwrap();
            assert!(ids.is_empty());
            let next = native_changes(Some(current.page()), &new).unwrap();
            assert_eq!(native_apply(Some(&current), &[next]).unwrap(), expected);
            assert_eq!(
                live_line_origins(expected.page()).unwrap()[&([1; 16], clock)],
                ([1; 16], B.1)
            );
            #[cfg(unix)]
            {
                let (prev, next) =
                    crate::ink::rebind_physical(&physical, &physical, &aliases, || {
                        Some(current.clone())
                    })
                    .unwrap();
                assert!(native_changes(Some(&prev), &next).unwrap().is_empty());
                let (prev, next) = crate::ink::rebind_physical(&physical, &rival, &aliases, || {
                    Some(current.clone())
                })
                .unwrap();
                let rebound = native_changes(Some(&prev), &next).unwrap();
                assert_eq!(native_apply(Some(&current), &[rebound]).unwrap(), expected);
            }
            physical = rival;
            current = expected;
        }
        #[cfg(unix)]
        {
            let mut erased = physical.clone();
            crate::ink::retire_lines(&mut erased, [([1; 16], 48)].into()).unwrap();
            let delta = native_changes(Some(&physical), &erased).unwrap();
            let expected = native_apply(Some(&current), &[delta]).unwrap();
            let (old, new) =
                crate::ink::rebind_physical(&physical, &erased, &aliases, || Some(current.clone()))
                    .unwrap();
            let physical_erase = native_changes(Some(&old), &new).unwrap();
            assert_eq!(
                native_apply(Some(&current), &[physical_erase]).unwrap(),
                expected
            );
            let stripped = checkpoint(current.page());
            assert!(
                crate::ink::rebind_physical(&physical, &erased, &aliases, || Some(stripped))
                    .is_none()
            );
        }
    }

    #[test]
    fn selected_movements_retire_the_alias_of_a_newly_hidden_move() {
        let (before, prior, mut aliases) = restored();
        let previous = append(&before, line(&before, KEY, GAP, Some(A)));
        let desired = crate::ink::rebind_snapshot(&previous, &aliases).unwrap();
        let (restored, replacement) =
            crate::ink::import_snapshot(prior.page(), &desired, [8; 16]).unwrap();
        let bound = replacement[&([1; 16], KEY.1)];
        aliases.extend(replacement);
        let restore = native_changes(Some(prior.page()), &restored).unwrap();
        let revived = native_apply(Some(&prior), &[restore]).unwrap();
        let raw = append(&previous, line(&before, (1, 43), (1, 42), Some(A)));
        let mut erased = revived.page().to_vec();
        crate::ink::retire_lines(&mut erased, HashSet::from([bound])).unwrap();
        let retirement = native_changes(Some(revived.page()), &erased).unwrap();
        let placement = native_changes(Some(&previous), &raw).unwrap();
        let expected = native_apply(Some(&revived), &[retirement, placement]).unwrap();
        for prefix in [None, Some(previous.as_slice())] {
            let (page, ids) = crate::ink::selected_snapshot(
                &revived,
                &raw,
                &aliases,
                [9; 16],
                prefix,
                Some(&previous),
            )
            .unwrap();
            assert!(ids.is_empty());
            let edit = native_changes(Some(revived.page()), &page).unwrap();
            let end = native_apply(Some(&revived), &[edit]).unwrap();
            assert_eq!(end, expected);
            assert_eq!(native_merge(&end, &revived).unwrap(), end);
            #[cfg(unix)]
            {
                let (prev, next) =
                    crate::ink::rebind_physical(&raw, &raw, &aliases, || Some(end.clone()))
                        .unwrap();
                assert!(native_changes(Some(&prev), &next).unwrap().is_empty());
            }
        }
        assert!(crate::ink::selected_snapshot(
            &revived,
            &raw,
            &aliases,
            [9; 16],
            None,
            Some(&before)
        )
        .is_none());
        assert!(
            crate::ink::selected_snapshot(&revived, &raw, &aliases, [9; 16], None, Some(&raw))
                .is_none()
        );
        // An older import could install both an independent replacement
        // and the winning native movement. Both files and the selected
        // checkpoint then attest to the very same higher placement.
        let winner = native_changes(Some(&previous), &raw).unwrap();
        let both = native_apply(Some(&revived), &[winner]).unwrap();
        let (page, ids) =
            crate::ink::selected_snapshot(&both, &raw, &aliases, [9; 16], None, Some(&raw))
                .unwrap();
        assert!(ids.is_empty());
        let edit = native_changes(Some(both.page()), &page).unwrap();
        assert_eq!(native_apply(Some(&both), &[edit]).unwrap(), expected);
        let changed = append(&previous, line(&before, (1, 43), KEY, Some(A)));
        assert!(crate::ink::selected_snapshot(
            &both,
            &raw,
            &aliases,
            [9; 16],
            None,
            Some(&changed)
        )
        .is_none());
        let desired = crate::ink::rebind_snapshot(&raw, &aliases).unwrap();
        let (saved, mut mapped) =
            crate::ink::import_snapshot(revived.page(), &desired, [7; 16]).unwrap();
        let new = mapped[&([1; 16], 43)];
        for id in aliases.values_mut() {
            if let Some(next) = mapped.remove(id) {
                *id = next;
            }
        }
        aliases.extend(mapped);
        let loser = aliases[&([1; 16], KEY.1)];
        let prior = native_apply(
            Some(&revived),
            &[native_changes(Some(revived.page()), &saved).unwrap()],
        )
        .unwrap();
        assert!(live_lines(prior.page()).unwrap().contains_key(&loser));
        let (page, ids) =
            crate::ink::selected_snapshot(&prior, &raw, &aliases, [9; 16], None, Some(&raw))
                .unwrap();
        assert!(ids.is_empty());
        let result = native_apply(
            Some(&prior),
            &[native_changes(Some(prior.page()), &page).unwrap()],
        )
        .unwrap();
        let live = live_lines(result.page()).unwrap();
        assert!(live.contains_key(&new));
        assert!(!live.contains_key(&loser));
        #[cfg(unix)]
        {
            let (prev, next) =
                crate::ink::rebind_physical(&raw, &raw, &aliases, || Some(result.clone())).unwrap();
            assert!(native_changes(Some(&prev), &next).unwrap().is_empty());
        }
    }

    #[test]
    fn selected_movements_respect_an_earlier_explicit_revival() {
        let (before, prior, mut aliases) = restored();
        let raw = append(&before, line(&before, KEY, GAP, Some(A)));
        let desired = crate::ink::rebind_snapshot(&raw, &aliases).unwrap();
        let (restored, replacement) =
            crate::ink::import_snapshot(prior.page(), &desired, [8; 16]).unwrap();
        assert!(replacement.contains_key(&([1; 16], KEY.1)));
        aliases.extend(replacement);
        let edit = native_changes(Some(prior.page()), &restored).unwrap();
        let revived = native_apply(Some(&prior), &[edit]).unwrap();
        let project =
            |cp, prefix| crate::ink::selected_snapshot(cp, &raw, &aliases, [9; 16], prefix, None);
        let (kept, ids) = project(&revived, None).unwrap();
        assert!(ids.is_empty());
        let edit = native_changes(Some(revived.page()), &kept).unwrap();
        assert_eq!(native_apply(Some(&revived), &[edit]).unwrap(), revived);
        assert!(project(&prior, None).is_none());
        assert!(project(&revived, Some(before.as_slice())).is_none());
        // An older restored ordinary pen has the same projected value.
        // It cannot prove an incoming movement at that reused ID.
        let ordinary = append(&before, line(&before, KEY, GAP, None));
        let prior_from = |previous| {
            crate::ink::selected_snapshot(&revived, &raw, &aliases, [9; 16], None, Some(previous))
        };
        assert!(prior_from(&raw).is_some());
        assert!(prior_from(&ordinary).is_none());
        assert!(prior_from(&append(&before, line(&before, KEY, GAP, Some(B)))).is_none());
    }

    #[test]
    fn a_carried_loser_requires_the_original_witness() {
        let (before, mut prior, aliases) = restored();
        // The first movement itself becomes the origin of two placements.
        let mut previous = before.clone();
        for (clock, origin) in [(41, A), (43, KEY), (45, KEY)] {
            let next = append(
                &previous,
                line(&before, (1, clock), (1, clock - 1), Some(origin)),
            );
            prior = replay(&previous, &next, &prior, &aliases);
            previous = next;
        }
        let visible = |cp: &NativeCheckpoint, clock| {
            live_lines(cp.page())
                .unwrap()
                .contains_key(&([1; 16], clock))
        };
        assert!(visible(&prior, 41) && visible(&prior, 45) && !visible(&prior, 43));

        // A later move of A hides the first winner. The file still has
        // the losing placement of the second family at 43.
        let next = append(&previous, line(&before, (1, 46), (1, 45), Some(A)));
        let output = replay(&previous, &next, &prior, &aliases);
        assert!(!visible(&output, 41) && !visible(&output, 43));
        assert!(visible(&output, 45) && visible(&output, 46));

        // Identical bytes alone no longer distinguish this from a user erase.
        let stripped = checkpoint(prior.page());
        assert_eq!(stripped.page(), prior.page());
        assert_ne!(stripped, prior);
        assert!(append_projected(&previous, &next, &stripped, &aliases).is_none());
        let mut changed = append(&before, line(&before, KEY, GAP, Some(A)));
        changed = append(&changed, line(&before, (1, 43), GAP, Some(KEY)));
        changed = append(&changed, line(&before, (1, 45), (1, 44), Some(KEY)));
        let later = append(&changed, line(&before, (1, 46), (1, 45), Some(A)));
        assert!(append_projected(&changed, &later, &prior, &aliases).is_none());
        // A bound predecessor can itself be the movement origin.
        let same = append(&previous, line(&before, (1, 46), (1, 45), Some((1, 45))));
        replay(&previous, &same, &prior, &aliases);
        for from in [None, Some((2, 47)), Some(B), Some((1, 39))] {
            let other = append(&previous, line(&before, (1, 46), (1, 45), from));
            assert!(append_projected(&previous, &other, &prior, &aliases).is_none());
        }
        let head = append(&previous, line(&before, (1, 46), END, Some(A)));
        assert!(append_projected(&previous, &head, &prior, &aliases).is_none());
        for clock in [A.1, 41, 43, 45] {
            let mut ambiguous = aliases.clone();
            ambiguous.insert(([9; 16], 99), ([1; 16], clock));
            assert!(append_projected(&previous, &next, &prior, &ambiguous).is_none());
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_physical_erase_preserves_the_prior_winner() {
        let (before, signed, aliases) = restored();
        let tail = line(&before, KEY, GAP, Some(A));
        let after = append(&before, tail);
        let output = replay(&before, &after, &signed, &aliases);
        let bind = |next: &[u8]| {
            let (old, next) =
                crate::ink::rebind_physical(&after, next, &aliases, || Some(output.clone()))
                    .unwrap();
            native_changes(Some(&old), &next).unwrap()
        };
        assert!(bind(&after).is_empty());
        let removed = append(&before, tail.erase(tail.header));
        let last = native_apply(Some(&output), &[bind(&removed)]).unwrap();
        assert_eq!(
            live_lines(last.page()).unwrap(),
            live_lines(signed.page()).unwrap()
        );
        assert_eq!(native_merge(&last, &output).unwrap(), last);
        let rival = line(&before, (1, 39), (1, 38), Some(A));
        assert!(append_projected(&before, &append(&before, rival), &last, &aliases).is_none());
    }

    #[test]
    fn unresolved_or_ambiguous_origins_and_covered_gaps_are_refused() {
        let (before, signed, aliases) = restored();
        let tail = line(&before, KEY, GAP, Some(A));
        let after = append(&before, tail);
        let rejects = |prefix: &[u8], item| {
            assert!(append_projected(prefix, &append(prefix, item), &signed, &aliases).is_none());
        };
        for from in [None, Some(GAP), Some(B), Some((1, 39)), Some((2, 14))] {
            rejects(&before, line(&before, KEY, GAP, from));
        }
        for left in [(0, 40), (1, 42)] {
            rejects(&before, line(&before, KEY, left, Some(A)));
        }
        for clock in [A.1, GAP.1, KEY.1] {
            let mut ambiguous = aliases.clone();
            ambiguous.insert(([9; 16], 99), ([1; 16], clock));
            assert!(append_projected(&before, &after, &signed, &ambiguous).is_none());
        }
        let mut erase = tail.erase(tail.header);
        erase.links.id = (1, 39);
        erase.links.left = B;
        erase.links.deleted = 2;
        rejects(&append(&before, erase), tail);
        assert!(append_projected(&before, &append(&after, erase), &signed, &aliases).is_none());
        erase.links.id = (2, 45);
        erase.links.deleted = 1;
        erase.links.left = GAP;
        rejects(&append(&before, erase), tail);
    }

    #[test]
    fn a_compact_delete_does_not_identify_a_movement_origin() {
        let (before, signed, aliases) = restored();
        let first = (1, 20);
        let item = line(&before, first, A, None);
        let mut erase = item.erase(item.header);
        erase.links.deleted = 2;
        let prefix = append(&before, erase);
        let delta = native_changes(Some(&before), &prefix).unwrap();
        let prior = native_apply(Some(&signed), &[delta]).unwrap();
        let after = append(&prefix, line(&before, KEY, GAP, Some(first)));
        assert!(append_projected(&prefix, &after, &prior, &aliases).is_none());
    }

    #[test]
    fn matching_checkpoints_do_not_prove_physical_order() {
        let (before, signed, aliases) = restored();
        let tail = line(&before, KEY, GAP, Some(A));
        let mut page = read(&before);
        let slots = authors(&before).unwrap();
        // When B is read before A and its right link is unresolved, a
        // physical reopen shows B first despite identical checkpoints.
        page.items[&B].links.right = (2, 12);
        let ordered = page.write(&slots, &slots, 0).unwrap();
        let [first, second] = [A, B].map(|k| {
            page.order
                .iter()
                .position(|r| *r == Record::Item(k))
                .unwrap()
        });
        page.order.swap(first, second);
        let reversed = page.write(&slots, &slots, 0).unwrap();
        assert_eq!(checkpoint(&ordered), checkpoint(&reversed));
        assert!(append_projected(&ordered, &append(&ordered, tail), &signed, &aliases).is_some());
        assert!(append_projected(&reversed, &append(&reversed, tail), &signed, &aliases).is_none());
    }

    #[test]
    fn restored_neighbors_keep_the_established_binding_rules() {
        // The actual third selection restores B under a different UUID.
        // A gap would put the new move before B. Naming B preserves order.
        let (log, pins) = import("siblings");
        let before = file(&log, &pins[0], INK).unwrap();
        let other = log.archived_ink(&pins[2], INK).unwrap();
        let b = *live_lines(other.page())
            .unwrap()
            .keys()
            .find(|id| id.1 == 16)
            .unwrap();
        let ids = BTreeMap::from([(([1; 16], B.1), b)]);
        let project = |item| append_projected(&before, &append(&before, item), &other, &ids);
        assert!(project(line(&before, KEY, GAP, Some(A))).is_none());
        let (_, _, old, new) = project(line(&before, KEY, B, Some(A))).unwrap();
        assert_eq!(old, ([1; 16], KEY.1));
        assert_eq!(old, new);

        // The equal revived clock still needs a later alias on a fresh pen.
        let (edit, bytes, old, new) = project(line(&before, (1, 16), B, None)).unwrap();
        assert_eq!(old, ([1; 16], 16));
        assert_ne!(old.0, new.0);
        assert!(new.1 > b.1);
        assert_eq!(bytes, native_apply(Some(&other), &[edit]).unwrap().page());
    }
}

#[test]
fn each_signed_selection_revives_and_retires_just_the_chosen_strokes() {
    let cases: &[(&str, &[&str])] = &[
        ("adopt", &["a", "ab", "ab", "a", "a", "ac", "ac"]),
        ("reused", &["a", "a", "ab", "ac", "ac"]),
        ("paired", &["a", "", "", "a", "a", "a"]),
        ("siblings", &["ab", "a", "ab", "ab", "abc", "abd", "abcd"]),
        ("erased", &["ab", "a", "ab", "ab", "ac", "abd", "acd"]),
    ];
    for &(name, selections) in cases {
        let (log, pins) = import(name);
        assert_eq!(pins.len(), selections.len());
        for (pin, expected) in pins.iter().zip(selections) {
            let bytes = file(&log, pin, INK).unwrap();
            let mut colors = live_lines(&bytes)
                .unwrap()
                .values()
                .map(|(pen, _, _)| char::from(b'a' + pen.0[7]))
                .collect::<Vec<_>>();
            colors.sort();
            assert_eq!(colors.iter().collect::<String>(), *expected, "{name}");
        }
    }
    let (log, pins) = import("reused");
    let original = file(&log, &pins[2], INK).unwrap();
    let retired_id = live_lines(&original)
        .unwrap()
        .into_iter()
        .find(|(_, (pen, _, _))| pen.0[7] == 1)
        .unwrap()
        .0;
    let result = file(&log, "", INK).unwrap();
    let ids = HashSet::from([retired_id]);
    assert_eq!(retired(&result, &ids), Some(ids));
}

#[test]
fn overlay_tracks_the_same_recreated_mark_through_the_next_append() {
    let (log, pins) = import("shape");
    let mut links = vec![];
    for pin in &pins {
        let raw = file(&log, pin, &format!("{PAGE}/overlay")).unwrap();
        let data: serde_json::Value = serde_json::from_slice(&raw).unwrap();
        let item = &data["shapes"][0]["rendered"][0]["items"][0];
        let id = (
            item["authorUuid"].as_str().unwrap().to_owned(),
            item["clock"].as_u64().unwrap(),
        );
        assert!(live_lines(&file(&log, pin, INK).unwrap())
            .unwrap()
            .keys()
            .any(|(uuid, clock)| uuid_string(*uuid) == id.0 && *clock == id.1));
        links.push(id);
    }
    assert_ne!(links[0], links[2]);
    assert_eq!(links[2], links[3]);
}

#[test]
fn old_unicode_replacements_cover_utf16_without_splitting_a_scalar() {
    for (name, expected) in [
        ("text", &["A🌱B", "AB", "A🌱B", "A🌱B!"][..]),
        ("crossed", &["A🌱B", "AB", "A🌱B", "AB🌱", "A🌱B"][..]),
    ] {
        let (log, pins) = import(name);
        assert_eq!(pins.len(), expected.len());
        for (pin, word) in pins.iter().zip(expected) {
            assert_eq!(read_runs(&file(&log, pin, INK).unwrap()).0, *word);
        }
    }
    let from = runs(
        2,
        &[(40, END, END, 0, "CD"), (44, END, END, 0, "AB")],
        500.,
        None,
    );
    let to = runs(
        2,
        &[(44, END, END, 0, "AB"), (40, END, END, 0, "CD")],
        500.,
        None,
    );
    let (after, _) = crate::ink::import_snapshot(&from, &to, [7; 16]).unwrap();
    let delta = native_changes(Some(&from), &after).unwrap();
    let joined = native_apply(None, &[initial(&from), delta]).unwrap();
    assert_eq!(read_runs(joined.page()).0, "ABCD");
}

#[test]
fn a_sparse_pdf_can_restore_the_highlight_and_the_unannotated_source() {
    let (log, pins) = import("pdf");
    assert!(file(&log, &pins[0], INK).is_none());
    for (i, pin) in pins.iter().enumerate().skip(1) {
        assert_eq!(file(&log, pin, "pdf").unwrap(), b"%PDF synthetic source");
        let bytes = file(&log, pin, INK).unwrap();
        let page = read(&bytes);
        let colors = page
            .items
            .values()
            .filter_map(|item| match item.value {
                Value::Glyph(g) => g.argb,
                _ => None,
            })
            .collect::<Vec<_>>();
        if i % 2 == 1 {
            assert_eq!(colors, [0xff11_2233]);
            assert!(bytes.windows(14).any(|x| x == b"PDF annotation"));
        } else {
            assert!(colors.is_empty());
        }
    }
    let blank = empty_page(PAGE).unwrap();
    let typed = include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/ferrari-text-sizes-numbered.rm"
    ));
    assert!(crate::ink::native_restore(&blank, typed, [5; 16], 0).is_none());
    let (first, _) = crate::ink::restore_annotation(&blank, typed, [5; 16], 0, true).unwrap();
    let (back, _) = crate::ink::restore_annotation(&first, &blank, [6; 16], 0, false).unwrap();
    assert!(crate::ink::native_restore(&back, typed, [7; 16], 0).is_some());
    for legacy in [
        converted(3, 1, true, true, "Legacy"),
        converted(3, 2, true, false, "Converted"),
    ] {
        assert!(crate::ink::restore_annotation(&blank, &legacy, [5; 16], 0, true).is_none());
        assert!(crate::ink::import_snapshot(&legacy, &blank, [5; 16]).is_none());
    }
}

#[test]
fn restoring_a_photo_restores_its_file_and_retains_a_single_move_origin() {
    let (log, pins) = import("photo");
    let asset = format!("{PAGE}/de000000-0000-4000-a000-000000000001.png");
    let png = file(&log, &pins[0], &asset).unwrap();
    assert!(png.starts_with(b"\x89PNG"));
    for (i, pin) in pins.iter().enumerate() {
        let bytes = file(&log, pin, INK).unwrap();
        assert_eq!(visible_photos(&bytes).len(), usize::from(i != 2));
        assert_eq!(file(&log, pin, &asset).as_ref(), (i != 2).then_some(&png));
    }
    let original = photo();
    let (revived, ids) =
        crate::ink::import_snapshot(&erase_photo(&original), &original, [7; 16]).unwrap();
    let raw = drag(&original, [3; 16], 19, false);
    let rebased = crate::ink::rebind_snapshot(&raw, &ids).unwrap();
    let peer = drag(&revived, [4; 16], 20, false);
    let left = native_changes(Some(&revived), &rebased).unwrap();
    let right = native_changes(Some(&revived), &peer).unwrap();
    let joined = native_apply(None, &[initial(&revived), left, right]).unwrap();
    assert_eq!(
        visible_photos(joined.page()),
        BTreeSet::from([([4; 16], 20)])
    );
}

#[cfg(unix)]
#[test]
fn a_compact_erase_can_repeat_only_after_all_covered_revivals_were_retired() {
    use crate::ink::{import_snapshot, rebind_physical};
    // Keep the authenticated fixture's original pen. Model a v2 restore
    // of nine later strokes, followed by a selection omitting all nine.
    let (log, pins) = import("paired");
    let base = file(&log, &pins[0], INK).unwrap();
    let mut raw = Writer {
        data: base.clone(),
        ..Writer::default()
    };
    Item {
        header: [0, 2, 2, 5],
        parent: (0, 11),
        links: Links {
            id: (1, 15),
            left: (1, 14),
            right: END,
            deleted: 16,
        },
        value: Value::Empty,
    }
    .write(&mut raw);
    let mut desired = Writer {
        data: base.clone(),
        ..Writer::default()
    };
    let mut left = (1, 14);
    for clock in 20..=28 {
        stroke(&mut desired, (1, clock), left, 1, false);
        left = (1, clock);
    }
    let raw = raw.data;
    let (restored, aliases) = import_snapshot(&raw, &desired.data, [3; 16]).unwrap();
    assert_eq!(aliases.len(), 9);
    let (retired, _) = import_snapshot(&restored, &raw, [4; 16]).unwrap();
    let signed = checkpoint(&retired);
    assert_eq!(live_lines(signed.page()).unwrap().len(), 1);
    assert!(signed.explicit_alias_erases(&aliases).is_some());
    let bind = |a: &[u8], b: &[u8]| rebind_physical(a, b, &aliases, || Some(signed.clone()));
    assert!(rebind_physical(&raw, &raw, &aliases, || None).is_none());
    assert!(rebind_physical(&raw, &raw, &aliases, || Some(checkpoint(&restored))).is_none());
    assert!(rebind_physical(&raw, &raw, &aliases, || Some(checkpoint(&raw))).is_none());
    let split = native_merge(&signed, &checkpoint(&desired.data)).unwrap();
    assert_eq!(read(split.page()).items[&(1, 15)].links.deleted, 5);
    assert!(rebind_physical(&raw, &raw, &aliases, || Some(split)).is_some());

    let active = read(&restored);
    let slots = authors(&retired).unwrap();
    for &(author, clock) in aliases.values() {
        let id = (
            *slots
                .iter()
                .find(|(_, name)| uuid(**name) == author)
                .unwrap()
                .0,
            clock,
        );
        let item = active.items[&id];
        let mut missing = read(&retired);
        missing.items[&id] = item;
        let partial = missing.write(&slots, &slots, 0).unwrap();
        assert_eq!(live_lines(&partial).unwrap().len(), 2);
        assert!(rebind_physical(&raw, &raw, &aliases, || Some(checkpoint(&partial))).is_none());
    }
    // A lower-priority move looks like a deleted pen in a materialized
    // page. Only the checkpoint can distinguish it from a real erase.
    let mut moved = read(&retired);
    let loser = (2, aliases.values().next().unwrap().1);
    let winner = (2, 51);
    let mut row = active.items[&loser];
    let Value::Line(data, _, _) = row.value else {
        unreachable!()
    };
    for key in [loser, winner] {
        row.links.id = key;
        row.value = Value::Line(data, key, Some((1, 14)));
        moved.items.insert(key, row);
    }
    moved.order.push(Record::Item(winner));
    let hidden = checkpoint(&moved.write(&slots, &slots, 0).unwrap());
    assert_eq!(read(hidden.page()).items[&loser].links.deleted, 1);
    assert!(hidden.explicit_alias_erases(&aliases).is_none());
    assert!(rebind_physical(&raw, &raw, &aliases, || Some(hidden)).is_none());

    // An implicit single clock cut out of a compact erase cannot prove
    // an explicit delete of a replacement, even if the bytes look identical.
    let mut inferred = read(&retired);
    inferred.items[&loser].links.deleted = 2;
    let inferred = checkpoint(&inferred.write(&slots, &slots, 0).unwrap());
    assert_eq!(read(inferred.page()).items[&loser].links.deleted, 1);
    assert!(inferred.explicit_alias_erases(&aliases).is_none());
    assert!(rebind_physical(&raw, &raw, &aliases, || Some(inferred)).is_none());

    // The migration register selects the page lifetime. A different
    // lifetime would replay the compact erase as a new initial observation.
    let mut migrated = raw.clone();
    let at = migrated
        .windows(4)
        .position(|w| w == [0x1f, 1, 1, 0x21])
        .unwrap();
    migrated[at + 2] = 2;
    assert!(native_changes(Some(&raw), &migrated)
        .unwrap()
        .original()
        .is_some());
    assert!(bind(&raw, &migrated).is_none());
    let mut migrated_append = Writer {
        data: migrated.clone(),
        ..Writer::default()
    };
    stroke(&mut migrated_append, (1, 41), (1, 30), 1, false);
    let change = native_changes(Some(&migrated), &migrated_append.data).unwrap();
    assert!(change.original().is_none());
    assert!(native_apply(Some(&signed), &[change]).is_none());
    assert!(bind(&migrated, &migrated_append.data).is_none());

    let mut duplicate = aliases.clone();
    *duplicate.values_mut().next().unwrap() = *aliases.values().next_back().unwrap();
    assert!(rebind_physical(&raw, &raw, &duplicate, || Some(signed.clone())).is_none());
    assert!(bind(&base, &raw).is_none());
    assert!(bind(&raw, &base).is_none());
    let names = authors(&raw).unwrap();
    for case in ["shorter", "wider", "layer", "left", "right", "header"] {
        let mut changed = read(&raw);
        let erase = changed.items.get_mut(&(1, 15)).unwrap();
        match case {
            "shorter" => erase.links.deleted -= 1,
            "wider" => erase.links.deleted += 1,
            "layer" => erase.parent = ROOT,
            "left" => erase.links.left = END,
            "right" => erase.links.right = (1, 12),
            "header" => erase.header[3] = 8,
            _ => unreachable!(),
        }
        let other = changed.write(&names, &names, 0).unwrap();
        assert!(bind(&raw, &other).is_none(), "{case}");
        assert!(bind(&other, &raw).is_none(), "{case}");
        assert!(bind(&other, &other).is_none(), "{case}");
    }
    for clock in [17, 20, 28, 30] {
        let mut nested = Writer {
            data: raw.clone(),
            ..Writer::default()
        };
        stroke(&mut nested, (1, clock), (1, clock - 1), 1, true);
        assert!(bind(&raw, &nested.data).is_none());
        assert!(bind(&nested.data, &nested.data).is_none());
    }
    // A physical record for a replacement would be a second interpretation
    // of the old erase. It must never be dropped on application to the pin.
    let mut explicit = Writer {
        data: raw.clone(),
        ..Writer::default()
    };
    add_authors(&mut explicit.data, vec![(2, slots[&2])]).unwrap();
    let revived = aliases.values().next().unwrap().1;
    let names = authors(&explicit.data).unwrap();
    let run = runs(3, &[(revived - 1, END, END, 0, "abc")], 500., None);
    for record in [Record::Tree(loser), Record::Layer(loser), Record::Text] {
        let mut collision = read(&explicit.data);
        match record {
            Record::Tree(key) => {
                collision.trees.insert(key, collision.trees[&(0, 11)]);
            }
            Record::Layer(key) => {
                collision
                    .layers
                    .insert(key, collision.layers[&(0, 11)].clone());
            }
            Record::Text => collision.text = read(&run).text,
            _ => unreachable!(),
        }
        collision.order.push(record);
        let bytes = collision.write(&names, &names, 0).unwrap();
        assert!(crate::ink::rebind_snapshot(&bytes, &aliases).is_some());
        assert!(bind(&raw, &bytes).is_none());
    }
    stroke(&mut explicit, (2, revived), (1, 14), 1, false);
    assert!(bind(&raw, &explicit.data).is_none());

    let mut linked = Writer {
        data: raw.clone(),
        ..Writer::default()
    };
    stroke(&mut linked, (1, 41), (1, 26), 1, false);
    assert!(bind(&raw, &linked.data).is_none());
    let mut occupied = raw.clone();
    add_authors(&mut occupied, vec![(2, [7; 16])]).unwrap();
    let (prior, renamed) = bind(&raw, &occupied).unwrap();
    assert!(native_changes(Some(&prior), &renamed).unwrap().is_empty());

    let (before, after) = bind(&raw, &raw).unwrap();
    assert_eq!(before, after);
    assert!(native_changes(Some(&before), &after).unwrap().is_empty());
    let mut append = Writer {
        data: raw.clone(),
        ..Writer::default()
    };
    stroke(&mut append, (1, 41), (1, 30), 1, false);
    // A second old ID must not send the new stroke into a signed tombstone,
    // even when its author is absent from the previous physical observation.
    let author = uuid(names[&1]);
    let target = *aliases.values().next().unwrap();
    for (from, to) in [
        ((author, 41), target),
        (([9; 16], 41), target),
        ((author, 41), (author, 16)),
        (([9; 16], 41), (author, 16)),
        ((author, 20), (author, 16)),
    ] {
        let mut ambiguous = aliases.clone();
        ambiguous.insert(from, to);
        assert!(rebind_physical(&raw, &append.data, &ambiguous, || Some(signed.clone())).is_none());
    }
    let (before, after) = bind(&raw, &append.data).unwrap();
    let change = native_changes(Some(&before), &after).unwrap();
    assert!(!change.is_empty());
    let joined = native_apply(Some(&signed), &[change]).unwrap();
    let marks = live_lines(joined.page()).unwrap();
    assert_eq!(marks.len(), 2);
    assert!(marks.contains_key(&(author, 14)) && marks.contains_key(&(author, 41)));
}
