import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, TOOLS } from '../lib/index.js'
import { ENV, fakeCtx, fakeFetch } from './fake.js'

const HUB = 'https://huggingface.co'
const connected = [{ id: 'huggingface', account: 'alice', tools: {} }]

test('search lists models with downloads', async () => {
  const ctx = fakeCtx()
  const { fetch, calls } = fakeFetch({
    connectors: connected,
    routes: { [`GET ${HUB}/api/models`]: () => [200, [{ id: 'alice/tiny-bert', downloads: 12, likes: 3, pipeline_tag: 'fill-mask', lastModified: '2026-12-01T00:00:00.000Z' }]] },
  })
  apply(ctx, {}, { env: ENV, fetch })
  assert.deepEqual([...ctx.registered.keys()].sort(), Object.keys(TOOLS).sort())
  const out = await ctx.call('hf_search', { query: 'bert' })
  assert.match(out, /alice\/tiny-bert \(fill-mask, 12 downloads/)
  assert.match(calls.find(c => c.url.startsWith(HUB)).url, /search=bert/)
})

test('read_file reads a dataset card and refuses binaries', async () => {
  const ctx = fakeCtx()
  const { fetch } = fakeFetch({
    connectors: connected,
    routes: {
      [`GET ${HUB}/datasets/alice/notes/resolve/main/README.md`]: () => new Response('# Notes dataset\nlicense: mit'),
      [`GET ${HUB}/alice/m/resolve/main/model.bin`]: () => new Response(new Uint8Array([1, 0, 2, 0])),
    },
  })
  apply(ctx, {}, { env: ENV, fetch })
  assert.match(await ctx.call('hf_read_file', { repo: 'alice/notes', kind: 'datasets' }), /Notes dataset/)
  assert.match(await ctx.call('hf_read_file', { repo: 'alice/m', path: 'model.bin' }), /binary/)
  await assert.rejects(ctx.call('hf_repo', { repo: '../etc' }), /owner\/name/)
})

test('my_repos covers the user and their orgs, newest first', async () => {
  const ctx = fakeCtx()
  const { fetch } = fakeFetch({
    connectors: connected,
    routes: {
      [`GET ${HUB}/api/whoami-v2`]: () => [200, { name: 'alice', orgs: [{ name: 'lab' }] }],
      [`GET ${HUB}/api/models`]: url => [200, url.includes('author=lab') ? [{ id: 'lab/big', lastModified: '2026-12-08T00:00:00Z' }] : [{ id: 'alice/small', lastModified: '2026-11-01T00:00:00Z' }]],
      [`GET ${HUB}/api/datasets`]: () => [200, []],
      [`GET ${HUB}/api/spaces`]: () => [200, []],
    },
  })
  apply(ctx, {}, { env: ENV, fetch })
  const out = await ctx.call('hf_my_repos', {})
  assert.ok(out.indexOf('lab/big') < out.indexOf('alice/small'))
  assert.ok(!out.includes('datasets:'))
})
