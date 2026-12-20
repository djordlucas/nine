// The authorizer. The Go package installs a C sqlite3_set_authorizer trampoline
// into modernc.org/sqlite by reading the driver's unexported connection fields
// with unsafe (authorizer.go there; TestAuthorizerShim fails if a driver upgrade
// moves them). better-sqlite3 exposes no authorizer API and Node has no way to
// take a C function pointer, so the port enforces the same policies in
// TypeScript instead: each statement is tokenized and classified into the
// authorizer actions SQLite would have reported for it at prepare time, and
// those actions run through the very same policy functions (policy.ts) the C
// callback consulted, in order, recording the same writes and the same first
// denial.

import {
  SQLITE_ALTER_TABLE,
  SQLITE_ANALYZE,
  SQLITE_ATTACH,
  SQLITE_CREATE_INDEX,
  SQLITE_CREATE_TABLE,
  SQLITE_CREATE_TEMP_INDEX,
  SQLITE_CREATE_TEMP_TABLE,
  SQLITE_CREATE_TEMP_TRIGGER,
  SQLITE_CREATE_TEMP_VIEW,
  SQLITE_CREATE_TRIGGER,
  SQLITE_CREATE_VIEW,
  SQLITE_CREATE_VTABLE,
  SQLITE_DELETE,
  SQLITE_DETACH,
  SQLITE_DROP_INDEX,
  SQLITE_DROP_TABLE,
  SQLITE_DROP_TEMP_INDEX,
  SQLITE_DROP_TEMP_TABLE,
  SQLITE_DROP_TEMP_TRIGGER,
  SQLITE_DROP_TEMP_VIEW,
  SQLITE_DROP_TRIGGER,
  SQLITE_DROP_VIEW,
  SQLITE_DROP_VTABLE,
  SQLITE_FUNCTION,
  SQLITE_INSERT,
  SQLITE_PRAGMA,
  SQLITE_RECURSIVE,
  SQLITE_REINDEX,
  SQLITE_SAVEPOINT,
  SQLITE_SELECT,
  SQLITE_TRANSACTION,
  SQLITE_UPDATE,
  describe,
  writePolicy,
  writeOf,
  type Write,
} from "./policy.js";

// authorizer decides one action: ok, or a denial with its reason.
export type Authorizer = (action: number, arg1: string, arg2: string, db: string, trigger: string) => boolean;

// Action is one authorizer callback the statement makes: the action code and
// its four string arguments (a1, a2, db, trigger), "" when SQLite passes NULL.
export interface Action {
  action: number;
  a1: string;
  a2: string;
  db: string;
  trig: string;
}

// authState is what the authorizer consults for one statement while it is being
// prepared.
export class AuthState {
  // denied names the first action refused, for the error.
  denied = "";
  // readOnly marks the read policy; writable says the refused action is one
  // a program's exec() may take, so the error can point there.
  writable = false;
  readonly readOnly: boolean;
  // writes are the writes the statement makes, for the journal summary.
  readonly writes: Write[] = [];

  constructor(readonly policy: Authorizer, readOnly: boolean) {
    this.readOnly = readOnly;
  }
}

// authorize is the authTrampoline: it walks the actions a statement makes. The
// first action the policy refuses is recorded (denied, and writable when the
// read policy refused something a program's exec() may do) and the statement is
// refused, as SQLITE_DENY refuses it at prepare ("not authorized"); every
// allowed write is summarized, unless it comes from a trigger.
export function authorize(st: AuthState, actions: Action[]): void {
  for (const a of actions) {
    if (!st.policy(a.action, a.a1, a.a2, a.db, a.trig)) {
      if (st.denied === "") {
        st.denied = describe(a.action, a.a1, a.a2, a.db);
        st.writable = st.readOnly && writePolicy(a.action, a.a1, a.a2, a.db, a.trig);
      }
      throw new Error("not authorized"); // SQLITE_DENY → SQLITE_AUTH at prepare
    }
    if (a.trig === "") {
      const w = writeOf(a.action, a.a1, a.a2);
      if (w !== null) {
        st.writes.push(w);
      }
    }
  }
}

// --- SQL tokenizer -----------------------------------------------------------

type Token =
  | { kind: "word"; text: string; start: number; end: number }
  | { kind: "qident"; text: string; start: number; end: number }
  | { kind: "string"; text: string; start: number; end: number }
  | { kind: "number"; text: string; start: number; end: number }
  | { kind: "punct"; text: string; start: number; end: number };

