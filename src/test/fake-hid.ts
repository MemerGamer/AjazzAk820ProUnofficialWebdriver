/**
 * A stand-in for `navigator.hid`, so no test ever touches a real keyboard. It
 * records every report and can answer slowly, wrongly or not at all, refuse to
 * open, or disappear in the middle of a sequence.
 */
import { vi } from 'vitest'
import { buildWirelessFrame } from '../lib/wireless-protocol'

export interface SentReport {
  kind: 'feature' | 'output'
  id: number
  data: Uint8Array
}

const report = (bytes: number) => ({
  reportId: 0,
  items: [{ reportCount: bytes, reportSize: 8 }],
})

type Interface = { page: number; feature?: number; output?: number; input?: number }

export class FakeDevice extends EventTarget {
  opened = false
  plugged = true
  log: SentReport[] = []
  reads = 0
  collections: object[]
  oninputreport = null
  /** Runs for every report; throw to refuse it, never resolve to hang. */
  onSend: (r: SentReport, count: number) => void | Promise<void> = () => {}
  /** What a feature read returns; default is a well-formed OK to the last command. */
  onRead: () => Promise<Uint8Array<ArrayBuffer>> = async () => {
    const last = [...this.log].reverse().find((r) => r.data[0] === 0x04)
    const reply = new Uint8Array(64)
    if (last) reply.set([0x04, last.data[1], 0, 1])
    return reply
  }
  openError: Error | null = null
  /** Dongle: echo commands, as an awake keyboard does. */
  echoes: boolean

  constructor(
    readonly productId: number,
    readonly productName: string,
    iface: Interface,
    readonly vendorId = 0x0c45,
  ) {
    super()
    this.echoes = productId === 0xfdfd
    this.collections = [
      {
        usagePage: iface.page,
        usage: 1,
        featureReports: iface.feature ? [report(iface.feature)] : [],
        outputReports: iface.output ? [report(iface.output)] : [],
        inputReports: iface.input ? [report(iface.input)] : [],
      },
    ]
  }

  async open() {
    if (this.openError) throw this.openError
    this.opened = true
  }
  async close() {
    this.opened = false
  }
  private async send(kind: SentReport['kind'], id: number, data: BufferSource) {
    if (!this.opened) throw new DOMException('The device must be opened first.')
    const bytes = new Uint8Array(
      ArrayBuffer.isView(data) ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data.slice(0),
    )
    const sent = { kind, id, data: bytes }
    await this.onSend(sent, this.log.length)
    if (!this.plugged) throw new DOMException('Failed to write the report.')
    this.log.push(sent)
    if (kind === 'output' && this.echoes) this.echo(bytes)
  }
  sendFeatureReport(id: number, data: BufferSource) {
    return this.send('feature', id, data)
  }
  sendReport(id: number, data: BufferSource) {
    return this.send('output', id, data)
  }
  async receiveFeatureReport() {
    this.reads++
    return new DataView((await this.onRead()).buffer)
  }
  echo(request: Uint8Array) {
    const reply = buildWirelessFrame(request[0])
    reply[1] = request[1]
    reply[2] = request[2]
    reply[31] = reply.slice(0, 31).reduce((a, b) => a + b, 0) & 0xff
    this.input(reply)
  }
  input(bytes: Uint8Array<ArrayBuffer>) {
    this.dispatchEvent(
      Object.assign(new Event('inputreport'), {
        data: new DataView(bytes.buffer),
        reportId: 0,
      }),
    )
  }
}

export class FakeHid extends EventTarget {
  granted: FakeDevice[] = []
  constructor(public picked: FakeDevice[] = []) {
    super()
  }
  filters: HIDDeviceFilter[] = []
  async requestDevice(o: HIDDeviceRequestOptions) {
    this.filters = o.filters
    return this.picked
  }
  async getDevices() {
    return this.granted
  }
  /** Pull the cable: the browser closes the device, then tells the page. */
  unplug(device: FakeDevice) {
    device.plugged = false
    device.opened = false
    this.dispatchEvent(Object.assign(new Event('disconnect'), { device }))
  }
}

/** Web Locks shared by all "tabs" of a test. */
export class FakeLocks {
  private held = new Set<string>()
  async request(
    name: string,
    _options: LockOptions,
    cb: (lock: { name: string } | null) => unknown,
  ) {
    if (this.held.has(name)) return cb(null)
    this.held.add(name)
    try {
      return await cb({ name })
    } finally {
      this.held.delete(name)
    }
  }
  async query() {
    return { held: [...this.held].map((name) => ({ name })), pending: [] }
  }
}

export const wiredKeyboard = (name = 'AK820', productId = 0x8009) =>
  new FakeDevice(productId, name, { page: 0xff13, feature: 64, input: 64, output: 64 })
/** The screen-image channel of the same keyboard. */
export const screenChannel = () =>
  new FakeDevice(0x8009, 'AK820', { page: 0xff68, output: 4096, input: 64 })
export const vendorKeyboard = () =>
  new FakeDevice(0x8009, 'AK820', { page: 0xff68, output: 64, input: 64 })
export const dongleControl = () =>
  new FakeDevice(0xfdfd, '2.4G Dongle', { page: 0xff60, output: 32, input: 32 })
export const dongleNeighbour = () =>
  new FakeDevice(0xfdfd, '2.4G Dongle', { page: 0xff60, output: 64, input: 64 })

export function installFakeHid(...picked: FakeDevice[]) {
  const hid = new FakeHid(picked)
  const locks = new FakeLocks()
  Object.defineProperty(globalThis.navigator, 'hid', { value: hid, configurable: true })
  Object.defineProperty(globalThis.navigator, 'locks', { value: locks, configurable: true })
  return { hid, locks }
}

/** A fresh copy of the device module, as a new tab would have. */
export async function openTab() {
  vi.resetModules()
  return import('../lib/device')
}

export const hex = (data: Uint8Array, length = data.length) =>
  [...data.slice(0, length)].map((b) => b.toString(16).padStart(2, '0')).join(' ')

/** How many data reports the keyboard expects after each announcement. */
const DATA_REPORTS: Record<number, number> = { 0x13: 1, 0x17: 1, 0x28: 1, 0x20: 8 }

/**
 * Read the log the way the keyboard does. Returns the announced commands in
 * order, or throws when a sequence is mixed with another one or incomplete.
 */
export function parseWiredLog(log: SentReport[]): number[] {
  const done: number[] = []
  let i = 0
  const command = () => {
    const d = log[i]?.data
    if (!d || d[0] !== 0x04) throw new Error(`report ${i}: expected a command, got ${d && hex(d, 12)}`)
    i++
    return d[1]
  }
  while (i < log.length) {
    let cmd = command()
    if (cmd === 0x18) {
      cmd = command()
      if (cmd === 0x20) throw new Error(`report ${i}: a music frame inside a settings change`)
    } else if (cmd !== 0x20) throw new Error(`report ${i}: command ${cmd} without a start`)
    const count = DATA_REPORTS[cmd]
    if (!count) throw new Error(`report ${i}: unknown command ${cmd}`)
    for (let n = 0; n < count; n++, i++) {
      if (!log[i] || log[i].data[0] === 0x04) throw new Error(`report ${i}: data of ${cmd} was cut short`)
    }
    if (command() !== 0x02) throw new Error(`report ${i}: not saved`)
    done.push(cmd)
  }
  return done
}
