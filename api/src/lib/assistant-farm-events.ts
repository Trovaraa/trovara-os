import { and, desc, eq, exists, gte, inArray, lt, or, sql, type SQL } from 'drizzle-orm'
import { db } from '../db/index.js'
import { attendanceSessions, auditEvents, farmEvents, farms, fieldReports, tasks } from '../db/schema.js'
import type { PermissionKey } from './permissions.js'
import { hasPermission } from './rbac.js'
import type { SessionUser } from './session.js'

const MAX_ENTRIES = 16
const MAX_DAYS = 90
const DEFAULT_TIMEZONE = 'Africa/Lagos'

const topicKeywords = {
  'zones and blocks': /\b(zones?|plots?|blocks?|land|planting units?|census)\b/i,
  'crops and harvest': /\b(crops?|plantings?|harvest(?:ed|s|ing)?|crop cycles?|traceability|lots?)\b/i,
  tasks: /\b(tasks?|approvals?|tsk-[0-9a-f]{6})\b/i,
  assets: /\b(assets?|equipment|machines?|maintenance|repairs?)\b/i,
  inventory: /\b(inventory|stock|restock(?:ing|ed)?|stocktake|supplies)\b/i,
  livestock: /\b(livestock|poultry|batches|animals?|feeding|vaccin\w*|mortalit\w*)\b/i,
  attendance: /\b(attendance|clock[ -]?(?:in|out)|work hours?|timesheets?)\b/i,
  'field reports': /\b(field reports?|incidents?|theft|safety reports?)\b/i,
}
type Topic = keyof typeof topicKeywords

const auditLabels: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  zone: { create: 'Zone created', update: 'Zone updated', delete: 'Zone removed' },
  block: { create: 'Block created', update: 'Block updated', archive: 'Block archived' },
  planting_unit: { create: 'Planting unit created', update: 'Planting unit updated', delete: 'Planting unit removed' },
  crop_cycle: { update: 'Crop cycle updated', delete: 'Crop cycle removed' },
  crop_cycle_stage: { update: 'Crop stage plan updated' },
  task: { create: 'Task created', update: 'Task updated', reopen: 'Completed task reopened' },
  asset: { create: 'Asset registered', update: 'Asset updated', asset_event: 'Asset event recorded' },
  asset_log: { asset_log_create: 'Asset count recorded', update: 'Asset count reviewed' },
  inventory_item: {
    create: 'Inventory item created', update: 'Inventory item updated',
    inventory_movement: 'Inventory movement recorded', inventory_opening_count: 'Opening stock counted',
    inventory_low_stock_ack: 'Low stock acknowledged',
  },
  inventory_count_session: { inventory_count_submit: 'Stock count submitted', inventory_count_verify: 'Stock count reviewed' },
  livestock_batch: { create: 'Livestock batch created', update: 'Livestock batch updated', deactivate: 'Livestock batch deactivated' },
  livestock_log: { create: 'Livestock activity recorded' },
  attendance_session: {
    attendance_clock_in: 'Clock-in recorded', attendance_clock_out: 'Clock-out recorded',
    attendance_hours_submit: 'Work hours submitted', attendance_hours_resubmit: 'Work hours resubmitted',
    attendance_hours_approved: 'Work hours approved', attendance_hours_rejected: 'Work hours rejected',
    attendance_correct: 'Attendance record corrected',
  },
  field_report: { create: 'Field report filed', update: 'Field report updated' },
}

const auditDetailLabels: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'task.update': {
    pending: 'Task recorded as pending', in_progress: 'Task recorded as in progress',
    awaiting_approval: 'Task awaiting approval', completed: 'Task recorded as completed',
    rejected: 'Task recorded as rejected',
  },
  'field_report.update': {
    open: 'Field report recorded as open', in_progress: 'Field report recorded as in progress',
    resolved: 'Field report resolved', dismissed: 'Field report dismissed',
  },
  'livestock_log.create': {
    feeding: 'Livestock feeding recorded', vaccination: 'Livestock vaccination recorded',
    mortality: 'Livestock mortality recorded', incident: 'Livestock incident recorded',
    health_check: 'Livestock health check recorded',
  },
}

