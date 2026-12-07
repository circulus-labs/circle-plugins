// Life admin (module E) and the deadline list (module A): when to remind the user about a dated
// item found in mail, and which items fall on the same day as something else.
//
// The reminder time is a rule per kind, not the model's guess, so it can be checked and explained:
//   - bill: 3 days before the due date, 09:00;
//   - deadline: the day before, 09:00;
//   - appointment: the evening before (20:00); for one later today, 2 hours before;
//   - renewal: early enough to act: passport 6 months, visas and passes 2 months, insurance 30
//     days, subscriptions and trials 3 days (time to cancel), anything else 14 days; 09:00.
// A reminder time already past becomes "soon" (10 minutes from now) while the item itself is still
// ahead; an item already past gets no reminder.
import { addDays, daysBetween, localDay } from './dates.js'

const MINUTE = 60_000

/** How many days ahead to remind for a renewal, by what is renewing. */
export function renewalLead(text) {
  const t = String(text ?? '').toLowerCase()
  if (/passport|护照/.test(t)) return { days: 180, rule: 'renewal-passport-180d' }
  if (/visa|student pass|work pass|employment pass|dependant'?s pass|\bpass\b|签证|准证|学生证/.test(t)) return { days: 60, rule: 'renewal-pass-60d' }
  if (/insurance|policy|保险|保单/.test(t)) return { days: 30, rule: 'renewal-insurance-30d' }
  if (/subscription|trial|auto-?renew|membership fee|订阅|试用|自动续费|续订/.test(t)) return { days: 3, rule: 'renewal-subscription-3d' }
  return { days: 14, rule: 'renewal-14d' }
}

/** Epoch ms of a wall-clock time on a day in a time zone. */
export function zonedTime(date, time, timeZone = 'Asia/Singapore') {
  const [y, m, d] = date.split('-').map(Number)
  const [hh, mm] = time.split(':').map(Number)
  const wall = Date.UTC(y, m - 1, d, hh, mm)
  // The zone's offset at that moment, found by formatting the guess back in the zone (twice, for DST edges).
  let guess = wall
  for (let i = 0; i < 2; i++) {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
        .formatToParts(new Date(guess))
        .map(p => [p.type, p.value]),
    )
    const shown = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute))
    guess += wall - shown
  }
  return guess
}

/**
 * When to remind the user of an item `{ kind, date, time?, title?, quote? }`, as of `now`.
 * Answers `{ remindAt, rule, dueAt }` (epoch ms), or `{ late: true, rule }` when the item is past.
 */
export function reminderPlan(item, now = Date.now(), timeZone = 'Asia/Singapore') {
  const dueAt = zonedTime(item.date, item.time ?? '23:59', timeZone)
  if (dueAt <= now) return { late: true, rule: 'past', dueAt }
  let at
  let rule
  switch (item.kind) {
    case 'bill':
      at = zonedTime(addDays(item.date, -3), '09:00', timeZone)
      rule = 'bill-3d'
      break
    case 'appointment': {
      const today = localDay(now, timeZone).date
      if (item.time && daysBetween(today, item.date) === 0) {
        at = zonedTime(item.date, item.time, timeZone) - 120 * MINUTE
        rule = 'appointment-2h'
      } else {
        at = zonedTime(addDays(item.date, -1), '20:00', timeZone)
        rule = 'appointment-eve'
      }
      break
    }
    case 'renewal': {
      const lead = renewalLead(`${item.title ?? ''} ${item.quote ?? ''}`)
      at = zonedTime(addDays(item.date, -lead.days), '09:00', timeZone)
      rule = lead.rule
      break
    }
    default:
      at = zonedTime(addDays(item.date, -1), '09:00', timeZone)
      rule = 'deadline-1d'
  }
  if (at <= now) return { remindAt: now + 10 * MINUTE, rule: `${rule}-soon`, dueAt }
  return { remindAt: at, rule, dueAt }
}

/**
 * Same-day clashes: for each new item, the other things due that day — the user's open 目标
 * (`{ title, dueDate?, dueAt? }`) and the other new items. Answers a list parallel to `items`.
 */
export function findClashes(items, reminders = [], timeZone = 'Asia/Singapore') {
  const existing = reminders
    .filter(r => !r.completed && !r.task)
    .map(r => ({ title: r.title, date: r.dueDate ?? (r.dueAt ? localDay(r.dueAt, timeZone).date : undefined) }))
    .filter(r => r.date)
  return items.map((item, i) => [
    ...existing.filter(r => r.date === item.date).map(r => r.title),
    ...items.filter((o, j) => j !== i && o.date === item.date).map(o => o.title),
  ])
}
