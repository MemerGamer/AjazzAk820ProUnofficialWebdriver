// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installFakeHid } from '../test/fake-hid'
import { DEFAULT_ANALYZER_CONFIG } from '../lib/music-engine'
import { Route as Root } from '../routes/__root'
import { Route as Home } from '../routes/index'
import { Configurator } from './Configurator'
import { KeyboardPreview } from './KeyboardPreview'
import { NotFound } from './NotFound'

declare const jsdom: { window: Window } // set by the jsdom test environment

let reduced = true
beforeEach(() => {
  reduced = true
  window.matchMedia = (() => ({ matches: reduced })) as unknown as typeof window.matchMedia
  vi.stubGlobal('localStorage', jsdom.window.localStorage)
  localStorage.clear()
  installFakeHid()
})
afterEach(cleanup)

type Head = { meta: Array<Record<string, string>>; links?: Array<Record<string, string>> }
const head = (route: unknown) =>
  (route as { options: { head: () => Head } }).options.head()

describe('what other sites and search engines see', () => {
  const { meta, links } = head(Home)
  const content = (key: string) =>
    meta.find((m) => m.property === key || m.name === key)?.content

  it('has a title, a description and one address', () => {
    expect(meta.some((m) => m.title)).toBe(true)
    expect(content('description')?.length).toBeLessThanOrEqual(160)
    expect(links).toEqual([{ rel: 'canonical', href: content('og:url') }])
  })

  it('has a share picture of the promised size', () => {
    const url = new URL(content('og:image')!)
    expect(url.protocol).toBe('https:')
    const png = readFileSync(`public${url.pathname}`)
    expect(png.readUInt32BE(16)).toBe(Number(content('og:image:width')))
    expect(png.readUInt32BE(20)).toBe(Number(content('og:image:height')))
  })

  it('names the installed app and finds its icons', () => {
    const manifest = JSON.parse(readFileSync('public/manifest.json', 'utf8'))
    expect(manifest.name).toMatch(/AK820/)
    for (const icon of manifest.icons) expect(existsSync(`public/${icon.src}`)).toBe(true)
    const linked = head(Root).links!.filter((l) => l.href.startsWith('/') && l.rel !== 'stylesheet')
    for (const l of linked) expect(existsSync(`public${l.href}`)).toBe(true)
  })
})

it('has a 404 page with a way back', () => {
  expect((Root as unknown as { options: { notFoundComponent: unknown } }).options.notFoundComponent).toBe(NotFound)
  render(<NotFound />)
  screen.getByRole('heading', { name: 'Page not found' })
  expect(screen.getByRole('link').getAttribute('href')).toBe('/')
})

describe('keyboard and screen reader use', () => {
  it('moves between the tabs with the arrow keys', () => {
    render(<Configurator />)
    const selected = () => screen.getByRole('tab', { selected: true })
    expect(screen.getAllByRole('tab').filter((t) => t.tabIndex === 0)).toEqual([selected()])
    const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key })
    selected().focus()
    for (const [key, name] of [
      ['ArrowLeft', 'Sleep'],
      ['ArrowRight', 'Clock'],
      ['End', 'Sleep'],
      ['Home', 'Clock'],
      ['ArrowRight', 'Lighting'],
    ]) {
      press(key)
      expect(selected().textContent).toBe(name)
      expect(document.activeElement).toBe(selected())
      screen.getByRole('tabpanel', { name })
    }
  })

  it('shows the preview as one picture, not as 80 buttons', () => {
    render(<Configurator />)
    screen.getByRole('img', { name: /preview of the keyboard/i })
    const buttons = screen.getAllByRole('button').map((b) => b.textContent?.trim())
    // "Calibrate" is only in development builds.
    expect(buttons.filter((b) => b !== 'Calibrate')).toEqual(['Connect', 'Sync to system time'])
  })

  it('reads out results in a status line that is there from the start', async () => {
    render(<Configurator />)
    const status = screen.getByRole('status')
    expect(status.textContent).toBe('')
    await act(async () => void fireEvent.click(screen.getByText('Connect')))
    expect(screen.getByRole('status')).toBe(status)
    expect(status.textContent).toMatch(/no device was chosen/i)
  })
})

describe('movement and flashing', () => {
  const lighting = {
    mode: 'Static',
    color: '#ff0000',
    rainbow: false,
    brightness: 5,
    speed: 3,
    direction: 'Right',
  } as const

  it('keeps the still preview in step with the settings', () => {
    const frames = vi.spyOn(window, 'requestAnimationFrame')
    const now = new Date()
    const { rerender } = render(<KeyboardPreview lighting={lighting} now={now} />)
    const colour = () => screen.getByTitle('Q').style.background
    expect(colour()).toMatch(/^rgba\(255, 0, 0/)
    frames.mockClear()
    rerender(<KeyboardPreview lighting={{ ...lighting, color: '#0000ff' }} now={now} />)
    expect(colour()).toMatch(/^rgba\(0, 0, 255/)
    expect(frames).not.toHaveBeenCalled()
  })

  it('allows at most three beat flashes a second', () => {
    expect(DEFAULT_ANALYZER_CONFIG.beatMinGapMs).toBeGreaterThanOrEqual(334)
  })

  it.each([true, false])('warns about flashing; beat pulse with reduced motion %s', (value) => {
    reduced = value
    render(<Configurator />)
    fireEvent.click(screen.getByRole('tab', { name: 'Music' }))
    screen.getByText(/lights can flash quickly/)
    expect(screen.getByLabelText<HTMLInputElement>(/beat pulse/i).checked).toBe(!value)
  })
})