function hasAny(user: SessionUser, ...permissions: PermissionKey[]) {
  return permissions.some((permission) => hasPermission(user, permission))
}

function buildScope(user: SessionUser, requested: Topic[], question: string) {
  const topics: string[] = []
  const audits: SQL[] = []
  const events: SQL[] = []
  const wants = (topic: Topic) => !requested.length || requested.includes(topic)
  const audit = (entityType: string, scope?: SQL) => {
    const filter = and(eq(auditEvents.entityType, entityType), inArray(auditEvents.action, Object.keys(auditLabels[entityType])), scope)
    if (filter) audits.push(filter)
  }
  const event = (entityType: string, scope?: SQL) => {
    const filter = and(eq(farmEvents.entityType, entityType), scope)
    if (filter) events.push(filter)
  }
  const canReview = hasPermission(user, 'tasks.approve')

  if (wants('zones and blocks') && hasPermission(user, 'zones.manage')) {
    topics.push('zones and blocks')
    audit('zone')
    audit('block')
    audit('planting_unit')
  }
  const canManageCrops = hasPermission(user, 'crops.manage')
  const canSeeHarvest = hasAny(user, 'traceability.export', 'orders.read')
  if (wants('crops and harvest') && (canManageCrops || canSeeHarvest)) {
    topics.push('crops and harvest')
    if (canManageCrops) {
      audit('crop_cycle')
      audit('crop_cycle_stage')
      event('crop_cycle')
    }
    if (canSeeHarvest) event('harvest_lot', eq(farmEvents.eventType, 'harvested'))
  }
  const canSeeAllTasks = canReview || hasPermission(user, 'tasks.assign')
  if (wants('tasks') && (canSeeAllTasks || hasPermission(user, 'tasks.work_own'))) {
    const ownOnly = !canSeeAllTasks || /\bmy tasks?\b/i.test(question)
    topics.push(ownOnly ? 'your assigned tasks' : 'tasks')
    const ownTask = exists(db.select({ id: tasks.id }).from(tasks).where(and(
      eq(tasks.farmId, user.farmId), eq(tasks.assignedToId, user.id),
      eq(auditEvents.entityId, sql`${tasks.id}::text`),
    )))
    audit('task', ownOnly ? ownTask : undefined)
  }
  const canSeeAllAssets = hasAny(user, 'inventory.read', 'inventory.write', 'maintenance.read', 'maintenance.write')
  if (wants('assets') && (canSeeAllAssets || hasPermission(user, 'assets.count'))) {
    topics.push(canSeeAllAssets ? 'assets' : 'your asset counts')
    if (canSeeAllAssets) audit('asset')
    audit('asset_log', canSeeAllAssets ? undefined : eq(auditEvents.userId, user.id))
    event('asset', and(
      eq(farmEvents.eventType, 'other'),
      sql`${farmEvents.metadata}->>'kind' = 'asset_log'`,
      canSeeAllAssets ? undefined : eq(farmEvents.actorUserId, user.id),
    ))
  }
  const canSeeAllInventory = hasAny(user, 'inventory.read', 'inventory.write')
  if (wants('inventory') && (canSeeAllInventory || hasPermission(user, 'inventory.count'))) {
    topics.push(canSeeAllInventory ? 'inventory' : 'your stock counts')
    if (canSeeAllInventory) audit('inventory_item')
    audit('inventory_count_session', canSeeAllInventory ? undefined : eq(auditEvents.userId, user.id))
  }
  const canManageLivestock = hasPermission(user, 'livestock.manage')
  if (wants('livestock') && (canManageLivestock || hasPermission(user, 'livestock.log'))) {
    topics.push(canManageLivestock ? 'livestock' : 'your livestock logs')
    if (canManageLivestock) audit('livestock_batch')
    audit('livestock_log', canManageLivestock ? undefined : eq(auditEvents.userId, user.id))
  }
  if (wants('attendance')) {
    const ownOnly = !hasPermission(user, 'attendance.roster') || /\bmy (?:attendance|work hours?|timesheets?)\b/i.test(question)
    topics.push(ownOnly ? 'your attendance' : 'attendance')
    // The attendance screen already gives each staff member access to their own sessions.
    const ownSession = exists(db.select({ id: attendanceSessions.id }).from(attendanceSessions).where(and(
      eq(attendanceSessions.farmId, user.farmId), eq(attendanceSessions.userId, user.id),
      eq(auditEvents.entityId, sql`${attendanceSessions.id}::text`),
    )))
    audit('attendance_session', ownOnly ? ownSession : undefined)
  }
  if (wants('field reports') && (canReview || hasPermission(user, 'field_reports.create'))) {
    const ownOnly = !canReview || /\bmy field reports?\b/i.test(question)
    topics.push(ownOnly ? 'your field reports' : 'field reports')
    const ownReport = exists(db.select({ id: fieldReports.id }).from(fieldReports).where(and(
      eq(fieldReports.farmId, user.farmId), eq(fieldReports.createdById, user.id),
      eq(auditEvents.entityId, sql`${fieldReports.id}::text`),
    )))
    audit('field_report', ownOnly ? ownReport : undefined)
  }
  return { topics, audits, events }
}

