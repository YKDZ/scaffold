import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  createWorkspaceSourceContext,
  writeTemplateSnapshot,
} from "@boringparts/template";
import { createScaffoldCatalog } from "@ykdz/presets";
import { build as esbuild } from "esbuild";

const packageRoot = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(packageRoot, "../..");

const publicDeclarationFiles = new Set([
  "main.d.ts",
  "cli-command-identity.d.ts",
]);
const allowedPublicDeclarationImports: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  "main.d.ts": new Set([
    "@boringparts/cli-contract",
    "./cli-command-identity.ts",
    "./cli-command-identity",
  ]),
  "cli-command-identity.d.ts": new Set(),
};
const declarationImportPattern =
  /(?:(?:from|import)\s+|import\s*\(\s*)["']([^"']+)["']/gu;

function resolveExecutable(name: string, searchRoot: string): string {
  const candidate = path.join(searchRoot, "node_modules", ".bin", name);
  return existsSync(candidate) ? candidate : name;
}

function pruneInternalDeclarations(dir: string, distRoot: string): boolean {
  let hasEntries = false;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (pruneInternalDeclarations(entryPath, distRoot)) {
        hasEntries = true;
      } else {
        rmSync(entryPath, { recursive: true, force: true });
      }
      continue;
    }
    const relPath = path.relative(distRoot, entryPath).replaceAll("\\", "/");
    if (entry.name.endsWith(".d.ts") && !publicDeclarationFiles.has(relPath)) {
      rmSync(entryPath, { force: true });
      continue;
    }
    hasEntries = true;
  }
  return hasEntries;
}

async function main(): Promise<void> {
  const distDir = path.join(packageRoot, "dist");
  const templatesDir = path.join(packageRoot, "templates");

  rmSync(distDir, { recursive: true, force: true });
  rmSync(templatesDir, { recursive: true, force: true });

  const manifest = JSON.parse(
    readFileSync(path.join(packageRoot, "package.json"), "utf8"),
  ) as {
    readonly dependencies?: Readonly<Record<string, string>>;
  };
  const externalDependencies = Object.keys(manifest.dependencies ?? {});
  const requireFromPackage = createRequire(import.meta.url);
  // `yaml`'s `node` export is CommonJS (`require("process")`), while its `default` browser entry is pure ESM.
  const yamlEsmEntry = path.join(
    path.dirname(requireFromPackage.resolve("yaml/package.json")),
    "browser/index.js",
  );

  // Bundle @ykdz/presets and @boringparts/template into dist/ while keeping published npm runtime deps external.
  await esbuild({
    entryPoints: [
      path.join(packageRoot, "src/main.ts"),
      path.join(packageRoot, "src/cli.ts"),
    ],
    outdir: distDir,
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "node",
    target: "node24",
    conditions: ["source", "node", "import", "default"],
    alias: { yaml: yamlEsmEntry },
    external: ["node:*", ...externalDependencies],
    logLevel: "warning",
  });

  const cliEntryPath = path.join(distDir, "cli.js");
  const cliSource = readFileSync(cliEntryPath, "utf8");
  if (!cliSource.startsWith("#!/usr/bin/env node")) {
    throw new Error(
      "Bundled dist/cli.js is missing the #!/usr/bin/env node shebang.",
    );
  }
  if (process.platform !== "win32") {
    chmodSync(cliEntryPath, 0o755);
  }

  // Emit public declaration files and prune internal declarations so dist/ exposes only public types.
  const tscBin = resolveExecutable("tsc", packageRoot);
  execFileSync(
    tscBin,
    ["-p", "tsconfig.build.json", "--emitDeclarationOnly", "--pretty", "false"],
    {
      cwd: packageRoot,
      stdio: "inherit",
    },
  );

  pruneInternalDeclarations(distDir, distDir);

  for (const publicDts of publicDeclarationFiles) {
    const content = readFileSync(path.join(distDir, publicDts), "utf8");
    const allowedImports = allowedPublicDeclarationImports[publicDts]!;
    for (const match of content.matchAll(declarationImportPattern)) {
      const specifier = match[1]!;
      if (!allowedImports.has(specifier)) {
        throw new Error(
          `Public declaration ${publicDts} leaks disallowed import "${specifier}".`,
        );
      }
    }
  }

  // Write static template snapshot using @boringparts/template's snapshot primitive.
  const source = createWorkspaceSourceContext(repoRoot);
  const catalog = createScaffoldCatalog({
    source,
    workspaceYamlPath: path.join(repoRoot, "pnpm-workspace.yaml"),
  });
  writeTemplateSnapshot(templatesDir, catalog);
}

const mainFile = process.argv[1];
if (
  mainFile !== undefined &&
  pathToFileURL(path.resolve(mainFile)).href === import.meta.url
) {
  await main();
}
