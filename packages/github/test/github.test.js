import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, TOOLS } from '../lib/index.js'
import { ENV, fakeCtx, fakeFetch } from './fake.js'

const API = 'https://api.github.com'
const connected = (tools = {}) => [{ id: 'github', account: 'octo', tools }]

test('tools are offered only while GitHub is connected, and not when denied', async () => {
  const ctx = fakeCtx()
  apply(ctx, {}, { env: ENV, fetch: fakeFetch({ connectors: [] }).fetch })
  assert.deepEqual([...ctx.registered.keys()].sort(), Object.keys(TOOLS).sort())
  assert.equal(await ctx.registered.get('github_activity').when({}), false)

  const ctx2 = fakeCtx()
  apply(ctx2, {}, { env: ENV, fetch: fakeFetch({ connectors: connected({ github_issues: 'deny' }) }).fetch })
  assert.equal(await ctx2.registered.get('github_activity').when({}), true)
  assert.equal(await ctx2.registered.get('github_issues').when({}), false)
})

test('outside Circle nothing is registered', () => {
  const ctx = fakeCtx()
  apply(ctx, {}, { env: {}, fetch: fakeFetch().fetch })
  assert.equal(ctx.registered.size, 0)
})

test('activity sends the user token and summarizes events', async () => {
  const ctx = fakeCtx()
  const { fetch, calls } = fakeFetch({
    connectors: connected(),
    routes: {
      [`GET ${API}/users/octo/events`]: () => [
        200,
        [
          { type: 'PushEvent', repo: { name: 'octo/app' }, created_at: '2026-12-09T10:00:00Z', payload: { size: 2, ref: 'refs/heads/main', commits: [{ message: 'fix login' }] } },
          { type: 'IssuesEvent', repo: { name: 'octo/app' }, created_at: '2026-12-09T09:00:00Z', payload: { action: 'opened', issue: { number: 7, title: 'Crash on start' } } },
        ],
      ],
    },
  })
  apply(ctx, {}, { env: ENV, fetch })
  const out = await ctx.call('github_activity', {})
  assert.match(out, /octo\/app/)
  assert.match(out, /Crash on start|#7/)
  const api = calls.find(c => c.url.startsWith(API))
  assert.equal(api.headers.authorization, 'Bearer test-token')
  assert.ok(!out.includes('test-token'))
})

test('a refused token asks the user for a new one', async () => {
  const ctx = fakeCtx()
  const { fetch } = fakeFetch({ connectors: connected(), routes: { [`GET ${API}/notifications`]: () => [401, { message: 'Bad credentials' }] } })
  apply(ctx, {}, { env: ENV, fetch })
  await assert.rejects(ctx.call('github_notifications', {}), /paste a new one/)
})

test('the gate: reads run, writes go to Auto, ask and deny are honored', async () => {
  const ctx = fakeCtx()
  apply(ctx, {}, { env: ENV, fetch: fakeFetch({ connectors: connected({ github_create_issue: 'allow', github_search: 'deny' }) }).fetch })
  assert.equal((await ctx.gate({ name: 'github_repo', arguments: {} })).kind, 'allow')
  assert.equal((await ctx.gate({ name: 'github_create_issue', arguments: { repo: 'a/b', title: 't' } })).kind, 'auto')
  assert.equal((await ctx.gate({ name: 'github_comment', arguments: { repo: 'a/b', number: 1 } })).kind, 'ask')
  assert.equal((await ctx.gate({ name: 'github_search', arguments: {} })).kind, 'deny')
  assert.equal((await ctx.gate({ name: 'shell', arguments: {} })).kind, 'auto')
})

test('read_file decodes base64 content', async () => {
  const ctx = fakeCtx()
  const { fetch } = fakeFetch({
    connectors: connected(),
    routes: { [`GET ${API}/repos/octo/app/contents/README.md`]: () => [200, { type: 'file', encoding: 'base64', size: 11, path: 'README.md', content: Buffer.from('hello world').toString('base64') }] },
  })
  apply(ctx, {}, { env: ENV, fetch })
  assert.match(await ctx.call('github_read_file', { repo: 'octo/app', path: 'README.md' }), /hello world/)
})

test('repo and path cannot climb out to other API paths', async () => {
  const ctx = fakeCtx()
  apply(ctx, {}, { env: ENV, fetch: fakeFetch({ connectors: connected() }).fetch })
  await assert.rejects(ctx.call('github_repo', { repo: '../user' }), /owner\/name/)
  await assert.rejects(ctx.call('github_repo', { repo: 'octo/..' }), /owner\/name/)
  await assert.rejects(ctx.call('github_read_file', { repo: 'octo/app', path: '../../user' }), /inside the repo/)
})

test('the three token connectors match the gateway catalog', async () => {
  const { readFileSync } = await import('node:fs')
  let catalog
  try {
    catalog = readFileSync(new URL('../../../../circle-gateway/gateway/src/connectors.ts', import.meta.url), 'utf8')
  } catch {
    return // circle-gateway is not checked out next to this repo
  }
  const tables = [TOOLS, (await import('../../notion/lib/index.js')).TOOLS, (await import('../../huggingface/lib/index.js')).TOOLS]
  for (const tools of tables) {
    for (const [name, spec] of Object.entries(tools)) {
      const line = catalog.split('\n').find(l => l.includes(`name: '${name}'`))
      assert.ok(line, `${name} is missing from the gateway catalog`)
      assert.ok(line.includes(`access: '${spec.access}'`), `${name}: access differs`)
      assert.ok(line.includes(`defaultPolicy: '${spec.defaultPolicy}'`), `${name}: default differs`)
    }
  }
})
