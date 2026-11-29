import path from "node:path";

import {
  defineRule,
  type DiagnosticLocation,
  type RuleContext,
} from "@boringparts/verule";

const forbiddenPackages = new Set([
  "@boringparts/template",
  "@ykdz/presets",
  "@ykdz/scaffold",
]);
const internalDirectories = /^packages\/(?:presets|scaffold)\//u;
const presetSources = /^packages\/presets\/src\//u;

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

async function checkReferenceImports(ctx: RuleContext): Promise<void> {
  const files = ctx.project.sourceFiles.filter(
    (file) => referenceDirectory(file) !== undefined,
  );
  if (files.length === 0) {
    return;
  }
  const candidates = await referenceImportCandidates(ctx, files);
  if (candidates.length === 0) {
    return;
  }
  const dependencies = await ctx.moduleDependencies({ files: candidates });
  const declared = new Map<string, ReadonlySet<string>>();
  for (const dependency of dependencies) {
    const directory = referenceDirectory(dependency.file);
    if (directory === undefined) {
      continue;
    }
    const name = packageName(dependency.specifier);
    const target =
      dependency.status === "resolved" ? dependency.targetFile : undefined;
    const crossPackagePath =
      target !== undefined &&
      !target.startsWith(`${directory}/`) &&
      (internalDirectories.test(target) ||
        (referenceDirectory(target) !== undefined &&
          name?.startsWith("@ykdz/reference-") !== true));
    let message: string | undefined;
    if (crossPackagePath) {
      message =
        "Reference packages must use declared package dependencies to access other packages.";
    } else if (name !== undefined && forbiddenPackages.has(name)) {
      message = `Reference packages must not depend on ${name}.`;
    } else if (name?.startsWith("@ykdz/reference-") === true) {
      let local = declared.get(directory);
      if (local === undefined) {
        local = declaredDependencies(ctx, directory);
        declared.set(directory, local);
      }
      const ownManifest = `${directory}/package.json`;
      if (!local.has(name)) {
        message = `Declare ${name} in ${ownManifest} before importing it.`;
      }
    }
    if (message !== undefined) {
      ctx.report({
        at: dependency.specifierLocation ?? dependency.location,
        message,
        basis: dependency.evidence,
      });
    }
  }
}

function contains(
  scope: DiagnosticLocation,
  child: DiagnosticLocation,
): boolean {
  return (
    scope.file === child.file &&
    scope.start <= child.start &&
    scope.end >= child.end
  );
}

