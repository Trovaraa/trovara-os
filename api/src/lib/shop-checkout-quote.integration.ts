import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { db } from '../db/index.js'
import { farms, inventoryItems, orderItems, orders, products, shopDeliverySlots, users } from '../db/schema.js'
import { productRoutes } from '../routes/products.js'
import { createSession, SESSION_COOKIE } from './session.js'
import { publicShopCheckoutPilot, quoteShopCheckout } from './shop-checkout-quote.js'

const farmId = randomUUID()
const unrelatedFarmId = randomUUID()
const accountId = randomUUID()
const productId = randomUUID()
const slotId = randomUUID()
const ownerId = randomUUID()
const unrelatedOwnerId = randomUUID()
const workerId = randomUUID()
const app = new Hono().route('/api/products', productRoutes)
const now = new Date('2026-11-26T12:00:00.000Z')
const quoteInput = {
  farmId,
  accountId,
  items: [{ productId, quantity: 2 }],
  familyBasketActive: true,
  deliveryAreaId: 'central',
  deliverySlotId: slotId,
  deliveryDate: '2026-11-28',
}
const outbound = vi.fn(() => { throw new Error('Quote validation must not call the payment provider') })

beforeAll(async () => {
  vi.stubGlobal('fetch', outbound)
  vi.stubEnv('PAYSTACK_SECRET_KEY', 'sk_test_local_fixture_only')
  vi.stubEnv('SHOP_CHECKOUT_PILOT_SECRET', 'synthetic quote integration signing key')
  vi.stubEnv('SHOP_CHECKOUT_PILOT_AREAS_JSON', JSON.stringify({
    farmId,
    areas: [
      { id: 'central', label: 'Central', deliveryFeeKobo: 15_500, slotCapacity: 1 },
      { id: 'west', label: 'West', deliveryFeeKobo: 18_000, slotCapacity: 1 },
      { id: 'old-port', label: 'Old port', deliveryFeeKobo: 7_000, slotCapacity: 5 },
    ],
  }))

  await db.insert(farms).values([farmId, unrelatedFarmId].map((id) => ({
    id, name: 'Quote fixture farm', slug: `checkout-quote-${id}`, location: 'Fixture',
  })))
  await db.insert(users).values([
    { id: ownerId, farmId, role: 'owner' },
    { id: unrelatedOwnerId, farmId: unrelatedFarmId, role: 'owner' },
    { id: workerId, farmId, role: 'field_worker' },
  ].map((fixture) => ({
    ...fixture,
    role: fixture.role as 'owner' | 'field_worker',
    name: 'Delivery area fixture',
    email: `area-${fixture.id}@example.invalid`,
    passwordHash: 'unused-fixture-password-hash',
  })))
  await db.insert(products).values({
    id: productId, farmId, sku: 'QUOTE-PLT', name: 'Plantain', unit: 'kg',
    priceKobo: 71_000, familyBasketQuantity: 2,
  })
  await db.insert(inventoryItems).values({
    farmId, productId, sku: 'QUOTE-PLT', name: 'Plantain', category: 'Produce', unit: 'kg', quantity: 4,
  })
  await db.insert(shopDeliverySlots).values({
    id: slotId, farmId, label: 'Saturday morning', dayOfWeek: 6,
    startTime: '09:00', endTime: '12:00', cutoffHours: 24,
  })
})

