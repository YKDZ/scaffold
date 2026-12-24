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

void describe("vue-app and vue-hono-app presets", () => {
  void it("synthesizes vue-app with browser-test devcontainer layer, frontend vscode extensions, and pruned overrides", () => {
    const bound = bindTemplateCatalog(
      createScaffoldCatalog({
        source: createWorkspaceSourceContext(repoRoot),
      }),
    );
    const planned = bound.planProject({
      cwd: repoRoot,
      dir: "/tmp/acme-web",
      presetSpecs: ["vue-app"],
    });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;

    const projection = bound.buildProjectProjection(planned.blueprint);
    const dockerfile = projectionText(
      projection.entries,
      ".devcontainer/Dockerfile",
    );
    assert.ok(dockerfile.includes("ARG PLAYWRIGHT_CLI_PACKAGE"));
    assert.ok(dockerfile.includes("playwright install --with-deps chromium"));

    const extensions = JSON.parse(
      projectionText(projection.entries, ".vscode/extensions.json"),
    ) as { readonly recommendations: readonly string[] };
    assert.deepStrictEqual(extensions.recommendations, [
      "oxc.oxc-vscode",
      "Vue.volar",
      "bradlc.vscode-tailwindcss",
      "vitest.explorer",
    ]);

    const workspaceYaml = parseYaml(
      projectionText(projection.entries, "pnpm-workspace.yaml"),
    ) as {
      readonly overrides?: Record<string, string>;
      readonly catalog: Record<string, string>;
    };
    assert.deepStrictEqual(workspaceYaml.overrides, {
      "pinia>typescript": "-",
      "vue>typescript": "-",
    });
    assert.ok("vue" in workspaceYaml.catalog);
    assert.ok("@playwright/test" in workspaceYaml.catalog);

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

  void it("synthesizes fixed-topology vue-hono-app with rewritten cross-package dependencies and browser-test layer", () => {
    const bound = bindTemplateCatalog(
      createScaffoldCatalog({
        source: createWorkspaceSourceContext(repoRoot),
      }),
    );
    const planned = bound.planProject({
      cwd: repoRoot,
      dir: "/tmp/acme-fullstack",
      presetSpecs: ["vue-hono-app"],
      scope: "acme-fs",
    });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;

    const projection = bound.buildProjectProjection(planned.blueprint);
    const webPkg = JSON.parse(
      projectionText(projection.entries, "apps/web/package.json"),
    ) as {
      readonly name: string;
      readonly dependencies: Record<string, string>;
    };
    assert.equal(webPkg.name, "@acme-fs/web");
    assert.equal(webPkg.dependencies["@acme-fs/api"], "workspace:*");

    const webApiTs = projectionText(projection.entries, "apps/web/src/api.ts");
    assert.ok(webApiTs.includes('from "@acme-fs/api"'));
    assert.equal(webApiTs.includes("@ykdz/reference-hono-api"), false);

    const e2ePkg = JSON.parse(
      projectionText(projection.entries, "packages/e2e/package.json"),
    ) as {
      readonly devDependencies: Record<string, string>;
    };
    assert.equal(e2ePkg.devDependencies["@acme-fs/api"], "workspace:*");
    assert.equal(e2ePkg.devDependencies["@acme-fs/web"], "workspace:*");

    const dockerfile = projectionText(
      projection.entries,
      ".devcontainer/Dockerfile",
    );
    assert.ok(dockerfile.includes("ARG PLAYWRIGHT_CLI_PACKAGE"));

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

    const overrideAttempt = bound.planProject({
      cwd: repoRoot,
      dir: "/tmp/override-vue-hono",
      presetSpecs: ["vue-hono-app:custom"],
    });
    assert.equal(overrideAttempt.ok, false);
    if (!overrideAttempt.ok) {
      assert.ok(
        overrideAttempt.issues.some(
          (issue) => issue.code === "FIXED_TOPOLOGY_OVERRIDE",
        ),
      );
    }
  });
});
