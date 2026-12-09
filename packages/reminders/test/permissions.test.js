// The user's plugin settings from Circle (Settings → 插件), enforced in dsh: which tools are offered,
// and what the pre-execute gate decides. permissions.js is the same file in papers, reminders and
// feeds (and recap); this tests it through the reminders plugin, and checks every TOOLS table.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { TOOLS as FEED_TOOLS } from '../../feeds/lib/index.js'
import { TOOLS as RECAP_TOOLS } from '../../recap/lib/index.js'
import { KEYS as PAPER_KEYS, TOOLS as PAPER_TOOLS } from '../../papers/lib/index.js'
import { apply, TOOLS } from '../lib/index.js'

const GATEWAY = 'http://gateway:8081'
const ENV = { CIRCLE_GATEWAY_URL: 'ws://gateway:8081/v1/agent', CIRCLE_AGENT_TOKEN: 'agent-cred' }

/** A dsh context that records tools and orders pre-execute listeners like cordis does. */
function fakeCtx() {
  const tools = new Map()
  const listeners = []
  return {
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
    offered: async name => tools.get(name).when({ signal: new AbortController().signal }),
    tools_: tools,
    listeners,
  }
}

/** The gateway's /v1/agent/plugins and /v1/agent/reminders, with settings the test can change. */
function fakeGateway() {
  const world = { plugins: undefined, requests: 0, down: false, reminders: [{ id: 'rem_1', title: '交报告', completed: false }] }
  world.fetch = async (url, init = {}) => {
    if (world.down) throw new TypeError('fetch failed')
    assert.equal(init.headers.authorization, 'Bearer agent-cred')
    if (url === `${GATEWAY}/v1/agent/plugins`) {
      world.requests += 1
      return world.plugins ? Response.json({ plugins: world.plugins }) : new Response('not found', { status: 404 })
    }
    if (url === `${GATEWAY}/v1/agent/reminders` && (init.method ?? 'GET') === 'GET') return Response.json({ reminders: world.reminders })
    throw new Error(`unexpected request to ${url}`)
  }
  return world
}

const setup = (world, now = () => 0) => {
  const ctx = fakeCtx()
  apply(ctx, {}, { env: ENV, fetch: world.fetch, now })
  const run = (name, args = {}) => ctx.preExecute({ name, arguments: args, signal: new AbortController().signal })
  return { ctx, run }
}

const reminders = tools => [{ id: 'reminders', enabled: true, tools: { ...Object.fromEntries(Object.entries(TOOLS).map(([n, t]) => [n, t.defaultPolicy])), ...tools } }]

test('the TOOLS tables, and the papers KEYS, match the gateway catalog', () => {
  // The gateway is a sibling repo; compare against its source so a rename on either side fails here.
  let catalog
  try {
    catalog = readFileSync(new URL('../../../../circle-gateway/gateway/src/plugins.ts', import.meta.url), 'utf8')
  } catch {
    return // circle-gateway is not checked out next to this repo
  }
  for (const [id, tools] of [
    ['papers', PAPER_TOOLS],
    ['reminders', TOOLS],
    ['feeds', FEED_TOOLS],
    ['recap', RECAP_TOOLS],
  ]) {
    const block = catalog.slice(catalog.indexOf(`id: '${id}'`))
    for (const [name, spec] of Object.entries(tools)) {
      const line = block.split('\n').find(l => l.includes(`name: '${name}'`))
      assert.ok(line, `${name} is missing from the gateway catalog`)
      assert.ok(line.includes(`title: '${spec.title}'`), `${name}: title differs`)
      assert.ok(line.includes(`access: '${spec.access}'`), `${name}: access differs`)
      assert.ok(line.includes(`defaultPolicy: '${spec.defaultPolicy}'`), `${name}: default differs`)
    }
  }
  const papersBlock = catalog.slice(catalog.indexOf("id: 'papers'"), catalog.indexOf("id: 'reminders'"))
  const declared = [...papersBlock.matchAll(/name: '([A-Z0-9_]+)'/g)].map(m => m[1])
  assert.deepEqual(declared, PAPER_KEYS, 'the keys the gateway lets users set are the ones the plugin reads')
})

