<script setup lang="ts">
import { FieldLabel, FieldRoot } from "reka-ui";
import { onMounted, ref } from "vue";

import Button from "#/components/ui/Button.vue";
import Input from "#/components/ui/Input.vue";

import { onAddTodo, onLoadTodos } from "./+Page.telefunc";

const title = ref("");
const todos = ref<Awaited<ReturnType<typeof onLoadTodos>>>();
const error = ref<string | undefined>();

async function refreshTodos() {
  error.value = undefined;

  try {
    todos.value = await onLoadTodos();
  } catch {
    error.value = "未能读取清单，请稍后刷新。";
  }
}

async function submitTodo() {
  const nextTitle = title.value.trim();
  if (nextTitle.length === 0) {
    return;
  }

  try {
    await onAddTodo(nextTitle);
  } catch {
    error.value = "未能添加待办，请稍后重试。";
    return;
  }
  title.value = "";
  await refreshTodos();
}

onMounted(() => {
  void refreshTodos();
});
</script>

<template>
  <header
    class="flex items-center justify-between border-b border-foreground pb-6"
  >
    <h1 class="text-3xl font-semibold sm:text-4xl">待办清单</h1>
    <Button variant="ghost" size="sm" class="-mr-3" @click="refreshTodos">
      <svg
        aria-hidden="true"
        class="size-4"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.4"
      >
        <path
          d="M14 2v4h-4M2 14v-4h4M2.4 6a6 6 0 0 1 11.2 0M13.6 10a6 6 0 0 1-11.2 0"
        />
      </svg>
      刷新
    </Button>
  </header>
  <form class="mt-8 flex items-end gap-3" @submit.prevent="submitTodo">
    <FieldRoot name="title" class="grid min-w-0 flex-1 gap-2">
      <FieldLabel class="text-sm text-muted-foreground">待办内容</FieldLabel>
      <Input v-model="title" />
    </FieldRoot>
    <Button type="submit" :disabled="!title.trim()">添加</Button>
  </form>

  <p v-if="error" role="alert" class="mt-3 text-sm text-destructive">
    {{ error }}
  </p>

  <ol
    v-if="todos?.length"
    class="mt-8 divide-y divide-border border-y border-border"
  >
    <li
      v-for="(todo, index) in todos"
      :key="todo.id"
      class="flex items-baseline gap-5 py-5 wrap-anywhere"
    >
      <span
        class="min-w-6 shrink-0 text-sm text-muted-foreground tabular-nums"
        aria-hidden="true"
        >{{ String(index + 1).padStart(2, "0") }}</span
      >
      <span class="min-w-0">{{ todo.title }}</span>
    </li>
  </ol>
  <p
    v-else-if="todos"
    class="mt-8 border-t border-border pt-5 text-sm text-muted-foreground"
  >
    暂无待办
  </p>
</template>
