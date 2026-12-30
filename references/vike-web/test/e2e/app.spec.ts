import { expect, test } from "./fixtures.ts";

test("renders the Vike home page and serves health status", async ({
  page,
  request,
}) => {
  const health = await request.get("/api/health");
  expect(health.status()).toBe(200);
  expect(await health.json()).toEqual({ ok: true, service: "vike-app" });

  const telefuncFile = "/pages/index/+Page.telefunc.ts";
  const malformedJson = await request.post("/_telefunc", {
    headers: { "content-type": "application/json" },
    data: "{not-json",
  });
  expect(malformedJson.status()).toBe(400);
  expect(await malformedJson.text()).toBe("Malformed Telefunc Request");

  const invalidType = await request.post("/_telefunc", {
    headers: { "x-telefunc-request": "txt" },
    data: JSON.stringify({
      file: telefuncFile,
      name: "onAddTodo",
      args: [42],
    }),
  });
  expect(invalidType.status()).toBe(422);
  expect(await invalidType.text()).toBe("Shield Validation Error");

  const invalidEmpty = await request.post("/_telefunc", {
    headers: { "x-telefunc-request": "txt" },
    data: JSON.stringify({
      file: telefuncFile,
      name: "onAddTodo",
      args: ["   "],
    }),
  });
  expect(invalidEmpty.status()).toBe(500);
  expect(await invalidEmpty.text()).toBe("Internal Server Error");

  const todosBeforeWrite = await request.post("/_telefunc", {
    headers: { "x-telefunc-request": "txt" },
    data: JSON.stringify({
      file: telefuncFile,
      name: "onLoadTodos",
      args: [],
    }),
  });
  expect(todosBeforeWrite.status()).toBe(200);
  expect(await todosBeforeWrite.json()).toMatchObject({ ret: [] });

  const todoTitle = `Write generated project E2E test ${Date.now()}`;

  // Vike can retain background browser requests after its interactive page is
  // ready; the visible UI assertions below are the actual readiness contract.
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "待办清单" })).toBeVisible();

  await expect(page.getByText("暂无待办")).toBeVisible();
  const input = page.getByRole("textbox", { name: "待办内容" });
  await page.getByText("待办内容", { exact: true }).click();
  await expect(input).toBeFocused();
  await input.fill(todoTitle);
  await input.press("Enter");
  await expect(page.getByText(todoTitle)).toBeVisible();
  await expect(input).toHaveValue("");
});
