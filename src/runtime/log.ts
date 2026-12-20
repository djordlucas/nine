import { log as base } from "../util/logger.js";

// log is the package-level logger with runtime context attached.
// All runtime package logging should use this logger so that all logs
// automatically carry the "package": "runtime" field (Go: slog.With("package", "runtime")).
const wrap =
  (fn: (msg: string, ...kv: unknown[]) => void) =>
  (msg: string, ...kv: unknown[]): void =>
    fn(msg, "package", "runtime", ...kv);

export const log = {
  debug: wrap(base.debug),
  info: wrap(base.info),
  warn: wrap(base.warn),
  error: wrap(base.error),
};
