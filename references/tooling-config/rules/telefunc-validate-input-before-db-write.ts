import {
  defineRule,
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

import {
  contains,
  ownerOf,
  isPackage,
  gap,
  flows,
  proved,
  receiverOf,
  type CallSite,
  type CallStep,
  callPaths,
  reachesBefore,
  functionScopes,
} from "../vike-analysis.ts";

const writeInputs = new Map([
  ["values", "insert"],
  ["set", "update"],
  ["where", "delete"],
]);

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
  telefuncs: readonly string[],
  scopes: readonly SyntaxNodeResult[],
) {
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

export const telefuncValidateInputBeforeDbWrite = defineRule({
  id: "telefunc-validate-input-before-db-write",
  description: "Validate public Telefunc inputs before database writes.",
  async run(ctx) {
    const files = ctx.project.sourceFiles.filter((file) =>
      file.endsWith(".telefunc.ts"),
    );
    if (files.length === 0) return;
    const scopes = await functionScopes(ctx, files);
    for (const entry of await exportedFunctions(ctx, files, scopes))
      await checkTelefunc(ctx, entry);
  },
});
