import {
  defineRule,
  type DiagnosticLocation,
  type DiagnosticBasis,
  type BranchRef,
  type RuleContext,
  type SyntaxRef,
  type BranchEdgeInfo,
  type SyntaxNodeResult,
  type ValuePropagationTargetResult,
} from "@boringparts/verule";
import {
  extractZodInputFields,
  type ValidatorInputFieldsResult,
} from "@tssae/zod";

const functions = [
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunction",
  "MethodDeclaration",
] as const;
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
const writeInputs = new Map([
  ["values", "insert"],
  ["set", "update"],
  ["where", "delete"],
]);

function contains(
  outer: DiagnosticLocation,
  inner: DiagnosticLocation,
): boolean {
  return (
    outer.file === inner.file &&
    outer.start <= inner.start &&
    inner.end <= outer.end
  );
}

function ownerOf(scopes: readonly SyntaxNodeResult[], at: DiagnosticLocation) {
  return scopes.find((scope) => contains(scope.location, at));
}

function isPackage(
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

function gap(
  ctx: RuleContext,
  kind: string,
  message: string,
  at: DiagnosticLocation,
) {
  ctx.recordGaps([{ kind, message, at }], { relatedLocation: at });
}

async function flows(
  ctx: RuleContext,
  from: SyntaxRef,
  to: readonly SyntaxRef[],
) {
  if (to.length === 0) return [];
  return (await ctx.valuePropagation({ from, to, includeMemberAccess: true }))
    .results;
}

function proved(result: ValuePropagationTargetResult | undefined) {
  return result?.status === "proved";
}

async function receiverOf(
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

async function instanceKeys(ctx: RuleContext, target: SyntaxRef | undefined) {
  if (!target) return [];
  const [result] = await ctx.resolveInstances([target]);
  return result?.status === "proved"
    ? result.instances.map((instance) => instance.instanceKey)
    : [];
}

type Registration = {
  call: SyntaxNodeResult;
  scope: SyntaxNodeResult | undefined;
  keys: readonly string[];
  original?: DiagnosticLocation;
};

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

async function explicitExits(ctx: RuleContext, scope: SyntaxNodeResult) {
  const nodes = await ctx.findSyntax({ range: scope.location });
  const nested = nodes.filter(
    (node) =>
      node.ref.handleId !== scope.ref.handleId &&
      functions.some((kind) => kind === node.kind),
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
        (node.kind === "ThrowStatement" &&
          !tryBlocks.some((block) =>
            contains(block.location, node.location),
          ))) &&
      !nested.some((fn) => contains(fn.location, node.location)),
  );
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
    if (unclosed.length === 0) return;
  }
  ctx.report({
    at: call.location,
    message:
      "Close this database connection on every exit path from its scope.",
    basis: [instance, cleanup, cleanup.implicitExceptions],
  });
}

async function hasLibraryMethod(
  ctx: RuleContext,
  receiver: SyntaxRef,
  method: string,
  library: string,
) {
  const [type] = await ctx.typeAt([receiver]);
  if (!type) return false;
  const [projected] = await ctx.projectTypes([type.ref], {
    select: { properties: true },
  });
  const declaration = projected?.properties.find(
    (property) => property.name === method,
  )?.declaration;
  if (!declaration) return false;
  const [syntax] = await ctx.syntaxOf([declaration], {
    select: { location: true },
  });
  return isPackage(
    { packageName: null, location: syntax?.location ?? null },
    library,
  );
}

type CallSite = {
  syntax: SyntaxRef;
  location: DiagnosticLocation;
  expression: SyntaxRef | null;
  arguments: readonly SyntaxRef[];
};

