import { defineConfig } from "@boringparts/verule";

import { cliStdioPurity } from "./rules/cli-stdio-purity.ts";
import { packageFsBoundary } from "./rules/package-fs-boundary.ts";

export default defineConfig({
  projects: ["tsconfig.json", "packages/tooling-config/tsconfig.json"],
  rules: [cliStdioPurity, packageFsBoundary],
});
