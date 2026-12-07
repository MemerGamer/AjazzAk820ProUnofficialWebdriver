import { describe, expect, it } from 'vitest'
import {
  CMD_LIVE_LIGHTING,
  LED_COUNT,
  LED_MAP,
  LIVE_CHUNKS,
  LIVE_DATA_LENGTH,
  MAX_LIVE_LEDS,
  NAV_LEDS,
  livePreamblePacket,
  packLiveColors,
  type LedColor,
} from './music-protocol'
import { KEY_ROWS } from './keyboard-layout'
import { PACKET_LENGTH } from './protocol'

describe('LED_MAP', () => {
  it('has one LED slot per rendered key, in KEY_ROWS order', () => {
    expect(LED_MAP.length).toBe(KEY_ROWS.length)
    KEY_ROWS.forEach((row, r) => {
      expect(LED_MAP[r].length, `row ${r}`).toBe(row.length)
    })
  })

  it('covers the nav column separately', () => {
    expect(NAV_LEDS).toEqual([117, 118, 121]) // Home, PgUp, PgDn
    expect(LED_COUNT).toBe(LED_MAP.flat().length + NAV_LEDS.length)
  })

  it('uses unique vendor indices in the documented range', () => {
    const all = LED_MAP.flat()
    expect(new Set(all).size).toBe(all.length)
    for (const led of all) {
      expect(led).toBeGreaterThanOrEqual(1)
      expect(led).toBeLessThanOrEqual(121)
    }
    const nav = new Set(NAV_LEDS)
    expect(all.filter((led) => nav.has(led)).length).toBe(0)
  })

  it('matches the hardware-verified spot checks', () => {
    // W / A / S / D, Enter, Space, Backspace — confirmed on real units by
    // wsclx/ak820pro-modder and DarkTiengo/ak820ctl.
    expect(LED_MAP[2][2]).toBe(39) // W
    expect(LED_MAP[3][1]).toBe(56) // A
    expect(LED_MAP[3][2]).toBe(57) // S
    expect(LED_MAP[3][3]).toBe(58) // D
    expect(LED_MAP[3][12]).toBe(85) // Enter
    expect(LED_MAP[5][3]).toBe(94) // Space
    expect(LED_MAP[1][13]).toBe(103) // Bksp
    expect(LED_MAP[0][13]).toBe(119) // Del
  })
})

describe('livePreamblePacket', () => {
  it('announces an 8-block live payload (04 20, byte 8 = 8)', () => {
    const p = livePreamblePacket()
    expect(p.length).toBe(PACKET_LENGTH)
    expect(p[0]).toBe(0x04)
    expect(p[1]).toBe(CMD_LIVE_LIGHTING)
    expect(p[1]).toBe(0x20)
    expect(p[8]).toBe(LIVE_CHUNKS)
    expect(p.every((b, i) => i === 0 || i === 1 || i === 8 || b === 0)).toBe(true)
  })
})

describe('packLiveColors', () => {
  it('packs sequential [led, r, g, b] quadruplets sorted by index', () => {
    const data = packLiveColors([
      [94, 1, 2, 3],
      [39, 10, 20, 30],
    ])
    expect(data.length).toBe(LIVE_DATA_LENGTH)
    expect([...data.slice(0, 8)]).toEqual([39, 10, 20, 30, 94, 1, 2, 3])
    // Everything after the two entries is zero padding.
    expect(data.slice(8).every((b) => b === 0)).toBe(true)
  })

  it('clamps channel values into one byte', () => {
    const data = packLiveColors([[1, 300, -5, 255]])
    expect([...data.slice(0, 4)]).toEqual([1, 44, 251, 255]) // 300 & 0xff, -5 & 0xff
  })

  it('keeps at most 128 entries (the firmware reads 512 bytes)', () => {
    const many: LedColor[] = Array.from({ length: 200 }, (_, i) => [i + 1, 1, 1, 1])
    const data = packLiveColors(many)
    expect(data.length).toBe(LIVE_DATA_LENGTH)
    // Entry 128 starts at 128*4 = 512 and must have been dropped.
    expect(data.slice(MAX_LIVE_LEDS * 4).every((b) => b === 0)).toBe(true)
    expect(data[MAX_LIVE_LEDS * 4 - 4]).toBe(MAX_LIVE_LEDS) // last kept LED index
  })
})