const isWordChar = (c: string) => /[A-Za-z0-9_$]/.test(c);
const isDigit = (c: string) => c >= "0" && c <= "9";

// tokenize splits SQL into words, quoted identifiers, string literals, numbers
// and punctuation, skipping whitespace and both comment forms. Quoted tokens
// carry their unescaped text.
function tokenize(sql: string): Token[] {
  const toks: Token[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i]!;
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v") {
      i++;
      continue;
    }
    if (c === "-" && sql[i + 1] === "-") {
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      const quote = c;
      const start = i;
      i++;
      let text = "";
      while (i < n) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            text += quote;
            i += 2;
            continue;
          }
          i++;
          break;
        }
        text += sql[i];
        i++;
      }
      toks.push({ kind: quote === "'" ? "string" : "qident", text, start, end: i });
      continue;
    }
    if (c === "[") {
      const start = i;
      i++;
      let text = "";
      while (i < n && sql[i] !== "]") {
        text += sql[i];
        i++;
      }
      i = Math.min(n, i + 1);
      toks.push({ kind: "qident", text, start, end: i });
      continue;
    }
    if (isDigit(c) || (c === "." && isDigit(sql[i + 1] ?? ""))) {
      const start = i;
      while (i < n && /[0-9a-fA-FxXoObB.eE]/.test(sql[i]!)) {
        // keep exponent signs attached: 1e-5
        if ((sql[i] === "e" || sql[i] === "E") && (sql[i + 1] === "+" || sql[i + 1] === "-")) {
          i += 2;
          continue;
        }
        i++;
      }
      toks.push({ kind: "number", text: sql.slice(start, i), start, end: i });
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const start = i;
      while (i < n && isWordChar(sql[i]!)) i++;
      toks.push({ kind: "word", text: sql.slice(start, i), start, end: i });
      continue;
    }
    toks.push({ kind: "punct", text: c, start: i, end: i + 1 });
    i++;
  }
  return toks;
}

function wordAt(toks: Token[], i: number): string | undefined {
  const t = toks[i];
  return t !== undefined && t.kind === "word" ? t.text.toUpperCase() : undefined;
}

function isPunct(toks: Token[], i: number, text: string): boolean {
  const t = toks[i];
  return t !== undefined && t.kind === "punct" && t.text === text;
}

// splitStatements splits a script into single statements the way SQLite's
// prepare loop does: on top-level semicolons, outside strings, comments,
// parentheses and CREATE TRIGGER bodies (whose BEGIN…END holds semicolons).
// Empty and comment-only statements are dropped, as SQLite's pstmt == 0 does.
export function splitStatements(sql: string): string[] {
  const toks = tokenize(sql);
  const out: string[] = [];
  let depth = 0;
  let stmtStart = 0; // token index the current statement begins at
  let inTriggerBody = false;
  let triggerPending = false;

  const beginsCreateTrigger = (from: number): boolean => {
    let d = 0;
    for (let i = from; i < toks.length; i++) {
      const t = toks[i]!;
      if (t.kind === "punct") {
        if (t.text === "(") d++;
        else if (t.text === ")") d = Math.max(0, d - 1);
        else if (t.text === ";" && d === 0) return false;
      } else if (t.kind === "word" && d === 0) {
        const w = t.text.toUpperCase();
        if (w === "TRIGGER") return true;
        if (w === "TABLE" || w === "INDEX" || w === "VIEW") return false;
      }
    }
    return false;
  };

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.kind === "punct") {
      if (t.text === "(") {
        depth++;
      } else if (t.text === ")") {
        depth = Math.max(0, depth - 1);
      } else if (t.text === ";" && depth === 0 && !inTriggerBody) {
        const first = toks[stmtStart];
        if (first !== undefined) {
          const text = sql.slice(first.start, t.end).trim();
          if (text !== "") out.push(text);
        }
        stmtStart = i + 1;
        inTriggerBody = false;
        triggerPending = beginsCreateTrigger(stmtStart);
      }
    } else if (t.kind === "word" && depth === 0) {
      const w = t.text.toUpperCase();
      if (w === "BEGIN" && triggerPending) {
        inTriggerBody = true;
      } else if (w === "END" && inTriggerBody) {
        inTriggerBody = false;
      }
    }
  }
  const first = toks[stmtStart];
  if (first !== undefined) {
    const text = sql.slice(first.start).trim();
    if (text !== "") out.push(text);
  }
  return out;
}

// --- statement classification ------------------------------------------------

interface Name {
  name: string;
  db: string;
  next: number;
  nameIndex: number;
}

