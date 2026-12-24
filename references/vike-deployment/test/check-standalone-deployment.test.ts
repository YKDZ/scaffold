import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const deploymentScriptSource = fileURLToPath(
  new URL("../scripts/check-standalone-deployment.ts", import.meta.url),
);

interface CommandOutput {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runScript(
  scriptPath: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
  },
): Promise<CommandOutput> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      ["--conditions=source", scriptPath, ...args],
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

async function createFakeDeploymentEnv(tempRoot: string): Promise<{
  readonly workspaceRoot: string;
  readonly deploymentDir: string;
  readonly scriptPath: string;
  readonly webDir: string;
  readonly binDir: string;
  readonly callLogPath: string;
  readonly port: number;
  readonly closeServer: () => Promise<void>;
}> {
  const workspaceRoot = path.join(tempRoot, "workspace");
  const deploymentDir = path.join(workspaceRoot, "references/vike-deployment");
  const scriptsDir = path.join(deploymentDir, "scripts");
  const scriptPath = path.join(scriptsDir, "check-standalone-deployment.ts");
  const webDir = path.join(workspaceRoot, "references/vike-web");
  const binDir = path.join(tempRoot, "bin");
  const callLogPath = path.join(tempRoot, "calls.jsonl");

  await mkdir(scriptsDir, { recursive: true });
  await mkdir(webDir, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await writeFile(
    path.join(workspaceRoot, "pnpm-workspace.yaml"),
    "packages:\n  - references/*\n",
    "utf8",
  );
  await writeFile(
    path.join(webDir, "package.json"),
    JSON.stringify({ name: "@ykdz/reference-vike-web", private: true }),
    "utf8",
  );
  await copyFile(deploymentScriptSource, scriptPath);
  await writeFile(callLogPath, "", "utf8");

  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("ok");
  });
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const port = (server.address() as AddressInfo).port;
  const closeServer = (): Promise<void> =>
    new Promise((resolvePromise, rejectPromise) => {
      server.close((error) => {
        if (error !== undefined) rejectPromise(error);
        else resolvePromise();
      });
    });

  const fakeDocker = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_CALL_LOG, JSON.stringify({ cmd: "docker", args }) + "\\n");
const sub = args[0];

