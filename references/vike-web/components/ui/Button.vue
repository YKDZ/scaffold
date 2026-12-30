<script setup lang="ts">
const variants = {
  primary: "bg-primary text-primary-foreground enabled:hover:bg-primary/85",
  secondary:
    "border border-border bg-card text-card-foreground enabled:hover:bg-muted",
  ghost:
    "text-primary enabled:hover:bg-accent enabled:hover:text-accent-foreground",
};

const {
  type = "button",
  variant = "primary",
  size = "md",
} = defineProps<{
  type?: "button" | "submit" | "reset";
  variant?: keyof typeof variants;
  size?: "sm" | "md";
}>();
</script>

<template>
  <button
    :type
    class="inline-flex shrink-0 items-center justify-center gap-2 rounded-none text-sm font-medium whitespace-nowrap transition-colors enabled:cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45"
    :class="[variants[variant], size === 'sm' ? 'h-9 px-3' : 'h-11 px-6']"
  >
    <slot />
  </button>
</template>
