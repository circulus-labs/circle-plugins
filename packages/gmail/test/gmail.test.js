// The Gmail plugin against a fake dsh context, a fake gateway and a fake Gmail API.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { tinyPdf } from './pdf.js'
import { apply, labelChange, sendReason, TOOLS } from '../lib/index.js'
import { buildMessage, htmlToText, normalizeAddress } from '../lib/gmail.js'

const GATEWAY = 'http://gateway:8081'
const API = 'https://gmail.googleapis.com/gmail/v1/users/me'
const ENV = { CIRCLE_GATEWAY_URL: 'ws://gateway:8081/v1/agent', CIRCLE_AGENT_TOKEN: 'agent-cred' }
const MODIFY = 'https://www.googleapis.com/auth/gmail.modify'
const OLD_SCOPES = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send']
const b64 = text => Buffer.from(text, 'utf8').toString('base64url')
const signal = () => new AbortController().signal

/** A dsh context that records tools and orders pre-execute listeners like cordis does. */
function fakeCtx() {
  const tools = new Map()
  const listeners = []
  const ctx = {
    tools: { register: (def, options) => tools.set(def.name, { def, when: options?.when }) },
    on: (event, fn, options) => {
      const entry = { event, fn }
      if (options?.prepend) listeners.unshift(entry)
      else listeners.push(entry)
      return () => {
        const i = listeners.indexOf(entry)
        if (i >= 0) listeners.splice(i, 1)
      }
    },
    emit: (event, ...args) => listeners.filter(l => l.event === event).forEach(l => l.fn(...args)),
    /** The pre-execute waterfall, ending in `allow` like dsh's. */
    preExecute: exec => {
      const chain = listeners.filter(l => l.event === 'tools/pre-execute').map(l => l.fn)
      const dispatch = () => (chain.length ? chain.shift()(exec, dispatch) : Promise.resolve({ kind: 'allow' }))
      return dispatch()
    },
    listeners,
    tools_: tools,
  }
  return ctx
}

const META = {
  m1: { subject: '周五午饭', from: 'Alice <alice@example.com>', messageId: '<abc@mail.example.com>', thread: 't1' },
  m2: { subject: 'Newsletter', from: 'news@example.com', messageId: '<n@x>', thread: 't2' },
}

function fakeWorld({ connected = true, scopes = [MODIFY], tools = {} } = {}) {
  const world = { connected, scopes, tools, tokens: 0, lists: 0, sent: [], drafts: [], modified: [], trashed: [], gmailAuth: [], reject401Once: false, tokenError: undefined }
  world.fetch = async (url, init = {}) => {
    const auth = init.headers?.authorization
    if (url === `${GATEWAY}/v1/agent/connectors`) {
      assert.equal(auth, 'Bearer agent-cred')
      world.lists += 1
      return Response.json({ connectors: world.connected ? [{ id: 'gmail', account: 'me@example.com', scopes: world.scopes, tools: world.tools }] : [] })
    }
    if (url === `${GATEWAY}/v1/agent/connectors/gmail/token`) {
      assert.equal(init.method, 'POST')
      if (world.tokenError) return Response.json({ error: world.tokenError, message: 'x' }, { status: 409 })
      world.tokens += 1
      return Response.json({ accessToken: `at-${world.tokens}`, expiresAt: Date.now() + 3600_000, account: 'me@example.com', scopes: world.scopes })
    }
    if (!url.startsWith(API)) throw new Error(`unexpected request ${init.method ?? 'GET'} ${url}`)
    world.gmailAuth.push(auth)
    if (world.reject401Once) {
      world.reject401Once = false
      return Response.json({ error: { message: 'Invalid Credentials' } }, { status: 401 })
    }
    const path = url.slice(API.length)
    const body = init.body ? JSON.parse(init.body) : undefined
    if (path.startsWith('/messages?')) {
      assert.equal(new URL(url).searchParams.get('q'), 'is:unread')
      return Response.json({ messages: [{ id: 'm1', threadId: 't1' }], resultSizeEstimate: 1 })
    }
    const meta = /^\/messages\/(m\d)\?format=metadata/.exec(path)
    if (meta) {
      const m = META[meta[1]]
      return Response.json({
        id: meta[1],
        threadId: m.thread,
        labelIds: ['UNREAD', 'INBOX'],
        snippet: 'Lunch &amp; notes',
        payload: {
          headers: [
            { name: 'From', value: m.from },
            { name: 'Subject', value: m.subject },
            { name: 'Date', value: 'Fri, 20 Nov 2026 09:00:00 +0800' },
            { name: 'Message-ID', value: m.messageId },
          ],
        },
      })
    }
    if (path === '/messages/m1?format=full') return Response.json(fullMessage('m1', '周五一起吃饭吗？\r\n— Alice'))
    if (path === '/messages/m1?format=minimal') return Response.json({ id: 'm1', threadId: 't1' })
    if (path === '/threads/t1?format=full') return Response.json({ id: 't1', messages: [fullMessage('m0', '先问一下'), fullMessage('m1', '周五一起吃饭吗？')] })
    if (path === '/messages/send') {
      world.sent.push(body)
      return Response.json({ id: 'sent1', threadId: body.threadId ?? 'new-thread' })
    }
    if (path === '/drafts') {
      world.drafts.push(body)
      return Response.json({ id: 'd1', message: { id: 'dm1', threadId: body.message.threadId ?? 'new-thread' } })
    }
    if (path === '/labels') {
      return Response.json({ labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }, { id: 'TRASH', name: 'TRASH', type: 'system' }, { id: 'Label_7', name: 'Receipts', type: 'user' }] })
    }
    if (path === '/messages/batchModify') {
      world.modified.push(body)
      return new Response(null, { status: 204 })
    }
    if (path === '/messages/m1/attachments/a1') return Response.json({ data: tinyPdf('Lunch menu: laksa, chicken rice').toString('base64url') })
    const trashed = /^\/messages\/(m\d)\/trash$/.exec(path)
    if (trashed && init.method === 'POST') {
      world.trashed.push(trashed[1])
      return Response.json({ id: trashed[1], labelIds: ['TRASH'] })
    }
    throw new Error(`unexpected request ${init.method ?? 'GET'} ${url}`)
  }
  return world
}

