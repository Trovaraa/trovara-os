import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { and, count, eq, gt, inArray, isNull, or, sum } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/index.js'
import { inventoryItems, orderItems, orders, products, shopDeliverySlots } from '../db/schema.js'
import { MAX_ORDER_VALUE_KOBO } from './order-abuse-controls.js'
import { isPaystackConfigured } from './paystack.js'
import { shopDeliveryWindowOn } from './shop-delivery-windows.js'

const INTEGER_LIMIT = 2_147_483_647
const QUOTE_MS = 10 * 60 * 1000
const areaIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
const areaSchema = z.object({
  id: areaIdSchema,
  label: z.string().trim().min(1).max(100),
  deliveryFeeKobo: z.number().int().min(0).max(INTEGER_LIMIT),
  slotCapacity: z.number().int().positive().max(INTEGER_LIMIT),
})
const pilotSchema = z.object({
  farmId: z.string().uuid(),
  areas: z.array(areaSchema).nonempty().max(50)
    .refine((areas) => new Set(areas.map(({ id }) => id)).size === areas.length),
})

export const shopCheckoutSelectionSchema = z.object({
  deliveryAreaId: areaIdSchema,
  deliverySlotId: z.string().uuid(),
  deliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
})

type ShopCheckoutTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type ShopCheckoutReader = typeof db | ShopCheckoutTransaction
type BasketItem = { productId: string; quantity: number }
type QuoteInput = z.infer<typeof shopCheckoutSelectionSchema> & {
  accountId: string
  farmId: string
  familyBasketActive: boolean
  items: BasketItem[]
}
type Pilot = { status: 'disabled' | 'unavailable' } | {
  status: 'ready'
  areas: z.infer<typeof areaSchema>[]
  secret: string
}

export function readShopCheckoutPilot(farmId: string): Pilot {
  const raw = process.env.SHOP_CHECKOUT_PILOT_AREAS_JSON?.trim()
  if (!raw) return { status: 'disabled' }

  let result
  try {
    result = pilotSchema.safeParse(JSON.parse(raw))
  } catch {
    return { status: 'unavailable' }
  }
  if (!result.success) return { status: 'unavailable' }
  if (result.data.farmId.toLowerCase() !== farmId.toLowerCase()) return { status: 'disabled' }
  const secret = process.env.SHOP_CHECKOUT_PILOT_SECRET?.trim()
  if (!secret || Buffer.byteLength(secret) < 32 || !isPaystackConfigured()) {
    return { status: 'unavailable' }
  }
  return { status: 'ready', areas: result.data.areas, secret }
}

export function publicShopCheckoutPilot(farmId: string) {
  const pilot = readShopCheckoutPilot(farmId)
  return {
    enabled: pilot.status !== 'disabled',
    areas: pilot.status === 'ready' ? pilot.areas.map(({ id, label }) => ({ id, label })) : [],
  }
}

export async function shopProductsForBasket(
  farmId: string,
  items: BasketItem[],
  familyBasketActive: boolean,
  reader: ShopCheckoutReader = db,
) {
  const requestedProducts = inArray(products.id, items.map(({ productId }) => productId))
  const basketQuery = reader
    .select({
      id: products.id,
      name: products.name,
      unit: products.unit,
      priceKobo: products.priceKobo,
      currency: products.currency,
      provenance: products.provenance,
      active: products.active,
      familyBasketQuantity: products.familyBasketQuantity,
    })
    .from(products)
    .where(and(
      eq(products.farmId, farmId),
      familyBasketActive
        ? or(requestedProducts, gt(products.familyBasketQuantity, 0))
        : and(requestedProducts, eq(products.active, true)),
    ))

  const rows = await (reader === db ? basketQuery : basketQuery.for('share'))

  if (familyBasketActive) {
    const standard = rows.filter((product) => product.familyBasketQuantity > 0)
    if (!standard.length || standard.some((product) => !product.active)) {
      return { issue: {
        code: 'family_basket_unavailable',
        error: 'The Family Basket is temporarily unavailable. You can still shop for individual products.',
      } }
    }

    const quantities = new Map(items.map(({ productId, quantity }) => [productId, quantity]))
    if (standard.some((product) => (quantities.get(product.id) ?? 0) < product.familyBasketQuantity)) {
      return { issue: {
        code: 'family_basket_changed',
        error: 'Review the Family Basket and include all standard quantities before continuing.',
      } }
    }
  }

  const requestedIds = new Set(items.map(({ productId }) => productId))
  const catalog = rows.filter((product) => product.active && requestedIds.has(product.id))
  if (catalog.length !== items.length) {
    return { issue: { code: 'product_unavailable', error: 'One or more products are unavailable.' } }
  }
  return { catalog }
}

