import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  load,
  type Config,
  type MCPServer,
  type NotificationSinkConfig,
  type NotificationsConfig,
  newConfig,
  validateNotifications,
} from "./config.js";
import {
  applyEnvOverrides,
  checkProvider,
  DefaultMaxReplyTokens,
  llmIdentity,
  maxReplyTokens,
} from "./factory.js";
import { Redacted, redactedTOML } from "./redact.js";

const ENV_KEYS = ["NINE_LLM_PROVIDER", "NINE_LLM_ENDPOINT", "NINE_LLM_MODEL", "NINE_LLM_MAX_TOKENS"] as const;
const saved: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) saved[k] = process.env[k];
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

// An unknown provider must be refused, and an unset one must not be — the
// difference between "I did not choose" and "I chose something you do not have".
describe("checkProvider", () => {
  it.each([
    { provider: "", wantErr: false },
    { provider: "mlx", wantErr: false },
    { provider: "ollama", wantErr: false },
    { provider: "ollamma", wantErr: true },
    { provider: "vllm", wantErr: true },
    { provider: "openai", wantErr: true },
  ])("$provider", ({ provider, wantErr }) => {
    const cfg = newConfig();
    cfg.llm.provider = provider;
    const err = (() => {
      try {
        checkProvider(cfg);
        return null;
      } catch (e) {
        return e as Error;
      }
    })();
    expect(err !== null).toBe(wantErr);
    if (err !== null) {
      // The message has to name the offending value.
      expect(err.message).toContain(provider);
    }
  });
});

// Switching provider from the environment drops the file's endpoint and model,
// which belong to the file's provider, unless the environment names them too.
describe("applyEnvOverrides provider switch", () => {
  function file(): Config {
    const c = newConfig();
    c.llm.provider = "";
    c.llm.endpoint = "http://host.docker.internal:11434";
    c.llm.model = "qwen3.5:4b";
    return c;
  }

  it.each([
    {
      name: "unset reads as the default",
      env: {},
      wantEndpoint: "http://host.docker.internal:11434",
      wantModel: "qwen3.5:4b",
      wantProvider: "mlx",
      wantIdModel: "qwen3.5:4b",
    },
    {
      name: "switch",
      env: { NINE_LLM_PROVIDER: "mistral" },
      wantEndpoint: "",
      wantModel: "",
      wantProvider: "mistral",
      wantIdModel: "mistral-small-latest",
    },
    {
      name: "switch with its own",
      env: { NINE_LLM_PROVIDER: "mistral", NINE_LLM_ENDPOINT: "https://gw.example/v1", NINE_LLM_MODEL: "mistral-medium-latest" },
      wantEndpoint: "https://gw.example/v1",
      wantModel: "mistral-medium-latest",
      wantProvider: "mistral",
      wantIdModel: "mistral-medium-latest",
    },
    {
      name: "same provider",
      env: { NINE_LLM_PROVIDER: "mlx" },
      wantEndpoint: "http://host.docker.internal:11434",
      wantModel: "qwen3.5:4b",
      wantProvider: "mlx",
      wantIdModel: "qwen3.5:4b",
    },
    {
      name: "away from the default",
      env: { NINE_LLM_PROVIDER: "ollama" },
      wantEndpoint: "",
      wantModel: "",
      wantProvider: "ollama",
      wantIdModel: "gemma4:e2b",
    },
  ])("$name", ({ env, wantEndpoint, wantModel, wantProvider, wantIdModel }) => {
    for (const k of ["NINE_LLM_PROVIDER", "NINE_LLM_ENDPOINT", "NINE_LLM_MODEL"] as const) {
      if (env[k] === undefined) delete process.env[k];
      else process.env[k] = env[k];
    }
    const c = file();
    applyEnvOverrides(c);
    expect(c.llm.endpoint).toBe(wantEndpoint);
    expect(c.llm.model).toBe(wantModel);
    expect(llmIdentity(c)).toEqual({ provider: wantProvider, model: wantIdModel });
  });
});

