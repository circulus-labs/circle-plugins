import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, blocksToText, notionId, textToBlocks, TOOLS } from '../lib/index.js'
import { ENV, fakeCtx, fakeFetch } from './fake.js'

const API = 'https://api.notion.com/v1'
const connected = [{ id: 'notion', account: 'My Workspace', tools: {} }]
const rich = text => [{ plain_text: text, type: 'text', text: { content: text } }]

test('ids come out of links and dashed or bare forms', () => {
  const id = '0123456789abcdef0123456789abcdef'
  assert.equal(notionId(`https://www.notion.so/Plan-${id}?pvs=4`).replace(/-/g, ''), id)
  assert.equal(notionId('01234567-89ab-cdef-0123-456789abcdef').replace(/-/g, ''), id)
})

test('blocks to text and back', () => {
  const text = blocksToText([
    { type: 'heading_2', heading_2: { rich_text: rich('Goals') } },
    { type: 'to_do', to_do: { rich_text: rich('ship it'), checked: false } },
    { type: 'bulleted_list_item', bulleted_list_item: { rich_text: rich('point') } },
  ])
  assert.match(text, /Goals/)
  assert.match(text, /\[ \] ship it/)
  assert.match(text, /point/)
  const blocks = textToBlocks('# Title\n- a\nplain')
  assert.ok(blocks.length >= 3)
  assert.ok(blocks.every(b => b.type && b[b.type]))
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