async function isMappedDrizzleWrite(
  ctx: RuleContext,
  sink: CallSite,
  method: string,
  local: readonly CallSite[],
) {
  const builder = await receiverOf(ctx, sink.expression);
  if (!builder) return false;
  const [call] = await ctx.syntaxOf([builder], {
    select: { kind: true, expression: true, text: true },
  });
  if (call?.kind !== "CallExpression" || !call.expression) return false;
  const [member] = await ctx.syntaxOf([call.expression], {
    select: { name: true },
  });
  if (!member?.name) return false;
  const [name] = await ctx.syntaxOf([member.name], { select: { text: true } });
  if (name?.text !== method) return false;
  const receiver = await receiverOf(ctx, call.expression);
  if (!receiver) return false;

  // A declaration-mapped body can have unresolved local types in the caller's TS project.
  // Anchor the receiver in the caller before treating the mapped builder call as a Drizzle write.
  for (const site of local) {
    for (const arg of site.arguments) {
      const [flow] = await flows(ctx, arg, [receiver]);
      if (
        proved(flow) &&
        (await hasLibraryMethod(ctx, arg, method, "drizzle-orm"))
      )
        return true;
    }
  }
  return false;
}

function valueChildren(
  container: SyntaxNodeResult,
  syntax: readonly SyntaxNodeResult[],
) {
  const children = syntax.filter(
    (node) =>
      contains(container.location, node.location) &&
      (node.location.start !== container.location.start ||
        node.location.end !== container.location.end),
  );
  return children.filter(
    (child) =>
      !children.some(
        (other) =>
          contains(other.location, child.location) &&
          (other.location.start !== child.location.start ||
            other.location.end !== child.location.end),
      ),
  );
}

function objectValues(
  argument: SyntaxRef,
  syntax: readonly SyntaxNodeResult[],
): readonly SyntaxRef[] {
  const node = syntax.find((item) => item.ref.handleId === argument.handleId);
  if (
    !node ||
    (node.kind !== "ObjectLiteralExpression" &&
      node.kind !== "ArrayLiteralExpression")
  )
    return [argument];
  return valueChildren(node, syntax).flatMap((child) => {
    if (node.kind === "ArrayLiteralExpression") {
      return objectValues(child.expression ?? child.ref, syntax);
    }
    const value =
      child.initializer ??
      (child.kind === "ShorthandPropertyAssignment" ? child.name : undefined) ??
      (child.kind === "SpreadAssignment" ? child.expression : undefined);
    return value ? objectValues(value, syntax) : [];
  });
}

async function argumentValues(
  ctx: RuleContext,
  argument: SyntaxRef,
  syntax: readonly SyntaxNodeResult[],
) {
  const containers = syntax.filter(
    (item) =>
      item.kind === "ObjectLiteralExpression" ||
      item.kind === "ArrayLiteralExpression",
  );
  const aliases =
    containers.length === 0
      ? []
      : await ctx
          .valuePropagation({
            from: containers.map((node) => node.ref),
            to: argument,
            includeMemberAccess: true,
          })
          .then((flow) =>
            flow.results.filter((result) => result.status === "proved"),
          );
  return [
    ...new Set([
      ...objectValues(argument, syntax),
      ...aliases
        .flatMap(
          ({ from }) =>
            containers.find((node) => node.ref.handleId === from.handleId)
              ?.ref ?? [],
        )
        .flatMap((ref) => objectValues(ref, syntax)),
    ]),
  ];
}

type Validation = {
  site: CallSite;
  input: SyntaxRef;
  method: string;
};

async function zodValidations(ctx: RuleContext, calls: readonly CallSite[]) {
  const result: Validation[] = [];
  for (const site of calls) {
    const input = site.arguments[0];
    if (!site.expression || !input) continue;
    const [callee] = await ctx.syntaxOf([site.expression], {
      select: { name: true, expression: true },
    });
    if (!callee?.name || !callee.expression) continue;
    const [member] = await ctx.syntaxOf([callee.name], {
      select: { text: true },
    });
    const method = member?.text;
    if (method !== "parse" && method !== "parseAsync" && method !== "safeParse")
      continue;
    if (await hasLibraryMethod(ctx, callee.expression, method, "zod"))
      result.push({ site, input, method });
  }
  return result;
}

