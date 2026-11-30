import { getTableName, type SQL, type Table } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionUser } from './session.js'

const { select, selectDistinct, verifications } = vi.hoisted(() => ({
  select: vi.fn(), selectDistinct: vi.fn(), verifications: vi.fn(),
}))
vi.mock('../db/index.js', () => ({ db: { select, selectDistinct } }))
vi.mock('./order-delivery-reports.js', () => ({
  deliveryVerificationsForOrders: verifications,
  emptyDeliveryVerification: { dispatch: null, customer: null },
}))

import { buildAssistantCustomerEvents } from './assistant-customer-events.js'

const orderId = 'abcdef00-0000-4000-8000-000000000001'
const contactId = 'abcdef00-0000-4000-8000-000000000012'
const farmId = 'abcdef00-0000-4000-8000-000000000013'
const owner: SessionUser = { id: 'staff-id', farmId, role: 'owner', name: 'Fixture owner', email: 'owner@example.invalid' }
const placed = new Date('2024-02-25T09:00:00.000Z')
const reported = new Date('2024-02-26T13:00:00.000Z')
const order = {
  id: orderId, customerContactId: contactId, lotId: null, source: 'web', status: 'delivered',
  paymentStatus: 'paid', deliveryDate: '2024-02-26', createdAt: placed, dispatchedAt: placed,
  deliveredAt: reported, cancelledAt: null, feedbackAt: reported, refundRequestedAt: null,
}
const dialect = new PgDialect()
const rows = new Map<string, Record<string, unknown>[]>()
const queries: Array<{ table: string; fields: string[]; where?: ReturnType<PgDialect['sqlToQuery']>; limit?: number }> = []

function selection(fields: Record<string, unknown>) {
  return {
    from(table: Table) {
      const query: typeof queries[number] = { table: getTableName(table), fields: Object.keys(fields) }
      queries.push(query)
      const builder = {
        where(condition: SQL) {
          query.where = dialect.sqlToQuery(condition)
          return builder
        },
        innerJoin: () => builder,
        leftJoin: () => builder,
        orderBy: () => builder,
        limit(size: number) {
          query.limit = size
          return builder
        },
        then(resolve: (records: Record<string, unknown>[]) => unknown) {
          const records = rows.get(query.table) ?? []
          return Promise.resolve(query.limit === undefined ? records : records.slice(0, query.limit)).then(resolve)
        },
      }
      return builder
    },
  }
}

beforeEach(() => {
  select.mockReset().mockImplementation(selection)
  selectDistinct.mockReset().mockImplementation(selection)
  verifications.mockReset().mockResolvedValue(new Map())
  queries.length = 0
  rows.clear()
})

