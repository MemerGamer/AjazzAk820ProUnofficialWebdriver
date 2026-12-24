import { describe, expect, it } from 'vitest'
import {
  WIRELESS_CHECKSUM_INDEX,
  WIRELESS_REPORT_LENGTH,
  WirelessCmd,
  buildWirelessFrame,
  isWirelessReply,
  wirelessChecksum,
  wirelessLightingPayload,
  wirelessMusicSpectrumPayload,
  wirelessSleepPayload,
  wirelessTimePayload,
} from './wireless-protocol'

const sum = (bytes: number[]) => bytes.reduce((a, b) => a + b, 0) & 0xff

describe('buildWirelessFrame', () => {
  it('lays out cmd, length, addr, payload and checksum', () => {
    const f = buildWirelessFrame(WirelessCmd.SET_LED_EFFECT, new Uint8Array([1, 2, 3]))
    expect(f.length).toBe(WIRELESS_REPORT_LENGTH)
    expect(f[0]).toBe(0x05)
    expect(f[1]).toBe(3)
    expect(f[2]).toBe(0)
    expect([...f.slice(3, 6)]).toEqual([1, 2, 3])
    expect(f[WIRELESS_CHECKSUM_INDEX]).toBe(wirelessChecksum(f))
    expect(f[WIRELESS_CHECKSUM_INDEX]).toBe(sum([...f.slice(0, 31)]))
  })

  it('matches the captured GET_DEVICE_INFO request checksum', () => {
    const f = buildWirelessFrame(WirelessCmd.GET_DEVICE_INFO)
    expect([...f.slice(0, 4)]).toEqual([0x02, 0x00, 0x00, 0x00])
    expect(f[31]).toBe(0x02)
  })

  it('matches the captured ping frame', () => {
    const f = buildWirelessFrame(WirelessCmd.PING, new Uint8Array([0]))
    expect([...f.slice(0, 4)]).toEqual([0x20, 0x01, 0x00, 0x00])
    expect(f[31]).toBe(0x21)
  })

  it('honours addr and truncates oversized payloads', () => {
    const f = buildWirelessFrame(0x05, new Uint8Array(100).fill(7), {
      addr: 0x12,
      reportLength: 8,
    })
    expect(f.length).toBe(8)
    expect(f[1]).toBe(4) // 8 - 3 header - 1 checksum
    expect(f[2]).toBe(0x12)
    expect([...f.slice(3, 7)]).toEqual([7, 7, 7, 7])
    expect(f[7]).toBe(wirelessChecksum(f))
  })
})

describe('wirelessLightingPayload', () => {
  const base = {
    mode: 1,
    r: 255,
    g: 0,
    b: 0,
    rainbow: false,
    brightness: 5,
    speed: 3,
    direction: 0,
  }

  it('reproduces the captured static-red payload', () => {
    const p = wirelessLightingPayload(base)
    expect(p.length).toBe(16)
    expect([...p]).toEqual([
      1, 255, 0, 0, 0, 0, 0, 0, 0, 5, 3, 0, 0, 0, 0xaa, 0x55,
    ])
  })

  it('does not shift brightness/speed (unlike the wired protocol)', () => {
    const p = wirelessLightingPayload({ ...base, brightness: 0, speed: 0 })
    expect(p[9]).toBe(0)
    expect(p[10]).toBe(0)
    expect(wirelessLightingPayload({ ...base, brightness: 5, speed: 5 })[9]).toBe(5)
  })

  it('clamps brightness/speed to the 0-5 scale', () => {
    const p = wirelessLightingPayload({ ...base, brightness: 9, speed: -3 })
    expect(p[9]).toBe(5)
    expect(p[10]).toBe(0)
  })

  it('sets the colourful flag for rainbow', () => {
    expect(wirelessLightingPayload({ ...base, rainbow: true })[8]).toBe(1)
  })
})

