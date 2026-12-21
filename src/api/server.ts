// Ported from internal/api/server.go — the HTTP API server core: the Server
// type, the route mux, middleware chain assembly, per-client rate limiting,
// trusted-proxy-aware client IP resolution, and the OpenAPI-driven route table.
//
// Package api provides the HTTP API server for Nine. It runs as a separate
// process that communicates with the daemon via Unix socket.
//
// The generated router (internal/api/apigen) is deliberately NOT ported; the
// route table is instead derived at startup from the same openapi.yaml the
// generator used (src/api/openapi.yaml), so a route still cannot drift from
// the document by hand. Operation handlers are methods on Server installed by
// the sibling handlers_*.ts files (prototype assignment, the pattern of
// src/runtime), dispatched here by operationId; the auth-session operations
// are installed at the bottom of this file.
//
// Module-cycle note: this file imports the other api files, so they must not
// touch Server's bindings at module-eval time — they export plain functions
// and use server.ts's values only inside function bodies.
import { Buffer } from "node:buffer";
import { patchClassAssign } from "../util/patch.js";
import { nineBin } from "../util/ids.js";
import http from "node:http";
import https from "node:https";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Readable, type Duplex } from "node:stream";

import {
  burstSize,
  getHost,
  getPort,
  getTimeoutSeconds,
  getTrustedProxies,
  rateLimitEnabled,
  requestsPerMinute,
  tlsEnabled,
  uiEnabled,
  type APIConfig,
} from "../config/index.js";
import { value as logsafeValue } from "../logsafe/logsafe.js";
import * as protocol from "../protocol/index.js";
import { Mutex } from "../util/mutex.js";
import { log } from "../util/logger.js";
// TS2307 until internal/webui (v1) is ported; ninev2 ships only web2/, so the
// v1 handler has no dist to serve yet.
import { handler as webuiV1Handler } from "../webui/webui.js";
import {
  authMiddleware,
  corsMiddleware,
  loggingMiddleware,
  rateLimitMiddleware,
  recoveryMiddleware,
} from "./middleware.js";
import { errorBody, requestBindingError } from "./strict.js";
import { loadOpenAPIDoc, registerSpecRoutes } from "./spec.js";
import { validationMiddleware } from "./validate.js";
import {
  createAuthSession,
  deleteAuthSession,
  getAuthSession,
  newSessionStore,
  withHTTPRequest,
  type SessionStore,
} from "./auth_session.js";
import { handleWebSocket, wsPath } from "./websocket.js";
import { handler as webui2Handler } from "./webui2.js";

// ---------------------------------------------------------------------------
// Go net/http surface, adapted to node:http
// ---------------------------------------------------------------------------

/** Header accessor mirroring Go's http.Header: Get returns "" when absent. */
export interface HeaderAccessor {
  get(name: string): string;
  set(name: string, value: string): void;
}

function headerAccessor(
  get: (lower: string) => string | string[] | undefined,
  set: (name: string, value: string) => void,
): HeaderAccessor {
  return {
    get(name) {
      const v = get(name.toLowerCase());
      if (v === undefined) return "";
      return Array.isArray(v) ? v.join(", ") : v;
    },
    set,
  };
}

/**
 * Request wraps http.IncomingMessage with the Go accessors the handlers use
 * (URL.Path, Header.Get, RemoteAddr, PathValue, Cookie, Context, TLS, Body).
 */
/** One AbortController per socket, so repeated Requests on a keep-alive socket do not pile up close listeners. */
const socketCtrls = new WeakMap<object, AbortController>();

function requestSignal(sock: object): AbortSignal {
  let ctrl = socketCtrls.get(sock);
  if (!ctrl) {
    ctrl = new AbortController();
    const c = ctrl;
    (sock as { once: (ev: string, fn: () => void) => void }).once("close", () =>
      c.abort(new Error("context canceled")),
    );
    socketCtrls.set(sock, ctrl);
  }
  return ctrl.signal;
}

export class Request {
  readonly url: URL;
  readonly method: string;
  readonly remoteAddr: string;
  readonly tls: boolean;
  /** Path wildcard values set by the mux (Go's r.PathValue). */
  pathValues: Record<string, string> = {};
  /** Set for HTTP Upgrade requests (the WebSocket route). */
  upgrade: { socket: Duplex; head: Buffer } | null = null;
  private bodyText: string | null = null;
  /** Parsed JSON body, stashed by the request validator before the binder. */
  parsedBody: unknown;
  private hasParsedBody = false;
  private ctx: Context;

  constructor(readonly raw: http.IncomingMessage) {
    this.url = new URL(raw.url ?? "/", "http://localhost");
    this.method = raw.method ?? "GET";
    const sock = raw.socket;
    this.remoteAddr = sock.remoteAddress ? `${sock.remoteAddress}:${sock.remotePort ?? 0}` : "";
    this.tls = (sock as unknown as { encrypted?: boolean }).encrypted === true;
    // Go cancels the request context when the client's connection closes.
    this.ctx = new Context(undefined, requestSignal(sock));
  }

  get header(): HeaderAccessor {
    const raw = this.raw;
    return headerAccessor(
      (lower) => raw.headers[lower],
      (name, value) => {
        raw.headers[name.toLowerCase()] = value;
      },
    );
  }

  pathValue(name: string): string {
    return this.pathValues[name] ?? "";
  }

  cookie(name: string): { name: string; value: string } | undefined {
    const header = this.raw.headers.cookie;
    if (!header) return undefined;
    for (const part of header.split(";")) {
      const eq = part.indexOf("=");
      if (eq < 0) continue;
      const k = part.slice(0, eq).trim();
      if (k !== name) continue;
      let v = part.slice(eq + 1).trim();
      // Go's readCookies unquotes a quoted value.
      if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
      return { name: k, value: v };
    }
    return undefined;
  }

  userAgent(): string {
    return this.header.get("user-agent");
  }

  /** Go's r.Host (the Host header). */
  get host(): string {
    return this.raw.headers.host ?? "";
  }

  context(): Context {
    return this.ctx;
  }

  /** Returns the request carrying ctx (Go's r.WithContext). */
  withContext(ctx: Context): Request {
    this.ctx = ctx;
    return this;
  }

  /** Reads the full request body once (Go's r.Body); cached afterwards. */
  async readBody(): Promise<string> {
    if (this.bodyText !== null) return this.bodyText;
    const chunks: Buffer[] = [];
    for await (const chunk of this.raw) chunks.push(chunk as Buffer);
    this.bodyText = Buffer.concat(chunks).toString("utf8");
    return this.bodyText;
  }

  /** Marks the body as parsed (used by the validator, which reads it first). */
  setParsedBody(v: unknown): void {
    this.parsedBody = v;
    this.hasParsedBody = true;
  }

  get bodyParsed(): boolean {
    return this.hasParsedBody;
  }
}

/**
 * ResponseWriter wraps http.ServerResponse capturing the status code — Go's
 * responseWriter. For upgrade requests (raw === null) writes go to the socket
 * as a raw HTTP response, which is how a refused handshake answers.
 */
export class ResponseWriter {
  statusCode = 200;
  private wroteHead = false;
  private pendingHeaders: [string, string][] = [];

  constructor(
    readonly raw: http.ServerResponse | null,
    readonly upgradeSocket: Duplex | null = null,
  ) {}

  // Handlers treat the writer as the raw stream for lifecycle events
  // (w.on("error")/w.on("close")); delegate to the underlying socket/response.
  on(event: string, fn: (...args: unknown[]) => void): void {
    (this.raw ?? this.upgradeSocket)?.on(event, fn);
  }
  once(event: string, fn: (...args: unknown[]) => void): void {
    (this.raw ?? this.upgradeSocket)?.once(event, fn);
  }
  off(event: string, fn: (...args: unknown[]) => void): void {
    (this.raw ?? this.upgradeSocket)?.off(event, fn);
  }

