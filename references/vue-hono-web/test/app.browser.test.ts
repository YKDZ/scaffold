import { afterEach, expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";

import App from "../src/App.vue";

afterEach(() => {
  vi.restoreAllMocks();
});

it("displays the API health status", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ status: "ok" }),
  );
  const screen = await render(App);
  await expect.element(screen.getByText("API 状态：正常")).toBeVisible();
});
