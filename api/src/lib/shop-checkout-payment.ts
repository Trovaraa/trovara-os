import { and, eq, inArray, isNull, lte, ne, or } from 'drizzle-orm'
import { db } from '../db/index.js'
import { orders, paymentAttempts } from '../db/schema.js'
import { orderReference } from './customer-cart.js'
import { applySuccessfulPayment } from './order-payments.js'
import {
  authorizationUrlFromAccessCode,
  initializeTransaction,
  isPaystackConfigured,
  PAYSTACK_REQUEST_TIMEOUT_MS,
  verifyTransaction,
  type PaystackFailure,
} from './paystack.js'
import { publicShopBaseUrl } from './public-app-url.js'

type Attempt = typeof paymentAttempts.$inferSelect
type Order = typeof orders.$inferSelect
type OrderIdentity = Pick<Order, 'id' | 'farmId'>

export type ShopCheckoutPayment =
  | { state: 'ready'; attempt: Attempt; authorizationUrl: string }
  | { state: 'pending' | 'paid' | 'cancelled' }

const INITIALIZATION_LEASE_MS = PAYSTACK_REQUEST_TIMEOUT_MS * 3

function initializationFailureReason(failure: PaystackFailure): string {
  if (failure.status === 401 || failure.status === 403) return 'authentication_rejected'
  if (failure.status === 429) return 'rate_limited'
  if (failure.status == null) return 'request_failed'
  if (failure.code === 'invalid_response') return 'invalid_response'
  const details = `${failure.code ?? ''} ${failure.error.slice(0, 512)}`.toLowerCase()
  if (details.includes('callback')) return 'callback_rejected'
  if (details.includes('email')) return 'email_rejected'
  if (details.includes('duplicate') && details.includes('reference')) return 'duplicate_reference'
  return 'provider_rejected'
}

export function shopCheckoutPaymentReference(orderId: string): string {
  return `TRV-SHOP-${orderId.toUpperCase()}`
}

function ready(attempt: Attempt): ShopCheckoutPayment {
  return attempt.accessCode && attempt.status === 'initiated'
    ? { state: 'ready', attempt, authorizationUrl: authorizationUrlFromAccessCode(attempt.accessCode) }
    : { state: 'pending' }
}

async function loadCheckoutPayment(order: OrderIdentity) {
  const [row] = await db
    .select({ status: orders.status, paymentStatus: orders.paymentStatus, attempt: paymentAttempts })
    .from(orders)
    .leftJoin(paymentAttempts, and(
      eq(paymentAttempts.providerReference, shopCheckoutPaymentReference(order.id)),
      eq(paymentAttempts.orderId, orders.id),
      eq(paymentAttempts.farmId, orders.farmId),
    ))
    .where(and(eq(orders.id, order.id), eq(orders.farmId, order.farmId)))
    .limit(1)
  if (!row || row.status === 'cancelled') return { closed: 'cancelled' as const }
  if (row.paymentStatus === 'paid') return { closed: 'paid' as const }
  if (row.paymentStatus !== 'unpaid') return { closed: 'cancelled' as const }
  if (row.attempt?.status === 'success') return { closed: 'paid' as const }
  return { attempt: row.attempt }
}

async function currentPayment(order: OrderIdentity, offerLink: boolean): Promise<ShopCheckoutPayment> {
  const { closed, attempt } = await loadCheckoutPayment(order)
  if (closed) return { state: closed }
  return offerLink && attempt ? ready(attempt) : { state: 'pending' }
}

