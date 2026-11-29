import path from "node:path";

import {
  readPnpmWorkspaceCatalog,
  validateWorkspacePolicy,
  type PackagedSourceContext,
  type PresetDefinition,
  type SourceContext,
  type TemplateCatalog,
  type WorkspacePolicy,
} from "@boringparts/template";
import { parse as parseYaml } from "yaml";

import { singletonPackages, workspaceRoot } from "./base-packages.ts";
import { builtInPresets } from "./built-in.ts";
import { createToolingConfigTransform } from "./tooling-config-transform.ts";

const targetPolicyResourcePath = "resources/workspace-policy.yaml";
const dependencyFields = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function filterCatalogEntries(
  entries: Readonly<Record<string, string>>,
  allowedKeys?: ReadonlySet<string>,
): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(entries)) {
    // Strip host-local `file:` tarballs and unreferenced host scaffolder dependencies.
    if (
      !value.startsWith("file:") &&
      (allowedKeys === undefined || allowedKeys.has(key))
    ) {
      filtered[key] = value;
    }
  }
  return filtered;
}

function collectReferencedCatalogDeps(
  source: SourceContext,
  presets: readonly PresetDefinition[],
): {
  readonly defaultDeps: ReadonlySet<string>;
  readonly namedDeps: ReadonlyMap<string, ReadonlySet<string>>;
} {
  const defaultDeps = new Set<string>();
  const namedDeps = new Map<string, Set<string>>();
  const sourceDirs = new Set<string>([workspaceRoot.sourceDir]);

  for (const singleton of singletonPackages) {
    sourceDirs.add(singleton.referencePackage.sourceDir);
  }
  let hasPublishable = false;
  for (const preset of presets) {
    for (const node of preset.nodes) {
      sourceDirs.add(node.referencePackage.sourceDir);
      if (node.referencePackage.publishable) {
        hasPublishable = true;
      }
    }
  }
  if (hasPublishable) {
    defaultDeps.add("@changesets/cli");
  }

  for (const sourceDir of sourceDirs) {
    const manifest: unknown = JSON.parse(
      source.readPackageText(sourceDir, "package.json"),
    );
    if (!isPlainObject(manifest)) {
      continue;
    }
    for (const field of dependencyFields) {
      const group = manifest[field];
      if (!isPlainObject(group)) {
        continue;
      }
      for (const [depName, rawSpec] of Object.entries(group)) {
        if (rawSpec === "catalog:" || rawSpec === "catalog:default") {
          defaultDeps.add(depName);
        } else if (
          typeof rawSpec === "string" &&
          rawSpec.startsWith("catalog:")
        ) {
          const catalogName = rawSpec.slice("catalog:".length);
          let set = namedDeps.get(catalogName);
          if (set === undefined) {
            set = new Set<string>();
            namedDeps.set(catalogName, set);
          }
          set.add(depName);
        }
      }
    }
  }

  return { defaultDeps, namedDeps };
}

function isPackagedSourceContext(
  source: SourceContext,
): source is PackagedSourceContext {
  return (
    source.kind === "packaged" &&
    "readWorkspacePolicy" in source &&
    typeof source.readWorkspacePolicy === "function"
  );
}

/**
 * Loads the checked target install-policy baseline from `references/workspace-root`
 * and merges only the catalog entries referenced by target template packages
 * (stripping host-only scaffolder packages and any local `file:` tarballs).
 * Every referenced `sourceDir` in `workspaceRoot`, `singletonPackages`, and `presets`
 * must contain a valid `package.json`.
 */
export function loadTargetWorkspacePolicy(
  source: SourceContext,
  workspaceYamlPath: string,
  presets: readonly PresetDefinition[] = builtInPresets,
): WorkspacePolicy {
  const baselineRaw: unknown = parseYaml(
    source.readPackageText(workspaceRoot.sourceDir, targetPolicyResourcePath),
  );
  if (!isPlainObject(baselineRaw)) {
    throw new Error(
      `Target workspace policy baseline "${workspaceRoot.sourceDir}/${targetPolicyResourcePath}" must parse to a YAML mapping.`,
    );
  }

  const referenced = collectReferencedCatalogDeps(source, presets);
  const hostCatalog = readPnpmWorkspaceCatalog(workspaceYamlPath);
  const filteredCatalogs: Record<string, Record<string, string>> = {};
  for (const [catalogName, entries] of Object.entries(hostCatalog.catalogs)) {
    const allowed = referenced.namedDeps.get(catalogName);
    if (allowed === undefined) {
      continue;
    }
    const cleaned = filterCatalogEntries(entries, allowed);
    if (Object.keys(cleaned).length > 0) {
      filteredCatalogs[catalogName] = cleaned;
    }
  }

  return validateWorkspacePolicy(
    {
      ...baselineRaw,
      catalog: filterCatalogEntries(
        hostCatalog.catalog,
        referenced.defaultDeps,
      ),
      catalogs: filteredCatalogs,
      overrides: filterCatalogEntries(hostCatalog.overrides),
    },
    `${workspaceRoot.sourceDir}/${targetPolicyResourcePath}`,
  );
}

/**
 * Builds a complete `TemplateCatalog` from a workspace or packaged `SourceContext`.
 */
export function createScaffoldCatalog(options: {
  readonly source: SourceContext;
  readonly workspaceYamlPath?: string;
  readonly presets?: readonly PresetDefinition[];
}): TemplateCatalog {
  const presets = options.presets ?? builtInPresets;
  const workspacePolicy = isPackagedSourceContext(options.source)
    ? options.source.readWorkspacePolicy()
    : loadTargetWorkspacePolicy(
        options.source,
        options.workspaceYamlPath ??
          path.join(options.source.rootDir, "pnpm-workspace.yaml"),
        presets,
      );

  const referenceDirs = new Set(
    presets.flatMap(({ nodes }) =>
      nodes.map(({ referencePackage }) => referencePackage.sourceDir),
    ),
  );
  const typescriptReferenceDirs = new Set(
    [...referenceDirs].filter(
      (dir) =>
        options.source.tryReadPackageText(dir, "tsconfig.json") !== undefined,
    ),
  );

  return {
    source: options.source,
    workspaceRoot,
    singletonPackages: singletonPackages.map((singleton) => ({
      ...singleton,
      referencePackage: {
        ...singleton.referencePackage,
        transformFiles: createToolingConfigTransform(typescriptReferenceDirs),
      },
    })),
    presets,
    workspacePolicy,
  };
}
