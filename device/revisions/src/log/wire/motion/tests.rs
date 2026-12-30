use super::*;

const AUTHOR: &str = "11111111-1111-1111-1111-111111111111";

fn drawing_body(stage: u8) -> Body {
    use crate::log::drawing_fixture;
    let mut page = ink::empty_page(AUTHOR).unwrap();
    for i in 0..stage {
        drawing_fixture::append(&mut page, i, drawing_fixture::pen(i));
    }
    let before = page.clone();
    drawing_fixture::append(&mut page, stage, drawing_fixture::pen(stage));
    let shape = drawing_fixture::overlay(stage, "");
    let previous = stage
        .checked_sub(1)
        .map(|i| drawing_fixture::overlay(i, ""));
    let ink = ink::native_changes(Some(&before), &page).unwrap();
    let overlay = shapes::Update::capture(previous.as_deref(), &shape, false).unwrap();
    Body {
        rules: RULES,
        observed: vec![],
        legacy: vec![],
        named_draft: None,
        intent: None,
        fork: None,
        inherited: vec![],
        edits: BTreeMap::from([
            ("page/ink".to_owned(), Change::Native(ink)),
            ("page/overlay".to_owned(), Change::Shapes(overlay)),
        ]),
    }
}

#[test]
fn exact_browser_path_and_ink_from_one_copy() {
    let body = drawing_body(0);
    let bytes = encode(&body).unwrap();
    let packed = Drawing::pack(&body, &bytes, PIECE).unwrap();
    assert_eq!(expand_drawing(&packed).unwrap(), bytes);
    // A different signed result must use the existing lossless frame.
    let mut stale = bytes.clone();
    stale[0] ^= 1;
    assert!(Drawing::pack(&body, &stale, PIECE).is_none());
    assert!(Drawing::pack(&body, &bytes, packed.len()).is_none());
    assert!(expand_drawing(&packed[..packed.len() - 1]).is_err());
    let mut trailing = packed.clone();
    trailing.push(1);
    assert!(expand_drawing(&trailing).is_err());
    let mut excessive = packed;
    excessive[1..5].copy_from_slice(&(MAX_BASE as u32 + 1).to_le_bytes());
    assert!(expand_drawing(&excessive).is_err());
}

#[test]
fn one_verified_drawing_per_worker_and_generation() {
    let body = drawing_body(0);
    let bytes = encode(&body).unwrap();
    let packed = Drawing::pack(&body, &bytes, PIECE).unwrap();
    let vault = Vault::new(&[6; 16], &[2; 32]).unwrap();
    let sealed = vault.encrypt(Kind::Data, &packed, "weft/frame/3").unwrap();
    let cache = Cache::default();
    let accept = |cache: &Cache| {
        let mut opening = cache.opening(2);
        assert!(
            opening
                .unpack(&vault, &Vault::id(&sealed), sealed.clone(), None)
                .unwrap()
                == bytes
        );
        assert!(cache.get(2).is_none());
        cache.accept(2, opening);
    };
    accept(&cache);
    assert!(cache.get(2).is_some());
    assert!(cache.get(3).is_none());
    assert!(cache.clone().get(2).is_none());
    let other = Cache::default();
    accept(&other);
    assert!(cache.get(2).is_none());
    assert!(other.get(2).is_some());
}

#[test]
fn move_first_checks_the_original_drawing_inventory() {
    let body = drawing_body(0);
    let packed = Drawing::pack(&body, &encode(&body).unwrap(), PIECE).unwrap();
    let (seed, _) = decoded(&packed).unwrap();
    let moved = drawing_body(1);
    let mut motion = Motion::capture(&seed, &moved).unwrap();
    let patch = compress(&encode(&motion).unwrap()).unwrap();
    let vault = Vault::new(&[6; 16], &[2; 32]).unwrap();
    let read = |packed: &[u8]| {
        let sealed = vault.encrypt(Kind::Data, packed, "weft/frame/3").unwrap();
        Opening::default().unpack(&vault, &Vault::id(&sealed), sealed, Some(patch.clone()))
    };
    assert!(read(&packed).unwrap() == encode(&moved).unwrap());
    // The move has a valid observed set of its own. A cold cache must
    // still reject a reversed range in the original drawing.
    let mut original: Drawing = decode(&inflate(&packed[1..], MAX_BASE).unwrap()).unwrap();
    original.observed.push(Have {
        writer: hex::encode([1; 32]),
        ranges: vec![(2, 1)],
    });
    let invalid = deflate(&encode(&original).unwrap());
    assert!(read(&invalid).is_err());
    assert!(expand_drawing(&invalid).is_err());
    motion.observed = original.observed;
    assert!(decode::<Motion>(&encode(&motion).unwrap()).is_err());
}

