import { DOMWrapper, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from 'vue-i18n'
import en from '@/i18n/locales/en'
import SalesView from './SalesView.vue'

const { api, auth } = vi.hoisted(() => ({
  api: vi.fn(),
  auth: { canManageOrders: true },
}))
vi.mock('@/lib/api', () => ({ api, resolveApiUrl: (path: string) => path }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => auth }))
vi.mock('@/components/AppLayout.vue', () => ({ default: { template: '<main><slot /></main>' } }))

const orderedItems = [
  { orderItemId: 'plantains', productName: 'Plantain', unit: 'kg', quantity: 2, unitPriceKobo: 100, lineTotalKobo: 200 },
  { orderItemId: 'tomatoes', productName: 'Tomatoes', unit: 'kg', quantity: 1, unitPriceKobo: 100, lineTotalKobo: 100 },
]
const order = {
  id: 'dispatch-order',
  reference: 'TRV-ORD-TEST',
  customerName: 'Test Customer',
  status: 'dispatched',
  paymentStatus: 'paid',
  createdAt: '2026-11-27T10:00:00Z',
  currency: 'NGN',
  totalAmount: 3,
  items: orderedItems,
}
const handoffPath = '/api/sales/dispatch-order/delivery-handoff'
const customer = {
  recordedAt: '2026-11-27T12:30:00Z',
  items: [
    { orderItemId: 'plantains', quantity: 0 },
    { orderItemId: 'tomatoes', quantity: 2 },
  ],
}

function mountSales(host: HTMLElement) {
  return mount(SalesView, {
    attachTo: host,
    global: { plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })] },
  })
}

const views: ReturnType<typeof mountSales>[] = []
const hosts: HTMLElement[] = []

async function openSales() {
  const host = document.createElement('div')
  host.id = 'app'
  document.body.append(host)
  hosts.push(host)
  const view = mountSales(host)
  views.push(view)
  await flushPromises()
  return view
}

const page = () => new DOMWrapper(document.body)
const dialog = () => page().get('[role="dialog"]')

beforeEach(() => {
  auth.canManageOrders = true
  api.mockReset()
})

afterEach(() => {
  for (const view of views.splice(0)) view.unmount()
  for (const host of hosts.splice(0)) host.remove()
})

describe('Sales delivery verification', () => {
  it('records actual quantities once, preserves the order status, and displays both reports', async () => {
    api.mockImplementation(async (path: string, options?: RequestInit) => {
      if (path === '/api/sales') {
        return { orders: [{ ...order, deliveryVerification: { dispatch: null, customer } }] }
      }
      if (path === handoffPath && options?.method === 'POST') {
        return {
          deliveryVerification: {
            dispatch: { recordedAt: '2026-11-27T12:45:00Z', items: JSON.parse(String(options.body)).items },
            customer,
          },
        }
      }
      throw new Error(`Unexpected API call ${path}`)
    })

    const view = await openSales()
    const section = view.get('section[aria-labelledby="delivery-verification-dispatch-order"]')
    expect(section.findAll('thead th').at(-1)?.text()).toContain('Customer confirmation')
    expect(section.get('[role="status"]').text()).toBe('Awaiting dispatch handoff')
    const record = section.get('button')
    ;(record.element as HTMLButtonElement).focus()
    await record.trigger('click')
    const editor = dialog()
    expect(editor.attributes('aria-modal')).toBe('true')
    const [plantains, tomatoes] = editor.findAll('input[type="number"]')
    expect(plantains.element).toHaveProperty('value', '2')
    expect(tomatoes.element).toHaveProperty('value', '1')

    await plantains.setValue('0')
    await tomatoes.setValue('3.5')
    await editor.get('form').trigger('submit')
    expect(editor.get('[role="alert"]').text()).toContain('Enter a whole number')
    expect(api.mock.calls).toHaveLength(1)

    await tomatoes.setValue('3')
    await editor.get('form').trigger('submit')
    await flushPromises()
    expect(api.mock.calls).toHaveLength(2)
    expect(api).toHaveBeenCalledWith(handoffPath, {
      method: 'POST',
      body: JSON.stringify({
        items: [{ orderItemId: 'plantains', quantity: 0 }, { orderItemId: 'tomatoes', quantity: 3 }],
      }),
    })
    expect(page().find('[role="dialog"]').exists()).toBe(false)
    expect(document.activeElement).toBe(section.get('h3').element)
    expect(section.find('button').exists()).toBe(false)
    expect(view.text()).toContain('Mark delivered')
    expect(section.get('[role="status"]').text()).toBe('Dispatch and customer quantities differ')
    expect(section.findAll('time').map(time => time.attributes('datetime'))).toEqual([
      '2026-11-27T12:45:00Z', '2026-11-27T12:30:00Z',
    ])
    expect(section.findAll('tbody tr').map(row => row.findAll('td').map(cell => cell.text()))).toEqual([
      ['2', '0', '0'], ['1', '3', '2'],
    ])
  })

  it('uses the expected quantities to distinguish matching reports from a fulfilled order', async () => {
    auth.canManageOrders = false
    api.mockResolvedValue({
      orders: [
        { ...order, status: 'confirmed', deliveryVerification: { dispatch: null, customer: null } },
        { ...order, id: 'complete', status: 'delivered', deliveryVerification: { dispatch: customer, customer } },
        { ...order, id: 'missing', status: 'delivered', deliveryVerification: { dispatch: null, customer: null } },
        {
          ...order, id: 'no-lines', status: 'delivered', items: [],
          deliveryVerification: { dispatch: null, customer: null },
        },
      ],
    })
    const view = await openSales()
    expect(view.find('section[aria-labelledby="delivery-verification-dispatch-order"]').exists()).toBe(false)
    const complete = view.get('section[aria-labelledby="delivery-verification-complete"]')
    expect(complete.get('[role="status"]').text()).toBe('Reports match, with quantities different from the order')
    const missing = view.get('section[aria-labelledby="delivery-verification-missing"]')
    expect(missing.get('[role="status"]').text()).toBe('Awaiting dispatch and customer reports')
    expect(missing.find('button').exists()).toBe(false)
    expect(view.find('section[aria-labelledby="delivery-verification-no-lines"]').exists()).toBe(false)
  })
})
