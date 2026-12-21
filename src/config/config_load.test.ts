import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  budgetOrDefault,
  DefaultBudgetTokensPerDay,
  type BudgetConfig,
  type Config,
  type DaemonConfig,
  type LLMConfig,
  type PlanningConfig,
  type ProcessesConfig,
  DefaultMaxRunning,
  load,
  maxRunningOrDefault,
  newConfig,
  planApprovalMode,
  processRolesOrDefault,
  relatedSessionsIndexEnabled,
  spawnWasm,
  thinkingEnabled,
  validate,
  within,
} from "./config.js";
import { applyEnvOverrides, DefaultEventRetentionTurns, eventRetention, loadDefault } from "./factory.js";

function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "nine-config-load-"));
}

async function loadString(body: string): Promise<Config> {
  const dir = tempDir();
  const p = path.join(dir, "nine.toml");
  writeFileSync(p, body, "utf8");
  try {
    return await load(p);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("loadDefault resolution order", () => {
  it("NINE_CONFIG wins, then ~/.nine/nine.toml", async () => {
    const savedEnv: Record<string, string | undefined> = {
      NINE_LLM_PROVIDER: process.env.NINE_LLM_PROVIDER,
      NINE_CONFIG: process.env.NINE_CONFIG,
      HOME: process.env.HOME,
    };
    const savedCwd = process.cwd();
    const work = tempDir();
    process.env.NINE_LLM_PROVIDER = "";
    process.chdir(work);
    process.env.HOME = tempDir();
    try {
      const envFile = path.join(work, "env.toml");
      writeFileSync(envFile, '[llm]\nprovider = "from-nine-config"\n', "utf8");
      const home = process.env.HOME;
      (await import("node:fs")).mkdirSync(path.join(home, ".nine"), { recursive: true });
      writeFileSync(path.join(home, ".nine", "nine.toml"), '[llm]\nprovider = "from-home"\n', "utf8");

      process.env.NINE_CONFIG = envFile;
      let cfg = await loadDefault();
      expect(cfg.llm.provider).toBe("from-nine-config");

      process.env.NINE_CONFIG = "";
      delete process.env.NINE_CONFIG;
      cfg = await loadDefault();
      expect(cfg.llm.provider).toBe("from-home");
    } finally {
      process.chdir(savedCwd);
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe("load", () => {
  it("reads every documented field of a sample config", async () => {
    const cfg = await loadString(`
[llm]
provider       = "ollama"
model          = "qwen3.5:4b"
endpoint       = "https://ollama.example.com"
context_budget = 4096
max_concurrent = 2

[plugins]
bin = "/data/bin"
disabled = ["shell", "browser"]
user_dir = "/data/plugins.d"

[memory]
path = "/data/memory.db"

[embeddings]
provider = "ollama"
model    = "nomic-embed-text"
endpoint = "http://host.docker.internal:11434"
api_key  = ""
`);
    expect(cfg.llm.provider).toBe("ollama");
    expect(cfg.llm.model).toBe("qwen3.5:4b");
    expect(cfg.llm.endpoint).toBe("https://ollama.example.com");
    expect(cfg.llm.context_budget).toBe(4096);
    expect(cfg.llm.max_concurrent).toBe(2);
    expect(cfg.plugins.bin).toBe("/data/bin");
    expect((cfg.plugins.disabled ?? []).join(",")).toBe("shell,browser");
    expect(cfg.plugins.user_dir).toBe("/data/plugins.d");
    expect(cfg.memory.path).toBe("/data/memory.db");
    expect(cfg.embeddings.provider).toBe("ollama");
    expect(cfg.embeddings.model).toBe("nomic-embed-text");
    expect(cfg.embeddings.endpoint).toBe("http://host.docker.internal:11434");
  });

  it("rejects a missing file", async () => {
    await expect(load("/nonexistent/path/nine.toml")).rejects.toThrow();
  });
});

describe("eventRetention", () => {
  it.each([
    { name: "unset uses default", turns: 0, days: 0, wantTurns: DefaultEventRetentionTurns, wantAgeMs: 0 },
    { name: "explicit turns", turns: 50, days: 0, wantTurns: 50, wantAgeMs: 0 },
    { name: "negative keeps all", turns: -1, days: 0, wantTurns: 0, wantAgeMs: 0 },
    { name: "age in days", turns: 0, days: 7, wantTurns: DefaultEventRetentionTurns, wantAgeMs: 7 * 24 * 3600 * 1000 },
  ])("$name", ({ turns, days, wantTurns, wantAgeMs }) => {
    const cfg = newConfig();
    cfg.daemon.event_retention_turns = turns;
    cfg.daemon.event_retention_days = days;
    expect(eventRetention(cfg)).toEqual({ keepTurns: wantTurns, maxAgeMs: wantAgeMs });
  });
});

describe("thinkingEnabled", () => {
  it("defaults on, honors explicit false and true", () => {
    const l = { thinking: undefined } as unknown as LLMConfig;
    expect(thinkingEnabled(l)).toBe(true);
    l.thinking = false;
    expect(thinkingEnabled(l)).toBe(false);
    l.thinking = true;
    expect(thinkingEnabled(l)).toBe(true);
  });
});

describe("relatedSessionsIndexEnabled", () => {
  it("defaults on, honors explicit false and true", () => {
    const d = { related_sessions_index: undefined } as unknown as DaemonConfig;
    expect(relatedSessionsIndexEnabled(d)).toBe(true);
    d.related_sessions_index = false;
    expect(relatedSessionsIndexEnabled(d)).toBe(false);
    d.related_sessions_index = true;
    expect(relatedSessionsIndexEnabled(d)).toBe(true);
  });

  it("parses false from a file", async () => {
    const cfg = await loadString("[daemon]\nrelated_sessions_index = false\n");
    expect(relatedSessionsIndexEnabled(cfg.daemon)).toBe(false);
  });
});

describe("planApprovalMode", () => {
  it("defaults to on-risky and honors an explicit value", () => {
    expect(planApprovalMode({ plan_approval: "" } as unknown as PlanningConfig)).toBe("on-risky");
    expect(planApprovalMode({ plan_approval: "off" } as unknown as PlanningConfig)).toBe("off");
  });
});

describe("tools max_output_tokens", () => {
  it("loads the cap without disturbing [[process]]", async () => {
    const cfg = await loadString(
      '[tools]\nmax_output_tokens = 8192\n\n[[process]]\nname = "watcher"\ntool = "pursue"\ngoal = "watch things"\n',
    );
    expect(cfg.tools.max_output_tokens).toBe(8192);
    expect(cfg.process).toHaveLength(1);
    expect(cfg.process![0]?.name).toBe("watcher");
  });

  it("stays zero when unset", async () => {
    const cfg = await loadString('[llm]\nprovider = "ollama"\n');
    expect(cfg.tools.max_output_tokens).toBe(0);
  });
});

describe("NINE_PLUGINS_DISABLED", () => {
  const KEY = "NINE_PLUGINS_DISABLED";
  const saved = process.env[KEY];
  afterEach(() => {
    if (saved === undefined) delete process.env[KEY];
    else process.env[KEY] = saved;
  });

  it("replaces the file's list, trimmed and empties dropped", () => {
    const cfg = newConfig();
    cfg.plugins.disabled = ["http"];
    process.env[KEY] = "shell, browser ,,";
    applyEnvOverrides(cfg);
    expect((cfg.plugins.disabled ?? []).join(",")).toBe("shell,browser");
  });

  it.each(["", ",", " ", " , , "])("an empty value %j keeps the file's list", (v) => {
    const cfg = newConfig();
    cfg.plugins.disabled = ["shell"];
    process.env[KEY] = v;
    applyEnvOverrides(cfg);
    expect((cfg.plugins.disabled ?? []).join(",")).toBe("shell");
  });
});

describe("mcp server validation", () => {
  it.each([
    { name: "stdio ok", toml: '[[mcp.server]]\nname = "github"\ncommand = "npx"', wantErr: "" },
    { name: "http ok", toml: '[[mcp.server]]\nname = "hosted"\nurl = "https://mcp.example.com/rpc"', wantErr: "" },
    { name: "missing name", toml: "[[mcp.server]]\ncommand = \"npx\"", wantErr: "name is required" },
    { name: "no transport", toml: '[[mcp.server]]\nname = "x"', wantErr: "needs command" },
    {
      name: "both transports",
      toml: '[[mcp.server]]\nname = "x"\ncommand = "npx"\nurl = "https://example.com"',
      wantErr: "not both",
    },
    {
      name: "duplicate names",
      toml: '[[mcp.server]]\nname = "dup"\ncommand = "a"\n[[mcp.server]]\nname = "dup"\ncommand = "b"',
      wantErr: "duplicate",
    },
    { name: "underscore in name", toml: '[[mcp.server]]\nname = "bad_name"\ncommand = "npx"', wantErr: "alphanumeric" },
    {
      name: "env with url",
      toml: '[[mcp.server]]\nname = "x"\nurl = "https://example.com"\n[mcp.server.env]\nTOKEN = "t"',
      wantErr: "use headers with url",
    },
    {
      name: "headers with command",
      toml: '[[mcp.server]]\nname = "x"\ncommand = "npx"\n[mcp.server.headers]\nAuthorization = "Bearer t"',
      wantErr: "use env with command",
    },
  ])("$name", async ({ toml, wantErr }) => {
    const err = await loadString(toml).then(
      () => null,
      (e: unknown) => e as Error,
    );
    if (wantErr === "") {
      expect(err).toBeNull();
    } else {
      expect(err).not.toBeNull();
      expect(err?.message).toContain(wantErr);
    }
  });
});

describe("NINE_BOOTSTRAP_SELF_MODEL", () => {
  const KEY = "NINE_BOOTSTRAP_SELF_MODEL";
  const saved = process.env[KEY];
  afterEach(() => {
    if (saved === undefined) delete process.env[KEY];
    else process.env[KEY] = saved;
  });

  it("overrides the file, and an empty value keeps it", () => {
    const cfg = newConfig();
    cfg.bootstrap.self_model_path = "/from/file.toml";

    process.env[KEY] = "/from/env.toml";
    applyEnvOverrides(cfg);
    expect(cfg.bootstrap.self_model_path).toBe("/from/env.toml");

    process.env[KEY] = "";
    cfg.bootstrap.self_model_path = "/from/file.toml";
    applyEnvOverrides(cfg);
    expect(cfg.bootstrap.self_model_path).toBe("/from/file.toml");
  });
});

describe("process blocks", () => {
  it("load standing agents, predicates, reflection and standing tools", async () => {
    const cfg = await loadString(`
[processes]
max_running = 6
authoritative = true

[[process]]
name = "sec-watch"
tool = "pursue"
goal = "Watch the repo for security issues"
role = "monitor"
schedule = "0 9 * * 1-5"

[[process]]
name = "cve-scan"
tool = "cve_scan"
every = "10s"
report_to = "sec-watch"

[[process]]
name = "sec-watch-reflect"
tool = "reflect"
every = "30m"
session = "sec-watch"

[[process]]
name = "tidy"
tool = "tidy_logs"
schedule = "0 3 * * *"
args = { keep = 7 }
`);
    expect(cfg.process).toHaveLength(4);
    expect(maxRunningOrDefault(cfg.processes)).toBe(6);
    expect(cfg.processes.authoritative).toBe(true);
    expect(maxRunningOrDefault({} as ProcessesConfig)).toBe(DefaultMaxRunning);
  });

  it.each([
    ["no name", '[[process]]\ntool = "x"\n'],
    ["no tool", '[[process]]\nname = "a"\n'],
    ["reserved colon", '[[process]]\nname = "goal:a"\ntool = "x"\n'],
    ["duplicate", '[[process]]\nname = "a"\ntool = "x"\n[[process]]\nname = "a"\ntool = "y"\n'],
    ["both clocks", '[[process]]\nname = "a"\ntool = "x"\nevery = "1m"\nschedule = "* * * * *"\n'],
    ["bad every", '[[process]]\nname = "a"\ntool = "x"\nevery = "soon"\n'],
    ["bad schedule", '[[process]]\nname = "a"\ntool = "x"\nschedule = "not cron"\n'],
    ["goal not pursue", '[[process]]\nname = "a"\ntool = "x"\ngoal = "g"\n'],
    ["unknown session", '[[process]]\nname = "a"\ntool = "x"\nsession = "nobody"\n'],
    ["unknown report_to", '[[process]]\nname = "a"\ntool = "x"\nreport_to = "nobody"\n'],
    ["attached with role", '[[process]]\nname = "o"\ntool = "pursue"\ngoal = "g"\n[[process]]\nname = "a"\ntool = "reflect"\nsession = "o"\nrole = "x"\n'],
    ["budget above default", '[[process]]\nname = "a"\ntool = "x"\nbudget = { turns_per_day = 500 }\n'],
    ["budget above ceiling", '[processes]\nbudget = { tokens_per_day = 1000 }\n[[process]]\nname = "a"\ntool = "x"\nbudget = { tokens_per_day = 2000 }\n'],
    ["negative budget", "[processes]\nbudget = { turns_per_day = -1 }\n"],
    ["unknown event", '[[process]]\nname = "a"\ntool = "x"\non = ["llm_request"]\n'],
    ["bad sessions scope", '[[process]]\nname = "a"\ntool = "x"\non = ["tool_end"]\non_filter = { sessions = "mine" }\n'],
    ["content without on", '[[process]]\nname = "a"\ntool = "x"\nevent_content = true\n'],
    ["bad statement timeout", '[processes]\nstatement_timeout = "soon"\n'],
    ["negative database size", "[processes]\ndatabase_max_mb = -1\n"],
    ["goal with on", '[[process]]\nname = "a"\ntool = "pursue"\ngoal = "g"\non = ["tool_end"]\n'],
  ])("refuses %s", async (_name, body) => {
    await expect(loadString(body)).rejects.toThrow();
  });

  it("refuses retired blocks, naming the replacement", async () => {
    for (const body of [
      '[[agent]]\nid = "w"\ndescription = "watch"\n',
      '[[standing_tool]]\nid = "s"\ntool = "x"\ninterval = "1m"\n',
      "[daemon]\nstanding_agents_authoritative = true\n",
      "[daemon]\nmax_goal_sessions = 5\n",
    ]) {
      const err = (await loadString(body).catch((e: unknown) => e)) as Error;
      expect(err.message).toContain("replaced by");
    }
  });

  it("refuses retired toolvm keys", async () => {
    for (const body of [
      "[tools]\nenabled = true\n",
      '[tools]\nuser_dir = "./tools.d"\n',
      '[tools]\ntimeout = "5s"\n',
      "[tools]\nmax_ops = 1000\n",
      "[tools]\nmemory_mb = 16\n",
      "[tools]\nmax_concurrent = 8\n",
      "[tools]\njob_min_delay_ms = 100\n",
      "[tools]\njob_workers = 2\n",
      "[tools.agent]\nenabled = true\n",
      "[[tool.csv_stats]]\n[tool.csv_stats.capabilities.fs]\nread = []\n",
    ]) {
      const err = (await loadString(body).catch((e: unknown) => e)) as Error;
      expect(err.message).toMatch(/toolvm|moved to \[plugins\]/);
    }
  });

  it("applies the process budget within the ceiling", async () => {
    const cfg = await loadString(
      "[processes]\nbudget = { turns_per_day = 50 }\n" +
        '[[process]]\nname = "a"\ntool = "x"\nbudget = { tokens_per_day = 1000 }\n',
    );
    const ceiling = budgetOrDefault(cfg.processes);
    expect(ceiling).toEqual({ turns_per_day: 50, tokens_per_day: DefaultBudgetTokensPerDay } satisfies BudgetConfig);
    const got = within(cfg.process![0]!.budget!, ceiling);
    expect(got).toEqual({ turns_per_day: 50, tokens_per_day: 1000 } satisfies BudgetConfig);
    expect(budgetOrDefault({ budget: { turns_per_day: 0, tokens_per_day: 0 } } as unknown as ProcessesConfig)).toEqual({
      turns_per_day: 200,
      tokens_per_day: 2_000_000,
    } satisfies BudgetConfig);
  });

  it("process_roles defaults to the lean process role; a list replaces it", async () => {
    expect(processRolesOrDefault({} as ProcessesConfig)).toEqual(["process"]);
    const cfg = await loadString('[processes]\nprocess_roles = ["process", "writer"]\n');
    expect(processRolesOrDefault(cfg.processes)).toHaveLength(2);
  });
});

describe("agents config validation", () => {
  it("accepts wasm, refuses other spawn modes and negative memory", () => {
    const cfg = newConfig();
    expect(() => validate(cfg)).not.toThrow();
    cfg.agents.spawn = "wasm";
    cfg.agents.max_memory_mb = 512;
    expect(() => validate(cfg)).not.toThrow();
    expect(spawnWasm(cfg.agents)).toBe(true);
    cfg.agents.spawn = "process";
    expect(() => validate(cfg)).toThrow();
    cfg.agents.spawn = "sidecar";
    expect(() => validate(cfg)).toThrow();
    cfg.agents.spawn = "wasm";
    cfg.agents.max_memory_mb = -1;
    expect(() => validate(cfg)).toThrow();
  });
});

describe("NINE_AGENTS_SPAWN", () => {
  it("overrides the spawn mode", () => {
    const KEY = "NINE_AGENTS_SPAWN";
    const saved = process.env[KEY];
    process.env[KEY] = "wasm";
    try {
      const cfg = newConfig();
      applyEnvOverrides(cfg);
      expect(spawnWasm(cfg.agents)).toBe(true);
    } finally {
      if (saved === undefined) delete process.env[KEY];
      else process.env[KEY] = saved;
    }
  });
});
