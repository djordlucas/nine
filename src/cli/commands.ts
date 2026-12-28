// Ported from internal/cli/commands.go — the CLI type and the top-level Run
// dispatcher. Each subcommand is a method on CLI so output destinations and the
// daemon binary path are injectable for testing.
//
// The subcommands that live in sibling files (help.go, sessions.go, board.go,
// processes.go, agents.go, grants.go, skills.go, plugins.go, mcp.go,
// backup.go, restore.go, topics.go) hang on this class by interface merging +
// prototype assignment (the memory/db.ts Store pattern). The merged interface
// below declares every one of them so Run can call them while those files are
// still being ported by a concurrent agent (their files assign
// CLI.prototype.<method>).
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { type Config, databasePath, socketPath } from "../config/index.js";
import type { Report } from "../context/index.js";
import { errorMessage, open, openReadOnly, type Store } from "../memory/db.js";
import "../memory/events.js"; // installs Store.prototype.sessionEventsByAgent / sessionAgents
import type { SessionEvent } from "../memory/events.js";
import "../memory/user_notifications.js"; // installs userNotificationList / userNotificationMarkSeen
import "../memory/workflows.js"; // installs workflowFail
import * as protocol from "../protocol/index.js";
import {
  fprintf,
  fprintln,
  printContextReport,
  printGoals,
  printNotifications,
  printReflections,
  printStatus,
  printWorkflows,
  type Writer,
} from "./output.js";

// Reader is the Go io.Reader interactive input comes from (process.stdin).
export interface Reader {
  read(size?: number): string | Uint8Array | null;
}

// CLI executes nine client commands, writing output to out/err and reading
// interactive input from in. Fields are camelCase (internal struct, not wire).
export class CLI {
  out: Writer;
  err: Writer;
  in: Reader;
  binary: string; // path to the nine binary, used to auto-start the daemon

  // version is the release version, printed by `nine version`. Set by the caller.
  version = "";

  // startDaemon launches the daemon process. Set by the caller.
  startDaemon?: () => void | Promise<void>;
  // startAPI launches the API server process. Set by the caller.
  startAPI?: () => void | Promise<void>;

  constructor(
    init?: Partial<Pick<CLI, "out" | "err" | "in" | "binary" | "version" | "startDaemon" | "startAPI">>,
  ) {
    this.out = init?.out ?? process.stdout;
    this.err = init?.err ?? process.stderr;
    this.in = init?.in ?? process.stdin;
    this.binary = init?.binary ?? "";
    if (init?.version !== undefined) this.version = init.version;
    if (init?.startDaemon !== undefined) this.startDaemon = init.startDaemon;
    if (init?.startAPI !== undefined) this.startAPI = init.startAPI;
  }

