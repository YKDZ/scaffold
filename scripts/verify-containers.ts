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

const maxCapturedOutputBytes = 64 * 1024;

function appendTailBuffer(
  existing: Buffer,
  chunk: Buffer,
  maxBytes = maxCapturedOutputBytes,
): Buffer {
  if (chunk.length >= maxBytes) {
    return Buffer.from(chunk.subarray(chunk.length - maxBytes));
  }
  const combined =
    existing.length + chunk.length <= maxBytes
      ? Buffer.concat([existing, chunk])
      : Buffer.concat([
          existing.subarray(existing.length + chunk.length - maxBytes),
          chunk,
        ]);
  return combined;
}

function isDiagnosticArtifact(cleanRel: string): boolean {
  if (
    diagnosticSubpaths.some(
      (marker) => cleanRel === marker || cleanRel.endsWith(`/${marker}`),
    )
  ) {
    return true;
  }
  const base = path.posix.basename(cleanRel);
  if (base.startsWith("pnpm-debug.log") || base.startsWith("npm-debug.log")) {
    return true;
  }
  return (
    cleanRel.includes(".turbo/") &&
    (base.endsWith(".log") || cleanRel.includes(".turbo/logs/"))
  );
}

type ResourceKind = "container" | "volume" | "path";

interface CleanupFailure {
  readonly kind: ResourceKind;
  readonly id: string;
  readonly message: string;
}

interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

class CommandError extends Error {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;

  constructor(
    message: string,
    details: {
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly stdout: string;
      readonly stderr: string;
      readonly timedOut: boolean;
    },
  ) {
    super(message);
    this.name = "CommandError";
    this.code = details.code;
    this.signal = details.signal;
    this.stdout = details.stdout;
    this.stderr = details.stderr;
    this.timedOut = details.timedOut;
  }
}

function isMissingResourceError(
  kind: "container" | "volume",
  error: unknown,
): boolean {
  if (!(error instanceof CommandError) || error.timedOut || error.code === 0) {
    return false;
  }
  const combined = `${error.stderr}\n${error.stdout}`;
  if (kind === "container") {
    return /\bno such container\b/iu.test(combined);
  }
  return (
    /\bno such volume\b/iu.test(combined) ||
    /\bvolume\b.*\bnot found\b/iu.test(combined)
  );
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  return JSON.stringify(error) ?? typeof error;
}

function runCommand(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
  },
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? cleanSubprocessEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, options.timeoutMs);
    const finish = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (error === undefined) {
        resolve({ stdout, stderr });
      } else {
        reject(error);
      }
    };
    child.once("error", (error) => finish(error));
    child.once("close", (code, signal) => {
      if (code === 0 && !timedOut) {
        finish();
        return;
      }
      const detail = timedOut
        ? `timed out after ${String(options.timeoutMs)}ms`
        : code === null
          ? `signal ${String(signal)}`
          : `exit code ${String(code)}`;
      const stderrSummary = stderr.trim();
      finish(
        new CommandError(
          `Command "${command} ${args.join(" ")}" failed (${detail})${stderrSummary.length > 0 ? `: ${stderrSummary}` : ""}`,
          { code, signal, stdout, stderr, timedOut },
        ),
      );
    });
  });
}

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

const verifyLabelPrefix = "com.ykdz.scaffold.verify=";

