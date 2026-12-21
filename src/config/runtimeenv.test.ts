import { describe, expect, it } from "vitest";
import { newConfig, type Config } from "./config.js";
import { DefaultSelfReflectionIntervalMs, selfReflectionIntervalMs } from "./factory.js";
import { detectRuntime, RuntimeHost, RuntimeKubernetes, runtimeLabel } from "./runtimeenv.js";

describe("runtimeLabel", () => {
  it("prefers the operator override", async () => {
    const cfg = newConfig();
    cfg.daemon.runtime = "Firecracker microVM";
    expect(await runtimeLabel(cfg)).toBe("Firecracker microVM");
  });

  it("ignores a blank override and falls back to detection", async () => {
    const cfg = newConfig();
    cfg.daemon.runtime = "   ";
    expect(await runtimeLabel(cfg)).toBe(await detectRuntime());
  });

  it("falls back to detection when unset", async () => {
    const cfg = newConfig();
    expect(await runtimeLabel(cfg)).toBe(await detectRuntime());
  });
});

describe("detectRuntime", () => {
  it("always names one of the declared labels", async () => {
    const got = await detectRuntime();
    expect(got).not.toBe("");
    expect([RuntimeHost, "container", "Docker container", "Podman container", RuntimeKubernetes]).toContain(got);
  });

  it("identifies Kubernetes by its environment variable", async () => {
    const saved = process.env.KUBERNETES_SERVICE_HOST;
    process.env.KUBERNETES_SERVICE_HOST = "10.0.0.1";
    try {
      expect(await detectRuntime()).toBe(RuntimeKubernetes);
    } finally {
      if (saved === undefined) delete process.env.KUBERNETES_SERVICE_HOST;
      else process.env.KUBERNETES_SERVICE_HOST = saved;
    }
  });

  it("is stable across calls", async () => {
    expect(await detectRuntime()).toBe(await detectRuntime());
  });
});

describe("selfReflectionIntervalMs", () => {
  it("defaults on when unset", () => {
    const cfg = newConfig();
    expect(selfReflectionIntervalMs(cfg)).toBe(DefaultSelfReflectionIntervalMs);
  });

  it("accepts removal spelled several plausible ways", () => {
    for (const v of ["off", "OFF", "none", "false", "0", "0s", "-5m", " off "]) {
      const cfg = newConfig();
      cfg.daemon.self_reflection = v;
      expect(selfReflectionIntervalMs(cfg)).toBe(0);
    }
  });

  it("accepts a custom cadence", () => {
    const cfg = newConfig();
    cfg.daemon.self_reflection = "45m";
    expect(selfReflectionIntervalMs(cfg)).toBe(45 * 60 * 1000);
  });

  it("falls back to the default on an unparseable value", () => {
    const cfg: Config = newConfig();
    cfg.daemon.self_reflection = "every so often";
    expect(selfReflectionIntervalMs(cfg)).toBe(DefaultSelfReflectionIntervalMs);
  });
});
