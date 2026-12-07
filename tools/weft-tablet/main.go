package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"time"
)

const deviceBinary = "/home/root/.local/bin/weft-tablet"
const version = "0.1.0"

const help = `weft-tablet [--host SSH_ALIAS] [--wait 150s] [--rotate auto|0|90|180|270] COMMAND

  doctor                          Report tablet, Wi-Fi wake and input capabilities
  status                          Check SSH once and print JSON
  orientation                     Print the current clockwise capture rotation
  display-state                   Print Xochitl's current display power state
  power-log                       Show kernel suspend counters and recent events
  keep-awake DURATION             Hold a temporary kernel wake lock; print its ID
  allow-suspend ID                Release one temporary wake lock
  wake [--ssh-only]               Wait for SSH, then wake the display unless told otherwise
  sleep                           Ask Xochitl for normal sleep with a short power press
  ssh [COMMAND ...]               Wake and open a shell or run an SSH command
  install TABLET_BINARY           Upload the helper into /home/root/.local/bin
  screenshot [FILE.png|-]         Capture the tablet's screen as PNG
  documents [FOLDER_ID]           List documents in a native library folder as JSON
  export-pdf DOC_ID [FILE.pdf|-]  Export a PDF using the tablet's stock renderer
  tap X Y                         Touch one point on the screen
  hold X Y                        Press and hold for a contextual action
  swipe X1 Y1 X2 Y2               Swipe between two points
  pen X Y [X2 Y2 ...]             Draw with the emulated pen
  zoom in|out [X Y]               Perform a two-finger pinch around a point

Coordinates run from 0 to 1 in the screenshot, with (0,0) at top left.
Use the same rotation for capture and input.
The default OpenSSH alias is weft-tablet. See README.md for VPS setup and wake behavior.
`

type client struct {
	host     string
	wait     time.Duration
	rotation string
}

func main() {
	// Interactive OpenSSH owns terminal input and signals during a shell.
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "weft-tablet:", err)
		var status *exec.ExitError
		if errors.As(err, &status) && status.ExitCode() > 0 {
			os.Exit(status.ExitCode())
		}
		os.Exit(1)
	}
}

