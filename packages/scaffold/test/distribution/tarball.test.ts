import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  builtInPresets,
  singletonPackages,
  workspaceRoot,
} from "@ykdz/presets";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const repoRoot = path.resolve(packageRoot, "../..");

const allowedPublicDeclarations = new Set([
  "main.d.ts",
  "cli-command-identity.d.ts",
]);
const allowedDeclarationImports: Readonly<Record<string, ReadonlySet<string>>> =
  {
    "main.d.ts": new Set([
      "@boringparts/cli-contract",
      "./cli-command-identity.ts",
      "./cli-command-identity",
    ]),
    "cli-command-identity.d.ts": new Set(),
  };
const declarationImportPattern =
  /(?:(?:from|import)\s+|import\s*\(\s*)["']([^"']+)["']/gu;

function cleanSubprocessEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      key.startsWith("npm_config_") ||
      key.startsWith("npm_package_") ||
      key === "npm_execpath" ||
      key === "npm_lifecycle_event" ||
      key === "npm_lifecycle_script" ||
      key === "npm_node_execpath" ||
      key === "INIT_CWD" ||
      key === "PNPM_PACKAGE_NAME" ||
      key === "PNPM_SCRIPT_SRC_DIR"
    ) {
      continue;
    }
    env[key] = value;
  }
  return env;
}

