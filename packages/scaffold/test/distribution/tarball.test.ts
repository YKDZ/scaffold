import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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
  buildProjectProjection,
  createPackagedSourceContext,
  createWorkspaceSourceContext,
  planProject,
  summarizePresets,
  writeProjectProjection,
  writeTemplateSnapshot,
} from "@boringparts/template";
import {
  builtInPresets,
  createScaffoldCatalog,
  singletonPackages,
  workspaceRoot,
} from "@ykdz/presets";

import {
  assertCleanGeneratedWorkspaceYaml,
  assertCleanWorkspacePolicy,
  collectFilesRecursively,
  collectReferencedSourceDirs,
  collectTemplatePackageDirs,
  installTarballInConsumer,
  packPackageTarball,
  resolvePackageBin,
  runCommand,
  runCommandBufferOk,
  runCommandOk,
  typecheckConsumer,
} from "./consumer-fixture.ts";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const repoRoot = path.resolve(packageRoot, "../..");

function collectExecutableSourceFiles(absSourceDir: string): string[] {
  const files = runCommandBufferOk(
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

type PresetSummaryEntry = {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly topology: string;
  readonly roles: readonly string[];
};

type InitResultData = {
  readonly dryRun: boolean;
  readonly repositoryName: string;
  readonly scope: string;
  readonly packages: readonly {
    readonly name: string;
    readonly path: string;
    readonly role: string;
    readonly preset: string;
  }[];
  readonly links: readonly {
    readonly consumer: string;
    readonly provider: string;
  }[];
  readonly files: readonly string[];
  readonly toolchain: {
    readonly nodeVersion: string;
    readonly packageManagerPin: string;
  };
};

void describe("@ykdz/scaffold distribution tarball and template snapshot ownership", () => {
  void it("runs under locked Node 24.0.0 and verifies packed CLI, programmatic exports, strict types, error exits, and snapshot consistency", () => {
    assert.equal(process.versions.node, "24.0.0");

    const tempRoot = mkdtempSync(path.join(tmpdir(), "scaffold-dist-test-"));
    try {
      const packDir = path.join(tempRoot, "packed");
      const unpackDir = path.join(tempRoot, "unpacked");
      const consumerDir = path.join(tempRoot, "consumer");

      const tarballPath = packPackageTarball(packageRoot, packDir);
      const entries = runCommandOk("tar", ["-tzf", tarballPath], tempRoot)
        .split(/\r?\n/u)
        .filter(Boolean);

      assertCleanTarballEntries(entries);
      assert.ok(entries.includes("package/dist/cli.js"));
      assert.ok(entries.includes("package/dist/main.js"));
      assert.ok(entries.includes("package/dist/main.d.ts"));
      assert.ok(entries.includes("package/templates/workspace-policy.json"));

      const expectedSourceDirs = collectReferencedSourceDirs(
        workspaceRoot.sourceDir,
        singletonPackages,
        builtInPresets,
      );
      const actualTemplateDirs = collectTemplatePackageDirs(
        entries,
        "package/templates/",
      );
      assert.deepStrictEqual(actualTemplateDirs, expectedSourceDirs);

      mkdirSync(unpackDir, { recursive: true });
      runCommandOk("tar", ["-xzf", tarballPath, "-C", unpackDir], tempRoot);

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

      const packedPolicy = JSON.parse(
        readFileSync(
          path.join(unpackDir, "package/templates/workspace-policy.json"),
          "utf8",
        ),
      ) as {
        readonly catalog: Readonly<Record<string, string>>;
        readonly catalogs: Readonly<
          Record<string, Readonly<Record<string, string>>>
        >;
        readonly overrides: Readonly<Record<string, string>>;
        readonly minimumReleaseAgeExclude: readonly string[];
      };
      assertCleanWorkspacePolicy(
        packedPolicy,
        "package/templates/workspace-policy.json",
      );
      assert.deepStrictEqual(packedPolicy.minimumReleaseAgeExclude, [
        "@boringparts/*",
      ]);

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

      // Install once into an isolated out-of-repo consumer and exercise types, API, and CLI together.
      const { binPath: scaffoldBin } = installTarballInConsumer(
        consumerDir,
        tarballPath,
      );

      const tscBin = resolvePackageBin(packageRoot, "tsc");
      typecheckConsumer(
        consumerDir,
        `import {
  runCli,
  type CliCommandIdentity,
  type CliRuntime,
} from "@ykdz/scaffold";

const identity: CliCommandIdentity = {
  commandName: "scaffold",
  version: ${JSON.stringify(packedManifest.version)},
};
const identityShape: {
  readonly commandName: string;
  readonly version: string;
} = identity;

const runtime: CliRuntime = {
  argv: ["node", identityShape.commandName, "presets"],
  cwd: ".",
  identity: identityShape,
  write: ({ destination, chunk }) => {
    void destination;
    void chunk;
  },
};

const exitCode: Promise<number> = runCli(runtime);
void exitCode;
`,
        tscBin,
      );

      const versionResult = runCommand(scaffoldBin, ["--version"], consumerDir);
      assert.equal(versionResult.status, 0);
      assert.equal(versionResult.stderr, "");
      assert.equal(
        versionResult.stdout,
        `scaffold ${packedManifest.version}\n`,
      );

      const schemaResult = runCommand(scaffoldBin, ["--schema"], consumerDir);
      assert.equal(schemaResult.status, 0);
      assert.equal(schemaResult.stderr, "");
      const schemaOut = JSON.parse(schemaResult.stdout) as {
        readonly kind: string;
        readonly schemaVersion: string;
        readonly name: string;
        readonly children: readonly {
          readonly command: string;
          readonly nextArgv: readonly string[];
        }[];
      };
      assert.equal(schemaOut.kind, "directory");
      assert.equal(schemaOut.schemaVersion, "7");
      assert.equal(schemaOut.name, "scaffold");

      // Follow every v7 discovery link and replay every argv example against the installed CLI.
      for (const child of schemaOut.children) {
        const summaryResult = runCommand(
          scaffoldBin,
          child.nextArgv,
          consumerDir,
        );
        assert.equal(summaryResult.status, 0, summaryResult.stderr);
        assert.equal(summaryResult.stderr, "");
        const summaryOut = JSON.parse(summaryResult.stdout) as {
          readonly kind: string;
          readonly schemaVersion: string;
          readonly command: string;
          readonly examples: readonly {
            readonly argv: readonly string[];
            readonly outputMode?: string;
          }[];
          readonly next: readonly {
            readonly target: string;
            readonly argv: readonly string[];
          }[];
        };
        assert.equal(summaryOut.kind, "summary");
        assert.equal(summaryOut.schemaVersion, "7");
        assert.equal(summaryOut.command, child.command);
        assert.ok(summaryOut.examples.length >= 2);
        for (const example of summaryOut.examples) {
          const replayDir = mkdtempSync(
            path.join(tempRoot, `replay-${child.command}-`),
          );
          const replayResult = runCommand(scaffoldBin, example.argv, replayDir);
          assert.equal(
            replayResult.status,
            0,
            `${JSON.stringify(example.argv)}\n${replayResult.stderr}`,
          );
          assert.equal(replayResult.stderr, "");
          if (example.outputMode === "text") {
            assert.ok(replayResult.stdout.length > 0);
          } else {
            assert.partialDeepStrictEqual(JSON.parse(replayResult.stdout), {
              schemaVersion: "3",
              command: child.command,
              outputMode: "structured",
              kind: "data",
            });
          }
        }
        for (const nextEntry of summaryOut.next) {
          const partResult = runCommand(
            scaffoldBin,
            nextEntry.argv,
            consumerDir,
          );
          assert.equal(partResult.status, 0, nextEntry.target);
          assert.equal(partResult.stderr, "", nextEntry.target);
          const [partKind, partMode] = nextEntry.target.split(":");
          assert.partialDeepStrictEqual(JSON.parse(partResult.stdout), {
            kind: partKind,
            schemaVersion: "7",
            command: child.command,
            path: [child.command],
            ...(partMode === undefined ? {} : { mode: partMode }),
          });
        }
      }

      const unknownPresetTarget = path.join(tempRoot, "unknown-preset-target");
      const unknownPresetResult = runCommand(
        scaffoldBin,
        ["init", unknownPresetTarget, "--preset", "does-not-exist"],
        consumerDir,
      );
      assert.equal(unknownPresetResult.status, 2);
      assert.equal(unknownPresetResult.stdout, "");
      const unknownPresetFailure = JSON.parse(unknownPresetResult.stderr) as {
        readonly schemaVersion: string;
        readonly kind: string;
        readonly variant: string;
        readonly data: {
          readonly issues: readonly { readonly code: string }[];
        };
      };
      assert.equal(unknownPresetFailure.schemaVersion, "3");
      assert.equal(unknownPresetFailure.kind, "failure");
      assert.equal(unknownPresetFailure.variant, "invalidRequest");
      assert.ok(
        unknownPresetFailure.data.issues.some(
          (issue) => issue.code === "PRESET_UNKNOWN",
        ),
        `Expected PRESET_UNKNOWN, got ${JSON.stringify(unknownPresetFailure.data.issues)}`,
      );
      assert.equal(existsSync(unknownPresetTarget), false);

      const usageErrorResult = runCommand(
        scaffoldBin,
        ["unknown-subcommand"],
        consumerDir,
      );
      assert.equal(usageErrorResult.status, 2);
      assert.equal(usageErrorResult.stdout, "");
      assert.partialDeepStrictEqual(JSON.parse(usageErrorResult.stderr), {
        schemaVersion: "3",
        kind: "usageFailure",
      });

      const nonEmptyDir = path.join(tempRoot, "existing-non-empty");
      const sentinelFile = path.join(nonEmptyDir, "existing.txt");
      mkdirSync(nonEmptyDir, { recursive: true });
      writeFileSync(sentinelFile, "preserve me\n", "utf8");
      const operationFailureResult = runCommand(
        scaffoldBin,
        ["init", nonEmptyDir, "--preset", "ts-lib"],
        consumerDir,
      );
      assert.equal(operationFailureResult.status, 1);
      assert.equal(operationFailureResult.stdout, "");
      assert.partialDeepStrictEqual(JSON.parse(operationFailureResult.stderr), {
        schemaVersion: "3",
        kind: "failure",
        variant: "operationFailed",
        data: { targetDir: nonEmptyDir },
      });
      assert.equal(readFileSync(sentinelFile, "utf8"), "preserve me\n");
      assert.equal(existsSync(path.join(nonEmptyDir, "package.json")), false);

      const presetsResult = runCommand(scaffoldBin, ["presets"], consumerDir);
      assert.equal(presetsResult.status, 0);
      assert.equal(presetsResult.stderr, "");
      const presetsResponse = JSON.parse(presetsResult.stdout) as {
        readonly schemaVersion: string;
        readonly kind: string;
        readonly variant: string;
        readonly data: {
          readonly presets: readonly PresetSummaryEntry[];
        };
      };
      assert.equal(presetsResponse.schemaVersion, "3");
      assert.equal(presetsResponse.kind, "data");
      assert.equal(presetsResponse.variant, "listed");

      const publishedPresets = presetsResponse.data.presets;
      assert.deepStrictEqual(
        publishedPresets,
        builtInPresets.map((preset) => ({
          name: preset.alias,
          title: preset.title,
          description: preset.description,
          topology: preset.topology,
          roles: [
            ...new Set(preset.nodes.map((node) => node.referencePackage.role)),
          ],
        })),
      );

      // Use separate parent directories with identical basenames so dry-run and init outputs match.
      const dryRoot = path.join(tempRoot, "consumer-dry");
      const realRoot = path.join(tempRoot, "consumer-real");
      mkdirSync(dryRoot, { recursive: true });
      mkdirSync(realRoot, { recursive: true });

      for (const preset of publishedPresets) {
        const dryTarget = path.join(dryRoot, preset.name);
        const dryResult = runCommand(
          scaffoldBin,
          ["init", dryTarget, "--preset", preset.name, "--dry-run"],
          dryRoot,
        );
        assert.equal(dryResult.status, 0, dryResult.stderr);
        assert.equal(dryResult.stderr, "");
        const dryPayload = JSON.parse(dryResult.stdout) as {
          readonly kind: string;
          readonly variant: string;
          readonly data: InitResultData;
        };
        assert.equal(dryPayload.kind, "data");
        assert.equal(dryPayload.variant, "planned");
        assert.equal(dryPayload.data.dryRun, true);
        assert.equal(existsSync(dryTarget), false);

        const realTarget = path.join(realRoot, preset.name);
        const realResult = runCommand(
          scaffoldBin,
          ["init", realTarget, "--preset", preset.name],
          realRoot,
        );
        assert.equal(realResult.status, 0, realResult.stderr);
        assert.equal(realResult.stderr, "");
        const realPayload = JSON.parse(realResult.stdout) as {
          readonly kind: string;
          readonly variant: string;
          readonly data: InitResultData;
        };
        assert.equal(realPayload.kind, "data");
        assert.equal(realPayload.variant, "initialized");
        assert.equal(realPayload.data.dryRun, false);

        assert.equal(
          dryPayload.data.repositoryName,
          realPayload.data.repositoryName,
        );
        assert.equal(dryPayload.data.scope, realPayload.data.scope);
        assert.deepStrictEqual(
          dryPayload.data.packages,
          realPayload.data.packages,
        );
        assert.deepStrictEqual(dryPayload.data.links, realPayload.data.links);
        assert.deepStrictEqual(dryPayload.data.files, realPayload.data.files);
        assert.deepStrictEqual(
          dryPayload.data.toolchain,
          realPayload.data.toolchain,
        );

        const allowedRoles: ReadonlySet<string> = new Set(preset.roles);
        for (const pkg of realPayload.data.packages) {
          assert.equal(pkg.preset, preset.name);
          assert.ok(
            allowedRoles.has(pkg.role),
            `Unexpected role "${pkg.role}" for preset "${preset.name}"`,
          );
        }

        assert.deepStrictEqual(
          collectFilesRecursively(realTarget),
          [...realPayload.data.files].toSorted(),
        );
        assertCleanGeneratedWorkspaceYaml(
          readFileSync(path.join(realTarget, "pnpm-workspace.yaml"), "utf8"),
          `${preset.name}/pnpm-workspace.yaml`,
        );
      }

      // Verify programmatic entrypoint import { runCli } from "@ykdz/scaffold" without source conditions.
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
assert.equal(parsed.schemaVersion, "3");
assert.deepStrictEqual(
  parsed.data.presets.map((preset) => preset.name),
  ${JSON.stringify(publishedPresets.map((preset) => preset.name))},
);
const epipeExit = await runCli({
  argv: ["node", "scaffold", "presets"],
  cwd: process.cwd(),
  identity: { commandName: "scaffold", version: ${JSON.stringify(packedManifest.version)} },
  write: () => {
    throw Object.assign(new Error("pipe"), { code: "EPIPE" });
  },
});
assert.equal(epipeExit, 0);
const stderrEpipeExit = await runCli({
  argv: ["node", "scaffold", "unknown-subcommand"],
  cwd: process.cwd(),
  identity: { commandName: "scaffold", version: ${JSON.stringify(packedManifest.version)} },
  write: () => {
    throw Object.assign(new Error("pipe"), { code: "EPIPE" });
  },
});
assert.equal(stderrEpipeExit, 70);
`;
      runCommandOk(
        process.execPath,
        ["--input-type=module", "-e", programmaticScript],
        consumerDir,
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  void it("writes and loads trimmed template snapshots strictly owning the remaining preset subset", () => {
    const tempRoot = mkdtempSync(
      path.join(tmpdir(), "scaffold-snapshot-test-"),
    );
    try {
      const [complexPreset] = [...builtInPresets].toSorted(
        (left, right) => right.nodes.length - left.nodes.length,
      );
      assert.ok(complexPreset !== undefined);
      assert.ok(
        complexPreset.nodes.length > 1,
        "Expected a multi-node preset to exercise snapshot trimming",
      );

      const remainingPresets = builtInPresets.filter(
        (preset) => preset.alias !== complexPreset.alias,
      );
      const allSourceDirs = collectReferencedSourceDirs(
        workspaceRoot.sourceDir,
        singletonPackages,
        builtInPresets,
      );
      const expectedRemainingSourceDirs = collectReferencedSourceDirs(
        workspaceRoot.sourceDir,
        singletonPackages,
        remainingPresets,
      );
      const remainingSet = new Set(expectedRemainingSourceDirs);
      const removedExclusiveSourceDirs = allSourceDirs.filter(
        (dir) => !remainingSet.has(dir),
      );
      assert.ok(
        removedExclusiveSourceDirs.length > 0,
        "Expected the removed preset to own at least one exclusive reference directory",
      );

      const snapshotDir = path.join(tempRoot, "templates");
      const workspaceSource = createWorkspaceSourceContext(repoRoot);
      const subsetCatalog = createScaffoldCatalog({
        source: workspaceSource,
        workspaceYamlPath: path.join(repoRoot, "pnpm-workspace.yaml"),
        presets: remainingPresets,
      });
      writeTemplateSnapshot(snapshotDir, subsetCatalog);

      const snapshotFiles = collectFilesRecursively(snapshotDir);
      assert.ok(snapshotFiles.includes("workspace-policy.json"));
      const actualSnapshotDirs = collectTemplatePackageDirs(snapshotFiles);
      assert.deepStrictEqual(actualSnapshotDirs, expectedRemainingSourceDirs);
      for (const removedDir of removedExclusiveSourceDirs) {
        assert.equal(
          existsSync(path.join(snapshotDir, removedDir)),
          false,
          `Removed preset reference directory "${removedDir}" must not be written into trimmed snapshot`,
        );
      }

      const packagedSource = createPackagedSourceContext(snapshotDir);
      const packagedCatalog = createScaffoldCatalog({
        source: packagedSource,
        presets: remainingPresets,
      });
      assertCleanWorkspacePolicy(
        packagedCatalog.workspacePolicy,
        "trimmed snapshot workspace-policy.json",
      );
      assert.deepStrictEqual(
        packagedCatalog.workspacePolicy,
        subsetCatalog.workspacePolicy,
      );
      for (const removedDir of removedExclusiveSourceDirs) {
        assert.equal(
          packagedSource.tryReadPackageText(removedDir, "package.json"),
          undefined,
        );
      }

      const summaries = summarizePresets(packagedCatalog.presets);
      assert.deepStrictEqual(
        summaries.map((preset) => preset.name),
        remainingPresets.map((preset) => preset.alias),
      );
      assert.equal(
        summaries.some((preset) => preset.name === complexPreset.alias),
        false,
      );

      const initRoot = path.join(tempRoot, "subset-init");
      mkdirSync(initRoot, { recursive: true });

      const droppedPlan = planProject({
        cwd: initRoot,
        dir: `dropped-${complexPreset.alias}`,
        presetSpecs: [complexPreset.alias],
        linkSpecs: [],
        source: packagedCatalog.source,
        workspaceRoot: packagedCatalog.workspaceRoot,
        ...(packagedCatalog.singletonPackages === undefined
          ? {}
          : { singletonPackages: packagedCatalog.singletonPackages }),
        presets: packagedCatalog.presets,
        workspacePolicy: packagedCatalog.workspacePolicy,
      });
      assert.equal(droppedPlan.ok, false);
      assert.ok(
        droppedPlan.issues.some((issue) => issue.code === "PRESET_UNKNOWN"),
      );

      for (const preset of remainingPresets) {
        const targetDir = path.join(initRoot, `subset-${preset.alias}`);
        const planned = planProject({
          cwd: initRoot,
          dir: targetDir,
          presetSpecs: [preset.alias],
          linkSpecs: [],
          source: packagedCatalog.source,
          workspaceRoot: packagedCatalog.workspaceRoot,
          ...(packagedCatalog.singletonPackages === undefined
            ? {}
            : { singletonPackages: packagedCatalog.singletonPackages }),
          presets: packagedCatalog.presets,
          workspacePolicy: packagedCatalog.workspacePolicy,
        });
        assert.equal(planned.ok, true, preset.alias);

        const projection = buildProjectProjection(planned.blueprint, {
          source: packagedCatalog.source,
          workspacePolicy: packagedCatalog.workspacePolicy,
        });
        const materialized = writeProjectProjection(projection);
        assert.equal(materialized.ok, true, preset.alias);

        assert.deepStrictEqual(
          collectFilesRecursively(targetDir),
          projection.entries.map((entry) => entry.path).toSorted(),
        );
        assertCleanGeneratedWorkspaceYaml(
          readFileSync(path.join(targetDir, "pnpm-workspace.yaml"), "utf8"),
          `subset-${preset.alias}/pnpm-workspace.yaml`,
        );
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
