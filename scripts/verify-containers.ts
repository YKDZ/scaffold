import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

type PresetScenario = {
  readonly kind: "preset";
  readonly id: string;
  readonly args: readonly string[];
};

type RepoSmokeScenario = {
  readonly kind: "repo-smoke";
  readonly id: "repo-devcontainer";
};

type VerificationScenario = PresetScenario | RepoSmokeScenario;

type CompositeScenarioRule = {
  readonly id: string;
  readonly requiredPresets: readonly string[];
  readonly args: readonly string[];
};

type ExtraContainerCopy = {
  readonly hostSourcePath: string;
  readonly containerTargetPath: string;
};

const compositeScenarioRules: readonly CompositeScenarioRule[] = [
  {
    id: "vue-hono-fullstack",
    requiredPresets: ["vue-hono-app", "ts-lib", "node-lib"],
    args: [
      "--preset",
      "vue-hono-app",
      "--preset",
      "ts-lib:shared",
      "--preset",
      "node-lib:server-kit",
      "--link",
      "apps/web:packages/shared",
      "--link",
      "apps/api:packages/shared",
      "--link",
      "apps/api:packages/server-kit",
    ],
  },
  {
    id: "polyglot-cli",
    requiredPresets: ["ts-cli", "ts-lib", "rust-bin"],
    args: [
      "--preset",
      "ts-cli:tool",
      "--preset",
      "ts-lib:core",
      "--preset",
      "rust-bin:worker",
      "--link",
      "packages/tool:packages/core",
    ],
  },
];

const repoSmokeScenario: RepoSmokeScenario = {
  kind: "repo-smoke",
  id: "repo-devcontainer",
};

const diagnosticSubpaths = [
  "test-results",
  "playwright-report",
  ".vitest/attachments",
] as const;

function resolveExecutable(name: string, searchRoot: string): string {
  const candidate = path.join(searchRoot, "node_modules", ".bin", name);
  return existsSync(candidate) ? candidate : name;
}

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

function runCaptured(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env?: NodeJS.ProcessEnv;
  },
): string {
  return execFileSync(command, [...args], {
    cwd: options.cwd,
    env: options.env ?? cleanSubprocessEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function runStreaming(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env?: NodeJS.ProcessEnv;
  },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? cleanSubprocessEnv(),
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.once("error", (error) => reject(error));
    child.once("close", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(
        new Error(
          `Command "${command} ${args.join(" ")}" failed (${code === null ? `signal ${String(signal)}` : `exit code ${String(code)}`})`,
        ),
      );
    });
  });
}

