import { describe, expect, it } from "vitest";

import type { RoleInfo } from "../agent/register_roles.js";
import { DefaultLeafRoleName, OrchestratorRole, newRoleRegistry } from "./roles.js";

// Port of internal/runtime/roles_catalog_test.go.

describe("role registry catalog", () => {
  it("narrows the orchestrator's tools", () => {
    const reg = newRoleRegistry(null, "");
    const byName = new Map<string, RoleInfo>();
    for (const ri of reg.roleInfos()) {
      byName.set(ri.name, ri);
    }
    const orch = byName.get(OrchestratorRole);
    expect(orch, `orchestrator missing from ${[...byName.keys()].join(",")}`).toBeDefined();
    // adr/orchestrator-board.md §2.2: the orchestrator must not have all tools.
    expect(orch!.all_tools).toBe(false);
    for (const want of ["board_post", "board_list", "role_search", "role_list", "memory_set", "agent_stop"]) {
      expect(orch!.tools, `orchestrator allowlist missing ${want}`).toContain(want);
    }
    for (const banned of ["shell", "write_file", "read_file"]) {
      expect(orch!.tools, `orchestrator allowlist must not contain ${banned}`).not.toContain(banned);
    }
    // The default leaf keeps the full surface.
    expect(byName.get(DefaultLeafRoleName)!.all_tools).toBe(true);
  });
});
