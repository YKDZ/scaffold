<script setup lang="ts">
import { TooltipProvider } from "reka-ui";

import CounterButton from "./components/CounterButton.vue";
import Button from "./components/ui/Button.vue";
import { useCounterStore } from "./stores/counter.ts";

const counter = useCounterStore();
</script>

<template>
  <main class="mx-auto max-w-3xl px-6 py-16 sm:px-10 sm:py-32">
    <header
      class="flex items-center justify-between border-b border-foreground pb-6"
    >
      <h1 class="text-3xl font-semibold sm:text-4xl">计数器</h1>
      <Button
        variant="ghost"
        size="sm"
        class="-mr-3"
        :disabled="counter.count === 0"
        @click="counter.reset()"
      >
        <svg
          aria-hidden="true"
          class="size-4"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
        >
          <path d="M2 2v4h4M2.4 6A6 6 0 1 1 2 10" />
        </svg>
        归零
      </Button>
    </header>
    <div
      class="flex flex-wrap items-center justify-between gap-6 border-b border-border py-10"
    >
      <output class="flex min-w-0 items-baseline gap-3">
        <span
          class="min-w-0 text-7xl leading-none font-medium tracking-tight tabular-nums wrap-anywhere sm:text-8xl"
          >{{ counter.count }}</span
        >
        <span class="text-muted-foreground">次</span>
      </output>
      <TooltipProvider>
        <CounterButton />
      </TooltipProvider>
    </div>
  </main>
</template>
