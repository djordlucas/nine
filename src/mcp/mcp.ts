/**
 * Package mcp is Nine's MCP implementation in both directions
 * (adr/modular_nine.md): a hand-rolled JSON-RPC client for reaching MCP
 * servers, and a server side serving Nine's own tools over MCP across a
 * process boundary.
 *
 * The client moved here from internal/builtins when the plugin manager became
 * the single MCP client for everything in another process; the server side
 * exists so first-party subprocess tools (shell today) speak the one wire
 * protocol that crosses a process boundary. Built-in tools that stay
 * in-process never touch this package.
 */

// The MCP revision this client announces depends on the transport: streamable
// HTTP was introduced in 2025-03-26, so announcing the older revision to a
// hosted server is a contradiction — a strict one may reject it, and a lenient
// one may fall back to the superseded two-endpoint SSE flow we do not
// implement. stdio stays on the older revision, which is what the servers in
// the wild target and what tools/list + tools/call need.
export const ProtocolVersionStdio = "2024-11-05";
export const ProtocolVersionHTTP = "2025-03-26";

/** protocolVersionFor is the revision to announce for a given server spec. */
export function protocolVersionFor(spec: ServerSpec): string {
  if ((spec.url ?? "") !== "" || (spec.socket ?? "") !== "") {
    return ProtocolVersionHTTP;
  }
  return ProtocolVersionStdio;
}

// ToolSeparator joins a server name to a tool name. Two MCP servers that both
// advertise `search` would otherwise collide, and a collision means the second
// tool is dropped entirely (R-PLUG.9) — a silent capability loss that depends
// on load order. Prefixing makes that structurally impossible, at the cost of
// longer names in the model's context. First-party servers keep bare names
// (adr/modular_nine.md §9.9); only servers on the MCP roster are prefixed.
export const ToolSeparator = "__";

// ServerSpec is one MCP server, handed to a client by the daemon as JSON in
// NINE_MCP_SERVER.
//
// It arrives through the environment rather than being read from nine.toml,
// because a plugin child must not load the operator's config (R-PLUG.13a):
// that file carries the embeddings API key and every other plugin's settings.
// The daemon parses [[mcp.server]] and passes down exactly this server's slice
// of it. Encoding structured data in an env var is normally refused for plugin
// settings — inventing an encoding invites two plugins to disagree about it —
// but the daemon and its children are one build and cannot disagree.
export interface ServerSpec {
  name: string;

  // Command/Args/Env describe a server spawned locally and spoken to over
  // stdio. URL/Headers describe one reached over streamable HTTP. Socket is
  // the local streamable-HTTP-on-a-Unix-socket transport the manager uses for
  // first-party subprocess plugins. Config validation enforces that exactly
  // one is set before a spawned server ever runs.
  command?: string;
  args?: string[];
  env?: Record<string, string>;

  url?: string;
  headers?: Record<string, string>;

  socket?: string;

  // NineVersion is reported to the server as clientInfo.version in the
  // handshake. It rides along because a plugin child has no other way to know
  // it — the version is a build-time value in cmd/nine, and this process may
  // not read config. Empty is tolerated: MCP servers do not branch on it, and
  // an absent version beats a stale hardcoded one.
  nine_version?: string;
}

/** specFromEnv reads and validates the server spec the daemon passed down. */
export function specFromEnv(): ServerSpec {
  const raw = process.env.NINE_MCP_SERVER ?? "";
  if (raw === "") {
    throw new Error(
      "NINE_MCP_SERVER is not set — the mcp bridge is started per [[mcp.server]] by the daemon, not on its own",
    );
  }
  let spec: ServerSpec;
  try {
    spec = JSON.parse(raw) as ServerSpec;
  } catch (err) {
    throw new Error(`parse NINE_MCP_SERVER: ${(err as Error).message}`);
  }
  if (!spec.name) {
    throw new Error("NINE_MCP_SERVER needs a name");
  }
  const commandEmpty = (spec.command ?? "") === "";
  const urlEmpty = (spec.url ?? "") === "";
  if (commandEmpty === urlEmpty && (spec.socket ?? "") === "") {
    throw new Error(
      "NINE_MCP_SERVER needs exactly one of command (stdio), url (streamable HTTP), or socket (unix-socket HTTP)",
    );
  }
  return spec;
}

