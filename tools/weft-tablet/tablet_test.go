package main

import (
	"bytes"
	"encoding/binary"
	"image/color"
	"testing"
)

func TestPaperProFindsScreenAfterModernMallocChunks(t *testing.T) {
	const frameSize = 12 * 1024
	const base = 0x1000
	const leading = 0x1000
	const screen = base + leading
	const fullChunk = 0x4000
	memory := make([]byte, screen+fullChunk)
	binary.LittleEndian.PutUint64(memory[base+8:], (leading-16)|2)
	binary.LittleEndian.PutUint64(memory[screen+8:], (fullChunk-16)|2)
	for i := screen + 16; i < screen+16+frameSize; i += 4 {
		copy(memory[i:], []byte{246, 246, 246, 255})
	}
	maps := []memoryRegion{
		{start: 0, end: base, path: "/dev/dri/card0", perms: "rw-s"},
		{start: base, end: int64(len(memory)), perms: "rw-p"},
	}
	address, err := paperProAddress(bytes.NewReader(memory), maps, frameSize)
	if err != nil || address != screen+16 {
		t.Fatalf("got %#x, %v; want %#x", address, err, screen+16)
	}

	clear(memory[screen+16:])
	if _, err := paperProAddress(bytes.NewReader(memory), maps, frameSize); err == nil {
		t.Fatal("accepted a non-display memory region")
	}
}

func TestFrameImageConvertsBGRA(t *testing.T) {
	frame := frameImage(frameFormat{width: 1, height: 2, pixelBytes: 4}, []byte{1, 2, 3, 0, 9, 8, 7, 255})
	if got := frame.At(0, 0); got != (color.RGBA{R: 3, G: 2, B: 1, A: 255}) {
		t.Fatalf("top pixel %v", got)
	}
	if got := frame.At(0, 1); got != (color.RGBA{R: 7, G: 8, B: 9, A: 255}) {
		t.Fatalf("bottom pixel %v", got)
	}
}

func TestCoordinatesRejectInvalidInput(t *testing.T) {
	for _, input := range []string{"NaN", "Inf", "-0.1", "1.1", "0.3; uname"} {
		if _, err := coordinates("tap", []string{input, "0.5"}); err == nil {
			t.Errorf("accepted %q", input)
		}
	}
	points, err := coordinates("tap", []string{"0", "1"})
	if err != nil || points[0] != (point{0, 1}) {
		t.Fatalf("valid tap = %v, %v", points, err)
	}
}

func TestRotatedScreenshotAndInputShareCoordinates(t *testing.T) {
	frame := frameImage(frameFormat{width: 2, height: 3, pixelBytes: 4},
		[]byte{0, 0, 19, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255})
	for _, test := range []struct {
		rotation   int
		x, y       int
		normalized point
	}{
		{90, 2, 0, point{1, 0}},
		{180, 1, 2, point{1, 1}},
		{270, 0, 1, point{0, 1}},
	} {
		if pixel := turnImage(frame, test.rotation).At(test.x, test.y); pixel != (color.RGBA{R: 19, A: 255}) {
			t.Errorf("rotation %d moved the top-left pixel to the wrong location", test.rotation)
		}
		got := tabletPoint(test.normalized, test.rotation)
		if got != (point{0, 0}) {
			t.Errorf("rotation %d does not map to the tablet's top-left corner: %v", test.rotation, got)
		}
	}
}

func TestNativeOrientationLogWithTerminalColors(t *testing.T) {
	for orientation, want := range map[string]int{
		"Portrait": 0, "Landscape": 270, "InvertedPortrait": 180, "InvertedLandscape": 90,
	} {
		line := "rm.orientationmodule Setting new orientation " + orientation + "\x1b[0;37m (setOrientation ...)"
		if got := loggedRotation(line); got != want {
			t.Errorf("orientation %s rotated by %d, want %d", orientation, got, want)
		}
	}
}

func TestZoomUsesTwoDistinctFingersInBounds(t *testing.T) {
	in, err := zoomPoints([]string{"in", "0.8", "0.5"})
	if err != nil {
		t.Fatal(err)
	}
	out, err := zoomPoints([]string{"out", "0.8", "0.5"})
	if err != nil {
		t.Fatal(err)
	}
	for i, p := range in {
		if p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1 {
			t.Errorf("point outside screenshot: %v", p)
		}
		if p != out[(i+2)%4] {
			t.Errorf("zoom out did not reverse point %d", i)
		}
	}
	if in[0] == in[1] || in[2] == in[3] {
		t.Fatal("zoom fingers overlapped")
	}
}

func TestDisplayStateIgnoresTerminalColor(t *testing.T) {
	line := "rm.batterymanager Changing display state from Normal to DeepSleep\x1b[0;37m (setDisplayState ...)"
	if got := loggedDisplayState(line); got != "DeepSleep" {
		t.Errorf("display state = %q", got)
	}
	if got := loggedDisplayState("no power event"); got != "" {
		t.Errorf("unrecognized log line produced display state %q", got)
	}
}
