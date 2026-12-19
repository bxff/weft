//! Non-mutating import of the older, untagged page formats.
//! Slots and clocks belong to the converted scene. Keep its migration block
//! when opening it again, even if another author is now editing the page.

use super::{
    page::{encode_records, scene_defaults},
    page_version, Fields, HEADER,
};
use libm::roundf;
use std::f32::consts::TAU;

type Result<T> = std::result::Result<T, &'static str>;
const TRUNCATED: &str = "Truncated legacy page";
const WIDTH: f64 = 1404.;
const HEIGHT: f64 = 1872.;

#[derive(Clone, Copy, Debug)]
pub struct PageGeometry {
    /// Mapped page size, e.g. a PDF's crop box, in page units.
    pub width: f64,
    pub height: f64,
    /// Rotate the original tablet stroke by 90 degrees before translation.
    pub landscape: bool,
}

impl Default for PageGeometry {
    fn default() -> Self {
        Self {
            width: WIDTH,
            height: HEIGHT,
            landscape: false,
        }
    }
}

impl PageGeometry {
    fn scale(self) -> Result<f64> {
        let Self { width, height, .. } = self;
        if !(width > 0. && height > 0. && width.is_finite() && height.is_finite()) {
            return Err("Invalid page geometry");
        }
        // A mapped page can be rotated independently of its aspect ratio.
        let (w, h) = if width > height {
            (HEIGHT, WIDTH)
        } else {
            (WIDTH, HEIGHT)
        };
        let scale = 1. / (w / width).min(h / height);
        if scale > 0. && scale.is_finite() {
            Ok(scale)
        } else {
            Err("Invalid page scale")
        }
    }
}

fn take<const N: usize>(data: &mut &[u8]) -> Result<[u8; N]> {
    data.split_off(..N)
        .ok_or(TRUNCATED)?
        .try_into()
        .map_err(|_| TRUNCATED)
}

fn bounded(input: &mut &[u8], max: u32, error: &'static str) -> Result<u32> {
    let n = u32::from_le_bytes(take(input)?);
    if n > max {
        Err(error)
    } else {
        Ok(n)
    }
}

fn float(input: &mut &[u8]) -> Result<f32> {
    let n = f32::from_le_bytes(take(input)?);
    if n.is_finite() {
        Ok(n)
    } else {
        Err("Invalid legacy sample")
    }
}

struct Stroke<'a> {
    tool: u32,
    color: u32,
    thickness: f64,
    start: f32,
    count: u32,
    samples: &'a [u8],
}

struct Layer<'a> {
    id: u32,
    strokes: Vec<Stroke<'a>>,
}

fn layers<'a>(input: &mut &'a [u8], version: u8) -> Result<Vec<Layer<'a>>> {
    let count = bounded(input, 10, "Too many layers")?;
    let mut total = 0;
    let mut layers = Vec::new();
    let mut id = 11;
    // The initial scene has one layer, even for a file with no layers.
    for _ in 0..count.max(1) {
        let n = if count == 0 {
            0
        } else {
            bounded(input, 131071, "Too many lines")?
        };
        let mut strokes = Vec::new();
        for _ in 0..n {
            // Paper Pro 3.29 accepts the complete Tool and Color enums.
            let tool = bounded(input, 24, "Invalid legacy tool")?;
            let color = bounded(input, 17, "Invalid legacy color")?;
            let thickness = f64::from_le_bytes(take(input)?);
            if !thickness.is_finite() || thickness < 0. {
                return Err("Invalid legacy thickness");
            }
            let start = if version == 5 { float(input)? } else { 0. };
            let count = bounded(input, 30_000, "Too many points in line")?;
            total += count;
            if total > 7_489_827 {
                return Err("Too many points on page");
            }
            let stride = if version == 1 { 20 } else { 24 };
            let samples = input
                .split_off(..count as usize * stride)
                .ok_or(TRUNCATED)?;
            // Invisible v3 marks and selection tools never receive scene IDs.
            if version == 3 && count <= 2 || matches!(tool, 8..=11 | 22) {
                continue;
            }
            strokes.push(Stroke {
                tool,
                color,
                thickness,
                start,
                count,
                samples,
            });
        }
        let layer = Layer { id, strokes };
        id = layer.next_id();
        layers.push(layer);
    }
    Ok(layers)
}

