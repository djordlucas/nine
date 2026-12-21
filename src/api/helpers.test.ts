import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { Request, ResponseWriter, Server, type Config } from "./server.js";
import type { APIConfig } from "../config/index.js";
import type { Duplex } from "node:stream";
import { PassThrough } from "node:stream";
import "./index.js";

// Port of internal/api's httptest-based test setup (server_test.go's do(),
// validate_test.go's do/decodeErr): each test server runs on an ephemeral
// loopback port, so tests hit a real HTTP stack without touching anything
// outside the sandbox.
const servers: http.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

// baseConfig mirrors Go's zero config.APIConfig with rate limiting on.
export function baseConfig(over: Partial<APIConfig> = {}): APIConfig {
  return {
    enabled: true,
    port: 0,
    host: "127.0.0.1",
    auth_token: "",
    timeout_seconds: 30,
    max_connections: 100,
    cors_origins: null,
    trusted_proxies: null,
    rate_limit: { enabled: true, requests_per_minute: 60, burst_size: 10 },
    tls: { enabled: false, cert_file: "", key_file: "" },
    ...over,
  } as APIConfig;
}

// startTestServer wires a Server's handler into a loopback HTTP server and
// returns its base URL.
export async function startTestServer(over: Partial<Config> = {}, cfgOver: Partial<APIConfig> = {}): Promise<string> {
  const s = new Server({
    apiConfig: baseConfig(cfgOver),
    socketPath: over.socketPath ?? "/nonexistent/nine-api-test.sock",
    version: "test",
    startTime: new Date(),
    webUI: "v2",
  });
  const handler = s.createHandler();
  const server = http.createServer((req, res) => {
    const w = new ResponseWriter(res);
    const r = new Request(req);
    Promise.resolve(handler(w, r))
      .catch((err: unknown) => {
        res.destroy(err instanceof Error ? err : new Error(String(err)));
      })
      // Go's net/http drains an unread request body; Node destroys the socket
      // instead, which the client reads as a truncated response.
      .finally(() => {
        req.resume();
      });
  });
  // Upgrade requests go through the same handler chain, the way the server's
  // own listener wires them (server.ts): auth and rate limiting apply to a
  // WebSocket handshake exactly as they do to every other route.
  server.on("upgrade", (req, socket, head) => {
    const r = new Request(req);
    r.upgrade = { socket, head };
    const w = new ResponseWriter(null, socket);
    Promise.resolve(handler(w, r)).catch((err: unknown) => {
      socket.destroy(err instanceof Error ? err : new Error(String(err)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const addr = server.address() as { address: string; port: number };
  return `http://${addr.address}:${addr.port}`;
}

// do performs one request against a base URL, the Go tests' do() equivalent.
// It uses node's http client rather than fetch because a GET or DELETE with a
// body is part of what these tests exercise.
export async function doReq(
  base: string,
  method: string,
  target: string,
  body?: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string>; setCookies: string[]; text: string; json(): unknown }> {
  const u = new URL(`${base}${target}`);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname + u.search,
        method,
        headers: body !== undefined
          ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)), ...headers }
          : headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const outHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            outHeaders[k] = Array.isArray(v) ? v.join(", ") : String(v);
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: outHeaders,
            setCookies: res.headers["set-cookie"] ?? [],
            text,
            json: () => JSON.parse(text),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

// decodeErr reads the error envelope a failure must carry.
export function decodeErr(w: { json(): unknown }): { error: { code: string; message: string } } {
  return w.json() as { error: { code: string; message: string } };
}

// makeRequest builds a Request around a bare IncomingMessage the way the
// server's own entry point does, for direct middleware invocation.
export function makeRequest(method: string, url: string, headers: Record<string, string> = {}, remoteAddr?: string): Request {
  const raw = new http.IncomingMessage(new PassThrough() as unknown as import("node:net").Socket);
  raw.url = url;
  raw.method = method;
  raw.headers = {};
  if (remoteAddr !== undefined) {
    const [host, port] = remoteAddr.split(":");
    const sock = raw.socket as unknown as { remoteAddress: string | null | undefined; remotePort: number };
    sock.remoteAddress = host;
    sock.remotePort = Number(port ?? 0);
  }
  for (const [k, v] of Object.entries(headers)) raw.headers[k.toLowerCase()] = v;
  return new Request(raw);
}

// captureWriter records headers, status and body without a real socket: a
// ResponseWriter over a PassThrough "upgrade" stream, which is where the
// no-raw branch writes.
export function captureWriter(): { w: ResponseWriter; body(): string } {
  const chunks: Buffer[] = [];
  const sock = new PassThrough();
  sock.on("data", (c: Buffer) => chunks.push(c));
  const w = new ResponseWriter(null, sock as unknown as Duplex);
  return {
    w,
    body: () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const i = raw.indexOf("\r\n\r\n");
      return i === -1 ? raw : raw.slice(i + 4);
    },
  };
}

import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Msg } from "../protocol/index.js";

// scriptedDaemon answers each request with reply(msg), the Go tests'
// scriptedDaemon equivalent: a real Unix socket speaking newline-delimited
// JSON, so what is tested is the HTTP mapping of the replies the daemon
// actually sends.
const daemonSockets: net.Server[] = [];
const daemonDirs: string[] = [];
afterEach(() => {
  for (const s of daemonSockets.splice(0)) s.close();
  for (const d of daemonDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

export function scriptedDaemon(reply: (m: Msg) => Msg[]): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-api-daemon-"));
  daemonDirs.push(dir);
  const sock = path.join(dir, "d.sock");
  const ln = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim() === "") continue;
        let m: Msg;
        try {
          m = JSON.parse(line) as Msg;
        } catch {
          continue;
        }
        for (const r of reply(m)) {
          conn.write(JSON.stringify(r) + "\n");
        }
      }
    });
  });
  ln.listen(sock);
  daemonSockets.push(ln);
  return sock;
}

// apiServerAt returns a base URL whose API talks to the scripted daemon.
export async function apiServerAt(sock: string, cfgOver: Partial<APIConfig> = {}): Promise<string> {
  return startTestServer({ socketPath: sock }, cfgOver);
}

// textReply/errReply mirror the Go tests' reply shorthands.
export function textReply(typ: Msg["type"], v: unknown): Msg[] {
  return [{ type: typ, text: JSON.stringify(v) } as Msg];
}

export function errReply(text: string): Msg[] {
  return [{ type: "error", text } as Msg];
}

// The file is a helper library the other suites import; this keeps vitest from
// reporting it as a test file with no suite.
describe("api test helpers", () => {
  it("shapes reply shorthands as single daemon messages", () => {
    expect(textReply("response", { ok: true })).toEqual([
      { type: "response", text: `{"ok":true}` } as Msg,
    ]);
    expect(errReply("gone")).toEqual([{ type: "error", text: "gone" } as Msg]);
  });
});
