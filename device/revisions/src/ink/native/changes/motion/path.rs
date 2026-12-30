//! A lossless predictor for the freehand projection in rm-ink/draw.ts.
//! The original path remains editable. Resizing changes the number of
//! native samples. Moving that same stroke only changes its position.
//! No guessed geometry is accepted without full byte equality.
use super::*;

type Point = [f64; 2];

const DPI: f64 = 144. / 226.;
#[derive(Clone, Copy)]
struct Sample {
    xy: Point,
    pressure: f64,
}

pub(crate) struct Trace {
    origin: Point,
    input: Vec<Sample>,
    brush: (f64, bool),
    samples: Vec<Sample>,
}

// The browser stores the first XYZ as binary32 and the remaining XYZ
// deltas as binary16. Keep all input precision, including pressure.
fn half(bytes: &[u8]) -> Option<f64> {
    let bits = u16::from_le_bytes(bytes.try_into().ok()?);
    let exp = (bits >> 10) & 31;
    let fraction = u32::from(bits & 1023);
    let magnitude = match exp {
        31 => return None,
        0 => f64::from(fraction) / 16_777_216.,
        e => f64::from(f32::from_bits(
            ((u32::from(e) + 112) << 23) | (fraction << 13),
        )),
    };
    Some(if bits & 0x8000 == 0 {
        magnitude
    } else {
        -magnitude
    })
}

fn distance(a: Point, b: Point) -> f64 {
    let dx = a[0] - b[0];
    let dy = a[1] - b[1];
    (dx * dx + dy * dy).sqrt()
}

fn middle(a: Point, b: Point) -> Point {
    [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5]
}

// Same quadratic midpoint path as rm-ink/draw.ts. Charge each
// subdivision against the ink sample budget before allocating it.
fn dense(knots: Vec<Sample>, remaining: &mut usize) -> Option<Vec<Sample>> {
    if knots.len() < 3 {
        *remaining = remaining.checked_sub(knots.len())?;
        return Some(knots);
    }
    *remaining = remaining.checked_sub(1)?;
    let mut a = knots[0];
    let mut out = vec![a];
    for (i, &control) in knots.iter().enumerate().skip(1) {
        let b = knots.get(i + 1).map_or(control, |&next| Sample {
            xy: middle(control.xy, next.xy),
            pressure: (control.pressure + next.pressure) / 2.,
        });
        let perimeter =
            distance(a.xy, b.xy) + distance(a.xy, control.xy) + distance(control.xy, b.xy);
        let n = ((perimeter / 6.).ceil() as usize).max(1);
        *remaining = remaining.checked_sub(n)?;
        for step in 1..=n {
            let t = step as f64 / n as f64;
            let u = 1. - t;
            out.push(Sample {
                xy: std::array::from_fn(|k| {
                    u * u * a.xy[k] + 2. * u * t * control.xy[k] + t * t * b.xy[k]
                }),
                pressure: a.pressure + (b.pressure - a.pressure) * t,
            });
        }
        a = b;
    }
    Some(out)
}

impl Trace {
    pub(crate) fn decode(
        bytes: &[u8],
        origin: Point,
        (pen_size, pen): (f64, bool),
        remaining: &mut usize,
    ) -> Option<Self> {
        require((12..=384 * 1024).contains(&bytes.len()) && bytes.len().is_multiple_of(6))?;
        require((0.0001..=1024.).contains(&pen_size))?;
        let mut xy = [
            f64::from(f32::from_le_bytes(bytes[..4].try_into().ok()?)),
            f64::from(f32::from_le_bytes(bytes[4..8].try_into().ok()?)),
        ];
        require(xy.iter().all(|x| x.abs() <= 1_000_000.))?;

        let mut z = f64::from(f32::from_le_bytes(bytes[8..12].try_into().ok()?));
        let mut input = vec![Sample { xy, pressure: z }];
        for sample in bytes[12..].chunks_exact(6) {
            xy[0] += half(&sample[..2])?;
            xy[1] += half(&sample[2..4])?;
            z += half(&sample[4..6])?;
            require(xy.iter().all(|x| x.abs() <= 1_000_000.))?;
            input.push(Sample { xy, pressure: z });
        }
        let samples = project(&input, (pen_size, pen), [1.; 2], remaining)?;
        Some(Self {
            origin,
            input,
            brush: (pen_size, pen),
            samples,
        })
    }

