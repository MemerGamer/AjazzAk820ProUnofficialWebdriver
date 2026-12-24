/** When the wired keyboard's clock needs setting again. Pure, no timers. */

export const RESYNC_AFTER_MS = 60 * 60 * 1000

export interface ClockSync {
  /** Computer time of the last attempt (ms since 1970). */
  at: number
  /** `Date.getTimezoneOffset()` at that time. */
  offset: number
}

export const clockSyncAt = (now: Date): ClockSync => ({
  at: now.getTime(),
  offset: now.getTimezoneOffset(),
})

/**
 * Compares computer times instead of counting ticks, because timers stand
 * still while the computer sleeps. Also true right after a change to or from
 * daylight saving time, a new time zone, or a computer clock set back.
 */
export function isClockSyncDue(last: ClockSync | null, now: Date): boolean {
  if (!last) return true
  const elapsed = now.getTime() - last.at
  return (
    elapsed >= RESYNC_AFTER_MS ||
    elapsed < 0 ||
    now.getTimezoneOffset() !== last.offset
  )
}
