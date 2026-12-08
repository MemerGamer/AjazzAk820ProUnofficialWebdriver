import { describe, expect, it } from 'vitest'
import {
  BOTTOM_ROW_BOOST,
  DONGLE_ROWS,
  DONGLE_SILENCE_THRESHOLD,
  MUSIC_BANDS,
  SILENCE_LEVEL,
  bandsToHeights,
  bandsToKeyColors,
  buildMelBands,
  buildMusicKeys,
  createMusicAnalyzer,
  hzToMel,
  melToHz,
  tiltFactor,
  type MusicKey,
} from './music-engine'
import { getKeys } from './keyboard-layout'

/** Synthetic spectrum: `levels[i]` = value of band i. */
const fullBands = (value: number): number[] => Array(MUSIC_BANDS).fill(value)

// --- test spectrum helpers (matches the analyzer defaults: 2048 FFT @ 48 kHz) ---

const BINS = 1024
const BIN_HZ = 48000 / 2048 // 23.4375 Hz per bin

/** A spectrum with every bin at the analyzer's floor (digital silence). */
function quietSpectrum(): Float32Array {
  return new Float32Array(BINS).fill(-200)
}

/** Add a steady tone a few bins wide at `hz` with the level `db`. */
function withTone(spec: Float32Array, hz: number, db: number, halfWidthBins = 3): Float32Array {
  const center = Math.round(hz / BIN_HZ)
  for (let i = Math.max(1, center - halfWidthBins); i <= Math.min(BINS - 1, center + halfWidthBins); i++) {
    spec[i] = db
  }
  return spec
}

function toneSpectrum(hz: number, db: number, halfWidthBins = 3): Float32Array {
  return withTone(quietSpectrum(), hz, db, halfWidthBins)
}

/** Index of the band whose centre is closest to `hz`. */
function bandClosestTo(analyzer: ReturnType<typeof createMusicAnalyzer>, hz: number): number {
  const centers = analyzer.bandCentersHz()
  let best = 0
  for (let i = 1; i < centers.length; i++) {
    if (Math.abs(centers[i] - hz) < Math.abs(centers[best] - hz)) best = i
  }
  return best
}

// --- mel filterbank ---

describe('hzToMel / melToHz', () => {
  it('round-trips', () => {
    for (const hz of [40, 440, 1000, 4186, 16000]) {
      expect(melToHz(hzToMel(hz))).toBeCloseTo(hz, 6)
    }
  })

  it('matches the classic 2595·log10(1 + f/700) scale (melbank.py)', () => {
    expect(hzToMel(1000)).toBeCloseTo(2595 * Math.log10(1 + 1000 / 700), 6)
  })
})

describe('buildMelBands', () => {
  it('gives MUSIC_BANDS centres, increasing, inside the requested range', () => {
    const bands = buildMelBands(BINS, 48000, MUSIC_BANDS, 40, 16000)
    expect(bands.length).toBe(MUSIC_BANDS)
    for (let b = 1; b < bands.length; b++) {
      expect(bands[b].centerHz).toBeGreaterThan(bands[b - 1].centerHz)
    }
    expect(bands[0].centerHz).toBeGreaterThan(40)
    expect(bands[MUSIC_BANDS - 1].centerHz).toBeLessThan(16000)
  })

  it("normalizes each band's weights to 1 and covers at least one bin", () => {
    const bands = buildMelBands(BINS, 48000, MUSIC_BANDS, 40, 16000)
    for (const band of bands) {
      expect(band.bins.length).toBeGreaterThan(0)
      const total = band.weights.reduce((a, w) => a + w, 0)
      expect(total).toBeCloseTo(1, 5)
    }
  })

  it('clamps the top frequency below Nyquist for small sample rates', () => {
    const bands = buildMelBands(BINS, 8000, MUSIC_BANDS, 40, 16000)
    expect(bands[MUSIC_BANDS - 1].centerHz).toBeLessThan(0.95 * 4000)
  })
})

describe('tiltFactor', () => {
  it('rises with frequency (pink-noise compensation) and clamps', () => {
    expect(tiltFactor(100)).toBeLessThan(tiltFactor(1000))
    expect(tiltFactor(1000)).toBeLessThan(tiltFactor(8000))
    expect(tiltFactor(16000)).toBe(6)
    expect(tiltFactor(20)).toBeGreaterThanOrEqual(0.35)
  })
})

