import { definePreset, type PresetDefinition } from "@boringparts/template";

import {
  browserTestDevcontainerMeta,
  frontendVscodeMeta,
} from "./environment-meta.ts";
import {
  rustBinEnvironment,
  transformRustBinFiles,
} from "./rust-bin-transform.ts";

/** Built-in presets exported in deterministic display order. */
export const builtInPresets: readonly PresetDefinition[] = [
  definePreset({
    alias: "ts-lib",
    title: "TypeScript Library",
    description:
      "Platform-agnostic TypeScript library package with strict es2024 type boundaries.",
    topology: "configurable-primary-package",
    nodes: [
      {
        nodeId: "library",
        defaultName: "lib",
        defaultPath: "packages/lib",
        referencePackage: {
          sourceDir: "references/ts-lib",
          packageName: "@ykdz/reference-ts-lib",
          role: "shared-library",
          publishable: true,
          resources: [
            { sourcePath: "resources/gitignore", targetPath: ".gitignore" },
          ],
        },
      },
    ],
  }),
  definePreset({
    alias: "node-lib",
    title: "Node.js TypeScript Library",
    description:
      "Node.js library package targeting >=24.0.0 with Node 24 devEngines and dist verification.",
    topology: "configurable-primary-package",
    nodes: [
      {
        nodeId: "library",
        defaultName: "node-lib",
        defaultPath: "packages/node-lib",
        referencePackage: {
          sourceDir: "references/node-lib",
          packageName: "@ykdz/reference-node-lib",
          role: "node-library",
          publishable: true,
          resources: [
            { sourcePath: "resources/gitignore", targetPath: ".gitignore" },
          ],
        },
      },
    ],
  }),
  definePreset({
    alias: "ts-cli",
    title: "TypeScript CLI Application",
    description:
      "Node.js CLI package using @boringparts/cli-contract with unit, integration, and e2e journeys.",
    topology: "configurable-primary-package",
    nodes: [
      {
        nodeId: "cli",
        defaultName: "cli",
        defaultPath: "packages/cli",
        referencePackage: {
          sourceDir: "references/ts-cli",
          packageName: "@ykdz/reference-ts-cli",
          role: "cli-tool",
          publishable: true,
          resources: [
            { sourcePath: "resources/gitignore", targetPath: ".gitignore" },
          ],
        },
      },
    ],
  }),
  definePreset({
    alias: "rust-bin",
    title: "Rust Binary",
    description:
      "Native Rust binary workspace with rustfmt, clippy, and cargo tests.",
    topology: "configurable-primary-package",
    nodes: [
      {
        nodeId: "binary",
        defaultName: "app",
        defaultPath: "crates/app",
        referencePackage: {
          sourceDir: "references/rust-bin",
          packageName: "@ykdz/reference-rust-bin",
          role: "native-package",
          publishable: false,
          resources: [
            { sourcePath: "resources/gitignore", targetPath: ".gitignore" },
          ],
          transformFiles: transformRustBinFiles,
          environment: rustBinEnvironment,
        },
      },
    ],
  }),
  definePreset({
    alias: "vue-app",
    title: "Vue App",
    description:
      "Vue application workspace with Vite, Tailwind CSS, Pinia, and testing tools.",
    topology: "configurable-primary-package",
    nodes: [
      {
        nodeId: "web",
        defaultName: "web",
        defaultPath: "apps/web",
        referencePackage: {
          sourceDir: "references/vue-app",
          packageName: "@ykdz/reference-vue-app",
          role: "browser-app",
          publishable: false,
          environment: (context) => ({
            ...browserTestDevcontainerMeta(context),
            ...frontendVscodeMeta,
          }),
        },
      },
    ],
  }),
  definePreset({
    alias: "vue-hono-app",
    title: "Vue-Hono Full-Stack App",
    description:
      "Combines a Vue web app, a Hono API, and a joint Playwright verification package.",
    topology: "fixed",
    nodes: [
      {
        nodeId: "api",
        defaultName: "api",
        defaultPath: "apps/api",
        referencePackage: {
          sourceDir: "references/hono-api",
          packageName: "@ykdz/reference-hono-api",
          role: "runtime-service",
          publishable: false,
        },
      },
      {
        nodeId: "web",
        defaultName: "web",
        defaultPath: "apps/web",
        dependencyBindings: {
          "@ykdz/reference-hono-api": "api",
        },
        referencePackage: {
          sourceDir: "references/vue-hono-web",
          packageName: "@ykdz/reference-vue-hono-web",
          role: "browser-app",
          publishable: false,
          environment: (context) => ({
            ...browserTestDevcontainerMeta(context),
            ...frontendVscodeMeta,
          }),
        },
      },
      {
        nodeId: "e2e",
        defaultName: "e2e",
        defaultPath: "packages/e2e",
        dependencyBindings: {
          "@ykdz/reference-hono-api": "api",
          "@ykdz/reference-vue-hono-web": "web",
        },
        referencePackage: {
          sourceDir: "references/vue-hono-e2e",
          packageName: "@ykdz/reference-vue-hono-e2e",
          role: "native-package",
          publishable: false,
        },
      },
    ],
  }),
  definePreset({
    alias: "vike-app",
    title: "Vike App",
    description:
      "Full-stack Vike, Hono, Telefunc, Drizzle SQLite, and dual-target Docker deployment monorepo.",
    topology: "fixed",
    nodes: [
      {
        nodeId: "web",
        defaultName: "web",
        defaultPath: "apps/web",
        dependencyBindings: {
          "@ykdz/reference-vike-db": "db",
          "@ykdz/reference-vike-deployment": "deployment",
          "@ykdz/reference-vike-migrations": "migrations",
        },
        referencePackage: {
          sourceDir: "references/vike-web",
          packageName: "@ykdz/reference-vike-web",
          role: "runtime-service",
          publishable: false,
          environment: (context) => ({
            ...browserTestDevcontainerMeta(context),
            ...frontendVscodeMeta,
          }),
        },
      },
      {
        nodeId: "db",
        defaultName: "db",
        defaultPath: "packages/db",
        dependencyBindings: {
          "@ykdz/reference-vike-deployment": "deployment",
        },
        referencePackage: {
          sourceDir: "references/vike-db",
          packageName: "@ykdz/reference-vike-db",
          role: "node-library",
          publishable: false,
          environment: {
            dependabot: {
              npmGroups: {
                drizzle: {
                  patterns: ["drizzle-*", "drizzle-orm"],
                },
              },
            },
          },
        },
      },
      {
        nodeId: "migrations",
        defaultName: "migrations",
        defaultPath: "packages/migrations",
        dependencyBindings: {
          "@ykdz/reference-vike-db": "db",
        },
        referencePackage: {
          sourceDir: "references/vike-migrations",
          packageName: "@ykdz/reference-vike-migrations",
          role: "node-library",
          publishable: false,
        },
      },
      {
        nodeId: "deployment",
        defaultName: "deployment",
        defaultPath: "packages/deployment",
        dependencyBindings: {
          "@ykdz/reference-vike-db": "db",
          "@ykdz/reference-vike-migrations": "migrations",
          "@ykdz/reference-vike-web": "web",
        },
        referencePackage: {
          sourceDir: "references/vike-deployment",
          packageName: "@ykdz/reference-vike-deployment",
          role: "native-package",
          publishable: false,
          environment: {
            devcontainer: {
              layers: [
                {
                  id: "shellcheck",
                  dockerfileSourcePath:
                    "resources/devcontainer/shellcheck.Dockerfile",
                },
              ],
            },
            dependabot: {
              updates: [
                {
                  packageEcosystem: "docker",
                  directory: "/packages/deployment",
                  interval: "weekly",
                },
              ],
            },
          },
        },
      },
    ],
  }),
];
