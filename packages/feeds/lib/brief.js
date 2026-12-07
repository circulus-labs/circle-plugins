// The morning brief (早报): one note each morning with the mail that needs the user and the dates
// coming up from mail, then the day's top 5 news. The mail part is built without a model call, from
// the alerts the mail watch already recorded (each checked when it came in); the news part is the
// daily top 5 (digest.js). Short first: one overview line, then each part; the note opens for the rest.
import { localDay } from './digest.js'

/** Lines per mail part; the rest is counted. */
const MAIL_LINES = 4
/** Dates this many days ahead are "coming up". */
const AHEAD_DAYS = 7

const KIND = { deadline: '截止', bill: '账单', renewal: '续期', appointment: '预约' }
const TRIAGE = { reply: '回复', action: '处理' }
const WEEKDAY = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

const clip = (text, limit) => {
  const value = String(text ?? '').trim()
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
}

/** The sender's name without the address: `Prof. Tan <tan@ntu.edu.sg>` → `Prof. Tan`. */
export function senderName(from) {
  const value = String(from ?? '').trim()
  const name = value.replace(/<[^>]*>/, '').trim().replace(/^"|"$/g, '').trim()
  return name || value.replace(/[<>]/g, '')
}

/** Whole days from `today` to `day` (both YYYY-MM-DD). */
function daysBetween(today, day) {
  return Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000)
}

function dayLabel(today, day) {
  const ahead = daysBetween(today, day)
  if (ahead === 0) return '今天'
  if (ahead === 1) return '明天'
  const [, month, date] = day.split('-').map(Number)
  return `${month}月${date}日 ${WEEKDAY[new Date(`${day}T00:00:00Z`).getUTCDay()]}`
}

/**
 * The mail part from recent alerts: `{ todo, dates }` where `todo` is the mail since `since` waiting
 * for a reply or an action (newest first) and `dates` the dated items from today to a week ahead (soonest
 * first). Alerts without items fall back to their `deadline`.
 */
export function mailBrief(alerts, { now = Date.now(), since = 0, timeZone = 'UTC' } = {}) {
  const today = localDay(now, timeZone)
  const latest = new Map()
  for (const alert of alerts ?? []) if (alert?.messageId) latest.set(alert.messageId, alert)
  const mails = [...latest.values()].sort((a, b) => (b.receivedAt ?? b.alertedAt ?? 0) - (a.receivedAt ?? a.alertedAt ?? 0))

  const todo = mails
    .filter(m => TRIAGE[m.triage] && (m.alertedAt ?? m.receivedAt ?? now) >= since)
    .map(m => ({ triage: m.triage, subject: m.subject || '（无主题）', from: senderName(m.from), why: m.why }))

  const seen = new Set()
  const dates = []
  for (const m of mails) {
    const items = Array.isArray(m.items) && m.items.length ? m.items : m.deadline ? [{ kind: 'deadline', title: m.subject, date: m.deadline }] : []
    for (const item of items) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(item?.date ?? '')) continue
      const ahead = daysBetween(today, item.date)
      if (ahead < 0 || ahead > AHEAD_DAYS) continue
      const key = `${item.kind}|${item.title}|${item.date}`
      if (seen.has(key)) continue
      seen.add(key)
      dates.push({ ...item, subject: m.subject })
    }
  }
  dates.sort((a, b) => a.date.localeCompare(b.date) || (a.time ?? '99').localeCompare(b.time ?? '99'))
  return { todo, dates }
}

function mailLines({ todo, dates }, today) {
  const lines = []
  for (const t of todo.slice(0, MAIL_LINES)) lines.push(`· ${TRIAGE[t.triage]}：${clip(t.subject, 40)}（${clip(t.from, 20)}）`)
  if (todo.length > MAIL_LINES) lines.push(`  还有 ${todo.length - MAIL_LINES} 封`)
  for (const d of dates.slice(0, MAIL_LINES)) {
    const extra = [d.time, d.amount].filter(Boolean).join(' ')
    const clash = d.clashes?.length ? `（同一天：${d.clashes.slice(0, 2).map(c => clip(c, 16)).join('、')}）` : ''
    lines.push(`· ${dayLabel(today, d.date)} ${KIND[d.kind] ?? '日期'}：${clip(d.title, 30)}${extra ? ` ${extra}` : ''}${clash}`)
  }
  if (dates.length > MAIL_LINES) lines.push(`  还有 ${dates.length - MAIL_LINES} 个日期`)
  return lines
}

/**
 * The brief's note, or undefined when there is nothing to say. `mail` is `mailBrief`'s answer or
 * undefined when Gmail is not connected; `news` is the daily digest's note (`{ title, summary }`)
 * or undefined.
 */
export function briefNote({ mail, news, now = Date.now(), timeZone = 'UTC' }) {
  const today = localDay(now, timeZone)
  const [, month, date] = today.split('-').map(Number)
  const hasMail = mail && (mail.todo.length || mail.dates.length)
  if (!hasMail && !news) return undefined

  const overview = []
  if (mail) overview.push(hasMail ? `邮件 ${mail.todo.length} 封要处理、${mail.dates.length} 个日期临近` : '邮件没有要处理的')
  if (news) overview.push(`新闻 ${news.title.replace(/ · .*$/, '')}`)

  const parts = [overview.join('；')]
  if (hasMail) parts.push(['【邮件】', ...mailLines(mail, today)].join('\n'))
  if (news) parts.push([`【${news.title.replace(/ · .*$/, '')}】`, news.summary].join('\n'))
  return { title: `早报 · ${month}月${date}日`, summary: parts.join('\n\n') }
}