interface CleanupManifest {
  readonly version: 1;
  readonly scenarioId: string;
  readonly idLabel: string;
  readonly containerIds: readonly string[];
  readonly ownedVolumes: readonly string[];
  readonly ownedPaths: readonly string[];
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function writeCleanupManifest(
  manifestPath: string,
  manifest: CleanupManifest,
): void {
  mkdirSync(path.dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

function readCleanupManifest(manifestPath: string): CleanupManifest {
  const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!isRecord(parsed) || parsed.version !== 1) {
    throw new Error(`Invalid cleanup manifest format: ${manifestPath}`);
  }
  const { scenarioId, idLabel, containerIds, ownedVolumes, ownedPaths } =
    parsed;
  if (
    typeof scenarioId !== "string" ||
    scenarioId.length === 0 ||
    typeof idLabel !== "string" ||
    !idLabel.startsWith(verifyLabelPrefix) ||
    idLabel.length <= verifyLabelPrefix.length ||
    !isStringArray(containerIds) ||
    !isStringArray(ownedVolumes) ||
    !isStringArray(ownedPaths)
  ) {
    throw new Error(`Invalid cleanup manifest fields: ${manifestPath}`);
  }
  return {
    version: 1,
    scenarioId,
    idLabel,
    containerIds,
    ownedVolumes,
    ownedPaths,
  };
}

function cleanupRetryCommand(manifestPath: string): string {
  return `node --conditions=source scripts/verify-containers.ts --cleanup-manifest ${manifestPath}`;
}

async function cleanupOwnedResources(options: {
  readonly manifest: CleanupManifest;
  readonly manifestPath: string;
  readonly cwd: string;
}): Promise<readonly CleanupFailure[]> {
  const cleanupFailures: CleanupFailure[] = [];
  const targetContainers = new Set<string>(options.manifest.containerIds);

  try {
    const listed = await runCommand(
      "docker",
      ["ps", "-aq", "--filter", `label=${options.manifest.idLabel}`],
      { cwd: options.cwd, timeoutMs: 30_000 },
    );
    for (const id of listed.stdout.trim().split(/\s+/u).filter(Boolean)) {
      targetContainers.add(id);
    }
  } catch (error) {
    cleanupFailures.push({
      kind: "container",
      id: `label=${options.manifest.idLabel}`,
      message: formatErrorMessage(error),
    });
  }

  for (const targetContainerId of targetContainers) {
    try {
      await runCommand("docker", ["rm", "-f", "-v", targetContainerId], {
        cwd: options.cwd,
        timeoutMs: 30_000,
      });
    } catch (error) {
      if (!isMissingResourceError("container", error)) {
        cleanupFailures.push({
          kind: "container",
          id: targetContainerId,
          message: formatErrorMessage(error),
        });
      }
    }
  }

  for (const volume of options.manifest.ownedVolumes) {
    try {
      await runCommand("docker", ["volume", "rm", "-f", volume], {
        cwd: options.cwd,
        timeoutMs: 30_000,
      });
    } catch (error) {
      if (!isMissingResourceError("volume", error)) {
        cleanupFailures.push({
          kind: "volume",
          id: volume,
          message: formatErrorMessage(error),
        });
      }
    }
  }

  for (const ownedPath of options.manifest.ownedPaths) {
    try {
      rmSync(ownedPath, { recursive: true, force: true });
    } catch (error) {
      cleanupFailures.push({
        kind: "path",
        id: ownedPath,
        message: formatErrorMessage(error),
      });
    }
  }

  if (cleanupFailures.length === 0) {
    try {
      rmSync(options.manifestPath, { force: true });
    } catch (error) {
      cleanupFailures.push({
        kind: "path",
        id: options.manifestPath,
        message: formatErrorMessage(error),
      });
    }
  }

  return cleanupFailures;
}

function formatCleanupError(
  scenarioId: string,
  failures: readonly CleanupFailure[],
  manifestPath: string,
): Error {
  const leftoverSummary = failures
    .map((failure) => `  - ${failure.kind} ${failure.id}: ${failure.message}`)
    .join("\n");
  return new Error(
    `Resource cleanup failed for ${scenarioId}. Leftover resources:\n${leftoverSummary}\nRetry cleanup with:\n  ${cleanupRetryCommand(manifestPath)}`,
  );
}

function runStreaming(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly signal?: AbortSignal;
  },
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(
        options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error(String(options.signal.reason ?? "Aborted")),
      );
      return;
    }

    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? cleanSubprocessEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdoutTail: Buffer = Buffer.alloc(0);
    let stderrTail: Buffer = Buffer.alloc(0);
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let abortReason: unknown;

