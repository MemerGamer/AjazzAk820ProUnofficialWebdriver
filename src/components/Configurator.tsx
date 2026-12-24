import { useEffect, useRef, useState } from 'react'
import {
  AudioLines,
  Clock,
  Keyboard,
  Lightbulb,
  Moon,
  Plug,
  PlugZap,
  RefreshCw,
  Square,
} from 'lucide-react'
import {
  connect,
  disconnect,
  isConnected,
  isUsedByAnotherTab,
  isWebHIDSupported,
  isWirelessTransport,
  onConnectionLost,
  sendLiveFrame,
  sendMusicSpectrum,
  setLightingMode,
  setSleepTimer,
  streamTime,
  supportsClockAndSleep,
  syncTime,
  type SendResult,
} from '../lib/device'
import {
  Directions,
  LightingModes,
  SleepTimers,
  hexToRgb,
  type DirectionName,
  type LightingModeName,
  type SleepTimerName,
} from '../lib/protocol'
import { EFFECT_DESCRIPTIONS } from '../lib/effects'
import {
  loadAppliedLighting,
  markMusicRunning,
  saveAppliedLighting,
  useLighting,
  useSleepTimer,
  wasMusicInterrupted,
  type LightingState,
} from '../lib/use-lighting'
import {
  createSpectrumBands,
  DONGLE_MUSIC_STYLES,
  HOST_MUSIC_STYLES,
  listAudioInputs,
  MUSIC_FRAME_INTERVAL_MS,
  startAudioCapture,
  startMusicLoop,
  type AudioCapture,
  type AudioSource,
} from '../lib/music-stream'
import { buildMusicKeys, createMusicAnalyzer, type HostStyle } from '../lib/music-engine'
import { getKeys } from '../lib/keyboard-layout'
import { type ClockSync, clockSyncAt, isClockSyncDue } from '../lib/clock-sync'
import {
  audioErrorMessage,
  needsLinuxPermission,
  UDEV_COMMANDS,
  unsupportedMessage,
} from '../lib/help'
import { packLiveColors } from '../lib/music-protocol'
import { KeyboardPreview } from './KeyboardPreview'

// Key geometry for the wired per-key equalizer (pure, deterministic).
const MUSIC_KEYS = buildMusicKeys(getKeys())

type TabId = 'clock' | 'lighting' | 'music' | 'sleep'
type Status = {
  kind: 'idle' | 'busy' | 'ok' | 'warn' | 'error'
  message: string
}
type MusicState = 'off' | 'starting' | 'on'
type RunResult = SendResult | 'failed'
type RunFn = (
  message: string,
  fn: () => Promise<SendResult | void>,
) => Promise<RunResult>

const errorText = (err: unknown) =>
  (err as { message?: string } | null)?.message || String(err)

/** Everything the Music tab needs to start a session. */
type MusicStartOptions = {
  source: AudioSource
  /** Chosen input device id (source `device` only). */
  deviceId?: string
  style: string
  /** AGC gain bias (the Sensitivity slider), 1 = neutral. */
  sensitivity: number
  /** Flash/boost on detected beats. */
  beatPulse: boolean
}

const TABS: { id: TabId; label: string; icon: typeof Clock }[] = [
  { id: 'clock', label: 'Clock', icon: Clock },
  { id: 'lighting', label: 'Lighting', icon: Lightbulb },
  { id: 'music', label: 'Music', icon: AudioLines },
  { id: 'sleep', label: 'Sleep', icon: Moon },
]

