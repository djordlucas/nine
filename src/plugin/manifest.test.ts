import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverPlugins, loadManifest } from "./manifest.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "nine-manifest-"));
  dirs.push(d);
  return d;
}
function write(file: string, content: string): string {
  writeFileSync(file, content, { mode: 0o644 });
  return file;
}

describe("loadManifest", () => {
  it.each([
    ["valid", 'name = "weather"\nentrypoint = "./weather"\n', false],
    ["missing name", 'entrypoint = "./weather"\n', true],
    ["missing entrypoint", 'name = "weather"\n', true],
    ["unknown key", 'name = "weather"\nentrypoint = "./weather"\nfoo = 1\n', true],
    ["bad toml", "name = \n", true],
  ])("%s", async (name, content, wantErr) => {
    const dir = tmp();
    const manifest = write(path.join(dir, "m.toml"), content);
    const err = await loadManifest(manifest).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err !== null, name).toBe(wantErr);
  });
});

describe("discoverPlugins", () => {
  it("pairs manifests with binaries and reports the broken ones", async () => {
    const dir = tmp();

    // A well-formed plugin: manifest + a present (non-executed) binary.
    write(path.join(dir, "weather.toml"), 'name = "weather"\nentrypoint = "./weather"\n');
    write(path.join(dir, "weather"), "#!/bin/sh\n");

    // A manifest whose binary is absent.
    write(path.join(dir, "ghost.toml"), 'name = "ghost"\nentrypoint = "./ghost"\n');

    // A malformed manifest.
    write(path.join(dir, "broken.toml"), "name = \n");

    // A non-manifest file that must be ignored.
    write(path.join(dir, "notes.txt"), "ignore me");

    const got = await discoverPlugins(dir);
    expect(got).toHaveLength(3);
    expect(got.map((d) => d.name)).toEqual(["broken", "ghost", "weather"]);

    const byName = new Map(got.map((d) => [d.name, d]));
    expect(byName.get("broken")!.err).not.toBeNull();
    expect(byName.get("ghost")!.err).not.toBeNull();
    expect(byName.get("weather")!.err).toBeNull();
    expect(byName.get("weather")!.binaryPath).toBe(path.join(dir, "weather"));
  });

  it("yields nothing for an empty or absent dir", async () => {
    expect(await discoverPlugins("")).toEqual([]);
    expect(await discoverPlugins(path.join(tmp(), "does-not-exist"))).toEqual([]);
  });
});

describe("loadManifest wasm", () => {
  it("accepts wasm manifests and rejects the invalid ones", async () => {
    const dir = tmp();
    write(path.join(dir, "plug.wasm"), "wasm-bytes");

    // wasm artifact instead of entrypoint
    const a = await loadManifest(write(path.join(dir, "a.toml"), 'name="a"\nwasm="./plug.wasm"\n'));
    expect(a.wasm).toBe("./plug.wasm");
    expect(a.format).toBe("wasip1");

    // explicit wasip2
    const b = await loadManifest(
      write(path.join(dir, "b.toml"), 'name="b"\nwasm="./plug.wasm"\nformat="wasip2"\n'),
    );
    expect(b.format).toBe("wasip2");

    // both entrypoint and wasm is an error
    await expect(
      loadManifest(write(path.join(dir, "c.toml"), 'name="c"\nentrypoint="./a"\nwasm="./plug.wasm"\n')),
    ).rejects.toThrow();

    // neither is an error
    await expect(loadManifest(write(path.join(dir, "d.toml"), 'name="d"\n'))).rejects.toThrow();

    // bad format
    await expect(
      loadManifest(write(path.join(dir, "e.toml"), 'name="e"\nwasm="./plug.wasm"\nformat="wasip3"\n')),
    ).rejects.toThrow();
  });
});