// Only known one-to-one labels are equivalent. A pack or other unconfigured conversion fails closed.
const STOCK_UNITS: Record<string, string> = {
  kg: 'kg', bag: 'bags', bags: 'bags', crate: 'crates', crates: 'crates',
  litre: 'liters', liter: 'liters', litres: 'liters', liters: 'liters',
  piece: 'units', pieces: 'units', unit: 'units', units: 'units',
}

type QuoteDetails = {
  items: {
    productId: string
    name: string
    unit: string
    quantity: number
    unitPriceKobo: number
    lineTotalKobo: number
  }[]
  subtotalKobo: number
  deliveryFeeKobo: number
  totalKobo: number
  currency: 'NGN'
  deliveryAreaId: string
  deliveryAreaLabel: string
  deliverySlotId: string
  deliverySlotLabel: string
  deliveryDate: string
  deliveryStartTime: string
  deliveryEndTime: string
  deliveryStartsAt: string
}
export type ShopCheckoutQuote = QuoteDetails & { version: string; expiresAt: string }

function quoteSignature(secret: string, payload: string) {
  return createHmac('sha256', secret).update('trovara-shop-checkout-v1:').update(payload).digest('hex')
}

export function signShopCheckoutQuote(secret: string, fingerprint: string, expiresAt: number): string {
  const payload = `${expiresAt}.${fingerprint}`
  return `${payload}.${quoteSignature(secret, payload)}`
}

export function shopCheckoutQuoteMatches(params: {
  version: string
  secret: string
  fingerprint: string
  now: number
  cutoff: number
}): boolean {
  const [expiry, digest, signature] = params.version.split('.')
  if (!/^\d{13}\.[a-f0-9]{64}\.[a-f0-9]{64}$/.test(params.version)) return false
  const expiresAt = Number(expiry)
  if (expiresAt < params.now || expiresAt > params.cutoff || digest !== params.fingerprint) return false
  const expected = quoteSignature(params.secret, `${expiry}.${digest}`)
  return timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))
}

function quoteIssue(status: 400 | 409 | 503, code: string, error: string, quote?: ShopCheckoutQuote) {
  return { status, issue: { code, error, ...(quote && { quote }) } }
}

