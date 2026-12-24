/**
 * WebHID connection layer for the Ajazz AK820 Pro.
 *
 * Supports three transports:
 *
 *  - **legacy** — wired USB via the 0xFF13 vendor collection, using the
 *    `0x04` feature-report protocol (`protocol.ts`). This is the original
 *    path and handles clock + sleep + lighting.
 *  - **wireless** — the 2.4 GHz dongle (0x0c45:0xfdfd) control interface
 *    `MI_03`: usage page 0xFF60 with 32-byte output reports, speaking the
 *    dongle dialect in `wireless-protocol.ts` (lighting, clock and sleep).
 *  - **vendor** — the official AJAZZ `0xAA` output-report protocol
 *    (`vendor-protocol.ts`), for wired units that only expose 0xFF68.
 *
 * Two rules keep the keyboard safe:
 *
 *  - Everything that belongs together goes out as **one sequence** through a
 *    single queue. The keyboard reads the reports after a command as that
 *    command's data, so a music frame landing in the middle of a lighting
 *    change would be stored as lighting.
 *  - Only one tab holds the keyboard at a time, for the same reason.
 *
 * Everything here touches `navigator.hid`, so it must only run in the browser
 * (inside event handlers / effects) — never during SSR. WebHID requires a
 * Chromium-based browser and a secure context (HTTPS or http://localhost).
 */

import {
  CONTROL_USAGE_PAGE,
  assertClockDate,
  PACKET_LENGTH,
  configureLightingPacket,
  configureSleepPacket,
  configureTimePacket,
  lightingDataPacket,
  resetStatePacket,
  savePacket,
  sleepDataPacket,
  timeDataPacket,
  type LightingOptions,
} from './protocol'
import {
  DEFAULT_REPORT_LENGTH,
  MAGIC_IN,
  PRODUCT_ID_DONGLE,
  PRODUCT_IDS,
  VENDOR_ID,
  VENDOR_USAGE_PAGES,
  VendorCmd,
  buildVendorFrame,
  lightingEffectPayload,
} from './vendor-protocol'
import {
  WIRELESS_REPORT_LENGTH,
  WirelessCmd,
  buildWirelessFrame,
  isWirelessReply,
  wirelessLightingPayload,
  wirelessMusicSpectrumPayload,
  wirelessSleepPayload,
  wirelessTimePayload,
} from './wireless-protocol'
import { blockedError, cancelledError, openFailedError } from './help'
import {
  LIVE_CHUNKS,
  LIVE_DATA_LENGTH,
  livePreamblePacket,
} from './music-protocol'

/** Unnumbered HID reports — report ID is always 0. */
const REPORT_ID = 0x00
/** The reference tools pace legacy control traffic by ~40ms between reports. */
const USB_PROCESSING_MS = 40
/** How long to wait for a vendor-protocol ack before moving on. */
const VENDOR_ACK_TIMEOUT_MS = 500
/** How long the dongle gets to echo a command. */
const WIRELESS_ACK_TIMEOUT_MS = 500
/** How long the dongle gets to answer the interface probe. */
const WIRELESS_PROBE_TIMEOUT_MS = 600
/**
 * Give up on a single report after this long. Linux itself gives up on a USB
 * control transfer after 5 s; this only fires when the browser never answers.
 */
const REPORT_TIMEOUT_MS = 8000
/** Name of the browser-wide lock that keeps a second tab away. */
export const TAB_LOCK_NAME = 'ak820-keyboard'

export type Transport = 'legacy' | 'wireless' | 'vendor'

/**
 * What the keyboard said about a command. `unconfirmed` means it was sent but
 * the keyboard gave no answer, or answered that it refused.
 */
export type SendResult = 'confirmed' | 'unconfirmed'

/** Why a connection ended without the user asking for it. */
export type LostReason = 'unplugged' | 'silent'

let device: HIDDevice | null = null
let transport: Transport = 'legacy'
let reportLength = DEFAULT_REPORT_LENGTH

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const bytesOf = (view: DataView) =>
  new Uint8Array(view.buffer, view.byteOffset, view.byteLength)

/** One job at a time. A failed job rejects its caller but does not stall the queue. */
let sendChain: Promise<unknown> = Promise.resolve()
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const result = sendChain.then(job, job)
  sendChain = result.catch(() => {})
  return result
}

/**
 * Run a complete report sequence on `d` with nothing in between. A sequence
 * that waited in the queue is dropped if the connection ended meanwhile.
 */
