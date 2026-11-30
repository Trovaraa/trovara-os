import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterEach, expect, it, vi } from 'vitest'
import { db } from '../db/index.js'
import {
  customerAccounts,
  farms,
  inventoryItems,
  invoices,
  orderItems,
  orders,
  paymentAttempts,
  products,
  shopCheckoutAcceptances,
  shopDeliverySlots,
} from '../db/schema.js'
import { createShopCheckout, resumeShopCheckout } from './shop-checkout.js'
import { quoteShopCheckout } from './shop-checkout-quote.js'
import { nextShopDeliveryWindow } from './shop-delivery-windows.js'
import { publishCustomerOrder } from './customer-orders.js'
import { applySuccessfulPayment } from './order-payments.js'

vi.mock('./customer-orders.js', () => ({ publishCustomerOrder: vi.fn(async () => {}) }))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

async function fixture() {
  const farmId = randomUUID()
  const productId = randomUUID()
  const slotId = randomUUID()
  vi.stubEnv('PAYSTACK_SECRET_KEY', 'fake-checkout-no-network')
  vi.stubEnv('SHOP_CHECKOUT_PILOT_SECRET', 'quote-signature-fixture-do-not-use-in-production')
  vi.stubEnv('SHOP_CHECKOUT_PILOT_AREAS_JSON', JSON.stringify({
    farmId,
    areas: [{ id: 'test-zone', label: 'Test Zone', deliveryFeeKobo: 625, slotCapacity: 1 }],
  }))
  const accounts = Array.from({ length: 2 }, () => ({
    id: randomUUID(),
    farmId,
    name: 'Test Buyer',
    email: `${randomUUID()}@example.invalid`,
    phone: null,
  }))
  const slot = {
    id: slotId,
    farmId,
    label: 'Test Window',
    dayOfWeek: (new Date().getUTCDay() + 2) % 7,
    startTime: '10:00',
    endTime: '12:00',
    cutoffHours: 3,
  }
  await db.insert(farms).values({ id: farmId, name: 'Retry Fixture', slug: farmId, location: 'Fixture' })
  await db.insert(customerAccounts).values(accounts.map((account) => ({ ...account, passwordHash: 'fixture' })))
  await db.insert(products).values({ id: productId, farmId, sku: 'fruit', name: 'Fruit', unit: 'kg', priceKobo: 2000, familyBasketQuantity: 1 })
  await db.insert(inventoryItems).values({ farmId, sku: 'fruit', productId, name: 'Fruit', unit: 'kg', category: 'Produce', quantity: 10 })
  await db.insert(shopDeliverySlots).values(slot)
  const orderInput = {
    items: [{ productId, quantity: 1 }],
    familyBasketActive: true,
    deliveryAreaId: 'test-zone',
    deliverySlotId: slotId,
    deliveryDate: nextShopDeliveryWindow(slot, new Date())!.deliveryDate,
  }
  const requests = await Promise.all(accounts.map(async ({ id }) => {
    const response = await quoteShopCheckout({ ...orderInput, accountId: id, farmId })
    if (!('quote' in response) || !response.quote) throw new Error('Fixture quote failed')
    return {
      ...orderInput,
      address: '42 Test Example Road',
      idempotencyKey: randomUUID(),
      quoteVersion: response.quote.version,
    }
  }))
  return { farmId, accounts, requests }
}

async function expireInitializationLease(orderId: string) {
  await db.update(paymentAttempts).set({ shopInitializationLeaseUntil: new Date(0) })
    .where(eq(paymentAttempts.orderId, orderId))
}

