// Port of internal/runtime/wasm_tools.go.

import { Buffer } from "node:buffer";
import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";

import { log } from "./log.js";
import type { GoCompileFn } from "../agent/register_gorun.js";
import type { WasmRunDeps, WasmToolCall, WasmToolRun } from "../agent/register_wasmrun.js";
import type { Store } from "../memory/db.js";
import { LineReader } from "../protocol/client.js";
import { type CapabilityService } from "./capability_service.js";
import { resolveRunnerBin } from "./wasm_oneshot.js";

// Agent-generated Wasm tools (adr/wasm-agent-tools.md): the wasm_run front's
// runtime half — push/pull in the store, run in a per-call wasm-runner child,
// tool→tool calls bridged back to the dispatcher with the caller's grants,
// every run journaled as tool_run with provenance.

// wasmRunDeps builds the wasm_run seams (adr/wasm-agent-tools.md P0): compile
// via the go-toolset MCP plugin, push/pull in tools:/toolsrc:, run in the
// runner. journal appends the tool_run provenance event.
export function wasmRunDeps(
  store: Store | null,
  caps: CapabilityService | null,
  compile: GoCompileFn | null,
  maxMemoryMB: number,
  journal: ((agentID: string, typ: string, payload: unknown) => void) | null,
): WasmRunDeps {
  const st = store as Store; // Go dereferences the store; callers guard nil
  return {
    compile,
    push: async (_signal, author, source, module, format) => st.toolPush(author, source, module, format),
    pull: async (_signal, hash) => {
      const module = st.toolPull(hash);
      const [meta] = st.toolMetaGet(hash);
      return [module, meta.format] as [Uint8Array, string];
    },
    run: async (signal, run) => {
      if (run.check == null && caps != null) {
        run.check = grantChecker(caps);
      }
      run.onJournal = (payload) => {
        if (journal != null) {
          journal(run.caller, "tool_event", payload);
        }
      };
      const [out, err] = await runWasmTool(signal, st, run, maxMemoryMB);
      if (journal != null) {
        journal(run.caller, "tool_run", {
          provenance: "tool:" + run.hash + "#run",
          hash: run.hash,
          caller: run.caller,
          grants: run.allowed,
          ok: err == null,
          error: String(err),
        });
      }
      if (err == null) {
        st.toolRecordRun(run.hash);
      }
      if (err != null) throw err;
      return out;
    },
  };
}

// toolCallReq is one NDJSON line a tool module sends on the bridged socket:
// a tool→tool call. Anything else the module prints is its output.
//
// Wire type: property names are the json tag names.
interface toolCallReq {
  id: number;
  call: WasmToolCall;
}

interface toolCallReply {
  id: number;
  ok?: boolean;
  result?: string;
  error?: string;
}

// runWasmTool runs a stored tool module once in a per-call wasm-runner child
// (--socket --tool mode) and bridges the module's NDJSON tool calls back to
// the daemon, each authorized against the caller's grants before dispatch.
// The runner has no preopened dirs and no network, so fs/network gates are
// structural (adr/wasm-agent-tools.md §2); the timeout kills only this
// runner child, never the daemon.
//
// Returns [output, err] — Go returns both together, and a cancelled run still
// reports the output it produced.
export async function runWasmTool(
  signal: AbortSignal | undefined,
  store: Store,
  run: WasmToolRun,
  maxMemoryMB: number,
): Promise<[output: string, err: Error | null]> {
  // Verify the module (and tombstone) before touching the runner.
  const module = store.toolPull(run.hash);
  const [runnerBin, cleanup] = await resolveRunnerBin(); // throws when no runner is found
  try {
    return await runWasmToolInner(signal, store, run, maxMemoryMB, module, runnerBin);
  } finally {
    await cleanup();
  }
}

