// Append this test to ink/native/tests.rs in a disposable release checkout.
// The frozen fixtures exercise the historical writer, including its own reducer.
#[test]
fn freeze_legacy_checkpoint() {
    use crate::{
        log::{Batch, Log, WriteContext},
        Vault,
    };
    use sha2::{Digest, Sha256};

    let output = std::env::var("CHECKPOINT_OUTPUT").unwrap();
    let release = std::env::var("CHECKPOINT_RELEASE").unwrap();
    let doc = "11111111-1111-4111-8111-111111111111";
    let paper = "22222222-2222-4222-8222-222222222222";
    let ink = format!("{paper}/ink");
    let png = format!("{paper}/de000000-0000-4000-a000-000000000001.png");
    let empty = || Log::new(Vault::new(&[61; 16], &[62; 32]).unwrap());

    for (first, case) in [(2, "dirty"), (8, "photo"), (11, "erase"), (11, "move")] {
        if release != "tablet-v0.3.18" && release != format!("tablet-v0.3.{first}") {
            continue;
        }
        let mut input = page(2);
        stroke(&mut input, (1, 14), END, 0, false);
        let mut base = Batch::default();
        base.put("document".into(), None, Some(doc.as_bytes().to_vec()))
            .unwrap();
        let content = format!(r#"{{"fileType":"notebook","pages":["{paper}"]}}"#);
        base.put("content".into(), None, Some(content.into_bytes()))
            .unwrap();
        base.put(ink.clone(), None, Some(input.data.clone()))
            .unwrap();
        let mut edit = Batch::default();
        if matches!(case, "dirty" | "photo") {
            let path = if case == "photo" {
                base.put(png.clone(), None, Some(photo_png())).unwrap();
                format!("{doc}/{png}.tombstone")
            } else {
                format!("{doc}.dirty")
            };
            let key = format!("native/{}", Vault::id(path.as_bytes()));
            let mut marker = vec![1];
            marker.extend((path.len() as u32).to_le_bytes());
            marker.extend(Sha256::digest([]));
            marker.extend(path.as_bytes());
            edit.put(key, None, Some(marker)).unwrap();
        } else {
            let mut next = page(2);
            stroke(&mut next, (1, 14), END, 0, true);
            if case == "move" {
                let initial = read(&input.data);
                let mut mark = initial.items[&(1, 14)];
                let Value::Line(data, _, None) = mark.value else {
                    panic!()
                };
                mark.links.id = (2, 15);
                mark.links.left = (1, 14);
                mark.value = Value::Line(data, mark.links.id, Some((1, 14)));
                mark.write(&mut next);
            }
            edit.put(ink.clone(), Some(input.data), Some(next.data))
                .unwrap();
        }
        let mut log = empty();
        let mut originals = Vec::new();
        for (n, batch) in [(1u8, base), (2, edit)] {
            let seed = [n; 32];
            let ctx = WriteContext::new(&seed, 1, (0, 0), u64::from(n), 0);
            let packet = log.prepare(ctx, "edit", batch).unwrap();
            assert!(log.receive(&packet.save, &packet.objects).unwrap());
            originals.push(packet);
        }
        let (cp, objects) = log.checkpoint(&[9; 32], 0).unwrap();
        empty().resume(&cp.id, &objects).unwrap();
        let frozen = postcard::to_allocvec(&(cp, objects, originals)).unwrap();
        std::fs::write(format!("{output}/{release}-{case}.postcard"), frozen).unwrap();
    }
}
