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

const targetPolicyResourcePath = "resources/workspace-policy.yaml";

function filterLocalTarballs(
  entries: Readonly<Record<string, string>>,
): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(entries)) {
    // Never propagate host local file: tarball dependencies into generated repos.
    if (!value.startsWith("file:")) {
      filtered[key] = value;
    }
  }
  return filtered;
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
 * and merges filtered dependency catalogs/overrides from `workspaceYamlPath`
 * (stripping any host-local `file:` tarball entries).
 */
export function loadTargetWorkspacePolicy(
  source: SourceContext,
  workspaceYamlPath: string,
): WorkspacePolicy {
  const baselineRaw = parseYaml(
    source.readPackageText(workspaceRoot.sourceDir, targetPolicyResourcePath),
  ) as unknown;
  if (
    typeof baselineRaw !== "object" ||
    baselineRaw === null ||
    Array.isArray(baselineRaw)
  ) {
    throw new Error(
      `Target workspace policy baseline "${workspaceRoot.sourceDir}/${targetPolicyResourcePath}" must parse to a YAML mapping.`,
    );
  }

  const hostCatalog = readPnpmWorkspaceCatalog(workspaceYamlPath);
  const filteredCatalogs: Record<string, Record<string, string>> = {};
  for (const [catalogName, entries] of Object.entries(hostCatalog.catalogs)) {
    const cleaned = filterLocalTarballs(entries);
    if (Object.keys(cleaned).length > 0) {
      filteredCatalogs[catalogName] = cleaned;
    }
  }

  return validateWorkspacePolicy(
    {
      ...baselineRaw,
      catalog: filterLocalTarballs(hostCatalog.catalog),
      catalogs: filteredCatalogs,
      overrides: filterLocalTarballs(hostCatalog.overrides),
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
  const workspacePolicy = isPackagedSourceContext(options.source)
    ? options.source.readWorkspacePolicy()
    : loadTargetWorkspacePolicy(
        options.source,
        options.workspaceYamlPath ??
          path.join(options.source.rootDir, "pnpm-workspace.yaml"),
      );

  return {
    source: options.source,
    workspaceRoot,
    singletonPackages,
    presets: options.presets ?? builtInPresets,
    workspacePolicy,
  };
}
