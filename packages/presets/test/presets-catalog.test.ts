import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

  void it("projects only applicable Verule rules and TypeScript projects", () => {
    const catalog = bindTemplateCatalog(
      createScaffoldCatalog({ source: createWorkspaceSourceContext(repoRoot) }),
    );
    const vikeProjects = [
      "apps/web/tsconfig.json",
      "packages/db/tsconfig.json",
      "packages/migrations/tsconfig.json",
      "packages/deployment/tsconfig.json",
    ];
    const cliRules = ["cli-no-global-output", "cli-no-process-exit"] as const;
    const vikeRules = [
      "drizzle-row-projection",
      "package-fs-boundary",
      "telefunc-validate-input-before-db-write",
      "vike-before-hono-routes",
      "vike-db-connection-cleanup",
    ] as const;
    const ruleNames = {
      "cli-no-global-output": "cliNoGlobalOutput",
      "cli-no-process-exit": "cliNoProcessExit",
      "drizzle-row-projection": "drizzleRowProjectionRule",
      "package-fs-boundary": "packageFsBoundary",
      "telefunc-validate-input-before-db-write":
        "telefuncValidateInputBeforeDbWrite",
      "vike-before-hono-routes": "vikeBeforeHonoRoutes",
      "vike-db-connection-cleanup": "vikeDbConnectionCleanup",
    };
    for (const [presetSpecs, projects, expectedRules] of [
      [["ts-lib"], ["packages/lib/tsconfig.json"], ["package-fs-boundary"]],
      [
        ["node-lib"],
        ["packages/node-lib/tsconfig.json"],
        ["package-fs-boundary"],
      ],
      [
        ["ts-cli"],
        ["packages/cli/tsconfig.json"],
        [...cliRules, "package-fs-boundary"],
      ],
      [["rust-bin"], [], []],
      [["vike-app"], vikeProjects, vikeRules],
      [
        ["vike-app", "ts-cli"],
        [...vikeProjects, "packages/cli/tsconfig.json"],
        [...cliRules, ...vikeRules],
      ],
    ] as const) {
      const preset = presetSpecs.join("+");
      const planned = catalog.planProject({
        cwd: repoRoot,
        dir: `/tmp/verule-${presetSpecs.join("-")}`,
        presetSpecs,
      });
      assert.ok(planned.ok, preset);
      const { entries } = catalog.buildProjectProjection(planned.blueprint);
      const tooling = "packages/tooling-config";
      const config = projectionText(entries, `${tooling}/verule.ts`);
      const root = JSON.parse(projectionText(entries, "package.json")) as {
        readonly scripts: Readonly<Record<string, string>>;
      };
      assert.equal(root.scripts.verule, "verule check", preset);
      const rootTasks = JSON.parse(projectionText(entries, "turbo.json")) as {
        readonly globalDependencies: readonly string[];
        readonly tasks: Readonly<
          Record<string, { readonly tags: readonly string[] }>
        >;
      };
      assert.ok(
        rootTasks.globalDependencies.includes("verule.config.ts"),
        preset,
      );
      assert.deepStrictEqual(
        rootTasks.tasks["//#verule"]?.tags,
        ["quality:light"],
        preset,
      );
      assert.deepStrictEqual(
        Array.from(
          config.matchAll(/"([^"]*tsconfig\.json)"/gu),
          ([, item]) => item,
        ),
        ["tsconfig.json", `${tooling}/tsconfig.json`, ...projects],
        preset,
      );
      assert.deepStrictEqual(
        entries
          .filter(({ path }) => path.startsWith(`${tooling}/rules/`))
          .map(({ path }) => path.slice(`${tooling}/rules/`.length, -3))
          .sort(),
        expectedRules,
        preset,
      );
      assert.equal(
        entries.some(({ path }) => path === `${tooling}/cli-call-sites.ts`),
        presetSpecs.some((spec) => spec === "ts-cli"),
        preset,
      );
      const manifest = JSON.parse(
        projectionText(entries, `${tooling}/package.json`),
      ) as {
        readonly exports: Readonly<Record<string, string>>;
        readonly devDependencies: Readonly<Record<string, string>>;
      };
      assert.deepStrictEqual(
        Object.keys(manifest.exports)
          .filter((key) => key.startsWith("./rules/"))
          .sort(),
        expectedRules.map((rule) => `./rules/${rule}`),
        preset,
      );
      const workspace = parseYaml(
        projectionText(entries, "pnpm-workspace.yaml"),
      ) as {
        readonly catalog: Readonly<Record<string, string>>;
      };
      const hasVike = presetSpecs.some((spec) => spec === "vike-app");
      assert.equal(
        entries.some(({ path }) => path === `${tooling}/vike-analysis.ts`),
        hasVike,
        preset,
      );
      for (const extractor of ["@tssae/drizzle", "@tssae/zod", "typescript"]) {
        assert.equal(
          manifest.devDependencies[extractor],
          hasVike ? "catalog:" : undefined,
          preset,
        );
        assert.equal(extractor in workspace.catalog, hasVike, preset);
      }
      for (const rule of expectedRules) {
        assert.ok(config.includes(`./rules/${rule}.ts`), preset);
      }
      const enabledRules = /rules: \[([^\]]*)\]/u.exec(config)?.[1];
      assert.notEqual(enabledRules, undefined, preset);
      assert.deepStrictEqual(
        enabledRules
          ?.split(",")
          .map((name) => name.trim())
          .filter(Boolean),
        expectedRules.map((rule) => ruleNames[rule]),
        preset,
      );
    }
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
      "@boringparts/*",
      "tssae",
      "@tssae/*",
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
    assert.deepStrictEqual(
      workspaceYaml.minimumReleaseAgeExclude,
      policy.minimumReleaseAgeExclude,
    );

    const tempDir = mkdtempSync(path.join(tmpdir(), "presets-policy-filter-"));
    try {
      const syntheticWorkspaceYaml = path.join(tempDir, "pnpm-workspace.yaml");
      writeFileSync(
        syntheticWorkspaceYaml,
        [
          "catalog:",
          '  oxfmt: "file:../local-oxfmt.tgz"',
          '  "@changesets/cli": 3.0.3',
          '  unused-host-pkg: "1.0.0"',
          "catalogs:",
          "  unused-catalog:",
          '    foo: "1.0.0"',
          "overrides:",
          '  "foo>bar": "file:../local-bar.tgz"',
          '  "pinia>typescript": "-"',
          "",
        ].join("\n"),
      );
      const nonPublishablePresets = builtInPresets.filter((preset) =>
        preset.nodes.every((node) => !node.referencePackage.publishable),
      );
      const syntheticPolicy = loadTargetWorkspacePolicy(
        source,
        syntheticWorkspaceYaml,
        nonPublishablePresets,
      );
      assert.equal("oxfmt" in syntheticPolicy.catalog, false);
      assert.equal("@changesets/cli" in syntheticPolicy.catalog, false);
      assert.equal("unused-host-pkg" in syntheticPolicy.catalog, false);
      assert.equal("unused-catalog" in syntheticPolicy.catalogs, false);
      assert.deepStrictEqual(syntheticPolicy.overrides, {
        "pinia>typescript": "-",
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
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
