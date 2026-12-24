import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const publicRegistryUrl = "https://registry.npmjs.org/";
const scaffoldPackageName = "@ykdz/scaffold";
const stableDistTag = "latest";
const targetAppPresets = ["vue-app", "vue-hono-app", "vike-app"] as const;
const maxCapturedOutputBytes = 64 * 1024;
const defaultCommandTimeoutMs = 5 * 60 * 1000;
const registryCommandTimeoutMs = 60 * 1000;
const stableSemverPattern =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\+[0-9A-Za-z.-]+)?$/u;

const strippedEnvKeys = new Set([
  "init_cwd",
  "npm_command",
  "pnpm_script_src_dir",
  "npm_config_registry",
  "pnpm_config_registry",
  "npm_config_frozen_lockfile",
  "pnpm_config_frozen_lockfile",
  "npm_config_prefer_frozen_lockfile",
  "pnpm_config_prefer_frozen_lockfile",
  "npm_config_lockfile",
  "pnpm_config_lockfile",
  "npm_config_verify_deps_before_run",
  "pnpm_config_verify_deps_before_run",
  "npm_config_ignore_scripts",
  "pnpm_config_ignore_scripts",
  "npm_config_offline",
  "pnpm_config_offline",
  "npm_config_prefer_offline",
  "pnpm_config_prefer_offline",
  "npm_config_workspace_root",
  "pnpm_config_workspace_root",
  "npm_config_recursive",
  "pnpm_config_recursive",
  "npm_config_filter",
  "pnpm_config_filter",
  "npm_config_save_exact",
  "pnpm_config_save_exact",
  "npm_config_minimum_release_age",
  "pnpm_config_minimum_release_age",
  "npm_config_minimum_release_age_strict",
  "pnpm_config_minimum_release_age_strict",
  "npm_config_node_linker",
  "pnpm_config_node_linker",
]);

type RunStage = "resolve-cli" | "install-cli";
type ScenarioStage = "init" | "install" | "build";
type ReachedStage = RunStage | ScenarioStage;

interface CommandResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly spawnError: string | null;
}

interface StageRecord {
  readonly stage: ScenarioStage;
  readonly status: "passed" | "failed";
  readonly durationMs: number;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly command: readonly string[];
}

interface GeneratedToolchain {
  readonly packageManager: string | null;
  readonly devEnginesRuntime: string | null;
  readonly effectivePnpmVersion: string | null;
}

interface ScenarioReport {
  readonly preset: string;
  readonly status: "passed" | "failed" | "skipped";
  readonly reachedStage: ReachedStage;
  readonly failedStage: ScenarioStage | null;
  readonly durationMs: number;
  readonly generatedToolchain: GeneratedToolchain;
  readonly stages: readonly StageRecord[];
  readonly lockfilePath: string | null;
  readonly resolvedVersionsPath: string | null;
  readonly resolvedPackageCount: number | null;
  readonly diagnosticsPath: string | null;
  readonly error: string | null;
  readonly cleanupError: string | null;
}

interface RunReport {
  readonly schemaVersion: 1;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly status: "passed" | "failed";
  readonly registry: string;
  readonly packageName: string;
  readonly distTag: string;
  readonly cliVersion: string | null;
  readonly failedStage: RunStage | null;
  readonly error: string | null;
  readonly diagnosticsPath: string | null;
  readonly tools: {
    readonly nodeVersion: string;
    readonly runnerPnpmVersion: string | null;
  };
  readonly cleanupErrors: readonly string[];
  readonly scenarios: readonly ScenarioReport[];
}

function appendTailBuffer(
  existing: Buffer,
  chunk: Buffer,
  maxBytes = maxCapturedOutputBytes,
): Buffer {
  if (chunk.length >= maxBytes) {
    return Buffer.from(chunk.subarray(chunk.length - maxBytes));
  }
  return existing.length + chunk.length <= maxBytes
    ? Buffer.concat([existing, chunk])
    : Buffer.concat([
        existing.subarray(existing.length + chunk.length - maxBytes),
        chunk,
      ]);
}

function createIsolatedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const lowerKey = key.toLowerCase();
    if (
      value === undefined ||
      lowerKey.startsWith("npm_package_") ||
      lowerKey.startsWith("npm_lifecycle_") ||
      strippedEnvKeys.has(lowerKey)
    ) {
      continue;
    }
    env[key] = value;
  }
  return env;
}

