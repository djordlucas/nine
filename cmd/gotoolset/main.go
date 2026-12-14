// Command gotoolset is the optional Go toolset MCP plugin of
// adr/wasm-agents.md §4 (P4): it serves one tool, compile_go (Go source in,
// base64 Wasm out), over MCP stdio. It runs as its own process/container via
// [[mcp.server]] so the Go toolchain never enters the Nine image. Configure:
//
//	[[mcp.server]]
//	name = "go-toolset"
//	command = "gotoolset"
//
// The compiler is `go` (wasip1) by default; set GOTOOLSET_FORMAT=wasip2 and
// GOTOOLSET_TINYGO=<path> to build wasip2 components with TinyGo instead.
package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"

	"nine/internal/mcp"
)

func main() {
	tool := mcp.ServerTool{
		Name:        "compile_go",
		Description: "Compile a complete Go program (package main, func main) to a Wasm module. Returns JSON {\"wasm_b64\": ..., \"format\": \"wasip1\"|\"wasip2\"}. Runs in this plugin's own process — the toolchain never enters the Nine image (adr/wasm-agents.md §4).",
		InputSchema: json.RawMessage(`{"type":"object","required":["source"],"properties":{"source":{"type":"string","description":"Complete Go program source"},"format":{"type":"string","enum":["wasip1","wasip2"],"description":"Module kind; default wasip1"}}}`),
	}
	handlers := map[string]mcp.Handler{
		"compile_go": compileGo,
	}
	srv := mcp.NewServer("go-toolset", "0.1.0", []mcp.ServerTool{tool}, handlers)
	if err := mcp.ServeStdio(context.Background(), os.Stdin, os.Stdout, srv); err != nil {
		fmt.Fprintln(os.Stderr, "gotoolset:", err)
		os.Exit(1)
	}
}

func compileGo(ctx context.Context, args json.RawMessage) (string, error) {
	var in struct {
		Source string `json:"source"`
		Format string `json:"format"`
	}
	if err := json.Unmarshal(args, &in); err != nil {
		return "", fmt.Errorf("bad args: %w", err)
	}
	if in.Source == "" {
		return "", fmt.Errorf("source is required")
	}
	format := in.Format
	if format == "" {
		format = os.Getenv("GOTOOLSET_FORMAT")
	}
	if format == "" {
		format = "wasip1"
	}

	dir, err := os.MkdirTemp("", "gotoolset-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(dir)
	if err := os.WriteFile(filepath.Join(dir, "main.go"), []byte(in.Source), 0o600); err != nil {
		return "", err
	}
	if err := os.WriteFile(filepath.Join(dir, "go.mod"), []byte("module gorun\n\ngo 1.26.1\n"), 0o600); err != nil {
		return "", err
	}

	var cmd *exec.Cmd
	out := filepath.Join(dir, "out.wasm")
	switch format {
	case "wasip2":
		tinygo := os.Getenv("GOTOOLSET_TINYGO")
		if tinygo == "" {
			tinygo = "tinygo"
		}
		cmd = exec.CommandContext(ctx, tinygo, "build", "-target=wasip2", "-o", out, ".") //nolint:gosec // operator-configured toolchain
	default:
		cmd = exec.CommandContext(ctx, "go", "build", "-o", out, ".") //nolint:gosec
		cmd.Env = append(os.Environ(), "GOOS=wasip1", "GOARCH=wasm", "CGO_ENABLED=0", "GOTOOLCHAIN=local")
	}
	cmd.Dir = dir
	cmd.Env = append(cmd.Env, "GOTOOLCHAIN=local")
	if combined, err := cmd.CombinedOutput(); err != nil {
		return "", fmt.Errorf("compile failed: %v\n%s", err, combined)
	}
	wasm, err := os.ReadFile(out)
	if err != nil {
		return "", err
	}
	resp, _ := json.Marshal(map[string]string{
		"wasm_b64": base64.StdEncoding.EncodeToString(wasm),
		"format":   format,
	})
	return string(resp), nil
}