  // Run dispatches args to the appropriate subcommand. An empty args slice
  // prints the usage, which points to the web UI for conversations. Returns a
  // non-nil error on failure or unknown command.
  async run(args: string[], cfg: Config): Promise<Error | null> {
    if (args.length === 0) {
      return this.help();
    }

    switch (args[0]) {
      case "help":
      case "--help":
      case "-h":
        return this.help();
      case "docs":
        return this.docs(topicArg(args));
      case "spec":
        return this.spec(topicArg(args));
      case "version":
      case "--version":
      case "-v": {
        let v = this.version;
        if (v === "") v = "dev";
        fprintln(this.out, v);
        return null;
      }
      case "daemon":
        if (this.startDaemon) await this.startDaemon();
        return null;
      case "api":
        if (args.length < 2) {
          return new Error("usage: nine api <serve|status|stop>");
        }
        switch (args[1]) {
          case "serve":
            return this.apiServe(cfg, args.slice(2));
          case "status":
            return this.apiStatus(cfg);
          case "stop":
            return this.apiStop(cfg);
          default:
            return new Error(`unknown api command: ${args[1]}`);
        }
      case "goals":
        return this.goals(cfg);
      case "reflections": {
        let agentID = "";
        if (args.length > 1) agentID = args[1]!;
        return this.reflections(cfg, agentID);
      }
      case "notifications": {
        const all = args.length > 1 && args[1] === "--all";
        return this.notifications(cfg, all);
      }
      case "grants":
        if (args.length < 2) {
          return this.grants(cfg, false);
        }
        switch (args[1]) {
          case "list":
            return this.grants(cfg, args.length > 2 && args[2] === "--all");
          case "approve":
          case "deny":
          case "revoke": {
            let id = "";
            if (args.length > 2) id = args[2]!;
            return this.grantsDecide(cfg, args[1]!, id);
          }
          case "workspace": {
            let action = "";
            let agentID = "";
            if (args.length > 2) action = args[2]!;
            if (args.length > 3) agentID = args[3]!;
            return this.grantsWorkspace(cfg, action, agentID);
          }
          default:
            return new Error("usage: nine grants [list [--all]|approve <id>|deny <id>|revoke <id>|workspace grant|deny|revoke <agent-id>]");
        }
      case "workflows":
        return this.workflows(cfg);
      case "workflow":
        if (args.length < 2) {
          return new Error("usage: nine workflow <stop|fail> [id|--all]");
        }
        switch (args[1]) {
          case "stop":
            if (args.length < 3) {
              return new Error("usage: nine workflow stop <id>");
            }
            return this.workflowStop(cfg, args[2]!);
          case "fail": {
            if (args.length < 3) {
              return new Error("usage: nine workflow fail <id|--all>");
            }
            const all = args[2] === "--all";
            const id = all ? "" : args[2]!;
            return this.workflowFail(cfg, id, all);
          }
          default:
            return new Error(`unknown workflow command: ${args[1]}`);
        }
      case "send": {
        // Non-interactive one-shot turn, for scripting and verification.
        // Usage: nine send [--id <agent-id>] <message...>
        let rest = args.slice(1);
        let id = "";
        if (rest.length >= 2 && rest[0] === "--id") {
          id = rest[1]!;
          rest = rest.slice(2);
        }
        if (rest.length === 0) {
          return new Error("usage: nine send [--id <agent-id>] <message>");
        }
        return this.send(cfg, id, rest.join(" "));
      }
      case "skills":
        if (args.length < 2 || args[1] !== "validate") {
          return new Error("usage: nine skills validate [path]");
        }
        return this.skillValidate(cfg, args.length > 2 ? args[2]! : "");
      case "plugins":
        if (args.length > 1) {
          if (args[1] === "reload") {
            return this.pluginsReload(cfg);
          }
          return new Error("usage: nine plugins [reload]");
        }
        return this.plugins(cfg);
      case "tools":
        return new Error(
          "the sandboxed-tool tier is removed (adr/modular_nine.md §9.10); use `nine plugins` for the plugin roster and `nine tool call <name>` to call a tool",
        );
      case "mcp":
        if (args.length > 1 && args[1] === "export") {
          return this.mcpExport(cfg);
        }
        return new Error(mcpUsage);
      case "process":
      case "processes":
        return this.processCommand(cfg, args.slice(1));
      case "board":
        return this.boardCommand(cfg, args.slice(1));
      case "agent":
      case "agents":
        return this.agentCommand(cfg, args.slice(1));
      case "tool": {
        if (args.length < 2) {
          return new Error(toolUsage);
        }
        switch (args[1]) {
          case "validate":
            return new Error(
              "`nine tool validate` validated model-written tools, a tier removed in adr/modular_nine.md §9.10; use `nine plugin validate` to vet an MCP plugin",
            );
          case "status":
          case "logs":
            return new Error(`\`nine tool ${args[1]}\` is now \`nine process show <id> [-n N]\``);
          case "stop":
          case "start":
            return new Error(`\`nine tool ${args[1]}\` is now \`nine process ${args[1]} <id>\``);
          case "call": {
            if (args.length < 3) {
              return new Error("usage: nine tool call <name> ['<json>'] [--live-state]");
            }
            const [argsJSON, live] = toolCallArgs(args.slice(3));
            return this.toolCall(cfg, args[2]!, argsJSON, live);
          }
        }
        return new Error(toolUsage);
      }
      case "plugin":
        // `plugin serve` never reaches here: it is the daemon's entry point for a
        // built-in plugin child, and cmd/nine/main.go dispatches it before the
        // config or this CLI is built, so a plugin process holds no StartDaemon
        // (spec/contracts/plugin.md R-PLUG.13).
        if (args.length < 2) {
          return new Error("usage: nine plugin validate [path] | install <dir|file|url>");
        }
        switch (args[1]) {
          case "validate":
            return this.pluginValidate(cfg, args.length > 2 ? args[2]! : "");
          case "install":
            if (args.length < 3) {
              return new Error("usage: nine plugin install <dir|file|url>");
            }
            return this.pluginInstall(cfg, args[2]!);
        }
        return new Error("usage: nine plugin validate [path] | install <dir|file|url>");
      case "status":
        return this.status(cfg);
      case "context": {
        if (args.length < 2) {
          return new Error("usage: nine context <agent-id> [--verbose]");
        }
        const [verbose, err] = parseVerboseFlag(args.slice(2));
        if (err) return err;
        return this.context(cfg, args[1]!, verbose);
      }
      case "trace": {
        if (args.length < 2) {
          return new Error("usage: nine trace <agent-id> [--turn N] [--sub-agents]");
        }
        const [turn, subAgents, err] = parseTraceFlags(args.slice(2));
        if (err) return err;
        return this.trace(cfg, args[1]!, turn, subAgents);
      }
      case "replay": {
        if (args.length < 2) {
          return new Error("usage: nine replay <agent-id> --turn N");
        }
        const [turn, err] = parseTurnFlag(args.slice(2));
        if (err) return err;
        return this.replay(cfg, args[1]!, turn);
      }
      case "backup":
        if (args.length < 2) {
          return new Error("usage: nine backup <destination.db>");
        }
        return this.backup(cfg, args[1]!);
      case "restore":
        if (args.length < 2) {
          return new Error("usage: nine restore <snapshot.db>");
        }
        return this.restore(cfg, args[1]!);
      case "attach":
        // Removed with the terminal UI. Named here so the words are not sent to
        // the model as a message by the one-shot default below.
        return new Error(
          "nine attach was removed with the terminal UI: open the conversation in the web UI (nine api serve)",
        );
      case "sessions":
        return this.sessions(cfg);
      case "session": {
        if (args.length < 2) {
          return new Error("usage: nine session <show|delete> <agent-id>");
        }
        switch (args[1]) {
          case "show":
            if (args.length < 3) {
              return new Error("usage: nine session show <agent-id>");
            }
            return this.sessionShow(cfg, args[2]!);
          case "delete": {
            if (args.length < 3) {
              return new Error("usage: nine session delete <agent-id> [--force]");
            }
            const force = args.length > 3 && args[3] === "--force";
            return this.sessionDelete(cfg, args[2]!, force);
          }
        }
        return new Error("usage: nine session <show|delete> <agent-id>");
      }
      case "stop": {
        if (args.length < 2) {
          return new Error("usage: nine stop <agent-id|--all>");
        }
        const all = args[1] === "--all";
        const id = all ? "" : args[1]!;
        return this.stopSession(cfg, id, all);
      }
      default: {
        // A flag-shaped first argument (e.g. `nine --foo`, `nine -x`) is almost
        // certainly a mistyped command rather than a message the user wants to
        // send, so show help instead of silently opening a conversation.
        if (args[0]!.startsWith("-")) {
          return this.unknownCommand(args[0]!);
        }
        // A single unrecognized word that closely resembles a command is far more
        // likely a typo than a one-word message (e.g. `nine staus` → `status`).
        // Surface the error and help rather than silently spending a turn on it.
        if (args.length === 1) {
          const [, ok] = nearestCommand(args[0]!);
          if (ok) return this.unknownCommand(args[0]!);
        }
        // Anything else is treated as a message on the CLI's persistent default
        // conversation (`nine <message>`). A leading `--role <name>` picks the
        // agent a fresh conversation runs as (adr/orchestrator-board.md §2.5).
        let role = "";
        if (args.length >= 2 && args[0] === "--role") {
          role = args[1]!;
          args = args.slice(2);
        }
        return this.message(cfg, args.join(" "), role);
      }
    }
  }

