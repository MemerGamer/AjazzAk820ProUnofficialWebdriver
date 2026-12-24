/**
 * Pure music-mode engine: audio spectrum → per-key colours / bar heights.
 *
 * The LED mapping mirrors the reference implementations (gha-projects/ak820-mac
 * — the host computes an equalizer where every keyboard *column* is one of 21
 * spectrum bands and a key lights up when its height from the bottom row is
 * below the band level). Everything here is pure: FFT data goes in, LED
 * colours or dongle bar heights come out. The browser glue lives in
 * `music-stream.ts`.
 *
 * Round 2 (owner feedback: "it doesn't follow the music") added a real
 * analyzer built from ideas proven in open-source audio-reactive LED projects
 * (credits + links in the README, "Music mode algorithm"):
 *
 *  - scottlawsonbc/audio-reactive-led-strip (MIT): mel-spaced filterbank,
 *    `ExpFilter` smoothing with separate rise/decay alphas (dsp.py), and gain
 *    normalization via a peak follower that rises instantly and decays slowly
 *    (`gain.update(y); y /= gain.value` in visualization.py).
 *  - WLED audio-reactive usermod (atuline/WLED `audio_reactive.h`, also
 *    shipped as the MoonModules WLED-MM audioreactive usermod, MIT): noise
 *    gate with a closing delay ("squelch"), per-band "pink noise" tilt
 *    compensation (`fftResultPink[]`), AGC built on a decaying peak follower
 *    (theirs adds a PI controller on top), and poor-man's beat detection from
 *    low-band energy with a refractory period.
 *
 * The analyzer is stateful but pure: state lives in an explicit object
 * returned by `createMusicAnalyzer()`, all time passes through the `dtMs`
 * argument, and there is no DOM / Math.random anywhere — so it is fully
 * unit-testable.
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

// --- mel filterbank: FFT bins → 21 mel-spaced bands ---

/**
 * Hz → mel, the scale human pitch perception follows. Uses the classic
 * 2595·log10(1 + f/700) formula, as in
 * scottlawsonbc/audio-reactive-led-strip `melbank.py` and LedFx's melbank.
 */
export function hzToMel(hz: number): number {
  return 2595 * Math.log10(1 + hz / 700)
}

/** mel → Hz (inverse of `hzToMel`). */
export function melToHz(mel: number): number {
  return 700 * (Math.pow(10, mel / 2595) - 1)
}

/** One mel band: the FFT bins it covers and their (normalized) weights. */
export interface MelBand {
  /** Band centre in Hz — used for tilt compensation and beat banding. */
  centerHz: number
  /** FFT bin indices with a non-zero triangle weight. */
  bins: number[]
  /** Triangle weights, normalized so they sum to 1 (mean of covered bins). */
  weights: number[]
}

/**
 * Build `bands` triangular mel filters over `minHz … maxHz`, one row per bin
 * of an `fftSize`-point FFT at `sampleRate`. Same construction as
 * scottlawsonbc/audio-reactive-led-strip `melbank.py`: band edges live on the
 * mel scale and each filter is a triangle rising from the lower edge to the
 * centre and falling to the upper edge.
 */
