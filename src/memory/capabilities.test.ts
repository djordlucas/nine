import { describe, expect, it } from "vitest";
import { openTestStore } from "./helpers.test.js";
import type { Store } from "./db.js";
import {
  CapabilityRequestApproved,
  CapabilityRequestDenied,
  CapabilityRequestPending,
  GrantSourceApproved,
  GrantSourceConfig,
  GrantSourceDefault,
  type CapabilityGrant,
} from "./capabilities.js";
import "./capabilities.js";

// Port of internal/memory/capabilities_test.go.
function sourceCounts(store: Store): Map<string, number> {
  const out = new Map<string, number>();
  for (const g of store.capabilityGrantList() ?? []) {
    out.set(g.source, (out.get(g.source) ?? 0) + 1);
  }
  return out;
}

describe("capability request lifecycle", () => {
  it("arrives pending, settles once and confers its grant", async () => {
    const store = await openTestStore();

    store.capabilityRequestCreate("r1", "conv1", "fetch_rates", "net.http", `{"allow_hosts":["api.example"]}`, "the tool needs the rates API");

    const pending = store.capabilityRequestList(true)!;
    expect(pending).toHaveLength(1);
    const got = pending[0]!;
    expect(got.capability).toBe("net.http");
    expect(got.tool_name).toBe("fetch_rates");
    expect(got.status).toBe(CapabilityRequestPending);

    // Approving settles the request and writes the grant it confers, together.
    expect(store.capabilityRequestDecide("r1", CapabilityRequestApproved, "g1")).toBe(true);

    const grants = store.capabilityGrantList()!;
    expect(grants).toHaveLength(1);
    expect(grants[0]!.source).toBe(GrantSourceApproved);
    expect(grants[0]!.capability).toBe("net.http");
    expect(grants[0]!.request_id).toBe("r1");
    expect(grants[0]!.params).toBe(`{"allow_hosts":["api.example"]}`);

    // A second decision is a no-op, not a second grant.
    expect(store.capabilityRequestDecide("r1", CapabilityRequestApproved, "g2")).toBe(false);
    expect(store.capabilityGrantList()).toHaveLength(1);
  });

  it("denying settles the request and confers nothing", async () => {
    const store = await openTestStore();
    store.capabilityRequestCreate("r1", "conv1", "t", "net.http", "", "why");

    expect(store.capabilityRequestDecide("r1", CapabilityRequestDenied, "g1")).toBe(true);

    expect(store.capabilityGrantList() ?? []).toHaveLength(0);
    const [r, found] = store.capabilityRequestGet("r1");
    expect(found).toBe(true);
    expect(r.status).toBe(CapabilityRequestDenied);
    expect(r.decided_at ?? "").not.toBe("");
  });

  it("refuses an unknown status rather than storing it", async () => {
    const store = await openTestStore();
    store.capabilityRequestCreate("r1", "conv1", "t", "net.http", "", "");

    expect(() => store.capabilityRequestDecide("r1", "maybe", "g1")).toThrow();
    expect(store.capabilityRequestGet("r1")[0].status).toBe(CapabilityRequestPending);
  });
});

describe("capability grants reconcile", () => {
  it("replaces derived grants wholesale and preserves approved ones", async () => {
    const store = await openTestStore();

    // An operator-approved grant.
    store.capabilityRequestCreate("r1", "conv1", "t", "net.http", "", "");
    store.capabilityRequestDecide("r1", CapabilityRequestApproved, "g-approved");

    // First boot: the file declares an env grant, the daemon derives the workspace.
    const first: CapabilityGrant[] = [
      { id: "g-cfg", source: GrantSourceConfig, capability: "env", params: `["TZ"]`, created_at: "" },
      { id: "g-def", source: GrantSourceDefault, capability: "fs.write", params: `{"guest":"/work"}`, created_at: "" },
    ];
    store.capabilityGrantsReconcile(first);
    let got = sourceCounts(store);
    expect(got.get("approved")).toBe(1);
    expect(got.get("config")).toBe(1);
    expect(got.get("default")).toBe(1);

    // Second boot: the operator removed the env grant from the file. It must
    // go, and the approved grant must stay.
    store.capabilityGrantsReconcile(first.slice(1));
    got = sourceCounts(store);
    expect(got.get("config") ?? 0).toBe(0);
    expect(got.get("default")).toBe(1);
    expect(got.get("approved")).toBe(1);
  });

  it("revokes approved grants and refuses derived ones", async () => {
    const store = await openTestStore();
    store.capabilityRequestCreate("r1", "conv1", "t", "net.http", "", "");
    store.capabilityRequestDecide("r1", CapabilityRequestApproved, "g-approved");
    store.capabilityGrantsReconcile([
      { id: "g-cfg", source: GrantSourceConfig, capability: "env", created_at: "" },
    ]);

    expect(store.capabilityGrantRevoke("g-approved")).toBe(true);
    // A config-sourced grant is an edit to nine.toml, not a command.
    expect(store.capabilityGrantRevoke("g-cfg")).toBe(false);
    expect(store.capabilityGrantRevoke("nope")).toBe(false);
  });
});
