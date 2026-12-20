// Port of internal/notify/email.go. Node has no net/smtp, so the subset of
// that package EmailSink uses is ported below on node:net / node:tls: the 220
// greeting, EHLO (HELO fallback), STARTTLS, AUTH PLAIN (with
// smtp.PlainAuth's TLS-or-localhost rule), MAIL/RCPT/DATA with textproto
// dot-encoding, and QUIT — same commands, same wire format, same error strings.
import net from "node:net";
import tls from "node:tls";
import { Buffer } from "node:buffer";

import type { Notification, Sink } from "./notify.js";

// EmailSink delivers the notification as an email over SMTP (net/smtp).
// Port 465 means implicit TLS; anything else (default 587) is plain + STARTTLS
// when the server offers it. AUTH is used only when Username is set.
export interface EmailSinkInit {
  host: string;
  port: number;
  from: string;
  to: string[] | null;
  username: string;
  password: string;
  subject: string; // defaults to "nine notification"
}

export class EmailSink implements Sink {
  readonly host: string;
  readonly port: number;
  readonly from: string;
  readonly to: string[] | null;
  readonly username: string;
  readonly password: string;
  readonly subject: string;

  constructor(init: EmailSinkInit) {
    this.host = init.host;
    this.port = init.port;
    this.from = init.from;
    this.to = init.to;
    this.username = init.username;
    this.password = init.password;
    this.subject = init.subject;
  }

  name(): string {
    return "email:" + this.host;
  }

  async send(_signal: AbortSignal | undefined, n: Notification): Promise<void> {
    // Go's net/smtp calls are blocking and take no context; the signal is
    // accepted to satisfy Sink and ignored, exactly as Go ignores ctx here.
    let port = this.port;
    if (port === 0) {
      port = 587;
    }
    const addr = joinHostPort(this.host, String(port));

    let subject = this.subject;
    if (subject === "") {
      subject = "nine notification";
    }
    const body =
      `From: ${this.from}\r\nTo: ${(this.to ?? []).join(", ")}\r\nSubject: ${subject}\r\n` +
      `Content-Type: text/plain; charset=utf-8\r\n\r\n${n.message}\r\n`;

    const auth = this.username !== "" ? plainAuth("", this.username, this.password, this.host) : null;

    if (port === 465) {
      // Implicit TLS.
      const conn = await tlsDial(addr, this.host); // tls.Dial("tcp", addr, &tls.Config{ServerName: s.Host})
      const c = await smtpNewClient(conn, this.host);
      try {
        return await this.sendVia(c, auth, body);
      } finally {
        c.close(); // defer c.Close()
      }
    }
    return smtpSendMail(addr, auth, this.from, this.to ?? [], body);
  }

  // sendVia mirrors the unexported Go method send(c, auth, body) used on the
  // implicit-TLS (465) path: AUTH only when the server offers it, then
  // MAIL/RCPT/DATA/QUIT.
  private async sendVia(c: SmtpClient, auth: SmtpAuth | null, body: string): Promise<void> {
    if (auth !== null) {
      const [ok] = await c.extension("AUTH");
      if (ok) {
        await c.auth(auth);
      }
    }
    await c.mail(this.from);
    for (const to of this.to ?? []) {
      await c.rcpt(to);
    }
    const w = await c.data();
    w.write(body);
    await w.close();
    await c.quit();
  }
}

// ---------------------------------------------------------------------------
// Minimal net/smtp port (the wire behavior EmailSink relies on).
// ---------------------------------------------------------------------------

// SmtpProtoError mirrors textproto.Error: Error() is "%03d %s".
class SmtpProtoError extends Error {
  constructor(
    readonly code: number,
    readonly msg: string,
  ) {
    super(`${String(code).padStart(3, "0")} ${msg}`);
  }
}

// SmtpConn is the textproto.Conn subset over a socket: CRLF line reading
// (ReadLine/ReadResponse) and line writing (Cmd).
class SmtpConn {
  private buf: Buffer = Buffer.alloc(0);
  // Outgoing bytes are buffered and flushed before every read, like Go's
  // textproto.Writer (a bufio.Writer over the conn) — without this the
  // dot-encoder would emit one syscall per byte.
  private out: Buffer = Buffer.alloc(0);
  private waiters: Array<{ resolve: (line: string) => void; reject: (e: Error) => void }> = [];
  private failure: Error | null = null;

