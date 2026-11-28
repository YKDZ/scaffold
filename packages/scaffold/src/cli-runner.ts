import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CliWriteError,
  defineCli,
  executeCli,
  helpCapability,
  parseCliInvocation,
  schemaCapability,
  text,
  versionCapability,
  type WriteCliOutput,
} from "@boringparts/cli-contract";
import { isNodeBrokenPipe } from "@boringparts/cli-contract/node";
import {
  buildProjectProjection,
  createPackagedSourceContext,
  createWorkspaceSourceContext,
  invalidRequestIssueCodes,
  planProject,
  ProjectValidationError,
  summarizePresets,
  writeProjectProjection,
  type PresetDefinition,
  type TemplateCatalog,
} from "@boringparts/template";
import { createScaffoldCatalog } from "@ykdz/presets";
import { z } from "zod";

import type { CliCommandIdentity } from "./cli-command-identity.ts";

export type InternalCliRuntime = {
  readonly argv: readonly string[];
  readonly write: WriteCliOutput;
  readonly identity: CliCommandIdentity;
  readonly cwd: string;
  readonly catalog?: TemplateCatalog;
  readonly presets?: readonly PresetDefinition[];
};

type ResolvedRuntime = {
  readonly cwd: string;
  readonly catalog: TemplateCatalog;
};

const packageRoleSchema = z.enum([
  "cli-tool",
  "runtime-service",
  "browser-app",
  "shared-library",
  "node-library",
  "native-package",
]);

const presetsInputSchema = z.object({});

const presetsListSchema = z.object({
  presets: z.array(
    z.object({
      name: z.string(),
      title: z.string(),
      description: z.string(),
      topology: z.enum(["configurable-primary-package", "fixed"]),
      roles: z.array(packageRoleSchema),
    }),
  ),
});

const initInputSchema = z.object({
  dir: z.string().min(1),
  preset: z.array(z.string().min(1)).min(1),
  link: z.array(z.string().min(1)).default([]),
  scope: z.string().min(1).optional(),
  dryRun: z.boolean().default(false),
});

const initSuccessSchema = z.object({
  dryRun: z.boolean(),
  targetDir: z.string(),
  repositoryName: z.string(),
  scope: z.string(),
  packages: z.array(
    z.object({
      name: z.string(),
      path: z.string(),
      role: packageRoleSchema,
      preset: z.string(),
    }),
  ),
  links: z.array(
    z.object({
      consumer: z.string(),
      provider: z.string(),
    }),
  ),
  files: z.array(z.string()),
  toolchain: z.object({
    nodeVersion: z.string(),
    packageManagerPin: z.string(),
  }),
});

const invalidRequestCodeSchema = z.enum(invalidRequestIssueCodes);

const initInvalidRequestSchema = z.object({
  issues: z.array(
    z.object({
      code: invalidRequestCodeSchema,
      message: z.string(),
    }),
  ),
});

const initOperationFailedSchema = z.object({
  targetDir: z.string(),
  error: z.object({
    message: z.string(),
    suggestion: z.string(),
  }),
});

function detectBundledTemplatesRoot(): string | undefined {
  const entryDir = path.dirname(fileURLToPath(import.meta.url));
  if (path.basename(entryDir) !== "dist") {
    return undefined;
  }
  const candidate = path.resolve(entryDir, "..", "templates");
  return existsSync(candidate) ? candidate : undefined;
}

function resolveDefaultCatalog(): TemplateCatalog {
  const templatesRoot = detectBundledTemplatesRoot();
  if (templatesRoot !== undefined) {
    return createScaffoldCatalog({
      source: createPackagedSourceContext(templatesRoot),
    });
  }

  // In source mode (`packages/scaffold/src`), resolve the owning workspace root explicitly.
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../..",
  );
  return createScaffoldCatalog({
    source: createWorkspaceSourceContext(repoRoot),
    workspaceYamlPath: path.join(repoRoot, "pnpm-workspace.yaml"),
  });
}

function resolveRuntimeDependencies(
  runtime: InternalCliRuntime,
): ResolvedRuntime {
  const baseCatalog = runtime.catalog ?? resolveDefaultCatalog();
  return {
    cwd: runtime.cwd,
    catalog:
      runtime.presets === undefined
        ? baseCatalog
        : { ...baseCatalog, presets: runtime.presets },
  };
}

