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

void describe("ts-lib, node-lib, and ts-cli presets", () => {
  void it("plans and synthesizes ts-lib cleanly without residue", () => {
    const bound = bindTemplateCatalog(
      createScaffoldCatalog({
        source: createWorkspaceSourceContext(repoRoot),
      }),
    );
    const planned = bound.planProject({
      cwd: repoRoot,
      dir: "/tmp/acme-sdk",
      presetSpecs: ["ts-lib"],
    });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;

    const projection = bound.buildProjectProjection(planned.blueprint);
    const paths = new Set(projection.entries.map((entry) => entry.path));
    assert.equal(paths.has(".changeset/config.json"), true);
    assert.equal(paths.has(".github/workflows/release.yml"), true);

    const libPkg = JSON.parse(
      projectionText(projection.entries, "packages/lib/package.json"),
    ) as {
      readonly name: string;
      readonly exports: Record<string, unknown>;
      readonly devDependencies: Record<string, string>;
    };
    assert.equal(libPkg.name, "@acme-sdk/lib");
    assert.equal(Object.hasOwn(libPkg.exports, "./reference"), false);
    assert.equal(
      libPkg.devDependencies["@acme-sdk/tooling-config"],
      "workspace:*",
    );

    const libTest = projectionText(
      projection.entries,
      "packages/lib/test/greet.test.ts",
    );
    assert.ok(libTest.includes('from "@acme-sdk/lib"'));
    assert.equal(libTest.includes("@ykdz/reference-ts-lib"), false);
  });

  void it("synthesizes node-lib with Node >=24 contract, catalogs.node-24, and workspace release-age exclusions", () => {
    const bound = bindTemplateCatalog(
      createScaffoldCatalog({
        source: createWorkspaceSourceContext(repoRoot),
      }),
    );
    const planned = bound.planProject({
      cwd: repoRoot,
      dir: "/tmp/acme-node-sdk",
      presetSpecs: ["node-lib"],
    });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;

    const projection = bound.buildProjectProjection(planned.blueprint);
    const pkg = JSON.parse(
      projectionText(projection.entries, "packages/node-lib/package.json"),
    ) as {
      readonly name: string;
      readonly engines: { readonly node: string };
      readonly devEngines: {
        readonly runtime: { readonly name: string; readonly version: string };
      };
      readonly devDependencies: Record<string, string>;
    };
    assert.equal(pkg.name, "@acme-node-sdk/node-lib");
    assert.deepStrictEqual(pkg.engines, { node: ">=24.0.0" });
    assert.equal(pkg.devEngines.runtime.name, "node");
    assert.equal(pkg.devEngines.runtime.version, "24.0.0");
    assert.equal(pkg.devDependencies["@types/node"], "catalog:node-24");

    const workspaceYaml = parseYaml(
      projectionText(projection.entries, "pnpm-workspace.yaml"),
    ) as {
      readonly catalogs?: Readonly<Record<string, Record<string, string>>>;
      readonly minimumReleaseAgeExclude?: unknown;
    };
    assert.deepStrictEqual(workspaceYaml.catalogs, {
      "node-24": { "@types/node": "~24.0.0" },
    });
    assert.deepStrictEqual(workspaceYaml.minimumReleaseAgeExclude, [
      "@boringparts/*",
      "tssae",
      "@tssae/*",
    ]);
  });

  void it("synthesizes ts-cli with custom bin name, catalog:node-24, and workspace release-age exclusions", () => {
    const bound = bindTemplateCatalog(
      createScaffoldCatalog({
        source: createWorkspaceSourceContext(repoRoot),
      }),
    );
    const planned = bound.planProject({
      cwd: repoRoot,
      dir: "/tmp/acme-cli-repo",
      presetSpecs: ["ts-cli:my-tool"],
    });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;

    const projection = bound.buildProjectProjection(planned.blueprint);
    const pkg = JSON.parse(
      projectionText(projection.entries, "packages/my-tool/package.json"),
    ) as {
      readonly name: string;
      readonly bin: Record<string, string>;
      readonly dependencies: Record<string, string>;
      readonly devDependencies: Record<string, string>;
    };
    assert.equal(pkg.name, "@acme-cli-repo/my-tool");
    assert.deepStrictEqual(pkg.bin, { "my-tool": "./dist/cli.js" });
    assert.equal(pkg.dependencies["@boringparts/cli-contract"], "catalog:");
    assert.equal(pkg.devDependencies["@types/node"], "catalog:node-24");

    const rawWorkspaceYaml = projectionText(
      projection.entries,
      "pnpm-workspace.yaml",
    );
    assert.ok(
      rawWorkspaceYaml.includes(
        "nodeLinker: isolated\n\npreferSymlinkedExecutables: true",
      ),
    );
    const workspaceYaml = parseYaml(rawWorkspaceYaml) as {
      readonly catalog: Record<string, string>;
      readonly catalogs?: unknown;
      readonly minimumReleaseAgeExclude?: readonly string[];
    };
    assert.ok("@boringparts/cli-contract" in workspaceYaml.catalog);
    assert.equal("@boringparts/template" in workspaceYaml.catalog, false);
    assert.deepStrictEqual(workspaceYaml.catalogs, {
      "node-24": { "@types/node": "~24.0.0" },
    });
    assert.deepStrictEqual(workspaceYaml.minimumReleaseAgeExclude, [
      "@boringparts/*",
      "tssae",
      "@tssae/*",
    ]);
  });

  void it("supports ts-cli + node-lib + ts-lib linking and rejects illegal cross-role links", () => {
    const bound = bindTemplateCatalog(
      createScaffoldCatalog({
        source: createWorkspaceSourceContext(repoRoot),
      }),
    );
    const planned = bound.planProject({
      cwd: repoRoot,
      dir: "/tmp/acme-suite",
      presetSpecs: ["ts-cli", "node-lib", "ts-lib"],
      linkSpecs: [
        "packages/cli:packages/node-lib",
        "packages/cli:packages/lib",
        "packages/node-lib:packages/lib",
      ],
    });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;

    const projection = bound.buildProjectProjection(planned.blueprint);
    const cliPkg = JSON.parse(
      projectionText(projection.entries, "packages/cli/package.json"),
    ) as { readonly dependencies: Record<string, string> };
    assert.equal(cliPkg.dependencies["@acme-suite/node-lib"], "workspace:*");
    assert.equal(cliPkg.dependencies["@acme-suite/lib"], "workspace:*");

    const invalid = bound.planProject({
      cwd: repoRoot,
      dir: "/tmp/bad-suite",
      presetSpecs: ["ts-lib", "node-lib"],
      linkSpecs: ["packages/lib:packages/node-lib"],
    });
    assert.equal(invalid.ok, false);
    if (!invalid.ok) {
      assert.ok(
        invalid.issues.some((issue) => issue.code === "UNSUPPORTED_LINK"),
      );
    }
  });
});
