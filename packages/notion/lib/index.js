// Circle's Notion connector for dsh: search, read pages, query databases; with the user's
// approval, create, append to and edit pages. Page content goes through Notion's own markdown
// endpoints (Notion-flavored Markdown), so the model reads and writes the page as Notion stores it.
//
// The user makes an internal integration in Notion, shares the pages Circle may see with it, and
// pastes its secret in Circle (Settings → Connectors → Notion); Circle registers no Notion app.
import { clampInt, clip, connectorPlugin, gatewayFromEnv, optionalString, requestJson, requireString, shortTime } from './connector.js'

export const name = 'circle-notion'
export const inject = ['tools', 'systemPrompt']

const API = 'https://api.notion.com'
/** Same as the gateway's NOTION_VERSION; for search, properties and database queries. */
export const NOTION_VERSION = '2022-06-28'
/** The markdown endpoints (GET/PATCH /v1/pages/{id}/markdown, POST /v1/pages with `markdown`). */
export const MARKDOWN_VERSION = '2026-03-11'

/** Must match the gateway's catalog (gateway/src/connectors.ts). */
export const TOOLS = {
  notion_search: { access: 'read', defaultPolicy: 'allow' },
  notion_read_page: { access: 'read', defaultPolicy: 'allow' },
  notion_query_database: { access: 'read', defaultPolicy: 'allow' },
  notion_create_page: { access: 'write', defaultPolicy: 'ask' },
  notion_append: { access: 'write', defaultPolicy: 'ask' },
  notion_edit_page: { access: 'write', defaultPolicy: 'ask' },
}

export function notionGuide(account) {
  return [
    `# Notion${account ? ` (workspace ${account})` : ''}`,
    '',
    "You can read the user's Notion with the notion_* tools: only the pages and databases they shared with Circle's integration.",
    '- notion_search finds pages and databases by title (empty query: the recently edited ones); notion_read_page reads one; notion_query_database lists a database\'s rows.',
    '- Write (notion_create_page, notion_append, notion_edit_page) only when the user asks; Circle shows them the text to approve.',
    '- Content is Notion-flavored Markdown, both ways. Standard markdown works: # headings, - and 1. lists, - [ ] to-dos, > quotes, **bold**, *italic*, `code`, [links](url), ``` code blocks, pipe tables (with the | --- | row), ---. Notion extras are tags, e.g. <callout icon="💡">text</callout>, <toggle>Title\n\nchildren</toggle>, <span color="red">text</span>, <mention url="..."/>.',
    '- To change part of a page, read it first and edit with notion_edit_page (exact old text → new text); keep tags you see (mentions, <page>, <database>) as they are.',
    '- If something the user mentions is not found, it may not be shared with the integration: tell them to add Circle under the page\'s ··· → Connections.',
  ].join('\n')
}

export function notion(http, token, path, { method, body, signal, version = NOTION_VERSION } = {}) {
  return requestJson(http, `${API}${path}`, { method, body, signal, what: 'Notion', headers: { authorization: `Bearer ${token}`, 'notion-version': version } }).then(r => r.data)
}

/** What Notion said it changed or dropped while parsing the markdown, for the model to see. */
const warningsOf = r => (Array.isArray(r?.warnings) && r.warnings.length ? `\nNotion warnings: ${r.warnings.map(w => w?.message ?? w?.code).join('; ')}` : '')

