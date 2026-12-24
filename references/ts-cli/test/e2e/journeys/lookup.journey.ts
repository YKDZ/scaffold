import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { cliCommandIdentity } from "../../../src/cli-command-identity.ts";
import type { CliJourney } from "../journey.ts";
import { runJourneyCommand } from "../run-journeys.ts";

const journey: CliJourney = {
  name: "lookup",
  modes: ["source", "packed"],
  async setup() {},
  commands() {
    return [
      { name: "structured lookup", args: ["lookup", "ada"] },
      { name: "text lookup", args: ["lookup", "ada", "--output", "text"] },
      { name: "missing record", args: ["lookup", "missing"] },
      {
        name: "text failure",
        args: ["lookup", "missing", "--output", "text"],
      },
      { name: "invalid input", args: ["lookup", "   ", "--output", "text"] },
      { name: "root schema directory", args: ["--schema"] },
      { name: "help", args: ["--help"] },
      { name: "lookup help", args: ["lookup", "--help"] },
      { name: "version", args: ["--version"] },
    ];
  },
  async assertions({ context, results }) {
    const identity = cliCommandIdentity(
      JSON.parse(
        await readFile(path.join(context.packageRoot, "package.json"), "utf8"),
      ),
    );
    assert.equal(results[0]?.exitCode, 0);
    assert.equal(results[0]?.stderr, "");
    assert.deepEqual(JSON.parse(results[0]?.stdout ?? ""), {
      schemaVersion: "3",
      command: "lookup",
      outputMode: "structured",
      kind: "data",
      variant: "found",
      data: { name: "ada", title: "Ada Lovelace" },
    });

    assert.equal(results[1]?.exitCode, 0);
    assert.equal(results[1]?.stderr, "");
    assert.equal(results[1]?.stdout, "Found record: Ada Lovelace (ada)\n");

    for (const result of results.slice(2, 4)) {
      assert.equal(result.exitCode, 1);
      assert.equal(result.stdout, "");
    }
    assert.deepEqual(JSON.parse(results[2]?.stderr ?? ""), {
      schemaVersion: "3",
      command: "lookup",
      outputMode: "structured",
      kind: "failure",
      variant: "notFound",
      data: { name: "missing" },
    });
    assert.equal(results[3]?.stderr, "Record not found: missing.\n");

    assert.equal(results[4]?.exitCode, 2);
    assert.equal(results[4]?.stdout, "");
    assert.partialDeepStrictEqual(JSON.parse(results[4]?.stderr ?? ""), {
      schemaVersion: "3",
      kind: "usageFailure",
      helpArgv: [identity.commandName, "lookup", "--help"],
    });

    for (const result of results.slice(5)) {
      assert.equal(result.exitCode, 0);
      assert.equal(result.stderr, "");
    }
    const directory = JSON.parse(results[5]?.stdout ?? "") as {
      readonly children: readonly {
        readonly command: string;
        readonly nextArgv: readonly string[];
      }[];
    };
    assert.partialDeepStrictEqual(directory, {
      kind: "directory",
      schemaVersion: "7",
      command: "cli",
      path: [],
      name: identity.commandName,
      children: [
        {
          command: "lookup",
          name: "lookup",
          path: ["lookup"],
          nextArgv: ["lookup", "--schema"],
        },
      ],
    });

    const summaryResult = await runJourneyCommand({
      mode: context.mode,
      packedBin: context.packedBin,
      command: {
        name: "lookup schema summary",
        args: directory.children[0]!.nextArgv,
      },
      cwd: context.workDir,
    });
    assert.equal(summaryResult.exitCode, 0);
    assert.equal(summaryResult.stderr, "");
    const summary = JSON.parse(summaryResult.stdout) as {
      readonly kind: string;
      readonly schemaVersion: string;
      readonly command: string;
      readonly examples: readonly {
        readonly argv: readonly string[];
        readonly outputMode?: string;
      }[];
      readonly next: readonly {
        readonly target: string;
        readonly argv: readonly string[];
      }[];
    };
    assert.partialDeepStrictEqual(summary, {
      kind: "summary",
      schemaVersion: "7",
      command: "lookup",
      path: ["lookup"],
    });
    assert.deepEqual(summary.examples, [
      { argv: ["lookup", "--", "ada"] },
      { argv: ["lookup", "--output=text", "--", "ada"], outputMode: "text" },
    ]);

    // Replay every advertised argv example directly against the running CLI.
    for (const example of summary.examples) {
      const replay = await runJourneyCommand({
        mode: context.mode,
        packedBin: context.packedBin,
        command: {
          name: `replay example ${JSON.stringify(example.argv)}`,
          args: example.argv,
        },
        cwd: context.workDir,
      });
      assert.equal(replay.exitCode, 0);
      assert.equal(replay.stderr, "");
      if (example.outputMode === "text") {
        assert.equal(replay.stdout, results[1]?.stdout);
      } else {
        assert.deepEqual(
          JSON.parse(replay.stdout),
          JSON.parse(results[0]?.stdout ?? ""),
        );
      }
    }

    assert.deepEqual(
      summary.next.map((entry) => entry.target),
      [
        "input",
        "success:structured",
        "failures:structured",
        "wire:structured",
        "success:text",
        "failures:text",
      ],
    );
    for (const nextEntry of summary.next) {
      const partResult = await runJourneyCommand({
        mode: context.mode,
        packedBin: context.packedBin,
        command: {
          name: `lookup schema ${nextEntry.target}`,
          args: nextEntry.argv,
        },
        cwd: context.workDir,
      });
      assert.equal(partResult.exitCode, 0, nextEntry.target);
      assert.equal(partResult.stderr, "", nextEntry.target);
      const [partKind, partMode] = nextEntry.target.split(":");
      assert.partialDeepStrictEqual(JSON.parse(partResult.stdout), {
        kind: partKind,
        schemaVersion: "7",
        command: "lookup",
        path: ["lookup"],
        ...(partMode === undefined ? {} : { mode: partMode }),
      });
    }

    assert.match(results[6]?.stdout ?? "", /lookup/u);
    assert.ok(results[6]?.stdout.includes(identity.commandName));
    assert.match(results[7]?.stdout ?? "", /--output <mode>/u);
    assert.match(results[7]?.stdout ?? "", /Examples/u);
    assert.ok(results[7]?.stdout.includes('["lookup","--schema=input"]'));
    assert.equal(
      results[8]?.stdout,
      `${identity.commandName} ${identity.version}\n`,
    );
  },
};

export default journey;
