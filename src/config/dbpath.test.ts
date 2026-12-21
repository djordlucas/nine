import { describe, expect, it } from "vitest";
import { newConfig } from "./config.js";
import { databasePath } from "./factory.js";

describe("databasePath", () => {
  // Nine stored its state in PostgreSQL before the SQLite migration, so a
  // leftover DSN is a plausible leftover in both sources. SQLite would accept
  // one as a relative path and silently create an empty database under a
  // directory tree named after the URL — indistinguishable from data loss.
  it.each([
    "postgres://nine:nine@localhost:5432/nine",
    "postgresql://localhost/nine",
    "mysql://root@127.0.0.1:3306/nine",
    "sqlite://relative/nine.db",
  ])("rejects the DSN %s from the environment", async (dsn) => {
    const saved = process.env.NINE_DB_PATH;
    process.env.NINE_DB_PATH = dsn;
    try {
      const cfg = newConfig();
      await expect(databasePath(cfg)).rejects.toThrow(/NINE_DB_PATH/);
    } finally {
      if (saved === undefined) delete process.env.NINE_DB_PATH;
      else process.env.NINE_DB_PATH = saved;
    }
  });

  it("rejects a DSN from [memory].path", async () => {
    const saved = process.env.NINE_DB_PATH;
    process.env.NINE_DB_PATH = "";
    try {
      const cfg = newConfig();
      cfg.memory.path = "postgres://nine:nine@localhost:5432/nine";
      await expect(databasePath(cfg)).rejects.toThrow(/\[memory\]\.path/);
    } finally {
      if (saved === undefined) delete process.env.NINE_DB_PATH;
      else process.env.NINE_DB_PATH = saved;
    }
  });

  // A colon is legal in a filesystem path, so the check requires a scheme and
  // "://" — rejecting on a bare colon would break Windows drive paths.
  it.each(["/data/nine.db", "~/.nine/nine.db", "nine.db", "./weird:name/nine.db", "C:\\Users\\me\\nine.db", "/tmp/a:b/nine.db"])(
    "accepts the file path %s",
    async (p) => {
      const saved = process.env.NINE_DB_PATH;
      process.env.NINE_DB_PATH = p;
      try {
        const cfg = newConfig();
        expect(await databasePath(cfg)).toBe(p);
      } finally {
        if (saved === undefined) delete process.env.NINE_DB_PATH;
        else process.env.NINE_DB_PATH = saved;
      }
    },
  );

  it("env wins over [memory].path, which wins over the platform default", async () => {
    const cfg = newConfig();
    cfg.memory.path = "/from/toml.db";
    const saved = process.env.NINE_DB_PATH;

    process.env.NINE_DB_PATH = "/from/env.db";
    try {
      expect(await databasePath(cfg)).toBe("/from/env.db");
    } finally {
      if (saved === undefined) delete process.env.NINE_DB_PATH;
      else process.env.NINE_DB_PATH = saved;
    }

    delete process.env.NINE_DB_PATH;
    try {
      expect(await databasePath(cfg)).toBe("/from/toml.db");
    } finally {
      if (saved !== undefined) process.env.NINE_DB_PATH = saved;
    }
  });
});
