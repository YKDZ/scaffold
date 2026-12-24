import { defineConfig, devices } from "@playwright/test";

const externalReadinessTimeoutMs = 30_000;

function externalBaseUrl(): string | undefined {
  const configured = process.env.PLAYWRIGHT_EXTERNAL_BASE_URL;
  if (configured === undefined || configured.length === 0) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    throw new Error(
      `PLAYWRIGHT_EXTERNAL_BASE_URL must be an http(s) URL, received: ${configured}`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `PLAYWRIGHT_EXTERNAL_BASE_URL must use http or https, received: ${configured}`,
    );
  }
  return configured;
}

async function awaitExternalService(baseUrl: string): Promise<void> {
  const deadline = Date.now() + externalReadinessTimeoutMs;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(baseUrl, {
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) {
        return;
      }
    } catch {
      // The externally managed service may still be starting.
    }

    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  throw new Error(
    `External Playwright service at ${baseUrl} was not ready within ${externalReadinessTimeoutMs}ms`,
  );
}

const externalServiceUrl = externalBaseUrl();
const usesExternalService = externalServiceUrl !== undefined;
const outputDir =
  process.env.PLAYWRIGHT_OUTPUT_DIR ??
  (usesExternalService ? "test-results/deployment" : "test-results/e2e");
const reportDir =
  process.env.PLAYWRIGHT_REPORT_DIR ??
  (usesExternalService
    ? "playwright-report/deployment"
    : "playwright-report/e2e");

if (externalServiceUrl !== undefined) {
  await awaitExternalService(externalServiceUrl);
}

export default defineConfig({
  testDir: "./test/e2e",
  timeout: 60_000,
  outputDir,
  use: {
    ...(externalServiceUrl === undefined
      ? {}
      : { baseURL: externalServiceUrl }),
    trace: "retain-on-failure",
  },
  reporter: [
    ["list"],
    [
      "html",
      {
        outputFolder: reportDir,
        open: "never",
      },
    ],
  ],
  ...(externalServiceUrl === undefined
    ? {
        webServer: {
          command: "node dist/server/index.mjs",
          // Bind port 0 so srvx lets the OS allocate a free port without pre-probing races,
          // and clear TEST because srvx suppresses "Listening on:" when TEST is truthy.
          env: { PORT: "0", TEST: "" },
          reuseExistingServer: false,
          timeout: 60_000,
          wait: {
            stdout:
              /Listening on:\s+(?<PLAYWRIGHT_WEB_URL>http:\/\/(?:localhost|127\.0\.0\.1):\d+)/,
          },
        },
      }
    : {}),
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