async function presetRegistrationScopes(
  ctx: RuleContext,
  files: readonly string[],
): Promise<readonly DiagnosticLocation[]> {
  const declarations = await ctx.findSyntax({
    files,
    kinds: ["VariableDeclaration", "PropertyAssignment"],
    textIncludes: ["builtInPresets", "singletonPackages"],
  });
  const catalogs = (
    await ctx.findSyntax({
      files,
      kinds: ["FunctionDeclaration"],
      textIncludes: ["createScaffoldCatalog"],
    })
  ).filter(({ text }) =>
    /^export\s+function\s+createScaffoldCatalog\s*[(<]/u.test(text),
  );
  const scopes = declarations
    .filter(({ kind, text, location }) => {
      if (kind === "VariableDeclaration") {
        return /^(?:builtInPresets|singletonPackages)\s*[:=]/u.test(text);
      }
      return (
        /^singletonPackages\s*:/u.test(text) &&
        catalogs.some((catalog) => contains(catalog.location, location))
      );
    })
    .map(({ location }) => location);
  const seen = new Set(
    scopes.map(({ file, start, end }) => `${file}:${start}:${end}`),
  );
  // A preset can be defined separately and referenced by the registration list.
  for (const scope of scopes) {
    const identifiers = await ctx.findSyntax({
      kinds: ["Identifier"],
      range: { file: scope.file, start: scope.start, end: scope.end },
    });
    const bindings = await ctx.resolveDeclarations(
      identifiers.map(({ ref }) => ref),
      {
        select: { kind: true, location: true },
      },
    );
    for (const { kind, location } of bindings) {
      if (
        (kind !== "VariableDeclaration" && kind !== "FunctionDeclaration") ||
        location === null ||
        !presetSources.test(location.file)
      ) {
        continue;
      }
      const key = `${location.file}:${location.start}:${location.end}`;
      if (
        !seen.has(key) &&
        !scopes.some((already) => contains(already, location))
      ) {
        seen.add(key);
        scopes.push(location);
      }
    }
  }
  return scopes;
}

async function checkPresetHooks(ctx: RuleContext): Promise<void> {
  const files = ctx.project.sourceFiles.filter((file) =>
    presetSources.test(file),
  );
  if (files.length === 0) {
    return;
  }
  const scopes = await presetRegistrationScopes(ctx, files);
  const properties = await ctx.findSyntax({
    files,
    kinds: [
      "PropertyAssignment",
      "MethodDeclaration",
      "ShorthandPropertyAssignment",
    ],
    textIncludes: ["transformFiles", "environment"],
  });
  const hooks = properties.flatMap((property) => {
    const { text } = property;
    if (!scopes.some((scope) => contains(scope, property.location))) {
      return [];
    }
    if (
      !/^(?:["'](?:transformFiles|environment)["']|transformFiles|environment)\s*(?:[:(]|$)/u.test(
        text,
      ) ||
      /^(?:["']environment["']|environment)\s*:\s*\{/u.test(text)
    ) {
      return [];
    }
    if (property.kind === "MethodDeclaration") {
      return [property.ref];
    }
    const target =
      property.kind === "ShorthandPropertyAssignment"
        ? property.name
        : property.initializer;
    return target === undefined ? [] : [target];
  });
  if (hooks.length === 0) {
    return;
  }
  const initializers = await ctx.syntaxOf(hooks, { select: { kind: true } });
  const factoryCalls = await ctx.resolveCalls(
    initializers.flatMap((candidate) =>
      candidate.kind === "CallExpression" && candidate.syntax !== null
        ? [candidate.syntax]
        : [],
    ),
  );
  const factories = await ctx.calleesOf(
    factoryCalls.flatMap(({ call }) => (call === null ? [] : [call])),
  );
  const returnedHooks = factories.flatMap(({ resolvedTargets }) =>
    resolvedTargets.flatMap(({ returnExpressions }) => returnExpressions),
  );
  const effects = await ctx.callEffects({
    targets: [...hooks, ...returnedHooks],
    followCallbacks: true,
  });
  const unique = new Map(
    effects.flatMap((effect) =>
      effect.calls.map((call) => [call.handleId, call] as const),
    ),
  );
  const calls = await ctx.projectCalls([...unique.values()], {
    select: { callee: true, location: true },
  });
  const candidates = calls.flatMap((call) =>
    call.callee === null ? [] : [{ callee: call.callee, at: call.location }],
  );
  const declarations = await ctx.resolveDeclarations(
    candidates.map((call) => call.callee),
    { select: { location: true } },
  );
  for (const [index, call] of candidates.entries()) {
    if (
      /(?:^|\/)@types\/node\/(?:fs(?:\/promises)?|child_process)\.d\.ts$/u.test(
        declarations[index]?.location?.file ?? "",
      )
    ) {
      ctx.report({
        at: call.at,
        message:
          "Preset hooks must not use Node's file system or child processes.",
      });
    }
  }
}

export const referenceIsolationAndPureTransforms = defineRule({
  id: "reference-isolation-and-pure-transforms",
  description:
    "Keep reference dependencies explicit and preset hooks free of filesystem and process effects.",
  async run(ctx) {
    await checkReferenceImports(ctx);
    await checkPresetHooks(ctx);
  },
});