/** Recover the original payment reference. Never issue a second charge link for an ambiguous outcome. */
export async function resumeShopCheckoutPayment(
  order: OrderIdentity,
  verifyExisting: boolean,
): Promise<ShopCheckoutPayment> {
  const { closed, attempt } = await loadCheckoutPayment(order)
  if (closed) return { state: closed }
  if (!attempt) return { state: 'pending' }
  if (attempt.status === 'initiated' && !verifyExisting) return ready(attempt)
  if (!isPaystackConfigured()) return { state: 'pending' }

  // Bounded lease lets a process crash recover, while network I/O stays outside a DB transaction.
  const now = new Date()
  const until = new Date(now.getTime() + INITIALIZATION_LEASE_MS)
  const [claim] = await db.update(paymentAttempts)
    .set({ shopInitializationLeaseUntil: until })
    .where(and(
      eq(paymentAttempts.id, attempt.id),
      eq(paymentAttempts.status, attempt.status),
      inArray(paymentAttempts.status, ['initializing', 'initialization_unknown', 'initiated']),
      or(isNull(paymentAttempts.shopInitializationLeaseUntil), lte(paymentAttempts.shopInitializationLeaseUntil, now)),
    ))
    .returning()
  if (!claim) return currentPayment(order, false)

  const lease = and(
    eq(paymentAttempts.id, claim.id),
    eq(paymentAttempts.shopInitializationLeaseUntil, until),
    ne(paymentAttempts.status, 'success'),
    ne(paymentAttempts.status, 'abandoned'),
  )

  if (attempt.status !== 'initializing' || attempt.shopInitializationLeaseUntil) {
    const verified = await verifyTransaction(claim.providerReference)
    if (verified.ok) {
      if (verified.data.reference !== claim.providerReference ||
          verified.data.amount !== claim.amountKobo ||
          verified.data.currency !== claim.currency) {
        await db.update(paymentAttempts).set({ status: 'initialization_unknown' }).where(lease)
        return currentPayment(order, false)
      }
      if (verified.data.status === 'success') {
        await applySuccessfulPayment({
          reference: claim.providerReference,
          amountKobo: claim.amountKobo,
          currency: claim.currency,
          raw: verified.data.raw,
        })
        return currentPayment(order, false)
      }
      // The documented verify response has no checkout access code. An existing
      // provider reference without its hosted link must stay pending for review.
      if (attempt.status !== 'initiated') {
        await db.update(paymentAttempts).set({ status: 'initialization_unknown' }).where(lease)
        return currentPayment(order, false)
      }
      await db.update(paymentAttempts).set({ shopInitializationLeaseUntil: null }).where(lease)
      return currentPayment(order, true)
    }
    const referenceMissing = verified.status === 404 ||
      (verified.status === 400 && verified.code === 'transaction_not_found')
    if (attempt.status === 'initiated' || !referenceMissing) {
      // Timeout, authentication failure and other verification errors do not
      // establish that the provider reference is absent.
      return currentPayment(order, false)
    }
  }

  const beforeInitialize = await loadCheckoutPayment(order)
  if (beforeInitialize.closed) return { state: beforeInitialize.closed }
  if (beforeInitialize.attempt?.shopInitializationLeaseUntil?.getTime() !== until.getTime()) {
    return { state: 'pending' }
  }
  const email = claim.metadata?.email
  if (typeof email !== 'string') return { state: 'pending' }
  const reference = orderReference(order.id)
  const initialized = await initializeTransaction({
    email,
    amountKobo: claim.amountKobo,
    reference: claim.providerReference,
    callbackUrl: `${publicShopBaseUrl()}/?checkout=return`,
    metadata: {
      farmId: order.farmId,
      orderId: order.id,
      orderReference: reference,
      custom_fields: [
        { display_name: 'Order', variable_name: 'order_reference', value: reference },
      ],
    },
  })
  if (!initialized.ok || initialized.data.reference !== claim.providerReference ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(initialized.data.accessCode)) {
    console.warn('Shop checkout Paystack initialization failed', {
      status: initialized.ok ? null : initialized.status ?? null,
      reason: initialized.ok ? 'invalid_provider_checkout' : initializationFailureReason(initialized),
    })
    await db.update(paymentAttempts).set({
      status: 'initialization_unknown',
      updatedAt: new Date(),
    }).where(lease)
    return currentPayment(order, false)
  }
  await db.update(paymentAttempts).set({
    accessCode: initialized.data.accessCode,
    status: 'initiated',
    updatedAt: new Date(),
    shopInitializationLeaseUntil: null,
  }).where(lease)
  return currentPayment(order, true)
}
