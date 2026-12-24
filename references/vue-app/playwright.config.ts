import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./test/e2e",
  use: {
    trace: "retain-on-failure",
  },
  reporter: [["list"], ["html"]],
  webServer: {
    // Bind port 0 so Vite lets the OS allocate a free port without pre-probing races.
    command: "pnpm run preview --host 127.0.0.1 --port 0 --strictPort",
    reuseExistingServer: false,
    wait: {
      stdout: /Local:\s+(?<PLAYWRIGHT_WEB_URL>http:\/\/127\.0\.0\.1:\d+)/,
    },
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
