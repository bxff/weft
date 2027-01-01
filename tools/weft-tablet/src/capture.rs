use anyhow::{bail, Result};
use std::{io, path::Path};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Model {
    Remarkable2,
    PaperPro,
}

#[derive(Clone, Copy)]
struct Format {
    width: usize,
    height: usize,
    bytes: usize,
}

struct Region<'a> {
    start: u64,
    end: u64,
    path: &'a str,
    perms: &'a str,
}

#[cfg(all(target_os = "linux", any(target_arch = "arm", target_arch = "aarch64")))]
pub fn capture(model: Model, degrees: u32) -> Result<()> {
    use anyhow::Context;
    use std::{fs, os::unix::fs::FileExt, process::Command};

    let format = match model {
        Model::PaperPro => Format {
            width: 1632,
            height: 2154,
            bytes: 4,
        },
        Model::Remarkable2 => {
            let release = fs::read_to_string("/etc/os-release")?;
            let minor = release
                .lines()
                .find_map(|line| line.strip_prefix("IMG_VERSION="))
                .and_then(|version| version.trim_matches(['\'', '"']).strip_prefix("3."))
                .and_then(|rest| rest.split('.').next()?.parse::<u32>().ok())
                .context("unsupported or unknown reMarkable 2 framebuffer firmware")?;
            if minor >= 24 {
                Format {
                    width: 1404,
                    height: 1872,
                    bytes: 4,
                }
            } else {
                Format {
                    width: 1872,
                    height: 1404,
                    bytes: 2,
                }
            }
        }
    };
    let size = format.width * format.height * format.bytes;
    let mut failure = anyhow::anyhow!("no Xochitl display process found");
    let main_pid = || {
        Command::new("systemctl")
            .args(["show", "-p", "MainPID", "--value", "xochitl.service"])
            .output()
            .ok()
            .filter(|out| out.status.success())
            .and_then(|out| String::from_utf8(out.stdout).ok())
            .and_then(|out| out.trim().parse::<u32>().ok())
            .filter(|pid| *pid != 0)
    };
    let supervised_pid = main_pid();
    for entry in fs::read_dir("/proc")?.flatten() {
        let dir = entry.path();
        let Ok(exe) = fs::read_link(dir.join("exe")) else { continue };
        let pid = dir.file_name().and_then(|name| name.to_str())
            .and_then(|name| name.parse::<u32>().ok());
        let supervised = pid.is_some() && pid == supervised_pid;
        if exe != Path::new("/usr/bin/xochitl") && !(supervised && is_stock_loader(&exe)) {
            continue;
        }
        let read_frame = || {
            let maps = fs::read_to_string(dir.join("maps"))?;
            let regions: Vec<_> = maps.lines().filter_map(parse_region).collect();
            let wrapped = exe != Path::new("/usr/bin/xochitl");
            if wrapped {
                let cmdline = fs::read(dir.join("cmdline"))?;
                anyhow::ensure!(display_process_matches(&exe, supervised, &cmdline, &regions),
                    "supervised process is not the stock Xochitl editor");
                anyhow::ensure!(main_pid() == pid, "Xochitl restarted before capture");
            }
            // Open read-only. Capture neither attaches to nor signals Xochitl.
            let mem = fs::File::open(dir.join("mem"))?;
            let address = frame_address(model, &regions, format, |offset, bytes| {
                mem.read_exact_at(bytes, offset)
            })?;
            let mut bytes = vec![0; size];
            mem.read_exact_at(&mut bytes, address)
                .context("read display buffer")?;
            if wrapped {
                anyhow::ensure!(main_pid() == pid, "Xochitl restarted during capture");
            }
            Ok(bytes)
        };
        let bytes = match read_frame() {
            Ok(bytes) => bytes,
            Err(error) => {
                failure = error;
                continue;
            }
        };
        let (width, height, bytes) = pixels(format, &bytes, degrees);
        let mut encoder = png::Encoder::new(io::stdout().lock(), width as u32, height as u32);
        encoder.set_color(if format.bytes == 4 {
            png::ColorType::Rgba
        } else {
            png::ColorType::Grayscale
        });
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        encoder.write_header()?.write_image_data(&bytes)?;
        return Ok(());
    }
    Err(failure)
}

// Development-mode Qt debugging may explicitly execute the stock loader.
// Never scan arbitrary loader processes: the supervised main PID must map
// the real executable and list its exact path as an argument.
fn is_stock_loader(exe: &Path) -> bool {
    matches!(exe.to_str(), Some("/lib/ld-linux-aarch64.so.1" | "/usr/lib/ld-linux-aarch64.so.1"))
}

