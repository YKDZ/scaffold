import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import migrationsManifest from "@ykdz/reference-vike-migrations/package.json" with { type: "json" };

const packageRoot = path.resolve(import.meta.dirname, "..");
const sqliteSidecarSuffixes = ["", "-journal", "-wal", "-shm"] as const;
const signalKillGraceMs = 10_000;

interface ChildResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

function signalExitCode(signal: NodeJS.Signals): number {
  const signalNumber = osConstants.signals[signal];
  return 128 + (typeof signalNumber === "number" ? signalNumber : 1);
}

function terminateChildGroup(
  child: ChildProcess,
  signal: NodeJS.Signals,
): void {
  const pid = child.pid;
  if (pid === undefined) {
    return;
  }
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to signaling the direct child if its group has already exited.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // The child exited before the signal could be delivered.
  }
}

function removeRunDatabase(tempDbDir: string, databaseFile: string): void {
  for (const suffix of sqliteSidecarSuffixes) {
    rmSync(`${databaseFile}${suffix}`, { force: true });
  }
  rmSync(tempDbDir, { recursive: true, force: true });
}

function createRunEnvironment(options: {
  readonly outputDir: string;
  readonly reportDir: string;
  readonly databaseFile: string | undefined;
}): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PLAYWRIGHT_OUTPUT_DIR: options.outputDir,
    PLAYWRIGHT_REPORT_DIR: options.reportDir,
  };
  if (options.databaseFile !== undefined) {
    // Clear DATABASE_PROFILE so databaseStorageTarget() uses this run's DATABASE_FILE,
    // and clear TEST because srvx suppresses "Listening on:" when TEST is truthy.
    delete childEnv.DATABASE_PROFILE;
    delete childEnv.TEST;
    childEnv.DATABASE_FILE = options.databaseFile;
  }
  return childEnv;
}

