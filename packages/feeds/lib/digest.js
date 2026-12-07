// The daily top 5 (今日 Top 5): once a day, at the digest hour, one model call ranks the news that
// came into 动态 since the last digest (by USER.md, what the user reads, and how big the story
// is) and marks the ones that follow up a story in yesterday's top 5. The plugin posts it as a
// note and keeps today's five for tomorrow's comparison.
import { complete, parseJsonObject } from './llm.js'
import { readingSignals } from './pick.js'

export const TOP = 5
const WHY_LIMIT = 120

export const DIGEST_SYSTEM = `You write the daily top ${TOP} for one user's news feed (动态 in their assistant, Circle). USER.md describes the user; the items are what came into their feed since yesterday's digest.

- Pick the ${TOP} items the user would most want to know about today, best first: how much it matters to them (USER.md, what they read), and how big the story is. Vary the topics; never two items on the same story. Fewer is fine when there are not ${TOP} worth it.
- For each, "why": under 25 Chinese characters or 12 words, in the language USER.md is written in, why it matters to this user today.
- "follows": the number of the story in yesterday's top ${TOP} that this item is a new development of, or null when it is a new story. Only the same story counts, not the same topic.

Answer with JSON only: {"top":[{"i":<item number>,"why":"…","follows":<number or null>}]}`

const clip = (text, limit) => {
  const value = String(text ?? '').trim()
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
}

/** The day in a time zone, YYYY-MM-DD. */
export function localDay(ms, timeZone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms))
}

/** The hour (0–23) in a time zone. */
export function localHour(ms, timeZone) {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }).format(new Date(ms)))
}

/** The prompt's text (exported for tests). */
export function digestPrompt({ profile, items, recent = [], yesterday = [], now = Date.now() }) {
  const reading = readingSignals(recent, now)
  return [
    `Today is ${new Date(now).toISOString().slice(0, 10)}.`,
    `USER.md:\n<<<\n${profile}\n>>>`,
    reading.topics.length ? `How much the user reads each topic (opened or liked / shown): ${reading.topics.map(t => `${t.topic} ${t.read}/${t.shown}`).join(', ')}` : '',
    yesterday.length ? `Yesterday's top ${TOP}:\n${yesterday.map((y, n) => `(${n + 1}) ${y.title}${y.topic ? ` [${y.topic}]` : ''}`).join('\n')}` : "Yesterday's top 5: (none)",
    `Items:\n${items
      .map((item, i) => `[${i}] ${clip(item.title, 200)} — ${item.source ?? 'unknown source'}${item.topic ? `, topic: ${item.topic}` : ''}${item.liked ? ', liked' : ''}${item.openedAt ? ', opened' : ''}\n    ${clip(item.summary, 400)}`)
      .join('\n')}`,
  ]
    .filter(Boolean)
    .join('\n\n')
}

/** The note's text: a numbered list, each marked 新 (new story) or 跟进 (a development of yesterday's). */
export function digestNote(top, yesterday, day) {
  const [, month, date] = day.split('-').map(Number)
  const followed = new Set(top.filter(t => t.follows !== undefined).map(t => t.follows))
  const lines = top.map((t, n) => {
    const mark = t.follows !== undefined ? `跟进昨天第 ${t.follows + 1} 条` : '新'
    return `${n + 1}.【${mark}】${t.title}${t.topic ? `（${t.topic}）` : ''}${t.why ? ` — ${t.why}` : ''}`
  })
  const fresh = top.filter(t => t.follows === undefined).length
  const quiet = yesterday.filter((_, n) => !followed.has(n))
  const compare = yesterday.length
    ? `和昨天比：${fresh} 条新故事，${top.length - fresh} 条是昨天的后续${quiet.length && quiet.length < yesterday.length ? `；昨天的「${clip(quiet[0].title, 30)}」等 ${quiet.length} 条今天没有新进展` : ''}。`
    : '这是第一份每日 Top 5，明天起会和前一天比较。'
  return { title: `今日 Top ${top.length} · ${month}月${date}日`, summary: [...lines, '', compare].join('\n') }
}

/**
 * Ranks `items` (news posted since the last digest) and answers `{ top, note }` or undefined when
 * fewer than three items are worth a digest. `top` entries: `{ id, title, topic, why, follows? }`
 * where `follows` is an index into `yesterday`.
 */
export async function dailyDigest({ llm, model, profile, items, recent = [], yesterday = [], now = Date.now(), timeZone = 'UTC', signal }) {
  if (items.length < 3) return undefined
  const prompt = digestPrompt({ profile, items, recent, yesterday, now })
  const answer = parseJsonObject(await complete(llm, { model, system: DIGEST_SYSTEM, prompt, maxTokens: 1500, signal }))
  const picks = Array.isArray(answer.top) ? answer.top : []
  const used = new Set()
  const top = []
  for (const pick of picks) {
    const item = Number.isInteger(pick?.i) ? items[pick.i] : undefined
    if (!item || used.has(pick.i)) continue
    used.add(pick.i)
    const follows = Number.isInteger(pick.follows) && pick.follows >= 1 && pick.follows <= yesterday.length ? pick.follows - 1 : undefined
    top.push({
      id: item.id,
      title: item.title,
      ...(item.topic ? { topic: item.topic } : {}),
      ...(item.url ? { url: item.url } : {}),
      ...(typeof pick.why === 'string' && pick.why.trim() ? { why: clip(pick.why, WHY_LIMIT) } : {}),
      ...(follows !== undefined ? { follows } : {}),
    })
    if (top.length >= TOP) break
  }
  if (top.length === 0) return undefined
  return { top, note: digestNote(top, yesterday, localDay(now, timeZone)) }
}
