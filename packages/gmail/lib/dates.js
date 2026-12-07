// Dates and times in mail text, worked out by rules instead of by the model.
//
// The model reads the mail and says which words give a date ("by this Friday 5pm", "截止日期：
// 12月10日"); these rules turn those words into a calendar date, counting from the day the mail
// arrived in the user's time zone. Models are confident but unreliable at "next Friday" or at
// which year "Jan 5" falls in, so the rules win whenever they can read the words.
//
// Conventions (Singapore): numeric dates are day first (12/10/2026 is 12 October) unless the
// second number cannot be a month; "next Friday" is Friday of next week, like 下周五; a weekday on
// its own is the next one on or after the day the mail arrived; a month and day without a year is
// the next such day, allowing a month back (a mail on 20 Dec saying "5 Jan" means next January).

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 }
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?'
const WEEKDAYS = { sun: 0, mon: 1, tue: 2, tues: 2, wed: 3, thu: 4, thur: 4, thurs: 4, fri: 5, sat: 6 }
const WEEKDAY = '(sun|mon|tues?|wed|thu(?:rs?)?|fri|sat)(?:day|nesday|urday|sday|rsday)?\\.?'
const CN_WEEKDAYS = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 }
const CN_NUM = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }

const pad = n => String(n).padStart(2, '0')
export const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`

/** The calendar day (and weekday) of an instant in a time zone. */
export function localDay(ms, timeZone = 'Asia/Singapore') {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' }).formatToParts(new Date(ms)).map(p => [p.type, p.value]),
  )
  const y = Number(parts.year)
  const m = Number(parts.month)
  const d = Number(parts.day)
  return { y, m, d, date: ymd(y, m, d), weekday: WEEKDAYS[parts.weekday.toLowerCase()] }
}

function valid(y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false
  const t = new Date(Date.UTC(y, m - 1, d))
  return t.getUTCMonth() === m - 1 && t.getUTCDate() === d
}

/** `YYYY-MM-DD` plus `n` days. */
export function addDays(date, n) {
  const [y, m, d] = date.split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1, d + n))
  return ymd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate())
}

const weekdayOf = date => {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay()
}

/** Days between two `YYYY-MM-DD` dates (b − a). */
export function daysBetween(a, b) {
  const t = s => {
    const [y, m, d] = s.split('-').map(Number)
    return Date.UTC(y, m - 1, d)
  }
  return Math.round((t(b) - t(a)) / 86_400_000)
}

/** A month and day with no year: the next such day on or after a month before the anchor. */
function inferYear(anchor, m, d) {
  for (const y of [anchor.y, anchor.y + 1]) {
    if (!valid(y, m, d)) continue
    const date = ymd(y, m, d)
    if (daysBetween(anchor.date, date) >= -31) return date
  }
  return valid(anchor.y + 1, m, d) ? ymd(anchor.y + 1, m, d) : undefined
}

const fullYear = y => (y < 100 ? 2000 + y : y)

/** Monday-based weeks: the date of `weekday` in the week `offset` weeks from the anchor's. */
function weekdayIn(anchor, weekday, offset) {
  const sinceMonday = (anchor.weekday + 6) % 7
  const monday = addDays(anchor.date, -sinceMonday + 7 * offset)
  return addDays(monday, (weekday + 6) % 7)
}

/** The next `weekday` on or after the anchor day. */
function nextWeekday(anchor, weekday) {
  return addDays(anchor.date, (weekday - anchor.weekday + 7) % 7)
}

function cnNumber(text) {
  if (/^\d+$/.test(text)) return Number(text)
  if (text === '十') return 10
  if (text.startsWith('十')) return 10 + (CN_NUM[text[1]] ?? 0)
  if (text.endsWith('十')) return (CN_NUM[text[0]] ?? 0) * 10
  if (text.includes('十')) return (CN_NUM[text[0]] ?? 0) * 10 + (CN_NUM[text[2]] ?? 0)
  return CN_NUM[text]
}

/**
 * Every date the rules can read in `text`, in the order they appear: `{ date, index, relative }`.
 * `anchorMs` is when the mail arrived.
 */
export function findDates(text, anchorMs, timeZone = 'Asia/Singapore') {
  const anchor = localDay(anchorMs, timeZone)
  const found = []
  const taken = []
  const add = (match, date, relative = false) => {
    if (!date) return
    const start = match.index
    const end = start + match[0].length
    if (taken.some(([a, b]) => start < b && end > a)) return
    taken.push([start, end])
    found.push({ date, index: start, relative })
  }
  const scan = (re, fn) => {
    for (const match of text.matchAll(re)) add(match, ...[].concat(fn(match)))
  }
  // Absolute dates first, so "Friday, 11 December" reads as 11 December.
  scan(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g, m => (valid(+m[1], +m[2], +m[3]) ? ymd(+m[1], +m[2], +m[3]) : undefined))
  scan(/(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/g, m => (m[1] ? (valid(+m[1], +m[2], +m[3]) ? ymd(+m[1], +m[2], +m[3]) : undefined) : inferYear(anchor, +m[2], +m[3])))
  // Booking systems write 07-Dec-2026.
  scan(new RegExp(`\\b(\\d{1,2})-${MONTH}-(\\d{4})\\b`, 'gi'), m => {
    const month = MONTHS[m[2].slice(0, m[2].toLowerCase().startsWith('sept') ? 4 : 3).toLowerCase()]
    return valid(+m[3], month, +m[1]) ? ymd(+m[3], month, +m[1]) : undefined
  })
  scan(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}(?:,?\\s+(\\d{4}))?\\b`, 'gi'), m => {
    const month = MONTHS[m[2].slice(0, m[2].toLowerCase().startsWith('sept') ? 4 : 3).toLowerCase()]
    return m[3] ? (valid(+m[3], month, +m[1]) ? ymd(+m[3], month, +m[1]) : undefined) : inferYear(anchor, month, +m[1])
  })
  scan(new RegExp(`\\b${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(\\d{4})\\b)?`, 'gi'), m => {
    const month = MONTHS[m[1].slice(0, m[1].toLowerCase().startsWith('sept') ? 4 : 3).toLowerCase()]
    return m[3] ? (valid(+m[3], month, +m[2]) ? ymd(+m[3], month, +m[2]) : undefined) : inferYear(anchor, month, +m[2])
  })
  scan(/\b(\d{1,2})[/.](\d{1,2})[/.](\d{4}|\d{2})\b/g, m => {
    let [d, mo] = [+m[1], +m[2]]
    if (mo > 12 && d <= 12) [d, mo] = [mo, d]
    const y = fullYear(+m[3])
    return valid(y, mo, d) ? ymd(y, mo, d) : undefined
  })
  // Relative words.
  scan(/\b(?:the\s+)?day\s+after\s+tomorrow\b|后天/gi, () => [addDays(anchor.date, 2), true])
  scan(/\b(?:today|tonight|this\s+(?:morning|afternoon|evening))\b|今天|今晚|今日/gi, () => [anchor.date, true])
  scan(/\btomorrow\b|明天|明日|明晚/gi, () => [addDays(anchor.date, 1), true])
  scan(new RegExp(`\\b(this|next|coming|following)\\s+${WEEKDAY}\\b`, 'gi'), m => {
    const wd = WEEKDAYS[m[2].toLowerCase()]
    const which = m[1].toLowerCase()
    if (which === 'next' || which === 'following') return [weekdayIn(anchor, wd, 1), true]
    if (which === 'coming') return [nextWeekday(anchor, wd), true]
    const thisWeek = weekdayIn(anchor, wd, 0)
    return [daysBetween(anchor.date, thisWeek) >= 0 ? thisWeek : weekdayIn(anchor, wd, 1), true]
  })
  scan(/(本|这|这个|下|下个|下下)?\s*(?:周|星期|礼拜)([一二三四五六日天])/g, m => {
    const wd = CN_WEEKDAYS[m[2]]
    if (m[1]?.startsWith('下下')) return [weekdayIn(anchor, wd, 2), true]
    if (m[1]?.startsWith('下')) return [weekdayIn(anchor, wd, 1), true]
    if (m[1]) return [weekdayIn(anchor, wd, 0), true]
    return [nextWeekday(anchor, wd), true]
  })
  scan(/\b(?:in|within)\s+(\d{1,3}|a|an|one|two|three|seven|ten|fourteen|thirty)\s+(calendar\s+)?(days?|weeks?)\b/gi, m => {
    const words = { a: 1, an: 1, one: 1, two: 2, three: 3, seven: 7, ten: 10, fourteen: 14, thirty: 30 }
    const n = /^\d+$/.test(m[1]) ? Number(m[1]) : words[m[1].toLowerCase()]
    return [addDays(anchor.date, /^week/i.test(m[3]) ? 7 * n : n), true]
  })
  scan(/([0-9一二两三四五六七八九十]{1,3})\s*(?:天|日)(?:内|之内|后|以内)/g, m => {
    const n = cnNumber(m[1])
    return n ? [addDays(anchor.date, n), true] : undefined
  })
  scan(/\bend\s+of\s+(?:the|this)\s+week\b|本周末|这周末/gi, () => [weekdayIn(anchor, 5, 0), true])
  scan(/\bend\s+of\s+(?:the|this)\s+month\b|月底|本月底/gi, () => {
    const t = new Date(Date.UTC(anchor.y, anchor.m, 0))
    return [ymd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()), true]
  })
  // A weekday on its own ("by Friday"), not already part of a date above.
  scan(new RegExp(`\\b${WEEKDAY}\\b`, 'gi'), m => [nextWeekday(anchor, WEEKDAYS[m[1].toLowerCase()]), true])
  return found.sort((a, b) => a.index - b.index)
}