// DefaultHandshakeTimeoutMs bounds how long a server has to come up and answer
// tools/list. It is finite because the caller (plugin.describe) has no
// deadline of its own, so a server that never answers would otherwise hold up
// daemon boot forever.
//
// The value is set from measurement, not taste: `npx -y
// @modelcontextprotocol/server-filesystem` took ~72s to reach tools/list here,
// warm cache included. Anything on the order of the daemon's socket budget is
// hopeless for real servers, and a bound close to the observed time would turn
// a slow day into a failed boot.
export const DefaultHandshakeTimeoutMs = 3 * 60 * 1000;

// handshakeTimeoutMs is DefaultHandshakeTimeoutMs unless
// NINE_MCP_HANDSHAKE_TIMEOUT overrides it. The knob exists because the right
// value is a property of the server, not of Nine: a package resolved over a
// slow link may need longer, and a test asserting that the timeout fires
// cannot wait out three minutes. An unparseable value falls back to the
// default rather than failing the client — a malformed duration should not
// cost an operator their MCP server.
export function handshakeTimeoutMs(): number {
  const v = process.env.NINE_MCP_HANDSHAKE_TIMEOUT;
  if (v !== undefined && v !== "") {
    const d = parseDurationMs(v);
    if (d !== null && d > 0) {
      return d;
    }
    process.stderr.write(`mcp: ignoring unparseable NINE_MCP_HANDSHAKE_TIMEOUT ${JSON.stringify(v)}\n`);
  }
  return DefaultHandshakeTimeoutMs;
}

// CallTimeoutMs bounds one tool call. stdio cannot cancel an in-flight request
// without losing stream sync, so an unbounded call is how a single hung server
// wedges every later call to it until the daemon restarts. This is the
// backstop when the caller's own signal carries no deadline; a shorter
// task_timeout wins.
export const CallTimeoutMs = 5 * 60 * 1000;

/**
 * parseDurationMs mirrors Go's time.ParseDuration and returns milliseconds
 * (possibly fractional), or null when the value is unparseable.
 */
export function parseDurationMs(s: string): number | null {
  if (s === "") return null;
  let neg = false;
  let str = s;
  const c0 = str.charAt(0);
  if (c0 === "+" || c0 === "-") {
    neg = c0 === "-";
    str = str.slice(1);
  }
  if (str === "0") return 0; // Go special-cases "0"
  if (str === "") return null;
  const units: Record<string, number> = {
    ns: 1,
    us: 1e3,
    "µs": 1e3,
    "μs": 1e3,
    ms: 1e6,
    s: 1e9,
    m: 60e9,
    h: 3600e9,
  };
  let totalNs = 0;
  let i = 0;
  while (i < str.length) {
    let j = i;
    while (j < str.length) {
      const cj = str.charAt(j);
      if (cj !== "." && !(cj >= "0" && cj <= "9")) break;
      j++;
    }
    if (j === i) return null;
    const num = Number(str.slice(i, j));
    if (!Number.isFinite(num)) return null;
    let k = j;
    while (k < str.length) {
      const ck = str.charAt(k);
      if (ck === "." || (ck >= "0" && ck <= "9")) break;
      k++;
    }
    const mult = units[str.slice(j, k)];
    if (mult === undefined) return null;
    totalNs += num * mult;
    i = k;
  }
  if (neg) totalNs = -totalNs;
  return totalNs / 1e6; // nanoseconds → milliseconds
}

/**
 * formatDurationMs mirrors Go's time.Duration.String() for the values
 * reachable from ParseDuration, so error text like "handshake timed out after
 * 3m0s" keeps its Go shape.
 */