describe('assistant customer order activity', () => {
  it('withholds order activity when the staff role or effective permission denies access', async () => {
    expect(await buildAssistantCustomerEvents({ ...owner, role: 'field_worker', permissions: ['orders.read', 'orders.pii'] }, null)).toEqual([])
    expect(await buildAssistantCustomerEvents({ ...owner, role: 'sales', permissions: [] }, 'TRV-ORD-ABCDEF')).toEqual([])
    expect(select).not.toHaveBeenCalled()
  })

  it('looks up an old order by exact reference and projects timestamps and line discrepancies with no raw PII', async () => {
    rows.set('orders', [order])
    rows.set('order_items', [
      { id: 'mango-id', productName: 'Mango', unit: 'kg', quantity: 2 },
      { id: 'eggs-id', productName: 'Eggs', unit: 'crate', quantity: 1 },
    ])
    rows.set('payment_attempts', [{ status: 'success', createdAt: placed, paidAt: placed }])
    rows.set('invoices', [{ createdAt: placed }])
    rows.set('payment_receipts', [{ createdAt: placed, paidAt: placed }])
    rows.set('payment_refunds', [{ status: 'success', createdAt: placed, updatedAt: reported }])
    rows.set('harvest_lots', [{ lotCode: 'TRV-ORD-ABCDEF-001', status: 'verified', verifiedAt: reported }])
    rows.set('customer_support_tickets', [{ category: 'delivery', status: 'open', createdAt: reported }])
    rows.set('customer_inquiries', [{ total: 4 }])
    verifications.mockResolvedValue(new Map([[orderId, {
      dispatch: { recordedAt: placed, items: [{ orderItemId: 'mango-id', quantity: 0 }, { orderItemId: 'eggs-id', quantity: 1 }] },
      customer: { recordedAt: reported, items: [{ orderItemId: 'mango-id', quantity: 2 }, { orderItemId: 'eggs-id', quantity: 1 }] },
    }]]))

    const lines = (await buildAssistantCustomerEvents(owner, 'What happened to trv–ord–abcdef?')).join('\n')
    expect(queries[0]).toMatchObject({ table: 'orders', limit: 2, where: { params: [farmId, 'ABCDEF'] } })
    expect(queries[0].where?.sql).toContain('upper(left(')
    expect(lines).toContain('Exact order match: TRV-ORD-ABCDEF')
    expect(lines).toContain(`Customer confirmation: ${reported.toISOString()} | full order confirmed`)
    expect(lines).toContain('Item Mango | ordered 2 kg | handoff 0 | received 2 | handoff differs from order, handoff and receipt differ')
    expect(lines).toContain('Invoice created 2024-02-25')
    expect(lines).toContain('Payment receipt created 2024-02-25')
    expect(lines).toContain('Refund created 2024-02-25')
    expect(lines).toContain('Traceability TRV-ORD-ABCDEF-001 | verified')
    expect(lines).toContain('Support ticket created 2024-02-26')
    expect(lines).toContain('Customer feedback recorded at 2024-02-26')
    expect(lines).toContain('inquiries for this order\'s contact (all dates): 4')
    const selected = queries.flatMap(({ fields }) => fields)
    for (const privateField of ['notes', 'customerName', 'customerPhone', 'email', 'providerReference', 'description', 'question']) {
      expect(selected).not.toContain(privateField)
    }
  })

  it('distinguishes missing and ambiguous exact lookups without returning other orders', async () => {
    expect((await buildAssistantCustomerEvents(owner, `Lookup order ${orderId}`)).join(' ')).toContain('No exact order match')
    expect(queries[0].where).toMatchObject({ params: [farmId, orderId.toUpperCase()] })
    expect(queries).toHaveLength(1)
    rows.set('orders', [order, { ...order, id: 'abcdef00-0000-4000-8000-000000000002' }])
    const lines = (await buildAssistantCustomerEvents(owner, 'TRV-ORD-ABCDEF')).join(' ')
    expect(lines).toContain('Exact reference is ambiguous')
    expect(lines).not.toContain('fulfillment delivered')
    expect(queries).toHaveLength(2)
    expect(verifications).not.toHaveBeenCalled()
  })

  it('does not label a prior quantity discrepancy as a full-order confirmation or expose PII and support to order-read-only staff', async () => {
    rows.set('orders', [order])
    rows.set('order_items', [{ id: 'mango-id', productName: 'mango@example.invalid', unit: 'kg', quantity: 2 }])
    verifications.mockResolvedValue(new Map([[orderId, {
      dispatch: null, customer: { recordedAt: reported, items: [{ orderItemId: 'mango-id', quantity: 1 }] },
    }]]))

    const user: SessionUser = { ...owner, role: 'sales', permissions: ['orders.read'] }
    const lines = (await buildAssistantCustomerEvents(user, 'TRV-ORD-ABCDEF')).join('\n')
    expect(lines).toContain('Dispatch handoff: no report on record')
    expect(lines).toContain('receipt differs from order')
    expect(lines).not.toContain('full order confirmed')
    expect(lines).not.toContain('mango@example.invalid')
    expect(lines).not.toContain('Customer feedback recorded')
    expect(queries.map(({ table }) => table)).not.toContain('customer_inquiries')
    expect(queries.map(({ table }) => table)).not.toContain('customer_support_tickets')
  })

  it('looks up an explicit exact customer name only with PII permission and omits the name in output', async () => {
    const user: SessionUser = { ...owner, role: 'sales', permissions: ['orders.read'] }
    const question = 'Has customer "Fixture Customer" received the delivery?'
    expect((await buildAssistantCustomerEvents(user, question)).join(' ')).toContain('Customer name lookup is unavailable')
    expect(selectDistinct).not.toHaveBeenCalled()
    rows.set('customer_contacts', [{ identity: contactId }])
    rows.set('orders', [order])
    const lines = (await buildAssistantCustomerEvents(owner, question)).join(' ')
    expect(queries[0]).toMatchObject({ table: 'customer_contacts', where: { params: [farmId, 'Fixture Customer', 'Fixture Customer'] } })
    expect(lines).toContain('Exact customer match in this farm')
    expect(lines).toContain('TRV-ORD-ABCDEF')
    expect(lines).not.toContain('Fixture Customer')
  })

  it('bounds a general activity summary and batches report lookup instead of listing all history', async () => {
    const matches = Array.from({ length: 6 }, (_, i) => ({ ...order, id: `${i}0${orderId.slice(2)}` }))
    rows.set('orders', matches)
    const lines = (await buildAssistantCustomerEvents(owner, 'How is the farm today?')).join(' ')
    expect(lines).toContain('Order list truncated at 4 orders')
    expect(queries).toHaveLength(1)
    expect(queries[0]).toMatchObject({ table: 'orders', limit: 5, where: { params: [farmId] } })
    expect(verifications).toHaveBeenCalledExactlyOnceWith(matches.slice(0, 4).map(({ id }) => id))
    expect(lines).not.toContain('TRV-ORD-40CDEF')
  })
})