  get header(): HeaderAccessor {
    const raw = this.raw;
    if (!raw) {
      const pending = this.pendingHeaders;
      return {
        get(name) {
          const v = pending.find(([k]) => k.toLowerCase() === name.toLowerCase());
          return v ? v[1] : "";
        },
        set(name, value) {
          pending.push([name, value]);
        },
      };
    }
    return headerAccessor(
      (lower) => raw.getHeader(lower) as string | string[] | undefined,
      (name, value) => {
        // Go's net/http ignores Set after WriteHeader (logs "superfluous
        // SetHeader"); Node throws. Mirror Go: no-op once headers are sent.
        if (!raw.headersSent) raw.setHeader(name, value);
      },
    );
  }

  writeHeader(code: number): void {
    // Go's wrapper records every WriteHeader call; net/http only honours the
    // first. Mirror both: statusCode tracks the last call, the wire the first.
    this.statusCode = code;
    if (this.raw) {
      if (!this.wroteHead) {
        this.wroteHead = true;
        this.raw.writeHead(code);
      }
    } else if (this.upgradeSocket && !this.wroteHead) {
      this.wroteHead = true;
      const lines = [`HTTP/1.1 ${code} ${http.STATUS_CODES[code] ?? ""}`];
      for (const [k, v] of this.pendingHeaders) lines.push(`${k}: ${v}`);
      this.upgradeSocket.write(lines.join("\r\n") + "\r\n\r\n");
    }
  }

  write(data: string | Uint8Array): boolean {
    if (this.raw) return this.raw.write(data);
    if (this.upgradeSocket) {
      this.upgradeSocket.write(data);
      return true;
    }
    return false;
  }

  end(data?: string | Uint8Array): void {
    if (this.raw) {
      this.raw.end(data);
      return;
    }
    if (this.upgradeSocket) {
      if (data) this.upgradeSocket.write(data);
      this.upgradeSocket.end();
    }
  }

  /** http.Flusher: pushes headers (and any buffered body) to the client. */
  flush(): void {
    this.raw?.flushHeaders();
  }

  // --- http.ServerResponse-compatible aliases, for sibling handlers that type
  // the writer as ServerResponse (the generated Visit methods' signature) ---
  get headersSent(): boolean {
    return this.raw?.headersSent ?? this.wroteHead;
  }
  writeHead(code: number): void {
    this.writeHeader(code);
  }
  setHeader(name: string, value: string): void {
    this.header.set(name, value);
  }
  getHeader(name: string): string | number | string[] | undefined {
    if (this.raw) return this.raw.getHeader(name);
    const v = this.pendingHeaders.find(([k]) => k.toLowerCase() === name.toLowerCase());
    return v ? v[1] : undefined;
  }
  getHeaders(): Record<string, string | number | string[]> {
    if (this.raw) return this.raw.getHeaders() as Record<string, string | number | string[]>;
    const out: Record<string, string> = {};
    for (const [k, v] of this.pendingHeaders) out[k] = v;
    return out;
  }
  removeHeader(name: string): void {
    if (this.raw) this.raw.removeHeader(name);
    else this.pendingHeaders = this.pendingHeaders.filter(([k]) => k.toLowerCase() !== name.toLowerCase());
  }
  flushHeaders(): void {
    this.raw?.flushHeaders();
  }
}

/** Handler is Go's http.Handler: ServeHTTP(w, r). May be async in Node. */
export type Handler = (w: ResponseWriter, r: Request) => void | Promise<void>;

/** MiddlewareFunc is Go's apigen.MiddlewareFunc: func(http.Handler) http.Handler. */
export type MiddlewareFunc = (next: Handler) => Handler;

// ---------------------------------------------------------------------------
// Go context.Context, minimal
// ---------------------------------------------------------------------------

const neverAbort = new AbortController().signal;

/**
 * Context is the subset of Go's context.Context the API package uses:
 * values, cancellation (via AbortSignal), deadlines and AfterFunc.
 */
export class Context {
  private readonly parent: Context | undefined;
  private readonly fixedSignal: AbortSignal | undefined;
  private ownCtrl: AbortController | null = null;
  private readonly vals = new Map<unknown, unknown>();

  constructor(parent?: Context, signal?: AbortSignal) {
    this.parent = parent;
    this.fixedSignal = signal;
  }

  static root(): Context {
    return new Context();
  }

  get signal(): AbortSignal {
    if (this.ownCtrl) return this.ownCtrl.signal;
    if (this.fixedSignal) return this.fixedSignal;
    if (this.parent) return this.parent.signal;
    return neverAbort;
  }

  /** Aborts this context's own controller (internal; used by child/withTimeout). */
  abortWith(reason: unknown): void {
    this.ownCtrl?.abort(reason);
  }

  /** context.WithValue: a child carrying key=value. */
  withValue(key: unknown, value: unknown): Context {
    const c = new Context(this, this.fixedSignal);
    c.vals.set(key, value);
    return c;
  }

  value(key: unknown): unknown {
    if (this.vals.has(key)) return this.vals.get(key);
    return this.parent?.value(key);
  }

  /** context.WithCancel. */
  child(): { ctx: Context; cancel: () => void } {
    const ctrl = new AbortController();
    const c = new Context(this);
    c.ownCtrl = ctrl;
    const onParent = () => ctrl.abort(this.signal.reason ?? new Error("context canceled"));
    const parentSignal = this.signal;
    if (parentSignal.aborted) ctrl.abort(parentSignal.reason ?? new Error("context canceled"));
    else parentSignal.addEventListener("abort", onParent, { once: true });
    return {
      ctx: c,
      cancel: () => {
        parentSignal.removeEventListener("abort", onParent);
        ctrl.abort(new Error("context canceled"));
      },
    };
  }

  /** context.Context.Err(): null until canceled, else the abort reason. */
  err(): Error | null {
    const sig = this.signal;
    if (!sig.aborted) return null;
    const reason = sig.reason;
    if (reason instanceof Error) return reason;
    return new Error("context canceled");
  }

  /** Resolves when the context is canceled (Go's <-ctx.Done()). */
  done(): Promise<void> {
    const sig = this.signal;
    if (sig.aborted) return Promise.resolve();
    return new Promise((resolve) => sig.addEventListener("abort", () => resolve(), { once: true }));
  }
}

/** context.WithTimeout: [ctx, stop]. */
export function withTimeout(parent: Context, ms: number): [Context, () => void] {
  const { ctx, cancel } = parent.child();
  const t = setTimeout(() => ctx.abortWith(new Error("context deadline exceeded")), ms);
  t.unref?.();
  return [
    ctx,
    () => {
      clearTimeout(t);
      cancel();
    },
  ];
}

/** context.AfterFunc: runs fn when ctx is canceled; stop() reports whether it was prevented. */
export function afterFunc(ctx: Context, fn: () => void): () => boolean {
  let ran = false;
  let stopped = false;
  const run = () => {
    if (!ran && !stopped) {
      ran = true;
      fn();
    }
  };
  const sig = ctx.signal;
  if (sig.aborted) {
    run();
    return () => false;
  }
  const onAbort = () => run();
  sig.addEventListener("abort", onAbort, { once: true });
  return () => {
    if (ran) return false;
    stopped = true;
    sig.removeEventListener("abort", onAbort);
    return true;
  };
}

/** Sleeps ms or until the signal aborts; resolves false on abort. */
export function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ---------------------------------------------------------------------------
// JSON with Go's encoding/json semantics
// ---------------------------------------------------------------------------

/**
 * jsonEncode is JSON.stringify with encoding/json's HTML escaping: Go's
 * Marshal/Encoder escape <, >, & (and U+2028/U+2029) by default, and those
 * characters only ever occur inside string literals of valid JSON, so a
 * global replace is safe. nil marshals to "null".
 */