function dayFormatter(timeZone: string) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
  } catch {
    return new Intl.DateTimeFormat('en-CA', { timeZone: DEFAULT_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' })
  }
}

function addDays(day: string, count: number) {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + count)
  return date.toISOString().slice(0, 10)
}

function validDay(day: string) {
  const date = new Date(`${day}T00:00:00Z`)
  return Number(day.slice(0, 4)) > 0 && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day
}

function dateWindow(question: string, today: string) {
  const explicit = question.match(/\b\d{4}-\d{2}-\d{2}\b/g)?.filter(validDay).slice(0, 2) ?? []
  const daysMatch = /\b(?:last|past|previous)\s+(\d{1,3})\s+days?\b/i.exec(question)
  let from = addDays(today, -6)
  let until = addDays(today, 1)
  if (explicit.length === 2) {
    const sorted = [...explicit].sort()
    from = sorted[0]
    until = addDays(sorted[1], 1)
  } else if (explicit.length === 1) {
    from = explicit[0]
    if (!/\b(?:since|starting|after|from)\s+\d{4}-\d{2}-\d{2}\b/i.test(question)) until = addDays(from, 1)
  } else if (/\byesterday\b/i.test(question)) {
    from = addDays(today, -1)
    until = today
  } else if (/\btoday\b/i.test(question)) {
    from = today
  } else if (daysMatch) {
    from = addDays(today, 1 - Math.max(1, Number(daysMatch[1])))
  } else if (/\b(?:this|last|previous) week\b/i.test(question)) {
    const weekday = new Date(`${today}T00:00:00Z`).getUTCDay()
    const monday = addDays(today, -((weekday + 6) % 7))
    from = monday
    if (!/\bthis week\b/i.test(question)) {
      from = addDays(monday, -7)
      until = monday
    }
  } else if (/\b(?:this|last|previous) month\b/i.test(question)) {
    const monthStart = `${today.slice(0, 7)}-01`
    from = monthStart
    if (!/\bthis month\b/i.test(question)) {
      from = `${addDays(monthStart, -1).slice(0, 7)}-01`
      until = monthStart
    }
  }
  const earliest = addDays(until, -MAX_DAYS)
  return { from: from < earliest ? earliest : from, until, dateRangeLimited: from < earliest }
}

function reference(entityType: string, entityId: string | null) {
  if (!entityId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entityId)) return ''
  if (entityType === 'task') return ` (TSK-${entityId.slice(0, 6).toUpperCase()})`
  return ` (#${entityId.slice(0, 8).toUpperCase()})`
}

