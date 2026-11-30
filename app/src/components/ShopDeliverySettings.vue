<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import AccessibleDialog from '@/components/AccessibleDialog.vue'
import CollapsibleSection from '@/components/CollapsibleSection.vue'
import { api } from '@/lib/api'

type DeliverySlot = {
  id: string
  label: string
  dayOfWeek: number
  startTime: string
  endTime: string
  cutoffHours: number
  active: boolean
  sortOrder: number
}

type DeliveryArea = {
  id: string
  label: string
  state: string | null
  location: string | null
  deliveryFeeKobo: number
  slotCapacity: number
  active: boolean
}

type WindowEditor = Omit<DeliverySlot, 'id' | 'cutoffHours' | 'sortOrder'> & {
  kind: 'window'
  id: string | null
  cutoffHours: number | ''
  sortOrder: number | ''
}

type AreaEditor = Pick<DeliveryArea, 'id' | 'label' | 'active'> & {
  kind: 'area'
  isNew: boolean
  requiresGeography: boolean
  state: string
  location: string
  feeNaira: string
  slotCapacity: number | ''
}

const { t } = useI18n()
const areasPath = '/api/products/delivery-areas'
const windowsPath = '/api/products/delivery-slots'
const maxInteger = 2_147_483_647
const geographyMaxLength = 49
const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/
const fieldClass = 'mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white'
const buttonClass = 'rounded-lg bg-slate-800 px-3 py-2 text-sm font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-40'
const primaryButtonClass = 'rounded-lg bg-farm-green/20 px-4 py-2 text-sm font-semibold text-farm-green hover:bg-farm-green/30 disabled:opacity-40'
const currency = new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN' })

const areas = ref<DeliveryArea[]>([])
const slots = ref<DeliverySlot[]>([])
const loadingAreas = ref(false)
const loadingSlots = ref(false)
const areaLoadError = ref('')
const slotLoadError = ref('')
const areaStatus = ref('')
const slotStatus = ref('')
const slotActionError = ref('')
const togglingSlot = ref(false)
const editor = ref<AreaEditor | WindowEditor | null>(null)
const saving = ref(false)
const saveError = ref('')

const sortedSlots = computed(() => [...slots.value].sort((a, b) =>
  a.sortOrder - b.sortOrder || a.dayOfWeek - b.dayOfWeek,
))
const sortedAreas = computed(() => [...areas.value].sort((a, b) =>
  a.label.localeCompare(b.label) || a.id.localeCompare(b.id),
))
const dayNames = computed(() => [
  t('products.sunday'), t('products.monday'), t('products.tuesday'), t('products.wednesday'),
  t('products.thursday'), t('products.friday'), t('products.saturday'),
])
const editorTitle = computed(() => {
  if (editor.value?.kind === 'area') return t(editor.value.isNew ? 'products.addDeliveryArea' : 'products.editDeliveryArea')
  return t(editor.value?.id ? 'products.editDeliveryWindow' : 'products.addDeliveryDay')
})

async function loadAreas() {
  loadingAreas.value = true
  areaLoadError.value = ''
  try {
    areas.value = (await api<{ deliveryAreas: DeliveryArea[] }>(areasPath)).deliveryAreas
  } catch {
    areaLoadError.value = t('products.deliveryAreasLoadFailed')
  } finally {
    loadingAreas.value = false
  }
}

async function loadSlots() {
  loadingSlots.value = true
  slotLoadError.value = ''
  try {
    slots.value = (await api<{ deliverySlots: DeliverySlot[] }>(windowsPath)).deliverySlots
  } catch {
    slotLoadError.value = t('products.deliveryWindowsLoadFailed')
  } finally {
    loadingSlots.value = false
  }
}

onMounted(() => {
  void loadAreas()
  void loadSlots()
})

function editArea(area?: DeliveryArea) {
  areaStatus.value = ''
  saveError.value = ''
  editor.value = {
    kind: 'area',
    isNew: !area,
    requiresGeography: !area || Boolean(area.state || area.location),
    id: area?.id ?? crypto.randomUUID(),
    label: area?.label ?? '',
    state: area?.state ?? '',
    location: area?.location ?? '',
    feeNaira: area ? (area.deliveryFeeKobo / 100).toFixed(2) : '',
    slotCapacity: area?.slotCapacity ?? '',
    active: area?.active ?? true,
  }
}