function runCommand(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  },
): Promise<CommandResult> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? defaultCommandTimeoutMs;
  return new Promise((resolvePromise) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout: Buffer = Buffer.alloc(0);
    let stderr: Buffer = Buffer.alloc(0);
    let timedOut = false;
    let settled = false;
    let spawnError: string | null = null;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);

    const finalize = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
    ) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        exitCode,
        signal,
        timedOut,
        stdout: stdout.toString("utf8"),
        stderr: stderr.toString("utf8"),
        durationMs: Date.now() - startedAt,
        spawnError,
      });
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdout = appendTailBuffer(stdout, chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = appendTailBuffer(stderr, chunk);
    });
    child.once("error", (error) => {
      spawnError = error.message;
      finalize(null, null);
    });
    child.once("close", (exitCode, signal) => {
      finalize(exitCode, signal);
    });
  });
}

function parseLockfilePackages(content: string): Record<string, string[]> {
  const versionsByName = new Map<string, Set<string>>();
  let inPackages = false;

  for (const rawLine of content.split(/\r?\n/u)) {
    if (!inPackages) {
      if (/^packages:\s*$/u.test(rawLine)) {
        inPackages = true;
      }
      continue;
    }
    if (rawLine.length === 0) {
      continue;
    }
    if (/^\S/u.test(rawLine)) {
      // pnpm 12 writes multi-document lockfiles (packageManagerDependencies first, workspace deps after `---`).
      inPackages = false;
      continue;
    }
    const match = /^ {2}(?:'([^']+)'|"([^"]+)"|([^:\s]+)):\s*$/u.exec(rawLine);
    if (match === null) {
      continue;
    }
    const rawKey = match[1] ?? match[2] ?? match[3];
    if (rawKey === undefined) {
      continue;
    }
    const keyWithoutPeers = rawKey.split("(", 1)[0] ?? rawKey;
    const separatorIndex = keyWithoutPeers.lastIndexOf("@");
    if (separatorIndex <= 0 || separatorIndex === keyWithoutPeers.length - 1) {
      continue;
    }
    const packageName = keyWithoutPeers.slice(0, separatorIndex);
    const version = keyWithoutPeers.slice(separatorIndex + 1);
    const existing = versionsByName.get(packageName);
    if (existing !== undefined) {
      existing.add(version);
    } else {
      versionsByName.set(packageName, new Set([version]));
    }
  }

  const sorted: Record<string, string[]> = {};
  for (const name of [...versionsByName.keys()].toSorted((left, right) =>
    left.localeCompare(right),
  )) {
    sorted[name] = [...(versionsByName.get(name) ?? [])].toSorted(
      (left, right) => left.localeCompare(right),
    );
  }
  return sorted;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readGeneratedToolchain(
  appDir: string,
): Pick<GeneratedToolchain, "packageManager" | "devEnginesRuntime"> {
  const packageJsonPath = path.join(appDir, "package.json");
  if (!existsSync(packageJsonPath)) {
    return { packageManager: null, devEnginesRuntime: null };
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(packageJsonPath, "utf8"));
    if (!isRecord(parsed)) {
      return { packageManager: null, devEnginesRuntime: null };
    }
    const devEngines = isRecord(parsed.devEngines)
      ? parsed.devEngines
      : undefined;
    const runtime =
      devEngines !== undefined && isRecord(devEngines.runtime)
        ? devEngines.runtime
        : undefined;
    return {
      packageManager:
        typeof parsed.packageManager === "string"
          ? parsed.packageManager
          : null,
      devEnginesRuntime:
        runtime !== undefined && typeof runtime.version === "string"
          ? runtime.version
          : null,
    };
  } catch {
    return { packageManager: null, devEnginesRuntime: null };
  }
}

function commandSucceeded(result: CommandResult): boolean {
  return (
    result.spawnError === null && !result.timedOut && result.exitCode === 0
  );
}

function formatCommandFailure(label: string, result: CommandResult): string {
  if (result.spawnError !== null) {
    return `${label} failed to start: ${result.spawnError}`;
  }
  if (result.timedOut) {
    return `${label} timed out after ${String(result.durationMs)}ms`;
  }
  if (result.signal !== null) {
    return `${label} terminated by signal ${result.signal}`;
  }
  return `${label} exited with code ${String(result.exitCode)}`;
}

