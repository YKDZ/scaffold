import { defineConfig } from "@boringparts/verule";

import { cliStdioPurity } from "./rules/cli-stdio-purity.ts";
import { drizzleRowProjectionRule } from "./rules/drizzle-row-projection.ts";
import { packageFsBoundary } from "./rules/package-fs-boundary.ts";
import { vikeServerInvariantsRule } from "./rules/vike-server-invariants.ts";

export default defineConfig({
  projects: ["tsconfig.json", "packages/tooling-config/tsconfig.json"],
  rules: [
    cliStdioPurity,
    drizzleRowProjectionRule,
    packageFsBoundary,
    vikeServerInvariantsRule,
  ],
});