// readName reads a possibly schema-qualified identifier at i. The database
// defaults to "main", as SQLite reports an unqualified object.
function readName(toks: Token[], i: number): Name {
  const t = toks[i];
  if (t === undefined || (t.kind !== "word" && t.kind !== "qident" && t.kind !== "string")) {
    return { name: "", db: "main", next: i, nameIndex: i };
  }
  let name = t.text;
  let db = "main";
  let next = i + 1;
  const nameIndex = i;
  if (isPunct(toks, next, ".")) {
    const t2 = toks[next + 1];
    if (t2 !== undefined && (t2.kind === "word" || t2.kind === "qident" || t2.kind === "string")) {
      db = name;
      name = t2.text;
      next = next + 2;
    }
  }
  return { name, db, next, nameIndex };
}

function skipIfNotExists(toks: Token[], i: number): number {
  if (wordAt(toks, i) === "IF" && wordAt(toks, i + 1) === "NOT" && wordAt(toks, i + 2) === "EXISTS") {
    return i + 3;
  }
  return i;
}

// pushFunctions records the function calls a statement makes (SQLITE_FUNCTION
// fires for each, with the name in a2), skipping the token indices in skip —
// object names in DDL headers, which are followed by a column list's "(", not a
// call.
function pushFunctions(actions: Action[], toks: Token[], skip: Set<number>): void {
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.kind === "word" && !skip.has(i) && isPunct(toks, i + 1, "(")) {
      actions.push({ action: SQLITE_FUNCTION, a1: "", a2: t.text, db: "", trig: "" });
    }
  }
}

