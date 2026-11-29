import { mkdirSync } from "node:fs";
import path from "node:path";

import { drizzle } from "drizzle-orm/node-sqlite";
import { defineRelations } from "drizzle-orm/relations";

import * as schema from "#db/schema";
import { databaseStorageTarget } from "#db/storage";

const relations = defineRelations(schema);
export type Database = ReturnType<typeof createDatabase>;

/**
 * Opens a Drizzle SQLite connection, creating the parent directory for `databaseFile` if needed.
 * Use `using` or call `closeDatabase` when a short-lived caller finishes with the connection.
 */
export function createDatabase(databaseFile = databaseStorageTarget()) {
  mkdirSync(path.dirname(databaseFile), { recursive: true });
  const db = drizzle(databaseFile, { relations });
  return Object.assign(db, {
    [Symbol.dispose]() {
      closeDatabase(db);
    },
  });
}

/** Closes the underlying SQLite connection. Repeated calls are safe. */
export function closeDatabase(db: {
  $client: import("node:sqlite").DatabaseSync;
}): void {
  db.$client[Symbol.dispose]();
}
