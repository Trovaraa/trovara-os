import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { db } from '../db/index.js'
import { farms, inventoryItems, orderItems, orders, products, shopDeliverySlots } from '../db/schema.js'
import { quoteShopCheckout } from './shop-checkout-quote.js'

const farmId = randomUUID()
const unrelatedFarmId = randomUUID()
const accountId = randomUUID()
const productId = randomUUID()
const slotId = randomUUID()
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
    ],
  }))

  await db.insert(farms).values([farmId, unrelatedFarmId].map((id) => ({
    id, name: 'Quote fixture farm', slug: `checkout-quote-${id}`, location: 'Fixture',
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
