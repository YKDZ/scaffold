import type {
  PackageContribution,
  PackageTransformContext,
} from "@boringparts/template";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

const vikeReferences = new Set([
  "@ykdz/reference-vike-db",
  "@ykdz/reference-vike-web",
]);

const rules = [
  { id: "cli-no-global-output", name: "cliNoGlobalOutput", appliesTo: "cli" },
  { id: "cli-no-process-exit", name: "cliNoProcessExit", appliesTo: "cli" },
  {
    id: "drizzle-row-projection",
    name: "drizzleRowProjectionRule",
    appliesTo: "vike",
  },
  {
    id: "package-fs-boundary",
    name: "packageFsBoundary",
    appliesTo: "typescript",
  },
  {
    id: "telefunc-validate-input-before-db-write",
    name: "telefuncValidateInputBeforeDbWrite",
    appliesTo: "vike",
  },
  {
    id: "vike-before-hono-routes",
    name: "vikeBeforeHonoRoutes",
    appliesTo: "vike",
  },
  {
    id: "vike-db-connection-cleanup",
    name: "vikeDbConnectionCleanup",
    appliesTo: "vike",
  },
] as const;

function formatArray(property: string, items: readonly string[]): string {
  const prefix = `  ${property}: `;
  const inline = `${prefix}[${items.join(", ")}],`;
  return inline.length <= 80
    ? inline
    : `${prefix}[\n${items.map((item) => `    ${item},\n`).join("")}  ],`;
}

/** Creates the pure tooling-config projection from the catalog's checked TypeScript references. */
export function createToolingConfigTransform(
  typescriptReferenceDirs: ReadonlySet<string>,
) {
  return function transformToolingConfigFiles(
    files: ReadonlyMap<string, PackageContribution>,
    context: PackageTransformContext,
  ): ReadonlyMap<string, PackageContribution> {
    const projects = context.instances.filter(
      ({ singleton, referencePackage }) =>
        !singleton && typescriptReferenceDirs.has(referencePackage.sourceDir),
    );
    const hasVike = context.instances.some(({ referencePackage }) =>
      vikeReferences.has(referencePackage.packageName ?? ""),
    );
    const features = {
      cli: projects.some(
        ({ referencePackage }) =>
          referencePackage.packageName === "@ykdz/reference-ts-cli",
      ),
      typescript: projects.length > 0,
      vike: hasVike,
    };
    const enabled = rules.filter(({ appliesTo }) => features[appliesTo]);
    const projected = new Map(files);
    const manifestEntry = files.get("package.json")!;
    const manifest = JSON.parse(decoder.decode(manifestEntry.content)) as {
      readonly exports: Record<string, string>;
      readonly devDependencies: Record<string, string>;
    };
    for (const rule of rules) {
      if (!enabled.includes(rule)) {
        projected.delete(`rules/${rule.id}.ts`);
        delete manifest.exports[`./rules/${rule.id}`];
      }
    }
    if (!features.cli) projected.delete("cli-call-sites.ts");
    if (!hasVike) {
      projected.delete("vike-analysis.ts");
      delete manifest.devDependencies["@tssae/drizzle"];
      delete manifest.devDependencies["@tssae/zod"];
      delete manifest.devDependencies.typescript;
    }
    projected.set("package.json", {
      ...manifestEntry,
      content: encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`),
    });

    const projectPaths = [
      "tsconfig.json",
      `${context.instance.path}/tsconfig.json`,
      ...projects.map(({ path }) => `${path}/tsconfig.json`),
    ];
    const configLines = [
      'import { defineConfig } from "@boringparts/verule";',
      "",
      ...enabled.map(
        ({ id, name }) => `import { ${name} } from "./rules/${id}.ts";`,
      ),
      ...(enabled.length > 0 ? [""] : []),
      "export default defineConfig({",
      formatArray(
        "projects",
        projectPaths.map((path) => JSON.stringify(path)),
      ),
      formatArray(
        "rules",
        enabled.map(({ name }) => name),
      ),
      "});",
      "",
    ];
    const configEntry = files.get("verule.ts")!;
    projected.set("verule.ts", {
      ...configEntry,
      content: encoder.encode(configLines.join("\n")),
    });

    return projected;
  };
}
