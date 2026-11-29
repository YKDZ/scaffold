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
  { id: "cli-stdio-purity", name: "cliStdioPurity" },
  { id: "package-fs-boundary", name: "packageFsBoundary" },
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
    const enabled = rules.filter(({ id }) =>
      id === "cli-stdio-purity"
        ? projects.some(
            ({ referencePackage }) =>
              referencePackage.packageName === "@ykdz/reference-ts-cli",
          )
        : projects.length > 0,
    );

    const hasVike = context.instances.some(({ referencePackage }) =>
      vikeReferences.has(referencePackage.packageName ?? ""),
    );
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
    if (!hasVike) {
      delete manifest.devDependencies["@tssae/drizzle"];
      delete manifest.devDependencies["@tssae/zod"];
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
