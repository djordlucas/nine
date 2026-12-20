/**
 * Port of internal/config/factory.go: default config discovery (LoadDefault),
 * NINE_* environment overrides, and the Config accessors that resolve paths,
 * retention, provider identity, and plugin spawn environments.
 *
 * Methods that do file I/O in Go (LoadDefault, DatabasePath, WorkspaceRoot,
 * DetectRuntime) are async here per the porting conventions (fs → fs/promises).
 */
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, normalize } from "node:path";

import { log } from "../util/logger.js";
import type { Provider } from "../llm/provider.js";
import { newQueue, type Queue } from "../llm/queue.js";
import { newProvider as newMistralProvider } from "../llm/mistral/mistral.js";
import { newProvider as newMlxProvider } from "../llm/mlx/mlx.js";
import { newProvider as newOllamaProvider } from "../llm/ollama/ollama.js";

import {
  type Config,
  newConfig,
  pluginSettingsEnv,
  parseDurationMs,
  thinkingEnabled,
  SchemaTooNewError,
  load,
} from "./config.js";

// DefaultSocketPath is the Unix socket path used when none is configured.
export const DefaultSocketPath = "/tmp/nine.sock";

// DefaultEventRetentionTurns is the per-agent turn window kept in the
// session_events journal when none is configured (adr/event-log.md v4).
export const DefaultEventRetentionTurns = 200;

// loadDefault finds and loads nine.toml from standard locations, applying
// environment variable overrides. Returns an empty config if no file is found.
//
// It throws only for a config whose schema this binary does not understand.
// That case must not be swallowed the way an unparseable file is: falling
// through to the next path would boot the daemon on defaults, quietly
// discarding every setting the operator wrote — an API auth token among them.
// Every other failure stays a warning and moves on to the next path.
export async function loadDefault(): Promise<Config> {
  const paths = [
    process.env.NINE_CONFIG,
    "nine.toml",
    "/nine.toml",
    (process.env.HOME ?? "") + "/.nine/nine.toml",
  ];
  for (const p of paths) {
    if (!p) {
      continue;
    }
    try {
      const cfg = await load(p);
      applyEnvOverrides(cfg);
      return cfg;
    } catch (err) {
      // A config from a newer Nine is the one failure worth stopping for.
      // Continuing would run on defaults and look like a clean boot.
      if (err instanceof SchemaTooNewError) {
        throw err;
      }
      // A missing file is normal — try the next path. Anything else (a TOML
      // parse error, a settings-validation error) means a config file is present
      // but unusable; surface it rather than silently falling through to an empty
      // config the operator did not intend.
      if (!isNotExist(err)) {
        // path and err come from the operator's own config discovery, not an
        // untrusted source, so logging them verbatim is safe.
        log.warn("ignoring unusable config file", "path", p, "err", err);
      }
    }
  }
  const cfg = newConfig();
  applyEnvOverrides(cfg);
  return cfg;
}

// isNotExist mirrors errors.Is(err, fs.ErrNotExist) for Node fs errors.
function isNotExist(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === "ENOENT";
}

