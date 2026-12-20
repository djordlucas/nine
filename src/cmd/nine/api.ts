// Port of cmd/nine/api.go — the `nine api serve` child: the HTTP API server
// process, which talks to the daemon over its Unix socket.
import { nineBin } from "../../util/ids.js";
import {
  DefaultAPIHost,
  DefaultAPIMaxConnections,
  DefaultAPIPort,
  DefaultAPITimeoutSeconds,
  getHost,
  getPort,
  loadDefault,
  normalizedUI,
  rateLimitEnabled,
  socketPath,
  tlsEnabled,
  type APIConfig,
  type Config,
} from "../../config/index.js";
// TS2307 until the api package is ported (concurrent agent).
import * as api from "../../api/index.js";
import { value as logsafeValue } from "../../logsafe/logsafe.js";
import { canConnect, ensureDaemon } from "../../protocol/index.js";
import { log, setJSON, setLevel, setOutput } from "../../util/logger.js";
import { errText, Version } from "./main.js";

// serveAPIAndExit runs the HTTP API server as a separate process.
// It connects to the daemon via Unix socket and provides HTTP/REST access to
// Nine's functionality with feature parity to the CLI.
//
// This is the entry point for `nine api serve` (spec/contracts/api.md).
export async function serveAPIAndExit(): Promise<void> {
  // API process logs belong on stderr, which is the only output stream
  // available to the operator when running as a separate process.
  // slog.SetDefault(slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo})))
  setOutput(process.stderr);
  setJSON(false);
  setLevel("info");

  // Load configuration
  let cfg: Config;
  try {
    cfg = await loadDefault();
  } catch (err) {
    // A config Nine cannot understand is a stop, not a warning: running on
    // defaults would look like a clean boot while silently dropping every
    // setting the operator wrote.
    process.stderr.write("nine: " + errText(err) + "\n");
    process.exit(1);
  }

  // Parse API-specific command-line flags
  const apiCfg = parseAPIFlags(process.argv.slice(2)); // os.Args[1:]

  // Merge with config file, with flags taking precedence
  const mergedCfg = mergeAPIConfig(cfg.api, apiCfg);

  // Log configuration
  //nolint:gosec // G706: the host is operator input from os.Args, and is run
  // through logsafe.Value regardless. gosec traces the taint but does not
  // recognise the sanitiser.
  log.info("starting nine API server",
    "version", Version,
    "host", logsafeValue(getHost(mergedCfg)),
    "port", getPort(mergedCfg),
    "auth_enabled", mergedCfg.auth_token !== "",
    "tls_enabled", tlsEnabled(mergedCfg),
    "rate_limit_enabled", rateLimitEnabled(mergedCfg));

  // Verify daemon is running and we can connect
  const sockPath = socketPath(cfg);
  if (!(await canConnect(sockPath))) {
    // Try to start the daemon if it's not running
    try {
      await ensureDaemon(sockPath, nineBin());
    } catch (err) {
      log.error("daemon not running and could not be started", "err", err);
      process.exit(1);
    }
  }

  // Create and run the API server
  const startTime = new Date();
  const apiServer = api.newServer({
    apiConfig: mergedCfg,
    socketPath: sockPath,
    version: Version,
    startTime: startTime,
    webUI: normalizedUI(cfg.webui),
  });

  try {
    await apiServer.run();
  } catch (err) {
    log.error("API server failed", "err", err);
    process.exit(1);
  }
  process.exit(0);
}

// apiServeArgs reports whether argv invokes `nine api serve`.
export function apiServeArgs(args: string[]): boolean {
  return args.length >= 1 && args[0] === "api" && (args.length === 1 || args[1] === "serve");
}

// apiFlags holds command-line flags for the API server.
interface apiFlags {
  port: number;
  host: string;
  authToken: string;
  timeout: number;
  maxConn: number;
  corsOrigins: string[] | undefined;
  tlsEnabled: boolean;
  tlsCert: string;
  tlsKey: string;
  trustedProxies: string[] | undefined;
  ui: boolean | undefined; // NINE_API_UI; undefined leaves the config file's value
}

