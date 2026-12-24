/**
 * Packet builders for the Ajazz AK820 Pro vendor HID protocol.
 *
 * The keyboard (Sonix SN32F299 MCU) exposes a vendor control collection on
 * interface 3. All control traffic is sent as 64-byte *unnumbered* HID feature
 * reports (report ID 0x00), so `buf[0]` below is the first byte of the report
 * payload, not a HID report-ID.
 *
 * Reverse-engineering credit:
 *   - gohv/EPOMAKER-Ajazz-AK820-Pro (Rust) — lighting/time/sleep byte layouts
 *   - KyleBoyer/TFTTimeSync-node (Node.js) — verified command sequences
 *
 * This file covers the USB-C cable only; the 2.4 GHz dongle has its own format
 * in `wireless-protocol.ts`.
 */

export const VENDOR_ID = 0x0c45
export const PRODUCT_ID = 0x8009

/** Vendor control collection (interface 3) — used to pick the right HID device. */
export const CONTROL_USAGE_PAGE = 0xff13 // 65299
export const CONTROL_USAGE = 0x01

export const PACKET_LENGTH = 64

// Command codes — payload byte 1 of control/preamble packets.
const CMD_RESET = 0x18
const CMD_SAVE = 0x02
const CMD_TIME = 0x28
const CMD_MODE = 0x13
const CMD_SLEEP = 0x17

export const MAX_BRIGHTNESS = 5
export const MAX_SPEED = 5

/** The 20 onboard lighting effects, keyed by display name. */
export const LightingModes = {
  Off: 0x00,
  Static: 0x01,
  'Single On': 0x02,
  'Single Off': 0x03,
  Glittering: 0x04,
  Falling: 0x05,
  Colourful: 0x06,
  Breath: 0x07,
  Spectrum: 0x08,
  Outward: 0x09,
  Scrolling: 0x0a,
  Rolling: 0x0b,
  Rotating: 0x0c,
  Explode: 0x0d,
  Launch: 0x0e,
  Ripples: 0x0f,
  Flowing: 0x10,
  Pulsating: 0x11,
  Tilt: 0x12,
  Shuttle: 0x13,
} as const
export type LightingModeName = keyof typeof LightingModes

export const Directions = { Left: 0, Down: 1, Up: 2, Right: 3 } as const
export type DirectionName = keyof typeof Directions

/** Auto-sleep timeout options (byte 6 of the system settings packet). */
export const SleepTimers = {
  Never: 0,
  '1 minute': 1,
  '5 minutes': 2,
  '30 minutes': 3,
} as const
export type SleepTimerName = keyof typeof SleepTimers

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n))

const isByteIn = (n: number, lo: number, hi: number) =>
  Number.isInteger(n) && n >= lo && n <= hi

/**
 * Refuse values the keyboard has no documented meaning for. Without this a
 * bad value (say, from old saved settings) is silently cut to one byte and
 * sent. Brightness and speed are clamped by the packet builders instead.
 */
export function assertLighting(o: LightingOptions): void {
  const ok =
    isByteIn(o.mode, 0, 0x13) &&
    isByteIn(o.direction, 0, 3) &&
    [o.r, o.g, o.b].every((c) => isByteIn(c, 0, 255)) &&
    Number.isFinite(o.brightness) &&
    Number.isFinite(o.speed)
  if (!ok) {
    throw new RangeError(
      'These lighting settings are not valid, so nothing was sent. Pick the effect again.',
    )
  }
}

/** The four timeouts in `SleepTimers` are the only documented values. */
export function assertSleepTimer(timer: number): void {
  if (!isByteIn(timer, 0, 3)) {
    throw new RangeError(
      'This sleep time is not valid, so nothing was sent. Pick one from the list.',
    )
  }
}

/** The year travels as one byte (year - 2000). */
export function assertClockDate(date: Date): void {
  const year = date.getFullYear()
  if (!(year >= 2000 && year <= 2099)) {
    throw new RangeError(
      "Your computer's date looks wrong, so it was not sent. Set the computer's clock first.",
    )
  }
}
// Backed by a plain ArrayBuffer so it satisfies WebHID's `BufferSource`.
const packet = (): Uint8Array<ArrayBuffer> => new Uint8Array(PACKET_LENGTH)

// --- Preamble / control packets (report payload byte 0 is always 0x04) ---

export const resetStatePacket = () => {
  const p = packet()
  p[0] = 0x04
  p[1] = CMD_RESET
  return p
}

export const savePacket = () => {
  const p = packet()
  p[0] = 0x04
  p[1] = CMD_SAVE
  return p
}

