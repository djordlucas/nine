import { describe, expect, it } from "vitest";
import { Dispatcher } from "./dispatcher.js";
import { registerRoleTools, type RoleCatalog, type RoleInfo } from "./register_roles.js";

const role = (over: Partial<RoleInfo>): RoleInfo => ({
  name: "",
  description: "",
  all_tools: false,
  tools: [],
  delegates: false,
  leaf: false,
  spawns_goals: false,
  persists: false,
  interactive: false,
  ...over,
});

const cat: RoleCatalog = {
  roles: () => [
    role({ name: "orchestrator", description: "plans and dispatches", tools: ["board_post", "run_agent"] }),
    role({ name: "software-dev", description: "implement code", tools: ["shell", "write_file"] }),
    role({ name: "monitor", description: "read-only watch", all_tools: false, tools: ["read_file"] }),
  ],
};

describe("role tools", () => {
  it("lists and searches the catalog", async () => {
    const d = new Dispatcher();
    registerRoleTools(d, cat, ["role_list", "role_search"]);

    const out = await d.dispatch(undefined, "role_list", {});
    const all = JSON.parse(out.output) as RoleInfo[];
    expect(all).toHaveLength(3);

    const search = await d.dispatch(undefined, "role_search", { query: "shell" });
    expect(search.output).toContain("software-dev");
    expect(search.output).not.toContain("monitor");
  });

  // A role that does not grant the tools holds no handlers.
  it("holds no handlers without the grant", async () => {
    const d2 = new Dispatcher();
    registerRoleTools(d2, cat, []);
    await expect(d2.dispatch(undefined, "role_list", {})).rejects.toThrow();
  });
});
