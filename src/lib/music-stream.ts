/**
 * Browser glue for music mode: audio capture, spectrum reads, and the
 * frame-sending loop. Split from `music-engine.ts` (pure) so the mapping
 * logic stays unit-testable without a DOM.
 *
 * Audio sources:
 *  - microphone via `getUserMedia`
 *  - tab / window / system audio via `getDisplayMedia` (the video track is
 *    stopped immediately — only its audio is used)
 *
 * The loop is capped at 20 frames/s (the vendor's own music mode runs at
 * ~23 fps over USB; staying below it keeps us on the documented safe side)
 * and skips frames whose band levels haven't changed, so silence costs no
 * traffic at all.
 */

import {
  bandsToHeights,
  bandsToKeyColors,
  freqToBands,
  MUSIC_BANDS,
  type HostStyle,
  type MusicKey,
} from './music-engine'
import { type LedColor } from './music-protocol'
import type { Rgb } from './effects'

/** One live frame every 50 ms → 20 fps cap. */
export const MUSIC_FRAME_INTERVAL_MS = 50

export type AudioSource = 'mic' | 'system'
export type MusicTransport = 'legacy' | 'wireless'

export interface AudioCapture {
  analyser: AnalyserNode
  /** Stop all tracks and close the audio context. */
  close(): void
}

/**
 * Ask for an audio stream and hook it to an `AnalyserNode` (2048-point FFT,
 * mild smoothing). Rejects if the user denies the prompt or shares no audio.
 */
export async function startAudioCapture(source: AudioSource): Promise<AudioCapture> {
  let stream: MediaStream
  if (source === 'mic') {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    })
  } else {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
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
  analyser.smoothingTimeConstant = 0.7
  ctx.createMediaStreamSource(stream).connect(analyser)
  return {
    analyser,
    close() {
      stream.getTracks().forEach((t) => t.stop())
      void ctx.close()
    },
  }
}

/** Read the current spectrum as `MUSIC_BANDS` levels 0–255. */
export function readBands(analyser: AnalyserNode): number[] {
  const bins = new Uint8Array(analyser.frequencyBinCount)
  analyser.getByteFrequencyData(bins)
  return freqToBands(bins)
}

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
    } finally {
      inFlight = false
    }
  }

  const timer = setInterval(() => {
    void tick().catch(() => {
      // Send errors surface when the device disappears; the UI stops the loop
      // via its disconnect handler, so transient failures are swallowed here.
    })
  }, MUSIC_FRAME_INTERVAL_MS)

  return () => {
    stopped = true
    clearInterval(timer)
  }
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
