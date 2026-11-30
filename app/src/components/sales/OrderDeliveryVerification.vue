<script lang="ts">
type DeliveryQuantity = { orderItemId: string; quantity: number }
type DeliveryReport = { recordedAt: string; items: DeliveryQuantity[] }

export type DeliveryVerification = {
  dispatch: DeliveryReport | null
  customer: DeliveryReport | null
}
</script>

<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import AccessibleDialog from '@/components/AccessibleDialog.vue'
import { api } from '@/lib/api'

type OrderLine = {
  orderItemId?: string
  productName: string
  unit: string
  quantity: number
}

const props = defineProps<{
  orderId: string
  reference?: string
  items: OrderLine[]
  verification: DeliveryVerification
  canRecord: boolean
}>()
const emit = defineEmits<{ recorded: [verification: DeliveryVerification] }>()
const { d, t } = useI18n()
const heading = ref<HTMLElement | null>(null)
const editorOpen = ref(false)
const saving = ref(false)
const error = ref<string | null>(null)
const draft = ref<Record<string, number | string>>({})
const maxQuantity = 2_147_483_647

const lines = computed(() => props.items.filter(
  (item): item is OrderLine & { orderItemId: string } => Boolean(item.orderItemId),
))
const hasLineIds = computed(() => lines.value.length > 0 && lines.value.length === props.items.length)
const canOpenEditor = computed(() =>
  props.canRecord && hasLineIds.value && !props.verification.dispatch,
)
const dispatchQuantities = computed(() => quantities(props.verification.dispatch))
const customerQuantities = computed(() => quantities(props.verification.customer))

function quantities(report: DeliveryReport | null) {
  return new Map(report?.items.map(item => [item.orderItemId, item.quantity]))
}

const comparison = computed(() => {
  const { dispatch, customer } = props.verification
  if (!dispatch && !customer) return 'waitingBoth'
  if (!dispatch) return 'waitingDispatch'
  if (!customer) return 'waitingCustomer'
  if (lines.value.some(item =>
    dispatchQuantities.value.get(item.orderItemId) !== customerQuantities.value.get(item.orderItemId),
  )) return 'different'
  if (lines.value.some(item => dispatchQuantities.value.get(item.orderItemId) !== item.quantity)) {
    return 'matchWithDifference'
  }
  return 'match'
})

function openEditor() {
  draft.value = Object.fromEntries(lines.value.map(item => [item.orderItemId, item.quantity]))
  error.value = null
  editorOpen.value = true
}

function closeEditor() {
  if (!saving.value) editorOpen.value = false
}