async function runWasmToolInner(
  signal: AbortSignal | undefined,
  _store: Store,
  run: WasmToolRun,
  maxMemoryMB: number,
  module: Uint8Array,
  runnerBin: string,
): Promise<[output: string, err: Error | null]> {
  const dir = await mkdtemp(path.join(tmpdir(), "nine-wasmtool-"));
  try {
    const sockPath = path.join(dir, "tool.sock");
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(sockPath, () => resolve());
    });
    try {
      // Cap the tool input: it rides the handshake and the env, both of which
      // should stay small.
      const maxToolInput = 1 << 20;
      if (Buffer.byteLength(run.input) > maxToolInput) {
        throw new Error(`tool input too large: ${Buffer.byteLength(run.input)} bytes (cap ${maxToolInput})`);
      }
      const hs = JSON.stringify({
        module_b64: Buffer.from(module).toString("base64"),
        format: "wasip1",
        max_memory_mb: maxMemoryMB,
        tool_input: run.input,
      });
      const cmd = spawn(runnerBin, ["--socket", sockPath, "--tool"], {
        //nolint:gosec // Nine-resolved runner binary
        stdio: ["pipe", "pipe", "pipe"],
        env: envArrayToObject(sanitizedRunnerEnv({ NINE_TOOL_INPUT: run.input })),
      });
      // exec.CommandContext kills the child (SIGKILL) when ctx is done.
      if (signal != null) {
        if (signal.aborted) cmd.kill("SIGKILL");
        else signal.addEventListener("abort", () => cmd.kill("SIGKILL"), { once: true });
      }
      let stderr = "";
      cmd.stderr!.on("data", (c: Buffer) => {
        stderr += c.toString();
      });
      let spawnErr: Error | null = null;
      cmd.once("error", (e) => {
        spawnErr = e;
      });
      // Read through a function so TS does not narrow spawnErr to null (the
      // assignment happens inside the event callback).
      const getSpawnErr = (): Error | null => spawnErr;
      // cmd.Stdin = newLineReader(append(hs, '\n')) — one handshake line.
      cmd.stdin!.write(hs + "\n");

      const connP = new Promise<net.Socket>((resolve, reject) => {
        server.once("connection", (c) => resolve(c));
        server.once("error", reject);
        cmd.once("error", reject); // Go's cmd.Start() failure surfaces here
      });
      const closeP = new Promise<[code: number | null, sig: string | null]>((resolve) => {
        cmd.once("close", (code, sig) => resolve([code, sig]));
      });

      let conn: net.Socket;
      try {
        conn = await connP;
      } catch (err) {
        cmd.kill("SIGKILL");
        const se0 = getSpawnErr();
        if (se0 != null) throw new Error(`spawn wasm-runner: ${se0.message}`, { cause: se0 });
        throw new Error(`accept tool bridge: ${(err as Error).message}`, { cause: err });
      }
      const se1 = getSpawnErr();
      if (se1 != null) {
        cmd.kill("SIGKILL");
        throw new Error(`spawn wasm-runner: ${se1.message}`, { cause: se1 });
      }
      try {
        let out = "";
        const lines = new LineReader(conn);
        for (;;) {
          const line = await lines.readLine();
          if (line == null) break;
          let req: toolCallReq | null = null;
          try {
            const parsed = JSON.parse(line.toString()) as Partial<toolCallReq>;
            if (parsed != null && typeof parsed === "object" && parsed.call != null && (parsed.call as WasmToolCall).name !== "") {
              req = parsed as toolCallReq;
            }
          } catch {
            req = null;
          }
          if (req == null) {
            // Plain output line from the module.
            out += line.toString() + "\n";
            continue;
          }
          const reply: toolCallReply = { id: req.id };
          if (!callGranted(run, req.call.name)) {
            reply.error = `call ${JSON.stringify(req.call.name)} is outside the caller's grants`;
            log.warn("wasm tool call refused", "tool", shortToolHash(run.hash), "call", req.call.name, "caller", run.caller);
            // ADR §10: a refused call is journaled, not just logged.
            if (run.onJournal != null) {
              run.onJournal({ type: "tool_call_refused", tool: run.hash, call: req.call.name, caller: run.caller });
            }
          } else if (run.onCall == null) {
            reply.error = "no dispatcher bound for tool calls";
          } else {
            try {
              const res = await run.onCall(signal, req.call);
              reply.ok = true;
              reply.result = res;
            } catch (derr) {
              reply.error = (derr as Error).message;
            }
          }
          try {
            conn.write(JSON.stringify(reply) + "\n");
          } catch {
            break; // enc.Encode error
          }
        }
        const [code] = await closeP;
        if (signal?.aborted) {
          return [out, new Error("context canceled")]; // Go: ctx.Err()
        }
        const se2 = getSpawnErr();
        if (se2 != null) {
          return [out, new Error(`wasm-runner: ${se2.message}: ${stderr.trim()}`)];
        }
        if (code !== 0) {
          return [out, new Error(`wasm-runner: exit status ${code}: ${stderr.trim()}`)];
        }
        return [out, null];
      } finally {
        conn.destroy();
      }
    } finally {
      server.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true }); // defer os.RemoveAll(dir)
  }
}