async function main(): Promise<void> {
  const configuredExternalUrl = process.env.PLAYWRIGHT_EXTERNAL_BASE_URL;
  const usesExternalService =
    configuredExternalUrl !== undefined && configuredExternalUrl.length > 0;
  const runKind = usesExternalService ? "deployment" : "e2e";
  const runId = `${runKind}-${Date.now()}-${process.pid}-${randomUUID().slice(0, 8)}`;
  const outputDir = path.join("test-results", runId);
  const reportDir = path.join("playwright-report", runId);
  const rawArgs = process.argv.slice(2);
  // pnpm forwards the separator token when callers run `pnpm run test:e2e -- <args>`.
  const extraPlaywrightArgs = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;

  let tempDbDir: string | undefined;
  let databaseFile: string | undefined;
  let activeChild: ChildProcess | undefined;
  let forceKillTimer: NodeJS.Timeout | undefined;
  let interruptedSignal: NodeJS.Signals | undefined;
  let primaryError: unknown;
  let exitCode = 0;

  const clearForceKillTimer = () => {
    if (forceKillTimer !== undefined) {
      clearTimeout(forceKillTimer);
      forceKillTimer = undefined;
    }
  };

  const forwardSignal = (signal: NodeJS.Signals, isPlaywright = false) => {
    if (interruptedSignal === undefined) {
      interruptedSignal = signal;
    }
    const child = activeChild;
    if (child === undefined || child.pid === undefined) {
      return;
    }
    // Playwright only runs WebServer teardown and flushes reports on SIGINT; sending
    // SIGTERM directly terminates Playwright immediately and orphans its detached server.
    const childSignal =
      isPlaywright && signal === "SIGTERM" ? "SIGINT" : signal;
    try {
      child.kill(childSignal);
    } catch {
      // Child already exited.
    }
    if (forceKillTimer === undefined) {
      forceKillTimer = setTimeout(() => {
        terminateChildGroup(child, "SIGKILL");
      }, signalKillGraceMs);
      forceKillTimer.unref();
    }
  };

  let activeChildIsPlaywright = false;
  const onSigint = () => forwardSignal("SIGINT", activeChildIsPlaywright);
  const onSigterm = () => forwardSignal("SIGTERM", activeChildIsPlaywright);
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  const runChild = async (
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    isPlaywright = false,
  ): Promise<ChildResult> =>
    new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: packageRoot,
        env,
        stdio: "inherit",
        detached: process.platform !== "win32",
      });
      activeChild = child;
      activeChildIsPlaywright = isPlaywright;
      let settled = false;

      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        clearForceKillTimer();
        activeChild = undefined;
        activeChildIsPlaywright = false;
        reject(error);
      });

      child.once("close", (code, signal) => {
        if (settled) return;
        settled = true;
        clearForceKillTimer();
        activeChild = undefined;
        activeChildIsPlaywright = false;
        resolve({ code, signal });
      });

      if (interruptedSignal !== undefined) {
        forwardSignal(interruptedSignal, isPlaywright);
      }
    });

  try {
    if (!usesExternalService) {
      tempDbDir = mkdtempSync(path.join(tmpdir(), `vike-e2e-${runId}-`));
      databaseFile = path.join(tempDbDir, "app.sqlite");
      console.log(
        `[vike-e2e] runId=${runId} mode=local outputDir=${outputDir} reportDir=${reportDir} databaseDir=${tempDbDir}`,
      );
    } else {
      console.log(
        `[vike-e2e] runId=${runId} mode=external externalBaseUrl=${configuredExternalUrl} outputDir=${outputDir} reportDir=${reportDir}`,
      );
    }

    const childEnv = createRunEnvironment({
      outputDir,
      reportDir,
      databaseFile,
    });

    if (!usesExternalService && databaseFile !== undefined) {
      const migrationResult = await runChild(
        "pnpm",
        ["--filter", migrationsManifest.name, "run", "db:migrate"],
        childEnv,
      );
      if (interruptedSignal !== undefined) {
        exitCode = signalExitCode(interruptedSignal);
        return;
      }
      if (migrationResult.signal !== null) {
        exitCode = signalExitCode(migrationResult.signal);
        return;
      }
      if (migrationResult.code !== 0) {
        exitCode = migrationResult.code ?? 1;
        return;
      }
    }

    const playwrightCliPath = fileURLToPath(
      import.meta.resolve("@playwright/test/cli"),
    );
    const playwrightResult = await runChild(
      process.execPath,
      [playwrightCliPath, "test", ...extraPlaywrightArgs],
      childEnv,
      true,
    );
    if (interruptedSignal !== undefined) {
      exitCode = signalExitCode(interruptedSignal);
    } else if (playwrightResult.signal !== null) {
      exitCode = signalExitCode(playwrightResult.signal);
    } else {
      exitCode = playwrightResult.code ?? 1;
    }
  } catch (error) {
    primaryError = error;
    exitCode = 1;
    console.error(`[vike-e2e] runId=${runId} failed:`, error);
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    clearForceKillTimer();

    if (tempDbDir !== undefined && databaseFile !== undefined) {
      try {
        removeRunDatabase(tempDbDir, databaseFile);
      } catch (cleanupError) {
        console.error(
          `[vike-e2e] runId=${runId} failed to remove temporary database directory ${tempDbDir}:`,
          cleanupError,
        );
        if (exitCode === 0 && primaryError === undefined) {
          exitCode = 1;
        }
      }
    }

    if (
      exitCode !== 0 ||
      primaryError !== undefined ||
      interruptedSignal !== undefined
    ) {
      const signalNote =
        interruptedSignal === undefined ? "" : ` signal=${interruptedSignal}`;
      console.error(
        `[vike-e2e] runId=${runId} finished with exitCode=${exitCode}${signalNote}; preserved outputDir=${outputDir} reportDir=${reportDir}`,
      );
    }
  }

  process.exitCode = exitCode;
}

await main();