// applyEnvOverrides applies NINE_* environment variables on top of cfg.
// The Docker Makefile's `up`/`up-hot` targets pass these so one nine.toml serves
// both the native and container layouts: the container overrides the paths and
// endpoints that differ, without a second config file.
export function applyEnvOverrides(cfg: Config): void {
  const provider = process.env.NINE_LLM_PROVIDER;
  if (provider) {
    // The file's endpoint and model belong to the file's provider: switching
    // provider from the environment and keeping them sends the new provider's
    // requests to the old one's server, for a model it does not have. They
    // give way to the new provider's defaults, unless NINE_LLM_ENDPOINT and
    // NINE_LLM_MODEL (below) name others.
    if (orDefault(provider) !== orDefault(cfg.llm.provider)) {
      cfg.llm.endpoint = "";
      cfg.llm.model = "";
    }
    cfg.llm.provider = provider;
  }
  const model = process.env.NINE_LLM_MODEL;
  if (model) {
    cfg.llm.model = model;
  }
  const endpoint = process.env.NINE_LLM_ENDPOINT;
  if (endpoint) {
    cfg.llm.endpoint = endpoint;
  }
  const apiKey = process.env.NINE_LLM_API_KEY;
  if (apiKey) {
    cfg.llm.api_key = apiKey;
  }
  const maxTokens = process.env.NINE_LLM_MAX_TOKENS;
  if (maxTokens) {
    // strconv.Atoi accepts only a signed decimal integer, no whitespace.
    if (/^[+-]?\d+$/.test(maxTokens)) {
      const n = parseInt(maxTokens, 10);
      if (n > 0) {
        cfg.llm.max_tokens = n;
      } else {
        // The value itself stays out of the log: it comes from the environment.
        log.warn("ignoring NINE_LLM_MAX_TOKENS: not a positive integer");
      }
    } else {
      log.warn("ignoring NINE_LLM_MAX_TOKENS: not a positive integer");
    }
  }
  const embedProvider = process.env.NINE_EMBED_PROVIDER;
  if (embedProvider) {
    cfg.embeddings.provider = embedProvider;
  }
  const agentsSpawn = process.env.NINE_AGENTS_SPAWN;
  if (agentsSpawn) {
    cfg.agents.spawn = agentsSpawn;
  }
  const pluginsBin = process.env.NINE_PLUGINS_BIN;
  if (pluginsBin) {
    cfg.plugins.bin = pluginsBin;
  }
  const pluginsUserDir = process.env.NINE_PLUGINS_USER_DIR;
  if (pluginsUserDir) {
    cfg.plugins.user_dir = pluginsUserDir;
  }
  const pluginsCacheDir = process.env.NINE_PLUGINS_CACHE_DIR;
  if (pluginsCacheDir) {
    cfg.plugins.cache_dir = pluginsCacheDir;
  }
  // Unlike the paths above this is a capability decision, not a layout one —
  // but it is overridable because the container is exactly where an operator
  // needs to withhold a plugin without rebuilding an image around a second
  // nine.toml. Empty entries are dropped so "a,,b" and a trailing comma are
  // not read as a plugin named "".
  //
  // The override applies only when it names at least one plugin. Following the
  // unset-is-no-override convention above, an empty value leaves the file's
  // list in force — and this must hold for "," and " " too, or the variable
  // would quietly mean two different things depending on which flavour of
  // empty it was given. There is deliberately no way to clear the list from
  // the environment: that would let a stray variable *re-enable* `shell`,
  // which is the one direction this setting must never be nudged by accident.
  const pluginsDisabled = process.env.NINE_PLUGINS_DISABLED;
  if (pluginsDisabled) {
    const names: string[] = [];
    for (const n of pluginsDisabled.split(",")) {
      const trimmed = n.trim();
      if (trimmed !== "") {
        names.push(trimmed);
      }
    }
    if (names.length > 0) {
      cfg.plugins.disabled = names;
    }
  }
  const workspaceRootEnv = process.env.NINE_WORKSPACE_ROOT;
  if (workspaceRootEnv) {
    cfg.workspace.root = workspaceRootEnv;
  }
  const skillsUserDir = process.env.NINE_SKILLS_USER_DIR;
  if (skillsUserDir) {
    cfg.skills.user_dir = skillsUserDir;
  }
  // The packaged self-model (adr/personality-pattern.md §4). Overridable by
  // path like the directories above, and for the same reason: an image that
  // mounts its own file should not have to rewrite the config it inherited.
  const bootstrapSelfModel = process.env.NINE_BOOTSTRAP_SELF_MODEL;
  if (bootstrapSelfModel) {
    cfg.bootstrap.self_model_path = bootstrapSelfModel;
  }
  const bootstrapGenesis = process.env.NINE_BOOTSTRAP_GENESIS;
  if (bootstrapGenesis) {
    cfg.bootstrap.genesis = bootstrapGenesis;
  }
}

// socketPath returns the configured Unix socket path, falling back to DefaultSocketPath.
export function socketPath(cfg: Config): string {
  if (cfg.daemon.socket_path !== "") {
    return cfg.daemon.socket_path;
  }
  return DefaultSocketPath;
}

