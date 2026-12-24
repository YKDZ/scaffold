import type {
  WorkspaceEnvironment,
  WorkspaceEnvironmentContext,
} from "@boringparts/template";

/** Shared VS Code extension set for Vue + Tailwind + Vitest frontend packages. */
export const frontendVscodeMeta: WorkspaceEnvironment = {
  vscode: {
    extensions: ["Vue.volar", "bradlc.vscode-tailwindcss", "vitest.explorer"],
  },
};

/**
 * Builds the Playwright browser-test devcontainer layer, build arg, and Dependabot
 * group for a frontend reference package that owns `resources/devcontainer/browser-test.Dockerfile`.
 */
export function browserTestDevcontainerMeta(
  context: WorkspaceEnvironmentContext,
): WorkspaceEnvironment {
  const playwrightVersion =
    context.workspacePolicy?.catalog["@playwright/test"];
  if (typeof playwrightVersion !== "string" || playwrightVersion.length === 0) {
    throw new Error('Workspace policy catalog must define "@playwright/test"');
  }

  return {
    devcontainer: {
      layers: [
        {
          id: "browser-test",
          dockerfileSourcePath:
            "resources/devcontainer/browser-test.Dockerfile",
        },
      ],
      buildArgs: {
        PLAYWRIGHT_CLI_PACKAGE: `@playwright/test@${playwrightVersion}`,
      },
    },
    dependabot: {
      npmGroups: {
        playwright: {
          patterns: ["@playwright/test", "playwright"],
        },
      },
    },
  };
}
