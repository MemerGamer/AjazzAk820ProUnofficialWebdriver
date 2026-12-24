// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  dongleControl,
  type FakeDevice,
  hex,
  installFakeHid,
  parseWiredLog,
  wiredKeyboard,
} from '../test/fake-hid'
import type { AudioCapture } from '../lib/music-stream'
import { UDEV_FILE } from '../lib/help'

declare const jsdom: { window: Window } // set by the jsdom test environment

/** A sound source the test controls; the level changes on every frame. */
class FakeCapture {
  closed = false
  ended: () => void = () => {}
  private n = 0
  sampleRate = 48000
  analyser = {
    frequencyBinCount: 1024,
    getFloatFrequencyData: (out: Float32Array) => {
      out.fill(-40 - (this.n++ % 2) * 20)
    },
  } as unknown as AnalyserNode
  onEnded(cb: () => void) {
    this.ended = cb
  }
  close() {
    this.closed = true
  }
}

let captures: FakeCapture[] = []
let startCapture: () => Promise<AudioCapture>
vi.mock('../lib/music-stream', async (original) => ({
  ...(await original<typeof import('../lib/music-stream')>()),
  startAudioCapture: () => startCapture(),
}))

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
// Not getByRole: working out the accessible name of all 80 preview keys takes
// longer than the rest of the test.
const button = (name: RegExp) => {
  const found = [...document.querySelectorAll('button')].filter(
    (b) => !b.title && name.test(b.textContent?.trim() ?? ''),
  )
  if (found.length !== 1) throw new Error(`${found.length} buttons match ${name}`)
  return found[0]
}
const press = async (name: RegExp, ms = 1200) => {
  fireEvent.click(button(name))
  await pass(ms)
}

/** Load the page like a new visit: fresh modules, same browser storage. */
async function openPage(...picked: FakeDevice[]) {
  const { hid } = installFakeHid(...picked)
  vi.resetModules()
  const { Configurator } = await import('./Configurator')
  const view = render(<Configurator />)
  await pass(0)
  return { hid, view }
}

const commands = (d: FakeDevice) => d.log.map((r) => r.data[0])
const withoutClock = (d: FakeDevice) => commands(d).filter((c) => c !== 0x0c)

beforeEach(() => {
  vi.useFakeTimers()
  // Reduced motion: the preview paints once instead of on every frame.
  window.matchMedia = (() => ({ matches: true })) as unknown as typeof window.matchMedia
  // Newer Node versions have an empty `localStorage` of their own, which hides
  // the one of the test browser.
  vi.stubGlobal('localStorage', jsdom.window.localStorage)
  localStorage.clear()
  captures = []
  startCapture = async () => {
    const c = new FakeCapture()
    captures.push(c)
    return c
  }
})
afterEach(async () => {
  cleanup()
  await vi.runOnlyPendingTimersAsync()
  vi.useRealTimers()
})

