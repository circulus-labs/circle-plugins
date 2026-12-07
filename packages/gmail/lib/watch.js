// The mail watch: Circle's agent looks at the user's inbox on its own and tells them about mail
// that matters, without being asked (module A: inbox and deadlines; module E: life admin).
//
// Every minute it asks the gateway whether Gmail is connected and the watch is on (the user's
// switch and interval, Settings → Connectors → Gmail). When a check is due:
//   1. one cheap Gmail call lists the newest inbox ids (promotions, social and forums left out);
//      ids seen before are skipped, so a quiet inbox costs no model call at all;
//   2. the very first check (or after the account changed) only remembers what is there: old mail
//      is not news;
//   3. each new message (not the user's own) is read in full, with the text of up to three PDF
//      attachments, and goes through the extractor (./extract.js): one model call says whether it
//      needs a reply, another action or nothing, and which dated items it holds (deadlines, bills,
//      renewals, appointments); code checks every date against the mail's words and works it out
//      by rule;
//   4. for each dated item, a reminder time by rule (./admin.js) and the user's other things due
//      the same day (their open 目标 and the other new mail) are added;
//   5. the messages that need the user go to the gateway (`POST /v1/agent/connectors/gmail/check`),
//      which records a `mail_alert` and hands it to the agent to tell the user, asking before it
//      adds anything to 目标.
// Failures are reported too, so the settings page can show them; a message that failed is looked
// at again next time, the rest are not.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { findClashes, reminderPlan } from './admin.js'
import { canReadPdf, isPdf, PDF_LIMIT, PDFS_PER_MESSAGE, pdfText } from './attachments.js'
import { ConnectorUnavailable } from './connectors.js'
import { extractMail } from './extract.js'
import { attachmentBytes, GmailError, headlinesOf, listIds, read } from './gmail.js'
import { LlmError } from './llm.js'

const CONNECTOR = 'gmail'
/** The inbox minus Gmail's bulk categories; `newer_than` keeps a long-off agent from a backlog. */
export const WATCH_QUERY = 'in:inbox newer_than:2d -category:promotions -category:social -category:forums'
const LIST_MAX = 50
/** New messages read in one check (the newest); the rest are only marked seen. */
const TRIAGE_MAX = 15
/** Messages read and extracted at the same time. */
const PARALLEL = 3
/** Alerts in one report (the gateway's MAIL_ALERT_LIMIT). */
const ALERT_LIMIT = 10
/** Ids remembered as seen. */
const SEEN_KEEP = 1000
const READ_SCOPES = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.modify', 'https://mail.google.com/']

export class WatchError extends Error {}

/** What the watch remembers between checks, in a small JSON file under DSH_HOME. */
export class WatchState {
  constructor(file) {
    this.file = file
    this.data = this.load()
  }

  load() {
    try {
      if (existsSync(this.file)) return JSON.parse(readFileSync(this.file, 'utf8'))
    } catch {
      // a broken file starts over (one silent baseline check)
    }
    return {}
  }

  save() {
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, `${JSON.stringify(this.data)}\n`, { mode: 0o600 })
    renameSync(tmp, this.file)
  }
}

export class MailWatch {
  /**
   * `gateway`: GatewayConnectors; `withToken(signal, fn)`: runs fn with a Gmail access token;
   * `llm`: dsh's ctx.llm; `state`: WatchState.
   */
  constructor({ gateway, withToken, llm, http, state, now = Date.now, log = () => {}, tickMs = 60_000, timeZone = localZone() }) {
    Object.assign(this, { gateway, withToken, llm, http, state, now, log, tickMs, timeZone })
    this.running = undefined
  }

  /** Starts the timer; answers the function that stops it (for ctx.effect). */
  start() {
    const timer = setInterval(() => void this.tick(), this.tickMs)
    timer.unref?.()
    // A first look soon after start, not at once: the gateway may still be coming up.
    const first = setTimeout(() => void this.tick(), Math.min(this.tickMs, 15_000))
    first.unref?.()
    return () => {
      clearInterval(timer)
      clearTimeout(first)
    }
  }

  /** One timer tick: checks when the watch is on and due. Never throws. */
  async tick() {
    if (this.running) return this.running
    this.running = (async () => {
      try {
        const connector = await this.gateway.connector(CONNECTOR, undefined, { fresh: true })
        const watch = connector?.watch
        if (!connector || !watch?.enabled || !READ_SCOPES.some(s => connector.scopes.includes(s))) return undefined
        const last = this.state.data.lastCheckAt ?? 0
        if (this.now() - last < watch.everyMinutes * 60_000) return undefined
        return await this.check(connector)
      } catch (error) {
        this.log(`mail watch tick failed: ${error.message}`)
        return undefined
      } finally {
        this.running = undefined
      }
    })()
    return this.running
  }

