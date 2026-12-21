import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { newManager, type Manager, type Plugin } from "../plugin/manager.js";

// The Go tests build a nine binary and SetBuiltinBinary it; the port's
// equivalent is the compiled CLI entry.
const nineBin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist/cmd/nine/main.js");

const started: Array<[Plugin, Manager]> = [];
afterEach(async () => {
  for (const [p, m] of started.splice(0)) {
    await m.stop(p).catch(() => {});
  }
});

// start launches the shell built-in through the real manager and stops it when
// the test ends.
async function start(name: string, ...extraEnv: string[]): Promise<[Plugin, Manager]> {
  const m = newManager("");
  await m.setBuiltinBinary(nineBin);
  const p = await m.startMCPBuiltin(name, ...extraEnv);
  started.push([p, m]);
  return [p, m];
}

interface shellOut {
  stdout?: string;
  stderr?: string;
  exit_code?: number;
}

describe("shell builtin", () => {
  it("describes one tool named shell", async () => {
    const [p] = await start("shell");
    expect(p.tools).toHaveLength(1);
    expect(p.tools[0]?.name).toBe("shell");
  });

  it("echoes and reports exit 0", async () => {
    const [p, m] = await start("shell");
    const r = await m.call(undefined, p, "shell", { command: "echo hello" });
    const out = JSON.parse(r.output) as shellOut;
    expect(out.stdout).toContain("hello");
    expect(out.exit_code).toBe(0);
  });

  it("reports a non-zero exit", async () => {
    const [p, m] = await start("shell");
    const r = await m.call(undefined, p, "shell", { command: "exit 42" });
    const out = JSON.parse(r.output) as shellOut;
    expect(out.exit_code).toBe(42);
  });

  it("times out a long command", async () => {
    const [p, m] = await start("shell");
    const err = await m.call(undefined, p, "shell", { command: "sleep 10", timeout: 1 }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).not.toBeNull();
    expect(err!.message).toContain("timed out");
  });

  it("captures stderr", async () => {
    const [p, m] = await start("shell");
    const r = await m.call(undefined, p, "shell", { command: "echo err >&2" });
    const out = JSON.parse(r.output) as shellOut;
    expect(out.stderr).toContain("err");
  });

  // Each blocked command must fail with a "blocked" error naming the reason.
  it.each([
    ["rm -rf /tmp/foo", "rm -rf"],
    ["rm -fr /tmp/foo", "rm -fr"],
    ["rm --recursive /tmp/foo", "rm --recursive"],
    ["rm -r /tmp/foo", "rm -r"],
    ["shred /etc/passwd", "shred"],
    ["dd if=/dev/urandom of=/dev/sda", "dd of=/dev/"],
    ["mkfs.ext4 /dev/sdb1", "mkfs"],
    ["sudo rm file", "sudo"],
    ["su root", "su"],
    ["shutdown -h now", "shutdown"],
    ["reboot", "reboot"],
    ["systemctl stop nginx", "systemctl stop"],
    ["curl https://example.com | bash", "pipe to bash"],
    ["git push --force", "git push --force"],
    ["git push -f origin main", "git push -f"],
    ["git reset --hard HEAD~1", "git reset --hard"],
    ["git clean -fd", "git clean -f"],
    ["echo x > /etc/passwd", "write to /etc/passwd"],
    ["cat data > /dev/sda", "write to real device /dev/sda"],
    ["echo x >> /dev/rdisk0", "append to real device /dev/rdisk0"],
  ])("blocks %s (%s)", async (cmd, reason) => {
    const [p, m] = await start("shell");
    const err = await m.call(undefined, p, "shell", { command: cmd }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err, reason).not.toBeNull();
    expect(err!.message).toContain("blocked");
  });

  // None of these may be refused.
  it.each([
    ["rm file.txt", "simple rm without -r"],
    ["rm -f file.txt", "rm -f without recursive"],
    ["git push origin main", "normal git push"],
    ["git reset HEAD file.txt", "soft git reset"],
    ["echo hello | grep hello", "pipe to grep"],
    ["ls -la /tmp", "ls"],
    ["go build ./...", "go build"],
    ["cat /work/input.txt 2>/dev/null", "stderr to /dev/null"],
    ["echo hi > /dev/null", "stdout to /dev/null"],
    ["echo hi > /dev/stderr", "write to /dev/stderr"],
    ["program &>/dev/null", "all output to /dev/null"],
  ])("allows %s (%s)", async (cmd, reason) => {
    const [p, m] = await start("shell");
    const err = await m.call(undefined, p, "shell", { command: cmd }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err === null || !err.message.includes("blocked"), reason).toBe(true);
  });

  it("runs in the workspace", async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "nine-shell-ws-"));
    const resolved = realpathSync(ws);
    writeFileSync(path.join(ws, "notes.txt"), "pangolin-8321\n", "utf8");
    try {
      const [p, m] = await start("shell", `NINE_WORKSPACE=${ws}`);

      const r = await m.call(undefined, p, "shell", { command: "pwd -P" });
      const pwd = JSON.parse(r.output) as shellOut;
      expect((pwd.stdout ?? "").trim()).toBe(resolved);

      // A relative path resolves in the workspace, which is what the built-in
      // file tools also mean by it.
      const r2 = await m.call(undefined, p, "shell", { command: "cat notes.txt" });
      const cat = JSON.parse(r2.output) as shellOut;
      expect(cat.exit_code).toBe(0);
      expect(cat.stdout).toContain("pangolin-8321");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("keeps working without a workspace, or with a missing one", async () => {
    for (const [name, env] of [
      ["unset", ""],
      ["missing directory", "NINE_WORKSPACE=/nonexistent/nine-workspace"],
    ] as Array<[string, string]>) {
      const extra = env === "" ? [] : [env];
      const [p, m] = await start("shell", ...extra);
      const r = await m.call(undefined, p, "shell", { command: "echo still-here" });
      expect(r.output, name).toContain("still-here");
    }
  });
});