function runSequence<T>(d: HIDDevice, job: () => Promise<T>): Promise<T> {
  return enqueue(async () => {
    assertCurrent(d)
    const result = await job()
    // Unplugged during the last wait: don't report success.
    assertCurrent(d)
    return result
  })
}

export const isWebHIDSupported = () =>
  typeof navigator !== 'undefined' && 'hid' in navigator

export const isConnected = () => !!device?.opened
/** True when connected through the 2.4 GHz dongle. */
export const isWirelessTransport = () => transport === 'wireless'

// --- One tab at a time ---

let releaseTabLock: (() => void) | null = null
/** Settles when the lock this tab held last is really free again. */
let tabLockFree: Promise<unknown> = Promise.resolve()

/** Take the browser-wide lock; false when another tab has the keyboard. */
async function takeTabLock(): Promise<boolean> {
  // Every browser with WebHID has Web Locks too; without it there is no guard.
  if (releaseTabLock || !navigator.locks) return true
  await tabLockFree
  return new Promise<boolean>((resolve, reject) => {
    tabLockFree = navigator.locks
      .request(TAB_LOCK_NAME, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(false)
          return
        }
        // Held until released, or until the browser closes the page.
        return new Promise<void>((release) => {
          releaseTabLock = release
          resolve(true)
        })
      })
      .catch(reject)
  })
}

function dropTabLock() {
  releaseTabLock?.()
  releaseTabLock = null
}

/** True when another tab of this site is connected to the keyboard. */
export async function isUsedByAnotherTab(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.locks) return false
  if (releaseTabLock) return false
  const { held } = await navigator.locks.query()
  return !!held?.some((lock) => lock.name === TAB_LOCK_NAME)
}

// --- Losing the connection ---

const lostListeners = new Set<(reason: LostReason) => void>()

/**
 * Call `cb` when the connection ends by itself (cable pulled, dongle removed,
 * keyboard stopped answering). Returns an unsubscribe function.
 */
export function onConnectionLost(cb: (reason: LostReason) => void): () => void {
  lostListeners.add(cb)
  return () => {
    lostListeners.delete(cb)
  }
}

function forgetDevice() {
  navigator.hid?.removeEventListener('disconnect', onHidDisconnect)
  device = null
  transport = 'legacy'
  reportLength = DEFAULT_REPORT_LENGTH
  dropTabLock()
}

function loseConnection(reason: LostReason) {
  const d = device
  if (!d) return
  forgetDevice()
  if (d.opened) d.close().catch(() => {})
  for (const cb of [...lostListeners]) cb(reason)
}

// WebHID reports removals on `navigator.hid`; a HIDDevice has no such event.
function onHidDisconnect(ev: HIDConnectionEvent) {
  if (device && (ev.device === device || !device.opened)) {
    loseConnection('unplugged')
  }
}

function assertCurrent(d: HIDDevice) {
  if (device !== d || !d.opened) {
    throw new Error('The connection to the keyboard ended. Click "Connect" to start again.')
  }
}

