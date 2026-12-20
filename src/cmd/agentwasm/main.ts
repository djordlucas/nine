// Port of cmd/agentwasm/main.go — the wasm half of adr/wasm-agents.md: the
// sub-agent worker loop (worker.run), compiled to a WASI module. The
// wasm-runner bridges this module's stdin/stdout to the daemon socket, so the
// module speaks the daemon protocol over Client.connectIO and needs no sockets
// of its own.
import { Client } from "../../protocol/index.js";
import { run as workerRun } from "../../worker/worker.js";

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2)); // os.Args[1:]
  if (flags.agentID === "") {
    process.stderr.write("agentwasm: --agent-id is required — this module is spawned by the daemon via the wasm-runner, not run directly\n");
    process.exit(2);
  }
  const cl = Client.connectIO(process.stdin, process.stdout);
  let err: unknown = null;
  try {
    await workerRun(cl, flags.agentID, flags.role, flags.parent, flags.pid);
  } catch (e) {
    err = e;
  }
  if (err !== null) {
    // os.Exit(1) skips the deferred cl.Close(), exactly as in Go.
    process.stderr.write("agentwasm: " + (err instanceof Error ? err.message : String(err)) + "\n");
    process.exit(1);
  }
  cl.close();
}

void main();

interface agentwasmFlags {
  agentID: string;
  role: string;
  parent: string;
  pid: number;
}

// parseFlags is the flag.NewFlagSet("agentwasm", flag.ExitOnError) in main:
// -agent-id, -role (default "executor"), -parent, -pid (int, default 0), each
// accepting -name v, --name v, -name=v and --name=v; parsing stops at the first
// non-flag argument; unknown flags, a missing value, or a bad int print usage
// and exit 2; -h/--help exits 0.
function parseFlags(args: string[]): agentwasmFlags {
  const flags: agentwasmFlags = { agentID: "", role: "executor", parent: "", pid: 0 };
  const usage = () => {
    process.stderr.write(
      "Usage of agentwasm:\n" +
      "  -agent-id string\n    \tagent id this worker runs as (required)\n" +
      "  -role string\n    \tresolved leaf role (default \"executor\")\n" +
      "  -parent string\n    \tspawning session's agent id (owns approval gates)\n" +
      "  -pid int\n    \trunner process id (wasip2 has no os.Getpid; the runner forwards its own)\n",
    );
  };
  const fail = (msg: string): never => {
    process.stderr.write(msg + "\n");
    usage();
    process.exit(2);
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
    const takeValue = (): string => {
      let v = value;
      if (v === undefined) {
        if (i + 1 < args.length) {
          v = args[++i]!;
        } else {
          fail(`flag needs an argument: -${name}`);
        }
      }
      return v!; // fail() exits, so v is always set here
    };
    switch (name) {
      case "agent-id":
        flags.agentID = takeValue();
        break;
      case "role":
        flags.role = takeValue();
        break;
      case "parent":
        flags.parent = takeValue();
        break;
      case "pid": {
        const v = takeValue();
        if (!/^[+-]?\d+$/.test(v) || !Number.isSafeInteger(Number(v))) {
          fail(`invalid value ${JSON.stringify(v)} for flag -pid: parse error`);
        }
        flags.pid = Number(v);
        break;
      }
      default:
        fail(`flag provided but not defined: -${name}`);
    }
  }
  return flags;
}
