import {
  defineRule,
  type RuleContext,
  type BranchEdgeInfo,
  type DiagnosticLocation,
  type SyntaxNodeResult,
} from "@boringparts/verule";
import ts from "typescript";

import {
  functionKinds,
  contains,
  ownerOf,
  gap,
  flows,
  instanceKeys,
  type Registration,
  reachesBefore,
  applicationCalls,
} from "../vike-analysis.ts";

async function isUsingInitializer(ctx: RuleContext, call: SyntaxNodeResult) {
  const statements = await ctx.findSyntax({
    files: [call.location.file],
    kinds: ["VariableStatement"],
  });
  const statement = statements.find((node) =>
    contains(node.location, call.location),
  );
  if (!statement || !/^(?:await\s+)?using\s/u.test(statement.text))
    return false;
  const declarations = await ctx.findSyntax({
    range: statement.location,
    kinds: ["VariableDeclaration"],
  });
  return declarations.some(
    (decl) => decl.initializer?.handleId === call.ref.handleId,
  );
}

async function explicitExits(
  ctx: RuleContext,
  scope: SyntaxNodeResult,
  callAt?: DiagnosticLocation,
) {
  const nodes = await ctx.findSyntax({ range: scope.location });
  const nested = nodes.filter(
    (node) =>
      node.ref.handleId !== scope.ref.handleId &&
      functionKinds.some((kind) => kind === node.kind),
  );
  const catches = nodes.filter((node) => node.kind === "CatchClause");
  const tryBlocks = nodes
    .filter(
      (node) =>
        node.kind === "TryStatement" &&
        catches.some((clause) => contains(node.location, clause.location)),
    )
    .flatMap((statement) =>
      nodes
        .filter(
          (node) =>
            node.kind === "Block" &&
            contains(statement.location, node.location),
        )
        .slice(0, 1),
    );
  return nodes.filter(
    (node) =>
      (node.kind === "ReturnStatement" ||
        ((node.kind === "ThrowStatement" ||
          (node.kind === "CallExpression" &&
            node.location.start === callAt?.start &&
            node.location.end === callAt?.end &&
            node.location.file === callAt?.file)) &&
          !tryBlocks.some((block) =>
            contains(block.location, node.location),
          ))) &&
      !nested.some((fn) => contains(fn.location, node.location)),
  );
}

/** A successful handoff cannot cover a preceding call that exits through a first-party throw. */
async function callThrowsBeforeHandoff(
  ctx: RuleContext,
  scope: SyntaxNodeResult,
  at: DiagnosticLocation | undefined,
  mayThrowSites: readonly DiagnosticLocation[],
) {
  if (!at) return false;
  const call = (await explicitExits(ctx, scope, at)).find(
    (node) => node.kind === "CallExpression",
  );
  if (!call) return false;
  const [result] = await ctx.resolveImplementations([call.ref]);
  if (result?.status !== "resolved") return false;
  const { declaration, location } = result.implementation;
  if (!mayThrowSites.some((site) => contains(location, site))) return false;
  const [implementation] = await ctx.syntaxOf([declaration], {
    select: { body: true },
  });
  if (!implementation?.body) return false;
  // A declaration map can resolve a body outside the active project's syntax search.
  const [body] = await ctx.syntaxOf([implementation.body], {
    select: { text: true },
  });
  if (!body?.text) return false;
  const source = ts.createSourceFile(
    location.file,
    body.text,
    ts.ScriptTarget.Latest,
  );
  function canThrow(node: ts.Node): boolean {
    if (ts.isThrowStatement(node)) return true;
    if (ts.isFunctionLike(node)) return false;
    if (ts.isTryStatement(node) && node.catchClause) {
      return (
        canThrow(node.catchClause.block) ||
        Boolean(node.finallyBlock && canThrow(node.finallyBlock))
      );
    }
    return Boolean(
      ts.forEachChild(node, (child) => canThrow(child) || undefined),
    );
  }
  return canThrow(source);
}

