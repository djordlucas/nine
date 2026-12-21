import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { load } from "./config.js";
import { pluginCacheRoot, pluginEnvs, pluginPersistCache } from "./factory.js";

async function loadTOML(body: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-plugin-settings-"));
  const p = path.join(dir, "nine.toml");
  writeFileSync(p, body, "utf8");
  try {
    return await load(p);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// envMap resolves a KEY=VALUE slice the way os/exec does: a duplicate key takes
// its last occurrence.
function envMap(kvs: string[]): Record<string, string> {
  const m: Record<string, string> = {};
  for (const kv of kvs) {
    const i = kv.indexOf("=");
    if (i > 0) m[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return m;
}

describe("pluginEnvs", () => {
  it("operator settings override built-in defaults by append order", async () => {
    const cfg = await loadTOML(`
[workspace]
root = "/srv/default"

[plugin.files.settings]
NINE_WORKSPACE = "/srv/override"
EXTRA_FLAG     = "on"
`);
    const env = pluginEnvs(cfg, "files");
    const got = envMap(env);
    expect(got["NINE_WORKSPACE"]).toBe("/srv/override");
    expect(got["EXTRA_FLAG"]).toBe("on");

    // The override must sit after the default in the slice: precedence is
    // realized by append order + exec's last-wins dedup, not an explicit merge.
    const defIdx = env.indexOf("NINE_WORKSPACE=/srv/default");
    const setIdx = env.indexOf("NINE_WORKSPACE=/srv/override");
    expect(defIdx).toBeGreaterThanOrEqual(0);
    expect(setIdx).toBeGreaterThan(defIdx);
  });

  it("passes a user plugin's settings through without defaults", async () => {
    const cfg = await loadTOML(`
[plugin.weather.settings]
WEATHER_API_KEY = "sk-123"
UNITS           = "metric"
`);
    const got = envMap(pluginEnvs(cfg, "weather"));
    expect(got["WEATHER_API_KEY"]).toBe("sk-123");
    expect(got["UNITS"]).toBe("metric");
  });

  it("is empty for a plugin with neither defaults nor settings", async () => {
    const cfg = await loadTOML("");
    expect(pluginEnvs(cfg, "shell")).toEqual([]);
  });

  it("stringifies TOML scalars", async () => {
    const cfg = await loadTOML(`
[plugin.demo.settings]
STR   = "hello"
INT   = 5000
FLOAT = 1.5
BOOL  = true
`);
    const got = envMap(pluginEnvs(cfg, "demo"));
    expect(got["STR"]).toBe("hello");
    expect(got["INT"]).toBe("5000");
    expect(got["FLOAT"]).toBe("1.5");
    expect(got["BOOL"]).toBe("true");
  });

  it("keeps NINE_WORKSPACE overridable through settings", async () => {
    const cfg = await loadTOML(`
[plugin.files.settings]
NINE_WORKSPACE = "/custom/ws"
`);
    expect(envMap(pluginEnvs(cfg, "files"))["NINE_WORKSPACE"]).toBe("/custom/ws");
  });

  it("hands the workspace root to shell and files", async () => {
    const cfg = await loadTOML(`
[workspace]
root = "/srv/work"
`);
    for (const name of ["shell", "files"]) {
      expect(envMap(pluginEnvs(cfg, name))["NINE_WORKSPACE"]).toBe("/srv/work");
    }
  });

  it("omits NINE_WORKSPACE when no workspace is configured", async () => {
    const cfg = await loadTOML("");
    expect(envMap(pluginEnvs(cfg, "shell"))["NINE_WORKSPACE"]).toBeUndefined();
  });
});

describe("plugin cache", () => {
  it("uses the configured cache dir", async () => {
    const cfg = await loadTOML('[plugins]\ncache_dir = "/custom/cache"\n');
    expect(pluginCacheRoot(cfg)).toBe("/custom/cache");
  });

  it("falls back to the OS user cache dir under nine/plugins", async () => {
    const cfg = await loadTOML("");
    const got = pluginCacheRoot(cfg);
    expect(got === "" || path.basename(got) === "plugins").toBe(true);
  });

  it("persists only when configured", async () => {
    const cfg = await loadTOML('[plugin.scanner]\npersist_cache = true\n');
    expect(pluginPersistCache(cfg, "scanner")).toBe(true);
    expect(pluginPersistCache(cfg, "other")).toBe(false);
  });
});

describe("plugin settings validation", () => {
  it.each([
    { name: "valid scalars", body: '[plugin.p.settings]\nA = "x"\nB = 1\n', wantErr: false },
    { name: "invalid key name", body: '[plugin.p.settings]\n"bad-key" = "x"\n', wantErr: true },
    { name: "key starting with digit", body: '[plugin.p.settings]\n"1KEY" = "x"\n', wantErr: true },
    { name: "reserved socket key", body: '[plugin.p.settings]\nNINE_PLUGIN_SOCKET = "/tmp/x"\n', wantErr: true },
    { name: "reserved cache key", body: '[plugin.p.settings]\nNINE_PLUGIN_CACHE_DIR = "/tmp/c"\n', wantErr: true },
    { name: "array value", body: "[plugin.p.settings]\nARR = [1, 2]\n", wantErr: true },
    { name: "inline table value", body: '[plugin.p]\nsettings = { NESTED = { a = 1 } }\n', wantErr: true },
  ])("$name", async ({ body, wantErr }) => {
    const err = await loadTOML(body).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err !== null).toBe(wantErr);
  });
});