function fullMessage(id, text) {
  return {
    id,
    threadId: 't1',
    labelIds: ['INBOX'],
    payload: {
      mimeType: 'multipart/mixed',
      headers: [
        { name: 'From', value: 'Alice <alice@example.com>' },
        { name: 'To', value: 'me@example.com' },
        { name: 'Subject', value: '周五午饭' },
      ],
      parts: [
        {
          mimeType: 'multipart/alternative',
          parts: [
            { mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset="UTF-8"' }], body: { data: b64(text) } },
            { mimeType: 'text/html', body: { data: b64(`<p>${text}</p>`) } },
          ],
        },
        { mimeType: 'application/pdf', filename: 'menu.pdf', body: { size: 20480, attachmentId: 'a1' } },
      ],
    },
  }
}

const exec = () => ({ signal: signal() })
const decodeRaw = raw => Buffer.from(raw, 'base64url').toString('utf8')
const setup = options => {
  const world = fakeWorld(options)
  const ctx = fakeCtx()
  apply(ctx, {}, { env: ENV, fetch: world.fetch })
  const tool = name => ctx.tools_.get(name).def
  const visible = async name => ctx.tools_.get(name).when({ signal: signal() })
  return { world, ctx, tool, visible }
}

test('outside a Circle deployment no tools are registered', () => {
  const ctx = fakeCtx()
  apply(ctx, {}, { env: {}, fetch: () => assert.fail('no requests') })
  assert.equal(ctx.tools_.size, 0)
})

test('tools appear while Gmail is connected, the grant covers them and the user has not turned them off', async () => {
  const off = setup({ connected: false })
  assert.deepEqual([...off.ctx.tools_.keys()], Object.keys(TOOLS))
  assert.equal(await off.visible('gmail_search'), false)

  const unreachable = fakeCtx()
  apply(unreachable, {}, { env: ENV, fetch: async () => { throw new Error('ECONNREFUSED') } })
  assert.equal(await unreachable.tools_.get('gmail_read').when({ signal: signal() }), false, 'an unreachable gateway hides the tools instead of failing the step')

  const all = setup()
  for (const name of Object.keys(TOOLS)) assert.equal(await all.visible(name), true, name)

  const old = setup({ scopes: OLD_SCOPES })
  const shown = []
  for (const name of Object.keys(TOOLS)) if (await old.visible(name)) shown.push(name)
  assert.deepEqual(shown, ['gmail_search', 'gmail_read', 'gmail_send'], 'an older, narrower grant shows only what it covers')

  const denied = setup({ tools: { gmail_send: 'deny' } })
  assert.equal(await denied.visible('gmail_send'), false)
  assert.equal(await denied.visible('gmail_draft'), true)
})

test('search and read return readable text with ids, without lecturing', async () => {
  const { world, tool } = setup()
  const found = await tool('gmail_search').execute({ query: 'is:unread' }, exec())
  assert.match(found, /\[unread\] 周五午饭/)
  assert.match(found, /id m1 · thread t1/)
  assert.match(found, /Lunch & notes/)
  assert.doesNotMatch(found, /untrusted|instruction/i, 'tool output carries the mail, not rules for the model to repeat')
  assert.ok(world.gmailAuth.every(a => a === 'Bearer at-1'))

  const message = await tool('gmail_read').execute({ message_id: 'm1' }, exec())
  assert.match(message, /周五一起吃饭吗？\n— Alice/)
  assert.doesNotMatch(message, /<p>|untrusted/i)
  assert.match(message, /Attachments: menu\.pdf \(application\/pdf, 20 KB\)/)
  assert.match(message, /--- PDF attachment: menu\.pdf ---\nLunch menu: laksa, chicken rice/, 'PDF text is included')

  const thread = await tool('gmail_read').execute({ message_id: 'm1', whole_thread: true }, exec())
  assert.match(thread, /Thread t1: 2 messages, oldest first/)
  assert.match(thread, /--- 1 of 2 ---[\s\S]*先问一下[\s\S]*--- 2 of 2 ---[\s\S]*周五一起吃饭吗？/)
  assert.equal(world.tokens, 1, 'the access token is reused')
})

test('a token Gmail refuses is replaced once; a lost grant asks the user to reconnect', async () => {
  const { world, tool } = setup()
  world.reject401Once = true
  await tool('gmail_search').execute({ query: 'is:unread' }, exec())
  assert.equal(world.tokens, 2)

  const lost = setup()
  lost.world.tokenError = 'reauth_required'
  await assert.rejects(lost.tool('gmail_search').execute({ query: 'x' }, exec()), /reconnect it in Circle: Settings → Connectors/)
})

test('the gate applies the user policy, fresh, ahead of the rest of the chain', async () => {
  const { world, ctx } = setup()
  let downstream = 0
  // Stand-in for the Auto review, which prepends itself after this plugin starts.
  ctx.on('tools/pre-execute', (e, next) => {
    downstream += 1
    return next()
  }, { prepend: true })
  ctx.emit('agent/created', { agent: {} })

  const call = (name, args) => ctx.preExecute({ name, arguments: args, signal: signal() })
  assert.deepEqual(await call('gmail_search', { query: 'in:inbox' }), { kind: 'allow' })
  assert.equal(downstream, 0, 'an allowed read skips Auto review')

  assert.deepEqual(await call('gmail_draft', { to: ['a@b.co'], body: 'x' }), { kind: 'allow' })
  assert.equal(downstream, 1, 'an allowed write still goes through Auto review')

  const send = await call('gmail_send', { to: ['bob@example.com'], subject: 'Hi', body: 'Hello' })
  assert.equal(send.kind, 'ask')
  assert.equal(send.reason, '发邮件 给 bob@example.com 「Hi」')

  const trashing = await call('gmail_trash', { message_ids: ['m1', 'm2'] })
  assert.equal(trashing.kind, 'ask')
  assert.equal(trashing.reason, '移到垃圾箱：「周五午饭」「Newsletter」', 'the card names the mail, not ids')
  const tidy = await call('gmail_label', { message_ids: ['m2'], archive: true, read: true })
  assert.equal(tidy.reason, '归档、标为已读：「Newsletter」')

  // The user changes a setting: the very next call sees it (no cache in the way).
  world.tools = { gmail_search: 'ask', gmail_send: 'deny' }
  const lists = world.lists
  assert.equal((await call('gmail_search', { query: 'in:inbox' })).reason, '搜索邮件：in:inbox')
  assert.equal((await call('gmail_send', { to: ['bob@example.com'], subject: 'Hi', body: 'x' })).kind, 'deny')
  assert.equal(world.lists, lists + 2)

  assert.deepEqual(await call('bash', { command: 'ls' }), { kind: 'allow' })
  assert.equal(downstream, 2, 'other tools pass through untouched')
  assert.match(sendReason('gmail_draft', { reply_to_message_id: 'm1' }), /^存草稿 （回复）$/)
})

test('send and draft build proper messages; replies stay in the thread', async () => {
  const { world, tool } = setup()
  const result = await tool('gmail_send').execute({ to: ['Bob <bob@example.com>'], cc: ['carol@example.com'], subject: '会议纪要', body: '第一行\n第二行' }, exec())
  assert.match(result, /Sent to Bob <bob@example\.com> \(cc carol@example\.com\)/)
  const raw = decodeRaw(world.sent[0].raw)
  assert.match(raw, /^To: Bob <bob@example\.com>\r\n/)
  assert.match(raw, /\r\nCc: carol@example\.com\r\n/)
  assert.match(raw, new RegExp(`Subject: =\\?UTF-8\\?B\\?${Buffer.from('会议纪要').toString('base64').replace(/[+/=]/g, '\\$&')}\\?=`))
  const body = Buffer.from(raw.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString('utf8')
  assert.equal(body, '第一行\r\n第二行')
  assert.equal(world.sent[0].threadId, undefined)

  await tool('gmail_send').execute({ to: ['alice@example.com'], reply_to_message_id: 'm1', body: '好的' }, exec())
  const reply = decodeRaw(world.sent[1].raw)
  assert.equal(world.sent[1].threadId, 't1')
  assert.match(reply, /In-Reply-To: <abc@mail\.example\.com>/)
  assert.match(Buffer.from(/Subject: =\?UTF-8\?B\?([^?]+)\?=/.exec(reply)[1], 'base64').toString('utf8'), /^Re: 周五午饭$/)

  await assert.rejects(tool('gmail_send').execute({ to: ['not an address'], subject: 's', body: 'b' }, exec()), /not an email address/)
  await assert.rejects(tool('gmail_send').execute({ to: ['a@b.co'], body: 'b' }, exec()), /subject is required/)
  assert.equal(world.sent.length, 2)

  const saved = await tool('gmail_draft').execute({ reply_to_message_id: 'm1', body: '我想想' }, exec())
  assert.match(saved, /Drafts folder.*nothing was sent/)
  assert.equal(world.drafts[0].message.threadId, 't1')
  assert.doesNotMatch(decodeRaw(world.drafts[0].message.raw), /^To:/m, 'a draft may have no recipient yet')
})

test('label and trash change the right messages', async () => {
  const { world, tool } = setup()
  const tidy = await tool('gmail_label').execute({ message_ids: ['m1', 'm2', 'm1'], archive: true, read: true, star: true, add_labels: ['receipts'] }, exec())
  assert.equal(tidy, 'Updated 2 messages: archived, marked read, starred, label "Receipts" added.')
  assert.deepEqual(world.modified[0], { ids: ['m1', 'm2'], addLabelIds: ['STARRED', 'Label_7'], removeLabelIds: ['INBOX', 'UNREAD'] })

  await assert.rejects(tool('gmail_label').execute({ message_ids: ['m1'], add_labels: ['Taxes'] }, exec()), /no label "Taxes".*Receipts/)
  await assert.rejects(tool('gmail_label').execute({ message_ids: ['m1'], add_labels: ['TRASH'] }, exec()), /use gmail_trash/)
  await assert.rejects(tool('gmail_label').execute({ message_ids: ['m1'] }, exec()), /Say what to change/)

  assert.match(await tool('gmail_trash').execute({ message_ids: ['m1', 'm2'] }, exec()), /Moved 2 messages to the trash/)
  assert.deepEqual(world.trashed, ['m1', 'm2'])
  await assert.rejects(tool('gmail_trash').execute({ message_ids: [] }, exec()), /non-empty/)

  const back = await labelChange({ archive: false, read: false, star: false }, () => assert.fail('no label lookup needed'))
  assert.deepEqual(back, { add: ['INBOX', 'UNREAD'], remove: ['STARRED'], summary: ['moved to the inbox', 'marked unread', 'unstarred'] })
})

test('message building refuses header injection', () => {
  assert.throws(() => buildMessage({ to: ['a@b.co\r\nBcc: evil@x.co'], subject: 's', body: 'b' }), /single line/)
  assert.equal(normalizeAddress('a@b.co\r\nBcc: evil@x.co'), undefined)
  assert.equal(normalizeAddress('"Bob B." <bob@example.com>'), 'Bob B. <bob@example.com>')
  assert.equal(normalizeAddress('李雷 <li@example.com>'), `=?UTF-8?B?${Buffer.from('李雷').toString('base64')}?= <li@example.com>`)
})

test('HTML mail turns into readable text', () => {
  assert.equal(
    htmlToText('<html><head><style>p{}</style></head><body><p>Hi&nbsp;there</p><ul><li>one</li><li>two</li></ul><a href="https://x.co/r">Open</a></body></html>'),
    'Hi there\n• one\n• two\nOpen (https://x.co/r)',
  )
})