  // boardCommand runs `nine board …`; with no subcommand it lists
  // (adr/orchestrator-board.md §2.6).
  async boardCommand(cfg: Config, args: string[]): Promise<Error | null> {
    if (args.length === 0 || args[0] === "list") {
      return this.board(cfg);
    }
    switch (args[0]) {
      case "show":
        if (args.length < 2) {
          return new Error(boardUsage);
        }
        return this.boardShow(cfg, args[1]!);
      case "create": {
        if (args.length < 2) {
          return new Error("usage: nine board create <title> [spec] [--role R]");
        }
        let spec = "";
        let role = "";
        const rest: string[] = [];
        let skip = false;
        for (const a of args.slice(2)) {
          if (skip) {
            skip = false;
            continue;
          }
          if (a === "--role") {
            skip = true;
            continue;
          }
          rest.push(a);
        }
        // The value after the last --role, when present.
        const tail = args.slice(2);
        for (let i = 0; i < tail.length; i++) {
          if (tail[i] === "--role" && i + 1 < tail.length) {
            role = tail[i + 1]!;
          }
        }
        if (rest.length > 0) {
          spec = rest.join(" ");
        }
        return this.boardCreate(cfg, args[1]!, spec, role);
      }
      case "edit": {
        if (args.length < 2) {
          return new Error(boardUsage);
        }
        const [flags, clearClaim, err] = boardEditFlags(args.slice(2));
        if (err) return err;
        return this.boardEdit(cfg, args[1]!, flags, clearClaim);
      }
      case "delete":
        if (args.length < 2) {
          return new Error("usage: nine board delete <id>");
        }
        return this.boardDelete(cfg, args[1]!);
    }
    return new Error(boardUsage);
  }

  // processCommand runs `nine process …`; with no subcommand it lists.
  async processCommand(cfg: Config, args: string[]): Promise<Error | null> {
    if (args.length === 0 || args[0] === "list") {
      return this.processes(cfg);
    }
    if (args.length < 2) {
      return new Error(processUsage);
    }
    switch (args[0]) {
      case "show":
        return this.processShow(cfg, args[1]!, logLineCount(args.slice(2)));
      case "start":
      case "stop":
        return this.processControl(cfg, args[1]!, args[0]!);
      case "send":
        if (args.length < 3) {
          return new Error("usage: nine process send <id> <text>");
        }
        return this.processSend(cfg, args[1]!, args.slice(2).join(" "));
    }
    return new Error(processUsage);
  }

  // unknownCommand reports name as an unrecognized command: a note on stderr —
  // with a "did you mean" suggestion when one is close — followed by the usage
  // reference on stdout. Returns nil (usage was shown); the note is the error
  // surfaced to the user.
  async unknownCommand(name: string): Promise<Error | null> {
    const [suggestion, ok] = nearestCommand(name);
    if (ok) {
      fprintf(this.err, "unknown command: %s (did you mean %q?)\n\n", name, suggestion);
    } else {
      fprintf(this.err, "unknown command: %s\n\n", name);
    }
    return this.help();
  }

