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

  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(webUrl);

  await expect(page.getByRole("heading", { name: "服务状态" })).toBeVisible();
  await expect(page.getByText("运行正常")).toBeVisible();

  const trigger = page.getByRole("button", { name: "详情" });
  const details = page.getByText(/^\d+ 毫秒$/);
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(details).toBeHidden();
  await trigger.press("Enter");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(details).toBeVisible();
  await trigger.press("Space");
  await expect(details).toBeHidden();
  await expect(trigger).toBeFocused();

  const body = page.locator("body");
  const lightBackground = await body.evaluate(
    (el) => getComputedStyle(el).backgroundColor,
  );
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(body).not.toHaveCSS("background-color", lightBackground);
});
