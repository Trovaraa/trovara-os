import { Hono } from 'hono'
import { randomUUID } from 'node:crypto'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { patchSchema } from '../lib/patch-schema.js'
import { and, asc, eq, inArray } from 'drizzle-orm'
import { db } from '../db/index.js'
import { inventoryItems, orders, products, shopDeliverySlots } from '../db/schema.js'
import { authMiddleware, type AppVariables } from '../middleware/auth.js'
import { canManageProducts, requirePermission } from '../lib/rbac.js'
import { logAudit } from '../lib/audit.js'
import {
  createShopDeliveryArea,
  createShopDeliveryAreaSchema,
  listShopDeliveryAreas,
  lockShopCheckoutFarm,
  shopDeliveryAreaIdSchema,
  updateShopDeliveryArea,
  updateShopDeliveryAreaSchema,
} from '../lib/shop-delivery-areas.js'

/** Suggested catalogue units (UI presets). Custom values are allowed. */
export const PRODUCT_UNIT_PRESETS = [
  'kg',
  'tonne',
  'crate',
  'tray',
  'bag',
  'bunch',
  'piece',
  'pack',
  'bird',
  'litre',
  'unit',
] as const

const productUnitSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[A-Za-z0-9][A-Za-z0-9 _./%-]*$/, 'Invalid unit')
  .transform((value) => value.replace(/\s+/g, ' '))
  .default('unit')

const createProductSchema = z.object({
  sku: z.string().trim().min(2).max(40).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/).optional(),
  name: z.string().min(1).max(200),
  // Free-text unit with presets in the UI (DB column is text, not an enum).
  unit: productUnitSchema,
  // Kobo (integer minor units). 0 => "price on request".
  priceKobo: z.number().int().min(0).default(0),
  currency: z.string().max(10).default('NGN'),
  description: z.string().trim().max(1000).optional(),
  category: z.string().trim().min(1).max(80).default('fresh_from_trovara'),
  provenance: z.enum(['trovara_grown', 'trovara_sourced']).default('trovara_grown'),
  familyBasketQuantity: z.number().int().min(0).max(100).default(0),
  active: z.boolean().default(true),
  sortOrder: z.number().int().min(0).default(0),
})

export const updateProductSchema = patchSchema(createProductSchema).extend({
  // Virtual field: links/unlinks a stock row (stored on inventory_items.product_id).
  inventoryItemId: z.string().uuid().nullable().optional(),
})

const deliverySlotSchema = z.object({
  label: z.string().trim().min(2).max(100),
  dayOfWeek: z.number().int().min(0).max(6),
  startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  endTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  cutoffHours: z.number().int().min(0).max(336).default(24),
  active: z.boolean().default(true),
  sortOrder: z.number().int().min(0).default(0),
})

function comparableTime(value: string) {
  return value.length === 5 ? `${value}:00` : value
}

export const productRoutes = new Hono<{ Variables: AppVariables }>()

productRoutes.use('*', authMiddleware)

productRoutes.get('/', async (c) => {
  const user = c.get('user')
  const rows = await db
    .select({
      id: products.id,
      farmId: products.farmId,
      sku: products.sku,
      name: products.name,
      unit: products.unit,
      priceKobo: products.priceKobo,
      currency: products.currency,
      description: products.description,
      category: products.category,
      provenance: products.provenance,
      familyBasketQuantity: products.familyBasketQuantity,
      active: products.active,
      sortOrder: products.sortOrder,
      createdAt: products.createdAt,
      updatedAt: products.updatedAt,
      inventoryItemId: inventoryItems.id,
      inventorySku: inventoryItems.sku,
      inventoryQuantity: inventoryItems.quantity,
      inventoryUnit: inventoryItems.unit,
    })
    .from(products)
    .leftJoin(
      inventoryItems,
      and(eq(inventoryItems.productId, products.id), eq(inventoryItems.farmId, user.farmId)),
    )
    .where(eq(products.farmId, user.farmId))
    .orderBy(asc(products.sortOrder), asc(products.name))
  return c.json({ products: rows })
})

productRoutes.post('/', zValidator('json', createProductSchema), async (c) => {
  const user = c.get('user')
  if (!canManageProducts(user)) return c.json({ error: 'Forbidden' }, 403)

  const body = c.req.valid('json')
  const sku = (body.sku ?? `PRD-${randomUUID().slice(0, 8)}`).toUpperCase()
  const [duplicate] = await db
    .select({ id: products.id })
    .from(products)
    .where(and(eq(products.farmId, user.farmId), eq(products.sku, sku)))
    .limit(1)
  if (duplicate) return c.json({ error: 'SKU already exists' }, 400)

  const [product] = await db
    .insert(products)
    .values({ ...body, sku, farmId: user.farmId })
    .returning()

  await logAudit({
    farmId: user.farmId,
    userId: user.id,
    action: 'create',
    entityType: 'product',
    entityId: product.id,
  })

  return c.json({ product }, 201)
})

