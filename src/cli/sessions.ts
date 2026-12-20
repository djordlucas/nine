// Port of internal/cli/sessions.go.
import { socketPath, type Config } from "../config/index.js";
import { canConnect, Client, type SessionInfo } from "../protocol/index.js";
import { CLI, type Reader } from "./commands.js";
import { asError, goErrText, goFprint, goFprintln } from "./index.js";
import { patchClass } from "../util/patch.js";

declare module "./commands.js" {
  interface CLI {
    sessions(cfg: Config): Promise<Error | null>;
    sessionShow(cfg: Config, id: string): Promise<Error | null>;
    sessionDelete(cfg: Config, id: string, force: boolean): Promise<Error | null>;
    sessionRoster(cfg: Config): Promise<[SessionInfo[] | null, Error | null]>;
    confirmDelete(s: SessionInfo): Promise<[boolean, Error | null]>;
  }
}

// Sessions prints the session roster: every conversation the store holds, its
// age, how much journal it carries, and whether the retention reaper may take
// it. It requires a running daemon — the attached column is live state.
patchClass(() => CLI, "sessions", async function (this: CLI, cfg: Config): Promise<Error | null> {
  const [sessions, err] = await this.sessionRoster(cfg);
  if (err !== null || sessions === null) {
    return err;
  }
  if (sessions.length === 0) {
    goFprintln(this.out, "No sessions.");
    return null;
  }

  // Width from the data, not a guess: ids are a mix of operator-chosen names
  // and 36-character UUIDs, and a fixed column silently misaligns the moment a
  // real session id appears.
  let idW = "ID".length;
  for (const s of sessions) {
    if (s.id.length > idW) {
      idW = s.id.length;
    }
  }
  goFprint(this.out, "%-*s %-10s %8s %8s  %s\n", idW, "ID", "STATUS", "AGE", "EVENTS", "NOTE");
  for (const s of sessions) {
    let note = "";
    if (s.attached) {
      note = "attached";
    } else if (s.protected) {
      // Worth saying out loud: an operator looking at a 40-day-old session
      // and wondering why retention has not taken it deserves the reason.
      note = "kept (active goal or plan)";
    }
    const name = s.name ?? "";
    if (name !== "") {
      note = (name + " " + note).trim();
    }
    goFprint(this.out, "%-*s %-10s %8s %8d  %s\n",
      idW, s.id, s.status, humanAgeShort(s.age_seconds), s.events ?? 0, note);
  }
  return null;
});

// SessionShow prints one session in full.
patchClass(() => CLI, "sessionShow", async function (this: CLI, cfg: Config, id: string): Promise<Error | null> {
  const [sessions, err] = await this.sessionRoster(cfg);
  if (err !== null || sessions === null) {
    return err;
  }
  for (const s of sessions) {
    if (s.id !== id && !s.id.startsWith(id)) {
      continue;
    }
    goFprint(this.out, "  id            %s\n", s.id);
    if (s.name !== undefined && s.name !== "") {
      goFprint(this.out, "  name          %s\n", s.name);
    }
    goFprint(this.out, "  status        %s\n", s.status);
    goFprint(this.out, "  last active   %s ago\n", humanAgeShort(s.age_seconds));
    goFprint(this.out, "  journal       %d events\n", s.events ?? 0);
    goFprint(this.out, "  attached      %t\n", s.attached ?? false);
    goFprint(this.out, "  retention     %s\n", retentionNote(s.protected ?? false));
    return null;
  }
  return new Error(`no session matching ${JSON.stringify(id)}`);
});

function retentionNote(protected_: boolean): string {
  if (protected_) {
    return "kept — it has an active goal or session plan";
  }
  return "eligible once it passes [daemon] session_retention_days";
}

// SessionDelete erases a session and everything keyed to it.
//
// It asks first unless force is set, and it says what will go rather than
// asking a bare "are you sure?" — the whole risk here is that the operator does
// not realise a transcript and its journal are about to be destroyed. Stopping a
// session (`nine stop`) keeps all of that; this does not.
patchClass(() => CLI, "sessionDelete", async function (this: CLI, cfg: Config, id: string, force: boolean): Promise<Error | null> {
  const sock = socketPath(cfg);
  if (!(await canConnect(sock))) {
    goFprintln(this.out, "no daemon running; sessions can only be deleted through it");
    return null;
  }
  let cl: Client;
  try {
    cl = await Client.connect(sock);
  } catch (e) {
    return new Error(`connect: ${goErrText(e)}`, { cause: e });
  }
  try {
    if (!force) {
      let sessions: SessionInfo[];
      try {
        sessions = await cl.listSessions();
      } catch (e) {
        return new Error(`list sessions: ${goErrText(e)}`, { cause: e });
      }
      const [target, ok] = matchSession(sessions, id);
      if (!ok) {
        return new Error(`no session matching ${JSON.stringify(id)}`);
      }
      const [confirmed, err] = await this.confirmDelete(target);
      if (err !== null) {
        return err;
      }
      if (!confirmed) {
        goFprintln(this.out, "Cancelled; nothing was deleted.");
        return null;
      }
      id = target.id;
    }

    let msg: string;
    try {
      msg = await cl.deleteSession(id);
    } catch (e) {
      return new Error(`delete session: ${goErrText(e)}`, { cause: e });
    }
    goFprintln(this.out, msg);
    return null;
  } finally {
    cl.close(); // defer cl.Close() //nolint:errcheck
  }
});

