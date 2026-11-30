<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import AccessibleDialog from '@/components/AccessibleDialog.vue'
import AppLayout from '@/components/AppLayout.vue'
import CollapsibleSection from '@/components/CollapsibleSection.vue'
import FamilyBasketSettings from '@/components/FamilyBasketSettings.vue'
import ShopDeliverySettings from '@/components/ShopDeliverySettings.vue'
import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth'

const { t } = useI18n()
const auth = useAuthStore()
const canManage = computed(() => auth.hasPermission('products.manage'))
const canRemove = computed(() => auth.hasPermission('products.delete'))

type Product = {
  id: string
  sku: string
  name: string
  unit: string
  priceKobo: number
  currency: string
  description?: string | null
  category: string
  provenance: 'trovara_grown' | 'trovara_sourced'
  familyBasketQuantity: number
  active: boolean
  sortOrder: number
  inventoryItemId?: string | null
  inventorySku?: string | null
  inventoryQuantity?: number | null
  inventoryUnit?: string | null
}

type InventoryOption = {
  id: string
  sku: string
  name: string
  quantity: number
  unit: string
  productId?: string | null
}

const UNIT_OPTIONS = ['kg', 'tonne', 'crate', 'tray', 'bag', 'bunch', 'piece', 'pack', 'bird', 'litre', 'unit']

const products = ref<Product[]>([])
const inventoryOptions = ref<InventoryOption[]>([])
const loading = ref(true)
const error = ref<string | null>(null)

const newName = ref('')
const newSku = ref('')
const newUnit = ref('unit')
const newPriceNaira = ref<number | ''>('')
const newProvenance = ref<'trovara_grown' | 'trovara_sourced'>('trovara_grown')
const newCategory = ref('fresh_from_trovara')
const newFamilyBasketQuantity = ref(0)
const creating = ref(false)

const editing = ref<Product | null>(null)
const editName = ref('')
const editSku = ref('')
const editUnit = ref('unit')
const editPriceNaira = ref<number | ''>('')
const editActive = ref(true)
const editProvenance = ref<'trovara_grown' | 'trovara_sourced'>('trovara_grown')
const editCategory = ref('fresh_from_trovara')
const editFamilyBasketQuantity = ref(0)
const editInventoryItemId = ref('')
const savingEdit = ref(false)
const editError = ref<string | null>(null)
const savingBasket = ref(false)
const removing = ref(false)
const productWriteBusy = computed(() => creating.value || savingEdit.value || savingBasket.value || removing.value)

function nairaToKobo(naira: number | ''): number {
  if (naira === '' || Number.isNaN(Number(naira))) return 0
  return Math.round(Number(naira) * 100)
}

function priceLabel(p: Product): string {
  if (p.priceKobo <= 0) return t('products.priceOnRequest')
  return new Intl.NumberFormat('en-NG', { style: 'currency', currency: p.currency }).format(
    p.priceKobo / 100,
  )
}

async function load() {
  loading.value = true
  error.value = null
  try {
    const [productData, inventoryData] = await Promise.all([
      api<{ products: Product[] }>('/api/products'),
      api<{ items: InventoryOption[] }>('/api/inventory'),
    ])
    products.value = productData.products
    inventoryOptions.value = inventoryData.items ?? []
  } catch (e) {
    error.value = e instanceof Error ? e.message : t('products.loadFailed')
  } finally {
    loading.value = false
  }
}

onMounted(load)

async function createProduct() {
  if (!canManage.value || productWriteBusy.value || !newName.value.trim()) return
  creating.value = true
  error.value = null
  try {
    await api('/api/products', {
      method: 'POST',
      body: JSON.stringify({
        sku: newSku.value.trim().toUpperCase(),
        name: newName.value.trim(),
        unit: newUnit.value.trim() || 'unit',
        priceKobo: nairaToKobo(newPriceNaira.value),
        provenance: newProvenance.value,
        category: newCategory.value,
        familyBasketQuantity: newFamilyBasketQuantity.value,
        sortOrder: products.value.length + 1,
      }),
    })
    newName.value = ''
    newSku.value = ''
    newUnit.value = 'unit'
    newPriceNaira.value = ''
    newProvenance.value = 'trovara_grown'
    newCategory.value = 'fresh_from_trovara'
    newFamilyBasketQuantity.value = 0
    await load()
  } catch (e) {
    error.value = e instanceof Error ? e.message : t('products.addFailed')
  } finally {
    creating.value = false
  }
}

