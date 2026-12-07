use crate::{capture::Model, geometry::Point};
use anyhow::{bail, ensure, Context, Result};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileTypeExt, OpenOptionsExt};
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const SYN: u16 = 0;
const KEY: u16 = 1;
const ABS: u16 = 3;
const TOUCH: u16 = 0x14a;
const PEN: u16 = 0x140;
const X: u16 = 0;
const Y: u16 = 1;
const PRESSURE: u16 = 0x18;
const DISTANCE: u16 = 0x19;
const SLOT: u16 = 0x2f;
const MT_X: u16 = 0x35;
const MT_Y: u16 = 0x36;
const TRACKING: u16 = 0x39;

type Event = (u16, u16, i32);

#[repr(C)]
#[derive(Default)]
struct Axis {
    current: i32,
    min: i32,
    max: i32,
    fuzz: i32,
    flat: i32,
    resolution: i32,
}

impl Axis {
    fn position(&self, value: f64) -> i32 {
        self.min + (value * (f64::from(self.max) - f64::from(self.min))).round() as i32
    }
}

fn ioctl<T>(device: &File, number: u16, data: &mut T) -> io::Result<()> {
    let request = (2 << 30)
        | (std::mem::size_of_val(data) << 16)
        | ((b'E' as usize) << 8)
        | usize::from(number);
    // The caller supplies an initialized writable storage with the size encoded in the request.
    let result = unsafe { libc::ioctl(device.as_raw_fd(), request as _, data as *mut T) };
    if result == -1 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn bits_contains(bits: &[u8], code: u16) -> bool {
    bits[usize::from(code / 8)] & (1 << (code % 8)) != 0
}

fn axis(file: &File, kind: u16) -> Option<Axis> {
    let mut axis = Axis::default();
    ioctl(file, 0x40 + kind, &mut axis).ok()?;
    (axis.max > axis.min).then_some(axis)
}

fn event_node(name: &str) -> bool {
    name.strip_prefix("event")
        .is_some_and(|number| !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit()))
}

fn event_file(path: &Path) -> Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
        .open(path)?;
    ensure!(
        file.metadata()?.file_type().is_char_device(),
        "expected a Linux input device"
    );
    Ok(file)
}

pub fn lock() -> Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .custom_flags(libc::O_NOFOLLOW)
        .mode(0o600)
        .open("/run/lock/weft-tablet-input")?;
    // The descriptor stays open for the duration of the operation.
    let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if result == -1 {
        return Err(io::Error::last_os_error()).context("the tablet input helper is busy");
    }
    Ok(file)
}

pub fn ignore_hangup() {
    // Let a bounded gesture finish releasing all inputs if SSH disconnects.
    unsafe { libc::signal(libc::SIGHUP, libc::SIG_IGN) };
}

fn report(file: &mut File, events: &[Event]) -> Result<()> {
    // Linux ARM input_event uses two native long timestamps followed by fixed-width fields.
    let stamp = 2 * std::mem::size_of::<libc::c_long>();
    let size = stamp + 8;
    let mut bytes = vec![0; (events.len() + 1) * size];
    for (index, &(kind, code, value)) in events
        .iter()
        .chain(std::iter::once(&(SYN, 0, 0)))
        .enumerate()
    {
        let offset = index * size + stamp;
        bytes[offset..offset + 2].copy_from_slice(&kind.to_ne_bytes());
        bytes[offset + 2..offset + 4].copy_from_slice(&code.to_ne_bytes());
        bytes[offset + 4..offset + 8].copy_from_slice(&value.to_ne_bytes());
    }
    ensure!(
        file.write(&bytes)? == bytes.len(),
        "incomplete Linux input event write"
    );
    Ok(())
}

fn sleep(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms));
}

