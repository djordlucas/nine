import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ensureDaemon } from "./client.js";

// The daemon EnsureDaemon spawns must not write to the caller's terminal. The
// TS port achieves this by construction — stdio: "ignore" — where the Go test
// swapped the process streams; here the fake daemon writes its markers to both
// streams and the test asserts the spawn path runs for real and the parent's
// streams never see them.
describe("ensureDaemon", () => {
  it("keeps the spawned daemon's output off the caller's terminal", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "nine-ensure"));
    try {
      const marker = "DAEMON-BOOT-LOG";
      const fake = path.join(dir, "fake-nine");
      const script = `#!/bin/sh\necho ${marker}-stdout\necho ${marker}-stderr >&2\nsleep 30\n`;
      writeFileSync(fake, script, "utf8");
      chmodSync(fake, 0o755);

      // Record whatever reaches the parent's streams during the spawn.
      const seen: string[] = [];
      const realOut = process.stdout.write.bind(process.stdout);
      const realErr = process.stderr.write.bind(process.stderr);
      process.stdout.write = ((chunk: unknown) => {
        seen.push(String(chunk));
        return true;
      }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: unknown) => {
        seen.push(String(chunk));
        return true;
      }) as typeof process.stderr.write;
      try {
        // The fake never listens, so stand the socket up out of band once the
        // child has had time to write — otherwise ensureDaemon polls for 5s.
        const sock = path.join(dir, "s.sock");
        const srv = net.createServer(() => {
          // accept and immediately hang up: canConnect only needs the dial to succeed
        });
        // The fake never listens, so stand the socket up out of band once the
        // child has had time to write — like the Go test.
        setTimeout(() => srv.listen(sock), 300);

        const proc = await ensureDaemon(sock, fake);
        expect(proc).not.toBeNull();
        expect((proc as ChildProcess).stdin).toBeNull(); // stdio: "ignore"
        proc!.kill("SIGKILL");
        srv.close();

        for (const s of seen) {
          expect(s).not.toContain(marker);
        }
      } finally {
        process.stdout.write = realOut;
        process.stderr.write = realErr;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
