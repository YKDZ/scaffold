import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const taskGatesPath = fileURLToPath(
  import.meta.resolve("@ykdz/reference-tooling-config/task-gates"),
);
const rootTaskGatesEntryPath = fileURLToPath(
  new URL("../scripts/task-gates.ts", import.meta.url),
);
const { inspectTaskGate: inspectAuthorTaskGate } =
  await import("../scripts/task-gates.ts");
const turboExecutablePath = fileURLToPath(import.meta.resolve("turbo"));
const defaultEntryCommand = "node --conditions=source scripts/task-gates.ts";

type CommandOutput = {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
};

function runCommand(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly keepStdinOpen?: boolean;
    readonly timeoutMs?: number;
  },
): Promise<CommandOutput> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: {
        ...process.env,
        TURBO_CACHE_DIR: path.join(options.cwd, ".turbo", "cache"),
        TURBO_CACHE: "local:rw",
      },
      stdio: [
        options.keepStdinOpen === true ? "pipe" : "ignore",
        "pipe",
        "pipe",
      ],
    });
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk.toString("utf8"));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk.toString("utf8"));
    });
    child.once("error", (error) => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      rejectPromise(error);
    });

    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, options.timeoutMs);
    }

    child.once("close", (exitCode) => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (
        options.keepStdinOpen === true &&
        child.stdin !== null &&
        !child.stdin.destroyed
      ) {
        child.stdin.destroy();
      }
      resolvePromise({
        exitCode,
        stdout: stdoutChunks.join(""),
        stderr: stderrChunks.join(""),
        timedOut,
      });
    });
  });
}

function taskScript(label: string): string {
  return `node record.cjs ${label}`;
}

async function readRuns(root: string): Promise<string[]> {
  try {
    return (await readFile(path.join(root, "runs.log"), "utf8"))
      .trim()
      .split("\n")
      .filter((entry) => entry.length > 0);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return [];
    }
    throw error;
  }
}

