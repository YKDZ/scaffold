import { createPinia } from "pinia";
import { expect, it } from "vitest";
import { render } from "vitest-browser-vue";

import App from "../src/App.vue";
import Input from "../src/components/ui/Input.vue";

it("renders the app and updates the local counter", async () => {
  const screen = await render(App, { global: { plugins: [createPinia()] } });
  const count = screen.getByRole("status");
  const reset = screen.getByRole("button", { name: "归零" });
  await expect.element(count).toHaveTextContent("0次");
  await expect.element(reset).toBeDisabled();
  await screen.getByRole("button", { name: "+1" }).click();
  await expect.element(count).toHaveTextContent("1次");
  await reset.click();
  await expect.element(count).toHaveTextContent("0次");
});

it("supports a standalone input with a label and two-way binding", async () => {
  const screen = await render(Input, {
    attrs: { "aria-label": "搜索" },
    props: { modelValue: "初始值" },
  });
  const input = screen.getByRole("textbox", { name: "搜索" });
  await expect.element(input).toHaveValue("初始值");
  await input.fill("新内容");
  expect(screen.emitted("update:modelValue")).toEqual([["新内容"]]);
  await screen.rerender({ modelValue: "" });
  await expect.element(input).toHaveValue("");
});

it("keeps the initial value editable without a bound model", async () => {
  const screen = await render(Input, {
    attrs: { "aria-label": "标题", value: "草稿" },
  });
  const input = screen.getByRole("textbox", { name: "标题" });
  await expect.element(input).toHaveValue("草稿");
  await input.fill("新标题");
  await expect.element(input).toHaveValue("新标题");
});
