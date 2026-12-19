use super::*;

// Frozen independent ARM64 results. Paper Pro 3.29.1.0, executable SHA-256
// 35e940d8acb3de0dfaf61f1a421d450e61dbaa915f885c818a2a3cc5c94c8ecd.
// Synthetic records, native UUID lookup, real comparator (0xe0f660) and
// chooser (0xcf05f0 and 0xcf08d0). Logging disabled and memcmp supplied.
#[test]
fn archived_comparator_and_migration_decisions() {
    let slots = [1, 127, 128, 255, 256, 16384, 65535];
    let mut ids = [[0; 16]; 7];
    ids[0][0] = 4;
    ids[1][..4].copy_from_slice(&[3, 0, 0, 7]);
    ids[2][..4].copy_from_slice(&[3, 0, 0, 5]);
    ids[3][0] = 0x81;
    ids[4][15] = 7;
    ids[5][15] = 1;
    ids[6] = [255; 16];
    let table: Table = slots.into_iter().zip(ids).collect();
    let mut moves = Sha256::new();
    let mut choices = Sha256::new();
    let clocks = [0, 1, 2, 127, 128, 900, 1000, LIMIT - 1];
    let conversions = [0, 1, 2, 128, LIMIT - 1];
    for a in slots {
        for b in slots {
            for x in clocks {
                for y in clocks {
                    moves.update([u8::from(prefer((b, y), (a, x), &table))]);
                }
            }
            for x in conversions {
                for y in conversions {
                    for flags in 0..16 {
                        let left = Migration {
                            id: (table[&a], x),
                            device: flags & 1 != 0,
                            legacy: flags & 4 != 0,
                        };
                        let right = Migration {
                            id: (table[&b], y),
                            device: flags & 2 != 0,
                            legacy: flags & 8 != 0,
                        };
                        let incoming = right.rank() > left.rank();
                        let mask: u32 = match left.combine(right) {
                            Include::All => 0x101,
                            Include::Text if incoming => 0x0100_0101,
                            Include::Text => 1,
                            Include::None if incoming => 0x0101_0101,
                            Include::None => 0,
                        };
                        choices.update(mask.to_le_bytes());
                    }
                }
            }
        }
    }
    assert_eq!(
        hex::encode(moves.finalize()),
        "ebadc35d05dc0bf2992c72c78da82b5974f024c095d6f161460e7e0b7a911fd6"
    );
    assert_eq!(
        hex::encode(choices.finalize()),
        "516093304b1286a8eb0addf53c9be3cb7140d499a1eaad5e5f59536a2a46760e"
    );
}