  // connect ensures the daemon is running and returns an open client connection.
  async connect(cfg: Config): Promise<protocol.Client | Error> {
    const sock = socketPath(cfg);
    try {
      await protocol.ensureDaemon(sock, this.binary);
    } catch (err) {
      return new Error(`start daemon: ${errorMessage(err)}`, { cause: err });
    }
    try {
      return await protocol.Client.connect(sock);
    } catch (err) {
      return new Error(`connect: ${errorMessage(err)}`, { cause: err });
    }
  }

  // Message sends a one-shot turn on the CLI's persistent default conversation,
  // continuing the same thread across invocations of `nine <message>`. The
  // conversation id is stored under the user's home dir; it survives daemon
  // restarts because the daemon revives a checkpointed conversation on a turn. If
  // the stored conversation no longer exists (e.g. the store was reset), a fresh
  // one is started transparently.
  async message(cfg: Config, msg: string, ...role: string[]): Promise<Error | null> {
    const conn = await this.connect(cfg);
    if (conn instanceof Error) return conn;
    const cl = conn;
    try {
      let id = await loadConversationID();
      if (id === "") {
        try {
          if (role.length > 0 && role[0] !== "") {
            [id] = await cl.newConversationWithRole(false, role[0]!);
          } else {
            id = await cl.newConversation();
          }
        } catch (err) {
          return new Error(`new conversation: ${errorMessage(err)}`, { cause: err });
        }
      }

      let resp = "";
      let err: unknown = null;
      try {
        resp = await cl.turn(id, msg);
      } catch (e) {
        err = e;
      }
      if (err !== null && errorMessage(err).includes("not found")) {
        // The stored conversation is gone — start a fresh one and retry once.
        try {
          id = await cl.newConversation();
          err = null;
        } catch (e) {
          err = e;
        }
        if (err === null) {
          try {
            resp = await cl.turn(id, msg);
            err = null;
          } catch (e) {
            err = e;
          }
        }
      }
      if (err !== null) {
        return new Error(`turn: ${errorMessage(err)}`, { cause: err });
      }

      await saveConversationID(id);
      fprintln(this.out, resp);
      return null;
    } finally {
      cl.close();
    }
  }

  // Send drives one non-interactive turn for scripting/verification. With an
  // empty agentID it opens a fresh conversation (printing "id=<agent-id>" to
  // stderr so callers can reuse it); otherwise it continues the given session.
  // The assistant's response is printed to stdout.
  async send(cfg: Config, agentID: string, msg: string): Promise<Error | null> {
    const conn = await this.connect(cfg);
    if (conn instanceof Error) return conn;
    const cl = conn;
    try {
      if (agentID === "") {
        try {
          agentID = await cl.newConversation();
        } catch (err) {
          return new Error(`new conversation: ${errorMessage(err)}`, { cause: err });
        }
      }
      fprintf(this.err, "id=%s\n", agentID);
      let resp: string;
      try {
        resp = await cl.turn(agentID, msg);
      } catch (err) {
        return new Error(`turn: ${errorMessage(err)}`, { cause: err });
      }
      fprintln(this.out, resp);
      return null;
    } finally {
      cl.close();
    }
  }

  // Goals fetches and prints the goal list.
  async goals(cfg: Config): Promise<Error | null> {
    const conn = await this.connect(cfg);
    if (conn instanceof Error) return conn;
    const cl = conn;
    try {
      let raw: string;
      try {
        raw = await cl.listGoals();
      } catch (err) {
        return new Error(`list goals: ${errorMessage(err)}`, { cause: err });
      }
      printGoals(this.out, raw);
      return null;
    } finally {
      cl.close();
    }
  }

  // Reflections prints a session's reflection history, newest last.
  //
  // It reads the journal rather than a dedicated table. Reflection turns used to be
  // copied into `reflections`, which carried no agent id — fine while exactly one
  // session reflected, wrong as soon as any session can carry a reflect routine
  // (adr/concept-consolidation.md C5). The journal already records every turn under
  // its own agent_id, so this generalizes to any agent: a standing agent's output
  // history had no view at all before.
  //
  // Like `nine trace`, it opens the store read-only and needs no running daemon.
  async reflections(cfg: Config, agentID: string): Promise<Error | null> {
    if (agentID === "") {
      // No subject: every per-session reflection child in the journal.
      return this.allReflections(cfg);
    }
    const dbPath = await databasePath(cfg);
    let store: Store;
    try {
      store = await openReadOnly(dbPath);
    } catch (err) {
      return new Error(`open memory store: ${errorMessage(err)}`, { cause: err });
    }
    try {
      let events: SessionEvent[] | null;
      try {
        events = store.sessionEventsByAgent(agentID);
      } catch (err) {
        return new Error(`read session events: ${errorMessage(err)}`, { cause: err });
      }
      printReflections(this.out, agentID, events);
      return null;
    } finally {
      store.close();
    }
  }