export function jsonEncode(v: unknown): string {
  const s = JSON.stringify(v) ?? "null";
  return s
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** http.Error: plain-text error response. */
export function httpError(w: ResponseWriter, msg: string, code: number): void {
  w.header.set("Content-Type", "text/plain; charset=utf-8");
  w.header.set("X-Content-Type-Options", "nosniff");
  w.writeHeader(code);
  w.end(msg + "\n");
}

/** Writes a JSON response body the way the generated Visit methods do. */
export function writeJSONResponse(
  w: ResponseWriter,
  status: number,
  body: unknown,
  headers?: Record<string, string>,
): void {
  w.header.set("Content-Type", "application/json");
  if (headers) for (const [k, v] of Object.entries(headers)) w.header.set(k, v);
  w.writeHeader(status);
  // json.NewEncoder(w).Encode(...) appends a newline.
  w.end(jsonEncode(body) + "\n");
}

// ---------------------------------------------------------------------------
// Go netip, minimal (parse / unmap / prefix contains / loopback)
// ---------------------------------------------------------------------------

export class IpAddr {
  /** Public only so IpPrefix can build masked addresses; use IpAddr.parse. */
  constructor(readonly big: bigint, readonly bits: 32 | 128) {}

  static parse(s: string): IpAddr | null {
    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
    if (v4) {
      const parts = v4.slice(1).map(Number);
      if (parts.some((p) => p > 255)) return null;
      let big = 0n;
      for (const p of parts) big = (big << 8n) | BigInt(p);
      return new IpAddr(big, 32);
    }
    if (!/^[0-9a-fA-F:]+$/.test(s) || !s.includes(":")) return null;
    return IpAddr.parseV6(s);
  }

  private static parseV6(s: string): IpAddr | null {
    // Split on "::" at most once; each side is groups of 1-4 hex digits, the
    // last of which may be an embedded IPv4 address.
    let head = s;
    let tail: string | null = null;
    const dc = s.indexOf("::");
    if (dc >= 0) {
      if (s.indexOf("::", dc + 1) >= 0) return null;
      head = s.slice(0, dc);
      tail = s.slice(dc + 2);
    }
    const parseGroups = (part: string, allowV4: boolean): bigint[] | null => {
      if (part === "") return [];
      const segs = part.split(":");
      const out: bigint[] = [];
      for (let i = 0; i < segs.length; i++) {
        const seg = segs[i]!;
        if (i === segs.length - 1 && allowV4 && seg.includes(".")) {
          const v4 = IpAddr.parse(seg);
          if (!v4 || v4.bits !== 32) return null;
          out.push((v4.big >> 16n) & 0xffffn, v4.big & 0xffffn);
          return out;
        }
        if (!/^[0-9a-fA-F]{1,4}$/.test(seg)) return null;
        out.push(BigInt(parseInt(seg, 16)));
      }
      return out;
    };
    const h = parseGroups(head, false);
    if (h === null) return null;
    let t: bigint[] = [];
    if (tail !== null) {
      const tt = parseGroups(tail, true);
      if (tt === null) return null;
      t = tt;
    }
    if (tail === null && h.length !== 8) return null;
    if (tail !== null && h.length + t.length > 8) return null;
    const groups = [...h, ...new Array<bigint>(8 - h.length - t.length).fill(0n), ...t];
    if (groups.length !== 8) return null;
    let big = 0n;
    for (const g of groups) big = (big << 16n) | g;
    return new IpAddr(big, 128);
  }

  /** IPv4-mapped IPv6 (::ffff:a.b.c.d) becomes the IPv4 address. */
  unmap(): IpAddr {
    if (this.bits === 128 && this.big >> 32n === 0xffffn) {
      return new IpAddr(this.big & 0xffffffffn, 32);
    }
    return this;
  }

  isLoopback(): boolean {
    if (this.bits === 32) return this.big >> 24n === 127n;
    return this.big === 1n; // ::1
  }

  bitLen(): number {
    return this.bits;
  }

  toString(): string {
    if (this.bits === 32) {
      const b = this.big;
      return `${b >> 24n}.${(b >> 16n) & 0xffn}.${(b >> 8n) & 0xffn}.${b & 0xffn}`;
    }
    const groups: string[] = [];
    for (let i = 0; i < 8; i++) {
      groups.push(((this.big >> BigInt((7 - i) * 16)) & 0xffffn).toString(16));
    }
    // Compress the longest run of >=2 zero groups, like Go's ip.String.
    let bestStart = -1;
    let bestLen = 0;
    let curStart = -1;
    let curLen = 0;
    for (let i = 0; i < 8; i++) {
      if (groups[i] === "0") {
        if (curStart < 0) {
          curStart = i;
          curLen = 1;
        } else curLen++;
        if (curLen > bestLen) {
          bestLen = curLen;
          bestStart = curStart;
        }
      } else {
        curStart = -1;
        curLen = 0;
      }
    }
    if (bestLen < 2) return groups.join(":");
    const left = groups.slice(0, bestStart).join(":");
    const right = groups.slice(bestStart + bestLen).join(":");
    return `${left}::${right}`;
  }
}

export class IpPrefix {
  private constructor(readonly addr: IpAddr, readonly bits: number) {}

  static parse(s: string): IpPrefix | null {
    const slash = s.indexOf("/");
    if (slash >= 0) {
      const addr = IpAddr.parse(s.slice(0, slash));
      const bitsStr = s.slice(slash + 1);
      if (!addr || !/^\d{1,3}$/.test(bitsStr)) return null;
      const bits = Number(bitsStr);
      if (bits > addr.bitLen()) return null;
      return new IpPrefix(addr, bits).masked();
    }
    const addr = IpAddr.parse(s);
    if (!addr) return null;
    return new IpPrefix(addr.unmap(), addr.bitLen());
  }

  masked(): IpPrefix {
    const hostBits = BigInt(this.addr.bitLen() - this.bits);
    const mask = ((1n << BigInt(this.addr.bitLen())) - 1n) ^ ((1n << hostBits) - 1n);
    return new IpPrefix(new IpAddr(this.addr.big & mask, this.addr.bits), this.bits);
  }

  contains(addr: IpAddr): boolean {
    const a = addr.unmap();
    if (a.bits !== this.addr.bits) return false;
    const hostBits = BigInt(this.addr.bitLen() - this.bits);
    const mask = ((1n << BigInt(this.addr.bitLen())) - 1n) ^ ((1n << hostBits) - 1n);
    return (a.big & mask) === (this.addr.big & mask);
  }
}

// ---------------------------------------------------------------------------
// Go http.ServeMux (1.22 patterns), minimal
// ---------------------------------------------------------------------------

interface RouteEntry {
  method: string | null;
  segments: string[]; // "{name}" is a single-segment wildcard
  subtree: boolean;
  pattern: string;
  handler: Handler;
}

function cleanPath(p: string): string {
  if (p === "") return "/";
  if (!p.startsWith("/")) p = "/" + p;
  const trailing = p.length > 1 && p.endsWith("/");
  let out = path.posix.normalize(p);
  if (out === ".") out = "/";
  if (trailing && out !== "/" && !out.endsWith("/")) out += "/";
  return out;
}

/** ServeMux is Go's http.ServeMux with method-prefixed patterns. */
export class ServeMux {
  private routes: RouteEntry[] = [];

  handle(pattern: string, h: Handler): void {
    let method: string | null = null;
    let p = pattern;
    const sp = pattern.indexOf(" ");
    if (sp >= 0) {
      method = pattern.slice(0, sp);
      p = pattern.slice(sp + 1);
    }
    if (!p.startsWith("/")) throw new Error(`pattern ${pattern} must start with /`);
    const subtree = p.endsWith("/") && p !== "/";
    let segments = p.split("/").slice(1);
    if (subtree) segments = segments.slice(0, -1);
    if (segments.some((s) => s === "")) throw new Error(`pattern ${pattern} has empty segment`);
    this.routes.push({ method, segments, subtree, pattern, handler: h });
  }

  handleFunc(pattern: string, f: Handler): void {
    this.handle(pattern, f);
  }

  private match(entry: RouteEntry, segs: string[]): Record<string, string> | null {
    if (entry.subtree) {
      if (segs.length < entry.segments.length) return null;
    } else if (segs.length !== entry.segments.length) return null;
    const values: Record<string, string> = {};
    for (let i = 0; i < entry.segments.length; i++) {
      const pat = entry.segments[i]!;
      const seg = segs[i]!;
      if (pat.startsWith("{") && pat.endsWith("}")) {
        if (seg === "") return null;
        values[pat.slice(1, -1)] = decodeURIComponent(seg);
      } else if (pat !== seg) return null;
    }
    return values;
  }

  /** More specific wins: method match, then literal beats wildcard per segment, then longer. */
  private static better(a: RouteEntry, b: RouteEntry): boolean {
    const am = a.method !== null ? 1 : 0;
    const bm = b.method !== null ? 1 : 0;
    if (am !== bm) return am > bm;
    const n = Math.max(a.segments.length, b.segments.length);
    for (let i = 0; i < n; i++) {
      const as = a.segments[i];
      const bs = b.segments[i];
      if (as === undefined) return false; // b is longer
      if (bs === undefined) return true; // a is longer
      const al = as.startsWith("{") ? 0 : 1;
      const bl = bs.startsWith("{") ? 0 : 1;
      if (al !== bl) return al > bl;
    }
    // Same shape: non-subtree (exact) beats subtree.
    if (a.subtree !== b.subtree) return !a.subtree;
    return false;
  }

  async serve(w: ResponseWriter, r: Request): Promise<void> {
    const pathname = r.url.pathname;
    const cleaned = cleanPath(pathname);
    if (cleaned !== pathname) {
      // Go's mux redirects to the cleaned path, preserving the query.
      w.header.set("Location", cleaned + r.url.search);
      w.writeHeader(301);
      w.end();
      return;
    }
    const segs = pathname.split("/").slice(1);
    let best: RouteEntry | null = null;
    let bestValues: Record<string, string> | null = null;
    const methodMismatches: string[] = [];
    for (const entry of this.routes) {
      const values = this.match(entry, segs);
      if (values === null) continue;
      if (entry.method !== null && entry.method !== r.method) {
        methodMismatches.push(entry.method);
        continue;
      }
      if (best === null || ServeMux.better(entry, best)) {
        best = entry;
        bestValues = values;
      }
    }
    if (best === null) {
      if (methodMismatches.length > 0) {
        w.header.set("Allow", [...new Set(methodMismatches)].join(", "));
        httpError(w, "Method Not Allowed", 405);
        return;
      }
      httpError(w, "404 page not found", 404);
      return;
    }
    r.pathValues = bestValues ?? {};
    await best.handler(w, r);
  }
}

// ---------------------------------------------------------------------------
// Rate limiter
// ---------------------------------------------------------------------------

/**
 * RateLimiter implements a simple token bucket rate limiter. The Go original
 * guards every field with a sync.Mutex; here the methods are synchronous, so
 * the single-threaded event loop makes each critical section atomic without a
 * lock (an async Mutex would force every caller async for no exclusion).
 */
export class RateLimiter {
  tokens: number;
  lastUpdate: Date;

  constructor(readonly limit: number, readonly burst: number) {
    this.tokens = burst;
    this.lastUpdate = new Date();
  }

  allow(): boolean {
    const now = new Date();
    const elapsed = now.getTime() - this.lastUpdate.getTime();

    // Add tokens based on elapsed time. Go: int(elapsed.Seconds() * float64(limit) / 60.0)
    this.tokens += Math.trunc((elapsed / 1000) * (this.limit / 60.0));
    if (this.tokens > this.burst) this.tokens = this.burst;
    this.lastUpdate = now;

    if (this.tokens > 0) {
      this.tokens--;
      return true;
    }
    return false;
  }

  remaining(): number {
    return this.tokens;
  }

  retryAfterSeconds(): number {
    return Math.trunc(60 / this.limit); // Go integer division
  }

  resetSeconds(): number {
    return 60;
  }

  /** idleSince reports when this limiter last saw a request. */
  idleSince(): Date {
    return this.lastUpdate;
  }
}

export function newRateLimiter(limit: number, burst: number): RateLimiter {
  return new RateLimiter(limit, burst);
}

// Bounds on the per-client limiter map.
// rateLimiterTTL is how long an idle limiter is kept. Tokens refill fully
// within one minute, so past that a kept limiter and a fresh one behave
// identically — which is what makes eviction lossless rather than a way of
// handing someone a clean budget early.
const rateLimiterTTLMs = 2 * 60 * 1000; // rateLimiterTTL = 2 * time.Minute
// maxRateLimiters caps the map. Without a cap it grows one entry per distinct
// client address forever: a slow leak in normal use, and the memory cost of a
// wide client base.
const maxRateLimiters = 10000;
// rateLimiterSweepEvery is how often the sweep runs at most, so a busy server
// does not walk the map on every request.
const rateLimiterSweepEveryMs = 30 * 1000;

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

/** Config holds the API server configuration. */
export interface Config {
  apiConfig: APIConfig;
  socketPath: string;
  version: string;
  startTime: Date;
  /** WebUI selects the served web UI: "v1" (default) or "v2" ([webui].ui). */
  webUI: string;
}

/** sync.Once for the lazily built MCP export server (handlers_mcp.ts). */
export class Once {
  private done = false;
  do(fn: () => void): void {
    if (!this.done) {
      this.done = true;
      fn();
    }
  }
}

export class Server {
  config: APIConfig;
  socketPath: string;
  connMu = new Mutex();

  // rateLimiters maps client IPs to their rate limiters, swept by limiterFor
  // so it does not grow one entry per client forever. limiterFor's body is
  // synchronous, so no mutex is needed (see RateLimiter).
  rateLimiters = new Map<string, RateLimiter>();
  lastSweep = new Date(0);

  // trustedProxies is config.APIConfig.trusted_proxies parsed once at
  // construction. Empty means forwarding headers are never believed.
  trustedProxies: IpPrefix[];

  // sessions holds the browser sessions signed in with the API token.
  sessions: SessionStore;

  httpServer: http.Server | null = null;
  httpsServer: https.Server | null = null;
  private addr: string;
  private handler: Handler | null = null;
  version: string;
  startTime: Date;

  // mcpOnce/mcpSrv hold the lazily built MCP export server (handlers_mcp.ts).
  mcpOnce = new Once();
  mcpSrv: unknown;
  // webUI is the configured UI selection ("v1"/"v2"), normalized at construction.
  webUI: string;

  constructor(cfg: Config) {
    let webUI = cfg.webUI;
    if (webUI === "") webUI = "v2"; // ninev2 ships only web2
    this.addr = `${getHost(cfg.apiConfig)}:${getPort(cfg.apiConfig)}`;
    this.config = cfg.apiConfig;
    this.socketPath = cfg.socketPath;

    const trusted = parseTrustedProxies(getTrustedProxies(cfg.apiConfig) ?? []);
    for (const entry of trusted.rejected) {
      log.warn("ignoring unparseable api.trusted_proxies entry; expected an IP or CIDR", "entry", entry);
    }
    this.trustedProxies = trusted.prefixes;

    this.sessions = newSessionStore();
    this.version = cfg.version;
    this.startTime = cfg.startTime;
    this.webUI = webUI;

    // Go sets MaxHeaderBytes: 1 << 20 on the server. Node's bound is the
    // process-wide http.maxHeaderSize (default 16 KiB, getter-only), so raise
    // it here via defineProperty.
    if (http.maxHeaderSize < 1 << 20) {
      Object.defineProperty(http, "maxHeaderSize", { value: 1 << 20, configurable: true });
    }

    const timeoutSec = getTimeoutSeconds(cfg.apiConfig);
    const server = http.createServer((req, res) => {
      const w = new ResponseWriter(res);
      const r = new Request(req);
      if (!this.handler) {
        httpError(w, "server not started", 503);
        return;
      }
      Promise.resolve(this.handler(w, r)).catch((err: unknown) => {
        log.error("unhandled error in API handler", "err", err);
        if (!res.headersSent) httpError(w, "internal server error", 500);
        else res.destroy();
      });
    });
    // Go's ReadTimeout/WriteTimeout bound the request/response; Node's closest
    // per-socket knob is the inactivity timeout. IdleTimeout maps to
    // keepAliveTimeout. (WriteTimeout is deliberately not emulated per
    // response: the SSE/WebSocket responses are long-lived, and in Go the
    // stream handlers lift the deadline explicitly.)
    server.setTimeout(timeoutSec * 1000);
    server.keepAliveTimeout = (timeoutSec + 5) * 1000;
    // Upgrade requests go through the same handler chain, so authentication,
    // rate limiting and logging apply to a WebSocket handshake exactly as they
    // do to every other route.
    server.on("upgrade", (req, socket, head) => {
      const r = new Request(req);
      r.upgrade = { socket, head };
      const w = new ResponseWriter(null, socket);
      if (!this.handler) {
        w.writeHeader(503);
        w.end();
        return;
      }
      Promise.resolve(this.handler(w, r)).catch((err: unknown) => {
        log.error("unhandled error in API upgrade handler", "err", err);
        socket.destroy();
      });
    });
    this.httpServer = server;
  }

  // sweepRateLimiters drops limiters idle beyond the TTL, and if the map is
  // still over the cap, the most idle of what remains.
  //
  // Eviction is safe for the same reason in both cases: a limiter whose tokens
  // have fully refilled carries no state a fresh one would not.
  sweepRateLimiters(now: Date): void {
    for (const [ip, limiter] of this.rateLimiters) {
      if (now.getTime() - limiter.idleSince().getTime() > rateLimiterTTLMs) {
        this.rateLimiters.delete(ip);
      }
    }
    if (this.rateLimiters.size <= maxRateLimiters) return;

    // Still over the cap: evict most-idle first until it fits.
    const entries = [...this.rateLimiters.entries()].map(([ip, l]) => ({
      ip,
      idle: l.idleSince().getTime(),
    }));
    entries.sort((a, b) => a.idle - b.idle);
    for (const e of entries) {
      if (this.rateLimiters.size <= maxRateLimiters) break;
      this.rateLimiters.delete(e.ip);
    }
  }

  // limiterFor returns the limiter for ip, creating it if needed, and sweeps
  // the map on the way when enough time has passed.
  limiterFor(ip: string): RateLimiter {
    const now = new Date();
    if (now.getTime() - this.lastSweep.getTime() >= rateLimiterSweepEveryMs) {
      this.sweepRateLimiters(now);
      this.lastSweep = now;
    }
    let limiter = this.rateLimiters.get(ip);
    if (!limiter) {
      limiter = newRateLimiter(requestsPerMinute(this.config), burstSize(this.config));
      this.rateLimiters.set(ip, limiter);
    }
    return limiter;
  }

  /** Run starts the API server. */
  async run(): Promise<void> {
    log.info("starting nine API server",
      "version", this.version,
      "host", getHost(this.config),
      "port", getPort(this.config),
      "auth_enabled", this.config.auth_token !== "",
      "tls_enabled", tlsEnabled(this.config),
      "rate_limit_enabled", rateLimitEnabled(this.config));
    warnIfExposed(getHost(this.config), this.config.auth_token);

    // Verify daemon is running and we can connect
    if (!(await protocol.canConnect(this.socketPath))) {
      // Try to start the daemon if it's not running
      try {
        await protocol.ensureDaemon(this.socketPath, nineBin()); // Go's os.Args[0] is the nine entry, i.e. argv[1] here
      } catch (err) {
        log.error("daemon not running and could not be started", "err", err);
        throw err;
      }
    }

    // Create the HTTP handler with middleware
    const handler = this.createHandler();
    this.handler = handler;

    // Start the server so we can handle graceful shutdown
    let listenErr: Error | null = null;
    let closed = false;
    const listenP = this.listenAndServe().catch((err: unknown) => {
      if (!closed) {
        listenErr = err as Error;
        log.error("API server error", "err", err);
      }
    });

    // Handle graceful shutdown
    await new Promise<void>((resolve) => {
      process.once("SIGINT", () => resolve());
      process.once("SIGTERM", () => resolve());
    });
    log.info("shutdown signal received; stopping API server...");

    // Create shutdown context with timeout
    const [ctx, stop] = withTimeout(Context.root(), 5000);
    try {
      await this.shutdown(ctx);
    } catch (err) {
      log.error("API server shutdown error", "err", err);
    } finally {
      stop();
    }
    closed = true;
    await listenP;
    if (listenErr) throw listenErr;
    log.info("API server stopped");
  }

  /** ListenAndServe starts the HTTP server. */
  async listenAndServe(): Promise<void> {
    const [host, port] = splitHostPort(this.addr);
    const listen = (srv: http.Server | https.Server): Promise<void> =>
      new Promise((resolve, reject) => {
        const onErr = (err: Error) => {
          srv.off("close", onClose);
          reject(err);
        };
        // Go's ListenAndServe returns ErrServerClosed after Shutdown; treat a
        // close-before-error as that (no error logged).
        const onClose = () => {
          srv.off("error", onErr);
          resolve();
        };
        srv.once("error", onErr);
        srv.once("close", onClose);
        srv.listen(port, host);
      });

    if (tlsEnabled(this.config)) {
      log.info("starting API server with TLS", "addr", this.addr);
      const [cert, key] = await Promise.all([
        readFile(this.config.tls.cert_path),
        readFile(this.config.tls.key_path),
      ]);
      const srv = https.createServer({ cert, key }, (req, res) => {
        this.httpServer?.emit("request", req, res);
      });
      srv.on("upgrade", (req, socket, head) => {
        this.httpServer?.emit("upgrade", req, socket, head);
      });
      this.httpsServer = srv;
      await listen(srv);
      return;
    }

    log.info("starting API server", "addr", this.addr);
    await listen(this.httpServer!);
  }

  /** Shutdown stops the API server. */
  async shutdown(ctx: Context): Promise<void> {
    const srv = (this.httpsServer ?? this.httpServer)!;
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(t);
        reject(ctx.err() ?? new Error("shutdown timed out"));
      };
      const t = setTimeout(onAbort, 5000);
      t.unref?.();
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      // Go's Shutdown closes idle connections immediately and waits for the
      // active ones; Node's close() + closeIdleConnections() is the same shape.
      srv.closeIdleConnections?.();
      srv.close(() => {
        clearTimeout(t);
        ctx.signal.removeEventListener("abort", onAbort);
        resolve();
      });
    });
  }

  /** createHandler creates the HTTP handler with all middleware and routes. */
  createHandler(): Handler {
    // Create the base router
    const mux = new ServeMux();

    // Register routes
    this.registerRoutes(mux);

    // Wrap with middleware. Order matters: the chain is built inside-out, so
    // this runs recovery -> logging -> CORS -> rate limit -> auth -> mux.
    //
    // Rate limiting sits OUTSIDE auth deliberately. With auth outermost a
    // rejected request short-circuits before the limiter is consulted, which
    // leaves bearer-token guessing completely unthrottled — the one request
    // class that most needs a ceiling. CORS stays outside both so preflight
    // still answers without a token.
    let handler: Handler = (w, r) => mux.serve(w, r);
    handler = authMiddleware(this, handler);
    handler = rateLimitMiddleware(this, handler);
    handler = corsMiddleware(this, handler);
    handler = loggingMiddleware(this, handler);
    handler = recoveryMiddleware(this, handler);

    if (!uiEnabled(this.config)) {
      return handler;
    }

    // The web UI is static and holds no secret, so its files are served
    // outside auth and the rate limiter: a page load fetches several files,
    // and counting them would spend the budget its API calls need. Everything
    // it does goes through the API paths, which keep the full chain.
    // ninev2 ships only web2, so it is the default UI (the Go default "v1"
    // served the old UI, which is not part of this port).
    let uiHandler: Handler = webui2Handler();
    if (this.webUI === "v1") {
      uiHandler = webuiV1Handler();
    }
    const ui = loggingMiddleware(this, recoveryMiddleware(this, uiHandler));
    return (w, r) => {
      if (isAPIPath(r.url.pathname)) {
        void handler(w, r);
        return;
      }
      void ui(w, r);
    };
  }

  // registerRoutes mounts the document's operations plus the document routes.
  //
  // Every operation is routed from internal/api/openapi.yaml: apigen derived
  // the patterns and the parameter binding from the document, so a route
  // cannot drift from it by hand. Only the OpenAPI document itself is
  // registered separately, since it is not an operation the document describes.
  registerRoutes(mux: ServeMux): void {
    const doc = loadOpenAPIDoc();
    // Validation is scoped to the generated routes, so the routes that serve
    // the document are not checked against it. Without ErrorHandlerFunc a
    // binding failure returns net/http's plain-text default, which a client
    // parsing our error envelope cannot decode.
    const middlewares = validationMiddleware(this);
    const errorHandlerFunc = requestBindingError;

    const paths = (doc as { paths?: Record<string, Record<string, unknown>> }).paths ?? {};
    for (const [p, item] of Object.entries(paths)) {
      for (const method of ["get", "put", "post", "delete", "options", "head", "patch"] as const) {
        const op = item[method] as Record<string, unknown> | undefined;
        if (!op || typeof op !== "object") continue;
        const operationId = op.operationId as string | undefined;
        if (!operationId) continue;
        const pattern = `${method.toUpperCase()} ${apiBasePath}${p}`;
        mux.handle(
          pattern,
          operationHandler(
            this,
            op as unknown as OperationSpec,
            successStatus(op),
            middlewares,
            errorHandlerFunc,
            operationId,
          ),
        );
      }
    }

    registerSpecRoutes(this, mux);

    // The WebSocket transport is outside the document (OpenAPI cannot describe
    // one) and outside /api/v1 (spec/contracts/api.md API-STREAM-1).
    mux.handleFunc(`GET ${wsPath}`, (w, r) => {
      void handleWebSocket(this, w, r);
    });

    // The MCP export endpoint is outside the document for the same reason
    // (adr/modular_nine.md §6, P6) but inside /api/, so the auth chain covers
    // it like every other API route.
    mux.handle("/api/v1/mcp", (w, r) => {
      void this.mcpHandler()(w, r);
    });
  }

  /**
   * getDaemonClient returns a connected client to the daemon.
   * Each call returns a fresh connection — handlers close their own, so a
   * shared pooled connection would be closed by the first handler and break
   * every subsequent request.
   */
  async getDaemonClient(): Promise<protocol.Client> {
    return this.connMu.withLock(async () => {
      try {
        return await protocol.Client.connect(this.socketPath);
      } catch (err) {
        throw new Error(`failed to connect to daemon: ${(err as Error).message}`, { cause: err });
      }
    });
  }

  /**
   * clientIP returns the address rate limiting is keyed on.
   *
   * X-Forwarded-For and X-Real-IP are set by whoever sent the request, so they
   * are only consulted when the transport peer is itself a configured trusted
   * proxy. Believing them unconditionally hands any client a fresh rate-limit
   * bucket per request for the cost of one varying header, which makes the
   * limiter decorative. With no trusted proxies configured — the default — the
   * headers are ignored and the peer address wins.
   */
  clientIP(r: Request): string {
    const peer = peerAddr(r);
    if (!peer || !this.trustsProxy(peer)) {
      return remoteHost(r);
    }

    // The peer is a proxy we run, so the forwarding chain is credible up to
    // the first hop we do not run. Walking right to left stops at the last
    // address an untrusted client could not have forged: everything further
    // left was supplied by the client itself.
    const xff = r.header.get("X-Forwarded-For");
    if (xff !== "") {
      const hops = xff.split(",");
      for (let i = hops.length - 1; i >= 0; i--) {
        const hop = IpAddr.parse(hops[i]!.trim());
        if (!hop) continue;
        const h = hop.unmap();
        if (!this.trustsProxy(h)) return h.toString();
      }
    }

    const xri = r.header.get("X-Real-IP").trim();
    if (xri !== "") {
      const addr = IpAddr.parse(xri);
      if (addr) return addr.unmap().toString();
    }

    return peer.toString();
  }

  /** trustsProxy reports whether addr is one of the configured reverse proxies. */
  trustsProxy(addr: IpAddr): boolean {
    for (const prefix of this.trustedProxies) {
      if (prefix.contains(addr)) return true;
    }
    return false;
  }
}