/** Every time of day the rules can read in `text` (`HH:MM`, 24-hour), in order. */
export function findTimes(text) {
  const found = []
  const taken = []
  const add = (match, h, min = 0) => {
    if (h === undefined || h > 24 || min > 59) return
    const start = match.index
    const end = start + match[0].length
    if (taken.some(([a, b]) => start < b && end > a)) return
    taken.push([start, end])
    found.push({ time: `${pad(h === 24 ? 23 : h)}:${pad(h === 24 ? 59 : min)}`, index: start })
  }
  const half = (h, ampm) => {
    if (!ampm) return h
    const pm = /^p/i.test(ampm)
    if (h === 12) return pm ? 12 : 0
    return pm ? h + 12 : h
  }
  // Not after a currency sign or inside a longer number ("S$12.50", "1.12.10").
  for (const m of text.matchAll(/(?<![$€£¥\d.,])\b(\d{1,2})[:.](\d{2})\s*(a\.?m\.?|p\.?m\.?)?(?![\d.])/gi)) add(m, half(+m[1], m[3]), +m[2])
  for (const m of text.matchAll(/\b(\d{1,2})\s*(a\.?m\.?|p\.?m\.?)(?![a-z])/gi)) add(m, half(+m[1], m[2]))
  for (const m of text.matchAll(/\b([01]\d|2[0-3])([0-5]\d)\s*(?:hrs?|h)\b/gi)) add(m, +m[1], +m[2])
  for (const m of text.matchAll(/\b(noon|midday|midnight)\b/gi)) add(m, /midnight/i.test(m[1]) ? 24 : 12)
  for (const m of text.matchAll(/(上午|早上|中午|下午|晚上|傍晚)?\s*([0-9一二两三四五六七八九十]{1,3})\s*[点時时](?:\s*([0-9]{1,2}|半)\s*分?)?/g)) {
    let h = cnNumber(m[2])
    if (h === undefined) continue
    if (/下午|晚上|傍晚/.test(m[1] ?? '') && h < 12) h += 12
    add(m, h, m[3] === '半' ? 30 : Number(m[3] ?? 0))
  }
  return found.sort((a, b) => a.index - b.index)
}

