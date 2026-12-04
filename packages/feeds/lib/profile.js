// USER.md: a short profile of the user in the workspace. Circle writes it from the conversation
// (and the user's likes and hides in 动态), the user may edit it, the agent reads it at the start of
// every step, and the feed is picked by its 关注的话题 lines ("- topic — search query").
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { complete, LlmError } from './llm.js'

export const PROFILE_LIMIT = 6000
const MAX_TOPICS = 8
const HISTORY_CHARS = 40_000

const TOPICS_HEADING = /^#{2,3}\s*(关注|话题|interests|topics)/i
const AVOID_HEADING = /^#{2,3}\s*(不感兴趣|不想看|not interested|avoid)/i

/** The profile's text, or undefined when there is none yet. */
export function readProfile(path) {
  try {
    const text = readFileSync(path, 'utf8').trim()
    return text || undefined
  } catch {
    return undefined
  }
}

/** Writes the profile whole (a temporary file, then a rename, so a reader never sees half of it). */
export function writeProfile(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${text.trim()}\n`)
  renameSync(temporary, path)
}

/** The bullet lines under the first heading that matches. */
function sectionLines(markdown, heading) {
  const lines = markdown.split('\n')
  const start = lines.findIndex(line => heading.test(line.trim()))
  if (start < 0) return []
  const out = []
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,3}\s/.test(line.trim())) break
    const item = /^\s*[-*+]\s+(.+)$/.exec(line)?.[1]?.trim()
    if (item && !/^[（(]?(无|none|n\/a)[)）]?$/i.test(item)) out.push(item)
  }
  return out
}

/** The topics to look for news on: `{ topic, query }`, most important first. */
export function profileTopics(markdown = '') {
  return sectionLines(markdown, TOPICS_HEADING)
    .map(line => {
      const [topic, ...rest] = line.split(/\s+[—–]\s+|\s+--\s+|\s*——\s*/)
      const clean = s => s.replace(/\*\*/g, '').trim()
      const query = clean(rest.join(' ')) || clean(topic)
      return { topic: clean(topic), query }
    })
    .filter(t => t.topic && t.query)
    .slice(0, MAX_TOPICS)
}

/** What the user does not want to see, as written in the profile. */
export function profileAvoid(markdown = '') {
  return sectionLines(markdown, AVOID_HEADING)
}

/** The profile for the system prompt, re-read only when the file changes. */
export function profileReader(path) {
  let cached
  return () => {
    let mtime
    try {
      mtime = statSync(path).mtimeMs
    } catch {
      cached = undefined
      return undefined
    }
    if (cached?.mtime !== mtime) cached = { mtime, text: readProfile(path)?.slice(0, PROFILE_LIMIT) }
    return cached.text
  }
}

const PROFILE_SYSTEM = `You keep USER.md, a short profile of one user. Their personal assistant (Circle) reads it at the start of every conversation, and picks news for the user's feed (动态) by its topics. Rewrite the file from the current version and the new conversation.

Rules:
- Write in the language the user mostly writes in.
- Keep everything in the current file that is still true, above all lines the user wrote or edited; change a line only when the conversation clearly says otherwise. Drop what is clearly over.
- Only lasting facts and preferences: who they are (study, work, where they live, languages), what they are working on, how they like answers, what they care about. Not one-off chores or things said in passing.
- Never write secrets or sensitive details: passwords, keys, tokens, account or card numbers, ID numbers, health conditions, exact addresses, or private details about other people.
- Under 2500 characters. Short bullet lines.
- Use exactly these headings, in this order:

# USER.md
(one line in the user's language saying Circle keeps this from your conversations and the user may edit it, e.g. "Circle 根据对话整理，你可以直接改。")

## 关于我
- ...

## 偏好
- ...

## 关注的话题
- <topic> — <a web search query that finds recent news or new work on it>

## 不感兴趣
- ...

For 关注的话题 give 3 to 8 lines, most important first, specific to this user (not "technology"), each with a search query that would surface news, releases or papers from the last few days, e.g. "- 加密货币价格预测 — crypto price prediction machine learning latest". Use the user's likes and hides in the feed: more of what they like, nothing like what they hid (note those under 不感兴趣).

Answer with the file only, no code fences.`

/** The conversation for the profile prompt, newest kept when it is long. */
function transcript(messages) {
  const lines = messages.map(m => {
    const limit = m.role === 'user' ? 2000 : 600
    const text = m.text.length > limit ? `${m.text.slice(0, limit)}…` : m.text
    return `[${new Date(m.time).toISOString().slice(0, 10)} ${m.role}] ${text.replace(/\s*\n\s*/g, ' ')}`
  })
  const kept = []
  let size = 0
  for (const line of lines.reverse()) {
    if (size + line.length > HISTORY_CHARS) break
    kept.unshift(line)
    size += line.length
  }
  return kept.join('\n')
}

/** Asks the model for a new USER.md. Throws LlmError when the answer is not a usable profile. */
export async function rewriteProfile({ llm, model, current, messages, reactions = [], now = Date.now(), signal }) {
  const liked = reactions.filter(r => r.liked).map(r => `- ${r.title}${r.topic ? ` (${r.topic})` : ''}`)
  const hidden = reactions.filter(r => r.hidden).map(r => `- ${r.title}${r.topic ? ` (${r.topic})` : ''}`)
  const prompt = [
    `Today is ${new Date(now).toISOString().slice(0, 10)}.`,
    `Current USER.md:\n${current ? `<<<\n${current}\n>>>` : '(none yet: write the first version)'}`,
    `New conversation since the last update, oldest first:\n${transcript(messages) || '(nothing new)'}`,
    liked.length ? `Feed items the user liked:\n${liked.slice(0, 30).join('\n')}` : '',
    hidden.length ? `Feed items the user hid:\n${hidden.slice(0, 30).join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n')
  const answer = await complete(llm, { model, system: PROFILE_SYSTEM, prompt, maxTokens: 3000, signal })
  const text = answer.replace(/^```(?:markdown|md)?\s*/i, '').replace(/```\s*$/, '').trim()
  if (!text.split('\n').some(line => TOPICS_HEADING.test(line.trim()))) throw new LlmError('the profile came back without 关注的话题')
  if (text.length > PROFILE_LIMIT) throw new LlmError('the profile came back too long')
  return text
}

/** The plugin's own bookkeeping (how far the conversation was read), next to dsh's other files. */
export class ProfileState {
  constructor(path) {
    this.path = path
  }

  read() {
    try {
      return existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8')) : {}
    } catch {
      return {}
    }
  }

  write(state) {
    mkdirSync(dirname(this.path), { recursive: true })
    writeFileSync(this.path, `${JSON.stringify(state, null, 2)}\n`)
  }
}
