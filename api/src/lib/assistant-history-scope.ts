import { createHash } from 'node:crypto'
import type { SessionUser } from './session.js'

/** Reuse model context only under the grant set that produced it. */
export function assistantHistoryScope(user: SessionUser, telegramLinkId?: string): string | null {
  if (user.permissions === undefined) return null
  const permissions = [...new Set(user.permissions)].sort()
  return createHash('sha256').update(JSON.stringify([
    'assistant-history-v1',
    user.farmId,
    user.id,
    user.role,
    user.farmRoleId ?? null,
    permissions,
    telegramLinkId ?? null,
  ])).digest('hex')
}
