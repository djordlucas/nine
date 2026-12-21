// Port of internal/agent/shipped_http.go.
//
// The network half of the built-in tier: http_get/http_post, with the SSRF
// boundary carried over from the removed sandbox host (adr/modular_nine.md
// 9.10). Two gates, both of which must pass — the URL hostname against the
// tool's allowlist, and the resolved IP at dial time (after DNS, per
// connection, including redirect hops), because a hostname-only check is
// defeated by DNS rebinding and a URL-only check by redirects.
//
// Port note: Go's net.Dialer.Control hook sees the resolved address on every
// connection; Node has no equivalent, so the dial-time gate runs in the
// agent's lookup() — on each resolved address, before the socket connects.
// (A lookup-then-connect TOCTOU remains that Go's Control hook closes; noted
// here so it is a known difference, not a surprise.)

import { Buffer } from "node:buffer";
import http from "node:http";
import { lookup } from "node:dns";
import type { LookupFunction } from "node:net";

/**
 * blockedRanges are the CIDR blocks a web tool may never reach, beyond what
 * the IP predicates cover. The per-block rationale: 169.254.0.0/16 is cloud
 * instance metadata, and it is spelled out so a future edit cannot quietly drop it.
 */
const blockedRanges: [bigint, bigint, boolean][] = [
  [ip("169.254.0.0"), 16n, false], // link-local (cloud instance metadata)
  [ip("fe80::"), 10n, true], // IPv6 link-local
  [ip("10.0.0.0"), 8n, false], // private
  [ip("172.16.0.0"), 12n, false], // private
  [ip("192.168.0.0"), 16n, false], // private
  [ip("fc00::"), 7n, true], // IPv6 unique local
  [ip("127.0.0.0"), 8n, false], // loopback
  [ip("::1"), 128n, true], // IPv6 loopback
  [ip("0.0.0.0"), 8n, false], // this-network
  [ip("100.64.0.0"), 10n, false], // carrier-grade NAT
  [ip("192.0.0.0"), 24n, false], // IETF protocol assignments
  [ip("192.0.2.0"), 24n, false], // TEST-NET-1
  [ip("198.18.0.0"), 15n, false], // benchmark
  [ip("198.51.100.0"), 24n, false], // TEST-NET-2
  [ip("203.0.113.0"), 24n, false], // TEST-NET-3
  [ip("240.0.0.0"), 4n, false], // reserved
  [ip("255.255.255.255"), 32n, false],
  [ip("::"), 128n, true],
  [ip("2001:db8::"), 32n, true],
  [ip("64:ff9b::"), 96n, true], // NAT64
  [ip("100::"), 64n, true], // IPv6 discard-only
];

/** ip parses an IP literal into its numeric form (v4 as 32-bit, v6 as 128-bit). */
function ip(s: string): bigint {
  if (s.includes(":")) {
    return parseIPv6(s);
  }
  let v = 0n;
  for (const p of s.split(".")) {
    v = (v << 8n) | BigInt(Number(p));
  }
  return v;
}

function parseIPv6(s: string): bigint {
  const [head, tail] = s.split("::");
  const headParts = head === undefined || head === "" ? [] : head.split(":");
  let tailParts = tail === undefined || tail === "" ? [] : tail.split(":");
  // An embedded IPv4 tail ("::ffff:127.0.0.1") is two 16-bit words; without
  // this the dotted group parses as truncated hex and the address slips past
  // the IPv4-mapped unmap (and the loopback gate with it).
  if (tailParts.length > 0 && tailParts[tailParts.length - 1]!.includes(".")) {
    const dotted = tailParts.pop()!;
    const bytes = dotted.split(".");
    if (bytes.length !== 4) {
      return 0n;
    }
    tailParts = [...tailParts, `${parseInt(bytes[0]!, 10).toString(16)}${parseInt(bytes[1]!, 10).toString(16).padStart(2, "0")}`, `${parseInt(bytes[2]!, 10).toString(16)}${parseInt(bytes[3]!, 10).toString(16).padStart(2, "0")}`];
  }
  const missing = 8 - headParts.length - tailParts.length;
  const parts: string[] = [...headParts, ...new Array<string>(Math.max(0, missing)).fill("0"), ...tailParts];
  let v = 0n;
  for (const p of parts) {
    v = (v << 16n) | BigInt(parseInt(p === "" ? "0" : p, 16));
  }
  return v;
}

interface parsedAddr {
  big: bigint; // numeric address (IPv4 as 32-bit, IPv6 as 128-bit)
  v6: boolean;
  zone: string;
}

