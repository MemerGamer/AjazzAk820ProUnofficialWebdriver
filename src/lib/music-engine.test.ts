import { describe, expect, it } from 'vitest'
import {
  BOTTOM_ROW_BOOST,
  DONGLE_ROWS,
  DONGLE_SILENCE_THRESHOLD,
  MUSIC_BANDS,
  SILENCE_LEVEL,
  bandEdges,
  bandsToHeights,
  bandsToKeyColors,
  buildMusicKeys,
  freqToBands,
  type MusicKey,
} from './music-engine'
import { getKeys } from './keyboard-layout'

/** Synthetic spectrum: `levels[i]` = value of band i. */
const fullBands = (value: number): number[] => Array(MUSIC_BANDS).fill(value)

describe('bandEdges', () => {
  it('gives MUSIC_BANDS bands over the usable FFT bins', () => {
    const edges = bandEdges(1024)
    expect(edges.length).toBe(MUSIC_BANDS + 1)
    expect(edges[0]).toBe(2)
    expect(edges[MUSIC_BANDS]).toBe(1023)
    for (let b = 0; b < MUSIC_BANDS; b++) {
      expect(edges[b + 1]).toBeGreaterThan(edges[b])
    }
  })

  it('is memoized per bin count', () => {
    expect(bandEdges(512)).toBe(bandEdges(512))
    expect(bandEdges(512)).not.toBe(bandEdges(1024))
  })
})

describe('freqToBands', () => {
  it('maps silence to silence', () => {
    expect(freqToBands(new Uint8Array(1024))).toEqual(Array(MUSIC_BANDS).fill(0))
  })

  it('puts low-bin energy into the first bands only', () => {
    const freq = new Uint8Array(1024)
    freq[2] = 255 // bin 2 is band 0's first bin
    const bands = freqToBands(freq)
    expect(bands[0]).toBe(255)
    bands.slice(1).forEach((v) => expect(v).toBe(0))
  })

  it('stays within the 0-255 byte range', () => {
    const freq = new Uint8Array(1024).fill(255)
    for (const v of freqToBands(freq)) expect(v).toBe(255)
  })
})

describe('bandsToKeyColors', () => {
  const keys: MusicKey[] = [
    { led: 1, x: 0.03, fila: 0.0 }, // band 0, bottom row
    { led: 2, x: 0.03, fila: 1.0 }, // band 0, top row
    { led: 3, x: 0.95, fila: 0.0 }, // band 19, bottom row
  ]

  it('turns everything off on silence', () => {
    const colors = bandsToKeyColors(fullBands(0), keys, 'level', [255, 255, 255])
    expect(colors).toEqual([
      [1, 0, 0, 0],
      [2, 0, 0, 0],
      [3, 0, 0, 0],
    ])
  })

  it('respects the silence floor', () => {
    const below = bandsToKeyColors(fullBands(Math.floor(SILENCE_LEVEL * 255) - 1), keys, 'level', [0, 0, 0])
    expect(below.every(([, r, g, b]) => r === 0 && g === 0 && b === 0)).toBe(true)
  })

  it('lights a key only up to its band level (equalizer gating)', () => {
    const bands = fullBands(0)
    bands[0] = 128 // ~50 % level: bottom key lights, top key stays dark
    const colors = bandsToKeyColors(bands, keys, 'level', [0, 0, 0])
    expect(colors[0]).toEqual([1, 0, 255, 0]) // fila 0 ≤ 0.50, green zone
    expect(colors[1]).toEqual([2, 0, 0, 0]) // fila 1 > 0.50
    expect(colors[2]).toEqual([3, 0, 0, 0]) // band 19 silent
  })

  it('paints the classic green/yellow/red zones by height', () => {
    const bands = fullBands(255)
    const colors = bandsToKeyColors(bands, keys, 'level', [0, 0, 0])
    expect(colors[0]).toEqual([1, 0, 255, 0]) // fila 0.0 → green
    const mid: MusicKey[] = [{ led: 9, x: 0.5, fila: 0.5 }]
    expect(bandsToKeyColors(bands, mid, 'level', [0, 0, 0])[0].slice(1)).toEqual([255, 200, 0])
    const top: MusicKey[] = [{ led: 9, x: 0.5, fila: 0.9 }]
    expect(bandsToKeyColors(bands, top, 'level', [0, 0, 0])[0].slice(1)).toEqual([255, 0, 0])
  })

  it('supports rainbow, gradient and single-colour styles', () => {
    const bands = fullBands(255)
    const left = bandsToKeyColors(bands, [keys[0]], 'rainbow', [0, 0, 0])[0]
    const right = bandsToKeyColors(bands, [keys[2]], 'rainbow', [0, 0, 0])[0]
    expect(left.slice(1)).not.toEqual(right.slice(1)) // hue depends on x

    const single = bandsToKeyColors(bands, [keys[0]], 'single', [10, 20, 30])[0]
    expect(single).toEqual([1, 10, 20, 30])

    const grad = bandsToKeyColors(bands, [keys[0]], 'gradient', [0, 0, 0])[0]
    expect(grad[0]).toBe(1)
    expect(grad.slice(1)).not.toEqual([0, 0, 0])
  })
})

describe('bandsToHeights', () => {
  it('collapses sub-threshold bands to zero', () => {
    expect(bandsToHeights([0, DONGLE_SILENCE_THRESHOLD - 1, DONGLE_SILENCE_THRESHOLD])).toEqual([
      0, 0, Math.round((DONGLE_SILENCE_THRESHOLD / 255) * DONGLE_ROWS),
    ])
  })

  it('quantises levels to 0-6 lit rows', () => {
    expect(bandsToHeights([255, 128, 64])).toEqual([
      DONGLE_ROWS,
      Math.round((128 / 255) * DONGLE_ROWS),
      Math.round((64 / 255) * DONGLE_ROWS),
    ])
    // Overflow and nonsense clamp instead of throwing.
    expect(bandsToHeights([999, -3])).toEqual([DONGLE_ROWS, 0])
  })

  it('always returns one height per band', () => {
    expect(bandsToHeights(fullBands(100)).length).toBe(MUSIC_BANDS)
  })
})

describe('buildMusicKeys', () => {
  const keys = buildMusicKeys(getKeys())

  it('covers every rendered key plus the nav column', () => {
    expect(keys.length).toBe(getKeys().length + 3)
    const leds = keys.map((k) => k.led)
    expect(new Set(leds).size).toBe(leds.length)
  })

  it('keeps layout order and puts the nav keys at the far right', () => {
    expect(keys[keys.length - 3].led).toBe(117) // Home
    expect(keys[keys.length - 2].led).toBe(118) // PgUp
    expect(keys[keys.length - 1].led).toBe(121) // PgDn
    expect(keys[keys.length - 1].x).toBe(1)
  })

  it('measures height from the bottom row', () => {
    const rows = keys.slice(0, keys.length - 3)
    expect(Math.min(...rows.map((k) => k.fila))).toBeCloseTo(0)
    expect(Math.max(...rows.map((k) => k.fila))).toBeCloseTo(BOTTOM_ROW_BOOST)
  })
})