export function Configurator() {
  const [supported, setSupported] = useState(true)
  const [connected, setConnected] = useState(false)
  const [deviceName, setDeviceName] = useState('')
  const [wireless, setWireless] = useState(false)
  const [usbOnly, setUsbOnly] = useState(false)
  const [tab, setTab] = useState<TabId>('clock')
  const [status, setStatus] = useState<Status>({ kind: 'idle', message: '' })
  const [now, setNow] = useState(() => new Date())

  const { lighting, setLighting } = useLighting()
  const [sleep, setSleep] = useSleepTimer()

  // A picked device that doesn't call itself AK820, waiting for a decision.
  const [unknownDevice, setUnknownDevice] = useState<{
    name: string
    decide: (connect: boolean) => void
  } | null>(null)

  // --- Music mode state (opt-in; see MusicPanel) ---
  const [music, setMusic] = useState<MusicState>('off')
  const audioRef = useRef<AudioCapture | null>(null)
  const stopLoopRef = useRef<(() => void) | null>(null)
  // Counts up on every start and stop, so a start that is still waiting for
  // the audio prompt notices that it is no longer wanted.
  const musicSession = useRef(0)
  /** Why the lighting may still be wrong after music mode, if it may. */
  const [restoreNotice, setRestoreNotice] = useState<RestoreReason | null>(null)
  const lostRef = useRef(false)

  const [linuxHelp, setLinuxHelp] = useState(false)

  // --- Hourly clock sync over the cable ---
  const [autoSync, setAutoSync] = useState(false)
  const lastSync = useRef<ClockSync | null>(null)

  /** Stop the music loop and close the audio stream (no device I/O). */
  function haltMusic() {
    musicSession.current++
    stopLoopRef.current?.()
    stopLoopRef.current = null
    audioRef.current?.close()
    audioRef.current = null
    setMusic('off')
  }

  async function handleMusicStart(opts: MusicStartOptions) {
    haltMusic()
    const session = musicSession.current
    setMusic('starting')
    setStatus({ kind: 'busy', message: 'Starting music mode — approve the audio prompt…' })
    try {
      const capture = await startAudioCapture(opts.source, opts.deviceId)
      if (session !== musicSession.current || !isConnected()) {
        capture.close()
        return
      }
      audioRef.current = capture
      capture.onEnded(() => void stopMusic('The sound source ended, so music mode stopped.'))
      // The pure analyzer does gating, AGC, tilt compensation, asymmetric
      // smoothing and beat detection (see music-engine.ts + README).
      const analyzer = createMusicAnalyzer({
        sampleRate: capture.sampleRate,
        sensitivity: opts.sensitivity,
        beatEnabled: opts.beatPulse,
      })
      markMusicRunning(true)
      setRestoreNotice(null)
      stopLoopRef.current = startMusicLoop({
        transport: isWirelessTransport() ? 'wireless' : 'legacy',
        keys: MUSIC_KEYS,
        hostStyle: opts.style as HostStyle,
        baseColor: hexToRgb(lighting.color),
        dongleStyle: Number(opts.style),
        getBands: createSpectrumBands(capture.analyser, analyzer),
        sendWired: (colors) => sendLiveFrame(packLiveColors(colors)),
        sendDongle: sendMusicSpectrum,
        onFailed: (err) =>
          void stopMusic(`Music mode stopped: ${errorText(err)}`),
      })
      setMusic('on')
      setStatus({
        kind: 'ok',
        message: `Music mode running (${MUSIC_FRAME_INTERVAL_MS} ms per frame).`,
      })
    } catch (err) {
      if (session !== musicSession.current) return
      haltMusic()
      setStatus({ kind: 'error', message: audioErrorMessage(err) })
    }
  }

  /** Send a lighting state and remember it as what the keyboard now has. */
  async function applyLighting(state: LightingState): Promise<SendResult> {
    const [r, g, b] = hexToRgb(state.color)
    const result = await setLightingMode({
      mode: LightingModes[state.mode],
      r,
      g,
      b,
      rainbow: state.rainbow,
      brightness: state.brightness,
      speed: state.speed,
      direction: Directions[state.direction],
    })
    saveAppliedLighting(state)
    if (result === 'confirmed') {
      markMusicRunning(false)
      setRestoreNotice(null)
    }
    return result
  }

  async function stopMusic(why = 'Music mode stopped.') {
    haltMusic()
    if (!isConnected()) return // the lost-connection handler reports this
    if (!isWirelessTransport()) {
      // Live frames are not saved, so the keyboard returns to its own effect.
      // Writing here would replace that effect with whatever the page shows.
      markMusicRunning(false)
      setStatus({
        kind: 'ok',
        message: `${why} The keyboard goes back to its saved lighting by itself. If it does not, press Apply lighting on the Lighting tab.`,
      })
      return
    }
    const applied = loadAppliedLighting()
    if (!applied) {
      markMusicRunning(false)
      setRestoreNotice('unknown')
      setStatus({ kind: 'ok', message: why })
      return
    }
    const result = await run('Restoring lighting', () => applyLighting(applied))
    if (result !== 'confirmed') setRestoreNotice('failed')
  }

  // The page was closed or reloaded, or crashed, while music mode was running.
  useEffect(() => {
    if (!wasMusicInterrupted()) return
    let alive = true
    void isUsedByAnotherTab().then((running) => {
      if (alive && !running) setRestoreNotice('interrupted')
    })
    return () => {
      alive = false
    }
  }, [])

  // Leaving the page must not leave the microphone or the loop running.
  useEffect(
    () => () => {
      stopLoopRef.current?.()
      audioRef.current?.close()
    },
    [],
  )

  // WebHID is browser-only; check after mount to stay SSR-safe.
  useEffect(() => {
    setSupported(isWebHIDSupported())
  }, [])

  // Shared clock tick for the preview's TFT and the Clock tab.
  useEffect(() => {
    const tick = () => setNow(new Date())
    const t = setInterval(tick, 1000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      clearInterval(t)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [])

  const busy = status.kind === 'busy'

  // The official driver streams the time to the keyboard once per second over
  // the 2.4 GHz dongle; the screen's clock is host-driven on that link.
  useEffect(() => {
    if (!connected || !wireless) return
    let sending = false
    const send = () => {
      if (sending) return
      sending = true
      streamTime()
        .catch(() => {})
        .finally(() => {
          sending = false
        })
    }
    send()
    const t = setInterval(send, 1000)
    return () => clearInterval(t)
  }, [connected, wireless])

  const run: RunFn = async (message, fn) => {
    lostRef.current = false
    setStatus({ kind: 'busy', message })
    try {
      const result = await fn()
      if (result === 'unconfirmed') {
        setStatus({
          kind: 'warn',
          message: isWirelessTransport()
            ? `${message}: sent, but the keyboard did not answer. Press a key to wake it, check that its switch is on 2.4G, then try again.`
            : `${message}: sent, but the keyboard did not confirm it. If nothing changed, wait a few seconds and try again.`,
        })
        return result
      }
      setStatus({ kind: 'ok', message: `${message} — done.` })
      return 'confirmed'
    } catch (err) {
      // When the connection was lost, that message is already on the page.
      if (!lostRef.current) setStatus({ kind: 'error', message: errorText(err) })
      setLinuxHelp(needsLinuxPermission(err))
      return 'failed'
    }
  }

  function syncClock(message: string) {
    lastSync.current = clockSyncAt(new Date())
    return run(message, () => syncTime())
  }

  async function handleConnect() {
    setLinuxHelp(false)
    await run('Connecting', async () => {
      const dev = await connect({
        confirmUnknown: (name) =>
          new Promise<boolean>((resolve) => {
            setUnknownDevice({
              name,
              decide: (ok) => {
                setUnknownDevice(null)
                resolve(ok)
              },
            })
          }),
      })
      setConnected(true)
      setDeviceName(dev.productName || 'Ajazz AK820 Pro')
      setWireless(isWirelessTransport())
      setUsbOnly(!supportsClockAndSleep())
    })
  }

  function showDisconnected() {
    lastSync.current = null
    setConnected(false)
    setDeviceName('')
    setWireless(false)
    setUsbOnly(false)
  }

  async function handleDisconnect() {
    if (music === 'on') await stopMusic()
    else haltMusic()
    try {
      await disconnect()
      setStatus({ kind: 'idle', message: '' })
    } catch (err) {
      setStatus({ kind: 'error', message: errorText(err) })
    }
    showDisconnected()
  }

  // The keyboard disappeared (cable pulled, dongle removed) or went silent.
  useEffect(
    () =>
      onConnectionLost((reason) => {
        lostRef.current = true
        const wasPlaying = stopLoopRef.current !== null
        haltMusic()
        showDisconnected()
        if (wasPlaying) setRestoreNotice('interrupted')
        setStatus({
          kind: 'error',
          message:
            reason === 'unplugged'
              ? 'The keyboard was disconnected. Plug the cable or the dongle back in and click Connect.'
              : 'The keyboard stopped answering, so the connection was closed. Unplug it, plug it back in and click Connect.',
        })
      }),
    [],
  )

  const locked = !connected || busy || music !== 'off'

  // Over the dongle the time is streamed instead (see above). `now` ticks once
  // a second, and at once when a sleeping tab or computer wakes up.
  useEffect(() => {
    if (!autoSync || locked || usbOnly || wireless) return
    if (isClockSyncDue(lastSync.current, now)) void syncClock('Auto-syncing clock')
    // `syncClock` is new on every render, and `now` already changes each second.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoSync, locked, usbOnly, wireless, now])

  /** Arrow keys, Home and End move between the tabs. */
  function handleTabKey(e: React.KeyboardEvent) {
    const from = TABS.findIndex((t) => t.id === tab)
    const to = {
      ArrowLeft: from - 1,
      ArrowRight: from + 1,
      Home: 0,
      End: TABS.length - 1,
    }[e.key]
    if (to === undefined) return
    e.preventDefault()
    const next = TABS[(to + TABS.length) % TABS.length].id
    setTab(next)
    document.getElementById(`tab-${next}`)?.focus()
  }

  return (
    <div className="mx-auto max-w-2xl px-4 py-10">
      <header className="mb-6 flex items-center gap-3">
        <Keyboard className="h-8 w-8 text-indigo-400" />
        <div>
          <h1 className="text-2xl font-bold text-slate-100">Ajazz AK820 Pro</h1>
          <p className="text-sm text-slate-400">
            Unofficial WebHID configurator
          </p>
        </div>
      </header>

      {!supported && <UnsupportedNotice />}

      <KeyboardPreview lighting={lighting} now={now} />
      <EffectSummary lighting={lighting} />

      <div className="mt-6">
        <ConnectionBar
          supported={supported}
          connected={connected}
          deviceName={deviceName}
          wireless={wireless}
          busy={busy}
          onConnect={handleConnect}
          onDisconnect={handleDisconnect}
        />
      </div>

      {linuxHelp && !connected && <LinuxHelp />}

      {unknownDevice && (
        <UnknownDeviceNotice
          name={unknownDevice.name}
          onDecide={unknownDevice.decide}
        />
      )}

      {restoreNotice && music === 'off' && (
        <RestoreNotice
          reason={restoreNotice}
          known={loadAppliedLighting() !== null}
          connected={connected}
          disabled={locked}
          onRestore={() =>
            void run('Restoring lighting', () =>
              applyLighting(loadAppliedLighting() ?? lighting),
            )
          }
          onDismiss={() => {
            markMusicRunning(false)
            setRestoreNotice(null)
          }}
        />
      )}

      {connected && wireless && (
        <div className="mt-3 rounded-lg border border-emerald-600/40 bg-emerald-950/30 px-4 py-2 text-xs text-emerald-200">
          2.4 GHz dongle connected — lighting, clock sync and the sleep timer
          all work wirelessly.
        </div>
      )}

      <div
        role="tablist"
        aria-label="Settings"
        onKeyDown={handleTabKey}
        className="mt-6 flex gap-1 rounded-lg bg-slate-800/60 p-1"
      >
        {TABS.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            id={`tab-${id}`}
            type="button"
            role="tab"
            aria-selected={tab === id}
            aria-controls="settings-panel"
            tabIndex={tab === id ? 0 : -1}
            onClick={() => setTab(id)}
            className={`flex min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-md px-1 py-2 sm:flex-row sm:gap-2 sm:px-3 text-sm font-medium transition ${
              tab === id
                ? 'bg-indigo-600 text-white'
                : 'text-slate-300 hover:bg-slate-700/60'
            }`}
          >
            <Icon className="h-4 w-4" />
            {label}
          </button>
        ))}
      </div>

      <section
        id="settings-panel"
        role="tabpanel"
        aria-labelledby={`tab-${tab}`}
        className="mt-4 rounded-xl border border-slate-700 bg-slate-800/40 p-6">
        {tab === 'clock' && (
          <ClockPanel
            disabled={locked}
            usbOnly={usbOnly}
            wireless={wireless}
            auto={autoSync}
            setAuto={setAutoSync}
            onSync={() => void syncClock('Syncing clock')}
            now={now}
          />
        )}
        {tab === 'lighting' && (
          <LightingPanel
            disabled={locked}
            onApply={() =>
              void run('Applying lighting', () => applyLighting(lighting))
            }
            lighting={lighting}
            setLighting={setLighting}
          />
        )}
        {tab === 'music' && (
          <MusicPanel
            connected={connected}
            wireless={wireless}
            usbOnly={usbOnly}
            state={music}
            busy={busy}
            baseColor={lighting.color}
            onStart={handleMusicStart}
            onStop={() => void stopMusic()}
          />
        )}
        {tab === 'sleep' && (
          <SleepPanel
            disabled={locked}
            usbOnly={usbOnly}
            run={run}
            value={sleep}
            onChange={setSleep}
          />
        )}
      </section>

      {music === 'on' && tab !== 'music' && (
        <p className="mt-4 text-center text-xs text-amber-300">
          Music mode is running. Stop it on the Music tab to change other
          settings.
        </p>
      )}

      <StatusLine status={status} />

      <p className="mt-6 text-center text-xs text-slate-400">
        Works over USB-C and the 2.4 GHz dongle. Requires a Chromium-based
        browser. The preview shows what will be sent — the keyboard can&apos;t
        report its own state back.
      </p>
    </div>
  )
}

function EffectSummary({ lighting }: { lighting: LightingState }) {
  return (
    <div className="mt-3 text-center">
      <div className="flex flex-wrap items-center justify-center gap-2 text-sm text-slate-300">
        <span className="font-semibold text-slate-100">{lighting.mode}</span>
        <span className="text-slate-600">·</span>
        {lighting.rainbow ? (
          <span>rainbow</span>
        ) : (
          <span className="inline-flex items-center gap-1.5">
            colour
            <span
              className="inline-block h-3 w-3 rounded-full border border-slate-600"
              style={{ background: lighting.color }}
            />
          </span>
        )}
        <span className="text-slate-600">·</span>
        <span>brightness {lighting.brightness}/5</span>
      </div>
      <p className="mt-1 text-xs text-slate-400">
        {EFFECT_DESCRIPTIONS[lighting.mode]}
      </p>
    </div>
  )
}

function UnsupportedNotice() {
  return (
    <div className="mb-6 rounded-lg border border-amber-600/50 bg-amber-950/40 px-4 py-3 text-sm text-amber-200">
      {unsupportedMessage()}
    </div>
  )
}

function LinuxHelp() {
  return (
    <div className="mt-3 rounded-lg border border-slate-600 bg-slate-800/60 px-4 py-3 text-sm text-slate-200">
      <p className="font-medium">Give your user access to the keyboard</p>
      <ol className="mt-2 list-decimal space-y-2 pl-5">
        <li>
          Run this in a terminal:
          <pre
            tabIndex={0} // so that the keyboard can scroll it
            className="mt-1 overflow-x-auto rounded bg-slate-950 p-2 text-[11px] leading-relaxed text-slate-300"
          >
            {UDEV_COMMANDS}
          </pre>
        </li>
        <li>Unplug the keyboard or the dongle and plug it back in.</li>
        <li>Click Connect again.</li>
      </ol>
    </div>
  )
}

type RestoreReason = 'interrupted' | 'failed' | 'unknown'

const RESTORE_TEXT: Record<RestoreReason, string> = {
  interrupted:
    'Music mode was cut off (the page was closed or reloaded, or the connection was lost), so this page could not put your lighting back. Over the cable the keyboard normally returns to its saved lighting by itself; over 2.4 GHz it may not.',
  failed:
    'Music mode stopped, but the keyboard did not confirm that it took your lighting back.',
  unknown:
    'Music mode stopped. This page has never set the lighting of your keyboard, so it does not know what to put back. If the keyboard does not return to its own lighting, send the one shown above.',
}

function RestoreNotice({
  reason,
  known,
  connected,
  disabled,
  onRestore,
  onDismiss,
}: {
  reason: RestoreReason
  /** False when this page never set the lighting, so it has none to put back. */
  known: boolean
  connected: boolean
  disabled: boolean
  onRestore: () => void
  onDismiss: () => void
}) {
  return (
    <div
      role="alert"
      className="mt-3 rounded-lg border border-amber-600/50 bg-amber-950/40 px-4 py-3 text-sm text-amber-200"
    >
      <p>{RESTORE_TEXT[reason]}</p>
      {!known && reason !== 'unknown' && (
        <p className="mt-1">
          This page has never set the lighting of your keyboard. It can only
          send the lighting shown above, which replaces your own.
        </p>
      )}
      {!connected && (
        <p className="mt-1">Connect the keyboard to send the lighting again.</p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={onRestore}
          disabled={disabled}
          className="rounded-md bg-amber-700 px-3 py-2 font-medium text-white transition hover:bg-amber-800 disabled:opacity-50"
        >
          {known ? 'Restore lighting' : 'Send the lighting shown'}
        </button>
        <button
          type="button"
          onClick={onDismiss}
          className="rounded-md bg-slate-700 px-3 py-2 font-medium text-slate-100 transition hover:bg-slate-600"
        >
          My lighting is fine
        </button>
      </div>
    </div>
  )
}

function UnknownDeviceNotice({
  name,
  onDecide,
}: {
  name: string
  onDecide: (connect: boolean) => void
}) {
  return (
    <div
      role="alert"
      className="mt-3 rounded-lg border border-amber-600/50 bg-amber-950/40 px-4 py-3 text-sm text-amber-200"
    >
      <p>
        {name
          ? `This device calls itself \u201c${name}\u201d, not AK820.`
          : 'This device does not say what it is.'}{' '}
        Other keyboards use the same USB numbers, and these commands could
        change their settings in unexpected ways. Continue only if this is an
        Ajazz AK820 Pro. Nothing has been sent yet.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => onDecide(false)}
          className="rounded-md bg-slate-700 px-3 py-2 font-medium text-slate-100 transition hover:bg-slate-600"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => onDecide(true)}
          className="rounded-md bg-amber-700 px-3 py-2 font-medium text-white transition hover:bg-amber-800"
        >
          It is an AK820 Pro, connect
        </button>
      </div>
    </div>
  )
}

function ConnectionBar({
  supported,
  connected,
  deviceName,
  wireless,
  busy,
  onConnect,
  onDisconnect,
}: {
  supported: boolean
  connected: boolean
  deviceName: string
  wireless: boolean
  busy: boolean
  onConnect: () => void
  onDisconnect: () => void
}) {
  return (
    <div className="flex items-center justify-between rounded-lg border border-slate-700 bg-slate-800/40 px-4 py-3">
      <div className="flex items-center gap-2 text-sm">
        <span
          className={`h-2.5 w-2.5 rounded-full ${
            connected ? 'bg-emerald-400' : 'bg-slate-500'
          }`}
        />
        <span className="text-slate-300">
          {connected ? deviceName : 'Not connected'}
        </span>
        {connected && wireless && (
          <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-300">
            2.4 GHz
          </span>
        )}
      </div>
      {connected ? (
        <button
          type="button"
          onClick={onDisconnect}
          disabled={busy}
          className="flex items-center gap-2 rounded-md bg-slate-700 px-4 py-2 text-sm font-medium text-slate-100 transition hover:bg-slate-600 disabled:opacity-50"
        >
          <Plug className="h-4 w-4" />
          Disconnect
        </button>
      ) : (
        <button
          type="button"
          onClick={onConnect}
          disabled={!supported || busy}
          className="flex items-center gap-2 rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-indigo-700 disabled:opacity-50"
        >
          <PlugZap className="h-4 w-4" />
          Connect
        </button>
      )}
    </div>
  )
}

function ClockPanel({
  disabled,
  usbOnly,
  wireless,
  auto,
  setAuto,
  onSync,
  now,
}: {
  disabled: boolean
  usbOnly: boolean
  wireless: boolean
  auto: boolean
  setAuto: (on: boolean) => void
  onSync: () => void
  now: Date
}) {
  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-lg font-semibold text-slate-100">Clock sync</h2>
        <p className="mt-1 text-sm text-slate-400">
          Push your computer&apos;s current date and time to the keyboard&apos;s
          LCD.
        </p>
      </div>

      <div className="rounded-lg bg-slate-900/60 px-4 py-3 text-center">
        <div
          className="font-mono text-2xl text-slate-100"
          suppressHydrationWarning
        >
          {now.toLocaleTimeString()}
        </div>
        <div className="text-sm text-slate-400" suppressHydrationWarning>
          {now.toLocaleDateString()}
        </div>
      </div>

      <button
        type="button"
        disabled={disabled || usbOnly}
        onClick={onSync}
        className="flex w-full items-center justify-center gap-2 rounded-md bg-indigo-600 px-4 py-3 font-medium text-white transition hover:bg-indigo-700 disabled:opacity-50"
      >
        <RefreshCw className="h-4 w-4" />
        Sync to system time
      </button>

      {usbOnly && (
        <p className="text-xs text-amber-300">
          Clock sync is not available on this wired interface yet.
        </p>
      )}

      {wireless ? (
        <p className="text-xs text-emerald-300">
          Over 2.4 GHz the time is streamed to the keyboard every second while
          this page is open. While its tab is in the background the browser may
          slow this down to once a minute.
        </p>
      ) : (
        <label className="flex items-center gap-2 text-sm text-slate-300">
          <input
            type="checkbox"
            checked={auto}
            disabled={disabled || usbOnly}
            onChange={(e) => setAuto(e.target.checked)}
            className="h-4 w-4 rounded border-slate-600 bg-slate-800 accent-indigo-500"
          />
          Re-sync now and then every hour while this page is open
        </label>
      )}
    </div>
  )
}

function LightingPanel({
  disabled,
  onApply,
  lighting,
  setLighting,
}: {
  disabled: boolean
  onApply: () => void
  lighting: LightingState
  setLighting: (next: Partial<LightingState>) => void
}) {
  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-lg font-semibold text-slate-100">RGB lighting</h2>
        <p className="mt-1 text-sm text-slate-400">
          Choose an effect and tune its colour and motion. The preview above
          updates instantly; click Apply to send it to the keyboard.
        </p>
      </div>

      <Field label="Effect">
        <select
          value={lighting.mode}
          onChange={(e) =>
            setLighting({ mode: e.target.value as LightingModeName })
          }
          className="w-full rounded-md border border-slate-600 bg-slate-900 px-3 py-2 text-slate-100"
        >
          {Object.keys(LightingModes).map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </Field>

      <div className="flex items-center justify-between gap-4">
        <Field label="Colour">
          <input
            type="color"
            value={lighting.color}
            disabled={lighting.rainbow}
            onChange={(e) => setLighting({ color: e.target.value })}
            className="h-10 w-20 cursor-pointer rounded border border-slate-600 bg-slate-900 disabled:opacity-40"
          />
        </Field>
        <label className="flex items-center gap-2 self-end pb-2 text-sm text-slate-300">
          <input
            type="checkbox"
            checked={lighting.rainbow}
            onChange={(e) => setLighting({ rainbow: e.target.checked })}
            className="h-4 w-4 rounded border-slate-600 bg-slate-800 accent-indigo-500"
          />
          Rainbow
        </label>
      </div>

      <Slider
        label="Brightness"
        value={lighting.brightness}
        max={5}
        onChange={(brightness) => setLighting({ brightness })}
      />
      <Slider
        label="Speed"
        value={lighting.speed}
        max={5}
        onChange={(speed) => setLighting({ speed })}
      />

      <Field label="Direction">
        <select
          value={lighting.direction}
          onChange={(e) =>
            setLighting({ direction: e.target.value as DirectionName })
          }
          className="w-full rounded-md border border-slate-600 bg-slate-900 px-3 py-2 text-slate-100"
        >
          {Object.keys(Directions).map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </Field>

      <button
        type="button"
        disabled={disabled}
        onClick={onApply}
        className="w-full rounded-md bg-indigo-600 px-4 py-3 font-medium text-white transition hover:bg-indigo-700 disabled:opacity-50"
      >
        Apply lighting
      </button>
    </div>
  )
}

function MusicPanel({
  connected,
  wireless,
  usbOnly,
  state,
  busy,
  baseColor,
  onStart,
  onStop,
}: {
  connected: boolean
  wireless: boolean
  usbOnly: boolean
  state: MusicState
  busy: boolean
  baseColor: string
  onStart: (opts: MusicStartOptions) => void
  onStop: () => void
}) {
  const [source, setSource] = useState<AudioSource>('mic')
  const [hostStyle, setHostStyle] = useState<HostStyle>('level')
  const [dongleStyle, setDongleStyle] = useState(1)
  const [sensitivityPct, setSensitivityPct] = useState(100)
  const [beatPulse, setBeatPulse] = useState(
    () => !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
  )
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  const [deviceId, setDeviceId] = useState('')
  const [deviceError, setDeviceError] = useState('')

  // Input-device list: labels only exist after mic permission, which
  // `listAudioInputs()` requests once if needed.
  useEffect(() => {
    if (source !== 'device') return
    let alive = true
    setDeviceError('')
    listAudioInputs()
      .then((d) => {
        if (!alive) return
        setDevices(d)
        setDeviceId((cur) => (d.some((x) => x.deviceId === cur) ? cur : d[0]?.deviceId ?? ''))
      })
      .catch((err) => {
        if (alive) setDeviceError(audioErrorMessage(err))
      })
    return () => {
      alive = false
    }
  }, [source])

  const disabled = !connected || usbOnly
  const active = state !== 'off'
  const styles = wireless ? DONGLE_MUSIC_STYLES : HOST_MUSIC_STYLES
  const style = wireless ? String(dongleStyle) : hostStyle

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-lg font-semibold text-slate-100">Music mode</h2>
        <p className="mt-1 text-sm text-slate-400">
          Reactive RGB that follows whatever you&apos;re playing. {wireless
            ? 'Over the 2.4 GHz dongle the keyboard draws the spectrum bars itself.'
            : 'Over USB the app turns the spectrum into per-key colours, like the vendor software.'}
        </p>
      </div>

      {usbOnly && (
        <p className="text-xs text-amber-300">
          Music mode is not available on this wired interface yet — it needs
          the legacy USB interface or the 2.4 GHz dongle.
        </p>
      )}

      <div className="space-y-2">
        <Field label="Listen to">
          <select
            value={source}
            disabled={disabled || active}
            onChange={(e) => setSource(e.target.value as AudioSource)}
            className="w-full rounded-md border border-slate-600 bg-slate-900 px-3 py-2 text-slate-100"
          >
            <option value="mic">Microphone</option>
            <option value="device">Input device (system audio / per-app)</option>
            <option value="system">Tab / system audio (share a screen)</option>
          </select>
        </Field>

        {source === 'device' && (
          <Field label="Input device">
            {devices.length > 0 ? (
              <select
                value={deviceId}
                disabled={disabled || active}
                onChange={(e) => setDeviceId(e.target.value)}
                className="w-full rounded-md border border-slate-600 bg-slate-900 px-3 py-2 text-slate-100"
              >
                {devices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || 'Input device'}
                  </option>
                ))}
              </select>
            ) : (
              <p className="text-xs text-slate-400">
                {deviceError ||
                  'Loading the device list — allow microphone access when asked (it is not used for listening).'}
              </p>
            )}
          </Field>
        )}

        <Field label="Colour scheme">
          <select
            value={style}
            disabled={disabled || active}
            onChange={(e) =>
              wireless
                ? setDongleStyle(Number(e.target.value))
                : setHostStyle(e.target.value as HostStyle)
            }
            className="w-full rounded-md border border-slate-600 bg-slate-900 px-3 py-2 text-slate-100"
          >
            {styles.map((s) => (
              <option key={s.id} value={String(s.id)}>
                {s.label}
              </option>
            ))}
          </select>
        </Field>

        {!wireless && hostStyle === 'single' && (
          <p className="flex items-center gap-2 text-xs text-slate-400">
            Uses the colour from the Lighting tab:
            <span
              className="inline-block h-3 w-3 rounded-full border border-slate-600"
              style={{ background: baseColor }}
            />
          </p>
        )}

        <Slider
          label="Sensitivity"
          value={sensitivityPct}
          min={25}
          max={400}
          suffix="%"
          disabled={disabled || active}
          onChange={setSensitivityPct}
        />

        <label className="flex items-center gap-2 text-sm text-slate-300">
          <input
            type="checkbox"
            checked={beatPulse}
            disabled={disabled || active}
            onChange={(e) => setBeatPulse(e.target.checked)}
            className="h-4 w-4 shrink-0 accent-indigo-500"
          />
          Beat pulse: make the bars brighter on every beat
        </label>
      </div>

      <p className="rounded-md border border-amber-600/50 bg-amber-950/40 px-4 py-3 text-sm text-amber-200">
        Warning: in music mode the keyboard lights can flash quickly. Do not use
        it if flashing lights can cause you or someone near you a seizure or a
        migraine.
      </p>

      {state === 'on' ? (
        <button
          type="button"
          onClick={onStop}
          className="flex w-full items-center justify-center gap-2 rounded-md bg-red-700 px-4 py-3 font-medium text-white transition hover:bg-red-800"
        >
          <Square className="h-4 w-4" />
          Stop music mode
        </button>
      ) : (
        <button
          type="button"
          disabled={
            disabled || busy || active || (source === 'device' && !deviceId)
          }
          onClick={() =>
            onStart({
              source,
              deviceId: deviceId || undefined,
              style,
              sensitivity: sensitivityPct / 100,
              beatPulse,
            })
          }
          className="flex w-full items-center justify-center gap-2 rounded-md bg-indigo-600 px-4 py-3 font-medium text-white transition hover:bg-indigo-700 disabled:opacity-50"
        >
          <AudioLines className="h-4 w-4" />
          Start music mode
        </button>
      )}

      <details className="rounded-md border border-slate-700 bg-slate-900/60 px-4 py-3 text-xs text-slate-400">
        <summary className="cursor-pointer text-slate-300">
          Sharing system audio or a single app (Linux / Windows / macOS)
        </summary>
        <div className="mt-2 space-y-2">
          <p>
            <b className="text-slate-300">Linux (PipeWire / PulseAudio):</b> the
            input-device list above includes each output's{' '}
            <i>Monitor of …</i> source — picking a monitor captures everything
            that plays on that output (whole-system audio). To follow just one
            app, route only it into a private sink and pick its monitor:
          </p>
          <pre
            tabIndex={0}
            className="overflow-x-auto rounded bg-slate-950 p-2 text-[11px] leading-relaxed text-slate-300"
          >
            {`pactl load-module module-null-sink sink_name=ajazz_music \\
    sink_properties=device.description=Ajazz-Music
pactl load-module module-loopback source=ajazz_music.monitor   # keeps Spotify audible for you
pactl list sink-inputs | grep -E 'Sink Input #|application.name'   # INDEX = the # above "Spotify"
pactl move-sink-input INDEX ajazz_music    # send only Spotify there`}
          </pre>
          <p>
            Then choose <i>Monitor of Ajazz-Music</i> above. You can move the
            app by dragging instead: pavucontrol (Playback tab), qpwgraph or
            Helvum on PipeWire.
          </p>
          <p>
            <b className="text-slate-300">Windows:</b> pick{' '}
            <i>Tab / system audio</i>, share an <b>entire screen</b> and tick{' '}
            <i>Also share system audio</i> — Chrome only offers system audio
            for full-screen sharing, not per window/app. For a single app,
            send its output to a virtual cable (e.g. VB-Cable) and pick the
            cable's recording device above.
          </p>
          <p>
            <b className="text-slate-300">macOS:</b> browsers cannot capture
            system audio. Install BlackHole (free) or the Loopback app, add a
            Multi-Output Device so you still hear everything, set the output
            to BlackHole and pick it above.
          </p>
        </div>
      </details>

      <p className="text-xs text-slate-400">
        Experimental and opt-in. Frames are streamed to the keyboard&apos;s LED
        RAM (20 per second, skipped while silent) and are not written to its
        saved settings. {wireless
          ? 'Stopping sends back the lighting this page applied last.'
          : 'When the frames stop, the keyboard returns to its saved lighting.'}{' '}
        As with the vendor
        software&apos;s own music mode, this path hasn&apos;t been verified on
        every hardware revision.
      </p>
    </div>
  )
}

