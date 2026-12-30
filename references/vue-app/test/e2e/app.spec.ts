import { expect, test } from "./fixtures.ts";

test("renders and updates the counter", async ({ page }) => {
  await page.goto("/");

  await expect(page.getByRole("heading", { name: "计数器" })).toBeVisible();
  const counterButton = page.getByRole("button", { name: "+1" });

  await expect(counterButton).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(counterButton).toBeFocused();
  await expect(counterButton).toHaveAccessibleDescription(
    "每次加一，刷新页面后归零",
  );
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip")).toBeHidden();
  await expect(counterButton).toBeFocused();
  await counterButton.hover();
  await expect(counterButton).toHaveAccessibleDescription(
    "每次加一，刷新页面后归零",
  );
  await counterButton.click();
  const count = page.getByRole("status");
  await expect(count).toHaveText("1次");
  await counterButton.press("Space");
  await expect(count).toHaveText("2次");
});
