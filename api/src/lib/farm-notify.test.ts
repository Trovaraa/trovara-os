import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReplyLocale } from './reply-locale.js'
import type { UserRole } from '../db/schema.js'

type UserRow = { id: string; phone: string | null; preferredLocale: string }
type LinkRow = { entityId: string; afterValue: { userId: string; chatId: number } }
type LinkedUser = UserRow & {
  farmId: string
  active: boolean
  role: UserRole
  permissions: string[]
  orderAlertsSubscribed: boolean
  workerAlertsSubscribed: boolean
}

/** Rows the fake recipient query returns, and the telegram_link rows after it. */
let userRows: UserRow[] = []
let linkRows: LinkRow[] = []
let selectCalls = 0

vi.mock('../db/index.js', () => ({
  db: {
    select: () => {
      selectCalls++
      return {
        from: () => ({
          // Awaiting the builder yields recipients; .orderBy() yields the
          // telegram_link rows, which is the only query that sorts.
          where: () =>
            Object.assign(Promise.resolve(userRows), {
              orderBy: async () => linkRows,
            }),
        }),
      }
    },
  },
}))

const sendWhatsAppText = vi.fn(async (to: string, _body: string) => ({ messageId: `wa-${to}` }))
const sendTelegramMessage = vi.fn(async (_chatId: number, _text: string, _opts?: unknown) => undefined)
const resolveActiveTelegramLink = vi.fn<(chatId: number) => Promise<LinkedUser | undefined>>()
const resolveTelegramStaffUser = vi.fn(async (user: LinkedUser) => user)
const isWhatsAppConfigured = vi.fn(() => true)
const toViewerLocale = vi.fn(
  async (args: { english: string; targetLocale?: string | null; farmId: string }) => args.english,
)

vi.mock('./whatsapp-meta.js', () => ({
  isWhatsAppConfigured: () => isWhatsAppConfigured(),
  sendWhatsAppText: (to: string, body: string) => sendWhatsAppText(to, body),
}))

vi.mock('./telegram.js', () => ({
  sendTelegramMessage: (chatId: number, text: string, opts?: unknown) =>
    sendTelegramMessage(chatId, text, opts),
}))

vi.mock('./butler-link-codes.js', () => ({
  resolveActiveTelegramLink: (chatId: number) => resolveActiveTelegramLink(chatId),
}))

vi.mock('./telegram-staff.js', () => ({
  resolveTelegramStaffUser: (user: LinkedUser) => resolveTelegramStaffUser(user),
}))

vi.mock('./farm-events.js', () => ({
  recordFarmEvent: vi.fn(async () => undefined),
}))

vi.mock('./content-locale.js', () => ({
  toViewerLocale: (args: { english: string; targetLocale?: string | null; farmId: string }) =>
    toViewerLocale(args),
}))

const {
  notifyOwner,
  notifyOrderAlertStaffTelegram,
  notifyRoles,
  notifyRolesTelegram,
  notifyTaskRejected,
  notifyTaskSubmittedForApproval,
  notifyWorkerAlertStaffTelegram,
  notifyWorkerClockIn,
  relayFreeFormEnglish,
} = await import('./farm-notify.js')

const FARM = 'farm-1'

const GREETINGS: Record<ReplyLocale, string> = {
  en: 'Good morning',
  fr: 'Bonjour',
  yo: 'Ẹ kú àárọ̀',
  pcm: 'Good morning o',
}

function recipients(...locales: string[]): UserRow[] {
  return locales.map((preferredLocale, i) => ({
    id: `u${i + 1}`,
    phone: `+23480000000${i + 1}`,
    preferredLocale,
  }))
}

function link(userId: string, chatId: number): LinkRow {
  return { entityId: String(chatId), afterValue: { userId, chatId } }
}

function linkedUser(row: UserRow, overrides: Partial<LinkedUser> = {}): LinkedUser {
  return {
    ...row,
    active: true,
    farmId: FARM,
    role: 'supervisor',
    permissions: ['orders.read', 'orders.pii', 'tasks.approve', 'attendance.roster', 'events.read'],
    orderAlertsSubscribed: false,
    workerAlertsSubscribed: false,
    ...overrides,
  }
}

/** Text bodies handed to WhatsApp, in send order. */
function sentBodies(): string[] {
  return sendWhatsAppText.mock.calls.map(([, body]) => body)
}

