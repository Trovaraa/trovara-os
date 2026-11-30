import { and, count, desc, eq, or, sql } from 'drizzle-orm'
import { db } from '../db/index.js'
import {
  customerAccounts,
  customerContacts,
  customerInquiries,
  customerSupportTickets,
  harvestLots,
  invoices,
  orderDeliveryReports,
  orderItems,
  orders,
  paymentAttempts,
  paymentReceipts,
  paymentRefunds,
  products,
} from '../db/schema.js'
import { orderReference } from './customer-cart.js'
import { deliveryVerificationsForOrders, emptyDeliveryVerification } from './order-delivery-reports.js'
import { canManageOrders, hasPermission } from './rbac.js'
import { sanitizeFarmDataField } from './sanitize-input.js'
import type { SessionUser } from './session.js'

const RECENT_ORDER_LIMIT = 4
const REQUESTED_ORDER_LIMIT = 3
const ITEM_LIMIT = 20
const RELATED_RECORD_LIMIT = 3
const orderFields = {
  id: orders.id,
  status: orders.status,
  paymentStatus: orders.paymentStatus,
  source: orders.source,
  customerContactId: orders.customerContactId,
  lotId: orders.lotId,
  deliveryDate: orders.deliveryDate,
  dispatchedAt: orders.dispatchedAt,
  deliveredAt: orders.deliveredAt,
  cancelledAt: orders.cancelledAt,
  feedbackAt: orders.customerFeedbackAt,
  refundRequestedAt: orders.refundRequestedAt,
  createdAt: orders.createdAt,
}

type OrderActivityRow = Pick<typeof orders.$inferSelect, Exclude<keyof typeof orderFields, 'feedbackAt'>> & {
  feedbackAt: Date | null
}

function permittedLabel(value: string, choices: readonly string[]): string {
  return choices.includes(value) ? value.replaceAll('_', ' ') : 'unrecognized'
}

function itemLabel(value: string, fallback: string, maxLength: number): string {
  if (/@|:\/\/|(?:\+?\d[\s().-]*){7}|\b(?:sk|rk)_(?:test|live)_/i.test(value)) return fallback
  return sanitizeFarmDataField(value).replace(/[|\p{Cf}]/gu, '').slice(0, maxLength) || fallback
}

function requestedOrders(question: string | null | undefined) {
  const text = (question ?? '').slice(0, 4000).replace(/[‐‑‒–—−]/g, '-')
  const references = new Set<string>()
  for (const match of text.matchAll(/\bTRV-ORD-[\p{L}\p{N}_-]*|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/giu)) {
    references.add(match[0].toUpperCase())
  }
  return [...references]
}

function requestedCustomer(question: string | null | undefined) {
  const text = (question ?? '').slice(0, 4000)
  const quoted = /\bcustomer\s+(?:"([^"\r\n]{1,120})"|“([^”\r\n]{1,120})”)/i.exec(text)
  const named = /\bcustomer\s*:\s*([^\r\n]{1,120})(?=$|\r?\n)/i.exec(text)
  return (quoted?.[1] ?? quoted?.[2] ?? named?.[1] ?? '').trim()
}

async function findCustomerOrders(user: SessionUser, name: string) {
  const identity = sql<string>`coalesce(${customerAccounts.id}, ${customerContacts.id})`
  const accountJoin = and(eq(customerAccounts.id, customerContacts.customerAccountId), eq(customerAccounts.farmId, user.farmId))
  const contacts = await db.selectDistinct({ identity }).from(customerContacts)
    .leftJoin(customerAccounts, accountJoin)
    .where(and(eq(customerContacts.farmId, user.farmId), or(
      sql`lower(trim(${customerContacts.name})) = lower(${name})`,
      sql`lower(trim(${customerAccounts.name})) = lower(${name})`,
    ))).limit(2)
  if (contacts.length !== 1) return { matches: contacts.length, orders: [] }

  const rows = await db.select(orderFields).from(orders)
    .innerJoin(customerContacts, and(
      eq(customerContacts.id, orders.customerContactId),
      eq(customerContacts.farmId, user.farmId),
    ))
    .leftJoin(customerAccounts, accountJoin)
    .where(and(eq(orders.farmId, user.farmId), eq(identity, contacts[0].identity)))
    .orderBy(desc(orders.createdAt)).limit(RECENT_ORDER_LIMIT + 1)
  return { matches: contacts.length, orders: rows }
}

