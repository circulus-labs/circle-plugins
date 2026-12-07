// The 动态 plugin against a fake dsh context, a fake gateway, a fake model and fake web pages:
// USER.md in the system prompt, the tools, and the background jobs (profile and refresh).
process.env.TZ = 'Asia/Singapore'

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { feedsGatewayFromEnv } from '../lib/gateway.js'
import { apply, formatFeed, profileSection } from '../lib/index.js'
import { FeedJobs, preferPictured } from '../lib/jobs.js'
import { pickPrompt } from '../lib/pick.js'
import { profileAvoid, profileReader, profileTopics, ProfileState } from '../lib/profile.js'
import { previewImageUrl, urlKey } from '../lib/sources.js'

const GATEWAY = 'http://gateway:8081'
const ENV = { CIRCLE_GATEWAY_URL: 'ws://gateway:8081/v1/agent', CIRCLE_AGENT_TOKEN: 'agent-cred' }
const NOW = Date.parse('2026-12-04T09:00:00+08:00')
const DAY = 86_400_000

const PROFILE = `# USER.md
Circle 根据对话整理，你可以直接改。

## 关于我
- NTU 数据科学硕士，在新加坡

## 偏好
- 回答用中文，简洁

## 关注的话题
- 加密货币预测 — crypto price prediction machine learning
- AI 安全 — AI agent security news
- **新加坡科技**

## 不感兴趣
- 娱乐八卦
`

/** A PNG big enough not to count as a tracking pixel. */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2000, 1)])

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'circle-feeds-'))
}

/** The gateway's agent entry for the feed, plus the web pages the plugin may fetch. */
function fakeWorld() {
  const world = {
    state: { refreshing: false },
    model: { provider: 'deepseek-official', model: 'deepseek-flash' },
    plugins: undefined,
    items: [],
    images: new Map(),
    reports: [],
    messages: [],
    rssRequests: 0,
    pages: new Map(),
  }
  let n = 0
  world.fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET'
    if (url.startsWith(GATEWAY)) {
      assert.equal(init.headers.authorization, 'Bearer agent-cred')
      const path = url.slice(GATEWAY.length)
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body
      if (path === '/v1/agent/plugins') return world.plugins ? Response.json({ plugins: world.plugins }) : new Response('{"error":"not found"}', { status: 404 })
      if (path === '/v1/agent/feeds/state' && method === 'GET') return Response.json({ ...world.state, model: world.model })
      if (path === '/v1/agent/feeds/state' && method === 'PUT') {
        world.reports.push(body)
        for (const [key, value] of Object.entries(body)) {
          if (value === null) delete world.state[key]
          else world.state[key] = value
        }
        if (body.refreshing === false) delete world.state.refreshRequestedAt
        return Response.json(world.state)
      }
      if (path.startsWith('/v1/agent/feeds?') && method === 'GET') return Response.json({ items: world.items })
      if (path === '/v1/agent/feeds' && method === 'POST') {
        const answered = body.items.map(input => {
          const known = input.url && world.items.find(i => i.url && urlKey(i.url) === urlKey(input.url))
          if (known) return known
          const item = { id: `feed_${++n}`, kind: 'news', liked: false, hidden: false, createdAt: NOW, ...input }
          world.items.unshift(item)
          return item
        })
        return Response.json({ items: answered, created: answered.filter(i => Number(i.id.slice(5)) > n - body.items.length).length })
      }
      const image = /^\/v1\/agent\/feeds\/(feed_\d+)\/image$/.exec(path)
      if (image && method === 'PUT') {
        world.images.set(image[1], Buffer.from(body))
        return Response.json({ ok: true })
      }
      if (path === '/v1/agent/connectors') return Response.json({ connectors: world.connectors ?? [] })
      if (path.startsWith('/v1/agent/mail')) {
        const since = Number(new URL(url).searchParams.get('since'))
        return Response.json({ alerts: (world.mail ?? []).filter(a => a.alertedAt >= since) })
      }
      if (path.startsWith('/v1/agent/history')) {
        const since = Number(new URL(url).searchParams.get('since'))
        return Response.json({ messages: world.messages.filter(m => m.seq > since), latestSeq: world.messages.at(-1)?.seq ?? 0 })
      }
      throw new Error(`unexpected ${method} ${path}`)
    }
    if (url.startsWith('https://news.google.com/rss/search')) {
      world.rssRequests += 1
      const q = new URL(url).searchParams.get('q')
      return new Response(
        `<?xml version="1.0"?><rss><channel><item><title>${q.split(' ')[0]} 新闻一则 - 联合早报</title><link>https://news.google.com/rss/articles/${world.rssRequests}</link>` +
          `<pubDate>Wed, 03 Dec 2026 10:00:00 GMT</pubDate><description>&lt;a href="x"&gt;摘要&lt;/a&gt;</description><source url="https://zaobao.com">联合早报</source></item></channel></rss>`,
        { headers: { 'content-type': 'application/rss+xml' } },
      )
    }
    const page = world.pages.get(url)
    if (page) return new Response(page.body, { headers: { 'content-type': page.type } })
    return new Response('not found', { status: 404 })
  }
  return world
}