/** apiBasePath prefixes every operation the document declares. The router and the request validator both need it, and they must agree. */
export const apiBasePath = "/api/v1";

/** NewServer creates a new API server instance. */
export function newServer(cfg: Config): Server {
  return new Server(cfg);
}

/**
 * parseTrustedProxies converts config entries into prefixes, accepting both
 * CIDR blocks and bare addresses. Unparseable entries are returned rather than
 * silently dropped so the caller can warn: a typo here fails open, quietly
 * restoring the header spoofing the allowlist exists to prevent.
 */
export function parseTrustedProxies(entries: string[]): { prefixes: IpPrefix[]; rejected: string[] } {
  const prefixes: IpPrefix[] = [];
  const rejected: string[] = [];
  for (let entry of entries) {
    entry = entry.trim();
    if (entry === "") continue;
    const prefix = IpPrefix.parse(entry);
    if (prefix) {
      prefixes.push(prefix);
      continue;
    }
    rejected.push(entry);
  }
  return { prefixes, rejected };
}

/**
 * isLoopbackHost reports whether host reaches only the local machine. An
 * unresolvable name is treated as non-loopback: the exposure warning below
 * should err toward warning, not toward silence.
 */
export function isLoopbackHost(host: string): boolean {
  let h = host.toLowerCase().trim();
  h = h.replace(/^\[/, "").replace(/\]$/, "");
  if (h === "localhost") return true;
  const ip = IpAddr.parse(h);
  if (ip) return ip.isLoopback();
  return false;
}