// The viewer shows what is set and no credential: keys, tokens and an MCP
// server's env and headers are hidden, and an unset setting is left out.
describe("redactedTOML hides credentials", () => {
  it("redacts every secret and keeps the set values", () => {
    const cfg = newConfig();
    cfg.llm.provider = "mistral";
    cfg.llm.model = "mistral-small-latest";
    cfg.llm.api_key = "sk-live-123";
    cfg.api.auth_token = "tok-456";
    cfg.mcp.servers = [
      {
        name: "github",
        command: "",
        args: null,
        env: { GITHUB_TOKEN: "gh-000" },
        url: "https://mcp.example",
        headers: { Authorization: "Bearer gh-789" },
      } as MCPServer,
    ];

    const out = redactedTOML(cfg);
    for (const secret of ["sk-live-123", "tok-456", "gh-789", "gh-000"]) {
      expect(out).not.toContain(secret);
    }
    for (const unset of ["key_path", "[api.tls]", "timeout_seconds = 0"]) {
      expect(out).not.toContain(unset);
    }
    for (const want of [
      `model = "mistral-small-latest"`,
      `api_key = "${Redacted}"`,
      `auth_token = "${Redacted}"`,
      `Authorization = "${Redacted}"`,
      "[llm]",
    ]) {
      expect(out).toContain(want);
    }
  });
});

describe("validateNotifications", () => {
  it("accepts a valid config and an empty one, rejects bad ones", () => {
    const sink = (o: Partial<NotificationSinkConfig>): NotificationSinkConfig => ({
      type: "",
      url: "",
      topic: "",
      title: "",
      smtp_host: "",
      smtp_port: 0,
      from: "",
      to: null,
      username: "",
      password: "",
      ...o,
    });
    const ok: NotificationsConfig = {
      sink: [
        sink({ type: "webhook", url: "https://h/x" }),
        sink({ type: "ntfy", url: "https://ntfy.sh", topic: "nine" }),
        sink({ type: "email", smtp_host: "smtp.x", from: "a@b", to: ["c@d"] }),
      ],
    };
    expect(() => validateNotifications(ok)).not.toThrow();

    const bad: NotificationsConfig[] = [
      { sink: [sink({ type: "webhook" })] }, // no url
      { sink: [sink({ type: "ntfy", url: "https://n" })] }, // no topic
      { sink: [sink({ type: "email", smtp_host: "s" })] }, // no from/to
      { sink: [sink({ type: "sms" })] }, // unknown type
    ];
    for (const b of bad) {
      expect(() => validateNotifications(b)).toThrow();
    }
    expect(() => validateNotifications({ sink: null } as NotificationsConfig)).not.toThrow();
  });
});

// [llm] max_tokens: unset keeps the 8192 default, the file sets it, and
// NINE_LLM_MAX_TOKENS overrides the file when it is a positive integer.
describe("maxReplyTokens", () => {
  async function loadToml(toml: string): Promise<Config> {
    const dir = mkdtempSync(path.join(os.tmpdir(), "nine-config-test-"));
    try {
      const file = path.join(dir, "nine.toml");
      writeFileSync(file, toml, "utf8");
      return await load(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("unset keeps the default", async () => {
    const cfg = await loadToml('[llm]\nprovider = "mistral"\n');
    expect(maxReplyTokens(cfg)).toBe(DefaultMaxReplyTokens);
  });

  it("the file sets it", async () => {
    const cfg = await loadToml("[llm]\nmax_tokens = 8192\n");
    expect(maxReplyTokens(cfg)).toBe(8192);
  });

  it("the environment overrides the file", async () => {
    const cfg = await loadToml("[llm]\nmax_tokens = 4096\n");
    process.env.NINE_LLM_MAX_TOKENS = "16384";
    applyEnvOverrides(cfg);
    expect(maxReplyTokens(cfg)).toBe(16384);
  });

  it("a bad environment value is ignored", async () => {
    const cfg = await loadToml("[llm]\nmax_tokens = 4096\n");
    process.env.NINE_LLM_MAX_TOKENS = "lots";
    applyEnvOverrides(cfg);
    expect(maxReplyTokens(cfg)).toBe(4096);
  });
});
