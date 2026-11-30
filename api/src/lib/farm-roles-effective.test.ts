import { getTableName } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const grants = vi.hoisted(() => ({ roleUnavailable: false, role: ['inventory.read', 'finance.read'], teams: ['knowledge.write'], overrides: [{ permissionKey: 'finance.read', effect: 'deny' }, { permissionKey: 'knowledge.read', effect: 'allow' }] }))
beforeEach(() => { grants.roleUnavailable = false; grants.role = ['inventory.read', 'finance.read']; grants.teams = ['knowledge.write']; grants.overrides = [{ permissionKey: 'finance.read', effect: 'deny' }, { permissionKey: 'knowledge.read', effect: 'allow' }] })

vi.mock('../db/index.js', () => {
  const queryFor = (table: unknown) => {
    const name = getTableName(table as never)
    let rows = name === 'farm_roles'
      ? [
          { id: 'role-owner', clonedFrom: 'owner' },
          { id: 'role-supervisor', clonedFrom: 'supervisor' },
          { id: 'role-worker', clonedFrom: 'field_worker' },
          { id: 'role-sales', clonedFrom: 'sales' },
        ]
      : name === 'farm_role_permissions'
        ? grants.role.map(permissionKey => ({ permissionKey }))
        : name === 'permission_team_members'
          ? grants.teams.map(permissionKey => ({ permissionKey }))
          : name === 'user_permission_overrides'
            ? grants.overrides
            : []
    const chain: Record<string, unknown> = {}
    const same = () => chain
    Object.assign(chain, {
      where: same, innerJoin: same,
      limit: () => {
        if (name === 'farm_roles' && grants.roleUnavailable) rows = []
        return chain
      },
      then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
    })
    return chain
  }
  return {
    db: {
      select: () => ({ from: (table: unknown) => queryFor(table) }),
      update: () => ({ set: () => ({ where: async () => undefined }) }),
      insert: () => ({ values: () => ({ returning: async () => [], onConflictDoNothing: async () => undefined }) }),
    },
  }
})
vi.mock('./access-revoke.js', () => ({ revokeAllUserAccess: vi.fn() }))

describe('effective role, team, and individual permissions', () => {
  it('fails closed when the assigned role does not exist for the farm', async () => {
    grants.roleUnavailable = true
    const { resolvePermissionKeys } = await import('./farm-roles.js')
    await expect(resolvePermissionKeys({
      role: 'supervisor', farmId: 'farm-1', farmRoleId: 'unavailable', userId: 'user-1',
      rejectUnavailableAssignedRole: true,
    })).rejects.toThrow('Assigned farm role is unavailable')
  })

  it('does not expand an empty custom role into its supervisor template', async () => {
    grants.role = []; grants.teams = []; grants.overrides = []
    const { resolvePermissionKeys } = await import('./farm-roles.js')
    expect(await resolvePermissionKeys({ role: 'supervisor', farmId: 'farm-1', farmRoleId: 'empty-custom', userId: 'user-1' })).toEqual([])
  })
  it('retains explicit team grants on an empty custom role without template privileges', async () => {
    grants.role = []; grants.overrides = []
    const { resolvePermissionKeys } = await import('./farm-roles.js')
    expect(await resolvePermissionKeys({ role: 'supervisor', farmId: 'farm-1', farmRoleId: 'empty-custom', userId: 'user-1' })).toEqual(['knowledge.write'])
  })
  it('unions role and team grants, then applies individual deny and allow last', async () => {
    const { resolvePermissionKeys } = await import('./farm-roles.js')
    const permissions = await resolvePermissionKeys({ role: 'supervisor', farmId: 'farm-1', farmRoleId: 'role-supervisor', userId: 'user-1' })
    expect(permissions).toContain('inventory.read')
    expect(permissions).toContain('knowledge.write')
    expect(permissions).toContain('knowledge.read')
    expect(permissions).not.toContain('finance.read')
  })
})
