//go:build wasip1 || wasip2 || tinygo

// Command agentwasm is the P1 spike entrypoint for adr/wasm-agents.md: the
// agent loop compiled to a WASI module (GOOS=wasip1 GOARCH=wasm). It proves
// the internal/agent + internal/context tree builds and runs under a Wasm
// runtime; the real stdio protocol loop lands with P2 (spawn = "wasm").
package main

import (
	"fmt"
	"os"

	"nine/internal/agent"
	ninectx "nine/internal/context"
)

func main() {
	d := agent.New()
	b := ninectx.New(ninectx.Config{Budget: 8192})
	fmt.Fprintf(os.Stdout, "agentwasm: ok (dispatcher=%T, context budget=%d, intercepted tool defs=%d)\n", d, b.Budget(), len(agent.InterceptedDefs))
}