afterAll(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it('signs authoritative quotes and rechecks prices, tenancy, stock reservations and delivery capacity', async () => {
  const quoted = await quoteShopCheckout(quoteInput, db, { now })
  if (!('quote' in quoted) || !quoted.quote) throw new Error('The fixture checkout quote was rejected')
  expect(quoted.quote).toMatchObject({
    subtotalKobo: 142_000,
    deliveryFeeKobo: 15_500,
    totalKobo: 157_500,
    expiresAt: '2026-11-26T12:10:00.000Z',
    deliveryStartsAt: '2026-11-28T08:00:00.000Z',
  })
  const version = quoted.quote.version
  const accept = (input = quoteInput) => db.transaction((tx) => quoteShopCheckout(input, tx, { now, version }))
  expect((await accept()).issue).toBeUndefined()
  expect(await accept({ ...quoteInput, accountId: randomUUID() })).toMatchObject({
    status: 409, issue: { code: 'checkout_quote_changed' },
  })
  expect(await accept({ ...quoteInput, farmId: unrelatedFarmId })).toMatchObject({
    status: 503, issue: { code: 'checkout_unavailable' },
  })

  await db.update(products).set({ priceKobo: 81_000 }).where(eq(products.id, productId))
  expect(await accept()).toMatchObject({
    status: 409,
    issue: { code: 'checkout_quote_changed', quote: { subtotalKobo: 162_000, totalKobo: 177_500 } },
  })

  const [reserve] = await db.insert(orders).values({
    farmId, customerName: 'Stock reservation fixture', status: 'confirmed',
  }).returning({ id: orders.id })
  await db.insert(orderItems).values({ orderId: reserve.id, productId, productName: 'Plantain', quantity: 3 })
  expect(await quoteShopCheckout(quoteInput, db, { now })).toMatchObject({
    status: 409, issue: { code: 'stock_unavailable' },
  })
  await db.update(orders).set({ status: 'cancelled' }).where(eq(orders.id, reserve.id))

  await db.insert(orders).values({
    farmId, customerName: 'Capacity fixture', status: 'confirmed',
    deliverySlotId: slotId, deliveryDate: quoteInput.deliveryDate, deliveryAreaId: 'central',
  })
  expect(await quoteShopCheckout(quoteInput, db, { now })).toMatchObject({
    status: 409, issue: { code: 'delivery_window_full' },
  })
  expect(await quoteShopCheckout({ ...quoteInput, deliveryAreaId: 'west' }, db, { now })).toMatchObject({
    quote: { totalKobo: 180_000 },
  })
  expect(outbound).not.toHaveBeenCalled()
})

it('manages farm-scoped delivery areas and revalidates stored policy at checkout', async () => {
  const [owner, otherOwner, worker] = await Promise.all([
    createSession(ownerId), createSession(unrelatedOwnerId), createSession(workerId),
  ])
  const base = '/api/products/delivery-areas'
  const request = (method: string, session?: string, id = '', body?: object) => app.request(
    base + (id ? `/${id}` : ''),
    {
      method,
      headers: {
        ...(session && { Cookie: `${SESSION_COOKIE}=${session}` }),
        ...(body && { 'Content-Type': 'application/json' }),
      },
      ...(body && { body: JSON.stringify(body) }),
    },
  )
  expect((await request('GET')).status).toBe(401)
  expect((await request('GET', worker)).status).toBe(403)
  expect(await (await request('GET', otherOwner)).json()).toEqual({ deliveryAreas: [] })
  expect((await request('PATCH', otherOwner, 'old-port', { active: false })).status).toBe(404)
  expect((await request('PATCH', owner, 'old-port', { id: 'new-port' })).status).toBe(400)
  expect((await request('POST', owner, '', {
    id: 'old-port', label: 'Duplicate legacy ID', deliveryFeeKobo: 0, slotCapacity: 2,
  })).status).toBe(409)

  expect(await (await request('PATCH', owner, 'old-port', { active: false })).json()).toEqual({
    deliveryArea: {
      id: 'old-port', label: 'Old port', deliveryFeeKobo: 7_000, slotCapacity: 5, active: false,
    },
  })
  expect(await publicShopCheckoutPilot(farmId)).toEqual({
    enabled: true, areas: [{ id: 'central', label: 'Central' }, { id: 'west', label: 'West' }],
  })

  const area = { id: 'north', label: 'North', deliveryFeeKobo: 21_000, slotCapacity: 2 }
  expect((await request('POST', worker, '', area)).status).toBe(403)
  const created = await request('POST', owner, '', area)
  expect(created.status).toBe(201)
  expect(await created.json()).toEqual({ deliveryArea: { ...area, active: true } })
  expect(await publicShopCheckoutPilot(farmId)).toEqual({
    enabled: true,
    areas: [{ id: 'central', label: 'Central' }, { id: 'west', label: 'West' }, { id: 'north', label: 'North' }],
  })

  vi.stubEnv('SHOP_CHECKOUT_PILOT_AREAS_JSON', '')
  expect(await publicShopCheckoutPilot(farmId)).toEqual({ enabled: false, areas: [] })
  vi.stubEnv('SHOP_CHECKOUT_PILOT_FARM_ID', farmId)
  expect(await publicShopCheckoutPilot(farmId)).toEqual({
    enabled: true, areas: [{ id: 'north', label: 'North' }],
  })
  const input = { ...quoteInput, deliveryAreaId: 'north' }
  const initial = await quoteShopCheckout(input, db, { now })
  if (!('quote' in initial) || !initial.quote) throw new Error('The stored delivery area was not available')
  expect(initial.quote.deliveryFeeKobo).toBe(area.deliveryFeeKobo)

  expect((await request('PATCH', owner, 'north', { label: 'North district', deliveryFeeKobo: 25_000 })).status).toBe(200)
  const version = initial.quote.version
  expect(await db.transaction((tx) => quoteShopCheckout(input, tx, { now, version }))).toMatchObject({
    status: 409, issue: { code: 'checkout_quote_changed', quote: { deliveryAreaLabel: 'North district', deliveryFeeKobo: 25_000 } },
  })
  expect((await request('PATCH', owner, 'north', { active: false })).status).toBe(200)
  expect(await quoteShopCheckout(input, db, { now })).toMatchObject({
    status: 400, issue: { code: 'delivery_area_unavailable' },
  })
  expect(outbound).not.toHaveBeenCalled()
})
