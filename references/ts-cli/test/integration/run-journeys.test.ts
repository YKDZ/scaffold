import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { runJourneyCommand } from "../e2e/run-journeys.ts";

async function withTempScript(
  scriptBody: string,
  fn: (ctx: {
    readonly dir: string;
    readonly scriptPath: string;
  }) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "cli-journey-runner-test-"));
  const scriptPath = path.join(dir, "fixture-cli");
  await writeFile(scriptPath, `#!${process.execPath}\n${scriptBody}`, "utf8");
  if (process.platform !== "win32") {
    await chmod(scriptPath, 0o755);
  }
  try {
    await fn({ dir, scriptPath });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

void describe("runJourneyCommand", () => {
  void it("rejects SIGTERM even after printing the expected structured business error", async () => {
    const expectedStderr = JSON.stringify({
      schemaVersion: "3",
      command: "lookup",
      outputMode: "structured",
      kind: "failure",
      variant: "notFound",
      data: { name: "missing" },
    });
    await withTempScript(
      `
process.stdout.write("partial-stdout\\n", () => {
  process.stderr.write(${JSON.stringify(`${expectedStderr}\n`)}, () => {
    process.kill(process.pid, "SIGTERM");
  });
});
setInterval(() => {}, 1000);
`,
      async ({ dir, scriptPath }) => {
        await assert.rejects(
          () =>
            runJourneyCommand({
              mode: "packed",
              packedBin: scriptPath,
              command: {
                name: "missing record killed by signal",
                args: ["lookup", "missing"],
              },
              cwd: dir,
              timeoutMs: 5_000,
            }),
          (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /missing record killed by signal/u);
            assert.ok(error.message.includes(scriptPath));
            assert.match(error.message, /lookup/u);
            assert.match(error.message, /missing/u);
            assert.match(error.message, /SIGTERM/u);
            assert.match(error.message, /partial-stdout/u);
            assert.ok(error.message.includes('"variant":"notFound"'));
            return true;
          },
        );
      },
    );
  });

  void it("rejects spawn failures with command and cwd diagnostics", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "cli-journey-spawn-test-"));
    const missingBin = path.join(dir, "does-not-exist-cli");
    try {
      await assert.rejects(
        () =>
          runJourneyCommand({
            mode: "packed",
            packedBin: missingBin,
            command: { name: "missing binary", args: ["lookup", "ada"] },
            cwd: dir,
            timeoutMs: 5_000,
          }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /missing binary/u);
          assert.ok(error.message.includes(missingBin));
          assert.match(error.message, /lookup/u);
          assert.match(error.message, /ada/u);
          assert.match(error.message, /failed to start|spawn/iu);
          return true;
        },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  void it("terminates timed-out commands and reports timeout status with captured streams", async () => {
    await withTempScript(
      `
process.stdout.write("before-hang-out\\n");
process.stderr.write("before-hang-err\\n");
setInterval(() => {}, 1000);
`,
      async ({ dir, scriptPath }) => {
        await assert.rejects(
          () =>
            runJourneyCommand({
              mode: "packed",
              packedBin: scriptPath,
              command: { name: "hung lookup", args: ["lookup", "ada"] },
              cwd: dir,
              timeoutMs: 250,
            }),
          (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /hung lookup/u);
            assert.ok(error.message.includes(scriptPath));
            assert.match(error.message, /lookup/u);
            assert.match(error.message, /ada/u);
            assert.match(error.message, /timed out/iu);
            assert.match(error.message, /250/u);
            assert.match(error.message, /before-hang-out/u);
            assert.match(error.message, /before-hang-err/u);
            return true;
          },
        );
      },
    );
  });

  void it("preserves exact numeric exit codes and streams for normal exits", async () => {
    await withTempScript(
      `
const code = Number(process.argv[2] ?? "0");
process.stdout.write("out-" + code + "\\n");
process.stderr.write("err-" + code + "\\n");
process.exitCode = code;
`,
      async ({ dir, scriptPath }) => {
        const ok = await runJourneyCommand({
          mode: "packed",
          packedBin: scriptPath,
          command: { name: "normal ok", args: ["0"] },
          cwd: dir,
          timeoutMs: 5_000,
        });
        assert.deepStrictEqual(ok, {
          commandName: "normal ok",
          exitCode: 0,
          stdout: "out-0\n",
          stderr: "err-0\n",
        });

        const failed = await runJourneyCommand({
          mode: "packed",
          packedBin: scriptPath,
          command: { name: "business failure", args: ["1"] },
          cwd: dir,
          timeoutMs: 5_000,
        });
        assert.deepStrictEqual(failed, {
          commandName: "business failure",
          exitCode: 1,
          stdout: "out-1\n",
          stderr: "err-1\n",
        });
      },
    );
  });
});
