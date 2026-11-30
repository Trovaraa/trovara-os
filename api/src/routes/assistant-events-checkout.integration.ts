import { randomInt, randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../db/index.js'
import {
  aiMessages, auditEvents, farmEvents, farmRolePermissions, farmRoles, farms, orderDeliveryReports,
  orderItems, orders, users, zones,
} from '../db/schema.js'
import { orderReference } from '../lib/customer-cart.js'
import { createSession, SESSION_COOKIE } from '../lib/session.js'
import { handleTelegramUpdate } from '../lib/telegram-inbound.js'
import { aiRoutes } from './ai.js'

const { completeChatHistory, sendTelegramMessage } = vi.hoisted(() => ({
  completeChatHistory: vi.fn(async (_prompt: string, _history: Array<{ content: string }>) =>
    ({ text: 'Synthetic activity answer', model: 'test' })),
  sendTelegramMessage: vi.fn(async () => undefined),
}))

vi.mock('../lib/llm.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/llm.js')>(),
  isLlmConfigured: () => true,
  completeChat: vi.fn(async (_prompt: string, text: string) => ({ text, model: 'test' })),
  completeChatHistory,
}))

vi.mock('../lib/telegram.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/telegram.js')>(),
  sendTelegramMessage,
}))

const farmId = randomUUID()
const otherFarmId = randomUUID()
const roleId = randomUUID()
const userId = randomUUID()
const orderId = randomUUID()
const foreignOrderId = randomUUID()
const itemId = randomUUID()
const zoneId = randomUUID()
const chatId = randomInt(100_000_000, 999_999_999)
const question = `Show recent zone activity and the dispatch and customer confirmation for ${orderReference(orderId)}`
const app = new Hono()
  .onError((error, c) => {
    if (error.message === 'FORBIDDEN') return c.json({ error: 'Forbidden' }, 403)
    throw error
  })
  .route('/api/ai', aiRoutes)
let token: string

beforeAll(async () => {
  await db.insert(farms).values([
    { id: farmId, name: 'Assistant event fixture', slug: farmId, location: 'Test', timezone: 'Africa/Lagos' },
    { id: otherFarmId, name: 'Other farm fixture', slug: otherFarmId, location: 'Test' },
  ])
  await db.insert(farmRoles).values({ id: roleId, farmId, name: 'Limited operations', isSystem: false, clonedFrom: 'supervisor' })
  await db.insert(farmRolePermissions).values(
    ['ai.use', 'orders.read', 'events.read', 'zones.manage'].map((permissionKey) => ({ roleId, permissionKey })),
  )
  await db.insert(users).values({
    id: userId, farmId, role: 'supervisor', farmRoleId: roleId, name: 'Synthetic staff',
    email: `${userId}@example.invalid`, passwordHash: 'synthetic-not-a-password',
    preferredLocale: 'en', preferredLocaleSetAt: new Date(),
  })
  token = await createSession(userId)
  await db.insert(farmEvents).values({
    farmId, actorUserId: userId, entityType: 'telegram_link', entityId: String(chatId),
    eventType: 'other', source: 'telegram', afterValue: { userId, chatId },
  })
  await db.insert(zones).values({ id: zoneId, farmId, name: 'Synthetic zone' })
  await db.insert(auditEvents).values({
    farmId, userId, action: 'update', entityType: 'zone', entityId: zoneId,
    metadata: { notes: 'private zone audit text' },
  })

  const createdAt = new Date('2022-01-10T12:00:00Z')
  const dispatchedAt = new Date('2022-01-11T10:00:00Z')
  const deliveredAt = new Date('2022-01-11T12:00:00Z')
  await db.insert(orders).values([
    {
      id: orderId, farmId, customerName: 'Private fixture buyer', notes: 'private delivery details',
      status: 'delivered', paymentStatus: 'paid', source: 'web', createdAt, dispatchedAt, deliveredAt,
    },
    {
      id: foreignOrderId, farmId: otherFarmId, customerName: 'Foreign fixture buyer',
      status: 'delivered', paymentStatus: 'paid', source: 'web', createdAt, deliveredAt,
    },
  ])
  await db.insert(orderItems).values([
    { id: itemId, orderId, productName: 'Synthetic tomatoes', unit: 'kg', quantity: 2 },
    { orderId: foreignOrderId, productName: 'Foreign fixture product', unit: 'kg', quantity: 3 },
  ])
  await db.insert(orderDeliveryReports).values([
    { orderId, side: 'dispatch', actorId: userId, recordedAt: dispatchedAt, items: [{ orderItemId: itemId, quantity: 1 }] },
    { orderId, side: 'customer', actorId: randomUUID(), recordedAt: deliveredAt, items: [{ orderItemId: itemId, quantity: 2 }] },
  ])
})