  constructor(private readonly sock: net.Socket) {
    sock.on("data", (d: Buffer) => {
      this.buf = this.buf.length === 0 ? d : Buffer.concat([this.buf, d]);
      this.drain();
    });
    sock.on("error", (e: Error) => this.fail(e));
    sock.on("close", () => this.fail(new Error("connection closed")));
  }

  private fail(e: Error): void {
    if (this.failure === null) this.failure = e;
    this.drain();
  }

  private drain(): void {
    for (;;) {
      // Lines stay in buf until a reader is waiting for them: a multi-line
      // reply can arrive in one chunk, and dropping its continuation lines
      // because no readLine was pending yet would corrupt the stream.
      const w = this.waiters[0];
      if (w === undefined) return;
      const idx = this.buf.indexOf(0x0a);
      if (idx >= 0) {
        let line = this.buf.subarray(0, idx);
        this.buf = this.buf.subarray(idx + 1);
        if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
        this.waiters.shift();
        w.resolve(line.toString("utf8"));
        continue;
      }
      if (this.failure !== null) {
        this.waiters.shift();
        w.reject(this.failure);
        continue;
      }
      return;
    }
  }

  readLine(): Promise<string> {
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.drain();
    });
  }

  // parseCodeLine mirrors textproto's parseCodeLine, including the expectCode
  // digit matching: 1-9 matches code/100, 10-99 matches code/10, >=100 exact,
  // <=0 disables the check.
  private parseCodeLine(
    line: string,
    expectCode: number,
  ): { code: number; msg: string; continued: boolean } {
    if (line.length < 4 || (line[3] !== " " && line[3] !== "-")) {
      throw new Error("short response: " + line); // textproto.ProtocolError
    }
    const continued = line[3] === "-";
    const digits = line.slice(0, 3);
    const code = /^\d{3}$/.test(digits) ? parseInt(digits, 10) : NaN;
    if (Number.isNaN(code) || code < 100) {
      throw new Error("invalid response code: " + line); // textproto.ProtocolError
    }
    const msg = line.slice(4);
    if (
      (expectCode >= 1 && expectCode < 10 && Math.floor(code / 100) !== expectCode) ||
      (expectCode >= 10 && expectCode < 100 && Math.floor(code / 10) !== expectCode) ||
      (expectCode >= 100 && expectCode < 1000 && code !== expectCode)
    ) {
      throw new SmtpProtoError(code, msg);
    }
    return { code, msg, continued };
  }

  // readResponse mirrors textproto.Reader.ReadResponse: continuation lines are
  // joined with "\n"; a continuation whose code differs is appended raw.
  async readResponse(expectCode: number): Promise<{ code: number; msg: string }> {
    const first = this.parseCodeLine(await this.readLine(), expectCode);
    let msg = first.msg;
    let continued = first.continued;
    while (continued) {
      const line = await this.readLine();
      let parsed: { code: number; msg: string; continued: boolean };
      try {
        parsed = this.parseCodeLine(line, 0);
      } catch {
        msg += "\n" + line;
        continue;
      }
      if (parsed.code !== first.code) {
        msg += "\n" + line;
        continued = true;
        continue;
      }
      msg += "\n" + parsed.msg;
      continued = parsed.continued;
    }
    return { code: first.code, msg };
  }

  write(s: string): void {
    this.out = this.out.length === 0 ? Buffer.from(s, "utf8") : Buffer.concat([this.out, Buffer.from(s, "utf8")]);
  }

  writeByte(b: number): void {
    this.out = Buffer.concat([this.out, Buffer.from([b])]);
  }

  writeBuf(b: Buffer): void {
    this.out = this.out.length === 0 ? b : Buffer.concat([this.out, b]);
  }

  flush(): void {
    if (this.out.length > 0) {
      this.sock.write(this.out);
      this.out = Buffer.alloc(0);
    }
  }
}