export async function quoteShopCheckout(
  input: QuoteInput,
  reader: ShopCheckoutReader = db,
  options: { version?: string; now?: Date } = {},
) {
  const pilot = readShopCheckoutPilot(input.farmId)
  if (pilot.status !== 'ready') {
    return quoteIssue(503, 'checkout_unavailable', 'Online checkout is unavailable right now.')
  }
  const area = pilot.areas.find(({ id }) => id === input.deliveryAreaId)
  if (!area) {
    return quoteIssue(400, 'delivery_area_unavailable', 'Choose a delivery area we currently serve.')
  }

  const slotQuery = reader
    .select()
    .from(shopDeliverySlots)
    .where(and(eq(shopDeliverySlots.farmId, input.farmId), eq(shopDeliverySlots.id, input.deliverySlotId), eq(shopDeliverySlots.active, true)))
    .limit(1)
  const [slot] = await (reader === db ? slotQuery : slotQuery.for('share'))
  const delivery = slot && shopDeliveryWindowOn(slot, input.deliveryDate)
  const now = options.now?.getTime() ?? Date.now()
  if (!delivery || now > delivery.orderCutoffAt.getTime()) {
    return quoteIssue(409, 'delivery_window_changed', 'This delivery window is no longer available. Choose another window.')
  }

  const selection = await shopProductsForBasket(input.farmId, input.items, input.familyBasketActive, reader)
  if (selection.issue) return { status: 409 as const, issue: selection.issue }

  const byProductId = new Map(selection.catalog.map((row) => [row.id, row]))
  const lines: QuoteDetails['items'] = []
  for (const { productId, quantity } of input.items) {
    const product = byProductId.get(productId)
    if (!product || product.currency !== 'NGN' || product.priceKobo <= 0) {
      return quoteIssue(409, 'product_price_unavailable', 'A product does not currently have an online price.')
    }
    const lineTotalKobo = quantity * product.priceKobo
    lines.push({ productId, name: product.name, unit: product.unit, quantity, unitPriceKobo: product.priceKobo, lineTotalKobo })
  }
  const subtotalKobo = lines.reduce((sumKobo, line) => sumKobo + line.lineTotalKobo, 0)
  const totalKobo = subtotalKobo + area.deliveryFeeKobo
  if (!(totalKobo <= Math.min(MAX_ORDER_VALUE_KOBO, INTEGER_LIMIT))) {
    return quoteIssue(400, 'checkout_total_too_large', 'This order is too large for online checkout.')
  }

  const productIds = lines.map(({ productId }) => productId)
  // Read stock and outstanding quantities in one database snapshot. Dispatch
  // updates live stock, after which the order no longer counts as reserved.
  const reservations = reader
    .select({ productId: orderItems.productId, quantity: sum(orderItems.quantity).as('reserved_quantity') })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(and(eq(orders.farmId, input.farmId), inArray(orders.status, ['pending', 'confirmed']), inArray(orderItems.productId, productIds)))
    .groupBy(orderItems.productId)
    .as('checkout_reservations')
  const stockQuery = reader
    .select({
      productId: inventoryItems.productId,
      quantity: inventoryItems.quantity,
      unit: inventoryItems.unit,
      reservedQuantity: reservations.quantity,
    })
    .from(inventoryItems)
    .leftJoin(reservations, eq(reservations.productId, inventoryItems.productId))
    .where(and(eq(inventoryItems.farmId, input.farmId), inArray(inventoryItems.productId, productIds)))
  const stock = await (reader === db ? stockQuery : stockQuery.for('share', { of: inventoryItems }))
  const stockById = new Map(stock.map((row) => [row.productId, row]))
  for (const line of lines) {
    const row = stockById.get(line.productId)
    if (!row || row.unit !== STOCK_UNITS[line.unit.trim().toLowerCase()]
      || row.quantity - Number(row.reservedQuantity ?? 0) < line.quantity) {
      return quoteIssue(409, 'stock_unavailable', 'Some products no longer have enough stock for this basket.')
    }
  }

  const [capacity] = await reader
    .select({ used: count() })
    .from(orders)
    .where(and(
      eq(orders.farmId, input.farmId),
      eq(orders.deliverySlotId, input.deliverySlotId),
      eq(orders.deliveryDate, input.deliveryDate),
      or(eq(orders.deliveryAreaId, input.deliveryAreaId), isNull(orders.deliveryAreaId)),
      inArray(orders.status, ['pending', 'confirmed', 'dispatched', 'delivered']),
    ))
  if (capacity.used >= area.slotCapacity) {
    return quoteIssue(409, 'delivery_window_full', 'This delivery window is full. Choose another window.')
  }

  const details: QuoteDetails = {
    items: lines,
    subtotalKobo,
    deliveryFeeKobo: area.deliveryFeeKobo,
    totalKobo,
    currency: 'NGN',
    deliveryAreaId: area.id,
    deliveryAreaLabel: area.label,
    deliverySlotId: slot.id,
    deliverySlotLabel: slot.label,
    deliveryDate: input.deliveryDate,
    deliveryStartTime: slot.startTime,
    deliveryEndTime: slot.endTime,
    deliveryStartsAt: delivery.startsAt.toISOString(),
  }
  const fingerprint = createHash('sha256').update(JSON.stringify({
    farmId: input.farmId,
    accountId: input.accountId,
    familyBasketActive: input.familyBasketActive,
    ...details,
    items: [...lines].sort((a, b) => a.productId.localeCompare(b.productId)),
  })).digest('hex')
  const cutoff = delivery.orderCutoffAt.getTime()
  const finalNow = options.now?.getTime() ?? Date.now()
  if (finalNow > cutoff) {
    return quoteIssue(409, 'delivery_window_changed', 'This delivery window is no longer available. Choose another window.')
  }
  const expiresAt = Math.min(finalNow + QUOTE_MS, cutoff)
  const quote = {
    ...details,
    expiresAt: new Date(expiresAt).toISOString(),
    version: signShopCheckoutQuote(pilot.secret, fingerprint, expiresAt),
  }
  if (options.version !== undefined && !shopCheckoutQuoteMatches({
    version: options.version,
    secret: pilot.secret,
    fingerprint,
    now: finalNow,
    cutoff,
  })) {
    return quoteIssue(409, 'checkout_quote_changed', 'The quote expired or checkout details changed. Review the latest total before paying.', quote)
  }
  return { quote, catalog: selection.catalog }
}