/** A page or database id from an id or a notion.so URL (the 32 hex digits at the end). */
export function notionId(value) {
  const s = String(value ?? '').trim()
  const dashed = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(s)
  if (dashed) return dashed[1].toLowerCase()
  const plain = /([0-9a-f]{32})(?:[?#].*)?$/i.exec(s)
  if (!plain) throw new Error('give a Notion page or database id, or its URL')
  const h = plain[1].toLowerCase()
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

const plain = rich => (Array.isArray(rich) ? rich.map(r => r?.plain_text ?? r?.text?.content ?? '').join('') : '')

/** A page's or database's title. */
export function titleOf(obj) {
  if (Array.isArray(obj?.title)) return plain(obj.title) || '(untitled)'
  for (const prop of Object.values(obj?.properties ?? {})) if (prop?.type === 'title') return plain(prop.title) || '(untitled)'
  return '(untitled)'
}

/** One property value as text. */
export function propertyText(p) {
  switch (p?.type) {
    case 'title':
    case 'rich_text':
      return plain(p[p.type])
    case 'number':
      return p.number ?? ''
    case 'select':
    case 'status':
      return p[p.type]?.name ?? ''
    case 'multi_select':
      return (p.multi_select ?? []).map(o => o.name).join(', ')
    case 'date':
      return p.date ? `${p.date.start}${p.date.end ? ` → ${p.date.end}` : ''}` : ''
    case 'checkbox':
      return p.checkbox ? '✓' : '✗'
    case 'url':
    case 'email':
    case 'phone_number':
      return p[p.type] ?? ''
    case 'people':
      return (p.people ?? []).map(u => u.name ?? u.id).join(', ')
    case 'relation':
      return `${(p.relation ?? []).length} linked`
    case 'formula':
      return String(p.formula?.[p.formula?.type] ?? '')
    case 'created_time':
    case 'last_edited_time':
      return shortTime(p[p.type])
    default:
      return ''
  }
}

export function definitions(http) {
  const api = (token, path, opts) => notion(http, token, path, opts)
  const md = (token, path, opts) => notion(http, token, path, { ...opts, version: MARKDOWN_VERSION })
  return [
    {
      name: 'notion_search',
      description: "Find pages and databases in the user's Notion by title. An empty query lists the most recently edited ones.",
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' }, only: { type: 'string', enum: ['page', 'database'] }, max: { type: 'integer', minimum: 1, maximum: 50 } },
        additionalProperties: false,
      },
      async run(args, token, signal) {
        const body = {
          query: optionalString(args, 'query') ?? '',
          page_size: clampInt(args.max, 1, 50, 15),
          sort: { direction: 'descending', timestamp: 'last_edited_time' },
          ...(args.only === 'page' || args.only === 'database' ? { filter: { property: 'object', value: args.only } } : {}),
        }
        const found = await api(token, '/v1/search', { method: 'POST', body, signal })
        const items = found?.results ?? []
        if (!items.length) return `Nothing found${body.query ? ` for "${body.query}"` : ''}. Pages must be shared with the Circle integration to be visible.`
        return items.map(o => `- [${o.object}] ${titleOf(o)} — edited ${shortTime(o.last_edited_time)} — id ${o.id}${o.url ? ` ${o.url}` : ''}`).join('\n')
      },
    },
    {
      name: 'notion_read_page',
      description: 'Read a Notion page: its properties and its content as Notion-flavored Markdown. Also takes a block id from an earlier "not shown" note, to read that part of a long page.',
      parameters: { type: 'object', properties: { page: { type: 'string', description: 'Page id or URL, or a block id.' } }, required: ['page'], additionalProperties: false },
      async run(args, token, signal) {
        const id = notionId(requireString(args, 'page'))
        // A block id has no page object; its markdown still reads.
        const [page, body] = await Promise.all([api(token, `/v1/pages/${id}`, { signal }).catch(() => null), md(token, `/v1/pages/${id}/markdown?markdown_version=v2`, { signal })])
        const props = Object.entries(page?.properties ?? {})
          .filter(([, p]) => p.type !== 'title')
          .map(([k, p]) => [k, propertyText(p)])
          .filter(([, v]) => v !== '')
        const more = body?.truncated && body.unknown_block_ids?.length ? `\n\n(Not shown: long or unshared parts. Read them with notion_read_page on: ${body.unknown_block_ids.slice(0, 20).join(', ')})` : ''
        const head = page ? [`# ${titleOf(page)}`, `edited ${shortTime(page.last_edited_time)} · ${page.url ?? ''}`, ...props.map(([k, v]) => `${k}: ${v}`), ''] : []
        return [...head, clip(body?.markdown ?? '', 30_000) + more].join('\n')
      },
    },
    {
      name: 'notion_query_database',
      description: 'List rows of a Notion database with their properties. Optional `filter` and `sorts` take Notion API JSON.',
      parameters: {
        type: 'object',
        properties: { database: { type: 'string', description: 'Database id or URL.' }, filter: { type: 'object' }, sorts: { type: 'array', items: { type: 'object' } }, max: { type: 'integer', minimum: 1, maximum: 100 } },
        required: ['database'],
        additionalProperties: false,
      },
      async run(args, token, signal) {
        const id = notionId(requireString(args, 'database'))
        const body = { page_size: clampInt(args.max, 1, 100, 25), ...(args.filter ? { filter: args.filter } : {}), ...(Array.isArray(args.sorts) ? { sorts: args.sorts } : {}) }
        const found = await api(token, `/v1/databases/${id}/query`, { method: 'POST', body, signal })
        const rows = found?.results ?? []
        if (!rows.length) return 'No rows.'
        return rows
          .map(r => {
            const props = Object.entries(r.properties ?? {})
              .filter(([, p]) => p.type !== 'title')
              .map(([k, p]) => `${k}: ${propertyText(p)}`)
              .filter(s => !s.endsWith(': '))
            return `- ${titleOf(r)} (id ${r.id})${props.length ? `\n    ${props.join(' · ')}` : ''}`
          })
          .join('\n')
      },
    },
    {
      name: 'notion_create_page',
      description: 'Create a page under a page or a database, its content in Notion-flavored Markdown. Only when the user asked.',
      parameters: {
        type: 'object',
        properties: { parent: { type: 'string', description: 'Parent page or database id or URL.' }, parent_is_database: { type: 'boolean' }, title: { type: 'string' }, content: { type: 'string' } },
        required: ['parent', 'title'],
        additionalProperties: false,
      },
      async run(args, token, signal) {
        const parent = notionId(requireString(args, 'parent'))
        const title = requireString(args, 'title')
        let body
        if (args.parent_is_database) {
          const db = await api(token, `/v1/databases/${parent}`, { signal })
          const titleProp = Object.entries(db.properties ?? {}).find(([, p]) => p.type === 'title')?.[0] ?? 'Name'
          body = { parent: { database_id: parent }, properties: { [titleProp]: { title: [{ text: { content: title } }] } } }
        } else {
          body = { parent: { page_id: parent }, properties: { title: { title: [{ text: { content: title } }] } } }
        }
        const content = optionalString(args, 'content')
        if (content) Object.assign(body, { markdown: content, markdown_version: 'v2' })
        const page = await md(token, '/v1/pages', { method: 'POST', body, signal })
        return `Created "${title}": ${page.url ?? page.id}${warningsOf(page)}`
      },
    },
    {
      name: 'notion_append',
      description: 'Add Notion-flavored Markdown to the end of a Notion page. Only when the user asked.',
      parameters: { type: 'object', properties: { page: { type: 'string' }, content: { type: 'string' } }, required: ['page', 'content'], additionalProperties: false },
      async run(args, token, signal) {
        const id = notionId(requireString(args, 'page'))
        const content = requireString(args, 'content')
        const r = await md(token, `/v1/pages/${id}/markdown`, { method: 'PATCH', body: { markdown_version: 'v2', type: 'insert_content', insert_content: { content, position: { type: 'end' } } }, signal })
        return `Added to the page.${warningsOf(r)}`
      },
    },
    {
      name: 'notion_edit_page',
      description: "Change parts of a Notion page: each edit replaces an exact piece of the page's markdown (as notion_read_page shows it) with new markdown. Read the page first. Only when the user asked.",
      parameters: {
        type: 'object',
        properties: {
          page: { type: 'string' },
          edits: {
            type: 'array',
            minItems: 1,
            maxItems: 50,
            items: { type: 'object', properties: { old: { type: 'string' }, new: { type: 'string' }, all: { type: 'boolean', description: 'Replace every match, not just one.' } }, required: ['old', 'new'], additionalProperties: false },
          },
        },
        required: ['page', 'edits'],
        additionalProperties: false,
      },
      async run(args, token, signal) {
        const id = notionId(requireString(args, 'page'))
        const edits = (Array.isArray(args.edits) ? args.edits : []).filter(e => typeof e?.old === 'string' && e.old && typeof e?.new === 'string')
        if (!edits.length) throw new Error('give at least one edit with old and new text')
        const content_updates = edits.slice(0, 50).map(e => ({ old_str: e.old, new_str: e.new, ...(e.all ? { replace_all_matches: true } : {}) }))
        // Deleting what an edit does not name stays off: a wrong match should fail, not erase.
        const r = await md(token, `/v1/pages/${id}/markdown`, { method: 'PATCH', body: { markdown_version: 'v2', type: 'update_content', update_content: { content_updates } }, signal })
        return `Edited the page (${content_updates.length} change${content_updates.length > 1 ? 's' : ''}).${warningsOf(r)}`
      },
    },
  ]
}

export function describe(name, args) {
  switch (name) {
    case 'notion_create_page':
      return `在 Notion 新建页面「${args.title ?? ''}」${args.content ? `：${String(args.content).slice(0, 200)}` : ''}`
    case 'notion_append':
      return `往 Notion 页面追加：${String(args.content ?? '').slice(0, 300)}`
    case 'notion_edit_page':
      return `修改 Notion 页面：${(Array.isArray(args.edits) ? args.edits : []).slice(0, 3).map(e => `「${String(e?.old ?? '').slice(0, 60)}」→「${String(e?.new ?? '').slice(0, 60)}」`).join('；')}`
    case 'notion_search':
      return `搜索 Notion：${args.query ?? ''}`
    default:
      return `Notion：${name.replace('notion_', '')}`
  }
}

export function apply(ctx, _config = {}, { env = process.env, fetch: http = globalThis.fetch } = {}) {
  const gateway = gatewayFromEnv(env, http)
  if (!gateway) return
  connectorPlugin(ctx, { id: 'notion', label: 'Notion', tools: TOOLS, definitions: definitions(http), describe, guide: notionGuide, guideOrder: 9601, gateway })
}
