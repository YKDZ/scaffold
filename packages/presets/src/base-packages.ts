import type { SingletonPackage, WorkspaceRoot } from "@boringparts/template";

/** Declarative handle to the target monorepo workspace root shell. */
export const workspaceRoot: WorkspaceRoot = {
  sourceDir: "references/workspace-root",
  packageName: "@ykdz/reference-workspace-root",
  resources: [
    { sourcePath: "resources/gitignore", targetPath: ".gitignore" },
    {
      sourcePath: "resources/agent-instructions.md",
      targetPath: "AGENTS.md",
    },
    {
      sourcePath: "resources/github/check.yml",
      targetPath: ".github/workflows/check.yml",
    },
  ],
  publicationResources: [
    {
      sourcePath: "resources/publication/config.json",
      targetPath: ".changeset/config.json",
    },
    {
      sourcePath: "resources/publication/release.yml",
      targetPath: ".github/workflows/release.yml",
    },
  ],
  devcontainerBase: {
    dockerfileSourcePath: "resources/environment/base.Dockerfile",
    templateSourcePath:
      "resources/environment/devcontainer/workspace-template.json",
  },
  environment: {
    devcontainer: {
      layers: [
        {
          id: "github-cli",
          dockerfileSourcePath:
            "resources/environment/devcontainer/github-cli.Dockerfile",
        },
      ],
      mounts: [
        {
          type: "volume",
          source: "${devcontainerId}-pnpm-store",
          target: "/pnpm/store",
        },
      ],
    },
    vscode: {
      extensions: ["oxc.oxc-vscode"],
      settings: {
        "editor.codeActionsOnSave": {
          "source.format.oxc": "always",
          "source.fixAll.oxc": "always",
        },
        "editor.defaultFormatter": "oxc.oxc-vscode",
        "editor.formatOnPaste": true,
        "editor.formatOnSave": true,
        "editor.formatOnSaveMode": "file",
        "oxc.configPath": "./oxlint.config.ts",
        "oxc.enable": true,
        "oxc.fmt.configPath": "./oxfmt.config.ts",
      },
    },
    dependabot: {
      updates: [
        {
          packageEcosystem: "devcontainers",
          directory: "/",
          interval: "weekly",
        },
        {
          packageEcosystem: "npm",
          directory: "/",
          interval: "weekly",
          ignore: [
            {
              dependencyName: "@types/node",
              updateTypes: ["version-update:semver-major"],
            },
            {
              dependencyName: "pnpm",
              updateTypes: [
                "version-update:semver-major",
                "version-update:semver-minor",
                "version-update:semver-patch",
              ],
            },
          ],
        },
        {
          packageEcosystem: "github-actions",
          directory: "/",
          interval: "weekly",
        },
        {
          packageEcosystem: "docker",
          directory: "/.devcontainer",
          interval: "weekly",
        },
      ],
    },
  },
};

/** Declarative singleton subpackages instantiated once per generated workspace. */
export const singletonPackages: readonly SingletonPackage[] = [
  {
    nodeId: "tooling-config",
    defaultName: "tooling-config",
    defaultPath: "packages/tooling-config",
    singleton: true,
    referencePackage: {
      sourceDir: "references/tooling-config",
      packageName: "@ykdz/reference-tooling-config",
      role: "shared-library",
      publishable: false,
    },
  },
];