beforeEach(() => {
  vi.clearAllMocks()
  resolveActiveTelegramLink.mockReset().mockImplementation(async (chatId) => {
    const candidate = linkRows.find((row) => row.entityId === String(chatId))
    const user = userRows.find((row) => row.id === candidate?.afterValue.userId)
    return user ? linkedUser(user) : undefined
  })
  isWhatsAppConfigured.mockReturnValue(true)
  toViewerLocale.mockImplementation(async (args) =>
    args.targetLocale && args.targetLocale !== 'en'
      ? `[${args.targetLocale}] ${args.english}`
      : args.english,
  )
  userRows = []
  linkRows = []
  selectCalls = 0
})

describe('notifyRoles per-recipient rendering', () => {
  it('sends each recipient their own language from one call', async () => {
    userRows = recipients('en', 'fr', 'yo')

    const res = await notifyRoles(FARM, ['supervisor'], ({ locale }) => GREETINGS[locale])

    expect(res.notified).toBe(3)
    expect(sentBodies()).toEqual(['Good morning', 'Bonjour', 'Ẹ kú àárọ̀'])
  })

  it('resolves recipient locales in a single query', async () => {
    userRows = recipients('en', 'fr', 'yo', 'pcm')

    await notifyRoles(FARM, ['supervisor'], ({ locale }) => GREETINGS[locale])

    expect(selectCalls).toBe(1)
  })

  it('renders once per language, not once per recipient', async () => {
    userRows = recipients('fr', 'fr', 'fr')
    const render = vi.fn(({ locale }: { locale: ReplyLocale }) => GREETINGS[locale])

    const res = await notifyRoles(FARM, ['field_worker'], render)

    expect(res.notified).toBe(3)
    expect(render).toHaveBeenCalledTimes(1)
    expect(sentBodies()).toEqual(['Bonjour', 'Bonjour', 'Bonjour'])
  })

  it('treats an unknown or empty preferred_locale as English', async () => {
    userRows = recipients('de', '')

    await notifyRoles(FARM, ['supervisor'], ({ locale }) => GREETINGS[locale])

    expect(sentBodies()).toEqual(['Good morning', 'Good morning'])
  })

  it('skips recipients without a phone', async () => {
    userRows = [
      { id: 'u1', phone: null, preferredLocale: 'fr' },
      { id: 'u2', phone: '+2348000000002', preferredLocale: 'fr' },
    ]

    const res = await notifyRoles(FARM, ['supervisor'], ({ locale }) => GREETINGS[locale])

    expect(res.notified).toBe(1)
    expect(sentBodies()).toEqual(['Bonjour'])
  })
})

describe('legacy plain-string callers', () => {
  it('sends the same string to every recipient unchanged', async () => {
    userRows = recipients('en', 'fr', 'yo')

    const res = await notifyRoles(FARM, ['supervisor'], '⚠️ Pump failure in Zone C')

    expect(res.notified).toBe(3)
    expect(sentBodies()).toEqual([
      '⚠️ Pump failure in Zone C',
      '⚠️ Pump failure in Zone C',
      '⚠️ Pump failure in Zone C',
    ])
  })

  it('never translates a plain string, so already-localized text is safe', async () => {
    userRows = recipients('fr')

    await notifyRoles(FARM, ['supervisor'], 'Alerte météo : fortes pluies demain')

    expect(toViewerLocale).not.toHaveBeenCalled()
    expect(sentBodies()).toEqual(['Alerte météo : fortes pluies demain'])
  })

  it('still accepts a string on notifyOwner, and now a renderer too', async () => {
    userRows = recipients('fr')
    await notifyOwner(FARM, 'Plain owner alert')
    expect(sentBodies()).toEqual(['Plain owner alert'])

    sendWhatsAppText.mockClear()
    await notifyOwner(FARM, ({ locale }) => GREETINGS[locale])
    expect(sentBodies()).toEqual(['Bonjour'])
  })
})

