import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { agentModuleWithoutAssets, runnerBinaryWithoutAssets } from "./stub.js";

// Package wasmassets embeds the wasm-runner binary and the agent Wasm module
// into the nine binary (adr/wasm-agents.md): in Go, `make build-wasm
// build-runner` populated assets/ and the `wasmassets` build tag embedded it
// via //go:embed; the default build (no tag) embedded nothing and the daemon
// resolved the artifacts from disk. This TypeScript port ships the same files
// in assets/ next to this module and reads them at runtime; when they are
// absent, the default-build (stub) behavior applies.

// assetsDir is the port of embed.go's go:embed directive, which embedded
// assets/nine-wasm-runner, assets/agent-wasip1.wasm and
// assets/agent-wasip2.wasm into the binary.
const assetsDir = fileURLToPath(new URL("./assets/", import.meta.url));

// runnerBinary returns the embedded nine-wasm-runner binary, or null when the
// assets are not embedded (nine built without the wasmassets tag).
export async function runnerBinary(): Promise<Uint8Array | null> {
  try {
    // readFile returns a Buffer, which is a Uint8Array — the in-memory
    // equivalent of Go's []byte.
    return await readFile(join(assetsDir, "nine-wasm-runner"));
  } catch {
    return runnerBinaryWithoutAssets();
  }
}

// agentModule returns the embedded agent module and its format ("wasip1" or
// "wasip2"), or (null, "") when the assets are not embedded. wasip2 is
// preferred over wasip1, matching the Go embed variant.
export async function agentModule(): Promise<[bytes: Uint8Array | null, format: string]> {
  try {
    return [await readFile(join(assetsDir, "agent-wasip2.wasm")), "wasip2"];
  } catch {
    // no wasip2 module embedded; try wasip1
  }
  try {
    return [await readFile(join(assetsDir, "agent-wasip1.wasm")), "wasip1"];
  } catch {
    // no agent module embedded at all
  }
  return agentModuleWithoutAssets();
}
