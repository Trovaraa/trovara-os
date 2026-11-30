import type { users } from '../db/schema.js'
import { resolvePermissionKeys } from './farm-roles.js'
import type { SessionUser } from './session.js'

export type TelegramStaffUser = SessionUser & Pick<
  typeof users.$inferSelect,
  'preferredLocale' | 'preferredLocaleSetAt' | 'preferredLocalePromptedAt'
> & { permissions: string[] }

export async function resolveTelegramStaffUser(
  user: typeof users.$inferSelect,
): Promise<TelegramStaffUser> {
  const permissions = await resolvePermissionKeys({
    role: user.role,
    farmId: user.farmId,
    farmRoleId: user.farmRoleId,
    userId: user.id,
    rejectUnavailableAssignedRole: true,
  })
  return {
    id: user.id,
    farmId: user.farmId,
    email: user.email,
    name: user.name,
    role: user.role,
    farmRoleId: user.farmRoleId,
    mustChangePassword: user.mustChangePassword,
    preferredLocale: user.preferredLocale,
    preferredLocaleSetAt: user.preferredLocaleSetAt,
    preferredLocalePromptedAt: user.preferredLocalePromptedAt,
    permissions,
  }
}