pub fn press_power() -> Result<()> {
    let mut found = None;
    for entry in fs::read_dir("/sys/class/input")?.flatten() {
        let name = entry.file_name();
        if !name.to_str().is_some_and(event_node) {
            continue;
        }
        if !fs::read_to_string(entry.path().join("device/name"))
            .is_ok_and(|value| value.trim().ends_with(":snvs-powerkey"))
        {
            continue;
        }
        ensure!(
            found.is_none(),
            "could not identify a unique stock power button"
        );
        found = Some(Path::new("/dev/input").join(name));
    }
    let mut file = event_file(&found.context("no matching stock power button")?)?;
    let mut keys = [0_u8; 96];
    ioctl(&file, 0x18, &mut keys)?;
    ensure!(
        !bits_contains(&keys, 116),
        "the power button is already held"
    );
    ignore_hangup();
    let press = report(&mut file, &[(KEY, 116, 1)]);
    if press.is_ok() {
        sleep(90);
    }
    let release = report(&mut file, &[(KEY, 116, 0)]);
    press.and(release)
}

struct Digitizer {
    file: File,
    x: Axis,
    y: Axis,
    controls: Controls,
}

enum Controls {
    Touch {
        slots: Axis,
        tracking: Axis,
    },
    Pen {
        pressure: Axis,
        distance: Option<Axis>,
    },
}

impl Digitizer {
    fn select(pen: bool) -> Result<Self> {
        let mut found = None;
        for entry in fs::read_dir("/dev/input")?.flatten() {
            if !entry.file_name().to_str().is_some_and(event_node) {
                continue;
            }
            let Ok(file) = event_file(&entry.path()) else {
                continue;
            };
            if let Some(candidate) = Self::identify(file, pen) {
                ensure!(
                    found.is_none(),
                    "multiple matching input devices; refusing to guess"
                );
                found = Some(candidate);
            }
        }
        found.context("no compatible pen or touchscreen event device")
    }

    fn identify(file: File, pen: bool) -> Option<Self> {
        let (x, y, controls) = if pen {
            let mut keys = [0_u8; 96];
            ioctl(&file, 0x20 + KEY, &mut keys).ok()?;
            if !bits_contains(&keys, PEN) {
                return None;
            }
            (
                axis(&file, X)?,
                axis(&file, Y)?,
                Controls::Pen {
                    pressure: axis(&file, PRESSURE)?,
                    distance: axis(&file, DISTANCE),
                },
            )
        } else {
            let slots = axis(&file, SLOT)?;
            if slots.min != 0 {
                return None;
            }
            (
                axis(&file, MT_X)?,
                axis(&file, MT_Y)?,
                Controls::Touch {
                    slots,
                    tracking: axis(&file, TRACKING)?,
                },
            )
        };
        Some(Self {
            file,
            x,
            y,
            controls,
        })
    }

    fn idle(&self, fingers: i32) -> Result<()> {
        match &self.controls {
            Controls::Pen { .. } => {
                let mut keys = [0_u8; 96];
                ioctl(&self.file, 0x18, &mut keys)?;
                ensure!(
                    !bits_contains(&keys, TOUCH) && !bits_contains(&keys, PEN),
                    "the tablet already has an active pen"
                );
            }
            Controls::Touch { slots, .. } => {
                ensure!(
                    slots.max >= fingers - 1 && slots.max < 64,
                    "touchscreen slots cannot support this gesture"
                );
                let mut states = vec![0_i32; slots.max as usize + 2];
                states[0] = i32::from(TRACKING);
                // EVIOCGMTSLOTS takes a variable-length array, so encode the array's byte count.
                let request =
                    (2 << 30) | ((states.len() * 4) << 16) | ((b'E' as usize) << 8) | 0x0a;
                let status = unsafe {
                    libc::ioctl(self.file.as_raw_fd(), request as _, states.as_mut_ptr())
                };
                if status == -1 {
                    return Err(io::Error::last_os_error()).context("read touch slots");
                }
                ensure!(
                    states[1..].iter().all(|&state| state == -1),
                    "the tablet already has an active touch"
                );
            }
        }
        Ok(())
    }

