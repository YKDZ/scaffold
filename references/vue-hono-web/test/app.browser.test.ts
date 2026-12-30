import { afterEach, expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";

import App from "../src/App.vue";

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([
  ["ok", "运行正常"],
  ["degraded", "服务异常"],
])("displays the health response %s", async (status, message) => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ status }));
  const screen = await render(App);
  await expect.element(screen.getByRole("status")).toHaveTextContent(message);
});

it("shows a failed check and lets the user retry", async () => {
  vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ status: "ok" }));
  const screen = await render(App);
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("检查失败");
  await screen.getByRole("button", { name: "详情" }).click();
  await expect.element(screen.getByText(/稍后重试/)).toBeVisible();
  await screen.getByRole("button", { name: "重新检查" }).click();
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("运行正常");
  await expect.element(screen.getByText("响应时间")).toBeVisible();
});