it('resumes an ambiguously initialized checkout by the same reference, across concurrent requests and config changes', async () => {
  const { farmId, accounts: [account, other], requests: [request] } = await fixture()
  let providerReference = ''
  let paid = false
  let initializeCount = 0
  vi.stubGlobal('fetch', vi.fn(async (input, options) => {
    const url = new URL(String(input))
    expect(url.origin).toBe('https://api.paystack.co')
    if (url.pathname === '/transaction/initialize') {
      initializeCount++
      const body = JSON.parse(options!.body as string)
      expect(body).toMatchObject({ email: account!.email, amount: 2625, currency: 'NGN' })
      providerReference = body.reference
      // The provider created a transaction but the client never got its hosted link.
      throw new Error('Simulated network loss after creation')
    }
    expect(url.pathname).toBe(`/transaction/verify/${providerReference}`)
    return Response.json({ status: true, data: { reference: providerReference, amount: 2625, currency: 'NGN', status: paid ? 'success' : 'pending' } })
  }))

  const key = request!.idempotencyKey
  const [first, repeat] = await Promise.all([
    createShopCheckout(account!, request!),
    createShopCheckout(account!, { ...request!, idempotencyKey: key.toUpperCase() }),
  ])
  expect([first.status, repeat.status].sort()).toEqual([200, 201])
  expect(first).toHaveProperty('result.paymentState', 'pending')
  expect(repeat).toHaveProperty('result.paymentState', 'pending')
  const [saved] = await db.select().from(orders).where(eq(orders.farmId, farmId))
  expect(first).toHaveProperty('result.orderId', saved!.id)
  expect(repeat).toHaveProperty('result.orderId', saved!.id)
  expect(await db.select().from(orderItems).where(eq(orderItems.orderId, saved!.id))).toHaveLength(1)
  expect(await db.select().from(shopCheckoutAcceptances).where(eq(shopCheckoutAcceptances.farmId, farmId))).toHaveLength(1)
  expect(initializeCount).toBe(1)
  expect(publishCustomerOrder).toHaveBeenCalledTimes(1)
  expect(await resumeShopCheckout(other!, { idempotencyKey: key })).toBeNull()
  expect(await resumeShopCheckout(other!, { orderId: saved!.id })).toBeNull()
  expect(await createShopCheckout(account!, { ...request!, address: 'Different address' }))
    .toMatchObject({ status: 409, issue: { code: 'checkout_request_changed' } })

  vi.stubEnv('SHOP_CHECKOUT_PILOT_AREAS_JSON', '')
  await expireInitializationLease(saved!.id)
  expect(await resumeShopCheckout(account!, { orderId: saved!.id })).toMatchObject({ orderId: saved!.id, paymentState: 'pending' })
  expect(initializeCount).toBe(1)
  paid = true
  await expireInitializationLease(saved!.id)
  expect(await resumeShopCheckout(account!, { idempotencyKey: key })).toMatchObject({ orderId: saved!.id, paymentState: 'paid' })
  expect(await createShopCheckout(account!, request!)).toMatchObject({ status: 200, result: { orderId: saved!.id, paymentState: 'paid' } })
  expect(await db.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, saved!.id))).toMatchObject([
    { providerReference, status: 'success', amountKobo: 2625 },
  ])
  expect(await db.select().from(invoices).where(eq(invoices.orderId, saved!.id))).toMatchObject([
    { amountKobo: 2625, snapshot: { deliveryFeeKobo: 625 } },
  ])
})

it('reserves the last place once, releases it on cancellation, and flags a late charge for refund', async () => {
  const { farmId, accounts, requests } = await fixture()
  let initializeCount = 0
  vi.stubGlobal('fetch', vi.fn(async (_input, options) => {
    initializeCount++
    const { reference } = JSON.parse(options!.body as string)
    return Response.json({ status: true, data: {
      reference, access_code: 'fixture-access-code', authorization_url: 'https://checkout.paystack.com/fixture-access-code',
    } })
  }))
  const results = await Promise.all(accounts.map((account, index) => createShopCheckout(account, requests[index]!)))
  expect(results.map(({ status }) => status).sort()).toEqual([201, 409])
  const created = await db.select().from(orders).where(eq(orders.farmId, farmId))
  expect(created).toHaveLength(1)
  expect(initializeCount).toBe(1)

  const [order] = created
  await db.update(orders).set({ status: 'cancelled' }).where(eq(orders.id, order!.id))
  const winner = results.findIndex(({ status }) => status === 201)
  const next = 1 - winner
  expect(await resumeShopCheckout(accounts[winner]!, { idempotencyKey: requests[winner]!.idempotencyKey }))
    .toMatchObject({ orderId: order!.id, paymentState: 'cancelled' })
  expect(await createShopCheckout(accounts[next]!, requests[next]!)).toHaveProperty('status', 201)

  const [attempt] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, order!.id))
  const latePayment = { reference: attempt!.providerReference, amountKobo: 2625, currency: 'NGN' }
  expect(await applySuccessfulPayment(latePayment)).toMatchObject({ ok: true, alreadyApplied: false })
  expect(await applySuccessfulPayment(latePayment)).toMatchObject({ ok: true, alreadyApplied: true })
  expect(await db.select().from(orders).where(eq(orders.id, order!.id))).toMatchObject([
    { status: 'cancelled', paymentStatus: 'refund_pending' },
  ])
})