describe('free-form relay', () => {
  it('does no translation work for an English-only recipient set', async () => {
    userRows = recipients('en', 'en')

    const res = await notifyRoles(
      FARM,
      ['supervisor'],
      relayFreeFormEnglish('Three noilers died in pen B', FARM),
    )

    expect(res.notified).toBe(2)
    expect(toViewerLocale).not.toHaveBeenCalled()
    expect(sentBodies()).toEqual([
      'Three noilers died in pen B',
      'Three noilers died in pen B',
    ])
  })

  it('translates once for three francophone recipients', async () => {
    userRows = recipients('fr', 'fr', 'fr')

    await notifyRoles(FARM, ['supervisor'], relayFreeFormEnglish('Pen B flooded', FARM))

    expect(toViewerLocale).toHaveBeenCalledTimes(1)
    expect(sentBodies()).toEqual([
      '[fr] Pen B flooded',
      '[fr] Pen B flooded',
      '[fr] Pen B flooded',
    ])
  })

  it('translates once per language for a mixed recipient set', async () => {
    userRows = recipients('en', 'fr', 'fr', 'yo')

    await notifyRoles(FARM, ['supervisor'], relayFreeFormEnglish('Pen B flooded', FARM))

    expect(toViewerLocale).toHaveBeenCalledTimes(2)
    expect(sentBodies()).toEqual([
      'Pen B flooded',
      '[fr] Pen B flooded',
      '[fr] Pen B flooded',
      '[yo] Pen B flooded',
    ])
  })
})

describe('translation failure never drops an alert', () => {
  it('sends the English source when the translator throws', async () => {
    userRows = recipients('fr', 'yo')
    toViewerLocale.mockRejectedValue(new Error('llm down'))

    const res = await notifyRoles(
      FARM,
      ['supervisor'],
      relayFreeFormEnglish('Many birds died this morning', FARM),
    )

    expect(res.notified).toBe(2)
    expect(sentBodies()).toEqual([
      'Many birds died this morning',
      'Many birds died this morning',
    ])
  })

  it('falls back to English when a renderer throws for one language', async () => {
    userRows = recipients('en', 'fr')
    const render = ({ locale }: { locale: ReplyLocale }) => {
      if (locale === 'fr') throw new Error('missing locale table')
      return GREETINGS[locale]
    }

    const res = await notifyRoles(FARM, ['supervisor'], render)

    expect(res.notified).toBe(2)
    expect(sentBodies()).toEqual(['Good morning', 'Good morning'])
  })

  it('falls back to English when a renderer returns blank text', async () => {
    userRows = recipients('fr')

    const res = await notifyRoles(FARM, ['supervisor'], ({ locale }) =>
      locale === 'fr' ? '   ' : 'Fallback alert',
    )

    expect(res.notified).toBe(1)
    expect(sentBodies()).toEqual(['Fallback alert'])
  })

  it('sends nothing only when no language produces text', async () => {
    userRows = recipients('fr')

    const res = await notifyRoles(FARM, ['supervisor'], () => '')

    expect(res.notified).toBe(0)
    expect(sendWhatsAppText).not.toHaveBeenCalled()
  })
})

describe('notifyRolesTelegram per-recipient rendering', () => {
  beforeEach(() => {
    userRows = recipients('en', 'fr', 'yo')
    linkRows = userRows.map((u, i) => link(u.id, 100 + i))
  })

  it('sends each linked recipient their own language', async () => {
    const res = await notifyRolesTelegram(FARM, ['supervisor'], ({ locale }) => GREETINGS[locale])

    expect(res.notified).toBe(3)
    expect(sendTelegramMessage.mock.calls.map(([chatId, text]) => [chatId, text])).toEqual([
      [100, 'Good morning'],
      [101, 'Bonjour'],
      [102, 'Ẹ kú àárọ̀'],
    ])
  })

  it('revalidates each candidate before rendering from current preferences', async () => {
    resolveActiveTelegramLink.mockResolvedValueOnce(linkedUser(userRows[0], { preferredLocale: 'fr' }))
    await notifyRolesTelegram(FARM, ['supervisor'], ({ locale }) => GREETINGS[locale])

    expect(selectCalls).toBe(2)
    expect(resolveActiveTelegramLink.mock.calls).toEqual([[100], [101], [102]])
    expect(sendTelegramMessage.mock.calls[0]?.slice(0, 2)).toEqual([100, 'Bonjour'])
  })

  it('rejects non-private, revoked, replaced, foreign and inactive chats without falling back to an older link', async () => {
    userRows = recipients('en', 'en', 'en', 'en', 'en', 'en')
    linkRows = [
      link('u1', -400), link('u2', 110), link('u2', 105), link('u3', 120),
      link('u4', 130), link('u5', 140), { ...link('u6', 150), entityId: '999' },
    ]
    resolveActiveTelegramLink
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(linkedUser(userRows[3]))
      .mockResolvedValueOnce(linkedUser(userRows[3], { farmId: 'another-farm' }))
      .mockResolvedValueOnce(linkedUser(userRows[4], { active: false }))
    await expect(notifyRolesTelegram(FARM, ['supervisor'], 'Private content')).resolves.toEqual({ notified: 0 })
    expect(resolveActiveTelegramLink.mock.calls).toEqual([[110], [120], [130], [140]])
    expect(sendTelegramMessage).not.toHaveBeenCalled()
  })

  it('requires the caller-specified effective grant for a restricted role alert', async () => {
    resolveActiveTelegramLink
      .mockResolvedValueOnce(linkedUser(userRows[0], { permissions: [] }))
      .mockResolvedValueOnce(linkedUser(userRows[1], { permissions: ['advisory.use'] }))
      .mockResolvedValueOnce(linkedUser(userRows[2], { role: 'sales', permissions: ['advisory.use'] }))
    await expect(notifyRolesTelegram(FARM, ['supervisor'], 'Advisory', { recipientPermission: 'advisory.use' }))
      .resolves.toEqual({ notified: 1 })
    expect(sendTelegramMessage.mock.calls.map(([chatId]) => chatId)).toEqual([101])
  })
})