function runExec(
  command: string,
  args: readonly string[],
  cwd: string,
): string {
  return execFileSync(command, [...args], {
    cwd,
    env: cleanSubprocessEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function runExecBuffer(
  command: string,
  args: readonly string[],
  cwd: string,
): Buffer {
  return execFileSync(command, [...args], {
    cwd,
    env: cleanSubprocessEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function collectReferencedSourceDirs(
  rootSourceDir: string,
  singletons: readonly {
    readonly referencePackage: { readonly sourceDir: string };
  }[],
  presets: readonly {
    readonly nodes: readonly {
      readonly referencePackage: { readonly sourceDir: string };
    }[];
  }[],
): string[] {
  const dirs = new Set<string>([rootSourceDir]);
  for (const singleton of singletons) {
    dirs.add(singleton.referencePackage.sourceDir);
  }
  for (const preset of presets) {
    for (const node of preset.nodes) {
      dirs.add(node.referencePackage.sourceDir);
    }
  }
  return [...dirs].toSorted();
}

function collectTarballTemplateDirs(entries: readonly string[]): string[] {
  const manifestSuffix = "/package.json";
  const prefix = "package/templates/";
  const dirs = new Set<string>();

  for (const entry of entries) {
    if (
      entry.startsWith(prefix) &&
      entry.endsWith(manifestSuffix) &&
      entry !== `${prefix}workspace-policy.json`
    ) {
      dirs.add(entry.slice(prefix.length, -manifestSuffix.length));
    }
  }

  for (const entry of entries) {
    if (
      !entry.startsWith(prefix) ||
      entry === prefix ||
      entry === `${prefix}workspace-policy.json` ||
      entry.endsWith("/")
    ) {
      continue;
    }
    const rel = entry.slice(prefix.length);
    const matchingDir = [...dirs].find(
      (dir) => rel === dir || rel.startsWith(`${dir}/`),
    );
    assert.ok(
      matchingDir !== undefined,
      `Unexpected template entry outside referenced sourceDirs: ${entry}`,
    );
  }

  return [...dirs].toSorted();
}

function collectFilesRecursively(dir: string, baseDir = dir): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursively(absPath, baseDir));
    } else {
      results.push(path.relative(baseDir, absPath).replaceAll("\\", "/"));
    }
  }
  return results.toSorted();
}

function collectExecutableSourceFiles(absSourceDir: string): string[] {
  const files = runExecBuffer(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "."],
    absSourceDir,
  )
    .toString("utf8")
    .split("\0")
    .filter(Boolean);

  const results: string[] = [];
  for (const relPath of files) {
    const absPath = path.join(absSourceDir, relPath);
    if (existsSync(absPath)) {
      const stat = statSync(absPath);
      if (stat.isFile() && (stat.mode & 0o111) !== 0) {
        results.push(relPath);
      }
    }
  }
  return results.toSorted();
}

function assertCleanTarballEntries(entries: readonly string[]): void {
  for (const entry of entries) {
    assert.equal(
      entry.startsWith("package/src/"),
      false,
      `Unexpected src entry in tarball: ${entry}`,
    );
    assert.equal(
      entry.endsWith(".tgz"),
      false,
      `Unexpected nested tarball in tarball: ${entry}`,
    );
    assert.equal(
      entry.includes("node_modules/"),
      false,
      `Unexpected node_modules entry in tarball: ${entry}`,
    );
    assert.equal(
      entry === "package/.local" ||
        entry.startsWith("package/.local/") ||
        entry.includes("/.local/"),
      false,
      `Unexpected .local entry in tarball: ${entry}`,
    );
    assert.equal(
      entry === "package/target" ||
        entry.startsWith("package/target/") ||
        entry.includes("/target/"),
      false,
      `Unexpected target entry in tarball: ${entry}`,
    );
    assert.equal(
      entry.endsWith(".tsbuildinfo"),
      false,
      `Unexpected tsbuildinfo entry in tarball: ${entry}`,
    );
  }
}

function assertWorkspacePolicyClean(policyJsonText: string): void {
  const policy = JSON.parse(policyJsonText) as {
    readonly catalog: Readonly<Record<string, string>>;
    readonly catalogs: Readonly<
      Record<string, Readonly<Record<string, string>>>
    >;
    readonly overrides: Readonly<Record<string, string>>;
  };

  assert.equal(
    Object.hasOwn(policy.catalogs, "default"),
    false,
    "workspace-policy.json must not contain a default mirror catalog",
  );

  for (const [dep, spec] of Object.entries(policy.catalog)) {
    assert.equal(
      spec.startsWith("file:"),
      false,
      `workspace-policy.json catalog "${dep}" leaked local file: path "${spec}"`,
    );
  }
  for (const [catalogName, entries] of Object.entries(policy.catalogs)) {
    for (const [dep, spec] of Object.entries(entries)) {
      assert.equal(
        spec.startsWith("file:"),
        false,
        `workspace-policy.json catalogs.${catalogName} "${dep}" leaked local file: path "${spec}"`,
      );
    }
  }
  for (const [dep, spec] of Object.entries(policy.overrides)) {
    assert.equal(
      spec.startsWith("file:"),
      false,
      `workspace-policy.json overrides "${dep}" leaked local file: path "${spec}"`,
    );
  }
}

function rewriteWorkspaceLocalTarballs(
  workspaceYamlText: string,
  sourceRepoRoot: string,
): string {
  const parsed = parseYaml(workspaceYamlText) as {
    catalog?: Record<string, string>;
    catalogs?: Record<string, Record<string, string>>;
    overrides?: Record<string, string>;
    [key: string]: unknown;
  };

  const rewriteMap = (
    entries: Record<string, string> | undefined,
  ): Record<string, string> | undefined => {
    if (entries === undefined) return undefined;
    const next: Record<string, string> = {};
    for (const [key, value] of Object.entries(entries)) {
      if (value.startsWith("file:")) {
        const absTarget = path.resolve(
          sourceRepoRoot,
          value.slice("file:".length),
        );
        next[key] = `file:${absTarget}`;
      } else {
        next[key] = value;
      }
    }
    return next;
  };

  const rewrittenCatalog = rewriteMap(parsed.catalog);
  if (rewrittenCatalog !== undefined) {
    parsed.catalog = rewrittenCatalog;
  }
  const rewrittenOverrides = rewriteMap(parsed.overrides);
  if (rewrittenOverrides !== undefined) {
    parsed.overrides = rewrittenOverrides;
  }
  if (parsed.catalogs !== undefined) {
    const nextCatalogs: Record<string, Record<string, string>> = {};
    for (const [name, entries] of Object.entries(parsed.catalogs)) {
      nextCatalogs[name] = rewriteMap(entries) ?? {};
    }
    parsed.catalogs = nextCatalogs;
  }

  return stringifyYaml(parsed);
}

function removePresetDefinitionFromSource(
  sourceText: string,
  targetAlias: string,
): string {
  const marker = "definePreset(";
  let searchFrom = 0;

  while (searchFrom < sourceText.length) {
    const start = sourceText.indexOf(marker, searchFrom);
    if (start === -1) {
      break;
    }

    let index = start + marker.length;
    let depth = 1;
    let quote: '"' | "'" | "`" | undefined;
    let inLineComment = false;
    let inBlockComment = false;

    while (index < sourceText.length && depth > 0) {
      const ch = sourceText[index]!;
      const next = sourceText[index + 1];

      if (inLineComment) {
        if (ch === "\n") inLineComment = false;
        index++;
        continue;
      }
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          index += 2;
          continue;
        }
        index++;
        continue;
      }
      if (quote !== undefined) {
        if (ch === "\\") {
          index += 2;
          continue;
        }
        if (ch === quote) quote = undefined;
        index++;
        continue;
      }
      if (ch === "/" && next === "/") {
        inLineComment = true;
        index += 2;
        continue;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        index += 2;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        index++;
        continue;
      }
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      index++;
    }

    const callText = sourceText.slice(start, index);
    if (
      callText.includes(`alias: "${targetAlias}"`) ||
      callText.includes(`alias: '${targetAlias}'`)
    ) {
      let removeStart = start;
      while (
        removeStart > 0 &&
        (sourceText[removeStart - 1] === " " ||
          sourceText[removeStart - 1] === "\t")
      ) {
        removeStart--;
      }
      let removeEnd = index;
      while (
        removeEnd < sourceText.length &&
        (sourceText[removeEnd] === " " ||
          sourceText[removeEnd] === "\t" ||
          sourceText[removeEnd] === ",")
      ) {
        const ch = sourceText[removeEnd]!;
        removeEnd++;
        if (ch === ",") break;
      }
      if (sourceText[removeEnd] === "\r") removeEnd++;
      if (sourceText[removeEnd] === "\n") removeEnd++;

      return sourceText.slice(0, removeStart) + sourceText.slice(removeEnd);
    }

    searchFrom = index;
  }

  throw new Error(
    `Could not locate definePreset(...) call for alias "${targetAlias}"`,
  );
}