describe('wirelessTimePayload', () => {
  it('reproduces the captured 2026-11-02 21:45:23 payload', () => {
    const p = wirelessTimePayload(new Date(2026, 10, 2, 21, 45, 23))
    expect([...p]).toEqual([
      0x00, 0x01, 0x5a, 0x1a, 0x0b, 0x02, 0x15, 0x2d, 0x17, 0x00, 0x01, 0x00,
      0x00, 0x00, 0xaa, 0x55,
    ])
  })

  it('counts weekdays from Sunday = 0 to Saturday = 6', () => {
    // 2026-11-01 is a Sunday.
    const week = [1, 2, 3, 4, 5, 6, 7].map((day) => wirelessTimePayload(new Date(2026, 10, day))[10])
    expect(week).toEqual([0, 1, 2, 3, 4, 5, 6])
  })
})

describe('wirelessSleepPayload', () => {
  it('reproduces the captured 30-minute payload', () => {
    const p = wirelessSleepPayload(3)
    expect([...p]).toEqual([
      0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x03, 0x00, 0x02, 0x00, 0x00, 0x00,
      0x00, 0x00, 0xaa, 0x55,
    ])
  })

  it('maps No Sleep to 0 and refuses out-of-range values', () => {
    expect(wirelessSleepPayload(0)[6]).toBe(0)
    expect(() => wirelessSleepPayload(9)).toThrow(RangeError)
    expect(() => wirelessSleepPayload(-1)).toThrow(RangeError)
  })

  it('builds a 32-byte frame with a valid checksum', () => {
    const f = buildWirelessFrame(WirelessCmd.SET_SLEEP, wirelessSleepPayload(1))
    expect(f[0]).toBe(0x07)
    expect(f[1]).toBe(16)
    expect(f[31]).toBe(wirelessChecksum(f))
  })
})

describe('wirelessMusicSpectrumPayload', () => {
  const heights = Array.from({ length: 21 }, (_, i) => i % 7) // 0…6, 21 values

  it('lays out [style, 0, 0, …21 heights] in 24 bytes', () => {
    const p = wirelessMusicSpectrumPayload(2, heights)
    expect(p.length).toBe(24)
    expect(p[0]).toBe(2)
    expect(p[1]).toBe(0)
    expect(p[2]).toBe(0)
    expect([...p.slice(3)]).toEqual(heights)
  })

  it('clamps heights to the 0-6 row range and pads missing ones', () => {
    const p = wirelessMusicSpectrumPayload(1, [9, -2, 6, 3])
    expect(p[3]).toBe(6)
    expect(p[4]).toBe(0)
    expect(p[5]).toBe(6)
    expect(p[6]).toBe(3)
    for (let i = 7; i < 24; i++) expect(p[i]).toBe(0)
  })

  it.each([0, 12, 1.5, NaN])('refuses the unknown colour scheme %s', (style) => {
    expect(() => wirelessMusicSpectrumPayload(style, heights)).toThrow(RangeError)
  })

  it('fits in a single dongle frame with a valid checksum', () => {
    const f = buildWirelessFrame(WirelessCmd.MUSIC_SPECTRUM, wirelessMusicSpectrumPayload(1, heights))
    expect(f[0]).toBe(0x0b)
    expect(f[1]).toBe(24)
    expect(f[2]).toBe(0)
    expect(f[WIRELESS_CHECKSUM_INDEX]).toBe(wirelessChecksum(f))
  })
})

describe('isWirelessReply', () => {
  it('accepts the captured GET_DEVICE_INFO response', () => {
    const reply = new Uint8Array(32)
    reply.set([
      0x02, 0x00, 0x00, 0x40, 0x30, 0x00, 0x00, 0x45, 0x0c, 0x09, 0x80, 0x14,
      0x01, 0xff, 0xff,
    ])
    reply[31] = wirelessChecksum(reply)
    expect(isWirelessReply(reply, WirelessCmd.GET_DEVICE_INFO)).toBe(true)
    expect(isWirelessReply(reply, WirelessCmd.SET_LED_EFFECT)).toBe(false)
  })

  it('rejects a reply with a bad checksum', () => {
    const reply = buildWirelessFrame(WirelessCmd.SET_LED_EFFECT, new Uint8Array(16))
    reply[31] ^= 0xff
    expect(isWirelessReply(reply, WirelessCmd.SET_LED_EFFECT)).toBe(false)
  })
})
