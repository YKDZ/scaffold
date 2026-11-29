import {
  defineRule,
  resolveRetainedObjectFields,
  type DiagnosticLocation,
  type DiagnosticBasis,
  type ObjectFieldShape,
  type RuleContext,
  type SyntaxRef,
} from "@boringparts/verule";
import {
  drizzleZodSchemaResolver,
  extractDrizzleRowProjections,
  type QueryRowProjectionResult,
  type QueryRowRelationInfo,
} from "@tssae/drizzle";
import { extractZodInputFields } from "@tssae/zod";

function rowShape(
  columns: readonly string[],
  relations: Readonly<Record<string, QueryRowRelationInfo>>,
  hasDynamicFields: boolean,
): ObjectFieldShape {
  return {
    fields: [...columns, ...Object.keys(relations)],
    nested: Object.fromEntries(
      Object.entries(relations).map(([name, relation]) => [
        name,
        rowShape(
          relation.columns,
          relation.relations,
          relation.hasDynamicColumns,
        ),
      ]),
    ),
    hasDynamicFields,
  };
}

type Projection = {
  target: SyntaxRef;
  shape: ObjectFieldShape;
  evidence: DiagnosticBasis;
};

function localProjection(projection: QueryRowProjectionResult): Projection {
  return {
    target: projection.target,
    shape: rowShape(
      projection.projectedColumns,
      projection.relations,
      projection.hasDynamicColumns,
    ),
    evidence: projection,
  };
}

function contains(outer: DiagnosticLocation, inner: DiagnosticLocation) {
  return (
    outer.file === inner.file &&
    outer.start <= inner.start &&
    inner.end <= outer.end
  );
}

async function isDrizzleSelect(
  ctx: RuleContext,
  candidate: SyntaxRef,
  method: string,
) {
  const [type] = await ctx.typeAt([candidate]);
  if (!type) return false;
  const [resolved] = await ctx.projectTypes([type.ref], {
    select: { properties: true },
  });
  const property = resolved?.properties.find((item) => item.name === method);
  if (!property?.declaration) return false;
  const [member] = await ctx.syntaxOf([property.declaration], {
    select: { location: true },
  });
  return member?.location?.file.includes("/node_modules/drizzle-orm/") ?? false;
}

async function selectFromChain(ctx: RuleContext, expression: SyntaxRef) {
  let property: SyntaxRef | null = expression;
  while (property) {
    const current: SyntaxRef = property;
    const [access] = await ctx.syntaxOf([current], {
      select: { expression: true, name: true },
    });
    if (!access?.expression || !access.name) return undefined;
    const [receiver, name] = await ctx.syntaxOf(
      [access.expression, access.name],
      {
        select: { expression: true, arguments: true, text: true, kind: true },
      },
    );
    if (receiver?.kind !== "CallExpression" || !receiver.expression)
      return undefined;
    if (name?.text === "from") return receiver;
    property = receiver.expression;
  }
  return undefined;
}

async function mappedSelection(ctx: RuleContext, selection: SyntaxRef) {
  const [selected] = await ctx.syntaxOf([selection], {
    select: { text: true, kind: true, location: true },
  });
  if (selected?.kind !== "Identifier") return selected?.text;
  const [binding] = await ctx.resolveDeclarations([selection], {
    select: { syntax: true, kind: true },
  });
  if (!binding?.syntax || binding.kind !== "VariableDeclaration")
    return selected.text;
  const [declaration] = await ctx.syntaxOf([binding.syntax], {
    select: { initializer: true, location: true },
  });
  if (
    !declaration?.initializer ||
    !declaration.location ||
    !selected.location ||
    !selected.text
  )
    return selected.text;
  const { file, start } = declaration.location;
  if (selected.location.file !== file || start >= selected.location.start)
    return selected.text;

  // Cross-project value queries cannot follow a foreign module's variables. Only accept a
  // private const used exactly here, so no other site can reassign, mutate, or export it.
  const source = ctx.readAdditionalInput(file);
  const before = Buffer.from(source).subarray(0, start).toString();
  const privateConst = /(?:^|\n)[ \t]*const[ \t]+$/u.test(before);
  const occurrences = source
    .match(/[$_\p{ID_Start}][$_\p{ID_Continue}]*/gu)
    ?.filter((name) => name === selected.text);
  if (!privateConst || occurrences?.length !== 2) return selected.text;
  const [initializer] = await ctx.syntaxOf([declaration.initializer], {
    select: { text: true },
  });
  return initializer?.text;
}

