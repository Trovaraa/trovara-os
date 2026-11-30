import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { beforeAll, expect, it } from 'vitest'
import { db } from '../db/index.js'
import { customerAccounts, customerContacts, farms, orderDeliveryReports, orderItems, orders, users } from '../db/schema.js'
import { renderAssistantDeliveryTable } from '../lib/assistant-customer-events.js'
import { createCustomerSession, CUSTOMER_SESSION_COOKIE } from '../lib/customer-accounts.js'
import { orderReference } from '../lib/customer-cart.js'
import { CSRF_COOKIE, csrfMiddleware, generateCsrfToken, SHOP_CSRF_COOKIE } from '../lib/csrf.js'
import { createSession, getUserFromSession, SESSION_COOKIE } from '../lib/session.js'
import { customerShopRoutes } from './customer-shop.js'
import { salesRoutes } from './sales.js'

const app = new Hono().use('*', csrfMiddleware)
  .route('/shop', customerShopRoutes)
  .route('/api/sales', salesRoutes)

const farmId = randomUUID()
const otherFarmId = randomUUID()
const ownerId = randomUUID()
const fieldWorkerId = randomUUID()
const otherOwnerId = randomUUID()
const accountId = randomUUID()
const otherAccountId = randomUUID()
const contactId = randomUUID()
const orderId = randomUUID()
const pendingOrderId = randomUUID()
const deliveredOrderId = randomUUID()
const concurrentOrderId = randomUUID()
const confirmationOrderId = randomUUID()
const emptyOrderId = randomUUID()
const plantain = { orderItemId: randomUUID(), quantity: 2 }
const tomatoes = { orderItemId: randomUUID(), quantity: 3 }
const egg = { orderItemId: randomUUID(), quantity: 1 }
const concurrentItem = { orderItemId: randomUUID(), quantity: 1 }
const deliveryItems = [plantain, tomatoes]
const confirmationItems = [
  { orderItemId: randomUUID(), quantity: 2 },
  { orderItemId: randomUUID(), quantity: 3 },
]

function authHeaders(token: string, sessionCookie: string, csrfCookie: string) {
  const csrf = generateCsrfToken()
  return { Cookie: `${sessionCookie}=${token}; ${csrfCookie}=${csrf}`, 'X-CSRF-Token': csrf }
}

let staff: ReturnType<typeof authHeaders>
let staffToken: string
let fieldWorker: ReturnType<typeof authHeaders>
let otherStaff: ReturnType<typeof authHeaders>
let buyer: ReturnType<typeof authHeaders>
let otherBuyer: ReturnType<typeof authHeaders>

beforeAll(async () => {
  await db.insert(farms).values([farmId, otherFarmId].map((id) => ({
    id, name: 'Delivery report fixture farm', slug: `delivery-report-${id}`, location: 'Fixture',
  })))
  const staffUsers = [
    { id: ownerId, farmId, role: 'owner', name: 'Owner' },
    { id: fieldWorkerId, farmId, role: 'field_worker', name: 'Field worker' },
    { id: otherOwnerId, farmId: otherFarmId, role: 'owner', name: 'Other owner' },
  ] as const
  await db.insert(users).values(staffUsers.map((user) => ({
    ...user, email: `${user.id}@example.invalid`, passwordHash: 'unused',
  })))
  await db.insert(customerAccounts).values([accountId, otherAccountId].map((id) => ({
    id, farmId, email: `${id}@example.invalid`, name: 'Fixture customer', passwordHash: 'unused', emailVerifiedAt: new Date(),
  })))
  await db.insert(customerContacts).values({ id: contactId, farmId, customerAccountId: accountId, channel: 'web', externalId: accountId })
  const statuses = [
    { id: orderId, status: 'dispatched' },
    { id: pendingOrderId, status: 'pending' },
    { id: deliveredOrderId, status: 'delivered' },
    { id: concurrentOrderId, status: 'dispatched' },
    { id: confirmationOrderId, status: 'dispatched' },
    { id: emptyOrderId, status: 'delivered' },
  ] as const
  await db.insert(orders).values(statuses.map((entry) => ({
    ...entry, farmId, customerContactId: contactId, customerName: 'Fixture customer',
    produce: 'Fixture produce', quantity: 1, unit: 'kg', source: 'web', paymentStatus: 'paid' as const,
  })))
  await db.insert(orderItems).values([
    { id: plantain.orderItemId, orderId, productName: 'Plantain', quantity: plantain.quantity, unit: 'kg' },
    { id: tomatoes.orderItemId, orderId, productName: 'Tomatoes', quantity: tomatoes.quantity, unit: 'kg' },
    { id: egg.orderItemId, orderId: deliveredOrderId, productName: 'Egg', quantity: egg.quantity },
    { id: concurrentItem.orderItemId, orderId: concurrentOrderId, productName: 'Banana', quantity: concurrentItem.quantity },
    ...confirmationItems.map(({ orderItemId: id, quantity }) => ({
      id, orderId: confirmationOrderId, productName: 'Mango', quantity, unit: 'kg',
    })),
  ])
  staffToken = await createSession(ownerId)
  staff = authHeaders(staffToken, SESSION_COOKIE, CSRF_COOKIE)
  fieldWorker = authHeaders(await createSession(fieldWorkerId), SESSION_COOKIE, CSRF_COOKIE)
  otherStaff = authHeaders(await createSession(otherOwnerId), SESSION_COOKIE, CSRF_COOKIE)
  buyer = authHeaders(await createCustomerSession(accountId), CUSTOMER_SESSION_COOKIE, SHOP_CSRF_COOKIE)
  otherBuyer = authHeaders(await createCustomerSession(otherAccountId), CUSTOMER_SESSION_COOKIE, SHOP_CSRF_COOKIE)
})

