<script setup lang="ts">
import {
  FieldControl,
  FieldRoot,
  Primitive,
  injectFieldRootContext,
} from "reka-ui";

defineOptions({ inheritAttrs: false });
const model = defineModel<string>();
const Root = injectFieldRootContext(null) ? Primitive : FieldRoot;
</script>

<template>
  <Root as-child>
    <FieldControl
      v-bind="model === undefined ? $attrs : { ...$attrs, modelValue: model }"
      @update:model-value="model = $event"
      class="h-11 w-full min-w-0 rounded-none border border-input bg-card px-3 text-card-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:outline-destructive"
    />
  </Root>
</template>