/**
 * warnIfExposed says so when the server is reachable from the network with no
 * authentication in front of it.
 *
 * The API can start conversations, and a conversation can run shell commands,
 * so an unauthenticated listener on a routable address is a remote shell. Auth
 * exists — `[api] auth_token`, `--auth-token`, `NINE_API_AUTH_TOKEN` — it is
 * simply off until set, and "auth_enabled=false" in a structured startup line
 * is not a thing anyone reads. This is a warning rather than a refusal because
 * the published image binds 0.0.0.0 by default (docker/s6/runtime), and a
 * refusal would stop it booting.
 */
export function warnIfExposed(host: string, authToken: string): void {
  if (authToken !== "" || isLoopbackHost(host)) return;
  log.warn("API and web UI are listening on a non-loopback address with NO authentication — " +
    "anyone who can reach this port can start conversations, which can run shell commands. " +
    "Set [api] auth_token (or --auth-token / NINE_API_AUTH_TOKEN), " +
    "or publish the port to loopback only (-p 127.0.0.1:8080:8080)",
    "host", host);
}

/** writeError writes an error response. */
export function writeError(
  w: ResponseWriter,
  statusCode: number,
  code: string,
  message: string,
  details: Record<string, unknown> | null,
): void {
  w.header.set("Content-Type", "application/json");
  w.writeHeader(statusCode);
  // json.NewEncoder(w).Encode(...) appends a newline.
  w.end(jsonEncode(errorBody(code, message, details)) + "\n");
}