async function applicationReturns(
  ctx: RuleContext,
  allocation: SyntaxNodeResult,
  scope: SyntaxNodeResult,
  registrations: readonly Registration[],
  localRoutes: readonly Registration[],
  exits: readonly SyntaxNodeResult[],
  branches: readonly BranchEdgeInfo[],
) {
  const mounted = registrations.filter(
    (registration) =>
      registration.scope === scope && registration.keys.length === 1,
  );
  const held = new Set<string>();
  if (mounted.length === 0) return held;
  const returns = exits.filter((exit) => exit.kind === "ReturnStatement");
  for (const route of localRoutes) {
    if (
      route.scope !== scope ||
      route.keys.length !== 1 ||
      !mounted.some(({ keys }) => keys[0] === route.keys[0])
    )
      continue;
    const callbacks = await ctx.syntaxOf(route.call.arguments?.slice(1) ?? [], {
      select: { kind: true, location: true },
    });
    for (const callback of callbacks) {
      if (
        !callback.location ||
        (callback.kind !== "ArrowFunction" &&
          callback.kind !== "FunctionExpression")
      )
        continue;
      const references = await ctx.findSyntax({
        range: callback.location,
        kinds: ["Identifier"],
      });
      const captured = await flows(
        ctx,
        allocation.ref,
        references.map((reference) => reference.ref),
      );
      if (
        !captured.some(
          (result) =>
            result.status === "proved" &&
            result.paths.some(
              (path) =>
                path.steps.some((step) => step.kind === "closureCapture") ||
                path.steps.length > 0,
            ),
        )
      )
        continue;
      for (const ret of returns) {
        const target = { syntax: ret.ref, location: ret.location };
        const registration = {
          syntax: route.call.ref,
          location: route.call.location,
        };
        if (!(await reachesBefore(ctx, scope, registration, target, branches)))
          continue;
        const [value] = await ctx.syntaxOf([ret.ref], {
          select: { expression: true },
        });
        if (
          (await instanceKeys(ctx, value?.expression ?? undefined)).includes(
            route.keys[0] ?? "",
          )
        )
          held.add(ret.ref.handleId);
      }
    }
  }
  return held;
}

async function checkCleanup(
  ctx: RuleContext,
  call: SyntaxNodeResult,
  scope: SyntaxNodeResult | undefined,
  registrations: readonly Registration[],
  localRoutes: readonly Registration[],
) {
  const [resolution] = await ctx.resolveInstances([call.ref]);
  if (resolution?.status !== "proved") return;
  const instance = resolution.instances.find(
    (candidate) =>
      candidate.originKind === "summary-allocation" &&
      candidate.summaryId === "vike-db" &&
      candidate.allocationLocation?.start === call.location.start &&
      candidate.allocationLocation.file === call.location.file,
  );
  if (!instance || (await isUsingInitializer(ctx, call))) return;
  if (!scope) {
    gap(
      ctx,
      "unknown-database-lifecycle",
      "Cannot establish the lifetime of the module-level database connection.",
      call.location,
    );
    return;
  }
  const [analysis] = await ctx.instanceCleanup({
    scopes: [scope.ref],
    targets: [instance.ref],
  });
  const cleanup = analysis?.targetResults[0];
  if (
    cleanup?.status !== "disproved" &&
    cleanup?.implicitExceptions.status !== "disproved"
  )
    return;
  const [control] = await ctx.listBranches([scope.ref]);
  const branches = control?.branches ?? [];
  const exits = await explicitExits(ctx, scope);
  const held = await applicationReturns(
    ctx,
    call,
    scope,
    registrations,
    localRoutes,
    exits,
    branches,
  );
  if (held.size > 0) {
    const untransferred = exits.filter((exit) => !held.has(exit.ref.handleId));
    const allocation = { syntax: call.ref, location: call.location };
    const unclosed = [];
    for (const exit of untransferred) {
      const target = { syntax: exit.ref, location: exit.location };
      if (!(await reachesBefore(ctx, scope, allocation, target, branches)))
        continue;
      const closed = await Promise.all(
        cleanup.cleanupSites.map((site) =>
          reachesBefore(
            ctx,
            scope,
            { syntax: site.syntax, location: site.location },
            target,
            branches,
          ),
        ),
      );
      if (!closed.some(Boolean)) unclosed.push(exit);
    }
    if (unclosed.length === 0) {
      const implicit = cleanup.implicitExceptions;
      if (
        implicit.status !== "disproved" ||
        !(await callThrowsBeforeHandoff(
          ctx,
          scope,
          implicit.counterexamplePath.at(-2)?.location,
          implicit.mayThrowSites,
        ))
      )
        return;
    }
  }
  ctx.report({
    at: call.location,
    message:
      "Close this database connection on every exit path from its scope.",
    basis: [instance, cleanup, cleanup.implicitExceptions],
  });
}

export const vikeDbConnectionCleanup = defineRule({
  id: "vike-db-connection-cleanup",
  description:
    "Close local database connections or transfer them to the returned application.",
  async run(ctx) {
    const { scopes, allocations, registrations, localRoutes } =
      await applicationCalls(ctx);
    for (const allocation of allocations) {
      await checkCleanup(
        ctx,
        allocation,
        ownerOf(scopes, allocation.location),
        registrations,
        localRoutes,
      );
    }
  },
});