func run(args []string) error {
	flags := flag.NewFlagSet("weft-tablet", flag.ContinueOnError)
	flags.Usage = func() { fmt.Fprint(os.Stderr, help) }
	defaultHost := os.Getenv("WEFT_TABLET_HOST")
	if defaultHost == "" {
		defaultHost = "weft-tablet"
	}
	host := flags.String("host", defaultHost, "tablet SSH alias")
	wait := flags.Duration("wait", 150*time.Second, "time to wait for authenticated SSH")
	rotation := flags.String("rotate", "auto", "match Xochitl orientation or rotate clockwise by 0, 90, 180 or 270 degrees")
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	args = flags.Args()
	if len(args) == 0 || args[0] == "help" {
		flags.Usage()
		return nil
	}
	command, args := args[0], args[1:]
	switch command {
	case "reverse-client", "reverse-listen", "reverse-dial":
		return runRelay(command, args)
	case "version":
		fmt.Println(version)
		return nil
	case "capture", "input", "device-check", "read-orientation", "read-display-state", "request-sleep", "request-wake", "native-export", "hold-kernel-awake", "release-kernel-awake", "kernel-power-log":
		return runDevice(command, args)

	}
	if !validDestination(*host) || *wait < time.Second {
		return errors.New("a valid SSH alias and a wait of at least one second are required")
	}
	if _, err := parseRotation(*rotation); err != nil {
		return err
	}
	switch command {
	case "doctor", "sleep", "status", "orientation", "display-state", "power-log":
		if len(args) != 0 {
			return fmt.Errorf("usage: %s", command)
		}
	case "keep-awake":
		if len(args) != 1 {
			return errors.New("usage: keep-awake DURATION")
		}
		if _, err := awakeDuration(args[0]); err != nil {
			return err
		}
	case "allow-suspend":
		if len(args) != 1 || !leaseID.MatchString(args[0]) {
			return errors.New("usage: allow-suspend ID")
		}
	case "wake":
		if len(args) > 1 || (len(args) == 1 && args[0] != "--ssh-only") {
			return errors.New("usage: wake [--ssh-only]")
		}
	case "install":
		if len(args) != 1 {
			return errors.New("usage: install TABLET_BINARY")
		}
	case "screenshot":
		if len(args) > 1 {
			return errors.New("usage: screenshot [FILE.png|-]")
		}
	case "tap", "hold", "swipe", "pen", "zoom":
		if _, err := coordinates(command, args); err != nil {
			return err
		}
	case "documents":
		if len(args) > 1 || (len(args) == 1 && !documentID.MatchString(args[0])) {
			return errors.New("usage: documents [FOLDER_ID]")
		}
	case "export-pdf":
		if len(args) < 1 || len(args) > 2 || !documentID.MatchString(args[0]) {
			return errors.New("usage: export-pdf DOC_ID [FILE.pdf|-]")
		}
	case "ssh":
	default:
		return fmt.Errorf("unknown command %q (see --help)", command)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	c := client{host: *host, wait: *wait, rotation: *rotation}
	if err := c.checkWiFiRoute(ctx); err != nil {
		return err
	}
	// These commands diagnose the existing connection without waiting for a wake window.
	if command == "status" {
		return c.status(ctx)
	}
	if command != "doctor" && command != "sleep" {
		if err := c.ensureAwake(ctx); err != nil {
			return err
		}
	}
	switch command {
	case "wake":
		if len(args) == 1 {
			fmt.Println("Tablet SSH is ready.")
			return nil
		}
		child, cancel := context.WithTimeout(ctx, 25*time.Second)
		defer cancel()
		if err := c.remote(child, nil, os.Stdout, deviceBinary, "request-wake"); err != nil {
			return err
		}
		fmt.Println("Tablet SSH and display are ready.")
	case "sleep":
		child, cancel := context.WithTimeout(ctx, 25*time.Second)
		defer cancel()
		return c.remote(child, nil, os.Stdout, deviceBinary, "request-sleep")
	case "power-log", "keep-awake", "allow-suspend":
		child, cancel := context.WithTimeout(ctx, 25*time.Second)
		defer cancel()
		remote := map[string]string{"power-log": "kernel-power-log",
			"keep-awake": "hold-kernel-awake", "allow-suspend": "release-kernel-awake"}[command]
		return c.remote(child, nil, os.Stdout, append([]string{deviceBinary, remote}, args...)...)
	case "documents":
		child, cancel := context.WithTimeout(ctx, 25*time.Second)
		defer cancel()
		remote := append([]string{deviceBinary, "native-export", "documents"}, args...)
		return c.remote(child, nil, os.Stdout, remote...)
	case "export-pdf":
		path := args[0] + ".pdf"
		if len(args) == 2 {
			path = args[1]
		}
		return c.exportPDF(ctx, args[0], path)
	case "doctor":
		return c.doctor(ctx)
	case "display-state":
		child, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		return c.remote(child, nil, os.Stdout, deviceBinary, "read-display-state")
	case "orientation":
		child, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		return c.remote(child, nil, os.Stdout, deviceBinary, "read-orientation")
	case "ssh":
		stop()
		session := sshCommand(context.Background(), c.host, args...)
		session.Stdin, session.Stdout, session.Stderr = os.Stdin, os.Stdout, os.Stderr
		return session.Run()
	case "install":
		return c.install(ctx, args[0])
	case "screenshot":
		path := "tablet.png"
		if len(args) == 1 {
			path = args[0]
		}
		return c.screenshot(ctx, path)
	default:
		child, cancel := context.WithTimeout(ctx, 25*time.Second)
		defer cancel()
		// Only the validated gesture name, direction and numeric coordinates reach the shell.
		remote := append([]string{deviceBinary, "input", c.rotation, command}, args...)
		return c.remote(child, nil, os.Stdout, remote...)
	}
	return nil
}

func validDestination(value string) bool {
	if value == "" || strings.HasPrefix(value, "-") || strings.Count(value, "@") > 1 {
		return false
	}
	for _, ch := range value {
		if !strings.ContainsRune("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-.@:", ch) {
			return false
		}
	}
	return !strings.HasPrefix(value, "@") && !strings.HasSuffix(value, "@")
}

func sshCommand(ctx context.Context, host string, remote ...string) *exec.Cmd {
	return openSSH(ctx, nil, host, remote...)
}

func openSSH(ctx context.Context, options []string, host string, remote ...string) *exec.Cmd {
	args := []string{"-a", "-x", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
		"-o", "ConnectTimeout=10", "-o", "ConnectionAttempts=1",
		"-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=2"}
	args = append(args, options...)
	args = append(args, host)
	return boundedCommand(ctx, "ssh", append(args, remote...)...)
}

// Limit the time inherited pipes can hold open a canceled SSH command.
func boundedCommand(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.WaitDelay = time.Second
	return cmd
}

func (c client) checkWiFiRoute(ctx context.Context) error {
	child, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	effective, err := boundedCommand(child, "ssh", "-G", c.host).Output()
	if err != nil {
		return fmt.Errorf("read OpenSSH config for %s: %w", c.host, err)
	}
	for _, line := range strings.Split(string(effective), "\n") {
		if host, ok := strings.CutPrefix(line, "hostname "); ok && strings.HasPrefix(host, "10.11.99.") {
			return errors.New("use the tablet's Wi-Fi address or its VPS SSH alias")
		}
	}
	return nil
}

func (c client) remote(ctx context.Context, input io.Reader, output io.Writer, remote ...string) error {
	cmd := openSSH(ctx, []string{"-T"}, c.host, remote...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = input, output, os.Stderr
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("SSH command on %s: %w", c.host, err)
	}
	return nil
}

func (c client) probe(ctx context.Context) (string, error) {
	child, cancel := context.WithTimeout(ctx, 14*time.Second)
	defer cancel()
	out, err := openSSH(child, []string{"-T"}, c.host, "true").CombinedOutput()
	if err == nil {
		return "", nil
	}
	message := string(bytes.TrimSpace(out))
	if message == "" {
		message = err.Error()
		if child.Err() != nil {
			message = child.Err().Error()
		}
	}
	return message, err
}

func (c client) ensureAwake(ctx context.Context) error {
	deadline, cancel := context.WithTimeout(ctx, c.wait)
	defer cancel()
	var last string
	announced := false
	for deadline.Err() == nil {
		var err error
		last, err = c.probe(deadline)
		if err == nil {
			return nil
		}
		if decisiveSSHError(last) {
			return fmt.Errorf("SSH setup for %s: %s", c.host, last)
		}
		if deadline.Err() != nil {
			break
		}
		if !announced {
			fmt.Fprintln(os.Stderr, "Waiting for the tablet to wake and accept SSH through the VPS.")
			announced = true
		}
		timer := time.NewTimer(1250 * time.Millisecond)
		select {
		case <-timer.C:
		case <-deadline.Done():
			timer.Stop()
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return fmt.Errorf("tablet SSH unavailable after %s: %s", c.wait, last)
}

func decisiveSSHError(message string) bool {
	for _, fragment := range []string{"Host key verification failed", "REMOTE HOST IDENTIFICATION HAS CHANGED",
		"Permission denied (", "no matching host key type", "Could not resolve hostname", "Bad configuration option"} {
		if strings.Contains(message, fragment) {
			return true
		}
	}
	return false
}

func (c client) status(ctx context.Context) error {
	message, err := c.probe(ctx)
	result := struct {
		Host      string `json:"host"`
		Reachable bool   `json:"reachable"`
		Error     string `json:"error,omitempty"`
	}{Host: c.host, Reachable: err == nil, Error: message}
	if err := json.NewEncoder(os.Stdout).Encode(result); err != nil {
		return err
	}
	if err != nil {
		return fmt.Errorf("tablet SSH unavailable: %s", message)
	}
	return nil
}
