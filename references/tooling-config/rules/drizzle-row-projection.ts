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
import ts from "typescript";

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

function mappedColumnShape(
  selection: ts.ObjectLiteralExpression | undefined,
): ObjectFieldShape {
  const fields: string[] = [];
  let hasDynamicFields = selection === undefined;
  for (const member of selection?.properties ?? []) {
    if (
      (ts.isPropertyAssignment(member) ||
        ts.isShorthandPropertyAssignment(member)) &&
      (ts.isIdentifier(member.name) ||
        ts.isStringLiteral(member.name) ||
        ts.isNumericLiteral(member.name))
    ) {
      fields.push(member.name.text);
    } else {
      hasDynamicFields = true;
    }
  }
  return { fields, hasDynamicFields };
}

function fileOffset(file: ts.SourceFile, offset: number) {
  return Buffer.from(file.text).subarray(0, offset).toString().length;
}

function isReadOnlyColumnUse(identifier: ts.Identifier) {
  const parent = identifier.parent;
  // The selection object itself is not exposed by reading one of its properties.
  if (ts.isPropertyAccessExpression(parent) && parent.name === identifier)
    return true;
  if (
    !ts.isPropertyAccessExpression(parent) &&
    !ts.isElementAccessExpression(parent)
  )
    return false;
  if (parent.expression !== identifier) return false;
  let value: ts.Node = parent;
  for (let owner = value.parent; owner; value = owner, owner = value.parent) {
    if (
      ts.isDeleteExpression(owner) ||
      (ts.isCallExpression(owner) && owner.expression === value) ||
      (ts.isTaggedTemplateExpression(owner) && owner.tag === value) ||
      ((ts.isPrefixUnaryExpression(owner) ||
        ts.isPostfixUnaryExpression(owner)) &&
        (owner.operator === ts.SyntaxKind.PlusPlusToken ||
          owner.operator === ts.SyntaxKind.MinusMinusToken)) ||
      (ts.isBinaryExpression(owner) &&
        owner.left === value &&
        owner.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        owner.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
      ((ts.isForOfStatement(owner) || ts.isForInStatement(owner)) &&
        owner.initializer === value)
    )
      return false;
    if (ts.isStatement(owner)) break;
  }
  return true;
}

function selectionLiteral(
  file: ts.SourceFile,
  location: DiagnosticLocation,
  declaration: DiagnosticLocation | null,
  readSites: readonly DiagnosticLocation[],
) {
  const start = fileOffset(file, declaration?.start ?? location.start);
  let selected: ts.ObjectLiteralExpression | undefined;
  let binding: ts.VariableDeclaration | undefined;
  function find(node: ts.Node) {
    if (node.end < start || node.getStart(file) > start) return;
    if (node.getStart(file) === start) {
      if (!declaration && ts.isObjectLiteralExpression(node)) selected = node;
      if (declaration && ts.isVariableDeclaration(node)) binding = node;
    }
    ts.forEachChild(node, find);
  }
  find(file);
  if (!binding) return selected;

  const { initializer, name, parent } = binding;
  if (
    !initializer ||
    !ts.isObjectLiteralExpression(initializer) ||
    !ts.isIdentifier(name) ||
    !ts.isVariableDeclarationList(parent) ||
    (parent.flags & ts.NodeFlags.Const) === 0 ||
    !ts.isVariableStatement(parent.parent) ||
    parent.parent.parent !== file ||
    parent.parent.modifiers?.some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
    )
  )
    return undefined;

  // The engine resolves declaration identity in mapped code, but its cross-project
  // value graph cannot enumerate alias uses. Inspect the resolved source file for
  // mutations and escapes. Any ambiguous same-name use leaves the shape dynamic.
  const reads = new Set(readSites.map((site) => fileOffset(file, site.start)));
  const bindingName = name.text;
  let stable = true;
  function confirm(node: ts.Node) {
    if (!stable) return;
    if (
      ts.isIdentifier(node) &&
      node !== name &&
      node.text === bindingName &&
      !reads.has(node.getStart(file)) &&
      !isReadOnlyColumnUse(node)
    ) {
      stable = false;
      return;
    }
    ts.forEachChild(node, confirm);
  }
  confirm(file);
  return stable ? initializer : undefined;
}

async function mappedSelection(ctx: RuleContext, selection: SyntaxRef) {
  const [node] = await ctx.syntaxOf([selection], {
    select: { location: true, kind: true },
  });
  if (!node?.location) return undefined;
  if (node.kind === "ObjectLiteralExpression")
    return { at: node.location, declaration: null };
  if (node.kind !== "Identifier") return undefined;
  const [binding] = await ctx.resolveDeclarations([selection], {
    select: { location: true, kind: true },
  });
  if (
    binding?.kind !== "VariableDeclaration" ||
    binding.location?.file !== node.location.file
  )
    return undefined;
  return { at: node.location, declaration: binding.location };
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
  const candidates: {
    target: SyntaxRef;
    location: DiagnosticLocation;
    selection: Awaited<ReturnType<typeof mappedSelection>>;
  }[] = [];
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
    const receiverPaths = receiverFlow.results.filter(
      (result) => result.status === "proved",
    );
    const verified =
      receiverPaths.length > 0 &&
      (
        await Promise.all(
          receiverPaths.flatMap((result) =>
            locals
              .filter((arg) => arg.handleId === result.from.handleId)
              .map((arg) => isDrizzleSelect(ctx, arg, methodName)),
          ),
        )
      ).some(Boolean);
    if (!verified) continue;

    const selection =
      start.arguments[method.text === "selectDistinctOn" ? 1 : 0];
    candidates.push({
      target: syntax,
      location,
      selection: selection ? await mappedSelection(ctx, selection) : undefined,
    });
  }

  const sourceFiles = new Map<string, ts.SourceFile>();
  const mapped: Projection[] = [];
  for (const { target, location, selection } of candidates) {
    let literal: ts.ObjectLiteralExpression | undefined;
    if (selection) {
      const { file } = selection.at;
      let source = sourceFiles.get(file);
      if (!source) {
        source = ts.createSourceFile(
          file,
          ctx.readAdditionalInput(file),
          ts.ScriptTarget.Latest,
          true,
        );
        sourceFiles.set(file, source);
      }
      const reads = candidates.flatMap((candidate) => {
        const other = candidate.selection;
        return other?.at.file === file &&
          other.declaration?.start === selection.declaration?.start
          ? [other.at]
          : [];
      });
      literal = selectionLiteral(
        source,
        selection.at,
        selection.declaration,
        reads,
      );
    }
    const shape = mappedColumnShape(literal);
    if (shape.hasDynamicFields) {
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
      target,
      shape,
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
