import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import "../memory/index.js";
import { openTestStore } from "../memory/helpers.test.js";
import type { Store } from "../memory/db.js";
import { bootstrapSelfModel } from "./selfmodel_bootstrap.js";
import { bootstrapSelfKV } from "./bootstrap.js";

// Port of internal/runtime/selfmodel_bootstrap_test.go.

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const d = mkdtempSync(path.join(tmpdir(), "nine-bootstrap-"));
  tmpDirs.push(d);
  return d;
}

// bootstrapSentinel is the private constant in selfmodel_bootstrap.ts, read
// the way the in-package Go test reads the unexported symbol.
const bootstrapSentinel = "self/_bootstrapped";

async function bootstrapStore(): Promise<Store> {
  return openTestStore();
}

// writeBootstrap drops a self-model file in a temp dir and returns its path.
function writeBootstrap(body: string): string {
  const p = path.join(tempDir(), "self-model.toml");
  writeFileSync(p, body, "utf8");
  return p;
}

describe("BootstrapSelfModel", () => {
  // A section becomes one key holding its fields, because that is the shape
  // the self-model assembler reads. Per-field keys would store an identity no
  // turn ever sees.
  it("writes section keys", async () => {
    const store = await bootstrapStore();
    const p = writeBootstrap(`
[identity]
name = "Alice"
purpose = "Code review"

[persona]
description = "A senior Go engineer."
`);

    const wrote = await bootstrapSelfModel(store, p);
    expect(wrote).toBe(true);

    const got = store.kvGetString("self/identity");
    expect(got).toContain("name: Alice");
    expect(got).toContain("purpose: Code review");
    expect(store.kvGetString("self/persona")).toContain("senior Go engineer");
    expect(store.kvGetString(bootstrapSentinel)).not.toBe("");
  });

  // Fields render in a fixed order, so the same file always produces the same
  // text and a diff of the store is not noise.
  it("is deterministic", async () => {
    const body = `
[identity]
zulu = "z"
alpha = "a"
mike = "m"
`;
    const first = await bootstrapStore();
    await bootstrapSelfModel(first, writeBootstrap(body));
    const second = await bootstrapStore();
    await bootstrapSelfModel(second, writeBootstrap(body));

    const got = first.kvGetString("self/identity");
    expect(got).toBe(second.kvGetString("self/identity"));
    expect(got).toBe("alpha: a\nmike: m\nzulu: z");
  });

  // The file runs once per database. An instance that has revised its own
  // self-model is not reset to the packaged text on the next restart.
  it("runs once", async () => {
    const store = await bootstrapStore();
    const p = writeBootstrap('[identity]\nname = "Alice"\n');

    await bootstrapSelfModel(store, p);
    store.set("self/identity", "name: Alice, revised by reflection");

    const wrote = await bootstrapSelfModel(store, p);
    expect(wrote).toBe(false);
    expect(store.kvGetString("self/identity")).toContain("revised by reflection");
  });

  // The packaged identity has to win over the generic default, which is the
  // whole point of running first. BootstrapSelfKV skips a database that
  // already has self/identity.
  it("beats the generic default", async () => {
    const store = await bootstrapStore();
    const p = writeBootstrap('[identity]\nname = "Alice"\n');

    await bootstrapSelfModel(store, p);
    bootstrapSelfKV(store, ["shell"]);

    expect(store.kvGetString("self/identity")).toContain("Alice");
  });

  // No configured path is the shipped posture and must not be an error.
  it("unconfigured", async () => {
    const store = await bootstrapStore();
    for (const p of ["", "   "]) {
      const wrote = await bootstrapSelfModel(store, p);
      expect(wrote).toBe(false);
    }
    expect(store.kvGetString(bootstrapSentinel)).toBe("");
  });

  // A configured path that is absent is a deployment mistake, not a reason to
  // refuse to boot: the instance runs with defaults and the log says why.
  it("missing file", async () => {
    const store = await bootstrapStore();
    const wrote = await bootstrapSelfModel(store, path.join(tempDir(), "absent.toml"));
    expect(wrote).toBe(false);
  });

  // A malformed file stops the boot. Booting generic Nine under a
  // personality's name is the failure this prevents.
  it("malformed", async () => {
    const store = await bootstrapStore();
    let threw = false;
    try {
      await bootstrapSelfModel(store, writeBootstrap("[identity\nname = "));
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(store.kvGetString(bootstrapSentinel)).toBe("");
  });

  // A nested table has no sensible rendering into prose, so it is refused by
  // name rather than flattened into something nobody wrote.
  it("nested table refused", async () => {
    const store = await bootstrapStore();
    let err: Error | null = null;
    try {
      await bootstrapSelfModel(store, writeBootstrap('[identity.nested]\nname = "x"\n'));
    } catch (e) {
      err = e as Error;
    }
    expect(err).not.toBeNull();
    expect(err!.message).toContain("nested");
  });

  // Scalars other than strings reach the model as text, since that is all a
  // self-model is.
  it("renders scalars", async () => {
    const store = await bootstrapStore();
    const p = writeBootstrap(`
[state]
prs_analyzed = 12
ratio = 0.5
active = true
focus = ["go", "review"]
`);
    await bootstrapSelfModel(store, p);
    const got = store.kvGetString("self/state");
    for (const want of ["prs_analyzed: 12", "ratio: 0.5", "active: true", "focus: go, review"]) {
      expect(got).toContain(want);
    }
  });

  // A top-level scalar sets its key directly, so a file can write
  // self/identity without inventing a section for it.
  it("top-level scalar", async () => {
    const store = await bootstrapStore();
    const p = writeBootstrap('identity = "Alice, a code review assistant."\n');
    await bootstrapSelfModel(store, p);
    expect(store.kvGetString("self/identity")).toBe("Alice, a code review assistant.");
  });

  // An empty file leaves the defaults in place rather than marking the
  // database bootstrapped with nothing in it.
  it("empty file", async () => {
    const store = await bootstrapStore();
    const wrote = await bootstrapSelfModel(store, writeBootstrap("\n# nothing here\n"));
    expect(wrote).toBe(false);
    expect(store.kvGetString(bootstrapSentinel)).toBe("");
  });

  // A nil store is the no-store deployment, not a crash.
  it("nil store", async () => {
    await bootstrapSelfModel(null, "/some/path.toml");
  });
});
