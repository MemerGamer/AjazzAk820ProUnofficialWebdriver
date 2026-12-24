import { useEffect, useRef, useState } from 'react'
import {
  Directions,
  LightingModes,
  MAX_BRIGHTNESS,
  MAX_SPEED,
  SleepTimers,
  type DirectionName,
  type LightingModeName,
  type SleepTimerName,
} from './protocol'

export interface LightingState {
  mode: LightingModeName
  /** Base colour as "#rrggbb" (used when rainbow is off). */
  color: string
  rainbow: boolean
  brightness: number
  speed: number
  direction: DirectionName
}

const DEFAULT_LIGHTING: LightingState = {
  mode: 'Spectrum',
  color: '#6366f1',
  rainbow: true,
  brightness: 5,
  speed: 3,
  direction: 'Right',
}

const DEFAULT_SLEEP: SleepTimerName = '5 minutes'

/** What the page shows; may not have been sent yet. */
const LIGHTING_KEY = 'ak820:lighting'
/** The last lighting this page really sent to the keyboard. */
const APPLIED_KEY = 'ak820:applied-lighting'
/** Set while music mode runs, so an interrupted session is noticed later. */
const MUSIC_KEY = 'ak820:music-running'
const SLEEP_KEY = 'ak820:sleep'

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null

const hasKey = <T extends object>(names: T, v: unknown): v is keyof T =>
  typeof v === 'string' && Object.hasOwn(names, v)

const level = (v: unknown, max: number, fallback: number) =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max
    ? v
    : fallback

/** Stored data can be old or damaged; replace every field that isn't valid. */
export function parseLighting(v: unknown): LightingState {
  const d = DEFAULT_LIGHTING
  if (!isObject(v)) return d
  return {
    mode: hasKey(LightingModes, v.mode) ? v.mode : d.mode,
    color:
      typeof v.color === 'string' && /^#[0-9a-f]{6}$/i.test(v.color)
        ? v.color
        : d.color,
    rainbow: typeof v.rainbow === 'boolean' ? v.rainbow : d.rainbow,
    brightness: level(v.brightness, MAX_BRIGHTNESS, d.brightness),
    speed: level(v.speed, MAX_SPEED, d.speed),
    direction: hasKey(Directions, v.direction) ? v.direction : d.direction,
  }
}

const parseSleep = (v: unknown): SleepTimerName =>
  hasKey(SleepTimers, v) ? v : DEFAULT_SLEEP

function readStored(key: string): unknown {
  try {
    const raw = window.localStorage.getItem(key)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function writeStored(key: string, value: unknown) {
  try {
    if (value === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Ignore quota / privacy-mode errors.
  }
}

/** The lighting this page last sent, or null if it never sent any. */
export function loadAppliedLighting(): LightingState | null {
  const v = readStored(APPLIED_KEY)
  return isObject(v) ? parseLighting(v) : null
}
export const saveAppliedLighting = (state: LightingState) =>
  writeStored(APPLIED_KEY, state)

export const wasMusicInterrupted = () => readStored(MUSIC_KEY) === true
export const markMusicRunning = (running: boolean) =>
  writeStored(MUSIC_KEY, running ? true : null)

/**
 * State persisted to localStorage. To stay SSR-safe, the first render always
 * uses `initial` (matching the server); persisted values are loaded in an
 * effect after mount, and only then do we start writing back.
 */
function usePersistentState<T>(
  key: string,
  initial: T,
  parse: (stored: unknown) => T,
) {
  const [value, setValue] = useState<T>(initial)
  const hydrated = useRef(false)

  useEffect(() => {
    setValue(parse(readStored(key)))
    hydrated.current = true
    // Run once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (hydrated.current) writeStored(key, value)
  }, [key, value])

  return [value, setValue] as const
}

export function useLighting() {
  const [state, setState] = usePersistentState(
    LIGHTING_KEY,
    DEFAULT_LIGHTING,
    parseLighting,
  )
  const patch = (next: Partial<LightingState>) =>
    setState((prev) => ({ ...prev, ...next }))
  return { lighting: state, setLighting: patch }
}

export function useSleepTimer() {
  return usePersistentState<SleepTimerName>(SLEEP_KEY, DEFAULT_SLEEP, parseSleep)
}
