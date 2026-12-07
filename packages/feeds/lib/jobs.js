// The feed's background work in a Circle agent: every little while, ask the gateway for the feed's
// state; when a device asked for a refresh, or the last one is old enough, look for news on the
// USER.md topics and subscriptions, drop stories already shown, and post the best; about once a
// day, if there was new conversation, rewrite USER.md from it; and each morning post the brief
// (早报): the mail that needs the user and dates coming up, then the day's top 5 news. The jobs run on the user's chosen model and report to the gateway, which shows
// the state (refreshing, last error) in the client's 动态 panel.
import { briefNote, mailBrief } from './brief.js'
import { dedupeCandidates } from './dedupe.js'
import { dailyDigest, localDay, localHour } from './digest.js'
import { LlmError } from './llm.js'
import { pickItems } from './pick.js'
import { profileSubscriptions, profileTopics, readProfile, rewriteProfile, writeProfile } from './profile.js'
import { fetchPreviewImage, gatherCandidates, SearchFailed, urlKey } from './sources.js'

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** Original titles of posted stories kept for de-duplication. */
const SHOWN_KEEP = 300
const SHOWN_DAYS = 14

export const DEFAULTS = {
  /** How often the feed refreshes by itself. */
  refreshEveryHours: 6,
  /** After a failed refresh, try again sooner than that. */
  retryAfterHours: 1,
  /** How often USER.md is rewritten (only when there was new conversation). */
  profileEveryHours: 24,
  /** User messages needed before the profile is rewritten (the first one needs fewer). */
  profileMinMessages: 6,
  firstProfileMinMessages: 2,
  /** With no USER.md yet, look this often for enough conversation to write one (no model call until there is). */
  firstProfileCheckMinutes: 2,
  /** Items per refresh. */
  itemsPerRefresh: 8,
  /** How often to ask the gateway whether there is work (a device's refresh request is noticed within this). */
  pollSeconds: 15,
  /** Wait after start-up before the first check. */
  startDelaySeconds: 10,
  /** Local hour after which the day's top 5 is posted (null: no daily digest). */
  digestHour: 8,
  /** The user's time zone for the digest hour (default: the container's). */
  timeZone: undefined,
}

export class JobError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

