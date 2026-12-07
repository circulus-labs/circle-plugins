// Picking the feed: one model call reads USER.md, what is already in the feed (what the user
// liked, hid, opened, and skipped), and the candidates from the searches and subscriptions, and
// answers which to post with a title, a short summary and a reason in the user's language.
import { complete, parseJsonObject } from './llm.js'

const TITLE_LIMIT = 300
const SUMMARY_LIMIT = 2000
const REASON_LIMIT = 200
const DAY = 86_400_000

const PICK_SYSTEM = `You pick items for one user's personal news feed (动态 in their assistant, Circle). USER.md below describes the user; the candidates come from web searches on their topics.

- Pick up to {{count}} candidates the user would most want to read now, best first: specific to their interests and work, new (prefer the last few days), substantive. Skip ads, listicles, SEO pages, homepages, search or tag pages, and anything without real news or content. Fewer is fine; pick none if nothing is good.
- Items show as picture cards. When two candidates are about equally good, prefer the article on a news site, magazine or blog (they have a picture to show) over a journal or paper-index page, a PDF or a forum thread.
- Vary the topics. Skip anything that repeats a story already in the feed, and anything like what the user hid or lists under 不感兴趣.
- Learn from what the user reads: more like what they opened or liked, less like what they left unopened. Topics they rarely open get fewer picks, not none.
- "(订阅)" marks a feed the user subscribed to themselves; "also in: …" means other outlets ran the same story (a sign it matters).
- For each pick write, in the language USER.md is written in:
  - title: short and plain (about 30 Chinese characters or 12 words), no clickbait;
  - summary: 2 or 3 sentences on what happened and why it matters, using only the candidate's text (do not invent facts or numbers);
  - topic: the USER.md topic it belongs to, short;
  - reason: under 25 Chinese characters or 12 words, why this user in particular would care.

Answer with JSON only: {"items":[{"i":<candidate number>,"title":"…","summary":"…","topic":"…","reason":"…"}]}`

const clip = (text, limit) => {
  const value = String(text ?? '').trim()
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
}

const day = ms => (ms ? new Date(ms).toISOString().slice(0, 10) : 'date unknown')

/**
 * What the user reads in the feed. Opens are known only since the client reports them, so an item
 * counts as skipped only if it came after the first item ever opened and sat for a day unopened
 * (and not liked or hidden). `topics` is the share opened (or liked) per topic, most-read first.
 */
export function readingSignals(recent = [], now = Date.now()) {
  const news = recent.filter(r => r.kind !== 'note')
  const opened = news.filter(r => r.openedAt)
  if (opened.length === 0) return { opened: [], skipped: [], topics: [] }
  const since = Math.min(...opened.map(r => r.createdAt ?? now))
  const settled = news.filter(r => !r.hidden && (r.createdAt ?? now) >= since && (r.openedAt || r.liked || now - (r.createdAt ?? now) > DAY))
  const skipped = settled.filter(r => !r.openedAt && !r.liked)
  const byTopic = new Map()
  for (const r of settled) {
    const topic = r.topic ?? 'other'
    const t = byTopic.get(topic) ?? { topic, shown: 0, read: 0 }
    t.shown += 1
    if (r.openedAt || r.liked) t.read += 1
    byTopic.set(topic, t)
  }
  const topics = [...byTopic.values()].filter(t => t.shown >= 2).sort((a, b) => b.read / b.shown - a.read / a.shown || b.shown - a.shown)
  return { opened: opened.slice(0, 20), skipped: skipped.slice(0, 20), topics }
}

/** The prompt's text (exported for tests). */
export function pickPrompt({ profile, candidates, recent = [], now = Date.now() }) {
  // Only news: notes (task results, Circle's own guide) are not stories to avoid or signals of taste.
  const news = recent.filter(r => r.kind !== 'note')
  const shown = news.filter(r => !r.hidden).slice(0, 40)
  const liked = news.filter(r => r.liked).slice(0, 20)
  const hidden = news.filter(r => r.hidden).slice(0, 20)
  const reading = readingSignals(recent, now)
  const list = items => items.map(r => `- ${r.title}${r.topic ? ` (${r.topic})` : ''}`).join('\n')
  const marks = c => [c.subscribed ? '(订阅)' : '', c.alsoIn?.length ? `also in: ${c.alsoIn.slice(0, 4).join(', ')}` : ''].filter(Boolean).join(', ')
  return [
    `Today is ${day(now)}.`,
    `USER.md:\n<<<\n${profile}\n>>>`,
    shown.length ? `Already in the feed (do not repeat these stories):\n${list(shown)}` : '',
    liked.length ? `The user liked:\n${list(liked)}` : '',
    hidden.length ? `The user hid (avoid things like these):\n${list(hidden)}` : '',
    reading.opened.length ? `The user opened (read):\n${list(reading.opened)}` : '',
    reading.skipped.length ? `Shown for a day or more and never opened:\n${list(reading.skipped)}` : '',
    reading.topics.length ? `How much the user reads each topic (opened or liked / shown): ${reading.topics.map(t => `${t.topic} ${t.read}/${t.shown}`).join(', ')}` : '',
    `Candidates:\n${candidates
      .map((c, i) => `[${i}] ${clip(c.title, 200)} — ${c.source ?? 'unknown source'}, ${day(c.publishedAt)}, topic: ${c.topic}${marks(c) ? `, ${marks(c)}` : ''}\n    ${clip(c.snippet, 500) || '(no text)'}`)
      .join('\n')}`,
  ]
    .filter(Boolean)
    .join('\n\n')
}

/**
 * Asks the model which candidates to post; answers FeedItemInputs (newest-first order is the
 * model's order: its best pick first). Invalid picks are dropped, not fatal.
 */
export async function pickItems({ llm, model, profile, candidates, recent, count = 8, now = Date.now(), signal }) {
  if (candidates.length === 0) return []
  const system = PICK_SYSTEM.replace('{{count}}', String(count))
  const answer = await complete(llm, { model, system, prompt: pickPrompt({ profile, candidates, recent, now }), maxTokens: 4000, signal })
  const picks = parseJsonObject(answer).items
  if (!Array.isArray(picks)) return []
  const used = new Set()
  const out = []
  for (const pick of picks) {
    const candidate = Number.isInteger(pick?.i) ? candidates[pick.i] : undefined
    if (!candidate || used.has(pick.i) || typeof pick.title !== 'string' || typeof pick.summary !== 'string') continue
    if (!pick.title.trim() || !pick.summary.trim()) continue
    used.add(pick.i)
    out.push({
      kind: 'news',
      title: clip(pick.title, TITLE_LIMIT),
      summary: clip(pick.summary, SUMMARY_LIMIT),
      url: candidate.url,
      ...(candidate.source ? { source: clip(candidate.source, 100) } : {}),
      topic: clip(typeof pick.topic === 'string' && pick.topic.trim() ? pick.topic : candidate.topic, 60),
      ...(typeof pick.reason === 'string' && pick.reason.trim() ? { reason: clip(pick.reason, REASON_LIMIT) } : {}),
      ...(candidate.publishedAt ? { publishedAt: candidate.publishedAt } : {}),
    })
    if (out.length >= count) break
  }
  return out
}