async function saveHandoff() {
  if (saving.value || !canOpenEditor.value) return
  error.value = null
  const items: DeliveryQuantity[] = []
  for (const { orderItemId } of lines.value) {
    const quantity = draft.value[orderItemId]
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 0 || quantity > maxQuantity) {
      error.value = t('sales.deliveryVerification.invalidQuantity')
      return
    }
    items.push({ orderItemId, quantity })
  }
  saving.value = true
  try {
    const result = await api<{ deliveryVerification: DeliveryVerification }>(
      `/api/sales/${props.orderId}/delivery-handoff`,
      { method: 'POST', body: JSON.stringify({ items }) },
    )
    emit('recorded', result.deliveryVerification)
    editorOpen.value = false
    await nextTick()
    heading.value?.focus({ preventScroll: true })
  } catch (err) {
    error.value = err instanceof Error ? err.message : t('sales.deliveryVerification.saveFailed')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <section v-if="hasLineIds" class="mt-4 border-t border-(--os-border) pt-4" :aria-labelledby="`delivery-verification-${orderId}`">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h3 :id="`delivery-verification-${orderId}`" ref="heading" class="font-semibold" tabindex="-1">
        {{ t('sales.deliveryVerification.title') }}
      </h3>
      <button
        v-if="canOpenEditor"
        type="button"
        class="rounded-lg bg-farm-green/20 px-3 py-1.5 text-xs font-semibold text-farm-green hover:bg-farm-green/30"
        @click="openEditor"
      >
        {{ t('sales.deliveryVerification.recordDispatch') }}
      </button>
    </div>
    <p
      role="status"
      class="mt-1 text-sm font-medium"
      :class="{
        'text-farm-green': comparison === 'match',
        'text-amber-400': comparison === 'different' || comparison === 'matchWithDifference',
        'text-os-fg-muted': comparison.startsWith('waiting'),
      }"
    >
      {{ t(`sales.deliveryVerification.${comparison}`) }}
    </p>

    <div class="mt-2 overflow-x-auto">
      <table class="w-full text-left text-xs">
        <thead class="text-os-fg-muted">
          <tr>
            <th scope="col" class="py-2 pr-2 align-top">{{ t('sales.deliveryVerification.item') }}</th>
            <th scope="col" class="py-2 px-2 text-right align-top">{{ t('sales.deliveryVerification.ordered') }}</th>
            <th scope="col" class="py-2 px-2 text-right align-top">
              {{ t('sales.deliveryVerification.dispatch') }}
              <time
                v-if="verification.dispatch"
                :datetime="verification.dispatch.recordedAt"
                class="block font-normal"
              >
                {{ d(new Date(verification.dispatch.recordedAt), { dateStyle: 'medium', timeStyle: 'short' }) }}
              </time>
            </th>
            <th scope="col" class="py-2 pl-2 text-right align-top">
              {{ t('sales.deliveryVerification.customer') }}
              <time
                v-if="verification.customer"
                :datetime="verification.customer.recordedAt"
                class="block font-normal"
              >
                {{ d(new Date(verification.customer.recordedAt), { dateStyle: 'medium', timeStyle: 'short' }) }}
              </time>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in lines" :key="item.orderItemId" class="border-t border-(--os-border)">
            <th scope="row" class="py-2 pr-2 font-normal">
              {{ item.productName }} <span class="text-os-fg-muted">({{ item.unit }})</span>
            </th>
            <td class="py-2 px-2 text-right tabular-nums">{{ item.quantity }}</td>
            <td class="py-2 px-2 text-right tabular-nums">{{ dispatchQuantities.get(item.orderItemId) ?? '—' }}</td>
            <td class="py-2 pl-2 text-right tabular-nums">{{ customerQuantities.get(item.orderItemId) ?? '—' }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <AccessibleDialog
      :open="editorOpen"
      :title-id="`dispatch-handoff-${orderId}`"
      :close-label="t('sales.close')"
      :close-on-backdrop="false"
      variant="editor"
      @close="closeEditor"
    >
      <form class="space-y-5 p-5 sm:p-6" @submit.prevent="saveHandoff">
        <header class="flex items-start justify-between gap-4">
          <div>
            <h2 :id="`dispatch-handoff-${orderId}`" class="text-xl font-bold" tabindex="-1" autofocus>
              {{ t('sales.deliveryVerification.recordDispatch') }}
            </h2>
            <p v-if="reference" class="mt-1 font-mono text-sm text-os-fg-muted">{{ reference }}</p>
          </div>
          <button
            type="button"
            class="rounded-lg border border-(--os-border) px-3 py-1.5 text-sm disabled:opacity-50"
            :disabled="saving"
            @click="closeEditor"
          >
            {{ t('sales.close') }}
          </button>
        </header>
        <p class="text-sm text-os-fg-muted">{{ t('sales.deliveryVerification.handoffHelp') }}</p>
        <div class="divide-y divide-(--os-border)">
          <label
            v-for="item in lines"
            :key="item.orderItemId"
            class="flex items-center justify-between gap-3 py-3"
          >
            <span>
              <span class="block font-medium">{{ item.productName }}</span>
              <span class="text-sm text-os-fg-muted">
                {{ t('sales.deliveryVerification.orderedQuantity', { quantity: item.quantity, unit: item.unit }) }}
              </span>
            </span>
            <input
              v-model.number="draft[item.orderItemId]"
              type="number"
              min="0"
              :max="maxQuantity"
              step="1"
              required
              :disabled="saving"
              class="w-28 rounded-lg border border-(--os-border) bg-(--os-shell-muted) px-3 py-2 text-right"
            />
          </label>
        </div>
        <p v-if="error" role="alert" class="text-sm text-red-400">{{ error }}</p>
        <button
          type="submit"
          class="rounded-lg bg-farm-green px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
          :disabled="saving"
        >
          {{ t(saving ? 'sales.deliveryVerification.saving' : 'sales.deliveryVerification.saveHandoff') }}
        </button>
      </form>
    </AccessibleDialog>
  </section>
</template>
