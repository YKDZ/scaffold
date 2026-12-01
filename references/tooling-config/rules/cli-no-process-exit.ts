import {
  defineRule,
  type DiagnosticLocation,
  type RuleContext,
} from "@boringparts/verule";

import { reachableCliSites } from "../cli-call-sites.ts";

function isProcessExit(
  declaration:
    | { name: string | null; location: DiagnosticLocation | null }
    | undefined,
) {
  return (
    declaration?.name === "exit" &&
    /(?:^|\/)@types\/node\/process\.d\.ts$/u.test(
      declaration.location?.file ?? "",
    )
  );
}

async function processExitSources(ctx: RuleContext) {
  const nodes = await ctx.findSyntax({
    kinds: ["Identifier", "PropertyAccessExpression"],
    textIncludes: ["exit"],
  });
  const declarations = await ctx.resolveDeclarations(
    nodes.map(({ ref }) => ref),
    { select: { name: true, location: true } },
  );
  return nodes
    .filter((_, index) => isProcessExit(declarations[index]))
    .map(({ ref }) => ref);
}

export const cliNoProcessExit = defineRule({
  id: "cli-no-process-exit",
  description: "Return an exit code from command execution.",
  async run(ctx) {
    const sites = await reachableCliSites(ctx);
    const signatures = await ctx.resolveDeclarations(
      sites.map(({ signature, target }) => signature ?? target),
      { select: { name: true, location: true } },
    );
    let sources;
    for (const [index, { declaration, location, target }] of sites.entries()) {
      if (!isProcessExit(declaration)) {
        if (!isProcessExit(signatures[index])) continue;
        // An injected function can have the same signature as process.exit.
        sources ??= await processExitSources(ctx);
        if (!sources.length) continue;
        const flow = await ctx.valuePropagation({ from: sources, to: target });
        if (!flow.results.some(({ status }) => status === "proved")) continue;
      }
      ctx.report({
        at: location,
        message:
          "Return an exit code from the command and let the CLI entry point set process.exitCode.",
      });
    }
  },
});
