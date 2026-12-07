// The user's voice for drafted replies: a short style note written from mail they sent.
//
// About once a week (while Gmail is connected with read access), the plugin reads the user's
// recent sent mail, cuts the quoted parts, and one model call writes a few lines on how they write:
// languages and when, greetings and sign-offs they really use, length, tone, habits. The note
// holds style only — no names, addresses or other facts from the mail — and goes into the Gmail
// guide in the system prompt, so drafts sound like the user. It is a plain file the user can read
// or delete (`$DSH_HOME/circle-gmail-voice.md`).
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { read, search } from './gmail.js'
import { complete } from './llm.js'

export const VOICE_QUERY = 'in:sent newer_than:180d'
const SAMPLE = 25
const PER_MESSAGE = 1200
const DAY = 86_400_000

export const VOICE_SYSTEM = `You study how one person writes email, from messages they sent, and write a short style guide that their assistant follows when drafting replies for them.
Cover: which languages they write in and to whom (by kind of recipient, e.g. "English to professors and offices, Chinese to friends"); the greetings and sign-offs they actually use (quote them); typical length; formality and tone; habits (bullet points, emoji, exclamation marks, how they say thanks or ask for things).
Write style only. Never include names of people or organisations, email addresses, phone numbers, amounts, dates or any other fact from the messages.
At most 12 short bullet lines, in English. Answer with the bullets only.`

/** Strips quoted replies and forwarded parts: what the user wrote themselves. */
export function ownWords(body) {
  const lines = String(body ?? '').split('\n')
  const out = []
  for (const line of lines) {
    if (/^\s*>/.test(line)) continue
    if (/^On .+wrote:\s*$/i.test(line) || /^-{2,}\s*(Original Message|Forwarded message)/i.test(line) || /^在.+写道[:：]\s*$/.test(line) || /^From: .+/.test(line)) break
    out.push(line)
  }
  return out.join('\n').trim()
}

/** The saved note, or undefined. Cached by the file's modification time. */
let cache = { file: undefined, mtime: 0, text: undefined }
export function loadVoice(file) {
  try {
    if (!file || !existsSync(file)) return undefined
    const mtime = statSync(file).mtimeMs
    if (cache.file === file && cache.mtime === mtime) return cache.text
    const text = readFileSync(file, 'utf8').trim() || undefined
    cache = { file, mtime, text }
    return text
  } catch {
    return undefined
  }
}

export class VoiceKeeper {
  constructor({ file, withToken, http, llm, gateway, now = Date.now, log = () => {}, everyDays = 7 }) {
    Object.assign(this, { file, withToken, http, llm, gateway, now, log, everyDays })
    this.running = undefined
  }

  due() {
    try {
      return !existsSync(this.file) || this.now() - statSync(this.file).mtimeMs > this.everyDays * DAY
    } catch {
      return true
    }
  }

  /** Rewrites the note when it is due and Gmail can be read. Never throws; answers the new text or undefined. */
  async tick(connector, signal) {
    if (this.running || !connector || !this.due()) return undefined
    this.running = this.write(signal)
      .catch(error => {
        this.log(`voice note failed: ${error.message}`)
        return undefined
      })
      .finally(() => (this.running = undefined))
    return this.running
  }

  async write(signal) {
    const model = this.gateway.chosenModel()
    if (!model) return undefined
    const samples = await this.withToken(signal, async token => {
      const { messages } = await search(this.http, token, VOICE_QUERY, SAMPLE, signal)
      const out = []
      for (const m of messages) {
        const words = ownWords((await read(this.http, token, m.id, signal)).body)
        if (words.length >= 20) out.push(words.slice(0, PER_MESSAGE))
      }
      return out
    })
    if (samples.length < 3) return undefined // too little to say anything about a style
    const prompt = `Messages the person sent (newest first), separated by ====:\n\n${samples.join('\n\n====\n\n')}`
    const text = (await complete(this.llm, { model, system: VOICE_SYSTEM, prompt, maxTokens: 1200, signal })).trim()
    if (!text) return undefined
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, `${text}\n`, { mode: 0o600 })
    renameSync(tmp, this.file)
    this.log(`voice note written from ${samples.length} sent messages`)
    return text
  }
}
