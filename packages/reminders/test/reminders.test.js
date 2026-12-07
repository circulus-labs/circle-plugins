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
  // Dates found in mail or pages are offered, never added unasked.
  assert.match(ctx.tools_.get('reminders_add').description, /do not add it on your own: offer it, with one ask_user_question card/)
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
  // Two to-dos on one day: each says so, for the agent to tell the user.
  assert.match(added, /rem_1 · 交 Data Science 作业 · due 2026-11-25 14:00 Wed · same day as: "CACC 报名" · notes: Unit 2/)
  assert.match(added, /rem_3 · CACC 报名 · due 2026-11-25 \(any time\) · same day as: "交 Data Science 作业"/)
  assert.doesNotMatch(added, /rem_4 .*same day/)
  assert.deepEqual(gw.requests.filter(r => r.method === 'POST').map(r => r.body), [
    { title: '交 Data Science 作业', notes: 'Unit 2', dueAt: Date.parse('2026-11-25T14:00:00+08:00') },
    { title: '买牛奶' },
    { title: 'CACC 报名', dueDate: '2026-11-25' },
    { title: '喝水', dueAt: NOW + 60_000 },
  ])

  const listed = await ctx.call('reminders_list', {})
  assert.match(listed, /^Now: 2026-11-23 15:04 Mon, UTC\+08:00 \(Asia\/Singapore\)\.\n目标 — the user's own to-dos \(4 open\):/)
  assert.match(await ctx.call('reminders_list', { query: '牛奶' }), /to-dos \(1 open\):\n- \[ \] rem_2 · 买牛奶\n定时任务 — tasks you run yourself: nothing scheduled\.$/)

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

test('scheduled tasks and repeats: sent to the gateway, shown in the list, checked', async () => {
  const gw = fakeGateway()
  const ctx = fakeCtx()
  apply(ctx, {}, { env: ENV, fetch: gw.fetch, now: () => NOW })
  assert.match(ctx.tools_.get('reminders_add').description, /<circle-task>/)
  assert.match(ctx.tools_.get('reminders_add').description, /email/)

  const added = await ctx.call('reminders_add', {
    items: [
      { title: '早报', task: ' 汇总今天的 AI 新闻 ', due: '2026-11-24T08:00', repeat: 'weekdays' },
      { title: '查 Kaggle 排名', task: '看 SC6117 leaderboard 有没有变化', due: '+2h' },
    ],
  })
  assert.match(added, /rem_1 · 早报 · due 2026-11-24 08:00 Tue · repeats weekdays · task: 汇总今天的 AI 新闻/)
  assert.deepEqual(gw.requests.filter(r => r.method === 'POST').map(r => r.body), [
    { title: '早报', dueAt: Date.parse('2026-11-24T08:00:00+08:00'), task: '汇总今天的 AI 新闻', repeat: 'weekdays' },
    { title: '查 Kaggle 排名', dueAt: NOW + 7_200_000, task: '看 SC6117 leaderboard 有没有变化' },
  ])
  // Tasks are listed as the agent's 定时任务, apart from the user's 目标.
  await ctx.call('reminders_add', { items: [{ title: '交报告', due: '2026-11-25' }] })
  assert.match(
    await ctx.call('reminders_list', {}),
    /目标 — the user's own to-dos \(1 open\):\n- \[ \] rem_3 · 交报告 .*\n定时任务 — tasks you run yourself \(2 upcoming\):\n- \[ \] rem_1 · 早报 .*\n- \[ \] rem_2 · 查 Kaggle 排名/,
  )
  assert.match(await ctx.call('reminders_list', { query: 'leaderboard' }), /rem_2 · 查 Kaggle 排名/)

  // A task or a repeat needs a time; repeats are from a fixed set.
  await assert.rejects(ctx.call('reminders_add', { items: [{ title: 'x', task: 'do it' }] }), /needs a time/)
  await assert.rejects(ctx.call('reminders_add', { items: [{ title: 'x', due: '2026-11-25', repeat: 'daily' }] }), /needs a time/)
  await assert.rejects(ctx.call('reminders_add', { items: [{ title: 'x', due: '+1h', repeat: 'hourly' }] }), /repeat must be one of/)
  await assert.rejects(ctx.call('reminders_add', { items: [{ title: 'x', due: '+1h', task: 'y'.repeat(4001) }] }), /up to 4000/)
  assert.equal(gw.requests.filter(r => r.method === 'POST').length, 3)

  // Stop repeating, clear the task.
  await ctx.call('reminders_update', { id: 'rem_1', repeat: '' })
  assert.deepEqual(gw.requests.at(-1).body, { repeat: null })
  await ctx.call('reminders_update', { id: 'rem_2', task: '' })
  assert.deepEqual(gw.requests.at(-1).body, { task: null })
  assert.match(await ctx.call('reminders_update', { id: 'rem_2', task: '改成看 Piazza' }), /task: 改成看 Piazza/)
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

    // Tasks and repeats are kept (nothing runs them here); moving to a day drops the repeat.
    await ctx.call('reminders_add', { items: [{ title: 'C', task: 'summarize', due: '2026-11-24T09:00', repeat: 'daily' }] })
    const c = JSON.parse(readFileSync(file, 'utf8')).reminders[2]
    assert.deepEqual([c.task, c.repeat], ['summarize', 'daily'])
    await ctx.call('reminders_update', { id: c.id, due: '2026-11-25' })
    const moved = JSON.parse(readFileSync(file, 'utf8')).reminders[2]
    assert.deepEqual([moved.task, moved.repeat, moved.dueDate], ['summarize', undefined, '2026-11-25'])
    await ctx.call('reminders_update', { id: c.id, task: '' })
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).reminders[2].task, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an empty list reads naturally', () => {
  assert.equal(formatList([], {}, NOW), 'Now: 2026-11-23 15:04 Mon, UTC+08:00 (Asia/Singapore).\nNothing open in 目标 or 定时任务.')
})
