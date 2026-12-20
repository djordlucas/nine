// Port of internal/cli/agents.go.
import { readFile, writeFile } from "node:fs/promises";

import { type Config } from "../config/index.js";
import { type AgentDefinition } from "../protocol/index.js";
import { oneLine, orDash } from "./board.js";
import { CLI } from "./commands.js";
import { goErrText, goFprint, goFprintln, asError } from "./index.js";
import "./processes.js"; // installs dialDaemon on CLI
import { patchClass } from "../util/patch.js";

declare module "./commands.js" {
  interface CLI {
    agentCommand(cfg: Config, args: string[]): Promise<Error | null>;
    agentList(cfg: Config): Promise<Error | null>;
    agentShow(cfg: Config, id: string): Promise<Error | null>;
    agentCreate(cfg: Config, name: string, flags: Record<string, string>): Promise<Error | null>;
    agentEdit(cfg: Config, id: string, flags: Record<string, string>): Promise<Error | null>;
    agentDelete(cfg: Config, id: string): Promise<Error | null>;
    agentRun(cfg: Config, id: string): Promise<Error | null>;
    agentExport(cfg: Config, id: string, outPath: string): Promise<Error | null>;
    agentImport(cfg: Config, inPath: string): Promise<Error | null>;
    agentApprove(cfg: Config, id: string): Promise<Error | null>;
  }
}

// Stored agents (adr/agents-concept.md A5): `nine agent …` composes, inspects,
// changes, removes and runs the agent definitions the daemon stores. The web UI
// and POST /api/v1/agents are clients of the same wire verbs.

const agentUsage = "usage: nine agent [list | show <id> | create <name> [--role R] [--skill S]... [--self-model JSON] [--reflection JSON] | edit <id> [--name N] [--role R] [--skill S]... [--self-model JSON] [--reflection JSON] | delete <id> | run <id> | export <id> <path> | import <path> | approve <id>]";

// agentCommand runs `nine agent …`; with no subcommand it lists.
patchClass(() => CLI, "agentCommand", async function (this: CLI, cfg: Config, args: string[]): Promise<Error | null> {
  if (args.length === 0 || args[0] === "list") {
    return this.agentList(cfg);
  }
  switch (args[0]) {
    case "show":
      if (args.length < 2) {
        return new Error(agentUsage);
      }
      return this.agentShow(cfg, args[1]!);
    case "create":
      if (args.length < 2) {
        return new Error("usage: nine agent create <name> [--role R] [--skill S, ...]");
      }
      {
        const [flags, err] = agentFlags(args.slice(2));
        if (err !== null) {
          return err;
        }
        return this.agentCreate(cfg, args[1]!, flags);
      }
    case "edit":
      if (args.length < 2) {
        return new Error(agentUsage);
      }
      {
        const [flags, err] = agentFlags(args.slice(2));
        if (err !== null) {
          return err;
        }
        if (Object.keys(flags).length === 0) {
          return new Error("nothing to edit: pass --name/--role/--skill/--self-model/--reflection");
        }
        return this.agentEdit(cfg, args[1]!, flags);
      }
    case "delete":
      if (args.length < 2) {
        return new Error("usage: nine agent delete <id>");
      }
      return this.agentDelete(cfg, args[1]!);
    case "run":
      if (args.length < 2) {
        return new Error("usage: nine agent run <id>");
      }
      return this.agentRun(cfg, args[1]!);
    case "export":
      if (args.length < 3) {
        return new Error("usage: nine agent export <id> <path>");
      }
      return this.agentExport(cfg, args[1]!, args[2]!);
    case "import":
      if (args.length < 2) {
        return new Error("usage: nine agent import <path>");
      }
      return this.agentImport(cfg, args[1]!);
    case "approve":
      if (args.length < 2) {
        return new Error("usage: nine agent approve <id>");
      }
      return this.agentApprove(cfg, args[1]!);
  }
  return new Error(agentUsage);
});