describe('Telegram order alert authorization', () => {
  it('requires both current order grants and the current role or owner subscription', async () => {
    userRows = recipients('en', 'en', 'en', 'en', 'en', 'en')
    linkRows = userRows.map((user, index) => link(user.id, index + 1))
    resolveActiveTelegramLink
      .mockResolvedValueOnce(linkedUser(userRows[0], { permissions: ['orders.pii'] }))
      .mockResolvedValueOnce(linkedUser(userRows[1], { permissions: ['orders.read'] }))
      .mockResolvedValueOnce(linkedUser(userRows[2], { role: 'sales' }))
      .mockResolvedValueOnce(linkedUser(userRows[3], { role: 'owner', orderAlertsSubscribed: true }))
      .mockResolvedValueOnce(linkedUser(userRows[4], { role: 'owner', orderAlertsSubscribed: false }))
      .mockResolvedValueOnce(linkedUser(userRows[5], { role: 'field_worker' }))

    await expect(notifyOrderAlertStaffTelegram(FARM, 'Order contact details')).resolves.toEqual({ notified: 2 })
    expect(sendTelegramMessage.mock.calls.map(([chatId]) => chatId)).toEqual([3, 4])
  })
})

describe('Telegram worker alert authorization', () => {
  it.each([
    ['task_awaiting_approval', 'tasks.approve'],
    ['attendance_clock_in', 'attendance.roster'],
    ['field_report', 'tasks.approve'],
    ['urgent_keyword', 'events.read'],
    ['urgent_photo', 'events.read'],
  ])('routes %s using %s and preserves owner opt-in', async (reason, permission) => {
    userRows = recipients('en', 'en', 'en', 'en')
    linkRows = userRows.map((user, index) => link(user.id, index + 1))
    resolveActiveTelegramLink
      .mockResolvedValueOnce(linkedUser(userRows[0], { permissions: [] }))
      .mockResolvedValueOnce(linkedUser(userRows[1], { permissions: [permission] }))
      .mockResolvedValueOnce(linkedUser(userRows[2], { role: 'owner', workerAlertsSubscribed: true }))
      .mockResolvedValueOnce(linkedUser(userRows[3], { role: 'owner', workerAlertsSubscribed: false }))
    await expect(notifyWorkerAlertStaffTelegram(FARM, 'Worker update', { reason })).resolves.toEqual({ notified: 2 })
    expect(sendTelegramMessage.mock.calls.map(([chatId]) => chatId)).toEqual([2, 3])
  })

  it('does not send a Telegram worker alert for an unmapped reason', async () => {
    await expect(notifyWorkerAlertStaffTelegram(FARM, 'Unknown worker update', { reason: 'unknown_scope' }))
      .resolves.toEqual({ notified: 0 })
    expect(sendTelegramMessage).not.toHaveBeenCalled()
  })
})