/** Only static phrases or identifiers derived from validated record IDs reach the assistant. */
export async function buildAssistantFarmEvents(user: SessionUser, question: string | null | undefined): Promise<string[]> {
  if (!hasPermission(user, 'events.read')) return []
  const prompt = question?.slice(0, 600) ?? ''
  const requested = (Object.keys(topicKeywords) as Topic[]).filter((topic) => topicKeywords[topic].test(prompt))
  const { topics, audits, events } = buildScope(user, requested, prompt)
  if (!topics.length) return []

  const [farm] = await db.select({ timezone: farms.timezone }).from(farms).where(eq(farms.id, user.farmId)).limit(1)
  const calendar = dayFormatter(farm?.timezone ?? DEFAULT_TIMEZONE)
  const timeZone = calendar.resolvedOptions().timeZone
  const { from, until, dateRangeLimited } = dateWindow(prompt, calendar.format(new Date()))
  const start = sql<Date>`(${from}::date::timestamp AT TIME ZONE ${timeZone})`
  const end = sql<Date>`(${until}::date::timestamp AT TIME ZONE ${timeZone})`
  // Read only specific enum-like values. Full audit metadata and event changes are never fetched.
  const auditDetail = sql<string | null>`
    CASE
      WHEN ${auditEvents.entityType} = 'task' AND ${auditEvents.action} = 'update'
        AND ${auditEvents.metadata}->>'status' IN ('pending','in_progress','awaiting_approval','completed','rejected')
        THEN ${auditEvents.metadata}->>'status'
      WHEN ${auditEvents.entityType} = 'field_report' AND ${auditEvents.action} = 'update'
        AND ${auditEvents.metadata}->>'status' IN ('open','in_progress','resolved','dismissed')
        THEN ${auditEvents.metadata}->>'status'
      WHEN ${auditEvents.entityType} = 'livestock_log' AND ${auditEvents.action} = 'create'
        AND ${auditEvents.metadata}->>'logType' IN ('feeding','vaccination','mortality','incident','health_check')
        THEN ${auditEvents.metadata}->>'logType'
    END
  `
  const [auditRows, eventRows] = await Promise.all([
    audits.length ? db.select({
      entityType: auditEvents.entityType, entityId: auditEvents.entityId, action: auditEvents.action,
      detail: auditDetail, at: auditEvents.createdAt,
    }).from(auditEvents).where(and(
      eq(auditEvents.farmId, user.farmId), gte(auditEvents.createdAt, start), lt(auditEvents.createdAt, end), or(...audits),
    )).orderBy(desc(auditEvents.createdAt), desc(auditEvents.id)).limit(MAX_ENTRIES + 1) : [],
    events.length ? db.select({
      entityType: farmEvents.entityType, entityId: farmEvents.entityId, eventType: farmEvents.eventType,
      at: farmEvents.createdAt,
    }).from(farmEvents).where(and(
      eq(farmEvents.farmId, user.farmId), gte(farmEvents.createdAt, start), lt(farmEvents.createdAt, end), or(...events),
    )).orderBy(desc(farmEvents.createdAt), desc(farmEvents.id)).limit(MAX_ENTRIES + 1) : [],
  ])

  const changes = [
    ...auditRows.map(({ entityType, entityId, action, detail, at }) => {
      const detailLabels = auditDetailLabels[`${entityType}.${action}`]
      const label = detail && detailLabels && Object.hasOwn(detailLabels, detail)
        ? detailLabels[detail]
        : auditLabels[entityType][action]
      return { at, label, entityType, entityId }
    }),
    ...eventRows.map(({ entityType, entityId, eventType, at }) => {
      const label = entityType === 'asset' ? 'Asset count recorded'
        : eventType === 'harvested' ? 'Harvest recorded'
        : eventType === 'planted' ? 'Planting recorded'
        : 'Crop stage recorded'
      return { at, label, entityType, entityId }
    }),
  ].sort((a, b) => b.at.getTime() - a.at.getTime())

  const scope = `Recorded farm history, ${from} through ${addDays(until, -1)} (${timeZone})`
  const lines = [scope, `Coverage includes ${topics.join(', ')}.`]
  if (dateRangeLimited) lines.push(`Date scope limited to the most recent ${MAX_DAYS} days of the requested window.`)
  if (!changes.length) return [...lines, 'No matching entries found. Activity outside these records or filters may exist.']
  if (changes.length > MAX_ENTRIES) lines.push(`Showing the most recent ${MAX_ENTRIES} matching entries.`)
  const time = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return [...lines, ...changes.slice(0, MAX_ENTRIES).map(({ at, label, entityType, entityId }) =>
    `- ${calendar.format(at)} ${time.format(at)} · ${label}${reference(entityType, entityId)}`,
  )]
}
