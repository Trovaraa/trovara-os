import { createHmac, randomInt, randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { db } from '../db/index.js'
import {
  customerAccounts, farms, inventoryItems, invoices, orders, paymentAttempts,
  products, shopDeliverySlots, users,
} from '../db/schema.js'
import { createCustomerEmailVerificationToken } from '../lib/customer-accounts.js'
import { CSRF_COOKIE, csrfCookieNameForPath, csrfMiddleware, generateCsrfToken, SHOP_CSRF_COOKIE } from '../lib/csrf.js'
import { createSession, hashPassword, SESSION_COOKIE } from '../lib/session.js'
import { securityMiddleware } from '../middleware/security.js'
import { customerShopRoutes } from './customer-shop.js'
import { paystackRoutes } from './paystack.js'
import { productRoutes } from './products.js'
import { salesRoutes } from './sales.js'
import { traceabilityRoutes } from './traceability.js'

const fixtureSecret = 'local-checkout-fixture-no-network'
const providerEventId = randomInt(10_000_000_000, 100_000_000_000)
const farmId = randomUUID()
const accountId = randomUUID()
const staffId = randomUUID()
const slotId = randomUUID()
const plantainId = randomUUID()
const tomatoId = randomUUID()
const email = `checkout-${accountId}@example.invalid`
const items = [{ productId: plantainId, quantity: 2 }, { productId: tomatoId, quantity: 1 }]
const familyBasket = { items, familyBasketActive: true }
const app = new Hono()
  .use('*', csrfMiddleware)
  .route('/shop', customerShopRoutes)
  .route('/api/paystack', paystackRoutes)
  .route('/api/products', productRoutes)
  .route('/api/sales', salesRoutes)
  .route('/api/traceability', traceabilityRoutes)

type Transaction = { reference: string; amount: number; currency: string; status: string }
const transactions = new Map<string, Transaction>()
const providerRequests: string[] = []

function providerFixture(input: string | URL | Request, init?: RequestInit) {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.origin !== 'https://api.paystack.co') throw new Error('Unexpected network access in checkout test')
  expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${fixtureSecret}`)
  providerRequests.push(url.pathname)
  if (url.pathname === '/transaction/initialize' && init?.method === 'POST') {
    const { amount, currency, reference, email: customerEmail } = JSON.parse(String(init.body))
    expect(customerEmail).toBe(email)
    expect(transactions.has(reference)).toBe(false)
    transactions.set(reference, { amount, currency, reference, status: 'pending' })
    return Promise.resolve(Response.json({
      status: true,
      data: { reference, access_code: 'fixture-checkout', authorization_url: 'https://checkout.paystack.com/fixture-checkout' },
    }))
  }
  const verify = /^\/transaction\/verify\/([^/]+)$/.exec(url.pathname)
  const transaction = verify && transactions.get(decodeURIComponent(verify[1]!))
  if (transaction) return Promise.resolve(Response.json({ status: true, data: transaction }))
  return Promise.resolve(Response.json({ status: false, message: 'Transaction reference not found' }, { status: 404 }))
}

function request(path: string, {
  method = 'GET', body, cookies, csrf = true,
}: { method?: string; body?: unknown; cookies?: Map<string, string>; csrf?: boolean } = {}) {
  const headers = new Headers()
  if (body !== undefined) headers.set('Content-Type', 'application/json')
  if (cookies?.size) headers.set('Cookie', Array.from(cookies, ([key, value]) => `${key}=${value}`).join('; '))
  const csrfToken = cookies?.get(csrfCookieNameForPath(path))
  if (csrf && csrfToken) headers.set('X-CSRF-Token', csrfToken)
  return app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
}

function storeCookies(jar: Map<string, string>, response: Response) {
  for (const header of response.headers.getSetCookie()) {
    const pair = header.split(';', 1)[0]!
    const separator = pair.indexOf('=')
    jar.set(pair.slice(0, separator), pair.slice(separator + 1))
  }
}

it('allows the basket PUT preflight only for an allowlisted browser origin', async () => {
  const shopOrigin = 'http://127.0.0.1:43129'
  vi.stubEnv('CORS_ORIGIN', shopOrigin)
  const proxy = new Hono().use('*', ...securityMiddleware()).route('/shop', customerShopRoutes)
  const preflight = (origin: string) => proxy.request('/shop/basket', {
    method: 'OPTIONS',
    headers: {
      Origin: origin,
      'Access-Control-Request-Method': 'PUT',
      'Access-Control-Request-Headers': 'content-type,x-csrf-token',
    },
  })
  const allowed = await preflight(shopOrigin)
  expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe(shopOrigin)
  expect(allowed.headers.get('Access-Control-Allow-Methods')).toContain('PUT')
  expect((await preflight('https://untrusted.example.invalid')).headers.get('Access-Control-Allow-Origin')).toBeNull()
})

async function sendSuccess(transaction: Transaction, amount = transaction.amount) {
  const raw = JSON.stringify({ event: 'charge.success', data: { ...transaction, status: 'success', amount, id: providerEventId } })
  return app.request('/api/paystack/webhook', {
    method: 'POST',
    headers: { 'x-paystack-signature': createHmac('sha512', fixtureSecret).update(raw).digest('hex') },
    body: raw,
  })
}

beforeAll(async () => {
  vi.stubEnv('CUSTOMER_FARM_ID', farmId)
  vi.stubEnv('PAYSTACK_SECRET_KEY', fixtureSecret)
  vi.stubEnv('PAYSTACK_PUBLIC_KEY', '')
  vi.stubEnv('PUBLIC_APP_URL', 'https://os.example.invalid')
  vi.stubEnv('SHOP_CHECKOUT_PILOT_SECRET', 'local-quote-signing-fixture-at-least-32-bytes')
  vi.stubEnv('SHOP_CHECKOUT_PILOT_AREAS_JSON', JSON.stringify({
    farmId,
    areas: [{ id: 'fixture-zone', label: 'Fixture delivery area', deliveryFeeKobo: 32_537, slotCapacity: 3 }],
  }))
  vi.stubGlobal('fetch', vi.fn(providerFixture))

  await db.insert(farms).values({ id: farmId, name: 'Checkout fixture farm', slug: `checkout-${farmId}`, location: 'Fixture' })
  const passwordHash = await hashPassword('synthetic-customer-checkout-password')
  await db.insert(customerAccounts).values({ id: accountId, farmId, email, name: 'Synthetic customer', passwordHash })
  await db.insert(users).values({
    id: staffId, farmId, email: `owner-${farmId}@example.invalid`, name: 'Fixture owner', passwordHash, role: 'owner',
  })
  await db.insert(products).values([
    { id: plantainId, farmId, sku: 'PLT', name: 'Plantain', unit: 'kg', priceKobo: 125_000, familyBasketQuantity: 2 },
    { id: tomatoId, farmId, sku: 'TOM', name: 'Tomato', unit: 'kg', priceKobo: 80_000, familyBasketQuantity: 1 },
  ])
  await db.insert(inventoryItems).values([
    { farmId, sku: 'PLT', productId: plantainId, name: 'Plantain', category: 'Produce', unit: 'kg', quantity: 20 },
    { farmId, sku: 'TOM', productId: tomatoId, name: 'Tomato', category: 'Produce', unit: 'kg', quantity: 20 },
  ])
  await db.insert(shopDeliverySlots).values({
    id: slotId, farmId, label: 'Fixture delivery', dayOfWeek: (new Date().getUTCDay() + 2) % 7,
    startTime: '10:00', endTime: '13:00', cutoffHours: 2,
  })
})

afterAll(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it('verifies an account, restores its basket, confirms a quote, and reconciles one payment in Shop and OS', async () => {
  const cookies = new Map<string, string>()
  expect((await request('/shop/checkout/quote', { method: 'POST', body: {} })).status).toBe(401)
  expect((await request('/shop/basket', { method: 'PUT', body: familyBasket })).status).toBe(401)
  const original = await request('/shop/session', { cookies })
  storeCookies(cookies, original)
  expect((await original.json()).account).toBeNull()

  const verification = await createCustomerEmailVerificationToken(accountId)
  const verified = await request('/shop/verify-email', { method: 'POST', cookies, body: { token: verification.rawToken } })
  expect(verified.status).toBe(200)
  storeCookies(cookies, verified)
  const session = await request('/shop/session', { cookies })
  expect(await session.json()).toMatchObject({ csrfToken: cookies.get(SHOP_CSRF_COOKIE), account: { id: accountId } })
  expect(session.headers.get('Cache-Control')).toBe('no-store')
  expect(session.headers.getSetCookie()).toHaveLength(0)
  expect((await request('/shop/basket', { method: 'PUT', cookies, csrf: false, body: familyBasket })).status).toBe(403)
  expect((await request('/shop/basket', { method: 'PUT', cookies, body: familyBasket })).status).toBe(200)
  const draft = await (await request('/shop/basket', { cookies })).json()
  expect(draft.basket).toMatchObject(familyBasket)

  const catalogue = await (await request('/shop/catalog')).json()
  expect(catalogue.familyBasketAvailable).toBe(true)
  const slot = catalogue.deliverySlots.find((entry: { id: string }) => entry.id === slotId)
  expect(slot).toBeDefined()
  const delivery = { deliveryAreaId: 'fixture-zone', deliverySlotId: slotId, deliveryDate: slot.nextDeliveryDate }
  const legacy = await request('/shop/orders', {
    method: 'POST', cookies, body: { ...familyBasket, address: '7 Fixture Road', deliverySlotId: slotId, deliveryDate: slot.nextDeliveryDate },
  })
  expect(legacy.status).toBe(409)
  expect(await legacy.json()).toMatchObject({ code: 'checkout_quote_required' })
  const quoteResponse = await request('/shop/checkout/quote', { method: 'POST', cookies, body: { ...familyBasket, ...delivery } })
  expect(quoteResponse.status).toBe(200)
  const { quote } = await quoteResponse.json()
  expect(quote).toMatchObject({ subtotalKobo: 330_000, deliveryFeeKobo: 32_537, totalKobo: 362_537, currency: 'NGN' })
  expect(await db.select().from(orders).where(eq(orders.farmId, farmId))).toHaveLength(0)

  const acceptance = {
    ...familyBasket, ...delivery, address: '7 Fixture Road, Fixture delivery area',
    quoteVersion: quote.version, idempotencyKey: randomUUID(), recurrenceFrequency: 'weekly',
  }
  const place = (body = acceptance) => request('/shop/orders', { method: 'POST', cookies, body })
  const first = await place()
  expect([200, 201]).toContain(first.status)
  const accepted = await first.json()
  expect(accepted).toMatchObject({
    reference: expect.any(String),
    payment: { authorizationUrl: 'https://checkout.paystack.com/fixture-checkout' },
  })
  const second = await place()
  expect(second.ok).toBe(true)
  expect(await second.json()).toMatchObject({ reference: accepted.reference, payment: accepted.payment })
  const resume = await request('/shop/orders/resume', { method: 'POST', cookies, body: { idempotencyKey: acceptance.idempotencyKey } })
  expect(resume.ok).toBe(true)
  expect(await resume.json()).toMatchObject({ reference: accepted.reference, payment: accepted.payment })
  expect((await place({ ...acceptance, address: 'Different address' })).status).toBe(409)
  expect(providerRequests.filter((path) => path === '/transaction/initialize')).toHaveLength(1)
  expect((await (await request('/shop/basket', { cookies })).json()).basket.items).toHaveLength(0)
  const recurring = await (await request('/shop/recurring-orders', { cookies })).json()
  expect(recurring.recurringOrders).toMatchObject([{ frequency: 'weekly', familyBasketActive: true }])

  const [transaction] = transactions.values()
  expect(transaction).toMatchObject({ amount: 362_537, currency: 'NGN' })
  transaction!.status = 'failed'
  const failed = await (await request('/shop/orders', { cookies })).json()
  expect(failed.orders).toMatchObject([{ reference: accepted.reference, paymentStatus: 'unpaid' }])
  const retry = await request('/shop/orders/resume', { method: 'POST', cookies, body: { idempotencyKey: acceptance.idempotencyKey } })
  expect(retry.ok).toBe(true)
  expect(await retry.json()).toMatchObject({ reference: accepted.reference })
  expect(transactions.size).toBe(1)

  const staffCookies = new Map([[SESSION_COOKIE, await createSession(staffId)], [CSRF_COOKIE, generateCsrfToken()]])
  const providerReference = transaction!.reference
  transaction!.reference = 'different-provider-reference'
  transaction!.status = 'success'
  const unrelatedPayment = await request(`/api/sales/${accepted.orderId}/verify-payment`, { method: 'POST', cookies: staffCookies })
  expect(unrelatedPayment.status).toBe(409)
  transaction!.reference = providerReference

  expect((await sendSuccess(transaction!, 330_000)).status).toBe(422)
  expect((await sendSuccess(transaction!, 362_536.9)).status).toBe(400)
  expect((await sendSuccess(transaction!)).status).toBe(200)
  const replay = await sendSuccess(transaction!)
  expect(replay.status).toBe(200)
  expect(await replay.json()).toMatchObject({ alreadyApplied: true })
  const shop = await (await request('/shop/orders', { cookies })).json()
  const reviewedOrder = {
    reference: accepted.reference,
    paymentStatus: 'paid',
    status: 'confirmed',
    checkoutTotalKobo: 362_537,
    deliveryFeeKobo: 32_537,
    deliveryAreaLabel: 'Fixture delivery area',
  }
  expect(shop.orders).toMatchObject([reviewedOrder])
  const [order] = await db.select().from(orders).where(eq(orders.farmId, farmId))
  expect(order?.paymentStatus).toBe('paid')
  const attempts = await db.select().from(paymentAttempts).where(and(eq(paymentAttempts.farmId, farmId), eq(paymentAttempts.orderId, order!.id)))
  expect(attempts).toMatchObject([{ amountKobo: 362_537, status: 'success', providerReference: transaction!.reference }])
  expect(await db.select().from(invoices).where(eq(invoices.orderId, order!.id))).toMatchObject([
    { amountKobo: 362_537, snapshot: { deliveryFeeKobo: 32_537, amountKobo: 362_537 } },
  ])
  const os = await (await request('/api/sales', { cookies: staffCookies })).json()
  expect(os.orders).toMatchObject([{ ...reviewedOrder, hasInvoice: true }])
  const changeTotal = await request(`/api/sales/${order!.id}`, {
    method: 'PATCH', cookies: staffCookies, body: { totalAmount: 1 },
  })
  expect(changeTotal.status).toBe(409)
  const invoice = await request(`/api/sales/${order!.id}/invoice`, { cookies: staffCookies })
  expect(invoice.status).toBe(200)
  expect(await invoice.text()).toContain('Delivery fee ₦325.37')

  // Traceability uses the original purchase lines even after a catalogue change.
  await db.update(products).set({ name: 'Renamed after purchase' }).where(eq(products.id, plantainId))
  const traceability = await request('/api/traceability', { cookies: staffCookies })
  expect(traceability.status).toBe(200)
  expect(traceability.headers.get('Cache-Control')).toBe('private, no-store')
  const { lots } = await traceability.json()
  const lot = lots.find((entry: { orderId: string | null }) => entry.orderId === order!.id)
  expect(lot).toMatchObject({
    orderReference: accepted.reference,
    orderItems: [
      { name: 'Plantain', quantity: 2, unit: 'kg' },
      { name: 'Tomato', quantity: 1, unit: 'kg' },
    ],
  })
  const label = await request(`/api/traceability/${lot.id}/label.html`, { cookies: staffCookies })
  expect(label.status).toBe(200)
  expect(label.headers.get('Cache-Control')).toBe('private, no-store')
  const labelHtml = await label.text()
  expect(labelHtml).toContain('Plantain')
  expect(labelHtml).toContain('Tomato')
  expect(labelHtml).not.toContain('+1 more')
  expect((await request(`/api/traceability/${lot.id}/label.html`)).status).toBe(401)

  const slotPath = `/api/products/delivery-slots/${slotId}`
  const changeSlot = (path: string, body: unknown) => request(path, { method: 'PATCH', cookies: staffCookies, body })
  expect((await changeSlot(slotPath, { startTime: '14:00' })).status).toBe(400)
  expect((await changeSlot(slotPath, { startTime: '11:00' })).status).toBe(409)
  expect(await (await changeSlot(slotPath, { label: 'Revised label', active: false })).json()).toMatchObject({
    deliverySlot: { id: slotId, label: 'Revised label', active: false },
  })
  expect((await (await request('/shop/catalog')).json()).deliverySlots).toEqual([])
  expect((await (await request('/shop/orders', { cookies })).json()).orders).toMatchObject([reviewedOrder])

  const createSlot = (body: unknown) => request('/api/products/delivery-slots', { method: 'POST', cookies: staffCookies, body })
  expect((await createSlot({ label: 'Invalid window', dayOfWeek: 1, startTime: '14:00', endTime: '13:00' })).status).toBe(400)
  const created = await createSlot({ label: 'New window', dayOfWeek: 1, startTime: '10:00', endTime: '13:00' })
  expect(created.status).toBe(201)
  const newSlotId = (await created.json()).deliverySlot.id
  const edited = await changeSlot(`/api/products/delivery-slots/${newSlotId}`, { dayOfWeek: 2, startTime: '11:00' })
  expect(edited.status).toBe(200)
  expect(await edited.json()).toMatchObject({ deliverySlot: { id: newSlotId, dayOfWeek: 2 } })
  expect((await (await request('/shop/catalog')).json()).deliverySlots).toMatchObject([
    { id: newSlotId, dayOfWeek: 2 },
  ])
})