// agentFlags parses the --key value flags an agent create/edit takes; --skill
// may repeat and collects into "skills" as a JSON array.
function agentFlags(rest: string[]): [Record<string, string>, Error | null] {
  const flags: Record<string, string> = {};
  const skills: string[] = [];
  while (rest.length > 0) {
    const a = rest[0]!;
    rest = rest.slice(1);
    switch (a) {
      case "--name":
      case "--role":
      case "--self-model":
      case "--reflection":
        if (rest.length === 0) {
          return [{}, new Error(`${a} needs a value`)];
        }
        flags[a.slice(2)] = rest[0]!;
        rest = rest.slice(1);
        break;
      case "--skill":
        if (rest.length === 0) {
          return [{}, new Error("--skill needs a value")];
        }
        skills.push(rest[0]!);
        rest = rest.slice(1);
        break;
      default:
        return [{}, new Error(`unknown flag ${JSON.stringify(a)}`)];
    }
  }
  if (skills.length > 0) {
    flags["skills"] = JSON.stringify(skills);
  }
  return [flags, null];
}

// AgentList prints the stored agent definitions.
patchClass(() => CLI, "agentList", async function (this: CLI, cfg: Config): Promise<Error | null> {
  const [cl, done, err] = await this.dialDaemon(cfg);
  if (err !== null || cl === null) {
    return err;
  }
  try {
    const agents = await cl.agentList();
    if (agents.length === 0) {
      goFprintln(this.out, "No agents. Compose one with `nine agent create <name>`.");
      return null;
    }
    let idW = "ID".length;
    let nameW = "NAME".length;
    for (const a of agents) {
      idW = Math.max(idW, a.id.length);
      nameW = Math.max(nameW, oneLine(a.definition.name).length);
    }
    goFprint(this.out, "%-*s %-*s %-12s %s\n", idW, "ID", nameW, "NAME", "ROLE", "VERSION");
    for (const a of agents) {
      goFprint(this.out, "%-*s %-*s %-12s %d\n",
        idW, a.id, nameW, oneLine(a.definition.name), orDash(a.definition.role ?? ""), a.version);
    }
    return null;
  } catch (e) {
    return new Error(`list agents: ${goErrText(e)}`, { cause: e });
  } finally {
    done();
  }
});

// AgentShow prints one agent definition in full, as JSON.
patchClass(() => CLI, "agentShow", async function (this: CLI, cfg: Config, id: string): Promise<Error | null> {
  const [cl, done, err] = await this.dialDaemon(cfg);
  if (err !== null || cl === null) {
    return err;
  }
  try {
    const a = await cl.agentGet(id);
    goFprintln(this.out, JSON.stringify(a, null, 2)); // json.MarshalIndent(a, "", "  ")
    return null;
  } finally {
    done();
  }
});

// AgentCreate composes a stored agent definition.
patchClass(() => CLI, "agentCreate", async function (this: CLI, cfg: Config, name: string, flags: Record<string, string>): Promise<Error | null> {
  const [cl, done, err] = await this.dialDaemon(cfg);
  if (err !== null || cl === null) {
    return err;
  }
  try {
    const def: AgentDefinition = { name };
    if (flags["role"] !== undefined) {
      def.role = flags["role"];
    }
    if (flags["skills"] !== undefined) {
      try {
        def.skills = JSON.parse(flags["skills"]) as string[];
      } catch (e) {
        return new Error(`--skill list is not valid JSON: ${goErrText(e)}`, { cause: e });
      }
    }
    // Go assigns json.RawMessage here, which does not validate; the TS port
    // parses to `unknown` at this point, so a malformed value fails here
    // instead of at request-marshal time.
    if (flags["self_model"] !== undefined) {
      def.self_model = JSON.parse(flags["self_model"]) as unknown;
    }
    if (flags["reflection"] !== undefined) {
      def.reflection = JSON.parse(flags["reflection"]) as unknown;
    }
    let a;
    try {
      a = await cl.agentCreate(def);
    } catch (e) {
      return new Error(`create agent: ${goErrText(e)}`, { cause: e });
    }
    goFprint(this.out, "created agent %s (%s) at version %d\n", a.id, a.definition.name, a.version);
    return null;
  } catch (e) {
    return asError(e); // JSON.parse of --self-model/--reflection (Go defers this to marshal time)
  } finally {
    done();
  }
});

// AgentEdit patches one stored agent definition.
patchClass(() => CLI, "agentEdit", async function (this: CLI, cfg: Config, id: string, flags: Record<string, string>): Promise<Error | null> {
  const [cl, done, err] = await this.dialDaemon(cfg);
  if (err !== null || cl === null) {
    return err;
  }
  try {
    const patch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(flags)) {
      switch (k) {
        case "name":
        case "role":
          patch[k] = v;
          break;
        case "skills":
        case "self_model":
        case "reflection": {
          let raw: unknown;
          try {
            raw = JSON.parse(v); // json.Unmarshal into json.RawMessage validates
          } catch (e) {
            return new Error(`--${k} is not valid JSON: ${goErrText(e)}`, { cause: e });
          }
          patch[k] = raw;
          break;
        }
      }
    }
    const a = await cl.agentUpdate(id, patch);
    goFprint(this.out, "updated agent %s (%s) to version %d\n", a.id, a.definition.name, a.version);
    return null;
  } catch (e) {
    return new Error(`update agent: ${goErrText(e)}`, { cause: e });
  } finally {
    done();
  }
});