    fn gesture(&mut self, model: Model, kind: &str, points: &[Point]) -> Result<()> {
        self.idle(if kind == "zoom" { 2 } else { 1 })?;
        match &self.controls {
            Controls::Pen { pressure, distance } => {
                let distance = |events: &mut Vec<Event>, value| {
                    if let Some(axis) = distance {
                        events.push((ABS, DISTANCE, axis.position(value)));
                    }
                };
                let drawing = (|| {
                    let mut state = vec![(KEY, PEN, 1)];
                    distance(&mut state, 0.2);
                    report(&mut self.file, &state)?;
                    for (i, &p) in points.iter().enumerate() {
                        let p = if model == Model::Remarkable2 {
                            Point::new(1.0 - p.y, p.x)
                        } else {
                            p
                        };
                        let mut state = vec![
                            (ABS, X, self.x.position(p.x)),
                            (ABS, Y, self.y.position(p.y)),
                            (ABS, PRESSURE, pressure.position(0.58)),
                        ];
                        if i == 0 {
                            state.push((KEY, TOUCH, 1));
                        }
                        distance(&mut state, 0.0);
                        report(&mut self.file, &state)?;
                        sleep(14);
                    }
                    Ok(())
                })();
                let up = report(&mut self.file, &[(ABS, PRESSURE, 0), (KEY, TOUCH, 0)]);
                let mut leave = vec![(KEY, PEN, 0)];
                distance(&mut leave, 1.0);
                let left = report(&mut self.file, &leave);
                drawing.and(up).and(left)
            }
            Controls::Touch { tracking, .. } => {
                let span = i64::from(tracking.max) - i64::from(tracking.min);
                let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
                // Leave one tracking ID free for a second finger.
                let tracking = (i64::from(tracking.min) + (now % span as u128) as i64) as i32;
                let fingers = if kind == "zoom" { 2 } else { 1 };
                let frames = if fingers == 2 { 25 } else { points.len() };
                let motion = (|| {
                    for frame in 0..frames {
                        let mut events = Vec::new();
                        if frame == 0 {
                            events.push((KEY, TOUCH, 1));
                        }
                        for slot in 0..fingers {
                            events.push((ABS, SLOT, slot as i32));
                            if frame == 0 {
                                events.push((ABS, TRACKING, tracking + slot as i32));
                            }
                            let p = if fingers == 2 {
                                points[slot].towards(points[slot + 2], frame as f64 / 24.0)
                            } else {
                                points[frame]
                            };
                            let y = if model == Model::Remarkable2 {
                                1.0 - p.y
                            } else {
                                p.y
                            };
                            events.push((ABS, MT_X, self.x.position(p.x)));
                            events.push((ABS, MT_Y, self.y.position(y)));
                        }
                        report(&mut self.file, &events)?;
                        sleep(match kind {
                            "zoom" => 16,
                            "hold" => 850,
                            "tap" => 80,
                            _ => 14,
                        });
                    }
                    Ok(())
                })();
                let mut release = Vec::new();
                for slot in 0..fingers {
                    release.extend([(ABS, SLOT, slot as i32), (ABS, TRACKING, -1)]);
                }
                release.push((KEY, TOUCH, 0));
                let released = report(&mut self.file, &release);
                motion.and(released)
            }
        }
    }
}

pub fn inject(model: Model, kind: &str, mut points: Vec<Point>) -> Result<()> {
    let _lock = lock()?;
    ignore_hangup();
    if points.is_empty() {
        bail!("no gesture points");
    }
    if kind == "swipe" || (kind == "pen" && points.len() == 2) {
        points = (0..=16)
            .map(|i| points[0].towards(points[1], f64::from(i) / 16.0))
            .collect();
    }
    Digitizer::select(kind == "pen")?.gesture(model, kind, &points)
}
