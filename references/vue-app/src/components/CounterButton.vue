<script setup lang="ts">
import {
  TooltipContent,
  TooltipPortal,
  TooltipRoot,
  TooltipTrigger,
} from "reka-ui";

import { useCounterStore } from "../stores/counter.ts";
import Button from "./ui/Button.vue";

const counter = useCounterStore();
</script>

<template>
  <TooltipRoot>
    <TooltipTrigger as-child>
      <Button class="min-w-24" @click="counter.increment()"
        ><span class="text-lg tabular-nums">+1</span></Button
      >
    </TooltipTrigger>
    <TooltipPortal>
      <TooltipContent
        side="bottom"
        :side-offset="8"
        :collision-padding="12"
        class="border border-border bg-card px-3 py-2 text-sm text-card-foreground"
      >
        每次加一，刷新页面后归零
      </TooltipContent>
    </TooltipPortal>
  </TooltipRoot>
</template>