// --- the analyzer (Round 2: gate, AGC, tilt, smoothing, beat) ---

describe('createMusicAnalyzer: silence', () => {
  it('maps digital silence to all-zero bands and closes the gate', () => {
    const analyzer = createMusicAnalyzer()
    const quiet = quietSpectrum()
    let frame = analyzer.process(quiet, 50)
    for (let i = 0; i < 39; i++) frame = analyzer.process(quiet, 50)
    expect(frame.bands).toEqual(Array(MUSIC_BANDS).fill(0))
    expect(frame.beat).toBe(false)
    expect(frame.gateOpen).toBe(false)
  })

  it('gates a steady sub-threshold noise floor (all bands flat below the gate)', () => {
    const analyzer = createMusicAnalyzer()
    const noise = new Float32Array(BINS).fill(-92) // below the absolute gate
    let frame = analyzer.process(noise, 50)
    for (let i = 0; i < 29; i++) frame = analyzer.process(noise, 50)
    expect(frame.bands).toEqual(Array(MUSIC_BANDS).fill(0))
  })
})

describe('createMusicAnalyzer: steady tone', () => {
  it('lights exactly the band the tone falls into, and nothing else', () => {
    const analyzer = createMusicAnalyzer()
    const spec = toneSpectrum(1000, -40)
    const band = bandClosestTo(analyzer, 1000)
    let frame = analyzer.process(spec, 50)
    for (let i = 0; i < 29; i++) frame = analyzer.process(spec, 50)
    expect(frame.bands[band]).toBeGreaterThanOrEqual(220)
    frame.bands.forEach((v, i) => {
      if (i !== band) expect(v).toBeLessThanOrEqual(60) // triangle-edge leakage only
    })
    // …and it is the strict maximum.
    expect(Math.max(...frame.bands)).toBe(frame.bands[band])
  })

  it('stays finite for degenerate dt values', () => {
    const analyzer = createMusicAnalyzer()
    const spec = toneSpectrum(1000, -40)
    analyzer.process(spec, 0)
    analyzer.process(spec, -5)
    const frame = analyzer.process(spec, 10000)
    for (const v of frame.bands) expect(Number.isFinite(v)).toBe(true)
  })
})

describe('createMusicAnalyzer: AGC', () => {
  it('normalizes quiet and loud versions of the same sound to similar levels', () => {
    const quietAnalyzer = createMusicAnalyzer()
    const loudAnalyzer = createMusicAnalyzer()
    const quiet = toneSpectrum(1000, -70) // ~30 dB quieter
    const loud = toneSpectrum(1000, -40)
    const band = bandClosestTo(quietAnalyzer, 1000)
    let q = quietAnalyzer.process(quiet, 50)
    let l = loudAnalyzer.process(loud, 50)
    for (let i = 0; i < 39; i++) {
      q = quietAnalyzer.process(quiet, 50)
      l = loudAnalyzer.process(loud, 50)
    }
    // Average the settled tail of both runs.
    let qSum = 0
    let lSum = 0
    for (let i = 0; i < 10; i++) {
      q = quietAnalyzer.process(quiet, 50)
      l = loudAnalyzer.process(loud, 50)
      qSum += q.bands[band]
      lSum += l.bands[band]
    }
    const qAvg = qSum / 10
    const lAvg = lSum / 10
    expect(qAvg).toBeGreaterThanOrEqual(200)
    expect(lAvg).toBeGreaterThanOrEqual(200)
    expect(Math.abs(qAvg - lAvg)).toBeLessThanOrEqual(20)
  })

  it('applies sensitivity as a gain bias on sub-peak bands', () => {
    const spec = (db: Float32Array) => {
      withTone(db, 100, -30) // loud bass anchors the AGC peak
      withTone(db, 1000, -75) // quiet mid benefits from the bias
      return db
    }
    const neutral = createMusicAnalyzer({ sensitivity: 1 })
    const boosted = createMusicAnalyzer({ sensitivity: 2 })
    const midNeutral = bandClosestTo(neutral, 1000)
    const midBoosted = bandClosestTo(boosted, 1000)
    let a = neutral.process(spec(toneSpectrum(100, -30)), 50)
    let b = boosted.process(spec(toneSpectrum(100, -30)), 50)
    for (let i = 0; i < 39; i++) {
      a = neutral.process(spec(toneSpectrum(100, -30)), 50)
      b = boosted.process(spec(toneSpectrum(100, -30)), 50)
    }
    expect(b.bands[midBoosted]).toBeGreaterThan(a.bands[midNeutral] + 30)
    expect(b.bands[midBoosted]).toBeLessThanOrEqual(255)
  })
})

