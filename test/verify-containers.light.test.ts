import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const verifyContainersScript = fileURLToPath(
  new URL("../scripts/verify-containers.ts", import.meta.url),
);

interface CommandOutput {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runScript(
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
  },
): Promise<CommandOutput> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      ["--conditions=source", verifyContainersScript, ...args],
      {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", rejectPromise);
    child.once("close", (code, signal) => {
      resolvePromise({ code, signal, stdout, stderr });
    });
  });
}

async function createFakeRepoAndBin(tempRoot: string): Promise<{
  readonly repoDir: string;
  readonly binDir: string;
  readonly callLogPath: string;
}> {
  const repoDir = path.join(tempRoot, "repo");
  const binDir = path.join(tempRoot, "bin");
  const callLogPath = path.join(tempRoot, "calls.jsonl");
  await mkdir(path.join(repoDir, ".devcontainer"), { recursive: true });
  await mkdir(binDir, { recursive: true });
  await writeFile(
    path.join(repoDir, ".devcontainer", "devcontainer.json"),
    JSON.stringify({
      name: "test-repo",
      mounts: [
        {
          type: "volume",
          source: "cache-${devcontainerId}",
          target: "/cache",
        },
      ],
    }),
  );
  await writeFile(path.join(repoDir, "README.md"), "hello\n");
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn("git", ["init", "--quiet", "--initial-branch=main"], {
      cwd: repoDir,
      stdio: "inherit",
    });
    child.once("error", rejectPromise);
    child.once("close", (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`git init failed: ${String(code)}`));
    });
  });
  await writeFile(callLogPath, "", "utf8");

  const fakeDevcontainer = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_CALL_LOG, JSON.stringify({ cmd: "devcontainer", args }) + "\\n");
if (args[0] === "exec") {
  const failStage = process.env.FAKE_FAIL_EXEC_MATCH ?? "";
  if (failStage && args.join(" ").includes(failStage)) {
    process.stdout.write("simulated command stdout before failure\\n");
    process.stderr.write("simulated product error: " + failStage + "\\n");
    process.exit(1);
  }
}
process.exit(0);
`;

  const fakeDocker = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_CALL_LOG, JSON.stringify({ cmd: "docker", args }) + "\\n");
const sub = args[0];
if (sub === "ps") {
  if (process.env.FAKE_FAIL_DOCKER_PS === "1") {
    process.stderr.write("Cannot connect to the Docker daemon\\n");
    process.exit(1);
  }
  if (process.env.FAKE_NO_CONTAINER === "1") {
    process.exit(0);
  }
  process.stdout.write("fake-container-123\\n");
  process.exit(0);
}
if (sub === "rm") {
  if (process.env.FAKE_MISSING_CONTAINER === "1") {
    process.stderr.write("Error response from daemon: No such container: " + args.at(-1) + "\\n");
    process.exit(1);
  }
  if (process.env.FAKE_FAIL_CONTAINER_RM === "1") {
    process.stderr.write("Error response from daemon: removal of container is already in progress\\n");
    process.exit(1);
  }
  process.exit(0);
}
if (sub === "volume" && args[1] === "rm") {
  const volName = args.at(-1) ?? "";
  if (process.env.FAKE_MISSING_VOLUME === "1") {
    process.stderr.write("Error response from daemon: get " + volName + ": no such volume\\n");
    process.exit(1);
  }
  if (process.env.FAKE_FAIL_VOLUME_RM === "1") {
    process.stderr.write("Error response from daemon: volume is in use - " + volName + "\\n");
    process.exit(1);
  }
  if (process.env.FAKE_FAIL_FIRST_VOLUME_RM === "1" && volName.endsWith("-workspace")) {
    process.stderr.write("Error response from daemon: device is busy - " + volName + "\\n");
    process.exit(1);
  }
  process.exit(0);
}
if (sub === "logs") {
  if (process.env.FAKE_FAIL_LOGS === "1") {
    process.stderr.write("Error response from daemon: configured logging driver does not support reading\\n");
    process.exit(1);
  }
  process.stdout.write("container stdout line\\n");
  process.stderr.write("container stderr line\\n");
  process.exit(0);
}
if (sub === "inspect") {
  process.stdout.write(JSON.stringify({ Status: "running", ExitCode: 0, Error: "", OOMKilled: false }) + "\\n");
  process.exit(0);
}
if (sub === "exec") {
  if (args.some((a) => a.includes("find "))) {
    process.stdout.write("./test-results\\n./pnpm-debug.log\\n");
  }
  process.exit(0);
}
if (sub === "cp") {
  process.exit(0);
}
process.exit(0);
`;

  const devcontainerPath = path.join(binDir, "devcontainer");
  const dockerPath = path.join(binDir, "docker");
  await writeFile(devcontainerPath, fakeDevcontainer, "utf8");
  await writeFile(dockerPath, fakeDocker, "utf8");
  await chmod(devcontainerPath, 0o755);
  await chmod(dockerPath, 0o755);
  return { repoDir, binDir, callLogPath };
}

