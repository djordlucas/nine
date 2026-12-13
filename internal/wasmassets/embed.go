//go:build wasmassets

// Package wasmassets embeds the wasm-runner binary and the agent Wasm module
// into the nine binary (adr/wasm-agents.md): built with -tags wasmassets after
// `make build-wasm build-runner` has populated assets/. The default build
// (no tag) embeds nothing and the daemon resolves the artifacts from disk.
package wasmassets

import "embed"

//go:embed assets/nine-wasm-runner assets/agent-wasip1.wasm assets/agent-wasip2.wasm
var fs embed.FS

// RunnerBinary returns the embedded nine-wasm-runner binary, or nil when the
// daemon was built without the wasmassets tag.
func RunnerBinary() []byte {
	b, err := fs.ReadFile("assets/nine-wasm-runner")
	if err != nil {
		return nil
	}
	return b
}

// AgentModule returns the embedded agent module and its format ("wasip1" or
// "wasip2"), or nil when built without the tag.
func AgentModule() (bytes []byte, format string) {
	if b, err := fs.ReadFile("assets/agent-wasip2.wasm"); err == nil {
		return b, "wasip2"
	}
	if b, err := fs.ReadFile("assets/agent-wasip1.wasm"); err == nil {
		return b, "wasip1"
	}
	return nil, ""
}
