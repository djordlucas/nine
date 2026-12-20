// setProcGroup lives at the spawn call site in stdio.ts: `detached: true` puts
// the spawned MCP server in its own process group (setpgid) so the whole tree
// can be signalled as one.

// killGroup signals the server's whole process group. Negating the pid is what
// makes it a group signal; it is a no-op once everything has exited.
export function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL"); // best-effort; the group may already be gone
  } catch {
    // ignore
  }
}