function editSlot(slot?: DeliverySlot) {
  slotStatus.value = ''
  slotActionError.value = ''
  saveError.value = ''
  editor.value = {
    kind: 'window',
    id: slot?.id ?? null,
    label: slot?.label ?? '',
    dayOfWeek: slot?.dayOfWeek ?? 6,
    startTime: slot?.startTime ?? '09:00',
    endTime: slot?.endTime ?? '13:00',
    cutoffHours: slot?.cutoffHours ?? 24,
    sortOrder: slot?.sortOrder ?? Math.min(maxInteger, Math.max(0, ...slots.value.map(row => row.sortOrder)) + 1),
    active: slot?.active ?? true,
  }
}

function closeEditor() {
  if (saving.value) return
  editor.value = null
  saveError.value = ''
}

function parseFee(value: string) {
  const decimal = value.trim().replace(',', '.')
  if (!/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(decimal)) return null
  const [naira, fraction = ''] = decimal.split('.')
  const kobo = Number(naira) * 100 + Number(fraction.padEnd(2, '0'))
  return kobo <= maxInteger ? kobo : null
}

function validInteger(value: number | '', min: number, max = maxInteger): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

function upsert<T extends { id: string }>(rows: T[], saved: T) {
  return rows.some(row => row.id === saved.id)
    ? rows.map(row => row.id === saved.id ? saved : row)
    : [...rows, saved]
}

async function saveArea(form: AreaEditor) {
  const state = form.state.trim()
  const location = form.location.trim()
  const fee = parseFee(form.feeNaira)
  const geographyRequired = form.requiresGeography || Boolean(state || location)
  if (geographyRequired && (
    !state || !location || state.length > geographyMaxLength || location.length > geographyMaxLength
  )) throw new Error(t('products.deliveryGeographyInvalid'))
  if (fee === null) throw new Error(t('products.deliveryFeeInvalid'))
  if (!validInteger(form.slotCapacity, 1)) throw new Error(t('products.deliveryCapacityInvalid'))
  const body = {
    ...(geographyRequired ? { state, location } : {}),
    deliveryFeeKobo: fee,
    slotCapacity: form.slotCapacity,
    active: form.active,
  }
  const { deliveryArea } = await api<{ deliveryArea: DeliveryArea }>(form.isNew ? areasPath : `${areasPath}/${encodeURIComponent(form.id)}`, {
    method: form.isNew ? 'POST' : 'PATCH',
    body: JSON.stringify(form.isNew ? { id: form.id, ...body } : body),
  })
  areas.value = upsert(areas.value, deliveryArea)
  areaStatus.value = t('products.deliveryAreaSaved')
}

async function saveSlot(form: WindowEditor) {
  const label = form.label.trim()
  if (label.length < 2 || label.length > 100) throw new Error(t('products.deliveryWindowNameInvalid'))
  if (!timePattern.test(form.startTime) || !timePattern.test(form.endTime) || form.startTime >= form.endTime) {
    throw new Error(t('products.deliveryTimeInvalid'))
  }
  if (!validInteger(form.cutoffHours, 0, 336)) throw new Error(t('products.deliveryCutoffInvalid'))
  if (!validInteger(form.sortOrder, 0)) throw new Error(t('products.deliverySortInvalid'))
  const { deliverySlot } = await api<{ deliverySlot: DeliverySlot }>(form.id ? `${windowsPath}/${encodeURIComponent(form.id)}` : windowsPath, {
    method: form.id ? 'PATCH' : 'POST',
    body: JSON.stringify({
      label, dayOfWeek: form.dayOfWeek, startTime: form.startTime, endTime: form.endTime,
      cutoffHours: form.cutoffHours, sortOrder: form.sortOrder, active: form.active,
    }),
  })
  slots.value = upsert(slots.value, deliverySlot)
  slotStatus.value = t('products.deliveryWindowSaved')
}

