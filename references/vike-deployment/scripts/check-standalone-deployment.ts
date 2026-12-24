import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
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
const entrypointScriptPath = `${deploymentPackageRelativePath}/scripts/container-entrypoint.sh`;
const buildArguments = Object.entries({
  APPLICATION_PACKAGE_NAME: applicationPackageName,
  APPLICATION_PACKAGE_PATH: findWorkspacePackagePath(
    repositoryRoot,
    applicationPackageName,
  ),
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

async function deploymentPhase<T>(
  mode: DeploymentMode,
  phase: string,
  operation: () => Promise<T>,
): Promise<T> {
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

async function cleanup(): Promise<void> {
  const cleanupCommands = [
    ...Object.values(containers).map((name) => ["rm", "--force", name]),
    ...Object.values(volumes).map((name) => ["volume", "rm", "--force", name]),
    ["network", "rm", network],
    ["image", "rm", "--force", runtimeImage],
    ["image", "rm", "--force", standaloneImage],
  ];

  for (const args of cleanupCommands) {
    try {
      await runCommand("docker", args, {
        cwd: repositoryRoot,
        timeout: 30_000,
      });
    } catch {
      // A resource may not have been created yet.
    }
  }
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

async function deploymentLogs(): Promise<string> {
  const logs = await Promise.all(
    Object.entries(containers).map(
      async ([phase, container]) =>
        `${phase} container logs:\n${await containerLogs(container)}`,
    ),
  );
  return logs.join("\n");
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
  await deploymentPhase(mode, "start", async () =>
    docker(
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
    ),
  );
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

for (const signal of forwardedSignals) {
  const handler = (): void => {
    abortController.abort(new Error(`Received ${signal}`));
  };
  signalHandlers.set(signal, handler);
  process.once(signal, handler);
}

try {
  await deploymentPhase("standalone", "build", async () =>
    docker(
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
    ),
  );
  await deploymentPhase("runtime", "build", async () =>
    docker(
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
    ),
  );
  await deploymentPhase("runtime", "slim-check", async () =>
    assertSlimRuntimeImageExcludesMigration(),
  );
  for (const volume of Object.values(volumes)) {
    await docker("volume", "create", volume);
  }
  await docker("network", "create", network);

  await runStartedDeployment(
    "standalone",
    "Standalone",
    containers.standalone,
    volumes.standalone,
    standaloneImage,
  );

  await deploymentPhase("external-preparation", "prepare", async () =>
    docker(
      "run",
      "--name",
      containers.preparation,
      "--network",
      network,
      "--volume",
      `${volumes.prepared}:/data`,
      standaloneImage,
      "prepare-only",
    ),
  );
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
  console.error(error);
  console.error(await deploymentLogs());
  process.exitCode = 1;
} finally {
  for (const signal of forwardedSignals) {
    const handler = signalHandlers.get(signal);
    if (handler) {
      process.removeListener(signal, handler);
    }
  }
  await cleanup();
}