test('defaults apply until the gateway answers: everything offered, delete asks', async () => {
  const world = fakeGateway() // world.plugins undefined: an older gateway answers 404
  const { ctx, run } = setup(world)
  for (const name of Object.keys(TOOLS)) assert.equal(await ctx.offered(name), true)
  assert.deepEqual(await run('reminders_list'), { kind: 'allow' })
  assert.deepEqual(await run('reminders_add'), { kind: 'allow' }) // through the rest of the chain (Auto), here plain allow
  assert.deepEqual(await run('reminders_delete', { ids: ['rem_1'] }), { kind: 'ask', reason: '删除：「交报告」' })
})

test('deny hides a tool and refuses it; ask is a card; a plugin that is off offers nothing', async () => {
  const world = fakeGateway()
  let clock = 0
  const { ctx, run } = setup(world, () => clock)

  world.plugins = reminders({ reminders_add: 'deny', reminders_update: 'ask' })
  assert.equal(await ctx.offered('reminders_add'), false)
  assert.equal(await ctx.offered('reminders_list'), true)
  const denied = await run('reminders_add')
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /reminders_add/)
  assert.deepEqual(await run('reminders_update', { id: 'rem_1' }), { kind: 'ask', reason: '修改目标或定时任务' })

  // The gate reads the settings fresh; the offer list may lag a few seconds.
  world.plugins = [{ ...reminders({})[0], enabled: false }]
  assert.equal((await run('reminders_list')).kind, 'deny')
  clock += 10_000
  for (const name of Object.keys(TOOLS)) assert.equal(await ctx.offered(name), false)

  // Turned back on, the earlier per-tool settings are still the gateway's to send.
  world.plugins = reminders({ reminders_delete: 'allow' })
  clock += 10_000
  assert.equal(await ctx.offered('reminders_delete'), true)
  assert.deepEqual(await run('reminders_delete', { ids: ['rem_1'] }), { kind: 'allow' })
})

test('allowed writes still go through the rest of the chain; reads skip it; other tools pass', async () => {
  const world = fakeGateway()
  world.plugins = reminders({})
  const { ctx, run } = setup(world)
  // Auto, registered later, would normally prepend itself; agent/created puts the gate back in front.
  const seen = []
  ctx.on('tools/pre-execute', (exec, next) => (seen.push(exec.name), { kind: 'ask', reason: 'auto review' }), { prepend: true })
  ctx.emit('agent/created')
  assert.equal(ctx.listeners[0].event, 'tools/pre-execute')
  assert.deepEqual(await run('reminders_list'), { kind: 'allow' })
  assert.deepEqual(await run('reminders_add'), { kind: 'ask', reason: 'auto review' })
  assert.deepEqual(await run('bash', { command: 'ls' }), { kind: 'ask', reason: 'auto review' })
  assert.deepEqual(seen, ['reminders_add', 'bash'])
})

test('an unreachable gateway keeps the last known settings; no gateway means no gate', async () => {
  const world = fakeGateway()
  world.plugins = reminders({ reminders_add: 'deny' })
  const { run } = setup(world)
  assert.equal((await run('reminders_add')).kind, 'deny')
  world.down = true
  assert.equal((await run('reminders_add')).kind, 'deny')
  assert.deepEqual(await run('reminders_list'), { kind: 'allow' })

  // Plain dsh: tools register without a `when`, and nothing listens on pre-execute.
  const ctx = fakeCtx()
  apply(ctx, { file: '/dev/null/never-written.json' }, { env: {}, fetch: world.fetch })
  assert.ok([...ctx.tools_.values()].every(t => t.when === undefined))
  assert.equal(ctx.listeners.length, 0)
})