async function toggleSlot(slot: DeliverySlot) {
  if (togglingSlot.value) return
  togglingSlot.value = true
  slotStatus.value = ''
  slotActionError.value = ''
  try {
    const { deliverySlot } = await api<{ deliverySlot: DeliverySlot }>(`${windowsPath}/${encodeURIComponent(slot.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ active: !slot.active }),
    })
    slots.value = upsert(slots.value, deliverySlot)
    slotStatus.value = t('products.deliveryWindowSaved')
  } catch (error) {
    slotActionError.value = error instanceof Error ? error.message : t('products.deliverySaveFailed')
  } finally {
    togglingSlot.value = false
  }
}

async function saveEditor() {
  const form = editor.value
  if (!form || saving.value) return
  saving.value = true
  saveError.value = ''
  try {
    if (form.kind === 'area') await saveArea(form)
    else await saveSlot(form)
    editor.value = null
  } catch (error) {
    saveError.value = error instanceof Error ? error.message : t(form.kind === 'area' ? 'products.deliveryAreaSaveFailed' : 'products.deliverySaveFailed')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <CollapsibleSection class="mt-4" :title="t('products.deliveryDays')" :default-open="false" test-id="products-delivery-section">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <p class="text-sm text-slate-400">{{ t('products.deliveryDaysHint') }}</p>
      <button type="button" :class="primaryButtonClass" :disabled="loadingSlots || togglingSlot || Boolean(slotLoadError)" @click="editSlot()">{{ t('products.addDeliveryDay') }}</button>
    </div>
    <p v-if="slotStatus" role="status" class="mt-3 text-sm text-farm-green">{{ slotStatus }}</p>
    <p v-if="slotActionError" role="alert" class="mt-3 text-sm text-red-300">{{ slotActionError }}</p>
    <p v-if="loadingSlots" role="status" class="mt-3 text-sm text-slate-400">{{ t('common.loading') }}</p>
    <div v-else-if="slotLoadError" class="mt-3 space-y-2">
      <p role="alert" class="text-sm text-red-300">{{ slotLoadError }}</p>
      <button type="button" :class="buttonClass" @click="loadSlots">{{ t('common.retry') }}</button>
    </div>
    <ul v-else-if="sortedSlots.length" class="mt-4 grid gap-2 sm:grid-cols-2">
      <li v-for="slot in sortedSlots" :key="slot.id" class="flex items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950/60 p-3">
        <div class="min-w-0">
          <p class="break-words font-semibold text-white">
            {{ slot.label }}
            <span v-if="!slot.active" class="text-xs text-slate-400">{{ t('products.inactive') }}</span>
          </p>
          <p class="mt-1 text-xs text-slate-400">
            {{ dayNames[slot.dayOfWeek] }} · {{ slot.startTime }}–{{ slot.endTime }} WAT ·
            {{ t('products.deliveryCutoffSummary', { hours: slot.cutoffHours }) }}
          </p>
        </div>
        <div class="flex shrink-0 flex-wrap gap-2">
          <button type="button" :class="buttonClass" :disabled="togglingSlot" :aria-label="t('products.editDeliverySetting', { name: slot.label })" @click="editSlot(slot)">{{ t('products.editDeliveryAction') }}</button>
          <button type="button" :class="buttonClass" :disabled="togglingSlot" @click="toggleSlot(slot)">{{ t(slot.active ? 'products.disable' : 'products.enable') }}</button>
        </div>
      </li>
    </ul>
    <p v-else class="mt-3 text-sm text-slate-400">{{ t('products.noDeliveryWindows') }}</p>
  </CollapsibleSection>

  <CollapsibleSection class="mt-4" :title="t('products.deliveryAreas')" :default-open="false" test-id="products-delivery-areas-section">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <p class="text-sm text-slate-400">{{ t('products.deliveryAreasHint') }}</p>
      <button type="button" :class="primaryButtonClass" :disabled="loadingAreas || Boolean(areaLoadError)" @click="editArea()">{{ t('products.addDeliveryArea') }}</button>
    </div>
    <p v-if="areaStatus" role="status" class="mt-3 text-sm text-farm-green">{{ areaStatus }}</p>
    <p v-if="loadingAreas" role="status" class="mt-3 text-sm text-slate-400">{{ t('common.loading') }}</p>
    <div v-else-if="areaLoadError" class="mt-3 space-y-2">
      <p role="alert" class="text-sm text-red-300">{{ areaLoadError }}</p>
      <button type="button" :class="buttonClass" @click="loadAreas">{{ t('common.retry') }}</button>
    </div>
    <ul v-else-if="sortedAreas.length" class="mt-4 grid gap-2 sm:grid-cols-2">
      <li v-for="area in sortedAreas" :key="area.id" class="flex items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950/60 p-3">
        <div class="min-w-0">
          <p class="break-words font-semibold text-white">
            {{ area.label }}
            <span v-if="!area.active" class="text-xs text-slate-400">{{ t('products.inactive') }}</span>
          </p>
          <p class="mt-1 text-xs text-slate-400">
            {{ t('products.deliveryFeeEstimate', { fee: currency.format(area.deliveryFeeKobo / 100) }) }} · {{ t('products.deliveryCapacitySummary', { count: area.slotCapacity }) }}
          </p>
        </div>
        <button type="button" :class="buttonClass" :aria-label="t('products.editDeliverySetting', { name: area.label })" @click="editArea(area)">{{ t('products.editDeliveryAction') }}</button>
      </li>
    </ul>
    <p v-else class="mt-3 text-sm text-slate-400">{{ t('products.noDeliveryAreas') }}</p>
  </CollapsibleSection>

  <AccessibleDialog :open="Boolean(editor)" title-id="shop-delivery-editor-title" :close-label="t('common.close')" variant="editor" :close-on-backdrop="false" @close="closeEditor">
    <form v-if="editor" class="mx-auto w-full max-w-2xl p-5 sm:p-8" @submit.prevent="saveEditor">
      <header class="flex items-center justify-between gap-3">
        <h2 id="shop-delivery-editor-title" class="text-xl font-black">{{ editorTitle }}</h2>
        <button type="button" :class="buttonClass" :disabled="saving" @click="closeEditor">{{ t('common.close') }}</button>
      </header>
      <p v-if="editor.kind === 'area' && !editor.isNew && !editor.requiresGeography" class="mt-2 break-words text-sm text-slate-400">{{ editor.label }}</p>
      <fieldset :disabled="saving" class="mt-5 grid gap-4 sm:grid-cols-2">
        <template v-if="editor.kind === 'area'">
          <label class="block">
            <span class="text-sm font-semibold">{{ t('products.deliveryState') }}</span>
            <input v-model="editor.state" :required="editor.requiresGeography" autofocus placeholder="Lagos" :maxlength="geographyMaxLength" :class="fieldClass" />
          </label>
          <label class="block">
            <span class="text-sm font-semibold">{{ t('products.deliveryLocation') }}</span>
            <input v-model="editor.location" :required="editor.requiresGeography" placeholder="Ikeja" :maxlength="geographyMaxLength" :class="fieldClass" />
          </label>
          <label class="block">
            <span class="text-sm font-semibold">{{ t('products.deliveryFee') }}</span>
            <input v-model="editor.feeNaira" required inputmode="decimal" maxlength="16" :class="fieldClass" />
          </label>
          <label class="block">
            <span class="text-sm font-semibold">{{ t('products.deliveryCapacity') }}</span>
            <input v-model.number="editor.slotCapacity" required type="number" min="1" :max="maxInteger" step="1" :class="fieldClass" />
          </label>
        </template>
        <template v-else>
          <label class="block sm:col-span-2">
            <span class="text-sm font-semibold">{{ t('products.deliveryLabel') }}</span>
            <input v-model="editor.label" required autofocus minlength="2" maxlength="100" :class="fieldClass" />
          </label>
          <label class="block">
            <span class="text-sm font-semibold">{{ t('products.deliveryDay') }}</span>
            <select v-model="editor.dayOfWeek" :class="fieldClass">
              <option v-for="(day, index) in dayNames" :key="index" :value="index">{{ day }}</option>
            </select>
          </label>
          <label class="block">
            <span class="text-sm font-semibold">{{ t('products.cutoffHours') }}</span>
            <input v-model.number="editor.cutoffHours" required type="number" min="0" max="336" step="1" :class="fieldClass" />
          </label>
          <label class="block">
            <span class="text-sm font-semibold">{{ t('products.startTime') }} (WAT)</span>
            <input v-model="editor.startTime" required type="time" :class="fieldClass" />
          </label>
          <label class="block">
            <span class="text-sm font-semibold">{{ t('products.endTime') }} (WAT)</span>
            <input v-model="editor.endTime" required type="time" :class="fieldClass" />
          </label>
          <label class="block">
            <span class="text-sm font-semibold">{{ t('products.deliverySortOrder') }}</span>
            <input v-model.number="editor.sortOrder" required type="number" min="0" :max="maxInteger" step="1" :class="fieldClass" />
          </label>
        </template>
        <label class="flex items-center gap-2 text-sm sm:col-span-2">
          <input v-model="editor.active" type="checkbox" />
          {{ t('products.activeShown') }}
        </label>
      </fieldset>
      <p v-if="saveError" role="alert" class="mt-4 rounded-lg border border-red-400/30 bg-red-400/10 p-3 text-sm text-red-300">{{ saveError }}</p>
      <button type="submit" :class="[primaryButtonClass, 'mt-5']" :disabled="saving">{{ t(saving ? 'products.saving' : 'products.save') }}</button>
    </form>
  </AccessibleDialog>
</template>
