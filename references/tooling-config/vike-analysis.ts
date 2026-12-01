import type {
  DiagnosticLocation,
  RuleContext,
  SyntaxRef,
  BranchEdgeInfo,
  SyntaxNodeResult,
  ValuePropagationTargetResult,
} from "@boringparts/verule";

export const functionKinds = [
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunction",
  "MethodDeclaration",
] as const;

export function contains(
  outer: DiagnosticLocation,
  inner: DiagnosticLocation,
): boolean {
  return (
    outer.file === inner.file &&
    outer.start <= inner.start &&
    inner.end <= outer.end
  );
}

export function ownerOf(
  scopes: readonly SyntaxNodeResult[],
  at: DiagnosticLocation,
) {
  return scopes.find((scope) => contains(scope.location, at));
}

export function isPackage(
  declaration: {
    packageName: string | null;
    location: DiagnosticLocation | null;
  },
  name: string,
): boolean {
  return (
    declaration.packageName === name ||
    Boolean(declaration.location?.file.includes(`/node_modules/${name}/`))
  );
}

export function gap(
  ctx: RuleContext,
  kind: string,
  message: string,
  at: DiagnosticLocation,
) {
  ctx.recordGaps([{ kind, message, at }], { relatedLocation: at });
}

export async function flows(
  ctx: RuleContext,
  from: SyntaxRef,
  to: readonly SyntaxRef[],
) {
  if (to.length === 0) return [];
  return (await ctx.valuePropagation({ from, to, includeMemberAccess: true }))
    .results;
}

export function proved(result: ValuePropagationTargetResult | undefined) {
  return result?.status === "proved";
}

export async function receiverOf(
  ctx: RuleContext,
  expression: SyntaxRef | null | undefined,
) {
  if (!expression) return undefined;
  const [property] = await ctx.syntaxOf([expression], {
    select: { kind: true, expression: true, name: true },
  });
  if (
    property?.kind !== "PropertyAccessExpression" &&
    property?.kind !== "ElementAccessExpression"
  ) {
    return undefined;
  }
  return property.expression ?? undefined;
}

export async function instanceKeys(
  ctx: RuleContext,
  target: SyntaxRef | undefined,
) {
  if (!target) return [];
  const [result] = await ctx.resolveInstances([target]);
  return result?.status === "proved"
    ? result.instances.map((instance) => instance.instanceKey)
    : [];
}

export type Registration = {
  call: SyntaxNodeResult;
  scope: SyntaxNodeResult | undefined;
  keys: readonly string[];
  original?: DiagnosticLocation;
};

export type CallSite = {
  syntax: SyntaxRef;
  location: DiagnosticLocation;
  expression: SyntaxRef | null;
  arguments: readonly SyntaxRef[];
};

type CallableScope = {
  ref: SyntaxRef;
  location: DiagnosticLocation;
  async?: boolean;
};
export type CallStep = { scope: CallableScope; site: CallSite };

export async function callPaths(
  ctx: RuleContext,
  entry: CallableScope,
  calls: readonly CallSite[],
) {
  const implementations = await ctx.resolveImplementations(
    calls.map(({ syntax }) => syntax),
  );
  const bodies = await ctx.syntaxOf(
    implementations.flatMap((result) =>
      result.status === "resolved" ? [result.implementation.declaration] : [],
    ),
    {
      select: { body: true, location: true, text: true },
    },
  );
  const mapped = new Map<string, CallableScope>();
  for (const [index, call] of calls.entries()) {
    const resolved = implementations[index];
    if (resolved?.status !== "resolved") continue;
    const { implementation } = resolved;
    const declaration = bodies.find(
      ({ target }) => target.handleId === implementation.declaration.handleId,
    );
    if (declaration?.body && declaration.syntax && declaration.location) {
      mapped.set(call.syntax.handleId, {
        ref: declaration.syntax,
        location: declaration.location,
        async: /^\s*(?:export\s+(?:default\s+)?)?async\b/u.test(
          declaration.text ?? "",
        ),
      });
    }
  }

  const paths = new Map<string, CallStep[][]>();
  function visit(scope: CallableScope, prefix: readonly CallStep[]) {
    if (prefix.some((step) => step.scope.ref.handleId === scope.ref.handleId))
      return;
    for (const site of calls) {
      if (!contains(scope.location, site.location)) continue;
      const path = [...prefix, { scope, site }];
      const key = site.syntax.handleId;
      const existing = paths.get(key) ?? [];
      existing.push(path);
      paths.set(key, existing);
      const body = mapped.get(key);
      if (body) visit(body, path);
    }
  }
  visit(entry, []);
  return paths;
}

