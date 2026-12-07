//go:build linux && (arm || arm64)

package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const stockWebAddress = "10.11.99.1"

func nativeExport(args []string, out io.Writer) error {
	if len(args) == 0 || len(args) > 2 || (len(args) == 2 && !documentID.MatchString(args[1])) {
		return errors.New("expected documents [FOLDER_ID] or pdf DOC_ID")
	}
	path := "/documents/"
	switch args[0] {
	case "documents":
		if len(args) == 2 {
			path += args[1]
		}
	case "pdf":
		if len(args) != 2 {
			return errors.New("expected a notebook UUID")
		}
		path = "/download/" + args[1] + "/pdf"
	default:
		return errors.New("unknown native export")
	}

	// Stock Xochitl serves this address. Confirm it belongs to the tablet so
	// an export can never send a notebook identifier to a network host.
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return err
	}
	local := false
	for _, addr := range addrs {
		if ip, _, err := net.ParseCIDR(addr.String()); err == nil && ip.String() == stockWebAddress {
			local = true
			break
		}
	}
	if !local {
		return errors.New("the stock document interface has no local address")
	}
	client := &http.Client{
		Timeout: 4 * time.Minute,
		Transport: &http.Transport{
			DialContext: (&net.Dialer{Timeout: 3 * time.Second}).DialContext,
		},
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
	}
	response, err := client.Get("http://" + stockWebAddress + path)
	if err != nil {
		return fmt.Errorf("stock document interface is unavailable; check USB web interface in tablet Storage settings: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("stock document interface returned %s", response.Status)
	}
	if args[0] == "documents" {
		const limit = 8 << 20
		body, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
		if err != nil {
			return err
		}
		if len(body) > limit || !json.Valid(body) {
			return errors.New("invalid or oversized native document response")
		}
		_, err = out.Write(body)
		return err
	}
	_, err = io.Copy(out, response.Body)
	return err
}

// Xochitl logs the applied display state, independently of kernel suspend.
func displayState() (string, error) {
	const command = `pid=$(pidof xochitl) || exit 1
journalctl -b -r "_PID=$pid" -o cat --no-pager --quiet |
    awk '/rm.batterymanager.*Changing display state from / { print; exit }'`
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "sh", "-c", command).Output()
	if err != nil {
		return "", fmt.Errorf("read Xochitl display state: %w", err)
	}
	if state := loggedDisplayState(string(out)); state != "" {
		return state, nil
	}
	return "", errors.New("Xochitl has no recognized display state in its log")
}

func changeDisplay(sleep bool) error {
	lock, err := lockInput()
	if err != nil {
		return err
	}
	defer lock.Close()
	state, err := displayState()
	if err != nil || (state != "Normal") == sleep {
		return err
	}
	if err := pressPower(); err != nil {
		return err
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		state, err = displayState()
		if err == nil && (state != "Normal") == sleep {
			return nil
		}
		time.Sleep(250 * time.Millisecond)
	}
	return errors.New("power-button press sent, but the requested display state was not observed")
}

func pressPower() (failure error) {
	const keyPower = 116
	const nameSuffix = ":snvs-powerkey"
	paths, err := filepath.Glob("/sys/class/input/event*/device/name")
	if err != nil {
		return err
	}
	var eventPath string
	for _, path := range paths {
		name, err := os.ReadFile(path)
		if err != nil || !strings.HasSuffix(strings.TrimSpace(string(name)), nameSuffix) {
			continue
		}
		node := filepath.Base(filepath.Dir(filepath.Dir(path)))
		if !eventNode.MatchString(node) || eventPath != "" {
			return errors.New("could not identify a unique stock power button")
		}
		eventPath = filepath.Join("/dev/input", node)
	}
	if eventPath == "" {
		return errors.New("no matching stock power button")
	}
	file, err := os.OpenFile(eventPath, os.O_RDWR|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.Mode()&os.ModeCharDevice == 0 {
		return errors.New("power button is not a Linux input device")
	}
	var keys [96]byte
	if err := readIOCTL(file, 0x18, uintptr(len(keys)), unsafe.Pointer(&keys[0])); err != nil {
		return err
	}
	if keys[keyPower/8]&(1<<(keyPower%8)) != 0 {
		return errors.New("the power button is already held")
	}
	signal.Ignore(syscall.SIGHUP)
	d := digitizer{file: file}
	defer func() { failure = errors.Join(failure, d.report(event{evKey, keyPower, 0})) }()
	if err := d.report(event{evKey, keyPower, 1}); err != nil {
		return err
	}
	time.Sleep(90 * time.Millisecond)
	return nil
}

func holdKernelAwake(duration time.Duration) error {
	var random [12]byte
	if _, err := rand.Read(random[:]); err != nil {
		return err
	}
	id := "weft-tablet-" + hex.EncodeToString(random[:])
	// Linux treats a missing or zero timeout as permanent. Always supply a
	// validated positive duration in nanoseconds so an interrupted job expires.
	if err := kernelAttribute("/sys/power/wake_lock", fmt.Sprintf("%s %d", id, duration.Nanoseconds())); err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(map[string]string{"id": id, "duration": duration.String()})
}

func kernelAttribute(path, value string) error {
	file, err := os.OpenFile(path, os.O_WRONLY, 0)
	if err != nil {
		return fmt.Errorf("kernel wake locks are unavailable: %w", err)
	}
	defer file.Close()
	if _, err := io.WriteString(file, value+"\n"); err != nil {
		return fmt.Errorf("apply kernel wake lock: %w", err)
	}
	return nil
}

func kernelPowerLog() error {
	fmt.Println("Kernel suspend counters (since boot)")
	for _, name := range []string{"success", "fail", "last_failed_dev", "last_failed_errno"} {
		if value, err := os.ReadFile("/sys/power/suspend_stats/" + name); err == nil {
			fmt.Printf("%s: %s\n", name, strings.TrimSpace(string(value)))
		}
	}
	if holds, err := os.ReadFile("/sys/power/wake_lock"); err == nil {
		for _, name := range strings.Fields(string(holds)) {
			if leaseID.MatchString(name) || name == "weft-tablet-recovery" {
				fmt.Printf("active developer wake lock: %s\n", name)
			}
		}
	}
	fmt.Println("Recent kernel power events")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "sh", "-c", `journalctl -k -b -o short-iso --no-pager --quiet |
	    awk '/PM: suspend|PM: Triggering wakeup|sleep-monitor: Exit|PM: hibernation/ {print}' | tail -n 20`)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	return cmd.Run()
}
