/** Turns browser errors into a message with the next step. */

/** Same text as `udev/70-ajazz-ak820pro.rules`; a test compares them. */
export const UDEV_RULES = ['8009', '800a', 'fdfd']
  .map(
    (pid) =>
      `KERNEL=="hidraw*", ATTRS{idVendor}=="0c45", ATTRS{idProduct}=="${pid}", MODE="0660", GROUP="input", TAG+="uaccess"`,
  )
  .join('\n')

/** The number matters: systemd's 73-seat-late.rules acts on the uaccess tag. */
export const UDEV_FILE = '/etc/udev/rules.d/70-ajazz-ak820pro.rules'

export const UDEV_COMMANDS = `sudo tee ${UDEV_FILE} <<'EOF'
${UDEV_RULES}
EOF
sudo udevadm control --reload-rules
sudo udevadm trigger`

export type ConnectProblem = 'cancelled' | 'open-failed' | 'blocked'

/** A failed connection that the page explains in more detail. */
export class ConnectError extends Error {
  constructor(
    readonly problem: ConnectProblem,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

// Not ChromeOS: it has no terminal in which the permission steps would work.
const isLinux = () => /linux/i.test(navigator.userAgent) && !isPhone()

const isPhone = () => /android|iphone|ipad|mobile/i.test(navigator.userAgent)

export const cancelledError = () =>
  new ConnectError(
    'cancelled',
    'No device was chosen. Click Connect and pick the keyboard or its 2.4 GHz dongle. If the list is empty, use a USB-C data cable and set the switch on the keyboard to USB, or plug in the dongle and set it to 2.4G. Bluetooth does not work here.',
  )

export const blockedError = (cause: unknown) =>
  new ConnectError(
    'blocked',
    'The browser does not let this page use the keyboard. Open the page in its own tab. If this is a work or school computer, its administrator may have blocked HID devices.',
    { cause },
  )

export const openFailedError = (cause: unknown) =>
  new ConnectError(
    'open-failed',
    isLinux()
      ? 'The browser found the keyboard but may not open it. On Linux your user needs permission first. Follow the steps under "Give your user access to the keyboard".'
      : 'The browser found the keyboard but could not open it. Another program probably has it open: close the official Ajazz software and similar tools, unplug the keyboard, plug it back in and click Connect again.',
    { cause },
  )

export const needsLinuxPermission = (err: unknown) =>
  err instanceof ConnectError && err.problem === 'open-failed' && isLinux()

/** Why there is no WebHID here, and what to do. */
export function unsupportedMessage(): string {
  if (isPhone()) {
    return 'Phones and tablets cannot connect to the keyboard from a web page. Open this page in Chrome or Edge on a computer.'
  }
  if (!window.isSecureContext) {
    return 'The browser only allows this on a secure page. Open this page with https:// at the start of the address.'
  }
  return 'This browser cannot connect to the keyboard, because it has no WebHID. Firefox and Safari do not have it. Open this page in Chrome, Edge or another Chromium-based browser on a computer.'
}

/** Messages for the microphone and screen-sharing prompts. */
export function audioErrorMessage(err: unknown): string {
  const { name, message } = (err ?? {}) as { name?: string; message?: string }
  switch (name) {
    case 'NotAllowedError':
      return 'The browser was not allowed to listen. Start again and allow it. If no question appears, click the icon next to the address, allow the microphone, and check that your system lets the browser use it.'
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'That sound source was not found. Plug it in or choose another one under "Listen to".'
    case 'NotReadableError':
      return 'That sound source could not be opened. Another program may be using it; close that program or choose another source.'
    default:
      return message || String(err)
  }
}