export function buildMelBands(
  binCount: number,
  sampleRate: number,
  bands: number,
  minHz: number,
  maxHz: number,
): MelBand[] {
  const binHz = sampleRate / 2 / (binCount - 1)
  const top = Math.min(maxHz, 0.95 * sampleRate / 2) // stay below Nyquist
  // mel is linear in pitch: space band edges evenly on it, like melbank.py.
  const melMin = hzToMel(minHz)
  const melMax = hzToMel(top)
  const step = (melMax - melMin) / (bands + 1)
  const melPoints: number[] = []
  for (let i = 0; i < bands + 2; i++) melPoints.push(melMin + step * i)
  const hzPoints = melPoints.map(melToHz)
  // bands[i] spans hzPoints[i] … hzPoints[i+2], centred on hzPoints[i+1].
  const out: MelBand[] = []
  for (let b = 0; b < bands; b++) {
    const lo = hzPoints[b]
    const center = hzPoints[b + 1]
    const hi = hzPoints[b + 2]
    const firstBin = Math.max(1, Math.floor(lo / binHz) - 1)
    const lastBin = Math.min(binCount - 1, Math.ceil(hi / binHz) + 1)
    const bins: number[] = []
    const weights: number[] = []
    let total = 0
    for (let i = firstBin; i <= lastBin; i++) {
      const f = i * binHz
      const w =
        f < lo || f > hi
          ? 0
          : f <= center
            ? (f - lo) / (center - lo)
            : (hi - f) / (hi - center)
      if (w <= 1e-4) continue
      bins.push(i)
      weights.push(w)
      total += w
    }
    if (total > 0) for (let i = 0; i < weights.length; i++) weights[i] /= total
    out.push({ centerHz: center, bins, weights })
  }
  return out
}

/**
 * Per-band tilt ("pink noise") compensation. Pink noise falls ~3 dB per
 * octave, and so does most music — without a rising correction the high
 * bands would stay empty. WLED's audio-reactive usermod applies a fixed
 * per-band gain table (`fftResultPink[]`, 1.70 → 9.55 across its bands);
 * we use the same shape as a smooth power curve: gain ∝ √(f / ref),
 * clamped, so highs get up to ~6× the low-band gain.
 */
export function tiltFactor(
  centerHz: number,
  refHz = 320,
  min = 0.35,
  max = 6,
): number {
  return Math.min(max, Math.max(min, Math.sqrt(centerHz / refHz)))
}

// --- analyzer configuration ---

/** Knobs for `createMusicAnalyzer`; anything omitted falls back to defaults. */
export interface MusicAnalyzerConfig {
  /** FFT resolution: 2048-point FFT → 1024 bins in the spectrum array. */
  fftSize: number
  /** Sample rate of the audio context feeding the spectrum (Hz). */
  sampleRate: number
  /** Filterbank band count (must match the LED mapping: 21). */
  bands: number
  /** Lowest frequency the filterbank covers (Hz). */
  minHz: number
  /** Highest frequency the filterbank covers (Hz). */
  maxHz: number
  /** Analyser dB window: mapped to 0…1 across minDb…maxDb. */
  minDb: number
  maxDb: number
  /** Absolute noise gate, as a fraction of the dB window (≈ 5 dB above minDb). */
  gateRaw: number
  /** Post-AGC relative gate: bands under this fraction of the peak are noise. */
  gateRelative: number
  /** Silence must last this long before the gate fully closes (WLED's "closing delay"). */
  gateHoldMs: number
  /** Attack time constant of the band smoothing (fast). */
  attackTauMs: number
  /** Decay time constant of the band smoothing (slower — trails linger). */
  decayTauMs: number
  /** AGC peak follower decay time constant (slow adaptation). */
  agcTauMs: number
  /** AGC never amplifies beyond this peak (keeps noise from filling the range). */
  agcFloor: number
  /** User gain bias applied after AGC (the "Sensitivity" slider). */
  sensitivity: number
  /** Beat detection listens to bands with centre ≤ this (Hz). */
  beatMaxHz: number
  /** Beat minimum level (post-AGC 0…1) for the bass bands. */
  beatMinLevel: number
  /** Beat fires when bass > runningAvg + `beatSensitivity` × mean deviation. */
  beatSensitivity: number
  /**
   * Minimum gap between beats (refractory period). At least 334 ms: more than
   * three flashes a second can trigger seizures (WCAG 2.3.1).
   */
  beatMinGapMs: number
  /** How fast the beat pulse decays (τ in ms). */
  beatTauMs: number
  /** Extra brightness the beat pulse adds (0…1 fraction). */
  beatBoost: number
  /** Master switch for beat detection / pulse boost. */
  beatEnabled: boolean
}

