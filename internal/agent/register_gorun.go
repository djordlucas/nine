package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"nine/internal/llm"
)

// GoCompileFn compiles Go source to a Wasm module. In production it is served
// by the optional Go toolset MCP plugin (`[[mcp.server]]` name "go-toolset",
// tool compile_go), so the toolchain never enters the Nine image
// (adr/wasm-agents.md §4, P4). format is "wasip1" or "wasip2".
type GoCompileFn func(ctx context.Context, source string) (wasm []byte, format string, err error)

// GoRunFn executes a Wasm module in the wasm-runner (never the daemon process)
// with no filesystem or network capabilities, returning its stdout.
type GoRunFn func(ctx context.Context, wasm []byte, format string) (stdout string, err error)

// GoRunToolName is the gated sandboxed code-execution tool (adr/wasm-agents.md §4).
const GoRunToolName = "go_run"

var goRunToolDef = llm.ToolDef{
	Name:        "go_run",
	DisplayName: "Go Run",
	Description: "Write Go code, compile it to Wasm via the go-toolset, and run it sandboxed in the wasm-runner (no filesystem or network). Returns the program's stdout. Granted only to roles that list go_run.",
	InputSchema: json.RawMessage(`{"type":"object","required":["source"],"properties":{"source":{"type":"string","description":"Complete Go program (package main, func main) to compile and run"},"timeout_seconds":{"type":"integer","description":"Wall-clock cap for compile+run (default 60)"}}}`),
}

// RegisterGoRun registers the gated go_run tool (adr/wasm-agents.md §4). A nil
// compile or run seam means the deployment has no toolset/runner, and the tool
// refuses at call time rather than being advertised broken. Registration is the
// gate: the runtime only calls this for roles that grant "go_run".
func RegisterGoRun(d *Dispatcher, compile GoCompileFn, run GoRunFn) {
	d.handlers["go_run"] = func(ctx context.Context, args json.RawMessage) (string, error) {
		if compile == nil || run == nil {
			return "", fmt.Errorf("go_run is not available: no Go toolset or wasm-runner configured")
		}
		var in struct {
			Source         string `json:"source"`
			TimeoutSeconds int    `json:"timeout_seconds"`
		}
		if err := json.Unmarshal(args, &in); err != nil {
			return "", fmt.Errorf("bad go_run args: %w", err)
		}
		if in.Source == "" {
			return "", fmt.Errorf("go_run: source is required")
		}
		if in.TimeoutSeconds <= 0 {
			in.TimeoutSeconds = 60
		}
		cctx, cancel := context.WithTimeout(ctx, time.Duration(in.TimeoutSeconds)*time.Second)
		defer cancel()

		wasm, format, err := compile(cctx, in.Source)
		if err != nil {
			return "", fmt.Errorf("compile_go: %w", err)
		}
		out, err := run(cctx, wasm, format)
		if err != nil {
			return "", fmt.Errorf("wasm run: %w", err)
		}
		const maxOut = 8000
		if len(out) > maxOut {
			out = out[:maxOut] + fmt.Sprintf("\n… [truncated %d bytes]", len(out)-maxOut)
		}
		return out, nil
	}
}

// GoRunToolDef returns the go_run tool definition for role-gated advertisement.
func GoRunToolDef() llm.ToolDef { return goRunToolDef }
