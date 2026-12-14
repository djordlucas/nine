// The wasm-runner: the one cgo artifact of adr/wasm-agents.md. Kept in its own
// module (like tools/) so the daemon's dependency graph and vendor/ tree stay
// pure Go — this module links libwasmtime via cgo and must never be imported
// by the nine binary itself. Build (needs libwasmtime, e.g. brew install
// wasmtime):
//
//	CGO_ENABLED=1 CGO_CFLAGS="-I$(brew --prefix)/include" \
//	  CGO_LDFLAGS="-L$(brew --prefix)/lib -lwasmtime" \
//	  go -C wasmrunner build -o dist/nine-wasm-runner .
module nine/wasmrunner

go 1.27.4
