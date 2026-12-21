import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  newManager,
  probeAny,
  probeTransport,
  TransportHTTP,
  type Manager,
} from "./manager.js";
import type { UserPluginStatus } from "./manager.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../dist/plugin/testplugin/main.js",
);

// The manager spawns binary paths directly, so tests use an executable wrapper
// named like the Go fixture binary.
function buildTestplugin(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-userplugins-"));
  const bin = path.join(dir, "testplugin");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 });
  return bin;
}

const bins: string[] = [];
const managers: Manager[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) {
    await m.stopAll().catch(() => {});
  }
  for (const b of bins.splice(0)) rmSync(b, { recursive: true, force: true });
});

// seedManifest writes a `<name>.toml` sidecar in dir pointing at binPath.
function seedManifest(dir: string, name: string, binPath: string): void {
  const content = `name = ${JSON.stringify(name)}\nentrypoint = ${JSON.stringify(binPath)}\n`;
  writeFileSync(path.join(dir, name + ".toml"), content, { mode: 0o644 });
}

function statusByName(sts: UserPluginStatus[], name: string): UserPluginStatus | undefined {
  return sts.find((s) => s.name === name);
}

describe("user plugins", () => {
  it("probe accepts a valid plugin", async () => {
    const bin = buildTestplugin();
    bins.push(path.dirname(bin));
    const desc = await probeTransport(bin, TransportHTTP);
    expect(desc.tools.some((t) => t.name === "echo")).toBe(true);
  });

  it("probe rejects a non-plugin", async () => {
    // A binary that runs but never answers the MCP handshake is not a plugin.
    await expect(probeAny("/usr/bin/true")).rejects.toThrow();
  });

  it("loads from a manifest and is marked user", async () => {
    const bin = buildTestplugin();
    bins.push(path.dirname(bin));
    const dir = mkdtempSync(path.join(os.tmpdir(), "nine-userdir-"));
    bins.push(path.join(dir, "x"));
    seedManifest(dir, "weather", bin);

    const m = newManager("");
    managers.push(m);
    await m.loadUserPlugins(dir);

    const st = statusByName(await m.userStatus(), "weather");
    expect(st, "weather not in UserStatus").toBeTruthy();
    expect(st!.loaded, st!.error).toBe(true);

    const found = (await m.running()).find((p) => p.name === path.basename(bin));
    expect(found, "user plugin not in running()").toBeTruthy();
    expect(found!.user).toBe(true);
  });

  // A user plugin's spawn environment includes the operator settings resolved
  // by the manager's env provider (docs/plugin-capabilities.md §3).
  it("receives settings env", async () => {
    const bin = buildTestplugin();
    bins.push(path.dirname(bin));
    const dir = mkdtempSync(path.join(os.tmpdir(), "nine-userdir-"));
    bins.push(path.join(dir, "x"));
    seedManifest(dir, "weather", bin);
    const dumpRoot = mkdtempSync(path.join(os.tmpdir(), "nine-dump-"));
    bins.push(dumpRoot);
    const dump = path.join(dumpRoot, "env.txt");

    const m = newManager("");
    managers.push(m);
    await m.setPluginEnv((name: string) =>
      name === "weather" ? ["NINE_TEST_ENV_DUMP=" + dump, "WEATHER_API_KEY=sk-xyz"] : [],
    );
    await m.loadUserPlugins(dir);

    const data = readFileSync(dump, "utf8");
    expect(data).toContain("WEATHER_API_KEY=sk-xyz");
  });

  it("skips a colliding plugin with a reason", async () => {
    const bin = buildTestplugin();
    bins.push(path.dirname(bin));

    const m = newManager("");
    managers.push(m);
    // Start one copy as an already-running plugin owning "echo".
    const p = await m.start(bin);
    try {
      const dir = mkdtempSync(path.join(os.tmpdir(), "nine-userdir-"));
      bins.push(path.join(dir, "x"));
      seedManifest(dir, "dupe", bin); // same binary → same tool "echo"
      await m.loadUserPlugins(dir);

      const st = statusByName(await m.userStatus(), "dupe");
      expect(st, "dupe not in UserStatus").toBeTruthy();
      expect(st!.loaded).toBe(false);
      expect(st!.error ?? "").not.toBe("");
    } finally {
      await m.stop(p).catch(() => {});
    }
  });

  it("reload removes a plugin whose manifest went away", async () => {
    const bin = buildTestplugin();
    bins.push(path.dirname(bin));
    const dir = mkdtempSync(path.join(os.tmpdir(), "nine-userdir-"));
    bins.push(path.join(dir, "x"));
    seedManifest(dir, "weather", bin);

    const m = newManager("");
    managers.push(m);
    await m.loadUserPlugins(dir);
    expect(await m.running()).toHaveLength(1);

    // Remove the manifest and reload: the plugin is stopped and gone.
    unlinkSync(path.join(dir, "weather.toml"));
    await m.reloadUserPlugins();
    expect(await m.running()).toHaveLength(0);
    const st = statusByName(await m.userStatus(), "weather");
    expect(st?.loaded ?? false).toBe(false);
  });

  // installFiles builds the file set for installing the testplugin fixture
  // under name, with a relative entrypoint.
  function installFiles(name: string, bin: string): Record<string, Uint8Array> {
    const raw = readFileSync(bin);
    return {
      [name + ".toml"]: Buffer.from(
        `name = ${JSON.stringify(name)}\nentrypoint = ${JSON.stringify("./" + name + "-bin")}\n`,
        "utf8",
      ),
      [name + "-bin"]: new Uint8Array(raw),
    };
  }

  // The runtime install (adr/agents-concept.md A7, Q19/Q20): files land in the
  // user dir, pass the probe + collision vetting and the post-start health
  // gate, and load on the spot.
  it("installs and loads on the spot", async () => {
    const bin = buildTestplugin();
    bins.push(path.dirname(bin));
    const dir = mkdtempSync(path.join(os.tmpdir(), "nine-userdir-"));
    bins.push(path.join(dir, "x"));
    const m = newManager("");
    managers.push(m);
    await m.loadUserPlugins(dir); // empty dir: nothing running

    const name = await m.installUserPlugin(installFiles("weather", bin));
    expect(name).toBe("weather");

    const st = statusByName(await m.userStatus(), "weather");
    expect(st?.loaded, st?.error).toBe(true);
    // The files are in place and the plugin runs.
    expect(existsSync(path.join(dir, "weather.toml"))).toBe(true);
    const found = (await m.running()).find(
      // The running plugin is named after its binary, not the manifest.
      (p) => p.user && p.name === "weather-bin",
    );
    expect(found, "weather not running after install").toBeTruthy();
  });

  // Each guard refuses before anything lands in the user dir — unsafe path,
  // missing manifest, disabled name, existing file, non-MCP binary, and a
  // tool collision with an already-running plugin.
  it("refuses invalid installs and leaves nothing behind", async () => {
    const bin = buildTestplugin();
    bins.push(path.dirname(bin));
    const dir = mkdtempSync(path.join(os.tmpdir(), "nine-userdir-"));
    bins.push(path.join(dir, "x"));
    const m = newManager("");
    managers.push(m);
    await m.loadUserPlugins(dir);

    // A first plugin loads, owning the testplugin's tools.
    await m.installUserPlugin(installFiles("first", bin));

    const enc = (s: string) => Buffer.from(s, "utf8");
    const cases: Array<[string, Record<string, Uint8Array>, string]> = [
      ["unsafe path", { "../evil.toml": enc('name="x"\nentrypoint="./b"\n') }, "unsafe path"],
      ["no manifest", { bin: enc("x") }, "manifest"],
      ["two manifests", { "a.toml": enc("x"), "b.toml": enc("x") }, "one manifest"],
      ["existing file", { "first.toml": enc("x"), "other-bin": enc("x") }, "already exists"],
      [
        "not an mcp plugin",
        {
          "bad.toml": enc('name = "bad"\nentrypoint = "./bad-bin"\n'),
          "bad-bin": enc("#!/bin/sh\nexit 0\n"),
        },
        "not a valid MCP plugin",
      ],
      ["tool collision", installFiles("second", bin), "already provided by"],
    ];
    for (const [name, files, want] of cases) {
      const err = (await m.installUserPlugin(files).then(
        () => null,
        (e: unknown) => e,
      )) as Error | null;
      expect(err, name).not.toBeNull();
      expect(err!.message, name).toContain(want);
    }

    // Disabled by config: refused before any file is written.
    await m.setDisabled(["off"]);
    const disErr = (await m.installUserPlugin(installFiles("off", bin)).then(
      () => null,
      (e: unknown) => e,
    )) as Error | null;
    expect(disErr).not.toBeNull();
    expect(disErr!.message).toContain("disabled");

    // A refused install leaves nothing behind: only the first plugin's files.
    for (const e of readdirSync(dir)) {
      expect(
        e.startsWith(".install-") || e === "second.toml" || e === "bad.toml" || e === "off.toml",
        `refused install left ${e} behind`,
      ).toBe(false);
    }
  });
});