/** parseAddr is netip.ParseAddr, including Unmap of ::ffff:a.b.c.d. */
function parseAddr(s: string): parsedAddr | null {
  const zoneIdx = s.indexOf("%");
  const zone = zoneIdx >= 0 ? s.slice(zoneIdx + 1) : "";
  const core = zoneIdx >= 0 ? s.slice(0, zoneIdx) : s;
  if (core.includes(":")) {
    const v = parseIPv6(core);
    if (v >> 32n === 0xffffn) {
      // ::ffff:x.x.x.x → unmapped IPv4
      return { big: v & 0xffffffffn, v6: false, zone };
    }
    return { big: v, v6: true, zone };
  }
  const parts = core.split(".");
  if (parts.length !== 4) {
    return null;
  }
  let v = 0n;
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255 || String(n) !== p) {
      return null;
    }
    v = (v << 8n) | BigInt(n);
  }
  return { big: v, v6: false, zone };
}

function prefixContains(base: bigint, bits: bigint, addr: bigint, v6: boolean): boolean {
  const width = v6 ? 128n : 32n;
  if (bits > width) return false;
  const all = (1n << width) - 1n;
  const mask = bits === 0n ? 0n : all ^ ((1n << (width - bits)) - 1n);
  return (addr & mask) === (base & mask);
}

function isLoopback(a: parsedAddr): boolean {
  return a.v6 ? a.big === 1n : (a.big >> 24n) === 127n;
}

function isUnspecified(a: parsedAddr): boolean {
  return a.big === 0n;
}

function isLinkLocalUnicast(a: parsedAddr): boolean {
  // 169.254.0.0/16 or fe80::/10
  return a.v6 ? (a.big >> 118n) === 0x3f8n : (a.big >> 16n) === 0xa9fen; // fe80::/10, 169.254.0.0/16
}

function isLinkLocalMulticast(a: parsedAddr): boolean {
  return a.v6 ? (a.big >> 120n) === 0xffn && ((a.big >> 112n) & 0xfn) === 2n : false; // ff02::/16
}

function isInterfaceLocalMulticast(a: parsedAddr): boolean {
  return a.v6 && (a.big >> 120n) === 0xffn && ((a.big >> 112n) & 0xfn) === 1n; // ff01::/16
}

function isMulticast(a: parsedAddr): boolean {
  return a.v6 ? (a.big >> 120n) === 0xffn : (a.big >> 28n) === 0xen;
}

function isPrivate(a: parsedAddr): boolean {
  if (a.v6) {
    return (a.big >> 121n) === 0xfcn; // fc00::/7
  }
  const b = a.big;
  return (b >> 24n) === 10n || (b >> 20n) === 0xac1n || (b >> 16n) === 0xc0a8n;
}

function addrStr(a: parsedAddr): string {
  if (!a.v6) {
    return [24n, 16n, 8n, 0n].map((s) => String((a.big >> s) & 0xffn)).join(".");
  }
  const parts: string[] = [];
  for (let i = 0; i < 8; i++) {
    parts.push(((a.big >> BigInt((7 - i) * 16)) & 0xffffn).toString(16));
  }
  return parts.join(":") + (a.zone !== "" ? "%" + a.zone : "");
}

/** checkIP reports whether a shipped tool may connect to addr. */
export function checkIP(addr: parsedAddr | null): Error | null {
  if (addr === null) {
    return new Error("blocked: invalid IP address");
  }
  if (isLoopback(addr)) {
    return new Error(`blocked: ${addrStr(addr)} is loopback`);
  }
  if (isUnspecified(addr)) {
    return new Error(`blocked: ${addrStr(addr)} is unspecified`);
  }
  if (isLinkLocalUnicast(addr)) {
    return new Error(`blocked: ${addrStr(addr)} is link-local (cloud instance metadata lives here)`);
  }
  if (isLinkLocalMulticast(addr) || isInterfaceLocalMulticast(addr) || isMulticast(addr)) {
    return new Error(`blocked: ${addrStr(addr)} is multicast`);
  }
  if (isPrivate(addr)) {
    return new Error(`blocked: ${addrStr(addr)} is a private address`);
  }
  for (const [base, bits, v6] of blockedRanges) {
    // A block only applies to its own family: an IPv4 address's 32-bit value
    // masked against an IPv6 range's 128-bit base can spuriously match (e.g.
    // 1.1.1.1 against fc00::/7 once both are truncated to 32 bits).
    if (v6 !== addr.v6) {
      continue;
    }
    if (prefixContains(base, bits, addr.big, addr.v6 && v6)) {
      return new Error(`blocked: ${addrStr(addr)} is in ${addrStr({ big: base, v6, zone: "" })}/${bits}`);
    }
  }
  if (addr.zone !== "") {
    return new Error(`blocked: ${addrStr(addr)} is interface-scoped`);
  }
  return null;
}

