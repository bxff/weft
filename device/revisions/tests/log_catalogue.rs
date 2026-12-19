use serde_json::{json, Value};
use weft_revisions::{
    log::{Batch, Log, Package},
    Vault,
};
fn log() -> Log {
    Log::new(Vault::new(&[6; 16], &[2; 32]).unwrap())
}

fn package(log: &Log, actor: u8, before: Option<Vec<u8>>, next: Vec<u8>) -> Package {
    let mut b = Batch::default();
    b.put("content".into(), before, Some(next)).unwrap();
    log.prepare(
        weft_revisions::log::WriteContext::new(&[actor; 32], 1, (0, 0), 10 * actor as u64, 0),
        "edit",
        b,
    )
    .unwrap()
}

fn paired_registers(a: &str, b: &str, clock_a: u64, clock_b: u64, expected: &str) {
    for (slot_a, slot_b) in [(1, 2), (2, 1), (255, 128), (128, 65535)] {
        let mut authors = vec![json!({"first":b,"second":slot_b})];
        let slot_a = if a.is_empty() {
            0
        } else {
            authors.push(json!({"first":a,"second":slot_a}));
            slot_a
        };
        let content = |template: &str, slot: u64, clock: u64| {
            json!({
                "fileType":"notebook","formatVersion":2,
                "cPages":{"uuids":authors,
                    "pages":[{"id":"11111111-1111-4111-8111-111111111111",
                        "idx":{"value":"aa","timestamp":"0:1"},
                        "template":{"value":template,"timestamp":format!("{slot}:{clock}")}
                    }]}
            })
            .to_string()
            .into_bytes()
        };
        let root = content("Blank", 0, 2);
        let mut source = log();
        let basis = package(&source, 1, None, root.clone());
        source.receive(&basis.save, &basis.objects).unwrap();
        for reverse in [false, true] {
            let left = package(
                &source,
                if reverse { 3 } else { 2 },
                Some(root.clone()),
                content("Lines", slot_a, clock_a),
            );
            let right = package(
                &source,
                if reverse { 2 } else { 3 },
                Some(root.clone()),
                content("Grid", slot_b, clock_b),
            );
            for delivery in [[&basis, &left, &right], [&right, &left, &basis]] {
                let mut dst = log();
                for p in delivery {
                    dst.receive(&p.save, &p.objects).unwrap();
                }
                let bytes = dst
                    .read("", "content", |_| unreachable!())
                    .unwrap()
                    .unwrap();
                let value: Value = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(value["cPages"]["pages"][0]["template"]["value"], expected);
            }
        }
    }
}
#[test]
fn cpages_uses_canonical_uuid_bytes_at_equal_clocks() {
    // Opposite ordering if file-local slots, display-case spelling,
    // or the page file's little-endian UUID encoding are substituted.
    paired_registers(
        "00000001-0000-4000-8000-000000000001",
        "ff000000-0000-4000-8000-000000000002",
        4,
        4,
        "Lines",
    );
}
#[test]
fn cpages_is_case_insensitive_for_uuid_comparisons() {
    paired_registers(
        "a0000001-0000-4000-8000-000000000001",
        "B0000000-0000-4000-8000-000000000002",
        4,
        4,
        "Lines",
    );
}
#[test]
fn cpages_prefers_the_higher_native_counter() {
    paired_registers(
        "00000001-0000-4000-8000-000000000001",
        "ff000000-0000-4000-8000-000000000002",
        4,
        5,
        "Grid",
    );
}

#[test]
fn cpages_system_writer_has_the_zero_identity() {
    paired_registers("", "ff000000-0000-4000-8000-000000000002", 4, 4, "Lines");
}
