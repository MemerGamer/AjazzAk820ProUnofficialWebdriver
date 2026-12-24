/**
 * Browser glue for music mode: audio capture, spectrum reads, and the
 * frame-sending loop. Split from `music-engine.ts` (pure) so the mapping
 * logic stays unit-testable without a DOM.
 *
 * Audio sources:
 *  - microphone via `getUserMedia`
 *  - an explicit input device (by `deviceId`) via `getUserMedia` — on Linux
 *    with PipeWire/PulseAudio the "Monitor of …" sources show up here too,
 *    which gives whole-system audio (see the README for per-app recipes)
 *  - tab / screen audio via `getDisplayMedia` (the video track is stopped
 *    immediately — only its audio is used)
 *
 * The analyser runs with its own smoothing disabled (`smoothingTimeConstant
 * = 0`) and is read with `getFloatFrequencyData`; all smoothing, gating, AGC
 * and beat detection happen in the pure analyzer (`music-engine.ts`), which
 * is unit-tested. The loop is capped at 20 frames/s (the vendor's own music
 * mode runs at ~23 fps over USB; staying below it keeps us on the documented
 * safe side) and skips frames whose band levels haven't changed, so silence
 * costs no traffic at all.
 */

import {
  bandsToHeights,
  bandsToKeyColors,
  createMusicAnalyzer,
  MUSIC_BANDS,
  type HostStyle,
  type MusicAnalyzer,
  type MusicKey,
} from './music-engine'
import { type LedColor } from './music-protocol'
import type { Rgb } from './effects'

/** One live frame every 50 ms → 20 fps cap. */
export const MUSIC_FRAME_INTERVAL_MS = 50

export type AudioSource = 'mic' | 'device' | 'system'
export type MusicTransport = 'legacy' | 'wireless'

export interface AudioCapture {
  analyser: AnalyserNode
  /** Sample rate of the underlying AudioContext (Hz). */
  sampleRate: number
  /**
   * Call `cb` once if the sound source goes away by itself ("Stop sharing",
   * microphone unplugged). Not called after `close()`.
   */
  onEnded(cb: () => void): void
  /** Stop all tracks and close the audio context. */
  close(): void
}

/** getUserMedia constraints with *all* browser processing off — the
 * analyzer needs raw audio, and OS-level captures must not be mangled. */
const RAW_AUDIO = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
} as const

/**
 * List microphone-line input devices. Chrome/Firefox only report labels once
 * mic permission has been granted, so if the labels are masked we ask once
 * with a throwaway capture and re-enumerate.
 */
export async function listAudioInputs(): Promise<MediaDeviceInfo[]> {
  const read = () =>
    navigator.mediaDevices
      .enumerateDevices()
      .then((all) => all.filter((d) => d.kind === 'audioinput'))
  let inputs = await read()
  if (inputs.some((d) => !d.label)) {
    const probe = await navigator.mediaDevices.getUserMedia({ audio: true })
    probe.getTracks().forEach((t) => t.stop())
    inputs = await read()
  }
  return inputs
}

/**
 * Ask for an audio stream and hook it to an `AnalyserNode` (2048-point FFT,
 * smoothing off — the engine does its own). For `source === 'device'` pass a
 * `deviceId` from `listAudioInputs()`. Rejects if the user denies the prompt
 * or shares no audio.
 */
export async function startAudioCapture(
  source: AudioSource,
  deviceId?: string,
): Promise<AudioCapture> {
  let stream: MediaStream
  if (source === 'mic' || source === 'device') {
    const audio: MediaTrackConstraints = { ...RAW_AUDIO }
    if (source === 'device' && deviceId) audio.deviceId = { exact: deviceId }
    stream = await navigator.mediaDevices.getUserMedia({ audio })
  } else {
    const constraints = {
      video: true,
      audio: true,
      // Chrome hint: offer system audio when sharing an entire screen
      // (Windows/ChromeOS only; ignored elsewhere).
      systemAudio: 'include',
    } as unknown as DisplayMediaStreamOptions
    stream = await navigator.mediaDevices.getDisplayMedia(constraints)
    // Only the audio is wanted; drop the video track at once.
    stream.getVideoTracks().forEach((t) => t.stop())
    stream = new MediaStream(stream.getAudioTracks())
    if (stream.getAudioTracks().length === 0) {
      throw new Error(
        'No audio was shared. Pick a tab or window and tick "Also share tab audio".',
      )
    }
  }
  const ctx = new AudioContext()
  const analyser = ctx.createAnalyser()
  analyser.fftSize = 2048
  analyser.smoothingTimeConstant = 0 // the engine smooths (fast attack / slow decay)
  ctx.createMediaStreamSource(stream).connect(analyser)
  let closed = false
  return {
    analyser,
    sampleRate: ctx.sampleRate,
    onEnded(cb) {
      const [track] = stream.getAudioTracks()
      const ended = () => {
        if (!closed) cb()
      }
      if (track?.readyState === 'ended') ended()
      else track?.addEventListener('ended', ended, { once: true })
    },
    close() {
      closed = true
      stream.getTracks().forEach((t) => t.stop())
      void ctx.close()
    },
  }
}

