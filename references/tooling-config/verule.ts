import { defineConfig } from "@boringparts/verule";

import { cliNoGlobalOutput } from "./rules/cli-no-global-output.ts";
import { cliNoProcessExit } from "./rules/cli-no-process-exit.ts";
import { drizzleRowProjectionRule } from "./rules/drizzle-row-projection.ts";
import { packageFsBoundary } from "./rules/package-fs-boundary.ts";
import { vikeServerInvariantsRule } from "./rules/vike-server-invariants.ts";

export default defineConfig({
  projects: ["tsconfig.json", "packages/tooling-config/tsconfig.json"],
  rules: [
    cliNoGlobalOutput,
    cliNoProcessExit,
    drizzleRowProjectionRule,
    packageFsBoundary,
    vikeServerInvariantsRule,
  ],
});
