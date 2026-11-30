import { DOMWrapper, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from 'vue-i18n'
import en from '@/i18n/locales/en'
import ProductsView from './ProductsView.vue'

const { api } = vi.hoisted(() => ({ api: vi.fn() }))
vi.mock('@/lib/api', () => ({ api }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ hasPermission: () => true }) }))
vi.mock('@/components/AppLayout.vue', () => ({ default: { template: '<main><slot /></main>' } }))

const areasPath = '/api/products/delivery-areas'
const slotsPath = '/api/products/delivery-slots'
const area = {
  id: 'synthetic-north', label: 'Synthetic North', state: null, location: null,
  deliveryFeeKobo: 75_025, slotCapacity: 8, active: true,
}
const slot = {
  id: '00000000-0000-4000-8000-000000000001', label: 'Saturday morning',
  dayOfWeek: 6, startTime: '09:00', endTime: '13:00', cutoffHours: 24, active: true, sortOrder: 1,
}

function mountProducts(root: HTMLElement) {
  return mount(ProductsView, {
    attachTo: root,
    global: {
      plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })],
    },
  })
}

const wrappers: ReturnType<typeof mountProducts>[] = []
const hosts: HTMLElement[] = []

async function openProducts() {
  const host = document.createElement('div')
  host.id = 'app'
  document.body.append(host)
  hosts.push(host)
  const view = mountProducts(host)
  wrappers.push(view)
  await flushPromises()
  return view
}

async function openSection(sectionId: string) {
  const view = await openProducts()
  const section = view.get(`[data-testid="${sectionId}"]`)
  await section.get('button[aria-controls]').trigger('click')
  return { view, section }
}

const page = () => new DOMWrapper(document.body)
const dialog = () => page().get('[role="dialog"]')
type ElementScope = Pick<DOMWrapper<Element>, 'findAll' | 'get'>

function field(editor: ElementScope, label: string) {
  const wrapper = editor.findAll('label').find(row => row.text().startsWith(label))
  if (!wrapper) throw new Error(`Missing editor field ${label}`)
  return wrapper.get('input, select')
}

function button(view: ElementScope, label: string) {
  const wrapper = view.findAll('button').find(row => row.text() === label)
  if (!wrapper) throw new Error(`Missing button ${label}`)
  return wrapper
}

async function submit(editor: ElementScope) {
  await editor.get('form').trigger('submit')
  await flushPromises()
}

beforeEach(() => {
  api.mockReset().mockImplementation(async (path: string, options?: RequestInit) => {
    if (path === '/api/products') return { products: [] }
    if (path === '/api/inventory') return { items: [] }
    if (path === areasPath && !options?.method) return { deliveryAreas: [area] }
    if (path === slotsPath && !options?.method) return { deliverySlots: [slot] }
    const body = JSON.parse(String(options?.body))
    if (path.startsWith(areasPath)) {
      const label = body.state && body.location ? `${body.location}, ${body.state}` : area.label
      return { deliveryArea: { ...area, ...body, label } }
    }
    if (path.startsWith(slotsPath)) return { deliverySlot: { ...slot, ...body } }
    throw new Error(`Unexpected fixture request: ${path}`)
  })
})

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount()
  for (const host of hosts.splice(0)) host.remove()
})

