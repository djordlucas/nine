// Ported from internal/cli/plugins.go.
import { socketPath, type Config } from "../config/index.js";
import { canConnect, Client, type PluginStatus } from "../protocol/index.js";
import { CLI } from "./commands.js";
import { goErrText, goFprint, goFprintln, type WriteLike } from "./index.js";
import "./processes.js"; // installs dialDaemon on CLI
import { patchClass } from "../util/patch.js";

declare module "./commands.js" {
  interface CLI {
    plugins(cfg: Config): Promise<Error | null>;
  }
}

patchClass(() => CLI, "plugins", async function (this: CLI, cfg: Config): Promise<Error | null> {
  const sock = socketPath(cfg);
  if (!(await canConnect(sock))) {
    goFprintln(this.out, "no daemon running");
    return null;
  }
  let cl: Client;
  try {
    cl = await Client.connect(sock);
  } catch (e) {
    return new Error(`connect: ${goErrText(e)}`, { cause: e });
  }
  try {
    const plugins = await cl.listPlugins();
    printPlugins(this.out, plugins);
    return null;
  } catch (e) {
    return new Error(`list plugins: ${goErrText(e)}`, { cause: e });
  } finally {
    cl.close(); // defer cl.Close() //nolint:errcheck
  }
});
// printPlugins renders a plugin roster, built-ins first, then user plugins, with
// a trailing note for any that were skipped.
function printPlugins(out: WriteLike, plugins: PluginStatus[]): void {
  if (plugins.length === 0) {
    goFprintln(out, "No plugins loaded.");
    return;
  }
  let skipped = 0;
  let disabled = 0;
  for (const p of plugins) {
    if (p.loaded) {
      let tools = "";
      if (p.tools !== undefined && p.tools.length > 0) {
        tools = "  [" + p.tools.join(", ") + "]";
      }
      goFprint(out, "  ok    %-14s %-8s%s\n", p.name, p.source, tools);
      continue;
    }
    // A plugin the operator switched off is not a failure, and reading it as
    // one sends people hunting for a fault that is not there.
    if (p.disabled) {
      disabled++;
      goFprint(out, "  off   %-14s %-8s disabled in [plugins].disabled\n", p.name, p.source);
      continue;
    }
    skipped++;
    goFprint(out, "  SKIP  %-14s %-8s %s\n", p.name, p.source, p.error ?? "");
  }
  if (skipped > 0) {
    goFprint(out, "\n%d plugin(s) skipped; the daemon is running without them.\n", skipped);
  }
  if (disabled > 0) {
    goFprint(out, "\n%d plugin(s) disabled by config.\n", disabled);
  }
}