// analyze classifies one statement into the authorizer actions SQLite reports
// for it at prepare time, in the order SQLite reports them.
export function analyze(sql: string): Action[] {
  const toks = tokenize(sql);
  const actions: Action[] = [];
  const skip = new Set<number>();
  let i = 0;
  // EXPLAIN [QUERY PLAN] <stmt>: the explained statement's actions fire.
  if (wordAt(toks, i) === "EXPLAIN") {
    i++;
    if (wordAt(toks, i) === "QUERY" && wordAt(toks, i + 1) === "PLAN") i += 2;
  }
  const w0 = wordAt(toks, i);
  switch (w0) {
    case "SELECT":
    case "WITH":
    case "VALUES": {
      actions.push({ action: SQLITE_SELECT, a1: "", a2: "", db: "", trig: "" });
      if (toks.some((t) => t.kind === "word" && t.text.toUpperCase() === "RECURSIVE")) {
        actions.push({ action: SQLITE_RECURSIVE, a1: "", a2: "", db: "", trig: "" });
      }
      pushFunctions(actions, toks, skip);
      break;
    }
    case "INSERT":
    case "REPLACE": {
      i++;
      if (wordAt(toks, i) === "OR") i += 2; // OR ROLLBACK/ABORT/REPLACE/FAIL/IGNORE
      if (wordAt(toks, i) === "INTO") i++;
      const t = readName(toks, i);
      skip.add(t.nameIndex);
      actions.push({ action: SQLITE_INSERT, a1: t.name, a2: "", db: t.db, trig: "" });
      pushFunctions(actions, toks, skip);
      break;
    }
    case "UPDATE": {
      i++;
      if (wordAt(toks, i) === "OR") i += 2;
      const t = readName(toks, i);
      skip.add(t.nameIndex);
      actions.push({ action: SQLITE_UPDATE, a1: t.name, a2: "", db: t.db, trig: "" });
      pushFunctions(actions, toks, skip);
      break;
    }
    case "DELETE": {
      i++;
      if (wordAt(toks, i) === "FROM") i++;
      const t = readName(toks, i);
      skip.add(t.nameIndex);
      actions.push({ action: SQLITE_DELETE, a1: t.name, a2: "", db: t.db, trig: "" });
      pushFunctions(actions, toks, skip);
      break;
    }
    case "CREATE": {
      i++;
      let temp = false;
      const w1 = wordAt(toks, i);
      if (w1 === "TEMP" || w1 === "TEMPORARY") {
        temp = true;
        i++;
      }
      let kind = wordAt(toks, i);
      if (kind === "UNIQUE") {
        i++;
        kind = wordAt(toks, i); // UNIQUE INDEX
      }
      const db = temp ? "temp" : "main";
      switch (kind) {
        case "TABLE": {
          i = skipIfNotExists(toks, i + 1);
          const t = readName(toks, i);
          skip.add(t.nameIndex);
          actions.push({
            action: temp ? SQLITE_CREATE_TEMP_TABLE : SQLITE_CREATE_TABLE,
            a1: t.name,
            a2: "",
            db: temp ? "temp" : t.db,
            trig: "",
          });
          break;
        }
        case "INDEX": {
          i = skipIfNotExists(toks, i + 1);
          const idx = readName(toks, i);
          skip.add(idx.nameIndex);
          i = idx.next;
          if (wordAt(toks, i) === "ON") i++;
          const tbl = readName(toks, i);
          skip.add(tbl.nameIndex);
          actions.push({
            action: temp ? SQLITE_CREATE_TEMP_INDEX : SQLITE_CREATE_INDEX,
            a1: idx.name,
            a2: tbl.name,
            db: temp ? "temp" : idx.db,
            trig: "",
          });
          // CREATE INDEX fires REINDEX with the new index's name.
          actions.push({ action: SQLITE_REINDEX, a1: idx.name, a2: "", db: temp ? "temp" : idx.db, trig: "" });
          break;
        }
        case "TRIGGER": {
          i = skipIfNotExists(toks, i + 1);
          const trg = readName(toks, i);
          skip.add(trg.nameIndex);
          i = trg.next;
          // ... ON <table>: the table follows the first ON.
          while (i < toks.length && wordAt(toks, i) !== "ON") i++;
          if (wordAt(toks, i) === "ON") i++;
          const tbl = readName(toks, i);
          skip.add(tbl.nameIndex);
          actions.push({
            action: temp ? SQLITE_CREATE_TEMP_TRIGGER : SQLITE_CREATE_TRIGGER,
            a1: trg.name,
            a2: tbl.name,
            db: temp ? "temp" : trg.db,
            trig: "",
          });
          break;
        }
        case "VIEW": {
          i = skipIfNotExists(toks, i + 1);
          const v = readName(toks, i);
          skip.add(v.nameIndex);
          actions.push({
            action: temp ? SQLITE_CREATE_TEMP_VIEW : SQLITE_CREATE_VIEW,
            a1: v.name,
            a2: "",
            db: temp ? "temp" : v.db,
            trig: "",
          });
          break;
        }
        case "VIRTUAL": {
          i++; // VIRTUAL
          if (wordAt(toks, i) === "TABLE") i++;
          i = skipIfNotExists(toks, i);
          const v = readName(toks, i);
          skip.add(v.nameIndex);
          i = v.next;
          if (wordAt(toks, i) === "USING") i++;
          const mod = toks[i];
          const module = mod !== undefined && mod.kind === "word" ? mod.text : "";
          actions.push({
            action: SQLITE_CREATE_VTABLE,
            a1: v.name,
            a2: module,
            db: temp ? "temp" : v.db,
            trig: "",
          });
          break;
        }
        default:
          break;
      }
      pushFunctions(actions, toks, skip);
      break;
    }
    case "DROP": {
      i++;
      let temp = false;
      const w1 = wordAt(toks, i);
      if (w1 === "TEMP" || w1 === "TEMPORARY") {
        temp = true;
        i++;
      }
      let kind = wordAt(toks, i);
      if (kind === "VIRTUAL" && wordAt(toks, i + 1) === "TABLE") {
        kind = "VTABLE";
        i++;
      }
      i = skipIfNotExists(toks, i + 1);
      const t = readName(toks, i);
      skip.add(t.nameIndex);
      const db = temp ? "temp" : t.db;
      switch (kind) {
        case "TABLE":
          // DROP TABLE first fires SQLITE_DELETE on the table, then the drop.
          actions.push({ action: SQLITE_DELETE, a1: t.name, a2: "", db, trig: "" });
          actions.push({ action: temp ? SQLITE_DROP_TEMP_TABLE : SQLITE_DROP_TABLE, a1: t.name, a2: "", db, trig: "" });
          break;
        case "INDEX":
          actions.push({ action: temp ? SQLITE_DROP_TEMP_INDEX : SQLITE_DROP_INDEX, a1: t.name, a2: "", db, trig: "" });
          break;
        case "TRIGGER":
          actions.push({ action: temp ? SQLITE_DROP_TEMP_TRIGGER : SQLITE_DROP_TRIGGER, a1: t.name, a2: "", db, trig: "" });
          break;
        case "VIEW":
          actions.push({ action: SQLITE_DELETE, a1: t.name, a2: "", db, trig: "" });
          actions.push({ action: temp ? SQLITE_DROP_TEMP_VIEW : SQLITE_DROP_VIEW, a1: t.name, a2: "", db, trig: "" });
          break;
        case "VTABLE":
          // a2 is the virtual table's module; SQLite reads it from the table's
          // definition, which the DB layer resolves (resolveVtableDrops).
          actions.push({ action: SQLITE_DELETE, a1: t.name, a2: "", db, trig: "" });
          actions.push({ action: SQLITE_DROP_VTABLE, a1: t.name, a2: "", db, trig: "" });
          break;
        default:
          break;
      }
      pushFunctions(actions, toks, skip);
      break;
    }
    case "ALTER": {
      i++;
      if (wordAt(toks, i) === "TABLE") i++;
      const t = readName(toks, i);
      skip.add(t.nameIndex);
      // a1: the database, a2: the table.
      actions.push({ action: SQLITE_ALTER_TABLE, a1: t.db, a2: t.name, db: t.db, trig: "" });
      pushFunctions(actions, toks, skip);
      break;
    }
    case "ATTACH": {
      actions.push({ action: SQLITE_ATTACH, a1: "", a2: "", db: "", trig: "" });
      break;
    }
    case "DETACH": {
      actions.push({ action: SQLITE_DETACH, a1: "", a2: "", db: "", trig: "" });
      break;
    }
    case "BEGIN":
    case "COMMIT":
    case "END":
    case "ROLLBACK": {
      actions.push({ action: SQLITE_TRANSACTION, a1: "", a2: "", db: "", trig: "" });
      break;
    }
    case "SAVEPOINT":
    case "RELEASE": {
      actions.push({ action: SQLITE_SAVEPOINT, a1: "", a2: "", db: "", trig: "" });
      break;
    }
    case "PRAGMA": {
      i++;
      const p = readName(toks, i);
      skip.add(p.nameIndex);
      i = p.next;
      let arg = "";
      if (isPunct(toks, i, "=")) {
        // PRAGMA name = value
        arg = readPragmaValue(toks, i + 1);
      } else if (isPunct(toks, i, "(")) {
        // PRAGMA name(value)
        let j = i + 1;
        let d = 1;
        const parts: string[] = [];
        while (j < toks.length && d > 0) {
          const t = toks[j]!;
          if (t.kind === "punct" && t.text === "(") d++;
          else if (t.kind === "punct" && t.text === ")") {
            d--;
            if (d === 0) break;
          }
          parts.push(t.kind === "string" ? t.text : t.text);
          j++;
        }
        arg = parts.join("");
      }
      actions.push({ action: SQLITE_PRAGMA, a1: p.name, a2: arg, db: p.db, trig: "" });
      break;
    }
    case "ANALYZE": {
      i++;
      const t = readName(toks, i);
      // ANALYZE [schema.]name: unqualified, the name is the table in main.
      actions.push({ action: SQLITE_ANALYZE, a1: t.name, a2: "", db: t.db, trig: "" });
      break;
    }
    case "REINDEX": {
      i++;
      const t = readName(toks, i);
      actions.push({ action: SQLITE_REINDEX, a1: t.name, a2: "", db: t.db, trig: "" });
      break;
    }
    case "VACUUM": {
      // VACUUM INTO 'file' attaches the destination (SQLITE_ATTACH); a plain
      // VACUUM runs in a transaction (SQLITE_TRANSACTION). Both are refused.
      const into = toks.some((t) => t.kind === "word" && t.text.toUpperCase() === "INTO");
      actions.push(into ? { action: SQLITE_ATTACH, a1: "", a2: "", db: "", trig: "" } : { action: SQLITE_TRANSACTION, a1: "", a2: "", db: "", trig: "" });
      break;
    }
    default:
      // Anything else (an invalid statement) makes no authorizer action; SQLite
      // itself refuses it at prepare.
      break;
  }
  return actions;
}

// readPragmaValue reads the tokens of a pragma's = value, as SQLite passes them
// (a string literal dequoted), up to the end of the statement.
function readPragmaValue(toks: Token[], i: number): string {
  const parts: string[] = [];
  for (let j = i; j < toks.length; j++) {
    const t = toks[j]!;
    if (t.kind === "punct" && (t.text === "," || t.text === ";")) break;
    parts.push(t.kind === "string" ? t.text : t.text);
  }
  return parts.join("");
}

// analyzeScript classifies every statement of a script, in order: a denial in
// any of them refuses the whole run, as prepare of that statement would.
export function analyzeScript(sql: string): Action[] {
  const actions: Action[] = [];
  for (const stmt of splitStatements(sql)) {
    actions.push(...analyze(stmt));
  }
  return actions;
}
