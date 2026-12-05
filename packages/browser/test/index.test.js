// The tools against a fake browserd on a local socket: registration, approvals, screenshots.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, browserLease, NO_REVIEW } from '../lib/index.js'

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

test('browser_handoff hands the browser to the user and waits until they are done', async () => {
  const b = await fakeBrowserd(async method => (method === 'status' ? { result: { open: true, url: 'https://x.com/i/flow/login', title: 'X' } } : { result: {} }))
  const held = []
  const server = createHttpServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => held.push({ url: req.url, body: JSON.parse(body), answer: value => res.end(JSON.stringify(value)) }))
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const next = async () => {
    while (held.length === 0) await new Promise(r => setTimeout(r, 5))
    return held.shift()
  }
  const { ctx, tools } = fakeCtx()
  apply(ctx, {}, { env: { CIRCLE_BROWSER_SOCKET: b.path, CIRCLE_GATEWAY_URL: `ws://127.0.0.1:${server.address().port}/v1/agent`, CIRCLE_AGENT_TOKEN: 'agent-cred' } })
  const handoff = tools.get('browser_handoff')
  assert.ok(NO_REVIEW.has('browser_handoff'))

  const got = handoff.execute({ reason: '请在浏览器里完成 X 的手机验证' }, { callId: 'c1' })
  const first = await next()
  assert.deepEqual(first.body, { reason: '请在浏览器里完成 X 的手机验证', url: 'https://x.com/i/flow/login', toolCallId: 'c1' })
  assert.equal(first.url, '/v1/agent/browser-handoffs')
  first.answer({ cardId: 'card_1', status: 'done', note: '验证好了' })
  assert.match(await got, /done: "验证好了".*snapshot/)

  const skipped = handoff.execute({ reason: 'x' }, {})
  ;(await next()).answer({ cardId: 'card_2', status: 'cancelled' })
  assert.match(await skipped, /skipped/)
  assert.match(await handoff.execute({ reason: ' ' }, {}), /Nothing was asked/)
  server.close()
  b.close()
})

test('without Circle, browser_handoff says to ask in the chat', async () => {
  const b = await fakeBrowserd(async () => ({ result: {} }))
  const { ctx, tools } = fakeCtx()
  apply(ctx, {}, { env: { CIRCLE_BROWSER_SOCKET: b.path } })
  assert.match(await tools.get('browser_handoff').execute({ reason: 'x' }, {}), /in the chat/)
  b.close()
})

test('one agent at a time: another waits until the holder has been idle, a call in flight keeps it', async () => {
  let t = 0
  const lease = browserLease({ idleMs: 100, waitMs: 1e9, now: () => t, sleep: async ms => { t += ms; await new Promise(r => setTimeout(r, 1)) } })
  const a = {}
  const b = {}
  assert.equal(await lease.acquire(a), false)
  // a's call is still running (a handoff): b waits past idleMs until it ends.
  let bIn = false
  const bWait = lease.acquire(b).then(w => { bIn = true; return w })
  await new Promise(r => setTimeout(r, 20))
  assert.equal(bIn, false)
  assert.ok(t >= 100)
  const ended = t
  lease.release(a)
  assert.equal(await bWait, true)
  assert.ok(t - ended >= 100, 'b got it only after a was idle for idleMs')
  lease.release(b)
  // The holder itself never waits; nobody waits forever.
  assert.equal(await lease.acquire(b), false)
  const short = browserLease({ idleMs: 100, waitMs: 500, now: () => t, sleep: async ms => { t += ms } })
  await short.acquire(b)
  await assert.rejects(short.acquire(a), /busy with another task/)
})

test('a second agent\'s call waits for the first agent and is told so', async () => {
  const b = await fakeBrowserd(method => ({ result: { text: `did ${method}` } }))
  const { ctx, tools } = fakeCtx()
  apply(ctx, { lease: { idleMs: 150 } }, { env: { CIRCLE_BROWSER_SOCKET: b.path } })
  const first = { id: 'x' }
  const second = { id: 'b' }
  assert.equal(await tools.get('browser_open').execute({ url: 'https://x.com' }, { agent: first }), 'did open')
  const started = Date.now()
  const out = await tools.get('browser_open').execute({ url: 'https://bilibili.com' }, { agent: second })
  assert.ok(Date.now() - started >= 120)
  assert.match(out, /^Another task was using the browser/)
  assert.equal(await tools.get('browser_snapshot').execute({}, { agent: second }), 'did snapshot')
  b.close()
})
