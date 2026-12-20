// Port of cmd/nine/supervisor_worker.go.
//
// `nine supervisor-worker` is the P4 child for the supervisor's consumer
// (adr/agent-processes.md P4): a long-lived process that is only a client of the
// daemon. Producers still journal supervisor events daemon-side (the daemon owns
// the store); this child follows the journal and handles each `supervisor` event
// through runtime.Supervisor.Handle. Dispatched before the logger/config in
// main, like the other child subcommands.
import { Client, type JournalEvent } from "../../protocol/index.js";
import { log } from "../../util/logger.js";
import { errText } from "./main.js";

// supervisorWorkerArgs reports whether argv invokes `nine supervisor-worker`.
export function supervisorWorkerArgs(args: string[]): boolean {
  return args.length >= 1 && args[0] === "supervisor-worker";
}

// supervisorWorkerAndExit runs the supervisor child and never returns.
export async function supervisorWorkerAndExit(): Promise<void> {
  const socket = parseSocketFlag("supervisor-worker", process.argv.slice(3)); // os.Args[2:]
  if (socket === "") {
    process.stderr.write("nine supervisor-worker: --socket is required — this subcommand is spawned by the daemon, not run directly\n");
    process.exit(2);
  }
  try {
    await runSupervisorWorker(socket, null);
  } catch (err) {
    process.stderr.write("supervisor-worker: " + errText(err) + "\n");
    process.exit(1);
  }
}

// runSupervisorWorker follows the daemon journal and forwards supervisor events.
// handle is null in production: each event goes to the daemon's supervisor_event
// verb, which runs the reaction daemon-side (store stays single-owner,
// adr/agent-processes.md P4); tests inject one. Resume is at-least-once from
// seq 0 with a tail — a restarted child may re-forward recent events, which
// the daemon-side reaction tolerates (idempotent by journal seq, R-SUP.6).
async function runSupervisorWorker(
  socket: string,
  handle: ((ev: JournalEvent) => void | Promise<void>) | null,
): Promise<void> {
  let cl: Client;
  try {
    cl = await Client.connect(socket);
  } catch (err) {
    throw new Error(`connect: ${errText(err)}`, { cause: err });
  }
  try {
    if (handle === null) {
      handle = async (ev: JournalEvent) => {
        let p: { kind: string; payload: string };
        try {
          p = unmarshalSupervisorPayload(ev.payload);
        } catch (err) {
          log.warn("supervisor-worker: undecodable event payload", "seq", ev.seq, "err", err);
          return;
        }
        try {
          await cl.supervisorEvent(ev.seq, ev.agent_id, p.kind, p.payload);
        } catch (err) {
          log.warn("supervisor-worker: forward failed", "seq", ev.seq, "err", err);
        }
      };
    }
    try {
      await cl.followJournal(0, 100);
    } catch (err) {
      throw new Error(`follow journal: ${errText(err)}`, { cause: err });
    }
    for (;;) {
      let evs: JournalEvent[];
      try {
        evs = await cl.nextJournal();
      } catch (err) {
        throw new Error(`journal: ${errText(err)}`, { cause: err });
      }
      for (const ev of evs) {
        if (ev.type === "supervisor") {
          // Awaited so events are forwarded serially, as the Go handler's
          // blocking call did.
          await handle(ev);
        }
      }
    }
  } finally {
    cl.close();
  }
}

// unmarshalSupervisorPayload emulates json.Unmarshal(ev.Payload, &p) into
// struct { Kind string `json:"kind"`; Payload string `json:"payload"` }: a JSON
// null unmarshals into the zero struct without error; any non-object value is
// an error; object members of the wrong type are errors.
function unmarshalSupervisorPayload(payload: unknown): { kind: string; payload: string } {
  const typeName = payload === null ? "null" : Array.isArray(payload) ? "array" : typeof payload;
  if (payload === null) {
    return { kind: "", payload: "" };
  }
  if (typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error(`json: cannot unmarshal ${typeName} into Go value of type struct { Kind string "json:\"kind\""; Payload string "json:\"payload\"" }`);
  }
  const rec = payload as Record<string, unknown>;
  const out = { kind: "", payload: "" };
  if (rec.kind !== undefined && rec.kind !== null) {
    if (typeof rec.kind !== "string") {
      throw new Error("json: cannot unmarshal " + typeof rec.kind + " into Go struct field .kind of type string");
    }
    out.kind = rec.kind;
  }
  if (rec.payload !== undefined && rec.payload !== null) {
    if (typeof rec.payload !== "string") {
      throw new Error("json: cannot unmarshal " + typeof rec.payload + " into Go struct field .payload of type string");
    }
    out.payload = rec.payload;
  }
  return out;
}

// parseSocketFlag is the per-file flag.NewFlagSet("supervisor-worker",
// flag.ExitOnError) with its single -socket string flag; see indexer_worker.ts.
function parseSocketFlag(prog: string, args: string[]): string {
  let socket = "";
  const usage = () => {
    process.stderr.write(`Usage of ${prog}:\n  -socket string\n    \tdemon unix socket path (required)\n`);
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("-") || a === "-") break;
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
