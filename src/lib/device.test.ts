import { describe, expect, it } from 'vitest'
import { isDongleNode, outputReportLength } from './device'
import { PRODUCT_ID_DONGLE, VENDOR_ID } from './vendor-protocol'

/** Minimal HIDDevice stand-in; only the fields under test are populated. */
const fakeDevice = (props: object): HIDDevice => props as unknown as HIDDevice

const item = (reportCount: number, reportSize: number) => ({
  items: [{ reportCount, reportSize }],
})

describe('outputReportLength', () => {
  it('returns the largest advertised output-report size', () => {
    const d = fakeDevice({
      collections: [
        {
          outputReports: [item(32, 8), item(8, 8)],
          inputReports: [item(32, 8)],
        },
      ],
    })
    expect(outputReportLength(d)).toBe(32)
  })

  it('returns 0 for an input-only interface', () => {
    const d = fakeDevice({
      collections: [
        {
          outputReports: [],
          inputReports: [item(64, 8)],
        },
      ],
    })
    // 0 keeps input-only interfaces out of the `>= 8` vendor-fallback check.
    expect(outputReportLength(d)).toBe(0)
  })

  it('returns 0 when no collections are advertised', () => {
    expect(outputReportLength(fakeDevice({ collections: [] }))).toBe(0)
    expect(outputReportLength(fakeDevice({}))).toBe(0)
  })
})

describe('isDongleNode', () => {
  it('matches the dongle vendor and product ID', () => {
    const d = fakeDevice({
      vendorId: VENDOR_ID,
      productId: PRODUCT_ID_DONGLE,
    })
    expect(isDongleNode(d)).toBe(true)
  })

  it('rejects another vendor reusing the dongle product ID', () => {
    const d = fakeDevice({ vendorId: 0x1234, productId: PRODUCT_ID_DONGLE })
    expect(isDongleNode(d)).toBe(false)
  })

  it('rejects wired keyboard product IDs', () => {
    const d = fakeDevice({ vendorId: VENDOR_ID, productId: 0x8009 })
    expect(isDongleNode(d)).toBe(false)
  })
})