/** isAPIPath reports a path the API owns rather than the web UI. */
export function isAPIPath(p: string): boolean {
  return p === "/api" || p === "/ws" || p.startsWith("/api/") || p.startsWith("/ws/");
}

/**
 * peerAddr parses the transport peer address out of RemoteAddr. It reports
 * null for anything unparseable (a Unix socket peer, say), which callers must
 * treat as untrusted rather than as a match.
 */
export function peerAddr(r: Request): IpAddr | null {
  const addr = IpAddr.parse(remoteHost(r));
  if (!addr) return null;
  return addr.unmap();
}

/**
 * remoteHost strips the port from RemoteAddr, falling back to the raw value
 * so a peer that carries no port still produces a stable rate-limit key.
 */
export function remoteHost(r: Request): string {
  const addr = r.remoteAddr;
  // net.SplitHostPort equivalent (handles "[::1]:80", falls back to raw).
  const close = addr.indexOf("]");
  if (addr.startsWith("[") && close >= 0) return addr.slice(1, close);
  const colon = addr.indexOf(":");
  if (colon >= 0 && addr.indexOf(":", colon + 1) < 0) return addr.slice(0, colon);
  return addr;
}

function splitHostPort(addr: string): [string, number] {
  const idx = addr.lastIndexOf(":");
  if (idx < 0) return [addr, 80];
  const host = addr.slice(0, idx).replace(/^\[/, "").replace(/\]$/, "");
  const port = Number(addr.slice(idx + 1));
  return [host, Number.isSafeInteger(port) && port > 0 ? port : 80];
}

