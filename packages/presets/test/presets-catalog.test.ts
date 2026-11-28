import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  bindTemplateCatalog,
  createWorkspaceSourceContext,
  summarizePresets,
} from "@boringparts/template";
import { parse as parseYaml } from "yaml";

import {
  builtInPresets,
  createScaffoldCatalog,
  loadTargetWorkspacePolicy,
  singletonPackages,
  workspaceRoot,
} from "../src/index.ts";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const decoder = new TextDecoder();

function projectionText(
  entries: readonly {
    readonly path: string;
    readonly content: Uint8Array;
  }[],
  targetPath: string,
): string {
  const entry = entries.find((item) => item.path === targetPath);
  assert.ok(entry !== undefined, `Missing projected file: ${targetPath}`);
  return decoder.decode(entry.content);
}

void describe("@ykdz/presets catalog and policy isolation", () => {
  void it("exports all 7 built-in presets in order with deduplicated summary roles", () => {
    const summaries = summarizePresets(builtInPresets);
    assert.deepStrictEqual(
      summaries.map((preset) => preset.name),
      [
        "ts-lib",
        "node-lib",
        "ts-cli",
        "rust-bin",
        "vue-app",
        "vue-hono-app",
        "vike-app",
      ],
    );

    const vike = summaries.find((preset) => preset.name === "vike-app");
    assert.ok(vike !== undefined);
    assert.equal(vike.topology, "fixed");
    assert.deepStrictEqual(vike.roles, [
      "runtime-service",
      "node-library",
      "native-package",
    ]);

    assert.equal(workspaceRoot.sourceDir, "references/workspace-root");
    assert.deepStrictEqual(
      singletonPackages.map(
        (singleton) => singleton.referencePackage.sourceDir,
      ),
      ["references/tooling-config"],
    );
  });

  void it("loads target workspace policy without leaking host file: tarballs or private exclusions", () => {
    const source = createWorkspaceSourceContext(repoRoot);
    const policy = loadTargetWorkspacePolicy(
      source,
      path.join(repoRoot, "pnpm-workspace.yaml"),
    );

    assert.equal("@boringparts/template" in policy.catalog, false);
    for (const [dep, spec] of Object.entries(policy.catalog)) {
      assert.equal(
        spec.startsWith("file:"),
        false,
        `Policy catalog "${dep}" must not leak file: spec "${spec}"`,
      );
    }
    assert.deepStrictEqual(policy.minimumReleaseAgeExclude, [
      "@boringparts/cli-contract",
    ]);

    const bound = bindTemplateCatalog(
      createScaffoldCatalog({
        source,
        workspaceYamlPath: path.join(repoRoot, "pnpm-workspace.yaml"),
      }),
    );
    const planned = bound.planProject({
      cwd: repoRoot,
      dir: "/tmp/ts-lib-policy-check",
      presetSpecs: ["ts-lib"],
    });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;

    const projection = bound.buildProjectProjection(planned.blueprint);
    const workspaceYaml = parseYaml(
      projectionText(projection.entries, "pnpm-workspace.yaml"),
    ) as {
      readonly catalog?: Record<string, string>;
      readonly minimumReleaseAgeExclude?: readonly string[];
    };
    assert.equal(
      "@boringparts/template" in (workspaceYaml.catalog ?? {}),
      false,
    );
    assert.equal(workspaceYaml.minimumReleaseAgeExclude, undefined);
  });

  void it("deduplicates identical browser-test devcontainer layers across multiple frontend apps", () => {
    const bound = bindTemplateCatalog(
      createScaffoldCatalog({
        source: createWorkspaceSourceContext(repoRoot),
      }),
    );
    const planned = bound.planProject({
      cwd: repoRoot,
      dir: "/tmp/multi-frontend-dedup",
      presetSpecs: ["vue-app:portal-a", "vue-app:portal-b"],
    });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;

    const projection = bound.buildProjectProjection(planned.blueprint);
    const dockerfile = projectionText(
      projection.entries,
      ".devcontainer/Dockerfile",
    );
    assert.equal(
      dockerfile.split("ARG PLAYWRIGHT_CLI_PACKAGE").length - 1,
      1,
      "Equivalent browser-test layers across multiple frontend packages must deduplicate idempotently",
    );
  });
});