productRoutes.get('/delivery-areas', async (c) => {
  const user = c.get('user')
  if (!canManageProducts(user)) return c.json({ error: 'Forbidden' }, 403)
  return c.json({ deliveryAreas: await listShopDeliveryAreas(user.farmId) })
})

productRoutes.post('/delivery-areas', zValidator('json', createShopDeliveryAreaSchema), async (c) => {
  const user = c.get('user')
  if (!canManageProducts(user)) return c.json({ error: 'Forbidden' }, 403)
  const deliveryArea = await createShopDeliveryArea(user.farmId, c.req.valid('json'))
  if (!deliveryArea) return c.json({ error: 'Delivery area ID already exists' }, 409)
  await logAudit({
    farmId: user.farmId,
    userId: user.id,
    action: 'create',
    entityType: 'shop_delivery_area',
    entityId: deliveryArea.id,
  })
  return c.json({ deliveryArea }, 201)
})

productRoutes.patch(
  '/delivery-areas/:id',
  zValidator('param', z.object({ id: shopDeliveryAreaIdSchema })),
  zValidator('json', updateShopDeliveryAreaSchema),
  async (c) => {
    const user = c.get('user')
    if (!canManageProducts(user)) return c.json({ error: 'Forbidden' }, 403)
    const patch = c.req.valid('json')
    const deliveryArea = await updateShopDeliveryArea(user.farmId, c.req.valid('param').id, patch)
    if (!deliveryArea) return c.json({ error: 'Delivery area not found' }, 404)
    await logAudit({
      farmId: user.farmId,
      userId: user.id,
      action: 'update',
      entityType: 'shop_delivery_area',
      entityId: deliveryArea.id,
      metadata: patch,
    })
    return c.json({ deliveryArea })
  },
)

productRoutes.get('/delivery-slots', async (c) => {
  const user = c.get('user')
  const rows = await db
    .select()
    .from(shopDeliverySlots)
    .where(eq(shopDeliverySlots.farmId, user.farmId))
    .orderBy(asc(shopDeliverySlots.sortOrder), asc(shopDeliverySlots.dayOfWeek))
  return c.json({ deliverySlots: rows })
})

productRoutes.post('/delivery-slots', zValidator('json', deliverySlotSchema), async (c) => {
  const user = c.get('user')
  if (!canManageProducts(user)) return c.json({ error: 'Forbidden' }, 403)
  const body = c.req.valid('json')
  if (body.startTime >= body.endTime) {
    return c.json({ error: 'End time must be after start time.' }, 400)
  }
  const [deliverySlot] = await db
    .insert(shopDeliverySlots)
    .values({ ...body, farmId: user.farmId })
    .returning()
  await logAudit({
    farmId: user.farmId,
    userId: user.id,
    action: 'create',
    entityType: 'shop_delivery_slot',
    entityId: deliverySlot.id,
  })
  return c.json({ deliverySlot }, 201)
})

productRoutes.patch(
  '/delivery-slots/:id',
  zValidator('json', patchSchema(deliverySlotSchema)),
  async (c) => {
    const user = c.get('user')
    if (!canManageProducts(user)) return c.json({ error: 'Forbidden' }, 403)
    const id = z.string().uuid().safeParse(c.req.param('id'))
    if (!id.success) return c.json({ error: 'Delivery window not found.' }, 404)
    const body = c.req.valid('json')
    const result = await db.transaction(async (tx) => {
      await lockShopCheckoutFarm(tx, user.farmId)
      const scope = and(eq(shopDeliverySlots.id, id.data), eq(shopDeliverySlots.farmId, user.farmId))
      const [existing] = await tx.select().from(shopDeliverySlots).where(scope).for('update')
      if (!existing) return { error: 'Delivery window not found.', status: 404 as const }

      const start = comparableTime(body.startTime ?? existing.startTime)
      const end = comparableTime(body.endTime ?? existing.endTime)
      if ((body.startTime !== undefined || body.endTime !== undefined) && start >= end) {
        return { error: 'End time must be after start time.', status: 400 as const }
      }
      const scheduleChanged = (body.dayOfWeek ?? existing.dayOfWeek) !== existing.dayOfWeek ||
        start !== comparableTime(existing.startTime) || end !== comparableTime(existing.endTime)
      if (scheduleChanged) {
        const [booking] = await tx.select({ id: orders.id }).from(orders).where(and(
          eq(orders.farmId, user.farmId),
          eq(orders.deliverySlotId, existing.id),
          inArray(orders.status, ['pending', 'confirmed', 'dispatched']),
        )).limit(1)
        if (booking) return {
          error: 'This window has outstanding bookings. Complete or cancel those orders before changing its day or hours.',
          status: 409 as const,
        }
      }
      const [deliverySlot] = await tx.update(shopDeliverySlots)
        .set({ ...body, updatedAt: new Date() }).where(scope).returning()
      return { deliverySlot }
    })
    if ('error' in result && result.status) return c.json({ error: result.error }, result.status)
    const { deliverySlot } = result
    await logAudit({
      farmId: user.farmId,
      userId: user.id,
      action: 'update',
      entityType: 'shop_delivery_slot',
      entityId: deliverySlot.id,
    })
    return c.json({ deliverySlot })
  },
)

