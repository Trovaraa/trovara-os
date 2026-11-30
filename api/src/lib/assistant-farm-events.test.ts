import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildAssistantFarmEvents } from './assistant-farm-events.js'
import type { SessionUser } from './session.js'

// Exercise actual Drizzle SQL generation and mapping without a connection or credentials.
const { query } = vi.hoisted(() => ({
  query: vi.fn<(statement: string, parameters: unknown[]) => Promise<{ rows: unknown[][] }>>(),
}))
vi.mock('../db/index.js', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return { db: drizzle(query) }
})

const listener: SessionUser = {
  id: 'a0000000-ffff-4fff-8fff-000000000001',
  farmId: 'b0000000-ffff-4fff-8fff-000000000002',
  email: 'synthetic@example.test',
  name: 'Synthetic person',
  role: 'supervisor',
  permissions: ['events.read'],
}
const record = 'c0000000-ffff-4fff-8fff-000000000003'
const fixture = {
  farm: [['Africa/Lagos']] as unknown[][],
  audit: [] as unknown[][],
  timeline: [] as unknown[][],
}

function requested(table: 'audit_events' | 'farm_events') {
  const call = query.mock.calls.find(([statement]) => statement.includes(`from "${table}"`))
  expect(call).toBeDefined()
  return call!
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-29T23:30:00Z'))
  fixture.farm = [['Africa/Lagos']]
  fixture.audit = []
  fixture.timeline = []
  const timestamps = (rows: unknown[][]) => rows.map((row) => [
    ...row.slice(0, -1), new Date(String(row.at(-1))),
  ])
  query.mockReset().mockImplementation(async (statement) => {
    if (statement.includes('from "audit_events"')) return { rows: timestamps(fixture.audit) }
    if (statement.includes('from "farm_events"')) return { rows: timestamps(fixture.timeline) }
    if (statement.includes('from "farms"')) return { rows: fixture.farm }
    throw new Error('Unexpected history query')
  })
})
afterEach(() => vi.useRealTimers())