export const configureTimePacket = () => {
  const p = packet()
  p[0] = 0x04
  p[1] = CMD_TIME
  p[8] = 0x01
  return p
}

export const configureLightingPacket = () => {
  const p = packet()
  p[0] = 0x04
  p[1] = CMD_MODE
  p[8] = 0x01
  return p
}

export const configureSleepPacket = () => {
  const p = packet()
  p[0] = 0x04
  p[1] = CMD_SLEEP
  p[2] = 0x01
  p[8] = 0x01
  return p
}

// --- Data packets ---

/**
 * Clock sync data: encodes a local Date for the keyboard's LCD clock.
 *
 * Byte 10 is the weekday, Sunday = 0, as over the dongle. Early tools (and this
 * app, before) always sent 4 there, copied from a capture made on a Thursday.
 * Sent as the weekday to real keyboards by hcristosm/ak820-linux and
 * igordev96/AJAZZ-AK820-Pro-Driver (PID 8009, the latter from a capture of the
 * official driver) and by lexis-el/AK820-PRO-MAC (PID 800A).
 */
export const timeDataPacket = (date: Date) => {
  assertClockDate(date)
  const p = packet()
  p[0] = 0x00
  p[1] = 0x01
  p[2] = 0x5a // magic marker
  p[3] = date.getFullYear() - 2000
  p[4] = date.getMonth() + 1
  p[5] = date.getDate()
  p[6] = date.getHours()
  p[7] = date.getMinutes()
  p[8] = date.getSeconds()
  p[9] = 0x00
  p[10] = date.getDay()
  p[62] = 0xaa
  p[63] = 0x55
  return p
}

export interface LightingOptions {
  mode: number
  r: number
  g: number
  b: number
  rainbow: boolean
  brightness: number
  speed: number
  direction: number
}

export const lightingDataPacket = (opts: LightingOptions) => {
  assertLighting(opts)
  const { mode, r, g, b, rainbow, brightness, speed, direction } = opts
  const p = packet()
  p[0] = mode // report payload byte 0 carries the effect id
  p[1] = r
  p[2] = g
  p[3] = b
  p[8] = rainbow ? 1 : 0
  p[9] = clamp(Math.round(brightness), 0, MAX_BRIGHTNESS)
  p[10] = clamp(Math.round(speed), 0, MAX_SPEED)
  p[11] = direction
  p[14] = 0x55
  p[15] = 0xaa
  return p
}

/** Key response (debounce) level 1-5; 2 is the official driver's default. */
export const DEFAULT_KEY_RESPONSE = 2

/**
 * System settings data. One packet carries several settings at once and the
 * keyboard cannot report them back:
 *
 *   [1] 0x01, [2..4] Win, Alt+F4 and Alt+Tab locks, [5] Fn mode,
 *   [6] sleep timeout 0-3, [8] key response time 1-5, [62..63] AA 55
 *
 * So setting the sleep timeout also puts the other fields back to the official
 * driver's defaults, exactly like `wirelessSleepPayload()` does.
 *
 * Early tools (and this app, before) wrote the timeout to byte 8. That set the
 * key response time instead, and the zero in byte 6 meant "never sleep":
 * https://github.com/gohv/EPOMAKER-Ajazz-AK820-Pro/issues/4. Sources:
 *
 *  - PID 8009: captured from the official driver and tried on a keyboard in
 *    igordev96/AJAZZ-AK820-Pro-Driver (`docs/01-protocol.md` section 12,
 *    `docs/02-hardware-tests.md` tests 17 and 22: a power cycle resets it all).
 *  - PID 800A: captured from the official driver in gohv's `src/protocol.rs`,
 *    tried on a keyboard in gha-projects/ak820-mac (`docs/pruebas.md`).
 *
 * gohv's tool still uses byte 8 for PID 8009, taken over from an older tool
 * without a capture. The sources disagree on which of [2] and [4] is Win and
 * which is Alt+Tab; both are 0 here.
 */
export const sleepDataPacket = (timer: number) => {
  assertSleepTimer(timer)
  const p = packet()
  p[1] = 0x01
  p[6] = timer
  p[8] = DEFAULT_KEY_RESPONSE
  p[62] = 0xaa
  p[63] = 0x55
  return p
}

/** "#rrggbb" -> [r, g, b]; tolerant of a leading "#" and short input. */
export const hexToRgb = (hex: string): [number, number, number] => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return [255, 255, 255]
  const n = parseInt(m[1], 16)
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]
}
