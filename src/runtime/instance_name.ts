// Port of internal/runtime/instance_name.go.
//
// The Daemon method (ResolveInstanceName) is a thin wrapper on Daemon in
// daemon.ts delegating to daemonResolveInstanceName here, so this file never
// needs the Daemon class value at module scope (TDZ under the import cycle).
import { randomInt } from "node:crypto";

import type { Provider } from "../llm/index.js";
import { log } from "../util/logger.js";
import type { Daemon } from "./daemon.js";

// DefaultInstanceName is the placeholder name sent to clients before a real
// instance name has been resolved or generated.
export const DefaultInstanceName = "nine";

// instanceNameKV is the store key under which a generated instance name is
// persisted so it stays stable across daemon restarts.
export const instanceNameKV = "instance.name";

// maxInstanceNameLen bounds a generated or configured instance name so a
// pathological model reply cannot overflow the header.
export const maxInstanceNameLen = 32;

// InstanceNameStore is the slice of the memory store the daemon uses to persist
// and reuse a generated instance name. memory Store's kv get/set satisfy it.
export interface InstanceNameStore {
  get(key: string): [value: string, ok: boolean];
  set(key: string, value: string): void;
}

// daemonResolveInstanceName is Daemon.ResolveInstanceName. Precedence:
//
//  1. A non-empty configName wins and is authoritative (nothing is persisted).
//  2. Otherwise a name previously generated and persisted in store is reused.
//  3. Otherwise the daemon takes DefaultInstanceName immediately and, in the
//     background, asks the LLM to coin a random name, persists it, and pushes
//     it live to connected clients.
//
// It never blocks: the LLM call runs in its own goroutine (a void async here).
// A null provider or store degrades gracefully (the placeholder simply stays).
export function daemonResolveInstanceName(
  d: Daemon,
  signal: AbortSignal | undefined,
  configName: string,
  store: InstanceNameStore | null,
  provider: Provider | null,
): void {
  const configSanitized = sanitizeInstanceName(configName);
  if (configSanitized !== "") {
    d.setInstanceName(configSanitized);
    return;
  }
  if (store !== null) {
    try {
      const [v, ok] = store.get(instanceNameKV);
      const name = ok ? sanitizeInstanceName(v) : "";
      if (ok && name !== "") {
        d.setInstanceName(name);
        return;
      }
    } catch (err) {
      log.warn("read persisted instance name", "err", err);
    }
  }

  // First boot with no configured or persisted name: show a placeholder now
  // and name the instance asynchronously.
  d.setInstanceName(DefaultInstanceName);
  if (provider === null) {
    return;
  }
  void (async () => {
    let name = await generateInstanceName(signal, provider);
    if (name === "") {
      name = randomInstanceName();
    }
    if (store !== null) {
      try {
        store.set(instanceNameKV, name);
      } catch (err) {
        log.warn("persist generated instance name", "name", name, "err", err);
      }
    }
    d.setInstanceName(name);
    log.info("named this nine instance", "name", name);
  })();
}

// instanceNamePrompt asks the model for a single short, memorable name.
export const instanceNamePrompt =
  "You are naming a personal AI agent instance. " +
  "Invent one short, memorable, friendly name — a single word or two, like a code name or a pet name. " +
  "Reply with ONLY the name: no quotes, no punctuation, no explanation.";

// generateInstanceName asks the LLM for a random instance name. Returns "" on
// any error or an unusable reply so the caller can fall back.
export async function generateInstanceName(signal: AbortSignal | undefined, provider: Provider): Promise<string> {
  try {
    const resp = await provider.complete(signal, {
      system: instanceNamePrompt,
      messages: [{ Role: "user", Text: "Name this instance.", ToolCalls: null, ToolResults: null }],
      maxTokens: 32,
    });
    return sanitizeInstanceName(resp.text);
  } catch (err) {
    log.warn("generate instance name", "err", err);
    return "";
  }
}

// sanitizeInstanceName trims a raw name to a single clean line: it takes the
// first non-empty line, strips surrounding quotes, collapses to a bounded
// length, and returns "" when nothing usable remains.
export function sanitizeInstanceName(raw: string): string {
  let line = raw;
  const nl = line.indexOf("\n");
  if (nl >= 0) {
    line = line.slice(0, nl);
  }
  line = line.trim();
  // Go: strings.Trim(line, `"'` + "`.,") — strip any of " ' ` . , from both ends.
  line = line.replace(/^["'`.,]+|["'`.,]+$/g, "");
  line = line.trim();
  if (line === "") {
    return "";
  }
  // Go bounds by bytes (len) and slices bytes; mirror that so a multi-byte
  // name is cut at the same place.
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length > maxInstanceNameLen) {
    line = Buffer.from(bytes.subarray(0, maxInstanceNameLen)).toString("utf8").trim();
  }
  return line;
}

// instanceNameAdjectives and instanceNameNouns seed the offline fallback name.
export const instanceNameAdjectives = [
  "quiet", "amber", "clever", "brisk", "lucid", "steady", "nimble",
  "cobalt", "silent", "bright", "willow", "north", "ember", "swift",
];
export const instanceNameNouns = [
  "fox", "harbor", "cedar", "atlas", "river", "sparrow", "orbit",
  "lantern", "delta", "meadow", "cipher", "beacon", "vale", "comet",
];

// randomInstanceName produces a deterministic-format "adjective-noun" fallback
// used when the LLM is unavailable, so an instance is still named on first boot.
export function randomInstanceName(): string {
  return pick(instanceNameAdjectives) + "-" + pick(instanceNameNouns);
}

// pick returns a cryptographically-random element of words (words must be
// non-empty), falling back to the first element if the RNG fails.
export function pick(words: string[]): string {
  try {
    // Go: rand.Int(rand.Reader, big.NewInt(len(words))) — uniform in [0, len).
    return words[randomInt(words.length)]!;
  } catch {
    return words[0]!;
  }
}
