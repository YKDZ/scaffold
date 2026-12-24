import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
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

const verifyPublishedAppsScript = fileURLToPath(
  new URL("../scripts/verify-published-apps.ts", import.meta.url),
);

interface CommandOutput {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface RecordedCall {
  readonly cmd: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

interface ScenarioReport {
  readonly preset: string;
  readonly status: string;
  readonly reachedStage: string;
  readonly failedStage: string | null;
  readonly lockfilePath: string | null;
  readonly resolvedVersionsPath: string | null;
  readonly resolvedPackageCount: number | null;
  readonly diagnosticsPath: string | null;
  readonly error: string | null;
  readonly generatedToolchain: {
    readonly packageManager: string | null;
    readonly devEnginesRuntime: string | null;
    readonly effectivePnpmVersion: string | null;
  };
}

interface RunReport {
  readonly status: string;
  readonly registry: string;
  readonly packageName: string;
  readonly distTag: string;
  readonly cliVersion: string | null;
  readonly failedStage: string | null;
  readonly error: string | null;
  readonly tools: {
    readonly nodeVersion: string;
    readonly runnerPnpmVersion: string | null;
  };
  readonly scenarios: readonly ScenarioReport[];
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
      ["--conditions=source", verifyPublishedAppsScript, ...args],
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

async function createFakePnpm(tempRoot: string): Promise<{
  readonly binDir: string;
  readonly callLogPath: string;
  readonly envBase: NodeJS.ProcessEnv;
}> {
  const binDir = path.join(tempRoot, "bin");
  const callLogPath = path.join(tempRoot, "calls.jsonl");
  await mkdir(binDir, { recursive: true });
  await writeFile(callLogPath, "", "utf8");

  const fakeScaffoldSource = `#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
appendFileSync(
  process.env.FAKE_CALL_LOG,
  JSON.stringify({ cmd: "scaffold", args, cwd: process.cwd(), env: {} }) + "\\n",
);
if (args[0] !== "init") {
  process.stderr.write("unexpected scaffold subcommand\\n");
  process.exit(2);
}
const targetDir = args[1];
const presetIndex = args.indexOf("--preset");
const preset = presetIndex >= 0 ? args[presetIndex + 1] : undefined;
if (!targetDir || !preset) {
  process.stderr.write("missing target dir or preset\\n");
  process.exit(2);
}
if (process.env.FAKE_FAIL_INIT_PRESET === preset) {
  process.stderr.write("simulated init failure for " + preset + "\\n");
  process.exit(1);
}
mkdirSync(targetDir, { recursive: true });
writeFileSync(
  path.join(targetDir, "package.json"),
  JSON.stringify({
    name: preset,
    private: true,
    packageManager: "pnpm@12.25.1",
    devEngines: { runtime: { name: "node", version: "26.14.0" } },
  }),
);
writeFileSync(path.join(targetDir, ".preset"), preset + "\\n");
process.stdout.write(JSON.stringify({ preset, targetDir }) + "\\n");
`;

  const fakePnpm = `#!/usr/bin/env node
import { appendFileSync, chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

const fakeScaffold = ${JSON.stringify(fakeScaffoldSource)};

const args = process.argv.slice(2);
const cwd = process.cwd();
const capturedEnv = {
  npm_config_registry: process.env.npm_config_registry,
  pnpm_config_registry: process.env.pnpm_config_registry,
  npm_config_frozen_lockfile: process.env.npm_config_frozen_lockfile,
  npm_config_ignore_scripts: process.env.npm_config_ignore_scripts,
  npm_config_offline: process.env.npm_config_offline,
  npm_config_prefer_offline: process.env.npm_config_prefer_offline,
  npm_config_verify_deps_before_run: process.env.npm_config_verify_deps_before_run,
  INIT_CWD: process.env.INIT_CWD,
  PNPM_SCRIPT_SRC_DIR: process.env.PNPM_SCRIPT_SRC_DIR,
};
appendFileSync(
  process.env.FAKE_CALL_LOG,
  JSON.stringify({ cmd: "pnpm", args, cwd, env: capturedEnv }) + "\\n",
);

if (args.length === 1 && args[0] === "--version") {
  const pkgPath = path.join(cwd, "package.json");
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (typeof pkg.packageManager === "string" && pkg.packageManager.startsWith("pnpm@")) {
      process.stdout.write(pkg.packageManager.slice("pnpm@".length) + "\\n");
      process.exit(0);
    }
  } catch {
    // Fall back to runner version when no package.json exists in cwd.
  }
  process.stdout.write("12.9.1\\n");
  process.exit(0);
}

if (args[0] === "view") {
  if (process.env.FAKE_FAIL_VIEW === "1") {
    process.stderr.write("ECONNRESET registry.npmjs.org\\n");
    process.exit(1);
  }
  const versionOutput = process.env.FAKE_VIEW_OUTPUT ?? JSON.stringify("0.2.3");
  process.stdout.write(versionOutput + "\\n");
  process.exit(0);
}

if (args[0] === "add") {
  if (process.env.FAKE_FAIL_ADD === "1") {
    process.stderr.write("ERR_PNPM_FETCH_503 registry unavailable\\n");
    process.exit(1);
  }
  const pkgSpec = args.find((arg) => arg.startsWith("@ykdz/scaffold@"));
  if (!pkgSpec) {
    process.stderr.write("missing @ykdz/scaffold spec\\n");
    process.exit(1);
  }
  const version =
    process.env.FAKE_INSTALLED_VERSION ??
    pkgSpec.slice("@ykdz/scaffold@".length);
  const pkgDir = path.join(cwd, "node_modules", "@ykdz", "scaffold");
  const distDir = path.join(pkgDir, "dist");
  const binDir = path.join(cwd, "node_modules", ".bin");
  mkdirSync(distDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "@ykdz/scaffold", version, type: "module" }),
  );
  const cliPath = path.join(distDir, "cli.js");
  const binPath = path.join(binDir, "scaffold");
  writeFileSync(cliPath, fakeScaffold, "utf8");
  chmodSync(cliPath, 0o755);
  symlinkSync(path.join("..", "@ykdz", "scaffold", "dist", "cli.js"), binPath);
  process.exit(0);
}

if (args.length === 1 && args[0] === "install") {
  const preset = readFileSync(path.join(cwd, ".preset"), "utf8").trim();
  const lockByPreset = {
    "vue-app": [
      "lockfileVersion: '9.0'",
      "",
      "packages:",
      "",
      "  vue@3.5.48:",
      "    resolution: {integrity: sha512-vue}",
      "",
      "  vite@8.4.5:",
      "    resolution: {integrity: sha512-vite}",
      "",
      "snapshots: {}",
      "",
    ].join("\\n"),
    "vue-hono-app": [
      "lockfileVersion: '9.0'",
      "",
      "packages:",
      "",
      "  vue@3.5.48:",
      "    resolution: {integrity: sha512-vue}",
      "",
      "  hono@5.0.5:",
      "    resolution: {integrity: sha512-hono}",
      "",
      "snapshots: {}",
      "",
    ].join("\\n"),
    "vike-app": [
      "---",
      "lockfileVersion: '9.0'",
      "",
      "importers:",
      "",
      "  .:",
      "    packageManagerDependencies:",
      "      pnpm:",
      "        specifier: 12.25.1",
      "        version: 12.25.1",
      "",
      "packages:",
      "",
      "  pnpm@12.25.1:",
      "    resolution: {integrity: sha512-pnpm}",
      "",
      "snapshots:",
      "",
      "  pnpm@12.25.1: {}",
      "---",
      "lockfileVersion: '9.0'",
      "",
      "packages:",
      "",
      "  '@vikejs/hono@0.4.4':",
      "    resolution: {integrity: sha512-vikejs-hono}",
      "",
      "  vike@0.5.1:",
      "    resolution: {integrity: sha512-vike}",
      "",
      "  vike-vue@0.9.18:",
      "    resolution: {integrity: sha512-vike-vue}",
      "",
      "snapshots: {}",
      "",
    ].join("\\n"),
  };
  writeFileSync(path.join(cwd, "pnpm-lock.yaml"), lockByPreset[preset] ?? "");
  if (process.env.FAKE_FAIL_INSTALL_PRESET === preset) {
    process.stderr.write("simulated install failure for " + preset + "\\n");
    process.exit(1);
  }
  process.exit(0);
}

if (
  args[0] === "exec" &&
  args[1] === "turbo" &&
  args[2] === "run" &&
  args[3] === "build"
) {
  const preset = readFileSync(path.join(cwd, ".preset"), "utf8").trim();
  if (process.env.FAKE_FAIL_BUILD_PRESET === preset) {
    process.stdout.write("building " + preset + "\\n");
    process.stderr.write(
      process.env.FAKE_FAIL_BUILD_STDERR ??
        "simulated build failure for " + preset + "\\n",
    );
    process.exit(1);
  }
  process.exit(0);
}

process.stderr.write("unexpected pnpm args: " + JSON.stringify(args) + "\\n");
process.exit(1);
`;

  const pnpmPath = path.join(binDir, "pnpm");
  await writeFile(pnpmPath, fakePnpm, "utf8");
  await chmod(pnpmPath, 0o755);

  const envBase: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    TMPDIR: path.join(tempRoot, "tmp"),
    FAKE_CALL_LOG: callLogPath,
  };
  await mkdir(path.join(tempRoot, "tmp"), { recursive: true });
  return { binDir, callLogPath, envBase };
}

async function readCalls(
  callLogPath: string,
): Promise<readonly RecordedCall[]> {
  const raw = await readFile(callLogPath, "utf8");
  return raw
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as RecordedCall);
}

void describe("verify-published-apps script", () => {
  void it("resolves the stable CLI from npm, runs init/install/build in three isolated directories, retains lockfiles and versions, and cleans temp dirs", async () => {
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "verify-published-apps-test-"),
    );
    try {
      const reportDir = path.join(tempRoot, "report");
      const fake = await createFakePnpm(tempRoot);
      const result = await runScript(["--report-dir", reportDir], {
        cwd: tempRoot,
        env: {
          ...fake.envBase,
          npm_config_registry: "https://mirror.invalid/",
          pnpm_config_registry: "https://mirror.invalid/",
          npm_config_frozen_lockfile: "true",
          npm_config_ignore_scripts: "true",
          npm_config_offline: "true",
          npm_config_prefer_offline: "true",
          npm_config_verify_deps_before_run: "false",
          INIT_CWD: "/caller/repo",
          PNPM_SCRIPT_SRC_DIR: "/caller/repo",
        },
      });

      assert.equal(result.code, 0, result.stderr);
      const report = JSON.parse(
        await readFile(path.join(reportDir, "report.json"), "utf8"),
      ) as RunReport;
      assert.equal(report.status, "passed");
      assert.equal(report.registry, "https://registry.npmjs.org/");
      assert.equal(report.packageName, "@ykdz/scaffold");
      assert.equal(report.distTag, "latest");
      assert.equal(report.cliVersion, "0.2.3");
      assert.equal(report.failedStage, null);
      assert.equal(report.tools.nodeVersion, process.version);
      assert.equal(report.tools.runnerPnpmVersion, "12.9.1");
      assert.deepEqual(
        report.scenarios.map((scenario) => ({
          preset: scenario.preset,
          status: scenario.status,
          reachedStage: scenario.reachedStage,
          failedStage: scenario.failedStage,
        })),
        [
          {
            preset: "vue-app",
            status: "passed",
            reachedStage: "build",
            failedStage: null,
          },
          {
            preset: "vue-hono-app",
            status: "passed",
            reachedStage: "build",
            failedStage: null,
          },
          {
            preset: "vike-app",
            status: "passed",
            reachedStage: "build",
            failedStage: null,
          },
        ],
      );

      const vikeScenario = report.scenarios.find(
        (scenario) => scenario.preset === "vike-app",
      );
      assert.ok(vikeScenario?.lockfilePath);
      assert.ok(vikeScenario?.resolvedVersionsPath);
      assert.equal(vikeScenario.resolvedPackageCount, 4);
      assert.equal(
        vikeScenario.generatedToolchain.packageManager,
        "pnpm@12.25.1",
      );
      assert.equal(
        vikeScenario.generatedToolchain.devEnginesRuntime,
        "26.14.0",
      );
      assert.equal(
        vikeScenario.generatedToolchain.effectivePnpmVersion,
        "12.25.1",
      );
      const vikeLock = await readFile(
        path.join(reportDir, vikeScenario.lockfilePath),
        "utf8",
      );
      assert.match(vikeLock, /vike@0\.5\.1:/u);
      const vikeResolved = JSON.parse(
        await readFile(
          path.join(reportDir, vikeScenario.resolvedVersionsPath),
          "utf8",
        ),
      ) as {
        readonly cliVersion: string;
        readonly preset: string;
        readonly packages: Record<string, string[]>;
      };
      assert.deepEqual(vikeResolved, {
        cliVersion: "0.2.3",
        preset: "vike-app",
        packages: {
          "@vikejs/hono": ["0.4.4"],
          pnpm: ["12.25.1"],
          vike: ["0.5.1"],
          "vike-vue": ["0.9.18"],
        },
      });

      const calls = await readCalls(fake.callLogPath);
      const viewCall = calls.find((call) => call.args[0] === "view");
      assert.ok(viewCall);
      assert.deepEqual(viewCall.args, [
        "view",
        "@ykdz/scaffold",
        "dist-tags.latest",
        "--registry=https://registry.npmjs.org/",
        "--json",
      ]);
      assert.equal(viewCall.env.npm_config_registry, undefined);
      assert.equal(viewCall.env.pnpm_config_registry, undefined);
      assert.equal(viewCall.env.INIT_CWD, undefined);

      const addCall = calls.find((call) => call.args[0] === "add");
      assert.ok(addCall);
      assert.deepEqual(addCall.args, [
        "add",
        "--save-exact",
        "@ykdz/scaffold@0.2.3",
        "--registry=https://registry.npmjs.org/",
      ]);
      assert.notEqual(addCall.cwd, tempRoot);

      const initCalls = calls.filter((call) => call.cmd === "scaffold");
      assert.equal(initCalls.length, 3);
      const targetDirs = initCalls.map((call) => call.args[1]);
      assert.equal(new Set(targetDirs).size, 3);
      for (const dir of targetDirs) {
        assert.ok(dir);
        assert.equal(existsSync(dir), false);
      }

      const installCalls = calls.filter(
        (call) => call.cmd === "pnpm" && call.args[0] === "install",
      );
      assert.deepEqual(
        installCalls.map((call) => call.args),
        [["install"], ["install"], ["install"]],
      );
      for (const installCall of installCalls) {
        assert.equal(installCall.env.npm_config_frozen_lockfile, undefined);
        assert.equal(installCall.env.npm_config_ignore_scripts, undefined);
        assert.equal(installCall.env.npm_config_offline, undefined);
        assert.equal(installCall.env.npm_config_prefer_offline, undefined);
      }
      assert.equal(existsSync(addCall.cwd), false);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("continues running remaining scenarios when init, install, and build fail and saves per-scenario diagnostics", async () => {
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "verify-published-apps-test-"),
    );
    try {
      const reportDir = path.join(tempRoot, "report");
      const fake = await createFakePnpm(tempRoot);
      const result = await runScript(["--report-dir", reportDir], {
        cwd: tempRoot,
        env: {
          ...fake.envBase,
          FAKE_FAIL_INIT_PRESET: "vue-app",
          FAKE_FAIL_INSTALL_PRESET: "vue-hono-app",
          FAKE_FAIL_BUILD_PRESET: "vike-app",
          FAKE_FAIL_BUILD_STDERR:
            "vike-vue 0.9.18 requires vike >=0.5.0 but resolved 0.4.271\n",
        },
      });

      assert.equal(result.code, 1);
      const report = JSON.parse(
        await readFile(path.join(reportDir, "report.json"), "utf8"),
      ) as RunReport;
      assert.equal(report.status, "failed");
      assert.equal(report.cliVersion, "0.2.3");
      assert.deepEqual(
        report.scenarios.map((scenario) => ({
          preset: scenario.preset,
          status: scenario.status,
          reachedStage: scenario.reachedStage,
          failedStage: scenario.failedStage,
        })),
        [
          {
            preset: "vue-app",
            status: "failed",
            reachedStage: "init",
            failedStage: "init",
          },
          {
            preset: "vue-hono-app",
            status: "failed",
            reachedStage: "install",
            failedStage: "install",
          },
          {
            preset: "vike-app",
            status: "failed",
            reachedStage: "build",
            failedStage: "build",
          },
        ],
      );

      const vueApp = report.scenarios[0]!;
      assert.equal(vueApp.lockfilePath, null);
      assert.ok(vueApp.diagnosticsPath);
      assert.match(
        await readFile(path.join(reportDir, vueApp.diagnosticsPath), "utf8"),
        /simulated init failure for vue-app/u,
      );

      const vueHono = report.scenarios[1]!;
      assert.ok(vueHono.lockfilePath);
      assert.ok(vueHono.resolvedVersionsPath);
      assert.ok(vueHono.diagnosticsPath);
      assert.match(
        await readFile(path.join(reportDir, vueHono.diagnosticsPath), "utf8"),
        /simulated install failure for vue-hono-app/u,
      );

      const vikeApp = report.scenarios[2]!;
      assert.ok(vikeApp.lockfilePath);
      assert.ok(vikeApp.resolvedVersionsPath);
      assert.ok(vikeApp.diagnosticsPath);
      assert.match(
        await readFile(path.join(reportDir, vikeApp.diagnosticsPath), "utf8"),
        /vike-vue 0\.9\.18 requires vike >=0\.5\.0/u,
      );

      const calls = await readCalls(fake.callLogPath);
      assert.equal(calls.filter((call) => call.cmd === "scaffold").length, 3);
      for (const call of calls.filter((entry) => entry.cmd === "scaffold")) {
        assert.ok(call.args[1]);
        assert.equal(existsSync(call.args[1]), false);
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("reports a non-zero mixed result when only vike-app fails at build", async () => {
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "verify-published-apps-test-"),
    );
    try {
      const reportDir = path.join(tempRoot, "report");
      const fake = await createFakePnpm(tempRoot);
      const result = await runScript(["--report-dir", reportDir], {
        cwd: tempRoot,
        env: {
          ...fake.envBase,
          FAKE_FAIL_BUILD_PRESET: "vike-app",
          FAKE_FAIL_BUILD_STDERR: "build failed for vike-app\n",
        },
      });

      assert.equal(result.code, 1);
      const report = JSON.parse(
        await readFile(path.join(reportDir, "report.json"), "utf8"),
      ) as RunReport;
      assert.equal(report.status, "failed");
      assert.deepEqual(
        report.scenarios.map((scenario) => ({
          preset: scenario.preset,
          status: scenario.status,
          failedStage: scenario.failedStage,
        })),
        [
          { preset: "vue-app", status: "passed", failedStage: null },
          { preset: "vue-hono-app", status: "passed", failedStage: null },
          { preset: "vike-app", status: "failed", failedStage: "build" },
        ],
      );
      assert.equal(report.scenarios[0]!.diagnosticsPath, null);
      assert.equal(report.scenarios[1]!.diagnosticsPath, null);
      assert.ok(report.scenarios[2]!.diagnosticsPath);
      assert.ok(report.scenarios[2]!.lockfilePath);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("fails loudly with skipped scenarios and diagnostics when registry resolution fails", async () => {
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "verify-published-apps-test-"),
    );
    try {
      const reportDir = path.join(tempRoot, "report");
      const fake = await createFakePnpm(tempRoot);
      const result = await runScript(["--report-dir", reportDir], {
        cwd: tempRoot,
        env: {
          ...fake.envBase,
          FAKE_FAIL_VIEW: "1",
        },
      });

      assert.equal(result.code, 1);
      const report = JSON.parse(
        await readFile(path.join(reportDir, "report.json"), "utf8"),
      ) as RunReport;
      assert.equal(report.status, "failed");
      assert.equal(report.cliVersion, null);
      assert.equal(report.failedStage, "resolve-cli");
      assert.deepEqual(
        report.scenarios.map((scenario) => ({
          preset: scenario.preset,
          status: scenario.status,
          reachedStage: scenario.reachedStage,
        })),
        [
          {
            preset: "vue-app",
            status: "skipped",
            reachedStage: "resolve-cli",
          },
          {
            preset: "vue-hono-app",
            status: "skipped",
            reachedStage: "resolve-cli",
          },
          {
            preset: "vike-app",
            status: "skipped",
            reachedStage: "resolve-cli",
          },
        ],
      );
      assert.match(result.stderr, /resolve-cli/u);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("rejects prerelease or invalid versions returned from the registry", async () => {
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "verify-published-apps-test-"),
    );
    try {
      const reportDir = path.join(tempRoot, "report");
      const fake = await createFakePnpm(tempRoot);
      const result = await runScript(["--report-dir", reportDir], {
        cwd: tempRoot,
        env: {
          ...fake.envBase,
          FAKE_VIEW_OUTPUT: JSON.stringify("0.0.1-stage.0"),
        },
      });

      assert.equal(result.code, 1);
      const report = JSON.parse(
        await readFile(path.join(reportDir, "report.json"), "utf8"),
      ) as RunReport;
      assert.equal(report.status, "failed");
      assert.equal(report.cliVersion, null);
      assert.equal(report.failedStage, "resolve-cli");
      assert.match(report.error ?? "", /0\.0\.1-stage\.0/u);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("fails cleanly at install-cli when installation fails or installed version mismatches", async () => {
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "verify-published-apps-test-"),
    );
    try {
      const fake = await createFakePnpm(tempRoot);

      const failInstallDir = path.join(tempRoot, "report-fail-install");
      const failInstall = await runScript(["--report-dir", failInstallDir], {
        cwd: tempRoot,
        env: {
          ...fake.envBase,
          FAKE_FAIL_ADD: "1",
        },
      });
      assert.equal(failInstall.code, 1);
      const failReport = JSON.parse(
        await readFile(path.join(failInstallDir, "report.json"), "utf8"),
      ) as RunReport;
      assert.equal(failReport.status, "failed");
      assert.equal(failReport.cliVersion, "0.2.3");
      assert.equal(failReport.failedStage, "install-cli");
      assert.ok(
        failReport.scenarios.every(
          (scenario) =>
            scenario.status === "skipped" &&
            scenario.reachedStage === "install-cli",
        ),
      );

      const mismatchDir = path.join(tempRoot, "report-mismatch");
      const mismatch = await runScript(["--report-dir", mismatchDir], {
        cwd: tempRoot,
        env: {
          ...fake.envBase,
          FAKE_INSTALLED_VERSION: "0.2.2",
        },
      });
      assert.equal(mismatch.code, 1);
      const mismatchReport = JSON.parse(
        await readFile(path.join(mismatchDir, "report.json"), "utf8"),
      ) as RunReport;
      assert.equal(mismatchReport.status, "failed");
      assert.equal(mismatchReport.failedStage, "install-cli");
      assert.match(mismatchReport.error ?? "", /0\.2\.2/u);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("exits with code 2 on unknown CLI options", async () => {
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "verify-published-apps-test-"),
    );
    try {
      const result = await runScript(["--bogus-option"], {
        cwd: tempRoot,
        env: process.env,
      });
      assert.equal(result.code, 2);
      assert.match(result.stderr, /Unknown option/u);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("accepts a leading -- separator forwarded by pnpm run", async () => {
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "verify-published-apps-test-"),
    );
    try {
      const helpResult = await runScript(["--", "--help"], {
        cwd: tempRoot,
        env: process.env,
      });
      assert.equal(helpResult.code, 0, helpResult.stderr);
      assert.match(helpResult.stdout, /Usage: verify-published-apps/u);

      const reportDir = path.join(tempRoot, "report");
      const fake = await createFakePnpm(tempRoot);
      const runResult = await runScript(["--", "--report-dir", reportDir], {
        cwd: tempRoot,
        env: fake.envBase,
      });
      assert.equal(runResult.code, 0, runResult.stderr);
      const report = JSON.parse(
        await readFile(path.join(reportDir, "report.json"), "utf8"),
      ) as RunReport;
      assert.equal(report.status, "passed");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
