import { defineConfig } from "@boringparts/verule";
import { cliStdioPurity } from "@ykdz/reference-tooling-config/rules/cli-stdio-purity";
import { drizzleRowProjectionRule } from "@ykdz/reference-tooling-config/rules/drizzle-row-projection";
import { packageFsBoundary } from "@ykdz/reference-tooling-config/rules/package-fs-boundary";
import { telefuncValidateInputBeforeDbWrite } from "@ykdz/reference-tooling-config/rules/telefunc-validate-input-before-db-write";
import { vikeBeforeHonoRoutes } from "@ykdz/reference-tooling-config/rules/vike-before-hono-routes";
import { vikeDbConnectionCleanup } from "@ykdz/reference-tooling-config/rules/vike-db-connection-cleanup";

import { referenceIsolationAndPureTransforms } from "./rules/reference-isolation-and-pure-transforms.ts";

export default defineConfig({
  projects: [
    "tsconfig.json",
    "packages/presets/tsconfig.json",
    "packages/scaffold/tsconfig.json",
    "packages/tooling-config/tsconfig.json",
    "references/hono-api/tsconfig.json",
    "references/node-lib/tsconfig.json",
    "references/tooling-config/tsconfig.json",
    "references/ts-cli/tsconfig.json",
    "references/ts-lib/tsconfig.json",
    "references/vike-db/tsconfig.json",
    "references/vike-deployment/tsconfig.json",
    "references/vike-migrations/tsconfig.json",
    "references/vike-web/tsconfig.json",
    "references/vue-app/tsconfig.json",
    "references/vue-hono-e2e/tsconfig.json",
    "references/vue-hono-web/tsconfig.json",
    "references/workspace-root/tsconfig.json",
  ],
  rules: [
    referenceIsolationAndPureTransforms,
    cliStdioPurity,
    drizzleRowProjectionRule,
    packageFsBoundary,
    telefuncValidateInputBeforeDbWrite,
    vikeBeforeHonoRoutes,
    vikeDbConnectionCleanup,
  ],
});
