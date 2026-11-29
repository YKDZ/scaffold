import { createDatabase } from "#db/db";
import { assertDatabaseReady } from "#db/readiness";
import { seedExampleData } from "#db/seed/example";

using db = createDatabase();
assertDatabaseReady(db);
await seedExampleData(db);
