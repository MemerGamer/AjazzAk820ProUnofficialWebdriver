// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  dongleControl,
  dongleNeighbour,
  FakeDevice,
  hex,
  installFakeHid,
  openTab,
  parseWiredLog,
  screenChannel,
  vendorKeyboard,
  wiredKeyboard,
} from '../test/fake-hid'
import { packLiveColors } from './music-protocol'
import { MUSIC_KEYS_FOR_TEST } from '../test/music-keys'

const LIGHT = { mode: 7, r: 1, g: 2, b: 3, rainbow: false, brightness: 5, speed: 3, direction: 0 }
const frame = () => packLiveColors(MUSIC_KEYS_FOR_TEST.map((k) => [k.led, 255, 200, 0]))
const never = () => new Promise<never>(() => {})
const ask = { confirmUnknown: vi.fn(async () => true) }

/** Let everything that is waiting on timers finish. */
const settle = () => vi.runAllTimersAsync()
async function done<T>(p: Promise<T>): Promise<T> {
  p.catch(() => {})
  await settle()
  return p
}

beforeEach(() => {
  vi.useFakeTimers()
  ask.confirmUnknown.mockClear()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('reports stay in complete sequences', () => {
  it('sends the documented bytes for each wired setting', async () => {
    const kb = wiredKeyboard()
    installFakeHid(kb)
    const tab = await openTab()
    await done(tab.connect(ask))
    expect(kb.log).toEqual([]) // connecting alone sends nothing

    await done(tab.setSleepTimer(3))
    expect(kb.log.map((r) => hex(r.data, 12))).toEqual([
      '04 18 00 00 00 00 00 00 00 00 00 00',
      '04 17 01 00 00 00 00 00 01 00 00 00',
      '00 01 00 00 00 00 03 00 02 00 00 00',
      '04 02 00 00 00 00 00 00 00 00 00 00',
    ])
    // Everything not named in the documented layout stays zero.
    const settings = new Uint8Array(64)
    settings.set([0, 1, 0, 0, 0, 0, 3, 0, 2])
    settings.set([0xaa, 0x55], 62)
    expect(hex(kb.log[2].data)).toBe(hex(settings))
    expect(kb.log.every((r) => r.kind === 'feature' && r.id === 0 && r.data.length === 64)).toBe(true)
  })

  it('never lets music frames, clock and settings run into each other', async () => {
    const kb = wiredKeyboard()
    installFakeHid(kb)
    const tab = await openTab()
    await done(tab.connect(ask))
    await done(
      Promise.all([
        tab.sendLiveFrame(frame()),
        tab.syncTime(),
        tab.sendLiveFrame(frame()),
        tab.setLightingMode(LIGHT),
        tab.setLightingMode(LIGHT),
        tab.sendLiveFrame(frame()),
        tab.setSleepTimer(1),
      ]),
    )
    expect(parseWiredLog(kb.log)).toEqual([0x20, 0x28, 0x20, 0x13, 0x13, 0x20, 0x17])
  })

  it('leaves the keyboard time to breathe between a music frame and a setting', async () => {
    const kb = wiredKeyboard()
    installFakeHid(kb)
    const tab = await openTab()
    await done(tab.connect(ask))
    const at: number[] = []
    kb.onSend = () => void at.push(Date.now())
    await done(Promise.all([tab.sendLiveFrame(frame()), tab.setLightingMode(LIGHT)]))
    expect(at[10] - at[9]).toBeGreaterThanOrEqual(35)
  })

  it('does not save a change whose data was refused', async () => {
    const kb = wiredKeyboard()
    installFakeHid(kb)
    const tab = await openTab()
    await done(tab.connect(ask))
    kb.onSend = (r) => {
      if (r.data[0] === 7) throw new DOMException('Failed to write the feature report.')
    }
    await expect(done(tab.setLightingMode(LIGHT))).rejects.toThrow()
    expect(kb.log.map((r) => r.data[1])).toEqual([0x18, 0x13])
    // The next change starts from the beginning again.
    kb.onSend = () => {}
    kb.log = []
    await done(tab.setLightingMode(LIGHT))
    expect(parseWiredLog(kb.log)).toEqual([0x13])
  })

  it('finishes the running sequence before it disconnects', async () => {
    const kb = wiredKeyboard()
    installFakeHid(kb)
    const tab = await openTab()
    await done(tab.connect(ask))
    const applying = tab.setLightingMode(LIGHT)
    const queued = tab.setSleepTimer(1)
    await vi.advanceTimersByTimeAsync(60)
    await done(Promise.all([applying, queued, tab.disconnect()]))
    expect(parseWiredLog(kb.log)).toEqual([0x13, 0x17])
    expect(kb.opened).toBe(false)
  })

  it('refuses values the keyboard has no meaning for', async () => {
    const kb = wiredKeyboard()
    installFakeHid(kb)
    const tab = await openTab()
    await done(tab.connect(ask))
    const bad = [
      () => tab.setLightingMode({ ...LIGHT, mode: 0x80 }),
      () => tab.setLightingMode({ ...LIGHT, mode: undefined as unknown as number }),
      () => tab.setLightingMode({ ...LIGHT, direction: 4 }),
      () => tab.setLightingMode({ ...LIGHT, r: 256 }),
      () => tab.setLightingMode({ ...LIGHT, brightness: NaN }),
      () => tab.setSleepTimer(4),
      () => tab.setSleepTimer(undefined as unknown as number),
      () => tab.syncTime(() => new Date(1970, 0, 1)),
      () => tab.sendLiveFrame(new Uint8Array(576)),
    ]
    for (const send of bad) await expect(done<unknown>(send())).rejects.toThrow(RangeError)
    expect(kb.log).toEqual([])
  })
})

describe('losing the keyboard', () => {
  it('stops at once when the cable is pulled, tells the page and drops the queue', async () => {
    const kb = wiredKeyboard()
    const { hid } = installFakeHid(kb)
    const tab = await openTab()
    await done(tab.connect(ask))
    const lost = vi.fn()
    tab.onConnectionLost(lost)
    kb.onSend = (_r, count) => {
      if (count === 2) hid.unplug(kb)
    }
    const first = tab.setLightingMode(LIGHT)
    const second = tab.setSleepTimer(1)
    const [a, b] = await done(Promise.allSettled([first, second]))
    expect(a.status).toBe('rejected')
    expect(String((b as PromiseRejectedResult).reason)).toMatch(/connection to the keyboard ended/)
    expect(kb.log).toHaveLength(2)
    expect(lost).toHaveBeenCalledExactlyOnceWith('unplugged')
    expect(tab.isConnected()).toBe(false)
  })

  it('does not call a change done when the cable is pulled during the last wait', async () => {
    const kb = wiredKeyboard()
    const { hid } = installFakeHid(kb)
    const tab = await openTab()
    await done(tab.connect(ask))
    kb.onRead = async () => {
      if (kb.reads === 2) hid.unplug(kb)
      return new Uint8Array(64)
    }
    await expect(done(tab.setLightingMode(LIGHT))).rejects.toThrow()
  })

  it('ignores other devices being unplugged', async () => {
    const kb = wiredKeyboard()
    const { hid } = installFakeHid(kb)
    const tab = await openTab()
    await done(tab.connect(ask))
    const lost = vi.fn()
    tab.onConnectionLost(lost)
    hid.unplug(dongleControl())
    expect(lost).not.toHaveBeenCalled()
    expect(tab.isConnected()).toBe(true)
  })

  it.each(['write', 'read'])('gives up when a %s never comes back', async (what) => {
    const kb = wiredKeyboard()
    installFakeHid(kb)
    const tab = await openTab()
    await done(tab.connect(ask))
    const lost = vi.fn()
    tab.onConnectionLost(lost)
    if (what === 'write') kb.onSend = (_r, n) => (n === 1 ? never() : undefined)
    else kb.onRead = never
    await expect(done(tab.setLightingMode(LIGHT))).rejects.toThrow(/stopped answering/)
    expect(lost).toHaveBeenCalledExactlyOnceWith('silent')
    expect(kb.log.length).toBeLessThanOrEqual(2)
    expect(kb.opened).toBe(false)
  })

  it('waits for a slow keyboard', async () => {
    const kb = wiredKeyboard()
    installFakeHid(kb)
    const tab = await openTab()
    await done(tab.connect(ask))
    // Linux gives up on a USB transfer after 5 s, so anything below is normal.
    kb.onSend = () => new Promise((resolve) => setTimeout(resolve, 4900))
    expect(await done(tab.setLightingMode(LIGHT))).toBe('confirmed')
    expect(parseWiredLog(kb.log)).toEqual([0x13])
  })

  it('can connect again afterwards, by cable or by dongle', async () => {
    const kb = wiredKeyboard()
    const { hid } = installFakeHid(kb)
    const tab = await openTab()
    await done(tab.connect(ask))
    hid.unplug(kb)
    const dongle = dongleControl()
    hid.picked = [dongle]
    await done(tab.connect(ask))
    expect(tab.isWirelessTransport()).toBe(true)
    await done(tab.setLightingMode(LIGHT))
    expect(kb.log).toEqual([])
    expect(dongle.log.map((r) => r.data[0])).toEqual([0x02, 0x05])
  })
})

describe('what the keyboard answered', () => {
  const zero = async () => new Uint8Array(64)
  const refused = async () => {
    const r = new Uint8Array(64)
    r.set([0x04, 0x02, 0, 0xff])
    return r
  }
  const noAnswer = async () => {
    throw new DOMException('Failed to receive the feature report.')
  }
  const refusedWithId = async () => {
    const r = new Uint8Array(65)
    r.set([0, 0x04, 0x02, 0, 0xff])
    return r
  }
  it.each([
    ['empty', zero],
    ['refused', refused],
    ['refused, report ID in front', refusedWithId],
    ['missing', noAnswer],
  ])('an %s answer over the cable is not called done', async (_name, onRead) => {
    const kb = wiredKeyboard()
    installFakeHid(kb)
    const tab = await openTab()
    await done(tab.connect(ask))
    kb.onRead = onRead
    expect(await done(tab.setLightingMode(LIGHT))).toBe('unconfirmed')
    kb.onRead = async () => new Uint8Array([4, 2, 0, 1])
    expect(await done(tab.setLightingMode(LIGHT))).toBe('confirmed')
  })

  it('notices a sleeping keyboard behind the dongle', async () => {
    const dongle = dongleControl()
    installFakeHid(dongle)
    const tab = await openTab()
    await done(tab.connect(ask))
    expect(await done(tab.setLightingMode(LIGHT))).toBe('confirmed')
    dongle.echoes = false
    expect(await done(tab.setLightingMode(LIGHT))).toBe('unconfirmed')
    expect(await done(tab.syncTime())).toBe('unconfirmed')
  })
})

describe('choosing the device', () => {
  it('uses the control channel, never the screen channel', async () => {
    const kb = wiredKeyboard()
    const screen = screenChannel()
    installFakeHid(screen, kb)
    const tab = await openTab()
    await done(tab.connect(ask))
    await done(tab.setLightingMode(LIGHT))
    expect(screen.log).toEqual([])
    expect(screen.opened).toBe(false)
    expect(kb.log).toHaveLength(4)
  })

  it.each([
    ['the 4096-byte screen channel', () => screenChannel()],
    ['a 32-byte QMK channel', () => new FakeDevice(0x8009, 'AK820', { page: 0xff60, output: 32 })],
    ['an unknown vendor page', () => new FakeDevice(0x8009, 'AK820', { page: 0xff67, output: 64 })],
    ['a control page with another report size', () => new FakeDevice(0x8009, 'AK820', { page: 0xff13, feature: 32 })],
    ['another vendor', () => new FakeDevice(0x8009, 'AK820', { page: 0xff13, feature: 64 }, 0x1234)],
  ])('sends nothing to %s', async (_name, make) => {
    const d = make()
    installFakeHid(d)
    const tab = await openTab()
    await expect(done(tab.connect(ask))).rejects.toThrow(/no usable control interface/)
    expect(d.log).toEqual([])
    expect(d.opened).toBe(false)
  })

  it('still supports wired units with the 64-byte 0xAA channel', async () => {
    const kb = vendorKeyboard()
    installFakeHid(kb)
    const tab = await openTab()
    await done(tab.connect(ask))
    expect(await done(tab.setLightingMode(LIGHT))).toBe('unconfirmed') // no ack from the fake
    expect(kb.log.map((r) => [r.kind, r.data.length, hex(r.data, 3)])).toEqual([['output', 64, 'aa 23 10']])
  })

  it('probes only the 32-byte channel of the dongle', async () => {
    const neighbour = dongleNeighbour()
    const control = dongleControl()
    const { hid } = installFakeHid(neighbour)
    hid.granted = [neighbour, control]
    const tab = await openTab()
    await done(tab.connect(ask))
    expect(neighbour.log).toEqual([])
    expect(control.log.map((r) => hex(r.data, 3))).toEqual(['02 00 00'])
  })

  it('asks first when the device does not call itself AK820', async () => {
    const other = wiredKeyboard('K81PRO', 0x800a)
    installFakeHid(other)
    const tab = await openTab()
    const confirmUnknown = vi.fn(async () => false)
    await expect(done(tab.connect({ confirmUnknown }))).rejects.toThrow(/Nothing was sent/)
    expect(confirmUnknown).toHaveBeenCalledExactlyOnceWith('K81PRO')
    expect(other.opened).toBe(false)
    expect(other.log).toEqual([])

    confirmUnknown.mockResolvedValue(true)
    await done(tab.connect({ confirmUnknown }))
    expect(tab.isConnected()).toBe(true)
  })

  it('does not ask for an AK820, also with the maker in front', async () => {
    installFakeHid(wiredKeyboard('SONiX AK820'))
    const tab = await openTab()
    await done(tab.connect(ask))
    expect(ask.confirmUnknown).not.toHaveBeenCalled()
  })

  it('tells a sleeping keyboard from a dongle that cannot be opened', async () => {
    const dongle = dongleControl()
    dongle.echoes = false
    installFakeHid(dongle)
    const tab = await openTab()
    await expect(done(tab.connect(ask))).rejects.toThrow(/press any key to wake it/)
    dongle.openError = new DOMException('Failed to open the device.', 'NotAllowedError')
    await expect(done(tab.connect(ask))).rejects.toThrow(/could not open it|may not open it/)
  })
})

describe('two tabs', () => {
  it('lets only one tab use the keyboard', async () => {
    const kb = wiredKeyboard()
    installFakeHid(kb)
    const one = await openTab()
    const two = await openTab()
    await done(one.connect(ask))
    expect(await two.isUsedByAnotherTab()).toBe(true)
    expect(await one.isUsedByAnotherTab()).toBe(false)
    await expect(done(two.connect(ask))).rejects.toThrow(/another tab/)

    await done(one.disconnect())
    await done(two.connect(ask))
    expect(two.isConnected()).toBe(true)
  })

  it('does not keep the lock after a cancelled or lost connection', async () => {
    const kb = wiredKeyboard()
    const { hid } = installFakeHid()
    const one = await openTab()
    const two = await openTab()
    await expect(done(one.connect(ask))).rejects.toThrow(/No device was chosen/)
    hid.picked = [kb]
    await done(two.connect(ask))
    hid.unplug(kb)
    await settle()
    const again = wiredKeyboard()
    hid.picked = [again]
    await done(one.connect(ask))
    expect(one.isConnected()).toBe(true)
  })
})
