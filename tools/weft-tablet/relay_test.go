package main

import (
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/hashicorp/yamux"
)

func TestReplacementRelayDoesNotWaitForStaleSession(t *testing.T) {
	dir, err := os.MkdirTemp("/tmp", "wtr-relay-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)

	start := func(prefix string) func() {
		t.Helper()
		backend, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		go func() {
			for {
				conn, err := backend.Accept()
				if err != nil {
					return
				}
				go func() {
					defer conn.Close()
					_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
					input, err := io.ReadAll(conn)
					if err == nil {
						_, _ = io.WriteString(conn, prefix+string(input))
					}
				}()
			}
		}()
		left, right := net.Pipe()
		tablet, err := yamux.Server(right, relayConfig())
		if err != nil {
			t.Fatal(err)
		}
		vps, err := yamux.Client(left, relayConfig())
		if err != nil {
			t.Fatal(err)
		}
		go serveTablet(tablet, backend.Addr().String())
		stopped := make(chan struct{})
		go func() {
			defer close(stopped)
			_ = serveVPS(vps, dir)
		}()
		return func() {
			_ = vps.Close()
			_ = tablet.Close()
			_ = backend.Close()
			select {
			case <-stopped:
			case <-time.After(3 * time.Second):
				t.Error("VPS relay did not close")
			}
		}
	}
	exchange := func(expected string) {
		t.Helper()
		deadline := time.Now().Add(4 * time.Second)
		for time.Now().Before(deadline) {
			conn, err := dialRelay(dir)
			if err == nil {
				_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
				_, _ = io.WriteString(conn, "request")
				_ = conn.CloseWrite()
				out, err := io.ReadAll(conn)
				_ = conn.Close()
				if err == nil && string(out) == expected {
					return
				}
			}
			time.Sleep(15 * time.Millisecond)
		}
		t.Fatalf("relay never returned %q", expected)
	}

	old := start("old:")
	exchange("old:request")
	fresh := start("new:")
	defer fresh()
	exchange("new:request")
	old()
	// Closing the old connection must leave the newer route published.
	exchange("new:request")
	if _, err := os.Readlink(filepath.Join(dir, "current")); err != nil {
		t.Fatal(err)
	}
}

func TestEndingSessionClosesIdleBridge(t *testing.T) {
	pair := func() (*net.TCPConn, *net.TCPConn) {
		t.Helper()
		listener, err := net.ListenTCP("tcp", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		defer listener.Close()
		client, err := net.DialTCP("tcp", nil, listener.Addr().(*net.TCPAddr))
		if err != nil {
			t.Fatal(err)
		}
		server, err := listener.AcceptTCP()
		if err != nil {
			client.Close()
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = client.Close(); _ = server.Close() })
		return client, server
	}

	_, left := pair()
	_, right := pair()
	sessionClosed, bridgeClosed := make(chan struct{}), make(chan struct{})
	go func() {
		copyBothWays(left, right, sessionClosed)
		close(bridgeClosed)
	}()
	close(sessionClosed)
	select {
	case <-bridgeClosed:
	case <-time.After(time.Second):
		t.Fatal("bridge did not close when the session ended, even though both clients remained idle")
	}
}
