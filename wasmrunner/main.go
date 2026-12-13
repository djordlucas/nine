// Command nine-wasm-runner is the wasm-runner child process of
// adr/wasm-agents.md: the single cgo artifact, embedding wasmtime (C API), hosting every Wasm module instance (wasip1 core modules and
// wasip2 components alike). The daemon spawns it like a `nine agent-worker`
// child; the first line on its stdin is a handshake carrying the agent
// module bytes, after which the runner bridges the daemon's Unix socket to
// the module's stdio, one NDJSON protocol message per line.
//
// The daemon (nine) never links a Wasm runtime: it ships this binary as a
// data asset and execs it. Build (needs libwasmtime, e.g. brew install
// wasmtime):
//
//	CGO_ENABLED=1 CGO_CFLAGS="-I$(brew --prefix)/include" \
//	  CGO_LDFLAGS="-L$(brew --prefix)/lib -lwasmtime" \
//	  go -C wasmrunner build -o dist/nine-wasm-runner .
package main

import (
	"bufio"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"

	"nine/wasmrunner/internal/wasmhost"
)

// handshake is the first line the daemon writes to the runner's stdin.
type handshake struct {
	ModuleB64   string `json:"module_b64"`
	Format      string `json:"format"` // "wasip1" (core module) | "wasip2" (component)
	MaxMemoryMB int64  `json:"max_memory_mb,omitempty"` // 0 = wasmtime default; [agents] max_memory_mb maps to the instance's linear-memory cap
}

func main() {
	socket := flag.String("socket", "", "daemon worker Unix socket to dial and bridge to (agent mode)")
	listen := flag.String("listen", "", "plugin Unix socket to listen on and bridge to (wasm plugin mode, P3)")
	oneshot := flag.Bool("oneshot", false, "run the module once with inherited stdio and exit with its code (go_run, P4)")
	flag.Parse()
	if *socket == "" && *listen == "" && !*oneshot {
		fmt.Fprintln(os.Stderr, "nine-wasm-runner: --socket, --listen or --oneshot is required — this binary is spawned by the daemon, not run directly")
		os.Exit(2)
	}
	var err error
	switch {
	case *oneshot:
		err = runOneshot()
	case *listen != "":
		err = runListen(*listen)
	default:
		err = run(*socket)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "nine-wasm-runner:", err)
		os.Exit(1)
	}
}

// runListen is the wasm-plugin mode (adr/wasm-agents.md P3): the module cannot
// bind a socket itself (WASI has none), so the runner listens on the plugin
// socket the daemon allocated and bridges the accepted connection to the
// module's stdio.
func runListen(listenPath string) error {
	ln, err := net.Listen("unix", listenPath)
	if err != nil {
		return fmt.Errorf("listen %s: %w", listenPath, err)
	}
	defer ln.Close()
	conn, err := ln.Accept()
	if err != nil {
		return fmt.Errorf("accept: %w", err)
	}
	defer conn.Close()
	return bridge(conn)
}

func run(socketPath string) error {
	conn, err := net.Dial("unix", socketPath)
	if err != nil {
		return fmt.Errorf("dial daemon socket: %w", err)
	}
	defer conn.Close()
	return bridge(conn)
}

// bridge reads the module handshake from stdin, runs the module, and pumps the
// connection against the module's stdio FIFOs, one protocol message per line.
func bridge(conn net.Conn) error {
	// 1. Handshake: the daemon passes the module over stdin.
	var hs handshake
	if err := json.NewDecoder(bufio.NewReader(os.Stdin)).Decode(&hs); err != nil {
		return fmt.Errorf("read module handshake: %w", err)
	}
	moduleBytes, err := base64.StdEncoding.DecodeString(hs.ModuleB64)
	if err != nil {
		return fmt.Errorf("decode module: %w", err)
	}

	// 3. Module stdio via FIFOs (wasmtime wires WASI stdio through file
	// paths); pump socket <-> FIFO after instantiation.
	dir, err := os.MkdirTemp("", "nine-wasmrunner-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	inFifo := filepath.Join(dir, "stdin")
	outFifo := filepath.Join(dir, "stdout")
	for _, f := range []string{inFifo, outFifo} {
		if err := exec.Command("mkfifo", f).Run(); err != nil {
			return fmt.Errorf("mkfifo %s: %w", f, err)
		}
	}

	// 4. Bridge: daemon socket -> module stdin FIFO; module stdout FIFO ->
	// daemon socket. One protocol message per line, in both directions. FIFO
	// ends must be opened before the module runs: opening a FIFO blocks until
	// the other end exists, so both openers run in goroutines first.
	inW := make(chan *os.File, 1)
	go func() {
		w, err := os.OpenFile(inFifo, os.O_WRONLY, 0)
		if err == nil {
			inW <- w
		}
	}()
	outR := make(chan *os.File, 1)
	go func() {
		r, err := os.OpenFile(outFifo, os.O_RDONLY, 0)
		if err == nil {
			outR <- r
		}
	}()

	runDone := make(chan error, 1)
	go func() { runDone <- instantiateAndRun(hs.Format, moduleBytes, inFifo, outFifo, hs.MaxMemoryMB*1024*1024) }()

	go func() {
		w := <-inW
		if w == nil {
			return
		}
		defer w.Close()
		io.Copy(w, conn)
	}()
	r := <-outR
	if r == nil {
		return fmt.Errorf("open module stdout fifo")
	}
	defer r.Close()
	runErr := <-runDone
	// Drain the module's stdout to the daemon after the module exits; the
	// FIFO gives EOF once the module's writer is gone.
	io.Copy(conn, r)
	return runErr
}

// instantiateAndRun runs the module under wasmtime with WASI stdio on FIFOs.
func instantiateAndRun(format string, moduleBytes []byte, stdinPath, stdoutPath string, memLimitBytes int64) error {
	return wasmhost.RunWithLimit(format, moduleBytes, stdinPath, stdoutPath, memLimitBytes)
}

// runOneshot is the go_run mode (adr/wasm-agents.md §4): the daemon spawns the
// runner per call, hands the module over stdin, and captures the runner's
// stdout — which is the module's stdout (WASI stdio inherited).
func runOneshot() error {
	var hs handshake
	if err := json.NewDecoder(bufio.NewReader(os.Stdin)).Decode(&hs); err != nil {
		return fmt.Errorf("read module handshake: %w", err)
	}
	moduleBytes, err := base64.StdEncoding.DecodeString(hs.ModuleB64)
	if err != nil {
		return fmt.Errorf("decode module: %w", err)
	}
	code, err := wasmhost.RunInheritWithLimit(hs.Format, moduleBytes, hs.MaxMemoryMB*1024*1024)
	if err != nil {
		return err
	}
	if code != 0 {
		os.Exit(code)
	}
	return nil
}
