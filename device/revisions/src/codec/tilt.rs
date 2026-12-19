//! The original combined .lines format stored raw position, pressure and
//! two tilt angles. Reconstruct the brush samples before packing the points.

use super::{float, Point, Result, TAU};
use std::f32::consts::{FRAC_PI_2, FRAC_PI_3, PI};

#[derive(Clone, Copy)]
struct Sample {
    x: f32,
    y: f32,
    pressure: f32,
    tilt_x: f32,
    tilt_y: f32,
}

fn angle(x: f32, y: f32) -> f32 {
    let d = y.atan2(x);
    if d < 0. {
        d + TAU
    } else {
        d
    }
}

fn norm(x: f32, y: f32) -> f32 {
    x.mul_add(x, y * y).sqrt()
}

fn close(a: f32, b: f32) -> bool {
    (a - b).abs() * 100_000. <= a.abs().min(b.abs())
}

impl Sample {
    // Perpendicular component of a unit vector along the stylus tilt.
    fn transverse(self, prev: Self) -> f32 {
        let (sin, cos) = self.tilt_y.atan2(self.tilt_x).sin_cos();
        let x = (self.x + cos - prev.x) as f64;
        let y = (self.y + sin - prev.y) as f64;
        let mut squared = x.mul_add(x, y * y);
        if !(close(self.x, prev.x) && close(self.y, prev.y)) {
            let dx = (self.x - prev.x) as f64;
            let dy = (self.y - prev.y) as f64;
            let length = dx.mul_add(dx, dy * dy).sqrt();
            let projection = x.mul_add(dx / length, y * (dy / length));
            squared = (-projection).mul_add(projection, squared).max(0.);
        }
        (squared.sqrt() as f32).powf(3.5)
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
            let tilt = || norm(s.tilt_x.tan(), s.tilt_y.tan()).atan().min(1.);
            match tool {
                13 => {
                    p = p.clamp(0., 1.);
                    p = p * p * (3. - p * 2.) * 0.3 + 0.7;
                    adjusted * 4.
                }
                14 => {
                    let t = ((tilt() - 30f32.to_radians()) / 25f32.to_radians()).clamp(0., 1.);
                    if let Some(last) = last {
                        p = last.pressure as f32 / 255. * 0.8 + p * 0.2;
                    }
                    (p + 2. + t * t * 15.) * thickness
                }
                15 => (p * 3.).max(2.) * adjusted,
                16 => ((p * 0.5 + 0.5) * tilt().powi(2) * 10. + 2.5) * thickness,
                19 | 20 => thickness * 2.,
                21 => {
                    let brush = angle(s.tilt_x.sin(), s.tilt_y.sin());
                    let offset = FRAC_PI_2 - 40f32.to_radians();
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
                    let w = ((pressure * 4.5 + 1.) * thickness).max(1.5);
                    last.map_or(w, |q| w * 0.25 + q.width as f32 * 0.25 * 0.75)
                }
                23 => {
                    let blend = ((p - 0.1) / 0.2).clamp(0., 1.);
                    if let Some(q) = last {
                        speed = speed * 0.1 + q.speed as f32 * 0.25 * 0.9;
                    }
                    (thickness * 10. + 2.) * (blend + (1. - blend) / 3.)
                }
                _ => unreachable!(),
            }
        } else {
            let (px, py) = (prev.x - older.x, prev.y - older.y);
            speed = (speed + norm(px, py)) * 0.5;
            direction = (direction + angle(px, py)) * 0.5;
            p = ((p + prev.pressure) * 0.5).min(1.);
            let tilt = || (s.tilt_x.powi(2) + s.tilt_y.powi(2)).sqrt().powf(4.);
            match tool {
                0 | 12 => {
                    p = p.max(0.25);
                    (5. * tilt() + 10. * p.powf(4.5)).max(2.) * thickness
                }
                1 => {
                    let w = ((tilt() - 0.5) * 20. * s.transverse(prev)).clamp(1.5, 40.);
                    (w + p * 1.5).trunc() * (thickness / 1.5)
                }
                2 => {
                    if thickness <= 1. && close(thickness, 1.) {
                        p = p.max(0.7);
                    }
                    (p * 3.).max(2.).trunc() * adjusted
                }
                3 => {
                    let t = s.tilt_x.abs().max(s.tilt_y.abs()).min(1.);
                    let w = (p * p * 4.).min(4.) + (s.transverse(prev) * 10. * t.powf(6.) + 2.5);
                    w.clamp(2., 20.).trunc() * thickness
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