async function successfulZodGuard(
  ctx: RuleContext,
  branch: BranchEdgeInfo,
  validation: Validation,
) {
  const success = /^(!)?\s*[$\w]+\.success$/u.exec(branch.conditionText.trim());
  if (!success || (branch.direction === "true") === Boolean(success[1]))
    return false;
  const [result] = await flows(ctx, validation.site.syntax, [branch.condition]);
  if (
    result?.status === "proved" &&
    result.paths.some((path) => path.sourcePath.at(-1) === "success")
  )
    return true;
  const [condition] = await ctx.syntaxOf([branch.condition], {
    select: { location: true },
  });
  if (!condition?.location) return false;
  const parts = await ctx.findSyntax({ range: condition.location });
  const member = parts.find((part) => part.kind === "PropertyAccessExpression");
  if (!member?.expression) return false;
  return proved(
    (await flows(ctx, validation.site.syntax, [member.expression]))[0],
  );
}

type CallableScope = {
  ref: SyntaxRef;
  location: DiagnosticLocation;
  async?: boolean;
};
type CallStep = { scope: CallableScope; site: CallSite };

async function callPaths(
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

function awaitedByCaller(site: CallSite, syntax: readonly SyntaxNodeResult[]) {
  return syntax.some(
    (node) =>
      node.kind === "AwaitExpression" &&
      node.expression?.handleId === site.syntax.handleId,
  );
}

async function objectValidatorFields(
  ctx: RuleContext,
  validation: Validation,
  extracted: ValidatorInputFieldsResult | undefined,
) {
  if (extracted && !extracted.hasDynamicFields)
    return new Set(Object.keys(extracted.fields));
  const receiver = await receiverOf(ctx, validation.site.expression);
  if (!receiver) return undefined;
  const [type] = await ctx.typeAt([receiver]);
  if (!type || !/\bZodObject</u.test(type.typeText)) return undefined;
  const [object] = await ctx.projectTypes([type.ref], {
    select: { typeArguments: true },
  });
  const shape = object?.typeArguments[0];
  if (!shape) return undefined;
  const [details] = await ctx.projectTypes([shape], {
    select: { properties: true, typeText: true },
  });
  // A schema can have a statically known object shape even when a field's imported
  // validator cannot be resolved by the extractor in this compiler project.
  if (
    !details ||
    details.gaps.length > 0 ||
    !details.typeText.startsWith("{") ||
    details.typeText.includes("[")
  )
    return undefined;
  return new Set(details.properties.map(({ name }) => name));
}

async function validationCoversFields(
  ctx: RuleContext,
  written: readonly string[],
  parsed: readonly string[],
  fields: ReadonlySet<string> | undefined,
  value: SyntaxRef,
): Promise<boolean | undefined> {
  if (!parsed.every((field, index) => written[index] === field)) return false;
  const relative = written.slice(parsed.length);
  if (relative.length > 0) {
    const [field] = relative;
    if (!field || !fields) return undefined;
    if (!fields.has(field)) return false;
    return relative.length === 1 ? true : undefined;
  }

  const [type] = await ctx.typeAt([value]);
  if (!type) return undefined;
  if (
    /^(?:string|number|boolean|bigint|symbol|null|undefined)$/u.test(
      type.typeText,
    ) ||
    type.isLiteral
  )
    return true;
  if (!fields || type.typeText === "unknown" || type.typeText === "any")
    return undefined;
  const [object] = await ctx.projectTypes([type.ref], {
    select: { properties: true },
  });
  if (!object || object.gaps.length > 0 || object.properties.length === 0)
    return undefined;
  return object.properties.every(({ name }) => fields.has(name));
}

async function validationBeforeWrite(
  ctx: RuleContext,
  validation: readonly CallStep[],
  write: readonly CallStep[],
  syntax: readonly SyntaxNodeResult[],
) {
  const divergence = validation.findIndex(
    ({ site }, index) =>
      site.syntax.handleId !== write[index]?.site.syntax.handleId,
  );
  if (divergence < 0) return false;
  const first = validation[divergence];
  const second = write[divergence];
  if (
    !first ||
    !second ||
    first.scope.ref.handleId !== second.scope.ref.handleId
  )
    return false;

  // A validator reached through a helper is guaranteed only if the helper always invokes it.
  for (let index = divergence + 1; index < validation.length; index += 1) {
    const step = validation[index];
    const caller = validation[index - 1];
    if (
      !step ||
      !caller ||
      (step.scope.async && !awaitedByCaller(caller.site, syntax))
    )
      return false;
    const { scope, site } = step;
    const [branches] = await ctx.listBranches([scope.ref]);
    if (!branches || branches.gaps.length > 0) return false;
    const [coverage] = await ctx.branchCoverage({
      function: scope.ref,
      branches: branches.branches.map(({ ref }) => ref),
      targets: [site.syntax],
    });
    if (coverage?.status !== "disproved" || !coverage.targetReachable)
      return false;
  }
  const [analysis] = await ctx.listBranches([first.scope.ref]);
  return (
    analysis !== undefined &&
    analysis.gaps.length === 0 &&
    (await reachesBefore(
      ctx,
      first.scope,
      first.site,
      second.site,
      analysis.branches,
    ))
  );
}

async function reachesBefore(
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

async function successfulTypeGuard(
  ctx: RuleContext,
  branch: BranchEdgeInfo,
  parameter: SyntaxRef,
) {
  // Recognize only a positive type check (including the fall-through of a rejecting check).
  const typeCheck =
    /^typeof\s+([\w$]+)\s*(===?|!==?)\s*["'](string|number|boolean|bigint|symbol|object|function)["']$/u.exec(
      branch.conditionText.trim(),
    );
  if (!typeCheck || !["true", "false"].includes(branch.direction)) return false;
  const [, name, operator, type] = typeCheck;
  if (!name || !operator || type === "object") return false;
  if ((branch.direction === "true") !== operator.startsWith("=")) return false;
  const identifiers = await ctx.findSyntax({
    range: branch.location,
    kinds: ["Identifier"],
  });
  const operand = identifiers.find((identifier) => identifier.text === name);
  return (
    operand !== undefined &&
    proved((await flows(ctx, parameter, [operand.ref]))[0])
  );
}

async function checkTelefunc(ctx: RuleContext, entry: SyntaxNodeResult) {
  const parameters = await ctx.syntaxOf(entry.parameters ?? [], {
    select: { name: true },
  });
  if (parameters.length === 0) return;
  const syntaxNodes = await ctx.findSyntax({ range: entry.location });
  const [effects] = await ctx.callEffects({
    targets: [entry.ref],
    includeReads: false,
    includeWrites: false,
    followCallbacks: true,
  });
  if (!effects) return;
  const sites = await ctx.syntaxOf(effects.calls, {
    select: { location: true, expression: true, arguments: true },
  });
  const declarations = await ctx.resolveDeclarations(effects.calls, {
    select: { packageName: true, location: true, name: true },
  });
  const calls = sites.flatMap((site) =>
    site.syntax && site.location
      ? [
          {
            syntax: site.syntax,
            location: site.location,
            expression: site.expression,
            arguments: site.arguments,
          },
        ]
      : [],
  );
  const local = calls.filter((site) => contains(entry.location, site.location));
  const [analysis] = await ctx.listBranches([entry.ref]);
  const branches = analysis?.branches ?? [];
  const validators = await zodValidations(ctx, calls);
  const parses = validators.filter(
    ({ method }) => method === "parse" || method === "parseAsync",
  );
  const parseShapes =
    parses.length === 0
      ? []
      : await extractZodInputFields(ctx, {
          scope: "calls",
          targets: parses.map(({ site }) => site.syntax),
        });
  const paths =
    parses.length > 0
      ? await callPaths(ctx, entry, calls)
      : new Map<string, CallStep[][]>();
  const awaitSites = new Map<string, CallSite>();
  for (const parse of parses) {
    if (parse.method === "parseAsync")
      awaitSites.set(parse.site.syntax.handleId, parse.site);
    for (const path of paths.get(parse.site.syntax.handleId) ?? []) {
      for (const [index, step] of path.entries()) {
        if (path[index + 1]?.scope.async)
          awaitSites.set(step.site.syntax.handleId, step.site);
      }
    }
  }
  const validationSyntax = (
    await Promise.all(
      [...awaitSites.values()].map(({ location }) =>
        ctx.findSyntax({ range: { ...location, match: "intersects" } }),
      ),
    )
  ).flat();
  const shapesByCall = new Map(
    await Promise.all(
      parses.map(async (parse) => {
        const key = parse.site.syntax.handleId;
        const extracted = parseShapes.find(
          ({ target }) => target.handleId === key,
        );
        return [
          key,
          await objectValidatorFields(ctx, parse, extracted),
        ] as const;
      }),
    ),
  );
  const reported = new Set<string>();
  for (const [index, site] of sites.entries()) {
    const { syntax, location, expression } = site;
    const input = site.arguments[0];
    if (!syntax || !location || !expression || !input) continue;
    const declaration = declarations[index];
    const [property] = await ctx.syntaxOf([expression], {
      select: { name: true },
    });
    if (!property?.name) continue;
    const [callee] = await ctx.syntaxOf([property.name], {
      select: { text: true },
    });
    const rootMethod = writeInputs.get(callee?.text ?? "");
    if (!rootMethod) continue;
    const sink: CallSite = {
      syntax,
      location,
      expression,
      arguments: site.arguments,
    };
    const direct = declaration && isPackage(declaration, "drizzle-orm");
    if (
      !direct &&
      !(await isMappedDrizzleWrite(ctx, sink, rootMethod, local))
    ) {
      if (!declaration?.location) {
        gap(
          ctx,
          "unresolved-drizzle-write",
          "Cannot verify the database write declaration.",
          location,
        );
      }
      continue;
    }

    for (const localSite of local) {
      for (const argument of localSite.arguments) {
        const [flow] = await flows(ctx, argument, [input]);
        if (argument.handleId !== input.handleId && flow?.status !== "proved")
          continue;
        const values = await argumentValues(ctx, argument, syntaxNodes);
        for (const parameter of parameters) {
          if (!parameter.name) continue;
          const roots = await flows(ctx, parameter.name, values);
          let unchecked: ValuePropagationTargetResult | undefined;
          const guards: BranchRef[] = [];
          for (const branch of branches) {
            if (await successfulTypeGuard(ctx, branch, parameter.name))
              guards.push(branch.ref);
          }
          if (guards.length > 0) {
            const [coverage] = await ctx.branchCoverage({
              function: entry.ref,
              branches: guards,
              targets: [localSite.syntax],
            });
            if (coverage?.status !== "disproved" || !coverage.targetReachable)
              continue;
          }

          for (const raw of roots) {
            if (raw.status !== "proved") continue;
            let checked = false;
            let uncertain = false;
            const value = values.find(
              (candidate) => candidate.handleId === raw.to.handleId,
            );
            if (!value) continue;
            for (const validation of parses) {
              if (
                validation.method === "parseAsync" &&
                !awaitedByCaller(validation.site, validationSyntax)
              )
                continue;
              const [validated] = await flows(ctx, parameter.name, [
                validation.input,
              ]);
              if (validated?.status !== "proved") continue;
              const validationPaths =
                paths.get(validation.site.syntax.handleId) ?? [];
              const writePaths = (paths.get(syntax.handleId) ?? []).filter(
                (path) =>
                  path[0]?.site.syntax.handleId === localSite.syntax.handleId,
              );
              if (writePaths.length === 0) continue;
              const covered = await Promise.all(
                writePaths.map(async (write) => {
                  for (const candidate of validationPaths) {
                    if (
                      await validationBeforeWrite(
                        ctx,
                        candidate,
                        write,
                        validationSyntax,
                      )
                    )
                      return true;
                  }
                  return false;
                }),
              );
              if (!covered.every(Boolean)) continue;
              const shape = shapesByCall.get(validation.site.syntax.handleId);
              const allPaths = await Promise.all(
                raw.paths.map(async (path) =>
                  Promise.all(
                    validated.paths.map((check) =>
                      validationCoversFields(
                        ctx,
                        path.sourcePath,
                        check.sourcePath,
                        shape,
                        value,
                      ),
                    ),
                  ),
                ),
              );
              if (allPaths.every((checks) => checks.includes(true))) {
                checked = true;
                break;
              }
              if (
                allPaths.every(
                  (checks) =>
                    checks.includes(true) || checks.includes(undefined),
                )
              )
                uncertain = true;
            }
            if (!checked && uncertain) {
              gap(
                ctx,
                "unresolved-telefunc-validator-shape",
                "Cannot establish whether the validator checks all written fields.",
                localSite.location,
              );
            } else if (!checked) {
              unchecked = raw;
              break;
            }
          }
          for (const validation of validators) {
            if (validation.method !== "safeParse") continue;
            const [validated] = await flows(ctx, parameter.name, [
              validation.input,
            ]);
            if (!proved(validated)) continue;
            const results = await flows(ctx, validation.site.syntax, values);
            const data = results.find(
              (result) =>
                result.status === "proved" &&
                result.paths.some((path) => path.sourcePath.at(-1) === "data"),
            );
            if (!data) continue;
            const successful = [];
            for (const branch of branches) {
              if (await successfulZodGuard(ctx, branch, validation))
                successful.push(branch.ref);
            }
            const [coverage] = await ctx.branchCoverage({
              function: entry.ref,
              branches: successful,
              targets: [localSite.syntax],
            });
            if (coverage?.status === "disproved" && coverage.targetReachable)
              unchecked = data;
          }
          if (!unchecked || reported.has(localSite.syntax.handleId)) continue;
          reported.add(localSite.syntax.handleId);
          ctx.report({
            at: localSite.location,
            message:
              "Validate the Telefunc input before passing it to a database write.",
            basis: [
              unchecked,
              {
                kind: "source",
                message: "Drizzle write reached from this Telefunc.",
                at: location,
              },
            ],
          });
        }
      }
    }
  }
}

async function exportedFunctions(
  ctx: RuleContext,
  files: readonly string[],
  scopes: readonly SyntaxNodeResult[],
) {
  const telefuncs = files.filter((file) => file.endsWith(".telefunc.ts"));
  if (telefuncs.length === 0) return [];
  const entries = scopes.filter(
    (scope) =>
      telefuncs.includes(scope.location.file) &&
      /^(?:export\s+(?:default\s+)?)(?:async\s+)?function\b/u.test(scope.text),
  );
  const variables = await ctx.findSyntax({
    files: telefuncs,
    kinds: ["VariableStatement"],
  });
  const exports = await ctx.findSyntax({
    files: telefuncs,
    kinds: ["ExportSpecifier"],
  });
  const bindings = await ctx.resolveDeclarations(
    exports.map((specifier) => specifier.ref),
    {
      select: { location: true },
    },
  );
  for (const scope of scopes) {
    if (!telefuncs.includes(scope.location.file)) continue;
    if (
      variables.some(
        (variable) =>
          /^export\s+(?:const|let|var)\s/u.test(variable.text) &&
          contains(variable.location, scope.location) &&
          ownerOf(
            scopes.filter((candidate) => candidate !== scope),
            scope.location,
          ) === undefined,
      ) ||
      bindings.some(
        ({ location }) => location && contains(location, scope.location),
      )
    )
      entries.push(scope);
  }
  return [...new Set(entries)];
}

export const vikeServerInvariantsRule = defineRule({
  id: "vike-server-invariants",
  description:
    "Validate Telefunc writes, order Hono route registration, and close local database connections.",
  async run(ctx) {
    const files = ctx.project.sourceFiles;
    if (files.length === 0) return;
    const scopes = [...(await ctx.findSyntax({ kinds: functions }))].sort(
      (left, right) =>
        left.location.end -
        left.location.start -
        (right.location.end - right.location.start),
    );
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
    for (const allocation of allocations) {
      await checkCleanup(
        ctx,
        allocation,
        ownerOf(scopes, allocation.location),
        registrations,
        localRoutes,
      );
    }
    for (const entry of await exportedFunctions(ctx, files, scopes))
      await checkTelefunc(ctx, entry);
  },
});
