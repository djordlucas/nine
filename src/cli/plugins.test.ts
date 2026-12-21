import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLI } from "./commands.js";
import "./plugins.js"; // installs pluginValidate on CLI
import type { Config } from "../config/index.js";

const cfg = { plugins: { user_dir: "" } } as unknown as Config;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "nine-plugins-"));
  dirs.push(d);
  return d;
}
function writeTOML(dir: string, name: string, content: string): void {
  writeFileSync(path.join(dir, name), content, { mode: 0o644 });
}

function newCLI(): { c: CLI; out: () => string } {
  let s = "";
  const c = new CLI({
    out: { write: (x: string | Uint8Array) => { s += x; } },
    err: { write: () => {} },
  });
  return { c, out: () => s };
}

describe("nine plugin validate", () => {
  it("errors when no path is given and user_dir is unset", async () => {
    const { c } = newCLI();
    const err = await c.pluginValidate(cfg, "");
    expect(err).not.toBeNull();
    expect(err!.message).toContain("user_dir");
  });

  it("reports bad manifests without executing anything", async () => {
    const dir = tmp();
    // A malformed manifest and a manifest whose binary is missing — both are
    // reported as failures without executing anything.
    writeTOML(dir, "broken.toml", "name = \n");
    writeTOML(dir, "ghost.toml", 'name = "ghost"\nentrypoint = "./ghost"\n');

    const { c, out } = newCLI();
    const err = await c.pluginValidate(cfg, dir);
    expect(err).not.toBeNull();
    const s = out();
    expect(s).toContain("2 manifest(s) checked, 2 invalid");
    expect(s).toContain("still starts without them");
  });

  it("handles an empty dir", async () => {
    const dir = tmp();
    const { c, out } = newCLI();
    expect(await c.pluginValidate(cfg, dir)).toBeNull();
    expect(out()).toContain("No plugin manifests found");
  });
});
