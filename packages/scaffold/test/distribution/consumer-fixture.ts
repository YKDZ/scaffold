import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { parse as parseYaml } from "yaml";

const maxCommandOutputBytes = 16 * 1024 * 1024;

export type CommandExecutionResult = {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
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

/**
 * Executes a subprocess without shell interpolation and rejects spawn errors or signal exits.
 */
export function runCommand(
  command: string,
  args: readonly string[],
  cwd: string,
): CommandExecutionResult {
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
  if (result.status === null) {
    throw new Error(
      `Command ${command} ${args.join(" ")} exited without status or signal`,
    );
  }
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/**
 * Executes a subprocess and returns stdout, failing with full diagnostics on non-zero exit.
 */
export function runCommandOk(
  command: string,
  args: readonly string[],
  cwd: string,
): string {
  const result = runCommand(command, args, cwd);
  assert.equal(
    result.status,
    0,
    `Expected ${command} ${args.join(" ")} to exit 0, got ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  return result.stdout;
}

/**
 * Executes a subprocess returning raw stdout bytes, failing on spawn error, signal, or non-zero exit.
 */
export function runCommandBufferOk(
  command: string,
  args: readonly string[],
  cwd: string,
): Buffer {
  const result = spawnSync(command, [...args], {
    cwd,
    env: cleanSubprocessEnv(),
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
      `Command ${command} ${args.join(" ")} terminated by signal ${result.signal}`,
    );
  }
  assert.equal(
    result.status,
    0,
    `Expected ${command} ${args.join(" ")} to exit 0, got ${String(result.status)}\nstderr:\n${result.stderr.toString("utf8")}`,
  );
  return result.stdout;
}

/**
 * Resolves a local tool binary from a package's `node_modules/.bin` directory.
 */
export function resolvePackageBin(packageDir: string, binName: string): string {
  const candidate = path.join(packageDir, "node_modules", ".bin", binName);
  assert.ok(
    existsSync(candidate),
    `Expected local binary "${binName}" at ${candidate}`,
  );
  return candidate;
}

/**
 * Packs a package directory into a tarball inside `destDir` using `pnpm pack`.
 */
export function packPackageTarball(
  packageDir: string,
  destDir: string,
): string {
  const packStdout = runCommandOk(
    "pnpm",
    ["pack", "--pack-destination", destDir],
    packageDir,
  ).trim();
  const tarballPath = packStdout.split(/\r?\n/u).at(-1)!;
  assert.ok(existsSync(tarballPath), `Packed tarball missing: ${tarballPath}`);
  return tarballPath;
}

/**
 * Installs a packed tarball into an isolated consumer directory with strict engine checking.
 */
export function installTarballInConsumer(
  consumerDir: string,
  tarballPath: string,
): { readonly binPath: string } {
  mkdirSync(consumerDir, { recursive: true });
  writeFileSync(
    path.join(consumerDir, "package.json"),
    JSON.stringify({
      name: "out-of-repo-scaffold-consumer",
      private: true,
      type: "module",
    }),
  );
  runCommandOk(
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
  return {
    binPath: path.join(consumerDir, "node_modules", ".bin", "scaffold"),
  };
}

/**
 * Compiles a consumer TypeScript fixture strictly with `skipLibCheck: false` and no author aliases.
 */
export function typecheckConsumer(
  consumerDir: string,
  sourceCode: string,
  tscBin: string,
): void {
  const tsconfigPath = path.join(consumerDir, "tsconfig.consumer.json");
  const entryPath = path.join(consumerDir, "verify-types.ts");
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
          types: [],
        },
        include: ["./verify-types.ts"],
      },
      null,
      2,
    ),
  );
  writeFileSync(entryPath, sourceCode, "utf8");
  runCommandOk(
    tscBin,
    ["-p", tsconfigPath, "--noEmit", "--pretty", "false"],
    consumerDir,
  );
}

/**
 * Lists all files beneath `dir` as sorted POSIX paths relative to `baseDir`.
 */
export function collectFilesRecursively(dir: string, baseDir = dir): string[] {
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

/**
 * Collects the sorted unique reference source directories owned by a root, singletons, and presets.
 */
export function collectReferencedSourceDirs(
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

/**
 * Extracts package directories from template paths and fails on files outside those directories.
 */
export function collectTemplatePackageDirs(
  entries: readonly string[],
  prefix = "",
): string[] {
  const manifestSuffix = "/package.json";
  const policyPath = `${prefix}workspace-policy.json`;
  const dirs = new Set<string>();

  for (const entry of entries) {
    if (
      entry.startsWith(prefix) &&
      entry.endsWith(manifestSuffix) &&
      entry !== policyPath
    ) {
      dirs.add(entry.slice(prefix.length, -manifestSuffix.length));
    }
  }

  for (const entry of entries) {
    if (
      !entry.startsWith(prefix) ||
      entry === prefix ||
      entry === policyPath ||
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

type WorkspacePolicyFields = {
  readonly catalog?: Readonly<Record<string, string>>;
  readonly catalogs?: Readonly<
    Record<string, Readonly<Record<string, string>>>
  >;
  readonly overrides?: Readonly<Record<string, string>>;
};

function assertCleanPolicyEntries(
  policy: WorkspacePolicyFields,
  label: string,
): void {
  const catalog = policy.catalog ?? {};
  const catalogs = policy.catalogs ?? {};
  const overrides = policy.overrides ?? {};

  assert.equal(
    Object.hasOwn(catalogs, "default"),
    false,
    `${label} must not contain a default mirror catalog`,
  );
  assert.equal(
    Object.hasOwn(catalog, "@boringparts/template"),
    false,
    `${label} catalog must not include host dependency @boringparts/template`,
  );

  for (const [dep, spec] of Object.entries(catalog)) {
    assert.equal(
      spec.startsWith("file:"),
      false,
      `${label} catalog "${dep}" leaked local file: path "${spec}"`,
    );
  }
  for (const [catalogName, entries] of Object.entries(catalogs)) {
    assert.equal(
      Object.hasOwn(entries, "@boringparts/template"),
      false,
      `${label} catalogs.${catalogName} must not include host dependency @boringparts/template`,
    );
    for (const [dep, spec] of Object.entries(entries)) {
      assert.equal(
        spec.startsWith("file:"),
        false,
        `${label} catalogs.${catalogName} "${dep}" leaked local file: path "${spec}"`,
      );
    }
  }
  for (const [dep, spec] of Object.entries(overrides)) {
    assert.equal(
      spec.startsWith("file:"),
      false,
      `${label} overrides "${dep}" leaked local file: path "${spec}"`,
    );
  }
}

/**
 * Verifies a parsed `workspace-policy.json` object has no host dependency or `file:` leaks.
 */
export function assertCleanWorkspacePolicy(
  policy: WorkspacePolicyFields,
  label: string,
): void {
  assertCleanPolicyEntries(policy, label);
}

/**
 * Parses a generated `pnpm-workspace.yaml` and verifies it has no host dependency or `file:` leaks.
 */
export function assertCleanGeneratedWorkspaceYaml(
  yamlText: string,
  label: string,
): void {
  const parsed = parseYaml(yamlText) as WorkspacePolicyFields | null;
  assert.ok(parsed !== null && typeof parsed === "object", `${label} invalid`);
  assertCleanPolicyEntries(parsed, label);
}
