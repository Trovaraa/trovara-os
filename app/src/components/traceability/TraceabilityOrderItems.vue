<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import type { TraceabilityOrderItem } from './types'

defineProps<{ items: TraceabilityOrderItem[] }>()
const { n } = useI18n()
</script>

<template>
  <ul role="list" class="divide-y divide-slate-700/60 text-sm">
    <li
      v-for="(item, index) in items"
      :key="index"
      class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-1.5"
    >
      <span class="min-w-0 wrap-anywhere font-medium text-slate-200">{{ item.name }}</span>
      <span class="min-w-0 wrap-anywhere tabular-nums text-slate-300">{{ n(item.quantity) }} {{ item.unit }}</span>
    </li>
  </ul>
</template>
