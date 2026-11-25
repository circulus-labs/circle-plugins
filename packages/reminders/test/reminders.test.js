// The reminders plugin against a fake dsh context: the gateway store over a fake gateway, and
// the file store on disk.
process.env.TZ = 'Asia/Singapore'

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, formatList } from '../lib/index.js'
import { parseDue } from '../lib/time.js'

const GATEWAY = 'http://gateway:8081'
const ENV = { CIRCLE_GATEWAY_URL: 'ws://gateway:8081/v1/agent', CIRCLE_AGENT_TOKEN: 'agent-cred' }
const NOW = Date.parse('2026-11-23T15:04:00+08:00')
const exec = () => ({ signal: new AbortController().signal })

function fakeCtx() {
  const tools = new Map()
  // `on` only records: these tests drive the tools directly; permissions.test.js covers the gate.
  return { tools: { register: def => tools.set(def.name, def) }, on: () => () => {}, call: (name, args) => tools.get(name).execute(args, exec()), tools_: tools }
}

/** Just enough of the gateway's /v1/agent/reminders. */
function fakeGateway() {
  const world = { reminders: [], requests: [], down: false }
  let n = 0
  world.fetch = async (url, init = {}) => {
    if (world.down) throw new TypeError('fetch failed')
    assert.equal(init.headers.authorization, 'Bearer agent-cred')
    const body = init.body ? JSON.parse(init.body) : undefined
    world.requests.push({ method: init.method, url, body })
    const path = url.slice(GATEWAY.length)
    if (init.method === 'GET' && path === '/v1/agent/reminders') return Response.json({ reminders: world.reminders })
    if (init.method === 'POST' && path === '/v1/agent/reminders') {
      const r = { id: `rem_${++n}`, completed: false, createdAt: NOW, updatedAt: NOW, createdBy: 'agent', ...body }
      world.reminders.push(r)
      return Response.json(r, { status: 201 })
    }
    const one = /^\/v1\/agent\/reminders\/(rem_\w+)$/.exec(path)
    const found = one && world.reminders.find(r => r.id === one[1])
    if (!found) return Response.json({ error: 'not_found', message: `reminder ${one?.[1]} does not exist` }, { status: 404 })
    if (init.method === 'DELETE') {
      world.reminders = world.reminders.filter(r => r !== found)
      return Response.json({ ok: true })
    }
    Object.assign(found, body)
    for (const key of Object.keys(body)) if (body[key] === null) delete found[key]
    if (body.completed) found.completedAt = NOW
    return Response.json(found)
  }
  return world
}

test('due dates: days, local times, exact moments, clearing, and mistakes', () => {
  assert.deepEqual(parseDue('2026-11-25'), { dueDate: '2026-11-25', dueAt: null })
  assert.deepEqual(parseDue('2026-11-25T14:00'), { dueDate: null, dueAt: Date.parse('2026-11-25T14:00:00+08:00') })
  assert.deepEqual(parseDue('2026-11-25 09:30'), { dueDate: null, dueAt: Date.parse('2026-11-25T09:30:00+08:00') })
  assert.deepEqual(parseDue('2026-11-25T06:00Z'), { dueDate: null, dueAt: Date.parse('2026-11-25T06:00:00Z') })
  assert.deepEqual(parseDue('2026-11-25T14:00+09:00'), { dueDate: null, dueAt: Date.parse('2026-11-25T05:00:00Z') })
  assert.deepEqual(parseDue('+10m', NOW), { dueDate: null, dueAt: NOW + 600_000 })
  assert.deepEqual(parseDue('+2h', NOW), { dueDate: null, dueAt: NOW + 7_200_000 })
  assert.deepEqual(parseDue('+1d', NOW), { dueDate: null, dueAt: NOW + 86_400_000 })
  assert.deepEqual(parseDue(null), { dueDate: null, dueAt: null })
  assert.deepEqual(parseDue(''), { dueDate: null, dueAt: null })
  for (const bad of ['tomorrow', '2026-02-30', '2026-11-25T25:00', '25/11/2026', 42]) assert.throws(() => parseDue(bad), /due|real|could not/, String(bad))
})

