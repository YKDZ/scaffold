import { defineRule, type RuleContext } from "@boringparts/verule";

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

async function checkReferenceImports(ctx: RuleContext): Promise<void> {
  const files = ctx.project.sourceFiles.filter(
    (file) => referenceDirectory(file) !== undefined,
  );
  if (files.length === 0) {
    return;
  }
  const dependencies = await ctx.moduleDependencies({ files });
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

async function checkPresetHooks(ctx: RuleContext): Promise<void> {
  const files = ctx.project.sourceFiles.filter((file) =>
    presetSources.test(file),
  );
  if (files.length === 0) {
    return;
  }
  // Registrations may refer to preset objects declared separately from the exported catalog.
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