    pub(super) fn len(&self) -> usize {
        self.samples.len()
    }

    pub(crate) fn origin(&self) -> Point {
        self.origin
    }

    pub(super) fn projection(&self, scale: Point, remaining: &mut usize) -> Option<Stroke<'_>> {
        let points = if scale == [1.; 2] {
            *remaining = remaining.checked_sub(self.len())?;
            std::borrow::Cow::Borrowed(self.samples.as_slice())
        } else {
            std::borrow::Cow::Owned(project(&self.input, self.brush, scale, remaining)?)
        };
        Some(Stroke(points))
    }
}

pub(super) struct Stroke<'a>(std::borrow::Cow<'a, [Sample]>);
impl Stroke<'_> {
    pub(super) fn translate(&self, origin: Point, pen: &mut [u8]) -> Option<()> {
        let rows = pen.get_mut(30..)?;
        require(rows.len() == self.0.len() * 14)?;
        for (sample, row) in self.0.iter().zip(rows.chunks_exact_mut(14)) {
            position(sample.xy, origin, row)?;
        }
        Some(())
    }

    pub(super) fn write(&self, origin: Point, pen: &mut Vec<u8>) -> Option<()> {
        let samples = self.0.as_ref();
        pen.truncate(26);
        pen.extend(((14 * samples.len()) as u32).to_le_bytes());
        for (i, pt) in samples.iter().enumerate() {
            let mut row = [0u8; 14];
            position(pt.xy, origin, &mut row)?;
            let prev = samples[i.saturating_sub(1)].xy;
            let next = samples[(i + 1).min(samples.len() - 1)].xy;
            let speed = (distance(prev, pt.xy) / DPI * 4.).round() as u16;
            let width = (pt.pressure * 2. / (0.7 * DPI) * 4.).round() as u16;
            let mut a = libm::atan2(prev[1] - next[1], prev[0] - next[0]);
            if a < 0. {
                a += std::f64::consts::TAU
            }
            row[8..10].copy_from_slice(&speed.to_le_bytes());
            row[10..12].copy_from_slice(&width.to_le_bytes());
            row[12] = (a / std::f64::consts::TAU * 255.).round() as u8;
            row[13] = 128;
            pen.extend(row);
        }
        Some(())
    }
}

fn position(point: Point, origin: Point, row: &mut [u8]) -> Option<()> {
    for k in 0..2 {
        let n = (point[k] + origin[k]) / DPI * 100.;
        require(n.abs() <= 100_000_000.)?;
        // Round ties toward +infinity, preserving negative zero.
        let q = (n + 0.5).floor().copysign(n);
        row[k * 4..k * 4 + 4].copy_from_slice(&((q / 100.) as f32).to_le_bytes());
    }
    Some(())
}