test('in Circle: the tools read and write the gateway list', async () => {
  const gw = fakeGateway()
  const ctx = fakeCtx()
  apply(ctx, {}, { env: ENV, fetch: gw.fetch, now: () => NOW })
  assert.deepEqual([...ctx.tools_.keys()], ['reminders_list', 'reminders_add', 'reminders_update', 'reminders_delete'])
  assert.match(ctx.tools_.get('reminders_add').description, /<circle-reminder>/)

  const added = await ctx.call('reminders_add', {
    items: [
      { title: ' 交 Data Science 作业 ', notes: 'Unit 2', due: '2026-11-25T14:00' },
      { title: '买牛奶' },
      { title: 'CACC 报名', due: '2026-11-25' },
      { title: '喝水', due: '+1m' },
    ],
  })
  assert.match(added, /^Added 4 reminders:/)
  assert.match(added, /rem_1 · 交 Data Science 作业 · due 2026-11-25 14:00 Wed · notes: Unit 2/)
  assert.match(added, /rem_3 · CACC 报名 · due 2026-11-25 \(any time\)/)
  assert.deepEqual(gw.requests.filter(r => r.method === 'POST').map(r => r.body), [
    { title: '交 Data Science 作业', notes: 'Unit 2', dueAt: Date.parse('2026-11-25T14:00:00+08:00') },
    { title: '买牛奶' },
    { title: 'CACC 报名', dueDate: '2026-11-25' },
    { title: '喝水', dueAt: NOW + 60_000 },
  ])

  const listed = await ctx.call('reminders_list', {})
  assert.match(listed, /^Now: 2026-11-23 15:04 Mon, UTC\+08:00 \(Asia\/Singapore\)\.\nOpen \(4\):/)
  assert.match(await ctx.call('reminders_list', { query: '牛奶' }), /Open \(1\):\n- \[ \] rem_2 · 买牛奶$/)

  // Reschedule to a day, clear notes, complete.
  await ctx.call('reminders_update', { id: 'rem_1', due: '2026-11-26', notes: null })
  assert.deepEqual(gw.requests.at(-1).body, { notes: null, dueDate: '2026-11-26' })
  await ctx.call('reminders_update', { id: 'rem_3', due: null })
  assert.deepEqual(gw.requests.at(-1).body, { dueDate: null, dueAt: null })
  assert.match(await ctx.call('reminders_update', { id: 'rem_2', completed: true }), /\[x\] rem_2 · 买牛奶 · done/)
  assert.doesNotMatch(await ctx.call('reminders_list', {}), /买牛奶/)
  assert.match(await ctx.call('reminders_list', { include_completed: true }), /Recently completed \(1\):\n- \[x\] rem_2/)

  // Mistakes come back as plain messages.
  await assert.rejects(ctx.call('reminders_update', { id: 'rem_1' }), /nothing to change/)
  await assert.rejects(ctx.call('reminders_update', { id: 'rem_9', title: 'x' }), /rem_9 does not exist/)
  await assert.rejects(ctx.call('reminders_add', { items: [{ title: 'x', due: 'next week' }] }), /could not read due/)
  assert.equal(gw.requests.filter(r => r.method === 'POST').length, 4, 'a bad item adds nothing')

  assert.equal(await ctx.call('reminders_delete', { ids: ['rem_2', 'rem_3', 'rem_4'] }), 'Deleted 3 reminders.')
  assert.deepEqual(gw.reminders.map(r => r.id), ['rem_1'])

  gw.down = true
  await assert.rejects(ctx.call('reminders_list', {}), /gateway is unreachable/)
})

test('in plain dsh: a JSON file, same rules, nothing fires', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circle-reminders-'))
  try {
    let now = NOW
    const ctx = fakeCtx()
    apply(ctx, {}, { env: { DSH_HOME: dir }, now: () => now })
    assert.match(ctx.tools_.get('reminders_add').description, /only a list/)

    await ctx.call('reminders_add', { items: [{ title: 'A', due: '2026-11-20' }, { title: 'B', due: '2026-11-24T08:00' }] })
    const file = join(dir, 'circle-reminders.json')
    const saved = JSON.parse(readFileSync(file, 'utf8')).reminders
    assert.equal(saved.length, 2)
    const [a, b] = saved
    assert.equal(a.dueDate, '2026-11-20')
    assert.equal(b.dueAt, Date.parse('2026-11-24T08:00:00+08:00'))

    assert.match(await ctx.call('reminders_list', {}), new RegExp(`${a.id} · A · due 2026-11-20 \\(any time\\) \\(past\\)`))
    now += 1000
    await ctx.call('reminders_update', { id: b.id, due: '2026-11-30', completed: true })
    const changed = JSON.parse(readFileSync(file, 'utf8')).reminders[1]
    assert.equal(changed.dueAt, undefined)
    assert.equal(changed.dueDate, '2026-11-30')
    assert.equal(changed.completedAt, now)
    await ctx.call('reminders_update', { id: b.id, completed: false })
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).reminders[1].completedAt, undefined)
    await assert.rejects(ctx.call('reminders_delete', { ids: ['rem_nope'] }), /does not exist/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an empty list reads naturally', () => {
  assert.equal(formatList([], {}, NOW), 'Now: 2026-11-23 15:04 Mon, UTC+08:00 (Asia/Singapore).\nNo open reminders.')
})
