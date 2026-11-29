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
};

async function checkRegistrationOrder(
  ctx: RuleContext,
  registrations: readonly Registration[],
  route: Registration,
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
    at: route.call.location,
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

async function heldByReturnedApplication(
  ctx: RuleContext,
  allocation: SyntaxNodeResult,
  scope: SyntaxNodeResult,
  registrations: readonly Registration[],
  localRoutes: readonly Registration[],
) {
  const mounted = registrations.filter(
    (registration) =>
      registration.scope === scope && registration.keys.length === 1,
  );
  if (mounted.length === 0) return false;
  const returns = await ctx.findSyntax({
    range: scope.location,
    kinds: ["ReturnStatement"],
  });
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
        if (contains(callback.location, ret.location)) continue;
        const [value] = await ctx.syntaxOf([ret.ref], {
          select: { expression: true },
        });
        if (
          (await instanceKeys(ctx, value?.expression ?? undefined)).includes(
            route.keys[0] ?? "",
          )
        )
          return true;
      }
    }
  }
  return false;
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
  if (
    await heldByReturnedApplication(
      ctx,
      call,
      scope,
      registrations,
      localRoutes,
    )
  )
    return;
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
    if (method !== "parse" && method !== "safeParse") continue;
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

async function reachesBefore(
  ctx: RuleContext,
  entry: SyntaxNodeResult,
  candidate: CallSite,
  target: CallSite,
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
  for (const branch of branches) {
    const [validationCoverage, targetCoverage] = await ctx.branchCoverage({
      function: entry.ref,
      branches: [branch.ref],
      targets: [candidate.syntax, target.syntax],
    });
    if (
      validationCoverage?.status === "proved" &&
      validationCoverage.targetReachable &&
      targetCoverage?.status === "proved" &&
      targetCoverage.targetReachable
    )
      return true;
  }
  return false;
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
  const validators = await zodValidations(ctx, local);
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
          const raw = roots.find((result) => result.status === "proved");
          let unchecked: ValuePropagationTargetResult | undefined = raw;
          if (raw) {
            const guards = [];
            for (const branch of branches) {
              if (await successfulTypeGuard(ctx, branch, parameter.name))
                guards.push(branch.ref);
            }
            for (const validation of validators) {
              if (validation.method !== "parse") continue;
              const [validated] = await flows(ctx, parameter.name, [
                validation.input,
              ]);
              if (validated?.status !== "proved") continue;
              // A check of a property cannot validate the enclosing input object.
              const sameInput =
                raw.status === "proved" &&
                raw.paths.every((path) =>
                  validated.paths.some(
                    (check) =>
                      check.sourcePath.join(".") === path.sourcePath.join("."),
                  ),
                );
              if (
                sameInput &&
                (await reachesBefore(
                  ctx,
                  entry,
                  validation.site,
                  localSite,
                  branches,
                ))
              ) {
                unchecked = undefined;
                break;
              }
            }
            if (guards.length > 0) {
              const [coverage] = await ctx.branchCoverage({
                function: entry.ref,
                branches: guards,
                targets: [localSite.syntax],
              });
              if (coverage?.status !== "disproved" || !coverage.targetReachable)
                unchecked = undefined;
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
