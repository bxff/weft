//go:build linux && (arm || arm64)

package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"syscall"
	"time"
	"unsafe"
)

const (
	evSyn         = 0
	evKey         = 1
	evAbs         = 3
	synReport     = 0
	btnTouch      = 0x14a
	btnToolPen    = 0x140
	absX          = 0
	absY          = 1
	absPressure   = 0x18
	absDistance   = 0x19
	absMTSlot     = 0x2f
	absMTX        = 0x35
	absMTY        = 0x36
	absMTTracking = 0x39
)

type absInfo struct {
	current, minimum, maximum, fuzz, flat, resolution int32
}

type digitizer struct {
	file                                *os.File
	x, y                                absInfo
	pressure, tracking, distance, slots absInfo
	hasDistance                         bool
}

var eventNode = regexp.MustCompile(`^event[0-9]+$`)

func readIOCTL(file *os.File, number, size uintptr, buffer unsafe.Pointer) error {
	request := (2 << 30) | (size << 16) | ('E' << 8) | number
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, file.Fd(), request, uintptr(buffer))
	runtime.KeepAlive(buffer)
	if errno != 0 {
		return errno
	}
	return nil
}

func absAxis(file *os.File, axis uintptr, info *absInfo) bool {
	return readIOCTL(file, 0x40+axis, unsafe.Sizeof(*info), unsafe.Pointer(info)) == nil &&
		info.maximum > info.minimum
}

