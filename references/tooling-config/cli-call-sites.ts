import type { RuleContext, SyntaxRef } from "@boringparts/verule";

/** Finds calls reachable from exported runCli entries and, when requested, accesses to named properties. */
export async function reachableCliSites(
  ctx: RuleContext,
  accessedProperties?: ReadonlySet<string>,
) {
  const entries = await ctx.findSyntax({
    kinds: ["FunctionDeclaration", "VariableStatement", "ExportSpecifier"],
    textIncludes: ["runCli"],
  });
  const roots: SyntaxRef[] = [];
  for (const node of entries) {
    if (/^export\s+(?:async\s+)?function\s+runCli\s*[(<]/u.test(node.text)) {
      roots.push(node.ref);
    } else if (/^export\s+const\s+runCli\b/u.test(node.text)) {
      const declarations = await ctx.findSyntax({
        kinds: ["VariableDeclaration"],
        range: {
          file: node.location.file,
          start: node.location.start,
          end: node.location.end,
        },
        textIncludes: ["runCli"],
      });
      const initializer = declarations.find(({ text }) =>
        /^runCli\b/u.test(text),
      )?.initializer;
      if (initializer !== undefined) {
        roots.push(initializer);
      }
    }
  }
  const publicExports = entries.filter(
    ({ kind, text }) =>
      kind === "ExportSpecifier" && /(?:^|\bas\s+)runCli$/u.test(text.trim()),
  );
  for (const binding of await ctx.resolveDeclarations(
    publicExports.map(({ ref }) => ref),
    {
      select: { syntax: true },
    },
  )) {
    if (!binding.syntax) continue;
    const [target] = await ctx.syntaxOf([binding.syntax], {
      select: { kind: true, initializer: true },
    });
    roots.push(target?.initializer ?? binding.syntax);
  }
  if (roots.length === 0) {
    return [];
  }

  const reachable = await ctx.callEffects({
    targets: roots,
    followCallbacks: true,
    includeReads: accessedProperties !== undefined,
    includeWrites: accessedProperties !== undefined,
  });
  const reachableCalls = new Map(
    reachable.flatMap(({ calls }) =>
      calls.map((call) => [call.handleId, call] as const),
    ),
  );
  const callSites = await ctx.projectCalls([...reachableCalls.values()], {
    select: { callee: true, location: true, signature: true },
  });
  const sites = callSites.flatMap(({ callee, location, signature }) =>
    callee === null ? [] : [{ target: callee, location, signature }],
  );
  const declarations = await ctx.resolveDeclarations(
    sites.map(({ target }) => target),
    { select: { name: true, location: true } },
  );

  // The CLI contract executes the factories and handlers passed to its command builder.
  // Its public declarations describe their types but do not expose the factory bodies.
  const callbacks: SyntaxRef[] = [];
  for (const [index, site] of sites.entries()) {
    const declaration = declarations[index];
    if (
      declaration?.name === "command" &&
      declaration.location?.file.includes(
        "/@boringparts/cli-contract/dist/",
      ) === true
    ) {
      const members = await ctx.findSyntax({
        kinds: [
          "ArrowFunction",
          "FunctionExpression",
          "MethodDeclaration",
          "PropertyAssignment",
          "ShorthandPropertyAssignment",
        ],
        range: {
          file: site.location.file,
          start: site.location.start,
          end: site.location.end,
        },
      });
      for (const member of members) {
        if (
          member.kind === "PropertyAssignment" ||
          member.kind === "ShorthandPropertyAssignment"
        ) {
          if (!/^(?:handler|["']handler["'])\s*(?::|$)/u.test(member.text))
            continue;
          const target = member.initializer ?? member.name;
          if (target) callbacks.push(target);
        } else {
          callbacks.push(member.ref);
        }
      }
    }
  }
  const callbackEffects =
    callbacks.length === 0
      ? []
      : await ctx.callEffects({
          targets: callbacks,
          followCallbacks: true,
          includeReads: accessedProperties !== undefined,
          includeWrites: accessedProperties !== undefined,
        });
  const callbackCalls = new Map(
    callbackEffects.flatMap(({ calls }) =>
      calls
        .filter((call) => !reachableCalls.has(call.handleId))
        .map((call) => [call.handleId, call] as const),
    ),
  );
  const callbackSites = await ctx.projectCalls([...callbackCalls.values()], {
    select: { callee: true, location: true, signature: true },
  });
  const accesses = [...reachable, ...callbackEffects].flatMap(({ effects }) =>
    effects
      .filter(({ propertyName }) => accessedProperties?.has(propertyName))
      .map(({ targetSyntax, location }) => ({
        signature: null,
        target: targetSyntax,
        location,
      })),
  );
  const otherSites = [
    ...callbackSites.flatMap(({ callee, location, signature }) =>
      callee === null ? [] : [{ target: callee, location, signature }],
    ),
    ...accesses,
  ];
  const otherDeclarations = await ctx.resolveDeclarations(
    otherSites.map(({ target }) => target),
    { select: { name: true, location: true } },
  );
  const allDeclarations = [...declarations, ...otherDeclarations];
  return [...sites, ...otherSites].map((site, index) => ({
    ...site,
    declaration: allDeclarations[index],
  }));
}
