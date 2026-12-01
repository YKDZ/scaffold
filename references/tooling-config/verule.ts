import { defineConfig } from "@boringparts/verule";

import { cliNoGlobalOutput } from "./rules/cli-no-global-output.ts";
import { cliNoProcessExit } from "./rules/cli-no-process-exit.ts";
import { drizzleRowProjectionRule } from "./rules/drizzle-row-projection.ts";
import { packageFsBoundary } from "./rules/package-fs-boundary.ts";
import { telefuncValidateInputBeforeDbWrite } from "./rules/telefunc-validate-input-before-db-write.ts";
import { vikeBeforeHonoRoutes } from "./rules/vike-before-hono-routes.ts";
import { vikeDbConnectionCleanup } from "./rules/vike-db-connection-cleanup.ts";

export default defineConfig({
  projects: ["tsconfig.json", "packages/tooling-config/tsconfig.json"],
  rules: [
    cliNoGlobalOutput,
    cliNoProcessExit,
    drizzleRowProjectionRule,
    packageFsBoundary,
    telefuncValidateInputBeforeDbWrite,
    vikeBeforeHonoRoutes,
    vikeDbConnectionCleanup,
  ],
});