export function formatDurationMs(ms: number): string {
  let ns = Math.round(ms * 1e6);
  let neg = false;
  if (ns < 0) {
    neg = true;
    ns = -ns;
  }
  let out: string;
  if (ns < 1e9) {
    // Special case: if duration is smaller than a second, use smaller units,
    // like 1.2ms.
    if (ns === 0) {
      out = "0s";
    } else {
      let prec: number;
      let unit: string;
      if (ns < 1e3) {
        prec = 0;
        unit = "ns";
      } else if (ns < 1e6) {
        prec = 3;
        unit = "µs";
      } else {
        prec = 6;
        unit = "ms";
      }
      let u = ns;
      let frac = "";
      if (prec > 0) {
        const div = 10 ** prec;
        const f = u % div;
        u = Math.floor(u / div);
        if (f > 0) {
          frac = "." + String(f).padStart(prec, "0").replace(/0+$/, "");
        }
      }
      out = `${u}${frac}${unit}`;
    }
  } else {
    out = "";
    if (ns >= 3.6e12) {
      const h = Math.floor(ns / 3.6e12);
      out += `${h}h`;
      ns -= h * 3.6e12;
    }
    if (ns >= 6e10) {
      const m = Math.floor(ns / 6e10);
      out += `${m}m`;
      ns -= m * 6e10;
    }
    const s = Math.floor(ns / 1e9);
    const f = ns - s * 1e9;
    if (f > 0) {
      out += `${s}.${String(f).padStart(9, "0").replace(/0+$/, "")}s`;
    } else {
      out += `${s}s`;
    }
  }
  return (neg ? "-" : "") + out;
}

/**
 * ctxErrText maps an aborted AbortSignal to the context error text Go's
 * ctx.Err() would have produced ("context canceled" / "context deadline
 * exceeded"), so error wrapping reads the same as the Go original.
 */
export function ctxErrText(signal: AbortSignal | undefined): string {
  if (!signal?.aborted) return "context canceled";
  return abortReasonText(signal.reason);
}

/** abortReasonText maps an abort reason to a Go-style context error message. */
export function abortReasonText(reason: unknown): string {
  // Check the DOMException name first: in Node, DOMException is an instanceof
  // Error, but its message ("This operation was aborted") is not Go's.
  if (reason !== null && typeof reason === "object" && "name" in reason) {
    const name = (reason as { name: string }).name;
    if (name === "TimeoutError") return "context deadline exceeded";
    if (name === "AbortError") return "context canceled";
  }
  if (reason instanceof Error) return reason.message;
  return "context canceled";
}

/**
 * hasParams mirrors encoding/json's omitempty on the `params` field of the
 * JSON-RPC request structs: nil, and empty maps/slices/strings/0/false, are
 * omitted from the wire.
 */
export function hasParams(params: unknown): boolean {
  if (params === undefined || params === null) return false;
  if (typeof params === "string") return params.length > 0;
  if (Array.isArray(params)) return params.length > 0;
  if (typeof params === "object") return Object.keys(params).length > 0;
  if (typeof params === "number") return params !== 0;
  if (typeof params === "boolean") return params;
  return true;
}

function goQuoteString(s: string): string {
  // encoding/json string escaping with escapeHTML=true: besides the usual
  // control-character escapes it escapes <, >, & and U+2028/U+2029.
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    switch (ch) {
      case '"':
        out += '\\"';
        break;
      case "\\":
        out += "\\\\";
        break;
      case "\n":
        out += "\\n";
        break;
      case "\r":
        out += "\\r";
        break;
      case "\t":
        out += "\\t";
        break;
      case "<":
        out += "\\u003c";
        break;
      case ">":
        out += "\\u003e";
        break;
      case "&":
        out += "\\u0026";
        break;
      case "\u2028":
        out += "\\u2028";
        break;
      case "\u2029":
        out += "\\u2029";
        break;
      default:
        if (c < 0x20) out += "\\u" + c.toString(16).padStart(4, "0");
        else out += ch;
    }
  }
  return out + '"';
}

/**
 * goMarshal is JSON.stringify with encoding/json's default HTML escaping, so
 * wire bytes match what Go's json.Marshal produces. Object key order is the
 * insertion order of the TS object (Go structs marshal in field order; Go
 * maps marshal sorted — key order is not semantically meaningful in JSON-RPC,
 * so insertion order is kept).
 */
export function goMarshal(v: unknown): string {
  if (v === undefined || v === null) return "null";
  switch (typeof v) {
    case "number":
      if (!Number.isFinite(v)) throw new Error(`json: unsupported value: ${String(v)}`);
      return JSON.stringify(v);
    case "boolean":
      return v ? "true" : "false";
    case "string":
      return goQuoteString(v);
    case "object": {
      if (Array.isArray(v)) return "[" + v.map(goMarshal).join(",") + "]";
      const rec = v as Record<string, unknown>;
      return "{" + Object.keys(rec).map((k) => goQuoteString(k) + ":" + goMarshal(rec[k])).join(",") + "}";
    }
    default:
      throw new Error(`json: unsupported type: ${typeof v}`);
  }
}