if (sub === "buildx" && args[1] === "build") {
  const targetIdx = args.indexOf("--target");
  const target = targetIdx >= 0 ? args[targetIdx + 1] : "";
  if (process.env.FAKE_FAIL_BUILD_TARGET === target) {
    process.stderr.write("simulated build failure for " + target + "\\n");
    process.exit(1);
  }
  process.exit(0);
}
if (sub === "volume" && args[1] === "create") {
  process.stdout.write(args[2] + "\\n");
  process.exit(0);
}
if (sub === "network" && args[1] === "create") {
  process.stdout.write("net-id\\n");
  process.exit(0);
}
if (sub === "port") {
  if (args[1]?.includes("-unprepared-") || args[1]?.includes("-legacy-")) {
    process.stdout.write("0.0.0.0:1\\n");
  } else {
    process.stdout.write("0.0.0.0:" + process.env.FAKE_SERVER_PORT + "\\n");
  }
  process.exit(0);
}
if (sub === "inspect") {
  const format = args[1] ?? "";
  const container = args[2] ?? "";
  if (format === "--format={{.State.Running}}") {
    process.stdout.write("true\\n");
    process.exit(0);
  }
  if (format === "--format={{.State.Status}}:{{.State.ExitCode}}") {
    if (container.includes("-preparation-")) {
      process.stdout.write("exited:0\\n");
    } else {
      process.stdout.write("exited:1\\n");
    }
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ Status: "exited", ExitCode: 1, Error: "", OOMKilled: false }) + "\\n");
  process.exit(0);
}
if (sub === "logs") {
  const container = args[1] ?? "";
  if (process.env.FAKE_FAIL_LOGS === "1") {
    process.stderr.write("Error response from daemon: logging driver unavailable\\n");
    process.exit(1);
  }
  if (container.includes("-unprepared-")) {
    process.stderr.write("DATABASE_NOT_READY: missing todos table\\n");
  } else if (container.includes("-legacy-")) {
    process.stderr.write("DATABASE_NOT_READY: no such column: todos.completed\\n");
  } else {
    process.stdout.write("logs for " + container + "\\n");
  }
  process.exit(0);
}
if (sub === "run") {
  process.stdout.write(JSON.stringify({ id: 1, title: "Write generated project E2E test 1", completed: 0, created_at: "2026-12-24" }) + "\\n");
  process.exit(0);
}
if (sub === "rm") {
  const name = args.at(-1) ?? "";
  if (process.env.FAKE_MISSING_RESOURCES === "1") {
    process.stderr.write("Error response from daemon: No such container: " + name + "\\n");
    process.exit(1);
  }
  if (process.env.FAKE_FAIL_CONTAINER_RM === "1" && name.includes("-standalone-")) {
    process.stderr.write("Error response from daemon: container removal failed for " + name + "\\n");
    process.exit(1);
  }
  process.exit(0);
}
if (sub === "volume" && args[1] === "rm") {
  const name = args.at(-1) ?? "";
  if (process.env.FAKE_MISSING_RESOURCES === "1") {
    process.stderr.write("Error response from daemon: get " + name + ": no such volume\\n");
    process.exit(1);
  }
  if (process.env.FAKE_FAIL_VOLUME_RM === "1" && name.includes("-standalone-")) {
    process.stderr.write("Error response from daemon: device is busy for " + name + "\\n");
    process.exit(1);
  }
  process.exit(0);
}
if (sub === "network" && args[1] === "rm") {
  const name = args.at(-1) ?? "";
  if (process.env.FAKE_MISSING_RESOURCES === "1") {
    process.stderr.write("Error response from daemon: network " + name + " not found\\n");
    process.exit(1);
  }
  if (process.env.FAKE_FAIL_NETWORK_RM === "1") {
    process.stderr.write("Error response from daemon: network has active endpoints\\n");
    process.exit(1);
  }
  process.exit(0);
}
if (sub === "image" && args[1] === "rm") {
  const name = args.at(-1) ?? "";
  if (process.env.FAKE_MISSING_RESOURCES === "1") {
    process.stderr.write("Error response from daemon: No such image: " + name + "\\n");
    process.exit(1);
  }
  if (process.env.FAKE_FAIL_IMAGE_RM === "1" && name.includes("runtime:")) {
    process.stderr.write("Error response from daemon: image is being used\\n");
    process.exit(1);
  }
  process.exit(0);
}
process.exit(0);
`;

  const fakePnpm = `#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_CALL_LOG, JSON.stringify({ cmd: "pnpm", args }) + "\\n");