  // allReflections prints the reflection history of every reflect-* child agent
  // in the journal (per-session reflection, internal/runtime/reflect_agent.go).
  async allReflections(cfg: Config): Promise<Error | null> {
    const dbPath = await databasePath(cfg);
    let store: Store;
    try {
      store = await openReadOnly(dbPath);
    } catch (err) {
      return new Error(`open memory store: ${errorMessage(err)}`, { cause: err });
    }
    try {
      let agents: string[] | null;
      try {
        agents = store.sessionAgents();
      } catch (err) {
        return new Error(`list journal agents: ${errorMessage(err)}`, { cause: err });
      }
      let found = false;
      for (const a of agents ?? []) {
        if (!a.startsWith(reflectionAgentPrefix)) continue;
        found = true;
        let events: SessionEvent[] | null;
        try {
          events = store.sessionEventsByAgent(a);
        } catch (err) {
          return new Error(`read session events: ${errorMessage(err)}`, { cause: err });
        }
        printReflections(this.out, a, events);
      }
      if (!found) {
        fprintln(this.out, "no reflections yet (reflection runs per session after its turns)");
      }
      return null;
    } finally {
      store.close();
    }
  }

  // Notifications prints the human-facing notification feed posted by background
  // agents (docs/predefined-agents.md). With a running daemon it drains unseen
  // entries (marking them seen) unless all is set; with the daemon down it reads
  // the memory store directly so a finding is visible even with no session
  // attached.
  async notifications(cfg: Config, all: boolean): Promise<Error | null> {
    const sock = socketPath(cfg);
    if (await protocol.canConnect(sock)) {
      let cl: protocol.Client;
      try {
        cl = await protocol.Client.connect(sock);
      } catch (err) {
        return new Error(`connect: ${errorMessage(err)}`, { cause: err });
      }
      try {
        let raw: string;
        try {
          raw = await cl.listNotifications(all);
        } catch (err) {
          return new Error(`list notifications: ${errorMessage(err)}`, { cause: err });
        }
        printNotifications(this.out, raw);
        return null;
      } finally {
        cl.close();
      }
    }

    // Daemon down: read the feed directly from the memory store.
    const dbPath = await databasePath(cfg);
    let store: Store;
    try {
      store = await open(dbPath);
    } catch (err) {
      return new Error(`open memory store: ${errorMessage(err)}`, { cause: err });
    }
    try {
      let ns;
      try {
        ns = store.userNotificationList(!all);
      } catch (err) {
        return new Error(`list notifications: ${errorMessage(err)}`, { cause: err });
      }
      if (!all) {
        for (const n of ns ?? []) {
          store.userNotificationMarkSeen(n.id); //nolint:errcheck — best effort
        }
      }
      // Go nil slice marshals to null — keep null, do not coerce to [].
      const data = JSON.stringify({ notifications: ns });
      printNotifications(this.out, data);
      return null;
    } finally {
      store.close();
    }
  }

  // Workflows fetches and prints the workflow list.
  async workflows(cfg: Config): Promise<Error | null> {
    const conn = await this.connect(cfg);
    if (conn instanceof Error) return conn;
    const cl = conn;
    try {
      let raw: string;
      try {
        raw = await cl.listWorkflows();
      } catch (err) {
        return new Error(`list workflows: ${errorMessage(err)}`, { cause: err });
      }
      printWorkflows(this.out, raw);
      return null;
    } finally {
      cl.close();
    }
  }

  // WorkflowStop cancels an active workflow by ID. Requires a running daemon.
  async workflowStop(cfg: Config, id: string): Promise<Error | null> {
    const sock = socketPath(cfg);
    if (!(await protocol.canConnect(sock))) {
      return new Error("daemon is not running; stop requires a running daemon");
    }
    let cl: protocol.Client;
    try {
      cl = await protocol.Client.connect(sock);
    } catch (err) {
      return new Error(`connect: ${errorMessage(err)}`, { cause: err });
    }
    try {
      try {
        await cl.stopWorkflow(id);
      } catch (err) {
        return new Error(`stop workflow: ${errorMessage(err)}`, { cause: err });
      }
      fprintf(this.out, "workflow %s cancelled\n", id);
      return null;
    } finally {
      cl.close();
    }
  }

  // WorkflowFail marks workflow(s) as failed. If the daemon is down it contacts
  // the memory plugin directly so the operation works without a running daemon.
  async workflowFail(cfg: Config, id: string, all: boolean): Promise<Error | null> {
    const sock = socketPath(cfg);
    if (await protocol.canConnect(sock)) {
      let cl: protocol.Client;
      try {
        cl = await protocol.Client.connect(sock);
      } catch (err) {
        return new Error(`connect: ${errorMessage(err)}`, { cause: err });
      }
      try {
        try {
          await cl.failWorkflow(id, all);
        } catch (err) {
          return new Error(`fail workflow: ${errorMessage(err)}`, { cause: err });
        }
        if (all) {
          fprintln(this.out, "all active workflows marked as failed");
        } else {
          fprintf(this.out, "workflow %s marked as failed\n", id);
        }
        return null;
      } finally {
        cl.close();
      }
    }

    // Daemon is down: open the memory store in-process. (Memory is an in-process
    // package, not a plugin — there is no memory subprocess to contact.)
    const dbPath = await databasePath(cfg);
    let store: Store;
    try {
      store = await open(dbPath);
    } catch (err) {
      return new Error(`open memory store: ${errorMessage(err)}`, { cause: err });
    }
    try {
      let updated: number;
      try {
        updated = store.workflowFail(id, all);
      } catch (err) {
        return new Error(`fail workflow: ${errorMessage(err)}`, { cause: err });
      }
      fprintf(this.out, "marked %d workflow(s) as failed\n", updated);
      return null;
    } finally {
      store.close();
    }
  }

