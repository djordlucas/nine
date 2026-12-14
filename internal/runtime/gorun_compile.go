package runtime

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"

	"nine/internal/agent"
	"nine/internal/plugin"
)

// goToolsetServer is the [[mcp.server]] name of the optional Go toolset plugin
// that serves compile_go (adr/wasm-agents.md §4): source in, base64 Wasm out.
const goToolsetServer = "go-toolset"

// goCompileViaToolset builds the go_run compile seam on top of the Go toolset
// MCP plugin, so `go build` runs in the plugin's own process/container and
// never enters the Nine image.
func goCompileViaToolset(mgr *plugin.Manager) agent.GoCompileFn {
	return func(ctx context.Context, source string) ([]byte, string, error) {
		if mgr == nil {
			return nil, "", fmt.Errorf("no plugin manager: go-toolset unavailable")
		}
		p, ok := mgr.PluginByName(goToolsetServer)
		if !ok {
			return nil, "", fmt.Errorf("MCP server %q is not configured or not running (add [[mcp.server]] name = %q)", goToolsetServer, goToolsetServer)
		}
		args, _ := json.Marshal(map[string]string{"source": source})
		cr, err := mgr.Call(ctx, p, "compile_go", args)
		if err != nil {
			return nil, "", err
		}
		var out struct {
			WasmB64 string `json:"wasm_b64"`
			Format  string `json:"format"`
		}
		if err := json.Unmarshal([]byte(cr.Output), &out); err != nil {
			return nil, "", fmt.Errorf("compile_go returned unparseable output: %w", err)
		}
		wasm, err := base64.StdEncoding.DecodeString(out.WasmB64)
		if err != nil {
			return nil, "", fmt.Errorf("compile_go returned bad wasm_b64: %w", err)
		}
		if out.Format == "" {
			out.Format = "wasip1"
		}
		return wasm, out.Format, nil
	}
}