const staffPath = `/api/sales/${orderId}/delivery-handoff`
const buyerPath = `/shop/orders/${orderId}/delivery-receipt`

function submit(path: string, items: typeof deliveryItems, auth?: HeadersInit) {
  return post(path, { items }, auth)
}

function post(path: string, body: unknown, auth?: HeadersInit) {
  const headers = new Headers(auth)
  headers.set('Content-Type', 'application/json')
  return app.request(path, { method: 'POST', headers, body: JSON.stringify(body) })
}

it('requires staff permissions, farm scope, customer ownership and CSRF', async () => {
  expect((await submit(staffPath, deliveryItems, fieldWorker)).status).toBe(403)
  expect((await submit(staffPath, deliveryItems, otherStaff)).status).toBe(404)
  expect((await submit(staffPath, deliveryItems, { Cookie: staff.Cookie })).status).toBe(403)
  expect((await submit(buyerPath, deliveryItems)).status).toBe(401)
  expect((await submit(buyerPath, deliveryItems, { Cookie: buyer.Cookie })).status).toBe(403)
  expect((await submit(buyerPath, deliveryItems, otherBuyer)).status).toBe(404)
  expect(await (await app.request('/shop/orders', { headers: otherBuyer })).json()).toEqual({ orders: [] })
  expect(await db.select().from(orderDeliveryReports).where(eq(orderDeliveryReports.orderId, orderId))).toEqual([])
})

it('rejects reports before dispatch and requires exactly one valid quantity per order line', async () => {
  expect((await submit(`/api/sales/${pendingOrderId}/delivery-handoff`, deliveryItems, staff)).status).toBe(409)
  expect((await submit(`/shop/orders/${pendingOrderId}/delivery-receipt`, deliveryItems, buyer)).status).toBe(409)
  for (const items of [[plantain], [plantain, plantain], [plantain, egg], [plantain, { ...tomatoes, quantity: -1 }], [plantain, { ...tomatoes, quantity: 0.5 }], [plantain, { ...tomatoes, quantity: 2_147_483_648 }]]) {
    expect((await submit(staffPath, items, staff)).status).toBe(400)
  }
  const staffList = await (await app.request('/api/sales', { headers: staff })).json()
  const buyerList = await (await app.request('/shop/orders', { headers: buyer })).json()
  for (const list of [staffList, buyerList]) {
    expect(list.orders).toContainEqual(expect.objectContaining({
      id: orderId,
      items: expect.arrayContaining(deliveryItems.map((line) => expect.objectContaining(line))),
      deliveryVerification: { dispatch: null, customer: null },
    }))
  }
})

it('compares independent reports by line, preserves quantities and exposes no reporter IDs', async () => {
  const handoff = await submit(staffPath, deliveryItems, staff)
  expect(handoff.status).toBe(200)
  const { deliveryVerification: first } = await handoff.json()
  expect(first).toEqual({ dispatch: { recordedAt: expect.any(String), items: deliveryItems }, customer: null })
  const beforeReceipt = await (await app.request('/shop/orders', { headers: buyer })).json()
  expect(beforeReceipt.orders).toContainEqual(expect.objectContaining({
    id: orderId, deliveryVerification: { dispatch: null, customer: null },
  }))

  const received = [{ ...plantain, quantity: 0 }, { ...tomatoes, quantity: 4 }]
  const receipt = await submit(buyerPath, received, buyer)
  expect(receipt.status).toBe(200)
  const { deliveryVerification: receiptOnly } = await receipt.json()
  expect(receiptOnly).toEqual({ dispatch: null, customer: { recordedAt: expect.any(String), items: received } })
  const both = { dispatch: first.dispatch, customer: receiptOnly.customer }
  const repeated = await submit(staffPath, [...deliveryItems].reverse(), staff)
  expect(repeated.status).toBe(200)
  expect(await repeated.json()).toEqual({ deliveryVerification: both })
  const repeatedReceipt = await submit(buyerPath, [...received].reverse(), buyer)
  expect(repeatedReceipt.status).toBe(200)
  expect(await repeatedReceipt.json()).toEqual({ deliveryVerification: receiptOnly })
  expect((await submit(buyerPath, deliveryItems, buyer)).status).toBe(409)
  expect((await post(buyerPath, { confirmed: true }, buyer)).status).toBe(409)

  for (const [path, auth, deliveryVerification] of [['/shop/orders', buyer, receiptOnly], ['/api/sales', staff, both]] as const) {
    const list = await (await app.request(path, { headers: auth })).json()
    expect(list.orders).toContainEqual(expect.objectContaining({
      id: orderId, status: 'dispatched', paymentStatus: 'paid', deliveryVerification,
    }))
  }
  const saved = await db.select().from(orderDeliveryReports).where(eq(orderDeliveryReports.orderId, orderId))
  expect(saved).toHaveLength(2)
  expect(saved).toEqual(expect.arrayContaining([
    expect.objectContaining({ side: 'dispatch', actorId: ownerId }),
    expect.objectContaining({ side: 'customer', actorId: accountId }),
  ]))
})

