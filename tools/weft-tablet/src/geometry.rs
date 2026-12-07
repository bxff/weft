use anyhow::{bail, ensure, Result};

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

impl Point {
    pub fn new(x: f64, y: f64) -> Self {
        Self { x, y }
    }

    #[cfg(all(target_os = "linux", any(target_arch = "arm", target_arch = "aarch64")))]
    pub fn towards(self, end: Self, fraction: f64) -> Self {
        Self::new(
            self.x + (end.x - self.x) * fraction,
            self.y + (end.y - self.y) * fraction,
        )
    }
}

pub fn rotation(value: &str) -> Result<Option<u32>> {
    match value {
        "auto" => Ok(None),
        "0" => Ok(Some(0)),
        "90" => Ok(Some(90)),
        "180" => Ok(Some(180)),
        "270" => Ok(Some(270)),
        _ => bail!("rotation must be auto, 0, 90, 180 or 270 degrees"),
    }
}

#[cfg(any(
    test,
    all(target_os = "linux", any(target_arch = "arm", target_arch = "aarch64"))
))]
pub fn tablet_point(p: Point, degrees: u32) -> Point {
    match degrees {
        90 => Point::new(p.y, 1.0 - p.x),
        180 => Point::new(1.0 - p.x, 1.0 - p.y),
        270 => Point::new(1.0 - p.y, p.x),
        _ => p,
    }
}

pub fn points(command: &str, args: &[String]) -> Result<Vec<Point>> {
    match command {
        "tap" | "hold" => ensure!(args.len() == 2, "usage: {command} X Y"),
        "swipe" => ensure!(args.len() == 4, "usage: swipe X1 Y1 X2 Y2"),
        "pen" => ensure!(
            (2..=128).contains(&args.len()) && args.len().is_multiple_of(2),
            "usage: pen X Y [X2 Y2 ...] with up to 64 points"
        ),
        "zoom" => return zoom(args),
        _ => bail!("unknown input command {command}"),
    }
    args.chunks_exact(2)
        .map(|p| {
            let (x, y) = (p[0].parse::<f64>()?, p[1].parse::<f64>()?);
            ensure!(
                (0.0..=1.0).contains(&x) && (0.0..=1.0).contains(&y),
                "coordinates must be numbers from 0 to 1"
            );
            Ok(Point::new(x, y))
        })
        .collect()
}

fn zoom(args: &[String]) -> Result<Vec<Point>> {
    ensure!(
        (args.len() == 1 || args.len() == 3) && matches!(args[0].as_str(), "in" | "out"),
        "usage: zoom in|out [X Y]"
    );
    let center = if args.len() == 3 {
        points("tap", &args[1..])?[0]
    } else {
        Point::new(0.5, 0.5)
    };
    let horizontal = center.x.min(1.0 - center.x);
    let vertical = center.y.min(1.0 - center.y);
    let radius = 0.2_f64.min(horizontal.max(vertical));
    ensure!(radius >= 0.05, "zoom center needs room for two fingers");
    let spread = |scale| {
        let (dx, dy) = if vertical > horizontal {
            (0.0, radius * scale)
        } else {
            (radius * scale, 0.0)
        };
        [
            Point::new(center.x - dx, center.y - dy),
            Point::new(center.x + dx, center.y + dy),
        ]
    };
    let (near, far) = (spread(0.35), spread(1.0));
    Ok(if args[0] == "in" {
        [near, far]
    } else {
        [far, near]
    }
    .concat())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_coordinates_and_pinch() {
        for bad in ["NaN", "inf", "-0.1", "1.1", "0.3; uname"] {
            assert!(points("tap", &[bad.into(), "0.5".into()]).is_err());
        }
        let input = points("zoom", &["in".into(), "0.8".into(), "0.5".into()]).unwrap();
        let output = points("zoom", &["out".into(), "0.8".into(), "0.5".into()]).unwrap();
        assert!(input
            .iter()
            .all(|p| (0.0..=1.0).contains(&p.x) && (0.0..=1.0).contains(&p.y)));
        assert_eq!(&input[..2], &output[2..]);
        assert_eq!(&input[2..], &output[..2]);
        assert_ne!(input[0], input[1]);
    }
}