// matchSession resolves an exact id or an unambiguous prefix.
function matchSession(sessions: SessionInfo[], id: string): [SessionInfo, boolean] {
  for (const s of sessions) {
    if (s.id === id) {
      return [s, true];
    }
  }
  let found: SessionInfo | null = null;
  let n = 0;
  for (const s of sessions) {
    if (s.id.startsWith(id)) {
      found = s;
      n++;
    }
  }
  return [found as SessionInfo, n === 1];
}

// confirmDelete describes what is about to be destroyed and waits for a yes.
patchClass(() => CLI, "confirmDelete", async function (this: CLI, s: SessionInfo): Promise<[boolean, Error | null]> {
  goFprint(this.out, "About to permanently delete session %s", s.id);
  if (s.name !== undefined && s.name !== "") {
    goFprint(this.out, " (%s)", s.name);
  }
  goFprint(this.out, ":\n  %d journal events, its transcript, notifications, tool state and jobs.\n",
    s.events ?? 0);
  if (s.protected) {
    // The reaper would never take this one, so an operator deleting it by hand
    // is overriding a protection rather than tidying up.
    goFprintln(this.out, "  This session has an active goal or session plan — retention keeps it.");
  }
  if (s.attached) {
    goFprintln(this.out, "  It is attached right now; it will be stopped first.");
  }
  goFprintln(this.out, "  This cannot be undone. `nine stop` ends a session and keeps its history.");
  goFprint(this.out, "Type the session id to confirm: ");

  let inR = this.in as Reader | null;
  if (inR === null || inR === undefined) {
    inR = process.stdin;
  }
  let line: string;
  try {
    line = await readStringDelim(inR);
  } catch (e) {
    // Go: err != nil && err != io.EOF → return the error. readStringDelim
    // resolves (with the partial line) on EOF, so only real errors reject.
    return [false, asError(e)];
  }
  return [line.trim() === s.id, null];
});

// readStringDelim is bufio.Reader.ReadString('\n') over the CLI's Reader: it
// resolves with the line including the delimiter, or with the partial data at
// EOF (Go returns that with io.EOF, which the caller treats as success).
// process.stdin and other streams are async-iterable (a blocking read); a
// plain Reader test double only has read(), which returns null at EOF.
async function readStringDelim(r: Reader): Promise<string> {
  const anyR = r as unknown as {
    read(size?: number): string | Uint8Array | null;
    [Symbol.asyncIterator]?: unknown;
  };
  const toText = (c: string | Uint8Array) => (typeof c === "string" ? c : new TextDecoder().decode(c));
  if (typeof anyR[Symbol.asyncIterator] === "function") {
    let buf = "";
    for await (const chunk of anyR as unknown as AsyncIterable<string | Uint8Array>) {
      buf += toText(chunk);
      const i = buf.indexOf("\n");
      if (i >= 0) return buf.slice(0, i + 1);
    }
    return buf; // EOF with partial data
  }
  let buf = "";
  for (;;) {
    const chunk = r.read(4096);
    if (chunk === null) return buf; // EOF
    buf += toText(chunk);
    const i = buf.indexOf("\n");
    if (i >= 0) return buf.slice(0, i + 1);
  }
}

patchClass(() => CLI, "sessionRoster", async function (this: CLI, cfg: Config): Promise<[SessionInfo[] | null, Error | null]> {
  const sock = socketPath(cfg);
  if (!(await canConnect(sock))) {
    goFprintln(this.out, "no daemon running; start one with `nine serve`");
    return [null, null];
  }
  let cl: Client;
  try {
    cl = await Client.connect(sock);
  } catch (e) {
    return [null, new Error(`connect: ${goErrText(e)}`, { cause: e })];
  }
  try {
    const sessions = await cl.listSessions();
    return [sessions, null];
  } catch (e) {
    return [null, new Error(`list sessions: ${goErrText(e)}`, { cause: e })];
  } finally {
    cl.close(); // defer cl.Close() //nolint:errcheck
  }
});

// humanAgeShort renders an age compactly for a table column.
function humanAgeShort(seconds: number): string {
  if (seconds < 60) {
    return `${seconds}s`;
  }
  if (seconds < 3600) {
    return `${Math.floor(seconds / 60)}m`;
  }
  if (seconds < 86400) {
    return `${Math.floor(seconds / 3600)}h`;
  }
  return `${Math.floor(seconds / 86400)}d`;
}