export const DEFAULT_ANALYZER_CONFIG: MusicAnalyzerConfig = {
  fftSize: 2048,
  sampleRate: 48000,
  bands: MUSIC_BANDS,
  minHz: 40,
  maxHz: 16000,
  minDb: -95,
  maxDb: -30,
  gateRaw: 0.05,
  gateRelative: 0.06,
  gateHoldMs: 300,
  attackTauMs: 40,
  decayTauMs: 450,
  agcTauMs: 4500,
  agcFloor: 0.06,
  sensitivity: 1,
  beatMaxHz: 250,
  beatMinLevel: 0.08,
  beatSensitivity: 1.2,
  beatMinGapMs: 350,
  beatTauMs: 120,
  beatBoost: 0.35,
  beatEnabled: true,
}

/** One analyzer output frame. */
export interface MusicFrame {
  /** Band levels for the LED mapping, 0–255 (same scale as before). */
  bands: number[]
  /** True on the frame a beat was detected. */
  beat: boolean
  /** Decaying beat pulse 0…1 (1 right after a beat) — drives the boost. */
  beatPulse: number
  /** False once silence outlasted the gate's closing delay. */
  gateOpen: boolean
}

export interface MusicAnalyzer {
  readonly config: MusicAnalyzerConfig
  /** Band centre frequencies in Hz (index-matched to `frame.bands`). */
  bandCentersHz(): number[]
  /**
   * Feed one spectrum snapshot (dB values, as read by
   * `AnalyserNode.getFloatFrequencyData()`) and the time since the previous
   * call; get back the smoothed, normalized band frame.
   */
  process(spectrumDb: Float32Array, dtMs: number): MusicFrame
}

/**
 * Create the stateful music analyzer. Pure: no DOM, no clocks of its own —
 * feed it spectra and `dtMs` and it returns frames.
 */
