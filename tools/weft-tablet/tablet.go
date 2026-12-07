package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/png"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type model int

const (
	rm2 model = iota
	paperPro
)

const diagnostics = `printf 'Model: '; (cat /sys/devices/soc0/machine || tr -d '\000' </sys/firmware/devicetree/base/model) 2>/dev/null; echo
printf 'Architecture: '; uname -m
grep -E '^(IMG_VERSION|VERSION_ID)=' /etc/os-release
printf '\nWireless interfaces:\n'
for interface in /sys/class/net/*; do
    [ -d "$interface/wireless" ] || [ -e "$interface/phy80211" ] || continue
    printf '%s ' "${interface##*/}"; cat "$interface/address"
done
if command -v iw >/dev/null; then
    iw list | grep -A 16 -i 'WoWLAN support' || true
    for phy in /sys/class/ieee80211/*; do
        [ -d "$phy" ] && iw phy "${phy##*/}" wowlan show
    done
else
    echo 'iw unavailable. WoWLAN support is unknown.'
fi
printf '\nPower settings and wake sources:\n'
grep -iE '^(AutosleepDelay|IdleSuspendDelay|IdleToSuspendDelay|SuspendPowerOffDelay|LightSleepDelay|PowerOffDelay)=' /home/root/.config/remarkable/xochitl.conf 2>/dev/null || true
for setting in /sys/power/state /sys/power/mem_sleep /sys/class/rtc/rtc*/device/power/wakeup; do
    if [ -r "$setting" ]; then printf '%s: ' "$setting"; cat "$setting"; fi
done
printf '\nInput devices:\n'
grep -E '^(N: Name|H: Handlers)' /proc/bus/input/devices
printf '\nScreen and input helper: '
if [ -x /home/root/.local/bin/weft-tablet ]; then /home/root/.local/bin/weft-tablet version; else echo missing; fi`

func (c client) doctor(ctx context.Context) error {
	child, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	return c.remote(child, nil, os.Stdout, diagnostics)
}

func (c client) install(ctx context.Context, binaryPath string) error {
	binary, err := os.Open(binaryPath)
	if err != nil {
		return err
	}
	defer binary.Close()
	info, err := binary.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > 32<<20 {
		return errors.New("expected a tablet executable file between 1 byte and 32 MiB")
	}

	const install = `set -eu
umask 077
[ "$(id -u)" -eq 0 ]
dir=/home/root/.local/bin
mkdir -p "$dir"
tmp=$(mktemp "$dir/.weft-tablet.XXXXXX")
trap 'rm -f "$tmp"' EXIT
cat >"$tmp"
[ "$(wc -c <"$tmp")" -eq %d ]
chmod 700 "$tmp"
"$tmp" device-check
mv -f "$tmp" "$dir/weft-tablet"
`
	child, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	return c.remote(child, binary, os.Stdout, fmt.Sprintf(install, info.Size()))
}

var documentID = regexp.MustCompile(`^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$`)

var leaseID = regexp.MustCompile(`^weft-tablet-[a-f0-9]{24}$`)

func awakeDuration(value string) (time.Duration, error) {
	duration, err := time.ParseDuration(value)
	if err != nil || duration < time.Second || duration > 24*time.Hour {
		return 0, errors.New("use a wake-lock duration between 1s and 24h")
	}
	return duration, nil
}

func (c client) screenshot(ctx context.Context, path string) error {
	child, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	return c.download(child, path, 24<<20, validatePNG, deviceBinary, "capture", c.rotation)
}

func validatePNG(file *os.File) error {
	config, err := png.DecodeConfig(file)
	if err != nil || config.Width < 1 || config.Width > 3000 || config.Height < 1 || config.Height > 3000 {
		return errors.New("tablet returned an invalid screenshot")
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return err
	}
	if _, err := png.Decode(file); err != nil {
		return fmt.Errorf("validate screenshot: %w", err)
	}
	return nil
}

func (c client) exportPDF(ctx context.Context, id, path string) error {
	child, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	return c.download(child, path, 256<<20, validatePDF, deviceBinary, "native-export", "pdf", id)
}

func validatePDF(file *os.File) error {
	var header [5]byte
	if _, err := io.ReadFull(file, header[:]); err != nil || string(header[:]) != "%PDF-" {
		return errors.New("tablet did not return a PDF")
	}
	info, err := file.Stat()
	if err != nil {
		return err
	}
	length := min(info.Size(), 4096)
	trailer := make([]byte, length)
	if _, err := file.ReadAt(trailer, info.Size()-length); err != nil || !bytes.HasSuffix(bytes.TrimSpace(trailer), []byte("%%EOF")) {
		return errors.New("tablet returned an incomplete PDF")
	}
	return nil
}

