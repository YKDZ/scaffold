import {
  defineRule,
  type DiagnosticLocation,
  type SyntaxRef,
} from "@boringparts/verule";

const processDeclaration = /(?:^|\/)@types\/node\/process\.d\.ts$/u;
const consoleDeclaration = /(?:^|\/)@types\/node\/console\.d\.ts$/u;
const processOperations = new Set(["stdout", "stderr", "exit"]);
const consoleOperations = new Set([
  "assert",
  "clear",
  "count",
  "countReset",
  "debug",
  "dir",
  "dirxml",
  "error",
  "group",
  "groupCollapsed",
  "groupEnd",
  "info",
  "log",
  "profile",
  "profileEnd",
  "table",
  "time",
  "timeEnd",
  "timeLog",
  "timeStamp",
  "trace",
  "warn",
]);

function isGlobalOutput(
  name: string | null,
  declaration: DiagnosticLocation | null | undefined,
): boolean {
  const file = declaration?.file ?? "";
  return (
    consoleDeclaration.test(file) ||
    (name !== null &&
      processOperations.has(name) &&
      processDeclaration.test(file))
  );
}

export const cliStdioPurity = defineRule({
  id: "cli-stdio-purity",
  description:
    "Keep command execution independent of global standard output and process exit.",
  async run(ctx) {
    const entries = await ctx.findSyntax({
      kinds: ["FunctionDeclaration", "VariableStatement"],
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
    if (roots.length === 0) {
      return;
    }

    const reachable = await ctx.callEffects({
      targets: roots,
      followCallbacks: true,
      includeReads: true,
      includeWrites: true,
    });
    const reachableCalls = new Map(
      reachable.flatMap(({ calls }) =>
        calls.map((call) => [call.handleId, call] as const),
      ),
    );
    const callSites = await ctx.projectCalls([...reachableCalls.values()], {
      select: { callee: true, location: true },
    });
    const sites = callSites.flatMap(({ callee, location }) =>
      callee === null ? [] : [{ target: callee, location }],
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
        callbacks.push(
          ...(
            await ctx.findSyntax({
              kinds: [
                "ArrowFunction",
                "FunctionExpression",
                "MethodDeclaration",
              ],
              range: {
                file: site.location.file,
                start: site.location.start,
                end: site.location.end,
              },
            })
          ).map(({ ref }) => ref),
        );
      }
    }
    const callbackEffects =
      callbacks.length === 0
        ? []
        : await ctx.callEffects({
            targets: callbacks,
            followCallbacks: true,
            includeReads: true,
            includeWrites: true,
          });
    const callbackCalls = new Map(
      callbackEffects.flatMap(({ calls }) =>
        calls
          .filter((call) => !reachableCalls.has(call.handleId))
          .map((call) => [call.handleId, call] as const),
      ),
    );
    const callbackSites = await ctx.projectCalls([...callbackCalls.values()], {
      select: { callee: true, location: true },
    });
    const accesses = [...reachable, ...callbackEffects].flatMap(({ effects }) =>
      effects
        .filter(
          ({ propertyName }) =>
            processOperations.has(propertyName) ||
            consoleOperations.has(propertyName),
        )
        .map(({ targetSyntax, location }) => ({
          target: targetSyntax,
          location,
        })),
    );
    const otherSites = [
      ...callbackSites.flatMap(({ callee, location }) =>
        callee === null ? [] : [{ target: callee, location }],
      ),
      ...accesses,
    ];
    const otherDeclarations = await ctx.resolveDeclarations(
      otherSites.map(({ target }) => target),
      { select: { name: true, location: true } },
    );
    const allDeclarations = [...declarations, ...otherDeclarations];
    const outputSites = [...sites, ...otherSites].filter((_, index) => {
      const declaration = allDeclarations[index];
      return (
        declaration !== undefined &&
        isGlobalOutput(declaration.name, declaration.location)
      );
    });
    const reported = new Set<string>();
    for (const { location } of outputSites) {
      const key = `${location.file}:${location.start}`;
      if (!reported.has(key)) {
        reported.add(key);
        ctx.report({
          at: location,
          message: "Use the injected CLI output and return an exit code.",
        });
      }
    }
  },
});