productRoutes.patch('/:id', zValidator('json', updateProductSchema), async (c) => {
  const user = c.get('user')
  if (!canManageProducts(user)) return c.json({ error: 'Forbidden' }, 403)

  const productId = c.req.param('id')
  const [existing] = await db
    .select()
    .from(products)
    .where(and(eq(products.id, productId), eq(products.farmId, user.farmId)))
    .limit(1)
  if (!existing) return c.json({ error: 'Not found' }, 404)

  const body = c.req.valid('json')
  const { inventoryItemId, ...productFields } = body
  if (productFields.sku !== undefined) {
    const sku = productFields.sku.toUpperCase()
    const [duplicate] = await db
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.farmId, user.farmId), eq(products.sku, sku)))
      .limit(1)
    if (duplicate && duplicate.id !== productId) {
      return c.json({ error: 'SKU already exists' }, 400)
    }
    productFields.sku = sku
  }

  if (inventoryItemId !== undefined) {
    if (inventoryItemId) {
      const [item] = await db
        .select()
        .from(inventoryItems)
        .where(
          and(eq(inventoryItems.id, inventoryItemId), eq(inventoryItems.farmId, user.farmId)),
        )
        .limit(1)
      if (!item) return c.json({ error: 'Inventory item not found' }, 400)
      if (item.productId && item.productId !== productId) {
        return c.json({ error: 'Inventory item is already linked to another product' }, 400)
      }
      // Clear any previous link for this product, then attach the chosen item.
      await db
        .update(inventoryItems)
        .set({ productId: null, updatedAt: new Date() })
        .where(
          and(eq(inventoryItems.farmId, user.farmId), eq(inventoryItems.productId, productId)),
        )
      await db
        .update(inventoryItems)
        .set({ productId, updatedAt: new Date() })
        .where(eq(inventoryItems.id, inventoryItemId))
    } else {
      await db
        .update(inventoryItems)
        .set({ productId: null, updatedAt: new Date() })
        .where(
          and(eq(inventoryItems.farmId, user.farmId), eq(inventoryItems.productId, productId)),
        )
    }
  }

  const [product] = await db
    .update(products)
    .set({ ...productFields, updatedAt: new Date() })
    .where(eq(products.id, productId))
    .returning()

  await logAudit({
    farmId: user.farmId,
    userId: user.id,
    action: 'update',
    entityType: 'product',
    entityId: productId,
  })

  const [linked] = await db
    .select({
      inventoryItemId: inventoryItems.id,
      inventorySku: inventoryItems.sku,
      inventoryQuantity: inventoryItems.quantity,
      inventoryUnit: inventoryItems.unit,
    })
    .from(inventoryItems)
    .where(
      and(eq(inventoryItems.farmId, user.farmId), eq(inventoryItems.productId, productId)),
    )
    .limit(1)

  return c.json({
    product: {
      ...product,
      inventoryItemId: linked?.inventoryItemId ?? null,
      inventorySku: linked?.inventorySku ?? null,
      inventoryQuantity: linked?.inventoryQuantity ?? null,
      inventoryUnit: linked?.inventoryUnit ?? null,
    },
  })
})

productRoutes.delete('/:id', async (c) => {
  const user = c.get('user')
  try {
    requirePermission(user, 'products.delete')
  } catch {
    return c.json({ error: 'Forbidden' }, 403)
  }

  const productId = c.req.param('id')
  const [existing] = await db
    .select()
    .from(products)
    .where(and(eq(products.id, productId), eq(products.farmId, user.farmId)))
    .limit(1)
  if (!existing) return c.json({ error: 'Not found' }, 404)

  // Soft-delete: deactivate so historical order_items keep their product link.
  await db
    .update(products)
    .set({ active: false, updatedAt: new Date() })
    .where(eq(products.id, productId))

  await logAudit({
    farmId: user.farmId,
    userId: user.id,
    action: 'delete',
    entityType: 'product',
    entityId: productId,
  })

  return c.json({ ok: true })
})
