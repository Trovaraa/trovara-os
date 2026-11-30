import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  publicShopCheckoutPilot,
  readShopCheckoutPilot,
  shopCheckoutQuoteMatches,
  signShopCheckoutQuote,
} from './shop-checkout-quote.js'
import { createShopDeliveryAreaSchema, updateShopDeliveryAreaSchema } from './shop-delivery-areas.js'

vi.mock('../db/index.js', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ orderBy: async () => [] }) }) }) },
}))

const farmId = '00000000-0000-4000-8000-000000000123'
const secret = 'test signing key for local tests only'
const area = { id: 'central', label: 'Central', deliveryFeeKobo: 25_000, slotCapacity: 3 }

afterEach(() => vi.unstubAllEnvs())

describe('Shop checkout pilot configuration', () => {
  it('requires explicit setup and exposes only the public area and fee estimate', async () => {
    vi.stubEnv('SHOP_CHECKOUT_PILOT_AREAS_JSON', undefined)
    vi.stubEnv('SHOP_CHECKOUT_PILOT_FARM_ID', undefined)
    expect(await publicShopCheckoutPilot(farmId)).toEqual({ enabled: false, areas: [] })

    vi.stubEnv('SHOP_CHECKOUT_PILOT_AREAS_JSON', JSON.stringify({ farmId, areas: [area] }))
    vi.stubEnv('SHOP_CHECKOUT_PILOT_SECRET', undefined)
    expect(await publicShopCheckoutPilot(farmId)).toEqual({ enabled: true, areas: [] })
    expect(readShopCheckoutPilot(farmId)).toEqual({ status: 'unavailable' })

    vi.stubEnv('SHOP_CHECKOUT_PILOT_SECRET', secret)
    vi.stubEnv('PAYSTACK_SECRET_KEY', 'sk_test_config_only')
    expect(await publicShopCheckoutPilot(farmId)).toEqual({
      enabled: true,
      areas: [{
        id: 'central', label: 'Central', state: null, location: null, estimatedDeliveryFeeKobo: 25_000,
      }],
    })
    expect(await publicShopCheckoutPilot('00000000-0000-4000-8000-000000000999')).toEqual({ enabled: false, areas: [] })
  })

  it('fails closed when the delivery policy is inconsistent', () => {
    vi.stubEnv('SHOP_CHECKOUT_PILOT_SECRET', secret)
    vi.stubEnv('PAYSTACK_SECRET_KEY', 'sk_test_config_only')
    vi.stubEnv('SHOP_CHECKOUT_PILOT_AREAS_JSON', JSON.stringify({ farmId, areas: [area, area] }))
    expect(readShopCheckoutPilot(farmId)).toEqual({ status: 'unavailable' })
  })

  it('opts in one farm without legacy JSON and rejects conflicting farm selectors', () => {
    vi.stubEnv('SHOP_CHECKOUT_PILOT_FARM_ID', farmId)
    vi.stubEnv('SHOP_CHECKOUT_PILOT_AREAS_JSON', undefined)
    vi.stubEnv('SHOP_CHECKOUT_PILOT_SECRET', secret)
    vi.stubEnv('PAYSTACK_SECRET_KEY', 'sk_test_config_only')
    expect(readShopCheckoutPilot(farmId).status).toBe('ready')
    const anotherFarm = '00000000-0000-4000-8000-000000000999'
    expect(readShopCheckoutPilot(anotherFarm).status).toBe('disabled')
    vi.stubEnv('SHOP_CHECKOUT_PILOT_AREAS_JSON', JSON.stringify({ farmId: anotherFarm, areas: [area] }))
    expect(readShopCheckoutPilot(farmId).status).toBe('unavailable')
  })
})

describe('Delivery area configuration', () => {
  it('keeps legacy labels and derives a canonical label for a structured area', () => {
    expect(createShopDeliveryAreaSchema.parse(area)).toEqual({
      ...area, state: null, location: null, active: true,
    })
    expect(createShopDeliveryAreaSchema.parse({ ...area, state: ' Lagos ', location: ' Ikeja ' })).toEqual({
      ...area, label: 'Ikeja, Lagos', state: 'Lagos', location: 'Ikeja', active: true,
    })
  })

  it('requires both geography fields together and validates their bounds', () => {
    expect(createShopDeliveryAreaSchema.safeParse({ ...area, state: 'Lagos' }).success).toBe(false)
    expect(createShopDeliveryAreaSchema.safeParse({ ...area, state: 'Lagos', location: 'x'.repeat(50) }).success).toBe(false)
    expect(updateShopDeliveryAreaSchema.safeParse({ location: 'Ikeja' }).success).toBe(false)
    expect(updateShopDeliveryAreaSchema.safeParse({ state: ' ', location: 'Ikeja' }).success).toBe(false)
    expect(updateShopDeliveryAreaSchema.safeParse({ label: 'Updated legacy label' }).success).toBe(true)
  })
})

describe('Shop signed quote verification', () => {
  it('rejects expired, cutoff-ineligible, altered, and unrelated versions', () => {
    const expires = Date.parse('2026-11-28T08:00:00Z')
    const fingerprint = 'a'.repeat(64)
    const version = signShopCheckoutQuote(secret, fingerprint, expires)
    const params = { version, secret, fingerprint, now: expires, cutoff: expires }
    expect(shopCheckoutQuoteMatches(params)).toBe(true)
    expect(shopCheckoutQuoteMatches({ ...params, now: expires + 1 })).toBe(false)
    expect(shopCheckoutQuoteMatches({ ...params, cutoff: expires - 1 })).toBe(false)
    expect(shopCheckoutQuoteMatches({ ...params, fingerprint: 'b'.repeat(64) })).toBe(false)
    expect(shopCheckoutQuoteMatches({ ...params, secret: 'another key' })).toBe(false)
    expect(shopCheckoutQuoteMatches({
      ...params,
      now: expires - 2,
      version: version.replace(String(expires), String(expires - 1)),
    })).toBe(false)
    expect(shopCheckoutQuoteMatches({ ...params, version: version.slice(0, -1) })).toBe(false)
  })
})
