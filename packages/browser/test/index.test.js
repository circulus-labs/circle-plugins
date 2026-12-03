// The tools against a fake browserd on a local socket: registration, approvals, screenshots.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, connectorAdvice, NO_REVIEW } from '../lib/index.js'

async function fakeBrowserd(handler) {
  const dir = mkdtempSync(join(tmpdir(), 'circle-browser-'))
  const path = join(dir, 'b.sock')
  const calls = []
  const server = createServer(socket => {
    socket.setEncoding('utf8')
    let buffer = ''
    socket.on('data', async chunk => {
      buffer += chunk
      const i = buffer.indexOf('\n')
      if (i < 0) return
      const request = JSON.parse(buffer.slice(0, i))
      calls.push(request)
      const answer = await handler(request.method, request.params)
      socket.write(`${JSON.stringify({ id: request.id, ...answer })}\n`)
    })
  })
  await new Promise(r => server.listen(path, r))
  return { path, calls, close: () => { server.close(); rmSync(dir, { recursive: true, force: true }) } }
}

function fakeCtx({ approval, attachments } = {}) {
  const tools = new Map()
  return {
    tools,
    ctx: {
      tools: { register: t => tools.set(t.name, t) },
      get: name => (name === 'approval' ? approval : name === 'attachments' ? attachments : undefined),
      logger: () => ({ info() {}, warn() {} }),
    },
  }
}

test('without a browserd socket there are no tools', () => {
  const { ctx, tools } = fakeCtx()
  apply(ctx, {}, { env: {} })
  assert.equal(tools.size, 0)
})

test('tools call browserd and return its text', async () => {
  const b = await fakeBrowserd(async method => (method === 'open' ? { result: { text: 'snapshot of the page' } } : { error: { code: 'failed', message: 'No element e9.' } }))
  const { ctx, tools } = fakeCtx()
  apply(ctx, {}, { env: { CIRCLE_BROWSER_SOCKET: b.path } })
  assert.ok(['browser_open', 'browser_fill_secret', 'secrets_list', 'browser_screenshot'].every(n => tools.has(n)))
  assert.equal(await tools.get('browser_open').execute({ url: 'https://example.com' }, {}), 'snapshot of the page')
  await assert.rejects(tools.get('browser_click').execute({ ref: 'e9' }, {}), /No element e9/)
  assert.deepEqual(b.calls[0], { id: 1, method: 'open', params: { url: 'https://example.com' } })
  b.close()
})

test('a write browserd holds back is shown to the user and retried with the token when allowed', async () => {
  const b = await fakeBrowserd(async (_m, p) =>
    p.approval === 'tok-1' ? { result: { text: 'Published' } } : { result: { needsApproval: { token: 'tok-1', kind: 'post', label: 'Publish', host: 'example.com' } } },
  )
  const asked = []
  let outcome = 'allowed-once'
  const { ctx, tools } = fakeCtx({ approval: { request: async r => (asked.push(r), outcome) } })
  apply(ctx, {}, { env: { CIRCLE_BROWSER_SOCKET: b.path } })
  const exec = { agent: {}, callId: 'c1' }
  assert.equal(await tools.get('browser_click').execute({ ref: 'e3' }, exec), 'Published')
  assert.match(asked[0].displayReason.zh, /example\.com/)
  assert.equal(b.calls[1].params.approval, 'tok-1')
  outcome = 'rejected'
  assert.match(await tools.get('browser_click').execute({ ref: 'e3' }, exec), /did not approve/)
  b.close()
})