function orderSummary(order: OrderActivityRow): string[] {
  const lines = [`${orderReference(order.id)} | ${permittedLabel(order.source, ['staff', 'web', 'telegram', 'whatsapp'])} order | placed ${order.createdAt.toISOString()} | fulfillment ${order.status} | payment ${order.paymentStatus.replaceAll('_', ' ')}`]
  if (order.deliveryDate) lines.push(`  Scheduled delivery day: ${order.deliveryDate}`)
  if (order.dispatchedAt) lines.push(`  Marked dispatched: ${order.dispatchedAt.toISOString()}`)
  if (order.deliveredAt) lines.push(`  Marked delivered: ${order.deliveredAt.toISOString()}`)
  if (order.cancelledAt) lines.push(`  Marked cancelled: ${order.cancelledAt.toISOString()}`)
  if (order.refundRequestedAt) lines.push(`  Refund requested: ${order.refundRequestedAt.toISOString()}`)
  return lines
}

function reportSummary(verification: typeof emptyDeliveryVerification, fullConfirmation = false): string[] {
  return [
    `  Dispatch handoff: ${verification.dispatch?.recordedAt.toISOString() ?? 'no report on record'}`,
    `  Customer confirmation: ${verification.customer?.recordedAt.toISOString() ?? 'no report on record'}${fullConfirmation ? ' | full order confirmed' : ''}`,
  ]
}

function deliveryItemsForOrder(orderId: string, farmId: string) {
  return db.select({
    id: orderItems.id,
    productName: orderItems.productName,
    unit: orderItems.unit,
    quantity: orderItems.quantity,
    productId: products.id,
    sku: products.sku,
  }).from(orderItems)
    .leftJoin(products, and(eq(products.id, orderItems.productId), eq(products.farmId, farmId)))
    .where(eq(orderItems.orderId, orderId)).orderBy(orderItems.id).limit(ITEM_LIMIT + 1)
}

function deliveryRows(items: Awaited<ReturnType<typeof deliveryItemsForOrder>>, verification: typeof emptyDeliveryVerification) {
  const dispatch = new Map(verification.dispatch?.items.map(({ orderItemId, quantity }) => [orderItemId, quantity]))
  const receipt = new Map(verification.customer?.items.map(({ orderItemId, quantity }) => [orderItemId, quantity]))
  return items.slice(0, ITEM_LIMIT).map((item) => ({
    name: itemLabel(item.productName, 'Unspecified', 60),
    unit: itemLabel(item.unit, 'units', 20),
    quantity: item.quantity,
    handoff: dispatch.get(item.id),
    received: receipt.get(item.id),
    productId: item.productId ?? 'unavailable',
    sku: item.sku && /^(?!(?:sk|rk)_(?:test|live)_)[A-Za-z0-9][A-Za-z0-9_-]{1,39}$/i.test(item.sku)
      ? item.sku : 'unavailable',
  }))
}

function findOrderByReference(farmId: string, ref: string) {
  const lookup = /^TRV-ORD-[0-9A-F]{6}$/.test(ref)
    ? eq(sql<string>`upper(left(${orders.id}::text, 6))`, ref.slice(8))
    : /^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/.test(ref) ? eq(orders.id, ref) : null
  return lookup ? db.select(orderFields).from(orders).where(and(eq(orders.farmId, farmId), lookup)).limit(2) : []
}