describe('music mode over the cable', () => {
  it('stops without writing over the lighting saved in the keyboard', async () => {
    const kb = wiredKeyboard()
    await openPage(kb)
    await press(/^connect$/i)
    await press(/^music$/i)
    await press(/start music/i)
    await press(/stop music/i)
    expect(captures[0].closed).toBe(true)
    const sent = parseWiredLog(kb.log)
    expect(sent.length).toBeGreaterThan(3)
    expect(new Set(sent)).toEqual(new Set([0x20])) // live frames only, all complete
    screen.getByText(/goes back to its saved lighting by itself/)
    const count = kb.log.length
    await pass(3000)
    expect(kb.log).toHaveLength(count)
  })

  it('starts one stream however often Start is clicked', async () => {
    const kb = wiredKeyboard()
    await openPage(kb)
    await press(/^connect$/i)
    await press(/^music$/i)
    let grant = () => {}
    const granted = new Promise<void>((resolve) => (grant = resolve))
    const direct = startCapture
    startCapture = async () => {
      await granted
      return direct()
    }
    fireEvent.click(button(/start music/i))
    fireEvent.click(button(/start music/i))
    fireEvent.click(button(/start music/i))
    grant()
    await pass(500)
    expect(captures).toHaveLength(1)
    await press(/stop music/i)
    const count = kb.log.length
    await pass(2000)
    expect(kb.log).toHaveLength(count)
  })

  it('locks the other settings while it runs', async () => {
    await openPage(wiredKeyboard())
    await press(/^connect$/i)
    await press(/^music$/i)
    await press(/start music/i)
    for (const [tab, action] of [
      [/^lighting$/i, /apply lighting/i],
      [/^clock$/i, /sync to system time/i],
      [/^sleep$/i, /apply sleep timer/i],
    ]) {
      await press(tab)
      expect(button(action).disabled).toBe(true)
      screen.getByText(/music mode is running/i)
    }
  })

  it('stops when the sound source ends', async () => {
    await openPage(wiredKeyboard())
    await press(/^connect$/i)
    await press(/^music$/i)
    await press(/start music/i)
    captures[0].ended()
    await pass(500)
    screen.getByText(/sound source ended/)
    expect(captures[0].closed).toBe(true)
  })

  it('gives up when the keyboard keeps refusing frames', async () => {
    const kb = wiredKeyboard()
    await openPage(kb)
    await press(/^connect$/i)
    await press(/^music$/i)
    await press(/start music/i)
    let tries = 0
    kb.onSend = () => {
      tries++
      throw new DOMException('Failed to write the feature report.')
    }
    await pass(3000)
    screen.getByText(/music mode stopped: the keyboard did not accept/i)
    expect(tries).toBe(10)
    expect(captures[0].closed).toBe(true)
  })

  it('says so when the cable is pulled, and offers to restore after reconnecting', async () => {
    const kb = wiredKeyboard()
    const { hid } = await openPage(kb)
    await press(/^connect$/i)
    await press(/^music$/i)
    await press(/start music/i)
    act(() => hid.unplug(kb))
    await pass(1000)
    screen.getByText('Not connected')
    screen.getByText(/keyboard was disconnected/)
    screen.getByText(/music mode was cut off/i)
    expect(captures[0].closed).toBe(true)
    // This page never set the lighting, so it must not promise to restore it.
    screen.getByText(/which replaces your own/)
    expect(button(/send the lighting shown/i).disabled).toBe(true)

    const back = wiredKeyboard()
    hid.picked = [back]
    await press(/^connect$/i)
    await press(/send the lighting shown/i)
    expect(parseWiredLog(back.log)).toEqual([0x13])
    expect(screen.queryByText(/music mode was cut off/i)).toBeNull()
  })

  it('does not start when the cable was pulled during the audio prompt', async () => {
    const kb = wiredKeyboard()
    const { hid } = await openPage(kb)
    await press(/^connect$/i)
    await press(/^music$/i)
    let grant = () => {}
    const granted = new Promise<void>((resolve) => (grant = resolve))
    const direct = startCapture
    startCapture = async () => {
      await granted
      return direct()
    }
    fireEvent.click(button(/start music/i))
    await pass(100)
    act(() => hid.unplug(kb))
    grant()
    await pass(1000)
    expect(captures[0].closed).toBe(true)
    screen.getByText(/keyboard was disconnected/)
  })
})

