import { createHash } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../db/index.js'
import {
  customerContacts,
  customerDraftBaskets,
  customerRecurringOrders,
  orderItems,
  orders,
  paymentAttempts,
  shopCheckoutAcceptances,
} from '../db/schema.js'
import { orderReference, type CatalogItem } from './customer-cart.js'
import { publishCustomerOrder } from './customer-orders.js'
import { checkDailyOrderVelocity, MAX_ORDER_VALUE_KOBO } from './order-abuse-controls.js'
import { quoteShopCheckout } from './shop-checkout-quote.js'
import { resumeShopCheckoutPayment, shopCheckoutPaymentReference } from './shop-checkout-payment.js'
import { nextShopRecurringCheckout, SHOP_DELIVERY_TIME_ZONE } from './shop-delivery-windows.js'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Account = { id: string; farmId: string; name: string; email: string; phone: string | null }
type BasketItem = { productId: string; quantity: number }
type Frequency = 'weekly' | 'fortnightly' | 'monthly'
type CheckoutSelector = { idempotencyKey: string } | { orderId: string }
type Request = {
  idempotencyKey: string
  quoteVersion: string
  items: BasketItem[]
  familyBasketActive?: boolean
  address: string
  phone?: string
  deliveryAreaId: string
  deliverySlotId: string
  deliveryDate: string
  recurrenceFrequency?: Frequency
  recurringOrderId?: string
}

function canonicalBasket(items: BasketItem[]): string {
  return JSON.stringify(items.map(({ productId, quantity }) => [productId, quantity]).sort())
}

function fingerprint(request: Request): string {
  return createHash('sha256').update(JSON.stringify([
    request.quoteVersion,
    canonicalBasket(request.items),
    request.familyBasketActive ?? false,
    request.address,
    request.phone ?? null,
    request.deliveryAreaId,
    request.deliverySlotId,
    request.deliveryDate,
    request.recurrenceFrequency ?? null,
    request.recurringOrderId ?? null,
  ])).digest('hex')
}

