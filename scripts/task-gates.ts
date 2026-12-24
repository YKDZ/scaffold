import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  inspectTaskGate as inspectSharedTaskGate,
  runTaskGate as runSharedTaskGate,
  runTaskGateCli as runSharedTaskGateCli,
  type TaskGate,
  type TaskGateOptions,
} from "@ykdz/reference-tooling-config/task-gates";

export type { TaskGate, TaskGateOptions };

const defaultEntryCommand = "node --conditions=source scripts/task-gates.ts";
// Scoped to the Scaffold author repository only; generated workspaces consume
// references/workspace-root/scripts/task-gates.ts without these exceptions.
const authorRepoTaskGateOptions: TaskGateOptions = {
  conditionalVerificationTasks: [
    "//#check:containers",
    "@ykdz/reference-workspace-root#check",
    "@ykdz/reference-workspace-root#check:heavy",
    "@ykdz/reference-workspace-root#check:full",
  ],
};

/**
 * Validates the Scaffold author repository task graph with its declared conditional exceptions.
 */
export function inspectTaskGate(
  gate: TaskGate,
  cwd = process.cwd(),
  entryCommand = defaultEntryCommand,
): ReturnType<typeof inspectSharedTaskGate> {
  return inspectSharedTaskGate(
    gate,
    cwd,
    entryCommand,
    undefined,
    authorRepoTaskGateOptions,
  );
}

/**
 * Executes a public task gate in the Scaffold author repository with its declared conditional exceptions.
 */
export function runTaskGate(
  gate: TaskGate,
  cwd = process.cwd(),
  entryCommand = defaultEntryCommand,
): Promise<number> {
  return runSharedTaskGate(gate, cwd, entryCommand, authorRepoTaskGateOptions);
}

/**
 * Runs the Scaffold author repository task gate CLI entry.
 */
export function runTaskGateCli(
  entryCommand = defaultEntryCommand,
): Promise<void> {
  return runSharedTaskGateCli(entryCommand, authorRepoTaskGateOptions);
}

const mainFile = process.argv[1];
if (
  mainFile !== undefined &&
  pathToFileURL(resolve(mainFile)).href === import.meta.url
) {
  void runTaskGateCli();
}
