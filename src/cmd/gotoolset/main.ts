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
import { spawn } from "node:child_process";
import { Buffer } from "node:buffer";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { newServer, serveStdio, type Handler, type ServerTool } from "../../mcp/server.js";

async function main(): Promise<void> {
  const tool: ServerTool = {
    name: "compile_go",
    description: "Compile a complete Go program (package main, func main) to a Wasm module. Returns JSON {\"wasm_b64\": ..., \"format\": \"wasip1\"|\"wasip2\"}. Runs in this plugin's own process — the toolchain never enters the Nine image (adr/wasm-agents.md §4).",
    inputSchema: { "type": "object", "required": ["source"], "properties": { "source": { "type": "string", "description": "Complete Go program source" }, "format": { "type": "string", "enum": ["wasip1", "wasip2"], "description": "Module kind; default wasip1" } } },
  };
  const handlers = new Map<string, Handler>([["compile_go", compileGo]]);
  const srv = newServer("go-toolset", "0.1.0", [tool], handlers);
  try {
    await serveStdio(undefined, process.stdin, process.stdout, srv); // context.Background()
  } catch (err) {
    process.stderr.write("gotoolset: " + (err instanceof Error ? err.message : String(err)) + "\n");
    process.exit(1);
  }
}

void main();

const compileGo: Handler = async (signal, args) => {
  // NB: `in` is a reserved word in TS/JS, so the Go variable `in` is `parsed`.
  let parsed: { source: string; format: string };
  try {
    parsed = parseArgs(args);
  } catch (err) {
    throw new Error(`bad args: ${(err as Error).message}`);
  }
  if (parsed.source === "") {
    throw new Error("source is required");
  }
  let format = parsed.format;
  if (format === "") {
    format = process.env.GOTOOLSET_FORMAT ?? "";
  }
  if (format === "") {
    format = "wasip1";
  }

  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "gotoolset-"));
  try {
    await fs.promises.writeFile(path.join(dir, "main.go"), Buffer.from(parsed.source, "utf8"), { mode: 0o600 });
    await fs.promises.writeFile(path.join(dir, "go.mod"), Buffer.from("module gorun\n\ngo 1.26.1\n", "utf8"), { mode: 0o600 });

    const out = path.join(dir, "out.wasm");
    let cmd: string;
    let argv: string[];
    // Go sets cmd.Env twice: in the wasip1 branch it is os.Environ() plus the
    // four vars, then GOTOOLCHAIN=local is appended; in the wasip2 branch
    // cmd.Env is nil at that point, so the child's whole environment is just
    // GOTOOLCHAIN=local (exec.Cmd uses exactly Env when it is non-nil).
    let env: Record<string, string>;
    if (format === "wasip2") {
      const tinygo = process.env.GOTOOLSET_TINYGO ?? "tinygo";
      cmd = tinygo;
      argv = ["build", "-target=wasip2", "-o", out, "."]; //nolint:gosec // operator-configured toolchain
      env = { GOTOOLCHAIN: "local" };
    } else {
      cmd = "go";
      argv = ["build", "-o", out, "."]; //nolint:gosec
      const environ: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) environ[k] = v;
      }
      env = { ...environ, GOOS: "wasip1", GOARCH: "wasm", CGO_ENABLED: "0", GOTOOLCHAIN: "local" };
    }
    const { code, signal: sig, output } = await runCommand(signal, cmd, argv, { cwd: dir, env });
    if (code !== 0) {
      const errText = sig ? `signal: ${sig}` : `exit status ${code}`;
      throw new Error(`compile failed: ${errText}\n${output}`);
    }
    const wasm = await fs.promises.readFile(out);
    // Go json.Marshal of a map sorts keys: format before wasm_b64.
    return JSON.stringify({
      format: format,
      wasm_b64: wasm.toString("base64"),
    });
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }); // defer os.RemoveAll(dir)
  }
};

// parseArgs emulates json.Unmarshal(args, &in) into
// struct { Source string `json:"source"`; Format string `json:"format"` }:
// a non-object args is an error, and source/format members of the wrong type
// are errors.
function parseArgs(args: unknown): { source: string; format: string } {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    const t = args === null ? "null" : Array.isArray(args) ? "array" : typeof args;
    throw new Error(`json: cannot unmarshal ${t} into Go value of type struct { Source string "json:"source"; Format string "json:"format" }`);
  }
  const rec = args as Record<string, unknown>;
  const out = { source: "", format: "" };
  if (rec.source !== undefined && rec.source !== null) {
    if (typeof rec.source !== "string") throw new Error("json: cannot unmarshal " + typeof rec.source + " into Go struct field .source of type string");
    out.source = rec.source;
  }
  if (rec.format !== undefined && rec.format !== null) {
    if (typeof rec.format !== "string") throw new Error("json: cannot unmarshal " + typeof rec.format + " into Go struct field .format of type string");
    out.format = rec.format;
  }
  return out;
}

// runCommand is exec.CommandContext(...).CombinedOutput(): stdout and stderr
// interleaved into one buffer in arrival order, and the child killed (SIGKILL)
// when the signal aborts.
function runCommand(
  signal: AbortSignal | undefined,
  cmd: string,
  argv: string[],
  opts: { cwd: string; env: Record<string, string> },
): Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => chunks.push(d));
    child.stderr.on("data", (d: Buffer) => chunks.push(d));
    const onAbort = () => child.kill("SIGKILL"); // exec.CommandContext kills with SIGKILL
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    child.on("error", (err) => {
      if (signal) signal.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.on("close", (code, sig) => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve({ code, signal: sig, output: Buffer.concat(chunks).toString("utf8") });
    });
  });
}