function installTarballInIsolatedConsumer(
  consumerDir: string,
  tarballPath: string,
): string {
  mkdirSync(consumerDir, { recursive: true });
  writeFileSync(
    path.join(consumerDir, "package.json"),
    JSON.stringify({
      name: "out-of-repo-scaffold-consumer",
      private: true,
      type: "module",
    }),
  );
  runExec(
    "npm",
    [
      "install",
      "--engine-strict",
      "--ignore-scripts=false",
      "--no-audit",
      "--no-fund",
      tarballPath,
    ],
    consumerDir,
  );
  return path.join(consumerDir, "node_modules", ".bin", "scaffold");
}

void describe("@ykdz/scaffold distribution tarball and preset-deletion closure", () => {
  void it("runs under locked Node 24.0.0, packs clean dynamic template snapshots, iterates all published presets, and closes cleanly when removing a complex preset", () => {
    assert.equal(process.versions.node, "24.0.0");

    const tempRoot = mkdtempSync(path.join(tmpdir(), "scaffold-dist-test-"));
    try {
      const packDir = path.join(tempRoot, "packed");
      const unpackDir = path.join(tempRoot, "unpacked");
      const consumerDir = path.join(tempRoot, "consumer");

      const packStdout = runExec(
        "pnpm",
        ["pack", "--pack-destination", packDir],
        packageRoot,
      ).trim();
      const tarballPath = packStdout.split(/\r?\n/u).at(-1)!;
      assert.ok(
        existsSync(tarballPath),
        `Packed tarball missing: ${tarballPath}`,
      );

      const entries = runExec("tar", ["-tzf", tarballPath], tempRoot)
        .split(/\r?\n/u)
        .filter(Boolean);

      assertCleanTarballEntries(entries);
      assert.ok(entries.includes("package/dist/cli.js"));
      assert.ok(entries.includes("package/dist/main.js"));
      assert.ok(entries.includes("package/dist/main.d.ts"));
      assert.ok(entries.includes("package/dist/cli-command-identity.d.ts"));
      assert.ok(entries.includes("package/templates/workspace-policy.json"));

      const expectedSourceDirs = collectReferencedSourceDirs(
        workspaceRoot.sourceDir,
        singletonPackages,
        builtInPresets,
      );
      const actualTemplateDirs = collectTarballTemplateDirs(entries);
      assert.deepStrictEqual(actualTemplateDirs, expectedSourceDirs);

      mkdirSync(unpackDir, { recursive: true });
      runExec("tar", ["-xzf", tarballPath, "-C", unpackDir], tempRoot);

      const packedManifest = JSON.parse(
        readFileSync(path.join(unpackDir, "package/package.json"), "utf8"),
      ) as {
        readonly name: string;
        readonly version: string;
        readonly private: boolean;
        readonly bin?: Readonly<Record<string, string>>;
        readonly engines?: { readonly node?: string };
        readonly dependencies: Readonly<Record<string, string>>;
        readonly exports: Readonly<Record<string, unknown>>;
      };
      assert.equal(packedManifest.name, "@ykdz/scaffold");
      assert.equal(packedManifest.private, false);
      assert.deepStrictEqual(packedManifest.bin, {
        scaffold: "./dist/cli.js",
      });
      assert.deepStrictEqual(packedManifest.engines, { node: ">=24.0.0" });
      assert.equal(
        "@boringparts/template" in packedManifest.dependencies,
        false,
      );
      assert.equal("@ykdz/presets" in packedManifest.dependencies, false);
      assert.deepStrictEqual(
        Object.keys(packedManifest.dependencies).toSorted(),
        ["@boringparts/cli-contract", "zod"],
      );
      for (const [dep, spec] of Object.entries(packedManifest.dependencies)) {
        assert.equal(
          spec.startsWith("catalog:") ||
            spec.startsWith("workspace:") ||
            spec.startsWith("file:"),
          false,
          `Packed runtime dependency "${dep}" must be resolved, got "${spec}"`,
        );
      }
      assert.deepStrictEqual(packedManifest.exports, {
        ".": {
          types: "./dist/main.d.ts",
          default: "./dist/main.js",
        },
        "./package.json": "./package.json",
      });

      assertWorkspacePolicyClean(
        readFileSync(
          path.join(unpackDir, "package/templates/workspace-policy.json"),
          "utf8",
        ),
      );

      const distFiles = collectFilesRecursively(
        path.join(unpackDir, "package/dist"),
      );
      const distDeclarations = distFiles.filter((file) =>
        file.endsWith(".d.ts"),
      );
      assert.deepStrictEqual(
        distDeclarations,
        [...allowedPublicDeclarations].toSorted(),
      );
      for (const dtsFile of distDeclarations) {
        const content = readFileSync(
          path.join(unpackDir, "package/dist", dtsFile),
          "utf8",
        );
        const allowedImports = allowedDeclarationImports[dtsFile]!;
        for (const match of content.matchAll(declarationImportPattern)) {
          const specifier = match[1]!;
          assert.ok(
            allowedImports.has(specifier),
            `Public declaration ${dtsFile} leaked disallowed import "${specifier}"`,
          );
        }
      }

      const cliMode = statSync(
        path.join(unpackDir, "package/dist/cli.js"),
      ).mode;
      assert.notEqual(
        cliMode & 0o111,
        0,
        "dist/cli.js must preserve executable permission bit",
      );

      let executableTemplateScriptCount = 0;
      for (const sourceDir of expectedSourceDirs) {
        const execFiles = collectExecutableSourceFiles(
          path.join(repoRoot, sourceDir),
        );
        for (const relFile of execFiles) {
          executableTemplateScriptCount++;
          const unpackedFile = path.join(
            unpackDir,
            "package/templates",
            sourceDir,
            relFile,
          );
          assert.equal(
            existsSync(unpackedFile),
            true,
            `Executable template script missing in tarball: ${sourceDir}/${relFile}`,
          );
          assert.notEqual(
            statSync(unpackedFile).mode & 0o111,
            0,
            `Executable bit lost in tarball for ${sourceDir}/${relFile}`,
          );
        }
      }
      assert.ok(
        executableTemplateScriptCount > 0,
        "Expected at least one executable template script to verify mode preservation",
      );

      // Install packed tarball into an isolated out-of-repo directory with strict engine check.
      const scaffoldBin = installTarballInIsolatedConsumer(
        consumerDir,
        tarballPath,
      );

      const versionOut = runExec(scaffoldBin, ["--version"], consumerDir);
      assert.equal(versionOut, `scaffold ${packedManifest.version}\n`);

      const schemaOut = JSON.parse(
        runExec(scaffoldBin, ["--schema"], consumerDir),
      ) as {
        readonly kind: string;
        readonly schemaVersion: string;
        readonly name: string;
      };
      assert.equal(schemaOut.kind, "directory");
      assert.equal(schemaOut.schemaVersion, "6");
      assert.equal(schemaOut.name, "scaffold");

      const presetsResponse = JSON.parse(
        runExec(scaffoldBin, ["presets"], consumerDir),
      ) as {
        readonly kind: string;
        readonly variant: string;
        readonly data: {
          readonly presets: readonly { readonly name: string }[];
        };
      };
      assert.equal(presetsResponse.kind, "data");
      assert.equal(presetsResponse.variant, "listed");

      const publishedPresetNames = presetsResponse.data.presets.map(
        (preset) => preset.name,
      );
      assert.deepStrictEqual(
        publishedPresetNames,
        builtInPresets.map((preset) => preset.alias),
      );

      const initWorkRoot = path.join(tempRoot, "consumer-init");
      mkdirSync(initWorkRoot, { recursive: true });
      for (const preset of presetsResponse.data.presets) {
        const dryTarget = path.join(initWorkRoot, `dry-${preset.name}`);
        const dryPayload = JSON.parse(
          runExec(
            scaffoldBin,
            ["init", dryTarget, "--preset", preset.name, "--dry-run"],
            initWorkRoot,
          ),
        ) as {
          readonly variant: string;
          readonly data: { readonly dryRun: boolean };
        };
        assert.equal(dryPayload.variant, "planned");
        assert.equal(dryPayload.data.dryRun, true);
        assert.equal(existsSync(dryTarget), false);

        const realTarget = path.join(initWorkRoot, `real-${preset.name}`);
        const realPayload = JSON.parse(
          runExec(
            scaffoldBin,
            ["init", realTarget, "--preset", preset.name],
            initWorkRoot,
          ),
        ) as {
          readonly variant: string;
          readonly data: { readonly dryRun: boolean };
        };
        assert.equal(realPayload.variant, "initialized");
        assert.equal(realPayload.data.dryRun, false);
        assert.equal(existsSync(path.join(realTarget, "package.json")), true);
        const generatedWs = readFileSync(
          path.join(realTarget, "pnpm-workspace.yaml"),
          "utf8",
        );
        assert.equal(generatedWs.includes("file:"), false);
        assert.equal(generatedWs.includes("@boringparts/template"), false);
      }

      // Verify programmatic entrypoint import { runCli } from "@ykdz/scaffold".
      const programmaticScript = `
import assert from "node:assert/strict";
import { runCli } from "@ykdz/scaffold";
let stdout = "";
let stderr = "";
const code = await runCli({
  argv: ["node", "scaffold", "presets"],
  cwd: process.cwd(),
  identity: { commandName: "scaffold", version: ${JSON.stringify(packedManifest.version)} },
  write: ({ destination, chunk }) => {
    if (destination === "stdout") stdout += chunk;
    else stderr += chunk;
  },
});
assert.equal(code, 0);
assert.equal(stderr, "");
const parsed = JSON.parse(stdout);
assert.deepStrictEqual(
  parsed.data.presets.map((preset) => preset.name),
  ${JSON.stringify(publishedPresetNames)},
);
`;
      runExec(
        process.execPath,
        ["--input-type=module", "-e", programmaticScript],
        consumerDir,
      );

      // Single-preset deletion closure in an isolated workspace copy:
      // Dynamically pick the preset with the most nodes without hardcoding any preset name.
      const [complexPreset] = [...builtInPresets].toSorted(
        (left, right) => right.nodes.length - left.nodes.length,
      );
      assert.ok(complexPreset !== undefined);
      assert.ok(
        complexPreset.nodes.length > 1,
        "Expected a multi-node complex preset to test deletion closure",
      );

      const remainingPresets = builtInPresets.filter(
        (preset) => preset.alias !== complexPreset.alias,
      );
      const expectedRemainingSourceDirs = collectReferencedSourceDirs(
        workspaceRoot.sourceDir,
        singletonPackages,
        remainingPresets,
      );
      const expectedRemainingSet = new Set(expectedRemainingSourceDirs);
      const removedExclusiveSourceDirs = expectedSourceDirs.filter(
        (dir) => !expectedRemainingSet.has(dir),
      );
      assert.ok(
        removedExclusiveSourceDirs.length > 0,
        "Expected the selected complex preset to own at least one exclusive reference package",
      );

      const copyRepoDir = path.join(tempRoot, "isolated-repo-copy");
      mkdirSync(copyRepoDir, { recursive: true });
      const trackedFiles = runExecBuffer(
        "git",
        ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
        repoRoot,
      )
        .toString("utf8")
        .split("\0")
        .filter(Boolean);

      for (const relFile of new Set(trackedFiles)) {
        if (
          relFile.includes("node_modules/") ||
          relFile.includes(".turbo/") ||
          relFile.startsWith("packages/scaffold/dist/") ||
          relFile.startsWith("packages/scaffold/templates/") ||
          relFile.endsWith(".tgz")
        ) {
          continue;
        }
        const srcPath = path.join(repoRoot, relFile);
        if (!existsSync(srcPath)) continue;
        const dstPath = path.join(copyRepoDir, relFile);
        mkdirSync(path.dirname(dstPath), { recursive: true });
        cpSync(srcPath, dstPath, { verbatimSymlinks: true });
      }

      const copyWorkspaceYamlPath = path.join(
        copyRepoDir,
        "pnpm-workspace.yaml",
      );
      writeFileSync(
        copyWorkspaceYamlPath,
        rewriteWorkspaceLocalTarballs(
          readFileSync(copyWorkspaceYamlPath, "utf8"),
          repoRoot,
        ),
      );

      // Edit ONLY packages/presets/src/built-in.ts in the isolated copy; zero changes to @boringparts/template or packages/scaffold.
      const copyBuiltInPath = path.join(
        copyRepoDir,
        "packages/presets/src/built-in.ts",
      );
      writeFileSync(
        copyBuiltInPath,
        removePresetDefinitionFromSource(
          readFileSync(copyBuiltInPath, "utf8"),
          complexPreset.alias,
        ),
      );

      runExec(
        "pnpm",
        [
          "install",
          "--offline",
          "--no-frozen-lockfile",
          "--ignore-scripts",
          "--filter",
          "@ykdz/scaffold...",
        ],
        copyRepoDir,
      );
      runExec(
        "pnpm",
        ["--filter", "@ykdz/scaffold", "run", "build"],
        copyRepoDir,
      );
      runExec(
        "pnpm",
        ["--filter", "@ykdz/scaffold", "run", "test"],
        copyRepoDir,
      );

      const copyPackDir = path.join(tempRoot, "copy-packed");
      const copyPackStdout = runExec(
        "pnpm",
        ["pack", "--pack-destination", copyPackDir],
        path.join(copyRepoDir, "packages/scaffold"),
      ).trim();
      const copyTarballPath = copyPackStdout.split(/\r?\n/u).at(-1)!;
      assert.ok(existsSync(copyTarballPath));

      const copyEntries = runExec("tar", ["-tzf", copyTarballPath], tempRoot)
        .split(/\r?\n/u)
        .filter(Boolean);
      assertCleanTarballEntries(copyEntries);

      const actualAfterSourceDirs = collectTarballTemplateDirs(copyEntries);
      assert.deepStrictEqual(
        actualAfterSourceDirs,
        expectedRemainingSourceDirs,
      );
      for (const removedDir of removedExclusiveSourceDirs) {
        assert.equal(
          copyEntries.some((entry) =>
            entry.startsWith(`package/templates/${removedDir}/`),
          ),
          false,
          `Removed preset reference directory "${removedDir}" must not remain in rebuilt tarball`,
        );
      }

      const copyConsumerDir = path.join(tempRoot, "copy-consumer");
      const copyScaffoldBin = installTarballInIsolatedConsumer(
        copyConsumerDir,
        copyTarballPath,
      );
      const copyPresetsPayload = JSON.parse(
        runExec(copyScaffoldBin, ["presets"], copyConsumerDir),
      ) as {
        readonly data: {
          readonly presets: readonly { readonly name: string }[];
        };
      };
      const remainingNames = copyPresetsPayload.data.presets.map(
        (preset) => preset.name,
      );
      assert.deepStrictEqual(
        remainingNames,
        remainingPresets.map((preset) => preset.alias),
      );
      assert.equal(remainingNames.includes(complexPreset.alias), false);

      const copyInitRoot = path.join(tempRoot, "copy-consumer-init");
      mkdirSync(copyInitRoot, { recursive: true });
      for (const presetName of remainingNames) {
        const targetDir = path.join(copyInitRoot, `after-${presetName}`);
        const initResult = JSON.parse(
          runExec(
            copyScaffoldBin,
            ["init", targetDir, "--preset", presetName],
            copyInitRoot,
          ),
        ) as { readonly variant: string };
        assert.equal(initResult.variant, "initialized");
        assert.equal(existsSync(path.join(targetDir, "package.json")), true);
        assert.equal(
          existsSync(path.join(targetDir, "pnpm-workspace.yaml")),
          true,
        );
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
