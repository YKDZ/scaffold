import {
  defineRule,
  type RuleContext,
  type DiagnosticLocation,
  type SyntaxRef,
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

async function registeredHooks(
  ctx: RuleContext,
  files: readonly string[],
): Promise<readonly SyntaxRef[]> {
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
  const hooks: SyntaxRef[] = [];
  // Follow separately declared presets and nodes only through the catalog's structural fields.
  for (const scope of scopes) {
    const properties = await ctx.findSyntax({
      kinds: [
        "PropertyAssignment",
        "ShorthandPropertyAssignment",
        "MethodDeclaration",
      ],
      range: scope,
    });
    const fieldNames = await ctx.syntaxOf(
      properties.map((p) => p.name ?? p.ref),
      { select: { text: true } },
    );
    const fields = properties.map((node, index) => ({
      node,
      name: fieldNames[index]?.text?.replace(/^["']|["']$/gu, ""),
    }));
    const unrelated = fields.filter(
      ({ name }) =>
        name !== "nodes" &&
        name !== "singletonPackages" &&
        name !== "referencePackage",
    );
    const inRegistration = (at: DiagnosticLocation) =>
      !unrelated.some(({ node }) => contains(node.location, at));
    for (const { node, name } of fields) {
      if (name !== "referencePackage" || !inRegistration(node.location))
        continue;
      const value = node.initializer ?? node.name;
      if (!value) continue;
      // A ReferencePackage annotation describes the interface, while its allocation carries the hooks.
      const [instance] = await ctx.resolveInstances([value]);
      const origins =
        instance?.status === "proved"
          ? instance.instances.flatMap(({ originSyntax }) =>
              originSyntax ? [originSyntax] : [],
            )
          : [];
      const types = await ctx.typeAt(origins.length ? origins : [value]);
      const shapes = await ctx.projectTypes(
        types.map((type) => type.ref),
        {
          select: { properties: true },
        },
      );
      const members = shapes
        .flatMap((shape) => shape.properties)
        .flatMap((p) =>
          (p.name === "environment" || p.name === "transformFiles") &&
          p.declaration
            ? [p.declaration]
            : [],
        );
      for (const member of await ctx.syntaxOf(members, {
        select: { kind: true, name: true, initializer: true },
      })) {
        const hook =
          member.kind === "MethodDeclaration"
            ? member.syntax
            : (member.initializer ??
              (member.kind === "ShorthandPropertyAssignment"
                ? member.name
                : null));
        if (hook) hooks.push(hook);
      }
    }
    const ids = await ctx.findSyntax({ kinds: ["Identifier"], range: scope });
    const bindings = await ctx.resolveDeclarations(
      ids.filter((n) => inRegistration(n.location)).map((n) => n.ref),
      { select: { kind: true, location: true } },
    );
    for (const { kind, location } of bindings) {
      if (
        (kind !== "VariableDeclaration" && kind !== "FunctionDeclaration") ||
        !location ||
        !presetSources.test(location.file)
      )
        continue;
      const key = `${location.file}:${location.start}:${location.end}`;
      if (
        !seen.has(key) &&
        !scopes.some((current) => contains(current, location))
      ) {
        seen.add(key);
        scopes.push(location);
      }
    }
  }
  return hooks;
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
    const hooks = await registeredHooks(ctx, files);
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
