import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

export type DatabaseProfile = "dev";

function localProfile(): DatabaseProfile {
  const profile = process.env.DATABASE_PROFILE;
  if (process.env.DATABASE_FILE !== undefined) {
    throw new Error(
      "DATABASE_FILE cannot be set together with local DATABASE_PROFILE",
    );
  }
  if (profile === "dev") {
    return profile;
  }
  throw new Error("DATABASE_PROFILE must be dev");
}

function localDatabaseStorageTarget(): string {
  return fileURLToPath(new URL("../.local/dev.sqlite", import.meta.url));
}

/**
 * Resolves the active SQLite file path from either local `DATABASE_PROFILE=dev` or an explicit
 * absolute `DATABASE_FILE` path (used by deployments and isolated E2E runs).
 *
 * Throws when both variables are set, when `DATABASE_PROFILE` is invalid, or when
 * `DATABASE_FILE` is missing or relative.
 */
export function databaseStorageTarget(): string {
  if (process.env.DATABASE_PROFILE !== undefined) {
    localProfile();
    return localDatabaseStorageTarget();
  }
  const externalTarget = process.env.DATABASE_FILE;
  if (externalTarget !== undefined && isAbsolute(externalTarget)) {
    return externalTarget;
  }
  throw new Error("Deployment requires an absolute DATABASE_FILE path");
}
