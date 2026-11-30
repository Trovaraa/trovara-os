import { asc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/index.js'
import { shopDeliveryAreas } from '../db/schema.js'

export type ShopCheckoutTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type AreaReader = typeof db | ShopCheckoutTransaction

export const shopDeliveryAreaIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
const areaFields = z.object({
  label: z.string().trim().min(1).max(100),
  deliveryFeeKobo: z.number().int().min(0).max(2_147_483_647),
  slotCapacity: z.number().int().positive().max(2_147_483_647),
})
const locationPart = z.string().trim().min(1).max(49)
const geographyFields = { state: locationPart, location: locationPart }
const createAreaFields = areaFields.extend({
  id: shopDeliveryAreaIdSchema,
  active: z.boolean().default(true),
})

export const createShopDeliveryAreaSchema = z.union([
  createAreaFields.extend({ ...geographyFields, label: areaFields.shape.label.optional() })
    .strict()
    .transform((area) => ({ ...area, label: `${area.location}, ${area.state}` })),
  createAreaFields.strict().transform((area) => ({ ...area, state: null, location: null })),
])
export const updateShopDeliveryAreaSchema = areaFields.extend({ ...geographyFields, active: z.boolean() })
  .partial().strict()
  .refine((fields) => Object.keys(fields).length > 0)
  .refine(({ state, location }) => (state === undefined) === (location === undefined), {
    message: 'Provide both the state and location.',
  })

type Area = Omit<typeof shopDeliveryAreas.$inferSelect, 'farmId' | 'updatedAt'>
type AreaPatch = z.infer<typeof updateShopDeliveryAreaSchema>
const legacyAreaSchema = areaFields.extend({ id: shopDeliveryAreaIdSchema })
const legacyConfigSchema = z.object({
  farmId: z.string().uuid().transform((id) => id.toLowerCase()),
  areas: z.array(legacyAreaSchema).nonempty().max(50)
    .refine((areas) => new Set(areas.map(({ id }) => id)).size === areas.length),
})
type LegacyConfig = z.infer<typeof legacyConfigSchema>

/** Undefined means no legacy configuration. Null means present but invalid. */
function readLegacyConfig(): LegacyConfig | null | undefined {
  const raw = process.env.SHOP_CHECKOUT_PILOT_AREAS_JSON?.trim()
  if (!raw) return undefined
  try {
    const parsed = legacyConfigSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export function shopDeliveryPilotScope(farmId: string): 'enabled' | 'disabled' | 'invalid' {
  const explicit = process.env.SHOP_CHECKOUT_PILOT_FARM_ID?.trim().toLowerCase()
  if (explicit && !z.uuid().safeParse(explicit).success) return 'invalid'
  const legacy = readLegacyConfig()
  if (legacy === null || (explicit && legacy && explicit !== legacy.farmId)) return 'invalid'
  const pilotFarmId = explicit || legacy?.farmId
  return pilotFarmId === farmId.toLowerCase() ? 'enabled' : 'disabled'
}

const deliveryAreaSelect = {
  id: shopDeliveryAreas.id,
  label: shopDeliveryAreas.label,
  state: shopDeliveryAreas.state,
  location: shopDeliveryAreas.location,
  deliveryFeeKobo: shopDeliveryAreas.deliveryFeeKobo,
  slotCapacity: shopDeliveryAreas.slotCapacity,
  active: shopDeliveryAreas.active,
}

export async function listShopDeliveryAreas(farmId: string, reader: AreaReader = db): Promise<Area[]> {
  const legacy = readLegacyConfig()
  const configured = legacy?.farmId === farmId.toLowerCase() ? legacy.areas : []
  const areas = new Map<string, Area>(configured.map((area) => [
    area.id, { ...area, state: null, location: null, active: true },
  ]))
  const saved = await reader.select(deliveryAreaSelect)
    .from(shopDeliveryAreas)
    .where(eq(shopDeliveryAreas.farmId, farmId))
    .orderBy(asc(shopDeliveryAreas.label), asc(shopDeliveryAreas.id))
  // A disabled record overrides any legacy area with the same ID.
  for (const area of saved) areas.set(area.id, area)
  return [...areas.values()]
}

export async function lockShopCheckoutFarm(tx: ShopCheckoutTransaction, farmId: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`shop-checkout-farm:${farmId.toLowerCase()}`}, 0))`)
}

export async function createShopDeliveryArea(farmId: string, area: Area) {
  return db.transaction(async (tx) => {
    await lockShopCheckoutFarm(tx, farmId)
    const existing = await listShopDeliveryAreas(farmId, tx)
    if (existing.some(({ id }) => id === area.id)) return null
    const [saved] = await tx.insert(shopDeliveryAreas)
      .values({ ...area, farmId })
      .onConflictDoNothing()
      .returning(deliveryAreaSelect)
    return saved ?? null
  })
}

export async function updateShopDeliveryArea(farmId: string, id: string, patch: AreaPatch) {
  return db.transaction(async (tx) => {
    await lockShopCheckoutFarm(tx, farmId)
    const existing = (await listShopDeliveryAreas(farmId, tx)).find((area) => area.id === id)
    if (!existing) return null
    const { id: areaId, ...settings } = { ...existing, ...patch }
    const updated = {
      ...settings,
      label: settings.state && settings.location ? `${settings.location}, ${settings.state}` : settings.label,
      updatedAt: new Date(),
    }
    const [saved] = await tx.insert(shopDeliveryAreas)
      .values({ ...updated, id: areaId, farmId })
      .onConflictDoUpdate({
        target: [shopDeliveryAreas.farmId, shopDeliveryAreas.id],
        set: updated,
      })
      .returning(deliveryAreaSelect)
    return saved ?? null
  })
}
