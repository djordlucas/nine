import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as logsafe from "../logsafe/logsafe.js";
import { runnerBinary } from "./embed.js";

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

// materializeRunner writes the embedded wasm-runner binary into a fresh private
// directory and returns its path plus a cleanup func. The directory is 0700
// and the binary 0500 (read+execute, not writable), so the artifact the daemon
// execs is neither listable nor modifiable by anyone else — unlike a loose
// file in the shared temp dir (adr/wasm-agents.md §security).
//
// Returns ("", nil, nil) when nine was built without the wasmassets tag; the
// caller then resolves the runner from disk.
export async function materializeRunner(): Promise<
  [path: string, cleanup: (() => Promise<void>) | null, err: Error | null]
> {
  const embedded = await runnerBinary();
  if (embedded == null) {
    return ["", null, null];
  }
  let dir: string;
  try {
    // Go's os.MkdirTemp("", "nine-wasmassets-") uses os.TempDir() when the dir
    // is empty; mkdtemp appends its own random suffix to the prefix.
    dir = await mkdtemp(join(tmpdir(), "nine-wasmassets-"));
  } catch (err) {
    return ["", null, asError(err)];
  }
  // Go's os.RemoveAll ignores errors here; force:true swallows ENOENT and the
  // catch swallows the rest, matching that.
  const removeDir = (): Promise<void> => rm(dir, { recursive: true, force: true }).catch(() => {});
  try {
    await chmod(dir, 0o700); // private dir, owner-only (Go: gosec G302 suppressed)
    const path = join(dir, "nine-wasm-runner");
    // 0500: read+execute for the owner, no write — the daemon execs this
    // (Go: gosec G302 suppressed).
    await writeFile(path, embedded, { mode: 0o500 });
    // WriteFile honors umask; force the mode explicitly (Go: gosec G302
    // suppressed).
    await chmod(path, 0o500);
    return [path, removeDir, null];
  } catch (err) {
    await removeDir();
    return ["", null, asError(err)];
  }
}

// checkRunnerPerms warns when an on-disk runner (NINE_WASM_RUNNER_BIN or next
// to the nine binary) is writable by group/others: swapping it would hand the
// swapper the daemon's worker socket. Returns an error string for logging, or
// "" when the permissions look sane.
export async function checkRunnerPerms(path: string): Promise<string> {
  let mode: number;
  try {
    mode = (await stat(path)).mode;
  } catch {
    return "";
  }
  // Go's fi.Mode().Perm() is the low 9 permission bits; %o prints them octal
  // without padding, same as toString(8).
  const perm = mode & 0o777;
  if ((perm & 0o022) !== 0) {
    return `wasm-runner ${logsafe.value(path)} is group/world-writable (${perm.toString(8)}) — set it read-only (adr/wasm-agents.md §security)`;
  }
  return "";
}
