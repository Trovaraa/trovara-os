import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import { describe, expect, it } from 'vitest'
import en from '@/i18n/locales/en'
import TraceabilityEditModal from './TraceabilityEditModal.vue'
import TraceabilityLotsTable from './TraceabilityLotsTable.vue'
import type { TraceabilityLot } from './types'

const standalone: TraceabilityLot = {
  id: 'standalone-lot',
  farmSlug: 'fixture',
  lotCode: 'LOT-20261130-001',
  productName: 'Fresh garden eggs',
  quantityKg: 5,
  unit: 'crates',
  harvestedAt: '2026-11-30T12:00:00Z',
  createdAt: '2026-11-30T12:00:00Z',
  verificationStatus: 'reported',
}
const linkedOrder: TraceabilityLot = {
  ...standalone,
  id: 'order-lot',
  lotCode: 'TRV-ORD-FIXTURE-001',
  productName: 'Plantain +1 more',
  quantityKg: 3,
  unit: 'kg',
  orderId: 'order-fixture',
  orderReference: 'TRV-ORD-FIXTURE',
  orderSource: 'web',
  orderItems: [
    { name: 'Plantain', quantity: 2, unit: 'kg' },
    { name: 'Tomatoes', quantity: 1, unit: 'crate' },
  ],
}
const expectedLines = [['Plantain', '2 kg'], ['Tomatoes', '1 crate']]

function english() {
  return createI18n({ legacy: false, locale: 'en', messages: { en } })
}

describe('Traceability order details', () => {
  it('lists each ordered line and preserves the lot summary for standalone and historical lots', () => {
    const historical = { ...linkedOrder, id: 'historical-order', orderItems: [] }
    const wrapper = mount(TraceabilityLotsTable, {
      props: {
        lots: [linkedOrder, standalone, historical],
        canPrintQr: true,
        canManage: true,
        isOwner: true,
        verifyingId: null,
        loadingQrFor: null,
        qrByLotId: {},
        needsPack: () => false,
        qtyLabel: (lot) => `${lot.quantityKg} ${lot.unit}`,
        statusMeta: () => ({ label: 'Awaiting verification', cls: '' }),
        publicLotUrl: () => '/public-lot',
      },
      global: { plugins: [english()] },
    })
    const [order, noOrder, oldOrder] = wrapper.findAll('article')
    expect(order?.get('h3').text()).toBe('Purchased items')
    expect(order?.findAll('li').map((line) => line.findAll('span').map((part) => part.text()))).toEqual(expectedLines)
    expect(order?.text()).not.toContain('Plantain +1 more')
    expect(order?.text()).not.toContain('3 kg')
    expect(noOrder?.get('h3').text()).toBe('Fresh garden eggs')
    expect(noOrder?.text()).toContain('5 crates')
    expect(oldOrder?.get('h3').text()).toBe('Plantain +1 more')
    expect(oldOrder?.find('ul').exists()).toBe(false)
    wrapper.unmount()
  })

  it('separates read-only purchase details from editable packing fields', async () => {
    const wrapper = mount(TraceabilityEditModal, {
      props: {
        editing: linkedOrder,
        plots: [],
        canManage: true,
        editPhoto: null,
        savingEdit: false,
        editError: null,
        editProductName: linkedOrder.productName,
        editQuantityKg: linkedOrder.quantityKg,
        editUnit: 'kg',
        editPlotId: '',
        editPublicNotes: '',
        editInternalNotes: '',
      },
      global: { plugins: [english()], stubs: { teleport: true } },
    })
    expect(wrapper.get('h4').text()).toBe('Purchased items')
    expect(wrapper.findAll('li').map((line) => line.findAll('span').map((part) => part.text()))).toEqual(expectedLines)
    expect(wrapper.get('fieldset legend').text()).toBe('Packing details')
    const productName = wrapper.get('fieldset input[type="text"]')
    expect((productName.element as HTMLInputElement).value).toBe(linkedOrder.productName)
    await productName.setValue('Packed mixed produce')
    expect(wrapper.emitted('update:editProductName')).toEqual([['Packed mixed produce']])
    expect(wrapper.findAll('li').map((line) => line.findAll('span').map((part) => part.text()))).toEqual(expectedLines)
    wrapper.unmount()
  })
})