type ParsedCliArgs =
  | { readonly action: "list" }
  | { readonly action: "list-preset-json" }
  | {
      readonly action: "run";
      readonly selectedIds: readonly string[];
      readonly diagnosticsDir?: string;
    };

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  let listScenarios = false;
  let listPresetJson = false;
  const selectedIds: string[] = [];
  let diagnosticsDir = process.env.SCAFFOLD_CONTAINER_DIAGNOSTICS_DIR;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--list-scenarios") {
      listScenarios = true;
      continue;
    }
    if (arg === "--list-preset-scenarios-json") {
      listPresetJson = true;
      continue;
    }
    if (arg === "--repo-smoke") {
      selectedIds.push(repoSmokeScenario.id);
      continue;
    }
    if (arg === "--scenario" || arg.startsWith("--scenario=")) {
      const value =
        arg === "--scenario" ? args[++index] : arg.slice("--scenario=".length);
      if (value === undefined || value.length === 0) {
        throw new Error("--scenario requires a scenario ID");
      }
      selectedIds.push(value);
      continue;
    }
    if (arg === "--diagnostics-dir" || arg.startsWith("--diagnostics-dir=")) {
      const value =
        arg === "--diagnostics-dir"
          ? args[++index]
          : arg.slice("--diagnostics-dir=".length);
      if (value === undefined || value.length === 0) {
        throw new Error("--diagnostics-dir requires a directory path");
      }
      diagnosticsDir = path.resolve(value);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  if (listScenarios && listPresetJson) {
    throw new Error(
      "Cannot combine --list-scenarios and --list-preset-scenarios-json",
    );
  }
  if (listScenarios) {
    return { action: "list" };
  }
  if (listPresetJson) {
    return { action: "list-preset-json" };
  }

  return {
    action: "run",
    selectedIds,
    ...(diagnosticsDir === undefined ? {} : { diagnosticsDir }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function runWithTransientRetry(
  label: string,
  operation: () => Promise<void>,
  maxAttempts = 3,
): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await operation();
      return;
    } catch (error) {
      if (attempt >= maxAttempts) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `Warning: ${label} failed on attempt ${String(attempt)}/${String(maxAttempts)} (${message}); retrying in 2s...`,
      );
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
}

function containerWorkspaceFolderFor(projectDir: string): string {
  return `/workspaces/${path.basename(projectDir)}`;
}

// Stage pre-release `file:../...` tarballs from the outer workspace at the matching relative location inside the container.
function collectExternalWorkspaceFileCopies(
  workspaceRoot: string,
  containerWorkspaceFolder: string,
): ExtraContainerCopy[] {
  const workspaceYamlPath = path.join(workspaceRoot, "pnpm-workspace.yaml");
  if (!existsSync(workspaceYamlPath)) {
    return [];
  }

  const content = readFileSync(workspaceYamlPath, "utf8");
  const copies: ExtraContainerCopy[] = [];
  const seen = new Set<string>();

  for (const match of content.matchAll(/file:(\.\.\/[^\s"'#]+)/gu)) {
    const rawRelPath = match[1];
    if (rawRelPath === undefined) {
      continue;
    }
    const normalizedRelPath = path.posix.normalize(
      rawRelPath.replaceAll("\\", "/"),
    );
    if (!normalizedRelPath.startsWith("../") || seen.has(normalizedRelPath)) {
      continue;
    }
    seen.add(normalizedRelPath);

    const hostSourcePath = path.resolve(workspaceRoot, normalizedRelPath);
    if (!existsSync(hostSourcePath)) {
      continue;
    }

    const containerTargetPath = path.posix.resolve(
      containerWorkspaceFolder,
      normalizedRelPath,
    );
    if (
      path.posix.relative(containerWorkspaceFolder, containerTargetPath) !==
      normalizedRelPath
    ) {
      throw new Error(
        `External file dependency "${rawRelPath}" escapes container root from ${containerWorkspaceFolder}`,
      );
    }

    copies.push({ hostSourcePath, containerTargetPath });
  }

  return copies;
}

async function runInsideDevcontainer(options: {
  readonly scenarioId: string;
  readonly projectDir: string;
  readonly devcontainerBin: string;
  readonly commands: readonly (readonly [string, ...string[]])[];
  readonly extraContainerCopies?: readonly ExtraContainerCopy[];
  readonly diagnosticsDir?: string;
}): Promise<void> {
  const uniqueId = `scaffold-verify-${options.scenarioId}-${randomUUID().slice(0, 8)}`;
  const idLabel = `com.ykdz.scaffold.verify=${uniqueId}`;
  const containerWorkspaceFolder = containerWorkspaceFolderFor(
    options.projectDir,
  );
  const workspaceVolume = `${uniqueId}-workspace`;
  const ownedVolumes = new Set<string>([workspaceVolume]);

  const sessionTempDir = mkdtempSync(
    path.join(tmpdir(), `scaffold-dc-${options.scenarioId}-`),
  );
  const devcontainerTmpDir = path.join(sessionTempDir, "dc-tmp");
  mkdirSync(devcontainerTmpDir, { recursive: true });

  const configPath = path.join(
    options.projectDir,
    ".devcontainer",
    "devcontainer.json",
  );
  const baseConfig = JSON.parse(readFileSync(configPath, "utf8")) as Record<
    string,
    unknown
  >;

  const baseMounts = Array.isArray(baseConfig.mounts) ? baseConfig.mounts : [];
  const overrideMounts = baseMounts.map((mount) => {
    if (
      isRecord(mount) &&
      mount.type === "volume" &&
      typeof mount.source === "string" &&
      mount.source.includes("${devcontainerId}")
    ) {
      const source = mount.source.replaceAll("${devcontainerId}", uniqueId);
      ownedVolumes.add(source);
      return { ...mount, source };
    }
    return mount;
  });

  // Always use a named Docker volume for workspaceMount + docker cp so Docker-outside-of-Docker
  // environments (where /tmp lives in container overlayfs) and bare CI runners behave identically.
  const overrideConfig = {
    ...baseConfig,
    workspaceMount: `type=volume,source=${workspaceVolume},target=${containerWorkspaceFolder}`,
    workspaceFolder: containerWorkspaceFolder,
    mounts: overrideMounts,
  };
  const overridePath = path.join(sessionTempDir, "override-devcontainer.json");
  writeFileSync(overridePath, `${JSON.stringify(overrideConfig, null, 2)}\n`);

  const devcontainerEnv: NodeJS.ProcessEnv = {
    ...process.env,
    TMPDIR: devcontainerTmpDir,
  };

  let containerId: string | undefined;

  try {
    await runWithTransientRetry(`devcontainer up (${options.scenarioId})`, () =>
      runStreaming(
        options.devcontainerBin,
        [
          "up",
          "--workspace-folder",
          options.projectDir,
          "--config",
          configPath,
          "--override-config",
          overridePath,
          "--no-lockfile",
          "--skip-post-create",
          "--id-label",
          idLabel,
        ],
        { cwd: options.projectDir, env: devcontainerEnv },
      ),
    );

    const containerIds = runCaptured(
      "docker",
      ["ps", "-aq", "--filter", `label=${idLabel}`],
      { cwd: options.projectDir },
    )
      .trim()
      .split(/\s+/u)
      .filter(Boolean);
    containerId = containerIds[0];
    if (containerId === undefined) {
      throw new Error(
        `devcontainer up succeeded for ${options.scenarioId} but no container matched label ${idLabel}`,
      );
    }

    // Copy workspace files into the named Docker volume mounted inside the container.
    await runStreaming(
      "docker",
      [
        "cp",
        `${options.projectDir}/.`,
        `${containerId}:${containerWorkspaceFolder}/`,
      ],
      { cwd: options.projectDir },
    );

    for (const copy of options.extraContainerCopies ?? []) {
      const parentDir = path.posix.dirname(copy.containerTargetPath);
      await runStreaming(
        "docker",
        [
          "exec",
          "-u",
          "0",
          containerId,
          "sh",
          "-c",
          'umask 022 && mkdir -p "$1"',
          "_",
          parentDir,
        ],
        { cwd: options.projectDir },
      );
      await runStreaming(
        "docker",
        [
          "cp",
          copy.hostSourcePath,
          `${containerId}:${copy.containerTargetPath}`,
        ],
        { cwd: options.projectDir },
      );
      await runStreaming(
        "docker",
        [
          "exec",
          "-u",
          "0",
          containerId,
          "chmod",
          "-R",
          "a+rX",
          copy.containerTargetPath,
        ],
        { cwd: options.projectDir },
      );
    }

    await runStreaming(
      options.devcontainerBin,
      [
        "exec",
        "--workspace-folder",
        options.projectDir,
        "--config",
        configPath,
        "--override-config",
        overridePath,
        "--id-label",
        idLabel,
        "git",
        "config",
        "--global",
        "--add",
        "safe.directory",
        containerWorkspaceFolder,
      ],
      { cwd: options.projectDir, env: devcontainerEnv },
    );

    for (const [cmd, ...cmdArgs] of options.commands) {
      await runStreaming(
        options.devcontainerBin,
        [
          "exec",
          "--workspace-folder",
          options.projectDir,
          "--config",
          configPath,
          "--override-config",
          overridePath,
          "--id-label",
          idLabel,
          cmd,
          ...cmdArgs,
        ],
        { cwd: options.projectDir, env: devcontainerEnv },
      );
    }
  } catch (error) {
    if (containerId !== undefined && options.diagnosticsDir !== undefined) {
      await collectContainerDiagnostics(
        containerId,
        containerWorkspaceFolder,
        path.join(options.diagnosticsDir, options.scenarioId),
        options.projectDir,
      );
    }
    throw error;
  } finally {
    const cleanupErrors: unknown[] = [];
    try {
      const containerIds = runCaptured(
        "docker",
        ["ps", "-aq", "--filter", `label=${idLabel}`],
        { cwd: sessionTempDir },
      )
        .trim()
        .split(/\s+/u)
        .filter(Boolean);
      if (containerIds.length > 0) {
        runCaptured("docker", ["rm", "-f", "-v", ...containerIds], {
          cwd: sessionTempDir,
        });
      }
    } catch (error) {
      cleanupErrors.push(error);
    }

    for (const volume of ownedVolumes) {
      try {
        runCaptured("docker", ["volume", "rm", "-f", volume], {
          cwd: sessionTempDir,
        });
      } catch (error) {
        cleanupErrors.push(error);
      }
    }

    rmSync(sessionTempDir, { recursive: true, force: true });

    if (cleanupErrors.length > 0) {
      console.error(
        `Warning: container cleanup encountered errors for ${options.scenarioId}:`,
        cleanupErrors,
      );
    }
  }
}

async function collectContainerDiagnostics(
  containerId: string,
  containerWorkspaceFolder: string,
  targetDir: string,
  cwd: string,
): Promise<void> {
  try {
    const matches = runCaptured(
      "docker",
      [
        "exec",
        containerId,
        "sh",
        "-c",
        `cd "${containerWorkspaceFolder}" && find . -maxdepth 4 \\( -name test-results -o -name playwright-report -o -path "*/.vitest/attachments" \\) 2>/dev/null || true`,
      ],
      { cwd },
    )
      .trim()
      .split(/\r?\n/u)
      .filter(Boolean);

    for (const rel of matches) {
      const cleanRel = rel.replace(/^\.\//u, "");
      if (
        !diagnosticSubpaths.some(
          (marker) => cleanRel === marker || cleanRel.endsWith(`/${marker}`),
        )
      ) {
        continue;
      }
      const dest = path.join(targetDir, cleanRel);
      mkdirSync(path.dirname(dest), { recursive: true });
      try {
        runCaptured(
          "docker",
          [
            "cp",
            `${containerId}:${containerWorkspaceFolder}/${cleanRel}`,
            dest,
          ],
          { cwd },
        );
      } catch {
        // Best-effort diagnostics copy.
      }
    }
  } catch {
    // Best-effort diagnostics discovery.
  }
}

type PreparedPackagedScaffold = {
  readonly scaffoldBin: string;
  readonly consumerDir: string;
  readonly presetScenarios: readonly PresetScenario[];
};

function preparePackagedScaffold(
  workspaceRoot: string,
  workDir: string,
  verbose: boolean,
): PreparedPackagedScaffold {
  const scaffoldPkgDir = path.join(workspaceRoot, "packages/scaffold");
  if (
    !existsSync(path.join(scaffoldPkgDir, "dist/cli.js")) ||
    !existsSync(path.join(scaffoldPkgDir, "templates/workspace-policy.json"))
  ) {
    if (verbose) {
      console.log("==> Building @ykdz/scaffold distribution");
    }
    runCaptured("pnpm", ["--filter", "@ykdz/scaffold", "run", "build"], {
      cwd: workspaceRoot,
    });
  }

  const packDir = path.join(workDir, "packed");
  const consumerDir = path.join(workDir, "consumer");
  mkdirSync(packDir, { recursive: true });
  mkdirSync(consumerDir, { recursive: true });

  const packOut = runCaptured(
    "pnpm",
    ["--filter", "@ykdz/scaffold", "pack", "--pack-destination", packDir],
    { cwd: workspaceRoot },
  ).trim();
  const tarballPath = packOut.split(/\r?\n/u).at(-1);
  if (tarballPath === undefined || !existsSync(tarballPath)) {
    throw new Error(`Failed to locate packed tarball: ${String(tarballPath)}`);
  }

  writeFileSync(
    path.join(consumerDir, "package.json"),
    JSON.stringify({
      name: "isolated-scaffold-verifier",
      private: true,
      type: "module",
    }),
  );

  if (verbose) {
    console.log("==> Installing packed @ykdz/scaffold into isolated consumer");
  }
  runCaptured(
    "npm",
    [
      "install",
      "--engine-strict",
      "--ignore-scripts=false",
      "--no-audit",
      "--no-fund",
      tarballPath,
    ],
    { cwd: consumerDir },
  );

  const scaffoldBin = path.join(consumerDir, "node_modules/.bin/scaffold");
  runCaptured(scaffoldBin, ["--version"], { cwd: consumerDir });
  runCaptured(scaffoldBin, ["--schema"], { cwd: consumerDir });

  const presetsPayload = JSON.parse(
    runCaptured(scaffoldBin, ["presets"], { cwd: consumerDir }),
  ) as {
    readonly data: {
      readonly presets: readonly { readonly name: string }[];
    };
  };
  const presetNames = presetsPayload.data.presets.map((preset) => preset.name);
  const availablePresets = new Set(presetNames);

  const singleScenarios: PresetScenario[] = presetNames.map((name) => ({
    kind: "preset",
    id: name,
    args: ["--preset", name],
  }));
  const compositeScenarios: PresetScenario[] = compositeScenarioRules
    .filter((rule) =>
      rule.requiredPresets.every((required) => availablePresets.has(required)),
    )
    .map((rule) => ({
      kind: "preset",
      id: rule.id,
      args: rule.args,
    }));

  return {
    scaffoldBin,
    consumerDir,
    presetScenarios: [...singleScenarios, ...compositeScenarios],
  };
}

// Initialized workspaces omit pnpm-lock.yaml, so record the clean Git baseline right after `pnpm install` generates it.
const initGitBaselineCommand: readonly [string, ...string[]] = [
  "sh",
  "-ec",
  'git init --quiet --initial-branch=main && git add --all && git -c user.name="Scaffold container check" -c user.email="scaffold-container-check@localhost" -c core.hooksPath=/dev/null -c commit.gpgsign=false commit --quiet --no-verify -m "Baseline after dependency installation"',
];

function assertCleanGitWorktreeCommand(
  stage: string,
): readonly [string, ...string[]] {
  return [
    "sh",
    "-ec",
    'status_output="$(git status --porcelain)"\nif [ -n "$status_output" ]; then\n  echo "Git working tree is not clean after $1:" >&2\n  git status --short >&2\n  git --no-pager diff --no-ext-diff >&2\n  exit 1\nfi',
    "_",
    stage,
  ];
}

async function runPresetScenario(options: {
  readonly scenario: PresetScenario;
  readonly scaffoldBin: string;
  readonly devcontainerBin: string;
  readonly diagnosticsDir?: string;
}): Promise<void> {
  const workDir = mkdtempSync(
    path.join(tmpdir(), `scaffold-scenario-${options.scenario.id}-`),
  );
  try {
    const projectDir = path.join(workDir, options.scenario.id);

    console.log(`\n==> [${options.scenario.id}] Running scaffold init`);
    await runStreaming(
      options.scaffoldBin,
      ["init", projectDir, ...options.scenario.args],
      { cwd: workDir },
    );

    console.log(
      `==> [${options.scenario.id}] Starting devcontainer & running pnpm fix + check:full`,
    );
    await runInsideDevcontainer({
      scenarioId: options.scenario.id,
      projectDir,
      devcontainerBin: options.devcontainerBin,
      commands: [
        ["pnpm", "install"],
        initGitBaselineCommand,
        ["pnpm", "run", "fix"],
        assertCleanGitWorktreeCommand("pnpm run fix"),
        ["pnpm", "run", "check:full"],
        assertCleanGitWorktreeCommand("pnpm run check:full"),
      ],
      ...(options.diagnosticsDir === undefined
        ? {}
        : { diagnosticsDir: options.diagnosticsDir }),
    });
    console.log(`==> [${options.scenario.id}] PASSED`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function runRepoSmokeScenario(options: {
  readonly workspaceRoot: string;
  readonly devcontainerBin: string;
  readonly diagnosticsDir?: string;
}): Promise<void> {
  const workDir = mkdtempSync(path.join(tmpdir(), "scaffold-repo-smoke-"));
  try {
    const snapshotDir = path.join(workDir, "scaffold");
    mkdirSync(snapshotDir, { recursive: true });

    console.log(
      "\n==> [repo-devcontainer] Snapshotting repository working tree",
    );
    const files = runCaptured(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { cwd: options.workspaceRoot },
    )
      .split("\0")
      .filter(Boolean);

    for (const file of new Set(files)) {
      if (file.startsWith(".changeset/packed/")) {
        continue;
      }
      const sourcePath = path.join(options.workspaceRoot, file);
      if (!existsSync(sourcePath)) {
        continue;
      }
      const destPath = path.join(snapshotDir, file);
      mkdirSync(path.dirname(destPath), { recursive: true });
      cpSync(sourcePath, destPath, { verbatimSymlinks: true });
    }

    runCaptured("git", ["init", "--quiet", "--initial-branch=main"], {
      cwd: snapshotDir,
    });
    runCaptured("git", ["add", "--all"], { cwd: snapshotDir });
    runCaptured(
      "git",
      [
        "-c",
        "user.name=Scaffold container check",
        "-c",
        "user.email=scaffold-container-check@localhost",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--quiet",
        "--no-verify",
        "-m",
        "Snapshot for repository devcontainer smoke check",
      ],
      { cwd: snapshotDir },
    );

    console.log(
      "==> [repo-devcontainer] Starting devcontainer & running pnpm fix + check",
    );
    const extraContainerCopies = collectExternalWorkspaceFileCopies(
      options.workspaceRoot,
      containerWorkspaceFolderFor(snapshotDir),
    );
    await runInsideDevcontainer({
      scenarioId: repoSmokeScenario.id,
      projectDir: snapshotDir,
      devcontainerBin: options.devcontainerBin,
      extraContainerCopies,
      commands: [
        ["pnpm", "install", "--frozen-lockfile"],
        ["pnpm", "run", "fix"],
        assertCleanGitWorktreeCommand("pnpm run fix"),
        ["pnpm", "run", "check"],
        assertCleanGitWorktreeCommand("pnpm run check"),
      ],
      ...(options.diagnosticsDir === undefined
        ? {}
        : { diagnosticsDir: options.diagnosticsDir }),
    });
    console.log("==> [repo-devcontainer] PASSED");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(
      "Usage: verify-containers.ts [--list-scenarios] [--list-preset-scenarios-json] [--scenario <id>] [--repo-smoke] [--diagnostics-dir <dir>]",
    );
    process.exitCode = 2;
    return;
  }

  const workspaceRoot = process.cwd();
  const devcontainerBin = resolveExecutable("devcontainer", workspaceRoot);
  const repoSmokeOnly =
    parsed.action === "run" &&
    parsed.selectedIds.length > 0 &&
    parsed.selectedIds.every((id) => id === repoSmokeScenario.id);

  const packWorkDir = repoSmokeOnly
    ? undefined
    : mkdtempSync(path.join(tmpdir(), "scaffold-verify-pack-"));

  try {
    const prepared =
      packWorkDir === undefined
        ? undefined
        : preparePackagedScaffold(
            workspaceRoot,
            packWorkDir,
            parsed.action === "run",
          );

    if (parsed.action === "list") {
      for (const scenario of [
        ...prepared!.presetScenarios,
        repoSmokeScenario,
      ]) {
        process.stdout.write(`${scenario.id}\n`);
      }
      return;
    }

    if (parsed.action === "list-preset-json") {
      process.stdout.write(
        `${JSON.stringify(prepared!.presetScenarios.map((s) => s.id))}\n`,
      );
      return;
    }

    const allScenarios: readonly VerificationScenario[] = repoSmokeOnly
      ? [repoSmokeScenario]
      : [...prepared!.presetScenarios, repoSmokeScenario];
    const scenariosById = new Map<string, VerificationScenario>(
      allScenarios.map((scenario) => [scenario.id, scenario]),
    );

    const scenariosToRun: VerificationScenario[] = [];
    if (parsed.selectedIds.length === 0) {
      scenariosToRun.push(...allScenarios);
    } else {
      const seen = new Set<string>();
      for (const id of parsed.selectedIds) {
        const scenario = scenariosById.get(id);
        if (scenario === undefined) {
          throw new Error(
            `Unknown scenario "${id}". Available scenarios: ${allScenarios.map((s) => s.id).join(", ")}`,
          );
        }
        if (!seen.has(id)) {
          seen.add(id);
          scenariosToRun.push(scenario);
        }
      }
    }

    for (const scenario of scenariosToRun) {
      if (scenario.kind === "repo-smoke") {
        await runRepoSmokeScenario({
          workspaceRoot,
          devcontainerBin,
          ...(parsed.diagnosticsDir === undefined
            ? {}
            : { diagnosticsDir: parsed.diagnosticsDir }),
        });
      } else {
        await runPresetScenario({
          scenario,
          scaffoldBin: prepared!.scaffoldBin,
          devcontainerBin,
          ...(parsed.diagnosticsDir === undefined
            ? {}
            : { diagnosticsDir: parsed.diagnosticsDir }),
        });
      }
    }
  } finally {
    if (packWorkDir !== undefined) {
      rmSync(packWorkDir, { recursive: true, force: true });
    }
  }
}

await main();
