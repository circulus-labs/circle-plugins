import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, MARKDOWN_VERSION, NOTION_VERSION, notionId, TOOLS } from '../lib/index.js'
import { ENV, fakeCtx, fakeFetch } from './fake.js'

const API = 'https://api.notion.com/v1'
const connected = [{ id: 'notion', account: 'My Workspace', tools: {} }]
const rich = text => [{ plain_text: text, type: 'text', text: { content: text } }]

test('ids come out of links and dashed or bare forms', () => {
  const id = '0123456789abcdef0123456789abcdef'
  assert.equal(notionId(`https://www.notion.so/Plan-${id}?pvs=4`).replace(/-/g, ''), id)
  assert.equal(notionId('01234567-89ab-cdef-0123-456789abcdef').replace(/-/g, ''), id)
})

test('search sends the token and Notion-Version and lists titles', async () => {
  const ctx = fakeCtx()
  const { fetch, calls } = fakeFetch({
    connectors: connected,
    routes: {
      [`POST ${API}/search`]: () => [
        200,
        { results: [{ object: 'page', id: 'p1', url: 'https://notion.so/p1', last_edited_time: '2026-12-09T08:00:00.000Z', properties: { Name: { type: 'title', title: rich('Weekly plan') } } }] },
      ],
    },
  })
  apply(ctx, {}, { env: ENV, fetch })
  assert.deepEqual([...ctx.registered.keys()].sort(), Object.keys(TOOLS).sort())
  const out = await ctx.call('notion_search', { query: 'plan' })
  assert.match(out, /Weekly plan/)
  const req = calls.find(c => c.url.startsWith(API))
  assert.equal(req.headers.authorization, 'Bearer test-token')
  assert.ok(req.headers['notion-version'] ?? req.headers['Notion-Version'])
})

test('writes ask by default', async () => {
  const ctx = fakeCtx()
  apply(ctx, {}, { env: ENV, fetch: fakeFetch({ connectors: connected }).fetch })
  assert.equal((await ctx.gate({ name: 'notion_append', arguments: { page: 'x', text: 'y' } })).kind, 'ask')
  assert.equal((await ctx.gate({ name: 'notion_read_page', arguments: { page: 'x' } })).kind, 'allow')
})

const PAGE = '0123456789abcdef0123456789abcdef'
const dashed = '01234567-89ab-cdef-0123-456789abcdef'
const header = c => c.headers['notion-version']
const sent = c => JSON.parse(c.body)

