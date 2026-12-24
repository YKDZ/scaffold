import { expect, test } from "@playwright/test";

test("renders the Vike home page and serves health status", async ({
  page,
  request,
}) => {
  const health = await request.get("/api/health");
  expect(health.status()).toBe(200);
  expect(await health.json()).toEqual({ ok: true, service: "vike-app" });

  const todoTitle = `Write generated project E2E test ${Date.now()}`;

  // Vike can retain background browser requests after its interactive page is
  // ready; the visible UI assertions below are the actual readiness contract.
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(
    page.getByRole("heading", { name: "全栈 Vike 应用" }),
  ).toBeVisible();

  await page.getByPlaceholder("添加一条数据库待办").fill(todoTitle);
  await page.getByRole("button", { name: "添加" }).click();
  await expect(page.getByText(todoTitle)).toBeVisible();
});