if (process.env.FAKE_WRITE_PLAYWRIGHT_ARTIFACTS === "1") {
  const testResults = path.join(process.env.FAKE_WEB_DIR, "test-results");
  const reportDir = path.join(process.env.FAKE_WEB_DIR, "playwright-report");
  mkdirSync(testResults, { recursive: true });
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(path.join(testResults, "trace.txt"), "trace data\\n");
  writeFileSync(path.join(reportDir, "index.html"), "<html>report</html>\\n");
}
if (process.env.FAKE_FAIL_PNPM === "1") {
  process.stderr.write("simulated playwright failure\\n");
  process.exit(1);
}
process.exit(0);
`;

  const dockerPath = path.join(binDir, "docker");
  const pnpmPath = path.join(binDir, "pnpm");
  await writeFile(dockerPath, fakeDocker, "utf8");
  await writeFile(pnpmPath, fakePnpm, "utf8");
  await chmod(dockerPath, 0o755);
  await chmod(pnpmPath, 0o755);

  return {
    workspaceRoot,
    deploymentDir,
    scriptPath,
    webDir,
    binDir,
    callLogPath,
    port,
    closeServer,
  };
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

void describe("check-standalone-deployment cleanup and diagnostics", () => {
  void it("fails non-zero without printing PASSED and continues cleaning all remaining owned resources when deletions fail", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "vike-deploy-test-"));
    const env = await createFakeDeploymentEnv(tempRoot);
    try {
      const result = await runScript(env.scriptPath, [], {
        cwd: env.deploymentDir,
        env: {
          ...process.env,
          PATH: `${env.binDir}:${process.env.PATH ?? ""}`,
          FAKE_CALL_LOG: env.callLogPath,
          FAKE_SERVER_PORT: String(env.port),
          FAKE_WEB_DIR: env.webDir,
          FAKE_FAIL_CONTAINER_RM: "1",
          FAKE_FAIL_VOLUME_RM: "1",
          FAKE_FAIL_NETWORK_RM: "1",
          FAKE_FAIL_IMAGE_RM: "1",
        },
      });

      assert.notEqual(result.code, 0);
      assert.doesNotMatch(result.stdout, /PASSED/u);
      assert.match(result.stderr, /container removal failed/u);
      assert.match(result.stderr, /device is busy/u);
      assert.match(result.stderr, /network has active endpoints/u);
      assert.match(result.stderr, /image is being used/u);

      const calls = await readCalls(env.callLogPath);
      const containerRemoves = calls.filter(
        (call) => call.cmd === "docker" && call.args[0] === "rm",
      );
      const volumeRemoves = calls.filter(
        (call) =>
          call.cmd === "docker" &&
          call.args[0] === "volume" &&
          call.args[1] === "rm",
      );
      const networkRemoves = calls.filter(
        (call) =>
          call.cmd === "docker" &&
          call.args[0] === "network" &&
          call.args[1] === "rm",
      );
      const imageRemoves = calls.filter(
        (call) =>
          call.cmd === "docker" &&
          call.args[0] === "image" &&
          call.args[1] === "rm",
      );
      assert.equal(containerRemoves.length, 5);
      assert.equal(volumeRemoves.length, 4);
      assert.equal(networkRemoves.length, 1);
      assert.equal(imageRemoves.length, 2);
      await cleanupPrintedManifest(`${result.stdout}\n${result.stderr}`);
    } finally {
      await env.closeServer();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("saves phase, container logs, and Playwright artifacts before teardown and reports both product and cleanup failures", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "vike-deploy-test-"));
    const env = await createFakeDeploymentEnv(tempRoot);
    const diagnosticsDir = path.join(tempRoot, "diagnostics");
    try {
      const result = await runScript(
        env.scriptPath,
        ["--diagnostics-dir", diagnosticsDir],
        {
          cwd: env.deploymentDir,
          env: {
            ...process.env,
            PATH: `${env.binDir}:${process.env.PATH ?? ""}`,
            FAKE_CALL_LOG: env.callLogPath,
            FAKE_SERVER_PORT: String(env.port),
            FAKE_WEB_DIR: env.webDir,
            FAKE_WRITE_PLAYWRIGHT_ARTIFACTS: "1",
            FAKE_FAIL_PNPM: "1",
            FAKE_FAIL_CONTAINER_RM: "1",
            FAKE_FAIL_VOLUME_RM: "1",
          },
        },
      );

      assert.notEqual(result.code, 0);
      assert.doesNotMatch(result.stdout, /PASSED/u);
      assert.match(
        result.stderr,
        /Deployment mode standalone failed during e2e/u,
      );
      assert.match(result.stderr, /simulated playwright failure/u);
      assert.match(result.stderr, /container removal failed/u);
      assert.match(result.stderr, /device is busy/u);

      const calls = await readCalls(env.callLogPath);
      const logsIndex = calls.findIndex(
        (call) => call.cmd === "docker" && call.args[0] === "logs",
      );
      const rmIndex = calls.findIndex(
        (call) => call.cmd === "docker" && call.args[0] === "rm",
      );
      assert.ok(logsIndex >= 0, "expected docker logs before teardown");
      assert.ok(rmIndex > logsIndex, "expected cleanup after diagnostics");

      const failureMeta = JSON.parse(
        await readFile(path.join(diagnosticsDir, "failure.json"), "utf8"),
      ) as {
        readonly phase: string;
        readonly error: string;
      };
      assert.match(failureMeta.phase, /standalone.*e2e/u);
      assert.match(failureMeta.error, /simulated playwright failure/u);

      const traceContent = await readFile(
        path.join(diagnosticsDir, "test-results/trace.txt"),
        "utf8",
      );
      assert.match(traceContent, /trace data/u);
      const reportContent = await readFile(
        path.join(diagnosticsDir, "playwright-report/index.html"),
        "utf8",
      );
      assert.match(reportContent, /report/u);
      await cleanupPrintedManifest(`${result.stdout}\n${result.stderr}`);
    } finally {
      await env.closeServer();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("preserves the original product error and records diagnostics collection failure when docker logs fails", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "vike-deploy-test-"));
    const env = await createFakeDeploymentEnv(tempRoot);
    const diagnosticsDir = path.join(tempRoot, "diagnostics");
    try {
      const result = await runScript(
        env.scriptPath,
        ["--diagnostics-dir", diagnosticsDir],
        {
          cwd: env.deploymentDir,
          env: {
            ...process.env,
            PATH: `${env.binDir}:${process.env.PATH ?? ""}`,
            FAKE_CALL_LOG: env.callLogPath,
            FAKE_SERVER_PORT: String(env.port),
            FAKE_WEB_DIR: env.webDir,
            FAKE_FAIL_PNPM: "1",
            FAKE_FAIL_LOGS: "1",
          },
        },
      );

      assert.notEqual(result.code, 0);
      assert.doesNotMatch(result.stdout, /PASSED/u);
      assert.match(result.stderr, /simulated playwright failure/u);
      assert.match(result.stderr, /logging driver unavailable/u);

      const failureMeta = JSON.parse(
        await readFile(path.join(diagnosticsDir, "failure.json"), "utf8"),
      ) as { readonly diagnosticsErrors: readonly string[] };
      assert.ok(
        failureMeta.diagnosticsErrors.some((entry) =>
          entry.includes("logging driver unavailable"),
        ),
      );
    } finally {
      await env.closeServer();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("skips uncreated resources after early build failure and treats already-removed resources as clean", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "vike-deploy-test-"));
    const env = await createFakeDeploymentEnv(tempRoot);
    try {
      const earlyFailDiagDir = path.join(tempRoot, "early-fail-diag");
      const earlyFail = await runScript(
        env.scriptPath,
        ["--diagnostics-dir", earlyFailDiagDir],
        {
          cwd: env.deploymentDir,
          env: {
            ...process.env,
            PATH: `${env.binDir}:${process.env.PATH ?? ""}`,
            FAKE_CALL_LOG: env.callLogPath,
            FAKE_SERVER_PORT: String(env.port),
            FAKE_WEB_DIR: env.webDir,
            FAKE_FAIL_BUILD_TARGET: "standalone",
            FAKE_MISSING_RESOURCES: "1",
          },
        },
      );
      assert.notEqual(earlyFail.code, 0);
      assert.match(earlyFail.stderr, /simulated build failure for standalone/u);
      assert.doesNotMatch(earlyFail.stderr, /cleanup failed/iu);
      const earlyCalls = await readCalls(env.callLogPath);
      const earlyRemovals = earlyCalls.filter(
        (call) =>
          call.cmd === "docker" &&
          (call.args[0] === "rm" ||
            (call.args[0] === "volume" && call.args[1] === "rm") ||
            (call.args[0] === "network" && call.args[1] === "rm")),
      );
      assert.equal(earlyRemovals.length, 0);

      const missingOkLog = path.join(tempRoot, "missing-ok.jsonl");
      await writeFile(missingOkLog, "", "utf8");
      const missingOk = await runScript(env.scriptPath, [], {
        cwd: env.deploymentDir,
        env: {
          ...process.env,
          PATH: `${env.binDir}:${process.env.PATH ?? ""}`,
          FAKE_CALL_LOG: missingOkLog,
          FAKE_SERVER_PORT: String(env.port),
          FAKE_WEB_DIR: env.webDir,
          FAKE_MISSING_RESOURCES: "1",
        },
      });
      assert.equal(missingOk.code, 0, missingOk.stderr);
      assert.match(missingOk.stdout, /PASSED/u);
    } finally {
      await env.closeServer();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("retains resources with --keep-resources and supports idempotent retry via --cleanup-manifest", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "vike-deploy-test-"));
    const env = await createFakeDeploymentEnv(tempRoot);
    try {
      const kept = await runScript(env.scriptPath, ["--keep-resources"], {
        cwd: env.deploymentDir,
        env: {
          ...process.env,
          PATH: `${env.binDir}:${process.env.PATH ?? ""}`,
          FAKE_CALL_LOG: env.callLogPath,
          FAKE_SERVER_PORT: String(env.port),
          FAKE_WEB_DIR: env.webDir,
        },
      });
      assert.equal(kept.code, 0, kept.stderr);
      assert.match(kept.stdout, /retained/iu);

      const manifestMatch = /--cleanup-manifest\s+(\S+)/u.exec(
        `${kept.stdout}\n${kept.stderr}`,
      );
      assert.ok(
        manifestMatch?.[1] !== undefined,
        `expected --cleanup-manifest retry command:\n${kept.stdout}\n${kept.stderr}`,
      );
      const manifestPath = manifestMatch[1];

      const keptCalls = await readCalls(env.callLogPath);
      assert.equal(
        keptCalls.filter(
          (call) =>
            call.cmd === "docker" &&
            (call.args[0] === "rm" ||
              (call.args[0] === "volume" && call.args[1] === "rm") ||
              (call.args[0] === "network" && call.args[1] === "rm") ||
              (call.args[0] === "image" && call.args[1] === "rm")),
        ).length,
        0,
      );

      const retryFailLog = path.join(tempRoot, "retry-fail.jsonl");
      await writeFile(retryFailLog, "", "utf8");
      const retryFail = await runScript(
        env.scriptPath,
        ["--cleanup-manifest", manifestPath],
        {
          cwd: env.deploymentDir,
          env: {
            ...process.env,
            PATH: `${env.binDir}:${process.env.PATH ?? ""}`,
            FAKE_CALL_LOG: retryFailLog,
            FAKE_FAIL_VOLUME_RM: "1",
          },
        },
      );
      assert.notEqual(retryFail.code, 0);
      assert.match(retryFail.stderr, /device is busy/u);

      const retryOkLog = path.join(tempRoot, "retry-ok.jsonl");
      await writeFile(retryOkLog, "", "utf8");
      const retryOk = await runScript(
        env.scriptPath,
        ["--cleanup-manifest", manifestPath],
        {
          cwd: env.deploymentDir,
          env: {
            ...process.env,
            PATH: `${env.binDir}:${process.env.PATH ?? ""}`,
            FAKE_CALL_LOG: retryOkLog,
            FAKE_MISSING_RESOURCES: "1",
          },
        },
      );
      assert.equal(retryOk.code, 0, retryOk.stderr);
    } finally {
      await env.closeServer();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("aborts active e2e on SIGTERM, saves diagnostics before cleanup, and exits non-zero", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "vike-deploy-test-"));
    const env = await createFakeDeploymentEnv(tempRoot);
    const diagnosticsDir = path.join(tempRoot, "diagnostics");
    const readyFile = path.join(tempRoot, "e2e-ready");
    const pnpmPath = path.join(env.binDir, "pnpm");
    await writeFile(
      pnpmPath,
      `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_CALL_LOG, JSON.stringify({ cmd: "pnpm", args }) + "\\n");