test('reading a page takes its markdown from Notion, and points at the parts left out', async () => {
  const ctx = fakeCtx()
  const { fetch, calls } = fakeFetch({
    connectors: connected,
    routes: {
      [`GET ${API}/pages/${dashed}/markdown`]: () => [200, { object: 'page_markdown', id: dashed, markdown: '## Goals\n| a | b |\n| --- | --- |\n| 1 | 2 |\n<callout icon="💡">\nNote\n</callout>', truncated: true, unknown_block_ids: ['blk-1'] }],
      [`GET ${API}/pages/${dashed}`]: () => [200, { object: 'page', id: dashed, url: 'https://notion.so/p', last_edited_time: '2026-12-09T08:00:00.000Z', properties: { Name: { type: 'title', title: rich('Plan') }, Status: { type: 'select', select: { name: 'Doing' } } } }],
    },
  })
  apply(ctx, {}, { env: ENV, fetch })
  const out = await ctx.call('notion_read_page', { page: `https://www.notion.so/Plan-${PAGE}` })
  assert.match(out, /^# Plan/)
  assert.match(out, /Status: Doing/)
  assert.match(out, /\| --- \| --- \|/)
  assert.match(out, /<callout icon="💡">/)
  assert.match(out, /notion_read_page on: blk-1/)
  const mdCall = calls.find(c => c.url.includes('/markdown'))
  assert.match(mdCall.url, /markdown_version=v2/)
  assert.equal(header(mdCall), MARKDOWN_VERSION)
  assert.equal(header(calls.find(c => c.url === `${API}/pages/${dashed}`)), NOTION_VERSION)
})

test('a block id with no page object still reads', async () => {
  const ctx = fakeCtx()
  const { fetch } = fakeFetch({
    connectors: connected,
    routes: {
      [`GET ${API}/pages/${dashed}/markdown`]: () => [200, { markdown: 'just the subtree', truncated: false, unknown_block_ids: [] }],
      [`GET ${API}/pages/${dashed}`]: () => [404, { object: 'error', message: 'not a page' }],
    },
  })
  apply(ctx, {}, { env: ENV, fetch })
  assert.equal(await ctx.call('notion_read_page', { page: dashed }), 'just the subtree')
})

test('a new page carries its markdown in one request', async () => {
  const ctx = fakeCtx()
  const { fetch, calls } = fakeFetch({ connectors: connected, routes: { [`POST ${API}/pages`]: () => [200, { object: 'page', id: 'new', url: 'https://notion.so/new' }] } })
  apply(ctx, {}, { env: ENV, fetch })
  const content = '# Trip\n\n| day | city |\n| --- | --- |\n| 1 | Kyoto |\n\n```py\nprint(1)\n```'
  const out = await ctx.call('notion_create_page', { parent: PAGE, title: 'Trip', content })
  assert.match(out, /Created "Trip": https:\/\/notion.so\/new/)
  const req = calls.find(c => c.url === `${API}/pages`)
  assert.equal(header(req), MARKDOWN_VERSION)
  assert.deepEqual(sent(req), { parent: { page_id: dashed }, properties: { title: { title: [{ text: { content: 'Trip' } }] } }, markdown: content, markdown_version: 'v2' })
})

test('a page in a database gets its title property by name', async () => {
  const ctx = fakeCtx()
  const { fetch, calls } = fakeFetch({
    connectors: connected,
    routes: {
      [`GET ${API}/databases/${dashed}`]: () => [200, { object: 'database', properties: { Task: { type: 'title' }, Done: { type: 'checkbox' } } }],
      [`POST ${API}/pages`]: () => [200, { object: 'page', id: 'row', url: 'https://notion.so/row' }],
    },
  })
  apply(ctx, {}, { env: ENV, fetch })
  await ctx.call('notion_create_page', { parent: PAGE, parent_is_database: true, title: 'Write report' })
  const body = sent(calls.find(c => c.url === `${API}/pages`))
  assert.deepEqual(body, { parent: { database_id: dashed }, properties: { Task: { title: [{ text: { content: 'Write report' } }] } } })
})

test('append inserts markdown at the end; Notion warnings reach the model', async () => {
  const ctx = fakeCtx()
  const { fetch, calls } = fakeFetch({
    connectors: connected,
    routes: { [`PATCH ${API}/pages/${dashed}/markdown`]: () => [200, { object: 'page_markdown', markdown: '...', warnings: [{ code: 'ignored', message: 'unknown tag <foo>' }] }] },
  })
  apply(ctx, {}, { env: ENV, fetch })
  const out = await ctx.call('notion_append', { page: PAGE, content: '- [ ] **call** [Ana](https://x.y)' })
  assert.match(out, /unknown tag <foo>/)
  const req = calls.find(c => c.method === 'PATCH')
  assert.equal(header(req), MARKDOWN_VERSION)
  assert.deepEqual(sent(req), { markdown_version: 'v2', type: 'insert_content', insert_content: { content: '- [ ] **call** [Ana](https://x.y)', position: { type: 'end' } } })
})

test('edits become exact replacements and never allow deleting other content', async () => {
  const ctx = fakeCtx()
  const { fetch, calls } = fakeFetch({ connectors: connected, routes: { [`PATCH ${API}/pages/${dashed}/markdown`]: () => [200, { object: 'page_markdown', markdown: '' }] } })
  apply(ctx, {}, { env: ENV, fetch })
  const out = await ctx.call('notion_edit_page', { page: PAGE, edits: [{ old: 'Status: draft', new: 'Status: **final**' }, { old: 'TODO', new: 'done', all: true }] })
  assert.match(out, /2 changes/)
  const body = sent(calls.find(c => c.method === 'PATCH'))
  assert.deepEqual(body, {
    markdown_version: 'v2',
    type: 'update_content',
    update_content: { content_updates: [{ old_str: 'Status: draft', new_str: 'Status: **final**' }, { old_str: 'TODO', new_str: 'done', replace_all_matches: true }] },
  })
  assert.equal((await ctx.gate({ name: 'notion_edit_page', arguments: { page: 'x', edits: [] } })).kind, 'ask')
})
