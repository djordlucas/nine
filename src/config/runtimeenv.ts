/**
 * Port of internal/config/runtimeenv.go: where the daemon is running, as a
 * label that reaches the model in the self-model's Environment block.
 */
import { readFile, stat } from "node:fs/promises";

import type { Config } from "./config.js";

// Runtime labels describe where the daemon is executing. They reach the model in
// the self-model's Environment block, so they are written for a reader, not for
// a parser.
export const RuntimeHost = "host";
export const RuntimeContainer = "container";
export const RuntimeDocker = "Docker container";
export const RuntimePodman = "Podman container";
export const RuntimeKubernetes = "Kubernetes pod";

// containerProbes are filesystem markers that identify a container runtime,
// in the order they are checked.
const containerProbes: Array<{ path: string; label: string }> = [
  { path: "/.dockerenv", label: RuntimeDocker }, // Docker
  { path: "/run/.containerenv", label: RuntimePodman }, // Podman
];

// detectRuntime reports where this process is running.
//
// It is deliberately conservative about *naming* a runtime. The previous
// implementation probed only `/.dockerenv` and reported "Docker container" or
// "host", which is wrong twice over: Podman and several Kubernetes runtimes do
// not create that file, so a containerized daemon reported itself as running on
// the host. Telling the model it is on the host when it is confined is the
// failure that matters — it invites the model to reason about the operator's machine.
//
// So each specific marker is checked first, and a generic cgroup check catches
// the rest: an unrecognized container still reports as a container, just without
// a brand.
//
// Detection happens once, at boot, because the answer cannot change while the
// process runs; the result is carried in config rather than re-probed from
// inside prompt assembly. It is async because it stats/reads files.
export async function detectRuntime(): Promise<string> {
  // Kubernetes advertises itself in the environment and is more specific than
  // the container runtime underneath it, so it is checked first.
  if (process.env.KUBERNETES_SERVICE_HOST) {
    return RuntimeKubernetes;
  }
  for (const p of containerProbes) {
    try {
      await stat(p.path);
      return p.label;
    } catch {
      // not there — keep probing
    }
  }
  if (await inContainerCgroup()) {
    return RuntimeContainer;
  }
  return RuntimeHost;
}

// inContainerCgroup reports whether PID 1's cgroup names a container runtime.
//
// This is the catch-all for runtimes that leave no marker file. It reads only
// PID 1 because that is the process whose cgroup identifies the sandbox; a
// missing or unreadable file means "not detectable", never an error — on darwin
// and on a plain host the file simply is not there.
async function inContainerCgroup(): Promise<boolean> {
  let s: string;
  try {
    s = await readFile("/proc/1/cgroup", "utf8");
  } catch {
    return false;
  }
  for (const marker of ["docker", "containerd", "kubepods", "libpod", "lxc"]) {
    if (s.includes(marker)) {
      return true;
    }
  }
  return false;
}

// runtimeLabel returns the runtime description for this daemon: the operator's
// `[daemon].runtime` when set, otherwise the detected value.
//
// The override exists because detection is a heuristic and the operator always
// knows better. It is also the only way to describe a sandbox that leaves no
// trace at all.
export async function runtimeLabel(cfg: Config): Promise<string> {
  const r = cfg.daemon.runtime.trim();
  if (r !== "") {
    return r;
  }
  return detectRuntime();
}