/**
 * Read the current spectrum into `out` as dB values
 * (`getFloatFrequencyData`), ready for `MusicAnalyzer.process()`.
 */
export function readSpectrum(analyser: AnalyserNode, out: Float32Array<ArrayBuffer>): void {
  analyser.getFloatFrequencyData(out)
}

/**
 * Glue an analyser + analyzer together into the `getBands` closure the
 * music loop consumes: reads the float spectrum and feeds it through the
 * pure analyzer with the elapsed time since the previous frame.
 */
export function createSpectrumBands(
  analyser: AnalyserNode,
  analyzer: MusicAnalyzer,
): () => number[] {
  const spectrum = new Float32Array(analyser.frequencyBinCount)
  let last = performance.now()
  return () => {
    readSpectrum(analyser, spectrum)
    const now = performance.now()
    const dt = Math.min(250, Math.max(1, now - last))
    last = now
    return analyzer.process(spectrum, dt).bands
  }
}

/** Convenience wrapper: a fresh analyzer + `createSpectrumBands`. */
export function makeBandsReader(
  analyser: AnalyserNode,
  overrides?: Parameters<typeof createMusicAnalyzer>[0],
): { getBands: () => number[]; analyzer: MusicAnalyzer } {
  const analyzer = createMusicAnalyzer({
    sampleRate: analyser.context.sampleRate,
    fftSize: analyser.fftSize,
    ...overrides,
  })
  return { getBands: createSpectrumBands(analyser, analyzer), analyzer }
}

/** After this many failed frames in a row (about half a second) give up. */
export const MAX_FAILED_FRAMES = 10

export interface MusicLoopOptions {
  transport: MusicTransport
  /** Prebuilt key geometry (`buildMusicKeys()`), wired path only. */
  keys: MusicKey[]
  /** Host-side colour scheme (wired) — see `HOST_MUSIC_STYLES`. */
  hostStyle: HostStyle
  /** Base colour for the `single` host style, 0–255 per channel. */
  baseColor: Rgb
  /** Firmware style id 1–11 (dongle) — see `DONGLE_MUSIC_STYLES`. */
  dongleStyle: number
  getBands: () => number[]
  sendWired: (colors: LedColor[]) => Promise<void>
  sendDongle: (style: number, heights: number[]) => Promise<void>
  /** Called once when frames keep failing; the loop has stopped by then. */
  onFailed: (error: unknown) => void
}

/**
 * Run the music loop until the returned stop function is called. Frames are
 * paced with `setInterval` at the fps cap; identical consecutive frames
 * (same band levels) are skipped.
 */
export function startMusicLoop(o: MusicLoopOptions): () => void {
  let stopped = false
  let lastSignature = ''
  let inFlight = false
  let failures = 0

  const tick = async () => {
    if (stopped || inFlight) return
    inFlight = true
    try {
      const bands = o.getBands()
      const signature = bands.join(',')
      if (signature === lastSignature) return
      if (o.transport === 'legacy') {
        await o.sendWired(bandsToKeyColors(bands, o.keys, o.hostStyle, o.baseColor))
      } else {
        await o.sendDongle(o.dongleStyle, bandsToHeights(bands))
      }
      lastSignature = signature
      failures = 0
    } finally {
      inFlight = false
    }
  }

  const timer = setInterval(() => {
    void tick().catch((err: unknown) => {
      // One refused frame is not a problem: the next one replaces it.
      failures++
      if (stopped || failures < MAX_FAILED_FRAMES) return
      stop()
      o.onFailed(err)
    })
  }, MUSIC_FRAME_INTERVAL_MS)

  function stop() {
    stopped = true
    clearInterval(timer)
  }
  return stop
}

/** Wired host-side styles, as offered in the UI. */
export const HOST_MUSIC_STYLES: { id: HostStyle; label: string }[] = [
  { id: 'level', label: 'Level (green / yellow / red)' },
  { id: 'rainbow', label: 'Rainbow' },
  { id: 'gradient', label: 'Gradient' },
  { id: 'single', label: 'Single colour' },
]

/**
 * Dongle firmware styles — the official driver's 11 music colour schemes
 * (gha-projects/ak820-mac `MODO_MUSICA`). The keyboard draws the bars.
 */
export const DONGLE_MUSIC_STYLES: { id: number; label: string }[] = [
  { id: 1, label: 'Green / yellow / red' },
  { id: 2, label: 'Rainbow' },
  { id: 3, label: 'Rainbow (reverse)' },
  { id: 4, label: 'Gradient' },
  { id: 5, label: 'Spectrum cycle' },
  { id: 6, label: 'White' },
  { id: 7, label: 'Red' },
  { id: 8, label: 'Orange' },
  { id: 9, label: 'Yellow' },
  { id: 0x0a, label: 'Blue' },
  { id: 0x0b, label: 'Green' },
]

export { MUSIC_BANDS }