test('secrets_list looks logins up by site, and screenshots go through attachments', async () => {
  const b = await fakeBrowserd(async (method, params) =>
    method === 'secrets.list'
      ? params.site === 'https://example.com/login'
        ? { result: { site: 'https://example.com', secrets: [] } }
        : params.site === 'https://no.page'
        ? { error: { code: 'secret_no_page', message: 'no page is open' } }
        : { result: { site: 'https://my.ntu.edu.sg', secrets: [{ id: 'ntu', name: 'NTU', origins: ['https://*.ntu.edu.sg'], hasUsername: true, hasTotp: true }] } }
      : { result: { text: 'Screenshot of https://example.com.', image: Buffer.from('jpeg').toString('base64') } },
  )
  const saved = []
  const { ctx, tools } = fakeCtx({ attachments: { saveImage: async img => (saved.push(img), { attachmentId: 'a1', mediaType: img.mediaType }) } })
  apply(ctx, {}, { env: { CIRCLE_BROWSER_SOCKET: b.path } })
  assert.match(await tools.get('secrets_list').execute({}, {}), /^Logins for https:\/\/my\.ntu\.edu\.sg:\nntu — NTU; sites: https:\/\/\*\.ntu\.edu\.sg; username and password; has one-time codes/)
  assert.deepEqual(b.calls[0].params, {})
  assert.equal(await tools.get('secrets_list').execute({ site: 'https://example.com/login' }, {}), 'No saved login for https://example.com. If you need one, call secrets_request with site "https://example.com".')
  assert.deepEqual(b.calls[1].params, { site: 'https://example.com/login' })
  assert.match(await tools.get('secrets_list').execute({ site: 'https://no.page' }, {}), /^No page is open/)
  const shot = await tools.get('browser_screenshot').execute({}, {})
  assert.equal(shot.attachment.attachmentId, 'a1')
  assert.equal(saved[0].data.toString(), 'jpeg')
  assert.deepEqual(tools.get('browser_screenshot').output.render({}, shot).map(b => b.type), ['text', 'image'])
  b.close()
})

test('secrets_request holds one request open until Circle answers, and withdraws it when stopped', async () => {
  const b = await fakeBrowserd(async () => ({ result: {} }))
  // Plays the gateway's agent entry: holds each request until the test answers it.
  const held = []
  const server = createHttpServer((req, res) => {
    if (req.method === 'GET') return res.end('{"connectors":[]}') // no connector covers these sites
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      const entry = { url: req.url, auth: req.headers.authorization, body: JSON.parse(body), closed: false, answer: value => res.end(JSON.stringify(value)) }
      res.on('close', () => (entry.closed = !res.writableFinished))
      held.push(entry)
    })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const next = async () => {
    while (held.length === 0) await new Promise(r => setTimeout(r, 5))
    return held.shift()
  }
  const { ctx, tools } = fakeCtx()
  const env = { CIRCLE_BROWSER_SOCKET: b.path, CIRCLE_GATEWAY_URL: `ws://127.0.0.1:${server.address().port}/v1/agent`, CIRCLE_AGENT_TOKEN: 'agent-cred' }
  apply(ctx, {}, { env })
  const request = tools.get('secrets_request')

  const got = request.execute({ site: 'https://login.microsoftonline.com/common/oauth2', name: 'NTU 账号', reason: '登录 NTULearn' }, { callId: 'c7' })
  const first = await next()
  assert.deepEqual({ url: first.url, auth: first.auth, body: first.body }, {
    url: '/v1/agent/credential-requests',
    auth: 'Bearer agent-cred',
    body: { origin: 'https://login.microsoftonline.com', name: 'NTU 账号', reason: '登录 NTULearn', toolCallId: 'c7' },
  })
  await new Promise(r => setTimeout(r, 50)) // still waiting: nothing polls
  assert.equal(held.length, 0)
  first.answer({ cardId: 'card_1', status: 'provided', secretId: 'ntu', saved: true })
  assert.match(await got, /handle is "ntu"/)

  const dismissed = request.execute({ site: 'https://example.com' }, {})
  ;(await next()).answer({ cardId: 'card_2', status: 'cancelled' })
  assert.match(await dismissed, /dismissed/)
  assert.match(await request.execute({ site: 'http://example.com' }, {}), /https/)

  // The turn is stopped while waiting: the request closes, which withdraws the card.
  const stop = new AbortController()
  const stopped = request.execute({ site: 'https://example.com' }, { signal: stop.signal })
  const third = await next()
  stop.abort()
  assert.match(await stopped, /Cancelled/)
  await new Promise(r => setTimeout(r, 20))
  assert.equal(third.closed, true)
  server.close()
  b.close()
})