  // Status fetches and prints daemon status.
  async status(cfg: Config): Promise<Error | null> {
    const sock = socketPath(cfg);
    if (!(await protocol.canConnect(sock))) {
      fprintln(this.out, "no daemon running");
      return null;
    }
    let cl: protocol.Client;
    try {
      cl = await protocol.Client.connect(sock);
    } catch (err) {
      return new Error(`connect: ${errorMessage(err)}`, { cause: err });
    }
    try {
      let info: protocol.StatusInfo;
      try {
        info = await cl.status();
      } catch (err) {
        return new Error(`status: ${errorMessage(err)}`, { cause: err });
      }
      printStatus(this.out, info);
      return null;
    } finally {
      cl.close();
    }
  }

  // StopSession terminates a session by ID, or every active session with all set.
  // It requires a running daemon — with none up there are no sessions to stop.
  async stopSession(cfg: Config, id: string, all: boolean): Promise<Error | null> {
    const sock = socketPath(cfg);
    if (!(await protocol.canConnect(sock))) {
      fprintln(this.out, "no daemon running; nothing to stop");
      return null;
    }
    let cl: protocol.Client;
    try {
      cl = await protocol.Client.connect(sock);
    } catch (err) {
      return new Error(`connect: ${errorMessage(err)}`, { cause: err });
    }
    try {
      let msg: string;
      try {
        msg = await cl.stopSession(id, all);
      } catch (err) {
        return new Error(`stop session: ${errorMessage(err)}`, { cause: err });
      }
      fprintln(this.out, msg);
      return null;
    } finally {
      cl.close();
    }
  }

  // Context fetches and prints a session's assembled-context breakdown. It never
  // triggers an LLM call — the daemon snapshots the deterministic assembly.
  async context(cfg: Config, agentID: string, verbose: boolean): Promise<Error | null> {
    const sock = socketPath(cfg);
    if (!(await protocol.canConnect(sock))) {
      fprintln(this.out, "no daemon running");
      return null;
    }
    let cl: protocol.Client;
    try {
      cl = await protocol.Client.connect(sock);
    } catch (err) {
      return new Error(`connect: ${errorMessage(err)}`, { cause: err });
    }
    try {
      let raw: string;
      try {
        raw = await cl.context(agentID);
      } catch (err) {
        return new Error(`context: ${errorMessage(err)}`, { cause: err });
      }
      let rep: Report;
      try {
        rep = JSON.parse(raw) as Report;
      } catch (err) {
        return new Error(`decode context: ${errorMessage(err)}`, { cause: err });
      }
      printContextReport(this.out, rep, verbose);
      return null;
    } finally {
      cl.close();
    }
  }
}

// Subcommand methods implemented in sibling files hang on CLI by interface
// merging + prototype assignment (the memory/db.ts Store pattern). Declaring
// them here lets Run call them while those files are ported concurrently;
// sibling files assign CLI.prototype.<method> (optionally re-declaring the
// same signature via `declare module "./commands.js"` — identical members
// merge cleanly).
export interface CLI {
  help(): Promise<Error | null>; // help.go
  docs(name: string): Promise<Error | null>; // topics.go
  spec(name: string): Promise<Error | null>; // topics.go
  sessions(cfg: Config): Promise<Error | null>; // sessions.go
  sessionShow(cfg: Config, id: string): Promise<Error | null>; // sessions.go
  sessionDelete(cfg: Config, id: string, force: boolean): Promise<Error | null>; // sessions.go
  board(cfg: Config): Promise<Error | null>; // board.go
  boardShow(cfg: Config, id: string): Promise<Error | null>; // board.go
  boardCreate(cfg: Config, title: string, spec: string, role: string): Promise<Error | null>; // board.go
  boardEdit(cfg: Config, id: string, flags: Record<string, string>, clearClaim: boolean): Promise<Error | null>; // board.go
  boardDelete(cfg: Config, id: string): Promise<Error | null>; // board.go
  processes(cfg: Config): Promise<Error | null>; // processes.go
  processShow(cfg: Config, id: string, lines: number): Promise<Error | null>; // processes.go
  processControl(cfg: Config, id: string, action: string): Promise<Error | null>; // processes.go
  processSend(cfg: Config, id: string, text: string): Promise<Error | null>; // processes.go
  toolCall(cfg: Config, tool: string, argsJSON: string, liveState: boolean): Promise<Error | null>; // processes.go
  agentCommand(cfg: Config, args: string[]): Promise<Error | null>; // agents.go
  grants(cfg: Config, all: boolean): Promise<Error | null>; // grants.go
  grantsDecide(cfg: Config, action: string, id: string): Promise<Error | null>; // grants.go
  skillValidate(cfg: Config, path: string): Promise<Error | null>; // skills.go
  plugins(cfg: Config): Promise<Error | null>; // plugins.go
  pluginsReload(cfg: Config): Promise<Error | null>; // plugins.go
  pluginValidate(cfg: Config, path: string): Promise<Error | null>; // plugins.go
  pluginInstall(cfg: Config, src: string): Promise<Error | null>; // plugins.go
  mcpExport(cfg: Config): Promise<Error | null>; // mcp.go
  backup(cfg: Config, path: string): Promise<Error | null>; // backup.go
  restore(cfg: Config, src: string): Promise<Error | null>; // restore.go
  apiServe(cfg: Config, flags: string[]): Promise<Error | null>; // api.go
  apiStatus(cfg: Config): Promise<Error | null>; // api.go
  apiStop(cfg: Config): Promise<Error | null>; // api.go
  trace(cfg: Config, agentID: string, turn: number, subAgents: boolean): Promise<Error | null>; // trace.go
  replay(cfg: Config, agentID: string, turn: number): Promise<Error | null>; // trace.go
}

