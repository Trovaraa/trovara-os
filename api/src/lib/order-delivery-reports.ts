import { and, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/index.js'
import { customerContacts, orderDeliveryReports, orderItems, orders } from '../db/schema.js'

export const deliveryReportSchema = z.strictObject({
  items: z.array(z.strictObject({
    orderItemId: z.uuid().transform((id) => id.toLowerCase()),
    quantity: z.int().min(0).max(2_147_483_647),
  })).min(1).refine(
    (items) => new Set(items.map((item) => item.orderItemId)).size === items.length,
    'Include each order item exactly once.',
  ),
})

export const customerDeliveryReceiptSchema = z.union([
  z.strictObject({ confirmed: z.literal(true) }),
  deliveryReportSchema,
])

type DeliveryReportItems = z.infer<typeof deliveryReportSchema>['items']
type DeliveryReport = { recordedAt: Date; items: DeliveryReportItems }
type DeliveryVerification = {
  dispatch: DeliveryReport | null
  customer: DeliveryReport | null
}

export const emptyDeliveryVerification: DeliveryVerification = { dispatch: null, customer: null }

const reportSelect = {
  orderId: orderDeliveryReports.orderId,
  side: orderDeliveryReports.side,
  recordedAt: orderDeliveryReports.recordedAt,
  items: orderDeliveryReports.items,
}

type DeliveryReportRow = typeof orderDeliveryReports.$inferSelect

function groupReports(rows: Pick<DeliveryReportRow, keyof typeof reportSelect>[]) {
  const byOrderId = new Map<string, DeliveryVerification>()
  for (const { orderId, side, recordedAt, items } of rows) {
    const verification = byOrderId.get(orderId) ?? { ...emptyDeliveryVerification }
    verification[side] = { recordedAt, items }
    byOrderId.set(orderId, verification)
  }
  return byOrderId
}

export async function deliveryVerificationsForOrders(orderIds: string[], side?: DeliveryReportRow['side']) {
  if (!orderIds.length) return new Map<string, DeliveryVerification>()
  const rows = await db.select(reportSelect)
    .from(orderDeliveryReports)
    .where(and(
      inArray(orderDeliveryReports.orderId, orderIds),
      side && eq(orderDeliveryReports.side, side),
    ))
  return groupReports(rows)
}

type RecordDeliveryReportInput = {
  orderId: string
  farmId: string
  actorId: string
} & (
  | { side: 'dispatch'; items: DeliveryReportItems }
  | ({ side: 'customer' } & z.infer<typeof customerDeliveryReceiptSchema>)
)

export async function recordDeliveryReport(input: RecordDeliveryReportInput) {
  const { orderId, farmId, side, actorId } = input
  return db.transaction(async (tx) => {
    // Serializes the two reporters and protects the eligibility check from concurrent status changes.
    const [order] = await tx.select({
      id: orders.id,
      status: orders.status,
      customerContactId: orders.customerContactId,
    }).from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.farmId, farmId)))
      .for('update')
    if (!order) return { status: 404, error: 'Order not found.' } as const

    if (side === 'customer') {
      if (!order.customerContactId) return { status: 404, error: 'Order not found.' } as const
      const [contact] = await tx.select({ id: customerContacts.id }).from(customerContacts)
        .where(and(
          eq(customerContacts.id, order.customerContactId),
          eq(customerContacts.farmId, farmId),
          eq(customerContacts.customerAccountId, actorId),
        ))
        .for('share')
      if (!contact) return { status: 404, error: 'Order not found.' } as const
    }

    // A customer makes their own report independently of the quantities reported by dispatch.
    const reportRows = await tx.select(reportSelect).from(orderDeliveryReports)
      .where(and(
        eq(orderDeliveryReports.orderId, order.id),
        side === 'customer' ? eq(orderDeliveryReports.side, 'customer') : undefined,
      ))
    const deliveryVerification = groupReports(reportRows).get(order.id) ?? { ...emptyDeliveryVerification }
    const previous = deliveryVerification[side]
    if (!previous && order.status !== 'dispatched' && order.status !== 'delivered') {
      return { status: 409, error: 'The order must be dispatched to record delivery quantities.' } as const
    }

    // A full receipt confirms the original order lines, even if dispatch reported different quantities.
    const lines = 'confirmed' in input || !previous
      ? await tx.select({ orderItemId: orderItems.id, quantity: orderItems.quantity }).from(orderItems)
        .where(eq(orderItems.orderId, order.id))
      : []
    const items = 'items' in input ? input.items : lines
    if (!items.length) return { status: 400, error: 'This order has no items to confirm.' } as const

    if (previous) {
      const quantities = new Map(items.map(({ orderItemId, quantity }) => [orderItemId, quantity]))
      if (items.length === previous.items.length && previous.items.every(
        ({ orderItemId, quantity }) => quantities.get(orderItemId) === quantity,
      )) {
        return { deliveryVerification }
      }
      return { status: 409, error: 'This delivery report has already been recorded.' } as const
    }

    const lineIds = new Set(lines.map(({ orderItemId }) => orderItemId))
    if (lineIds.size !== items.length || !items.every(({ orderItemId }) => lineIds.has(orderItemId))) {
      return { status: 400, error: 'Include a quantity for every item on this order.' } as const
    }

    const [saved] = await tx.insert(orderDeliveryReports)
      .values({ orderId: order.id, side, actorId, items })
      .returning({ recordedAt: reportSelect.recordedAt, items: reportSelect.items })
    deliveryVerification[side] = saved
    return { deliveryVerification }
  })
}