const STOP = new Set(['the', 'a', 'an', 'of', 'by', 'on', 'at', 'to', 'and', 'or', 'is', 'be', 'before', 'no', 'later', 'than'])

/** Text folded for "does this quote appear in the mail": case, width, punctuation and spacing ignored. */
export function fold(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/**
 * Whether the model's quote is really in the mail. `exact`: the folded quote is a substring of the
 * folded source. `loose`: not word for word, but every number, month and weekday in it is there,
 * along with most of its other words. Otherwise false: the date is likely made up.
 */
export function quoteSupport(quote, source) {
  const q = fold(quote)
  if (!q) return false
  const s = fold(source)
  if (s.includes(q)) return 'exact'
  const words = q.split(' ').filter(w => w && !STOP.has(w))
  const key = words.filter(w => /\d/.test(w) || /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|mon|tue|wed|thu|fri|sat|sun)/.test(w) || /[月日号周]/.test(w))
  if (key.length === 0) return false
  const have = new Set(s.split(' '))
  const present = w => have.has(w) || (/[㐀-鿿]/.test(w) && s.includes(w))
  if (!key.every(present)) return false
  const rest = words.filter(w => !key.includes(w))
  return rest.length === 0 || rest.filter(present).length / rest.length >= 0.6 ? 'loose' : false
}