export function createMusicAnalyzer(
  overrides: Partial<MusicAnalyzerConfig> = {},
): MusicAnalyzer {
  const cfg: MusicAnalyzerConfig = { ...DEFAULT_ANALYZER_CONFIG, ...overrides }
  const melBands = buildMelBands(
    cfg.fftSize / 2,
    cfg.sampleRate,
    cfg.bands,
    cfg.minHz,
    cfg.maxHz,
  )
  const tilt = melBands.map((b) => tiltFactor(b.centerHz))

  // Per-band smoothed output levels, 0…1 (pre-quantization).
  const smooth = new Array<number>(cfg.bands).fill(0)
  // AGC peak follower (scottlawsonbc's `gain` filter idea).
  let agcPeak = cfg.agcFloor
  // Bass energy tracking for beat detection (WLED's poor-man's beat detector
  // compares low-bin magnitude against its recent average).
  let bassAvg = 0
  let bassDev = 0
  let prevBass = 0
  let beatPulse = 0
  let lastBeatAt = -Infinity
  let now = 0 // internal clock, advanced by dtMs
  let silenceMs = 0
  let gateOpen = true

  const clampedDt = (dtMs: number): number =>
    Math.min(250, Math.max(1, dtMs || 16))

  function process(spectrumDb: Float32Array, dtMs: number): MusicFrame {
    const dt = clampedDt(dtMs)
    now += dt

    // 1. dB window → 0…1 per bin, then mel-weighted mean per band.
    //    (Pre-tilt values: the noise gate below compares against these.)
    const raw = new Array<number>(cfg.bands).fill(0)
    const dbSpan = cfg.maxDb - cfg.minDb
    for (let b = 0; b < cfg.bands; b++) {
      const band = melBands[b]
      let sum = 0
      for (let i = 0; i < band.bins.length; i++) {
        const bin = band.bins[i]
        const db = spectrumDb[bin] ?? cfg.minDb
        const v = Math.min(1, Math.max(0, (db - cfg.minDb) / dbSpan))
        sum += v * band.weights[i]
      }
      raw[b] = sum
    }

    // 2. Noise gate (WLED gates the raw signal before any gain is applied):
    //    each band must clear an absolute floor measured in the dB window.
    //    Bands that don't are treated as silence; tilt compensation is then
    //    applied to whatever survives.
    const gated = new Array<number>(cfg.bands)
    for (let b = 0; b < cfg.bands; b++) {
      gated[b] = raw[b] > cfg.gateRaw ? raw[b] * tilt[b] : 0
    }
    const frameRaw = Math.max(...gated)

    // 3. Gate with a closing delay: silence only zeroes the output after
    //    `gateHoldMs` of quiet, so gaps between notes don't flash off. While
    //    closed, AGC holds its previous gain (WLED: "don't amplify anything
    //    below squelch, but keep previous gain").
    if (frameRaw > 0) {
      silenceMs = 0
      gateOpen = true
    } else {
      silenceMs += dt
      if (silenceMs >= cfg.gateHoldMs) gateOpen = false
    }

    // 4. AGC: normalize by a peak follower that jumps to new peaks instantly
    //    and decays slowly (scottlawsonbc's decaying-gain normalization;
    //    WLED does the same via its sampleMax follower + PI controller).
    //    The user's sensitivity is a bias on top, like WLED's inputLevel.
    if (gateOpen) {
      if (frameRaw > agcPeak) agcPeak = frameRaw
      else agcPeak = Math.max(cfg.agcFloor, agcPeak * Math.exp(-dt / cfg.agcTauMs))
    }
    const level = gated.map((v) => {
      const normalized = (v / Math.max(agcPeak, cfg.agcFloor)) * cfg.sensitivity
      // Relative gate: after normalization, bands far below the frame's peak
      // are noise introduced by the gain — drop them.
      return normalized < cfg.gateRelative ? 0 : Math.min(1, normalized)
    })

    // 5. Beat detection: bass-band level vs its recent average + deviation,
    //    rising, above a minimum, with a refractory gap (WLED compares bin
    //    magnitude against an average with a minimum peak distance).
    let beat = false
    if (cfg.beatEnabled && gateOpen) {
      let bassSum = 0
      let bassCount = 0
      for (let b = 0; b < cfg.bands; b++) {
        if (melBands[b].centerHz <= cfg.beatMaxHz && level[b] > 0) {
          bassSum += level[b]
          bassCount++
        }
      }
      const bass = bassCount > 0 ? bassSum / bassCount : 0
      bassAvg += (bass - bassAvg) * (1 - Math.exp(-dt / 1000))
      bassDev += (Math.abs(bass - bassAvg) - bassDev) * (1 - Math.exp(-dt / 2000))
      if (
        bass > cfg.beatMinLevel &&
        bass > bassAvg + cfg.beatSensitivity * bassDev &&
        bass > prevBass &&
        now - lastBeatAt >= cfg.beatMinGapMs
      ) {
        beat = true
        beatPulse = 1
        lastBeatAt = now
      }
      prevBass = bass
    } else {
      prevBass = 0
    }
    beatPulse *= Math.exp(-dt / cfg.beatTauMs)

    // 6. Asymmetric smoothing: fast attack, slower decay (scottlawsonbc's
    //    ExpFilter with separate rise/decay alphas, here as time-constant
    //    form so it stays correct at any frame rate). The beat pulse boosts
    //    the target level so kicks visibly punch through.
    for (let b = 0; b < cfg.bands; b++) {
      const boosted = gateOpen
        ? Math.min(1, level[b] * (1 + cfg.beatBoost * beatPulse))
        : 0
      const tau = boosted > smooth[b] ? cfg.attackTauMs : cfg.decayTauMs
      const alpha = 1 - Math.exp(-dt / tau)
      smooth[b] += (boosted - smooth[b]) * alpha
      if (smooth[b] < 0.002) smooth[b] = 0
    }

    return {
      bands: smooth.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255)),
      beat,
      beatPulse,
      gateOpen,
    }
  }

  return {
    config: cfg,
    bandCentersHz: () => melBands.map((b) => b.centerHz),
    process,
  }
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