fn display_process_matches(exe: &Path, supervised: bool, cmdline: &[u8], regions: &[Region<'_>]) -> bool {
    exe == Path::new("/usr/bin/xochitl")
        || (supervised
            && is_stock_loader(exe)
            && cmdline.split(|byte| *byte == 0).any(|arg| arg == b"/usr/bin/xochitl")
            && regions.iter().any(|region| region.path == "/usr/bin/xochitl" && region.perms.starts_with("r-x")))
}

#[cfg(all(target_os = "linux", any(target_arch = "arm", target_arch = "aarch64")))]
fn parse_region(line: &str) -> Option<Region<'_>> {
    let mut fields = line.split_whitespace();
    let (start, end) = fields.next()?.split_once('-')?;
    let (start, end) = (
        u64::from_str_radix(start, 16).ok()?,
        u64::from_str_radix(end, 16).ok()?,
    );
    let perms = fields.next()?;
    let path = fields.nth(3).unwrap_or("");
    (end > start).then_some(Region {
        start,
        end,
        path,
        perms,
    })
}

fn frame_address(
    model: Model,
    regions: &[Region<'_>],
    format: Format,
    mut read_at: impl FnMut(u64, &mut [u8]) -> io::Result<()>,
) -> Result<u64> {
    let size = (format.width * format.height * format.bytes) as u64;
    if model == Model::Remarkable2 {
        for pair in regions.windows(2) {
            let [mapping, buffer] = pair else { continue };
            let address = buffer.start + if format.bytes == 4 { 8 + 2_629_632 } else { 8 };
            if mapping.path == "/dev/fb0"
                && buffer.path.is_empty()
                && buffer.perms.starts_with('r')
                && address <= buffer.end
                && buffer.end - address >= size
            {
                return Ok(address);
            }
        }
        bail!("reMarkable 2 framebuffer layout differs from the known layout");
    }

    // Paper Pro uses a page-aligned glibc mmap near its DRM mappings.
    const PAGE: u64 = 4096;
    const HEADER: u64 = 16;
    const MAX_DISTANCE: usize = 16;
    let exact = (size + HEADER).next_multiple_of(PAGE);
    // Paper Pro 3.29.1 allocates 14,102,528 bytes for 2,154 visible rows
    // (2,160 with padding). Other mappings can separate it from card0.
    let padded_size = (format.width * format.height.next_multiple_of(16) * format.bytes) as u64;
    let padded = (padded_size + HEADER).next_multiple_of(PAGE);
    let mut last_drm = None;
    let mut best = None;
    let mut tied = false;
    for (i, region) in regions.iter().enumerate() {
        if region.path == "/dev/dri/card0" {
            last_drm = Some(i);
            continue;
        }
        let Some(drm) = last_drm else { continue };
        let distance = i - drm;
        if distance > MAX_DISTANCE
            || !region.path.is_empty()
            || region.perms != "rw-p"
            || region.end - region.start < exact
        {
            continue;
        }

        let mut address = region.start;
        while region.end - address >= exact {
            let mut header = [0; 8];
            if read_at(address + 8, &mut header).is_err() {
                break;
            }
            let raw = u64::from_le_bytes(header);
            let mut chunk = raw & !7;
            // Firmware 3.29 may omit the malloc header from the recorded size.
            if chunk % PAGE == PAGE - HEADER {
                let Some(next) = chunk.checked_add(HEADER) else {
                    break;
                };
                chunk = next;
            }
            if raw & 2 == 0
                || chunk == 0
                || !chunk.is_multiple_of(PAGE)
                || chunk > region.end - address
            {
                break;
            }
            if chunk == exact
                || chunk == padded
                || (distance == 1 && chunk > exact && chunk < 2 * size)
            {
                let data = address + HEADER;
                let opacity = opaque_samples(&mut read_at, data, size);
                if opacity >= 94 {
                    let score = opacity * 100 + MAX_DISTANCE - distance;
                    if best.is_none_or(|(previous, _)| score > previous) {
                        best = Some((score, data));
                        tied = false;
                    } else if best.is_some_and(|(previous, _)| score == previous) {
                        tied = true;
                    }
                }
            }
            address += chunk;
        }
    }
    match (best, tied) {
        (Some((_, address)), false) => Ok(address),
        (Some(_), true) => {
            bail!("multiple Paper Pro display buffers matched with equal confidence")
        }
        _ => bail!("no matching Paper Pro display buffer was found near the DRM mappings"),
    }
}

fn opaque_samples(
    read_at: &mut impl FnMut(u64, &mut [u8]) -> io::Result<()>,
    address: u64,
    size: u64,
) -> usize {
    let mut bytes = [0; 64];
    let mut count = 0;
    for i in 0..8 {
        let offset = ((size - 64) / 4 * i / 7) * 4;
        if read_at(address + offset, &mut bytes).is_err() {
            return 0;
        }
        count += bytes
            .chunks_exact(4)
            .filter(|pixel| pixel[3] == 255)
            .count();
    }
    count * 100 / 128
}

fn pixels(format: Format, source: &[u8], degrees: u32) -> (usize, usize, Vec<u8>) {
    let (width, height, channels) = if format.bytes == 4 {
        (format.width, format.height, 4)
    } else {
        (format.height, format.width, 1)
    };
    let (out_w, out_h) = if matches!(degrees, 90 | 270) {
        (height, width)
    } else {
        (width, height)
    };
    let mut output = vec![0; out_w * out_h * channels];
    for y in 0..height {
        for x in 0..width {
            let (dx, dy) = match degrees {
                90 => (height - 1 - y, x),
                180 => (width - 1 - x, height - 1 - y),
                270 => (y, width - 1 - x),
                _ => (x, y),
            };
            let dst = (dy * out_w + dx) * channels;
            if channels == 4 {
                let src = (y * width + x) * 4;
                output[dst..dst + 4].copy_from_slice(&[
                    source[src + 2],
                    source[src + 1],
                    source[src],
                    255,
                ]);
            } else {
                let src = (x * format.width + format.width - 1 - y) * 2;
                let grayscale = u16::from_le_bytes([source[src], source[src + 1]]) as i32;
                output[dst] = ((grayscale - 2949) * 255 / 983).clamp(0, 255) as u8;
            }
        }
    }
    (out_w, out_h, output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::geometry::{tablet_point, Point};

    #[test]
    fn loader_capture_requires_supervised_exact_editor_identity() {
        let loader = Path::new("/usr/lib/ld-linux-aarch64.so.1");
        let args = b"/lib/ld-linux-aarch64.so.1\0--preload\0/tmp/helper.so\0/usr/bin/xochitl\0--system\0";
        let regions = [Region { start: 1, end: 2, path: "/usr/bin/xochitl", perms: "r-xp" }];
        assert!(display_process_matches(loader, true, args, &regions));
        assert!(!display_process_matches(loader, false, args, &regions));
        assert!(!display_process_matches(loader, true, b"/usr/bin/other\0", &regions));
        assert!(!display_process_matches(loader, true, args, &[]));
        assert!(!display_process_matches(Path::new("/usr/bin/other"), true, args, &regions));
        assert!(display_process_matches(Path::new("/usr/bin/xochitl"), false, b"", &[]));
    }

    #[test]
    fn finds_only_opaque_paper_pro_frames() {
        let format = Format {
            width: 64,
            height: 48,
            bytes: 4,
        };
        let mut memory = vec![0; 0x6000];
        memory[0x1008..0x1010].copy_from_slice(&0xff2_u64.to_le_bytes());
        memory[0x2008..0x2010].copy_from_slice(&0x3ff2_u64.to_le_bytes());
        for pixel in memory[0x2010..0x5010].chunks_exact_mut(4) {
            pixel.copy_from_slice(&[246, 246, 246, 255]);
        }
        let regions = [
            Region {
                start: 0,
                end: 0x800,
                path: "/dev/dri/card0",
                perms: "rw-s",
            },
            Region {
                start: 0x800,
                end: 0x1000,
                path: "",
                perms: "r--p",
            },
            Region {
                start: 0x1000,
                end: 0x6000,
                path: "",
                perms: "rw-p",
            },
        ];
        let find = |memory: &[u8], format| {
            frame_address(Model::PaperPro, &regions, format, |offset, dest| {
                dest.copy_from_slice(&memory[offset as usize..offset as usize + dest.len()]);
                Ok(())
            })
        };
        // The same allocation can store 48 rows or 33 rows padded to 48.
        let padded = Format {
            height: 33,
            ..format
        };
        for layout in [format, padded] {
            assert_eq!(find(&memory, layout).unwrap(), 0x2010);
        }
        memory[0x2010..].fill(0);
        assert!(find(&memory, padded).is_err());
    }

    #[test]
    fn rotation_and_input_use_the_same_coordinates() {
        let format = Format {
            width: 2,
            height: 3,
            bytes: 4,
        };
        let mut source = [0; 24];
        source[..4].copy_from_slice(&[1, 2, 19, 0]);
        for (degrees, x, y, p) in [
            (90, 2, 0, Point::new(1.0, 0.0)),
            (180, 1, 2, Point::new(1.0, 1.0)),
            (270, 0, 1, Point::new(0.0, 1.0)),
        ] {
            let (width, _, output) = pixels(format, &source, degrees);
            let pixel = (y * width + x) * 4;
            assert_eq!(&output[pixel..pixel + 4], &[19, 2, 1, 255]);
            assert_eq!(tablet_point(p, degrees), Point::new(0.0, 0.0));
        }
    }
}