export async function reachesBefore(
  ctx: RuleContext,
  entry: CallableScope,
  candidate: Pick<CallSite, "syntax" | "location">,
  target: Pick<CallSite, "syntax" | "location">,
  branches: readonly BranchEdgeInfo[],
) {
  if (candidate.location.end >= target.location.start) return false;
  const [withoutBranch] = await ctx.branchCoverage({
    function: entry.ref,
    branches: branches.map((branch) => branch.ref),
    targets: [candidate.syntax],
  });
  if (withoutBranch?.status === "disproved" && withoutBranch.targetReachable)
    return true;
  if (withoutBranch?.status !== "proved" || !withoutBranch.targetReachable)
    return false;
  let matched = false;
  for (const branch of branches) {
    const [candidateCoverage, targetCoverage] = await ctx.branchCoverage({
      function: entry.ref,
      branches: [branch.ref],
      targets: [candidate.syntax, target.syntax],
    });
    if (
      candidateCoverage?.status !== "proved" ||
      !candidateCoverage.targetReachable
    )
      continue;
    if (targetCoverage?.status !== "proved" || !targetCoverage.targetReachable)
      return false;
    matched = true;
  }
  return matched;
}

const routes = new Set([
  "all",
  "delete",
  "get",
  "head",
  "on",
  "options",
  "patch",
  "post",
  "put",
  "route",
  "use",
]);

export async function functionScopes(
  ctx: RuleContext,
  files = ctx.project.sourceFiles,
) {
  return (await ctx.findSyntax({ kinds: functionKinds, files })).toSorted(
    (left, right) =>
      left.location.end -
      left.location.start -
      (right.location.end - right.location.start),
  );
}

/** Returns the same instance evidence for route ordering and for connections held by returned applications. */
export async function applicationCalls(ctx: RuleContext) {
  const scopes = await functionScopes(ctx);
  const files = ctx.project.sourceFiles;
  const calls = await ctx.findSyntax({
    kinds: ["CallExpression"],
    files,
  });
  const declarations = await ctx.resolveDeclarations(
    calls.map((call) => call.ref),
    {
      select: {
        packageName: true,
        location: true,
        name: true,
        exportName: true,
      },
    },
  );

  const registrations: Registration[] = [];
  const localRoutes: Registration[] = [];
  const allocations: SyntaxNodeResult[] = [];
  for (const [index, call] of calls.entries()) {
    const declaration = declarations[index];
    if (!declaration) continue;
    const scope = ownerOf(scopes, call.location);
    if (
      isPackage(declaration, "@vikejs/hono") &&
      (declaration.exportName === "default" || declaration.name === "vike")
    ) {
      registrations.push({
        call,
        scope,
        keys: await instanceKeys(ctx, call.arguments?.[0]),
      });
    } else if (
      declaration.name &&
      routes.has(declaration.name) &&
      isPackage(declaration, "hono")
    ) {
      localRoutes.push({
        call,
        scope,
        keys: await instanceKeys(ctx, await receiverOf(ctx, call.expression)),
      });
    } else if (
      declaration.exportName === "createDatabase" ||
      declaration.name === "createDatabase"
    ) {
      allocations.push(call);
    }
  }

  return { scopes, calls, registrations, localRoutes, allocations };
}