/**
 * checkDialAddr validates a "host:port" handed to the dialer's Control hook —
 * always a resolved literal at that point.
 */
export function checkDialAddr(address: string): Error | null {
  let host = address;
  // net.SplitHostPort: "[v6]:port" or "v4:port" or a bare host.
  if (address.startsWith("[")) {
    const close = address.indexOf("]");
    if (close >= 0) {
      host = address.slice(1, close);
    }
  } else {
    const idx = address.lastIndexOf(":");
    if (idx >= 0) {
      host = address.slice(0, idx);
    }
  }
  const addr = parseAddr(host);
  if (addr === null) {
    return new Error(`blocked: ${JSON.stringify(host)} is not a resolved IP address`);
  }
  return checkIP(addr);
}

/**
 * allowHost reports whether hostname matches the allowlist — gate 1. "*"
 * permits any hostname (the dial-time address checks still apply); "*.x" covers
 * subdomains but not the apex; otherwise exact, case-insensitive.
 */
export function allowHost(hostname: string, allow: string[]): Error | null {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  if (h === "") {
    return new Error("blocked: empty hostname");
  }
  for (const patternRaw of allow) {
    const p = patternRaw.trim().toLowerCase();
    if (p === "") {
      continue;
    }
    if (p === "*") {
      return null;
    }
    if (p.startsWith("*.")) {
      if (h.endsWith(p.slice(1)) && h.length > p.length - 1) {
        return null;
      }
      continue;
    }
    if (p === h) {
      return null;
    }
  }
  return new Error(`blocked: host ${JSON.stringify(hostname)} is not in this tool's allow_hosts`);
}

/**
 * shippedHTTPClient is an http.Client-shaped wrapper whose every connection
 * passes the SSRF dial-time gate (via the agent's lookup), and whose redirects
 * re-run gate 1 per hop.
 */
export class shippedHTTPClient {
  readonly allowHosts: string[];
  readonly timeoutMs: number;
  private readonly agent: http.Agent;

  constructor(allowHosts: string[], _methods: string[], timeoutMs: number) {
    this.allowHosts = allowHosts;
    this.timeoutMs = timeoutMs;
    this.agent = new http.Agent({
      keepAlive: true,
      maxSockets: 16, // MaxIdleConns 16
      lookup: ((hostname, options, callback) => {
        // The dial-time gate on each resolved address, per connection.
        lookup(hostname, { ...options, all: true }, (err, addresses) => {
          if (err !== null) {
            callback(err, [], 0);
            return;
          }
          for (const a of addresses) {
            const chk = checkIP(parseAddr(a.address));
            if (chk !== null) {
              callback(chk, [], 0);
              return;
            }
          }
          callback(null, addresses as never, 0);
        });
      }) as LookupFunction,
    });
  }

  /** do performs one request with no redirect following; returns [status, body, location]. */
  async do(
    signal: AbortSignal | undefined,
    method: string,
    rawURL: string,
    headers: Record<string, string> | null,
    body: string | null,
  ): Promise<[number, string, string]> {
    return await new Promise((resolve, reject) => {
      // Node does not run the agent's lookup for an IP-literal host, so the
      // dial-time gate is pre-flighted here — Go's Control hook fires for
      // every dial, literals included, and the TS gate must too.
      let u: URL;
      try {
        u = new URL(rawURL);
      } catch (err) {
        reject(err);
        return;
      }
      const literalErr = checkDialAddr(
        u.hostname.includes(":") ? `[${u.hostname}]:${u.port || "80"}` : `${u.hostname}:${u.port || "80"}`,
      );
      if (literalErr !== null) {
        reject(literalErr);
        return;
      }
      const req = http.request(
        rawURL,
        { method, agent: this.agent, headers: headers ?? undefined, timeout: this.timeoutMs },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (c: Buffer) => {
            if (total < 64 << 20) {
              chunks.push(total + c.length > 64 << 20 ? c.subarray(0, (64 << 20) - total) : c);
              total += c.length;
            }
          });
          res.on("end", () =>
            resolve([res.statusCode ?? 0, Buffer.concat(chunks).toString("utf8"), res.headers.location ?? ""]),
          );
          res.on("error", reject);
        },
      );
      req.on("timeout", () => req.destroy(new Error("Client.Timeout exceeded while awaiting headers")));
      req.on("error", reject);
      if (signal !== undefined) {
        if (signal.aborted) {
          req.destroy(abortReason(signal));
        } else {
          signal.addEventListener("abort", () => req.destroy(abortReason(signal)), { once: true });
        }
      }
      if (body !== null) {
        req.write(body);
      }
      req.end();
    });
  }

  close(): void {
    this.agent.destroy();
  }
}

