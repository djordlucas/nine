// Port of cmd/agentwasm/run_wasip2.go (//go:build wasip2 || tinygo). That file
// exists only to export `run` as the wasip2 component's entrypoint, which calls
// main(). Node has no WASM //export mechanism — the wasip1/wasip2 module is
// produced by the Go/TinyGo toolchain, not by tsc — so there is nothing to run
// here; this file keeps the one-TS-file-per-Go-file mapping.
export {};
