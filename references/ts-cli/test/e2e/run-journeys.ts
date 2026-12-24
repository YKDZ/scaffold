import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type {
  CliJourney,
  CliJourneyCommand,
  CliJourneyMode,
  CliJourneyResult,
} from "./journey.ts";

const e2eRoot = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(e2eRoot, "..", "..");
const defaultCommandTimeoutMs = 30_000;
const forcedKillGraceMs = 500;

function assertNever(value: never): never {
  throw new Error(`Unsupported journey mode: ${String(value)}`);
}

function formatCommandLine(
  executable: string,
  args: readonly string[],
): string {
  return [executable, ...args].map((part) => JSON.stringify(part)).join(" ");
}

function formatCommandFailure(
  headline: string,
  details: {
    readonly commandLine: string;
    readonly cwd: string;
    readonly stdout: string;
    readonly stderr: string;
  },
): string {
  return [
    headline,
    `Command: ${details.commandLine}`,
    `Cwd: ${details.cwd}`,
    `stdout:\n${details.stdout}`,
    `stderr:\n${details.stderr}`,
  ].join("\n");
}

async function discoverJourneys(): Promise<readonly CliJourney[]> {
  const journeyRoot = path.join(e2eRoot, "journeys");
  const entries = await readdir(journeyRoot, { withFileTypes: true });
  const journeyFiles = entries
    .filter(
      (entry) =>
        entry.isFile() &&
        (entry.name.endsWith(".journey.ts") ||
          entry.name.endsWith(".journey.js")),
    )
    .map((entry) => entry.name)
    .toSorted();
  return await Promise.all(
    journeyFiles.map(async (fileName) => {
      const loaded = (await import(
        pathToFileURL(path.join(journeyRoot, fileName)).href
      )) as { default: CliJourney };
      return loaded.default;
    }),
  );
}

function invocation(
  mode: CliJourneyMode,
  packedBin: string | undefined,
): { readonly executable: string; readonly prefix: readonly string[] } {
  switch (mode) {
    case "source":
      return {
        executable: process.execPath,
        prefix: [
          "--disable-warning=ExperimentalWarning",
          "--conditions=source",
          path.join(packageRoot, "src", "cli.ts"),
        ],
      };
    case "packed":
      if (packedBin === undefined) {
        throw new Error(
          "packed mode requires the installed executable path from the package manager.",
        );
      }
      return { executable: packedBin, prefix: [] };
    default:
      return assertNever(mode);
  }
}

/**
 * Executes one CLI journey command and rejects spawn failures, timeouts, signal terminations,
 * and missing exit codes with full command and stream diagnostics.
 */
export async function runJourneyCommand(options: {
  readonly mode: CliJourneyMode;
  readonly packedBin: string | undefined;
  readonly command: CliJourneyCommand;
  readonly cwd: string;
  readonly timeoutMs?: number;
}): Promise<CliJourneyResult> {
  const target = invocation(options.mode, options.packedBin);
  const args = [...target.prefix, ...options.command.args];
  const commandLine = formatCommandLine(target.executable, args);
  const timeoutMs = options.timeoutMs ?? defaultCommandTimeoutMs;

  return await new Promise((resolve, reject) => {
    const child = spawn(target.executable, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.command.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;

    const clearTimers = () => {
      clearTimeout(timeoutTimer);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimers();
      callback();
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // Process may have exited right as the timeout fired.
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process may already have exited.
        }
        child.stdout.destroy();
        child.stderr.destroy();
        finish(() => {
          reject(
            new Error(
              formatCommandFailure(
                `CLI journey command "${options.command.name}" timed out after ${timeoutMs}ms (forced termination)`,
                { commandLine, cwd: options.cwd, stdout, stderr },
              ),
            ),
          );
        });
      }, forcedKillGraceMs);
      killTimer.unref();
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      finish(() => {
        reject(
          new Error(
            formatCommandFailure(
              `CLI journey command "${options.command.name}" failed to start: ${error.message}`,
              { commandLine, cwd: options.cwd, stdout, stderr },
            ),
            { cause: error },
          ),
        );
      });
    });
    child.once("close", (exitCode, signal) => {
      finish(() => {
        if (timedOut) {
          const termination =
            signal !== null
              ? `signal ${signal}`
              : `exit code ${String(exitCode)}`;
          reject(
            new Error(
              formatCommandFailure(
                `CLI journey command "${options.command.name}" timed out after ${timeoutMs}ms (${termination})`,
                { commandLine, cwd: options.cwd, stdout, stderr },
              ),
            ),
          );
          return;
        }
        if (signal !== null) {
          reject(
            new Error(
              formatCommandFailure(
                `CLI journey command "${options.command.name}" terminated by signal ${signal}`,
                { commandLine, cwd: options.cwd, stdout, stderr },
              ),
            ),
          );
          return;
        }
        if (exitCode === null) {
          reject(
            new Error(
              formatCommandFailure(
                `CLI journey command "${options.command.name}" exited without exit code or signal`,
                { commandLine, cwd: options.cwd, stdout, stderr },
              ),
            ),
          );
          return;
        }
        resolve({
          commandName: options.command.name,
          exitCode,
          stdout,
          stderr,
        });
      });
    });
  });
}

/** Runs all discovered CLI journeys matching `options.mode` in isolated temporary workspaces. */
export async function runJourneys(options: {
  readonly mode: CliJourneyMode;
  readonly packedBin?: string;
  readonly timeoutMs?: number;
}): Promise<readonly string[]> {
  const passed: string[] = [];
  for (const journey of await discoverJourneys()) {
    if (!journey.modes.includes(options.mode)) continue;
    const workDir = await mkdtemp(
      path.join(tmpdir(), `cli-${journey.name}-${options.mode}-`),
    );
    const context = {
      mode: options.mode,
      ...(options.packedBin === undefined
        ? {}
        : { packedBin: options.packedBin }),
      packageRoot,
      workDir,
    };
    try {
      await journey.setup(context);
      const results: CliJourneyResult[] = [];
      for (const command of journey.commands(context)) {
        results.push(
          await runJourneyCommand({
            mode: options.mode,
            packedBin: options.packedBin,
            command,
            cwd: workDir,
            ...(options.timeoutMs === undefined
              ? {}
              : { timeoutMs: options.timeoutMs }),
          }),
        );
      }
      await journey.assertions({ context, results });
      passed.push(`${options.mode}:${journey.name}:passed`);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
  return passed;
}