describe('createMusicAnalyzer: attack vs decay', () => {
  it('rises fast and falls slowly (asymmetric smoothing)', () => {
    const analyzer = createMusicAnalyzer()
    const loud = toneSpectrum(1000, -40)
    const quiet = quietSpectrum()
    const band = bandClosestTo(analyzer, 1000)
    const values: number[] = []
    for (let i = 0; i < 10; i++) values.push(analyzer.process(loud, 50).bands[band])
    const peak = Math.max(...values)
    const riseFrames = values.findIndex((v) => v >= 0.9 * peak) + 1
    for (let i = 0; i < 20; i++) values.push(analyzer.process(quiet, 50).bands[band])
    const peakIdx = 10 - 1
    const fallIdx = values.findIndex((v, i) => i > peakIdx && v < 0.5 * peak)
    const fallFrames = fallIdx - peakIdx
    expect(peak).toBeGreaterThanOrEqual(200)
    expect(riseFrames).toBeGreaterThan(0)
    expect(fallFrames).toBeGreaterThan(0)
    expect(fallFrames).toBeGreaterThan(riseFrames * 2)
  })
})

describe('createMusicAnalyzer: beat detection', () => {
  /** 5 kicks: 100 ms of strong bass every 500 ms. */
  function* kickPattern(): Generator<{ spec: Float32Array; kickStart: number | null }> {
    for (let kick = 0; kick < 5; kick++) {
      yield { spec: toneSpectrum(80, -35), kickStart: kick * 500 }
      yield { spec: toneSpectrum(80, -35), kickStart: null }
      for (let i = 0; i < 8; i++) yield { spec: quietSpectrum(), kickStart: null }
    }
  }

  it('fires on a synthetic kick pattern, only near the kicks', () => {
    const analyzer = createMusicAnalyzer()
    const beatTimes: number[] = []
    let t = 0
    for (const { spec } of kickPattern()) {
      const frame = analyzer.process(spec, 50)
      if (frame.beat) beatTimes.push(t)
      t += 50
    }
    expect(beatTimes.length).toBeGreaterThanOrEqual(3)
    expect(beatTimes.length).toBeLessThanOrEqual(8) // refractory keeps it tight
    for (const bt of beatTimes) {
      const nearKick = [0, 500, 1000, 1500, 2000].some((k) => bt >= k && bt <= k + 150)
      expect(nearKick).toBe(true)
    }
  })

  it('decays the beat pulse after the hit', () => {
    const analyzer = createMusicAnalyzer()
    analyzer.process(toneSpectrum(80, -35), 50)
    const rightAfter = analyzer.process(toneSpectrum(80, -35), 50)
    let frame = rightAfter
    for (let i = 0; i < 20; i++) frame = analyzer.process(quietSpectrum(), 50)
    expect(rightAfter.beatPulse).toBeLessThanOrEqual(1)
    expect(frame.beatPulse).toBeLessThan(0.01)
  })

  it('stays silent when beat detection is off', () => {
    const analyzer = createMusicAnalyzer({ beatEnabled: false })
    for (const { spec } of kickPattern()) {
      expect(analyzer.process(spec, 50).beat).toBe(false)
    }
  })
})

// --- bands → wired per-key colours ---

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

// Sanity: the analyzer's band count always matches the LED mapping.
describe('analyzer band count', () => {
  it('has one center per LED band', () => {
    const analyzer = createMusicAnalyzer()
    expect(analyzer.bandCentersHz().length).toBe(MUSIC_BANDS)
  })
})