export class FeedJobs {
  constructor({ gateway, settings, llm, web, http = globalThis.fetch, now = Date.now, profilePath, state, config = {}, log = () => {} }) {
    this.gateway = gateway
    this.settings = settings
    this.llm = llm
    this.web = web
    this.http = http
    this.now = now
    this.profilePath = profilePath
    this.state = state
    this.options = { ...DEFAULTS, ...config }
    this.model = config.model
    this.log = log
    this.running = undefined
    this.controller = new AbortController()
    this.nextProfileCheck = 0
    this.nextDigestTry = 0
    this.timeZone = this.options.timeZone ?? (process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  }

  /** Starts polling; answers the function that stops it (and aborts a job in flight). */
  start() {
    let timer
    const loop = async () => {
      await this.tick().catch(error => this.log(`feed check failed: ${error.message}`))
      if (!this.controller.signal.aborted) timer = setTimeout(loop, this.options.pollSeconds * 1000)
      timer?.unref?.()
    }
    timer = setTimeout(loop, this.options.startDelaySeconds * 1000)
    timer.unref?.()
    return () => {
      clearTimeout(timer)
      this.controller.abort()
    }
  }

  /** One check: does nothing while a job runs, or while the user has turned 动态 off. */
  async tick() {
    if (this.running) return
    const plugin = await this.settings?.plugin('feeds', this.controller.signal)
    if (plugin && !plugin.enabled) return
    const state = await this.gateway.state(this.controller.signal)
    const now = this.now()
    const noProfile = !readProfile(this.profilePath)
    const requested = Boolean(state.refreshRequestedAt && (!state.lastRefreshAt || state.refreshRequestedAt > state.lastRefreshAt))
    // A refresh asked for with no profile yet tries to write one first.
    const profileDue = noProfile ? requested || now >= this.nextProfileCheck : now >= this.nextProfileCheck && now - (state.profiledAt ?? 0) >= this.options.profileEveryHours * HOUR
    const every = (state.lastError ? Math.min(this.options.retryAfterHours, this.options.refreshEveryHours) : this.options.refreshEveryHours) * HOUR
    // With no profile a refresh can only fail, so it runs when asked (to say why), or right after a first profile is written.
    const refreshDue = requested || (!noProfile && (!state.lastRefreshAt || now - state.lastRefreshAt >= every))
    const refresh = refreshDue ? true : profileDue && noProfile ? 'if-profiled' : false
    const digest = !noProfile && this.digestDue(now)
    if (!profileDue && !refresh && !digest) return
    await this.run({ profile: profileDue, refresh, digest, state })
  }

  /** The day's top 5 is due: past the digest hour, not yet posted today, no failed try in the last hour. */
  digestDue(now) {
    const hour = this.options.digestHour
    if (hour === null || hour === undefined || now < this.nextDigestTry) return false
    return localHour(now, this.timeZone) >= hour && this.state.read().digestDay !== localDay(now, this.timeZone)
  }

  /**
   * Runs the jobs one at a time. `profile: 'force'` rewrites USER.md even with little new
   * conversation; `refresh: 'if-profiled'` refreshes only if there is a USER.md by then.
   * Answers what the refresh did (or undefined when it did not run).
   */
  run({ profile = false, refresh = true, digest = false, state, signal } = {}) {
    if (this.running) return this.running.catch(() => {}).then(() => this.run({ profile, refresh, digest, signal }))
    const job = (async () => {
      const current = state ?? (await this.gateway.state(signal))
      const model = this.model ?? current.model
      if (profile) await this.profile(current, model, profile === 'force', signal)
      if (refresh === 'if-profiled' && !readProfile(this.profilePath)) return undefined
      let result
      try {
        result = refresh ? await this.refresh(model, signal) : undefined
      } finally {
        // The digest ranks what is in the feed already, so a failed refresh does not stop it.
        if (digest) await this.digest(model, signal)
      }
      return result
    })()
    this.running = job.finally(() => (this.running = undefined))
    return this.running
  }

  /** Rewrites USER.md from the conversation since the last time; failures are reported, not thrown. */
  async profile(state, model, force, signal) {
    const now = this.now()
    const saved = this.state.read()
    const current = readProfile(this.profilePath)
    this.nextProfileCheck = now + (current ? HOUR : this.options.firstProfileCheckMinutes * 60_000)
    try {
      const messages = []
      let since = saved.profiledSeq ?? 0
      let latestSeq = since
      for (let page = 0; page < 5; page++) {
        const answer = await this.gateway.history(since, 500, signal)
        messages.push(...answer.messages)
        latestSeq = Math.max(latestSeq, answer.latestSeq ?? since)
        if (answer.messages.length < 500) break
        since = answer.messages.at(-1).seq
      }
      const userMessages = messages.filter(m => m.role === 'user').length
      const needed = current ? this.options.profileMinMessages : this.options.firstProfileMinMessages
      if (!force && userMessages < needed) return
      if (userMessages === 0 && !current) return
      // Notes (task results, Circle's own guide) say little about which news the user wants.
      const recent = await this.gateway.recent(200, signal)
      const reactions = recent.filter(r => r.kind !== 'note' && (r.liked || r.hidden))
      const text = await rewriteProfile({ llm: this.llm, model, current, messages, reactions, recent, now, signal })
      // The user may have edited the file while the model was writing: theirs wins this round.
      if (readProfile(this.profilePath) !== current) return
      writeProfile(this.profilePath, text)
      this.state.write({ ...saved, profiledSeq: latestSeq, profiledAt: now })
      await this.gateway.report({ profiledAt: now }, signal)
      this.log(`USER.md rewritten from ${messages.length} messages`)
    } catch (error) {
      if (signal?.aborted || this.controller.signal.aborted) throw error
      this.log(`rewriting USER.md failed: ${error.message}`)
      await this.gateway.report({ lastError: { code: 'profile_failed', message: `更新画像失败：${error.message}` } }, signal).catch(() => {})
    }
  }

  /** Looks for news on the USER.md topics and posts the best. Reports its outcome; answers `{ created, items }`. */
  async refresh(model, signal) {
    const any = [signal, this.controller.signal].filter(Boolean)
    const abort = AbortSignal.any(any)
    await this.gateway.report({ refreshing: true }, abort)
    try {
      const profile = readProfile(this.profilePath)
      const topics = profileTopics(profile)
      const subscriptions = profileSubscriptions(profile)
      if (!profile || topics.length + subscriptions.length === 0)
        throw new JobError('no_profile', '还不知道你关注什么：多和 Circle 聊几句，或者在工作区的 USER.md 里「关注的话题」下写几行（「- 话题 — 搜索词」）。')
      if (!model?.provider || !model?.model) throw new JobError('no_model', '还没有选模型，先在设置里选一个。')
      const recent = await this.gateway.recent(200, abort)
      const known = new Set(recent.filter(r => r.url).map(r => urlKey(r.url)))
      let candidates
      try {
        candidates = await gatherCandidates({ web: this.web, http: this.http, topics, subscriptions, known, now: this.now(), signal: abort, log: this.log })
      } catch (error) {
        if (error instanceof SearchFailed) throw new JobError('search_failed', `搜索新闻失败：${error.message}`)
        throw error
      }
      const saved = this.state.read()
      const shown = (saved.shown ?? []).filter(s => this.now() - s.at < SHOWN_DAYS * DAY)
      const found = candidates.length
      const deduped = dedupeCandidates(candidates, shown.map(s => s.title))
      candidates = deduped.candidates
      let items = []
      try {
        // Ask for a few more than will be shown, so the ones with a picture can win.
        const count = this.options.itemsPerRefresh
        items = await pickItems({ llm: this.llm, model, profile, candidates, recent, count: count + Math.ceil(count / 2), now: this.now(), signal: abort })
      } catch (error) {
        if (error instanceof LlmError) throw new JobError('model_failed', `挑选内容时模型出错：${error.message}`)
        throw error
      }
      const pictures = await this.fetchPictures(items, abort)
      items = preferPictured(items, pictures, this.options.itemsPerRefresh)
      let posted = { items: [], created: 0 }
      if (items.length) posted = await this.gateway.post(items, abort)
      // Remember the stories' original titles (the posted titles are rewritten, often in another language).
      const original = new Map(candidates.map(c => [urlKey(c.url), c.title]))
      const added = posted.items.map(item => item.url && original.get(urlKey(item.url))).filter(Boolean)
      if (added.length) this.state.write({ ...this.state.read(), shown: [...added.map(title => ({ title, at: this.now() })), ...shown].slice(0, SHOWN_KEEP) })
      await this.gateway.report({ refreshing: false, lastRefreshAt: this.now(), lastError: null }, abort)
      this.log(`feed refreshed: ${found} found, ${deduped.repeats} repeats and ${deduped.merged} duplicates dropped, ${posted.created} new items`)
      // Pictures were fetched already; uploading them after the report lets the items show at once.
      const fresh = posted.items.filter(item => item.url && !item.image && pictures.has(item.url))
      void this.attachImages(fresh, pictures, abort)
      return { created: posted.created, items: posted.items, candidates: candidates.length }
    } catch (error) {
      const code = error instanceof JobError ? error.code : abort.aborted ? 'aborted' : 'failed'
      const message = error instanceof JobError ? error.message : abort.aborted ? '刷新被中止了。' : `刷新失败：${error.message}`
      this.log(`feed refresh failed (${code}): ${error.message}`)
      await this.gateway.report({ refreshing: false, lastRefreshAt: this.now(), lastError: { code, message } }).catch(() => {})
      throw error instanceof JobError ? error : new JobError(code, message)
    }
  }

  /**
   * Posts the morning brief: the mail part, and the day's top 5 ranked from the news posted since
   * the last digest (kept for tomorrow's comparison). Failures are logged and tried again an hour later.
   */
  async digest(model, signal) {
    const now = this.now()
    const day = localDay(now, this.timeZone)
    try {
      const profile = readProfile(this.profilePath)
      if (!profile || !model?.provider) return
      const saved = this.state.read()
      if (saved.digestDay === day) return
      const recent = await this.gateway.recent(200, signal)
      const before = new Set((saved.digestTop ?? []).map(t => t.id))
      const since = Math.max(saved.digestAt ?? 0, now - DAY)
      const items = recent.filter(r => r.kind !== 'note' && !r.hidden && !before.has(r.id) && r.createdAt > since)
      const result = await dailyDigest({ llm: this.llm, model, profile, items, recent, yesterday: saved.digestTop ?? [], now, timeZone: this.timeZone, signal })
      const mail = await this.mailPart(since, now, signal)
      const note = briefNote({ mail, news: result?.note, now, timeZone: this.timeZone })
      if (note) await this.gateway.post([{ kind: 'note', topic: '早报', ...note }], signal)
      this.state.write({ ...this.state.read(), digestDay: day, ...(result ? { digestAt: now, digestTop: result.top } : {}) })
      this.log(note ? `morning brief posted (${result ? `top ${result.top.length}` : 'no news'}, ${mail ? `${mail.todo.length} mail, ${mail.dates.length} dates` : 'no Gmail'})` : `no morning brief: ${items.length} new items`)
      return result
    } catch (error) {
      if (signal?.aborted || this.controller.signal.aborted) throw error
      this.nextDigestTry = now + HOUR
      this.log(`daily digest failed: ${error.message}`)
      return undefined
    }
  }

  /**
   * The brief's mail part, or undefined when Gmail is not connected or the gateway cannot say.
   * Mail to act on counts from `since` (the last brief); dates come from two weeks of alerts.
   */
  async mailPart(since, now, signal) {
    try {
      const connectors = await this.gateway.connectors(signal)
      if (!connectors.some(c => c.id === 'gmail')) return undefined
      const alerts = await this.gateway.mail(now - 14 * DAY, signal)
      return mailBrief(alerts, { now, since, timeZone: this.timeZone })
    } catch (error) {
      if (signal?.aborted) throw error
      this.log(`morning brief without mail: ${error.message}`)
      return undefined
    }
  }

  /** Fetches each picked page's header picture, a few at a time; answers url → bytes for the ones that have one. */
  async fetchPictures(items, signal) {
    const pictures = new Map()
    const queue = items.filter(item => item.url)
    const worker = async () => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        if (signal.aborted) return
        const bytes = await fetchPreviewImage(this.http, item.url, signal).catch(() => undefined)
        if (bytes) pictures.set(item.url, bytes)
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()])
    return pictures
  }

  async attachImages(items, pictures, signal) {
    for (const item of items) {
      if (signal.aborted) return
      await this.gateway.putImage(item.id, pictures.get(item.url), signal).catch(error => this.log(`picture for ${item.id} refused: ${error.message}`))
    }
  }
}

/**
 * Keeps `count` of the picked items, best first, but lets an item with a picture
 * take the place of one without: the feed is a wall of cards and pictures carry it.
 * The model's top pick always stays.
 */
export function preferPictured(items, pictures, count) {
  if (items.length <= count) return items
  const [top, ...rest] = items
  const has = item => item.url && pictures.has(item.url)
  const keep = new Set([top, ...rest.filter(has).slice(0, count - 1)])
  for (const item of rest) if (keep.size < count) keep.add(item)
  return items.filter(item => keep.has(item))
}
