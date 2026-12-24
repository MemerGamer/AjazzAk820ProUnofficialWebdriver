// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PRODUCT_IDS } from './vendor-protocol'
import { audioErrorMessage, UDEV_FILE, UDEV_RULES, unsupportedMessage } from './help'

afterEach(() => vi.restoreAllMocks())

describe('the Linux permission rule', () => {
  const name = UDEV_FILE.split('/').at(-1)!
  const file = readFileSync(`udev/${name}`, 'utf8')
  const readme = readFileSync('README.md', 'utf8')

  it('is read before systemd gives access to tagged devices (73)', () => {
    expect(Number.parseInt(name, 10)).toBeLessThan(73)
  })

  it('is the same on the page, in the file and in the README', () => {
    expect(file).toContain(UDEV_RULES)
    expect(readme).toContain(UDEV_RULES)
    expect(readme).toContain(UDEV_FILE)
  })

  it('covers every device the page can ask for', () => {
    for (const id of PRODUCT_IDS) {
      expect(UDEV_RULES).toContain(`"${id.toString(16).padStart(4, '0')}"`)
    }
  })
})

describe('unsupportedMessage', () => {
  const on = (userAgent: string, secure: boolean) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent)
    Object.defineProperty(window, 'isSecureContext', { value: secure, configurable: true })
    return unsupportedMessage()
  }
  it('gives the step that helps in each case', () => {
    expect(on('Mozilla/5.0 (Linux; Android 16) Chrome/140 Mobile', true)).toMatch(/on a computer/)
    expect(on('Mozilla/5.0 (X11; Linux x86_64) Chrome/140', false)).toMatch(/https:/)
    expect(on('Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Firefox/140.0', true)).toMatch(/Firefox and Safari/)
  })
})

describe('audioErrorMessage', () => {
  it('replaces the browser wording and keeps our own', () => {
    expect(audioErrorMessage(new DOMException('Permission denied', 'NotAllowedError'))).toMatch(/allow/i)
    expect(audioErrorMessage(new DOMException('Requested device not found', 'NotFoundError'))).toMatch(/choose another/)
    expect(audioErrorMessage(new Error('No audio track.'))).toBe('No audio track.')
  })
})