// ---------------------------------------------------------------------------
// The document-driven operation router (the apigen strict-handler plumbing)
// ---------------------------------------------------------------------------

/** StrictHandlerFunc is apigen.StrictHandlerFunc. */
export type StrictHandlerFunc = (
  ctx: Context,
  w: ResponseWriter,
  r: Request,
  request: unknown,
) => unknown | Promise<unknown>;

/** StrictMiddlewareFunc is apigen.StrictMiddlewareFunc. */
export type StrictMiddlewareFunc = (f: StrictHandlerFunc, operationID: string) => StrictHandlerFunc;

/** Binding error handler (StdHTTPServerOptions.ErrorHandlerFunc). */
export type BindingErrorHandler = (w: ResponseWriter, r: Request, err: Error) => void;

// oapi-codegen's common initialisms, applied when turning a parameter name
// into a field name ("Last-Event-ID" → LastEventID, "rowid" → Rowid).
const initialisms = new Set([
  "ACL", "API", "ASCII", "CPU", "CSS", "DNS", "EOF", "GUID", "HTML", "HTTP",
  "HTTPS", "ID", "IP", "JSON", "LHS", "QPS", "RAM", "RHS", "RPC", "SLA",
  "SMTP", "SQL", "SSH", "TCP", "TLS", "TTL", "UDP", "UI", "UID", "UUID",
  "URI", "URL", "UTF8", "VM", "XML", "XMPP", "XSRF", "XSS",
]);

/** oapi-codegen's ToCamelCase: split on non-alphanumerics, initialisms uppercased. */
export function toCamelCase(s: string): string {
  const parts = s.split(/[^A-Za-z0-9]+/).filter((p) => p !== "");
  return parts
    .map((p) => {
      const up = p.toUpperCase();
      if (initialisms.has(up)) return up;
      return p.charAt(0).toUpperCase() + p.slice(1);
    })
    .join("");
}

class RequiredParamError extends Error {
  constructor(readonly paramName: string) {
    super(`Query argument ${paramName} is required, but not found`);
  }
}

class RequiredHeaderError extends Error {
  constructor(readonly paramName: string) {
    super(`Header parameter ${paramName} is required, but not found`);
  }
}

class InvalidParamFormatError extends Error {
  constructor(readonly paramName: string, readonly err: Error) {
    super(`Invalid format for parameter ${paramName}: ${err.message}`, { cause: err });
  }
}

export type ParamSpec = {
  name: string;
  in: string;
  required?: boolean;
  explode?: boolean;
  schema?: Record<string, unknown>;
};

export interface OperationSpec {
  operationId: string;
  parameters?: ParamSpec[];
  requestBody?: { required?: boolean; content?: Record<string, { schema?: unknown }> };
}

function parseScalar(type: string | undefined, format: string | undefined, v: string): unknown {
  switch (type) {
    case "integer": {
      if (!/^[+-]?\d+$/.test(v)) {
        throw new Error(`strconv.ParseInt: parsing ${JSON.stringify(v)}: invalid syntax`);
      }
      const n = Number(v);
      if (!Number.isSafeInteger(n)) {
        throw new Error(`strconv.ParseInt: parsing ${JSON.stringify(v)}: value out of range`);
      }
      void format;
      return n;
    }
    case "number": {
      const n = Number(v);
      if (Number.isNaN(n)) throw new Error(`strconv.ParseFloat: parsing ${JSON.stringify(v)}: invalid syntax`);
      return n;
    }
    case "boolean": {
      switch (v) {
        case "1": case "t": case "T": case "TRUE": case "true": case "True": return true;
        case "0": case "f": case "F": case "FALSE": case "false": case "False": return false;
        default: throw new Error(`strconv.ParseBool: parsing ${JSON.stringify(v)}: invalid syntax`);
      }
    }
    default:
      return v;
  }
}

function bindParamValue(param: ParamSpec, rawValues: string[]): unknown {
  const schema = param.schema ?? {};
  const type = schema.type as string | undefined;
  const format = schema.format as string | undefined;
  if (type === "array") {
    const items = (schema.items ?? {}) as Record<string, unknown>;
    const itemType = items.type as string | undefined;
    const itemFormat = items.format as string | undefined;
    let values: string[];
    if (param.explode === false) values = rawValues.flatMap((v) => v.split(","));
    else values = rawValues;
    return values.map((v) => parseScalar(itemType, itemFormat, v));
  }
  return parseScalar(type, format, rawValues[0] ?? "");
}

/** The 2xx status an operation's document declares (200, 201, …), else 200. */
function successStatus(op: Record<string, unknown>): number {
  const responses = op.responses as Record<string, unknown> | undefined;
  if (responses) {
    const codes = Object.keys(responses)
      .map(Number)
      .filter((n) => Number.isInteger(n) && n >= 200 && n < 300)
      .sort((a, b) => a - b);
    if (codes.length > 0) return codes[0]!;
  }
  return 200;
}

/** HTTP status for an errorBody() code returned by a handler. */
const errorStatusByCode: Record<string, number> = {
  invalid_request: 400,
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  too_many_requests: 429,
  server_error: 500,
  not_implemented: 501,
  service_unavailable: 503,
  timeout: 504,
};

function isErrorResponse(resp: unknown): resp is { error: { code: string; message: string; details?: Record<string, unknown> } } {
  if (resp === null || typeof resp !== "object") return false;
  const err = (resp as Record<string, unknown>).error;
  return (
    err !== null &&
    typeof err === "object" &&
    typeof (err as Record<string, unknown>).code === "string" &&
    typeof (err as Record<string, unknown>).message === "string"
  );
}

