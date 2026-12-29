use super::*;
use crate::log::drawing_fixture;

// Generate independent browser-shaped saves. The first sample moves by
// one unit and the second by 1.01 due to absolute coordinate rounding.
// The hashes below are golden browser values, not computed by the codec.
fn stroke(page: &mut Vec<u8>, stage: u8, drawing: bool) {
    let pen = if drawing {
        drawing_fixture::pen(stage)
    } else {
        let mut pen =
            hex::decode("031411000000240000000038000000000000004044000000005c1c000000").unwrap();
        for sample in 0..2 {
            let x =
                f32::from(30 + stage + sample) + if stage > 0 && sample == 1 { 0.01 } else { 0.0 };
            pen.extend(x.to_le_bytes());
            pen.extend(f32::from(sample).to_le_bytes());
            pen.extend([0, 0, 20, 0, 0, 128]);
        }
        pen
    };
    drawing_fixture::append(page, stage, pen);
}

fn overlay(stage: u8, drawing: bool) -> Vec<u8> {
    // A large incompressible property makes even this one-line fixture
    // exercise the threshold for putting a paste in one external object.
    let path = (0u32..1500)
        .map(|i| hex::encode(Sha256::digest(i.to_le_bytes())))
        .collect::<String>();
    if drawing {
        return drawing_fixture::overlay(stage, &format!(r#""data":"{path}","#));
    }
    let stamp = json!({"actor":"browser", "ts":100+stage});
    let i = stage as usize;
    let revision = ["23e5a0ca", "7e202b91", "74297388", "1f6be96f"][i];
    let hash = ["2:80b6bee7", "2:b2c7b4f2", "2:698bb4f2", "2:796bb4f2"][i];
    json!({"shapes":[{
        "shapeId":"shape:sample", "props":{"path":path}, "kind":"draw-native",
        "coordinateSpace":"page", "x":stage, "y":0, "rotation":0, "state":"live",
        "rendered":[{"partKey":"whole","contentHash":hash,"items":[{"authorUuid":AUTHOR,"clock":14+stage}]}],
        "version":stamp, "poseVersion":stamp,"renderRevision":revision
    }]}).to_string().into_bytes()
}

#[test]
fn unsupported_brush_uses_normal_saves_in_any_order() {
    round_trip(false);
}

#[test]
fn typed_drags_preserve_signed_history_across_cold_replay_rotation_and_restart() {
    round_trip(true);
}

fn round_trip(drawing: bool) {
    let compact = cfg!(feature = "compact-moves") && drawing;
    let mut writer = log();
    let mut blank = Batch::default();
    let mut ink = ink::empty_page(AUTHOR).unwrap();
    put(&mut blank, INK, None, &ink);
    let first = save(&writer, 1, 10, blank);
    accept(&mut writer, &first);
    let mut packets = Vec::new();
    let mut last = None;
    for stage in 0..4 {
        let before = ink.clone();
        stroke(&mut ink, stage, drawing);
        let next = overlay(stage, drawing);
        let mut batch = Batch::default();
        put(&mut batch, INK, Some(&before), &ink);
        put(&mut batch, OVERLAY, last.as_deref(), &next);
        let packet = save(&writer, 2 + stage, 11 + stage as u64, batch);
        // A nonstandard path may have the same outer kind, but cannot be
        // predicted. It must not pay for a separate upload in either build.
        if compact {
            assert_eq!(packet.save.objects.len(), 1);
            assert!(packet.save.body.len() < 2048);
            if stage > 0 {
                // The first check is cold on a new reader and hot for the
                // writer. Neither may trust a missing or damaged object.
                let mut receiver = log();
                let mut damaged = packet.objects.clone();
                damaged.values_mut().next().unwrap()[32] ^= 1;
                for reader in [&mut receiver, &mut writer] {
                    let tag = reader.tag();
                    assert!(reader.receive(&packet.save, &Default::default()).is_err());
                    assert!(reader.receive(&packet.save, &damaged).is_err());
                    assert_eq!(reader.tag(), tag);
                }
            }
        } else {
            assert!(packet.save.objects.is_empty());
            assert!(packet.save.body.len() > 65000);
        }
        accept(&mut writer, &packet);
        assert!(writer.pending().is_empty());
        last = Some(next);
        packets.push(packet);
    }
    let objects = &packets[0].objects;
    let mut cold = log();
    let mut renewed = log();
    accept(&mut cold, &first);
    accept(&mut renewed, &first);
    let mut rotated = writer.clone();
    // A provisional save can have the right account number while the
    // notebook still has its previous key. Prime the re-encryption cache.
    let provisional = rotated
        .reseal(&[9; 32], 1, &packets[0].save, objects)
        .unwrap();
    if compact {
        assert_eq!(
            rotated
                .vault
                .generation(provisional.objects.values().next().unwrap())
                .unwrap(),
            0
        );
    }
    let updated = Vault::from_hex(
        &writer.scope(),
        &format!(
            "{}.{}{}",
            hex::encode([2; 32]),
            writer.tag(),
            hex::encode([3; 32])
        ),
    )
    .unwrap();
    #[cfg(all(unix, feature = "relay"))]
    rotated.adopt_verified_vault(updated.clone()).unwrap();
    #[cfg(not(all(unix, feature = "relay")))]
    {
        rotated.vault = updated.clone();
    }
    renewed.vault = updated;
    if compact {
        // A late old-key paste must still open, but cannot be the file
        // behind a new move encrypted with the current key.
        accept(&mut renewed, &provisional);
        let (h, b, _) = packets[1].save.open(&rotated.vault, objects).unwrap();
        let fresh = Save::wrap(
            &renewed,
            WriteContext::new(&[3; 32], 1, (0, 0), 12, 1),
            &h,
            &wire::encode(&b).unwrap(),
            Objects::new(),
            vec![],
        )
        .unwrap();
        assert!(fresh
            .objects
            .values()
            .all(|v| renewed.vault.generation(v).unwrap() == 1));
        assert!(
            wire::encode(&fresh.save.open(&renewed.vault, &fresh.objects).unwrap().1).unwrap()
                == wire::encode(&b).unwrap()
        );
        renewed = log();
        renewed.vault = rotated.vault.clone();
        accept(&mut renewed, &first);
    }
    let mut replacement = None;
    for packet in packets.iter().rev() {
        let s = &packet.save;
        assert!(packet.objects == *objects);
        let bytes = |p: &Package| {
            wire::encode(&p.save.open(&rotated.vault, &p.objects).unwrap().1).unwrap()
        };
        let new = rotated.reseal(&[9; 32], 1, s, objects).unwrap();
        assert_eq!(new.save.signature, s.signature);
        assert_eq!(s.commitment, new.save.commitment);
        assert_ne!(new.save.writer, new.save.sealer);
        assert_ne!(new.save.seal, s.seal);
        if compact {
            assert_eq!(new.objects.len(), 1);
            assert!(new.save.body.len() < 2048);
            assert_ne!(new.save.objects, s.objects);
            let (id, blob) = new.objects.iter().next().unwrap();
            assert_eq!(rotated.vault.generation(blob).unwrap(), 1);
            assert_eq!(replacement.get_or_insert(id.clone()), id);
            assert!(rotated.reseal(&[9; 32], 1, s, &Objects::new()).is_err());
            let mut corrupt = objects.clone();
            corrupt.values_mut().next().unwrap()[42] ^= 1;
            assert!(rotated.reseal(&[9; 32], 1, s, &corrupt).is_err());
        } else {
            assert!(new.objects.is_empty());
        }
        assert!(bytes(&new) == bytes(packet));
        accept(&mut cold, packet);
        assert!(!cold.receive(s, objects).unwrap());
        accept(&mut renewed, &new);
    }
    let (checkpoint, blobs) = cold.checkpoint(&[10; 32], 0).unwrap();
    let mut reopened = log();
    reopened.resume(&checkpoint.id, &blobs).unwrap();
    let (new_checkpoint, new_blobs) = renewed.checkpoint(&[10; 32], 1).unwrap();
    let mut after_rotation = Log::new(renewed.vault.clone());
    after_rotation
        .resume(&new_checkpoint.id, &new_blobs)
        .unwrap();
    for replica in [&cold, &renewed, &reopened, &after_rotation] {
        assert_eq!(writer.tag(), replica.tag());
        assert!(replica.pending().is_empty());
        assert!(read(replica, INK) == read(&writer, INK));
        assert!(read(replica, OVERLAY) == read(&writer, OVERLAY));
    }
}
