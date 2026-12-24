import { expect, test } from "./fixtures.ts";

test("renders the web app and calls the API", async ({
  page,
  request,
  webUrl,
}) => {
  const health = await request.get(`${webUrl}/api/health`);
  expect(health.status()).toBe(200);
  expect(await health.json()).toEqual({ status: "ok" });

  const missing = await request.get(`${webUrl}/api/missing`);
  expect(missing.status()).toBe(404);
  expect(await missing.text()).toBe("404 Not Found");

  const wrongMethod = await request.post(`${webUrl}/api/health`);
  expect(wrongMethod.status()).toBe(404);
  expect(await wrongMethod.text()).toBe("404 Not Found");

  await page.goto(webUrl);

  await expect(
    page.getByRole("heading", { name: "Vue 和 Hono 工作区" }),
  ).toBeVisible();
  await expect(page.getByText("API 状态：正常")).toBeVisible();
});
