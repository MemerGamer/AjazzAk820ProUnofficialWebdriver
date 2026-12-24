import { afterEach, describe, expect, it } from 'vitest'
import { clockSyncAt, isClockSyncDue } from './clock-sync'
import { timeDataPacket } from './protocol'
import { wirelessTimePayload } from './wireless-protocol'

const zone = process.env.TZ
afterEach(() => {
  if (zone === undefined) delete process.env.TZ
  else process.env.TZ = zone
})
const at = (iso: string) => new Date(iso)

describe('isClockSyncDue', () => {
  it('is due at once, then every hour', () => {
    const start = at('2026-06-01T10:00:00Z')
    expect(isClockSyncDue(null, start)).toBe(true)
    const last = clockSyncAt(start)
    expect(isClockSyncDue(last, start)).toBe(false)
    expect(isClockSyncDue(last, at('2026-06-01T10:59:59Z'))).toBe(false)
    expect(isClockSyncDue(last, at('2026-06-01T11:00:00Z'))).toBe(true)
  })

  it('is due when the computer clock was set back', () => {
    const last = clockSyncAt(at('2026-06-01T10:00:00Z'))
    expect(isClockSyncDue(last, at('2026-06-01T09:00:00Z'))).toBe(true)
  })

  it.each([
    ['spring', '2026-03-29T00:59:58Z', '2026-03-29T01:00:00Z'],
    ['autumn', '2026-10-25T00:59:58Z', '2026-10-25T01:00:00Z'],
  ])('is due right after the %s time change', (_name, before, after) => {
    process.env.TZ = 'Europe/Budapest'
    const last = clockSyncAt(at(before))
    expect(isClockSyncDue(last, at(before))).toBe(false)
    expect(isClockSyncDue(last, at(after))).toBe(true)
  })

  it('is due in a new time zone', () => {
    process.env.TZ = 'Europe/Budapest'
    const now = at('2026-06-01T10:00:00Z')
    const last = clockSyncAt(now)
    process.env.TZ = 'America/New_York'
    expect(isClockSyncDue(last, now)).toBe(true)
  })
})

describe('the local time that is sent', () => {
  const wired = (d: Date) => [...timeDataPacket(d).slice(3, 9)]
  const dongle = (d: Date) => [...wirelessTimePayload(d).slice(3, 9)]

  it.each([
    // the same second on both sides of midnight and of a year change
    ['Pacific/Auckland', '2026-12-31T11:00:00Z', [27, 1, 1, 0, 0, 0]],
    ['America/Los_Angeles', '2026-12-31T11:00:00Z', [26, 12, 31, 3, 0, 0]],
    ['Asia/Kolkata', '2026-12-31T18:29:59Z', [26, 12, 31, 23, 59, 59]],
    ['Europe/Budapest', '2026-03-29T01:00:00Z', [26, 3, 29, 3, 0, 0]],
    ['Europe/Budapest', '2028-02-29T12:00:00Z', [28, 2, 29, 13, 0, 0]],
  ])('is right in %s at %s', (tz, iso, expected) => {
    process.env.TZ = tz
    expect(wired(at(iso))).toEqual(expected)
    expect(dongle(at(iso))).toEqual(expected)
  })
})
