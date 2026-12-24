import { spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const ignoredWorkspaceDirs = new Set([
  ".git",
  ".local",
  ".pnpm-store",
  ".turbo",
  ".vitest",
  "coverage",
  "dist",
  "node_modules",
  "playwright-report",
  "target",
  "test-results",
]);

function findWorkspaceRoot(startDir: string): string {
  let current = path.resolve(startDir);
  while (true) {
    if (existsSync(path.join(current, "pnpm-workspace.yaml"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error(`Could not locate pnpm-workspace.yaml above ${startDir}`);
    }
    current = parent;
  }
}

function findWorkspacePackagePath(
  workspaceRoot: string,
  packageName: string,
): string {
  const stack = [workspaceRoot];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || ignoredWorkspaceDirs.has(entry.name)) {
        continue;
      }
      const subDir = path.join(dir, entry.name);
      const manifestPath = path.join(subDir, "package.json");
      if (existsSync(manifestPath)) {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
          readonly name?: unknown;
        };
        if (manifest.name === packageName) {
          return path.relative(workspaceRoot, subDir).split(path.sep).join("/");
        }
      }
      stack.push(subDir);
    }
  }
  throw new Error(
    `Could not locate workspace package "${packageName}" under ${workspaceRoot}`,
  );
}

// Deployment check scripts run inside the deployment package (`pnpm --filter ... run check:deployment`),
// while `docker buildx build` uses the repository root as context so `turbo prune` sees every
// workspace package and BuildKit loads the sibling `Dockerfile.dockerignore` beside `dockerfilePath`.
const repositoryRoot = findWorkspaceRoot(import.meta.dirname);
const deploymentPackageRelativePath = path
  .relative(repositoryRoot, path.resolve(import.meta.dirname, ".."))
  .split(path.sep)
  .join("/");
const dockerfilePath = `${deploymentPackageRelativePath}/Dockerfile`;
const applicationPackageName = "@ykdz/reference-vike-web";
const applicationPackagePath = findWorkspacePackagePath(
  repositoryRoot,
  applicationPackageName,
);
const entrypointScriptPath = `${deploymentPackageRelativePath}/scripts/container-entrypoint.sh`;
const buildArguments = Object.entries({
  APPLICATION_PACKAGE_NAME: applicationPackageName,
  APPLICATION_PACKAGE_PATH: applicationPackagePath,
  DATABASE_PACKAGE_NAME: "@ykdz/reference-vike-db",
  MIGRATION_PACKAGE_NAME: "@ykdz/reference-vike-migrations",
  ENTRYPOINT_SCRIPT_PATH: entrypointScriptPath,
}).flatMap(([name, value]) => ["--build-arg", `${name}=${value}`]);
const uniqueId = `${process.pid}-${Date.now()}`;
const standaloneImage = `vike-deployment-check-standalone:${uniqueId}`;
const runtimeImage = `vike-deployment-check-runtime:${uniqueId}`;
const network = `vike-deployment-check-${uniqueId}`;
const containers = {
  standalone: `vike-deployment-check-standalone-${uniqueId}`,
  preparation: `vike-deployment-check-preparation-${uniqueId}`,
  runtime: `vike-deployment-check-runtime-${uniqueId}`,
  unprepared: `vike-deployment-check-unprepared-${uniqueId}`,
  legacy: `vike-deployment-check-legacy-${uniqueId}`,
} as const;
const volumes = {
  standalone: `vike-deployment-check-standalone-${uniqueId}`,
  prepared: `vike-deployment-check-prepared-${uniqueId}`,
  unprepared: `vike-deployment-check-unprepared-${uniqueId}`,
  legacy: `vike-deployment-check-legacy-${uniqueId}`,
} as const;
const abortController = new AbortController();
const forwardedSignals = ["SIGINT", "SIGTERM"] as const;
const signalHandlers = new Map<NodeJS.Signals, () => void>();
const defaultReadinessTimeoutMs = 60_000;
const resourcePrefix = "vike-deployment-check-";
const scriptFilePath = path.resolve(
  import.meta.dirname,
  "check-standalone-deployment.ts",
);
const manifestPath = path.join(
  tmpdir(),
  `vike-deployment-manifest-${uniqueId}.json`,
);
let currentPhase = "init";

interface CommandResult {
  readonly stderr: string;
  readonly stdout: string;
}

interface CommandOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly timeout: number;
}

