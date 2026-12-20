// Port of internal/builtins/shell_security.go.

// rule is a single security check: if re matches the command, it is blocked.
interface Rule {
  re: RegExp;
  reason: string;
}

// re compiles a Go regexp pattern (Go: regexp.MustCompile). A leading (?i)
// becomes the JS "i" flag — every pattern here puts it at the front, and JS has
// no inline global modifier; a bad pattern throws, like MustCompile panics.
function re(pattern: string): RegExp {
  if (pattern.startsWith("(?i)")) {
    return new RegExp(pattern.slice("(?i)".length), "i");
  }
  return new RegExp(pattern);
}

// blocked is the list of command patterns Nine refuses to run by default.
// Set NINE_SHELL_UNSAFE=1 to bypass all checks.
const blocked: Rule[] = [
  // ── deletion ─────────────────────────────────────────────────────────────
  { re: re(String.raw`(?i)\brm\b[^;|&\n]*-[a-zA-Z]*[rR]`), reason: "recursive deletion (rm -r / rm -rf)" },
  { re: re(String.raw`(?i)\brm\b[^;|&\n]*--recursive`), reason: "recursive deletion (rm --recursive)" },
  { re: re(String.raw`(?i)\bshred\b`), reason: "secure file deletion (shred)" },

  // ── raw disk / filesystem ────────────────────────────────────────────────
  { re: re(String.raw`(?i)\bdd\b[^;|&\n]*\bof=/dev/`), reason: "raw device write (dd of=/dev/)" },
  { re: re(String.raw`(?i)\bmkfs\b`), reason: "filesystem formatting (mkfs)" },
  { re: re(String.raw`(?i)\bfdisk\b`), reason: "disk partitioning (fdisk)" },
  { re: re(String.raw`(?i)\bparted\b`), reason: "disk partitioning (parted)" },
  { re: re(String.raw`(?i)\bdiskutil\s+(erase|partition|applymap)`), reason: "destructive disk operation (diskutil)" },

  // ── system control ───────────────────────────────────────────────────────
  { re: re(String.raw`(?i)\b(shutdown|reboot|halt|poweroff)\b`), reason: "system shutdown/reboot" },
  { re: re(String.raw`(?i)\binit\s+[06]\b`), reason: "system runlevel change (init 0/6)" },
  { re: re(String.raw`(?i)\bsystemctl\s+(stop|disable|mask)\b`), reason: "service stop/disable (systemctl)" },

  // ── privilege escalation ─────────────────────────────────────────────────
  { re: re(String.raw`(?i)\bsudo\b`), reason: "privilege escalation (sudo)" },
  { re: re(String.raw`(?i)\bsu\s`), reason: "privilege escalation (su)" },

  // ── arbitrary code execution via pipe ────────────────────────────────────
  { re: re(String.raw`\|\s*(bash|sh|zsh|fish|ksh|csh|tcsh)\b`), reason: "piping into a shell interpreter" },
  { re: re(String.raw`(?i)\bbash\s*<\s*\(`), reason: "process substitution into bash" },

  // ── destructive git operations ───────────────────────────────────────────
  {
    re: re(String.raw`(?i)\bgit\b[^;|&\n]*(push\b[^;|&\n]*(--force|-f\b)|--force[^;|&\n]*push)`),
    reason: "force git push",
  },
  { re: re(String.raw`(?i)\bgit\s+reset\b[^;|&\n]*--hard`), reason: "hard git reset (destructive)" },
  { re: re(String.raw`(?i)\bgit\s+clean\b[^;|&\n]*-[a-zA-Z]*f`), reason: "git clean -f (removes untracked files)" },

  // ── writing to critical system paths ─────────────────────────────────────
  { re: re(String.raw`>\s*/etc/(passwd|shadow|sudoers|crontab|hosts|fstab)`), reason: "overwriting a critical system file" },
  // Writes to real device nodes are handled by checkDevRedirect below, which
  // allows the benign pseudo-devices (/dev/null, /dev/stderr, …) that ordinary
  // redirects target.
];

// devRedirect finds an output redirect whose target is under /dev/, e.g.
// "2>/dev/null", "cat x > /dev/sda", ">>/dev/tty". It captures the first path
// segment after /dev/ (so "/dev/fd/2" yields "fd"). The "g" flag stands in for
// Go's FindAllStringSubmatch(cmd, -1): matchAll needs it and clones the regex,
// so no lastIndex state leaks between calls.
const devRedirect = new RegExp(String.raw`(?:\d*|&)>>?\s*\|?\s*/dev/([a-zA-Z0-9_-]+)`, "g");

// benignDevices are pseudo-devices that are safe, everyday redirect targets:
// writing to them cannot damage hardware or data. Any other /dev/ target is a
// real device node (a disk, memory, …) and is blocked by default.
const benignDevices = new Set([
  "null",
  "zero",
  "full",
  "stdin",
  "stdout",
  "stderr",
  "tty",
  "fd",
  "random",
  "urandom",
]);

// checkDevRedirect blocks redirecting output into a real device node while
// permitting the benign pseudo-devices in benignDevices.
export function checkDevRedirect(cmd: string): Error | null {
  for (const m of cmd.matchAll(devRedirect)) {
    if (!benignDevices.has(m[1]!.toLowerCase())) {
      return new Error(
        `blocked: writing directly to a device node\ncommand: ${cmd}\nset NINE_SHELL_UNSAFE=1 to override`,
      );
    }
  }
  return null;
}

// checkCommand returns an error if cmd matches any blocked pattern and the
// NINE_SHELL_UNSAFE environment variable is not set to "1".
export function checkCommand(cmd: string): Error | null {
  if (process.env.NINE_SHELL_UNSAFE === "1") {
    return null;
  }
  // Normalise whitespace so patterns don't need to handle tabs etc.
  // (Go: strings.Join(strings.Fields(cmd), " ").)
  cmd = cmd
    .split(/\s+/)
    .filter((f) => f.length > 0)
    .join(" ");
  for (const r of blocked) {
    if (r.re.test(cmd)) {
      return new Error(`blocked: ${r.reason}\ncommand: ${cmd}\nset NINE_SHELL_UNSAFE=1 to override`);
    }
  }
  return checkDevRedirect(cmd);
}