function openEdit(p: Product) {
  if (!canManage.value || productWriteBusy.value) return
  editing.value = p
  editError.value = null
  editName.value = p.name
  editSku.value = p.sku
  editUnit.value = p.unit
  editPriceNaira.value = p.priceKobo > 0 ? p.priceKobo / 100 : ''
  editActive.value = p.active
  editProvenance.value = p.provenance
  editCategory.value = p.category
  editFamilyBasketQuantity.value = p.familyBasketQuantity ?? 0
  editInventoryItemId.value = p.inventoryItemId ?? ''
}

function inventoryChoicesFor(product: Product) {
  return inventoryOptions.value.filter(
    (item) => !item.productId || item.productId === product.id || item.id === product.inventoryItemId,
  )
}

function cancelEdit() {
  if (savingEdit.value) return
  editing.value = null
}

async function saveEdit() {
  const product = editing.value
  if (!product || !canManage.value || productWriteBusy.value) return
  savingEdit.value = true
  editError.value = null
  try {
    await api(`/api/products/${product.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        sku: editSku.value.trim().toUpperCase(),
        name: editName.value.trim(),
        unit: editUnit.value.trim() || 'unit',
        priceKobo: nairaToKobo(editPriceNaira.value),
        active: editActive.value,
        provenance: editProvenance.value,
        category: editCategory.value,
        ...(editFamilyBasketQuantity.value !== (product.familyBasketQuantity ?? 0)
          ? { familyBasketQuantity: editFamilyBasketQuantity.value }
          : {}),
        inventoryItemId: editInventoryItemId.value || null,
      }),
    })
    editing.value = null
    await load()
  } catch (e) {
    editError.value = e instanceof Error ? e.message : t('products.saveFailed')
  } finally {
    savingEdit.value = false
  }
}

async function saveBasketQuantity(productId: string, quantity: number) {
  if (!canManage.value || loading.value || productWriteBusy.value || editing.value) {
    throw new Error(t('products.saveFailed'))
  }
  savingBasket.value = true
  try {
    const { product } = await api<{ product: Product }>(`/api/products/${productId}`, {
      method: 'PATCH',
      body: JSON.stringify({ familyBasketQuantity: quantity }),
    })
    products.value = products.value.map(row => row.id === productId ? { ...row, ...product } : row)
  } finally {
    savingBasket.value = false
  }
}

async function deactivate(p: Product) {
  if (!canRemove.value || productWriteBusy.value) return
  removing.value = true
  error.value = null
  try {
    await api(`/api/products/${p.id}`, { method: 'DELETE' })
    await load()
  } catch (e) {
    error.value = e instanceof Error ? e.message : t('products.removeFailed')
  } finally {
    removing.value = false
  }
}
</script>

<template>
  <AppLayout>
    <div>
      <h2 class="text-2xl font-black text-os-fg">{{ t('products.title') }}</h2>
      <p class="text-slate-400 text-sm mt-1">
        {{ t('products.subtitle') }}
      </p>
    </div>

    <p v-if="error" class="mt-4 text-sm text-red-300">{{ error }}</p>

    <FamilyBasketSettings
      :products="products"
      :loading="loading"
      :disabled="productWriteBusy || Boolean(editing)"
      :can-manage="canManage"
      :save-quantity="saveBasketQuantity"
    />

    <!-- Add product -->
    <CollapsibleSection
      class="mt-6"
      :title="t('products.addProduct')"
      :default-open="false"
      test-id="products-create-section"
    >
      <div class="grid gap-3 sm:grid-cols-[1fr_2fr_1fr_1fr_auto]">
        <input
          v-model="newSku"
          aria-label="SKU"
          placeholder="SKU"
          maxlength="40"
          class="bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white uppercase"
        />
        <input
          v-model="newName"
          :aria-label="t('products.productNamePlaceholder')"
          :placeholder="t('products.productNamePlaceholder')"
          class="bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white"
        />
        <input
          v-model="newUnit"
          :aria-label="t('products.unit')"
          list="product-unit-options"
          :placeholder="t('products.unit')"
          maxlength="40"
          class="bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white"
          :title="t('products.unitHint')"
        />
        <input
          v-model.number="newPriceNaira"
          :aria-label="t('products.price')"
          type="number"
          min="0"
          step="0.01"
          :placeholder="t('products.price')"
          class="bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white"
        />
        <button
          :disabled="productWriteBusy || !newName.trim() || !newSku.trim()"
          class="px-4 py-2 rounded-lg bg-farm-green/20 text-farm-green text-sm font-semibold hover:bg-farm-green/30 disabled:opacity-40"
          @click="createProduct"
        >
          {{ creating ? t('products.adding') : t('products.add') }}
        </button>
      </div>
      <div class="mt-3 grid gap-3 sm:grid-cols-3">
        <label class="block">
          <span class="text-xs text-slate-400">{{ t('products.provenance') }}</span>
          <select
            v-model="newProvenance"
            class="mt-1 w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white"
          >
            <option value="trovara_grown">{{ t('products.trovaraGrown') }}</option>
            <option value="trovara_sourced">{{ t('products.trovaraSourced') }}</option>
          </select>
        </label>
        <label class="block">
          <span class="text-xs text-slate-400">{{ t('products.category') }}</span>
          <input
            v-model="newCategory"
            class="mt-1 w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white"
          />
        </label>
        <label class="block">
          <span class="text-xs text-slate-400">{{ t('products.familyBasketQuantity') }}</span>
          <input
            v-model.number="newFamilyBasketQuantity"
            type="number"
            min="0"
            max="100"
            step="1"
            class="mt-1 w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white"
          />
          <span class="mt-1 block text-[11px] text-slate-500">{{ t('products.familyBasketHint') }}</span>
        </label>
      </div>
    </CollapsibleSection>

    <ShopDeliverySettings />

    <div v-if="loading" class="mt-8 text-slate-400">{{ t('products.loading') }}</div>

    <div v-else-if="!products.length" class="mt-8 text-slate-500 text-sm">
      {{ t('products.empty') }}
    </div>

    <div v-else class="mt-6 space-y-3">
      <div
        v-for="p in products"
        :key="p.id"
        class="bg-slate-900 border border-slate-800 rounded-xl p-4 flex items-center justify-between gap-4"
        :class="{ 'opacity-50': !p.active }"
      >
        <div class="min-w-0">
          <p class="font-semibold text-white truncate">
            {{ p.name }}
            <span v-if="!p.active" class="text-xs text-slate-500">{{ t('products.inactive') }}</span>
          </p>
          <p class="mt-0.5 font-mono text-[11px] uppercase tracking-wide text-farm-green">{{ p.sku }}</p>
          <p class="text-xs text-slate-400 mt-0.5">
            {{ priceLabel(p) }} <span class="text-slate-600">/ {{ p.unit }}</span>
          </p>
          <p class="mt-1 text-[11px] font-semibold uppercase tracking-wide text-amber-300">
            {{ p.provenance === 'trovara_sourced' ? t('products.trovaraSourced') : t('products.trovaraGrown') }}
          </p>
          <p v-if="p.familyBasketQuantity > 0" class="mt-1 text-[11px] text-farm-green">
            {{ t('products.familyBasketIncluded', { quantity: p.familyBasketQuantity, unit: p.unit }) }}
          </p>
          <p class="text-[11px] mt-1" :class="p.inventoryItemId ? 'text-farm-green' : 'text-slate-600'">
            <template v-if="p.inventoryItemId">
              {{
                t('products.stockLinked', {
                  sku: p.inventorySku,
                  qty: p.inventoryQuantity,
                  unit: p.inventoryUnit,
                })
              }}
            </template>
            <template v-else>{{ t('products.stockUnlinked') }}</template>
          </p>
        </div>
        <div class="flex gap-2 shrink-0">
          <button
            class="text-xs px-3 py-1.5 rounded-lg bg-slate-800 text-slate-200 hover:bg-slate-700"
            :disabled="productWriteBusy"
            @click="openEdit(p)"
          >
            {{ t('products.edit') }}
          </button>
          <button
            v-if="p.active && canRemove"
            class="text-xs px-3 py-1.5 rounded-lg bg-red-900/40 text-red-300 hover:bg-red-900/60"
            :disabled="productWriteBusy"
            @click="deactivate(p)"
          >
            {{ t('products.remove') }}
          </button>
        </div>
      </div>
    </div>

    <!-- Edit modal -->
    <AccessibleDialog
      :open="Boolean(editing)"
      title-id="product-editor-title"
      :close-label="t('common.close')"
      variant="editor"
      :close-on-backdrop="false"
      @close="cancelEdit"
    >
      <form v-if="editing" class="mx-auto w-full max-w-2xl p-5 sm:p-8" @submit.prevent="saveEdit">
        <header class="flex items-center justify-between gap-3">
          <h2 id="product-editor-title" class="text-xl font-black">{{ t('products.editProduct') }}</h2>
          <button
            type="button"
            class="min-h-11 rounded-lg bg-slate-800 px-3 py-2 text-sm font-semibold hover:bg-slate-700"
            :disabled="savingEdit"
            @click="cancelEdit"
          >{{ t('common.close') }}</button>
        </header>
        <fieldset class="mt-5 grid gap-4 sm:grid-cols-2" :disabled="savingEdit">
          <label class="block">
            <span class="text-xs text-slate-400">SKU</span>
            <input
              v-model="editSku"
              maxlength="40"
              class="mt-1 w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white uppercase"
            />
          </label>
          <label class="block">
            <span class="text-xs text-slate-400">{{ t('products.name') }}</span>
            <input
              v-model="editName"
              autofocus
              class="mt-1 w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white"
            />
          </label>
          <label class="block">
            <span class="text-xs text-slate-400">{{ t('products.unit') }}</span>
            <input
              v-model="editUnit"
              list="product-unit-options"
              maxlength="40"
              class="mt-1 w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white"
            />
            <span class="mt-1 block text-[11px] text-slate-500">{{ t('products.unitHint') }}</span>
          </label>
          <label class="block">
            <span class="text-xs text-slate-400">{{ t('products.priceEdit') }}</span>
            <input
              v-model.number="editPriceNaira"
              type="number"
              min="0"
              step="0.01"
              class="mt-1 w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white"
            />
          </label>
          <label class="block">
            <span class="text-xs text-slate-400">{{ t('products.provenance') }}</span>
            <select
              v-model="editProvenance"
              class="mt-1 w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white"
            >
              <option value="trovara_grown">{{ t('products.trovaraGrown') }}</option>
              <option value="trovara_sourced">{{ t('products.trovaraSourced') }}</option>
            </select>
          </label>
          <label class="block">
            <span class="text-xs text-slate-400">{{ t('products.category') }}</span>
            <input
              v-model="editCategory"
              class="mt-1 w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white"
            />
          </label>
          <label class="block">
            <span class="text-xs text-slate-400">{{ t('products.familyBasketQuantity') }}</span>
            <input
              v-model.number="editFamilyBasketQuantity"
              type="number"
              min="0"
              max="100"
              step="1"
              required
              class="mt-1 w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white"
            />
            <span class="mt-1 block text-[11px] text-slate-500">{{ t('products.familyBasketHint') }}</span>
          </label>
          <label class="flex items-center gap-2 text-sm text-slate-300">
            <input v-model="editActive" type="checkbox" class="rounded-sm" />
            {{ t('products.activeShown') }}
          </label>
          <label class="block sm:col-span-2">
            <span class="text-xs text-slate-400">{{ t('products.stockLink') }}</span>
            <select
              v-model="editInventoryItemId"
              class="mt-1 w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white"
            >
              <option value="">{{ t('products.stockLinkNone') }}</option>
              <option
                v-for="item in inventoryChoicesFor(editing)"
                :key="item.id"
                :value="item.id"
              >
                {{ item.sku }} · {{ item.name }} ({{ item.quantity }} {{ item.unit }})
              </option>
            </select>
          </label>
        </fieldset>
        <p v-if="editError" role="alert" class="mt-4 text-sm text-red-300">{{ editError }}</p>
        <div class="mt-6 flex justify-end gap-2">
          <button
            type="button"
            class="px-4 py-2 rounded-lg bg-slate-800 text-slate-200 text-sm hover:bg-slate-700"
            :disabled="savingEdit"
            @click="cancelEdit"
          >
            {{ t('products.cancel') }}
          </button>
          <button
            type="submit"
            :disabled="savingEdit || !editName.trim() || !editSku.trim()"
            class="px-4 py-2 rounded-lg bg-farm-green/20 text-farm-green text-sm font-semibold hover:bg-farm-green/30 disabled:opacity-40"
          >
            {{ savingEdit ? t('products.saving') : t('products.save') }}
          </button>
        </div>
      </form>
    </AccessibleDialog>

    <datalist id="product-unit-options">
      <option v-for="u in UNIT_OPTIONS" :key="u" :value="u" />
    </datalist>
  </AppLayout>
</template>
