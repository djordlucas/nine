import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { newManager, probeTransport, TransportHTTP, type Manager, type Plugin } from "./manager.js";

const testplugin = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../dist/plugin/testplugin/main.js",
);

// readEnvDump parses the KEY=VALUE lines the testplugin writes to
// NINE_TEST_ENV_DUMP into the plugin's spawn environment.
function readEnvDump(dump: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of readFileSync(dump, "utf8").split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) env[line.slice(0, i)] = line.slice(i + 1);
  }
  return env;
}

function tmp(): string {
  return mkdtempSync(path.join(os.tmpdir(), "nine-cache-"));
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("plugin cache dirs", () => {
  // An ephemeral cache dir is created under the root, handed over via env with
  // PERSISTENT=0, and removed when the plugin stops.
  it("ephemeral dir: created, PERSISTENT=0, removed on stop", async () => {
    const root = tmp();
    const dumpRoot = tmp();
    const dump = path.join(dumpRoot, "env.txt");

    const m = newManager("");
    await m.setCacheConfig(root, () => false);

    const p = await m.start(testplugin, "NINE_TEST_ENV_DUMP=" + dump);

    const env = readEnvDump(dump);
    const dir = env["NINE_PLUGIN_CACHE_DIR"] ?? "";
    expect(dir).not.toBe("");
    expect(path.dirname(dir)).toBe(root);
    expect(env["NINE_PLUGIN_CACHE_PERSISTENT"]).toBe("0");
    expect(existsSync(dir)).toBe(true);

    expect(await m.stop(p)).toBeNull();
    expect(existsSync(dir)).toBe(false);
  });

  // A persistent cache dir is <root>/<name>, reported PERSISTENT=1, and
  // survives the plugin stopping.
  it("persistent dir: <root>/<name>, PERSISTENT=1, survives stop", async () => {
    const root = tmp();
    const dumpRoot = tmp();
    const dump = path.join(dumpRoot, "env.txt");

    const m = newManager("");
    await m.setCacheConfig(root, () => true);

    const p = await m.start(testplugin, "NINE_TEST_ENV_DUMP=" + dump);

    const env = readEnvDump(dump);
    expect(env["NINE_PLUGIN_CACHE_DIR"]).toBe(path.join(root, path.basename(testplugin)));
    expect(env["NINE_PLUGIN_CACHE_PERSISTENT"]).toBe("1");

    expect(await m.stop(p)).toBeNull();
    expect(existsSync(path.join(root, path.basename(testplugin)))).toBe(true);
  });

  // With no cache root configured, no cache env is handed over at all.
  it("no cache env when unconfigured", async () => {
    const dumpRoot = tmp();
    const dump = path.join(dumpRoot, "env.txt");

    const m = newManager("");
    const p = await m.start(testplugin, "NINE_TEST_ENV_DUMP=" + dump);
    try {
      expect("NINE_PLUGIN_CACHE_DIR" in readEnvDump(dump)).toBe(false);
    } finally {
      await m.stop(p);
    }
  });

  // The boot sweep reclaims leftover ephemeral dirs and leaves persistent ones.
  it("sweep reclaims ephemeral leftovers only", async () => {
    const root = tmp();
    const ephemeral = ["browser.deadbeef", "files.12345678"];
    const persistent = ["scanner", "browser"];
    for (const d of [...ephemeral, ...persistent]) {
      mkdirSync(path.join(root, d, "keep", "deeper"), { recursive: true });
    }

    const m = newManager("");
    await m.setCacheConfig(root, () => false);
    await m.sweepCache();

    for (const d of ephemeral) {
      expect(existsSync(path.join(root, d)), d).toBe(false);
    }
    for (const d of persistent) {
      expect(existsSync(path.join(root, d)), d).toBe(true);
    }
  });

  // sweepCache is a safe no-op when no cache root is set or the root is absent.
  it("sweep is a no-op without a root or with an absent root", async () => {
    await newManager("").sweepCache(); // unconfigured: must not throw

    const m = newManager("");
    await m.setCacheConfig(path.join(tmp(), "does-not-exist"), () => true);
    await m.sweepCache(); // missing root: must not throw
  });

  // Probe hands over a throwaway ephemeral cache dir and removes it with the
  // process, whatever persist_cache would say.
  it("probe uses an ephemeral cache dir and removes it", async () => {
    const dumpRoot = tmp();
    const dump = path.join(dumpRoot, "env.txt");

    await probeTransport(testplugin, TransportHTTP, "NINE_TEST_ENV_DUMP=" + dump);
    const env = readEnvDump(dump);
    const dir = env["NINE_PLUGIN_CACHE_DIR"] ?? "";
    expect(dir).not.toBe("");
    expect(env["NINE_PLUGIN_CACHE_PERSISTENT"]).toBe("0");
    expect(existsSync(dir)).toBe(false);
  });
});