async function createFakePackagedBuildEnv(
  tempRoot: string,
  options: {
    readonly stalePresets: readonly string[];
    readonly currentPresets: readonly string[];
  },
): Promise<{
  readonly repoDir: string;
  readonly binDir: string;
  readonly callLogPath: string;
  readonly presetSourcePath: string;
}> {
  const { repoDir, binDir, callLogPath } = await createFakeRepoAndBin(tempRoot);
  const scaffoldPkgDir = path.join(repoDir, "packages", "scaffold");
  const distDir = path.join(scaffoldPkgDir, "dist");
  const templatesDir = path.join(scaffoldPkgDir, "templates");
  const presetSourcePath = path.join(tempRoot, "current-presets.json");

  await mkdir(distDir, { recursive: true });
  await mkdir(templatesDir, { recursive: true });
  await writeFile(
    presetSourcePath,
    JSON.stringify(options.currentPresets),
    "utf8",
  );
  await writeFile(
    path.join(templatesDir, "workspace-policy.json"),
    "{}\n",
    "utf8",
  );

  const renderFakeScaffoldCli = (presets: readonly string[]): string =>
    `#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("0.0.0-test\\n");
  process.exit(0);
}
if (args[0] === "--schema") {
  process.stdout.write("{}\\n");
  process.exit(0);
}
if (args[0] === "presets") {
  process.stdout.write(JSON.stringify({ data: { presets: ${JSON.stringify(
    presets.map((name) => ({ name })),
  )} } }) + "\\n");
  process.exit(0);
}
if (args[0] === "init") {
  const targetDir = args[1];
  mkdirSync(path.join(targetDir, ".devcontainer"), { recursive: true });
  writeFileSync(
    path.join(targetDir, ".devcontainer", "devcontainer.json"),
    JSON.stringify({ name: "generated-test" }),
  );
  if (process.env.FAKE_CALL_LOG) {
    appendFileSync(
      process.env.FAKE_CALL_LOG,
      JSON.stringify({ cmd: "scaffold-init", presets: ${JSON.stringify(presets)}, args }) + "\\n",
    );
  }
  process.exit(0);
}
process.exit(0);
`;

  const staleCliPath = path.join(distDir, "cli.js");
  await writeFile(
    staleCliPath,
    renderFakeScaffoldCli(options.stalePresets),
    "utf8",
  );
  await chmod(staleCliPath, 0o755);

  const fakeTurbo = `#!/usr/bin/env node
import { appendFileSync, chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_CALL_LOG, JSON.stringify({ cmd: "turbo", args }) + "\\n");
if (process.env.FAKE_FAIL_TURBO === "1") {
  process.stderr.write("simulated turbo build failure\\n");
  process.exit(1);
}
// Emit normal Turbo banner noise on stdout to verify JSON listing stays unpolluted.
process.stdout.write("• Running @ykdz/scaffold#build in 1 package\\n");
const presets = JSON.parse(readFileSync(process.env.FAKE_PRESET_SOURCE, "utf8"));
const distDir = path.join(process.cwd(), "packages", "scaffold", "dist");
const templatesDir = path.join(process.cwd(), "packages", "scaffold", "templates");
mkdirSync(distDir, { recursive: true });
mkdirSync(templatesDir, { recursive: true });
const cliSource = \`#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("0.0.0-test\\\\n");
  process.exit(0);
}
if (args[0] === "--schema") {
  process.stdout.write("{}\\\\n");
  process.exit(0);
}
if (args[0] === "presets") {
  process.stdout.write(JSON.stringify({ data: { presets: \${JSON.stringify(presets.map((name) => ({ name })))} } }) + "\\\\n");
  process.exit(0);
}
if (args[0] === "init") {
  const targetDir = args[1];
  mkdirSync(path.join(targetDir, ".devcontainer"), { recursive: true });
  writeFileSync(path.join(targetDir, ".devcontainer", "devcontainer.json"), JSON.stringify({ name: "generated-test" }));
  if (process.env.FAKE_CALL_LOG) {
    appendFileSync(process.env.FAKE_CALL_LOG, JSON.stringify({ cmd: "scaffold-init", presets: \${JSON.stringify(presets)}, args }) + "\\\\n");
  }
  process.exit(0);
}
process.exit(0);
\`;
const cliPath = path.join(distDir, "cli.js");
writeFileSync(cliPath, cliSource, "utf8");
chmodSync(cliPath, 0o755);
writeFileSync(path.join(templatesDir, "workspace-policy.json"), "{}\\n", "utf8");
process.exit(0);
`;

  const fakePnpm = `#!/usr/bin/env node
import { appendFileSync, copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_CALL_LOG, JSON.stringify({ cmd: "pnpm", args }) + "\\n");
const destIndex = args.indexOf("--pack-destination");
if (args.includes("pack") && destIndex >= 0 && args[destIndex + 1] !== undefined) {
  const packDir = args[destIndex + 1];
  mkdirSync(packDir, { recursive: true });
  const tarballPath = path.join(packDir, "ykdz-scaffold-test.tgz");
  copyFileSync(path.join(process.cwd(), "packages", "scaffold", "dist", "cli.js"), tarballPath);
  process.stdout.write(tarballPath + "\\n");
  process.exit(0);
}
process.stderr.write("unexpected fake pnpm args: " + args.join(" ") + "\\n");
process.exit(1);
`;

  const fakeNpm = `#!/usr/bin/env node
import { appendFileSync, chmodSync, copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_CALL_LOG, JSON.stringify({ cmd: "npm", args }) + "\\n");
const tarballPath = args.at(-1);
if (args[0] === "install" && tarballPath !== undefined) {
  const binOutDir = path.join(process.cwd(), "node_modules", ".bin");
  mkdirSync(binOutDir, { recursive: true });
  const dest = path.join(binOutDir, "scaffold");
  copyFileSync(tarballPath, dest);
  chmodSync(dest, 0o755);
  process.exit(0);
}
process.stderr.write("unexpected fake npm args: " + args.join(" ") + "\\n");
process.exit(1);
`;

  for (const [name, content] of [
    ["turbo", fakeTurbo],
    ["pnpm", fakePnpm],
    ["npm", fakeNpm],
  ] as const) {
    const filePath = path.join(binDir, name);
    await writeFile(filePath, content, "utf8");
    await chmod(filePath, 0o755);
  }

  return { repoDir, binDir, callLogPath, presetSourcePath };
}