impl Layer<'_> {
    fn next_id(&self) -> u32 {
        self.id + 2 + self.strokes.len() as u32
    }
}

#[derive(Clone, Copy)]
struct Point {
    x: f32,
    y: f32,
    speed: u16,
    width: u16,
    direction: u8,
    pressure: u8,
}

impl Point {
    fn read(input: &mut &[u8]) -> Result<Self> {
        let x = float(input)?;
        let y = float(input)?;
        let speed = float(input)?;
        let direction = float(input)?;
        let width = float(input)?;
        let pressure = float(input)?;
        Ok(Self::pack(x, y, speed, direction, width, pressure))
    }

    fn pack(x: f32, y: f32, speed: f32, direction: f32, width: f32, pressure: f32) -> Self {
        // FCVTAU rounds to a u32 with ties away from zero, then the store
        // narrows it. In particular, direction π and pressure ½ both give 128.
        Self {
            x,
            y,
            speed: roundf(speed * 4.) as u32 as u16,
            width: roundf(width * 4.) as u32 as u16,
            direction: roundf(direction * 255. / TAU) as u32 as u8,
            pressure: roundf(pressure * 255.) as u32 as u8,
        }
    }
}

// Build the same records as a native first save via the shared v6 writer.
// A stroke and its points can be flushed immediately once IDs are assigned.
impl Fields {
    fn record(&mut self, kind: u8, min: u8, current: u8) {
        self.numbers
            .extend([kind as f64, min as f64, current as f64, 0., 0.]);
    }

    fn local(&mut self, clock: u32) {
        self.numbers.extend([0., clock as f64]);
    }

    fn item(&mut self, parent: u32, id: u32, previous: u32) {
        self.local(parent);
        self.local(id);
        self.local(previous);
        self.local(0);
        self.numbers.extend([0., 1.]); // not deleted, value present
    }

    fn scene(&mut self, mut uuid: [u8; 16], layers: &[Layer]) -> Result<()> {
        self.record(9, 1, 1);
        uuid[..4].reverse();
        uuid[4..6].reverse();
        uuid[6..8].reverse();
        self.bytes.extend(uuid);
        self.numbers.extend([1., 1., 0.]); // one author in slot 1

        self.record(0, 1, 1);
        self.numbers.extend([1., 1., 1., 1., 1., 0.]); // migration 1:1, device, legacy
        self.record(10, 0, 1);
        self.numbers.extend([1., 0., 0., 0., 1., 0., 0.]); // one load

        self.record(13, 0, 1);
        self.local(0);
        self.local(0);
        for _ in 0..2 {
            self.numbers.extend([1., 0., 0., 1.]); // background and root visible
        }
        self.numbers.extend([1., WIDTH, HEIGHT]);
        self.blob(&scene_defaults(WIDTH, HEIGHT)?);

        for layer in layers {
            self.record(1, 1, 1);
            self.local(layer.id);
            self.local(0);
            self.numbers.push(1.);
            self.local(1);
            self.blob(&[]);
        }
        for id in std::iter::once(1).chain(layers.iter().map(|l| l.id)) {
            self.record(2, 1, 2);
            self.local(id);
            self.local(0);
            self.blob(&[]); // empty layer name
            self.local(0);
            self.numbers.extend([1., 0.]); // visible, no anchor
            self.blob(&[]);
        }
        let mut previous = 0;
        for layer in layers {
            self.record(4, 1, 1);
            self.item(1, layer.id + 1, previous);
            self.local(layer.id);
            self.blob(&[]);
            self.blob(&[]);
            previous = layer.id + 1;
        }
        Ok(())
    }
}

