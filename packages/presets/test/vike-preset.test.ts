import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  bindTemplateCatalog,
  createWorkspaceSourceContext,
} from "@boringparts/template";
import { parse as parseYaml } from "yaml";

import { createScaffoldCatalog } from "../src/index.ts";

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

void describe("vike-app preset", () => {
  void it("synthesizes fullstack vike-app with browser-test, shellcheck, drizzle dependabot group, and rewritten refs", () => {
    const bound = bindTemplateCatalog(
      createScaffoldCatalog({
        source: createWorkspaceSourceContext(repoRoot),
      }),
    );
    const planned = bound.planProject({
      cwd: repoRoot,
      dir: "/tmp/acme-vike",
      presetSpecs: ["vike-app"],
    });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;

    const projection = bound.buildProjectProjection(planned.blueprint);
    const entrypoint = projection.entries.find(
      (entry) =>
        entry.path === "packages/deployment/scripts/container-entrypoint.sh",
    );
    assert.ok(entrypoint !== undefined);
    assert.equal(entrypoint.executable, true);

    const deploymentPkg = JSON.parse(
      projectionText(projection.entries, "packages/deployment/package.json"),
    ) as {
      readonly name: string;
      readonly dependencies: Record<string, string>;
    };
    assert.equal(deploymentPkg.name, "@acme-vike/deployment");
    assert.equal(deploymentPkg.dependencies["@acme-vike/db"], "workspace:*");
    assert.equal(
      deploymentPkg.dependencies["@acme-vike/migrations"],
      "workspace:*",
    );
    assert.equal(deploymentPkg.dependencies["@acme-vike/web"], "workspace:*");

    const dbPkg = JSON.parse(
      projectionText(projection.entries, "packages/db/package.json"),
    ) as { readonly scripts: Record<string, string> };
    assert.equal(
      dbPkg.scripts.test,
      "node --conditions=source --test --test-reporter=spec 'test/**/*.test.ts'",
    );
    const dbTurbo = JSON.parse(
      projectionText(projection.entries, "packages/db/turbo.json"),
    ) as {
      readonly tasks: Record<
        string,
        {
          readonly dependsOn?: readonly string[];
          readonly tags?: readonly string[];
        }
      >;
    };
    assert.deepEqual(dbTurbo.tasks.test?.dependsOn ?? [], []);
    assert.deepEqual(dbTurbo.tasks.test?.tags, ["quality:light"]);

    const migrationsTurbo = JSON.parse(
      projectionText(projection.entries, "packages/migrations/turbo.json"),
    ) as {
      readonly tasks: Record<string, { readonly tags?: readonly string[] }>;
    };
    assert.deepEqual(migrationsTurbo.tasks.test?.tags, ["quality:light"]);

    const deploymentTurbo = JSON.parse(
      projectionText(projection.entries, "packages/deployment/turbo.json"),
    ) as { readonly tasks: Record<string, unknown> };
    assert.deepEqual(Object.keys(deploymentTurbo.tasks).toSorted(), [
      "build",
      "check:deployment",
      "database:prepare:dev",
      "format:check",
      "format:write",
      "lint",
      "lint:fix",
      "test",
      "typecheck",
    ]);

    const webPkg = JSON.parse(
      projectionText(projection.entries, "apps/web/package.json"),
    ) as {
      readonly scripts: Record<string, string>;
      readonly devDependencies: Record<string, string>;
    };
    assert.equal(webPkg.scripts["test:e2e"], "node scripts/run-e2e.ts");
    assert.equal(
      webPkg.devDependencies["@acme-vike/migrations"],
      "workspace:*",
    );

    const webTurbo = JSON.parse(
      projectionText(projection.entries, "apps/web/turbo.json"),
    ) as {
      readonly tasks: Record<
        string,
        { readonly dependsOn?: readonly string[] }
      >;
    };
    assert.deepEqual(webTurbo.tasks["test:e2e"]?.dependsOn, [
      "^build",
      "build",
      "browser:prepare",
    ]);

    const dockerfile = projectionText(
      projection.entries,
      ".devcontainer/Dockerfile",
    );
    assert.ok(dockerfile.includes("ARG PLAYWRIGHT_CLI_PACKAGE"));
    assert.ok(dockerfile.includes("shellcheck"));

    const dependabot = parseYaml(
      projectionText(projection.entries, ".github/dependabot.yml"),
    ) as {
      readonly updates: readonly {
        readonly "package-ecosystem": string;
        readonly directory: string;
        readonly groups?: {
          readonly drizzle?: { readonly patterns: readonly string[] };
          readonly playwright?: { readonly patterns: readonly string[] };
        };
      }[];
    };
    assert.ok(
      dependabot.updates.some(
        (update) =>
          update["package-ecosystem"] === "docker" &&
          update.directory === "/packages/deployment",
      ),
    );
    const npmUpdate = dependabot.updates.find(
      (update) => update["package-ecosystem"] === "npm",
    );
    assert.deepStrictEqual(npmUpdate?.groups?.drizzle, {
      patterns: ["drizzle-*", "drizzle-orm"],
    });
    assert.deepStrictEqual(npmUpdate?.groups?.playwright, {
      patterns: ["@playwright/test", "playwright"],
    });

    const workspaceYaml = parseYaml(
      projectionText(projection.entries, "pnpm-workspace.yaml"),
    ) as {
      readonly overrides?: Record<string, string>;
      readonly catalog: Record<string, string>;
    };
    assert.deepStrictEqual(workspaceYaml.overrides, {
      "vue>typescript": "-",
    });
    assert.ok("vike" in workspaceYaml.catalog);
    assert.ok("drizzle-orm" in workspaceYaml.catalog);
    assert.ok("typescript" in workspaceYaml.catalog);
  });

  void it("deduplicates browser-test layer when combining vike-app with vue-app", () => {
    const bound = bindTemplateCatalog(
      createScaffoldCatalog({
        source: createWorkspaceSourceContext(repoRoot),
      }),
    );
    const planned = bound.planProject({
      cwd: repoRoot,
      dir: "/tmp/vike-plus-vue",
      presetSpecs: ["vike-app", "vue-app:admin:apps/admin"],
    });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;

    const projection = bound.buildProjectProjection(planned.blueprint);
    const dockerfile = projectionText(
      projection.entries,
      ".devcontainer/Dockerfile",
    );
    assert.equal(dockerfile.split("ARG PLAYWRIGHT_CLI_PACKAGE").length - 1, 1);
    assert.ok(dockerfile.includes("shellcheck"));

    const dependabot = parseYaml(
      projectionText(projection.entries, ".github/dependabot.yml"),
    ) as {
      readonly updates: readonly {
        readonly "package-ecosystem": string;
        readonly groups?: {
          readonly playwright?: { readonly patterns: readonly string[] };
        };
      }[];
    };
    const npmUpdate = dependabot.updates.find(
      (update) => update["package-ecosystem"] === "npm",
    );
    assert.deepStrictEqual(npmUpdate?.groups?.playwright, {
      patterns: ["@playwright/test", "playwright"],
    });
  });
});
