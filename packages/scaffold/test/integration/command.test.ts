import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { builtInPresets } from "@ykdz/presets";
import { parse as parseYaml } from "yaml";

import { cliCommandIdentity } from "../../src/cli-command-identity.ts";
import { runCli, type CliRuntime } from "../../src/main.ts";

const identity = cliCommandIdentity(
  createRequire(import.meta.url)("../../package.json"),
);

function testRuntime(
  args: readonly string[],
  options: {
    readonly cwd?: string;
  } = {},
) {
  let stdout = "";
  let stderr = "";
  const runtime: CliRuntime = {
    argv: ["node", identity.commandName, ...args],
    identity,
    cwd: options.cwd ?? process.cwd(),
    write: ({ destination, chunk }) => {
      if (destination === "stdout") stdout += chunk;
      else stderr += chunk;
    },
  };
  return { runtime, stdout: () => stdout, stderr: () => stderr };
}

function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "scaffold-cli-test-"));
  return fn(dir).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

void describe("scaffold CLI contract", () => {
  void it("exposes help, version, and native v7 contract discovery with replayable argv examples", async () => {
    const version = testRuntime(["--version"]);
    assert.equal(await runCli(version.runtime), 0);
    assert.equal(
      version.stdout(),
      `${identity.commandName} ${identity.version}\n`,
    );

    const help = testRuntime(["--help"]);
    assert.equal(await runCli(help.runtime), 0);
    assert.ok(help.stdout().includes(identity.commandName));
    assert.ok(help.stdout().includes("presets"));
    assert.ok(help.stdout().includes("init"));
    assert.ok(help.stdout().includes("--schema"));
    assert.ok(help.stdout().includes('["presets","--schema"]'));
    assert.ok(help.stdout().includes('["init","--schema"]'));

    const directory = testRuntime(["--schema"]);
    assert.equal(await runCli(directory.runtime), 0);
    assert.equal(directory.stderr(), "");
    const directoryDoc = JSON.parse(directory.stdout()) as {
      readonly children: readonly {
        readonly command: string;
        readonly nextArgv: readonly string[];
      }[];
    };
    assert.partialDeepStrictEqual(directoryDoc, {
      kind: "directory",
      schemaVersion: "7",
      command: "scaffold",
      path: [],
      name: identity.commandName,
      children: [
        {
          command: "presets",
          kind: "command",
          name: "presets",
          path: ["presets"],
          nextArgv: ["presets", "--schema"],
        },
        {
          command: "init",
          kind: "command",
          name: "init",
          path: ["init"],
          nextArgv: ["init", "--schema"],
        },
      ],
    });

    const expectedExamples: Readonly<
      Record<
        string,
        readonly {
          readonly argv: readonly string[];
          readonly outputMode?: string;
        }[]
      >
    > = {
      presets: [
        { argv: ["presets"] },
        { argv: ["presets", "--output=text"], outputMode: "text" },
      ],
      init: [
        {
          argv: ["init", "--preset=ts-lib", "--dry-run", "--", "my-workspace"],
        },
        {
          argv: [
            "init",
            "--output=text",
            "--preset=ts-lib",
            "--dry-run",
            "--",
            "my-workspace",
          ],
          outputMode: "text",
        },
      ],
    };

    for (const child of directoryDoc.children) {
      const commandName = child.command;
      const summary = testRuntime(child.nextArgv);
      assert.equal(await runCli(summary.runtime), 0);
      assert.equal(summary.stderr(), "");
      const summaryDoc = JSON.parse(summary.stdout()) as {
        readonly examples: readonly {
          readonly argv: readonly string[];
          readonly outputMode?: string;
        }[];
        readonly next: readonly {
          readonly target: string;
          readonly argv: readonly string[];
        }[];
      };
      assert.partialDeepStrictEqual(summaryDoc, {
        kind: "summary",
        schemaVersion: "7",
        command: commandName,
        path: [commandName],
        outputs: {
          default: "structured",
          modes: {
            structured: { delivery: "atomic", format: "structured" },
            text: { delivery: "atomic", format: "text" },
          },
        },
      });
      assert.deepStrictEqual(
        summaryDoc.examples,
        expectedExamples[commandName],
      );

      for (const example of summaryDoc.examples) {
        await withTempDir(async (cwd) => {
          const replay = testRuntime(example.argv, { cwd });
          assert.equal(await runCli(replay.runtime), 0);
          assert.equal(replay.stderr(), "");
          if (example.outputMode === "text") {
            assert.ok(replay.stdout().length > 0);
          } else {
            assert.partialDeepStrictEqual(JSON.parse(replay.stdout()), {
              schemaVersion: "3",
              command: commandName,
              outputMode: "structured",
              kind: "data",
            });
          }
        });
      }

      const targets = summaryDoc.next.map((entry) => entry.target);
      assert.deepStrictEqual(targets, [
        "input",
        "success:structured",
        "failures:structured",
        "wire:structured",
        "success:text",
        "failures:text",
      ]);
      for (const nextEntry of summaryDoc.next) {
        const partRun = testRuntime(nextEntry.argv);
        assert.equal(await runCli(partRun.runtime), 0, nextEntry.target);
        assert.equal(partRun.stderr(), "", nextEntry.target);
        const [partKind, partMode] = nextEntry.target.split(":");
        assert.partialDeepStrictEqual(JSON.parse(partRun.stdout()), {
          kind: partKind,
          schemaVersion: "7",
          command: commandName,
          path: [commandName],
          ...(partMode === undefined ? {} : { mode: partMode }),
        });
        if (nextEntry.target === "wire:structured") {
          const wireDoc = JSON.parse(partRun.stdout()) as {
            readonly wire: {
              readonly data: Readonly<
                Record<
                  string,
                  {
                    readonly properties: {
                      readonly schemaVersion: { readonly const: string };
                    };
                  }
                >
              >;
            };
          };
          for (const variantSchema of Object.values(wireDoc.wire.data)) {
            assert.equal(variantSchema.properties.schemaVersion.const, "3");
          }
        }
      }
    }
  });

  void it("lists built-in presets in structured and text modes", async () => {
    const structured = testRuntime(["presets"]);
    assert.equal(await runCli(structured.runtime), 0);
    assert.equal(structured.stderr(), "");
    const payload = JSON.parse(structured.stdout()) as {
      readonly schemaVersion: string;
      readonly kind: string;
      readonly variant: string;
      readonly data: {
        readonly presets: readonly {
          readonly name: string;
          readonly topology: string;
          readonly roles: readonly string[];
        }[];
      };
    };
    assert.equal(payload.schemaVersion, "3");
    assert.equal(payload.kind, "data");
    assert.equal(payload.variant, "listed");
    assert.deepStrictEqual(
      payload.data.presets.map((preset) => preset.name),
      builtInPresets.map((preset) => preset.alias),
    );

    for (const expectedPreset of builtInPresets) {
      const actualPreset = payload.data.presets.find(
        (preset) => preset.name === expectedPreset.alias,
      );
      assert.ok(actualPreset);
      assert.deepStrictEqual(actualPreset.roles, [
        ...new Set(
          expectedPreset.nodes.map((node) => node.referencePackage.role),
        ),
      ]);
    }

    const human = testRuntime(["presets", "--output", "text"]);
    assert.equal(await runCli(human.runtime), 0);
    assert.equal(human.stderr(), "");
    assert.ok(human.stdout().includes("Built-in presets"));
    assert.ok(human.stdout().includes(builtInPresets[0]!.alias));
  });

  void it("initializes multi-package workspace with --preset, --link, --scope, --dry-run, and text output", async () => {
    await withTempDir(async (workspaceDir) => {
      const targetDir = path.join(workspaceDir, "multi-lib-repo");
      const baseArgs = [
        "init",
        targetDir,
        "--preset",
        "ts-lib:core",
        "--preset",
        "ts-lib:utils:libs/utils",
        "--link",
        "libs/utils:packages/core",
        "--scope",
        "@acme-org",
      ];

      const dry = testRuntime([...baseArgs, "--dry-run"]);
      assert.equal(await runCli(dry.runtime), 0);
      assert.equal(dry.stderr(), "");
      const dryDoc = JSON.parse(dry.stdout()) as {
        readonly variant: string;
        readonly data: {
          readonly dryRun: boolean;
          readonly scope: string;
          readonly packages: readonly {
            readonly name: string;
            readonly path: string;
          }[];
          readonly links: readonly {
            readonly consumer: string;
            readonly provider: string;
          }[];
        };
      };
      assert.equal(dryDoc.variant, "planned");
      assert.equal(dryDoc.data.dryRun, true);
      assert.equal(dryDoc.data.scope, "acme-org");
      assert.deepStrictEqual(
        dryDoc.data.packages.map((pkg) => [pkg.name, pkg.path]),
        [
          ["@acme-org/core", "packages/core"],
          ["@acme-org/utils", "libs/utils"],
        ],
      );
      assert.deepStrictEqual(dryDoc.data.links, [
        { consumer: "libs/utils", provider: "packages/core" },
      ]);
      assert.equal(existsSync(targetDir), false);

      const real = testRuntime([
        "init",
        targetDir,
        "--preset",
        "ts-lib:core",
        "--preset",
        "ts-lib:utils:libs/utils",
        "--link",
        "libs/utils:packages/core",
        "--scope",
        "acme-org",
        "--output",
        "text",
      ]);
      assert.equal(await runCli(real.runtime), 0);
      assert.equal(real.stderr(), "");
      assert.ok(real.stdout().includes("Initialized multi-lib-repo"));
      assert.ok(real.stdout().includes("Scope: @acme-org"));

      const utilsPkg = JSON.parse(
        readFileSync(path.join(targetDir, "libs/utils/package.json"), "utf8"),
      ) as { readonly dependencies: Record<string, string> };
      assert.equal(utilsPkg.dependencies["@acme-org/core"], "workspace:*");

      const workspaceYaml = parseYaml(
        readFileSync(path.join(targetDir, "pnpm-workspace.yaml"), "utf8"),
      ) as {
        readonly packages: readonly string[];
        readonly catalog?: Record<string, string>;
        readonly minimumReleaseAgeExclude?: readonly string[];
      };
      assert.deepStrictEqual(workspaceYaml.packages, ["libs/*", "packages/*"]);
      assert.equal(
        "@boringparts/template" in (workspaceYaml.catalog ?? {}),
        false,
      );
      assert.deepStrictEqual(workspaceYaml.minimumReleaseAgeExclude, [
        "@boringparts/*",
      ]);
    });
  });

  void it("materializes cross-stack and cross-role --link dependencies and prunes pnpm-workspace.yaml", async () => {
    await withTempDir(async (workspaceDir) => {
      if (builtInPresets.some((preset) => preset.alias === "vue-hono-app")) {
        const fullstackDir = path.join(workspaceDir, "fullstack-linked");
        const fullstackRun = testRuntime([
          "init",
          fullstackDir,
          "--preset",
          "vue-hono-app",
          "--preset",
          "ts-lib:shared",
          "--preset",
          "node-lib:server-kit",
          "--link",
          "apps/web:packages/shared",
          "--link",
          "apps/api:packages/shared",
          "--link",
          "apps/api:packages/server-kit",
        ]);
        assert.equal(await runCli(fullstackRun.runtime), 0);
        assert.equal(fullstackRun.stderr(), "");
        const fullstackPayload = JSON.parse(fullstackRun.stdout()) as {
          readonly variant: string;
          readonly data: {
            readonly dryRun: boolean;
            readonly links: readonly {
              readonly consumer: string;
              readonly provider: string;
            }[];
          };
        };
        assert.equal(fullstackPayload.variant, "initialized");
        assert.equal(fullstackPayload.data.dryRun, false);
        assert.deepStrictEqual(fullstackPayload.data.links, [
          { consumer: "apps/web", provider: "packages/shared" },
          { consumer: "apps/api", provider: "packages/shared" },
          { consumer: "apps/api", provider: "packages/server-kit" },
        ]);

        const webPkg = JSON.parse(
          readFileSync(
            path.join(fullstackDir, "apps/web/package.json"),
            "utf8",
          ),
        ) as { readonly dependencies: Record<string, string> };
        assert.equal(
          webPkg.dependencies["@fullstack-linked/shared"],
          "workspace:*",
        );

        const apiPkg = JSON.parse(
          readFileSync(
            path.join(fullstackDir, "apps/api/package.json"),
            "utf8",
          ),
        ) as { readonly dependencies: Record<string, string> };
        assert.equal(
          apiPkg.dependencies["@fullstack-linked/shared"],
          "workspace:*",
        );
        assert.equal(
          apiPkg.dependencies["@fullstack-linked/server-kit"],
          "workspace:*",
        );

        const fullstackWorkspace = parseYaml(
          readFileSync(path.join(fullstackDir, "pnpm-workspace.yaml"), "utf8"),
        ) as {
          readonly packages: readonly string[];
          readonly catalog?: Record<string, string>;
        };
        assert.deepStrictEqual(fullstackWorkspace.packages, [
          "apps/*",
          "packages/*",
        ]);
        assert.equal("hono" in (fullstackWorkspace.catalog ?? {}), true);
        assert.equal("vue" in (fullstackWorkspace.catalog ?? {}), true);
        assert.equal(
          "drizzle-orm" in (fullstackWorkspace.catalog ?? {}),
          false,
        );
        assert.equal(
          "@boringparts/template" in (fullstackWorkspace.catalog ?? {}),
          false,
        );
      }

      const cliStackDir = path.join(workspaceDir, "cli-linked");
      const cliStackRun = testRuntime([
        "init",
        cliStackDir,
        "--preset",
        "ts-cli",
        "--preset",
        "node-lib",
        "--preset",
        "ts-lib",
        "--link",
        "packages/cli:packages/node-lib",
        "--link",
        "packages/cli:packages/lib",
        "--link",
        "packages/node-lib:packages/lib",
      ]);
      assert.equal(await runCli(cliStackRun.runtime), 0);
      assert.equal(cliStackRun.stderr(), "");
      const cliStackPayload = JSON.parse(cliStackRun.stdout()) as {
        readonly variant: string;
        readonly data: { readonly dryRun: boolean };
      };
      assert.equal(cliStackPayload.variant, "initialized");
      assert.equal(cliStackPayload.data.dryRun, false);

      const cliPkg = JSON.parse(
        readFileSync(
          path.join(cliStackDir, "packages/cli/package.json"),
          "utf8",
        ),
      ) as { readonly dependencies: Record<string, string> };
      assert.equal(cliPkg.dependencies["@cli-linked/node-lib"], "workspace:*");
      assert.equal(cliPkg.dependencies["@cli-linked/lib"], "workspace:*");

      const nodeLibPkg = JSON.parse(
        readFileSync(
          path.join(cliStackDir, "packages/node-lib/package.json"),
          "utf8",
        ),
      ) as { readonly dependencies: Record<string, string> };
      assert.equal(nodeLibPkg.dependencies["@cli-linked/lib"], "workspace:*");

      const rawCliWorkspace = readFileSync(
        path.join(cliStackDir, "pnpm-workspace.yaml"),
        "utf8",
      );
      assert.ok(
        rawCliWorkspace.includes(
          "nodeLinker: isolated\n\npreferSymlinkedExecutables: true",
        ),
      );
      const cliWorkspace = parseYaml(rawCliWorkspace) as {
        readonly packages: readonly string[];
        readonly catalog?: Record<string, string>;
        readonly minimumReleaseAgeExclude?: readonly string[];
      };
      assert.deepStrictEqual(cliWorkspace.packages, ["packages/*"]);
      assert.equal(
        "@boringparts/cli-contract" in (cliWorkspace.catalog ?? {}),
        true,
      );
      assert.equal("hono" in (cliWorkspace.catalog ?? {}), false);
      assert.deepStrictEqual(cliWorkspace.minimumReleaseAgeExclude, [
        "@boringparts/*",
      ]);
    });
  });

  void it("fails fast with exit code 2 (invalidRequest) and zero disk writes for unknown presets, built-in singleton conflicts, and unknown commands", async () => {
    const invalidCases: readonly {
      readonly label: string;
      readonly args: readonly string[];
      readonly expectedCode: string;
    }[] = [
      {
        label: "unknown preset",
        args: ["--preset", "unknown-preset"],
        expectedCode: "PRESET_UNKNOWN",
      },
      {
        label: "conflict with built-in singleton packages/tooling-config",
        args: ["--preset", "ts-lib:tooling-config"],
        expectedCode: "CONFLICTING_PACKAGE_IDENTITY",
      },
    ];

    await withTempDir(async (workspaceDir) => {
      for (const testCase of invalidCases) {
        const targetDir = path.join(workspaceDir, "valid-repo");
        const run = testRuntime(["init", targetDir, ...testCase.args]);
        assert.equal(await runCli(run.runtime), 2, testCase.label);
        assert.equal(run.stdout(), "", testCase.label);
        const failure = JSON.parse(run.stderr()) as {
          readonly schemaVersion: string;
          readonly kind: string;
          readonly variant: string;
          readonly data: {
            readonly issues: readonly { readonly code: string }[];
          };
        };
        assert.equal(failure.schemaVersion, "3", testCase.label);
        assert.equal(failure.kind, "failure", testCase.label);
        assert.equal(failure.variant, "invalidRequest", testCase.label);
        assert.ok(
          failure.data.issues.some(
            (issue) => issue.code === testCase.expectedCode,
          ),
          `${testCase.label}: expected ${testCase.expectedCode}, got ${JSON.stringify(failure.data.issues)}`,
        );
        assert.equal(existsSync(targetDir), false, testCase.label);
      }

      // Invalid CLI usage also returns exit code 2 with v3 usageFailure.
      const unknownCmd = testRuntime(["unknown-subcommand"]);
      assert.equal(await runCli(unknownCmd.runtime), 2);
      assert.equal(unknownCmd.stdout(), "");
      assert.partialDeepStrictEqual(JSON.parse(unknownCmd.stderr()), {
        schemaVersion: "3",
        kind: "usageFailure",
      });
    });
  });

  void it("returns exit code 1 (operationFailed) without modifying an existing non-empty directory", async () => {
    await withTempDir(async (workspaceDir) => {
      const targetDir = path.join(workspaceDir, "existing-repo");
      const sentinel = path.join(targetDir, "existing.txt");
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(sentinel, "preserve me\n", "utf8");

      const run = testRuntime(["init", targetDir, "--preset", "ts-lib"]);
      assert.equal(await runCli(run.runtime), 1);
      assert.equal(run.stdout(), "");
      assert.partialDeepStrictEqual(JSON.parse(run.stderr()), {
        schemaVersion: "3",
        kind: "failure",
        variant: "operationFailed",
        data: { targetDir },
      });
      assert.equal(readFileSync(sentinel, "utf8"), "preserve me\n");
      assert.equal(existsSync(path.join(targetDir, "package.json")), false);
    });
  });

  void it("exits 0 on stdout EPIPE and 70 on unexpected runtime errors without leaking internals", async () => {
    const presetsRun = testRuntime(["presets"]);
    assert.equal(
      await runCli({
        ...presetsRun.runtime,
        write: () => {
          throw Object.assign(new Error("pipe"), { code: "EPIPE" });
        },
      }),
      0,
    );

    const stderrEpipeRun = testRuntime(["unknown-subcommand"]);
    assert.equal(
      await runCli({
        ...stderrEpipeRun.runtime,
        write: () => {
          throw Object.assign(new Error("pipe"), { code: "EPIPE" });
        },
      }),
      70,
    );

    const failRun = testRuntime(["presets"]);
    assert.equal(
      await runCli({
        ...failRun.runtime,
        write: () => {
          throw new Error("disk failure");
        },
      }),
      70,
    );

    const brokenArgv = ["node", identity.commandName];
    Object.defineProperty(brokenArgv, "slice", {
      value() {
        throw new Error("secret internal failure");
      },
    });
    assert.equal(await runCli({ ...failRun.runtime, argv: brokenArgv }), 70);
    assert.ok(failRun.stderr().includes("Command execution failed"));
    assert.equal(failRun.stderr().includes("secret internal failure"), false);
  });
});