describe('assistant farm history', () => {
  it('does not query when effective event access or the requested domain grant is absent', async () => {
    await expect(buildAssistantFarmEvents({ ...listener, permissions: ['zones.manage'] }, 'zone changes')).resolves.toEqual([])
    await expect(buildAssistantFarmEvents(listener, 'zone changes')).resolves.toEqual([])
    await expect(buildAssistantFarmEvents({
      ...listener, farmRoleId: record, permissions: undefined,
    }, 'recent history')).resolves.toEqual([])
    expect(query).not.toHaveBeenCalled()
  })

  it('selects only local dates and allowed actions for a requested domain', async () => {
    fixture.audit = [['zone', record, 'create', null, '2026-11-29T23:15:00Z']]
    const result = await buildAssistantFarmEvents({ ...listener, permissions: ['events.read', 'zones.manage'] },
      'What changed in our zones today?')
    expect(result).toEqual([
      'Recorded farm history, 2026-11-30 through 2026-11-30 (Africa/Lagos)',
      'Coverage includes zones and blocks.',
      '- 2026-11-30 00:15 · Zone created (#C0000000)',
    ])
    const [statement, parameters] = requested('audit_events')
    expect(statement).toContain('"audit_events"."farm_id" =')
    expect(statement).toContain('AT TIME ZONE')
    expect(parameters).toEqual(expect.arrayContaining([
      listener.farmId, '2026-11-30', '2026-12-01', 'Africa/Lagos', 'zone', 'create', 'block', 'archive', 17,
    ]))
    expect(parameters).not.toContain('task')
    expect(query.mock.calls.some(([item]) => item.includes('from "farm_events"'))).toBe(false)
  })

  it('restricts own tasks, field reports and attendance by their records in the same farm', async () => {
    fixture.audit = [['task', record, 'update', 'awaiting_approval', '2026-11-29T09:00:00Z']]
    const result = await buildAssistantFarmEvents({
      ...listener, permissions: ['events.read', 'tasks.work_own', 'field_reports.create'],
    }, 'Show my tasks, field reports and attendance yesterday')
    expect(result).toContain('Coverage includes your assigned tasks, your attendance, your field reports.')
    expect(result).toContain('- 2026-11-29 10:00 · Task awaiting approval (TSK-C00000)')
    const [statement, parameters] = requested('audit_events')
    expect(statement).toContain('"tasks"."assigned_to_id" =')
    expect(statement).toContain('"field_reports"."created_by_id" =')
    expect(statement).toContain('"attendance_sessions"."user_id" =')
    for (const table of ['tasks', 'field_reports', 'attendance_sessions']) {
      expect(statement).toContain(`"${table}"."farm_id" =`)
      expect(statement).toContain(`"${table}"."id"::text`)
    }
    expect(parameters.filter((value) => value === listener.id)).toHaveLength(3)
    expect(parameters).toContain('2026-11-29')
    expect(parameters).toContain('2026-11-30')
  })

  it('applies ownership to field-worker count and log actions, without projecting private values', async () => {
    fixture.audit = [['livestock_log', 'unsafe-entire-identifier', 'create', '__proto__', '2026-11-29T22:00:00Z']]
    const result = await buildAssistantFarmEvents({
      ...listener, permissions: ['events.read', 'assets.count', 'livestock.log', 'inventory.count'],
    }, 'Asset, livestock and inventory activity')
    expect(result).toContain('- 2026-11-29 23:00 · Livestock activity recorded')
    expect(result.join('\n')).not.toContain('__proto__')
    expect(result.join('\n')).not.toContain('unsafe-entire-identifier')
    const [auditStatement, auditParams] = requested('audit_events')
    const [eventStatement, eventParams] = requested('farm_events')
    expect(auditParams).toContain('asset_log')
    expect(auditParams).not.toContain('inventory_item')
    expect(auditParams).not.toContain('livestock_batch')
    expect(auditStatement).toContain('"audit_events"."user_id" =')
    expect(auditStatement).toContain(`->>'logType' IN`)
    expect(auditParams.filter((value) => value === listener.id)).toHaveLength(3)
    expect(eventStatement).toContain('"farm_events"."farm_id" =')
    expect(eventStatement).toContain('"farm_events"."actor_user_id" =')
    expect(eventStatement).not.toMatch(/before_value|after_value|approval_status/)
    expect(eventParams).toContain(listener.id)
  })

  it('merges sources in time order while enforcing the date and entry caps', async () => {
    fixture.audit = Array.from({ length: 17 }, () => ['crop_cycle', record, 'update', null, '2026-11-20T08:00:00Z'])
    fixture.timeline = [['harvest_lot', record, 'harvested', '2026-11-21T08:00:00Z']]
    const result = await buildAssistantFarmEvents({ ...listener, role: 'owner' }, 'Crop history 2026-01-01 to 2026-11-30')
    expect(result).toContain('Recorded farm history, 2026-09-02 through 2026-11-30 (Africa/Lagos)')
    expect(result).toContain('Date scope limited to the most recent 90 days of the requested window.')
    expect(result).toContain('Showing the most recent 16 matching entries.')
    const changes = result.filter((line) => line.startsWith('- '))
    expect(changes).toHaveLength(16)
    expect(changes[0]).toContain('Harvest recorded')
    const [statement, parameters] = requested('farm_events')
    expect(statement).toContain('"farm_events"."farm_id" =')
    expect(parameters).toEqual(expect.arrayContaining([listener.farmId, '2026-09-02', '2026-12-01', 'harvest_lot', 17]))
    expect(parameters).not.toContain('telegram_message')
  })

  it('makes a no-match result explicit and falls back from an invalid farm time zone', async () => {
    fixture.farm = [['not a time zone']]
    const result = await buildAssistantFarmEvents({ ...listener, permissions: ['events.read', 'zones.manage'] },
      'Any plot activity last week?')
    expect(result).toEqual([
      'Recorded farm history, 2026-11-23 through 2026-11-29 (Africa/Lagos)',
      'Coverage includes zones and blocks.',
      'No matching entries found. Activity outside these records or filters may exist.',
    ])
  })
})