test('a login set to "ask" and a submit that posts are approved in two rounds', async () => {
  const b = await fakeBrowserd(async (_m, p) =>
    p.approval === 'tok-post'
      ? { result: { text: 'Logged in' } }
      : p.approval === 'tok-secret'
        ? { result: { needsApproval: { token: 'tok-post', kind: 'post', label: 'Sign in', host: 'example.com' } } }
        : { result: { needsApproval: { token: 'tok-secret', kind: 'secret', label: 'Example', host: 'example.com' } } },
  )
  const asked = []
  const { ctx, tools } = fakeCtx({ approval: { request: async r => (asked.push(r), 'allowed-once') } })
  apply(ctx, {}, { env: { CIRCLE_BROWSER_SOCKET: b.path } })
  assert.equal(await tools.get('browser_fill_secret').execute({ ref: 'e2', secret: 'example', field: 'password', submit: true }, { agent: {} }), 'Logged in')
  assert.equal(asked.length, 2)
  assert.match(asked[0].displayReason.zh, /使用已保存的登录信息“Example”/)
  b.close()
})

/** A dsh context that orders pre-execute listeners like cordis does (see the Gmail plugin's tests). */
function gatedCtx() {
  const tools = new Map()
  const listeners = []
  const on = (event, fn, options) => {
    const entry = { event, fn }
    if (options?.prepend) listeners.unshift(entry)
    else listeners.push(entry)
    return () => listeners.splice(listeners.indexOf(entry) >>> 0, 1)
  }
  const ctx = {
    tools: { register: t => tools.set(t.name, t) },
    get: () => undefined,
    logger: () => ({ info() {}, warn() {} }),
    on,
    emit: (event, ...args) => listeners.filter(l => l.event === event).forEach(l => l.fn(...args)),
  }
  /** The pre-execute waterfall, ending in `allow` like dsh's. */
  const preExecute = exec => {
    const chain = listeners.filter(l => l.event === 'tools/pre-execute').map(l => l.fn)
    const dispatch = () => (chain.length ? chain.shift()(exec, dispatch) : Promise.resolve({ kind: 'allow' }))
    return dispatch()
  }
  return { ctx, tools, listeners, preExecute }
}

test('looking, clicking and site lookups skip the Auto review; using logins and uploading do not', async () => {
  const { ctx, tools, listeners, preExecute } = gatedCtx()
  apply(ctx, {}, { env: { CIRCLE_BROWSER_SOCKET: '/nowhere.sock' } })
  // Stand-in for the Auto review, which prepends itself after this plugin starts.
  const reviewed = []
  ctx.on('tools/pre-execute', (e, next) => (reviewed.push(e.name), { kind: 'ask', reason: 'Auto review denied' }), { prepend: true })
  ctx.emit('agent/created', { agent: {} })
  assert.equal(listeners.filter(l => l.event === 'tools/pre-execute').length, 2)
  for (const name of NO_REVIEW) assert.deepEqual(await preExecute({ name, args: {} }), { kind: 'allow' }, name)
  assert.deepEqual(reviewed, [])
  // Every tool is either listed or reviewed, and these three are reviewed.
  const others = [...tools.keys()].filter(name => !NO_REVIEW.has(name))
  assert.deepEqual(others.sort(), ['browser_fill_secret', 'browser_upload', 'secrets_request'])
  for (const name of others) assert.equal((await preExecute({ name, args: {} })).kind, 'ask', name)
  reviewed.length = 0
  // Other tools still get the review.
  assert.equal((await preExecute({ name: 'bash', args: {} })).kind, 'ask')
  assert.deepEqual(reviewed, ['bash'])
  assert.ok(['browser_click', 'secrets_list', 'browser_fill_secret', 'secrets_request'].every(n => tools.has(n)))

  // autoReview: true keeps the review for these tools too.
  const kept = gatedCtx()
  apply(kept.ctx, { autoReview: true }, { env: { CIRCLE_BROWSER_SOCKET: '/nowhere.sock' } })
  kept.ctx.on('tools/pre-execute', () => ({ kind: 'ask', reason: 'Auto review denied' }), { prepend: true })
  assert.equal((await kept.preExecute({ name: 'browser_click', args: {} })).kind, 'ask')
})

const GMAIL = { id: 'gmail', name: 'Gmail', match: 'service', available: true, status: 'connected', tools: ['gmail_search', 'gmail_read'] }

