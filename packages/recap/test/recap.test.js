import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { allowedTools, apply, READ_TOOLS, splitRecap } from '../lib/index.js'
import { ENV, fakeCtx, fakeFetch } from './fake.js'

const HOUR = 3600_000
const NOW = Date.parse('2026-12-10T08:00:00Z')

/** A model that plays `script`: each step is a list of tool calls, or a string (the final answer). Records each request. */
function fakeLlm(script) {
  const requests = []
  return {
    requests,
    stream(request) {
      requests.push(request)
      const step = script[Math.min(requests.length - 1, script.length - 1)]
      return (async function* () {
        if (typeof step === 'string') {
          yield { type: 'text-delta', text: step }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        for (const [i, [name, args]] of step.entries()) yield { type: 'block-end', block: { type: 'tool-call', id: `call${requests.length}-${i}`, name, arguments: JSON.stringify(args) } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      })()
    },
  }
}

/** Registers fake read and write tools the way the connector plugins would, recording calls. */
function withTools(ctx, names) {
  const ran = []
  for (const name of names) ctx.tools.register({ name, description: `fake ${name}`, parameters: { type: 'object', properties: {} }, execute: async args => (ran.push([name, args]), `${name} result`) })
  return ran
}

const setup = ({ script, connectors, plugins = [], activity, tools = ['github_activity', 'github_security_alerts', 'github_create_issue', 'notion_search', 'notion_append', 'gmail_search', 'reminders_list'] }) => {
  const ctx = fakeCtx()
  ctx.llm = fakeLlm(script)
  const ran = withTools(ctx, tools)
  const posted = []
  const { fetch } = fakeFetch({
    connectors,
    plugins,
    gateway: {
      'GET /v1/agent/activity': () => [200, { model: { provider: 'fake', model: 'm' }, timeZone: 'Asia/Singapore', ...activity }],
      'POST /v1/agent/recap': init => (posted.push(JSON.parse(init.body)), [200, { ok: true }]),
    },
  })
  let interval
  const file = join(mkdtempSync(join(tmpdir(), 'recap-')), 'state.json')
  const api = apply(ctx, { file }, { env: ENV, fetch, now: () => NOW, setInterval: fn => ((interval = fn), {}), clearInterval: () => {} })
  return { ctx, ran, posted, api, interval: () => interval }
}

test('only connected, allowed read tools are offered; write tools never are', () => {
  const registered = () => true
  const tools = allowedTools({
    registered,
    connectors: [{ id: 'github', tools: { github_search: 'ask' } }, { id: 'notion', tools: {} }],
    plugins: [{ id: 'reminders', enabled: true, tools: { reminders_list: 'allow' } }],
  })
  assert.ok(tools.includes('github_activity'))
  assert.ok(!tools.includes('github_search')) // ask is not allow
  assert.ok(tools.includes('notion_search'))
  assert.ok(!tools.some(t => t.startsWith('hf_') || t.startsWith('gmail_'))) // not connected
  assert.ok(tools.includes('reminders_list'))
  assert.ok(Object.keys(READ_TOOLS).every(t => !/create|comment|append|send|draft|label|trash|add|update|delete/.test(t)))
  assert.deepEqual(allowedTools({ registered, connectors: [], plugins: [{ id: 'reminders', enabled: false }] }), [])
})

test('an idle user gets one recap, built from read tools only', async () => {
  const { ran, posted, interval, ctx } = setup({
    connectors: [{ id: 'github', tools: {} }, { id: 'notion', tools: {} }],
    activity: { lastUserAt: NOW - 3 * HOUR },
    script: [
      [['github_activity', {}], ['github_create_issue', { repo: 'a/b', title: 'x' }], ['notion_append', { page: 'p', text: 't' }]],
      [['notion_search', { query: '' }]],
      '# 昨晚的回顾\n\n**最近做了什么**\n- octo/app: 修了登录\n\n**安全**\n- octo/app 有 2 个 Dependabot 警报',
    ],
  })
  await interval()()
  // let the background job finish
  for (let i = 0; i < 20 && !posted.length; i++) await new Promise(r => setTimeout(r, 5))
  assert.deepEqual(ran.map(r => r[0]), ['github_activity', 'notion_search'])
  assert.equal(posted.length, 1)
  assert.equal(posted[0].title, '昨晚的回顾')
  assert.match(posted[0].text, /Dependabot/)
  assert.deepEqual(posted[0].sources, ['GitHub', 'Notion', '目标'])
  // the model was never shown a write tool
  const offered = ctx.llm.requests[0].tools.map(t => t.name)
  assert.ok(!offered.includes('github_create_issue') && !offered.includes('notion_append'))
  // the refused calls came back as errors, not results
  const toolMsgs = ctx.llm.requests[1].messages.filter(m => m.role === 'tool')
  assert.equal(toolMsgs.filter(m => m.isError).length, 2)

  // a second check during the same absence does nothing
  await interval()()
  await new Promise(r => setTimeout(r, 10))
  assert.equal(posted.length, 1)
  assert.match(await ctx.call('recap_latest'), /昨晚的回顾/)
})

test('not idle long enough, or already recapped, means no run', async () => {
  for (const activity of [{ lastUserAt: NOW - HOUR }, { lastUserAt: NOW - 5 * HOUR, lastRecapAt: NOW - 4 * HOUR }, {}]) {
    const { posted, interval, ctx } = setup({ connectors: [{ id: 'github', tools: {} }], activity, script: ['# x\nbody'] })
    await interval()()
    await new Promise(r => setTimeout(r, 10))
    assert.equal(posted.length, 0)
    assert.equal(ctx.llm.requests.length, 0)
  }
})

test('the plugin turned off means no run; nothing worth telling posts nothing', async () => {
  const off = setup({ connectors: [{ id: 'github', tools: {} }], plugins: [{ id: 'recap', enabled: false }], activity: { lastUserAt: NOW - 9 * HOUR }, script: ['# x\nbody'] })
  await off.interval()()
  await new Promise(r => setTimeout(r, 10))
  assert.equal(off.ctx.llm.requests.length, 0)

  const quiet = setup({ connectors: [{ id: 'github', tools: {} }], activity: { lastUserAt: NOW - 9 * HOUR }, script: ['NOTHING_TO_REPORT'] })
  await quiet.interval()()
  await new Promise(r => setTimeout(r, 10))
  assert.equal(quiet.ctx.llm.requests.length, 1)
  assert.equal(quiet.posted.length, 0)
})

test('the last step offers no tools, so the loop always ends', async () => {
  const { posted, ctx, api } = setup({ connectors: [{ id: 'github', tools: {} }], activity: {}, script: [[['github_activity', {}]], [['github_activity', {}]], [['github_activity', {}]], [['github_activity', {}]], [['github_activity', {}]], [['github_activity', {}]], [['github_activity', {}]], [['github_activity', {}]], [['github_activity', {}]], [['github_activity', {}]], [['github_activity', {}]], [['github_activity', {}]], '# 结束\nok'] })
  const result = await api.recapOnce({ reason: 'test' })
  assert.equal(ctx.llm.requests.length, 13)
  assert.equal(ctx.llm.requests.at(-1).tools, undefined)
  assert.equal(result.posted, true)
  assert.equal(posted[0].title, '结束')
})

test('splitRecap takes the heading as the title', () => {
  assert.deepEqual(splitRecap('```markdown\n# 标题\n\n正文\n```'), { title: '标题', text: '正文' })
  assert.equal(splitRecap('no heading here').title, '你不在时的回顾')
})