function createCliContract(identity: CliCommandIdentity) {
  const define = defineCli<ResolvedRuntime>();

  const presetsSuccess = {
    kind: "data" as const,
    variants: {
      listed: {
        description: "Available repository presets",
        exitCode: 0,
        schema: presetsListSchema,
      },
    },
  };

  const initSuccess = {
    kind: "data" as const,
    variants: {
      initialized: {
        description: "Repository initialized",
        exitCode: 0,
        schema: initSuccessSchema,
      },
      planned: {
        description: "Initialization preview",
        exitCode: 0,
        schema: initSuccessSchema,
      },
    },
  };

  const initFailures = {
    invalidRequest: {
      description: "Invalid initialization request",
      exitCode: 2,
      schema: initInvalidRequestSchema,
    },
    operationFailed: {
      description: "Initialization operation failed",
      exitCode: 1,
      schema: initOperationFailedSchema,
    },
  };

  return define({
    root: "scaffold",
    help: helpCapability({
      shortAlias: "-h",
      headings: {
        usage: "Usage",
        commands: "Commands",
        arguments: "Arguments",
        options: "Options",
        schema: "Contract Discovery",
        examples: "Examples",
      },
      wording: {
        commandPlaceholder: "command",
        outputModePlaceholder: "mode",
        choices: "{usage} (choices: {choices})",
        default: "{usage} (default: {value})",
        choicesAndDefault: "{usage} (choices: {choices}, default: {value})",
        list: "{left}, {right}",
      },
    }),
    version: versionCapability({
      value: text.line(`${identity.commandName} ${identity.version}`),
      description: "Print the CLI version.",
      shortAlias: "-V",
    }),
    schema: schemaCapability({
      description: text.line("Inspect command contracts and wire schemas."),
    }),
    usageFailureExitCode: 2,
    commands: {
      scaffold: {
        kind: "rootGroup",
        name: identity.commandName,
        description:
          "Initialize clean pnpm and Turborepo monorepos from reference packages.",
      },
      ...define.command("presets")({
        kind: "command",
        parent: "scaffold",
        name: "presets",
        description: "List built-in repository presets.",
        fields: {},
        input: presetsInputSchema,
        examples: [{ input: {} }, { input: {}, outputMode: "text" }],
        outputs: (mode) => {
          const execution = mode.atomic({
            success: presetsSuccess,
            failures: {},
            handler: ({ dependencies, outcome }) =>
              outcome.data.listed({
                presets: summarizePresets(dependencies.catalog.presets).map(
                  (preset) => ({
                    ...preset,
                    roles: [...preset.roles],
                  }),
                ),
              }),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured preset catalog",
              }),
              text: execution.text({
                description: "Human-readable preset summary",
                success: {
                  listed: ({ presets }) =>
                    text.lines([
                      "Built-in presets",
                      ...presets.map(
                        (preset) =>
                          `  ${preset.name} (${preset.topology}; roles: ${preset.roles.join(", ")}): ${preset.title} - ${preset.description}`,
                      ),
                    ]),
                },
                failures: {},
              }),
            },
          };
        },
      }),
      ...define.command("init")({
        kind: "command",
        parent: "scaffold",
        name: "init",
        description:
          "Initialize a new monorepo from one or more preset specifications.",
        fields: {
          dir: {
            kind: "positional",
            placeholder: "dir",
            description: "Target directory for the new repository",
          },
          preset: {
            kind: "repeatableOption",
            longOption: "--preset",
            placeholder: "preset[:name[:path]]",
            description: "Preset specification to include (repeatable)",
          },
          link: {
            kind: "repeatableOption",
            longOption: "--link",
            placeholder: "consumer:provider",
            description:
              "Explicit workspace dependency link by package path (repeatable)",
          },
          scope: {
            kind: "valueOption",
            longOption: "--scope",
            placeholder: "scope",
            description:
              "Default npm package scope (defaults to target directory name)",
          },
          dryRun: {
            kind: "flag",
            longOption: "--dry-run",
            description:
              "Validate and plan the repository without writing files",
          },
        },
        input: initInputSchema,
        examples: [
          {
            input: {
              dir: "my-workspace",
              preset: ["ts-lib"],
              dryRun: true,
            },
          },
          {
            input: {
              dir: "my-workspace",
              preset: ["ts-lib"],
              dryRun: true,
            },
            outputMode: "text",
          },
        ],
        outputs: (mode) => {
          const execution = mode.atomic({
            success: initSuccess,
            failures: initFailures,
            handler: ({ input, dependencies, outcome }) => {
              const { catalog } = dependencies;
              const planned = planProject({
                cwd: dependencies.cwd,
                dir: input.dir,
                presetSpecs: input.preset,
                linkSpecs: input.link,
                ...(input.scope === undefined ? {} : { scope: input.scope }),
                source: catalog.source,
                workspaceRoot: catalog.workspaceRoot,
                ...(catalog.singletonPackages === undefined
                  ? {}
                  : { singletonPackages: catalog.singletonPackages }),
                presets: catalog.presets,
                workspacePolicy: catalog.workspacePolicy,
              });
              if (!planned.ok) {
                return outcome.failure.invalidRequest({
                  issues: [...planned.issues],
                });
              }

              let projection;
              try {
                projection = buildProjectProjection(planned.blueprint, {
                  source: catalog.source,
                  workspacePolicy: catalog.workspacePolicy,
                });
              } catch (error) {
                if (error instanceof ProjectValidationError) {
                  return outcome.failure.invalidRequest({
                    issues: [...error.issues],
                  });
                }
                throw error;
              }

              if (!input.dryRun) {
                const materialized = writeProjectProjection(projection);
                if (!materialized.ok) {
                  return outcome.failure.operationFailed({
                    targetDir: materialized.targetDir,
                    error: materialized.error,
                  });
                }
              }

              const payload = {
                dryRun: input.dryRun,
                targetDir: projection.blueprint.targetDir,
                repositoryName: projection.blueprint.repositoryName,
                scope: projection.blueprint.scope,
                packages: projection.blueprint.instances
                  .filter((instance) => !instance.singleton)
                  .map((instance) => ({
                    name: instance.packageName,
                    path: instance.path,
                    role: instance.referencePackage.role,
                    preset: instance.presetAlias,
                  })),
                links: projection.blueprint.links.map((link) => ({
                  consumer: link.consumerPath,
                  provider: link.providerPath,
                })),
                files: projection.entries.map((entry) => entry.path),
                toolchain: projection.toolchain,
              };

              return input.dryRun
                ? outcome.data.planned(payload)
                : outcome.data.initialized(payload);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable initialization result",
              }),
              text: execution.text({
                description: "Human-readable initialization summary",
                success: {
                  initialized: (data) =>
                    text.lines([
                      `Initialized ${data.repositoryName} in ${data.targetDir}`,
                      `Scope: @${data.scope}`,
                      ...data.packages.map(
                        (pkg) => `Package: ${pkg.name} (${pkg.path})`,
                      ),
                    ]),
                  planned: (data) =>
                    text.lines([
                      `Planned ${data.repositoryName} in ${data.targetDir} (dry run)`,
                      `Scope: @${data.scope}`,
                      ...data.packages.map(
                        (pkg) => `Package: ${pkg.name} (${pkg.path})`,
                      ),
                    ]),
                },
                failures: {
                  invalidRequest: ({ issues }) =>
                    text.lines([
                      "Invalid initialization request:",
                      ...issues.map(
                        (issue) => `  [${issue.code}] ${issue.message}`,
                      ),
                    ]),
                  operationFailed: ({ targetDir, error }) =>
                    text.lines([
                      error.message,
                      `Target: ${targetDir}`,
                      `Suggestion: ${error.suggestion}`,
                    ]),
                },
              }),
            },
          };
        },
      }),
    },
  });
}

/**
 * Internal CLI runner supporting optional catalog/preset overrides for tests without exposing
 * workspace-private types in the published `main.d.ts` contract.
 */
export async function executeCliRuntime(
  runtime: InternalCliRuntime,
): Promise<number> {
  try {
    const contract = createCliContract(runtime.identity);
    const invocation = parseCliInvocation(contract, runtime.argv.slice(2));
    const result =
      invocation.kind === "parsed"
        ? await executeCli(contract, {
            invocation,
            dependencies: resolveRuntimeDependencies(runtime),
            write: runtime.write,
          })
        : await executeCli(contract, {
            invocation,
            write: runtime.write,
          });
    return result.exitCode;
  } catch (error) {
    if (
      error instanceof CliWriteError &&
      error.destination === "stdout" &&
      isNodeBrokenPipe(error)
    ) {
      return 0;
    }
    try {
      await runtime.write({
        destination: "stderr",
        chunk:
          "Command execution failed; check your runtime environment or report this issue.\n",
      });
    } catch {
      // Preserve the original failure exit code even when the diagnostic stream cannot be written.
    }
    return 70;
  }
}