it('allows an existing delivered order to be reported by the customer first', async () => {
  const path = `/shop/orders/${deliveredOrderId}/delivery-receipt`
  const result = await submit(path, [egg], buyer)
  expect(result.status).toBe(200)
  const original = await result.json()
  expect(original).toEqual({
    deliveryVerification: { dispatch: null, customer: { recordedAt: expect.any(String), items: [egg] } },
  })
  const confirmed = await post(path, { confirmed: true }, buyer)
  expect(confirmed.status).toBe(200)
  expect(await confirmed.json()).toEqual(original)
  expect((await submit(`/api/sales/${deliveredOrderId}/delivery-handoff`, [egg], staff)).status).toBe(200)
})

it('records the original quantities on Yes even when dispatch reports a mismatch', async () => {
  const path = `/shop/orders/${confirmationOrderId}/delivery-receipt`
  const dispatched = confirmationItems.map((item) => ({ ...item, quantity: 0 }))
  expect((await submit(`/api/sales/${confirmationOrderId}/delivery-handoff`, dispatched, staff)).status).toBe(200)
  expect((await post(path, { confirmed: true }, { Cookie: buyer.Cookie })).status).toBe(403)
  expect((await post(path, { confirmed: true }, otherBuyer)).status).toBe(404)

  const response = await post(path, { confirmed: true }, buyer)
  expect(response.status).toBe(200)
  const receipt = await response.json()
  expect(receipt).toEqual({ deliveryVerification: {
    dispatch: null,
    customer: { recordedAt: expect.any(String), items: expect.arrayContaining(confirmationItems) },
  } })
  expect(receipt.deliveryVerification.customer.items).toHaveLength(confirmationItems.length)
  const retry = await post(path, { confirmed: true }, buyer)
  expect(retry.status).toBe(200)
  expect(await retry.json()).toEqual(receipt)

  const list = await (await app.request('/api/sales', { headers: staff })).json()
  expect(list.orders).toContainEqual(expect.objectContaining({
    id: confirmationOrderId,
    status: 'dispatched', paymentStatus: 'paid',
    deliveryVerification: {
      dispatch: { recordedAt: expect.any(String), items: dispatched },
      customer: receipt.deliveryVerification.customer,
    },
  }))

  const user = await getUserFromSession(staffToken)
  if (!user) throw new Error('Expected authenticated fixture owner')
  const reference = orderReference(confirmationOrderId)
  const question = `Show the delivery table for ${reference}`
  const webTable = await renderAssistantDeliveryTable(user, question)
  const telegramTable = await renderAssistantDeliveryTable(user, question, true)
  for (const { quantity } of confirmationItems) {
    expect(webTable).toContain(`| ${quantity} kg | 0 kg | ${quantity} kg |`)
    expect(telegramTable).toContain(`Ordered ${quantity} kg · Dispatch handoff 0 kg · Customer confirmed ${quantity} kg`)
  }
  for (const table of [webTable, telegramTable]) {
    expect(table).toContain(`Order ${reference}`)
    expect(table).not.toContain('Fixture customer')
  }
})

it('rejects invalid confirmation bodies and an affirmative response for an order without items', async () => {
  const path = `/shop/orders/${concurrentOrderId}/delivery-receipt`
  for (const body of [{ confirmed: false }, { confirmed: 'true' }, { confirmed: true, items: [concurrentItem] }, { confirmed: true, extra: true }, {}]) {
    expect((await post(path, body, buyer)).status).toBe(400)
  }
  const empty = await post(`/shop/orders/${emptyOrderId}/delivery-receipt`, { confirmed: true }, buyer)
  expect(empty.status).toBe(400)
  expect(await empty.json()).toEqual({ error: 'This order has no items to confirm.' })
  expect((await post(`/shop/orders/${pendingOrderId}/delivery-receipt`, { confirmed: true }, buyer)).status).toBe(409)
  expect(await db.select().from(orderDeliveryReports).where(eq(orderDeliveryReports.orderId, emptyOrderId))).toEqual([])
})

it('serializes concurrent submissions for the same report', async () => {
  const path = `/api/sales/${concurrentOrderId}/delivery-handoff`
  const responses = await Promise.all([
    submit(path, [concurrentItem], staff),
    submit(path, [{ ...concurrentItem, quantity: 0 }], staff),
  ])
  expect(responses.map((res) => res.status).sort()).toEqual([200, 409])
  expect(await db.select().from(orderDeliveryReports).where(eq(orderDeliveryReports.orderId, concurrentOrderId))).toHaveLength(1)
})