fn project(
    input: &[Sample],
    (size, pen): (f64, bool),
    scale: Point,
    remaining: &mut usize,
) -> Option<Vec<Sample>> {
    require(scale.iter().all(|v| v.abs() <= 10000.))?;
    let mut raw = Vec::with_capacity(input.len());
    for p in input {
        require(p.pressure.abs() <= 10000.)?;
        raw.push(Sample {
            xy: [p.xy[0] * scale[0], p.xy[1] * scale[1]],
            pressure: if pen { p.pressure.max(0.025) } else { 0.5 },
        });
    }
    // Endpoints are stable during resampling. Drop nearby points while
    // preserving the maximum starting pressure.
    let near = size / 3.;
    let mut first = 1;
    while first < raw.len() && distance(raw[first].xy, raw[0].xy) <= near {
        raw[0].pressure = raw[0].pressure.max(raw[first].pressure);
        first += 1;
    }
    raw.drain(1..first);
    if raw.len() > 1 {
        let end = raw.pop()?;
        while raw.last().is_some_and(|p| distance(p.xy, end.xy) <= near) {
            raw.pop();
        }
        raw.push(end);
    }
    if !pen && raw.len() == 2 {
        let start = raw[0].xy;
        let end = raw[1].xy;
        raw = (0..=4)
            .map(|i| Sample {
                xy: std::array::from_fn(|k| start[k] + (end[k] - start[k]) * (f64::from(i) / 4.)),
                pressure: 0.5,
            })
            .collect();
    }
    let mut cursor = raw[0].xy;
    let mut knots = vec![raw[0]];
    let mut spans = vec![(0., 0.)];
    let mut length = 0.;
    let smoothing = if pen {
        0.62
    } else {
        (0.64 + (size - 9.) / 7. * (0.74 - 0.64)).clamp(0.64, 0.74)
    };
    let u = 1. - (0.15 + (1. - smoothing) * 0.85);
    for (i, p) in raw.iter().chain(raw.last()).enumerate().skip(1) {
        let xy = if i == raw.len() {
            p.xy
        } else {
            std::array::from_fn(|k| p.xy[k] + (cursor[k] - p.xy[k]) * u)
        };
        if (cursor[0] - xy[0]).abs() < 0.0001 && (cursor[1] - xy[1]).abs() < 0.0001 {
            continue;
        }
        let gap = distance(cursor, xy);
        length += gap;
        if i >= 4 || length >= size {
            knots.push(Sample {
                xy,
                pressure: p.pressure,
            });
            spans.push((gap, length));
            cursor = xy;
        }
    }
    // The same pressure smoothing and taper as the browser brush.
    let radius = |force: f64| {
        let t = 0.5 + (if pen { 0.62 } else { 0.5 }) * (force - 0.5);
        let sine = libm::sin(t * std::f64::consts::PI / 2.);
        size * if pen { t * 0.65 + sine * 0.35 } else { sine }
    };
    if pen && length < size {
        let widest = knots.iter().fold(0.5_f64, |z, p| z.max(p.pressure));
        for p in &mut knots {
            p.pressure = radius(widest)
        }
    } else {
        let smooth = |prior: f64, z: f64, gap: f64, initial: bool| {
            let speed = (gap / size).min(1.);
            let weight = if initial && pen { 0.5 } else { 0.275 * speed };
            let target = if pen { z } else { 1. - speed };
            (prior + (target - prior) * weight).min(1.)
        };
        let mut pressure = knots[0].pressure;
        for (p, &(gap, end)) in knots.iter().zip(&spans) {
            if end > size * 5. {
                break;
            }
            pressure += (smooth(pressure, p.pressure, gap, true) - pressure) / 2.;
        }
        for (p, (gap, _)) in knots.iter_mut().zip(spans) {
            pressure = smooth(pressure, p.pressure, gap, false);
            p.pressure = radius(pressure)
        }
    }
    dense(knots, remaining)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finite_points_and_bounded_resampling() {
        let mut budget = 100;
        for bytes in [0x7c00u16, 0xfc00, 0x7fff] {
            assert!(half(&bytes.to_le_bytes()).is_none());
        }
        assert_eq!(half(&1u16.to_le_bytes()), Some(2f64.powi(-24)));
        assert!(Trace::decode(&[0; 11], [0.; 2], (3., false), &mut budget).is_none());
        let mut bad = [0; 18];
        bad[8..12].copy_from_slice(&f32::NAN.to_le_bytes());
        assert!(Trace::decode(&bad, [0.; 2], (3., false), &mut budget).is_none());
        let mut bytes = [0; 18];
        bytes[12..14].copy_from_slice(&0x4c00u16.to_le_bytes()); // 16
        let trace = Trace::decode(&bytes, [0.; 2], (3., false), &mut budget).unwrap();
        let mut cap = 2;
        assert!(trace.projection([1000.; 2], &mut cap).is_none());
        assert!(trace.projection([1.; 2], &mut cap).is_none());
        assert!(trace.projection([f64::INFINITY; 2], &mut cap).is_none());
    }
}
