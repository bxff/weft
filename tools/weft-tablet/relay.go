package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/hashicorp/yamux"
)

const relayCommand = "weft-tablet-relay-v1"
const relaySocket = "tablet.sock"

type pipeStream struct {
	io.ReadCloser
	io.WriteCloser
}

func (p pipeStream) Close() error {
	return errors.Join(p.ReadCloser.Close(), p.WriteCloser.Close())
}

func relayConfig() *yamux.Config {
	config := yamux.DefaultConfig()
	config.KeepAliveInterval = 8 * time.Second
	config.ConnectionWriteTimeout = 6 * time.Second
	config.StreamOpenTimeout = 8 * time.Second
	config.StreamCloseTimeout = 5 * time.Second
	config.LogOutput = io.Discard
	return config
}

func runRelay(command string, args []string) error {
	switch command {
	case "reverse-client":
		if len(args) != 1 || !validDestination(args[0]) || !strings.Contains(args[0], "@") {
			return errors.New("expected the authenticated VPS destination")
		}
		return startReverseClient(args[0])
	case "reverse-listen":
		if len(args) != 0 || os.Getenv("SSH_ORIGINAL_COMMAND") != relayCommand {
			return errors.New("expected the dedicated tablet SSH key and relay command")
		}
		dir, err := relayDirectory()
		if err != nil {
			return err
		}
		session, err := yamux.Client(pipeStream{os.Stdin, os.Stdout}, relayConfig())
		if err != nil {
			return err
		}
		defer session.Close()
		return serveVPS(session, dir)
	case "reverse-dial":
		if len(args) != 0 {
			return errors.New("unexpected reverse-dial arguments")
		}
		dir, err := relayDirectory()
		if err != nil {
			return err
		}
		conn, err := dialRelay(dir)
		if err != nil {
			return err
		}
		defer conn.Close()
		go func() {
			_, _ = io.Copy(conn, os.Stdin)
			_ = conn.CloseWrite()
		}()
		_, err = io.Copy(os.Stdout, conn)
		return err
	}
	return errors.New("unknown private relay command")
}

func startReverseClient(target string) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	cmd := boundedCommand(ctx, "/usr/bin/dbclient", "-T", "-K", "15",
		"-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
		"-i", "/home/root/.config/weft-tablet/vps_relay_ed25519", target, relayCommand)
	cmd.Stderr = os.Stderr
	input, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	defer input.Close()
	output, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	defer output.Close()
	if err := cmd.Start(); err != nil {
		return err
	}
	defer cmd.Wait()
	defer stop()
	session, err := yamux.Server(pipeStream{output, input}, relayConfig())
	if err != nil {
		return err
	}
	defer session.Close()
	return serveTablet(session, "127.0.0.1:22022")
}

func serveTablet(session *yamux.Session, target string) error {
	for {
		stream, err := session.AcceptStream()
		if err != nil {
			return err
		}
		go func() {
			defer stream.Close()
			conn, err := net.DialTimeout("tcp", target, 3*time.Second)
			if err == nil {
				defer conn.Close()
				copyBothWays(stream, conn, session.CloseChan())
			}
		}()
	}
}

func serveVPS(session *yamux.Session, dir string) error {
	if _, err := session.Ping(); err != nil {
		return fmt.Errorf("verify tablet relay: %w", err)
	}
	attempt, err := os.MkdirTemp(dir, "s-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(attempt)
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: filepath.Join(attempt, relaySocket), Net: "unix"})
	if err != nil {
		return err
	}
	defer listener.Close()

	relative := filepath.Join(filepath.Base(attempt), relaySocket)
	if err := updateRelayPath(dir, relative, true); err != nil {
		return err
	}
	defer updateRelayPath(dir, relative, false)
	go func() {
		<-session.CloseChan()
		_ = listener.Close()
	}()
	for {
		conn, err := listener.AcceptUnix()
		if err != nil {
			return err
		}
		go func() {
			defer conn.Close()
			stream, err := session.OpenStream()
			if err == nil {
				defer stream.Close()
				copyBothWays(conn, stream, session.CloseChan())
			}
		}()
	}
}

func copyBothWays(a, b net.Conn, sessionClosed <-chan struct{}) {
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-sessionClosed:
			_ = a.Close()
			_ = b.Close()
		case <-done:
		}
	}()
	finished := make(chan struct{})
	copySide := func(destination, source net.Conn) {
		_, _ = io.Copy(destination, source)
		if half, ok := destination.(interface{ CloseWrite() error }); ok {
			_ = half.CloseWrite()
		} else {
			// yamux.Stream.Close sends FIN and still permits reading.
			_ = destination.Close()
		}
	}
	go func() {
		copySide(a, b)
		close(finished)
	}()
	copySide(b, a)
	<-finished
}

func relayDirectory() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	dir := filepath.Join(home, ".config", "weft-tablet-relay")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return "", err
	}
	if !info.IsDir() || info.Mode().Perm()&0077 != 0 {
		return "", errors.New("private relay directory must be accessible only to its owner")
	}
	return dir, nil
}

func updateRelayPath(dir, relative string, publish bool) error {
	lock, err := os.OpenFile(filepath.Join(dir, "lock"), os.O_CREATE|os.O_WRONLY|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}

	current := filepath.Join(dir, "current")
	if !publish {
		target, err := os.Readlink(current)
		if err == nil && target == relative {
			return os.Remove(current)
		}
		return nil
	}
	temporary := filepath.Join(dir, filepath.Dir(relative), "current")
	if err := os.Symlink(relative, temporary); err != nil {
		return err
	}
	return os.Rename(temporary, current)
}

func dialRelay(dir string) (*net.UnixConn, error) {
	target, err := os.Readlink(filepath.Join(dir, "current"))
	if err != nil {
		return nil, errors.New("tablet has no active VPS connection")
	}
	relative, socket := filepath.Split(target)
	attempt := strings.TrimSuffix(relative, string(os.PathSeparator))
	if filepath.Base(attempt) != attempt || !strings.HasPrefix(attempt, "s-") || socket != relaySocket {
		return nil, errors.New("invalid private relay path")
	}
	dialer := net.Dialer{Timeout: 3 * time.Second}
	conn, err := dialer.Dial("unix", filepath.Join(dir, target))
	if err != nil {
		return nil, fmt.Errorf("open private tablet relay: %w", err)
	}
	return conn.(*net.UnixConn), nil
}
