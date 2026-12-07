/**
 * Pure music-mode engine: audio spectrum → per-key colours / bar heights.
 *
 * Mirrors the reference implementations (gha-projects/ak820-mac — the host
 * computes an equalizer where every keyboard *column* is one of 21 spectrum
 * bands and a key lights up when its height from the bottom row is below the
 * band level). Everything here is pure: FFT bytes go in, LED colours or
 * dongle bar heights come out. The browser glue lives in `music-stream.ts`.
 */

import { hsvToRgb, type Rgb } from './effects'
import { LED_MAP, NAV_LEDS, type LedColor } from './music-protocol'
import { KEY_ROWS, type LayoutKey } from './keyboard-layout'

/** The firmware/host spectrum has 21 bands, one per keyboard column. */
export const MUSIC_BANDS = 21
/** The dongle's firmware spectrum draws bars on a 6-row grid. */
export const DONGLE_ROWS = 6
/** Dongle heights below this raw FFT value are silence (band is forced to 0). */
export const DONGLE_SILENCE_THRESHOLD = 20
/** Levels under this fraction light nothing (matches the reference host). */
export const SILENCE_LEVEL = 0.08
/** Fudge factor so the bottom row lights up at low levels too. */
export const BOTTOM_ROW_BOOST = 1.08

/** Host-side colour schemes for the wired per-key equalizer. */
export type HostStyle = 'level' | 'rainbow' | 'gradient' | 'single'

/** A key as the engine sees it: vendor LED index + normalized geometry. */
export interface MusicKey {
  led: number
  /** Column position, 0 (left) … 1 (right); selects the spectrum band. */
  x: number
  /** Height of the key above the bottom row, 0 … ~1 (× `BOTTOM_ROW_BOOST`). */
  fila: number
}

// --- FFT bins → 21 log-spaced bands ---

const edgeCache = new Map<number, number[]>()

/**
 * Log-spaced band edges over an FFT's usable bins (bin 2 … binCount − 1),
 * matching the reference analyzer's log-band layout. Memoized per size.
 */
export function bandEdges(binCount: number): number[] {
  const cached = edgeCache.get(binCount)
  if (cached) return cached
  const minBin = 2
  const maxBin = Math.max(minBin + 1, binCount - 1)
  const edges = [minBin]
  for (let b = 1; b <= MUSIC_BANDS; b++) {
    edges.push(Math.round(minBin * Math.pow(maxBin / minBin, b / MUSIC_BANDS)))
  }
  edgeCache.set(binCount, edges)
  return edges
}

/**
 * Fold an `AnalyserNode.getByteFrequencyData()` snapshot into
 * `MUSIC_BANDS` values 0–255 (mean magnitude of each log-spaced band).
 */
export function freqToBands(freq: Uint8Array): number[] {
  const edges = bandEdges(freq.length)
  const bands: number[] = []
  for (let b = 0; b < MUSIC_BANDS; b++) {
    const lo = edges[b]
    const hi = Math.min(Math.max(edges[b + 1], lo + 1), freq.length)
    let sum = 0
    for (let i = lo; i < hi; i++) sum += freq[i]
    const avg = sum / (hi - lo)
    bands.push(Math.min(255, Math.round(avg)))
  }
  return bands
}

// --- bands → wired per-key colours ---

/**
 * Map each key to its column's band and light it up to the band level:
 * a key shines when `fila ≤ level` (and the level clears the silence floor).
 */
export function bandsToKeyColors(
  bands: number[],
  keys: MusicKey[],
  style: HostStyle,
  baseColor: Rgb,
): LedColor[] {
  return keys.map((k) => {
    const band = Math.min(bands.length - 1, Math.floor(k.x * bands.length))
    const level = (bands[band] ?? 0) / 255
    const fila = Math.min(1, k.fila)
    if (level < SILENCE_LEVEL || fila > level) return [k.led, 0, 0, 0]
    const [r, g, b] = styleColor(style, baseColor, k.x, fila)
    return [k.led, r, g, b]
  })
}

function styleColor(style: HostStyle, baseColor: Rgb, x: number, fila: number): Rgb {
  switch (style) {
    case 'level':
      // Classic equalizer: green low, yellow mid, red top.
      return fila < 0.45 ? [0, 255, 0] : fila < 0.75 ? [255, 200, 0] : [255, 0, 0]
    case 'rainbow':
      return hsvToRgb(x * 0.8, 1, 1)
    case 'gradient':
      return hsvToRgb(0.33 * (1 - fila), 1, 1)
    case 'single':
      return baseColor
  }
}

// --- bands → dongle bar heights ---

/**
 * The dongle's firmware spectrum takes 21 *bar heights*, not colours: how
 * many of the 6 rows light up per column (0–6). Values below the silence
 * threshold collapse to 0, as in the reference implementation.
 */
export function bandsToHeights(bands: number[]): number[] {
  return bands.map((v) =>
    v < DONGLE_SILENCE_THRESHOLD
      ? 0
      : Math.min(DONGLE_ROWS, Math.round((v / 255) * DONGLE_ROWS)),
  )
}

// --- geometry: keyboard layout → MusicKey[] ---

const NAV_ROWS = [0, 1, 2] // Home, PgUp, PgDn sit beside function/number/QWERTY rows

/**
 * Attach vendor LED indices to the on-screen layout keys (`getKeys()`),
 * then append the nav column at the far right (x = 1). Row count and
 * positions come from the layout itself so the equalizer stays in sync with
 * `KEY_ROWS`.
 */
export function buildMusicKeys(keys: LayoutKey[]): MusicKey[] {
  const rows = Math.max(...keys.map((k) => k.row)) + 1
  const out: MusicKey[] = []
  for (const k of keys) {
    const led = LED_MAP[k.row]?.[k.col]
    if (led === undefined) continue
    out.push({ led, x: k.x, fila: filaOf(rows, k.row) })
  }
  NAV_LEDS.forEach((led, i) => {
    out.push({ led, x: 1, fila: filaOf(rows, NAV_ROWS[i] ?? 0) })
  })
  return out
}

function filaOf(rows: number, row: number): number {
  return ((rows - 1 - row) / (rows - 1)) * BOTTOM_ROW_BOOST
}

/** Row count of the physical layout (used by tests). */
export const LAYOUT_ROWS = KEY_ROWS.length
