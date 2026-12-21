import { describe, expect, it } from "vitest";

import type { WasmToolRun } from "../agent/register_wasmrun.js";
import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { CapabilityGrant } from "../memory/capabilities.js";
import { newCapabilityService } from "./capability_service.js";
import {
  allowedCall,
  callGranted,
  grantChecker,
  journalToolRun,
  runWasmTool,
  sanitizedRunnerEnv,
} from "./wasm_tools.js";
import "./index.js";

// Port of internal/runtime/wasm_tools_test.go.

describe("wasm tool gating", () => {
  it("allowedCall consults the allowlist and the wildcard", () => {
    const allow = ["read_file", "gap_report"];
    expect(allowedCall(allow, "read_file")).toBe(true);
    expect(allowedCall(allow, "shell")).toBe(false);
    expect(allowedCall(["*"], "anything")).toBe(true);
  });

  it("refuses a revoked module", async () => {
    const st = await openTestStore();
    const hash = st.toolPush("s", "src", new TextEncoder().encode("module"), "wasip1");
    st.toolRevoke(hash);
    await expect(
      runWasmTool(undefined, st, { hash, caller: "s" } as WasmToolRun, 0),
    ).rejects.toThrow(/revoked/);
  });

  it("journalToolRun appends a durable event", async () => {
    const st = await openTestStore();
    journalToolRun(st)("session-7", "tool_run", { hash: "abc", ok: true });
    const evs = st.sessionEventsByAgent("session-7") ?? [];
    expect(evs.length).toBe(1);
    expect(evs[0]!.type).toBe("tool_run");
    expect(JSON.stringify(evs[0]!.payload)).toContain("abc");
  });

  it("callGranted enforces the allowlist and the llm grant", () => {
    const mk = (check: (kind: string) => boolean): WasmToolRun =>
      ({ allowed: ["read_file", "llm_complete"], check }) as unknown as WasmToolRun;
    expect(callGranted(mk((kind) => kind === "llm"), "read_file")).toBe(true);
    expect(callGranted(mk((kind) => kind === "llm"), "llm_complete")).toBe(true);
    expect(callGranted(mk(() => false), "llm_complete")).toBe(false);
    expect(callGranted(mk(() => false), "shell")).toBe(false);
  });

  it("grantChecker reads approved grant rows live", async () => {
    const st = await openTestStore();
    const caps = newCapabilityService(st)!;
    const check = grantChecker(caps);
    expect(check("network")).toBe(false);
    // An approved grant row takes effect live, no restart
    // (adr/wasm-agent-tools.md §5).
    st.capabilityGrantsReconcile([
      { id: "g1", source: "approved", capability: "network", params: JSON.stringify({ mode: "proxy" }) },
    ] as CapabilityGrant[]);
    expect(check("network")).toBe(true);
  });

  // The runner child must never see daemon secrets: modules inherit the
  // runner's env, so the env is an allowlist, not a denylist.
  it("sanitizedRunnerEnv drops secrets", () => {
    process.env["NINE_LLM_API_KEY"] = "sk-secret";
    process.env["NINE_API_AUTH_TOKEN"] = "tok-secret";
    process.env["PATH"] = "/usr/bin";
    process.env["NINE_TOOL_INPUT"] = JSON.stringify({ n: 1 });
    try {
      const env = sanitizedRunnerEnv({ NINE_TOOL_INPUT: JSON.stringify({ n: 2 }) });
      const joined = env.join("\n");
      expect(joined).not.toContain("sk-secret");
      expect(joined).not.toContain("tok-secret");
      expect(joined).toContain(`NINE_TOOL_INPUT=${JSON.stringify({ n: 2 })}`);
      expect(joined).toContain("PATH=/usr/bin");
    } finally {
      delete process.env["NINE_LLM_API_KEY"];
      delete process.env["NINE_API_AUTH_TOKEN"];
    }
  });
});