// DotWriter mirrors textproto.Writer.DotWriter: dot-stuffing at line starts,
// \n translated to \r\n, and the final ".\r\n" on close.
const wstateBegin = 0;
const wstateBeginLine = 1;
const wstateCR = 2;
const wstateData = 3;
const dotcrnl = Buffer.from(".\r\n");

class DotWriter {
  private state = wstateBegin;

  constructor(private readonly conn: SmtpConn) {}

  write(b: Buffer): void {
    for (const c of b) {
      if (this.state === wstateBegin || this.state === wstateBeginLine) {
        this.state = wstateData;
        if (c === 0x2e) this.conn.writeByte(0x2e); // escape leading dot
      }
      if (this.state === wstateData) {
        if (c === 0x0d) this.state = wstateCR;
        if (c === 0x0a) {
          this.conn.writeByte(0x0d);
          this.state = wstateBeginLine;
        }
      } else if (this.state === wstateCR) {
        this.state = wstateData;
        if (c === 0x0a) this.state = wstateBeginLine;
      }
      this.conn.writeByte(c);
    }
  }

  close(): void {
    if (this.state === wstateCR) this.conn.writeByte(0x0a);
    if (this.state === wstateCR || this.state === wstateBeginLine) this.conn.writeBuf(dotcrnl);
    this.conn.flush(); // Go's dotWriter.Close ends in bw.Flush()
  }
}

// ServerInfo mirrors smtp.ServerInfo.
interface ServerInfo {
  name: string;
  tls: boolean;
  auth: string[];
}

// SmtpAuth mirrors smtp.Auth (only PLAIN is used).
interface SmtpAuth {
  start(server: ServerInfo): { mech: string; resp: Buffer };
  next(fromServer: Buffer, more: boolean): Buffer | null;
}

// isLocalhost mirrors smtp's isLocalhost.
function isLocalhost(name: string): boolean {
  return name === "localhost" || name === "127.0.0.1" || name === "::1";
}

// plainAuth mirrors smtp.PlainAuth.
function plainAuth(identity: string, username: string, password: string, host: string): SmtpAuth {
  return {
    start(server) {
      // Must have TLS, or else localhost server.
      // Note: If TLS is not true, then we can't trust ANYTHING in ServerInfo.
      // In particular, it doesn't matter if the server advertises PLAIN auth.
      // That might just be the attacker saying
      // "it's ok, you can trust me with your password."
      if (!server.tls && !isLocalhost(server.name)) {
        throw new Error("unencrypted connection");
      }
      if (server.name !== host) {
        throw new Error("wrong host name");
      }
      return {
        mech: "PLAIN",
        resp: Buffer.from(identity + "\x00" + username + "\x00" + password, "utf8"),
      };
    },
    next(_fromServer, more) {
      if (more) {
        // We've already sent everything.
        throw new Error("unexpected server challenge");
      }
      return null;
    },
  };
}

// validateLine mirrors smtp's validateLine (RFC 5321: no CR/LF in a command line).
function validateLine(line: string): void {
  if (line.includes("\n") || line.includes("\r")) {
    throw new Error("smtp: A line must not contain CR or LF");
  }
}

// SmtpClient mirrors smtp.Client for the methods EmailSink uses.
class SmtpClient {
  private conn: SmtpConn;
  private sock: net.Socket;
  private tlsActive: boolean;
  readonly serverName: string;
  private localName = "localhost"; // the name to use in HELO/EHLO
  private ext: Record<string, string> | null = null; // supported extensions
  private authMechs: string[] = [];
  private didHello = false;
  private helloError: Error | null = null;

  constructor(sock: net.Socket, serverName: string) {
    this.sock = sock;
    this.conn = new SmtpConn(sock);
    this.serverName = serverName;
    this.tlsActive = sock instanceof tls.TLSSocket;
  }

  // smtp.Dial: connect, then NewClient.
  static async dial(addr: string): Promise<SmtpClient> {
    const sock = await connectTcp(addr);
    const host = splitHostPort(addr)[0];
    return smtpNewClient(sock, host);
  }

  // Close closes the connection.
  close(): void {
    this.sock.destroy();
  }

  readResponse(expectCode: number): Promise<{ code: number; msg: string }> {
    return this.conn.readResponse(expectCode);
  }