beforeEach(() => {
  completeChatHistory.mockClear()
  sendTelegramMessage.mockClear()
})

function askOnWeb(text: string, conversationId?: string) {
  return app.request('/api/ai/ask', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${token}` },
    body: JSON.stringify({ question: text, locale: 'en', conversationId }),
  })
}

function askOnTelegram(text: string) {
  const update = randomInt(1, 2_147_483_647)
  return handleTelegramUpdate({
    update_id: update,
    message: { message_id: update, chat: { id: chatId, type: 'private' }, from: { id: chatId }, text },
  })
}

describe('shared assistant activity with live custom role grants', () => {
  it('supplies the same farm and old order evidence to the web and the staff bot', async () => {
    const response = await askOnWeb(question)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ placeholder: false, answer: 'Synthetic activity answer' })
    await askOnTelegram(question)
    expect(completeChatHistory).toHaveBeenCalledTimes(2)
    for (const [prompt] of completeChatHistory.mock.calls) {
      expect(prompt).toMatch(/zone.*updat|updat.*zone/i)
      expect(prompt).toContain(orderReference(orderId))
      expect(prompt).toMatch(/customer confirmation: 2022-01-11T12:00:00/i)
      expect(prompt).toMatch(/Synthetic tomatoes.*ordered 2.*handoff 1.*received 2/)
      expect(prompt).toContain('2022-01-11T12:00:00')
      expect(prompt).not.toMatch(/Private fixture buyer|private zone audit text|private delivery details|Foreign fixture/)
    }
    expect(sendTelegramMessage).toHaveBeenCalledWith(chatId, 'Synthetic activity answer')
  })

  it('keeps saved answers and corrections visible to their author while omitting stale model history', async () => {
    const oldAnswer = 'Synthetic order history from before permission removal.'
    const correction = 'Synthetic correction from before permission removal.'
    const legacy = 'Synthetic legacy answer without a permission scope.'
    const repeat = 'Repeat your previous order timeline and quantities.'

    completeChatHistory.mockResolvedValueOnce({ text: oldAnswer, model: 'test' })
    const first = await askOnWeb(question)
    expect(first.status).toBe(200)
    const { conversationId, message } = await first.json() as { conversationId: string; message: { id: string } }
    const feedback = await app.request(`/api/ai/messages/${message.id}/feedback`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${token}` },
      body: JSON.stringify({ rating: 'down', note: correction }),
    })
    expect(feedback.status).toBe(200)
    await db.insert(aiMessages).values({
      conversationId, farmId, userId, role: 'assistant', content: legacy,
    })

    completeChatHistory.mockResolvedValueOnce({ text: oldAnswer, model: 'test' })
    await askOnTelegram(question)
    await db.insert(farmEvents).values({
      farmId, actorUserId: userId, entityType: 'telegram_message', entityId: randomUUID(),
      eventType: 'other', source: 'telegram', afterValue: { text: legacy, role: 'assistant' },
    })

    completeChatHistory.mockClear()
    expect((await askOnWeb(repeat, conversationId)).status).toBe(200)
    await askOnTelegram(repeat)
    expect(completeChatHistory).toHaveBeenCalledTimes(2)
    expect(completeChatHistory.mock.calls[0]![1].map(turn => turn.content).join('\n')).toContain(correction)
    for (const [, history] of completeChatHistory.mock.calls) {
      const contents = history.map(turn => turn.content).join('\n')
      expect(contents).toContain(oldAnswer)
      expect(contents).not.toContain(legacy)
    }

    await db.delete(farmRolePermissions).where(and(
      eq(farmRolePermissions.roleId, roleId),
      eq(farmRolePermissions.permissionKey, 'orders.read'),
    ))
    try {
      completeChatHistory.mockClear()
      expect((await askOnWeb(repeat, conversationId)).status).toBe(200)
      await askOnTelegram(repeat)
      expect(completeChatHistory).toHaveBeenCalledTimes(2)
      for (const [prompt, history] of completeChatHistory.mock.calls) {
        expect(prompt).not.toMatch(/CUSTOMER ORDER ACTIVITY|Synthetic tomatoes/)
        const contents = history.map(turn => turn.content).join('\n')
        expect(contents).not.toContain(oldAnswer)
        expect(contents).not.toContain(correction)
        expect(contents).not.toContain(legacy)
      }

      const saved = await app.request(`/api/ai/conversations/${conversationId}`, {
        headers: { cookie: `${SESSION_COOKIE}=${token}` },
      })
      expect(saved.status).toBe(200)
      const transcript = await saved.text()
      expect(transcript).toContain(oldAnswer)
      expect(transcript).toContain(correction)
      expect(transcript).toContain(legacy)
      expect(transcript).not.toContain('assistantHistoryScope')
    } finally {
      await db.insert(farmRolePermissions).values({ roleId, permissionKey: 'orders.read' })
    }

    // Re-link the same user under identical grants. The prior link's history
    // must not enter this new link's model context.
    await db.insert(farmEvents).values({
      farmId, actorUserId: userId, entityType: 'telegram_link', entityId: String(chatId),
      eventType: 'other', source: 'telegram', afterValue: { userId, chatId },
    })
    completeChatHistory.mockClear()
    await askOnTelegram(repeat)
    expect(completeChatHistory).toHaveBeenCalledTimes(1)
    expect(completeChatHistory.mock.calls[0]![1].map(turn => turn.content).join('\n')).not.toContain(oldAnswer)
  })

  it('limits lookup to the current farm and applies a revoked grant in both channels', async () => {
    const outside = `Find delivery history for ${orderReference(foreignOrderId)}`
    expect((await askOnWeb(outside)).status).toBe(200)
    const [outsidePrompt] = completeChatHistory.mock.calls[0]!
    expect(outsidePrompt).toMatch(/no exact order match/i)
    expect(outsidePrompt).not.toContain('Foreign fixture product')
    completeChatHistory.mockClear()

    await db.delete(farmRolePermissions).where(and(
      eq(farmRolePermissions.roleId, roleId),
      eq(farmRolePermissions.permissionKey, 'orders.read'),
    ))
    expect((await askOnWeb(question)).status).toBe(200)
    await askOnTelegram(question)
    expect(completeChatHistory).toHaveBeenCalledTimes(2)
    for (const [prompt] of completeChatHistory.mock.calls) {
      expect(prompt).not.toContain('Synthetic tomatoes')
      expect(prompt).not.toContain('CUSTOMER ORDER ACTIVITY')
    }

    await db.delete(farmRolePermissions).where(and(
      eq(farmRolePermissions.roleId, roleId),
      eq(farmRolePermissions.permissionKey, 'ai.use'),
    ))
    completeChatHistory.mockClear()
    expect((await askOnWeb(question)).status).toBe(403)
    await askOnTelegram(question)
    expect(completeChatHistory).not.toHaveBeenCalled()
  })
})
