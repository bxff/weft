package main

import (
	"bufio"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

type frameFormat struct {
	width, height, pixelBytes int
}

type memoryRegion struct {
	start, end int64
	path       string
	perms      string
}

func capture(device model, out io.Writer, rotation int) error {
	format, err := displayFormat(device)
	if err != nil {
		return err
	}
	size := format.width * format.height * format.pixelBytes
	processes, err := filepath.Glob("/proc/[0-9]*/comm")
	if err != nil {
		return err
	}
	failure := errors.New("no Xochitl display process found")
	for _, process := range processes {
		name, err := os.Readlink(filepath.Join(filepath.Dir(process), "exe"))
		if err != nil || name != "/usr/bin/xochitl" {
			continue
		}
		frame, err := readFrame(filepath.Dir(process), device, format, size)
		if err != nil {
			failure = err
			continue
		}
		encoder := png.Encoder{CompressionLevel: png.BestSpeed}
		image := frameImage(format, frame)
		if rotation != 0 {
			image = turnImage(image, rotation)
		}
		return encoder.Encode(out, image)
	}
	return failure
}

func displayFormat(device model) (frameFormat, error) {
	if device == paperPro {
		return frameFormat{width: 1632, height: 2154, pixelBytes: 4}, nil
	}
	data, err := os.ReadFile("/etc/os-release")
	if err != nil {
		return frameFormat{}, err
	}
	for _, line := range strings.Split(string(data), "\n") {
		value, ok := strings.CutPrefix(line, "IMG_VERSION=")
		if !ok {
			continue
		}
		parts := strings.Split(strings.Trim(value, "\"'"), ".")
		if len(parts) < 2 || parts[0] != "3" {
			break
		}
		minor, err := strconv.Atoi(parts[1])
		if err != nil {
			break
		}
		if minor >= 24 {
			return frameFormat{width: 1404, height: 1872, pixelBytes: 4}, nil
		}
		return frameFormat{width: 1872, height: 1404, pixelBytes: 2}, nil
	}
	return frameFormat{}, errors.New("unsupported or unknown reMarkable 2 framebuffer firmware")
}

func readFrame(proc string, device model, format frameFormat, size int) ([]byte, error) {
	regions, err := readRegions(filepath.Join(proc, "maps"))
	if err != nil {
		return nil, err
	}
	// This handle has read-only access. Capture never attaches to or signals Xochitl.
	mem, err := os.Open(filepath.Join(proc, "mem"))
	if err != nil {
		return nil, err
	}
	defer mem.Close()
	address, err := frameAddress(mem, regions, device, format, int64(size))
	if err != nil {
		return nil, err
	}
	data := make([]byte, size)
	if _, err := mem.ReadAt(data, address); err != nil {
		return nil, fmt.Errorf("read display buffer: %w", err)
	}
	return data, nil
}

func readRegions(path string) ([]memoryRegion, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	var regions []memoryRegion
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 5 {
			continue
		}
		start, end, ok := strings.Cut(fields[0], "-")
		if !ok {
			continue
		}
		first, errFirst := strconv.ParseInt(start, 16, 64)
		last, errLast := strconv.ParseInt(end, 16, 64)
		if errFirst != nil || errLast != nil || last <= first {
			continue
		}
		regions = append(regions, memoryRegion{first, last, strings.Join(fields[5:], " "), fields[1]})
	}
	return regions, scanner.Err()
}

func frameAddress(mem io.ReaderAt, regions []memoryRegion, device model, format frameFormat, size int64) (int64, error) {
	if device == paperPro {
		return paperProAddress(mem, regions, size)
	}
	for i, region := range regions {
		if region.path != "/dev/fb0" || i+1 == len(regions) {
			continue
		}
		buffer := regions[i+1]
		address := buffer.start + 8
		if format.pixelBytes == 4 {
			address += 2629632
		}
		if buffer.path == "" && strings.HasPrefix(buffer.perms, "r") && address+size <= buffer.end {
			return address, nil
		}
	}
	return 0, errors.New("reMarkable 2 framebuffer layout differs from the known layout")
}

func paperProAddress(mem io.ReaderAt, regions []memoryRegion, size int64) (int64, error) {
	// The Paper Pro composes its screen in a page-aligned glibc mmap near
	// its DRM mappings. Validate chunk headers and sample the pixel alpha
	// channel before reading a full frame.
	const page, headerSize, maxDistance = 4096, 16, 16
	exactSize := (size + headerSize + page - 1) &^ (page - 1)
	lastDRM, bestScore := -maxDistance-1, -1
	var bestAddress int64
	ambiguous := false
	for i, region := range regions {
		if region.path == "/dev/dri/card0" {
			lastDRM = i
			continue
		}
		distance := i - lastDRM
		if distance > maxDistance || region.path != "" || region.perms != "rw-p" || region.end-region.start < exactSize {
			continue
		}
		for address, reads := region.start, 0; region.end-address >= headerSize && reads < 128; reads++ {
			var header [8]byte
			if _, err := mem.ReadAt(header[:], address+8); err != nil {
				break
			}
			raw := binary.LittleEndian.Uint64(header[:])
			chunk := int64(raw &^ 7)
			// On firmware 3.29 the recorded size can exclude the
			// 16-byte malloc header from the page-aligned mapping.
			if chunk%page == page-headerSize {
				chunk += headerSize
			}
			if raw&2 == 0 || chunk <= 0 || chunk%page != 0 || chunk > region.end-address {
				break
			}
			bounded := chunk >= exactSize && chunk < 2*size
			if bounded && (distance == 1 || chunk == exactSize) {
				opacity := opaqueSamples(mem, address+headerSize, size)
				if opacity >= 94 {
					score := opacity*100 + maxDistance - distance
					if score > bestScore {
						bestScore, bestAddress = score, address+headerSize
						ambiguous = false
					} else if score == bestScore {
						ambiguous = true
					}
				}
			}
			address += chunk
		}
	}
	if bestAddress == 0 {
		return 0, errors.New("no matching Paper Pro display buffer was found near the DRM mappings")
	}
	if ambiguous {
		return 0, errors.New("multiple Paper Pro display buffers matched with equal confidence")
	}
	return bestAddress, nil
}

func opaqueSamples(mem io.ReaderAt, address, size int64) int {
	var pixels [64]byte
	count := 0
	for i := int64(0); i < 8; i++ {
		offset := (((size - int64(len(pixels))) / 4) * i / 7) * 4
		if _, err := mem.ReadAt(pixels[:], address+offset); err != nil {
			return 0
		}
		for alpha := 3; alpha < len(pixels); alpha += 4 {
			if pixels[alpha] == 255 {
				count++
			}
		}
	}
	return count * 100 / (8 * (len(pixels) / 4))
}

func frameImage(format frameFormat, data []byte) image.Image {
	w, h := format.width, format.height
	if format.pixelBytes == 4 {
		out := image.NewRGBA(image.Rect(0, 0, w, h))
		for offset := 0; offset < len(data); offset += 4 {
			out.Pix[offset] = data[offset+2]
			out.Pix[offset+1] = data[offset+1]
			out.Pix[offset+2] = data[offset]
			out.Pix[offset+3] = 255
		}
		return out
	}
	out := image.NewGray(image.Rect(0, 0, h, w))
	for y := 0; y < w; y++ {
		for x := 0; x < h; x++ {
			source := (x*w + w - 1 - y) * 2
			gray := int(binary.LittleEndian.Uint16(data[source : source+2]))
			out.Pix[y*out.Stride+x] = byte(max(0, min(255, (gray-2949)*255/983)))
		}
	}
	return out
}