type DeploymentMode =
  | "standalone"
  | "external-preparation"
  | "runtime"
  | "fresh-runtime"
  | "legacy-runtime";

type ParsedCliArgs =
  | { readonly action: "cleanup"; readonly manifestPath: string }
  | {
      readonly action: "run";
      readonly diagnosticsDir?: string;
      readonly keepResources: boolean;
    };

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  let keepResources = process.env.STANDALONE_DEPLOYMENT_KEEP_RESOURCES === "1";
  let diagnosticsDir = process.env.STANDALONE_DEPLOYMENT_DIAGNOSTICS_DIR;
  let cleanupManifestPath: string | undefined;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--keep-resources") {
      keepResources = true;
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
    throw new Error(`Unknown argument: ${arg}`);
  }

  if (cleanupManifestPath !== undefined) {
    if (keepResources) {
      throw new Error(
        "--cleanup-manifest cannot be combined with --keep-resources",
      );
    }
    return { action: "cleanup", manifestPath: cleanupManifestPath };
  }

  return {
    action: "run",
    keepResources,
    ...(diagnosticsDir === undefined ? {} : { diagnosticsDir }),
  };
}

async function deploymentPhase<T>(
  mode: DeploymentMode,
  phase: string,
  operation: () => Promise<T>,
): Promise<T> {
  currentPhase = `${mode}:${phase}`;
  try {
    return await operation();
  } catch (error: unknown) {
    throw new Error(`Deployment mode ${mode} failed during ${phase}.`, {
      cause: error,
    });
  }
}

function commandDisplay(command: string, args: readonly string[]): string {
  return [command, ...args].map((part) => JSON.stringify(part)).join(" ");
}

function runCommand(
  command: string,
  args: readonly string[],
  options: CommandOptions,
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      signal: options.signal,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let stdout = "";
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
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeout);
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error === undefined) {
        resolve({ stderr, stdout });
      } else {
        reject(Object.assign(error, { stderr, stdout }));
      }
    };
    child.once("error", (error) => finish(error));
    child.once("close", (code, signal) => {
      if (code === 0 && !timedOut) {
        finish();
        return;
      }
      finish(
        Object.assign(
          new Error(
            `${commandDisplay(command, args)} ${
              timedOut
                ? `timed out after ${options.timeout}ms`
                : `exited with code ${String(code)}${signal === null ? "" : ` from ${signal}`}`
            }\nstdout:\n${stdout}\nstderr:\n${stderr}`,
          ),
          { code, signal },
        ),
      );
    });
  });
}

function readinessTimeoutMs(): number {
  const configured = process.env.STANDALONE_DEPLOYMENT_READINESS_TIMEOUT_MS;
  if (configured === undefined) {
    return defaultReadinessTimeoutMs;
  }

  const timeout = Number(configured);
  if (!Number.isSafeInteger(timeout) || timeout <= 0) {
    throw new Error(
      "STANDALONE_DEPLOYMENT_READINESS_TIMEOUT_MS must be a positive integer",
    );
  }
  return timeout;
}

async function dockerWithTimeout(
  timeout: number,
  ...args: string[]
): Promise<string> {
  const { stdout } = await runCommand("docker", args, {
    cwd: repositoryRoot,
    signal: abortController.signal,
    timeout,
  });
  return stdout.trim();
}

async function docker(...args: string[]): Promise<string> {
  return dockerWithTimeout(1_200_000, ...args);
}

type ResourceKind = "container" | "volume" | "network" | "image";

interface OwnedResource {
  readonly kind: ResourceKind;
  readonly id: string;
}

interface CleanupFailure {
  readonly kind: ResourceKind | "path";
  readonly id: string;
  readonly message: string;
}

interface CleanupManifest {
  readonly version: 1;
  readonly uniqueId: string;
  readonly ownedResources: readonly OwnedResource[];
}

const ownedResources: OwnedResource[] = [];

function isResourceKind(value: unknown): value is ResourceKind {
  return (
    value === "container" ||
    value === "volume" ||
    value === "network" ||
    value === "image"
  );
}

