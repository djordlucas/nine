import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CurrentConfigSchema, load, SchemaTooNewError, type Config, validate } from "./config.js";
import { loadDefault } from "./factory.js";
import { setOutput } from "../util/logger.js";

function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "nine-schema-test-"));
}

function writeConfig(body: string): string {
  const dir = tempDir();
  const p = path.join(dir, "nine.toml");
  writeFileSync(p, body, "utf8");
  return p;
}

// captureLogs redirects the logger for the duration of a test and returns what
// was written, so a warning can be asserted on rather than assumed.
function captureLogs(): { text: () => string; restore: () => void } {
  const pt = new PassThrough();
  const chunks: Buffer[] = [];
  pt.on("data", (c: Buffer) => chunks.push(c));
  setOutput(pt);
  return {
    text: () => Buffer.concat(chunks).toString("utf8"),
    restore: () => setOutput(process.stderr),
  };
}

describe("schema handling", () => {
  it("treats an absent schema_version as schema-1 era compatibility", async () => {
    const p = writeConfig('[llm]\nprovider = "ollama"\n');
    try {
      const cfg = await load(p);
      expect(cfg.schema_version).toBe(CurrentConfigSchema);
    } finally {
      rmSync(path.dirname(p), { recursive: true, force: true });
    }
  });

  it("refuses a newer schema, naming the file", async () => {
    const p = writeConfig('schema_version = 99\n[llm]\nprovider = "ollama"\n');
    try {
      const err = await load(p).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SchemaTooNewError);
      const tooNew = err as SchemaTooNewError;
      expect(tooNew.found).toBe(99);
      expect(tooNew.known).toBe(CurrentConfigSchema);
      expect(tooNew.message).toContain(p);
    } finally {
      rmSync(path.dirname(p), { recursive: true, force: true });
    }
  });

  it("loadDefault stops on a newer schema instead of booting on defaults", async () => {
    const dir = tempDir();
    const savedHome = process.env.HOME;
    const savedCfg = process.env.NINE_CONFIG;
    process.env.HOME = dir;
    process.env.NINE_CONFIG = writeConfig("schema_version = 99\n");
    try {
      const err = await loadDefault().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SchemaTooNewError);
    } finally {
      process.env.HOME = savedHome;
      if (savedCfg === undefined) delete process.env.NINE_CONFIG;
      else process.env.NINE_CONFIG = savedCfg;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loadDefault still falls through on a parse error", async () => {
    const home = tempDir();
    mkdirSync(path.join(home, ".nine"), { recursive: true });
    writeFileSync(path.join(home, ".nine", "nine.toml"), '[llm]\nprovider = "from-home"\n', "utf8");
    const savedHome = process.env.HOME;
    const savedCfg = process.env.NINE_CONFIG;
    const savedCwd = process.cwd();
    process.env.HOME = home;
    process.env.NINE_CONFIG = writeConfig("this is not valid toml ===");
    // Go's test ran from the package directory, where no nine.toml sits; the
    // repo root does have one, so chdir away from it for the discovery walk.
    process.chdir(home);
    try {
      const cfg = await loadDefault();
      expect(cfg.llm.provider).toBe("from-home");
    } finally {
      process.chdir(savedCwd);
      process.env.HOME = savedHome;
      if (savedCfg === undefined) delete process.env.NINE_CONFIG;
      else process.env.NINE_CONFIG = savedCfg;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("warns on unknown keys, naming the offending key", async () => {
    const logs = captureLogs();
    const p = writeConfig('[llm]\nprovider = "ollama"\nprovdier = "typo"\n');
    try {
      await load(p);
      const out = logs.text();
      expect(out).toContain("not recognised");
      expect(out).toContain("provdier");
    } finally {
      logs.restore();
      rmSync(path.dirname(p), { recursive: true, force: true });
    }
  });

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  it.each(["nine.toml", "docker/nine.toml"])("%s produces no unknown-key warning", async (name) => {
    const p = path.join(repoRoot, name);
    const logs = captureLogs();
    try {
      await load(p);
      expect(logs.text()).not.toContain("not recognised");
    } finally {
      logs.restore();
    }
  });
});

describe("validateContextExposition", () => {
  it.each([
    { body: '[context]\ntool_exposition = "deferred"\npromoted_budget = 800\n', ok: true },
    { body: '[context]\ntool_exposition = "ranked"\n', ok: true },
    { body: '[context]\ntool_exposition = "eager"\n', ok: false },
    { body: "[context]\npromoted_budget = -1\n", ok: false },
    { body: '[context]\ntool_exposition = "hybrid"\nhybrid_picks = 2\n', ok: true },
    { body: "[context]\nhybrid_picks = -1\n", ok: false },
    { body: '[context]\nmode = "trim"\n', ok: true },
    { body: '[context]\nmode = "compact"\n', ok: true },
    { body: '[context]\nmode = "summarize"\n', ok: false },
  ])("$body", async ({ body, ok }) => {
    const p = writeConfig('[llm]\nprovider = "ollama"\n' + body);
    try {
      let err: unknown = null;
      let cfg: Config | null = null;
      try {
        cfg = await load(p);
        validate(cfg);
      } catch (e) {
        err = e;
      }
      expect(err === null).toBe(ok);
    } finally {
      rmSync(path.dirname(p), { recursive: true, force: true });
    }
  });
});
