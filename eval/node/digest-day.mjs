// Module B: one day's top 5 from three systems, for the user to rate blind.
//
//   node digest-day.mjs --data <private dir> --profile ~/.circle/workspace/USER.md --day 2026-12-07 --model gpt-6-luna
//
// All three see the same day: Google News for each USER.md topic in a window ending that day
// (Circle itself searches with DeepSeek first; here both use Google News, so the comparison is
// about choosing, not searching), plus the user's 订阅 feeds (live feeds only hold recent entries,
// so a past day has few or none of them).
//   circle   the product's pipeline: near-duplicates merged (dedupe.js), the pick (pick.js),
//            then the daily top 5 (digest.js), all with the plugin's own prompts.
//   plain    "plain LLM with the same input": USER.md and the same raw candidates, one plain
//            question for the five to read today.
//   generic  a generic digest: Google News Technology top stories (live day), or Google News'
//            first five for "technology" in the window (a past day). Not personalised.
// Writes <data>/digest/<day>.json. Items are shown by their original headline and source so
// the rater cannot tell which system picked what.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { dedupeCandidates } from '../../packages/feeds/lib/dedupe.js'
import { dailyDigest } from '../../packages/feeds/lib/digest.js'
import { complete, parseJsonObject } from '../../packages/feeds/lib/llm.js'
import { pickItems } from '../../packages/feeds/lib/pick.js'
import { profileSubscriptions, profileTopics } from '../../packages/feeds/lib/profile.js'
import { gatherCandidates, newsRss, parseFeed, urlKey } from '../../packages/feeds/lib/sources.js'
import { llmFor } from './openai-llm.mjs'

const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Singapore' }).format(new Date())
const { values: opts } = parseArgs({
  options: {
    data: { type: 'string' },
    profile: { type: 'string', default: join(homedir(), '.circle', 'workspace', 'USER.md') },
    day: { type: 'string', default: today },
    model: { type: 'string', default: 'gpt-6-luna' },
    tz: { type: 'string', default: 'Asia/Singapore' },
  },
})
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
const day = opts.day
const live = day === today
const window = { after: addDays(day, -1), before: addDays(day, 1) }
// The digest is read in the morning: the day ends at 09:00 local time (or now, when that is earlier).
const now = Math.min(Date.now(), Date.parse(`${day}T09:00:00+08:00`) + (live ? 15 * 3_600_000 : 0))

const { llm, model } = llmFor(opts.model)
const costLine = dollars => (dollars === undefined ? 'price not listed' : `≈ $${dollars.toFixed(4)}`)
const profile = readFileSync(opts.profile, 'utf8')
const topics = profileTopics(profile)
const subscriptions = profileSubscriptions(profile)
const log = line => console.error(`  ${line}`)

const raw = await gatherCandidates({ http: fetch, topics, subscriptions, window, now, log })
console.log(`${day}: ${raw.length} candidates from ${topics.length} topics and ${subscriptions.length} subscriptions`)

// circle
const { candidates, merged } = dedupeCandidates(raw)
const picks = await pickItems({ llm, model, profile, candidates, recent: [], count: 12, now })
const asFeed = picks.map((p, n) => ({ ...p, id: `pick_${n}`, createdAt: now - n }))
const digest = await dailyDigest({ llm, model, profile, items: asFeed, now, timeZone: opts.tz })
const circleTop = (digest?.top ?? []).map(t => asFeed.find(f => f.id === t.id)?.url).filter(Boolean)

// plain
const PLAIN = `This is my profile and today's news. Which 5 should I read today? Answer JSON only: {"top":[<candidate numbers, best first>]}\n\n`
const plainPrompt = `${PLAIN}My profile:\n${profile}\n\nNews:\n${raw.map((c, i) => `[${i}] ${c.title} — ${c.source ?? ''}\n    ${(c.snippet ?? '').slice(0, 300)}`).join('\n')}`
const plainAnswer = parseJsonObject(await complete(llm, { model, system: '', prompt: plainPrompt, maxTokens: 800 }))
const plainTop = [...new Set((plainAnswer.top ?? []).filter(i => Number.isInteger(i) && raw[i]))].slice(0, 5).map(i => raw[i].url)

// generic
let generic
let genericMethod
if (live) {
  genericMethod = 'Google News Technology top stories (SG, English), live'
  const res = await fetch('https://news.google.com/rss/headlines/section/topic/TECHNOLOGY?hl=en-SG&gl=SG&ceid=SG:en', { headers: { 'user-agent': 'Mozilla/5.0 (compatible; CircleEval/0.1)' } })
  generic = parseFeed(await res.text(), 'Google News').slice(0, 5)
  for (const g of generic) {
    const m = / - ([^-]{2,60})$/.exec(g.title)
    if (m) [g.title, g.source] = [g.title.slice(0, -m[0].length), m[1]]
  }
} else {
  genericMethod = `Google News search "technology" ${window.after}..${window.before} (SG, English), first five`
  generic = (await newsRss(fetch, 'technology', undefined, window)).slice(0, 5)
}

// One record per story, by link.
const items = {}
const add = c => {
  const key = urlKey(c.url)
  items[key] ??= { url: c.url, title: c.title, source: c.source ?? '', snippet: (c.snippet ?? '').slice(0, 400), publishedAt: c.publishedAt ?? null, topic: c.topic ?? null }
  return key
}
const byUrl = new Map(raw.map(c => [c.url, c]))
const out = {
  day,
  live,
  generatedAt: new Date().toISOString(),
  model: opts.model,
  genericMethod,
  candidates: raw.length,
  duplicatesMerged: merged,
  systems: {
    circle: circleTop.map(url => add(byUrl.get(url) ?? { url, title: url })),
    plain: plainTop.map(url => add(byUrl.get(url))),
    generic: generic.map(add),
  },
  items,
  circleNote: digest?.note ?? null,
}
const dir = join(opts.data, 'digest')
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, `${day}.json`), JSON.stringify(out, null, 1))
const overlap = out.systems.circle.filter(k => out.systems.plain.includes(k)).length
console.log(`  circle ${out.systems.circle.length}, plain ${out.systems.plain.length} (${overlap} shared with circle), generic ${out.systems.generic.length}; ${merged} near-duplicates merged`)
console.log(`  ${llm.usage.calls} calls, ${llm.usage.input} in / ${llm.usage.output} out tokens, ${costLine(llm.cost(opts.model))}`)