writeFileSync(process.env.FAKE_READY_FILE, "ready\\n");
setTimeout(() => process.exit(0), 30_000);
`,
      "utf8",
    );
    await chmod(pnpmPath, 0o755);

    try {
      const child = spawn(
        process.execPath,
        [
          "--conditions=source",
          env.scriptPath,
          "--diagnostics-dir",
          diagnosticsDir,
        ],
        {
          cwd: env.deploymentDir,
          env: {
            ...process.env,
            PATH: `${env.binDir}:${process.env.PATH ?? ""}`,
            FAKE_CALL_LOG: env.callLogPath,
            FAKE_SERVER_PORT: String(env.port),
            FAKE_WEB_DIR: env.webDir,
            FAKE_READY_FILE: readyFile,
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
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      const pollTimer = setInterval(() => {
        if (sentSignal) {
          return;
        }
        void readFile(readyFile, "utf8").then(
          () => {
            if (!sentSignal) {
              sentSignal = true;
              child.kill("SIGTERM");
            }
          },
          () => {
            // Wait until fake pnpm signals readiness.
          },
        );
      }, 20);
      let outcome: {
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      };
      try {
        outcome = await new Promise((resolvePromise, rejectPromise) => {
          child.once("error", rejectPromise);
          child.once("close", (code, signal) =>
            resolvePromise({ code, signal }),
          );
        });
      } finally {
        clearInterval(pollTimer);
      }
      assert.equal(sentSignal, true);
      assert.notEqual(outcome.code, 0);
      assert.doesNotMatch(stdout, /PASSED/u);
      assert.match(stderr, /SIGTERM/u);

      const calls = await readCalls(env.callLogPath);
      const logsIndex = calls.findIndex(
        (call) => call.cmd === "docker" && call.args[0] === "logs",
      );
      const rmIndex = calls.findIndex(
        (call) => call.cmd === "docker" && call.args[0] === "rm",
      );
      assert.ok(logsIndex >= 0);
      assert.ok(rmIndex > logsIndex);
    } finally {
      await env.closeServer();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
