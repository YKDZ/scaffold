import path from "node:path";

import {
  defineRule,
  type RuleContext,
  type ModuleDependency,
} from "@boringparts/verule";

const forbiddenPackages = new Set([
  "@boringparts/template",
  "@ykdz/presets",
  "@ykdz/scaffold",
]);

function referenceDirectory(file: string): string | undefined {
  return /^references\/[^/]+(?=\/)/u.exec(file)?.[0];
}

function packageName(specifier: string | null): string | undefined {
  return /^(?:@[^/]+\/[^/]+|[^@./][^/]*)(?=\/|$)/u.exec(specifier ?? "")?.[0];
}

function declaredDependencies(
  ctx: RuleContext,
  directory: string,
): ReadonlySet<string> {
  const manifest: unknown = JSON.parse(
    ctx.readAdditionalInput(`${directory}/package.json`),
  );
  if (typeof manifest !== "object" || manifest === null) {
    return new Set();
  }
  const entries = Object.entries(manifest);
  const names = new Set<string>();
  for (const [key, value] of entries) {
    if (key === "name" && typeof value === "string") {
      names.add(value);
    }
    if (
      /^(?:dependencies|devDependencies|optionalDependencies|peerDependencies)$/u.test(
        key,
      ) &&
      typeof value === "object" &&
      value !== null
    ) {
      for (const name of Object.keys(value)) {
        names.add(name);
      }
    }
  }
  return names;
}

function canCrossPackage(
  ctx: RuleContext,
  file: string,
  specifier: string,
): boolean {
  const name = packageName(specifier);
  if (
    name !== undefined &&
    (forbiddenPackages.has(name) || name.startsWith("@ykdz/reference-"))
  ) {
    return true;
  }
  if (specifier.startsWith(".")) {
    const absolute = path.posix.join(path.posix.dirname(file), specifier);
    return !absolute.startsWith(`${referenceDirectory(file)}/`);
  }
  return (
    specifier.startsWith("/") ||
    specifier.startsWith("#") ||
    Object.keys(ctx.project.compilerOptions.paths).some((alias) => {
      const wildcard = alias.indexOf("*");
      return wildcard < 0
        ? alias === specifier
        : specifier.startsWith(alias.slice(0, wildcard));
    })
  );
}

async function referenceImportCandidates(
  ctx: RuleContext,
  files: readonly string[],
): Promise<readonly string[]> {
  // The engine reports Vue ambient declarations as unresolved source mappings.
  // Ask for semantic resolution only where an import can cross the package boundary.
  const references = await ctx.findSyntax({
    files,
    kinds: [
      "ImportDeclaration",
      "ImportEqualsDeclaration",
      "ExportDeclaration",
      "ImportType",
      "ModuleDeclaration",
    ],
  });
  const calls = await ctx.findSyntax({
    files,
    kinds: ["CallExpression"],
    textIncludes: ["import", "require"],
  });
  const imports = calls.filter(({ text }) =>
    /^(?:import(?:\s*\.\s*meta\s*\.\s*resolve)?|require(?:\s*\.\s*resolve)?)\s*\(/u.test(
      text,
    ),
  );
  const candidates = new Set<string>();
  for (const { text, location } of [...references, ...imports]) {
    const literals = [...text.matchAll(/["'`]((?:\\.|[^"'`\\])*)["'`]/gu)];
    if (
      literals.some(
        ([, specifier]) =>
          specifier !== undefined &&
          (specifier.includes("\\") ||
            canCrossPackage(ctx, location.file, specifier)),
      )
    ) {
      candidates.add(location.file);
    }
  }
  const importArguments = imports.flatMap(
    ({ arguments: args }) => args?.slice(0, 1) ?? [],
  );
  const argumentNodes = await ctx.syntaxOf(importArguments, {
    select: { kind: true, text: true },
  });
  const staticImportArgs = new Set(
    argumentNodes
      .filter(
        ({ kind, text }) =>
          kind === "StringLiteral" ||
          (text?.startsWith("`") === true && !text.includes("${")),
      )
      .map(({ target }) => target.handleId),
  );
  for (const node of imports) {
    const ref = node.arguments?.[0];
    if (ref !== undefined && !staticImportArgs.has(ref.handleId)) {
      candidates.add(node.location.file);
    }
  }
  return [...candidates];
}

async function referenceImports(
  ctx: RuleContext,
): Promise<readonly ModuleDependency[]> {
  const files = ctx.project.sourceFiles.filter(
    (file) => referenceDirectory(file) !== undefined,
  );
  if (files.length === 0) {
    return [];
  }
  const candidates = await referenceImportCandidates(ctx, files);
  if (candidates.length === 0) {
    return [];
  }
  return ctx.moduleDependencies({ files: candidates });
}

export const referenceNoGeneratorDependencies = defineRule({
  id: "reference-no-generator-dependencies",
  description: "Keep generator packages out of reference packages.",
  async run(ctx) {
    for (const dependency of await referenceImports(ctx)) {
      const imported = packageName(dependency.specifier);
      const resolved =
        dependency.status === "inconclusive"
          ? undefined
          : dependency.packageName;
      // Relative imports into workspace sources can resolve without a package name.
      const workspaceDirectory =
        dependency.status === "resolved"
          ? /^packages\/([^/]+)\//u.exec(dependency.targetFile)?.[1]
          : undefined;
      const generator = [
        imported,
        resolved,
        workspaceDirectory && `@ykdz/${workspaceDirectory}`,
      ].find((name) => name != null && forbiddenPackages.has(name));
      if (generator !== undefined) {
        ctx.report({
          at: dependency.specifierLocation ?? dependency.location,
          message: `Remove the dependency on ${generator} from this reference package.`,
          basis: dependency.evidence,
        });
      }
    }
  },
});

export const referenceImportSiblingsByPackageName = defineRule({
  id: "reference-import-siblings-by-package-name",
  description: "Import sibling reference packages through their package names.",
  async run(ctx) {
    for (const dependency of await referenceImports(ctx)) {
      if (dependency.status !== "resolved") {
        continue;
      }
      const sibling = referenceDirectory(dependency.targetFile);
      if (
        sibling !== undefined &&
        sibling !== referenceDirectory(dependency.file) &&
        packageName(dependency.specifier)?.startsWith("@ykdz/reference-") !==
          true
      ) {
        ctx.report({
          at: dependency.specifierLocation ?? dependency.location,
          message: `Import ${sibling} through its public package name instead of its physical path.`,
          basis: dependency.evidence,
        });
      }
    }
  },
});

export const referenceDeclareSiblingDependencies = defineRule({
  id: "reference-declare-sibling-dependencies",
  description:
    "Declare sibling reference package imports in the importing package manifest.",
  async run(ctx) {
    const declared = new Map<string, ReadonlySet<string>>();
    for (const dependency of await referenceImports(ctx)) {
      const directory = referenceDirectory(dependency.file);
      const name = packageName(dependency.specifier);
      if (
        directory === undefined ||
        name?.startsWith("@ykdz/reference-") !== true ||
        (dependency.status === "resolved" &&
          referenceDirectory(dependency.targetFile) === undefined)
      ) {
        continue;
      }
      let local = declared.get(directory);
      if (local === undefined) {
        local = declaredDependencies(ctx, directory);
        declared.set(directory, local);
      }
      if (!local.has(name)) {
        ctx.report({
          at: dependency.specifierLocation ?? dependency.location,
          message: `Declare ${name} in ${directory}/package.json before importing it.`,
          basis: dependency.evidence,
        });
      }
    }
  },
});
