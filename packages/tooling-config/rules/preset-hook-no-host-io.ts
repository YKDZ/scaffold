import {
  defineRule,
  type RuleContext,
  type DiagnosticLocation,
} from "@boringparts/verule";

const presetSources = /^packages\/presets\/src\//u;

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

export const presetHookNoHostIo = defineRule({
  id: "preset-hook-no-host-io",
  description:
    "Keep registered preset hooks free of filesystem and child process calls.",
  async run(ctx) {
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
      { select: { name: true, location: true } },
    );
    for (const [index, call] of candidates.entries()) {
      const declaration = declarations[index];
      const module =
        /(?:^|\/)@types\/node\/(fs(?:\/promises)?|child_process)\.d\.ts$/u.exec(
          declaration?.location?.file ?? "",
        )?.[1];
      if (module !== undefined) {
        const api =
          declaration?.name ??
          (await ctx.syntaxOf([call.callee], { select: { text: true } }))[0]
            ?.text;
        ctx.report({
          at: call.at,
          message: `Call ${api ?? module} outside the preset hook and pass in its result (node:${module}).`,
        });
      }
    }
  },
});