// Keep the original v3 frame boundary independent of the current enum.
// A verified routing envelope does not mean an older reader can open it.
#[derive(Serialize, Deserialize)]
enum BeforeDrawings {
    Inline(#[serde(with = "serde_bytes")] Vec<u8>),
    Indirect(Chunks),
}

#[test]
fn signed_files_identify_the_only_drawing_even_for_a_cold_first_move() {
    let log = Log::new(Vault::new(&[6; 16], &[2; 32]).unwrap());
    let original = drawing_body(0);
    let bytes = encode(&original).unwrap();
    let packed = Drawing::pack(&original, &bytes, PIECE).unwrap();
    let next = drawing_body(1);
    let patch =
        compress(&encode(&Motion::capture(&decoded(&packed).unwrap().0, &next).unwrap()).unwrap())
            .unwrap();
    let stored = |raw: &[u8]| {
        let data = log.vault.encrypt(Kind::Data, raw, "weft/frame/3").unwrap();
        (Vault::id(&data), data)
    };
    let mut other: Drawing = decode(&inflate(&packed[1..], MAX_BASE).unwrap()).unwrap();
    other.page = "different".to_owned();
    let (id, file) = stored(&packed);
    let (wrong, different) = stored(&deflate(&encode(&other).unwrap()));
    let files = Objects::from([(id.clone(), file), (wrong.clone(), different)]);
    let writer = [4; 32];
    let mut shared = None;
    for (tag, frame, body) in [
        (3, Frame::Drawing, bytes),
        (2, Frame::Motion(patch), encode(&next).unwrap()),
    ] {
        let raw = encode(&frame).unwrap();
        assert_eq!(raw[0], tag);
        assert!(decode::<BeforeDrawings>(&raw).is_err());
        assert!(!raw.windows(32).any(|w| hex::encode(w) == id));
        let signed = |kind: &str, mut refs: Vec<String>| {
            let head = Header {
                version: 3,
                clock: (3, 0),
                device_ms: 3,
                kind: kind.into(),
                digest: Sha256::digest(&body).into(),
                salt: [7; 32],
                origin: None,
            };
            let mut out = Save::wrap(
                &log,
                WriteContext::new(&writer, 1, (0, 0), 3, 0),
                &head,
                &body,
                Objects::new(),
                vec![],
            )
            .unwrap()
            .save;
            let h = STANDARD.decode(&out.header).unwrap();
            let encrypted = log
                .vault
                .encrypt(Kind::Revision, &raw, &out.body_key(&log.scope()))
                .unwrap();
            out.body = STANDARD.encode(&encrypted);
            refs.sort();
            out.objects = refs;
            out.seal = sign(
                &writer,
                &out.envelope(&log.scope(), &h, &Vault::id(&encrypted)),
            );
            out.verify_route(&log.scope()).unwrap();
            out
        };
        let invalid = signed("import", vec![id.clone()]);
        assert!(invalid.open(&log.vault, &files).is_err());
        assert!(log.reseal(&writer, 1, &invalid, &files).is_err());
        let valid = signed("edit", vec![id.clone()]);
        assert_eq!(
            encode(&valid.open(&log.vault, &files).unwrap().1).unwrap(),
            body
        );
        assert!(valid.open(&log.vault, &Objects::new()).is_err());
        // Rotation keeps the original receipt and the exact frame.
        let renewed = log.reseal(&[5; 32], 1, &valid, &files).unwrap();
        let updated = &renewed.save;
        assert_eq!(updated.signature, valid.signature);
        assert_eq!(updated.commitment, valid.commitment);
        assert_ne!(updated.objects, valid.objects);
        assert_eq!(updated.objects.len(), 1);
        assert_eq!(
            shared.get_or_insert(updated.objects.clone()),
            &updated.objects
        );
        let data = STANDARD.decode(&updated.body).unwrap();
        assert_eq!(
            log.vault
                .decrypt(Kind::Revision, &data, &updated.body_key(&log.scope()))
                .unwrap(),
            raw
        );
        assert_eq!(
            encode(&updated.open(&log.vault, &renewed.objects).unwrap().1).unwrap(),
            body
        );
        for refs in [vec![], vec![wrong.clone()], vec![id.clone(), wrong.clone()]] {
            assert!(signed("edit", refs).open(&log.vault, &files).is_err());
        }
        let snapshot = log
            .vault
            .encrypt(Kind::Revision, &raw, "weft/snapshot/3")
            .unwrap();
        assert!(unframe(&log.vault, "weft/snapshot/3", &snapshot, &files).is_err());
    }
}

#[test]
fn original_inline_and_chunked_frame_tags_are_stable() {
    let read = |data: &[u8]| -> Frame {
        let previous: BeforeDrawings = decode(data).unwrap();
        assert_eq!(encode(&previous).unwrap(), data);
        decode(data).unwrap()
    };
    let inline = read(&[0, 3, 0, 11, 12]);
    assert!(matches!(inline, Frame::Inline(ref v) if v == &[0, 11, 12]));
    let mut chunked = vec![1, 13];
    chunked.extend([7; 32]);
    chunked.extend([1, 64]);
    chunked.extend([b'a'; 64]);
    let f = read(&chunked);
    assert!(matches!(&f, Frame::Indirect(c) if c.len == 13 && c.ids == vec!["a".repeat(64)]));
    assert_eq!(encode(&f).unwrap(), chunked);
}