// reflectionAgentPrefix marks per-session reflection child agents
// (reflect-<session>, internal/runtime/reflect_agent.go). `nine reflections`
// with no agent lists every one of them. Duplicated from runtime rather than
// imported: the CLI reads the store directly and must not pull the daemon in.
export const reflectionAgentPrefix = "reflect-";

// New returns a CLI wired to the standard streams.
export function newCLI(binary: string): CLI {
  return new CLI({ out: process.stdout, err: process.stderr, in: process.stdin, binary });
}

// knownCommands is the set of top-level subcommands, used to spot a mistyped
// command and suggest the intended one. Kept in sync with the switch in Run.
export const knownCommands = [
  "help", "docs", "spec", "version", "daemon", "goals", "reflections",
  "notifications", "grants", "workflows", "workflow", "send", "skills", "plugins",
  "plugin", "tool", "status", "context", "trace", "replay", "attach", "backup", "restore",
  "stop",
];

// nearestCommand returns the known command closest to arg and true when arg is a
// likely typo of it. A match requires a small edit distance (≤2) and a shared
// first letter — people rarely fat-finger the first character, and that guard
// keeps unrelated one-word messages (e.g. `deploy`, two edits from `replay`)
// from being mistaken for commands. Returns ok=false for anything that reads
// like a genuine message, so `nine <message>` still works.
export function nearestCommand(arg: string): [string, boolean] {
  // Go len(arg) and arg[0] are byte-based; compare bytes to match exactly.
  const argBytes = Buffer.from(arg, "utf8");
  if (argBytes.length < 3) {
    return ["", false];
  }
  let best = "";
  let bestDist = 0;
  for (const cmd of knownCommands) {
    if (Buffer.from(cmd, "utf8")[0] !== argBytes[0]) {
      continue;
    }
    const d = levenshtein(arg, cmd);
    if (d === 0) {
      return ["", false]; // exact match is handled by the switch, not here
    }
    if (best === "" || d < bestDist) {
      best = cmd;
      bestDist = d;
    }
  }
  if (best === "" || bestDist > 2) {
    return ["", false];
  }
  return [best, true];
}

