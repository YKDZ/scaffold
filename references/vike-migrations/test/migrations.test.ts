import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { closeDatabase, createDatabase } from "@ykdz/reference-vike-db";
import * as todos from "@ykdz/reference-vike-db/queries/todos";
import { assertDatabaseReady } from "@ykdz/reference-vike-db/readiness";

const migrationsDir = fileURLToPath(
  new URL("../drizzle/migrations", import.meta.url),
);
const sqliteSidecarSuffixes = ["", "-journal", "-wal", "-shm"] as const;

function migrationSqlFiles(): readonly string[] {
  return readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted()
    .map((dir) => path.join(migrationsDir, dir, "migration.sql"));
}

function tableColumns(databaseFile: string, tableName: string): string[] {
  using rawDb = new DatabaseSync(databaseFile, { readOnly: true });
  return rawDb
    .prepare(`PRAGMA table_info(${tableName})`)
    .all()
    .map((row) => String(row.name));
}

function tableNames(databaseFile: string): string[] {
  using rawDb = new DatabaseSync(databaseFile, { readOnly: true });
  return rawDb
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map((row) => String(row.name));
}

function withEnv(
  updates: Readonly<Record<string, string | undefined>>,
  run: () => void,
): void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(updates)) {
    previous.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

async function withTempDatabase(
  run: (databaseFile: string) => void | Promise<void>,
): Promise<void> {
  const directory = mkdtempSync(path.join(tmpdir(), "vike-migrations-test-"));
  const databaseFile = path.join(directory, "app.sqlite");
  try {
    await run(databaseFile);
  } finally {
    for (const suffix of sqliteSidecarSuffixes) {
      rmSync(`${databaseFile}${suffix}`, { force: true });
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

function assertReadinessFailure(
  databaseFile: string,
  expectedMessage: RegExp,
  expectedCause?: RegExp,
): void {
  const db = createDatabase(databaseFile);
  let captured: unknown;
  try {
    assert.throws(
      () => assertDatabaseReady(db),
      (error: unknown) => {
        captured = error;
        return error instanceof Error && expectedMessage.test(error.message);
      },
    );
  } finally {
    closeDatabase(db);
  }
  if (expectedCause !== undefined) {
    assert.ok(captured instanceof Error);
    const rootCause =
      captured.cause instanceof Error && captured.cause.cause !== undefined
        ? captured.cause.cause
        : captured.cause;
    assert.match(String(rootCause), expectedCause);
  }
}

void describe("vike SQL migrations and database readiness", () => {
  void it("applies delivered migration SQL to an empty SQLite database and supports CRUD", async () => {
    const sqlFiles = migrationSqlFiles();
    assert.ok(sqlFiles.length > 0, "Expected at least one migration.sql file");

    await withTempDatabase(async (databaseFile) => {
      {
        using rawDb = new DatabaseSync(databaseFile);
        for (const sqlFile of sqlFiles) {
          rawDb.exec(readFileSync(sqlFile, "utf8"));
        }
      }

      assert.deepEqual(tableColumns(databaseFile, "todos"), [
        "id",
        "title",
        "completed",
        "created_at",
      ]);

      using db = createDatabase(databaseFile);
      assertDatabaseReady(db);

      const created = await todos.createTodo(db, {
        title: "Verify migration SQL",
      });
      assert.equal(created.title, "Verify migration SQL");
      assert.equal(created.completed, false);
      assert.ok(created.createdAt.length > 0);

      const listed = await todos.listTodos(db);
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.id, created.id);

      const completed = await todos.completeTodo(db, created.id);
      assert.equal(completed.completed, true);
      assert.equal((await todos.listTodos(db))[0]?.completed, true);
    });
  });

  void it("rejects an empty database without creating tables and reports profile-appropriate guidance", async () => {
    await withTempDatabase((databaseFile) => {
      withEnv({ DATABASE_PROFILE: undefined }, () => {
        assertReadinessFailure(
          databaseFile,
          /DATABASE_NOT_READY:.*Apply the accompanying migration artifact/,
        );
      });
      withEnv({ DATABASE_PROFILE: "dev" }, () => {
        assertReadinessFailure(
          databaseFile,
          /DATABASE_NOT_READY:.*database:prepare:dev/,
        );
      });
      withEnv({ DATABASE_PROFILE: "e2e" }, () => {
        assertReadinessFailure(
          databaseFile,
          /DATABASE_NOT_READY:.*Apply the accompanying migration artifact/,
        );
      });
      withEnv({ DATABASE_PROFILE: "test" }, () => {
        assertReadinessFailure(
          databaseFile,
          /DATABASE_NOT_READY:.*Apply the accompanying migration artifact/,
        );
      });

      assert.deepEqual(tableNames(databaseFile), []);
    });
  });

  void it("rejects a legacy todos table missing only completed without altering it", async () => {
    await withTempDatabase((databaseFile) => {
      {
        using rawDb = new DatabaseSync(databaseFile);
        rawDb.exec(`
          CREATE TABLE \`todos\` (
            \`id\` integer PRIMARY KEY AUTOINCREMENT,
            \`title\` text NOT NULL UNIQUE,
            \`created_at\` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL
          );
          INSERT INTO \`todos\` (\`title\`) VALUES ('Legacy row');
        `);
      }

      withEnv({ DATABASE_PROFILE: undefined }, () => {
        assertReadinessFailure(
          databaseFile,
          /DATABASE_NOT_READY:.*Apply the accompanying migration artifact/,
          /no such column:.*completed/,
        );
      });

      assert.deepEqual(tableColumns(databaseFile, "todos"), [
        "id",
        "title",
        "created_at",
      ]);
      using rawDb = new DatabaseSync(databaseFile, { readOnly: true });
      const rows = rawDb.prepare("SELECT title FROM todos").all();
      assert.deepEqual(
        rows.map((row) => String(row.title)),
        ["Legacy row"],
      );
    });
  });

  void it("rejects a legacy todos table missing only created_at without altering it", async () => {
    await withTempDatabase((databaseFile) => {
      {
        using rawDb = new DatabaseSync(databaseFile);
        rawDb.exec(`
          CREATE TABLE \`todos\` (
            \`id\` integer PRIMARY KEY AUTOINCREMENT,
            \`title\` text NOT NULL UNIQUE,
            \`completed\` integer DEFAULT false NOT NULL
          );
          INSERT INTO \`todos\` (\`title\`) VALUES ('Legacy row');
        `);
      }

      withEnv({ DATABASE_PROFILE: undefined }, () => {
        assertReadinessFailure(
          databaseFile,
          /DATABASE_NOT_READY:.*Apply the accompanying migration artifact/,
          /no such column:.*created_at/,
        );
      });

      assert.deepEqual(tableColumns(databaseFile, "todos"), [
        "id",
        "title",
        "completed",
      ]);
      using rawDb = new DatabaseSync(databaseFile, { readOnly: true });
      const rows = rawDb.prepare("SELECT title FROM todos").all();
      assert.deepEqual(
        rows.map((row) => String(row.title)),
        ["Legacy row"],
      );
    });
  });
});