  get extMap(): Record<string, string> | null {
    return this.ext;
  }

  // hello runs a hello exchange if needed (EHLO, HELO fallback).
  async hello(): Promise<void> {
    if (!this.didHello) {
      this.didHello = true;
      const err = await this.ehlo();
      if (err !== null) {
        this.helloError = await this.helo();
      }
    }
    if (this.helloError !== null) throw this.helloError;
  }

  private async helo(): Promise<Error | null> {
    this.ext = null;
    try {
      await this.cmd(250, `HELO ${this.localName}`);
      return null;
    } catch (e) {
      return e as Error;
    }
  }

  private async ehlo(): Promise<Error | null> {
    try {
      const { msg } = await this.cmd(250, `EHLO ${this.localName}`);
      const ext: Record<string, string> = {};
      const extList = msg.split("\n");
      if (extList.length > 1) {
        for (const line of extList.slice(1)) {
          // strings.Cut(line, " ") — keys are stored as sent, like Go.
          const i = line.indexOf(" ");
          if (i >= 0) ext[line.slice(0, i)] = line.slice(i + 1);
          else ext[line] = "";
        }
      }
      if ("AUTH" in ext) {
        this.authMechs = ext["AUTH"].split(" ");
      }
      this.ext = ext;
      return null;
    } catch (e) {
      return e as Error;
    }
  }

  // cmd sends one command line and reads its response.
  private async cmd(expectCode: number, line: string): Promise<{ code: number; msg: string }> {
    this.conn.write(line + "\r\n");
    this.conn.flush();
    return this.conn.readResponse(expectCode);
  }

  // extension mirrors Client.Extension (case-insensitive lookup).
  async extension(name: string): Promise<[boolean, string]> {
    await this.hello();
    if (this.ext === null) return [false, ""];
    const key = name.toUpperCase();
    if (key in this.ext) return [true, this.ext[key] ?? ""];
    return [false, ""];
  }

  // startTLS mirrors Client.StartTLS: STARTTLS command, wrap the socket in
  // TLS, re-EHLO.
  async startTLS(): Promise<void> {
    await this.hello();
    await this.cmd(220, "STARTTLS");
    const tlsSock = await upgradeTLS(this.sock, this.serverName);
    this.sock = tlsSock;
    this.conn = new SmtpConn(tlsSock);
    this.tlsActive = true;
    const err = await this.ehlo();
    if (err !== null) throw err;
  }

  // auth mirrors Client.Auth for a single-mechanism (PLAIN) auth.
  async auth(a: SmtpAuth): Promise<void> {
    await this.hello();
    let mech: string;
    let resp: Buffer;
    try {
      ({ mech, resp } = a.start({ name: this.serverName, tls: this.tlsActive, auth: this.authMechs }));
    } catch (e) {
      // A failed Start aborts the authentication and closes the connection.
      await this.quit().catch(() => {});
      throw e;
    }
    let resp64 = resp.toString("base64");
    let { code, msg: msg64 } = await this.cmd(0, `AUTH ${mech} ${resp64}`.trim());
    for (;;) {
      let msg: Buffer;
      if (code === 334) {
        msg = Buffer.from(msg64, "base64");
      } else if (code === 235) {
        // the last message isn't base64 because it isn't a challenge
        msg = Buffer.from(msg64, "utf8");
      } else {
        throw new SmtpProtoError(code, msg64);
      }
      let nextResp: Buffer | null;
      try {
        nextResp = a.next(msg, code === 334);
      } catch (e) {
        // abort the AUTH
        await this.cmd(501, "*").catch(() => {});
        await this.quit().catch(() => {});
        throw e;
      }
      if (nextResp === null) return;
      resp64 = nextResp.toString("base64");
      ({ code, msg: msg64 } = await this.cmd(0, resp64));
    }
  }

  // mail mirrors Client.Mail (BODY=8BITMIME / SMTPUTF8 when advertised).
  async mail(from: string): Promise<void> {
    validateLine(from);
    await this.hello();
    let cmdStr = `MAIL FROM:<${from}>`;
    if (this.ext !== null) {
      if ("8BITMIME" in this.ext) cmdStr += " BODY=8BITMIME";
      if ("SMTPUTF8" in this.ext) cmdStr += " SMTPUTF8";
    }
    await this.cmd(250, cmdStr);
  }