func (c client) download(ctx context.Context, path string, limit int, verify func(*os.File) error, remote ...string) error {
	dir := filepath.Dir(path)
	if path == "-" {
		dir = os.TempDir()
	}
	file, err := os.CreateTemp(dir, ".weft-download-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if err := c.remote(ctx, nil, &fileLimit{target: file, left: limit}, remote...); err != nil {
		return err
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return err
	}
	if err := verify(file); err != nil {
		return err
	}
	if path == "-" {
		if _, err := file.Seek(0, io.SeekStart); err != nil {
			return err
		}
		_, err = io.Copy(os.Stdout, file)
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

type fileLimit struct {
	target io.Writer
	left   int
}

func (f *fileLimit) Write(data []byte) (int, error) {
	if len(data) > f.left {
		return 0, errors.New("download exceeded its size limit")
	}
	n, err := f.target.Write(data)
	f.left -= n
	return n, err
}

type point struct{ x, y float64 }

func coordinates(command string, args []string) ([]point, error) {
	switch command {
	case "tap", "hold":
		if len(args) != 2 {
			return nil, fmt.Errorf("usage: %s X Y", command)
		}
	case "swipe":
		if len(args) != 4 {
			return nil, errors.New("usage: swipe X1 Y1 X2 Y2")
		}
	case "zoom":
		return zoomPoints(args)
	case "pen":
		if len(args) < 2 || len(args)%2 != 0 || len(args) > 128 {
			return nil, errors.New("usage: pen X Y [X2 Y2 ...] with up to 64 points")
		}
	default:
		return nil, fmt.Errorf("unknown input command %q", command)
	}
	points := make([]point, 0, len(args)/2)
	for i := 0; i < len(args); i += 2 {
		x, errX := strconv.ParseFloat(args[i], 64)
		y, errY := strconv.ParseFloat(args[i+1], 64)
		if errX != nil || errY != nil || math.IsNaN(x) || math.IsNaN(y) || x < 0 || x > 1 || y < 0 || y > 1 {
			return nil, errors.New("coordinates must be numbers from 0 to 1")
		}
		points = append(points, point{x, y})
	}
	return points, nil
}

func turnImage(frame image.Image, rotation int) image.Image {
	width, height := frame.Bounds().Dx(), frame.Bounds().Dy()
	rect := image.Rect(0, 0, height, width)
	if rotation == 180 {
		rect = image.Rect(0, 0, width, height)
	}
	out := image.NewRGBA(rect)
	for y := range height {
		for x := range width {
			pixel := frame.At(x+frame.Bounds().Min.X, y+frame.Bounds().Min.Y)
			switch rotation {
			case 90:
				out.Set(height-1-y, x, pixel)
			case 180:
				out.Set(width-1-x, height-1-y, pixel)
			case 270:
				out.Set(y, width-1-x, pixel)
			}
		}
	}
	return out
}

func parseRotation(value string) (int, error) {
	switch value {
	case "auto":
		return -1, nil
	case "0", "90", "180", "270":
		return strconv.Atoi(value)
	}
	return 0, errors.New("rotation must be auto, 0, 90, 180 or 270 degrees")
}

func tabletPoint(p point, rotation int) point {
	switch rotation {
	case 90:
		return point{p.y, 1 - p.x}
	case 180:
		return point{1 - p.x, 1 - p.y}
	case 270:
		return point{1 - p.y, p.x}
	}
	return p
}

func loggedDisplayState(line string) string {
	_, change, found := strings.Cut(line, "Changing display state from ")
	if !found {
		return ""
	}
	_, to, found := strings.Cut(change, " to ")
	if !found {
		return ""
	}
	fields := strings.FieldsFunc(to, func(ch rune) bool {
		return ch < 'A' || (ch > 'Z' && ch < 'a') || ch > 'z'
	})
	if len(fields) == 0 {
		return ""
	}
	switch fields[0] {
	case "Normal", "LightSleep", "DeepSleep":
		return fields[0]
	}
	return ""
}

func loggedRotation(line string) int {
	_, suffix, found := strings.Cut(line, "Setting new orientation ")
	if !found {
		return 0
	}
	fields := strings.FieldsFunc(suffix, func(ch rune) bool {
		return ch < 'A' || (ch > 'Z' && ch < 'a') || ch > 'z'
	})
	if len(fields) == 0 {
		return 0
	}
	switch fields[0] {
	case "Landscape":
		return 270
	case "InvertedLandscape":
		return 90
	case "InvertedPortrait":
		return 180
	}
	return 0
}

func zoomPoints(args []string) ([]point, error) {
	if (len(args) != 1 && len(args) != 3) || (args[0] != "in" && args[0] != "out") {
		return nil, errors.New("usage: zoom in|out [X Y]")
	}
	center := point{0.5, 0.5}
	if len(args) == 3 {
		points, err := coordinates("tap", args[1:])
		if err != nil {
			return nil, err
		}
		center = points[0]
	}
	horizontal := min(center.x, 1-center.x)
	vertical := min(center.y, 1-center.y)
	radius := min(0.2, max(horizontal, vertical))
	if radius < 0.05 {
		return nil, errors.New("zoom center needs room for two fingers")
	}
	spread := func(scale float64) (point, point) {
		dx, dy := radius*scale, 0.0
		if vertical > horizontal {
			dx, dy = 0, dx
		}
		return point{center.x - dx, center.y - dy}, point{center.x + dx, center.y + dy}
	}
	near1, near2 := spread(0.35)
	far1, far2 := spread(1)
	if args[0] == "in" {
		return []point{near1, near2, far1, far2}, nil
	}
	return []point{far1, far2, near1, near2}, nil
}
