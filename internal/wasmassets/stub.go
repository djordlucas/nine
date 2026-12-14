//go:build !wasmassets

package wasmassets

// RunnerBinary returns nil when nine was built without the wasmassets tag:
// the daemon then resolves the runner from disk (NINE_WASM_RUNNER_BIN or next
// to the nine binary).
func RunnerBinary() []byte { return nil }

// AgentModule returns nil when nine was built without the wasmassets tag.
func AgentModule() ([]byte, string) { return nil, "" }