async function getAcceptedOrder(tx: Transaction, account: Account, selector: CheckoutSelector) {
  const byKey = 'idempotencyKey' in selector
  if (byKey) {
    // A same-key resume waits if the original creation is still committing.
    const key = `shop-checkout-request:${account.farmId}:${account.id}:${selector.idempotencyKey.toLowerCase()}`
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`)
  }
  const [accepted] = await tx.select({ acceptance: shopCheckoutAcceptances, order: orders })
    .from(shopCheckoutAcceptances)
    .innerJoin(orders, and(eq(orders.id, shopCheckoutAcceptances.orderId), eq(orders.farmId, account.farmId)))
    .where(and(
      eq(shopCheckoutAcceptances.farmId, account.farmId),
      eq(shopCheckoutAcceptances.accountId, account.id),
      byKey ? eq(shopCheckoutAcceptances.idempotencyKey, selector.idempotencyKey)
        : eq(shopCheckoutAcceptances.orderId, selector.orderId),
    ))
    .limit(1)
  return accepted
}

async function checkoutResponse(order: typeof orders.$inferSelect, recurrenceSaved: boolean, verifyExisting: boolean) {
  const payment = await resumeShopCheckoutPayment(order, verifyExisting)
  return {
    orderId: order.id,
    reference: orderReference(order.id),
    recurrenceSaved,
    paymentState: payment.state,
    ...(payment.state === 'ready' && {
      payment: { authorizationUrl: payment.authorizationUrl, amountKobo: payment.attempt.amountKobo },
    }),
  }
}

export async function resumeShopCheckout(account: Account, selector: CheckoutSelector) {
  const saved = await db.transaction((tx) => getAcceptedOrder(tx, account, selector))
  if (!saved) return null
  return checkoutResponse(saved.order, saved.acceptance.recurrenceSaved, true)
}

export async function createShopCheckout(account: Account, request: Request) {
  const requestHash = fingerprint(request)
  const outcome = await db.transaction(async (tx) => {
    const saved = await getAcceptedOrder(tx, account, { idempotencyKey: request.idempotencyKey })
    if (saved) {
      if (saved.acceptance.requestHash !== requestHash) {
        return { status: 409 as const, issue: {
          code: 'checkout_request_changed',
          error: 'This checkout already belongs to an order. Reopen that order before starting another checkout.',
        } }
      }
      return { order: saved.order, recurrenceSaved: saved.acceptance.recurrenceSaved, created: false as const }
    }

    // Quote and reserve under one farm lock to serialize concurrent pilot sales.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`shop-checkout-farm:${account.farmId}`}, 0))`)
    const [pending] = await tx.select({ orderId: orders.id })
      .from(shopCheckoutAcceptances)
      .innerJoin(orders, and(eq(orders.id, shopCheckoutAcceptances.orderId), eq(orders.farmId, account.farmId)))
      .where(and(
        eq(shopCheckoutAcceptances.farmId, account.farmId),
        eq(shopCheckoutAcceptances.accountId, account.id),
        eq(orders.paymentStatus, 'unpaid'),
        inArray(orders.status, ['pending', 'confirmed']),
      )).limit(1)
    if (pending) {
      return { status: 409 as const, issue: {
        code: 'checkout_already_pending',
        error: 'You have an unpaid checkout. Reopen it to continue payment.',
        orderId: pending.orderId,
        reference: orderReference(pending.orderId),
      } }
    }
    let recurringPlan: typeof customerRecurringOrders.$inferSelect | undefined
    if (request.recurringOrderId) {
      ;[recurringPlan] = await tx.select().from(customerRecurringOrders).where(and(
        eq(customerRecurringOrders.id, request.recurringOrderId),
        eq(customerRecurringOrders.farmId, account.farmId),
        eq(customerRecurringOrders.accountId, account.id),
        eq(customerRecurringOrders.active, true),
      )).for('update')
      if (!recurringPlan) {
        return { status: 400 as const, issue: { code: 'recurring_order_unavailable', error: 'That recurring basket is no longer active.' } }
      }
    }

    const familyBasketActive = recurringPlan?.familyBasketActive || request.familyBasketActive === true
    const quoted = await quoteShopCheckout({
      accountId: account.id,
      farmId: account.farmId,
      items: request.items,
      familyBasketActive,
      deliveryAreaId: request.deliveryAreaId,
      deliverySlotId: request.deliverySlotId,
      deliveryDate: request.deliveryDate,
    }, tx, { version: request.quoteVersion })
    if (quoted.issue) return { status: quoted.status, issue: quoted.issue }
    const { quote } = quoted
    if (quote.totalKobo > MAX_ORDER_VALUE_KOBO) {
      return { status: 400 as const, issue: { code: 'checkout_total_too_large', error: 'This order exceeds our online limit.' } }
    }

    const contactFilter = and(
      eq(customerContacts.farmId, account.farmId),
      eq(customerContacts.channel, 'web'),
      eq(customerContacts.externalId, account.id),
    )
    const [existing] = await tx.select({ id: customerContacts.id }).from(customerContacts).where(contactFilter).limit(1)
    if (existing) {
      const velocity = await checkDailyOrderVelocity(account.farmId, existing.id, tx)
      if (!velocity.ok) return { status: 400 as const, issue: { code: velocity.code, error: velocity.message } }
    }
    const phone = request.phone || account.phone
    const [contact] = await tx.insert(customerContacts).values({
      farmId: account.farmId,
      channel: 'web',
      externalId: account.id,
      customerAccountId: account.id,
      name: account.name,
      phone,
    }).onConflictDoUpdate({
      target: [customerContacts.farmId, customerContacts.channel, customerContacts.externalId],
      set: { customerAccountId: account.id, name: account.name, phone, updatedAt: new Date() },
    }).returning({ id: customerContacts.id })

    const [order] = await tx.insert(orders).values({
      farmId: account.farmId,
      customerContactId: contact.id,
      customerName: account.name,
      customerPhone: phone,
      source: 'web',
      notes: `Delivery: ${request.address}`,
      paymentStatus: 'unpaid',
      currency: quote.currency,
      totalAmount: Math.round(quote.totalKobo / 100),
      deliveryDate: quote.deliveryDate,
      deliverySlotId: quote.deliverySlotId,
      deliveryAreaId: quote.deliveryAreaId,
      deliveryAreaLabel: quote.deliveryAreaLabel,
      deliveryFeeKobo: quote.deliveryFeeKobo,
    }).returning()
    const items = quote.items.map(({ name, ...item }) => ({ ...item, orderId: order.id, productName: name }))
    await tx.insert(orderItems).values(items)
    await tx.insert(paymentAttempts).values({
      orderId: order.id,
      farmId: order.farmId,
      entityCode: order.entityCode,
      providerReference: shopCheckoutPaymentReference(order.id),
      amountKobo: quote.totalKobo,
      currency: quote.currency,
      status: 'initializing',
      metadata: { email: account.email, orderReference: orderReference(order.id) },
    })

    const frequency = (recurringPlan?.frequency as Frequency | undefined) ?? request.recurrenceFrequency
    if (frequency) {
      const details = {
        items: request.items,
        familyBasketActive,
        deliverySlotId: quote.deliverySlotId,
        address: request.address,
        phone,
        lastOrderId: order.id,
        nextCheckoutAt: nextShopRecurringCheckout(new Date(quote.deliveryStartsAt), frequency, SHOP_DELIVERY_TIME_ZONE),
      }
      if (recurringPlan) {
        await tx.update(customerRecurringOrders).set({ ...details, updatedAt: new Date() })
          .where(eq(customerRecurringOrders.id, recurringPlan.id))
      } else {
        await tx.insert(customerRecurringOrders).values({
          ...details,
          accountId: account.id,
          farmId: account.farmId,
          frequency,
        })
      }
    }
    const recurrenceSaved = Boolean(frequency)
    await tx.insert(shopCheckoutAcceptances).values({
      orderId: order.id,
      farmId: account.farmId,
      accountId: account.id,
      idempotencyKey: request.idempotencyKey,
      requestHash,
      recurrenceSaved,
    })
    const draftScope = and(eq(customerDraftBaskets.accountId, account.id), eq(customerDraftBaskets.farmId, account.farmId))
    const [basket] = await tx.select().from(customerDraftBaskets).where(draftScope).for('update')
    if (basket?.familyBasketActive === familyBasketActive && canonicalBasket(basket.items) === canonicalBasket(request.items)) {
      await tx.update(customerDraftBaskets).set({ items: [], familyBasketActive: false, updatedAt: new Date() }).where(draftScope)
    }
    return {
      created: true as const,
      order,
      recurrenceSaved,
      publish: {
        order,
        channel: 'web' as const,
        contactId: contact.id,
        address: request.address,
        items,
        catalog: quoted.catalog.map((product) => ({
          ...product,
          provenance: product.provenance as CatalogItem['provenance'],
        })),
        totalKobo: quote.totalKobo,
        deliveryFeeKobo: quote.deliveryFeeKobo,
      },
    }
  })
  if (outcome.issue) return outcome
  if (outcome.created) {
    // Deliver notifications only for the winning creation, after committing the order.
    void publishCustomerOrder(outcome.publish).catch(() => console.error('Shop order notifications failed:', outcome.order.id))
  }
  return {
    status: outcome.created ? 201 as const : 200 as const,
    result: await checkoutResponse(outcome.order, outcome.recurrenceSaved, false),
  }
}
