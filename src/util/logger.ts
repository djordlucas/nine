/**
 * slog-like structured logger. Levels: debug < info < warn < error.
 * Go call: slog.Info("msg", "key", value, ...) → log.info("msg", "key", value, ...)
 */
import fs from "node:fs";

export type LogLevel = "debug" | "info" | "warn" | "error";

const order: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

let level: LogLevel = (process.env.NINE_LOG_LEVEL as LogLevel) || "info";
let out: NodeJS.WritableStream = process.stderr;
let json = false;

export function setLevel(l: LogLevel): void {
  level = l;
}
export function getLevel(): LogLevel {
  return level;
}
export function setOutput(stream: NodeJS.WritableStream): void {
  out = stream;
}
export function setOutputFile(path: string): void {
  out = fs.createWriteStream(path, { flags: "a" });
}
export function setJSON(v: boolean): void {
  json = v;
}

function emit(l: LogLevel, msg: string, kv: unknown[]): void {
  if (order[l] < order[level]) return;
  const fields: Record<string, unknown> = {};
  for (let i = 0; i + 1 < kv.length; i += 2) {
    let v = kv[i + 1];
    if (v instanceof Error) v = v.stack ?? v.message; // Go slog renders err as its message
    fields[String(kv[i])] = v;
  }
  if (kv.length % 2 === 1) {
    let v = kv[kv.length - 1];
    if (v instanceof Error) v = v.stack ?? v.message;
    fields._ = v;
  }
  let line: string;
  if (json) {
    line = JSON.stringify({ ts: new Date().toISOString(), level: l, msg, ...fields });
  } else {
    const kvStr = Object.entries(fields)
      .map(([k, v]) => `${k}=${typeof v === "string" && /^[\w./:@-]*$/.test(v) ? v : JSON.stringify(v)}`)
      .join(" ");
    line = `${new Date().toISOString()} ${l.toUpperCase()} ${msg}${kvStr ? " " + kvStr : ""}`;
  }
  out.write(line + "\n");
}

export const log = {
  debug: (msg: string, ...kv: unknown[]) => emit("debug", msg, kv),
  info: (msg: string, ...kv: unknown[]) => emit("info", msg, kv),
  warn: (msg: string, ...kv: unknown[]) => emit("warn", msg, kv),
  error: (msg: string, ...kv: unknown[]) => emit("error", msg, kv),
};