  /** One check now. Answers what was reported: `{ alerts }`, `{ baseline }` or `{ error }`. */
  async check(connector, signal) {
    const data = this.state.data
    data.lastCheckAt = this.now()
    try {
      const ids = await this.withToken(signal, token => listIds(this.http, token, WATCH_QUERY, LIST_MAX, signal))
      // First check, or another account: what is there now is old news.
      if (!Array.isArray(data.seen) || data.account !== connector.account) {
        data.account = connector.account
        data.seen = ids
        this.state.save()
        await this.gateway.reportCheck(CONNECTOR, { alerts: [] }, signal)
        this.log(`mail watch: baseline of ${ids.length} messages`)
        return { baseline: ids.length }
      }
      const seen = new Set(data.seen)
      const fresh = ids.filter(id => !seen.has(id))
      let alerts = []
      let failed = []
      if (fresh.length) ({ alerts, failed } = await this.triage(connector, fresh.slice(0, TRIAGE_MAX), signal))
      // A message whose reading failed stays unseen, so the next check looks again.
      const retry = new Set(failed)
      data.seen = [...fresh.filter(id => !retry.has(id)), ...data.seen].slice(0, SEEN_KEEP)
      this.state.save()
      await this.gateway.reportCheck(CONNECTOR, { alerts }, signal)
      this.log(`mail watch: ${fresh.length} new, ${alerts.length} worth telling${failed.length ? `, ${failed.length} to retry` : ''}`)
      return { alerts }
    } catch (error) {
      // Keep the time (the next check waits its interval), not the new ids.
      this.state.save()
      const message = describe(error)
      await this.gateway.reportCheck(CONNECTOR, { error: message }, signal).catch(() => {})
      this.log(`mail watch check failed: ${message}`)
      return { error: message }
    }
  }

  /**
   * Reads and extracts the new messages. Answers `{ alerts, failed }`: the alerts worth telling
   * and the ids whose reading failed. Throws when every message failed (the check failed).
   */
  async triage(connector, ids, signal) {
    const headlines = await this.withToken(signal, token => headlinesOf(this.http, token, ids, signal))
    const own = (connector.account ?? '').toLowerCase()
    const incoming = headlines.filter(m => !own || !m.from.toLowerCase().includes(own))
    if (incoming.length === 0) return { alerts: [], failed: [] }
    const model = this.gateway.chosenModel()
    if (!model) throw new WatchError('no model is set up in Circle')
    const results = await mapLimit(incoming, PARALLEL, async h => {
      try {
        return { h, r: await this.extract(h, model, signal) }
      } catch (error) {
        if (signal?.aborted) throw error
        this.log(`mail watch: reading ${h.id} failed: ${describe(error)}`)
        return { h, error }
      }
    })
    const failed = results.filter(x => x.error)
    if (failed.length === results.length) throw failed[0].error
    // Worth telling: the mail needs the user, or it carries a date (a renewal notice that needs nothing now).
    const worth = results.filter(x => !x.error && (x.r.triage !== 'ignore' || x.r.items.length > 0))
    const items = worth.flatMap(x => x.r.items)
    const clashes = findClashes(items, items.length ? await this.gateway.reminders(signal) : [], this.timeZone)
    let k = 0
    const alerts = worth.map(({ h, r }) => {
      const first = r.items[0]
      return {
        messageId: h.id,
        ...(h.threadId ? { threadId: h.threadId } : {}),
        from: h.from || '(unknown sender)',
        subject: h.subject || '(无主题)',
        ...(h.internalDate ? { receivedAt: h.internalDate } : {}),
        summary: r.summary || h.subject || '(无主题)',
        ...(r.why ? { why: r.why } : {}),
        ...(r.triage !== 'ignore' ? { triage: r.triage } : {}), // a dated notice that needs nothing now has none
        ...(first ? { deadline: first.time ? `${first.date}T${first.time}` : first.date } : {}),
        ...(r.items.length
          ? {
              items: r.items.map(item => {
                const plan = reminderPlan(item, this.now(), this.timeZone)
                const same = clashes[k++]
                return {
                  kind: item.kind,
                  title: item.title,
                  date: item.date,
                  ...(item.time ? { time: item.time } : {}),
                  ...(item.amount ? { amount: item.amount } : {}),
                  ...(item.quote ? { quote: item.quote } : {}),
                  ...(plan.remindAt ? { remindAt: plan.remindAt, rule: plan.rule } : {}),
                  ...(same.length ? { clashes: same } : {}),
                }
              }),
            }
          : {}),
      }
    })
    return { alerts: alerts.slice(0, ALERT_LIMIT), failed: failed.map(x => x.h.id) }
  }

  /** One message in full, with its PDFs' text, through the extractor. */
  async extract(h, model, signal) {
    const m = await this.withToken(signal, token => read(this.http, token, h.id, signal))
    const attachments = []
    for (const a of m.attachments.filter(isPdf).slice(0, PDFS_PER_MESSAGE)) {
      if (!a.attachmentId || a.size > PDF_LIMIT || !(await canReadPdf())) continue
      try {
        const bytes = await this.withToken(signal, token => attachmentBytes(this.http, token, h.id, a.attachmentId, signal))
        const text = await pdfText(bytes, { signal })
        if (text) attachments.push({ name: a.name, text })
      } catch (error) {
        if (signal?.aborted) throw error
        this.log(`mail watch: PDF ${a.name} of ${h.id} skipped: ${error.message}`)
      }
    }
    const mail = { ...m, receivedAt: m.receivedAt ?? h.internalDate ?? this.now(), attachmentNames: m.attachments.map(a => a.name), attachments }
    return extractMail({ llm: this.llm, model, mail, timeZone: this.timeZone, signal })
  }
}

/** Runs `fn` over `items`, at most `limit` at a time, keeping their order. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let next = 0
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i])
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

/** The agent's time zone (Circle's image sets TZ; the Mac app runs in the user's own). */
function localZone() {
  return process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Singapore'
}

function describe(error) {
  if (error instanceof ConnectorUnavailable || error instanceof GmailError || error instanceof LlmError || error instanceof WatchError) return error.message
  return `unexpected: ${error?.message ?? error}`
}