describe('Products Family Basket', () => {
  const plantain = {
    id: 'plantain', sku: 'PLANTAIN', name: 'Stage Plantain', unit: 'kg', priceKobo: 150_000,
    currency: 'NGN', category: 'fresh_from_trovara', provenance: 'trovara_grown',
    familyBasketQuantity: 2, active: true, sortOrder: 1,
  }
  const tomato = {
    ...plantain, id: 'tomato', sku: 'TOMATO', name: 'Stage Tomato', familyBasketQuantity: undefined, sortOrder: 2,
  }
  const pepper = {
    ...plantain, id: 'pepper', sku: 'PEPPER', name: 'Stage Pepper',
    familyBasketQuantity: 1, active: false, sortOrder: 3,
  }

  function stockCatalogue() {
    const fallback = api.getMockImplementation()!
    const catalogue = [plantain, tomato, pepper].map(product => ({ ...product }))
    api.mockImplementation(async (path: string, options?: RequestInit) => {
      if (path === '/api/products') return { products: catalogue }
      const item = catalogue.find(product => path === `/api/products/${product.id}`)
      if (item && options?.method === 'PATCH') {
        Object.assign(item, JSON.parse(String(options.body)))
        return { product: { ...item } }
      }
      return fallback(path, options)
    })
  }

  it('surfaces the included products and saves individual quantities without rewriting the catalogue', async () => {
    stockCatalogue()
    const view = await openProducts()
    const summary = view.get('section[aria-labelledby="family-basket-heading"]')
    expect(summary.text()).toContain('Stage Plantain · 2 kg')
    expect(summary.text()).toContain('The Family Basket is unavailable in Shop while it includes an inactive product.')
    await button(summary, 'Manage Family Basket').trigger('click')

    const editor = dialog()
    const input = editor.get('input[aria-label="Family Basket quantity for Stage Tomato"]')
    expect((input.element as HTMLInputElement).value).toBe('0')
    await input.setValue('1.5')
    const form = new DOMWrapper(input.element.closest('form')!)
    await form.trigger('submit')
    expect(editor.get('[role="alert"]').text()).toBe('Enter a whole number from 0 to 100.')
    expect(api.mock.calls.filter(([, options]) => options?.method)).toHaveLength(0)

    await input.setValue('3')
    await form.trigger('submit')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/products/tomato', {
      method: 'PATCH', body: JSON.stringify({ familyBasketQuantity: 3 }),
    })
    expect(summary.text()).toContain('Stage Tomato · 3 kg')
    expect(editor.get('[role="status"]').text()).toContain('Saved Family Basket quantity for Stage Tomato')

    await editor.get('button[aria-label="Remove Stage Pepper from Family Basket"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/api/products/pepper', {
      method: 'PATCH', body: JSON.stringify({ familyBasketQuantity: 0 }),
    })
    expect(summary.text()).not.toContain('Stage Pepper')
    expect(summary.text()).not.toContain('unavailable in Shop')
  })

  it('keeps the product editor accessible and avoids overwriting an untouched basket quantity', async () => {
    stockCatalogue()
    const view = await openProducts()
    await button(view, 'Edit / rename').trigger('click')
    const editor = dialog()
    expect(editor.get('h2').text()).toBe('Edit product')
    expect(editor.classes()).toContain('overflow-y-auto')
    expect((field(editor, 'Family Basket minimum quantity').element as HTMLInputElement).value).toBe('2')
    await field(editor, 'Name').setValue('Stage Ripe Plantain')
    await submit(editor)
    const update = api.mock.calls.find(([path, options]) => path === '/api/products/plantain' && options?.method === 'PATCH')
    const body = JSON.parse(String(update?.[1]?.body))
    expect(body.name).toBe('Stage Ripe Plantain')
    expect(body).not.toHaveProperty('familyBasketQuantity')
  })
})

