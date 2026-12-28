// Port of internal/cli/grants.go.
import { type Config } from "../config/index.js";
import { type CapabilityState } from "../protocol/index.js";
import { CLI } from "./commands.js";
import { shortID } from "./output.js"; // TS2307 until output.ts is ported
import "./processes.js"; // installs dialDaemon on CLI
import { goFprint, goFprintln, type WriteLike } from "./index.js";
import { patchClass } from "../util/patch.js";

declare module "./commands.js" {
  interface CLI {
    grants(cfg: Config, all: boolean): Promise<Error | null>;
    grantsDecide(cfg: Config, action: string, id: string): Promise<Error | null>;
    grantsWorkspace(cfg: Config, action: string, agentID: string): Promise<Error | null>;
  }
}

// The operator's side of the plugin-capability loop (docs/plugin-capabilities.md 3).
//
// A generated tool that declares a capability the ceiling does not permit is
// refused, and the agent's route out is `capability_request` — a pending row a
// human decides on. These commands are that decision.
//
// They require a running daemon and deliberately do not start one: approving a
// capability should apply to the daemon that asked, and a grant approved against a
// daemon spawned for the purpose would take effect in a process that then exits.

// Grants lists capability requests and the grants in force.
patchClass(() => CLI, "grants", async function (this: CLI, cfg: Config, all: boolean): Promise<Error | null> {
  const [cl, done, err] = await this.dialDaemon(cfg);
  if (err !== null || cl === null) {
    return err;
  }
  try {
    const state = await cl.listCapabilities();
    printCapabilityState(this.out, state, all);
    return null;
  } finally {
    done();
  }
});

// GrantsDecide settles one request, or revokes one grant.
patchClass(() => CLI, "grantsDecide", async function (this: CLI, cfg: Config, action: string, id: string): Promise<Error | null> {
  if (id === "") {
    return new Error(`usage: nine grants ${action} <id>`);
  }
  const [cl, done, err] = await this.dialDaemon(cfg);
  if (err !== null || cl === null) {
    return err;
  }
  try {
    const text = await cl.decideCapability(id, action);
    goFprintln(this.out, text);
    return null;
  } finally {
    done();
  }
});

// grantsWorkspace applies a per-agent workspace grant action (§4/§7a):
// grant, deny or revoke one agent's access to the operator's workspace.
patchClass(() => CLI, "grantsWorkspace", async function (this: CLI, cfg: Config, action: string, agentID: string): Promise<Error | null> {
  if (agentID === "" || (action !== "grant" && action !== "deny" && action !== "revoke")) {
    return new Error("usage: nine grants workspace grant|deny|revoke <agent-id>");
  }
  const [cl, done, err] = await this.dialDaemon(cfg);
  if (err !== null || cl === null) {
    return err;
  }
  try {
    const text = await cl.decideCapabilityAgent(agentID, action);
    goFprintln(this.out, text);
    return null;
  } finally {
    done();
  }
});

function printCapabilityState(w: WriteLike, state: CapabilityState, all: boolean): void {
  let pending = 0;
  for (const r of state.requests) {
    if (r.status === "pending") {
      pending++;
    }
  }

  if (pending === 0) {
    goFprintln(w, "No capability requests are waiting.");
  } else {
    goFprint(w, "%d capability request(s) waiting:\n\n", pending);
  }
  for (const r of state.requests) {
    if (r.status !== "pending" && !all) {
      continue;
    }
    const mark = r.status !== "pending" ? r.status : "pending";
    goFprint(w, "  %s  [%s]  %s", r.id, mark, r.capability);
    if (r.tool_name !== undefined && r.tool_name !== "") {
      goFprint(w, " for %s", r.tool_name);
    }
    goFprintln(w);
    const scope = describeGrantParams(r.params ?? "");
    if (scope !== "") {
      goFprint(w, "        scope: %s\n", scope);
    }
    if (r.reason !== undefined && r.reason !== "") {
      goFprint(w, "        why:   %s\n", r.reason);
    }
    goFprint(w, "        asked: %s by %s\n", r.created_at, shortID(r.agent_id, 8));
  }
  if (pending > 0) {
    goFprint(w, "\nApprove with `nine grants approve <id>`, or deny with `nine grants deny <id>`.\n");
  }

  goFprint(w, "\nCeiling in force (%d grant(s)):\n", state.grants.length);
  if (state.grants.length === 0) {
    goFprintln(w, "  none — a generated tool that declares any capability is refused");
    return;
  }
  for (const g of state.grants) {
    goFprint(w, "  %-10s %-9s %s", g.source, g.capability, describeGrantParams(g.params ?? ""));
    if (g.source === "approved") {
      goFprint(w, "  (%s, revoke with `nine grants revoke %s`)", g.id, g.id);
    }
    goFprintln(w);
  }
  goFprintln(w, "\n`config` and `default` grants come from nine.toml and the workspace, and are");
  goFprintln(w, "rewritten at every boot; `approved` grants are yours and persist until revoked.");
}

// describeGrantParams renders a grant's scope for a human. It reports what the JSON
// says rather than interpreting it, so a shape this build does not know still prints
// something rather than nothing.
function describeGrantParams(params: string): string {
  if (params === "") {
    return "";
  }
  interface GrantParams {
    mounts?: { host: string; guest: string }[];
    env?: string[];
    allow_hosts?: string[];
    methods?: string[];
    scope?: string;
  }
  let p: GrantParams;
  try {
    p = JSON.parse(params) as GrantParams;
  } catch {
    return params;
  }
  const parts: string[] = [];
  for (const m of p.mounts ?? []) {
    parts.push(m.host + " => " + m.guest);
  }
  if (p.env && p.env.length > 0) {
    parts.push(p.env.join(","));
  }
  if (p.allow_hosts && p.allow_hosts.length > 0) {
    let hosts = p.allow_hosts.join(",");
    if (p.methods && p.methods.length > 0) {
      hosts = p.methods.join("/") + " " + hosts;
    }
    parts.push(hosts);
  }
  if (p.scope !== undefined && p.scope !== "") {
    parts.push("scope " + p.scope);
  }
  if (parts.length === 0) {
    return params;
  }
  return parts.join("; ");
}