async function readCalls(
  callLogPath: string,
): Promise<
  readonly { readonly cmd: string; readonly args: readonly string[] }[]
> {
  const raw = await readFile(callLogPath, "utf8");
  return raw
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { cmd: string; args: string[] });
}

async function cleanupPrintedManifest(output: string): Promise<void> {
  const match = /--cleanup-manifest\s+(\S+)/u.exec(output);
  if (match?.[1] !== undefined) {
    await rm(match[1], { force: true });
  }
}

void describe("verify-containers cleanup and diagnostics", () => {
  void it("fails non-zero without printing PASSED and continues removing remaining owned volumes when container and volume deletion fail", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "scaffold-vc-test-"));
    try {
      const { repoDir, binDir, callLogPath } =
        await createFakeRepoAndBin(tempRoot);
      const diagnosticsDir = path.join(tempRoot, "diagnostics");
      const result = await runScript(
        [
          "--scenario",
          "repo-devcontainer",
          "--diagnostics-dir",
          diagnosticsDir,
        ],
        {
          cwd: repoDir,
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            FAKE_CALL_LOG: callLogPath,
            FAKE_FAIL_CONTAINER_RM: "1",
            FAKE_FAIL_FIRST_VOLUME_RM: "1",
          },
        },
      );

      assert.notEqual(result.code, 0);
      assert.doesNotMatch(result.stdout, /PASSED/u);
      assert.match(result.stderr, /fake-container-123/u);
      assert.match(result.stderr, /workspace/u);
      assert.match(result.stderr, /device is busy/u);
      assert.match(result.stderr, /removal of container/u);

      const calls = await readCalls(callLogPath);
      const volumeRemoves = calls.filter(
        (call) =>
          call.cmd === "docker" &&
          call.args[0] === "volume" &&
          call.args[1] === "rm",
      );
      assert.equal(
        volumeRemoves.length,
        2,
        `expected both owned volumes to be attempted after earlier failures, got: ${JSON.stringify(volumeRemoves)}`,
      );
      await cleanupPrintedManifest(`${result.stdout}\n${result.stderr}`);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("collects stage, output, container logs, and artifacts before teardown and surfaces both product and cleanup failures", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "scaffold-vc-test-"));
    try {
      const { repoDir, binDir, callLogPath } =
        await createFakeRepoAndBin(tempRoot);
      const diagnosticsDir = path.join(tempRoot, "diagnostics");
      const result = await runScript(
        [
          "--scenario",
          "repo-devcontainer",
          "--diagnostics-dir",
          diagnosticsDir,
        ],
        {
          cwd: repoDir,
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            FAKE_CALL_LOG: callLogPath,
            FAKE_FAIL_EXEC_MATCH: "pnpm run fix",
            FAKE_FAIL_CONTAINER_RM: "1",
            FAKE_FAIL_FIRST_VOLUME_RM: "1",
          },
        },
      );

      assert.notEqual(result.code, 0);
      assert.doesNotMatch(result.stdout, /PASSED/u);
      assert.match(result.stderr, /pnpm run fix/u);
      assert.match(result.stderr, /fake-container-123/u);
      assert.match(result.stderr, /device is busy/u);
      assert.match(result.stderr, /removal of container/u);

      const calls = await readCalls(callLogPath);
      const logsIndex = calls.findIndex(
        (call) => call.cmd === "docker" && call.args[0] === "logs",
      );
      const removeIndex = calls.findIndex(
        (call) => call.cmd === "docker" && call.args[0] === "rm",
      );
      assert.ok(logsIndex >= 0, "expected docker logs to be captured");
      assert.ok(
        removeIndex > logsIndex,
        "expected diagnostics before teardown",
      );

      const scenarioDiagDir = path.join(diagnosticsDir, "repo-devcontainer");
      const failureMeta = JSON.parse(
        await readFile(path.join(scenarioDiagDir, "failure.json"), "utf8"),
      ) as {
        readonly scenarioId: string;
        readonly stage: string;
        readonly error: string;
        readonly containerId: string;
        readonly ownedVolumes: readonly string[];
      };
      assert.equal(failureMeta.scenarioId, "repo-devcontainer");
      assert.match(failureMeta.stage, /pnpm run fix/u);
      assert.equal(failureMeta.containerId, "fake-container-123");
      assert.equal(failureMeta.ownedVolumes.length, 2);

      const containerLog = await readFile(
        path.join(scenarioDiagDir, "container.log"),
        "utf8",
      );
      assert.match(containerLog, /container stdout line/u);
      assert.match(containerLog, /container stderr line/u);

      const commandOutput = await readFile(
        path.join(scenarioDiagDir, "command-output.log"),
        "utf8",
      );
      assert.match(commandOutput, /simulated command stdout before failure/u);
      assert.match(commandOutput, /simulated product error: pnpm run fix/u);

      const diagCopies = calls.filter(
        (call) =>
          call.cmd === "docker" &&
          call.args[0] === "cp" &&
          call.args[1]?.startsWith("fake-container-123:"),
      );
      assert.ok(
        diagCopies.some((call) => call.args[1]?.endsWith("/test-results")),
        "expected test-results artifact copy",
      );
      assert.ok(
        diagCopies.some((call) => call.args[1]?.endsWith("/pnpm-debug.log")),
        "expected install log artifact copy",
      );
      await cleanupPrintedManifest(`${result.stdout}\n${result.stderr}`);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("preserves the original product error and records diagnostics collection failure when docker logs fails", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "scaffold-vc-test-"));
    try {
      const { repoDir, binDir, callLogPath } =
        await createFakeRepoAndBin(tempRoot);
      const diagnosticsDir = path.join(tempRoot, "diagnostics");
      const result = await runScript(
        [
          "--scenario",
          "repo-devcontainer",
          "--diagnostics-dir",
          diagnosticsDir,
        ],
        {
          cwd: repoDir,
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            FAKE_CALL_LOG: callLogPath,
            FAKE_FAIL_EXEC_MATCH: "pnpm run fix",
            FAKE_FAIL_LOGS: "1",
          },
        },
      );

      assert.notEqual(result.code, 0);
      assert.doesNotMatch(result.stdout, /PASSED/u);
      assert.match(result.stderr, /pnpm run fix/u);
      assert.match(
        result.stderr,
        /configured logging driver does not support reading/u,
      );

      const failureMeta = JSON.parse(
        await readFile(
          path.join(diagnosticsDir, "repo-devcontainer", "failure.json"),
          "utf8",
        ),
      ) as {
        readonly stage: string;
        readonly diagnosticsErrors: readonly string[];
      };
      assert.match(failureMeta.stage, /pnpm run fix/u);
      assert.ok(
        failureMeta.diagnosticsErrors.some((entry) =>
          entry.includes("configured logging driver does not support reading"),
        ),
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("treats already-removed containers and volumes as clean and reports daemon list failures while still removing volumes", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "scaffold-vc-test-"));
    try {
      const { repoDir, binDir, callLogPath } =
        await createFakeRepoAndBin(tempRoot);
      const missingRes = await runScript(["--scenario", "repo-devcontainer"], {
        cwd: repoDir,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          FAKE_CALL_LOG: callLogPath,
          FAKE_MISSING_CONTAINER: "1",
          FAKE_MISSING_VOLUME: "1",
        },
      });
      assert.equal(missingRes.code, 0, missingRes.stderr);
      assert.match(missingRes.stdout, /PASSED/u);

      const listFailLog = path.join(tempRoot, "list-fail.jsonl");
      const psFailDiagDir = path.join(tempRoot, "ps-fail-diag");
      await writeFile(listFailLog, "", "utf8");
      const psFailRes = await runScript(
        ["--scenario", "repo-devcontainer", "--diagnostics-dir", psFailDiagDir],
        {
          cwd: repoDir,
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            FAKE_CALL_LOG: listFailLog,
            FAKE_FAIL_DOCKER_PS: "1",
          },
        },
      );
      assert.notEqual(psFailRes.code, 0);
      assert.doesNotMatch(psFailRes.stdout, /PASSED/u);
      assert.match(psFailRes.stderr, /Cannot connect to the Docker daemon/u);
      const psFailCalls = await readCalls(listFailLog);
      assert.equal(
        psFailCalls.filter(
          (call) =>
            call.cmd === "docker" &&
            call.args[0] === "volume" &&
            call.args[1] === "rm",
        ).length,
        2,
        "expected volume cleanup to continue after docker ps failure",
      );
      await cleanupPrintedManifest(`${psFailRes.stdout}\n${psFailRes.stderr}`);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("retains resources with --keep-resources and supports idempotent retry via --cleanup-manifest", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "scaffold-vc-test-"));
    try {
      const { repoDir, binDir, callLogPath } =
        await createFakeRepoAndBin(tempRoot);
      const keepRes = await runScript(
        ["--scenario", "repo-devcontainer", "--keep-resources"],
        {
          cwd: repoDir,
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            FAKE_CALL_LOG: callLogPath,
          },
        },
      );
      assert.equal(keepRes.code, 0, keepRes.stderr);
      assert.match(keepRes.stdout, /retained/iu);

      const manifestMatch = /--cleanup-manifest\s+(\S+)/u.exec(
        `${keepRes.stdout}\n${keepRes.stderr}`,
      );
      assert.ok(
        manifestMatch?.[1] !== undefined,
        `expected --cleanup-manifest retry command in output:\n${keepRes.stdout}\n${keepRes.stderr}`,
      );
      const manifestPath = manifestMatch[1];

      const keepCalls = await readCalls(callLogPath);
      assert.equal(
        keepCalls.filter(
          (call) =>
            call.cmd === "docker" &&
            (call.args[0] === "rm" ||
              (call.args[0] === "volume" && call.args[1] === "rm")),
        ).length,
        0,
        "expected --keep-resources to skip destroying containers and volumes",
      );

      // First retry fails on the workspace volume while keeping the manifest for another retry.
      const retryFailLog = path.join(tempRoot, "retry-fail.jsonl");
      await writeFile(retryFailLog, "", "utf8");
      const retryFail = await runScript(["--cleanup-manifest", manifestPath], {
        cwd: repoDir,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          FAKE_CALL_LOG: retryFailLog,
          FAKE_FAIL_FIRST_VOLUME_RM: "1",
        },
      });
      assert.notEqual(retryFail.code, 0);
      assert.match(retryFail.stderr, /device is busy/u);

      // Second retry succeeds even when container and volume are already gone.
      const retryOkLog = path.join(tempRoot, "retry-ok.jsonl");
      await writeFile(retryOkLog, "", "utf8");
      const retryOk = await runScript(["--cleanup-manifest", manifestPath], {
        cwd: repoDir,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          FAKE_CALL_LOG: retryOkLog,
          FAKE_MISSING_CONTAINER: "1",
          FAKE_MISSING_VOLUME: "1",
        },
      });
      assert.equal(retryOk.code, 0, retryOk.stderr);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("aborts active exec on SIGTERM, collects diagnostics before cleanup, and exits non-zero", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "scaffold-vc-test-"));
    try {
      const { repoDir, binDir, callLogPath } =
        await createFakeRepoAndBin(tempRoot);
      const devcontainerPath = path.join(binDir, "devcontainer");
      const sleepingDevcontainer = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_CALL_LOG, JSON.stringify({ cmd: "devcontainer", args }) + "\\n");