it('reopens the same unpaid order after competing browser keys or local storage loss', async () => {
  const { farmId, accounts: [account], requests: [request] } = await fixture()
  let initializeCount = 0
  let providerReference = ''
  vi.stubGlobal('fetch', vi.fn(async (_input, options) => {
    if (options?.method !== 'POST') return Response.json({ status: true, data: {
      reference: providerReference, amount: 2625, currency: 'NGN', status: 'pending',
    } })
    initializeCount++
    const { reference } = JSON.parse(options!.body as string)
    providerReference = reference
    return Response.json({ status: true, data: {
      reference, access_code: 'fixture-access-code', authorization_url: 'https://checkout.paystack.com/fixture-access-code',
    } })
  }))
  const results = await Promise.all([
    createShopCheckout(account!, request!),
    createShopCheckout(account!, { ...request!, idempotencyKey: randomUUID() }),
  ])
  const [order] = await db.select().from(orders).where(eq(orders.farmId, farmId))
  expect(results.map(({ status }) => status).sort()).toEqual([201, 409])
  expect(results.find(({ status }) => status === 409)).toMatchObject({
    issue: { code: 'checkout_already_pending', orderId: order!.id, reference: expect.any(String) },
  })
  expect(await resumeShopCheckout(account!, { orderId: order!.id })).toMatchObject({
    orderId: order!.id, paymentState: 'ready', payment: { amountKobo: 2625 },
  })
  expect(initializeCount).toBe(1)
})

it.each([
  { status: 404, code: undefined },
  { status: 400, code: 'transaction_not_found' },
])('retries the original reference only after Paystack verifies it is missing ($status $code)', async (missing) => {
  const { farmId, accounts: [account], requests: [request] } = await fixture()
  const references: string[] = []
  let verification: { status: number; code?: string } | undefined
  const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubGlobal('fetch', vi.fn(async (_input, options) => {
    if (options?.method === 'POST') {
      const { reference } = JSON.parse(options.body as string)
      references.push(reference)
      if (references.length === 1) return Response.json({
        status: false,
        code: 'validation_error',
        message: 'Invalid callback URL https://sensitive.example.invalid/token for private@example.invalid',
      }, { status: 400 })
      return Response.json({ status: true, data: {
        reference, access_code: 'fixture-recovered-code',
        authorization_url: 'https://checkout.paystack.com/fixture-recovered-code',
      } })
    }
    if (!verification) throw new Error('Simulated verification timeout')
    return Response.json({ status: false, code: verification.code }, { status: verification.status })
  }))

  expect(await createShopCheckout(account!, request!)).toMatchObject({ result: { paymentState: 'pending' } })
  expect(warnings.mock.calls).toEqual([[
    'Shop checkout Paystack initialization failed', { status: 400, reason: 'callback_rejected' },
  ]])
  const [order] = await db.select().from(orders).where(eq(orders.farmId, farmId))
  for (const failure of [undefined, { status: 401, code: 'transaction_not_found' },
    { status: 400 }, { status: 400, code: 'validation_error' }, { status: 503 }]) {
    verification = failure
    await expireInitializationLease(order!.id)
    expect(await resumeShopCheckout(account!, { orderId: order!.id })).toMatchObject({ paymentState: 'pending' })
    expect(references).toHaveLength(1)
  }
  verification = missing
  await expireInitializationLease(order!.id)
  expect(await resumeShopCheckout(account!, { orderId: order!.id })).toMatchObject({
    orderId: order!.id, paymentState: 'ready', payment: { amountKobo: 2625 },
  })
  expect(references).toEqual([references[0], references[0]])
  expect(await db.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, order!.id))).toHaveLength(1)
})

it('does not return a stored checkout link when the order is cancelled during provider verification', async () => {
  const { farmId, accounts: [account], requests: [request] } = await fixture()
  let providerReference = ''
  let orderId = ''
  vi.stubGlobal('fetch', vi.fn(async (_input, options) => {
    if (options?.method === 'POST') {
      const { reference } = JSON.parse(options.body as string)
      providerReference = reference
      return Response.json({ status: true, data: {
        reference, access_code: 'fixture-access-code', authorization_url: 'https://checkout.paystack.com/fixture-access-code',
      } })
    }
    await db.update(orders).set({ status: 'cancelled' }).where(eq(orders.id, orderId))
    return Response.json({ status: true, data: {
      reference: providerReference, amount: 2625, currency: 'NGN', status: 'pending',
    } })
  }))
  expect(await createShopCheckout(account!, request!)).toMatchObject({ result: { paymentState: 'ready' } })
  const [order] = await db.select().from(orders).where(eq(orders.farmId, farmId))
  orderId = order!.id
  const resumed = await resumeShopCheckout(account!, { orderId })
  expect(resumed).toMatchObject({ orderId, paymentState: 'cancelled' })
  expect(resumed).not.toHaveProperty('payment')
})