function SleepPanel({
  disabled,
  usbOnly,
  run,
  value,
  onChange,
}: {
  disabled: boolean
  usbOnly: boolean
  run: RunFn
  value: SleepTimerName
  onChange: (next: SleepTimerName) => void
}) {
  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-lg font-semibold text-slate-100">Auto-sleep</h2>
        <p className="mt-1 text-sm text-slate-400">
          How long the keyboard waits before turning off the display/lighting
          when it runs on battery.
        </p>
        <p className="mt-1 text-xs text-slate-400">
          The keyboard takes several settings in one message, so this also puts
          the key response time, the Fn key mode and the Win, Alt+Tab and Alt+F4
          locks back to their factory values. The keyboard may forget all of
          these when it is switched off; then apply the sleep timer again.
        </p>
      </div>

      <div className="space-y-2">
        {(Object.keys(SleepTimers) as SleepTimerName[]).map((name) => (
          <label
            key={name}
            className="flex items-center gap-3 rounded-md border border-slate-700 bg-slate-900/60 px-4 py-3 text-sm text-slate-200"
          >
            <input
              type="radio"
              name="sleep-timer"
              checked={value === name}
              onChange={() => onChange(name)}
              className="h-4 w-4 accent-indigo-500"
            />
            {name}
          </label>
        ))}
      </div>

      <button
        type="button"
        disabled={disabled || usbOnly}
        onClick={() =>
          run('Setting sleep timer', () => setSleepTimer(SleepTimers[value]))
        }
        className="w-full rounded-md bg-indigo-600 px-4 py-3 font-medium text-white transition hover:bg-indigo-700 disabled:opacity-50"
      >
        Apply sleep timer
      </button>

      {usbOnly && (
        <p className="text-xs text-amber-300">
          The sleep timer is not available on this wired interface yet.
        </p>
      )}
    </div>
  )
}

function Field({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-medium text-slate-300">
        {label}
      </span>
      {children}
    </label>
  )
}

function Slider({
  label,
  value,
  min = 0,
  max,
  suffix = '',
  disabled = false,
  onChange,
}: {
  label: string
  value: number
  min?: number
  max: number
  suffix?: string
  disabled?: boolean
  onChange: (n: number) => void
}) {
  return (
    <Field label={`${label}: ${value}${suffix}`}>
      <input
        type="range"
        min={min}
        max={max}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-indigo-500 disabled:opacity-50"
      />
    </Field>
  )
}

function StatusLine({ status }: { status: Status }) {
  const colour = {
    busy: 'text-slate-300',
    ok: 'text-emerald-400',
    warn: 'text-amber-300',
    error: 'text-red-400',
    idle: '',
  }[status.kind]
  return (
    // Always on the page, so that screen readers read out what changes in it.
    <p
      role="status"
      className={`mt-4 flex min-h-5 items-center justify-center gap-2 text-sm ${colour}`}
    >
      {status.kind === 'busy' && (
        <RefreshCw className="h-4 w-4 shrink-0 motion-safe:animate-spin" />
      )}
      {status.kind !== 'idle' && status.message}
    </p>
  )
}