    const cleanupSignal = (): void => {
      if (options.signal !== undefined) {
        options.signal.removeEventListener("abort", onAbort);
      }
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const finish = (error?: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupSignal();
      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    };

    const onAbort = (): void => {
      abortReason = options.signal?.reason ?? new Error("Operation aborted");
      if (!child.killed) {
        child.kill("SIGTERM");
      }
      killTimer = setTimeout(() => {
        if (!child.killed) {
          child.kill("SIGKILL");
        }
        finish(
          abortReason instanceof Error
            ? abortReason
            : new Error(formatErrorMessage(abortReason)),
        );
      }, 3_000);
      killTimer.unref();
    };

    if (options.signal !== undefined) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (chunk: Buffer) => {
      process.stdout.write(chunk);
      stdoutTail = appendTailBuffer(stdoutTail, chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
      stderrTail = appendTailBuffer(stderrTail, chunk);
    });
    child.once("error", (error) => finish(error));
    child.once("close", (code, signal) => {
      if (abortReason !== undefined) {
        const message = formatErrorMessage(abortReason);
        finish(
          new CommandError(
            `Command "${command} ${args.join(" ")}" aborted (${message})`,
            {
              code,
              signal,
              stdout: stdoutTail.toString("utf8"),
              stderr: stderrTail.toString("utf8"),
              timedOut: false,
            },
          ),
        );
        return;
      }
      if (code === 0) {
        finish();
        return;
      }
      const detail =
        code === null
          ? `signal ${String(signal)}`
          : `exit code ${String(code)}`;
      finish(
        new CommandError(
          `Command "${command} ${args.join(" ")}" failed (${detail})`,
          {
            code,
            signal,
            stdout: stdoutTail.toString("utf8"),
            stderr: stderrTail.toString("utf8"),
            timedOut: false,
          },
        ),
      );
    });
  });
}

