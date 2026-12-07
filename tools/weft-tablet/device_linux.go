//go:build linux && (arm || arm64)

package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"strings"
	"syscall"
	"time"
)

func tabletModel() (model, error) {
	var found []string
	for _, path := range []string{"/sys/devices/soc0/machine", "/sys/firmware/devicetree/base/model"} {
		value, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		name := strings.ToLower(strings.TrimSpace(strings.Trim(string(value), "\x00")))
		switch {
		case runtime.GOARCH == "arm" && (strings.Contains(name, "remarkable 2") || strings.Contains(name, "zero-sugar")):
			return rm2, nil
		case runtime.GOARCH == "arm64" && (name == "remarkable paper pro" || strings.Contains(name, "ferrari")):
			return paperPro, nil
		}
		found = append(found, name)
	}
	return 0, fmt.Errorf("unsupported tablet model %q (%s)", found, runtime.GOARCH)
}

func runDevice(command string, args []string) error {
	device, err := tabletModel()
	if err != nil {
		return err
	}
	switch command {
	case "device-check":
		fmt.Println("Tablet model verified.")
		return nil
	case "request-sleep", "request-wake":
		if len(args) != 0 {
			return fmt.Errorf("usage: %s", command)
		}
		return changeDisplay(command == "request-sleep")
	case "read-display-state":
		state, err := displayState()
		if err == nil {
			fmt.Println(state)
		}
		return err
	case "hold-kernel-awake":
		if len(args) != 1 {
			return errors.New("usage: keep-awake DURATION")
		}
		duration, err := awakeDuration(args[0])
		if err != nil {
			return err
		}
		return holdKernelAwake(duration)
	case "release-kernel-awake":
		if len(args) != 1 || !leaseID.MatchString(args[0]) {
			return errors.New("usage: allow-suspend ID")
		}
		return kernelAttribute("/sys/power/wake_unlock", args[0])
	case "kernel-power-log":
		return kernelPowerLog()
	case "native-export":
		return nativeExport(args, os.Stdout)
	case "read-orientation":
		turn, err := deviceRotation(device, "auto")
		if err != nil {
			return err
		}
		fmt.Println(turn)
		return nil
	case "capture":
		if len(args) > 1 {
			return errors.New("usage: capture [auto|0|90|180|270]")
		}
		rotation := "auto"
		if len(args) == 1 {
			rotation = args[0]
		}
		turn, err := deviceRotation(device, rotation)
		if err != nil {
			return err
		}
		return capture(device, os.Stdout, turn)
	case "input":
		if len(args) < 1 {
			return errors.New("usage: input [ROTATION] tap|hold|swipe|pen|zoom ARGUMENTS")
		}
		rotation := "0"
		if _, err := parseRotation(args[0]); err == nil {
			rotation, args = args[0], args[1:]
		}
		if len(args) == 0 {
			return errors.New("missing input gesture")
		}
		return deviceInput(device, rotation, args[0], args[1:])
	}
	return errors.New("unknown tablet command")
}

func deviceInput(device model, rotation, command string, args []string) error {
	points, err := coordinates(command, args)
	if err != nil {
		return err
	}
	turn, err := deviceRotation(device, rotation)
	if err != nil {
		return err
	}
	for i, p := range points {
		points[i] = tabletPoint(p, turn)
	}
	// Let the bounded gesture finish its release events if SSH disconnects.
	signal.Ignore(syscall.SIGHUP)
	return inject(device, command, points)
}

func deviceRotation(device model, value string) (int, error) {
	degrees, err := parseRotation(value)
	if err != nil || degrees >= 0 {
		return degrees, err
	}
	if device != paperPro {
		return 0, nil
	}
	// Read the orientation that Xochitl actually selected. The sensor
	// reading alone does not account for a lock or a tablet lying flat.
	const command = `pid=$(pidof xochitl) || exit 1
journalctl -b -r "_PID=$pid" -o cat --no-pager --quiet |
    awk '/rm.orientationmodule.*Setting new orientation / { print; exit }'`
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "sh", "-c", command).Output()
	if err != nil {
		return 0, fmt.Errorf("read Xochitl orientation (use --rotate 0 for the native frame): %w", err)
	}
	return loggedRotation(string(out)), nil
}
