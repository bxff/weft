//! Golden first line from a synthetic Chromium paste and three drags.
//! Points in hundredths, native brush attributes, hashes and render
//! revisions came from the editor and its .rm export, independently of
//! the receiver. Author, shape IDs, native slots and times are normalized.
pub(super) fn pen(stage: u8) -> Vec<u8> {
    let samples: [[i32; 14]; 4] = [
        [
            -69173, 63615, -68826, 63914, -68675, 64031, -68558, 64109, -68385, 64158, -68130,
            64194, -67996, 64214,
        ],
        [
            -64465, 65184, -64118, 65483, -63967, 65601, -63850, 65679, -63677, 65727, -63422,
            65764, -63288, 65783,
        ],
        [
            -59757, 66754, -59410, 67053, -59258, 67170, -59141, 67248, -58968, 67297, -58714,
            67333, -58580, 67353,
        ],
        [
            -55048, 68323, -54701, 68622, -54550, 68740, -54433, 68817, -54260, 68866, -54005,
            68903, -53871, 68922,
        ],
    ];
    let mut pen =
        hex::decode("031410000000240000000038000000000000004044000000005c62000000").unwrap();
    let attributes = [
        (0, 63, 156),
        (18, 63, 156),
        (8, 64, 153),
        (6, 63, 144),
        (7, 63, 135),
        (10, 63, 133),
        (5, 63, 133),
    ];
    for (xy, (speed, width, angle)) in samples[usize::from(stage)].chunks_exact(2).zip(attributes) {
        for &n in xy {
            pen.extend((n as f32 / 100.).to_le_bytes());
        }
        pen.extend([speed, 0, width, 0, angle, 128]);
    }
    pen
}

pub(super) fn overlay(stage: u8, extra: &str) -> Vec<u8> {
    let (hash, revision) = [
        ("7f4d8d84", "76ecb104"),
        ("be5445e9", "4880b4fc"),
        ("94ab18cf", "6bc9dce3"),
        ("719620c2", "e70d4fd3"),
    ][usize::from(stage)];
    // Preserve the original order of props. The browser hashes these exact bytes.
    let props = r#"{"segments":[{"type":"free","path":"AAAAAAAAAADD9ag+ADj7N7syADjbN1ckADicNyWyADg+Ny+zADjDNniqADguNnAxADh/NX4zADi7NFEtADjIM56wADj7MaazADgWMEyvADhALGovADg/HKczADhyq5AwADior3Kt"}],"color":"black","fill":"none","dash":"draw","size":"m","isComplete":true,"isClosed":false,"isPen":true,"scale":1,"scaleX":1,"scaleY":1}"#;
    let x = -440.75 + f64::from(stage) * 30.;
    let y = 405.33333333333337 + f64::from(stage) * 10.;
    let ts = 10 + stage;
    let clock = 14 + stage;
    format!(r#"{{"shapes":[{{
        "shapeId":"shape:sample","x":{x},"y":{y},"props":{props},{extra}
        "kind":"draw-native","browserIndex":"a1","coordinateSpace":"page","state":"live","rotation":0,"opacity":1,
        "rendered":[{{"contentHash":"2:{hash}","items":[{{"authorUuid":"11111111-1111-1111-1111-111111111111","clock":{clock}}}],"partKey":"whole"}}],
        "renderRevision":"{revision}","version":{{"actor":"writer","ts":{ts}}},
        "browserIndexVersion":{{"actor":"writer","ts":10}},"opacityVersion":{{"actor":"writer","ts":10}},
        "poseVersion":{{"actor":"writer","ts":{ts}}},"propsVersion":{{"actor":"writer","ts":10}}
    }}]}}"#).into_bytes()
}

pub(super) fn append(page: &mut Vec<u8>, stage: u8, mut pen: Vec<u8>) {
    let key = 14 + stage;
    if stage > 0 {
        crate::ink::retire_lines(page, [([0x11; 16], (key - 1).into())].into_iter().collect())
            .unwrap();
    }
    pen.extend([0x6f, 1, key]);
    let (slot, left) = if stage == 0 { (0, 0) } else { (1, key - 1) };
    let mut item = vec![
        0x1f, 0, 11, 0x2f, 1, key, 0x3f, slot, left, 0x4f, 0, 0, 0x54, 0, 0, 0, 0, 0x6c,
    ];
    item.extend((pen.len() as u32).to_le_bytes());
    item.extend(pen);
    page.extend((item.len() as u32).to_le_bytes());
    page.extend([0, 0, 2, 5]);
    page.extend(item);
}