async function mappedProjections(
  ctx: RuleContext,
  validationSites: readonly DiagnosticLocation[],
  targets: readonly SyntaxRef[],
) {
  const functions = [
    "FunctionDeclaration",
    "FunctionExpression",
    "ArrowFunction",
    "MethodDeclaration",
  ] as const;
  const files = [...new Set(validationSites.map((location) => location.file))];
  const dependencies = await ctx.moduleDependencies();
  if (
    !dependencies.some(
      (dependency) =>
        dependency.status === "resolved" &&
        dependency.resolutionSource === "declaration-map",
    )
  )
    return [];
  const scopes = await ctx.findSyntax({ kinds: functions, files });
  const roots = scopes.filter((scope) =>
    validationSites.some((at) => contains(scope.location, at)),
  );
  if (roots.length === 0) return [];
  const effects = await ctx.callEffects({
    targets: roots.map(({ ref }) => ref),
    includeReads: false,
    includeWrites: false,
    followCallbacks: true,
  });
  const handles = [
    ...new Map(
      effects.flatMap(({ calls }) =>
        calls.map((call) => [call.handleId, call] as const),
      ),
    ).values(),
  ];
  const calls = await ctx.syntaxOf(handles, {
    select: { text: true, location: true, expression: true, arguments: true },
  });
  const locals = calls.flatMap((site) => {
    const location = site.location;
    return location && roots.some((root) => contains(root.location, location))
      ? site.arguments
      : [];
  });
  const mapped: Projection[] = [];
  const seen = new Set<string>();
  for (const call of calls) {
    const { syntax, location, expression, text } = call;
    if (
      !syntax ||
      !location ||
      !expression ||
      !text ||
      ctx.project.sourceFiles.includes(location.file) ||
      seen.has(syntax.handleId)
    )
      continue;
    if (
      !/\.(?:select(?:Distinct(?:On)?)?)\s*\(/u.test(text) ||
      !/\.from\s*\(/u.test(text)
    )
      continue;
    const proof = await ctx.valuePropagation({
      from: syntax,
      to: targets,
      includeMemberAccess: true,
    });
    if (!proof.results.some((result) => result.status === "proved")) continue;
    seen.add(syntax.handleId);

    // The extractor scans the active compiler project. For declaration-mapped bodies, the
    // consumer still has call handles and a typed Drizzle argument, but no foreign AST index.
    const start = await selectFromChain(ctx, expression);
    if (!start?.expression) continue;
    const [select] = await ctx.syntaxOf([start.expression], {
      select: { expression: true, name: true },
    });
    if (!select?.expression || !select.name) continue;
    const [method] = await ctx.syntaxOf([select.name], {
      select: { text: true },
    });
    if (
      method?.text !== "select" &&
      method?.text !== "selectDistinct" &&
      method?.text !== "selectDistinctOn"
    )
      continue;
    if (locals.length === 0) continue;
    const receiverFlow = await ctx.valuePropagation({
      from: locals,
      to: select.expression,
      includeMemberAccess: true,
    });
    const methodName = method.text;
    const candidates = receiverFlow.results.filter(
      (result) => result.status === "proved",
    );
    const verified =
      candidates.length > 0 &&
      (
        await Promise.all(
          candidates.flatMap((result) =>
            locals
              .filter((arg) => arg.handleId === result.from.handleId)
              .map((arg) => isDrizzleSelect(ctx, arg, methodName)),
          ),
        )
      ).some(Boolean);
    if (!verified) continue;

    const selection =
      start.arguments[method.text === "selectDistinctOn" ? 1 : 0];
    const selected = selection
      ? await mappedSelection(ctx, selection)
      : undefined;
    const fields: string[] = [];
    const literal = /^\{([\s\S]*)\}$/u.exec(selected?.trim() ?? "");
    // Only exact flat columns are recoverable here. A computed key, spread, nested value,
    // or an unresolved selection variable can supply additional fields.
    const entries = (literal?.[1] ?? "")
      .split(",")
      .map((field) => field.trim())
      .filter(Boolean);
    const staticField =
      /^([$_\p{ID_Start}][$_\p{ID_Continue}]*)(?:\s*:\s*[$_\p{ID_Start}][$_\p{ID_Continue}]*(?:\s*\.\s*[$_\p{ID_Start}][$_\p{ID_Continue}]*)*)?$/u;
    for (const entry of entries) {
      const key = staticField.exec(entry)?.[1];
      if (key) fields.push(key);
    }
    const dynamic = literal === null || fields.length !== entries.length;
    if (dynamic) {
      ctx.recordGaps(
        [
          {
            kind: "dynamic-query-projection",
            message:
              "Cannot establish all columns of this declaration-mapped Drizzle query.",
            at: location,
          },
        ],
        { relatedLocation: location },
      );
    }
    mapped.push({
      target: syntax,
      shape: { fields, hasDynamicFields: dynamic },
      evidence: {
        kind: "source",
        message: "Declaration-mapped Drizzle row projection.",
        at: location,
      },
    });
  }
  return mapped;
}

export const drizzleRowProjectionRule = defineRule({
  id: "drizzle-row-projection",
  description:
    "Select all required Zod fields when passing Drizzle rows to a validator.",
  async run(ctx) {
    if (ctx.project.sourceFiles.length === 0) return;

    const validators = await extractZodInputFields(ctx, {
      scope: "calls",
      externalSchemaResolvers: [drizzleZodSchemaResolver],
    });
    const required = validators.filter(
      (validator) => validator.requiredFields.length > 0,
    );
    const calls = await ctx.syntaxOf(
      required.map((validator) => validator.target),
      {
        select: { arguments: true },
      },
    );
    const inputs = required.flatMap((validator, index) => {
      const argument = calls[index]?.arguments[0];
      return argument ? [{ validator, argument }] : [];
    });
    if (inputs.length === 0) return;

    const targets = inputs.map(({ argument }) => argument);
    const projections = [
      ...(await extractDrizzleRowProjections(ctx)).map(localProjection),
      ...(await mappedProjections(
        ctx,
        inputs.map(({ validator }) => validator.at),
        targets,
      )),
    ];
    const reported = new Set<string>();
    for (const projection of projections) {
      const flow = await ctx.valuePropagation({
        from: projection.target,
        to: targets,
        includeMemberAccess: true,
      });
      for (const result of flow.results) {
        if (result.status !== "proved") continue;
        const input = inputs.find(
          ({ argument }) => argument.handleId === result.to.handleId,
        );
        if (!input) continue;
        for (const path of result.paths) {
          const retained = resolveRetainedObjectFields(projection.shape, path);
          if (!retained) {
            ctx.recordGaps(
              [
                {
                  kind: "unknown-projected-field-shape",
                  message:
                    "Cannot resolve the shape being passed to this Zod validator.",
                  at: input.validator.at,
                },
              ],
              { relatedLocation: input.validator.at },
            );
            continue;
          }
          const missing = input.validator.requiredFields.filter(
            (field) =>
              retained.omittedFields.includes(field) ||
              (!retained.hasDynamicFields && !retained.fields.includes(field)),
          );
          if (missing.length === 0) continue;
          const key = JSON.stringify([
            input.validator.target.handleId,
            missing,
          ]);
          if (reported.has(key)) continue;
          reported.add(key);
          ctx.report({
            at: input.validator.at,
            message: `Drizzle row is missing required Zod fields: ${missing.join(", ")}.`,
            basis: [projection.evidence, path, input.validator],
          });
        }
      }
    }
  },
});