function writeCleanupManifest(
  targetPath: string,
  manifest: CleanupManifest,
): void {
  mkdirSync(path.dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

function readCleanupManifest(targetPath: string): CleanupManifest {
  const parsed: unknown = JSON.parse(readFileSync(targetPath, "utf8"));
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("version" in parsed) ||
    parsed.version !== 1 ||
    !("uniqueId" in parsed) ||
    typeof parsed.uniqueId !== "string" ||
    parsed.uniqueId.length === 0 ||
    !("ownedResources" in parsed) ||
    !Array.isArray(parsed.ownedResources)
  ) {
    throw new Error(`Invalid cleanup manifest format: ${targetPath}`);
  }
  const resources: OwnedResource[] = [];
  for (const item of parsed.ownedResources) {
    if (
      typeof item !== "object" ||
      item === null ||
      !("kind" in item) ||
      !isResourceKind(item.kind) ||
      !("id" in item) ||
      typeof item.id !== "string" ||
      !item.id.startsWith(resourcePrefix)
    ) {
      throw new Error(`Invalid cleanup manifest resource entry: ${targetPath}`);
    }
    resources.push({ kind: item.kind, id: item.id });
  }
  return {
    version: 1,
    uniqueId: parsed.uniqueId,
    ownedResources: resources,
  };
}

function cleanupRetryCommand(targetPath: string): string {
  return `node --conditions=source ${scriptFilePath} --cleanup-manifest ${targetPath}`;
}

function trackOwnedResource(kind: ResourceKind, id: string): void {
  if (!ownedResources.some((entry) => entry.kind === kind && entry.id === id)) {
    ownedResources.push({ kind, id });
    writeCleanupManifest(manifestPath, {
      version: 1,
      uniqueId,
      ownedResources,
    });
  }
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    const parts = [error.message];
    let current: unknown = error.cause;
    let depth = 0;
    while (current !== undefined && depth < 5) {
      if (current instanceof Error) {
        parts.push(`caused by: ${current.message}`);
        current = current.cause;
      } else if (typeof current === "string") {
        parts.push(`caused by: ${current}`);
        current = undefined;
      } else {
        parts.push(`caused by: ${JSON.stringify(current) ?? typeof current}`);
        current = undefined;
      }
      depth += 1;
    }
    return parts.join(" | ");
  }
  if (typeof error === "string") {
    return error;
  }
  return JSON.stringify(error) ?? typeof error;
}

function isMissingResourceError(kind: ResourceKind, error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const code = "code" in error ? error.code : undefined;
  if (code === 0 || code === null || code === undefined) {
    return false;
  }
  const stderr =
    "stderr" in error && typeof error.stderr === "string" ? error.stderr : "";
  const stdout =
    "stdout" in error && typeof error.stdout === "string" ? error.stdout : "";
  const combined = `${stderr}\n${stdout}`;
  if (kind === "container") {
    return /\bno such container\b/iu.test(combined);
  }
  if (kind === "volume") {
    return (
      /\bno such volume\b/iu.test(combined) ||
      /\bvolume\b.*\bnot found\b/iu.test(combined)
    );
  }
  if (kind === "network") {
    return (
      /\bnetwork\b.*\bnot found\b/iu.test(combined) ||
      /\bno such network\b/iu.test(combined)
    );
  }
  return /\bno such image\b/iu.test(combined);
}

function cleanupArgsFor(resource: OwnedResource): string[] {
  if (resource.kind === "container") {
    return ["rm", "--force", resource.id];
  }
  if (resource.kind === "volume") {
    return ["volume", "rm", "--force", resource.id];
  }
  if (resource.kind === "network") {
    return ["network", "rm", resource.id];
  }
  return ["image", "rm", "--force", resource.id];
}

const cleanupOrder: readonly ResourceKind[] = [
  "container",
  "volume",
  "network",
  "image",
];

async function cleanup(
  resources: readonly OwnedResource[],
): Promise<readonly CleanupFailure[]> {
  const failures: CleanupFailure[] = [];

  for (const kind of cleanupOrder) {
    for (const resource of resources) {
      if (resource.kind !== kind) {
        continue;
      }
      try {
        await runCommand("docker", cleanupArgsFor(resource), {
          cwd: repositoryRoot,
          timeout: 30_000,
        });
      } catch (error) {
        if (!isMissingResourceError(resource.kind, error)) {
          failures.push({
            kind: resource.kind,
            id: resource.id,
            message: formatErrorMessage(error),
          });
        }
      }
    }
  }

  return failures;
}