function abortReason(signal: AbortSignal): Error {
  const r: unknown = signal.reason;
  if (r instanceof Error) return r;
  if (r !== null && typeof r === "object" && "name" in r) {
    const name = (r as { name?: unknown }).name;
    if (name === "TimeoutError") return new Error("context deadline exceeded");
    if (name === "AbortError") return new Error("context canceled");
  }
  return new Error("context canceled");
}

/**
 * fetchURL performs one gated request: gate 1 on the URL host, the method
 * allowlist, then the dial-time gate per connection. Redirects re-run gate 1
 * per hop (CheckRedirect, up to 10).
 */
export async function fetchURL(
  signal: AbortSignal | undefined,
  client: shippedHTTPClient,
  allowHosts: string[],
  methods: string[],
  method: string,
  rawURL: string,
  headers: Record<string, string> | null,
  body: string | null,
): Promise<[status: number, body: string]> {
  let u: URL;
  try {
    u = new URL(rawURL);
  } catch (err) {
    throw err;
  }
  const hostErr = allowHost(u.hostname, allowHosts);
  if (hostErr !== null) throw hostErr;
  if (methods.length > 0 && !methods.includes(method)) {
    throw new Error(`blocked: method ${method} is not allowed for this tool`);
  }
  let current = rawURL;
  for (let hop = 0; ; hop++) {
    if (hop >= 10) {
      throw new Error("too many redirects");
    }
    const [status, respBody, location] = await client.do(signal, method, current, headers, hop === 0 ? body : null);
    if ([301, 302, 303, 307, 308].includes(status) && location !== "") {
      // CheckRedirect: re-run gate 1 on the redirect target's host.
      const next = new URL(location, current);
      const err = allowHost(next.hostname, allowHosts);
      if (err !== null) throw err;
      current = next.toString();
      continue;
    }
    return [status, respBody];
  }
}

/** shippedHTTPGet implements http_get. */
export async function shippedHTTPGet(signal: AbortSignal | undefined, args: unknown): Promise<string> {
  const req = decodeArgs<{ url: string; headers?: Record<string, string> }>(args);
  if (req === null) {
    throw new Error("http_get: json: cannot unmarshal value into Go value of type struct");
  }
  // "*" grants any host; the dial-time address checks still refuse loopback,
  // link-local, private ranges and multicast.
  const client = new shippedHTTPClient(["*"], ["GET"], 60_000);
  try {
    const [status, body] = await fetchURL(signal, client, ["*"], ["GET"], "GET", req.url ?? "", req.headers ?? null, null);
    return JSON.stringify({ status, body });
  } finally {
    client.close();
  }
}

/** shippedHTTPPost implements http_post. */
export async function shippedHTTPPost(signal: AbortSignal | undefined, args: unknown): Promise<string> {
  const req = decodeArgs<{ url: string; body?: unknown; headers?: Record<string, string> }>(args);
  if (req === null) {
    throw new Error("http_post: json: cannot unmarshal value into Go value of type struct");
  }
  // Go: body is the raw JSON text of req.Body; "" becomes "{}"; a non-string
  // JSON value (number, object, array) passes through as its raw JSON.
  let body: string;
  if (req.body === undefined || req.body === null || req.body === "") {
    body = "{}";
  } else if (typeof req.body === "string") {
    body = req.body;
  } else {
    body = JSON.stringify(req.body);
  }
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    headers[k] = v;
  }
  const client = new shippedHTTPClient(["*"], ["POST"], 60_000);
  try {
    const [status, respBody] = await fetchURL(signal, client, ["*"], ["POST"], "POST", req.url ?? "", headers, body);
    return JSON.stringify({ status, body: respBody });
  } finally {
    client.close();
  }
}

// decodeArgs lives in workspace.ts (a leaf module) so this file need not import
// dispatcher.ts.
import { decodeArgs } from "./workspace.js";
