import { defineConfig } from "@boringparts/verule";

import { cliStdioPurity } from "./rules/cli-stdio-purity.ts";
import { drizzleRowProjectionRule } from "./rules/drizzle-row-projection.ts";
import { packageFsBoundary } from "./rules/package-fs-boundary.ts";
import { telefuncValidateInputBeforeDbWrite } from "./rules/telefunc-validate-input-before-db-write.ts";
import { vikeBeforeHonoRoutes } from "./rules/vike-before-hono-routes.ts";
import { vikeDbConnectionCleanup } from "./rules/vike-db-connection-cleanup.ts";

export default defineConfig({
  projects: ["tsconfig.json", "packages/tooling-config/tsconfig.json"],
  rules: [
    cliStdioPurity,
    drizzleRowProjectionRule,
    packageFsBoundary,
    telefuncValidateInputBeforeDbWrite,
    vikeBeforeHonoRoutes,
    vikeDbConnectionCleanup,
  ],
});
