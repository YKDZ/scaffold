import type { Database } from "#db/db";
import { todos } from "#db/schema";

/**
 * Verifies in read-only mode that the todos table and every column required by the application
 * are queryable before serving or seeding data.
 *
 * Throws a `DATABASE_NOT_READY` error with profile-specific preparation instructions when the
 * database has not been initialized or is missing required columns.
 */
export function assertDatabaseReady(db: Database) {
  try {
    db.select({
      id: todos.id,
      title: todos.title,
      completed: todos.completed,
      createdAt: todos.createdAt,
    })
      .from(todos)
      .limit(1)
      .all();
  } catch (cause) {
    const profile = process.env.DATABASE_PROFILE;
    const preparation =
      profile === "dev" || profile === "e2e"
        ? `Run \`pnpm --filter @ykdz/reference-vike-deployment run database:prepare:${profile}\``
        : "Apply the accompanying migration artifact to the deployment database";
    throw new Error(
      `DATABASE_NOT_READY: Database is not ready. ${preparation}, then retry.`,
      { cause },
    );
  }
}
