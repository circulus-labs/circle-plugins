// Due dates as the model writes them, and as it reads them back. Local times are the agent
// process's time zone (the Circle image sets TZ); the client shows them in the device's zone.

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/
const LOCAL = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/
const RELATIVE = /^\+\s*(\d{1,5})\s*(m|min|h|d)$/i
const UNIT_MS = { m: 60_000, min: 60_000, h: 3_600_000, d: 86_400_000 }
const ZONED = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i

export class DueError extends Error {}

/** A real calendar day written as YYYY-MM-DD. */
export function isCalendarDate(text) {
  const match = DAY.exec(text)
  if (!match) return false
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const date = new Date(Date.UTC(y, m - 1, d))
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
}

/**
 * `due` from a tool call → the API's fields. `null` or "" clears; `YYYY-MM-DD` is a day;
 * `YYYY-MM-DDTHH:MM` is a local time; with `Z` or an offset it is that exact moment; `+10m`,
 * `+2h`, `+1d` is that long from `now` (exact, for "in ten minutes").
 */
export function parseDue(due, now = Date.now()) {
  if (due === null || (typeof due === 'string' && due.trim() === '')) return { dueDate: null, dueAt: null }
  if (typeof due !== 'string') throw new DueError('due must be a string like "2026-11-25" or "2026-11-25T14:00", or null to clear it')
  const text = due.trim()
  if (DAY.test(text)) {
    if (!isCalendarDate(text)) throw new DueError(`${text} is not a real date`)
    return { dueDate: text, dueAt: null }
  }
  const relative = RELATIVE.exec(text)
  if (relative) return { dueDate: null, dueAt: now + Number(relative[1]) * UNIT_MS[relative[2].toLowerCase()] }
  const local = LOCAL.exec(text)
  if (local) {
    if (!isCalendarDate(local[1])) throw new DueError(`${local[1]} is not a real date`)
    const [h, m] = [Number(local[2]), Number(local[3])]
    if (h > 23 || m > 59) throw new DueError(`${text} is not a real time`)
    // Without an offset, Date reads a date-time as local time.
    const at = new Date(`${local[1]}T${local[2]}:${local[3]}:${local[4] ?? '00'}`).getTime()
    return { dueDate: null, dueAt: at }
  }
  if (ZONED.test(text)) {
    const at = Date.parse(text.replace(' ', 'T'))
    if (Number.isNaN(at)) throw new DueError(`${text} is not a valid time`)
    return { dueDate: null, dueAt: at }
  }
  throw new DueError(`could not read due "${text}": use "YYYY-MM-DD" for a day, "YYYY-MM-DDTHH:MM" for a time (the user's local time), "+10m" / "+2h" for a time from now, or "" to clear`)
}

const pad = n => String(n).padStart(2, '0')
const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** `2026-11-25 14:00 Wed` in local time. */
export function localTime(at) {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} ${WEEKDAY[d.getDay()]}`
}

/** `UTC+08:00 (Asia/Singapore)`. */
export function zoneLabel(at = Date.now()) {
  const offset = -new Date(at).getTimezoneOffset()
  const abs = Math.abs(offset)
  const name = Intl.DateTimeFormat().resolvedOptions().timeZone
  return `UTC${offset >= 0 ? '+' : '-'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}${name ? ` (${name})` : ''}`
}

/** Today's local date as YYYY-MM-DD. */
export function localDay(at = Date.now()) {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
