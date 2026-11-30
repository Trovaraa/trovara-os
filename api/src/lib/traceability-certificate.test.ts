import { describe, expect, it } from 'vitest'
import { redactCustomerDisplayName, renderBoxLabelHtml } from './traceability-certificate.js'

describe('redactCustomerDisplayName', () => {
  it('redacts to first name + last initial', () => {
    expect(redactCustomerDisplayName('Ada Okafor')).toBe('Ada O.')
    expect(redactCustomerDisplayName('  Chidi  Emeka  Okonkwo ')).toBe('Chidi O.')
  })

  it('keeps single names and handles empty', () => {
    expect(redactCustomerDisplayName('Ada')).toBe('Ada')
    expect(redactCustomerDisplayName(null)).toBeNull()
    expect(redactCustomerDisplayName('   ')).toBeNull()
  })
})

describe('renderBoxLabelHtml', () => {
  const lot = {
    lotCode: 'TRV-ORD-TEST-003',
    productName: 'Plantain +1 more',
    quantityKg: 3,
    farmName: 'Trovara',
    preparedForPublic: 'Ada O.',
    orderReference: 'TRV-ORD-TEST',
  }
  const options = { publicUrl: 'https://example.invalid/lot', qrSvg: '<svg id="fixture-qr"></svg>' }

  it('prints all order lines with their original quantities and units', () => {
    const items = [
      { name: 'Plantain', quantity: 2, unit: 'kg' },
      { name: 'Tomatoes & peppers', quantity: 1, unit: 'crate <large>' },
      { name: 'Long cultivar name from the original order', quantity: 5, unit: 'bunch' },
    ]
    const html = renderBoxLabelHtml({ ...lot, orderItems: items }, options)

    expect(html).toContain('Order contents')
    expect(html).toMatch(/<td>Plantain<\/td>\s*<td class="quantity">2 kg<\/td>/)
    expect(html).toMatch(/<td>Tomatoes &amp; peppers<\/td>\s*<td class="quantity">1 crate &lt;large&gt;<\/td>/)
    expect(html).toMatch(/<td>Long cultivar name from the original order<\/td>\s*<td class="quantity">5 bunch<\/td>/)
    expect(html).not.toContain('+1 more')
    expect(html).toContain(options.qrSvg)
    expect(html).toContain('For Ada O.')
  })

  it('keeps lot product and quantity for a label without order lines', () => {
    const html = renderBoxLabelHtml({ ...lot, productName: 'Okra', unit: 'crates' }, options)

    expect(html).toContain('Okra · 3 crates')
    expect(html).not.toContain('Order contents')
    expect(html).toContain(options.qrSvg)
  })
})