  // rcpt mirrors Client.Rcpt (accepts 25x).
  async rcpt(to: string): Promise<void> {
    validateLine(to);
    await this.cmd(25, `RCPT TO:<${to}>`);
  }

  // data mirrors Client.Data: DATA command, then a dot-encoding writer whose
  // Close sends the terminating ".\r\n" and expects 250.
  async data(): Promise<SmtpDataWriter> {
    await this.cmd(354, "DATA");
    return new SmtpDataWriter(this, new DotWriter(this.conn));
  }

  // quit mirrors Client.Quit.
  async quit(): Promise<void> {
    await this.hello().catch(() => {}); // ignore error; we're quitting anyhow
    await this.cmd(221, "QUIT");
    this.close();
  }
}

// SmtpDataWriter mirrors smtp's dataCloser.
class SmtpDataWriter {
  constructor(
    private readonly c: SmtpClient,
    private readonly dot: DotWriter,
  ) {}

  write(s: string): void {
    this.dot.write(Buffer.from(s, "utf8"));
  }

  async close(): Promise<void> {
    this.dot.close();
    await this.c.readResponse(250);
  }
}

// smtpNewClient mirrors smtp.NewClient: read the 220 greeting.
async function smtpNewClient(sock: net.Socket, host: string): Promise<SmtpClient> {
  const c = new SmtpClient(sock, host);
  try {
    await c.readResponse(220);
  } catch (e) {
    c.close();
    throw e;
  }
  return c;
}

// smtpSendMail mirrors smtp.SendMail: connect, hello, STARTTLS when offered,
// AUTH when requested and offered, MAIL/RCPT/DATA/QUIT.
async function smtpSendMail(
  addr: string,
  auth: SmtpAuth | null,
  from: string,
  to: string[],
  msg: string,
): Promise<void> {
  validateLine(from);
  for (const recp of to) {
    validateLine(recp);
  }
  const c = await SmtpClient.dial(addr);
  try {
    await c.hello();
    const [starttls] = await c.extension("STARTTLS");
    if (starttls) {
      await c.startTLS();
    }
    if (auth !== null && c.extMap !== null) {
      if (!("AUTH" in c.extMap)) {
        throw new Error("smtp: server doesn't support AUTH");
      }
      await c.auth(auth);
    }
    await c.mail(from);
    for (const rcpt of to) {
      await c.rcpt(rcpt);
    }
    const w = await c.data();
    w.write(msg);
    await w.close();
    await c.quit();
  } finally {
    c.close(); // defer c.Close()
  }
}

// --- net / tls address helpers (net.JoinHostPort, net.SplitHostPort, Dial) ---

function splitHostPort(addr: string): [string, string] {
  const i = addr.lastIndexOf(":");
  if (i < 0) return [addr, ""];
  let host = addr.slice(0, i);
  const port = addr.slice(i + 1);
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  return [host, port];
}

// net.JoinHostPort: a colon in the host means an IPv6 literal → bracket it.
function joinHostPort(host: string, port: string): string {
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

function connectTcp(addr: string): Promise<net.Socket> {
  const [host, port] = splitHostPort(addr);
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port: Number(port) });
    sock.once("connect", () => resolve(sock));
    sock.once("error", reject);
  });
}

// tls.Dial("tcp", addr, &tls.Config{ServerName: serverName}): the certificate
// is verified against the system roots for serverName, exactly like Go's
// default (InsecureSkipVerify: false).
function tlsDial(addr: string, serverName: string): Promise<tls.TLSSocket> {
  const [host, port] = splitHostPort(addr);
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host, port: Number(port), servername: serverName });
    sock.once("secureConnect", () => resolve(sock));
    sock.once("error", reject);
  });
}

// tls.Client over an existing plain socket — the STARTTLS upgrade.
function upgradeTLS(sock: net.Socket, serverName: string): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const tlsSock = tls.connect({ socket: sock, servername: serverName });
    tlsSock.once("secureConnect", () => resolve(tlsSock));
    tlsSock.once("error", reject);
  });
}
