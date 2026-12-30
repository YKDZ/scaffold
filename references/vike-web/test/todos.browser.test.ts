import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";

import { onAddTodo, onLoadTodos } from "../pages/index/+Page.telefunc.ts";
import Page from "../pages/index/+Page.vue";

vi.mock("../pages/index/+Page.telefunc.ts", () => ({
  onLoadTodos: vi.fn(),
  onAddTodo: vi.fn(),
}));

it("loads todos and refreshes the list after adding one", async () => {
  vi.mocked(onLoadTodos)
    .mockResolvedValueOnce([])
    .mockResolvedValue([
      {
        id: 1,
        title: "Finish todo",
        completed: false,
        createdAt: "2026-10-22",
      },
    ]);
  const screen = await render(Page);
  const input = screen.getByRole("textbox", { name: "待办内容" });
  const submit = screen.getByRole("button", { name: "添加", exact: true });
  await input.fill("   ");
  await expect.element(submit).toBeDisabled();
  await input.fill("  Finish todo  ");
  await submit.click();
  await expect.element(screen.getByText("Finish todo")).toBeVisible();
  await expect.element(input).toHaveValue("");
  expect(onAddTodo).toHaveBeenCalledTimes(1);
  expect(onAddTodo).toHaveBeenCalledWith("Finish todo");
});

it("allows retrying after loading fails", async () => {
  vi.mocked(onLoadTodos)
    .mockRejectedValueOnce(new Error("Database unavailable"))
    .mockResolvedValue([]);
  const screen = await render(Page);
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("未能读取清单，请稍后刷新。");
  await screen.getByRole("button", { name: "刷新" }).click();
  await expect.element(screen.getByText("暂无待办")).toBeVisible();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

it("keeps the draft when adding a todo fails", async () => {
  vi.mocked(onLoadTodos).mockResolvedValue([]);
  vi.mocked(onAddTodo).mockRejectedValueOnce(new Error("Database unavailable"));
  const screen = await render(Page);
  const input = screen.getByRole("textbox", { name: "待办内容" });
  await input.fill("Keep this draft");
  await screen.getByRole("button", { name: "添加", exact: true }).click();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("未能添加待办，请稍后重试。");
  await expect.element(input).toHaveValue("Keep this draft");
});
