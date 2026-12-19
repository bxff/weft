//! The original combined .lines format stored raw position, pressure and
//! two tilt angles. Reconstruct the brush samples before packing the points.

use super::{float, Point, Result, TAU};
use libm::{atan, atan2, fma, fmaf, sincosf, sinf, sqrt, sqrtf, truncf};
use std::f32::consts::{FRAC_PI_2, FRAC_PI_3, PI};

#[derive(Clone, Copy)]
struct Sample {
    x: f32,
    y: f32,
    pressure: f32,
    tilt_x: f32,
    tilt_y: f32,
}

// Round each transcendental result to f32 after evaluation. A one-ULP
// error can change a packed width or heading at a half-step, e.g. 3.29
// uses atan2f@GLIBC_2.43 for a leftward stroke and packs π as 128.
fn powf(x: f32, y: f32) -> f32 {
    libm::pow(x as f64, y as f64) as f32
}

fn tanf(x: f32) -> f32 {
    libm::tan(x as f64) as f32
}

fn signed_angle(x: f32, y: f32) -> f32 {
    atan2(y as f64, x as f64) as f32
}

fn angle(x: f32, y: f32) -> f32 {
    let d = signed_angle(x, y);
    if d < 0. {
        d + TAU
    } else {
        d
    }
}

fn norm(x: f32, y: f32) -> f32 {
    sqrtf(fmaf(x, x, y * y))
}

fn close(a: f32, b: f32) -> bool {
    (a - b).abs() * 100_000. <= a.abs().min(b.abs())
}

impl Sample {
    // Perpendicular component of a unit vector along the stylus tilt.
    fn transverse(self, prev: Self) -> f32 {
        let (sin, cos) = sincosf(signed_angle(self.tilt_x, self.tilt_y));
        let x = (self.x + cos - prev.x) as f64;
        let y = (self.y + sin - prev.y) as f64;
        let mut squared = fma(x, x, y * y);
        if !(close(self.x, prev.x) && close(self.y, prev.y)) {
            let dx = (self.x - prev.x) as f64;
            let dy = (self.y - prev.y) as f64;
            let length = sqrt(fma(dx, dx, dy * dy));
            let projection = fma(x, dx / length, y * (dy / length));
            squared = fma(-projection, projection, squared).max(0.);
        }
        powf(sqrt(squared) as f32, 3.5)
    }
}

#[derive(Default)]
pub(super) struct History {
    previous: Option<(Sample, Sample, Point)>,
}

impl History {
    pub(super) fn point(&mut self, data: &mut &[u8], tool: u32, thickness: f32) -> Result<Point> {
        let s = Sample {
            x: float(data)?,
            y: float(data)?,
            pressure: float(data)?,
            tilt_x: float(data)?,
            tilt_y: float(data)?,
        };
        let (prev, older, last) = match &self.previous {
            Some((a, b, point)) => (*a, *b, Some(point)),
            None => (s, s, None),
        };
        let (dx, dy) = (s.x - prev.x, s.y - prev.y);
        let mut direction = angle(dx, dy);
        let mut speed = norm(dx, dy);
        let mut p = s.pressure;
        let adjusted = if thickness > 1. {
            thickness / 1.35
        } else {
            thickness
        };

        let width = if matches!(tool, 13..=16 | 19..=21 | 23) {
            let tilt = || (atan(norm(tanf(s.tilt_x), tanf(s.tilt_y)) as f64) as f32).min(1.);
            match tool {
                13 => {
                    p = p.clamp(0., 1.);
                    p = fmaf(p * p * (3. - p * 2.), 0.3, 0.7);
                    adjusted * 4.
                }
                14 => {
                    // Keep the native subtraction and fused operations. Rounding
                    // the pressure here also affects every following sample.
                    let min = 30f32.to_radians();
                    let span = 55f32.to_radians() - min;
                    let t = ((tilt() - min) / span).clamp(0., 1.);
                    if let Some(last) = last {
                        p = fmaf(p, 1. - 0.8, last.pressure as f32 / 255. * 0.8);
                    }
                    fmaf(t * t, 15., p + 2.) * thickness
                }
                15 => (p * 3.).max(2.) * adjusted,
                16 => {
                    let t = tilt();
                    fmaf(fmaf(p, 0.5, 0.5) * (t * t), 10., 2.5) * thickness
                }
                19 | 20 => thickness * 2.,
                21 => {
                    let brush = angle(sinf(s.tilt_x), sinf(s.tilt_y));
                    let offset = FRAC_PI_2 - 40. * PI / 180.;
                    let mut rel = direction - brush;
                    if rel < 0. {
                        rel += TAU;
                    }
                    rel -= offset;
                    if rel < 0. {
                        rel += TAU;
                    }
                    if rel > PI {
                        rel -= TAU;
                    }
                    let pressure = ((FRAC_PI_3 - rel.abs()) / FRAC_PI_3).max(0.) * p;
                    let w = (fmaf(pressure, 4.5, 1.) * thickness).max(1.5);
                    last.map_or(w, |q| fmaf(q.width as f32 * 0.25, 0.75, w * 0.25))
                }
                23 => {
                    let blend = ((p - 0.1) / (0.3 - 0.1)).clamp(0., 1.);
                    if let Some(q) = last {
                        speed = fmaf(q.speed as f32 * 0.25, 0.9, speed * 0.1);
                    }
                    (thickness * 10. + 2.) * fmaf(1. - blend, 1. / 3., blend)
                }
                _ => unreachable!(),
            }
        } else {
            let (px, py) = (prev.x - older.x, prev.y - older.y);
            speed = (speed + norm(px, py)) * 0.5;
            direction = (direction + angle(px, py)) * 0.5;
            p = ((p + prev.pressure) * 0.5).min(1.);
            let tilt = || powf(sqrtf(s.tilt_x * s.tilt_x + s.tilt_y * s.tilt_y), 4.);
            match tool {
                0 | 12 => {
                    p = p.max(0.25);
                    fmaf(10., powf(p, 4.5), 5. * tilt()).max(2.) * thickness
                }
                1 => {
                    let w = ((tilt() - 0.5) * 20. * s.transverse(prev)).clamp(1.5, 40.);
                    truncf(fmaf(p, 1.5, w)) * (thickness / 1.5)
                }
                2 => {
                    if thickness <= 1. && close(thickness, 1.) {
                        p = p.max(0.7);
                    }
                    truncf((p * 3.).max(2.)) * adjusted
                }
                3 => {
                    let t = s.tilt_x.abs().max(s.tilt_y.abs()).min(1.);
                    let w = (p * p * 4.).min(4.) + fmaf(s.transverse(prev) * 10., powf(t, 6.), 2.5);
                    truncf(w.clamp(2., 20.)) * thickness
                }
                4 | 17 => thickness * 2.,
                5 | 18 => 30.,
                6 => thickness * 10. * thickness,
                7 => adjusted * 3.,
                _ => return Err("Unsupported raw tilt tool"),
            }
            .max(2.)
        };
        let point = Point::pack(s.x, s.y, speed, direction, width, p);
        self.previous = Some((s, prev, point));
        Ok(point)
    }
}