describe('notifyTaskSubmittedForApproval', () => {
  it('translates the stored title and note, leaving the ref and worker name verbatim', async () => {
    userRows = recipients('fr')
    linkRows = []

    await notifyTaskSubmittedForApproval({
      farmId: FARM,
      taskId: 'abc123de-0000-0000-0000-000000000000',
      taskTitle: 'Spray Zone C',
      workerName: 'Amina Bello',
      note: 'Sprayer leaking',
    })

    const [body] = sentBodies()
    expect(body).toContain('Tâche soumise pour approbation')
    expect(body).toContain('TSK-ABC123')
    // Title and note are worker prose held in English, so they translate.
    expect(body).toContain('[fr] Spray Zone C')
    expect(body).toContain('[fr] Sprayer leaking')
    // A person's name is not translated, and slash commands are data the bot
    // parses, so both stay verbatim.
    expect(body).toContain('Amina Bello')
    expect(body).toContain('/approve TSK-ABC123')
  })

  it('falls back to the English title and note when the translator is down', async () => {
    userRows = recipients('fr')
    linkRows = []
    toViewerLocale.mockRejectedValue(new Error('llm down'))

    await notifyTaskSubmittedForApproval({
      farmId: FARM,
      taskId: 'abc123de-0000-0000-0000-000000000000',
      taskTitle: 'Spray Zone C',
      workerName: 'Amina Bello',
      note: 'Sprayer leaking',
    })

    const [body] = sentBodies()
    expect(body).toContain('Tâche soumise pour approbation')
    expect(body).toContain('Spray Zone C')
    expect(body).toContain('Sprayer leaking')
  })

  it('does not call the translator for an English recipient', async () => {
    userRows = recipients('en')

    await notifyTaskSubmittedForApproval({
      farmId: FARM,
      taskId: 'abc123de-0000-0000-0000-000000000000',
      taskTitle: 'Spray Zone C',
      workerName: 'Amina Bello',
      note: 'Sprayer leaking',
    })

    expect(toViewerLocale).not.toHaveBeenCalled()
  })

  it('renders English for an English recipient', async () => {
    userRows = recipients('en')

    await notifyTaskSubmittedForApproval({
      farmId: FARM,
      taskId: 'abc123de-0000-0000-0000-000000000000',
      taskTitle: 'Spray Zone C',
      workerName: 'Amina Bello',
    })

    expect(sentBodies()[0]).toContain('Task submitted for approval')
  })
})

describe('notifyTaskRejected', () => {
  it('messages the assigned worker with localized rejection copy and reason', async () => {
    userRows = [{ id: 'u1', phone: '+234800000001', preferredLocale: 'fr' }]
    linkRows = [link('u1', 42)]

    await notifyTaskRejected({
      farmId: FARM,
      assignedToId: 'u1',
      taskId: 'abc123de-0000-0000-0000-000000000000',
      taskTitle: 'Spray Zone C',
      reason: 'Missed the inner rows',
    })

    const [body] = sentBodies()
    expect(body).toContain('Tâche rejetée')
    expect(body).toContain('TSK-ABC123')
    expect(body).toContain('[fr] Spray Zone C')
    expect(body).toContain('[fr] Missed the inner rows')
    expect(body).toContain('Mes tâches')
    expect(sendTelegramMessage.mock.calls[0]?.[0]).toBe(42)
    expect(sendTelegramMessage.mock.calls[0]?.[1]).toContain('Tâche rejetée')
  })

  it('no-ops when there is no assignee', async () => {
    userRows = recipients('en')

    await notifyTaskRejected({
      farmId: FARM,
      assignedToId: null,
      taskId: 'abc123de-0000-0000-0000-000000000000',
      taskTitle: 'Spray Zone C',
      reason: 'Missed the inner rows',
    })

    expect(sendWhatsAppText).not.toHaveBeenCalled()
    expect(sendTelegramMessage).not.toHaveBeenCalled()
  })
})

describe('notifyWorkerClockIn', () => {
  const CLOCK_IN = {
    farmId: FARM,
    workerName: 'Amina Bello',
    clockInAt: new Date('2026-07-20T07:00:00Z'),
  }

  it('translates the clock-in note for the reader', async () => {
    userRows = recipients('fr')

    await notifyWorkerClockIn({ ...CLOCK_IN, notes: 'Borehole pump is leaking' })

    const [body] = sentBodies()
    expect(body).toContain('Ouvrier pointé à l’arrivée')
    expect(body).toContain('Remarque: [fr] Borehole pump is leaking')
    expect(body).toContain('Amina Bello')
  })

  it('sends the English note when the translator is down', async () => {
    userRows = recipients('fr')
    toViewerLocale.mockRejectedValue(new Error('llm down'))

    await notifyWorkerClockIn({ ...CLOCK_IN, notes: 'Borehole pump is leaking' })

    expect(sentBodies()[0]).toContain('Remarque: Borehole pump is leaking')
  })

  it('skips the translator when there is no note', async () => {
    userRows = recipients('fr')

    await notifyWorkerClockIn({ ...CLOCK_IN, notes: null })

    expect(sentBodies()[0]).not.toContain('Remarque')
    expect(toViewerLocale).not.toHaveBeenCalled()
  })
})