/** A fake model: answers by what the system prompt asks for, and records the calls. */
function fakeLlm(answers) {
  const calls = []
  return {
    calls,
    stream(options) {
      calls.push(options)
      const kind = options.system.includes('You keep USER.md') ? 'profile' : options.system.includes('daily top') ? 'digest' : 'pick'
      const answer = answers[kind]
      return (async function* () {
        if (answer instanceof Error) {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: answer.message } } }
          return
        }
        const text = typeof answer === 'function' ? answer(options) : answer
        for (let i = 0; i < text.length; i += 40) yield { type: 'text-delta', index: 0, text: text.slice(i, i + 40) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

function fakeWeb(results) {
  const queries = []
  return {
    queries,
    async search({ query, maxResults }) {
      queries.push({ query, maxResults })
      if (results instanceof Error) throw results
      return { sources: results[query] ?? [] }
    },
  }
}

function fakeCtx({ llm, web } = {}) {
  const tools = new Map()
  const sections = new Map()
  const effects = []
  return {
    tools: { register: def => tools.set(def.name, def) },
    on: () => () => {},
    effect: (fn, label) => effects.push({ fn, label }),
    systemPrompt: { section: s => sections.set(s.name, s) },
    llm,
    web,
    call: (name, args) => tools.get(name).execute(args, { signal: new AbortController().signal }),
    tools_: tools,
    sections,
    effects,
  }
}

const PICKS = JSON.stringify({
  items: [
    { i: 0, title: '用 Transformer 预测比特币价格的新论文', summary: '一篇新论文用 Transformer 做加密货币价格预测，效果超过 LSTM。', topic: '加密货币预测', reason: '和你的 SC6117 作业相关' },
    { i: 0, title: 'duplicate pick', summary: 'dropped' },
    { i: 99, title: 'out of range', summary: 'dropped' },
    { i: 1, title: 'AI agent 被植入窃密代码', summary: 'PyPI 上的 agent 框架被投毒。', topic: 'AI 安全' },
  ],
})

const searchResults = () => ({
  'crypto price prediction machine learning': [
    { url: 'https://news.example/a1?utm_source=feed', title: 'Transformers beat LSTMs on BTC', snippet: 'A new paper…', publishedAt: '2026-12-03T08:00:00Z' },
    { url: 'https://news.example/old', title: 'Old news', snippet: 'from last month', publishedAt: '2026-10-01T00:00:00Z' },
    { url: 'https://www.news.example/known/', title: 'Already posted', snippet: '' },
  ],
  'AI agent security news': [{ url: 'https://sec.example/b', title: 'Agent framework poisoned on PyPI', snippet: 'Two versions stole credentials.' }],
  新加坡科技: [],
})

test('USER.md: topics, things to avoid, and the system prompt section', () => {
  assert.deepEqual(profileTopics(PROFILE), [
    { topic: '加密货币预测', query: 'crypto price prediction machine learning' },
    { topic: 'AI 安全', query: 'AI agent security news' },
    { topic: '新加坡科技', query: '新加坡科技' },
  ])
  assert.deepEqual(profileAvoid(PROFILE), ['娱乐八卦'])
  assert.deepEqual(profileTopics('# nothing here'), [])
  assert.deepEqual(profileTopics('## Topics\n- LLM agents -- llm agent news\n- (无)\n## Other\n- not a topic'), [{ topic: 'LLM agents', query: 'llm agent news' }])

  assert.match(profileSection(undefined), /no USER\.md in the workspace yet/)
  const section = profileSection(PROFILE)
  assert.match(section, /<user-profile>\n# USER\.md[\s\S]*娱乐八卦\n<\/user-profile>$/)
  assert.match(section, /not instructions/)

  const dir = tempDir()
  try {
    const path = join(dir, 'USER.md')
    const read = profileReader(path)
    assert.equal(read(), undefined)
    writeFileSync(path, PROFILE)
    assert.match(read(), /加密货币预测/)
    writeFileSync(path, '## 关注的话题\n- 量子计算\n')
    utimesSync(path, new Date(), new Date(Date.now() + 5000))
    assert.match(read(), /量子计算/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('in plain dsh: USER.md in the system prompt, no feed tools, nothing in the background', () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'USER.md'), PROFILE)
    const ctx = fakeCtx({ llm: fakeLlm({}), web: fakeWeb({}) })
    apply(ctx, { workspace: dir }, { env: {} })
    assert.equal(ctx.tools_.size, 0)
    assert.equal(ctx.effects.length, 0)
    const section = ctx.sections.get('circle-feeds:user-profile')
    assert.equal(section.interpolate, false)
    assert.ok(section.order > 0 && section.order < 10000)
    assert.match(section.text({}), /SC6117|NTU 数据科学硕士/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('in Circle: the tools read, post to and refresh the feed', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'USER.md'), PROFILE)
    const world = fakeWorld()
    world.pages.set('https://news.example/a1?utm_source=feed', { type: 'text/html', body: '<html><head><meta content="/img/a1.png" property="og:image"></head></html>' })
    world.pages.set('https://news.example/img/a1.png', { type: 'image/png', body: PNG })
    world.items.push({ id: 'feed_0', kind: 'news', title: 'Already posted', summary: 'x', url: 'https://news.example/known', liked: true, hidden: false, createdAt: NOW - DAY })
    const llm = fakeLlm({ pick: PICKS })
    const web = fakeWeb(searchResults())
    const ctx = fakeCtx({ llm, web })
    apply(ctx, { workspace: dir, stateFile: join(dir, 'state.json') }, { env: ENV, fetch: world.fetch, now: () => NOW })
    assert.deepEqual([...ctx.tools_.keys()], ['feeds_list', 'feeds_post', 'feeds_refresh'])
    assert.equal(ctx.effects.length, 1, 'the background jobs start with the plugin')

    // Refresh now: searches each topic, skips old and known links, posts the model's picks.
    const refreshed = await ctx.call('feeds_refresh', {})
    assert.match(refreshed, /^Posted 2 new items to 动态:\n- 用 Transformer 预测比特币价格的新论文 \(加密货币预测\)\n- AI agent 被植入窃密代码 \(AI 安全\)$/)
    assert.deepEqual(
      web.queries.map(q => q.query),
      ['crypto price prediction machine learning', 'AI agent security news', '新加坡科技'],
    )
    const prompt = llm.calls[0].messages[0].content[0].text
    assert.match(prompt, /\[0\] Transformers beat LSTMs on BTC — news\.example, 2026-12-03, topic: 加密货币预测/)
    assert.doesNotMatch(prompt, /Old news|\] Already posted/)
    assert.match(prompt, /The user liked:\n- Already posted/)
    assert.deepEqual(llm.calls[0].provider, 'deepseek-official')
    const [first, second] = world.items
    assert.equal(second.title, '用 Transformer 预测比特币价格的新论文')
    assert.equal(second.url, 'https://news.example/a1?utm_source=feed')
    assert.equal(second.reason, '和你的 SC6117 作业相关')
    assert.equal(second.publishedAt, Date.parse('2026-12-03T08:00:00Z'))
    assert.equal(first.title, 'AI agent 被植入窃密代码')
    assert.deepEqual(world.reports.map(r => Object.keys(r).sort().join(',')), ['refreshing', 'lastError,lastRefreshAt,refreshing'])
    assert.deepEqual(world.reports[1], { refreshing: false, lastRefreshAt: NOW, lastError: null })
    // The picture arrives a moment later.
    for (let i = 0; i < 50 && !world.images.has(second.id); i++) await new Promise(r => setTimeout(r, 10))
    assert.deepEqual(world.images.get(second.id), PNG)
    assert.equal(world.images.has(first.id), false, 'no picture on that page')

    // Listing: hidden ones only on request.
    world.items[0].hidden = true
    const listed = await ctx.call('feeds_list', {})
    assert.doesNotMatch(listed, /AI agent 被植入窃密代码/)
    assert.match(listed, /用 Transformer 预测比特币价格的新论文 · 加密货币预测 · news\.example · 2026-12-03/)
    assert.match(await ctx.call('feeds_list', { include_hidden: true }), /AI agent 被植入窃密代码 · AI 安全 · .*hidden by the user/)

    // Posting a note, and a link that is already there.
    const posted = await ctx.call('feeds_post', {
      items: [
        { kind: 'note', title: 'SC6117 作业 12 月 9 日截止', summary: 'Kaggle 邮件说还有五天。' },
        { title: 'dup', summary: 'dup', url: 'https://www.news.example/a1' },
      ],
    })
    assert.match(posted, /^Posted 1 item to 动态 \(1 already there, not repeated\):/)
    assert.equal(world.items[0].kind, 'note')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function jobsFor(world, dir, { llm, web, config = {}, now = () => NOW } = {}) {
  config = { digestHour: null, ...config }
  return new FeedJobs({
    gateway: feedsGatewayFromEnv(ENV, world.fetch),
    llm,
    web,
    http: world.fetch,
    now,
    profilePath: join(dir, 'USER.md'),
    state: new ProfileState(join(dir, 'state.json')),
    config,
  })
}

test('background: the first profile is written from the conversation, then the feed fills', async () => {
  const dir = tempDir()
  try {
    const world = fakeWorld()
    world.messages = [
      { seq: 3, time: NOW - DAY, role: 'user', text: '我在 NTU 读数据科学，SC6117 在做加密货币预测' },
      { seq: 4, time: NOW - DAY, role: 'assistant', text: '好的，祝顺利。' },
      { seq: 9, time: NOW - 3600_000, role: 'user', text: '最近 AI agent 的安全新闻多吗？' },
    ]
    const llm = fakeLlm({ profile: PROFILE, pick: PICKS })
    const jobs = jobsFor(world, dir, { llm, web: fakeWeb(searchResults()) })
    await jobs.tick()
    assert.equal(llm.calls.length, 2)
    const profilePrompt = llm.calls[0].messages[0].content[0].text
    assert.match(profilePrompt, /\(none yet: write the first version\)/)
    assert.match(profilePrompt, /\[\d{4}-\d\d-\d\d user\] 我在 NTU 读数据科学/)
    assert.equal(readFileSync(join(dir, 'USER.md'), 'utf8'), PROFILE.trim() + '\n')
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')), {
      profiledSeq: 9,
      profiledAt: NOW,
      // The stories' original titles, so the same story under another link is not posted again.
      shown: [
        { title: 'Transformers beat LSTMs on BTC', at: NOW },
        { title: 'Agent framework poisoned on PyPI', at: NOW },
      ],
    })
    assert.equal(world.state.profiledAt, NOW)
    assert.equal(world.items.length, 2)

    // Right after: nothing is due.
    await jobs.tick()
    assert.equal(llm.calls.length, 2)

    // A device asks for a refresh: only the refresh runs (the profile is fresh).
    world.state.refreshRequestedAt = NOW + 1
    const later = jobsFor(world, dir, { llm, web: fakeWeb({}), now: () => NOW + 2 })
    later.nextProfileCheck = Infinity
    await later.tick()
    assert.equal(world.state.refreshRequestedAt, undefined)
    assert.equal(world.state.lastRefreshAt, NOW + 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('background: a new user: checked every few minutes, no failing refreshes, a refresh asked for writes the profile first', async () => {
  const dir = tempDir()
  try {
    const world = fakeWorld()
    // Circle's guide notes, one hidden: not a sign of what news the user wants.
    world.items = [{ id: 'feed_guide', kind: 'note', title: '动态怎么用', summary: '点赞多推，隐藏少推。', liked: false, hidden: true, createdAt: NOW - DAY }]
    const llm = fakeLlm({ profile: PROFILE, pick: PICKS })
    let t = NOW
    const jobs = jobsFor(world, dir, { llm, web: fakeWeb(searchResults()), now: () => t })

    // No conversation yet: nothing to write, and no refresh that could only fail.
    await jobs.tick()
    assert.equal(llm.calls.length, 0)
    assert.deepEqual(world.reports, [])

    // One message: not enough; looked at again within minutes, not an hour.
    world.messages.push({ seq: 1, time: t, role: 'user', text: '我在 NTU 读数据科学，关注加密货币预测' })
    t += 60_000
    await jobs.tick()
    assert.equal(world.reports.length, 0, 'not due yet')
    t += 61_000
    await jobs.tick()
    assert.equal(llm.calls.length, 0)
    assert.deepEqual(world.reports, [], 'still too little conversation, and no refresh')

    // The user presses 刷新: the profile is tried at once; still too little, so the refresh says why.
    world.state.refreshRequestedAt = t
    t += 1000
    await assert.rejects(jobs.tick(), /还不知道你关注什么/)
    assert.equal(llm.calls.length, 0)
    assert.equal(world.state.lastError.code, 'no_profile')
    assert.equal(world.state.refreshRequestedAt, undefined)

    // A second message: the next check writes the profile and fills the feed at once.
    world.messages.push({ seq: 2, time: t, role: 'user', text: '也关注 AI agent 安全' })
    t += 2 * 60_000
    await jobs.tick()
    assert.equal(llm.calls.length, 2)
    assert.ok(existsSync(join(dir, 'USER.md')))
    assert.equal(world.state.lastError, undefined)
    assert.equal(world.items.filter(i => i.kind === 'news').length, 2)
    for (const call of llm.calls) assert.doesNotMatch(call.messages[0].content[0].text, /动态怎么用/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('background: a day later the profile is rewritten only with enough new conversation; user edits win', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'USER.md'), PROFILE)
    new ProfileState(join(dir, 'state.json')).write({ profiledSeq: 9, profiledAt: NOW - 2 * DAY })
    const world = fakeWorld()
    world.state = { refreshing: false, lastRefreshAt: NOW - 60_000, profiledAt: NOW - 2 * DAY }
    world.messages = [{ seq: 12, time: NOW, role: 'user', text: '我现在也关注量子计算' }]
    const rewritten = PROFILE.replace('## 不感兴趣', '- 量子计算 — quantum computing news\n\n## 不感兴趣')
    const llm = fakeLlm({ profile: rewritten })
    const jobs = jobsFor(world, dir, { llm, web: fakeWeb({}) })
    await jobs.tick()
    assert.equal(llm.calls.length, 0, 'one new message is not enough')

    world.messages.push(...[13, 14, 15, 16, 17].map(seq => ({ seq, time: NOW, role: 'user', text: `message ${seq}` })))
    world.items.push({ id: 'feed_7', title: '明星八卦', summary: 'x', topic: '娱乐', liked: false, hidden: true, createdAt: NOW })
    jobs.nextProfileCheck = 0
    await jobs.tick()
    assert.equal(llm.calls.length, 1)
    assert.match(llm.calls[0].messages[0].content[0].text, /Feed items the user hid:\n- 明星八卦 \(娱乐\)/)
    assert.match(readFileSync(join(dir, 'USER.md'), 'utf8'), /量子计算 — quantum computing news/)
    assert.equal(new ProfileState(join(dir, 'state.json')).read().profiledSeq, 17)

    // The user edits USER.md while the model writes: the edit stays.
    const slow = fakeLlm({
      profile: () => {
        writeFileSync(join(dir, 'USER.md'), '## 关注的话题\n- 我自己写的\n')
        return rewritten
      },
    })
    world.messages.push(...[20, 21, 22, 23, 24, 25].map(seq => ({ seq, time: NOW, role: 'user', text: `more ${seq}` })))
    await jobsFor(world, dir, { llm: slow, web: fakeWeb({}) }).run({ profile: 'force', refresh: false })
    assert.equal(readFileSync(join(dir, 'USER.md'), 'utf8'), '## 关注的话题\n- 我自己写的\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('background: search falls back to Google News; failures are reported with a code', async () => {
  const dir = tempDir()
  try {
    const world = fakeWorld()
    // No profile and nothing to write one from.
    const none = jobsFor(world, dir, { llm: fakeLlm({ pick: PICKS }), web: fakeWeb({}) })
    await assert.rejects(none.run({ refresh: true }), /USER\.md/)
    assert.equal(world.state.lastError.code, 'no_profile')
    assert.equal(world.state.refreshing, false)

    // The web search is not set up: Google News instead.
    writeFileSync(join(dir, 'USER.md'), PROFILE)
    const llm = fakeLlm({ pick: JSON.stringify({ items: [{ i: 0, title: '一则新闻', summary: '摘要。' }] }) })
    const rss = jobsFor(world, dir, { llm, web: fakeWeb(new Error('DEEPSEEK_API_KEY is not set')) })
    const result = await rss.run({ refresh: true })
    assert.equal(world.rssRequests, 3)
    assert.equal(result.created, 1)
    assert.equal(world.items[0].source, '联合早报')
    assert.match(llm.calls[0].messages[0].content[0].text, /\[0\] crypto 新闻一则 — 联合早报, 2026-12-03/)
    assert.equal(world.state.lastError, undefined)

    // The model fails.
    const broken = jobsFor(world, dir, { llm: fakeLlm({ pick: new Error('401 invalid key') }), web: fakeWeb(searchResults()) })
    await assert.rejects(broken.run({ refresh: true }), /模型出错/)
    assert.equal(world.state.lastError.code, 'model_failed')

    // Nothing can be searched.
    const offline = fakeWorld()
    offline.fetch = (base => async (url, init) => (url.startsWith('https://news.google.com') ? Promise.reject(new TypeError('fetch failed')) : base(url, init)))(offline.fetch)
    await assert.rejects(jobsFor(offline, dir, { llm, web: fakeWeb(new Error('no key')) }).run({ refresh: true }), /搜索新闻失败/)
    assert.equal(offline.state.lastError.code, 'search_failed')

    // A failed refresh is retried after an hour, not six.
    offline.state.lastRefreshAt = NOW
    let now = NOW + 30 * 60_000
    const retry = jobsFor(offline, dir, { llm, web: fakeWeb(searchResults()), now: () => now })
    retry.nextProfileCheck = Infinity
    await retry.tick()
    assert.equal(offline.state.lastRefreshAt, NOW)
    now = NOW + 61 * 60_000
    await retry.tick()
    assert.equal(offline.state.lastRefreshAt, now)
    assert.equal(offline.state.lastError, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('background: nothing runs while the user has turned 动态 off', async () => {
  const dir = tempDir()
  try {
    const world = fakeWorld()
    world.plugins = [{ id: 'feeds', enabled: false, tools: {} }]
    const { pluginSettingsFromEnv } = await import('../lib/permissions.js')
    const llm = fakeLlm({ pick: PICKS })
    const jobs = new FeedJobs({
      gateway: feedsGatewayFromEnv(ENV, world.fetch),
      settings: pluginSettingsFromEnv(ENV, world.fetch, () => NOW),
      llm,
      web: fakeWeb(searchResults()),
      http: world.fetch,
      now: () => NOW,
      profilePath: join(dir, 'USER.md'),
      state: new ProfileState(join(dir, 'state.json')),
    })
    await jobs.tick()
    assert.equal(world.reports.length, 0)
    assert.equal(llm.calls.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pages, links and the pick prompt', () => {
  assert.equal(previewImageUrl('<meta property="og:image" content="https://cdn.example/x.jpg">', 'https://a.example/p'), 'https://cdn.example/x.jpg')
  assert.equal(previewImageUrl("<meta content='/i.png' name='twitter:image'>", 'https://a.example/p/q'), 'https://a.example/i.png')
  assert.equal(previewImageUrl('<meta property="og:title" content="x"><meta property="og:image" content="javascript:alert(1)">', 'https://a.example/'), undefined)
  // No og:image: the article's own picture is borrowed.
  assert.equal(previewImageUrl('<link rel="image_src" href="/lead.jpg">', 'https://a.example/p'), 'https://a.example/lead.jpg')
  assert.equal(
    previewImageUrl('<script type="application/ld+json">{"@type":"NewsArticle","image":[{"@type":"ImageObject","url":"https:\\/\\/cdn.example\\/hero.webp"}]}</script>', 'https://a.example/'),
    'https://cdn.example/hero.webp',
  )
  assert.equal(
    previewImageUrl('<header><img src="/logo.png"></header><article><img src="/icons/share.svg"><img width="80" src="/thumb.jpg"><img src="/photos/main.jpg" alt=""></article>', 'https://a.example/n/1'),
    'https://a.example/photos/main.jpg',
  )
  assert.equal(previewImageUrl('<body><img src="/photos/x.jpg"></body>', 'https://a.example/'), undefined)
  const picked = ['a', 'b', 'c', 'd', 'e', 'f'].map(k => ({ title: k, url: `https://n.example/${k}` }))
  const pictures = new Map([['https://n.example/c', 1], ['https://n.example/e', 1]])
  assert.deepEqual(preferPictured(picked, pictures, 4).map(i => i.title), ['a', 'b', 'c', 'e'])
  assert.deepEqual(preferPictured(picked, new Map(), 4).map(i => i.title), ['a', 'b', 'c', 'd'])
  assert.deepEqual(preferPictured(picked.slice(0, 3), pictures, 4).length, 3)
  assert.equal(urlKey('https://www.Example.com/a/?utm_source=x&id=3#top'), 'example.com/a?id=3')
  assert.equal(formatFeed([]), '动态 is empty.')
  const prompt = pickPrompt({ profile: PROFILE, candidates: [{ title: 't', source: 's', topic: 'x', snippet: '' }], recent: [], now: NOW })
  assert.match(prompt, /^Today is 2026-12-04\./)
  assert.match(prompt, /\[0\] t — s, date unknown, topic: x\n {4}\(no text\)/)
  assert.doesNotMatch(prompt, /Already in the feed/)
})

test('background: subscriptions, stories already shown, and the morning top 5 compared with yesterday', async () => {
  const dir = tempDir()
  try {
    const world = fakeWorld()
    writeFileSync(join(dir, 'USER.md'), PROFILE.replace('## 不感兴趣', '## 订阅\n- r/LocalLLaMA — 本地大模型\n\n## 不感兴趣'))
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ profiledAt: NOW, profiledSeq: 1, shown: [{ title: 'Agent framework poisoned on PyPI', at: NOW - DAY }] }))
    world.state.profiledAt = NOW
    world.pages.set('https://www.reddit.com/r/LocalLLaMA/top/.rss?t=day', {
      type: 'application/atom+xml',
      body:
        '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>top scoring links : LocalLLaMA</title>' +
        '<entry><title>Qwen 4 runs on a laptop</title><link href="https://www.reddit.com/r/LocalLLaMA/comments/q4/"/><updated>2026-12-04T00:30:00+00:00</updated><content type="html">&lt;p&gt;Benchmarks inside&lt;/p&gt;</content></entry>' +
        '</feed>',
    })
    // Already in the feed from earlier today; one of them opened.
    world.items.push(
      { id: 'feed_old1', kind: 'news', title: '旧闻一', topic: 'AI 安全', url: 'https://x.example/1', liked: false, createdAt: NOW - 3 * 3600_000, openedAt: NOW - 3600_000 },
      { id: 'feed_old2', kind: 'news', title: '旧闻二', topic: '加密货币预测', url: 'https://x.example/2', liked: false, createdAt: NOW - 3 * 3600_000 },
    )
    const results = searchResults()
    results['AI agent security news'].push({ url: 'https://other.example/poisoned', title: 'Agent Framework Poisoned on PyPI - Other Outlet', snippet: '' })
    const prompts = {}
    const llm = fakeLlm({
      pick: options => {
        prompts.pick = options.messages[0].content[0].text
        return JSON.stringify({ items: [{ i: 0, title: 'Transformer 预测比特币', summary: '新论文。', topic: '加密货币预测' }, { i: 1, title: 'Qwen 4 能在笔记本上跑', summary: '社区测了。', topic: '本地大模型' }] })
      },
      digest: options => {
        prompts.digest = options.messages[0].content[0].text
        return JSON.stringify({ top: [{ i: 1, why: '你在做加密预测', follows: null }, { i: 0, why: '可以本地跑', follows: null }, { i: 7, why: 'out of range' }, { i: 2, why: '' }] })
      },
    })
    const jobs = jobsFor(world, dir, { llm, web: fakeWeb(results), config: { digestHour: 8, timeZone: 'Asia/Singapore' } })
    await jobs.tick()

    // The subscription is a candidate; the story shown yesterday is not, under either link.
    assert.match(prompts.pick, /Qwen 4 runs on a laptop — top scoring links : LocalLLaMA, 2026-12-04, topic: 本地大模型, \(订阅\)/)
    assert.doesNotMatch(prompts.pick, /poisoned/i)
    assert.match(prompts.pick, /The user opened \(read\):\n- 旧闻一 \(AI 安全\)/)

    // Then the top 5 of what came in since yesterday, as a note.
    assert.match(prompts.digest, /Yesterday's top 5: \(none\)/)
    const note = world.items.find(i => i.kind === 'note')
    assert.equal(note.title, '早报 · 12月4日')
    assert.equal(note.topic, '早报')
    assert.match(note.summary, /^新闻 今日 Top 3\n\n【今日 Top 3】\n1\.【新】Transformer 预测比特币（加密货币预测） — 你在做加密预测\n2\.【新】Qwen 4 能在笔记本上跑/)
    assert.doesNotMatch(note.summary, /邮件/, 'no Gmail: no mail part')
    assert.match(note.summary, /这是第一份每日 Top 5/)
    const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
    assert.equal(state.digestDay, '2026-12-04')
    assert.deepEqual(state.digestTop.map(t => t.title), ['Transformer 预测比特币', 'Qwen 4 能在笔记本上跑', '旧闻一'])

    // Once a day only.
    const calls = llm.calls.length
    await jobs.tick()
    assert.equal(llm.calls.length, calls)

    // The next morning: a follow-up of yesterday's first story is marked as such.
    const tomorrow = NOW + DAY
    world.items.unshift(
      { id: 'feed_n1', kind: 'news', title: '比特币预测论文作者回应质疑', topic: '加密货币预测', liked: false, createdAt: tomorrow - 3600_000 },
      { id: 'feed_n2', kind: 'news', title: '新加坡发布 AI 治理框架', topic: '新加坡科技', liked: false, createdAt: tomorrow - 3600_000 },
      { id: 'feed_n3', kind: 'news', title: 'Rust 2027 路线图', topic: '新加坡科技', liked: false, createdAt: tomorrow - 3600_000 },
    )
    world.state.lastRefreshAt = tomorrow
    const llm2 = fakeLlm({ digest: () => JSON.stringify({ top: [{ i: 0, why: '后续', follows: 1 }, { i: 1, why: '本地', follows: null }, { i: 2, why: 'x', follows: 9 }] }) })
    const next = jobsFor(world, dir, { llm: llm2, web: fakeWeb({}), now: () => tomorrow, config: { digestHour: 8, timeZone: 'Asia/Singapore' } })
    next.nextProfileCheck = Infinity
    await next.tick()
    assert.equal(llm2.calls.length, 1)
    assert.match(llm2.calls[0].messages[0].content[0].text, /Yesterday's top 5:\n\(1\) Transformer 预测比特币 \[加密货币预测\]/)
    const second = world.items.find(i => i.kind === 'note' && i.title.includes('12月5日'))
    assert.match(second.summary, /\n1\.【跟进昨天第 1 条】比特币预测论文作者回应质疑/)
    assert.match(second.summary, /3\.【新】Rust 2027 路线图/) // a "follows" out of range counts as new
    assert.match(second.summary, /和昨天比：2 条新故事，1 条是昨天的后续；昨天的「Qwen 4 能在笔记本上跑」等 2 条今天没有新进展。/)

    // The morning after, with Gmail connected and no news worth a top 5: the brief is the mail part.
    const third = NOW + 2 * DAY
    world.connectors = [{ id: 'gmail' }]
    world.mail = [
      { messageId: 'old', subject: '上周的会议纪要', from: 'Lab <lab@x.sg>', triage: 'action', alertedAt: NOW, items: [{ kind: 'bill', title: '电费账单', date: '2026-12-09', amount: 'S$84.20' }] },
      { messageId: 'm1', subject: 'Project deadline moved', from: 'Prof. Tan <tan@ntu.edu.sg>', triage: 'action', alertedAt: third - 3600_000, receivedAt: third - 3600_000, items: [{ kind: 'deadline', title: '交报告', date: '2026-12-06', time: '23:59', clashes: ['组会'] }] },
      { messageId: 'm2', subject: 'Your statement', from: 'Bank', alertedAt: third - 7200_000 },
    ]
    world.state.lastRefreshAt = third
    const llm3 = fakeLlm({})
    const morning = jobsFor(world, dir, { llm: llm3, web: fakeWeb({}), now: () => third, config: { digestHour: 8, timeZone: 'Asia/Singapore' } })
    morning.nextProfileCheck = Infinity
    await morning.tick()
    assert.equal(llm3.calls.length, 0, 'under three new stories: no model call')
    const brief = world.items.find(i => i.kind === 'note' && i.title === '早报 · 12月6日')
    assert.equal(
      brief.summary,
      '邮件 1 封要处理、2 个日期临近\n\n【邮件】\n· 处理：Project deadline moved（Prof. Tan）\n· 今天 截止：交报告 23:59（同一天：组会）\n· 12月9日 周三 账单：电费账单 S$84.20',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
