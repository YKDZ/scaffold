import lintConfiguration from "@ykdz/tooling-config/oxlint";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [lintConfiguration],
  options: { typeAware: true },
  overrides: [
    {
      files: ["references/**"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: [
                  "@boringparts/template",
                  "@boringparts/template/*",
                  "@ykdz/presets",
                  "@ykdz/presets/*",
                  "@ykdz/scaffold",
                  "@ykdz/scaffold/*",
                  "@ykdz/tooling-config",
                  "@ykdz/tooling-config/*",
                ],
                message:
                  "Reference packages must not import generator or author-repository packages.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["packages/presets/src/**"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "node:fs",
                message:
                  "Keep preset definitions and hooks free of host filesystem access.",
              },
              {
                name: "node:fs/promises",
                message:
                  "Keep preset definitions and hooks free of host filesystem access.",
              },
              {
                name: "node:child_process",
                message:
                  "Keep preset definitions and hooks free of child process execution.",
              },
              {
                name: "fs",
                message:
                  "Keep preset definitions and hooks free of host filesystem access.",
              },
              {
                name: "fs/promises",
                message:
                  "Keep preset definitions and hooks free of host filesystem access.",
              },
              {
                name: "child_process",
                message:
                  "Keep preset definitions and hooks free of child process execution.",
              },
            ],
          },
        ],
      },
    },
  ],
});
