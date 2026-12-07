/**
 * Per-key RGB packets for the wired "live colour" path (music mode).
 *
 * Wire format (documented in gha-projects/ak820-mac `ak820.py`
 * `cuadro_en_vivo()` and DarkTiengo/ak820ctl `proto.rs::live_packet()`,
 * the latter hardware-verified on a real AK820 Pro):
 *
 *   1. `04 20` control packet with byte 8 = 8 (preamble; 8 data blocks follow)
 *   2. eight raw 64-byte feature reports carrying a 512-byte block
 *   3. `04 02` commit packet (the same packet as the settings SAVE)
 *
 * The 512-byte block holds up to 128 sequential `[ledIndex, R, G, B]`
 * quadruplets; the index inside each quadruplet selects the LED. Frames are
 * applied to the LED RAM and not saved — when frames stop, the keyboard
 * falls back to the last saved effect.
 *
 * LED indices come from the vendor layout (one-based, with row gaps); they
 * are a different space from the on-screen preview slots. Spot checks
 * confirmed against two independent sources: W = 39, A = 56, S = 57, D = 58,
 * Enter = 85, Space = 94, Backspace = 103, Home = 117, PgDn = 121.
 */

import { PACKET_LENGTH } from './protocol'

/** Command byte of the live-colour preamble (`04 20`, byte 8 = 8). */
export const CMD_LIVE_LIGHTING = 0x20

/** Payload bytes of one live frame: up to 128 × `[led, r, g, b]`. */
export const LIVE_DATA_LENGTH = 512
/** 512-byte payload / 64-byte reports. */
export const LIVE_CHUNKS = 8
/** Maximum entries the firmware reads per frame. */
export const MAX_LIVE_LEDS = 128

/** `[ledIndex, r, g, b]` — one lit LED of a live frame. */
export type LedColor = [led: number, r: number, g: number, b: number]

/**
 * Vendor LED index for every key of `KEY_ROWS` (see `keyboard-layout.ts`),
 * row by row, in the same order the rows are declared. The three nav keys
 * (Home / PgUp / PgDn) live in the separate nav column and are listed in
 * `NAV_LEDS`.
 */
export const LED_MAP: number[][] = [
  // Esc | F1-F12 | Del
  [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 119],
  // ` | 1-0 | - | = | Bksp
  [19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 103],
  // Tab | Q-P | [ | ] | \
  [37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 67],
  // Caps | A-L | ; | ' | Enter
  [55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 85],
  // LShift | Z-M | , | . | / | RShift | ↑
  [73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 101],
  // LCtrl | Win | LAlt | Space | RAlt | Fn | RCtrl | ← | ↓ | →
  [91, 92, 93, 94, 95, 96, 98, 99, 100, 102],
]

/** Nav column LEDs: Home, PgUp, PgDn (right of the main key area). */
export const NAV_LEDS = [117, 118, 121]

/** Total LED slots the app drives (main rows + nav column). */
export const LED_COUNT =
  LED_MAP.flat().length + NAV_LEDS.length

/**
 * Control packet `04 20` with byte 8 = 8 — announces an 8-block (512-byte)
 * live colour payload, mirroring `configureLightingPacket()`'s layout.
 */
export const livePreamblePacket = () => {
  const p = packet()
  p[0] = 0x04
  p[1] = CMD_LIVE_LIGHTING
  p[8] = LIVE_CHUNKS
  return p
}

const packet = (): Uint8Array<ArrayBuffer> => new Uint8Array(PACKET_LENGTH)

/**
 * Pack per-key colours into the 512-byte live payload: sequential
 * `[led, r, g, b]` quadruplets sorted by LED index (as the reference
 * implementations do), zero-padded, at most `MAX_LIVE_LEDS` entries.
 */
export function packLiveColors(colors: LedColor[]): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(LIVE_DATA_LENGTH)
  const sorted = [...colors].sort((a, b) => a[0] - b[0]).slice(0, MAX_LIVE_LEDS)
  sorted.forEach(([led, r, g, b], i) => {
    data[i * 4] = led & 0xff
    data[i * 4 + 1] = r & 0xff
    data[i * 4 + 2] = g & 0xff
    data[i * 4 + 3] = b & 0xff
  })
  return data
}
