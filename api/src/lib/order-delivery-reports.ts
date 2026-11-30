import { and, eq, inArray } from 'drizzle-orm'
import { db } from '../db/index.js'
import { orderDeliveryReports } from '../db/schema.js'

type DeliveryReportItems = typeof orderDeliveryReports.$inferSelect['items']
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
