import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const maxCommandOutputBytes = 16 * 1024 * 1024;
const expectedReportDigest =
  "9dbd9380216097555c9deac98aaf3b54257134bb78ccbae4d771b3935525d9ef";
const runtimeDepFields = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

type PnpmListNode = {
  readonly version?: string;
  readonly path?: string;
  readonly dependencies?: Readonly<Record<string, PnpmListNode>>;
};

type PackageManifest = {
  readonly name: string;
  readonly engines?: { readonly node?: string };
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
};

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

function runCommandOk(
  command: string,
  args: readonly string[],
  cwd: string,
): string {
  const result = spawnSync(command, [...args], {
    cwd,
    env: cleanSubprocessEnv(),
    encoding: "utf8",
    maxBuffer: maxCommandOutputBytes,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error !== undefined) {
    throw new Error(
      `Failed to start ${command} ${args.join(" ")}: ${result.error.message}`,
      { cause: result.error },
    );
  }
  if (result.signal !== null) {
    throw new Error(
      `Command ${command} ${args.join(" ")} terminated by signal ${result.signal}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
  assert.equal(
    result.status,
    0,
    `Expected ${command} ${args.join(" ")} to exit 0, got ${String(result.status)}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  return result.stdout;
}

function packToDir(pkgDir: string, packDir: string): string {
  const packStdout = runCommandOk(
    "pnpm",
    ["pack", "--pack-destination", packDir],
    pkgDir,
  ).trim();
  const tarballPath = packStdout.split(/\r?\n/u).at(-1);
  assert.ok(
    tarballPath !== undefined && existsSync(tarballPath),
    `Packed tarball missing: ${String(tarballPath)}`,
  );
  return tarballPath;
}

/**
 * Collects local workspace runtime dependencies (`version: "link:..."`) recursively
 * so linked multi-package workspaces install offline without publishing to a registry.
 */
function collectWorkspaceRuntimeDependencies(pkgDir: string): {
  readonly all: ReadonlyMap<string, string>;
  readonly directNames: readonly string[];
} {
  const parsed = JSON.parse(
    runCommandOk(
      "pnpm",
      ["list", "--prod", "--depth=Infinity", "--json"],
      pkgDir,
    ),
  ) as readonly PnpmListNode[];
  const all = new Map<string, string>();
  const directNames = new Set<string>();
  const visited = new Set<string>();

  const walk = (
    deps: Readonly<Record<string, PnpmListNode>> | undefined,
    isDirect: boolean,
  ) => {
    if (deps === undefined) {
      return;
    }
    for (const [depName, node] of Object.entries(deps)) {
      const visitKey = `${depName}\u0000${node.path ?? ""}`;
      if (visited.has(visitKey)) {
        continue;
      }
      visited.add(visitKey);
      if (
        typeof node.version === "string" &&
        node.version.startsWith("link:") &&
        typeof node.path === "string"
      ) {
        all.set(depName, node.path);
        if (isDirect) {
          directNames.add(depName);
        }
      }
      walk(node.dependencies, false);
    }
  };

  for (const rootNode of parsed) {
    walk(rootNode.dependencies, true);
  }
  return { all, directNames: [...directNames].toSorted() };
}

function assertNoUnresolvedWorkspaceProtocols(manifest: PackageManifest): void {
  for (const field of runtimeDepFields) {
    const deps = manifest[field];
    if (deps === undefined) {
      continue;
    }
    for (const [depName, spec] of Object.entries(deps)) {
      assert.equal(
        spec.startsWith("workspace:") || spec.startsWith("catalog:"),
        false,
        `Packed manifest ${field}.${depName} kept unresolved specifier "${spec}"`,
      );
    }
  }
}

void test(
  "installs packed tarball out-of-repo under Node 24.0.0 and verifies runtime exports and strict types",
  { timeout: 180_000 },
  () => {
    assert.equal(process.versions.node, "24.0.0");

    const sourceManifest = JSON.parse(
      readFileSync(path.join(packageRoot, "package.json"), "utf8"),
    ) as PackageManifest;
    const packageName = sourceManifest.name;
    const tscBin = path.join(packageRoot, "node_modules", ".bin", "tsc");
    assert.ok(existsSync(tscBin), `Expected local tsc binary at ${tscBin}`);

    const tempRoot = mkdtempSync(path.join(tmpdir(), "node-lib-dist-test-"));
    try {
      const packDir = path.join(tempRoot, "packed");
      const unpackDir = path.join(tempRoot, "unpacked");
      const consumerDir = path.join(tempRoot, "consumer");
      mkdirSync(packDir, { recursive: true });
      mkdirSync(unpackDir, { recursive: true });
      mkdirSync(consumerDir, { recursive: true });

      const tarballPath = packToDir(packageRoot, packDir);
      const workspaceDeps = collectWorkspaceRuntimeDependencies(packageRoot);
      const overrides: Record<string, string> = {};
      for (const [depName, depDir] of workspaceDeps.all) {
        const depTarballPath = packToDir(depDir, packDir);
        overrides[depName] = `file:${depTarballPath}`;
      }

      const entries = runCommandOk("tar", ["-tzf", tarballPath], tempRoot)
        .split(/\r?\n/u)
        .filter(Boolean);
      assert.ok(entries.includes("package/package.json"));
      assert.ok(entries.includes("package/dist/index.js"));
      assert.ok(entries.includes("package/dist/index.d.ts"));
      for (const entry of entries) {
        assert.equal(
          entry.startsWith("package/src/"),
          false,
          `Unexpected source entry in tarball: ${entry}`,
        );
        assert.equal(
          entry.startsWith("package/test/"),
          false,
          `Unexpected test entry in tarball: ${entry}`,
        );
        assert.equal(
          entry.includes("node_modules/"),
          false,
          `Unexpected node_modules entry in tarball: ${entry}`,
        );
        assert.equal(
          entry.endsWith(".tsbuildinfo"),
          false,
          `Unexpected tsbuildinfo entry in tarball: ${entry}`,
        );
      }

      runCommandOk("tar", ["-xzf", tarballPath, "-C", unpackDir], tempRoot);
      const packedManifest = JSON.parse(
        readFileSync(path.join(unpackDir, "package/package.json"), "utf8"),
      ) as PackageManifest;
      assert.deepStrictEqual(packedManifest.engines, { node: ">=24.0.0" });
      assertNoUnresolvedWorkspaceProtocols(packedManifest);

      writeFileSync(
        path.join(consumerDir, "package.json"),
        JSON.stringify({
          name: "isolated-node-lib-consumer",
          private: true,
          type: "module",
          // Install Node 24 types in the isolated consumer so skipLibCheck: false validates against Node 24.
          devDependencies: { "@types/node": "~24.0.0" },
          ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
        }),
      );
      runCommandOk(
        "npm",
        [
          "install",
          "--engine-strict",
          "--prefer-offline",
          "--ignore-scripts=false",
          "--no-audit",
          "--no-fund",
          tarballPath,
        ],
        consumerDir,
      );

      const runtimeScript = path.join(consumerDir, "verify-runtime.mjs");
      writeFileSync(
        runtimeScript,
        [
          'import assert from "node:assert/strict";',
          'import { realpathSync } from "node:fs";',
          'import path from "node:path";',
          'import { fileURLToPath, pathToFileURL } from "node:url";',
          `import { createArtifactKey } from ${JSON.stringify(packageName)};`,
          "",
          'assert.equal(process.versions.node, "24.0.0");',
          "const consumerRoot = realpathSync(process.cwd());",
          `const entryPath = realpathSync(fileURLToPath(import.meta.resolve(${JSON.stringify(packageName)})));`,
          "assert.ok(",
          "  entryPath.startsWith(`${consumerRoot}${path.sep}`),",
          "  `Package resolved outside consumer directory: ${entryPath}`,",
          ");",
          `for (const depName of ${JSON.stringify(workspaceDeps.directNames)}) {`,
          "  const depPath = realpathSync(fileURLToPath(import.meta.resolve(depName, pathToFileURL(entryPath).href)));",
          "  assert.ok(",
          "    depPath.startsWith(`${consumerRoot}${path.sep}`),",
          "    `Workspace dependency ${depName} resolved outside consumer directory: ${depPath}`,",
          "  );",
          "}",
          "const expected = {",
          '  fileName: "report.json",',
          `  digest: ${JSON.stringify(expectedReportDigest)},`,
          "};",
          'assert.deepStrictEqual(createArtifactKey({ baseName: "report" }), expected);',
          'assert.deepStrictEqual(createArtifactKey({ baseName: "  dir/report  ", extension: ".json" }), expected);',
          'assert.throws(() => createArtifactKey({ baseName: " \\t\\n " }));',
          'assert.throws(() => createArtifactKey({ baseName: "report", extension: "json" }));',
          "",
        ].join("\n"),
        "utf8",
      );
      runCommandOk(process.execPath, [runtimeScript], consumerDir);

      const tsconfigPath = path.join(consumerDir, "tsconfig.consumer.json");
      writeFileSync(
        tsconfigPath,
        JSON.stringify(
          {
            compilerOptions: {
              strict: true,
              skipLibCheck: false,
              noEmit: true,
              module: "nodenext",
              moduleResolution: "nodenext",
              target: "es2024",
              lib: ["es2024"],
              types: ["node"],
            },
            include: ["./verify-types.ts"],
          },
          null,
          2,
        ),
      );
      writeFileSync(
        path.join(consumerDir, "verify-types.ts"),
        [
          `import { createArtifactKey, type ArtifactInput, type ArtifactKey } from ${JSON.stringify(packageName)};`,
          "",
          'const input: ArtifactInput = { baseName: "report", extension: ".json" };',
          "const key: ArtifactKey = createArtifactKey(input);",
          "const fileName: string = key.fileName;",
          "const digest: string = key.digest;",
          "void fileName;",
          "void digest;",
          "// @ts-expect-error -- baseName must be a string",
          "createArtifactKey({ baseName: 123 });",
          "",
        ].join("\n"),
        "utf8",
      );
      runCommandOk(
        tscBin,
        ["-p", tsconfigPath, "--noEmit", "--pretty", "false"],
        consumerDir,
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);