function formatDiagnostics(
  stage: string,
  command: readonly string[],
  result: CommandResult,
): string {
  const sections = [
    `Stage: ${stage}`,
    `Command: ${command.join(" ")}`,
    `Exit code: ${result.exitCode === null ? "null" : String(result.exitCode)}`,
    `Signal: ${result.signal ?? "none"}`,
    `Timed out: ${String(result.timedOut)}`,
    `Duration ms: ${String(result.durationMs)}`,
  ];
  if (result.spawnError !== null) {
    sections.push(`Spawn error: ${result.spawnError}`);
  }
  if (result.stdout.trim().length > 0) {
    sections.push("--- stdout (tail) ---", result.stdout.trimEnd());
  }
  if (result.stderr.trim().length > 0) {
    sections.push("--- stderr (tail) ---", result.stderr.trimEnd());
  }
  return `${sections.join("\n")}\n`;
}

function captureLockfileArtifacts(
  appDir: string,
  reportDir: string,
  preset: string,
  cliVersion: string,
): {
  readonly lockfilePath: string | null;
  readonly resolvedVersionsPath: string | null;
  readonly resolvedPackageCount: number | null;
} {
  const sourceLockfile = path.join(appDir, "pnpm-lock.yaml");
  if (!existsSync(sourceLockfile)) {
    return {
      lockfilePath: null,
      resolvedVersionsPath: null,
      resolvedPackageCount: null,
    };
  }
  const scenarioReportDir = path.join(reportDir, "scenarios", preset);
  mkdirSync(scenarioReportDir, { recursive: true });
  const targetLockfile = path.join(scenarioReportDir, "pnpm-lock.yaml");
  copyFileSync(sourceLockfile, targetLockfile);

  const packages = parseLockfilePackages(readFileSync(sourceLockfile, "utf8"));
  const targetResolved = path.join(scenarioReportDir, "resolved-versions.json");
  writeFileSync(
    targetResolved,
    `${JSON.stringify({ cliVersion, preset, packages }, null, 2)}\n`,
    "utf8",
  );
  return {
    lockfilePath: path.posix.join("scenarios", preset, "pnpm-lock.yaml"),
    resolvedVersionsPath: path.posix.join(
      "scenarios",
      preset,
      "resolved-versions.json",
    ),
    resolvedPackageCount: Object.keys(packages).length,
  };
}

function writeDiagnosticsFile(
  reportDir: string,
  relativePath: string,
  content: string,
): string {
  const fullPath = path.join(reportDir, relativePath);
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
  return relativePath;
}

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

function parseCliArgs(argv: readonly string[]): {
  readonly help: boolean;
  readonly reportDir: string;
} {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  let reportDir: string | undefined;
  let help = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--report-dir") {
      const value = args[index + 1];
      if (value === undefined || value.length === 0) {
        throw new CliUsageError("--report-dir requires a non-empty path");
      }
      reportDir = path.resolve(value);
      index += 1;
      continue;
    }
    throw new CliUsageError(`Unknown option: ${String(arg)}`);
  }
  return {
    help,
    reportDir:
      help || reportDir !== undefined
        ? (reportDir ?? "")
        : mkdtempSync(path.join(os.tmpdir(), "scaffold-published-report-")),
  };
}

function createSkippedScenarios(
  stage: RunStage,
  reason: string,
): readonly ScenarioReport[] {
  return targetAppPresets.map((preset) => ({
    preset,
    status: "skipped",
    reachedStage: stage,
    failedStage: null,
    durationMs: 0,
    generatedToolchain: {
      packageManager: null,
      devEnginesRuntime: null,
      effectivePnpmVersion: null,
    },
    stages: [],
    lockfilePath: null,
    resolvedVersionsPath: null,
    resolvedPackageCount: null,
    diagnosticsPath: null,
    error: reason,
    cleanupError: null,
  }));
}