describe('Products delivery settings', () => {
  it('creates a delivery area using exact kobo and keeps decimal errors in the editor', async () => {
    const { section } = await openSection('products-delivery-areas-section')
    expect(section.text()).toContain('Estimated delivery fee ₦750.25')
    await button(section, 'Add delivery area').trigger('click')
    const editor = dialog()
    expect(editor.attributes('aria-modal')).toBe('true')
    expect(editor.text()).not.toContain('Area code')
    await field(editor, 'State').setValue(' Lagos ')
    await field(editor, 'Location').setValue(' Ikeja ')
    await field(editor, 'Estimated delivery fee').setValue('901.015')
    await field(editor, 'Orders per delivery window').setValue('7')
    await submit(editor)
    await vi.waitFor(() => expect(dialog().get('[role="alert"]').text()).toContain('at most two decimal places'))
    expect(api.mock.calls.filter(([, options]) => options?.method)).toHaveLength(0)
    await field(editor, 'Estimated delivery fee').setValue('901.01')
    await submit(editor)
    const create = api.mock.calls.find(([path, options]) => path === areasPath && options?.method === 'POST')
    expect(JSON.parse(create?.[1]?.body)).toEqual({
      id: expect.stringMatching(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/),
      state: 'Lagos', location: 'Ikeja',
      deliveryFeeKobo: 90_101, slotCapacity: 7, active: true,
    })
    expect(page().find('[role="dialog"]').exists()).toBe(false)
    expect(section.text()).toContain('Ikeja, Lagos')
    expect(section.text()).toContain('Estimated delivery fee ₦901.01')
  })

  it('updates an area without changing its identifier, including fees of zero and deactivation', async () => {
    const { section } = await openSection('products-delivery-areas-section')
    await section.get('button[aria-label="Edit Synthetic North"]').trigger('click')
    const editor = dialog()
    expect(editor.get('h2').text()).toBe('Edit delivery area')
    expect((field(editor, 'State').element as HTMLInputElement).value).toBe('')
    expect((field(editor, 'Location').element as HTMLInputElement).value).toBe('')
    expect((field(editor, 'Estimated delivery fee').element as HTMLInputElement).value).toBe('750.25')
    await field(editor, 'Estimated delivery fee').setValue('0')
    await editor.get('input[type="checkbox"]').setValue(false)
    await submit(editor)
    expect(api).toHaveBeenCalledWith(`${areasPath}/${area.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ deliveryFeeKobo: 0, slotCapacity: 8, active: false }),
    })
    expect(section.text()).toContain('Synthetic North (inactive)')
  })

  it('requires state and location together when updating an existing delivery area', async () => {
    const { section } = await openSection('products-delivery-areas-section')
    await section.get('button[aria-label="Edit Synthetic North"]').trigger('click')
    const editor = dialog()
    await field(editor, 'State').setValue('Lagos')
    await submit(editor)
    expect(dialog().get('[role="alert"]').text()).toContain('Enter both a state and a location')
    expect(api.mock.calls.filter(([, options]) => options?.method)).toHaveLength(0)

    await field(editor, 'Location').setValue('Ikeja')
    await submit(editor)
    expect(api).toHaveBeenCalledWith(`${areasPath}/${area.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ state: 'Lagos', location: 'Ikeja', deliveryFeeKobo: 75_025, slotCapacity: 8, active: true }),
    })
    await section.get('button[aria-label="Edit Ikeja, Lagos"]').trigger('click')
    const saved = dialog()
    expect((field(saved, 'State').element as HTMLInputElement).value).toBe('Lagos')
    expect((field(saved, 'Location').element as HTMLInputElement).value).toBe('Ikeja')
  })

  it('edits a weekday window in a drawer and retains the requested values if bookings prevent an update', async () => {
    const { section } = await openSection('products-delivery-section')
    const previousApi = api.getMockImplementation()!
    api.mockImplementation(async (path, options) => {
      if (path === `${slotsPath}/${slot.id}` && options?.method === 'PATCH') {
        throw new Error('Orders are booked for this window. Add a new window to change the schedule.')
      }
      return previousApi(path, options)
    })
    const opener = section.get('button[aria-label="Edit Saturday morning"]')
    ;(opener.element as HTMLButtonElement).focus()
    await opener.trigger('click')
    const editor = dialog()
    expect(editor.get('h2').text()).toBe('Edit delivery window')
    await field(editor, 'Delivery window name').setValue('Monday afternoon')
    await field(editor, 'Day').setValue('1')
    await field(editor, 'Start time').setValue('14:00')
    await field(editor, 'End time').setValue('17:30')
    await field(editor, 'Cutoff hours').setValue('48')
    await field(editor, 'Display order').setValue('2')
    await submit(editor)
    expect(api).toHaveBeenCalledWith(`${slotsPath}/${slot.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        label: 'Monday afternoon', dayOfWeek: 1, startTime: '14:00', endTime: '17:30',
        cutoffHours: 48, sortOrder: 2, active: true,
      }),
    })
    await vi.waitFor(() => expect(dialog().get('[role="alert"]').text()).toContain('Orders are booked'))
    expect((field(editor, 'End time').element as HTMLInputElement).value).toBe('17:30')
    expect(section.text()).toContain('Saturday morning')
    await button(editor, 'Close').trigger('click')
    expect(document.activeElement).toBe(opener.element)
  })

  it('adds another window and rejects times that end before they start', async () => {
    const { section } = await openSection('products-delivery-section')
    const earlierApi = api.getMockImplementation()!
    api.mockImplementation(async (path, options) => {
      if (path === slotsPath && options?.method === 'POST') {
        return { deliverySlot: { id: '00000000-0000-4000-8000-000000000002', ...JSON.parse(String(options.body)) } }
      }
      return earlierApi(path, options)
    })
    await button(section, 'Add window').trigger('click')
    const editor = dialog()
    await field(editor, 'Delivery window name').setValue('Saturday afternoon')
    await field(editor, 'Start time').setValue('14:00')
    await submit(editor)
    await vi.waitFor(() => expect(dialog().get('[role="alert"]').text()).toContain('start before the end'))
    expect(api.mock.calls.filter(([, options]) => options?.method)).toHaveLength(0)
    await field(editor, 'End time').setValue('18:00')
    await submit(editor)
    expect(api).toHaveBeenCalledWith(slotsPath, {
      method: 'POST',
      body: JSON.stringify({
        label: 'Saturday afternoon', dayOfWeek: 6, startTime: '14:00', endTime: '18:00',
        cutoffHours: 24, sortOrder: 2, active: true,
      }),
    })
    expect(section.text()).toContain('Saturday morning')
    expect(section.text()).toContain('Saturday afternoon')
  })

  it('keeps window controls working if the delivery areas API is unavailable', async () => {
    const previousApi = api.getMockImplementation()!
    api.mockImplementation(async (path, options) => {
      if (path === areasPath) throw new Error('Service not available')
      return previousApi(path, options)
    })
    const { view, section } = await openSection('products-delivery-section')
    await button(section, 'Disable').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`${slotsPath}/${slot.id}`, { method: 'PATCH', body: '{"active":false}' })
    expect(button(section, 'Enable').exists()).toBe(true)
    expect(view.get('[data-testid="products-delivery-areas-section"] [role="alert"]').text()).toBe('Could not load delivery areas.')
  })
})