async function createWorkspace(
  options: {
    readonly failRootLight?: boolean;
    readonly failRootHeavy?: boolean;
    readonly failRootRepair?: boolean;
    readonly readStdinInLight?: boolean;
    readonly readStdinInRepair?: boolean;
    readonly assertTurboStdinEof?: boolean;
    readonly withStandaloneConditionalTask?: boolean;
    readonly conditionalHeavyDependency?: boolean;
    readonly omitHeavyTasks?: boolean;
  } = {},
): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "template-task-gates-"));
  await mkdir(path.join(root, "packages", "app"), { recursive: true });
  await mkdir(path.join(root, "scripts"));
  await writeFile(
    path.join(root, "scripts", "task-gates.ts"),
    await readFile(taskGatesPath),
  );
  await writeFile(
    path.join(root, "read-stdin.cjs"),
    [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const content = fs.readFileSync(0, "utf8");',
      'fs.appendFileSync(path.join(__dirname, "runs.log"), `${process.argv[2]}:${content.length}\\n`);',
      "",
    ].join("\n"),
  );
  await writeFile(
    path.join(root, "record.cjs"),
    [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'fs.appendFileSync(path.join(__dirname, "runs.log"), `${process.argv[2]}\\n`);',
      'if (process.argv[2].endsWith("-failure")) process.exitCode = 1;',
      "",
    ].join("\n"),
  );
  await writeFile(
    path.join(root, "package.json"),
    JSON.stringify(
      {
        name: "task-gates-fixture",
        private: true,
        type: "module",
        packageManager: "pnpm@12.25.1",
        scripts: {
          check: `${defaultEntryCommand} check`,
          "check:heavy": `${defaultEntryCommand} check:heavy`,
          "check:full": `${defaultEntryCommand} check:full`,
          fix: `${defaultEntryCommand} fix`,
          "format:check":
            options.readStdinInLight === true
              ? "node read-stdin.cjs root-light-stdin"
              : taskScript(
                  options.failRootLight === true
                    ? "root-light-failure"
                    : "root-light",
                ),
          "format:write":
            options.readStdinInRepair === true
              ? "node read-stdin.cjs root-repair-stdin"
              : taskScript(
                  options.failRootRepair === true
                    ? "root-repair-failure"
                    : "root-repair",
                ),
          typecheck: taskScript("root-typecheck"),
          build: taskScript("root-build"),
          ...(options.omitHeavyTasks === true
            ? {}
            : {
                test: taskScript(
                  options.failRootHeavy === true
                    ? "root-heavy-failure"
                    : "root-heavy",
                ),
              }),
          dev: taskScript("root-dev"),
          "inspect:cache": taskScript("root-on-demand"),
        },
        devDependencies: { turbo: "2.11.13" },
      },
      null,
      2,
    ),
  );
  await writeFile(
    path.join(root, "pnpm-workspace.yaml"),
    'packages: ["packages/*"]\nverifyDepsBeforeRun: false\n',
  );
  await writeFile(
    path.join(root, "turbo.json"),
    JSON.stringify(
      {
        futureFlags: { experimentalTaskCommand: true },
        tags: ["task-gates-root"],
        tasks: {
          "//#check": { tags: ["quality:entry"] },
          "//#check:heavy": { tags: ["quality:entry"] },
          "//#check:full": { tags: ["quality:entry"] },
          "//#fix": { tags: ["work:repair"] },
          "//#format:check": { tags: ["quality:light"] },
          "//#format:write": { tags: ["work:repair"] },
          "//#typecheck": { tags: ["quality:light"] },
          "//#build": { tags: ["work:preparation"] },
          ...(options.omitHeavyTasks === true
            ? {}
            : { "//#test": { tags: ["quality:heavy"] } }),
          "//#dev": { tags: ["work:development"] },
          "//#inspect:cache": { tags: ["work:on-demand"] },
        },
      },
      null,
      2,
    ),
  );
  const includeConditionalTask =
    options.withStandaloneConditionalTask === true ||
    options.conditionalHeavyDependency === true;
  await writeFile(
    path.join(root, "packages", "app", "package.json"),
    JSON.stringify(
      {
        name: "@task-gates/app",
        private: true,
        scripts: {
          build: "node ../../record.cjs package-build",
          "format:check": "node ../../record.cjs package-light",
          "format:write": "node ../../record.cjs package-repair",
          ...(options.omitHeavyTasks === true
            ? {}
            : { test: "node ../../record.cjs package-heavy" }),
          ...(includeConditionalTask
            ? {
                "verify:conditional":
                  "node ../../record.cjs package-conditional",
              }
            : {}),
        },
      },
      null,
      2,
    ),
  );
  await writeFile(
    path.join(root, "packages", "app", "turbo.json"),
    JSON.stringify(
      {
        extends: ["//"],
        tags: ["task-gates-app"],
        tasks: {
          build: { dependsOn: [], tags: ["work:preparation"] },
          "format:check": { dependsOn: ["build"], tags: ["quality:light"] },
          "format:write": { dependsOn: [], tags: ["work:repair"] },
          ...(options.omitHeavyTasks === true
            ? {}
            : {
                test: {
                  dependsOn:
                    options.conditionalHeavyDependency === true
                      ? ["verify:conditional"]
                      : [],
                  tags: ["quality:heavy"],
                },
              }),
          ...(includeConditionalTask
            ? {
                "verify:conditional": {
                  dependsOn: [],
                  tags: ["quality:conditional"],
                },
              }
            : {}),
        },
      },
      null,
      2,
    ),
  );

  try {
    await mkdir(path.join(root, "node_modules", ".bin"), { recursive: true });
    if (options.assertTurboStdinEof === true) {
      const turboShimPath = path.join(root, "node_modules", ".bin", "turbo");
      await writeFile(
        turboShimPath,
        [
          "#!/usr/bin/env node",
          'const { execFileSync } = require("node:child_process");',
          'const fs = require("node:fs");',
          'const stdinContent = fs.readFileSync(0, "utf8");',
          "if (stdinContent.length > 0) {",
          "  process.stderr.write(`unexpected stdin bytes: ${stdinContent.length}\\n`);",
          "  process.exit(99);",
          "}",
          "try {",
          `  execFileSync(${JSON.stringify(turboExecutablePath)}, process.argv.slice(2), { stdio: ["ignore", "inherit", "inherit"] });`,
          "} catch (error) {",
          "  process.exit(typeof error?.status === 'number' ? error.status : 1);",
          "}",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
    } else {
      await symlink(
        turboExecutablePath,
        path.join(root, "node_modules", ".bin", "turbo"),
      );
    }
    await writeFile(path.join(root, "runs.log"), "");
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }

  return root;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJsonObject(
  filePath: string,
): Promise<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(await readFile(filePath, "utf8"));
  assert.ok(isRecord(parsed));
  return parsed;
}

async function addRootTask(
  root: string,
  name: string,
  tags?: readonly string[],
  dependsOn?: readonly string[],
  options: { readonly executable?: boolean } = {},
): Promise<void> {
  if (options.executable !== false) {
    const packagePath = path.join(root, "package.json");
    const parsedManifest = await readJsonObject(packagePath);
    assert.ok(
      typeof parsedManifest.scripts === "object" &&
        parsedManifest.scripts !== null,
    );
    await writeFile(
      packagePath,
      JSON.stringify(
        {
          ...parsedManifest,
          scripts: {
            ...parsedManifest.scripts,
            [name]: taskScript(name),
          },
        },
        null,
        2,
      ),
    );
  }

  if (tags !== undefined || dependsOn !== undefined) {
    const turboPath = path.join(root, "turbo.json");
    const parsedTurbo = await readJsonObject(turboPath);
    assert.ok(
      typeof parsedTurbo.tasks === "object" && parsedTurbo.tasks !== null,
    );
    await writeFile(
      turboPath,
      JSON.stringify(
        {
          ...parsedTurbo,
          tasks: {
            ...parsedTurbo.tasks,
            [`//#${name}`]: {
              ...(tags === undefined ? {} : { tags }),
              ...(dependsOn === undefined ? {} : { dependsOn }),
            },
          },
        },
        null,
        2,
      ),
    );
  }
}

void describe("task-gates public gate entry", () => {
  void it("rejects invalid CLI arguments with exit code 2", async () => {
    for (const args of [[], ["unknown"], ["check", "extra"]]) {
      const usage = await runCommand(
        "node",
        ["--conditions=source", rootTaskGatesEntryPath, ...args],
        { cwd: path.dirname(path.dirname(rootTaskGatesEntryPath)) },
      );
      assert.equal(usage.exitCode, 2, usage.stderr);
      assert.equal(
        usage.stderr.trim(),
        `Usage: ${defaultEntryCommand} <check|check:heavy|check:full|fix>`,
      );
    }
  });

  void it("runs check, check:heavy, check:full, and fix in cold workspaces with exact members, counts, and order", async () => {
    const lightTasks = [
      "package-build",
      "package-light",
      "root-light",
      "root-typecheck",
    ];
    const heavyTasks = ["package-heavy", "root-heavy"];
    const cases: readonly {
      readonly gate: "check" | "check:heavy" | "check:full" | "fix";
      readonly expectedRuns: readonly string[];
      readonly expectConditionalNotice: boolean;
    }[] = [
      {
        gate: "check",
        expectedRuns: lightTasks,
        expectConditionalNotice: true,
      },
      {
        gate: "check:heavy",
        expectedRuns: heavyTasks,
        expectConditionalNotice: true,
      },
      {
        gate: "check:full",
        expectedRuns: [...lightTasks, ...heavyTasks],
        expectConditionalNotice: true,
      },
      {
        gate: "fix",
        expectedRuns: ["package-repair", "root-repair"],
        expectConditionalNotice: false,
      },
    ];

    for (const testCase of cases) {
      const root = await createWorkspace({
        withStandaloneConditionalTask: true,
      });
      try {
        const result = await runCommand("pnpm", ["run", testCase.gate], {
          cwd: root,
        });
        assert.equal(result.exitCode, 0, `${testCase.gate}:\n${result.stderr}`);
        const runs = await readRuns(root);
        assert.deepStrictEqual(
          runs.toSorted(),
          testCase.expectedRuns.toSorted(),
          `${testCase.gate} executed unexpected tasks: ${runs.join(", ")}`,
        );

        if (testCase.gate === "check" || testCase.gate === "check:full") {
          const buildIndex = runs.indexOf("package-build");
          const packageLightIndex = runs.indexOf("package-light");
          assert.ok(buildIndex >= 0 && packageLightIndex >= 0);
          assert.ok(buildIndex < packageLightIndex, runs.join(", "));
        }

        if (testCase.gate === "check:full") {
          const maxLightIndex = Math.max(
            ...lightTasks.map((task) => runs.indexOf(task)),
          );
          const minHeavyIndex = Math.min(
            ...heavyTasks.map((task) => runs.indexOf(task)),
          );
          assert.ok(
            maxLightIndex >= 0 &&
              minHeavyIndex >= 0 &&
              maxLightIndex < minHeavyIndex,
            `Expected all light tasks before heavy tasks: ${runs.join(", ")}`,
          );
        }

        if (testCase.expectConditionalNotice) {
          assert.match(
            result.stderr,
            /Conditional verification tasks not run: @task-gates\/app#verify:conditional/u,
          );
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  void it("propagates non-zero exit codes for failing light, heavy, and repair tasks and short-circuits check:full", async () => {
    const lightTasks = [
      "package-build",
      "package-light",
      "root-light",
      "root-typecheck",
    ];
    const forbiddenNonHeavy = new Set([
      ...lightTasks,
      "root-light-failure",
      "root-repair",
      "root-repair-failure",
      "package-repair",
      "root-build",
      "root-dev",
      "root-on-demand",
      "package-conditional",
    ]);
    const forbiddenNonLight = new Set([
      "root-heavy",
      "root-heavy-failure",
      "package-heavy",
      "root-repair",
      "root-repair-failure",
      "package-repair",
      "root-build",
      "root-dev",
      "root-on-demand",
      "package-conditional",
    ]);
    const forbiddenNonRepair = new Set([
      ...lightTasks,
      "root-light-failure",
      "root-heavy",
      "root-heavy-failure",
      "package-heavy",
      "root-build",
      "root-dev",
      "root-on-demand",
      "package-conditional",
    ]);

    const checkFailRoot = await createWorkspace({
      failRootLight: true,
      withStandaloneConditionalTask: true,
    });
    try {
      const result = await runCommand("pnpm", ["run", "check"], {
        cwd: checkFailRoot,
      });
      assert.ok(
        result.exitCode !== null && result.exitCode !== 0,
        "check must fail when light fails",
      );
      const runs = await readRuns(checkFailRoot);
      assert.ok(runs.includes("root-light-failure"), runs.join(", "));
      assert.deepStrictEqual(
        runs.filter((task) => forbiddenNonLight.has(task)),
        [],
      );
    } finally {
      await rm(checkFailRoot, { recursive: true, force: true });
    }

    const heavyFailRoot = await createWorkspace({
      failRootHeavy: true,
      withStandaloneConditionalTask: true,
    });
    try {
      const result = await runCommand("pnpm", ["run", "check:heavy"], {
        cwd: heavyFailRoot,
      });
      assert.ok(
        result.exitCode !== null && result.exitCode !== 0,
        "check:heavy must fail when heavy fails",
      );
      const runs = await readRuns(heavyFailRoot);
      assert.ok(runs.includes("root-heavy-failure"), runs.join(", "));
      assert.deepStrictEqual(
        runs.filter((task) => forbiddenNonHeavy.has(task)),
        [],
      );
    } finally {
      await rm(heavyFailRoot, { recursive: true, force: true });
    }

    const fullLightFailRoot = await createWorkspace({
      failRootLight: true,
      withStandaloneConditionalTask: true,
    });
    try {
      const result = await runCommand("pnpm", ["run", "check:full"], {
        cwd: fullLightFailRoot,
      });
      assert.ok(
        result.exitCode !== null && result.exitCode !== 0,
        "check:full must fail when light fails",
      );
      const runs = await readRuns(fullLightFailRoot);
      assert.ok(runs.includes("root-light-failure"), runs.join(", "));
      assert.deepStrictEqual(
        runs.filter((task) => forbiddenNonLight.has(task)),
        [],
        `check:full must not start heavy or unrelated tasks after light failure: ${runs.join(", ")}`,
      );
    } finally {
      await rm(fullLightFailRoot, { recursive: true, force: true });
    }

    const fullHeavyFailRoot = await createWorkspace({
      failRootHeavy: true,
      withStandaloneConditionalTask: true,
    });
    try {
      const result = await runCommand("pnpm", ["run", "check:full"], {
        cwd: fullHeavyFailRoot,
      });
      assert.ok(
        result.exitCode !== null && result.exitCode !== 0,
        "check:full must fail when heavy fails",
      );
      const runs = await readRuns(fullHeavyFailRoot);
      assert.ok(runs.includes("root-heavy-failure"), runs.join(", "));
      const executedLight = runs.filter((task) => lightTasks.includes(task));
      assert.deepStrictEqual(executedLight.toSorted(), lightTasks.toSorted());
      const maxLightIndex = Math.max(
        ...lightTasks.map((task) => runs.indexOf(task)),
      );
      const failingHeavyIndex = runs.indexOf("root-heavy-failure");
      assert.ok(maxLightIndex < failingHeavyIndex, runs.join(", "));
      assert.deepStrictEqual(
        runs.filter(
          (task) =>
            task === "root-repair" ||
            task === "root-repair-failure" ||
            task === "package-repair" ||
            task === "root-build" ||
            task === "root-dev" ||
            task === "root-on-demand" ||
            task === "package-conditional",
        ),
        [],
      );
    } finally {
      await rm(fullHeavyFailRoot, { recursive: true, force: true });
    }

    const fixFailRoot = await createWorkspace({
      failRootRepair: true,
      withStandaloneConditionalTask: true,
    });
    try {
      const result = await runCommand("pnpm", ["run", "fix"], {
        cwd: fixFailRoot,
      });
      assert.ok(
        result.exitCode !== null && result.exitCode !== 0,
        "fix must fail when repair fails",
      );
      const runs = await readRuns(fixFailRoot);
      assert.ok(runs.includes("root-repair-failure"), runs.join(", "));
      assert.deepStrictEqual(
        runs.filter((task) => forbiddenNonRepair.has(task)),
        [],
      );
    } finally {
      await rm(fixFailRoot, { recursive: true, force: true });
    }
  });

  void it("rejects miswired or missing root gate entries and invalid quality:entry roles before execution", async () => {
    const miswiredScriptRoot = await createWorkspace();
    try {
      const packagePath = path.join(miswiredScriptRoot, "package.json");
      const manifest = await readJsonObject(packagePath);
      assert.ok(isRecord(manifest.scripts));
      await writeFile(
        packagePath,
        JSON.stringify(
          {
            ...manifest,
            scripts: {
              ...manifest.scripts,
              check: taskScript("miswired-check"),
            },
          },
          null,
          2,
        ),
      );
      const result = await runCommand("pnpm", ["run", "check:heavy"], {
        cwd: miswiredScriptRoot,
      });
      assert.notEqual(result.exitCode, 0);
      assert.match(result.stderr, /\/\/#check public gate entry is miswired/u);
      assert.deepStrictEqual(await readRuns(miswiredScriptRoot), []);
    } finally {
      await rm(miswiredScriptRoot, { recursive: true, force: true });
    }

    const overriddenCommandRoot = await createWorkspace();
    try {
      const turboPath = path.join(overriddenCommandRoot, "turbo.json");
      const turbo = await readJsonObject(turboPath);
      assert.ok(isRecord(turbo.tasks));
      const checkHeavyTask = turbo.tasks["//#check:heavy"];
      assert.ok(isRecord(checkHeavyTask));
      await writeFile(
        turboPath,
        JSON.stringify(
          {
            ...turbo,
            tasks: {
              ...turbo.tasks,
              "//#check:heavy": {
                ...checkHeavyTask,
                command: ["node", "record.cjs", "overridden-heavy"],
              },
            },
          },
          null,
          2,
        ),
      );
      const result = await runCommand("pnpm", ["run", "check"], {
        cwd: overriddenCommandRoot,
      });
      assert.notEqual(result.exitCode, 0);
      assert.match(
        result.stderr,
        /\/\/#check:heavy public gate entry is miswired/u,
      );
      assert.deepStrictEqual(await readRuns(overriddenCommandRoot), []);
    } finally {
      await rm(overriddenCommandRoot, { recursive: true, force: true });
    }

    const missingGateRoot = await createWorkspace();
    try {
      const packagePath = path.join(missingGateRoot, "package.json");
      const manifest = await readJsonObject(packagePath);
      assert.ok(isRecord(manifest.scripts));
      delete manifest.scripts["check:heavy"];
      await writeFile(packagePath, JSON.stringify(manifest, null, 2));
      const turboPath = path.join(missingGateRoot, "turbo.json");
      const turbo = await readJsonObject(turboPath);
      assert.ok(isRecord(turbo.tasks));
      delete turbo.tasks["//#check:heavy"];
      await writeFile(turboPath, JSON.stringify(turbo, null, 2));
      const result = await runCommand("pnpm", ["run", "check"], {
        cwd: missingGateRoot,
      });
      assert.notEqual(result.exitCode, 0);
      assert.match(
        result.stderr,
        /Missing root public gate entry check:heavy/u,
      );
      assert.deepStrictEqual(await readRuns(missingGateRoot), []);
    } finally {
      await rm(missingGateRoot, { recursive: true, force: true });
    }

    const wrongGateRoleRoot = await createWorkspace();
    try {
      const turboPath = path.join(wrongGateRoleRoot, "turbo.json");
      const turbo = await readJsonObject(turboPath);
      assert.ok(isRecord(turbo.tasks));
      await writeFile(
        turboPath,
        JSON.stringify(
          {
            ...turbo,
            tasks: {
              ...turbo.tasks,
              "//#check": { tags: ["quality:light"] },
            },
          },
          null,
          2,
        ),
      );
      const result = await runCommand("pnpm", ["run", "check"], {
        cwd: wrongGateRoleRoot,
      });
      assert.notEqual(result.exitCode, 0);
      assert.match(
        result.stderr,
        /\/\/#check is a public gate entry and must declare role quality:entry, got quality:light/u,
      );
      assert.deepStrictEqual(await readRuns(wrongGateRoleRoot), []);
    } finally {
      await rm(wrongGateRoleRoot, { recursive: true, force: true });
    }

    const nonPublicEntryRoot = await createWorkspace();
    try {
      await addRootTask(nonPublicEntryRoot, "verify:entry", ["quality:entry"]);
      const result = await runCommand("pnpm", ["run", "check"], {
        cwd: nonPublicEntryRoot,
      });
      assert.notEqual(result.exitCode, 0);
      assert.match(
        result.stderr,
        /\/\/#verify:entry cannot use quality:entry/u,
      );
      assert.deepStrictEqual(await readRuns(nonPublicEntryRoot), []);
    } finally {
      await rm(nonPublicEntryRoot, { recursive: true, force: true });
    }
  });

  void it("rejects missing, unknown, conflicting, reserved, and dangling scriptRole configurations before execution", async () => {
    const missingRoot = await createWorkspace();
    try {
      await addRootTask(missingRoot, "verify:unclassified");
      const result = await runCommand("pnpm", ["run", "check"], {
        cwd: missingRoot,
      });
      assert.notEqual(result.exitCode, 0);
      assert.match(
        result.stderr,
        /\/\/#verify:unclassified is missing a unique role tag/u,
      );
      assert.deepStrictEqual(await readRuns(missingRoot), []);
    } finally {
      await rm(missingRoot, { recursive: true, force: true });
    }

    const unknownRoot = await createWorkspace();
    try {
      await addRootTask(unknownRoot, "verify:unknown", ["quality:unknown"]);
      const result = await runCommand("pnpm", ["run", "check"], {
        cwd: unknownRoot,
      });
      assert.notEqual(result.exitCode, 0);
      assert.match(
        result.stderr,
        /\/\/#verify:unknown uses unknown role tag quality:unknown/u,
      );
      assert.deepStrictEqual(await readRuns(unknownRoot), []);
    } finally {
      await rm(unknownRoot, { recursive: true, force: true });
    }

    const conflictingRoot = await createWorkspace();
    try {
      await addRootTask(conflictingRoot, "verify:conflicting", [
        "quality:light",
        "work:repair",
      ]);
      const result = await runCommand("pnpm", ["run", "check"], {
        cwd: conflictingRoot,
      });
      assert.notEqual(result.exitCode, 0);
      assert.match(
        result.stderr,
        /\/\/#verify:conflicting has multiple role tags/u,
      );
      assert.deepStrictEqual(await readRuns(conflictingRoot), []);
    } finally {
      await rm(conflictingRoot, { recursive: true, force: true });
    }

    const reservedRoot = await createWorkspace();
    try {
      await addRootTask(reservedRoot, "test:custom", ["work:repair"]);
      const result = await runCommand("pnpm", ["run", "check"], {
        cwd: reservedRoot,
      });
      assert.notEqual(result.exitCode, 0);
      assert.match(result.stderr, /\/\/#test:custom.*work:repair/u);
      assert.deepStrictEqual(await readRuns(reservedRoot), []);
    } finally {
      await rm(reservedRoot, { recursive: true, force: true });
    }

    const mislabeledRequiredCases: readonly {
      readonly name: string;
      readonly role: string;
    }[] = [
      { name: "test", role: "quality:conditional" },
      { name: "test:dist", role: "quality:conditional" },
      { name: "lint", role: "work:on-demand" },
      { name: "typecheck", role: "quality:conditional" },
      { name: "format:check", role: "quality:fix" },
      { name: "boundaries", role: "quality:conditional" },
      { name: "boundaries", role: "work:on-demand" },
      { name: "check:smoke", role: "quality:conditional" },
      { name: "check:containers", role: "quality:conditional" },
    ];
    for (const testCase of mislabeledRequiredCases) {
      const root = await createWorkspace();
      try {
        await addRootTask(root, testCase.name, [testCase.role]);
        const result = await runCommand("pnpm", ["run", "check"], {
          cwd: root,
        });
        assert.notEqual(
          result.exitCode,
          0,
          `Expected ${testCase.name} with ${testCase.role} to fail`,
        );
        assert.ok(
          result.stderr.includes(`//#${testCase.name}`) &&
            result.stderr.includes(testCase.role),
          `Expected diagnostic to include task and role for //#${testCase.name} (${testCase.role}), got:\n${result.stderr}`,
        );
        assert.deepStrictEqual(await readRuns(root), []);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }

    const subpackageDistRoot = await createWorkspace();
    try {
      const appManifestPath = path.join(
        subpackageDistRoot,
        "packages",
        "app",
        "package.json",
      );
      const appManifest = await readJsonObject(appManifestPath);
      assert.ok(isRecord(appManifest.scripts));
      await writeFile(
        appManifestPath,
        JSON.stringify(
          {
            ...appManifest,
            scripts: {
              ...appManifest.scripts,
              "test:dist": "node ../../record.cjs package-test-dist",
            },
          },
          null,
          2,
        ),
      );
      const appTurboPath = path.join(
        subpackageDistRoot,
        "packages",
        "app",
        "turbo.json",
      );
      const appTurbo = await readJsonObject(appTurboPath);
      assert.ok(isRecord(appTurbo.tasks));
      await writeFile(
        appTurboPath,
        JSON.stringify(
          {
            ...appTurbo,
            tasks: {
              ...appTurbo.tasks,
              "test:dist": { dependsOn: [], tags: ["quality:conditional"] },
            },
          },
          null,
          2,
        ),
      );
      const result = await runCommand("pnpm", ["run", "check:full"], {
        cwd: subpackageDistRoot,
      });
      assert.notEqual(result.exitCode, 0);
      assert.ok(
        result.stderr.includes("@task-gates/app#test:dist") &&
          result.stderr.includes("quality:conditional"),
        result.stderr,
      );
      assert.deepStrictEqual(await readRuns(subpackageDistRoot), []);
    } finally {
      await rm(subpackageDistRoot, { recursive: true, force: true });
    }

    const spoofedRootPlaceholder = await createWorkspace();
    try {
      const appManifestPath = path.join(
        spoofedRootPlaceholder,
        "packages",
        "app",
        "package.json",
      );
      const appManifest = await readJsonObject(appManifestPath);
      assert.ok(isRecord(appManifest.scripts));
      await writeFile(
        appManifestPath,
        JSON.stringify(
          {
            ...appManifest,
            name: "@ykdz/reference-workspace-root",
            scripts: {
              ...appManifest.scripts,
              check: "node ../../record.cjs spoofed-check",
            },
          },
          null,
          2,
        ),
      );
      const appTurboPath = path.join(
        spoofedRootPlaceholder,
        "packages",
        "app",
        "turbo.json",
      );
      const appTurbo = await readJsonObject(appTurboPath);
      assert.ok(isRecord(appTurbo.tasks));
      await writeFile(
        appTurboPath,
        JSON.stringify(
          {
            ...appTurbo,
            tasks: {
              ...appTurbo.tasks,
              check: { dependsOn: [], tags: ["quality:conditional"] },
            },
          },
          null,
          2,
        ),
      );
      const result = await runCommand("pnpm", ["run", "check"], {
        cwd: spoofedRootPlaceholder,
      });
      assert.notEqual(result.exitCode, 0);
      assert.ok(
        result.stderr.includes("@ykdz/reference-workspace-root#check") &&
          result.stderr.includes("quality:conditional"),
        result.stderr,
      );
      assert.deepStrictEqual(await readRuns(spoofedRootPlaceholder), []);
    } finally {
      await rm(spoofedRootPlaceholder, { recursive: true, force: true });
    }

    const danglingRoot = await createWorkspace();
    try {
      await addRootTask(danglingRoot, "verify:bridge", undefined, [], {
        executable: false,
      });
      await addRootTask(
        danglingRoot,
        "verify:dangling",
        ["quality:light"],
        ["//#verify:bridge"],
        { executable: false },
      );
      const result = await runCommand("pnpm", ["run", "check"], {
        cwd: danglingRoot,
      });
      assert.notEqual(result.exitCode, 0);
      assert.match(
        result.stderr,
        /\/\/#verify:dangling declares dangling role tag quality:light/u,
      );
      assert.deepStrictEqual(await readRuns(danglingRoot), []);
    } finally {
      await rm(danglingRoot, { recursive: true, force: true });
    }
  });

  void it("rejects illegal transitive dependencies before execution", async () => {
    const onDemandRoot = await createWorkspace();
    try {
      await addRootTask(
        onDemandRoot,
        "verify:illegal",
        ["quality:light"],
        ["inspect:cache"],
      );
      const result = await runCommand("pnpm", ["run", "check"], {
        cwd: onDemandRoot,
      });
      assert.notEqual(result.exitCode, 0);
      assert.match(
        result.stderr,
        /inspect:cache.*transitively triggering role work:on-demand is not allowed/u,
      );
      assert.deepStrictEqual(await readRuns(onDemandRoot), []);
    } finally {
      await rm(onDemandRoot, { recursive: true, force: true });
    }

    const lightToHeavyRoot = await createWorkspace();
    try {
      await addRootTask(
        lightToHeavyRoot,
        "verify:light-to-heavy",
        ["quality:light"],
        ["test"],
      );
      const result = await runCommand("pnpm", ["run", "check"], {
        cwd: lightToHeavyRoot,
      });
      assert.notEqual(result.exitCode, 0);
      assert.match(
        result.stderr,
        /light check cannot transitively trigger heavy verification/u,
      );
      assert.deepStrictEqual(await readRuns(lightToHeavyRoot), []);
    } finally {
      await rm(lightToHeavyRoot, { recursive: true, force: true });
    }

    const conditionalDepRoot = await createWorkspace({
      conditionalHeavyDependency: true,
    });
    try {
      const result = await runCommand("pnpm", ["run", "check:heavy"], {
        cwd: conditionalDepRoot,
      });
      assert.notEqual(result.exitCode, 0);
      assert.match(
        result.stderr,
        /standard verification cannot transitively trigger conditional verification/u,
      );
      assert.deepStrictEqual(await readRuns(conditionalDepRoot), []);
    } finally {
      await rm(conditionalDepRoot, { recursive: true, force: true });
    }

    const leafToGateRoot = await createWorkspace();
    try {
      await addRootTask(
        leafToGateRoot,
        "verify:to-gate",
        ["quality:light"],
        ["//#check:heavy"],
      );
      const result = await runCommand("pnpm", ["run", "check"], {
        cwd: leafToGateRoot,
      });
      assert.notEqual(result.exitCode, 0);
      assert.match(
        result.stderr,
        /leaf tasks cannot depend on public aggregate gate entries/u,
      );
      assert.deepStrictEqual(await readRuns(leafToGateRoot), []);
    } finally {
      await rm(leafToGateRoot, { recursive: true, force: true });
    }
  });

  void it("scopes conditional verification exceptions strictly to the Scaffold author repository entry", async () => {
    const authorHeavyContainers = await createWorkspace();
    try {
      await addRootTask(authorHeavyContainers, "check:containers", [
        "quality:heavy",
      ]);
      const heavyInspection = inspectAuthorTaskGate(
        "check:full",
        authorHeavyContainers,
      );
      assert.deepStrictEqual(heavyInspection.diagnostics, []);
    } finally {
      await rm(authorHeavyContainers, { recursive: true, force: true });
    }

    const authorConditionalAllowed = await createWorkspace();
    try {
      await addRootTask(authorConditionalAllowed, "check:containers", [
        "quality:conditional",
      ]);
      const appManifestPath = path.join(
        authorConditionalAllowed,
        "packages",
        "app",
        "package.json",
      );
      const appManifest = await readJsonObject(appManifestPath);
      assert.ok(isRecord(appManifest.scripts));
      await writeFile(
        appManifestPath,
        JSON.stringify(
          {
            ...appManifest,
            name: "@ykdz/reference-workspace-root",
            scripts: {
              ...appManifest.scripts,
              check: "node ../../record.cjs ref-check",
              "check:heavy": "node ../../record.cjs ref-check-heavy",
              "check:full": "node ../../record.cjs ref-check-full",
              fix: "node ../../record.cjs ref-fix",
            },
          },
          null,
          2,
        ),
      );
      const appTurboPath = path.join(
        authorConditionalAllowed,
        "packages",
        "app",
        "turbo.json",
      );
      const appTurbo = await readJsonObject(appTurboPath);
      assert.ok(isRecord(appTurbo.tasks));
      await writeFile(
        appTurboPath,
        JSON.stringify(
          {
            ...appTurbo,
            tasks: {
              ...appTurbo.tasks,
              check: { dependsOn: [], tags: ["quality:conditional"] },
              "check:heavy": { dependsOn: [], tags: ["quality:conditional"] },
              "check:full": { dependsOn: [], tags: ["quality:conditional"] },
              fix: { dependsOn: [], tags: ["quality:conditional"] },
            },
          },
          null,
          2,
        ),
      );
      const inspection = inspectAuthorTaskGate(
        "check:full",
        authorConditionalAllowed,
      );
      assert.deepStrictEqual(inspection.diagnostics, []);
      assert.deepStrictEqual(
        inspection.conditionalTasks.map((task) => task.fullName).toSorted(),
        [
          "//#check:containers",
          "@ykdz/reference-workspace-root#check",
          "@ykdz/reference-workspace-root#check:full",
          "@ykdz/reference-workspace-root#check:heavy",
          "@ykdz/reference-workspace-root#fix",
        ],
      );
    } finally {
      await rm(authorConditionalAllowed, { recursive: true, force: true });
    }

    const authorRejectedCases: readonly {
      readonly label: string;
      readonly mutate: (root: string) => Promise<void>;
      readonly expectedTask: string;
      readonly expectedRole: string;
    }[] = [
      {
        label: "root check:containers as work:on-demand",
        mutate: (root) =>
          addRootTask(root, "check:containers", ["work:on-demand"]),
        expectedTask: "//#check:containers",
        expectedRole: "work:on-demand",
      },
      {
        label: "root check:other as quality:conditional",
        mutate: (root) =>
          addRootTask(root, "check:other", ["quality:conditional"]),
        expectedTask: "//#check:other",
        expectedRole: "quality:conditional",
      },
      {
        label: "subpackage check:containers as quality:conditional",
        mutate: async (root) => {
          const manifestPath = path.join(
            root,
            "packages",
            "app",
            "package.json",
          );
          const manifest = await readJsonObject(manifestPath);
          assert.ok(isRecord(manifest.scripts));
          await writeFile(
            manifestPath,
            JSON.stringify(
              {
                ...manifest,
                scripts: {
                  ...manifest.scripts,
                  "check:containers": "node ../../record.cjs sub-containers",
                },
              },
              null,
              2,
            ),
          );
          const turboPath = path.join(root, "packages", "app", "turbo.json");
          const turbo = await readJsonObject(turboPath);
          assert.ok(isRecord(turbo.tasks));
          await writeFile(
            turboPath,
            JSON.stringify(
              {
                ...turbo,
                tasks: {
                  ...turbo.tasks,
                  "check:containers": {
                    dependsOn: [],
                    tags: ["quality:conditional"],
                  },
                },
              },
              null,
              2,
            ),
          );
        },
        expectedTask: "@task-gates/app#check:containers",
        expectedRole: "quality:conditional",
      },
      {
        label: "reference-workspace-root check as work:on-demand",
        mutate: async (root) => {
          const manifestPath = path.join(
            root,
            "packages",
            "app",
            "package.json",
          );
          const manifest = await readJsonObject(manifestPath);
          assert.ok(isRecord(manifest.scripts));
          await writeFile(
            manifestPath,
            JSON.stringify(
              {
                ...manifest,
                name: "@ykdz/reference-workspace-root",
                scripts: {
                  ...manifest.scripts,
                  check: "node ../../record.cjs ref-check",
                },
              },
              null,
              2,
            ),
          );
          const turboPath = path.join(root, "packages", "app", "turbo.json");
          const turbo = await readJsonObject(turboPath);
          assert.ok(isRecord(turbo.tasks));
          await writeFile(
            turboPath,
            JSON.stringify(
              {
                ...turbo,
                tasks: {
                  ...turbo.tasks,
                  check: { dependsOn: [], tags: ["work:on-demand"] },
                },
              },
              null,
              2,
            ),
          );
        },
        expectedTask: "@ykdz/reference-workspace-root#check",
        expectedRole: "work:on-demand",
      },
      {
        label: "reference-workspace-root test as quality:conditional",
        mutate: async (root) => {
          const manifestPath = path.join(
            root,
            "packages",
            "app",
            "package.json",
          );
          const manifest = await readJsonObject(manifestPath);
          assert.ok(isRecord(manifest.scripts));
          await writeFile(
            manifestPath,
            JSON.stringify(
              {
                ...manifest,
                name: "@ykdz/reference-workspace-root",
              },
              null,
              2,
            ),
          );
          const turboPath = path.join(root, "packages", "app", "turbo.json");
          const turbo = await readJsonObject(turboPath);
          assert.ok(isRecord(turbo.tasks));
          await writeFile(
            turboPath,
            JSON.stringify(
              {
                ...turbo,
                tasks: {
                  ...turbo.tasks,
                  test: { dependsOn: [], tags: ["quality:conditional"] },
                },
              },
              null,
              2,
            ),
          );
        },
        expectedTask: "@ykdz/reference-workspace-root#test",
        expectedRole: "quality:conditional",
      },
    ];
    for (const testCase of authorRejectedCases) {
      const root = await createWorkspace();
      try {
        await testCase.mutate(root);
        const inspection = inspectAuthorTaskGate("check", root);
        assert.ok(
          inspection.diagnostics.some(
            (message) =>
              message.includes(testCase.expectedTask) &&
              message.includes(testCase.expectedRole),
          ),
          `Expected ${testCase.label} to fail with ${testCase.expectedTask} and ${testCase.expectedRole}, got: ${inspection.diagnostics.join("\n")}`,
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  void it("allows legal empty heavy layers, untagged bridge nodes, custom conditional tasks, and varied build roles", async () => {
    const root = await createWorkspace({
      omitHeavyTasks: true,
      withStandaloneConditionalTask: true,
    });
    try {
      await addRootTask(root, "bridge:checks", undefined, ["format:check"], {
        executable: false,
      });
      await addRootTask(root, "build:light", ["quality:light"]);
      await addRootTask(root, "build:conditional", ["quality:conditional"]);

      const heavyResult = await runCommand("pnpm", ["run", "check:heavy"], {
        cwd: root,
      });
      assert.equal(heavyResult.exitCode, 0, heavyResult.stderr);
      assert.match(
        heavyResult.stderr,
        /Heavy verification selected no tasks; skipping execution/u,
      );
      assert.deepStrictEqual(await readRuns(root), []);

      const fullResult = await runCommand("pnpm", ["run", "check:full"], {
        cwd: root,
      });
      assert.equal(fullResult.exitCode, 0, fullResult.stderr);
      assert.deepStrictEqual((await readRuns(root)).toSorted(), [
        "build:light",
        "package-build",
        "package-light",
        "root-light",
        "root-typecheck",
      ]);
      assert.match(
        fullResult.stderr,
        /Heavy verification selected no tasks; skipping execution/u,
      );
      assert.match(
        fullResult.stderr,
        /Conditional verification tasks not run:.*\/\/#build:conditional.*@task-gates\/app#verify:conditional|Conditional verification tasks not run:.*@task-gates\/app#verify:conditional.*\/\/#build:conditional/u,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  void it("delivers immediate stdin EOF to child scripts during check and fix without hanging", async () => {
    const root = await createWorkspace({
      readStdinInLight: true,
      readStdinInRepair: true,
      assertTurboStdinEof: true,
    });
    try {
      const checkResult = await runCommand(
        "node",
        [
          "--conditions=source",
          path.join(root, "scripts/task-gates.ts"),
          "check",
        ],
        { cwd: root, keepStdinOpen: true, timeoutMs: 5000 },
      );
      assert.equal(
        checkResult.timedOut,
        false,
        `check hung waiting on stdin:\n${checkResult.stderr}`,
      );
      assert.equal(checkResult.exitCode, 0, checkResult.stderr);

      const fixResult = await runCommand(
        "node",
        [
          "--conditions=source",
          path.join(root, "scripts/task-gates.ts"),
          "fix",
        ],
        { cwd: root, keepStdinOpen: true, timeoutMs: 5000 },
      );
      assert.equal(
        fixResult.timedOut,
        false,
        `fix hung waiting on stdin:\n${fixResult.stderr}`,
      );
      assert.equal(fixResult.exitCode, 0, fixResult.stderr);

      const runs = await readRuns(root);
      assert.ok(runs.includes("root-light-stdin:0"), runs.join("\n"));
      assert.ok(runs.includes("root-repair-stdin:0"), runs.join("\n"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