async function containerLogs(container: string): Promise<string> {
  try {
    const { stderr, stdout } = await runCommand("docker", ["logs", container], {
      cwd: repositoryRoot,
      signal: AbortSignal.timeout(10_000),
      timeout: 10_000,
    });
    return [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
  } catch (error) {
    return `Container logs unavailable: ${String(error)}`;
  }
}

async function collectDeploymentDiagnostics(options: {
  readonly diagnosticsRootDir: string | undefined;
  readonly phase: string;
  readonly error: unknown;
  readonly resources: readonly OwnedResource[];
}): Promise<{
  readonly targetDir: string | undefined;
  readonly errors: readonly string[];
  readonly logsText: string;
}> {
  const errors: string[] = [];
  const logSections: string[] = [];
  let targetDir: string | undefined;

  try {
    targetDir =
      options.diagnosticsRootDir ??
      mkdtempSync(
        path.join(tmpdir(), `vike-deployment-diagnostics-${uniqueId}-`),
      );
    mkdirSync(targetDir, { recursive: true });
  } catch (error) {
    errors.push(
      `Failed to prepare diagnostics directory: ${formatErrorMessage(error)}`,
    );
    targetDir = undefined;
  }

  const ownedContainers = options.resources
    .filter((resource) => resource.kind === "container")
    .map((resource) => resource.id);

  for (const container of ownedContainers) {
    try {
      const { stderr, stdout } = await runCommand(
        "docker",
        ["logs", container],
        {
          cwd: repositoryRoot,
          signal: AbortSignal.timeout(10_000),
          timeout: 10_000,
        },
      );
      const combined = [stdout.trim(), stderr.trim()]
        .filter(Boolean)
        .join("\n");
      logSections.push(`${container} container logs:\n${combined}`);
      if (targetDir !== undefined) {
        const containerDir = path.join(targetDir, "containers");
        mkdirSync(containerDir, { recursive: true });
        writeFileSync(
          path.join(containerDir, `${container}.log`),
          `${combined}\n`,
          "utf8",
        );
      }
    } catch (error) {
      const msg = `Container logs unavailable for ${container}: ${formatErrorMessage(error)}`;
      errors.push(msg);
      logSections.push(`${container} container logs:\n${msg}`);
    }

    if (targetDir !== undefined) {
      try {
        const { stdout } = await runCommand(
          "docker",
          ["inspect", "--format={{json .State}}", container],
          {
            cwd: repositoryRoot,
            signal: AbortSignal.timeout(10_000),
            timeout: 10_000,
          },
        );
        const containerDir = path.join(targetDir, "containers");
        mkdirSync(containerDir, { recursive: true });
        writeFileSync(
          path.join(containerDir, `${container}.inspect.json`),
          `${stdout.trim()}\n`,
          "utf8",
        );
      } catch (error) {
        errors.push(
          `Container inspect unavailable for ${container}: ${formatErrorMessage(error)}`,
        );
      }
    }
  }

  if (targetDir !== undefined) {
    const appDir = path.join(repositoryRoot, applicationPackagePath);
    for (const artifact of ["test-results", "playwright-report"] as const) {
      const sourcePath = path.join(appDir, artifact);
      if (!existsSync(sourcePath)) {
        continue;
      }
      try {
        cpSync(sourcePath, path.join(targetDir, artifact), {
          recursive: true,
          force: true,
        });
      } catch (error) {
        errors.push(
          `Failed to copy Playwright artifact "${artifact}": ${formatErrorMessage(error)}`,
        );
      }
    }

    try {
      writeFileSync(
        path.join(targetDir, "failure.json"),
        `${JSON.stringify(
          {
            uniqueId,
            phase: options.phase,
            error: formatErrorMessage(options.error),
            timestamp: new Date().toISOString(),
            ownedResources: options.resources,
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

  return {
    targetDir,
    errors,
    logsText: logSections.join("\n"),
  };
}

async function dockerHostGatewayAddress(): Promise<string | undefined> {
  try {
    const routes = await readFile("/proc/net/route", "utf8");
    for (const line of routes.split("\n").slice(1)) {
      const [, destination, gateway] = line.trim().split(/\s+/u);
      if (
        destination !== "00000000" ||
        gateway === undefined ||
        gateway === "00000000"
      ) {
        continue;
      }
      const octets = gateway.match(/../gu)?.toReversed();
      if (octets === undefined) return undefined;
      return octets
        .map((octet) => String(Number.parseInt(octet, 16)))
        .join(".");
    }
  } catch {
    // /proc/net/route is Linux-specific. Local Docker-on-host runs still use
    // the loopback candidate below.
  }
  return undefined;
}

async function publishedBaseUrls(
  container: string,
): Promise<readonly string[]> {
  const portOutput = await dockerWithTimeout(
    10_000,
    "port",
    container,
    "3000/tcp",
  );
  const match = /:(\d+)$/u.exec(portOutput.split("\n")[0] ?? "");
  if (!match?.[1]) {
    throw new Error(
      `Could not determine the published web port: ${portOutput}`,
    );
  }
  const gateway = await dockerHostGatewayAddress();
  return [
    `http://127.0.0.1:${match[1]}`,
    gateway === undefined ? undefined : `http://${gateway}:${match[1]}`,
  ].filter((candidate): candidate is string => candidate !== undefined);
}

async function waitForReady(
  phase: "Standalone" | "Runtime",
  container: string,
  baseUrls: readonly string[],
): Promise<string> {
  const timeout = readinessTimeoutMs();
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const baseUrl of baseUrls) {
      try {
        const response = await fetch(baseUrl, {
          signal: AbortSignal.timeout(2_000),
        });
        if (response.ok) {
          return baseUrl;
        }
      } catch {
        // The container may still be starting the server, or this candidate may
        // not be reachable from the current Docker execution topology.
      }
    }

    const running = await dockerWithTimeout(
      5_000,
      "inspect",
      "--format={{.State.Running}}",
      container,
    );
    if (running !== "true") {
      throw new Error(
        `${phase} container exited before readiness.\n${await containerLogs(container)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  throw new Error(
    `${phase} container was not ready at ${baseUrls.join(", ")} within ${timeout}ms.\n${await containerLogs(container)}`,
  );
}

async function assertProcessIdentity(
  phase: "Standalone" | "Runtime",
  container: string,
): Promise<void> {
  await docker(
    "exec",
    container,
    "node",
    "--input-type=module",
    "--eval",
    `import { statSync } from "node:fs";
const expectedIdentity = 1001;
if (process.getuid() !== expectedIdentity || process.getgid() !== expectedIdentity) {
  throw new Error(\`${phase} process identity must be 1001:1001, received \${process.getuid()}:\${process.getgid()}\`);
}
const databaseStat = statSync(process.env.DATABASE_FILE);
if (databaseStat.uid !== expectedIdentity || databaseStat.gid !== expectedIdentity) {
  throw new Error(\`Database ownership must be 1001:1001, received \${databaseStat.uid}:\${databaseStat.gid}\`);
}`,
  );
}

async function assertEmptyDatabase(container: string): Promise<void> {
  await docker(
    "exec",
    container,
    "node",
    "--input-type=module",
    "--eval",
    `import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.env.DATABASE_FILE);
const row = db.prepare("select count(*) as count from todos").get();
if (row.count !== 0) throw new Error(\`Fresh deployment must contain zero TODOs, received \${row.count}\`);`,
  );
}

async function runPlaywright(baseUrl: string): Promise<void> {
  await runCommand(
    "pnpm",
    ["--filter", applicationPackageName, "run", "test:e2e"],
    {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        PLAYWRIGHT_EXTERNAL_BASE_URL: baseUrl,
      },
      signal: abortController.signal,
      timeout: 120_000,
    },
  );
}

async function assertPersistedTodoInVolume(
  label: "Standalone" | "Runtime",
  container: string,
  volume: string,
): Promise<void> {
  await dockerWithTimeout(30_000, "stop", "--time", "5", container);
  const persistedRow = await dockerWithTimeout(
    30_000,
    "run",
    "--rm",
    "--volume",
    `${volume}:/data`,
    runtimeImage,
    "node",
    "--input-type=module",
    "--eval",
    `import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.env.DATABASE_FILE, { readOnly: true });
const rows = db.prepare("select id, title, completed, created_at from todos order by id asc").all();
if (rows.length !== 1) {
  throw new Error(\`Expected exactly 1 persisted TODO in mounted volume, received \${rows.length}\`);
}
const row = rows[0];
if (typeof row.title !== "string" || !row.title.startsWith("Write generated project E2E test ")) {
  throw new Error(\`Unexpected persisted TODO title: \${JSON.stringify(row)}\`);
}
if (row.completed !== 0 || typeof row.created_at !== "string" || row.created_at.length === 0) {
  throw new Error(\`Unexpected persisted TODO row: \${JSON.stringify(row)}\`);
}
console.log(JSON.stringify(row));`,
  );
  console.log(
    `${label} volume persistence verified (${volume}): ${persistedRow}`,
  );
}

async function seedLegacyDatabaseVolume(volume: string): Promise<void> {
  await dockerWithTimeout(
    30_000,
    "run",
    "--rm",
    "--volume",
    `${volume}:/data`,
    runtimeImage,
    "node",
    "--input-type=module",
    "--eval",
    `import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.env.DATABASE_FILE);
db.exec(\`
  CREATE TABLE todos (
    id integer PRIMARY KEY AUTOINCREMENT,
    title text NOT NULL UNIQUE,
    created_at text DEFAULT (CURRENT_TIMESTAMP) NOT NULL
  );
  INSERT INTO todos (title) VALUES ('Legacy persisted row');
\`);`,
  );
}

async function assertLegacyDatabaseUnchanged(volume: string): Promise<void> {
  await dockerWithTimeout(
    30_000,
    "run",
    "--rm",
    "--volume",
    `${volume}:/data`,
    runtimeImage,
    "node",
    "--input-type=module",
    "--eval",
    `import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.env.DATABASE_FILE, { readOnly: true });
const columns = db.prepare("PRAGMA table_info(todos)").all().map((row) => row.name);
const expectedColumns = ["id", "title", "created_at"];
if (JSON.stringify(columns) !== JSON.stringify(expectedColumns)) {
  throw new Error(\`Legacy schema was altered: \${JSON.stringify(columns)}\`);
}
const titles = db.prepare("select title from todos order by id asc").all().map((row) => row.title);
if (JSON.stringify(titles) !== JSON.stringify(["Legacy persisted row"])) {
  throw new Error(\`Legacy rows were altered: \${JSON.stringify(titles)}\`);
}`,
  );
}

async function runStartedDeployment(
  mode: "standalone" | "runtime",
  readinessLabel: "Standalone" | "Runtime",
  container: string,
  volume: string,
  image: string,
): Promise<void> {
  await deploymentPhase(mode, "start", async () => {
    trackOwnedResource("container", container);
    return docker(
      "run",
      "--detach",
      "--name",
      container,
      "--network",
      network,
      "--publish",
      "0.0.0.0::3000",
      "--volume",
      `${volume}:/data`,
      image,
    );
  });
  const baseUrls = await deploymentPhase(mode, "start", async () =>
    publishedBaseUrls(container),
  );
  const baseUrl = await deploymentPhase(mode, "start", async () =>
    waitForReady(readinessLabel, container, baseUrls),
  );
  await deploymentPhase(mode, "permissions", async () =>
    assertProcessIdentity(readinessLabel, container),
  );
  await deploymentPhase(mode, "database", async () =>
    assertEmptyDatabase(container),
  );
  await deploymentPhase(mode, "e2e", async () => runPlaywright(baseUrl));
  await deploymentPhase(mode, "persistence", async () =>
    assertPersistedTodoInVolume(readinessLabel, container, volume),
  );
}

async function assertSlimRuntimeImageExcludesMigration(): Promise<void> {
  await dockerWithTimeout(
    30_000,
    "run",
    "--rm",
    runtimeImage,
    "node",
    "--input-type=module",
    "--eval",
    `import { existsSync } from "node:fs";
if (existsSync("/migration")) {
  throw new Error("Slim runtime image must exclude /migration");
}
if (existsSync("/usr/local/bin/container-entrypoint")) {
  throw new Error("Slim runtime image must exclude /usr/local/bin/container-entrypoint");
}`,
  );
}

async function assertRuntimeRejected(
  label: string,
  container: string,
  volume: string,
  expectedDiagnostics: readonly RegExp[],
): Promise<void> {
  trackOwnedResource("container", container);
  await dockerWithTimeout(
    30_000,
    "run",
    "--detach",
    "--name",
    container,
    "--network",
    network,
    "--publish",
    "0.0.0.0::3000",
    "--volume",
    `${volume}:/data`,
    runtimeImage,
  );
  const baseUrls = await publishedBaseUrls(container);
  const deadline = Date.now() + 30_000;

  while (Date.now() < deadline) {
    const statePromise = dockerWithTimeout(
      5_000,
      "inspect",
      "--format={{.State.Status}}:{{.State.ExitCode}}",
      container,
    ).then(
      (state) => ({ state }),
      (error: unknown) => ({ error }),
    );
    const probes = await Promise.all(
      baseUrls.map((baseUrl) =>
        fetch(baseUrl, {
          signal: AbortSignal.timeout(500),
        }).then(
          (response) => ({ baseUrl, response }),
          () => ({ baseUrl, response: undefined }),
        ),
      ),
    );

    const servedProbe = probes.find((probe) => probe.response !== undefined);
    if (servedProbe?.response !== undefined) {
      throw new Error(
        `${label} runtime served HTTP ${servedProbe.response.status} at ${servedProbe.baseUrl} before exiting.`,
      );
    }

    const stateResult = await statePromise;
    if ("error" in stateResult) {
      throw stateResult.error;
    }
    const match =
      /^(created|running|paused|restarting|removing|exited|dead):(\d+)$/u.exec(
        stateResult.state,
      );
    if (match?.[1] === "exited") {
      const exitCode = Number(match[2]);
      const logs = await containerLogs(container);
      if (exitCode === 0) {
        throw new Error(
          `${label} runtime exited successfully instead of rejecting startup.\n${logs}`,
        );
      }
      for (const pattern of expectedDiagnostics) {
        if (!pattern.test(logs)) {
          throw new Error(
            `${label} runtime did not report expected diagnostic ${String(pattern)}.\n${logs}`,
          );
        }
      }
      console.log(
        `${label} runtime rejected startup (exit ${exitCode}). Raw startup diagnostic:\n${logs}`,
      );
      return;
    }
    if (match === null || match[1] === "dead") {
      throw new Error(
        `${label} runtime entered unexpected state ${stateResult.state}.`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(`${label} runtime did not exit within 30000ms`);
}

async function main(): Promise<void> {
  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(formatErrorMessage(error));
    console.error(
      "Usage: check-standalone-deployment.ts [--diagnostics-dir <dir>] [--keep-resources] [--cleanup-manifest <path>]",
    );
    process.exitCode = 2;
    return;
  }

  if (parsed.action === "cleanup") {
    const manifest = readCleanupManifest(parsed.manifestPath);
    const failures = await cleanup(manifest.ownedResources);
    if (failures.length > 0) {
      const leftoverSummary = failures
        .map(
          (failure) => `  - ${failure.kind} ${failure.id}: ${failure.message}`,
        )
        .join("\n");
      console.error(
        `Standalone deployment resource cleanup failed. Leftover resources:\n${leftoverSummary}\nRetry cleanup with:\n  ${cleanupRetryCommand(parsed.manifestPath)}`,
      );
      process.exitCode = 1;
      return;
    }
    rmSync(parsed.manifestPath, { force: true });
    console.log(
      `Standalone deployment cleanup complete for manifest ${parsed.manifestPath}`,
    );
    return;
  }

  for (const signal of forwardedSignals) {
    const handler = (): void => {
      abortController.abort(new Error(`Received ${signal}`));
    };
    signalHandlers.set(signal, handler);
    process.once(signal, handler);
  }

  let hasPrimaryError = false;
  let cleanupFailures: readonly CleanupFailure[] = [];
  let savedDiagnosticsDir: string | undefined;
  let diagnosticsErrors: readonly string[] = [];

  try {
    await deploymentPhase("standalone", "build", async () => {
      trackOwnedResource("image", standaloneImage);
      return docker(
        "buildx",
        "build",
        "--load",
        "--file",
        dockerfilePath,
        "--target",
        "standalone",
        "--build-arg",
        `DEPLOYMENT_BUILD_ID=${uniqueId}`,
        ...buildArguments,
        "--tag",
        standaloneImage,
        ".",
      );
    });
    await deploymentPhase("runtime", "build", async () => {
      trackOwnedResource("image", runtimeImage);
      return docker(
        "buildx",
        "build",
        "--load",
        "--file",
        dockerfilePath,
        "--target",
        "runtime",
        "--build-arg",
        `DEPLOYMENT_BUILD_ID=${uniqueId}`,
        ...buildArguments,
        "--tag",
        runtimeImage,
        ".",
      );
    });
    await deploymentPhase("runtime", "slim-check", async () =>
      assertSlimRuntimeImageExcludesMigration(),
    );
    currentPhase = "volume:create";
    for (const volume of Object.values(volumes)) {
      trackOwnedResource("volume", volume);
      await docker("volume", "create", volume);
    }
    currentPhase = "network:create";
    trackOwnedResource("network", network);
    await docker("network", "create", network);

    await runStartedDeployment(
      "standalone",
      "Standalone",
      containers.standalone,
      volumes.standalone,
      standaloneImage,
    );

    await deploymentPhase("external-preparation", "prepare", async () => {
      trackOwnedResource("container", containers.preparation);
      return docker(
        "run",
        "--name",
        containers.preparation,
        "--network",
        network,
        "--volume",
        `${volumes.prepared}:/data`,
        standaloneImage,
        "prepare-only",
      );
    });
    await deploymentPhase("external-preparation", "exit", async () => {
      const state = await dockerWithTimeout(
        10_000,
        "inspect",
        "--format={{.State.Status}}:{{.State.ExitCode}}",
        containers.preparation,
      );
      if (state !== "exited:0") {
        throw new Error(
          `Preparation-only container must exit successfully, received ${state}.\n${await containerLogs(containers.preparation)}`,
        );
      }
    });
    await runStartedDeployment(
      "runtime",
      "Runtime",
      containers.runtime,
      volumes.prepared,
      runtimeImage,
    );

    await deploymentPhase("fresh-runtime", "rejection", async () =>
      assertRuntimeRejected(
        "Unprepared",
        containers.unprepared,
        volumes.unprepared,
        [/DATABASE_NOT_READY/],
      ),
    );

    await deploymentPhase("legacy-runtime", "seed", async () =>
      seedLegacyDatabaseVolume(volumes.legacy),
    );
    await deploymentPhase("legacy-runtime", "rejection", async () =>
      assertRuntimeRejected("Legacy", containers.legacy, volumes.legacy, [
        /DATABASE_NOT_READY/,
        /no such column:.*completed/,
      ]),
    );
    await deploymentPhase("legacy-runtime", "read-only-check", async () =>
      assertLegacyDatabaseUnchanged(volumes.legacy),
    );
  } catch (error) {
    hasPrimaryError = true;
    const collected = await collectDeploymentDiagnostics({
      diagnosticsRootDir: parsed.diagnosticsDir,
      phase: currentPhase,
      error,
      resources: ownedResources,
    });
    savedDiagnosticsDir = collected.targetDir;
    diagnosticsErrors = collected.errors;
    console.error(
      `Standalone deployment failed during phase "${currentPhase}": ${formatErrorMessage(error)}`,
    );
    if (savedDiagnosticsDir !== undefined) {
      console.error(`Diagnostics saved to: ${savedDiagnosticsDir}`);
    }
    if (diagnosticsErrors.length > 0) {
      console.error(
        `Diagnostics collection errors:\n${diagnosticsErrors.map((entry) => `  - ${entry}`).join("\n")}`,
      );
    }
    if (collected.logsText.length > 0) {
      console.error(collected.logsText);
    }
  } finally {
    for (const signal of forwardedSignals) {
      const handler = signalHandlers.get(signal);
      if (handler) {
        process.removeListener(signal, handler);
      }
    }
    if (parsed.keepResources) {
      const retainedSummary = [
        "Standalone deployment resources retained for debugging:",
        ...ownedResources.map(
          (resource) => `  - ${resource.kind}: ${resource.id}`,
        ),
        `Clean up later with:\n  ${cleanupRetryCommand(manifestPath)}`,
      ].join("\n");
      console.log(retainedSummary);
    } else {
      cleanupFailures = await cleanup(ownedResources);
      if (cleanupFailures.length === 0 && existsSync(manifestPath)) {
        try {
          rmSync(manifestPath, { force: true });
        } catch (error) {
          cleanupFailures = [
            {
              kind: "path",
              id: manifestPath,
              message: `Failed to remove cleanup manifest: ${formatErrorMessage(error)}`,
            },
          ];
        }
      }
    }
  }

  if (cleanupFailures.length > 0) {
    const leftoverSummary = cleanupFailures
      .map((failure) => `  - ${failure.kind} ${failure.id}: ${failure.message}`)
      .join("\n");
    console.error(
      `Standalone deployment resource cleanup failed. Leftover resources:\n${leftoverSummary}\nRetry cleanup with:\n  ${cleanupRetryCommand(manifestPath)}`,
    );
    process.exitCode = 1;
  } else if (hasPrimaryError) {
    process.exitCode = 1;
  } else if (parsed.keepResources) {
    console.log(
      "Standalone deployment verification PASSED (resources retained for debugging).",
    );
  } else {
    console.log("Standalone deployment verification PASSED.");
  }
}

try {
  await main();
} catch (error) {
  console.error(formatErrorMessage(error));
  process.exitCode = 1;
}
