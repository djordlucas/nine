import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { waitForSocket, watchProcess } from "./process.js";

const dirs: string[] = [];
const procs: ChildProcess[] = [];
afterEach(() => {
  for (const p of procs.splice(0)) {
    if (p.pid) p.kill("SIGKILL");
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// buildHelper writes a tiny Node program to a temp dir and returns its path.
// (Go compiles main.go; Node needs no build step, so the source is the helper.)
function buildHelper(src: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nine-helper-"));
  dirs.push(dir);
  const script = path.join(dir, "main.js");
  writeFileSync(script, src, { mode: 0o600 });
  return script;
}

// A plugin that exits before listening must be reported as dead immediately,
// naming the exit — not as "socket not ready" after the full budget elapses.
it("waitForSocket detects process death", async () => {
  const script = buildHelper("process.exit(3);\n");
  const cmd = spawn(process.execPath, [script]);
  procs.push(cmd);
  const watch = watchProcess(cmd);

  const sock = path.join(mkdtempSync(path.join(os.tmpdir(), "nine-sock-")), "never.sock");
  const start = Date.now();
  const err = (await waitForSocket(sock, 30_000, watch).then(
    () => null,
    (e: unknown) => e,
  )) as Error | null;
  const elapsed = Date.now() - start;

  expect(err).not.toBeNull();
  expect(err!.message).toContain("exited during startup");
  // The whole point: it must not sit out the budget.
  expect(elapsed).toBeLessThan(5_000);
});

// The budget still applies to a process that is alive but never listens —
// otherwise a hung plugin would block startup forever.
it("waitForSocket times out on a live but silent process", async () => {
  const script = buildHelper("setTimeout(() => {}, 60_000);\n");
  const cmd = spawn(process.execPath, [script]);
  procs.push(cmd);
  const watch = watchProcess(cmd);

  const sock = path.join(mkdtempSync(path.join(os.tmpdir(), "nine-sock-")), "never.sock");
  const err = (await waitForSocket(sock, 300, watch).then(
    () => null,
    (e: unknown) => e,
  )) as Error | null;

  expect(err).not.toBeNull();
  expect(err!.message).toContain("not ready after");
  expect(err!.message).not.toContain("exited during startup");
});

// procWatch owns the single Wait, so both startup and stop can read the exit
// status. Waiting on a Node child twice would error, which is what forced this.
describe("procWatch fans out one wait", () => {
  it("every reader sees the same exit result", async () => {
    const script = buildHelper("process.exit(7);\n");
    const cmd = spawn(process.execPath, [script]);
    procs.push(cmd);
    const watch = watchProcess(cmd);

    // Every reader sees the same result, however many times it is asked.
    const first = await watch.wait();
    for (let i = 0; i < 3; i++) {
      const got = await watch.wait();
      expect(got?.message, `wait #${i + 2}`).toBe(first?.message);
    }
    expect(first?.message).toContain("exit status 7");
    expect(watch.exited()).toBe(true);
  });
});