/**
 * Writes an operation handler's return value, following the conventions the
 * handler files use: an errorBody() envelope maps its code to a status; an
 * object with a visit method (or the generated-style visit<Op>Response) writes
 * the response itself (SSE streams, file downloads, cookie-bearing replies);
 * anything else is the success payload, JSON-encoded at the operation's 2xx
 * status.
 */
async function writeOperationResponse(
  w: ResponseWriter,
  operationId: string,
  status: number,
  resp: unknown,
): Promise<void> {
  if (resp === null || resp === undefined) return;
  if (isErrorResponse(resp)) {
    writeError(w, errorStatusByCode[resp.error.code] ?? 500, resp.error.code, resp.error.message, resp.error.details ?? null);
    return;
  }
  if (typeof resp === "object") {
    const visitName = `visit${operationId.charAt(0).toUpperCase()}${operationId.slice(1)}Response`;
    const rec = resp as Record<string, unknown>;
    const visit = (rec[visitName] ?? rec.visit) as unknown;
    if (typeof visit === "function") {
      await (visit as (w: ResponseWriter) => unknown).call(resp, w);
      return;
    }
  }
  writeJSONResponse(w, status, resp);
}

/**
 * operationHandler reproduces what apigen's ServerInterfaceWrapper +
 * strictHandler generate per operation: bind path/query/header params (errors
 * go to ErrorHandlerFunc), run the http middlewares (the request validator),
 * bind the JSON body (errors are plain-text 400, the strict handler's
 * RequestErrorHandlerFunc default), call Server[operationId] through the
 * strict middlewares (withHTTPRequest), then write the returned response.
 *
 * The request object carries the document's raw parameter names as fields —
 * path params at the top level (request.id), query/header params under
 * request.params (request.params.limit, request.params["Last-Event-ID"]), the
 * decoded JSON body as request.body.
 */
function operationHandler(
  s: Server,
  op: OperationSpec,
  status: number,
  middlewares: MiddlewareFunc[],
  errorHandlerFunc: BindingErrorHandler,
  operationId: string,
): Handler {
  const strictMiddlewares: StrictMiddlewareFunc[] = [withHTTPRequest];
  const params = op.parameters ?? [];
  const hasBody = op.requestBody !== undefined;
  const bodyRequired = op.requestBody?.required === true;

  return async (w, r) => {
    // --- wrapper-level binding: path, query, header parameters ---
    const request: Record<string, unknown> = {};
    const paramsObj: Record<string, unknown> = {};
    try {
      // A scalar that fails to parse becomes InvalidParamFormatError, the way
      // the generated wrapper wraps the oapi-codegen runtime's error.
      const bindOrFormatError = (param: ParamSpec, values: string[]): unknown => {
        try {
          return bindParamValue(param, values);
        } catch (err) {
          if (err instanceof InvalidParamFormatError) throw err;
          throw new InvalidParamFormatError(param.name, err as Error);
        }
      };
      for (const param of params) {
        if (param.in === "path") {
          const v = r.pathValue(param.name);
          if (v === "" && param.required) {
            throw new InvalidParamFormatError(param.name, new Error("path parameter is required"));
          }
          request[param.name] = bindOrFormatError(param, [v]);
        } else if (param.in === "query") {
          const values = r.url.searchParams.getAll(param.name);
          if (values.length === 0) {
            if (param.required) throw new RequiredParamError(param.name);
            continue;
          }
          paramsObj[param.name] = bindOrFormatError(param, values);
        } else if (param.in === "header") {
          const v = r.header.get(param.name);
          if (v === "") {
            if (param.required) throw new RequiredHeaderError(param.name);
            continue;
          }
          paramsObj[param.name] = bindOrFormatError(param, [v]);
        }
      }
    } catch (err) {
      errorHandlerFunc(w, r, err as Error);
      return;
    }
    if (params.length > 0) request.params = paramsObj;

    // --- strict handler: body binding, then the strict middlewares ---
    let chained: StrictHandlerFunc = async (ctx, w2, r2, req) => {
      const fn = (s as unknown as Record<string, unknown>)[operationId];
      if (typeof fn !== "function") {
        responseErrorHandler(w2, r2, new Error(`no handler for operation ${operationId}`));
        return;
      }
      let response: unknown;
      try {
        response = await (fn as (ctx: Context, req: unknown) => unknown).call(s, ctx, req);
      } catch (err) {
        responseErrorHandler(w2, r2, err as Error);
        return;
      }
      await writeOperationResponse(w2, operationId, status, response);
    };
    for (const mw of strictMiddlewares) chained = mw(chained, operationId);

    const core: Handler = async (w2, r2) => {
      if (hasBody) {
        const raw = await r2.readBody();
        // A binary (application/octet-stream) body binds as the raw bytes the
        // way the generated Go code binds []byte / io.Reader — JSON.parse
        // would 400 every raw workspace-file write.
        const binary = op.requestBody?.content !== undefined && "application/octet-stream" in op.requestBody.content;
        if (binary) {
          // The generated Go code binds a binary body as io.Reader; a stream
          // over the read bytes is the equivalent the handlers consume.
          request.body = Readable.from([Buffer.from(raw, "utf8")]);
        } else {
          if (raw === "") {
            // An absent optional body binds as nil (Go's EOF on a not-required
            // body); only a required one is an error.
            if (bodyRequired) {
              requestErrorHandler(w2, r2, new Error("can't decode JSON body: EOF"));
              return;
            }
          } else {
            try {
              request.body = r2.bodyParsed ? r2.parsedBody : JSON.parse(raw);
            } catch (err) {
              const text = raw === "" ? "EOF" : (err as Error).message;
              requestErrorHandler(w2, r2, new Error(`can't decode JSON body: ${text}`));
              return;
            }
          }
        }
      }
      await chained(r2.context(), w2, r2, request);
    };

    let h = core;
    for (const mw of middlewares) h = mw(h);
    await h(w, r);
  };
}

/** The strict handler's default RequestErrorHandlerFunc: plain-text 400. */
function requestErrorHandler(w: ResponseWriter, _r: Request, err: Error): void {
  httpError(w, err.message, 400);
}

/** The strict handler's default ResponseErrorHandlerFunc: plain-text 500. */
function responseErrorHandler(w: ResponseWriter, _r: Request, err: Error): void {
  httpError(w, err.message, 500);
}

// ---------------------------------------------------------------------------
// Server methods installed from sibling files.
// ---------------------------------------------------------------------------

// The auth-session operations are dispatched by operationId like every other
// operation, so they are methods on Server; installed here (server.ts is
// evaluated before any sibling that prototype-assigns, and auth_session.ts
// itself only uses server.ts's bindings inside function bodies).
patchClassAssign(() => Server, {
  getAuthSession: function (this: Server, ctx: Context, req: unknown) {
    return getAuthSession(this, ctx, req as GetAuthSessionRequestObject);
  },
  createAuthSession: function (this: Server, ctx: Context, req: unknown) {
    return createAuthSession(this, ctx, req as CreateAuthSessionRequestObject);
  },
  deleteAuthSession: function (this: Server, ctx: Context, req: unknown) {
    return deleteAuthSession(this, ctx, req as DeleteAuthSessionRequestObject);
  },
});

// Hand-written stand-ins for the apigen request-object types of the three
// auth-session operations (the generated module is not ported).
import type {
  CreateAuthSessionRequestObject,
  DeleteAuthSessionRequestObject,
  GetAuthSessionRequestObject,
} from "./auth_session.js";

export interface Server {
  /** mcpHandler is installed by handlers_mcp.ts (prototype assignment). */
  mcpHandler(): Handler;
}
