<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import AccessibleDialog from '@/components/AccessibleDialog.vue'

type BasketProduct = {
  id: string
  name: string
  sku: string
  unit: string
  active: boolean
  familyBasketQuantity?: number
}

const props = defineProps<{
  products: BasketProduct[]
  loading: boolean
  disabled: boolean
  canManage: boolean
  saveQuantity: (productId: string, quantity: number) => Promise<void>
}>()

const { t } = useI18n()
const open = ref(false)
const drafts = reactive<Record<string, number | ''>>({})
const savingId = ref<string | null>(null)
const changeStatus = ref<{ id: string; message: string; failed: boolean } | null>(null)
const included = computed(() => props.products.filter(product => (product.familyBasketQuantity ?? 0) > 0))
const editable = computed(() => props.products.filter(product => product.active || (product.familyBasketQuantity ?? 0) > 0))
const affectedByInactive = computed(() => included.value.some(product => !product.active))

function draftQuantity(product: BasketProduct) {
  return drafts[product.id] ?? product.familyBasketQuantity ?? 0
}

function editQuantity(product: BasketProduct, event: Event) {
  const input = event.target as HTMLInputElement
  drafts[product.id] = input.value === '' ? '' : input.valueAsNumber
  if (changeStatus.value?.id === product.id) changeStatus.value = null
}

function closeEditor() {
  if (savingId.value) return
  open.value = false
}

async function saveProduct(product: BasketProduct) {
  if (!props.canManage || props.disabled || savingId.value) return
  const quantity = product.active ? draftQuantity(product) : 0
  if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 0 || quantity > 100) {
    changeStatus.value = { id: product.id, message: t('products.familyBasketInvalidQuantity'), failed: true }
    return
  }
  if (quantity === (product.familyBasketQuantity ?? 0)) return

  savingId.value = product.id
  changeStatus.value = null
  try {
    await props.saveQuantity(product.id, quantity)
    delete drafts[product.id]
    changeStatus.value = {
      id: product.id, message: t('products.familyBasketSaved', { name: product.name }), failed: false,
    }
  } catch (error) {
    changeStatus.value = {
      id: product.id,
      message: error instanceof Error ? error.message : t('products.saveFailed'),
      failed: true,
    }
  } finally {
    savingId.value = null
  }
}
</script>

<template>
  <section class="mt-6 rounded-xl border border-slate-800 bg-slate-900 p-4 sm:p-5" aria-labelledby="family-basket-heading">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h3 id="family-basket-heading" class="font-bold text-os-fg">{{ t('products.familyBasketTitle') }}</h3>
        <p class="mt-1 text-sm text-slate-400">{{ t('products.familyBasketDescription') }}</p>
      </div>
      <button
        v-if="canManage"
        type="button"
        class="min-h-11 rounded-lg bg-farm-green/20 px-4 py-2 text-sm font-semibold text-farm-green hover:bg-farm-green/30 disabled:opacity-40"
        :disabled="loading || disabled || !editable.length"
        @click="open = true"
      >
        {{ t('products.familyBasketManage') }}
      </button>
    </div>
    <ul v-if="included.length" class="mt-4 flex flex-wrap gap-2">
      <li v-for="product in included" :key="product.id" class="min-w-0 rounded-lg border border-slate-700 bg-slate-950/60 px-3 py-1.5 text-sm">
        <span class="break-words text-slate-200">{{ product.name }}</span>
        <span class="text-slate-400"> · {{ product.familyBasketQuantity }} {{ product.unit }}</span>
        <span v-if="!product.active" class="ml-1 text-amber-300">{{ t('products.inactive') }}</span>
      </li>
    </ul>
    <p v-else-if="!loading" class="mt-3 text-sm text-slate-500">{{ t('products.familyBasketEmpty') }}</p>
    <p v-if="affectedByInactive" class="mt-3 text-sm text-amber-300">{{ t('products.familyBasketInactive') }}</p>
  </section>

  <AccessibleDialog
    :open="open && canManage"
    title-id="family-basket-editor-title"
    :close-label="t('common.close')"
    variant="editor"
    :close-on-backdrop="false"
    @close="closeEditor"
  >
    <div class="mx-auto w-full max-w-2xl p-5 sm:p-8">
      <header class="flex items-center justify-between gap-3">
        <h2 id="family-basket-editor-title" class="text-xl font-black">{{ t('products.familyBasketManage') }}</h2>
        <button type="button" class="min-h-11 rounded-lg bg-slate-800 px-3 py-2 text-sm font-semibold hover:bg-slate-700 disabled:opacity-40" :disabled="Boolean(savingId)" @click="closeEditor">
          {{ t('common.close') }}
        </button>
      </header>
      <p class="mt-2 text-sm text-slate-400">{{ t('products.familyBasketEditorHint') }}</p>
      <ul class="mt-5 divide-y divide-slate-800">
        <li v-for="product in editable" :key="product.id" class="py-3">
          <form class="flex flex-wrap items-center justify-between gap-3" @submit.prevent="saveProduct(product)">
            <div class="min-w-0">
              <p class="break-words text-sm font-semibold text-os-fg">{{ product.name }}</p>
              <p class="mt-0.5 text-xs text-slate-400">
                {{ product.sku }}<span v-if="!product.active"> · {{ t('products.inactive') }}</span>
              </p>
            </div>
            <div class="flex items-center gap-2">
              <template v-if="product.active">
                <input
                  :value="draftQuantity(product)"
                  :aria-label="t('products.familyBasketQuantityFor', { name: product.name })"
                  type="number"
                  min="0"
                  max="100"
                  step="1"
                  required
                  class="min-h-11 w-20 rounded-lg border border-slate-700 bg-slate-950 px-2 text-sm text-white"
                  :disabled="disabled || Boolean(savingId)"
                  @input="editQuantity(product, $event)"
                />
                <span class="text-xs text-slate-400">{{ product.unit }}</span>
              </template>
              <button
                type="submit"
                class="min-h-11 rounded-lg bg-farm-green/20 px-3 text-sm font-semibold text-farm-green hover:bg-farm-green/30 disabled:opacity-40"
                :disabled="disabled || Boolean(savingId) || (product.active && draftQuantity(product) === (product.familyBasketQuantity ?? 0))"
                :aria-label="t(product.active ? 'products.familyBasketSaveFor' : 'products.familyBasketRemoveFor', { name: product.name })"
              >
                {{ t(savingId === product.id ? 'products.saving' : product.active ? 'products.save' : 'products.familyBasketRemove') }}
              </button>
            </div>
          </form>
          <p
            v-if="changeStatus?.id === product.id && changeStatus.failed"
            role="alert"
            class="mt-2 text-sm text-red-300"
          >{{ changeStatus.message }}</p>
        </li>
      </ul>
      <p v-if="changeStatus && !changeStatus.failed" role="status" class="mt-3 text-sm text-farm-green">{{ changeStatus.message }}</p>
    </div>
  </AccessibleDialog>
</template>