test('connector advice: what to tell the model for each connector state', () => {
  assert.equal(connectorAdvice([]), undefined)
  assert.equal(connectorAdvice(undefined), undefined)
  assert.match(connectorAdvice([GMAIL]), /^Gmail is connected in Circle: use gmail_search, gmail_read instead of signing in here\.\nSign-in pages check for bots/)
  assert.match(connectorAdvice([{ ...GMAIL, status: 'expired' }]), /needs to be connected again: ask the user to reconnect it/)
  assert.match(connectorAdvice([{ ...GMAIL, status: 'disconnected' }]), /not connected: ask the user to connect it in Circle \(设置 → 连接器\)/)
  assert.match(connectorAdvice([{ ...GMAIL, match: 'login' }]), /^This sign-in page is shared by many services\. If what you need is in Gmail: Gmail is connected/)
  assert.equal(connectorAdvice([{ ...GMAIL, status: 'disconnected', available: false }]), undefined, 'a connector this server cannot connect is no help')
  assert.equal(connectorAdvice([{ ...GMAIL, tools: [] }]), undefined, 'the user turned all its tools off')
})

test('a connector comes before a password: open and secrets_list mention it, the first secrets_request answers with it', async () => {
  const b = await fakeBrowserd(async method =>
    method === 'secrets.list' ? { result: { site: 'https://accounts.google.com', secrets: [] } } : { result: { text: 'Google sign-in page' } },
  )
  // Plays the gateway's agent entry: Gmail covers Google's sites; credential requests answer at once.
  const lookups = []
  const cards = []
  let lookupFails = false
  const server = createHttpServer((req, res) => {
    if (req.method === 'GET') {
      const site = new URL(req.url, 'http://x').searchParams.get('site')
      lookups.push(site)
      if (lookupFails) return res.writeHead(404).end('{"error":"not found"}') // an older gateway
      const origin = new URL(site).origin
      const match = origin === 'https://mail.google.com' ? 'service' : origin === 'https://accounts.google.com' ? 'login' : undefined
      return res.end(JSON.stringify({ connectors: match ? [{ ...GMAIL, match }] : [] }))
    }
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => (cards.push(JSON.parse(body)), res.end('{"status":"provided","secretId":"g1","saved":false}')))
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const { ctx, tools } = fakeCtx()
  apply(ctx, {}, { env: { CIRCLE_BROWSER_SOCKET: b.path, CIRCLE_GATEWAY_URL: `ws://127.0.0.1:${server.address().port}/v1/agent`, CIRCLE_AGENT_TOKEN: 'agent-cred' } })

  const opened = await tools.get('browser_open').execute({ url: 'https://mail.google.com/mail/u/0/' }, {})
  assert.match(opened, /^Gmail is connected in Circle: use gmail_search, gmail_read[\s\S]*\n\nGoogle sign-in page$/)
  assert.equal(await tools.get('browser_open').execute({ url: 'https://example.com' }, {}), 'Google sign-in page', 'no connector, no advice')

  assert.match(await tools.get('secrets_list').execute({}, {}), /^This sign-in page is shared[\s\S]*No saved login for https:\/\/accounts\.google\.com\./)

  const request = tools.get('secrets_request')
  const first = await request.execute({ site: 'https://accounts.google.com/v3/signin', name: 'Google' }, {})
  assert.match(first, /Gmail is connected[\s\S]*Nothing was asked\. Only if the task needs something those tools cannot do, call secrets_request again/)
  assert.equal(cards.length, 0, 'no card the first time')
  assert.match(await request.execute({ site: 'https://accounts.google.com/v3/signin', name: 'Google' }, {}), /handle is "g1"/)
  assert.deepEqual(cards.map(c => c.origin), ['https://accounts.google.com'], 'the second request goes ahead')

  // A gateway without the lookup (404): logins work as before.
  lookupFails = true
  assert.match(await request.execute({ site: 'https://mail.google.com' }, {}), /handle is "g1"/)
  assert.equal(cards.length, 2)
  assert.ok(lookups.includes('https://mail.google.com'))
  server.close()
  b.close()
})
