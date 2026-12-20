// Port of cmd/nine/indexer_worker.go.
//
// `nine indexer-worker` is the P4 child for the related-session indexer
// (adr/agent-processes.md P4): a long-lived process that is only a client of the
// daemon. It follows the journal on one connection and forwards every turn_end
// to the daemon's index_turn verb on another, so the embedder and the store stay
// single-owner in the daemon. Dispatched before the logger/config in main, like
// the other child subcommands.
import { Client, type JournalEvent } from "../../protocol/index.js";
import { errText } from "./main.js";

// indexerWorkerArgs reports whether argv invokes `nine indexer-worker`.
export function indexerWorkerArgs(args: string[]): boolean {
  return args.length >= 1 && args[0] === "indexer-worker";
}

// indexerWorkerAndExit runs the indexer child and never returns.
export async function indexerWorkerAndExit(): Promise<void> {
  const socket = parseSocketFlag("indexer-worker", process.argv.slice(3)); // os.Args[2:]
  if (socket === "") {
    process.stderr.write("nine indexer-worker: --socket is required — this subcommand is spawned by the daemon, not run directly\n");
    process.exit(2);
  }
  try {
    await runIndexerWorker(socket);
  } catch (err) {
    process.stderr.write("indexer-worker: " + errText(err) + "\n");
    process.exit(1);
  }
}

async function runIndexerWorker(socket: string): Promise<void> {
  // Two connections: the journal follow owns its connection's read side
  // (NextJournal), so index_turn calls go out on a second one.
  let follow: Client;
  try {
    follow = await Client.connect(socket);
  } catch (err) {
    throw new Error(`connect (follow): ${errText(err)}`, { cause: err });
  }
  try {
    let calls: Client;
    try {
      calls = await Client.connect(socket);
    } catch (err) {
      throw new Error(`connect (calls): ${errText(err)}`, { cause: err });
    }
    try {
      try {
        await calls.registerAgentWorker("indexer", "", "", process.pid);
      } catch (err) {
        throw new Error(`register: ${errText(err)}`, { cause: err });
      }
      try {
        await follow.followJournal(0, 100);
      } catch (err) {
        throw new Error(`follow journal: ${errText(err)}`, { cause: err });
      }
      for (;;) {
        let evs: JournalEvent[];
        try {
          evs = await follow.nextJournal();
        } catch (err) {
          throw new Error(`journal: ${errText(err)}`, { cause: err });
        }
        for (const ev of evs) {
          // Go checks len(ev.Payload) == 0; the wire omits an empty payload
          // (json omitempty), which is payload === undefined here.
          if (ev.type !== "turn_end" || ev.payload === undefined) {
            continue;
          }
          try {
            await calls.indexTurn(ev.agent_id, ev.payload);
          } catch (err) {
            process.stderr.write("indexer-worker: index_turn: " + errText(err) + "\n");
          }
        }
      }
    } finally {
      calls.close();
    }
  } finally {
    follow.close();
  }
}

// parseSocketFlag is the per-file flag.NewFlagSet("indexer-worker",
// flag.ExitOnError) with its single -socket string flag: accepts -socket v,
// --socket v, -socket=v and --socket=v, stops at the first non-flag argument,
// prints usage and exits 2 on an unknown flag or a missing value (ExitOnError),
// and exits 0 on -h/--help (ErrHelp).
function parseSocketFlag(prog: string, args: string[]): string {
  let socket = "";
  const usage = () => {
    process.stderr.write(`Usage of ${prog}:\n  -socket string\n    \tdemon unix socket path (required)\n`);
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("-") || a === "-") break; // first positional arg: flag parsing stops
    if (a === "-h" || a === "--help") {
      usage();
      process.exit(0);
    }
    const body = a.startsWith("--") ? a.slice(2) : a.slice(1);
    const eq = body.indexOf("=");
    const name = eq >= 0 ? body.slice(0, eq) : body;
    let value: string | undefined = eq >= 0 ? body.slice(eq + 1) : undefined;
    if (name !== "socket") {
      process.stderr.write(`flag provided but not defined: -${name}\n`);
      usage();
      process.exit(2);
    }
    if (value === undefined) {
      if (i + 1 < args.length) {
        value = args[++i]!;
      } else {
        process.stderr.write(`flag needs an argument: -${name}\n`);
        usage();
        process.exit(2);
      }
    }
    socket = value;
  }
  return socket;
}
