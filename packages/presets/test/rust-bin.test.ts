import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  bindTemplateCatalog,
  createWorkspaceSourceContext,
} from "@boringparts/template";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";

import { createScaffoldCatalog } from "../src/index.ts";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "presets-rust-bin-test-"));
  return fn(dir).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

void describe("rust-bin preset", () => {
  void it("materializes custom rust-bin crate with rewritten Cargo.toml, Cargo.lock, rust-toolchain.toml, and offline cargo checks", async () => {
    await withTempDir(async (workspaceDir) => {
      const targetDir = path.join(workspaceDir, "acme-worker");
      const bound = bindTemplateCatalog(
        createScaffoldCatalog({
          source: createWorkspaceSourceContext(repoRoot),
        }),
      );
      const planned = bound.planProject({
        cwd: workspaceDir,
        dir: targetDir,
        presetSpecs: ["rust-bin:worker"],
      });
      assert.equal(planned.ok, true);
      if (!planned.ok) return;

      const projection = bound.buildProjectProjection(planned.blueprint);
      const materialized = bound.writeProjectProjection(projection);
      assert.equal(materialized.ok, true);

      const crateDir = path.join(targetDir, "crates/worker");
      const crateManifest = parseToml(
        readFileSync(path.join(crateDir, "Cargo.toml"), "utf8"),
      ) as unknown as { readonly package: { readonly name: string } };
      assert.equal(crateManifest.package.name, "worker");

      const crateLockPath = path.join(crateDir, "Cargo.lock");
      const crateLockRaw = readFileSync(crateLockPath, "utf8");
      const crateLock = parseToml(crateLockRaw) as unknown as {
        readonly package: readonly {
          readonly name: string;
          readonly source?: string;
        }[];
      };
      assert.ok(
        crateLock.package.some(
          (pkg) => pkg.name === "worker" && pkg.source === undefined,
        ),
      );
      assert.equal(
        crateLock.package.some((pkg) => pkg.name === "app"),
        false,
      );

      // Prepare the exact locked dependencies before asserting offline reproducibility.
      execFileSync("cargo", ["fetch", "--locked"], {
        cwd: crateDir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const checkOutput = execFileSync(
        "cargo",
        ["check", "--locked", "--offline", "--message-format=json"],
        {
          cwd: crateDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, CARGO_PROFILE_DEV_DEBUG: undefined },
        },
      );
      assert.partialDeepStrictEqual(
        checkOutput
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
        [
          {
            reason: "compiler-artifact",
            target: { name: "worker" },
            profile: { debuginfo: "line-tables-only" },
          },
        ],
      );
      execFileSync("cargo", ["check", "--offline"], {
        cwd: crateDir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      execFileSync("cargo", ["test", "--locked", "--offline"], {
        cwd: crateDir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      assert.equal(readFileSync(crateLockPath, "utf8"), crateLockRaw);

      const alphaDir = path.join(workspaceDir, "acme-alpha");
      const alphaPlan = bound.planProject({
        cwd: workspaceDir,
        dir: alphaDir,
        presetSpecs: ["rust-bin:alpha"],
      });
      assert.equal(alphaPlan.ok, true);
      if (alphaPlan.ok) {
        const alphaProjection = bound.buildProjectProjection(
          alphaPlan.blueprint,
        );
        assert.equal(bound.writeProjectProjection(alphaProjection).ok, true);
        const alphaCrateDir = path.join(alphaDir, "crates/alpha");
        const alphaLockPath = path.join(alphaCrateDir, "Cargo.lock");
        const alphaLockRaw = readFileSync(alphaLockPath, "utf8");
        execFileSync("cargo", ["check", "--offline"], {
          cwd: alphaCrateDir,
          stdio: ["ignore", "pipe", "pipe"],
        });
        assert.equal(readFileSync(alphaLockPath, "utf8"), alphaLockRaw);
      }

      assert.equal(existsSync(path.join(targetDir, ".changeset")), false);

      const devcontainerJson = JSON.parse(
        readFileSync(
          path.join(targetDir, ".devcontainer/devcontainer.json"),
          "utf8",
        ),
      ) as {
        readonly build: { readonly args: Record<string, string> };
        readonly containerEnv?: Record<string, string>;
      };
      const { toolchain } = parseToml(
        readFileSync(path.join(crateDir, "rust-toolchain.toml"), "utf8"),
      ) as { toolchain: { channel: string } };
      assert.ok(toolchain.channel);
      assert.equal(
        devcontainerJson.build.args.RUST_TOOLCHAIN,
        toolchain.channel,
      );
      assert.equal(devcontainerJson.containerEnv?.RUST_BACKTRACE, "1");

      const dockerfile = readFileSync(
        path.join(targetDir, ".devcontainer/Dockerfile"),
        "utf8",
      );
      assert.ok(dockerfile.includes("ARG RUST_TOOLCHAIN"));
    });
  });

  void it("merges polyglot rust-bin + ts-lib configuration and rejects native-package links", () => {
    const bound = bindTemplateCatalog(
      createScaffoldCatalog({
        source: createWorkspaceSourceContext(repoRoot),
      }),
    );
    const planned = bound.planProject({
      cwd: repoRoot,
      dir: "/tmp/polyglot-repo",
      presetSpecs: ["rust-bin:worker", "ts-lib:shared"],
    });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;

    const projection = bound.buildProjectProjection(planned.blueprint);
    const paths = new Set(projection.entries.map((entry) => entry.path));
    assert.equal(paths.has(".changeset/config.json"), true);

    const rustTurbo = projection.entries.find(
      (entry) => entry.path === "crates/worker/turbo.json",
    );
    assert.ok(rustTurbo);
    const { tasks } = JSON.parse(
      new TextDecoder().decode(rustTurbo.content),
    ) as {
      tasks: Record<
        string,
        { cache?: boolean; env?: string[]; outputs?: string[] }
      >;
    };
    assert.equal(tasks.build?.cache, false);
    assert.deepEqual(tasks.build?.outputs, []);
    for (const task of ["build", "lint", "test"]) {
      assert.ok(tasks[task]?.env?.includes("CARGO_INCREMENTAL"));
      assert.ok(tasks[task]?.env?.includes("CARGO_PROFILE_DEV_DEBUG"));
    }

    const workspaceYamlEntry = projection.entries.find(
      (entry) => entry.path === "pnpm-workspace.yaml",
    );
    assert.ok(workspaceYamlEntry !== undefined);
    const workspaceYaml = parseYaml(
      new TextDecoder().decode(workspaceYamlEntry.content),
    ) as { readonly packages: readonly string[] };
    assert.deepStrictEqual(workspaceYaml.packages, ["crates/*", "packages/*"]);

    const invalidLink = bound.planProject({
      cwd: repoRoot,
      dir: "/tmp/invalid-polyglot-link",
      presetSpecs: ["rust-bin:worker", "ts-lib"],
      linkSpecs: ["crates/worker:packages/lib"],
    });
    assert.equal(invalidLink.ok, false);
    if (!invalidLink.ok) {
      assert.ok(
        invalidLink.issues.some((issue) => issue.code === "UNSUPPORTED_LINK"),
      );
    }
  });
});