type ParsedCliArgs =
  | { readonly action: "list" }
  | { readonly action: "list-preset-json" }
  | { readonly action: "cleanup"; readonly manifestPath: string }
  | {
      readonly action: "run";
      readonly selectedIds: readonly string[];
      readonly diagnosticsDir?: string;
      readonly keepResources: boolean;
    };

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  let listScenarios = false;
  let listPresetJson = false;
  let keepResources = false;
  let cleanupManifestPath: string | undefined;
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
    if (arg === "--keep-resources") {
      keepResources = true;
      continue;
    }
    if (arg === "--cleanup-manifest" || arg.startsWith("--cleanup-manifest=")) {
      const value =
        arg === "--cleanup-manifest"
          ? args[++index]
          : arg.slice("--cleanup-manifest=".length);
      if (value === undefined || value.length === 0) {
        throw new Error("--cleanup-manifest requires a manifest file path");
      }
      cleanupManifestPath = path.resolve(value);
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
  if (cleanupManifestPath !== undefined) {
    if (
      listScenarios ||
      listPresetJson ||
      keepResources ||
      selectedIds.length > 0
    ) {
      throw new Error(
        "--cleanup-manifest cannot be combined with listing, --keep-resources, or scenario selection flags",
      );
    }
    return { action: "cleanup", manifestPath: cleanupManifestPath };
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
    keepResources,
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
  signal?: AbortSignal,
): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await operation();
      return;
    } catch (error) {
      if (signal?.aborted || attempt >= maxAttempts) {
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
  readonly extraOwnedPaths?: readonly string[];
  readonly diagnosticsDir?: string;
  readonly keepResources: boolean;
  readonly signal?: AbortSignal;
}): Promise<{ readonly retainedManifestPath?: string }> {
  const uniqueId = `scaffold-verify-${options.scenarioId}-${randomUUID().slice(0, 8)}`;
  const idLabel = `${verifyLabelPrefix}${uniqueId}`;
  const containerWorkspaceFolder = containerWorkspaceFolderFor(
    options.projectDir,
  );
  const workspaceVolume = `${uniqueId}-workspace`;
  const ownedVolumes = new Set<string>([workspaceVolume]);

  const sessionTempDir = mkdtempSync(
    path.join(tmpdir(), `scaffold-dc-${options.scenarioId}-`),
  );
  const ownedPaths = [sessionTempDir, ...(options.extraOwnedPaths ?? [])];
  const manifestPath = path.join(
    tmpdir(),
    `scaffold-verify-manifest-${uniqueId}.json`,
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
  let currentStage = "devcontainer up";
  let primaryError: unknown;
  let hasPrimaryError = false;
  let cleanupError: Error | undefined;
  const diagnosticsErrors: string[] = [];
  let savedDiagnosticsDir: string | undefined;
  let retainedManifestPath: string | undefined;

  const currentManifest = (): CleanupManifest => ({
    version: 1,
    scenarioId: options.scenarioId,
    idLabel,
    containerIds: containerId === undefined ? [] : [containerId],
    ownedVolumes: [...ownedVolumes],
    ownedPaths,
  });

  // Record ownership before launching container resources so interrupted runs remain retryable.
  writeCleanupManifest(manifestPath, currentManifest());

  try {
    await runWithTransientRetry(
      `devcontainer up (${options.scenarioId})`,
      () =>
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
          {
            cwd: options.projectDir,
            env: devcontainerEnv,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          },
        ),
      3,
      options.signal,
    );

    currentStage = "container lookup";
    const listedContainers = await runCommand(
      "docker",
      ["ps", "-aq", "--filter", `label=${idLabel}`],
      { cwd: options.projectDir, timeoutMs: 30_000 },
    );
    const containerIds = listedContainers.stdout
      .trim()
      .split(/\s+/u)
      .filter(Boolean);
    containerId = containerIds[0];
    if (containerId === undefined) {
      throw new Error(
        `devcontainer up succeeded for ${options.scenarioId} but no container matched label ${idLabel}`,
      );
    }
    writeCleanupManifest(manifestPath, currentManifest());

    currentStage = "docker cp workspace";
    // Copy workspace files into the named Docker volume mounted inside the container.
    await runStreaming(
      "docker",
      [
        "cp",
        `${options.projectDir}/.`,
        `${containerId}:${containerWorkspaceFolder}/`,
      ],
      {
        cwd: options.projectDir,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );

    for (const copy of options.extraContainerCopies ?? []) {
      currentStage = `docker cp extra (${copy.containerTargetPath})`;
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
        {
          cwd: options.projectDir,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      await runStreaming(
        "docker",
        [
          "cp",
          copy.hostSourcePath,
          `${containerId}:${copy.containerTargetPath}`,
        ],
        {
          cwd: options.projectDir,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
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
        {
          cwd: options.projectDir,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
      );
    }

    currentStage = "git config safe.directory";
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
      {
        cwd: options.projectDir,
        env: devcontainerEnv,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );

    for (const [cmd, ...cmdArgs] of options.commands) {
      currentStage = `${cmd} ${cmdArgs.join(" ")}`;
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
        {
          cwd: options.projectDir,
          env: devcontainerEnv,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
      );
    }
  } catch (error) {
    primaryError = error;
    hasPrimaryError = true;
    const collected = await collectContainerDiagnostics({
      scenarioId: options.scenarioId,
      stage: currentStage,
      error,
      idLabel,
      ownedVolumes: [...ownedVolumes],
      containerId,
      containerWorkspaceFolder,
      diagnosticsRootDir: options.diagnosticsDir,
      cwd: options.projectDir,
    });
    containerId = collected.containerId;
    savedDiagnosticsDir = collected.targetDir;
    diagnosticsErrors.push(...collected.errors);
    try {
      writeCleanupManifest(manifestPath, currentManifest());
    } catch (manifestError) {
      diagnosticsErrors.push(
        `Failed to update cleanup manifest: ${formatErrorMessage(manifestError)}`,
      );
    }
  } finally {
    if (options.keepResources) {
      retainedManifestPath = manifestPath;
      const retainedSummary = [
        `Resources retained for debugging (${options.scenarioId}):`,
        `  - container label: ${idLabel}${containerId === undefined ? "" : ` (container: ${containerId})`}`,
        ...[...ownedVolumes].map((volume) => `  - volume: ${volume}`),
        ...ownedPaths.map((ownedPath) => `  - path: ${ownedPath}`),
        `Clean up later with:\n  ${cleanupRetryCommand(manifestPath)}`,
      ].join("\n");
      console.log(retainedSummary);
    } else {
      const cleanupFailures = await cleanupOwnedResources({
        manifest: currentManifest(),
        manifestPath,
        cwd: process.cwd(),
      });
      if (cleanupFailures.length > 0) {
        cleanupError = formatCleanupError(
          options.scenarioId,
          cleanupFailures,
          manifestPath,
        );
      }
    }
  }

  const diagnosticsNote = [
    savedDiagnosticsDir === undefined
      ? undefined
      : `Diagnostics saved to: ${savedDiagnosticsDir}`,
    diagnosticsErrors.length === 0
      ? undefined
      : `Diagnostics collection errors:\n${diagnosticsErrors.map((entry) => `  - ${entry}`).join("\n")}`,
  ]
    .filter((entry): entry is string => entry !== undefined)
    .join("\n");

  if (hasPrimaryError && cleanupError !== undefined) {
    throw new AggregateError(
      [primaryError, cleanupError],
      [
        `Scenario "${options.scenarioId}" failed during stage "${currentStage}" AND resource cleanup failed.`,
        `Product failure (stage "${currentStage}"): ${formatErrorMessage(primaryError)}`,
        diagnosticsNote || undefined,
        cleanupError.message,
      ]
        .filter((entry): entry is string => entry !== undefined)
        .join("\n"),
    );
  }
  if (cleanupError !== undefined) {
    throw cleanupError;
  }
  if (hasPrimaryError) {
    if (diagnosticsNote.length > 0) {
      throw new Error(
        [
          `Scenario "${options.scenarioId}" failed during stage "${currentStage}": ${formatErrorMessage(primaryError)}`,
          diagnosticsNote,
          retainedManifestPath === undefined
            ? undefined
            : `Resources retained for debugging. Clean up later with:\n  ${cleanupRetryCommand(retainedManifestPath)}`,
        ]
          .filter((entry): entry is string => entry !== undefined)
          .join("\n"),
        { cause: primaryError },
      );
    }
    throw primaryError;
  }
  return retainedManifestPath === undefined ? {} : { retainedManifestPath };
}

async function collectContainerDiagnostics(options: {
  readonly scenarioId: string;
  readonly stage: string;
  readonly error: unknown;
  readonly idLabel: string;
  readonly ownedVolumes: readonly string[];
  readonly containerId: string | undefined;
  readonly containerWorkspaceFolder: string;
  readonly diagnosticsRootDir: string | undefined;
  readonly cwd: string;
}): Promise<{
  readonly containerId: string | undefined;
  readonly targetDir: string | undefined;
  readonly errors: readonly string[];
}> {
  const errors: string[] = [];
  let containerId = options.containerId;
  let targetDir: string | undefined;

  try {
    targetDir =
      options.diagnosticsRootDir === undefined
        ? mkdtempSync(
            path.join(
              tmpdir(),
              `scaffold-verify-diagnostics-${options.scenarioId}-`,
            ),
          )
        : path.join(options.diagnosticsRootDir, options.scenarioId);
    mkdirSync(targetDir, { recursive: true });
  } catch (error) {
    errors.push(
      `Failed to prepare diagnostics directory: ${formatErrorMessage(error)}`,
    );
    targetDir = undefined;
  }

  if (containerId === undefined) {
    try {
      const listed = await runCommand(
        "docker",
        ["ps", "-aq", "--filter", `label=${options.idLabel}`],
        { cwd: options.cwd, timeoutMs: 15_000 },
      );
      containerId = listed.stdout.trim().split(/\s+/u).filter(Boolean)[0];
    } catch (error) {
      errors.push(
        `Failed to query container for diagnostics (${options.idLabel}): ${formatErrorMessage(error)}`,
      );
    }
  }

  if (targetDir !== undefined && options.error instanceof CommandError) {
    const commandOutput = [
      options.error.stdout.length > 0
        ? `--- stdout ---\n${options.error.stdout}`
        : undefined,
      options.error.stderr.length > 0
        ? `--- stderr ---\n${options.error.stderr}`
        : undefined,
    ]
      .filter((entry): entry is string => entry !== undefined)
      .join("\n");
    if (commandOutput.length > 0) {
      try {
        writeFileSync(
          path.join(targetDir, "command-output.log"),
          commandOutput,
          "utf8",
        );
      } catch (error) {
        errors.push(
          `Failed to write command-output.log: ${formatErrorMessage(error)}`,
        );
      }
    }
  }

  if (containerId !== undefined && targetDir !== undefined) {
    try {
      const logs = await runCommand("docker", ["logs", containerId], {
        cwd: options.cwd,
        timeoutMs: 15_000,
      });
      const combined = [logs.stdout.trimEnd(), logs.stderr.trimEnd()]
        .filter((entry) => entry.length > 0)
        .join("\n");
      writeFileSync(
        path.join(targetDir, "container.log"),
        `${combined}\n`,
        "utf8",
      );
    } catch (error) {
      errors.push(
        `Failed to capture docker logs for ${containerId}: ${formatErrorMessage(error)}`,
      );
    }

    try {
      const inspect = await runCommand(
        "docker",
        ["inspect", "--format", "{{json .State}}", containerId],
        { cwd: options.cwd, timeoutMs: 15_000 },
      );
      writeFileSync(
        path.join(targetDir, "container-inspect.json"),
        `${inspect.stdout.trim()}\n`,
        "utf8",
      );
    } catch (error) {
      errors.push(
        `Failed to inspect container state for ${containerId}: ${formatErrorMessage(error)}`,
      );
    }

    try {
      const found = await runCommand(
        "docker",
        [
          "exec",
          containerId,
          "sh",
          "-c",
          'cd "$1" && find . -maxdepth 4 \\( -name test-results -o -name playwright-report -o -path "*/.vitest/attachments" -o -name "pnpm-debug.log*" -o -name "npm-debug.log*" -o -path "*/.turbo/*.log" -o -path "*/.turbo/logs/*" \\)',
          "_",
          options.containerWorkspaceFolder,
        ],
        { cwd: options.cwd, timeoutMs: 15_000 },
      );
      const matches = found.stdout.trim().split(/\r?\n/u).filter(Boolean);

      for (const rel of matches) {
        const cleanRel = rel.replace(/^\.\//u, "");
        if (!isDiagnosticArtifact(cleanRel)) {
          continue;
        }
        const dest = path.join(targetDir, cleanRel);
        try {
          mkdirSync(path.dirname(dest), { recursive: true });
          await runCommand(
            "docker",
            [
              "cp",
              `${containerId}:${options.containerWorkspaceFolder}/${cleanRel}`,
              dest,
            ],
            { cwd: options.cwd, timeoutMs: 30_000 },
          );
        } catch (error) {
          errors.push(
            `Failed to copy diagnostic artifact "${cleanRel}" from ${containerId}: ${formatErrorMessage(error)}`,
          );
        }
      }
    } catch (error) {
      errors.push(
        `Failed to discover diagnostic artifacts in ${containerId}: ${formatErrorMessage(error)}`,
      );
    }
  }

  if (targetDir !== undefined) {
    try {
      writeFileSync(
        path.join(targetDir, "failure.json"),
        `${JSON.stringify(
          {
            scenarioId: options.scenarioId,
            stage: options.stage,
            error: formatErrorMessage(options.error),
            timestamp: new Date().toISOString(),
            idLabel: options.idLabel,
            containerId: containerId ?? null,
            ownedVolumes: options.ownedVolumes,
            diagnosticsErrors: errors,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
    } catch (error) {
      errors.push(`Failed to write failure.json: ${formatErrorMessage(error)}`);
    }
  }

  return { containerId, targetDir, errors };
}

type PreparedPackagedScaffold = {
  readonly scaffoldBin: string;
  readonly consumerDir: string;
  readonly presetScenarios: readonly PresetScenario[];
};

async function preparePackagedScaffold(
  workspaceRoot: string,
  workDir: string,
  verbose: boolean,
): Promise<PreparedPackagedScaffold> {
  if (verbose) {
    console.log("==> Ensuring @ykdz/scaffold build is current via Turbo");
  }
  const turboArgs = [
    "run",
    "@ykdz/scaffold#build",
    "--output-logs=errors-only",
  ];
  // Always delegate freshness and input-hash caching to Turbo instead of trusting pre-existing dist/ files.
  if (process.platform === "win32") {
    await runCommand("pnpm", ["exec", "turbo", ...turboArgs], {
      cwd: workspaceRoot,
    });
  } else {
    await runCommand(resolveExecutable("turbo", workspaceRoot), turboArgs, {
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
  readonly keepResources: boolean;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const workDir = mkdtempSync(
    path.join(tmpdir(), `scaffold-scenario-${options.scenario.id}-`),
  );
  let enteredDevcontainer = false;
  let primaryError: unknown;
  let hasPrimaryError = false;
  let workDirCleanupError: Error | undefined;
  try {
    const projectDir = path.join(workDir, options.scenario.id);

    console.log(`\n==> [${options.scenario.id}] Running scaffold init`);
    await runStreaming(
      options.scaffoldBin,
      ["init", projectDir, ...options.scenario.args],
      {
        cwd: workDir,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );

    console.log(
      `==> [${options.scenario.id}] Starting devcontainer & running pnpm fix + check:full`,
    );
    enteredDevcontainer = true;
    const outcome = await runInsideDevcontainer({
      scenarioId: options.scenario.id,
      projectDir,
      devcontainerBin: options.devcontainerBin,
      extraOwnedPaths: [workDir],
      keepResources: options.keepResources,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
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
    if (outcome.retainedManifestPath !== undefined) {
      console.log(
        `==> [${options.scenario.id}] PASSED (resources retained for debugging)`,
      );
    } else {
      console.log(`==> [${options.scenario.id}] PASSED`);
    }
  } catch (error) {
    primaryError = error;
    hasPrimaryError = true;
  } finally {
    if (!enteredDevcontainer) {
      if (options.keepResources) {
        console.log(`Retained scenario workspace for debugging: ${workDir}`);
      } else {
        try {
          rmSync(workDir, { recursive: true, force: true });
        } catch (error) {
          workDirCleanupError = new Error(
            `Failed to remove scenario workspace ${workDir}: ${formatErrorMessage(error)}`,
          );
        }
      }
    }
  }
  if (hasPrimaryError && workDirCleanupError !== undefined) {
    throw new AggregateError(
      [primaryError, workDirCleanupError],
      `${formatErrorMessage(primaryError)}\n${workDirCleanupError.message}`,
    );
  }
  if (workDirCleanupError !== undefined) {
    throw workDirCleanupError;
  }
  if (hasPrimaryError) {
    throw primaryError;
  }
}

async function runRepoSmokeScenario(options: {
  readonly workspaceRoot: string;
  readonly devcontainerBin: string;
  readonly diagnosticsDir?: string;
  readonly keepResources: boolean;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const workDir = mkdtempSync(path.join(tmpdir(), "scaffold-repo-smoke-"));
  let enteredDevcontainer = false;
  let primaryError: unknown;
  let hasPrimaryError = false;
  let workDirCleanupError: Error | undefined;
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
    enteredDevcontainer = true;
    const outcome = await runInsideDevcontainer({
      scenarioId: repoSmokeScenario.id,
      projectDir: snapshotDir,
      devcontainerBin: options.devcontainerBin,
      extraContainerCopies,
      extraOwnedPaths: [workDir],
      keepResources: options.keepResources,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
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
    if (outcome.retainedManifestPath !== undefined) {
      console.log(
        "==> [repo-devcontainer] PASSED (resources retained for debugging)",
      );
    } else {
      console.log("==> [repo-devcontainer] PASSED");
    }
  } catch (error) {
    primaryError = error;
    hasPrimaryError = true;
  } finally {
    if (!enteredDevcontainer) {
      if (options.keepResources) {
        console.log(
          `Retained repository smoke workspace for debugging: ${workDir}`,
        );
      } else {
        try {
          rmSync(workDir, { recursive: true, force: true });
        } catch (error) {
          workDirCleanupError = new Error(
            `Failed to remove repository smoke workspace ${workDir}: ${formatErrorMessage(error)}`,
          );
        }
      }
    }
  }
  if (hasPrimaryError && workDirCleanupError !== undefined) {
    throw new AggregateError(
      [primaryError, workDirCleanupError],
      `${formatErrorMessage(primaryError)}\n${workDirCleanupError.message}`,
    );
  }
  if (workDirCleanupError !== undefined) {
    throw workDirCleanupError;
  }
  if (hasPrimaryError) {
    throw primaryError;
  }
}

async function main(): Promise<void> {
  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(
      "Usage: verify-containers.ts [--list-scenarios] [--list-preset-scenarios-json] [--scenario <id>] [--repo-smoke] [--diagnostics-dir <dir>] [--keep-resources] [--cleanup-manifest <path>]",
    );
    process.exitCode = 2;
    return;
  }

  const workspaceRoot = process.cwd();
  if (parsed.action === "cleanup") {
    const manifest = readCleanupManifest(parsed.manifestPath);
    const cleanupFailures = await cleanupOwnedResources({
      manifest,
      manifestPath: parsed.manifestPath,
      cwd: workspaceRoot,
    });
    if (cleanupFailures.length > 0) {
      throw formatCleanupError(
        manifest.scenarioId,
        cleanupFailures,
        parsed.manifestPath,
      );
    }
    console.log(
      `==> [${manifest.scenarioId}] Cleanup complete for manifest ${parsed.manifestPath}`,
    );
    return;
  }

  const devcontainerBin = resolveExecutable("devcontainer", workspaceRoot);
  const repoSmokeOnly =
    parsed.action === "run" &&
    parsed.selectedIds.length > 0 &&
    parsed.selectedIds.every((id) => id === repoSmokeScenario.id);

  const packWorkDir = repoSmokeOnly
    ? undefined
    : mkdtempSync(path.join(tmpdir(), "scaffold-verify-pack-"));

  const abortController = new AbortController();
  const forwardedSignals = ["SIGINT", "SIGTERM"] as const;
  const signalHandlers = new Map<NodeJS.Signals, () => void>();
  for (const signal of forwardedSignals) {
    const handler = (): void => {
      abortController.abort(new Error(`Received ${signal}`));
    };
    signalHandlers.set(signal, handler);
    process.once(signal, handler);
  }

  let primaryError: unknown;
  let hasPrimaryError = false;
  let packCleanupError: Error | undefined;

  try {
    const prepared =
      packWorkDir === undefined
        ? undefined
        : await preparePackagedScaffold(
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
          keepResources: parsed.keepResources,
          signal: abortController.signal,
          ...(parsed.diagnosticsDir === undefined
            ? {}
            : { diagnosticsDir: parsed.diagnosticsDir }),
        });
      } else {
        await runPresetScenario({
          scenario,
          scaffoldBin: prepared!.scaffoldBin,
          devcontainerBin,
          keepResources: parsed.keepResources,
          signal: abortController.signal,
          ...(parsed.diagnosticsDir === undefined
            ? {}
            : { diagnosticsDir: parsed.diagnosticsDir }),
        });
      }
    }
  } catch (error) {
    primaryError = error;
    hasPrimaryError = true;
  } finally {
    for (const signal of forwardedSignals) {
      const handler = signalHandlers.get(signal);
      if (handler !== undefined) {
        process.removeListener(signal, handler);
      }
    }
    if (packWorkDir !== undefined) {
      try {
        rmSync(packWorkDir, { recursive: true, force: true });
      } catch (error) {
        packCleanupError = new Error(
          `Failed to remove pack temp directory ${packWorkDir}: ${formatErrorMessage(error)}`,
        );
      }
    }
  }
  if (hasPrimaryError && packCleanupError !== undefined) {
    throw new AggregateError(
      [primaryError, packCleanupError],
      `${formatErrorMessage(primaryError)}\n${packCleanupError.message}`,
    );
  }
  if (packCleanupError !== undefined) {
    throw packCleanupError;
  }
  if (hasPrimaryError) {
    throw primaryError;
  }
}

try {
  await main();
} catch (error) {
  console.error(formatErrorMessage(error));
  process.exitCode = 1;
}