/** Wait for one report, but not forever. */
async function withTimeout<T>(op: Promise<T>, onTimeout: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(onTimeout()), REPORT_TIMEOUT_MS)
  })
  try {
    return await Promise.race([op, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Every report to the connected keyboard goes through here. It checks the
 * connection first, so a sequence stops at the point where the cable was
 * pulled, and it ends the connection when the keyboard never answers, because
 * nobody knows then how much of the sequence arrived.
 */
async function transfer<T>(d: HIDDevice, op: () => Promise<T>): Promise<T> {
  assertCurrent(d)
  const sent = op().catch((cause: unknown) => {
    throw new Error(
      'The keyboard did not accept a command, so the rest was not sent. Try again. If it keeps failing, unplug the keyboard and plug it back in.',
      { cause },
    )
  })
  return withTimeout(sent, () => {
    loseConnection('silent')
    return new Error(
      'The keyboard stopped answering, so the connection was closed. Unplug it, plug it back in and click "Connect".',
    )
  })
}

// --- Choosing the interface ---

const hasUsagePage = (d: HIDDevice, page: number) =>
  (d.collections ?? []).some((c) => c.usagePage === page)

function largestReport(
  d: HIDDevice,
  kind: 'outputReports' | 'featureReports',
): number {
  let max = 0
  for (const c of d.collections ?? []) {
    for (const r of c[kind] ?? []) {
      for (const item of r.items ?? []) {
        const bytes = Math.ceil(
          ((item.reportCount ?? 0) * (item.reportSize ?? 0)) / 8,
        )
        if (bytes > max) max = bytes
      }
    }
  }
  return max
}

/**
 * Largest output-report payload size (bytes) advertised by the descriptor,
 * or 0 when the interface has no output reports.
 */
export const outputReportLength = (d: HIDDevice) =>
  largestReport(d, 'outputReports')

/** True for any granted interface of the 2.4 GHz dongle. */
export function isDongleNode(d: HIDDevice): boolean {
  return d.vendorId === VENDOR_ID && d.productId === PRODUCT_ID_DONGLE
}

const isWiredNode = (d: HIDDevice) =>
  d.vendorId === VENDOR_ID &&
  d.productId !== PRODUCT_ID_DONGLE &&
  (PRODUCT_IDS as readonly number[]).includes(d.productId)

/**
 * The dongle's control channel: usage page 0xFF60 with 32-byte reports. Its
 * 64-byte neighbour is not a control channel, so it gets nothing.
 */
export const isDongleControl = (d: HIDDevice) =>
  isDongleNode(d) &&
  hasUsagePage(d, 0xff60) &&
  outputReportLength(d) === WIRELESS_REPORT_LENGTH

/** The wired control channel for 64-byte `0x04` feature reports. */
export function isLegacyControl(d: HIDDevice): boolean {
  if (!isWiredNode(d) || !hasUsagePage(d, CONTROL_USAGE_PAGE)) return false
  const length = largestReport(d, 'featureReports')
  return length === 0 || length === PACKET_LENGTH
}

/**
 * The wired `0xAA` control channel. The size matters: on keyboards with the
 * 0xFF13 interface the same usage page 0xFF68 takes 4096-byte blocks of screen
 * image data (wsclx/ak820pro-modder `docs/PROTOCOL.md`), and 32 bytes on 0xFF60
 * is what keyboards with QMK firmware use. Neither may receive these frames.
 */
export const isVendorControl = (d: HIDDevice) =>
  isWiredNode(d) &&
  VENDOR_USAGE_PAGES.some((page) => hasUsagePage(d, page)) &&
  outputReportLength(d) === DEFAULT_REPORT_LENGTH

/**
 * The USB numbers are the chip maker's and other keyboards share them, for
 * example the Leobod K81 Pro and the James Donkey RS2. Known AK820 Pro units
 * call themselves "AK820".
 */
export const looksLikeAk820 = (d: HIDDevice) =>
  /ak820/i.test(d.productName ?? '')

async function openNode(d: HIDDevice): Promise<void> {
  if (d.opened) return
  await withTimeout(
    d.open().catch((cause: unknown) => {
      throw openFailedError(cause)
    }),
    () => new Error('The device did not open. Unplug it, plug it back in and try again.'),
  )
}

/** Probe the dongle's control interface with GET_DEVICE_INFO. */
function probeWireless(d: HIDDevice): Promise<boolean> {
  const frame = buildWirelessFrame(WirelessCmd.GET_DEVICE_INFO)
  return sendAndAwait(
    d,
    () => withTimeout(d.sendReport(REPORT_ID, frame), () => new Error('timeout')),
    (data) => isWirelessReply(data, WirelessCmd.GET_DEVICE_INFO),
    WIRELESS_PROBE_TIMEOUT_MS,
  ).catch(() => false)
}

/** Run `sendReport`; resolves true if a matching answer arrives in time. */
async function sendAndAwait(
  d: HIDDevice,
  sendReport: () => Promise<void>,
  isAnswer: (data: Uint8Array) => boolean,
  timeoutMs: number,
): Promise<boolean> {
  let answered: (ok: boolean) => void = () => {}
  const answer = new Promise<boolean>((resolve) => {
    answered = resolve
  })
  const onReport = (ev: HIDInputReportEvent) => {
    if (isAnswer(bytesOf(ev.data))) answered(true)
  }
  d.addEventListener('inputreport', onReport)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await sendReport()
    timer = setTimeout(() => answered(false), timeoutMs)
    return await answer
  } finally {
    clearTimeout(timer)
    d.removeEventListener('inputreport', onReport)
  }
}

/**
 * Open the dongle's control interface and check that the keyboard answers.
 * Interfaces granted earlier are tried too, because the browser may hand out
 * only one of the dongle's interfaces per dialog.
 */
async function openDongle(devices: HIDDevice[]): Promise<HIDDevice | null> {
  let pool = devices
  try {
    pool = [...new Set([...devices, ...(await navigator.hid.getDevices())])]
  } catch {
    // The interfaces from the dialog will do.
  }
  const controls = pool.filter(isDongleControl)
  if (controls.length === 0) {
    throw new Error(
      'That entry is not the control interface of the 2.4 GHz dongle. Click Connect again and choose the other \u201c2.4G Dongle\u201d entry.',
    )
  }
  let openError: unknown = null
  for (const node of controls) {
    try {
      await openNode(node)
    } catch (err) {
      openError = err
      continue
    }
    if (await probeWireless(node)) return node
    await node.close().catch(() => {})
  }
  if (openError) throw openError
  return null
}

export interface ConnectOptions {
  /**
   * Asked before anything is sent when the chosen device does not call itself
   * AK820. Resolve false to stop.
   */
  confirmUnknown: (productName: string) => Promise<boolean>
}

/**
 * Prompt the user to pick the keyboard (wired or dongle), then open its
 * control interface. A wired pick never falls through to a dongle that is
 * plugged in as well, and the other way round.
 */
export async function connect(options: ConnectOptions): Promise<HIDDevice> {
  if (!isWebHIDSupported()) {
    throw new Error(
      'WebHID is not available. Use a Chromium-based browser (Chrome/Edge) over HTTPS or localhost.',
    )
  }
  if (!(await takeTabLock())) {
    throw new Error(
      'The keyboard is already connected in another tab of this page. Disconnect it there or close that tab, then try again.',
    )
  }
  try {
    return await openChosenDevice(options)
  } catch (err) {
    dropTabLock()
    throw err
  }
}

async function openChosenDevice(options: ConnectOptions): Promise<HIDDevice> {
  const devices = await navigator.hid
    .requestDevice({
      filters: PRODUCT_IDS.map((productId) => ({
        vendorId: VENDOR_ID,
        productId,
      })),
    })
    .catch((cause: unknown) => {
      throw blockedError(cause)
    })

  if (devices.length === 0) throw cancelledError()

  const legacy = devices.find(isLegacyControl)
  const wired = legacy ?? devices.find(isVendorControl)

  if (wired) {
    if (
      !looksLikeAk820(wired) &&
      !(await options.confirmUnknown(wired.productName ?? ''))
    ) {
      throw new Error('Not connected. Nothing was sent to the device.')
    }
    await openNode(wired)
    return adopt(wired, legacy ? 'legacy' : 'vendor')
  }

  if (devices.some(isDongleNode)) {
    const dongle = await openDongle(devices)
    if (!dongle) {
      throw new Error(
        'The keyboard did not answer through the 2.4 GHz dongle. Set the switch on the keyboard to 2.4G, press any key to wake it, then click Connect again.',
      )
    }
    return adopt(dongle, 'wireless')
  }

  throw new Error(
    'This device has no usable control interface. Connect the keyboard via USB-C, or plug in the 2.4 GHz dongle.',
  )
}

function adopt(d: HIDDevice, kind: Transport): HIDDevice {
  device = d
  transport = kind
  reportLength =
    kind === 'wireless' ? WIRELESS_REPORT_LENGTH : DEFAULT_REPORT_LENGTH
  navigator.hid.addEventListener('disconnect', onHidDisconnect)
  if (!d.opened) {
    forgetDevice()
    throw new Error('The keyboard was unplugged while connecting. Plug it in and click Connect again.')
  }
  return d
}

/** Close the connection, after the sequence that is running has finished. */
export async function disconnect(): Promise<void> {
  const d = device
  if (!d) return
  await enqueue(async () => {
    if (device !== d) return
    forgetDevice()
    if (d.opened) await d.close()
  })
}

function requireDevice(): HIDDevice {
  if (!device?.opened) {
    throw new Error('Keyboard not connected. Click "Connect" first.')
  }
  return device
}

// --- Legacy transport (`0x04` feature reports, wired USB) ---

async function writeFeature(
  d: HIDDevice,
  payload: Uint8Array<ArrayBuffer>,
  pauseMs = USB_PROCESSING_MS,
): Promise<void> {
  await transfer(d, () => d.sendFeatureReport(REPORT_ID, payload))
  await wait(pauseMs)
}

/**
 * Read-back handshake, as in the reference tools. A failed read is not fatal:
 * some firmware revisions don't answer it.
 */
async function readFeature(d: HIDDevice): Promise<Uint8Array | null> {
  let reply: Uint8Array | null = null
  await transfer(d, async () => {
    try {
      reply = bytesOf(await d.receiveFeatureReport(REPORT_ID))
    } catch {
      reply = null
    }
  })
  await wait(USB_PROCESSING_MS)
  return reply
}

/**
 * Read the answer to the final `04 02`. Keyboards answer a command with
 * `04 <command> 00 <status>`, status FF or an empty report when they refuse it
 * (wsclx/ak820pro-modder `docs/MACOS-800A.md`). Any other answer counts as
 * confirmed, because older revisions are not documented. Some systems put the
 * report ID in front.
 */
export function readSaveReply(reply: Uint8Array | null): SendResult {
  if (!reply || reply.every((b) => b === 0)) return 'unconfirmed'
  const at = reply[0] === 0 ? 1 : 0
  const refused =
    reply[at] === 0x04 && reply[at + 1] === 0x02 && reply[at + 3] === 0xff
  return refused ? 'unconfirmed' : 'confirmed'
}

/**
 * One settings change: reset → announce → data → save. If any step fails the
 * rest is not sent, so a half-sent change is never saved.
 */
function sendLegacySetting(
  d: HIDDevice,
  announce: Uint8Array<ArrayBuffer>,
  data: () => Uint8Array<ArrayBuffer>,
): Promise<SendResult> {
  return runSequence(d, async () => {
    // The keyboard ignores a command that comes too soon after another one;
    // music frames only pause 5 ms.
    await wait(USB_PROCESSING_MS)
    await writeFeature(d, resetStatePacket())
    await writeFeature(d, announce)
    await readFeature(d)
    await writeFeature(d, data())
    await writeFeature(d, savePacket())
    return readSaveReply(await readFeature(d))
  })
}

// --- Vendor transport (`0xAA` output reports, 0xFF68 wired USB) ---

/** Send one vendor frame; the firmware acks with 0x55 + the same command. */
function sendVendor(
  d: HIDDevice,
  frame: Uint8Array<ArrayBuffer>,
): Promise<SendResult> {
  return runSequence(d, async () => {
    const acked = await sendAndAwait(
      d,
      () => transfer(d, () => d.sendReport(REPORT_ID, frame)),
      (data) => data[0] === MAGIC_IN && data[1] === frame[1],
      VENDOR_ACK_TIMEOUT_MS,
    )
    await wait(10)
    return acked ? 'confirmed' : 'unconfirmed'
  })
}

/** True when the active interface supports clock + sleep commands. */
export function supportsClockAndSleep(): boolean {
  return transport !== 'vendor'
}

// --- Wireless transport (2.4 GHz dongle, 32-byte output reports) ---

/** Send one dongle frame without waiting for the echo (music, clock stream). */
function streamWireless(
  d: HIDDevice,
  frame: Uint8Array<ArrayBuffer>,
): Promise<void> {
  return runSequence(d, async () => {
    await transfer(d, () => d.sendReport(REPORT_ID, frame))
    await wait(10)
  })
}

/**
 * Send one dongle frame and wait for its echo. A sleeping keyboard, or one
 * switched to USB or Bluetooth, does not answer.
 */
function sendWireless(
  d: HIDDevice,
  frame: Uint8Array<ArrayBuffer>,
): Promise<SendResult> {
  return runSequence(d, async () => {
    const acked = await sendAndAwait(
      d,
      () => transfer(d, () => d.sendReport(REPORT_ID, frame)),
      (data) => isWirelessReply(data, frame[0]) && data[2] === frame[2],
      WIRELESS_ACK_TIMEOUT_MS,
    )
    await wait(10)
    return acked ? 'confirmed' : 'unconfirmed'
  })
}

// --- Public operations ---

/**
 * Sync the keyboard's LCD clock to the computer's local time. The time is read
 * when the time report goes out, not when the button was clicked.
 */
export async function syncTime(
  now: () => Date = () => new Date(),
): Promise<SendResult> {
  const d = requireDevice()
  assertClockDate(now())
  if (transport === 'wireless') {
    return sendWireless(d, wirelessTimeFrame(now()))
  }
  if (transport !== 'legacy') {
    throw new Error(
      'Clock sync is not available on this wired interface yet.',
    )
  }
  return sendLegacySetting(d, configureTimePacket(), () => timeDataPacket(now()))
}

const wirelessTimeFrame = (date: Date) =>
  buildWirelessFrame(WirelessCmd.SYNC_TIME, wirelessTimePayload(date))

/** The once-per-second clock of the dongle link; answers are not awaited. */
export async function streamTime(date: Date = new Date()): Promise<void> {
  const d = requireDevice()
  if (transport !== 'wireless') return
  await streamWireless(d, wirelessTimeFrame(date))
}

/** Set the RGB lighting effect and its parameters. */
export async function setLightingMode(
  opts: LightingOptions,
): Promise<SendResult> {
  const d = requireDevice()
  if (transport === 'wireless') {
    return sendWireless(
      d,
      buildWirelessFrame(
        WirelessCmd.SET_LED_EFFECT,
        wirelessLightingPayload(opts),
      ),
    )
  }
  if (transport === 'vendor') {
    return sendVendor(
      d,
      buildVendorFrame(VendorCmd.SET_LED_EFFECT, lightingEffectPayload(opts), {
        reportLength,
      }),
    )
  }
  const data = lightingDataPacket(opts)
  return sendLegacySetting(d, configureLightingPacket(), () => data)
}

/** Set the auto-sleep timeout (see `SleepTimers`). */
export async function setSleepTimer(timer: number): Promise<SendResult> {
  const d = requireDevice()
  if (transport === 'wireless') {
    return sendWireless(
      d,
      buildWirelessFrame(WirelessCmd.SET_SLEEP, wirelessSleepPayload(timer)),
    )
  }
  if (transport !== 'legacy') {
    throw new Error(
      'The sleep timer is not available on this wired interface yet.',
    )
  }
  const data = sleepDataPacket(timer)
  return sendLegacySetting(d, configureSleepPacket(), () => data)
}

// --- Music mode (issue #3) ---

/**
 * Stream one live per-key colour frame (512 bytes, wired legacy interface).
 *
 * This is the vendor software's own music-mode / live-preview path:
 * `04 20` (byte 8 = 8) → eight 64-byte data reports → `04 02` commit,
 * paced 5 ms before the preamble, 2 ms between data reports and 5 ms after
 * the commit (~23 fps max in the reference implementations).
 *
 * The frame is applied to the LED RAM and **not saved**: independent
 * reverse-engineering sources (gha-projects/ak820-mac, hcristosm/ak820-linux,
 * DarkTiengo/ak820ctl; the first and last tested on a real keyboard) document
 * that the keyboard falls back to the last *saved* effect once frames stop.
 * Nobody has verified this on every firmware revision, so callers must still
 * cap the frame rate.
 *
 * @param colors a 512-byte payload as built by `packLiveColors()`
 */
export async function sendLiveFrame(
  colors: Uint8Array<ArrayBuffer>,
): Promise<void> {
  const d = requireDevice()
  if (transport !== 'legacy') {
    throw new Error(
      'Live per-key colours only work over the wired USB interface (the dongle has a spectrum mode instead).',
    )
  }
  if (colors.length !== LIVE_DATA_LENGTH) {
    throw new RangeError(`A live frame needs ${LIVE_DATA_LENGTH} bytes.`)
  }
  await runSequence(d, async () => {
    await writeFeature(d, livePreamblePacket(), 5)
    for (let i = 0; i < LIVE_CHUNKS; i++) {
      await writeFeature(d, colors.slice(i * 64, (i + 1) * 64), 2)
    }
    await writeFeature(d, savePacket(), 5)
  })
}

/**
 * Stream one firmware music-spectrum frame over the 2.4 GHz dongle: 21 bar
 * heights (0–6 lit rows per column); the keyboard draws the bars itself
 * (`WirelessCmd.MUSIC_SPECTRUM`). One 32-byte report per frame.
 */
export async function sendMusicSpectrum(
  style: number,
  heights: number[],
): Promise<void> {
  const d = requireDevice()
  if (transport !== 'wireless') {
    throw new Error(
      'The firmware music spectrum only works over the 2.4 GHz dongle (wired units use live per-key colours instead).',
    )
  }
  await streamWireless(
    d,
    buildWirelessFrame(
      WirelessCmd.MUSIC_SPECTRUM,
      wirelessMusicSpectrumPayload(style, heights),
    ),
  )
}