function verifyInstalledCli(
  cliInstallDir: string,
  expectedVersion: string,
): { readonly cliBin: string } | { readonly error: string } {
  const manifestPath = path.join(
    cliInstallDir,
    "node_modules",
    "@ykdz",
    "scaffold",
    "package.json",
  );
  if (!existsSync(manifestPath)) {
    return {
      error: `Installed manifest missing at ${manifestPath}`,
    };
  }
  let installedVersion: unknown;
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    installedVersion = isRecord(parsed) ? parsed.version : undefined;
  } catch (error) {
    return {
      error: `Failed to parse installed CLI manifest: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (installedVersion !== expectedVersion) {
    return {
      error: `Installed ${scaffoldPackageName} version mismatch: expected ${expectedVersion}, got ${String(installedVersion)}`,
    };
  }
  const cliBin = path.join(cliInstallDir, "node_modules", ".bin", "scaffold");
  if (!existsSync(cliBin)) {
    return {
      error: `Installed CLI binary missing at ${cliBin}`,
    };
  }
  return { cliBin };
}

async function runScenario(
  preset: (typeof targetAppPresets)[number],
  options: {
    readonly runTempRoot: string;
    readonly reportDir: string;
    readonly cliBin: string;
    readonly cliVersion: string;
    readonly env: NodeJS.ProcessEnv;
  },
): Promise<ScenarioReport> {
  const startedAt = Date.now();
  const scenarioTempRoot = path.join(options.runTempRoot, "scenarios", preset);
  const appDir = path.join(scenarioTempRoot, preset);
  mkdirSync(appDir, { recursive: true });

  const stages: StageRecord[] = [];
  let reachedStage: ScenarioStage = "init";
  let generatedToolchain: GeneratedToolchain = {
    packageManager: null,
    devEnginesRuntime: null,
    effectivePnpmVersion: null,
  };
  let lockfileArtifacts: {
    readonly lockfilePath: string | null;
    readonly resolvedVersionsPath: string | null;
    readonly resolvedPackageCount: number | null;
  } = {
    lockfilePath: null,
    resolvedVersionsPath: null,
    resolvedPackageCount: null,
  };
  let status: "passed" | "failed" = "passed";
  let failedStage: ScenarioStage | null = null;
  let failureError: string | null = null;
  let diagnosticsPath: string | null = null;
  let cleanupError: string | null = null;

  const failStage = (
    stage: ScenarioStage,
    command: readonly string[],
    result: CommandResult,
  ): void => {
    status = "failed";
    failedStage = stage;
    failureError = formatCommandFailure(stage, result);
    diagnosticsPath = writeDiagnosticsFile(
      options.reportDir,
      path.posix.join("scenarios", preset, "diagnostics.log"),
      formatDiagnostics(stage, command, result),
    );
  };

  try {
    const initArgs = ["init", appDir, "--preset", preset];
    const initCommand = [options.cliBin, ...initArgs];
    const initResult = await runCommand(options.cliBin, initArgs, {
      cwd: scenarioTempRoot,
      env: options.env,
    });
    const initPassed = commandSucceeded(initResult);
    stages.push({
      stage: "init",
      status: initPassed ? "passed" : "failed",
      durationMs: initResult.durationMs,
      exitCode: initResult.exitCode,
      signal: initResult.signal,
      timedOut: initResult.timedOut,
      command: initCommand,
    });
    if (!initPassed) {
      failStage("init", initCommand, initResult);
    } else {
      const declaredToolchain = readGeneratedToolchain(appDir);
      reachedStage = "install";
      const pnpmVersionResult = await runCommand("pnpm", ["--version"], {
        cwd: appDir,
        env: options.env,
        timeoutMs: registryCommandTimeoutMs,
      });
      generatedToolchain = {
        ...declaredToolchain,
        effectivePnpmVersion: commandSucceeded(pnpmVersionResult)
          ? pnpmVersionResult.stdout.trim()
          : null,
      };

      const installArgs = ["install"];
      const installCommand = ["pnpm", ...installArgs];
      const installResult = await runCommand("pnpm", installArgs, {
        cwd: appDir,
        env: options.env,
      });
      lockfileArtifacts = captureLockfileArtifacts(
        appDir,
        options.reportDir,
        preset,
        options.cliVersion,
      );
      const installPassed = commandSucceeded(installResult);
      stages.push({
        stage: "install",
        status: installPassed ? "passed" : "failed",
        durationMs: installResult.durationMs,
        exitCode: installResult.exitCode,
        signal: installResult.signal,
        timedOut: installResult.timedOut,
        command: installCommand,
      });
      if (!installPassed) {
        failStage("install", installCommand, installResult);
      } else {
        reachedStage = "build";
        const buildArgs = ["exec", "turbo", "run", "build"];
        const buildCommand = ["pnpm", ...buildArgs];
        const buildResult = await runCommand("pnpm", buildArgs, {
          cwd: appDir,
          env: options.env,
        });
        const buildPassed = commandSucceeded(buildResult);
        stages.push({
          stage: "build",
          status: buildPassed ? "passed" : "failed",
          durationMs: buildResult.durationMs,
          exitCode: buildResult.exitCode,
          signal: buildResult.signal,
          timedOut: buildResult.timedOut,
          command: buildCommand,
        });
        if (!buildPassed) {
          failStage("build", buildCommand, buildResult);
        }
      }
    }
  } catch (error) {
    status = "failed";
    failedStage = reachedStage;
    failureError = error instanceof Error ? error.message : String(error);
    diagnosticsPath = writeDiagnosticsFile(
      options.reportDir,
      path.posix.join("scenarios", preset, "diagnostics.log"),
      `Stage: ${reachedStage}\nUnexpected error: ${failureError}\n`,
    );
  } finally {
    try {
      rmSync(scenarioTempRoot, { recursive: true, force: true });
    } catch (error) {
      cleanupError = error instanceof Error ? error.message : String(error);
    }
    if (cleanupError !== null) {
      status = "failed";
      process.stderr.write(
        `Warning: failed to remove scenario temp dir ${scenarioTempRoot}: ${cleanupError}\n`,
      );
    }
  }

  return {
    preset,
    status,
    reachedStage,
    failedStage,
    durationMs: Date.now() - startedAt,
    generatedToolchain,
    stages,
    ...lockfileArtifacts,
    diagnosticsPath,
    error: failureError,
    cleanupError,
  };
}

async function run(): Promise<number> {
  const { help, reportDir } = parseCliArgs(process.argv.slice(2));
  if (help) {
    process.stdout.write(
      `Usage: verify-published-apps [--report-dir <dir>]\n\nVerify first-time install and build for ${targetAppPresets.join(", ")} using the latest stable ${scaffoldPackageName} published on npm.\n`,
    );
    return 0;
  }

  mkdirSync(reportDir, { recursive: true });
  const startedAtDate = new Date();
  const startedAtMs = startedAtDate.getTime();
  const env = createIsolatedEnv();
  const runTempRoot = mkdtempSync(
    path.join(os.tmpdir(), "scaffold-published-apps-"),
  );
  const cleanupErrors: string[] = [];

  let runnerPnpmVersion: string | null = null;
  let cliVersion: string | null = null;
  let runFailedStage: RunStage | null = null;
  let runError: string | null = null;
  let runDiagnosticsPath: string | null = null;
  let scenarios: readonly ScenarioReport[] = [];

  try {
    const runnerVersionResult = await runCommand("pnpm", ["--version"], {
      cwd: runTempRoot,
      env,
      timeoutMs: registryCommandTimeoutMs,
    });
    runnerPnpmVersion = commandSucceeded(runnerVersionResult)
      ? runnerVersionResult.stdout.trim()
      : null;

    const viewArgs = [
      "view",
      scaffoldPackageName,
      `dist-tags.${stableDistTag}`,
      `--registry=${publicRegistryUrl}`,
      "--json",
    ];
    const viewCommand = ["pnpm", ...viewArgs];
    const viewResult = await runCommand("pnpm", viewArgs, {
      cwd: runTempRoot,
      env,
      timeoutMs: registryCommandTimeoutMs,
    });
    if (!commandSucceeded(viewResult)) {
      runFailedStage = "resolve-cli";
      runError = formatCommandFailure("resolve-cli", viewResult);
      runDiagnosticsPath = writeDiagnosticsFile(
        reportDir,
        "diagnostics.log",
        formatDiagnostics("resolve-cli", viewCommand, viewResult),
      );
      scenarios = createSkippedScenarios(
        "resolve-cli",
        "Published CLI version could not be resolved",
      );
    } else {
      let parsedVersion: unknown;
      let parseError: string | null = null;
      try {
        parsedVersion = JSON.parse(viewResult.stdout.trim()) as unknown;
      } catch (error) {
        parseError = error instanceof Error ? error.message : String(error);
      }
      if (
        parseError !== null ||
        typeof parsedVersion !== "string" ||
        !stableSemverPattern.test(parsedVersion)
      ) {
        runFailedStage = "resolve-cli";
        runError =
          parseError !== null
            ? `Registry returned invalid JSON for resolve-cli: ${parseError}`
            : `Resolved CLI version is not a valid stable semver: ${String(parsedVersion)}`;
        runDiagnosticsPath = writeDiagnosticsFile(
          reportDir,
          "diagnostics.log",
          `Stage: resolve-cli\nError: ${runError}\n--- stdout (tail) ---\n${viewResult.stdout.trimEnd()}\n`,
        );
        scenarios = createSkippedScenarios(
          "resolve-cli",
          "Published CLI version could not be resolved",
        );
      } else {
        cliVersion = parsedVersion;
        const cliInstallDir = path.join(runTempRoot, "cli-install");
        mkdirSync(cliInstallDir, { recursive: true });
        writeFileSync(
          path.join(cliInstallDir, "package.json"),
          `${JSON.stringify({ name: "published-scaffold-runner", private: true }, null, 2)}\n`,
          "utf8",
        );
        const addArgs = [
          "add",
          "--save-exact",
          `${scaffoldPackageName}@${cliVersion}`,
          `--registry=${publicRegistryUrl}`,
        ];
        const addCommand = ["pnpm", ...addArgs];
        const addResult = await runCommand("pnpm", addArgs, {
          cwd: cliInstallDir,
          env,
        });
        if (!commandSucceeded(addResult)) {
          runFailedStage = "install-cli";
          runError = formatCommandFailure("install-cli", addResult);
          runDiagnosticsPath = writeDiagnosticsFile(
            reportDir,
            "diagnostics.log",
            formatDiagnostics("install-cli", addCommand, addResult),
          );
          scenarios = createSkippedScenarios(
            "install-cli",
            "Published CLI could not be installed",
          );
        } else {
          const verified = verifyInstalledCli(cliInstallDir, cliVersion);
          if ("error" in verified) {
            runFailedStage = "install-cli";
            runError = verified.error;
            runDiagnosticsPath = writeDiagnosticsFile(
              reportDir,
              "diagnostics.log",
              `Stage: install-cli\nError: ${verified.error}\n`,
            );
            scenarios = createSkippedScenarios(
              "install-cli",
              "Published CLI could not be verified after installation",
            );
          } else {
            const results: ScenarioReport[] = [];
            for (const preset of targetAppPresets) {
              results.push(
                await runScenario(preset, {
                  runTempRoot,
                  reportDir,
                  cliBin: verified.cliBin,
                  cliVersion,
                  env,
                }),
              );
            }
            scenarios = results;
          }
        }
      }
    }
  } finally {
    try {
      rmSync(runTempRoot, { recursive: true, force: true });
    } catch (error) {
      cleanupErrors.push(
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  const overallPassed =
    runFailedStage === null &&
    scenarios.length === targetAppPresets.length &&
    scenarios.every((scenario) => scenario.status === "passed") &&
    cleanupErrors.length === 0;
  const reportPath = path.join(reportDir, "report.json");
  const report: RunReport = {
    schemaVersion: 1,
    startedAt: startedAtDate.toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    status: overallPassed ? "passed" : "failed",
    registry: publicRegistryUrl,
    packageName: scaffoldPackageName,
    distTag: stableDistTag,
    cliVersion,
    failedStage: runFailedStage,
    error: overallPassed
      ? null
      : (runError ??
        (cleanupErrors.length > 0
          ? `Cleanup failed: ${cleanupErrors.join("; ")}`
          : "One or more published app build scenarios failed")),
    diagnosticsPath: runDiagnosticsPath,
    tools: {
      nodeVersion: process.version,
      runnerPnpmVersion,
    },
    cleanupErrors,
    scenarios,
  };
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  const targetLabel =
    cliVersion === null
      ? scaffoldPackageName
      : `${scaffoldPackageName}@${cliVersion}`;
  const header = overallPassed
    ? `Published app build check passed for ${targetLabel}.`
    : `Published app build check failed for ${targetLabel}${runFailedStage === null ? "" : ` at ${runFailedStage}`}${runError === null ? "" : `: ${runError}`}`;
  const summaryLines = scenarios.map(
    (scenario) =>
      `  - ${scenario.preset}: ${scenario.status} (stage: ${scenario.reachedStage}${scenario.error === null ? "" : `; ${scenario.error}`})`,
  );
  const cleanupLines = cleanupErrors.map(
    (message) => `  - cleanup error: ${message}`,
  );
  const stream = overallPassed ? process.stdout : process.stderr;
  stream.write(
    `${[header, ...summaryLines, ...cleanupLines, `Report: ${reportPath}`].join("\n")}\n`,
  );
  return overallPassed ? 0 : 1;
}

const mainFile = process.argv[1];
if (
  mainFile !== undefined &&
  pathToFileURL(path.resolve(mainFile)).href === import.meta.url
) {
  run().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = error instanceof CliUsageError ? 2 : 1;
    },
  );
}