/// Convert a v3–5 page once. The UUID is in canonical/network order, not a
/// file-local author number. Keep the original bytes and reuse the result.
pub fn convert_legacy(
    input: &[u8],
    author_uuid: [u8; 16],
    geometry: PageGeometry,
) -> Result<Vec<u8>> {
    if author_uuid == [0; 16] {
        return Err("Invalid conversion author");
    }
    let version = page_version(input)
        .filter(|v| matches!(v, 3..=5))
        .ok_or("Expected a v3, v4 or v5 page")?;
    let mut rest = &input[HEADER.len()..];
    let layers = layers(&mut rest, version)?;
    if !rest.is_empty() {
        return Err("Unexpected legacy page data");
    }

    let scale = geometry.scale()?;
    let transform = layers.last().unwrap().next_id();
    let mut model = Fields::default();
    let mut result = Fields::default();
    result.bytes.extend(HEADER);
    model.scene(author_uuid, &layers)?;
    encode_records(&model, &mut result)?;
    for layer in layers {
        let mut previous = 0;
        for (i, line) in layer.strokes.into_iter().enumerate() {
            let id = layer.id + 2 + i as u32;
            model.clear();
            model.record(5, 2, 2);
            model.item(layer.id, id, previous);
            model.numbers.extend([
                line.tool as f64,
                line.color as f64,
                line.thickness * scale,
                line.start as f64,
                line.count as f64,
            ]);
            let mut samples = line.samples;
            for _ in 0..line.count {
                let p = Point::read(&mut samples)?;
                let x = p.x as f64 * scale;
                let y = p.y as f64 * scale;
                let half = geometry.width / 2.;
                let (x, y) = if geometry.landscape {
                    (half - y, x)
                } else {
                    (x - half, y)
                };
                let width = roundf(p.width as f32 * scale as f32) as u32 as u16;
                model.numbers.extend([
                    x,
                    y,
                    p.speed as f64,
                    width as f64,
                    p.direction as f64,
                    p.pressure as f64,
                ]);
            }
            model.local(transform);
            model.numbers.push(0.); // no previous placement
                                    // Legacy color 9 has no separate ARGB value. The first v6 save
                                    // emits the default opaque black in optional value field 8.
            model.blob(if line.color == 9 {
                &[0x84, 1, 0, 0, 0, 0xff]
            } else {
                &[]
            });
            model.blob(&[]);
            encode_records(&model, &mut result)?;
            previous = id;
        }
    }
    Ok(result.bytes)
}

#[path = "tilt.rs"]
mod tilt;

const LINES_V1: &[u8] = b"reMarkable lines with selections and layers";
const LINES_V2: &[u8] = b"reMarkable .lines file, version=2          ";
const PAGE_V5: &[u8] = b"reMarkable .lines file, version=5          ";

/// Expand a combined .lines document into its individual v5 pages, in file
/// order. Any incomplete page fails the entire import. Do not change the input.
pub fn split_lines(input: &[u8]) -> Result<Vec<Vec<u8>>> {
    let (version, mut rest) = if let Some(rest) = input.strip_prefix(LINES_V1) {
        (1, rest)
    } else if let Some(rest) = input.strip_prefix(LINES_V2) {
        (2, rest)
    } else {
        return Err("Invalid .lines document header");
    };
    let count = bounded(&mut rest, 5000, "Too many pages in .lines document")?;
    let mut pages = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let layers = layers(&mut rest, version)?;
        let mut page = PAGE_V5.to_vec();
        page.extend((layers.len() as u32).to_le_bytes());
        for layer in layers {
            page.extend((layer.strokes.len() as u32).to_le_bytes());
            for line in layer.strokes {
                page.extend(line.tool.to_le_bytes());
                page.extend(line.color.to_le_bytes());
                page.extend(line.thickness.to_le_bytes());
                page.extend(0f32.to_le_bytes()); // starting length first appears in v5
                page.extend(line.count.to_le_bytes());
                let mut input = line.samples;
                let mut history = tilt::History::default();
                for _ in 0..line.count {
                    let p = if version == 1 {
                        history.point(&mut input, line.tool, line.thickness as f32)?
                    } else {
                        Point::read(&mut input)?
                    };
                    // The historical importer first quantizes to packed
                    // points, then expands them when saving a v5 page.
                    for value in [
                        p.x,
                        p.y,
                        p.speed as f32 * 0.25,
                        p.direction as f32 * TAU / 255.,
                        p.width as f32 * 0.25,
                        p.pressure as f32 / 255.,
                    ] {
                        page.extend(value.to_le_bytes());
                    }
                }
            }
        }
        pages.push(page);
    }
    if !rest.is_empty() {
        return Err("Unexpected .lines document data");
    }
    Ok(pages)
}
