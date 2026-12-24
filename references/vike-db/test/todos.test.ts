import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { closeDatabase, createDatabase } from "@ykdz/reference-vike-db";

import { completeTodo, createTodo, listTodos } from "#db/queries/todos";
import { assertDatabaseReady } from "#db/readiness";
import { databaseStorageTarget, resetDatabaseStorageTarget } from "#db/storage";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const sqliteSidecarSuffixes = ["", "-journal", "-wal", "-shm"] as const;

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
  run: (databaseFile: string, directory: string) => void | Promise<void>,
  options?: { readonly wal?: boolean },
): Promise<void> {
  const directory = mkdtempSync(path.join(tmpdir(), "vike-db-test-"));
  const databaseFile = path.join(directory, "todos.sqlite");
  {
    using rawDb = new DatabaseSync(databaseFile);
    if (options?.wal) {
      rawDb.exec("PRAGMA journal_mode = WAL;");
    }
    rawDb.exec(`
      CREATE TABLE \`todos\` (
        \`id\` integer PRIMARY KEY AUTOINCREMENT,
        \`title\` text NOT NULL UNIQUE,
        \`completed\` integer DEFAULT false NOT NULL,
        \`created_at\` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL
      );
    `);
  }

  try {
    await run(databaseFile, directory);
  } finally {
    for (const suffix of sqliteSidecarSuffixes) {
      rmSync(`${databaseFile}${suffix}`, { force: true });
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

void describe("todo database", () => {
  void it("resolves dev, e2e, and absolute deployment targets while rejecting removed test profile", () => {
    for (const profile of ["dev", "e2e"] as const) {
      withEnv({ DATABASE_PROFILE: profile, DATABASE_FILE: undefined }, () => {
        assert.equal(
          databaseStorageTarget(),
          path.join(packageRoot, ".local", `${profile}.sqlite`),
        );
      });
    }

    const externalTarget = path.join(tmpdir(), "vike-external.sqlite");
    withEnv(
      { DATABASE_PROFILE: undefined, DATABASE_FILE: externalTarget },
      () => {
        assert.equal(databaseStorageTarget(), externalTarget);
      },
    );

    withEnv({ DATABASE_PROFILE: "test", DATABASE_FILE: undefined }, () => {
      assert.throws(() => databaseStorageTarget(), /dev or e2e/);
      assert.throws(() => resetDatabaseStorageTarget(), /dev or e2e/);
    });

    withEnv({ DATABASE_PROFILE: "dev", DATABASE_FILE: externalTarget }, () => {
      assert.throws(() => databaseStorageTarget(), /cannot be set together/);
      assert.throws(
        () => resetDatabaseStorageTarget(),
        /cannot be set together/,
      );
    });

    withEnv(
      { DATABASE_PROFILE: undefined, DATABASE_FILE: "relative.sqlite" },
      () => {
        assert.throws(() => databaseStorageTarget(), /absolute DATABASE_FILE/);
      },
    );
  });

  void it("releases SQLite connections explicitly and on scope exit", async () => {
    await withTempDatabase((databaseFile) => {
      const db = createDatabase(databaseFile);
      try {
        assertDatabaseReady(db);
      } finally {
        closeDatabase(db);
      }
      assert.throws(() => assertDatabaseReady(db), /DATABASE_NOT_READY/);

      const disposeDatabase = () => {
        using scopedDb = createDatabase(databaseFile);
        assertDatabaseReady(scopedDb);
        return scopedDb;
      };
      const disposedDb = disposeDatabase();
      assert.throws(
        () => assertDatabaseReady(disposedDb),
        /DATABASE_NOT_READY/,
      );
    });
  });

  void it("creates, lists, and completes todos in an isolated WAL SQLite database and removes sidecars", async () => {
    let createdDirectory = "";
    let createdDatabaseFile = "";
    await withTempDatabase(
      async (databaseFile, directory) => {
        createdDirectory = directory;
        createdDatabaseFile = databaseFile;
        using db = createDatabase(databaseFile);
        assertDatabaseReady(db);
        const title = "Publish template";

        const created = await createTodo(db, { title });
        assert.equal(created.title, title);
        assert.equal(created.completed, false);
        assert.ok(created.createdAt.length > 0);
        assert.ok((await listTodos(db)).some((todo) => todo.title === title));
        assert.ok(
          (await db.query.todos.findMany()).some(
            (todo) => todo.title === title,
          ),
        );

        const completed = await completeTodo(db, created.id);
        assert.equal(completed.completed, true);
        assert.equal(
          (await listTodos(db)).find((todo) => todo.id === created.id)
            ?.completed,
          true,
        );
      },
      { wal: true },
    );

    assert.equal(existsSync(createdDirectory), false);
    for (const suffix of sqliteSidecarSuffixes) {
      assert.equal(existsSync(`${createdDatabaseFile}${suffix}`), false);
    }
  });
});