export async function renderAssistantDeliveryTable(user: SessionUser, question: string, plainText = false): Promise<string | null> {
  if (!/\b(?:delivery|handoff)\s+table\b|\btable\b[^.?!]{0,80}\b(?:delivery|delivered)\s+items?\b/i.test(question)) return null
  if (user.role === 'field_worker' || !hasPermission(user, 'orders.read') || requestedCustomer(question)) return null
  const refs = requestedOrders(question.replace(/\bRV-ORD-/gi, 'TRV-ORD-'))
  if (refs.length > 1) return null
  // Questions with other selectors still use the assistant's normal activity lookup.
  if (!refs.length && /\b(?:for|from|since|after|before|between|today|yesterday|last|this|week|month|year)\b|\d{4}-\d{2}-\d{2}/i.test(question)) return null
  const matches = refs.length
    ? await findOrderByReference(user.farmId, refs[0]!)
    : await db.select({ id: orders.id }).from(orders).where(eq(orders.farmId, user.farmId))
      .orderBy(desc(orders.updatedAt), desc(orders.createdAt)).limit(RECENT_ORDER_LIMIT)
  const [order] = matches
  if (!order) return refs.length ? 'No matching order found in this farm.' : 'No orders on record for this farm.'
  if (matches.length > 1) {
    return refs.length
      ? `${refs[0]} matches more than one order. Please use the full order ID.`
      : `Which order should I show? Recent references: ${matches.map(({ id }) => orderReference(id)).join(', ')}.`
  }

  const { id } = order
  const [items, verifications] = await Promise.all([deliveryItemsForOrder(id, user.farmId), deliveryVerificationsForOrders([id])])
  const heading = `Order ${orderReference(id)}`
  if (!items.length) return `${heading}\n\nNo itemized lines on record.`

  const showProductId = /\b(?:product\s+ids?|uuids?)\b/i.test(question)
  const headers = ['Item', 'SKU', ...(showProductId ? ['Product ID'] : []), 'Ordered', 'Dispatch handoff', 'Customer confirmed']
  // Keep the entire Telegram reply within a single message even with full UUIDs.
  const displayLimit = plainText ? 12 : ITEM_LIMIT
  const rows = deliveryRows(items, verifications.get(id) ?? emptyDeliveryVerification).slice(0, displayLimit).map((row) => {
    const format = (quantity: number | undefined) => quantity === undefined ? 'Unrecorded' : `${quantity} ${row.unit}`
    return [row.name, row.sku, ...(showProductId ? [row.productId] : []), format(row.quantity), format(row.handoff), format(row.received)]
      .map((cell) => cell.replace(/[*`]/g, ''))
  })
  const lines = plainText
    ? rows.map(([item, ...values]) => `${item}\n${values.map((value, i) => `${headers[i + 1]} ${value}`).join(' · ')}`)
    : [headers, headers.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`)
  const separator = plainText ? '\n\n' : '\n'
  const result = [heading, lines.join(separator)]
  if (items.length > displayLimit) result.push(`Showing the first ${displayLimit} items.`)
  return result.join('\n\n')
}

async function orderActivity(user: SessionUser, order: OrderActivityRow, showContactActivity: boolean) {
  const scope = eq(orders.farmId, user.farmId)
  const [items, verificationByOrder, attempts, invoiceRows, receipts, refunds, lots, tickets, inquiries] = await Promise.all([
    deliveryItemsForOrder(order.id, user.farmId),
    deliveryVerificationsForOrders([order.id]),
    db.select({ status: paymentAttempts.status, createdAt: paymentAttempts.createdAt, paidAt: paymentAttempts.paidAt })
      .from(paymentAttempts).where(and(eq(paymentAttempts.farmId, user.farmId), eq(paymentAttempts.orderId, order.id)))
      .orderBy(desc(paymentAttempts.createdAt)).limit(RELATED_RECORD_LIMIT + 1),
    db.select({ createdAt: invoices.createdAt }).from(invoices)
      .where(and(eq(invoices.farmId, user.farmId), eq(invoices.orderId, order.id))).limit(1),
    db.select({ createdAt: paymentReceipts.createdAt, paidAt: paymentReceipts.paidAt }).from(paymentReceipts)
      .innerJoin(invoices, eq(invoices.id, paymentReceipts.invoiceId))
      .where(and(eq(paymentReceipts.farmId, user.farmId), eq(invoices.farmId, user.farmId), eq(invoices.orderId, order.id)))
      .orderBy(desc(paymentReceipts.createdAt)).limit(RELATED_RECORD_LIMIT + 1),
    db.select({ status: paymentRefunds.status, createdAt: paymentRefunds.createdAt, updatedAt: paymentRefunds.updatedAt })
      .from(paymentRefunds).where(and(eq(paymentRefunds.farmId, user.farmId), eq(paymentRefunds.orderId, order.id)))
      .orderBy(desc(paymentRefunds.createdAt)).limit(RELATED_RECORD_LIMIT + 1),
    db.select({ lotCode: harvestLots.lotCode, status: harvestLots.verificationStatus, verifiedAt: harvestLots.verifiedAt })
      .from(harvestLots).where(and(eq(harvestLots.farmId, user.farmId), or(
        eq(harvestLots.orderId, order.id),
        order.lotId ? eq(harvestLots.id, order.lotId) : undefined,
      ))).orderBy(desc(harvestLots.createdAt)).limit(RELATED_RECORD_LIMIT + 1),
    canManageOrders(user)
      ? db.select({ category: customerSupportTickets.category, status: customerSupportTickets.status, createdAt: customerSupportTickets.createdAt })
        .from(customerSupportTickets).where(and(eq(customerSupportTickets.farmId, user.farmId), eq(customerSupportTickets.orderId, order.id)))
        .orderBy(desc(customerSupportTickets.createdAt)).limit(RELATED_RECORD_LIMIT + 1)
      : [],
    showContactActivity && order.customerContactId
      ? db.select({ total: count() }).from(customerInquiries)
        .innerJoin(orders, and(scope, eq(orders.id, order.id), eq(orders.customerContactId, customerInquiries.contactId)))
        .where(and(eq(customerInquiries.farmId, user.farmId), eq(customerInquiries.contactId, order.customerContactId)))
      : [],
  ])

  const verification = verificationByOrder.get(order.id) ?? emptyDeliveryVerification
  const rows = deliveryRows(items, verification)
  const fullConfirmation = Boolean(verification.customer && items.length && items.length <= ITEM_LIMIT &&
    verification.customer.items.length === items.length && rows.every((item) => item.received === item.quantity))
  const lines = [...orderSummary(order), ...reportSummary(verification, fullConfirmation)]
  if (!items.length) lines.push('  No itemized lines on record.')
  for (const item of rows) {
    const { handoff: sent, received } = item
    const differences = [
      sent !== undefined && sent !== item.quantity && 'handoff differs from order',
      received !== undefined && received !== item.quantity && 'receipt differs from order',
      sent !== undefined && received !== undefined && sent !== received && 'handoff and receipt differ',
    ].filter(Boolean)
    lines.push(`  Item ${item.name} | ordered ${item.quantity} ${item.unit} | handoff ${sent ?? 'unrecorded'} | received ${received ?? 'unrecorded'}${differences.length ? ` | ${differences.join(', ')}` : ''} | product ID ${item.productId} | SKU ${item.sku}`)
  }
  if (items.length > ITEM_LIMIT) lines.push(`  Item list truncated at ${ITEM_LIMIT} lines.`)
  for (const attempt of attempts.slice(0, RELATED_RECORD_LIMIT)) {
    lines.push(`  Payment attempt created ${attempt.createdAt.toISOString()} | state ${permittedLabel(attempt.status, ['initializing', 'initiated', 'initialization_unknown', 'success', 'failed', 'abandoned'])}${attempt.paidAt ? ` | paid ${attempt.paidAt.toISOString()}` : ''}`)
  }
  for (const invoice of invoiceRows) lines.push(`  Invoice created ${invoice.createdAt.toISOString()}`)
  for (const record of receipts.slice(0, RELATED_RECORD_LIMIT)) {
    lines.push(`  Payment receipt created ${record.createdAt.toISOString()} | paid ${record.paidAt.toISOString()}`)
  }
  for (const refund of refunds.slice(0, RELATED_RECORD_LIMIT)) {
    lines.push(`  Refund created ${refund.createdAt.toISOString()} | state ${permittedLabel(refund.status, ['pending', 'submitting', 'unknown', 'success', 'failed'])} | last updated ${refund.updatedAt.toISOString()}`)
  }
  for (const lot of lots.slice(0, RELATED_RECORD_LIMIT)) {
    const label = /^(?:TRV-)?[A-Z0-9]+(?:-[A-Z0-9]+){1,9}$/.test(lot.lotCode) ? lot.lotCode.slice(0, 64) : 'Linked lot'
    lines.push(`  Traceability ${label} | ${permittedLabel(lot.status, ['reported', 'verified', 'rejected'])}${lot.verifiedAt ? ` | decision ${lot.verifiedAt.toISOString()}` : ''}`)
  }
  for (const ticket of tickets.slice(0, RELATED_RECORD_LIMIT)) {
    lines.push(`  Support ticket created ${ticket.createdAt.toISOString()} | category ${permittedLabel(ticket.category, ['complaint', 'delivery', 'quality', 'payment', 'other'])} | state ${permittedLabel(ticket.status, ['open', 'in_progress', 'resolved', 'closed'])}`)
  }
  if ([attempts, receipts, refunds, lots, tickets].some((records) => records.length > RELATED_RECORD_LIMIT)) {
    lines.push(`  Related activity truncated to the latest ${RELATED_RECORD_LIMIT} records per category.`)
  }
  if (hasPermission(user, 'orders.pii') && order.feedbackAt) lines.push(`  Customer feedback recorded at ${order.feedbackAt.toISOString()}`)
  if (inquiries[0]?.total) lines.push(`  Logged bot inquiries for this order's contact (all dates): ${inquiries[0].total}`)
  return lines
}

export async function buildAssistantCustomerEvents(
  user: SessionUser,
  question: string | null | undefined,
): Promise<string[]> {
  if (user.role === 'field_worker' || !hasPermission(user, 'orders.read')) return []

  const refs = requestedOrders(question)
  const farm = eq(orders.farmId, user.farmId)
  const heading = ['CUSTOMER ORDER ACTIVITY', 'Only recorded activity is shown. Missing records do not establish whether an event happened.']
  if (refs.length) {
    const lines: string[] = []
    const viewed = new Set<string>()
    for (const ref of refs.slice(0, REQUESTED_ORDER_LIMIT)) {
      const matches = await findOrderByReference(user.farmId, ref)
      if (matches.length > 1) {
        lines.push(`${ref}: Exact reference is ambiguous. Use the full order ID.`)
      } else if (matches.length === 1) {
        const order = matches[0]
        if (viewed.has(order.id)) continue
        viewed.add(order.id)
        lines.push(`Exact order match: ${orderReference(order.id)}`)
        lines.push(...await orderActivity(user, order, hasPermission(user, 'orders.pii')))
      } else {
        lines.push('No exact order match in the current farm for one requested reference.')
      }
    }
    if (refs.length > REQUESTED_ORDER_LIMIT) lines.push(`Order reference lookup truncated at ${REQUESTED_ORDER_LIMIT} requests.`)
    return [...heading, ...lines]
  }

  const customer = requestedCustomer(question)
  if (customer) {
    if (!hasPermission(user, 'orders.pii')) return [...heading, 'Customer name lookup is unavailable for this role.']
    const result = await findCustomerOrders(user, customer)
    if (result.matches > 1) return [...heading, 'Exact customer name is ambiguous in this farm. Use an order reference.']
    if (result.matches === 0) return [...heading, 'No exact customer name match in the current farm.']
    if (!result.orders.length) return [...heading, 'Exact customer match in this farm. No linked orders on record.']

    const activity = await Promise.all(result.orders.slice(0, RECENT_ORDER_LIMIT).map((order) => orderActivity(user, order, true)))
    return [
      ...heading,
      `Exact customer match in this farm. Latest linked orders (up to ${RECENT_ORDER_LIMIT}).`,
      ...activity.flat(),
      ...(result.orders.length > RECENT_ORDER_LIMIT ? [`Order list truncated at ${RECENT_ORDER_LIMIT} orders.`] : []),
    ]
  }

  const recent = await db.select(orderFields).from(orders).where(farm).orderBy(desc(sql`greatest(
    ${orders.updatedAt}, (select max(${orderDeliveryReports.recordedAt}) from ${orderDeliveryReports}
      where ${orderDeliveryReports.orderId} = ${orders.id})
  )`), desc(orders.createdAt)).limit(RECENT_ORDER_LIMIT + 1)
  if (!recent.length) return [...heading, 'No orders on record for this farm.']

  const visible = recent.slice(0, RECENT_ORDER_LIMIT)
  let activity: string[]
  if (/\b(order|orders|fulfillment|payment|payments|refund|refunds|dispatch|dispatched|handoff|deliveries|delivery|delivered|receipt|receipts|traceability|inquiry|inquiries|feedback|support|mismatch|mismatches)\b/i.test(question ?? '')) {
    activity = (await Promise.all(visible.map((order) => orderActivity(user, order, false)))).flat()
  } else {
    const reports = await deliveryVerificationsForOrders(visible.map(({ id }) => id))
    activity = visible.flatMap((order) => [
      ...orderSummary(order),
      ...reportSummary(reports.get(order.id) ?? emptyDeliveryVerification),
    ])
  }
  return [
    ...heading,
    `Most recently updated orders in this farm (up to ${RECENT_ORDER_LIMIT}). No exact order reference was supplied.`,
    ...activity,
    ...(recent.length > RECENT_ORDER_LIMIT ? [`Order list truncated at ${RECENT_ORDER_LIMIT} orders.`] : []),
  ]
}