// atoi is strconv.Atoi: a signed decimal integer only, null on any other
// input or an out-of-range value.
function atoi(s: string): number | null {
  if (!/^[+-]?\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

// parseBool is strconv.ParseBool.
function parseBool(s: string): boolean | null {
  switch (s) {
    case "1": case "t": case "T": case "TRUE": case "true": case "True":
      return true;
    case "0": case "f": case "F": case "FALSE": case "false": case "False":
      return false;
    default:
      return null;
  }
}

// parseAPIFlags parses API-specific command-line flags.
// Note: args[0] is intentionally skipped as it contains the command name ("serve").
// The actual flags start from args[1] onwards.
//
// api.logsafe.Value, which strips the control characters a forged log line
// needs. gosec's taint analysis follows the value but does not recognise a
// sanitiser, so it reports the sink regardless.
//
//nolint:gosec // G706: every os.Args value logged below goes through
// logsafe.Value.
function parseAPIFlags(args: string[]): apiFlags {
  // An unset flag stays zero, so mergeAPIConfig keeps the config file's value;
  // APIConfig's getters supply the defaults when neither sets one.
  const flags: apiFlags = {
    port: 0,
    host: "",
    authToken: "",
    timeout: 0,
    maxConn: 0,
    corsOrigins: undefined,
    tlsEnabled: false,
    tlsCert: "",
    tlsKey: "",
    trustedProxies: undefined,
    ui: undefined,
  };

  // Start from index 1 to skip the command name ("serve")
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    switch (a) {
      case "--port":
        if (i + 1 < args.length) {
          const v = args[i + 1]!;
          const p = atoi(v);
          if (p !== null) {
            if (p >= 1 && p <= 65535) {
              flags.port = p;
            } else {
              log.warn("invalid port number, using default", "port", logsafeValue(v), "default", DefaultAPIPort);
            }
          } else {
            log.warn("invalid port value, using default", "value", logsafeValue(v), "default", DefaultAPIPort);
          }
          i++;
        }
        break;
      case "--host":
        if (i + 1 < args.length) {
          const host = args[i + 1]!;
          // Basic validation: non-empty string
          if (host !== "") {
            flags.host = host;
          } else {
            log.warn("empty host value, using default", "default", DefaultAPIHost);
          }
          i++;
        }
        break;
      case "--auth-token":
        if (i + 1 < args.length) {
          flags.authToken = args[i + 1]!;
          i++;
        }
        break;
      case "--timeout":
        if (i + 1 < args.length) {
          const v = args[i + 1]!;
          const t = atoi(v);
          if (t !== null) {
            if (t > 0) {
              flags.timeout = t;
            } else {
              log.warn("invalid timeout value, using default", "value", logsafeValue(v), "default", DefaultAPITimeoutSeconds);
            }
          } else {
            log.warn("invalid timeout value, using default", "value", logsafeValue(v), "default", DefaultAPITimeoutSeconds);
          }
          i++;
        }
        break;
      case "--max-connections":
        if (i + 1 < args.length) {
          const v = args[i + 1]!;
          const m = atoi(v);
          if (m !== null) {
            if (m > 0) {
              flags.maxConn = m;
            } else {
              log.warn("invalid max-connections value, using default", "value", logsafeValue(v), "default", DefaultAPIMaxConnections);
            }
          } else {
            log.warn("invalid max-connections value, using default", "value", logsafeValue(v), "default", DefaultAPIMaxConnections);
          }
          i++;
        }
        break;
      case "--cors-origins":
        if (i + 1 < args.length) {
          flags.corsOrigins = args[i + 1]!.split(",");
          i++;
        }
        break;
      case "--trusted-proxies":
        if (i + 1 < args.length) {
          flags.trustedProxies = args[i + 1]!.split(",");
          i++;
        }
        break;
      case "--tls":
        flags.tlsEnabled = true;
        break;
      case "--tls-cert":
        if (i + 1 < args.length) {
          flags.tlsCert = args[i + 1]!;
          i++;
        }
        break;
      case "--tls-key":
        if (i + 1 < args.length) {
          flags.tlsKey = args[i + 1]!;
          i++;
        }
        break;
    }
  }

  // Check environment variables
  const envPort = process.env.NINE_API_PORT;
  if (envPort !== undefined && envPort !== "") {
    const p = atoi(envPort);
    if (p !== null) {
      if (p >= 1 && p <= 65535) {
        flags.port = p;
      } else {
        log.warn("invalid NINE_API_PORT value, using default", "value", envPort, "default", DefaultAPIPort);
      }
    } else {
      log.warn("invalid NINE_API_PORT value, using default", "value", envPort, "default", DefaultAPIPort);
    }
  }
  const envHost = process.env.NINE_API_HOST;
  if (envHost !== undefined && envHost !== "") {
    if (envHost !== "") {
      flags.host = envHost;
    } else {
      log.warn("empty NINE_API_HOST value, using default", "default", DefaultAPIHost);
    }
  }
  const envAuth = process.env.NINE_API_AUTH_TOKEN;
  if (envAuth !== undefined && envAuth !== "") {
    flags.authToken = envAuth;
  }
  const envTimeout = process.env.NINE_API_TIMEOUT_SECONDS;
  if (envTimeout !== undefined && envTimeout !== "") {
    const t = atoi(envTimeout);
    if (t !== null) {
      if (t > 0) {
        flags.timeout = t;
      } else {
        log.warn("invalid NINE_API_TIMEOUT_SECONDS value, using default", "value", envTimeout, "default", DefaultAPITimeoutSeconds);
      }
    } else {
      log.warn("invalid NINE_API_TIMEOUT_SECONDS value, using default", "value", envTimeout, "default", DefaultAPITimeoutSeconds);
    }
  }
  const envMaxConn = process.env.NINE_API_MAX_CONNECTIONS;
  if (envMaxConn !== undefined && envMaxConn !== "") {
    const m = atoi(envMaxConn);
    if (m !== null) {
      if (m > 0) {
        flags.maxConn = m;
      } else {
        log.warn("invalid NINE_API_MAX_CONNECTIONS value, using default", "value", envMaxConn, "default", DefaultAPIMaxConnections);
      }
    } else {
      log.warn("invalid NINE_API_MAX_CONNECTIONS value, using default", "value", envMaxConn, "default", DefaultAPIMaxConnections);
    }
  }
  const envCORS = process.env.NINE_API_CORS_ORIGINS;
  if (envCORS !== undefined && envCORS !== "") {
    flags.corsOrigins = envCORS.split(",");
  }
  const envProxies = process.env.NINE_API_TRUSTED_PROXIES;
  if (envProxies !== undefined && envProxies !== "") {
    flags.trustedProxies = envProxies.split(",");
  }
  const envUI = process.env.NINE_API_UI;
  if (envUI !== undefined && envUI !== "") {
    const b = parseBool(envUI);
    if (b !== null) {
      flags.ui = b;
    } else {
      log.warn("invalid NINE_API_UI value, using the config file's", "value", logsafeValue(envUI));
    }
  }

  return flags;
}

// mergeAPIConfig merges config file settings with command-line flags,
// with flags taking precedence.
function mergeAPIConfig(fileCfg: APIConfig, flags: apiFlags): APIConfig {
  // Go's `merged := fileCfg` copies the struct by value, including the nested
  // TLS struct; the spread copies the top level only, so the nested tables are
  // copied explicitly to keep the mutation below off the caller's config.
  const merged: APIConfig = {
    ...fileCfg,
    rate_limit: { ...fileCfg.rate_limit },
    tls: { ...fileCfg.tls },
  };

  // Override from flags
  if (flags.port !== 0) {
    merged.port = flags.port;
  }
  if (flags.host !== "") {
    merged.host = flags.host;
  }
  if (flags.authToken !== "") {
    merged.auth_token = flags.authToken;
  }
  if (flags.timeout !== 0) {
    merged.timeout_seconds = flags.timeout;
  }
  if (flags.maxConn !== 0) {
    merged.max_connections = flags.maxConn;
  }
  if (flags.corsOrigins !== undefined && flags.corsOrigins.length > 0) {
    merged.cors_origins = flags.corsOrigins;
  }
  if (flags.trustedProxies !== undefined && flags.trustedProxies.length > 0) {
    merged.trusted_proxies = flags.trustedProxies;
  }
  if (flags.ui !== undefined) {
    merged.ui = flags.ui;
  }
  if (flags.tlsEnabled) {
    merged.tls.enabled = true;
    if (flags.tlsCert !== "") {
      merged.tls.cert_path = flags.tlsCert;
    }
    if (flags.tlsKey !== "") {
      merged.tls.key_path = flags.tlsKey;
    }
  }

  return merged;
}
