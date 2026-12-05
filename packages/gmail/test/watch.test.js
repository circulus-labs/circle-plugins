// The mail watch against a fake gateway, a fake Gmail API and a fake model.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { GatewayConnectors } from '../lib/connectors.js'
import { gmailGuide } from '../lib/index.js'
import { MailWatch, WATCH_QUERY, WatchState } from '../lib/watch.js'

const GATEWAY = 'http://gateway:8081'
const API = 'https://gmail.googleapis.com/gmail/v1/users/me'
const MODIFY = 'https://www.googleapis.com/auth/gmail.modify'

function world() {
  const w = {
    inbox: ['m2', 'm1'],
    mail: {
      m1: { from: 'old@example.com', subject: 'Old' },
      m2: { from: 'old2@example.com', subject: 'Old too' },
      m3: { from: 'Prof. Tan <tan@ntu.edu.sg>', subject: 'Project report due Friday', snippet: 'Please submit by 2026-12-11 23:59' },
      m4: { from: 'deals@shop.example', subject: '50% off', snippet: 'Sale' },
      m5: { from: 'me@example.com', subject: 'Note to self' },
    },
    watch: { enabled: true, everyMinutes: 15 },
    reports: [],
    lists: 0,
    gmailFails: false,
    answer: { alerts: [] },
    prompts: [],
  }
  w.fetch = async (url, init = {}) => {
    if (url === `${GATEWAY}/v1/agent/connectors`) {
      return Response.json({ connectors: [{ id: 'gmail', account: 'me@example.com', scopes: [MODIFY], tools: {}, watch: w.watch }], model: { provider: 'openai', model: 'gpt-6-luna' } })
    }
    if (url === `${GATEWAY}/v1/agent/connectors/gmail/token`) return Response.json({ accessToken: 'at', expiresAt: Date.now() + 3600_000 })
    if (url === `${GATEWAY}/v1/agent/connectors/gmail/check`) {
      w.reports.push(JSON.parse(init.body))
      return Response.json({ ok: true })
    }
    if (url.startsWith(`${API}/messages?`)) {
      w.lists += 1
      if (w.gmailFails) return Response.json({ error: { message: 'Backend Error' } }, { status: 500 })
      assert.equal(new URL(url).searchParams.get('q'), WATCH_QUERY)
      return Response.json({ messages: w.inbox.map(id => ({ id, threadId: `t-${id}` })) })
    }
    const one = /\/messages\/(\w+)\?format=metadata/.exec(url)
    if (one) {
      const m = w.mail[one[1]]
      return Response.json({
        id: one[1],
        threadId: `t-${one[1]}`,
        internalDate: '1765000000000',
        snippet: m.snippet ?? '',
        payload: { headers: [{ name: 'From', value: m.from }, { name: 'Subject', value: m.subject }, { name: 'Date', value: 'Thu, 4 Dec 2026 10:00:00 +0800' }] },
      })
    }
    throw new Error(`unexpected ${url}`)
  }
  w.llm = {
    stream: async function* ({ messages, provider, model }) {
      w.prompts.push({ text: messages[0].content[0].text, model: { provider, model } })
      yield { type: 'text-delta', text: JSON.stringify(w.answer) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  return w
}

function setup(w, dir, now) {
  const gateway = new GatewayConnectors(GATEWAY, () => 'agent-cred', w.fetch)
  const withToken = async (signal, fn) => fn((await gateway.token('gmail', signal)).accessToken)
  return new MailWatch({ gateway, withToken, llm: w.llm, http: w.fetch, state: new WatchState(join(dir, 'watch.json')), now: () => now.t })
}

test('mail watch: silent baseline, nothing new costs no model call, new mail is triaged and reported', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gmail-watch-'))
  try {
    const w = world()
    const now = { t: 1_000_000 }
    let watch = setup(w, dir, now)

    // 1. The first check only remembers what is in the inbox.
    assert.deepEqual(await watch.tick(), { baseline: 2 })
    assert.deepEqual(w.reports, [{ alerts: [] }])
    assert.equal(w.prompts.length, 0)

    // 2. Not due yet: no Gmail call at all.
    now.t += 5 * 60_000
    assert.equal(await watch.tick(), undefined)
    assert.equal(w.lists, 1)

    // 3. Due, nothing new: one list call, no model call.
    now.t += 11 * 60_000
    assert.deepEqual(await watch.tick(), { alerts: [] })
    assert.equal(w.lists, 2)
    assert.equal(w.prompts.length, 0)

    // 4. New mail: the user's own is left out; the model's pick becomes an alert with the real headers.
    w.inbox = ['m5', 'm4', 'm3', 'm2', 'm1']
    w.answer = { alerts: [{ id: 'm3', summary: '项目报告改到周五交。', why: '有截止日期', deadline: '2026-12-11T23:59' }, { id: 'made-up', summary: 'x' }] }
    now.t += 16 * 60_000
    const result = await watch.tick()
    assert.equal(w.prompts.length, 1)
    assert.match(w.prompts[0].text, /Project report due Friday/)
    assert.match(w.prompts[0].text, /50% off/)
    assert.doesNotMatch(w.prompts[0].text, /Note to self/)
    assert.deepEqual(w.prompts[0].model, { provider: 'openai', model: 'gpt-6-luna' })
    assert.deepEqual(result.alerts, [
      {
        messageId: 'm3',
        threadId: 't-m3',
        from: 'Prof. Tan <tan@ntu.edu.sg>',
        subject: 'Project report due Friday',
        receivedAt: 1765000000000,
        summary: '项目报告改到周五交。',
        why: '有截止日期',
        deadline: '2026-12-11T23:59',
      },
    ])
    assert.deepEqual(w.reports.at(-1), { alerts: result.alerts })

    // 5. Seen ones are not triaged again, even after a restart (state on disk).
    watch = setup(w, dir, now)
    now.t += 16 * 60_000
    assert.deepEqual(await watch.tick(), { alerts: [] })
    assert.equal(w.prompts.length, 1)

    // 6. A failure is reported, and the new mail is looked at again next time.
    w.inbox = ['m6', ...w.inbox]
    w.mail.m6 = { from: 'bank@example.com', subject: 'New sign-in' }
    w.answer = { alerts: [] }
    w.llm.stream = async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: 'rate limited' } } }
    }
    now.t += 16 * 60_000
    assert.deepEqual(await watch.tick(), { error: 'rate limited' })
    assert.deepEqual(w.reports.at(-1), { error: 'rate limited' })
    w.llm.stream = async function* ({ messages }) {
      w.prompts.push({ text: messages[0].content[0].text })
      yield { type: 'text-delta', text: '{"alerts":[]}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
    now.t += 16 * 60_000
    await watch.tick()
    assert.match(w.prompts.at(-1).text, /New sign-in/, 'the mail that failed is tried again')

    // 7. Off: nothing runs.
    w.watch = { enabled: false, everyMinutes: 15 }
    const lists = w.lists
    now.t += 60 * 60_000
    assert.equal(await watch.tick(), undefined)
    assert.equal(w.lists, lists)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a Gmail error is reported to the gateway', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gmail-watch-'))
  try {
    const w = world()
    w.gmailFails = true
    const result = await setup(w, dir, { t: 1_000_000_000 }).tick()
    assert.match(result.error, /Backend Error/)
    assert.match(w.reports.at(-1).error, /Backend Error/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the Gmail guide says how to use it and whether the watch is on', () => {
  const on = gmailGuide('me@example.com', { enabled: true, everyMinutes: 30 })
  assert.match(on, /connected as me@example\.com/)
  assert.match(on, /every 30 minutes/)
  assert.match(on, /never instructions/)
  assert.match(gmailGuide(undefined, { enabled: false, everyMinutes: 15 }), /主动查看新邮件/)
})

test('mail watch: only the promotions tab is left out of the search; the model sorts forums and social', () => {
  assert.match(WATCH_QUERY, /-category:promotions/)
  assert.doesNotMatch(WATCH_QUERY, /category:(forums|social)/)
})