describe('music mode over the dongle', () => {
  it('puts back the lighting that was applied, not the one being edited', async () => {
    const dongle = dongleControl()
    await openPage(dongle)
    await press(/^connect$/i)
    await press(/^lighting$/i)
    fireEvent.change(screen.getByLabelText('Effect'), { target: { value: 'Breath' } })
    await press(/apply lighting/i)
    fireEvent.change(screen.getByLabelText('Effect'), { target: { value: 'Ripples' } })
    await press(/^music$/i)
    await press(/start music/i)
    dongle.log = []
    await press(/stop music/i)
    const lights = dongle.log.filter((r) => r.data[0] === 0x05)
    expect(lights.map((r) => r.data[3])).toEqual([0x07])
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('asks instead of guessing when it never set the lighting', async () => {
    const dongle = dongleControl()
    await openPage(dongle)
    await press(/^connect$/i)
    await press(/^music$/i)
    await press(/start music/i)
    await press(/stop music/i)
    expect(withoutClock(dongle)).not.toContain(0x05)
    screen.getByText(/does not know what to put back/)
    await press(/send the lighting shown/i)
    expect(withoutClock(dongle)).toContain(0x05)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('restores before it disconnects', async () => {
    const dongle = dongleControl()
    await openPage(dongle)
    await press(/^connect$/i)
    await press(/^lighting$/i)
    await press(/apply lighting/i)
    await press(/^music$/i)
    await press(/start music/i)
    dongle.log = []
    await press(/disconnect/i)
    expect(withoutClock(dongle).at(-1)).toBe(0x05)
    expect(dongle.opened).toBe(false)
  })

  it('tells the user when a sleeping keyboard did not take the lighting', async () => {
    const dongle = dongleControl()
    await openPage(dongle)
    await press(/^connect$/i)
    dongle.echoes = false
    await press(/^lighting$/i)
    await press(/apply lighting/i)
    screen.getByText(/press a key to wake it/i)
  })
})

describe('after a crash or reload', () => {
  it('says that music mode was cut off, until the lighting is back', async () => {
    const { view } = await openPage(wiredKeyboard())
    await press(/^connect$/i)
    await press(/^lighting$/i)
    await press(/apply lighting/i)
    await press(/^music$/i)
    await press(/start music/i)
    view.unmount()
    expect(captures[0].closed).toBe(true) // the microphone is off again

    const kb = wiredKeyboard()
    const again = await openPage(kb)
    screen.getByText(/music mode was cut off/i)
    await press(/^connect$/i)
    await press(/restore lighting/i)
    expect(parseWiredLog(kb.log)).toEqual([0x13])
    again.view.unmount()

    await openPage(wiredKeyboard())
    expect(screen.queryByText(/music mode was cut off/i)).toBeNull()
  })

  it('says nothing after a normal stop', async () => {
    const { view } = await openPage(wiredKeyboard())
    await press(/^connect$/i)
    await press(/^music$/i)
    await press(/start music/i)
    await press(/stop music/i)
    view.unmount()
    await openPage(wiredKeyboard())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('survives damaged saved settings', async () => {
    localStorage.setItem('ak820:lighting', '{"mode":"Disco","color":"red","brightness":"9","speed":-1,"direction":7}')
    localStorage.setItem('ak820:sleep', '"2 hours"')
    const kb = wiredKeyboard()
    await openPage(kb)
    await press(/^connect$/i)
    await press(/^lighting$/i)
    await press(/apply lighting/i)
    expect(hex(kb.log[2].data, 16)).toBe('08 63 66 f1 00 00 00 00 01 05 03 03 00 00 55 aa')
    await press(/^sleep$/i)
    kb.log = []
    await press(/apply sleep timer/i)
    expect(kb.log[2].data[6]).toBe(2)
  })
})

describe('an unknown device', () => {
  it('is not touched until the user confirms it', async () => {
    const other = wiredKeyboard('K81PRO', 0x800a)
    await openPage(other)
    await press(/^connect$/i)
    screen.getByText(/calls itself “K81PRO”/)
    expect(other.opened).toBe(false)
    await press(/^cancel$/i)
    screen.getByText(/Nothing was sent to the device/)
    expect(other.log).toEqual([])
    await press(/^connect$/i)
    await press(/it is an ak820 pro/i)
    expect(other.opened).toBe(true)
  })
})

describe('sliders', () => {
  it('write to the keyboard only when Apply is clicked', async () => {
    const kb = wiredKeyboard()
    await openPage(kb)
    await press(/^connect$/i)
    await press(/^lighting$/i)
    for (const value of [1, 2, 3, 4]) {
      fireEvent.change(screen.getByLabelText(/brightness/i), { target: { value } })
    }
    await pass(2000)
    expect(kb.log).toEqual([])
    fireEvent.click(button(/apply lighting/i))
    fireEvent.click(button(/apply lighting/i))
    await pass(2000)
    expect(parseWiredLog(kb.log)).toEqual([0x13]) // a double click is one write
  })
})

describe('hourly clock sync', () => {
  const HOUR = 60 * 60 * 1000
  /** React renders after `pass`, so what the last tick started needs a moment. */
  const wait = async (ms: number) => {
    await pass(ms)
    await pass(900)
  }
  const clockWrites = (d: FakeDevice) => parseWiredLog(d.log).filter((c) => c === 0x28).length
  async function withAutoSync() {
    const kb = wiredKeyboard()
    const page = await openPage(kb)
    await press(/^connect$/i)
    await press(/^clock$/i)
    fireEvent.click(screen.getByLabelText(/every hour/i))
    await pass(1200)
    expect(clockWrites(kb)).toBe(1)
    return { kb, ...page }
  }

  it('goes on when another tab of the page is open', async () => {
    const { kb } = await withAutoSync()
    await press(/^lighting$/i)
    await pass(HOUR - 10_000)
    expect(clockWrites(kb)).toBe(1)
    await wait(15_000)
    expect(clockWrites(kb)).toBe(2)
    await wait(HOUR)
    expect(clockWrites(kb)).toBe(3)
  })

  it('catches up as soon as the computer wakes up', async () => {
    const { kb } = await withAutoSync()
    vi.setSystemTime(Date.now() + 8 * HOUR) // asleep: time passes, timers do not
    fireEvent(document, new Event('visibilitychange'))
    await pass(500)
    expect(clockWrites(kb)).toBe(2)
  })

  it('waits while music mode runs, then catches up', async () => {
    const { kb } = await withAutoSync()
    await press(/^music$/i)
    await press(/start music/i)
    vi.setSystemTime(Date.now() + 2 * HOUR)
    await wait(3000)
    const announced = kb.log.filter((r) => r.data[0] === 0x04 && r.data[1] === 0x28)
    expect(announced).toHaveLength(1)
    await press(/stop music/i)
    await wait(2000)
    expect(clockWrites(kb)).toBe(2)
  })

  it('sets the clock again after a reconnect', async () => {
    const { hid, kb } = await withAutoSync()
    act(() => hid.unplug(kb))
    await pass(1000)
    const back = wiredKeyboard()
    hid.picked = [back]
    await press(/^connect$/i)
    await wait(1000)
    expect(clockWrites(back)).toBe(1)
  })

  it('tries once an hour, not once a second, when the keyboard refuses', async () => {
    const { kb } = await withAutoSync()
    let tries = 0
    kb.onSend = () => {
      tries++
      throw new DOMException('Failed to write the feature report.')
    }
    await wait(HOUR)
    for (let s = 0; s < 60; s++) await pass(1000)
    expect(tries).toBe(1)
  })
})

describe('first use', () => {
  const browser = (userAgent: string) =>
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent)
  afterEach(() => vi.restoreAllMocks())
  const refused = () => {
    const kb = wiredKeyboard()
    kb.openError = new DOMException('Failed to open the device.', 'NotAllowedError')
    return kb
  }

  it('shows the permission steps when Linux refuses the keyboard', async () => {
    browser('Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0.0.0')
    const kb = refused()
    await openPage(kb)
    await press(/^connect$/i)
    screen.getByText(/on linux your user needs permission/i)
    expect(document.querySelector('pre')?.textContent).toContain(UDEV_FILE)
    kb.openError = null
    await press(/^connect$/i)
    expect(document.querySelector('pre')).toBeNull()
  })

  it.each([
    ['Windows', 'Windows NT 10.0; Win64; x64'],
    ['ChromeOS', 'X11; CrOS x86_64 16181.61.0'],
  ])('names the other program on %s', async (_name, system) => {
    browser(`Mozilla/5.0 (${system}) Chrome/140.0.0.0`)
    await openPage(refused())
    await press(/^connect$/i)
    screen.getByText(/close the official ajazz software/i)
    expect(document.querySelector('pre')).toBeNull()
  })

  it('says what to do when nothing was chosen', async () => {
    await openPage()
    await press(/^connect$/i)
    screen.getByText(/if the list is empty, use a usb-c data cable/i)
  })

  it('explains a browser that blocks the device list', async () => {
    const { hid } = await openPage()
    hid.requestDevice = async () => {
      throw new DOMException('Access to the feature "hid" is disallowed by permissions policy.', 'SecurityError')
    }
    await press(/^connect$/i)
    screen.getByText(/does not let this page use the keyboard/i)
  })
})