// databasePath returns the filesystem path of the SQLite database backing the
// memory store, honoring NINE_DB_PATH, then nine.toml's [memory].path, then a
// platform default.
//
// The default follows the workspace: inside the container /data is the mounted
// volume that already holds the workspace, so the database lives beside it and a
// single volume carries all durable state. Natively it sits next to the config
// in ~/.nine.
//
// An operator-supplied value is checked for a URL scheme (dbPathError): Nine
// stored its state in PostgreSQL before the SQLite migration, and a leftover DSN
// is otherwise accepted verbatim as a relative path. Validation lives here rather
// than in validate because it must cover the environment variable, which is read
// at call time, and because loadDefault falls back to an unvalidated empty Config
// when no nine.toml is found — the exact case where a stale NINE_DB_PATH bites.
export async function databasePath(cfg: Config): Promise<string> {
  const v = process.env.NINE_DB_PATH;
  if (v) {
    return checkDbPath(v, "NINE_DB_PATH");
  }
  if (cfg.memory.path !== "") {
    return checkDbPath(cfg.memory.path, "[memory].path");
  }
  if (await isDir("/data")) {
    return "/data/nine.db";
  }
  const home = homedir();
  if (!home) {
    return "nine.db";
  }
  return join(home, ".nine", "nine.db");
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

// processDatabasePath returns the database's file: [processes] database, or
// database.sqlite beside the store. It is never the store itself.
export async function processDatabasePath(cfg: Config): Promise<string> {
  const store = await databasePath(cfg);
  let p = cfg.processes.database;
  if (p === "") {
    p = join(dirname(store), "database.sqlite");
  }
  if (normalize(p) === normalize(store)) {
    throw new Error(`[processes] database must not be the store (${store})`);
  }
  return p;
}

// workspaceRoot returns the directory the workspace file tools are scoped to and
// `shell` runs in, honoring NINE_WORKSPACE_ROOT, then nine.toml's
// [workspace].root, then a platform default.
//
// The default follows databasePath's: /data inside the container, where the
// mounted volume already holds the database, and ~/.nine beside it natively. One
// volume, one directory, all durable state.
//
// There is a default at all because an unset root is not a neutral state. Every
// shipped tool that declares fs — read_file, write_file, edit_file, and the six
// others — is skipped at load when no workspace is configured, so a deployment
// that never named a root gets a running host with no way to touch a file.
//
// The environment is read here as well as in applyEnvOverrides, for the same
// reason databasePath does it: a Config built as a literal — the eval harness, a
// test — never passes through applyEnvOverrides, and this accessor should give
// the same answer whoever assembled the Config.
export async function workspaceRoot(cfg: Config): Promise<string> {
  const v = process.env.NINE_WORKSPACE_ROOT;
  if (v) {
    return v;
  }
  if (cfg.workspace.root !== "") {
    return cfg.workspace.root;
  }
  if (await isDir("/data")) {
    return "/data/workspace";
  }
  const home = homedir();
  if (!home) {
    return "workspace";
  }
  return join(home, ".nine", "workspace");
}

// dsnSchemeRE matches a leading URL scheme (RFC 3986 §3.1) followed by "://".
// Requiring the slashes keeps a legitimate Windows drive path ("C:\\db") and a
// relative path containing a colon from being mistaken for a DSN.
const dsnSchemeRE = /^[A-Za-z][A-Za-z0-9+.\-]*:\/\//;

// checkDbPath rejects a database path that is a connection URL rather than a
// filesystem path. Without it SQLite treats the DSN as a relative path and
// silently creates a fresh, empty database in a directory tree named after the
// URL — e.g. "postgres://nine:nine@localhost:5432/nine" becomes the directory
// "postgres:/nine:nine@localhost:5432/". Every table is then empty, which is
// indistinguishable from total data loss even though the real database is
// untouched wherever it actually lives. source names the origin so the message
// points at the thing to edit.
function checkDbPath(path: string, source: string): string {
  if (!dsnSchemeRE.test(path)) {
    return path;
  }
  throw new Error(`${source} is a connection URL (${JSON.stringify(path)}), not a file path: Nine stores all state in a single SQLite file since the PostgreSQL migration — set it to something like ~/.nine/nine.db (see docs/configuration.md)`);
}

// eventRetention returns the session_events retention policy: how many recent
// turns to keep per agent, and the maximum age of any event (0 = no age limit).
// A configured turn count of 0 uses DefaultEventRetentionTurns; a negative value
// keeps all turns (returns 0, which disables turn-based pruning). maxAgeMs is
// the age cap in milliseconds.
export function eventRetention(cfg: Config): { keepTurns: number; maxAgeMs: number } {
  let keepTurns: number;
  if (cfg.daemon.event_retention_turns < 0) {
    keepTurns = 0;
  } else if (cfg.daemon.event_retention_turns === 0) {
    keepTurns = DefaultEventRetentionTurns;
  } else {
    keepTurns = cfg.daemon.event_retention_turns;
  }
  const maxAgeMs = cfg.daemon.event_retention_days > 0
    ? cfg.daemon.event_retention_days * 24 * 3600 * 1000
    : 0;
  return { keepTurns, maxAgeMs };
}

// Provider names for supported LLM backends.
export const ProviderMLX = "mlx";
export const ProviderOllama = "ollama";
export const ProviderMistral = "mistral";

// checkProvider reports whether [llm].provider names a backend Nine has.
//
// Unset is not an error: it means "the default", and the default is MLX. A
// value Nine does not recognize is a different thing entirely — the operator
// asked for a specific backend and naming it wrong is a mistake, not a
// preference. Serving a *different* model than the one requested is the worst
// available outcome, because nothing downstream looks wrong: the daemon boots,
// turns answer, and the answers come from somewhere else.
//
// This is deliberately not part of validate. validate runs inside load, before
// applyEnvOverrides — so it cannot see NINE_LLM_PROVIDER — and a validate error
// makes loadDefault discard the whole file and fall through to an empty config.
// A typo'd provider name silently throwing away the operator's entire
// configuration would be worse than the warning this replaces. Callers run this
// against the effective config, after overrides.
export function checkProvider(cfg: Config): void {
  switch (cfg.llm.provider) {
    case "": case ProviderMLX: case ProviderOllama: case ProviderMistral:
      return;
  }
  const known = [ProviderMLX, ProviderOllama, ProviderMistral];
  throw new Error(`[llm].provider ${JSON.stringify(cfg.llm.provider)} is not a backend Nine has (known: [${known.map((s) => JSON.stringify(s)).join(" ")}]); ` +
    "leave it unset for the default rather than guessing a name");
}

// llmIdentity is the provider and model the daemon calls, with the
// environment overrides applied as buildProvider applies them. The provider
// is "mlx" when none is set, which is what buildProvider builds then.
export function llmIdentity(cfg: Config): { provider: string; model: string } {
  let provider = cfg.llm.provider;
  const e1 = process.env.NINE_LLM_PROVIDER;
  if (e1) {
    provider = e1;
  }
  provider = orDefault(provider);
  let model = cfg.llm.model;
  const e2 = process.env.NINE_LLM_MODEL;
  if (e2) {
    model = e2;
  }
  if (model === "") {
    model = defaultModels[provider] ?? "";
  }
  return { provider, model };
}

// defaultModels is the model each provider runs when none is set. The MLX
// default is a quantized Hugging Face repo that mlx_lm.server loads directly.
const defaultModels: Record<string, string> = {
  [ProviderMLX]: "mlx-community/Qwen3.5-4B-4bit",
  [ProviderOllama]: "gemma4:e2b",
  [ProviderMistral]: "mistral-small-latest",
};

// orDefault is a provider name with unset read as the default, MLX.
function orDefault(provider: string): string {
  if (provider === "") {
    return ProviderMLX;
  }
  return provider;
}

// buildProvider constructs an LLM provider from cfg, with environment variable
// overrides applied on top.
//
// Supported providers: mlx (default), ollama, mistral. An unrecognized provider
// is refused at startup by checkProvider, so reaching here with one means a
// caller skipped that check; it is logged and the default (MLX) is built
// anyway, because buildProvider cannot fail and a running daemon beats a nil
// provider.
export function buildProvider(cfg: Config): Provider {
  const { provider, model } = llmIdentity(cfg);

  let endpoint = cfg.llm.endpoint;
  const e1 = process.env.NINE_LLM_ENDPOINT;
  if (e1) {
    endpoint = e1;
  }

  let apiKey = cfg.llm.api_key;
  const e2 = process.env.NINE_LLM_API_KEY;
  if (e2) {
    apiKey = e2;
  }

  switch (provider) {
    case ProviderMistral:
      return newMistralProvider(model, endpoint, apiKey, cfg.llm.timeout_seconds);
    case ProviderOllama:
      return newOllamaProvider(model, endpoint, cfg.llm.num_ctx, thinkingEnabled(cfg.llm), cfg.llm.timeout_seconds);
    case ProviderMLX:
    case "":
      return newMlxProvider(model, endpoint, cfg.llm.timeout_seconds);
    default:
      // Unreachable when the daemon ran checkProvider, but handle gracefully.
      log.warn("unknown [llm].provider; using mlx", "provider", provider);
      return newMlxProvider(model, endpoint, cfg.llm.timeout_seconds);
  }
}

// sessionRetention returns the effective session retention in days: the
// operator's value, or def when unset.
//
// The config field is a pointer for exactly this reason. Retention has three
// states — unset (use the default), a number, and 0 (off) — and a plain int
// cannot tell the first from the last. Getting that wrong means either never
// reaping, or reaping on a config the operator believed had disabled it.
export function sessionRetention(cfg: Config, def: number): number {
  if (cfg.daemon.session_retention_days === undefined) {
    return def;
  }
  return cfg.daemon.session_retention_days;
}

// DefaultSelfReflectionIntervalMs is the cadence of the dedicated self-reflection
// session when [daemon].self_reflection is unset (Go: 2 * time.Minute).
export const DefaultSelfReflectionIntervalMs = 2 * 60 * 1000;

// selfReflectionIntervalMs returns the self-reflection cadence in milliseconds,
// or 0 when the operator has turned it off.
//
// Unset means enabled at the default — reflection is how Nine maintains its own
// self-model (G3), so it ships on. "off", "none", "0" and any non-positive
// duration all mean removed; an unparseable value is reported and treated as the
// default rather than silently disabling a background behavior on a typo.
export function selfReflectionIntervalMs(cfg: Config): number {
  const v = cfg.daemon.self_reflection.trim();
  if (v === "") {
    return DefaultSelfReflectionIntervalMs;
  }
  switch (v.toLowerCase()) {
    case "off": case "none": case "false": case "0":
      return 0;
  }
  let d: number;
  try {
    d = parseDurationMs(v);
  } catch {
    // operator-controlled value, not an untrusted source
    log.warn("invalid [daemon].self_reflection; using the default",
      "value", v, "default", DefaultSelfReflectionIntervalMs);
    return DefaultSelfReflectionIntervalMs;
  }
  if (d <= 0) {
    return 0;
  }
  return d;
}

// hitlTimeoutMs returns the ask_human wait duration in milliseconds, defaulting
// to 5 minutes.
export function hitlTimeoutMs(cfg: Config): number {
  if (cfg.hitl.timeout_seconds > 0) {
    return cfg.hitl.timeout_seconds * 1000;
  }
  return 5 * 60 * 1000;
}

// DefaultMaxReplyTokens is the reply cap when [llm] max_tokens is unset.
export const DefaultMaxReplyTokens = 8192;

// maxReplyTokens returns the effective cap on the tokens one reply may
// generate: [llm] max_tokens, or DefaultMaxReplyTokens when unset.
export function maxReplyTokens(cfg: Config): number {
  if (cfg.llm.max_tokens > 0) {
    return cfg.llm.max_tokens;
  }
  return DefaultMaxReplyTokens;
}

// contextBudget returns the effective LLM context token budget.
export function contextBudget(cfg: Config): number {
  if (cfg.llm.context_budget > 0) {
    return cfg.llm.context_budget;
  }
  // num_ctx is the actual model context window. Use it as the budget so Nine
  // fills the full window instead of the generic 8k default.
  if (cfg.llm.num_ctx > 0) {
    return cfg.llm.num_ctx;
  }
  return 8000;
}

// pluginBin returns the full path to the named plugin binary.
export function pluginBin(cfg: Config, name: string): string {
  if (cfg.plugins.bin !== "") {
    return join(cfg.plugins.bin, name);
  }
  return join("/data/bin", name);
}

// buildQueue constructs an LLM queue from cfg.
export function buildQueue(cfg: Config): Queue {
  return newQueue(buildProvider(cfg), Math.max(cfg.llm.max_concurrent, 1));
}

// pluginEnvs returns the extra environment variables to start the named plugin:
// Nine's built-in defaults with the operator's [plugin.<name>.settings] layered
// on top. Settings come last so an operator value wins on a duplicate key (e.g.
// BROWSER_HEADLESS), which is what lets an operator override a built-in default
// (docs/plugin-capabilities.md §3). It applies to every plugin, built-in or user;
// a plugin with no defaults and no settings gets an empty slice.
//
// The settings were validated at load (validate), so the error from
// pluginSettingsEnv here is defensive: on the impossible residual error the
// settings are dropped rather than crashing a spawn.
export function pluginEnvs(cfg: Config, name: string): string[] {
  const env = pluginDefaults(cfg, name);
  const entry = cfg.plugin?.[name];
  if (entry != null) {
    try {
      env.push(...pluginSettingsEnv(name, entry.settings));
    } catch {
      // validated at load; drop on the impossible residual error
    }
  }
  return env;
}

// pluginDefaults returns the built-in default environment Nine ships for a
// plugin so it works out of the box. Operator settings layer on top (pluginEnvs).
function pluginDefaults(cfg: Config, name: string): string[] {
  switch (name) {
    // `shell` runs its commands in the workspace and `files` mounted it: both
    // need the same root, because Nine writes files in one place and a relative
    // path must mean the same file to every tool that takes one.
    case "files":
    case "shell":
      if (cfg.workspace.root !== "") {
        return [`NINE_WORKSPACE=${cfg.workspace.root}`];
      }
      return [];
    default:
      return [];
  }
}

// userCacheDir mirrors Go's os.UserCacheDir (no I/O: it resolves from the
// environment), returning null when it cannot be resolved.
function userCacheDir(): string | null {
  if (process.platform === "darwin") {
    return process.env.HOME ? join(process.env.HOME, "Library", "Caches") : null;
  }
  if (process.platform === "win32") {
    return process.env.LOCALAPPDATA ?? null;
  }
  if (process.env.XDG_CACHE_HOME) {
    return process.env.XDG_CACHE_HOME;
  }
  return process.env.HOME ? join(process.env.HOME, ".cache") : null;
}

// pluginCacheRoot returns the directory under which each plugin's cache dir is
// created (docs/plugin-capabilities.md §4): the configured [plugins].cache_dir,
// else os.UserCacheDir()/nine/plugins. It returns "" only when no directory is
// configured and the OS user cache dir cannot be resolved, in which case the
// daemon runs without per-plugin cache dirs rather than failing.
export function pluginCacheRoot(cfg: Config): string {
  if (cfg.plugins.cache_dir !== "") {
    return cfg.plugins.cache_dir;
  }
  const base = userCacheDir();
  if (!base) {
    return "";
  }
  return join(base, "nine", "plugins");
}

// pluginPersistCache reports whether the named plugin's cache dir persists across
// restarts (docs/plugin-capabilities.md §4). Default false — an unconfigured
// plugin gets an ephemeral dir wiped when it exits.
export function pluginPersistCache(cfg: Config, name: string): boolean {
  return cfg.plugin?.[name]?.persist_cache ?? false;
}