// AgentDelete removes one stored agent definition and its versions.
patchClass(() => CLI, "agentDelete", async function (this: CLI, cfg: Config, id: string): Promise<Error | null> {
  const [cl, done, err] = await this.dialDaemon(cfg);
  if (err !== null || cl === null) {
    return err;
  }
  try {
    await cl.agentDelete(id);
    goFprint(this.out, "deleted agent %s\n", id);
    return null;
  } catch (e) {
    return new Error(`delete agent: ${goErrText(e)}`, { cause: e });
  } finally {
    done();
  }
});

// AgentExport writes an agent's bundle tar to path.
patchClass(() => CLI, "agentExport", async function (this: CLI, cfg: Config, id: string, outPath: string): Promise<Error | null> {
  const [cl, done, err] = await this.dialDaemon(cfg);
  if (err !== null || cl === null) {
    return err;
  }
  try {
    const res = await cl.agentExport(id);
    let tarBytes: Buffer;
    try {
      tarBytes = Buffer.from(res.tar_base64, "base64"); // base64.StdEncoding.DecodeString
    } catch (e) {
      return new Error(`decode bundle: ${goErrText(e)}`, { cause: e });
    }
    try {
      await writeFile(outPath, tarBytes, { mode: 0o644 });
    } catch (e) {
      return new Error(`write ${outPath}: ${goErrText(e)}`, { cause: e });
    }
    goFprint(this.out, "exported agent %s to %s (%d bytes)\n", id, outPath, tarBytes.length);
    return null;
  } catch (e) {
    return new Error(`export agent: ${goErrText(e)}`, { cause: e });
  } finally {
    done();
  }
});

// AgentImport imports a bundle tar from path; the agent lands staged until
// `nine agent approve` (adr/agents-concept.md Q30).
patchClass(() => CLI, "agentImport", async function (this: CLI, cfg: Config, inPath: string): Promise<Error | null> {
  const [cl, done, err] = await this.dialDaemon(cfg);
  if (err !== null || cl === null) {
    return err;
  }
  try {
    let tarBytes: Uint8Array;
    try {
      tarBytes = new Uint8Array(await readFile(inPath));
    } catch (e) {
      return new Error(`read ${inPath}: ${goErrText(e)}`, { cause: e });
    }
    const a = await cl.agentImport(tarBytes);
    goFprint(this.out, "imported agent %s (%s) as staged; approve with `nine agent approve %s`\n",
      a.id, a.definition.name, a.id);
    return null;
  } catch (e) {
    return new Error(`import agent: ${goErrText(e)}`, { cause: e });
  } finally {
    done();
  }
});

// AgentApprove approves a staged (imported) agent.
patchClass(() => CLI, "agentApprove", async function (this: CLI, cfg: Config, id: string): Promise<Error | null> {
  const [cl, done, err] = await this.dialDaemon(cfg);
  if (err !== null || cl === null) {
    return err;
  }
  try {
    const a = await cl.agentApprove(id);
    goFprint(this.out, "approved agent %s (%s) — status %s\n", a.id, a.definition.name, a.status);
    return null;
  } catch (e) {
    return new Error(`approve agent: ${goErrText(e)}`, { cause: e });
  } finally {
    done();
  }
});

// AgentRun starts a conversation from a stored agent and prints its id.
patchClass(() => CLI, "agentRun", async function (this: CLI, cfg: Config, id: string): Promise<Error | null> {
  const [cl, done, err] = await this.dialDaemon(cfg);
  if (err !== null || cl === null) {
    return err;
  }
  try {
    const res = await cl.agentRun(id, true);
    const role = res.role !== undefined && res.role !== "" ? res.role : "(default)";
    goFprint(this.out, "agent %s is running as conversation %s (role %s)\n", res.agent_id, res.conversation_id, role);
    return null;
  } catch (e) {
    return new Error(`run agent: ${goErrText(e)}`, { cause: e });
  } finally {
    done();
  }
});