// runnerEnvAllowlist is what a wasm-runner child may see of the daemon's
// environment. The runner speaks the daemon over a socket passed by flag, so
// it needs almost nothing — and since modules inherit the runner's env (WASI
// has no other channel), anything here is readable by untrusted model-written
// code. Secrets (NINE_LLM_API_KEY, NINE_API_AUTH_TOKEN, …) must never be in
// this list; an allowlist, not a denylist, so a new secret env var is safe by
// default.
export const runnerEnvAllowlist = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "NINE_TOOL_INPUT"];

// sanitizedRunnerEnv builds the runner child's environment: the allowlisted
// vars from the daemon's env plus any extras (e.g. NINE_TOOL_INPUT for a tool
// run), as "K=V" strings (Go's exec.Cmd.Env). Everything else — credentials
// above all — is dropped.
export function sanitizedRunnerEnv(extras: Record<string, string> | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  // Extras first so they win over the inherited value (NINE_TOOL_INPUT).
  for (const [k, v] of Object.entries(extras ?? {})) {
    out.push(k + "=" + v);
    seen.add(k);
  }
  for (const k of runnerEnvAllowlist) {
    if (!seen.has(k)) {
      const v = process.env[k];
      if (v !== undefined) {
        out.push(k + "=" + v);
      }
    }
  }
  return out;
}

// envArrayToObject converts a Go-style "K=V" env list to the object form
// node's spawn expects; values may contain "=".
function envArrayToObject(env: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const kv of env) {
    const i = kv.indexOf("=");
    out[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return out;
}

// shortToolHash renders a hash for logs without panicking on short input.
export function shortToolHash(h: string): string {
  if (h.length <= 12) return h;
  return h.slice(0, 12);
}

// allowedCall reports whether a tool→tool call is within the caller's grants:
// the call must be on the caller's allowlist.
export function allowedCall(allowed: string[] | null, name: string): boolean {
  for (const a of allowed ?? []) {
    if (a === name || a === "*") return true;
  }
  return false;
}

// toolCallCapability maps a tool name to the capability kind a wasm tool needs
// granted to make that call (adr/wasm-agent-tools.md §5). Empty means no
// capability gate beyond the allowlist.
export function toolCallCapability(name: string): string {
  if (name === "llm_complete") return "llm";
  if (name.startsWith("journal")) return "journal";
  if (name === "ask_human") return "hitl";
  if (name === "shell" || name.startsWith("net_") || name.startsWith("http")) return "network";
  return "";
}

// callGranted applies both gates: the caller's allowlist, then the live grant
// rows (per-call, daemon-side — adr/wasm-agent-tools.md §5 step 4).
export function callGranted(run: WasmToolRun, name: string): boolean {
  if (!allowedCall(run.allowed, name)) return false;
  const kind = toolCallCapability(name);
  if (kind === "") return true;
  if (run.check == null) return true;
  return run.check(kind);
}

// grantChecker reports whether a capability kind is granted right now, from
// the live grant rows (adr/capability-grants.md); an approved grant takes
// effect on the running daemon with no restart.
export function grantChecker(caps: CapabilityService): (kind: string) => boolean {
  return (kind) => {
    const st = caps.state();
    for (const g of st.grants ?? []) {
      if (g.capability === kind) {
        return true; // revoked rows are deleted, so presence means in force
      }
    }
    return false;
  };
}

// journalToolRun appends a tool_run event to the caller's session journal.
export function journalToolRun(store: Store | null): (agentID: string, typ: string, payload: unknown) => void {
  return (agentID, typ, payload) => {
    if (agentID === "") {
      agentID = "wasm-tools";
    }
    const b = JSON.stringify(payload);
    (store as Store).sessionEventsAppend([
      {
        agent_id: agentID,
        span_id: "",
        type: typ,
        payload: b, // a string is stored raw, as Go's json.RawMessage bytes are
      },
    ]);
  };
}