// levenshtein returns the edit distance between a and b, computed on UTF-8
// bytes exactly as Go's byte-indexed loops do.
export function levenshtein(a: string, b: string): number {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  let prev = new Array<number>(bb.length + 1);
  let curr = new Array<number>(bb.length + 1);
  for (let j = 0; j <= bb.length; j++) {
    prev[j] = j;
  }
  for (let i = 1; i <= ab.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= bb.length; j++) {
      const cost = ab[i - 1] === bb[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[bb.length]!;
}

export const toolUsage = "usage: nine tool <validate|call> …";

export const mcpUsage =
  "usage: nine mcp export  — serve the daemon's tools as an MCP stdio server (`nine mcp serve <name>` is spawned by the daemon, not run by hand)";

export const processUsage =
  "usage: nine process [list | show <id> [-n N] | start <id> | stop <id> | send <id> <text>]";

export const boardUsage =
  "usage: nine board [list | show <id> | create <title> [spec] [--role R] | edit <id> [--title T] [--spec S] [--status S] [--result R] [--role R] [--clear-claim] | delete <id>]";

// boardEditFlags splits --key value pairs and the --clear-claim flag from the
// tail of an edit argument list.
export function boardEditFlags(rest: string[]): [Record<string, string>, boolean, Error | null] {
  const flags: Record<string, string> = {};
  let clearClaim = false;
  rest = [...rest];
  while (rest.length > 0) {
    const a = rest.shift()!;
    switch (a) {
      case "--clear-claim":
        clearClaim = true;
        break;
      case "--title":
      case "--spec":
      case "--status":
      case "--result":
      case "--priority":
      case "--role":
        if (rest.length === 0) {
          return [{}, false, new Error(`${a} needs a value`)];
        }
        flags[a.slice(2)] = rest.shift()!;
        break;
      default:
        return [{}, false, new Error(`unknown flag ${JSON.stringify(a)}`)];
    }
  }
  return [flags, clearClaim, null];
}

// logLineCount reads an optional `-n N` from the tail of an argument list.
export function logLineCount(rest: string[]): number {
  for (let i = 0; i + 1 < rest.length; i++) {
    if (rest[i] === "-n") {
      const n = atoi(rest[i + 1]!);
      if (n !== null && n > 0) {
        return n;
      }
    }
  }
  return 20;
}

// toolCallArgs separates the optional JSON argument from the --live-state flag,
// so they may be given in either order.
export function toolCallArgs(rest: string[]): [string, boolean] {
  let argsJSON = "";
  let liveState = false;
  for (const a of rest) {
    if (a === "--live-state") {
      liveState = true;
      continue;
    }
    if (argsJSON === "") {
      argsJSON = a;
    }
  }
  return [argsJSON, liveState];
}

// topicArg returns the topic name for `nine docs`/`nine spec`, or "" to list.
export function topicArg(args: string[]): string {
  if (args.length > 1) {
    return args[1]!;
  }
  return "";
}

// atoi is strconv.Atoi: base-10 with an optional sign, no whitespace, no other
// bases. Returns null where Go returns an error.
export function atoi(s: string): number | null {
  if (!/^[+-]?\d+$/.test(s)) return null;
  const n = Number.parseInt(s, 10);
  return Number.isSafeInteger(n) ? n : null;
}

// parseTurnFlag reads an optional "--turn N" (or "--turn=N") from args,
// returning 0 when absent. Any other argument is an error.
export function parseTurnFlag(args: string[]): [number, Error | null] {
  if (args.length === 0) {
    return [0, null];
  }
  const a = args[0]!;
  if (a === "--turn") {
    if (args.length < 2) {
      return [0, new Error("--turn requires a value")];
    }
    const n = atoi(args[1]!);
    if (n === null) {
      return [0, new Error(`invalid --turn value ${JSON.stringify(args[1])}`)];
    }
    return [n, null];
  }
  if (a.startsWith("--turn=")) {
    const v = a.slice("--turn=".length);
    const n = atoi(v);
    if (n === null) {
      return [0, new Error(`invalid --turn value ${JSON.stringify(v)}`)];
    }
    return [n, null];
  }
  return [0, new Error(`unexpected argument: ${a}`)];
}

// parseTraceFlags reads the optional "--turn N" and "--sub-agents" flags for the
// trace command, in any order. Any other argument is an error.
export function parseTraceFlags(args: string[]): [number, boolean, Error | null] {
  let turn = 0;
  let subAgents = false;
  // Args are consumed off the front rather than walked by index: "--turn"
  // needs to eat the argument after it.
  args = [...args];
  while (args.length > 0) {
    const a = args.shift()!;
    if (a === "--sub-agents") {
      subAgents = true;
    } else if (a === "--turn") {
      if (args.length === 0) {
        return [0, false, new Error("--turn requires a value")];
      }
      const v = args.shift()!;
      const n = atoi(v);
      if (n === null) {
        return [0, false, new Error(`invalid --turn value ${JSON.stringify(v)}`)];
      }
      turn = n;
    } else if (a.startsWith("--turn=")) {
      const v = a.slice("--turn=".length);
      const n = atoi(v);
      if (n === null) {
        return [0, false, new Error(`invalid --turn value ${JSON.stringify(v)}`)];
      }
      turn = n;
    } else {
      return [0, false, new Error(`unexpected argument: ${a}`)];
    }
  }
  return [turn, subAgents, null];
}

// parseVerboseFlag reads an optional "--verbose" / "-v" from args, returning
// false when absent. Any other argument is an error.
export function parseVerboseFlag(args: string[]): [boolean, Error | null] {
  for (const a of args) {
    switch (a) {
      case "--verbose":
      case "-v":
        return [true, null];
      default:
        return [false, new Error(`unexpected argument: ${a}`)];
    }
  }
  return [false, null];
}

// conversationStatePath is where the CLI remembers its default conversation id.
export function conversationStatePath(): string {
  const home = homedir(); // os.UserHomeDir
  if (home === "") {
    return "";
  }
  return path.join(home, ".nine", "last-conversation");
}

export async function loadConversationID(): Promise<string> {
  const p = conversationStatePath();
  if (p === "") {
    return "";
  }
  try {
    return (await readFile(p, "utf8")).trim();
  } catch {
    return "";
  }
}

export async function saveConversationID(id: string): Promise<void> {
  const p = conversationStatePath();
  if (p === "") {
    return;
  }
  try {
    await mkdir(path.dirname(p), { recursive: true, mode: 0o700 }); // best-effort persistence
  } catch {
    // ignore
  }
  try {
    await writeFile(p, id, { mode: 0o600 });
  } catch {
    // ignore
  }
}