if (args[0] === "exec" && args.join(" ").includes("pnpm run fix")) {
  process.stdout.write("READY_TO_INTERRUPT\\n");
  setTimeout(() => process.exit(0), 30_000);
} else {
  process.exit(0);
}
`;
      await writeFile(devcontainerPath, sleepingDevcontainer, "utf8");
      await chmod(devcontainerPath, 0o755);

      const diagnosticsDir = path.join(tempRoot, "diagnostics");
      const child = spawn(
        process.execPath,
        [
          "--conditions=source",
          verifyContainersScript,
          "--scenario",
          "repo-devcontainer",
          "--diagnostics-dir",
          diagnosticsDir,
        ],
        {
          cwd: repoDir,
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            FAKE_CALL_LOG: callLogPath,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

      let stdout = "";
      let stderr = "";
      let sentSignal = false;
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        if (!sentSignal && stdout.includes("READY_TO_INTERRUPT")) {
          sentSignal = true;
          child.kill("SIGTERM");
        }
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });

      const outcome = await new Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>((resolvePromise, rejectPromise) => {
        child.once("error", rejectPromise);
        child.once("close", (code, signal) => resolvePromise({ code, signal }));
      });

      assert.equal(sentSignal, true, "expected exec to reach interrupt point");
      assert.notEqual(outcome.code, 0);
      assert.doesNotMatch(stdout, /PASSED/u);
      assert.match(stderr, /SIGTERM/u);

      const calls = await readCalls(callLogPath);
      const logsIndex = calls.findIndex(
        (call) => call.cmd === "docker" && call.args[0] === "logs",
      );
      const rmIndex = calls.findIndex(
        (call) => call.cmd === "docker" && call.args[0] === "rm",
      );
      assert.ok(logsIndex >= 0, "expected diagnostics logs on SIGTERM");
      assert.ok(rmIndex > logsIndex, "expected cleanup after diagnostics");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("refreshes stale built outputs via Turbo before listing preset scenarios", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "scaffold-vc-test-"));
    try {
      const { repoDir, binDir, callLogPath, presetSourcePath } =
        await createFakePackagedBuildEnv(tempRoot, {
          stalePresets: ["old-preset"],
          currentPresets: ["new-preset"],
        });

      const result = await runScript(["--list-preset-scenarios-json"], {
        cwd: repoDir,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          FAKE_CALL_LOG: callLogPath,
          FAKE_PRESET_SOURCE: presetSourcePath,
        },
      });

      assert.equal(result.code, 0, result.stderr);
      assert.deepStrictEqual(JSON.parse(result.stdout), ["new-preset"]);

      const calls = await readCalls(callLogPath);
      const turboIndex = calls.findIndex(
        (call) =>
          call.cmd === "turbo" &&
          call.args.includes("run") &&
          call.args.includes("@ykdz/scaffold#build"),
      );
      const packIndex = calls.findIndex(
        (call) => call.cmd === "pnpm" && call.args.includes("pack"),
      );
      assert.ok(
        turboIndex >= 0,
        `expected turbo run @ykdz/scaffold#build, got: ${JSON.stringify(calls)}`,
      );
      assert.ok(
        packIndex > turboIndex,
        "expected Turbo build to complete before packing",
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("refreshes stale built outputs for --scenario execution and refuses to fall back when Turbo fails", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "scaffold-vc-test-"));
    try {
      const { repoDir, binDir, callLogPath, presetSourcePath } =
        await createFakePackagedBuildEnv(tempRoot, {
          stalePresets: ["old-preset"],
          currentPresets: ["new-preset"],
        });

      const failRes = await runScript(["--list-preset-scenarios-json"], {
        cwd: repoDir,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          FAKE_CALL_LOG: callLogPath,
          FAKE_PRESET_SOURCE: presetSourcePath,
          FAKE_FAIL_TURBO: "1",
        },
      });
      assert.notEqual(failRes.code, 0);
      assert.equal(failRes.stdout, "");
      assert.match(failRes.stderr, /simulated turbo build failure/u);
      const failCalls = await readCalls(callLogPath);
      assert.equal(
        failCalls.some((call) => call.cmd === "pnpm"),
        false,
        "expected stale dist/ not to be packed when Turbo build fails",
      );

      const runLogPath = path.join(tempRoot, "run-calls.jsonl");
      await writeFile(runLogPath, "", "utf8");
      const runRes = await runScript(["--scenario", "new-preset"], {
        cwd: repoDir,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          FAKE_CALL_LOG: runLogPath,
          FAKE_PRESET_SOURCE: presetSourcePath,
        },
      });
      assert.equal(runRes.code, 0, runRes.stderr);
      assert.match(runRes.stdout, /==> \[new-preset\] PASSED/u);
      const runCalls = await readCalls(runLogPath);
      const initCall = runCalls.find((call) => call.cmd === "scaffold-init");
      assert.ok(initCall !== undefined, "expected scaffold init to execute");
      assert.deepStrictEqual(
        (initCall as unknown as { readonly presets: readonly string[] })
          .presets,
        ["new-preset"],
      );
      const turboCallIndex = runCalls.findIndex(
        (call) =>
          call.cmd === "turbo" && call.args.includes("@ykdz/scaffold#build"),
      );
      const initCallIndex = runCalls.findIndex(
        (call) => call.cmd === "scaffold-init",
      );
      assert.ok(turboCallIndex >= 0 && initCallIndex > turboCallIndex);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
