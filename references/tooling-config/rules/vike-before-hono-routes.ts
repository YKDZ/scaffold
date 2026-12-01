import {
  defineRule,
  type DiagnosticBasis,
  type BranchRef,
  type RuleContext,
  type SyntaxNodeResult,
} from "@boringparts/verule";

import {
  contains,
  gap,
  flows,
  proved,
  receiverOf,
  instanceKeys,
  type Registration,
  type CallStep,
  callPaths,
  applicationCalls,
} from "../vike-analysis.ts";

async function checkRegistrationOrder(
  ctx: RuleContext,
  registrations: readonly Registration[],
  route: Registration,
  at = route.call.location,
) {
  const matching = registrations.filter(
    (registration) =>
      registration.keys.length === 1 &&
      route.keys.length === 1 &&
      route.keys[0] === registration.keys[0],
  );
  if (matching.length === 0) return;
  const sameScope = matching.filter(
    ({ scope, call }) =>
      scope === route.scope && call.location.file === route.call.location.file,
  );
  if (sameScope.length === 0) {
    gap(
      ctx,
      "unknown-vike-route-order",
      "Cannot order Vike and Hono calls from different scopes.",
      route.call.location,
    );
    return;
  }

  const earlier = sameScope.filter(
    ({ call }) => call.location.end <= route.call.location.start,
  );
  const scope = route.scope;
  let counterexample: DiagnosticBasis | undefined;
  if (scope) {
    const [branches] = await ctx.listBranches([scope.ref]);
    if (!branches || branches.gaps.length > 0) return;
    const [reachable] = await ctx.branchCoverage({
      function: scope.ref,
      branches: [],
      targets: [route.call.ref],
    });
    if (reachable?.status !== "disproved" || !reachable.targetReachable) return;
    const guards: BranchRef[][] = [];
    for (const registration of earlier) {
      const [unconditional] = await ctx.branchCoverage({
        function: scope.ref,
        branches: branches.branches.map((branch) => branch.ref),
        targets: [registration.call.ref],
      });
      if (
        unconditional?.status === "disproved" &&
        unconditional.targetReachable
      )
        return;
      if (unconditional?.status !== "proved" || !unconditional.targetReachable)
        continue;

      const required: BranchRef[] = [];
      let bypass: DiagnosticBasis | undefined;
      for (const branch of branches.branches) {
        const [registered, routed] = await ctx.branchCoverage({
          function: scope.ref,
          branches: [branch.ref],
          targets: [registration.call.ref, route.call.ref],
        });
        if (registered?.status !== "proved" || !registered.targetReachable)
          continue;
        required.push(branch.ref);
        if (routed?.status === "disproved" && routed.targetReachable)
          bypass = routed;
      }
      if (required.length === 0 || !bypass) return;
      guards.push(required);
      counterexample = bypass;
    }
    if (guards.length > 1) {
      if (guards.some((required) => required.length > 1)) {
        gap(
          ctx,
          "unknown-vike-route-order",
          "Cannot establish whether alternative registrations cover this route.",
          route.call.location,
        );
        return;
      }
      const [coverage] = await ctx.branchCoverage({
        function: scope.ref,
        branches: guards.flat(),
        targets: [route.call.ref],
      });
      if (coverage?.status !== "disproved" || !coverage.targetReachable) return;
      counterexample = coverage;
    }
  } else if (earlier.length > 0) {
    const controlFlow = await ctx.findSyntax({
      files: [route.call.location.file],
      kinds: [
        "IfStatement",
        "TryStatement",
        "SwitchStatement",
        "ConditionalExpression",
      ],
    });
    if (
      earlier.some(
        ({ call }) =>
          !controlFlow.some((node) => contains(node.location, call.location)),
      )
    )
      return;
    gap(
      ctx,
      "unknown-vike-route-order",
      "Cannot prove that a conditional top-level registration precedes this route.",
      route.call.location,
    );
    return;
  }

  const registration = sameScope[0];
  if (!registration) return;
  const basis: DiagnosticBasis[] = [
    {
      kind: "source",
      message: "Vike registration on this instance.",
      at: registration.call.location,
    },
  ];
  if (counterexample) basis.unshift(counterexample);
  ctx.report({
    at,
    message:
      "Register Vike before registering business routes on this Hono instance.",
    basis,
  });
}

async function scopedRegistrationEvents(
  ctx: RuleContext,
  scope: SyntaxNodeResult,
  registrations: readonly Registration[],
  routes: readonly Registration[],
  calls: readonly SyntaxNodeResult[],
) {
  const scoped = [
    registrations.filter((event) => event.scope === scope),
    routes.filter((event) => event.scope === scope),
  ];
  if (scoped.every((events) => events.length === 0)) return scoped;
  const paths = await callPaths(
    ctx,
    scope,
    calls.map((call) => ({
      syntax: call.ref,
      location: call.location,
      expression: call.expression ?? null,
      arguments: call.arguments ?? [],
    })),
  );
  const callsByHandle = new Map(calls.map((call) => [call.ref.handleId, call]));
  for (const [kind, events] of [registrations, routes].entries()) {
    const destination = scoped[kind];
    if (!destination) continue;
    for (const event of events) {
      if (!event.scope || event.scope === scope) continue;
      const receiver =
        kind === 0
          ? event.call.arguments?.[0]
          : await receiverOf(ctx, event.call.expression);
      if (!receiver) continue;
      for (const path of paths.get(event.call.ref.handleId) ?? []) {
        const anchor = path[0]?.site;
        if (
          !anchor ||
          path.length < 2 ||
          !(await runsSynchronously(ctx, path.slice(1)))
        )
          continue;
        const call = callsByHandle.get(anchor.syntax.handleId);
        if (!call) continue;
        for (const argument of anchor.arguments) {
          const keys = await instanceKeys(ctx, argument);
          if (
            keys.length !== 1 ||
            !proved((await flows(ctx, argument, [receiver]))[0])
          )
            continue;
          destination.push({
            call,
            scope,
            keys,
            original: event.call.location,
          });
          break;
        }
      }
    }
  }
  return scoped;
}

async function runsSynchronously(ctx: RuleContext, path: readonly CallStep[]) {
  for (const step of path) {
    if (step.scope.async) return false;
    const [analysis] = await ctx.listBranches([step.scope.ref]);
    if (!analysis || analysis.gaps.length > 0) return false;
    const [coverage] = await ctx.branchCoverage({
      function: step.scope.ref,
      branches: analysis.branches.map(({ ref }) => ref),
      targets: [step.site.syntax],
    });
    if (coverage?.status !== "disproved" || !coverage.targetReachable)
      return false;
  }
  return true;
}

export const vikeBeforeHonoRoutes = defineRule({
  id: "vike-before-hono-routes",
  description:
    "Register Vike before business routes on the same Hono instance.",
  async run(ctx) {
    const { calls, registrations, localRoutes } = await applicationCalls(ctx);
    for (const route of localRoutes)
      await checkRegistrationOrder(ctx, registrations, route);
    const relevantScopes = new Set(
      [...registrations, ...localRoutes].flatMap(({ scope }) =>
        scope ? [scope] : [],
      ),
    );
    if (registrations.length > 0) {
      for (const scope of relevantScopes) {
        const [mounts, routed] = await scopedRegistrationEvents(
          ctx,
          scope,
          registrations,
          localRoutes,
          calls,
        );
        for (const route of routed ?? []) {
          if (
            (!route.original && !mounts?.some((mount) => mount.original)) ||
            !mounts
          )
            continue;
          await checkRegistrationOrder(ctx, mounts, route, route.original);
        }
      }
    }
  },
});
