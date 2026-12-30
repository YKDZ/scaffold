<script setup lang="ts">
import {
  CollapsibleContent,
  CollapsibleRoot,
  CollapsibleTrigger,
} from "reka-ui";
import { onMounted, ref } from "vue";

import { getHealth } from "#/api";

import Button from "./components/ui/Button.vue";

const checking = ref(true);
const status = ref<string>();
const elapsed = ref<number>();
const checkedAt = ref("");

async function checkHealth() {
  checking.value = true;
  const start = performance.now();
  try {
    const health = await getHealth();
    elapsed.value = Math.round(performance.now() - start);
    status.value = health.status;
  } catch {
    status.value = undefined;
    elapsed.value = undefined;
  } finally {
    checkedAt.value = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    checking.value = false;
  }
}

onMounted(checkHealth);
</script>

<template>
  <main class="mx-auto max-w-3xl px-6 py-16 sm:px-10 sm:py-32">
    <header
      class="flex items-center justify-between border-b border-foreground pb-6"
    >
      <h1 class="text-3xl font-semibold sm:text-4xl">服务状态</h1>
      <Button
        variant="ghost"
        size="sm"
        class="-mr-3"
        :disabled="checking"
        @click="checkHealth"
      >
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
        重新检查
      </Button>
    </header>
    <CollapsibleRoot class="border-b border-border">
      <div class="flex items-center justify-between gap-2 py-8">
        <p
          role="status"
          class="flex items-center gap-3 text-xl font-medium sm:text-2xl"
        >
          <svg
            v-if="!checking && status === 'ok'"
            aria-hidden="true"
            class="size-6"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
          >
            <path d="m3 12 6 6L21 6" />
          </svg>
          <span v-if="checking">正在检查…</span>
          <span v-else-if="status === 'ok'">运行正常</span>
          <span v-else-if="status === undefined" class="text-destructive"
            >检查失败</span
          >
          <span v-else class="text-destructive">服务异常</span>
        </p>
        <CollapsibleTrigger as-child>
          <Button variant="secondary" size="sm" class="group">
            详情
            <svg
              aria-hidden="true"
              class="size-4 group-aria-expanded:rotate-180"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.4"
            >
              <path d="m3 6 5 5 5-5" />
            </svg>
          </Button>
        </CollapsibleTrigger>
      </div>
      <CollapsibleContent v-if="!checking" class="border-t border-border py-5">
        <dl class="grid gap-3 text-sm tabular-nums">
          <div class="flex justify-between">
            <dt class="text-muted-foreground">检查时间</dt>
            <dd>{{ checkedAt }}</dd>
          </div>
          <div v-if="elapsed !== undefined" class="flex justify-between">
            <dt class="text-muted-foreground">响应时间</dt>
            <dd>{{ elapsed }} 毫秒</dd>
          </div>
        </dl>
        <p v-if="elapsed === undefined" class="mt-3 text-sm text-destructive">
          未能获取服务状态，请稍后重试。
        </p>
      </CollapsibleContent>
    </CollapsibleRoot>
  </main>
</template>