func inputDevice(pen bool) (*digitizer, error) {
	paths, err := filepath.Glob("/dev/input/event*")
	if err != nil {
		return nil, err
	}
	var found *digitizer
	for _, path := range paths {
		if !eventNode.MatchString(filepath.Base(path)) {
			continue
		}
		file, err := os.OpenFile(path, os.O_RDWR|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
		if err != nil {
			continue
		}
		info, err := file.Stat()
		if err != nil || info.Mode()&os.ModeCharDevice == 0 {
			file.Close()
			continue
		}
		candidate := &digitizer{file: file}
		matches := false
		if pen {
			var bits [96]byte
			hasPen := readIOCTL(file, 0x20+evKey, uintptr(len(bits)), unsafe.Pointer(&bits[0])) == nil &&
				bits[btnToolPen/8]&(1<<(btnToolPen%8)) != 0
			matches = hasPen && absAxis(file, absX, &candidate.x) && absAxis(file, absY, &candidate.y) &&
				absAxis(file, absPressure, &candidate.pressure)
			candidate.hasDistance = absAxis(file, absDistance, &candidate.distance)
		} else {
			matches = absAxis(file, absMTX, &candidate.x) && absAxis(file, absMTY, &candidate.y) &&
				absAxis(file, absMTTracking, &candidate.tracking) &&
				absAxis(file, absMTSlot, &candidate.slots) && candidate.slots.minimum == 0
		}
		if !matches {
			file.Close()
			continue
		}
		if found != nil {
			file.Close()
			found.file.Close()
			return nil, errors.New("multiple matching input devices; refusing to guess")
		}
		found = candidate
	}
	if found == nil {
		return nil, errors.New("no compatible pen or touchscreen event device")
	}
	return found, nil
}

func (d *digitizer) idle(pen bool, fingers int) error {
	if pen {
		var keys [96]byte
		if err := readIOCTL(d.file, 0x18, uintptr(len(keys)), unsafe.Pointer(&keys[0])); err != nil {
			return fmt.Errorf("read pen state: %w", err)
		}
		if keys[btnTouch/8]&(1<<(btnTouch%8)) != 0 || keys[btnToolPen/8]&(1<<(btnToolPen%8)) != 0 {
			return errors.New("the tablet already has an active pen")
		}
		return nil
	}
	if d.slots.maximum < int32(fingers-1) || d.slots.maximum >= 64 {
		return errors.New("the touchscreen slot range does not support this gesture")
	}
	// Read all slots before injecting. BTN_TOUCH can report the previous
	// contact until the next frame, while tracking IDs identify live contacts.
	slots := make([]int32, int(d.slots.maximum)+2)
	slots[0] = absMTTracking
	if err := readIOCTL(d.file, 0x0a, uintptr(len(slots))*unsafe.Sizeof(slots[0]), unsafe.Pointer(&slots[0])); err != nil {
		return fmt.Errorf("read touch slot state: %w", err)
	}
	for _, tracking := range slots[1:] {
		if tracking != -1 {
			return errors.New("the tablet already has an active touch")
		}
	}
	return nil
}

type event struct {
	kind, code uint16
	value      int32
}

func pose(value float64, info absInfo) int32 {
	return info.minimum + int32(math.Round(value*float64(info.maximum-info.minimum)))
}

func (d *digitizer) report(events ...event) error {
	events = append(events, event{evSyn, synReport, 0})
	stamp := 2 * (strconv.IntSize / 8)
	size := stamp + 8
	data := make([]byte, len(events)*size)
	for i, e := range events {
		offset := i*size + stamp
		binary.LittleEndian.PutUint16(data[offset:], e.kind)
		binary.LittleEndian.PutUint16(data[offset+2:], e.code)
		binary.LittleEndian.PutUint32(data[offset+4:], uint32(e.value))
	}
	n, err := d.file.Write(data)
	if err == nil && n != len(data) {
		return errors.New("incomplete Linux input event write")
	}
	return err
}

func lockInput() (*os.File, error) {
	lock, err := os.OpenFile("/run/lock/weft-tablet-input", os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		return nil, fmt.Errorf("the tablet input helper is busy: %w", err)
	}
	return lock, nil
}

func inject(device model, kind string, points []point) (failure error) {
	lock, err := lockInput()
	if err != nil {
		return err
	}
	defer lock.Close()
	pen := kind == "pen"
	d, err := inputDevice(pen)
	if err != nil {
		return err
	}
	defer d.file.Close()
	fingers := 1
	if kind == "zoom" {
		fingers = 2
	}
	if err := d.idle(pen, fingers); err != nil {
		return err
	}
	if kind == "zoom" {
		return d.pinch(device, points)
	}
	if kind == "swipe" || (pen && len(points) == 2) {
		from, to := points[0], points[1]
		points = make([]point, 17)
		for i := range points {
			t := float64(i) / float64(len(points)-1)
			points[i] = point{from.x + (to.x-from.x)*t, from.y + (to.y-from.y)*t}
		}
	}
	if pen {
		return d.pen(device, points)
	}
	return d.touch(device, points, kind == "hold")
}

func (d *digitizer) touch(device model, points []point, hold bool) (failure error) {
	defer func() {
		failure = errors.Join(failure, d.report(event{evAbs, absMTSlot, 0},
			event{evAbs, absMTTracking, -1}, event{evKey, btnTouch, 0}))
	}()
	for i, p := range points {
		events := []event{{evAbs, absMTSlot, 0}}
		if i == 0 {
			events = append(events, event{evAbs, absMTTracking, d.trackingID()},
				event{evKey, btnTouch, 1})
		}
		events = d.touchPosition(events, device, p)
		if err := d.report(events...); err != nil {
			return err
		}
		switch {
		case hold:
			time.Sleep(850 * time.Millisecond)
		case len(points) == 1:
			time.Sleep(80 * time.Millisecond)
		default:
			time.Sleep(14 * time.Millisecond)
		}
	}
	return nil
}

func (d *digitizer) trackingID() int32 {
	// Leave the largest supported ID free for the second finger.
	span := int64(d.tracking.maximum) - int64(d.tracking.minimum)
	return d.tracking.minimum + int32(time.Now().UnixNano()%span)
}

func (d *digitizer) touchPosition(events []event, device model, p point) []event {
	if device == rm2 {
		p.y = 1 - p.y
	}
	return append(events, event{evAbs, absMTX, pose(p.x, d.x)}, event{evAbs, absMTY, pose(p.y, d.y)})
}

func (d *digitizer) pinch(device model, points []point) (failure error) {
	defer func() {
		failure = errors.Join(failure, d.report(event{evAbs, absMTSlot, 0},
			event{evAbs, absMTTracking, -1}, event{evAbs, absMTSlot, 1},
			event{evAbs, absMTTracking, -1}, event{evKey, btnTouch, 0}))
	}()
	tracking := d.trackingID()
	const steps = 24
	for i := 0; i <= steps; i++ {
		ratio := float64(i) / steps
		var events []event
		if i == 0 {
			events = append(events, event{evKey, btnTouch, 1})
		}
		for slot := 0; slot < 2; slot++ {
			events = append(events, event{evAbs, absMTSlot, int32(slot)})
			if i == 0 {
				events = append(events, event{evAbs, absMTTracking, tracking + int32(slot)})
			}
			from, to := points[slot], points[slot+2]
			p := point{from.x + ratio*(to.x-from.x), from.y + ratio*(to.y-from.y)}
			events = d.touchPosition(events, device, p)
		}
		if err := d.report(events...); err != nil {
			return err
		}
		time.Sleep(16 * time.Millisecond)
	}
	return nil
}

func (d *digitizer) withDistance(events []event, value float64) []event {
	if d.hasDistance {
		return append(events, event{evAbs, absDistance, pose(value, d.distance)})
	}
	return events
}

func (d *digitizer) pen(device model, points []point) (failure error) {
	defer func() {
		failure = errors.Join(failure, d.report(event{evAbs, absPressure, 0}, event{evKey, btnTouch, 0}),
			d.report(d.withDistance([]event{{evKey, btnToolPen, 0}}, 1)...))
	}()
	if err := d.report(d.withDistance([]event{{evKey, btnToolPen, 1}}, 0.2)...); err != nil {
		return err
	}
	for i, p := range points {
		if device == rm2 {
			p.x, p.y = 1-p.y, p.x
		}
		events := []event{{evAbs, absX, pose(p.x, d.x)}, {evAbs, absY, pose(p.y, d.y)},
			{evAbs, absPressure, pose(0.58, d.pressure)}}
		if i == 0 {
			events = append(events, event{evKey, btnTouch, 1})
		}
		if err := d.report(d.withDistance(events, 0)...); err != nil {
			return err
		}
		time.Sleep(14 * time.Millisecond)
	}
	return nil
}
