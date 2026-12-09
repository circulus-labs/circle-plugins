// Circle's Notion connector for dsh: search, read pages, query databases; with the user's
// approval, create pages and append to them.
//
// The user makes an internal integration in Notion, shares the pages Circle may see with it, and
// pastes its secret in Circle (Settings → Connectors → Notion); Circle registers no Notion app.
import { clampInt, clip, connectorPlugin, gatewayFromEnv, optionalString, requestJson, requireString, shortTime } from './connector.js'

export const name = 'circle-notion'
export const inject = ['tools', 'systemPrompt']

const API = 'https://api.notion.com'
/** Same as the gateway's NOTION_VERSION. */
export const NOTION_VERSION = '2022-06-28'

/** Must match the gateway's catalog (gateway/src/connectors.ts). */
export const TOOLS = {
  notion_search: { access: 'read', defaultPolicy: 'allow' },
  notion_read_page: { access: 'read', defaultPolicy: 'allow' },
  notion_query_database: { access: 'read', defaultPolicy: 'allow' },
  notion_create_page: { access: 'write', defaultPolicy: 'ask' },
  notion_append: { access: 'write', defaultPolicy: 'ask' },
}

export function notionGuide(account) {
  return [
    `# Notion${account ? ` (workspace ${account})` : ''}`,
    '',
    "You can read the user's Notion with the notion_* tools: only the pages and databases they shared with Circle's integration.",
    '- notion_search finds pages and databases by title (empty query: the recently edited ones); notion_read_page reads one; notion_query_database lists a database\'s rows.',
    '- Write (notion_create_page, notion_append) only when the user asks; Circle shows them the text to approve.',
    '- If something the user mentions is not found, it may not be shared with the integration: tell them to add Circle under the page\'s ··· → Connections.',
  ].join('\n')
}

export function notion(http, token, path, { method, body, signal } = {}) {
  return requestJson(http, `${API}${path}`, { method, body, signal, what: 'Notion', headers: { authorization: `Bearer ${token}`, 'notion-version': NOTION_VERSION } }).then(r => r.data)
}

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

/** Notion blocks -> markdown-ish text. */
export function blocksToText(blocks, depth = 0) {
  const pad = '  '.repeat(depth)
  const out = []
  let n = 0
  for (const b of blocks ?? []) {
    const t = plain(b?.[b?.type]?.rich_text)
    switch (b?.type) {
      case 'heading_1':
        out.push(`${pad}# ${t}`)
        break
      case 'heading_2':
        out.push(`${pad}## ${t}`)
        break
      case 'heading_3':
        out.push(`${pad}### ${t}`)
        break
      case 'bulleted_list_item':
        out.push(`${pad}- ${t}`)
        break
      case 'numbered_list_item':
        out.push(`${pad}${++n}. ${t}`)
        break
      case 'to_do':
        out.push(`${pad}- [${b.to_do?.checked ? 'x' : ' '}] ${t}`)
        break
      case 'quote':
      case 'callout':
        out.push(`${pad}> ${t}`)
        break
      case 'code':
        out.push(`${pad}\`\`\`${b.code?.language ?? ''}\n${t}\n${pad}\`\`\``)
        break
      case 'toggle':
        out.push(`${pad}▸ ${t}`)
        break
      case 'divider':
        out.push(`${pad}---`)
        break
      case 'child_page':
        out.push(`${pad}[page] ${b.child_page?.title ?? ''} (${b.id})`)
        break
      case 'child_database':
        out.push(`${pad}[database] ${b.child_database?.title ?? ''} (${b.id})`)
        break
      case 'paragraph':
        out.push(`${pad}${t}`)
        break
      default:
        if (t) out.push(`${pad}${t}`)
        else if (b?.type) out.push(`${pad}[${b.type}]`)
    }
    if (b?.type !== 'numbered_list_item') n = 0
    if (b?._children) out.push(blocksToText(b._children, depth + 1))
  }
  return out.join('\n')
}

/** Markdown-ish text -> Notion blocks (headings, lists, to-dos, quotes, dividers, paragraphs). */
export function textToBlocks(text) {
  const rich = s => [{ type: 'text', text: { content: s.slice(0, 2000) } }]
  const blocks = []
  for (const line of String(text ?? '').split('\n')) {
    const l = line.trimEnd()
    if (!l.trim()) continue
    let m
    if ((m = /^(#{1,3})\s+(.*)$/.exec(l))) blocks.push({ type: `heading_${m[1].length}`, [`heading_${m[1].length}`]: { rich_text: rich(m[2]) } })
    else if ((m = /^\s*[-*]\s+\[( |x|X)\]\s+(.*)$/.exec(l))) blocks.push({ type: 'to_do', to_do: { rich_text: rich(m[2]), checked: m[1] !== ' ' } })
    else if ((m = /^\s*[-*]\s+(.*)$/.exec(l))) blocks.push({ type: 'bulleted_list_item', bulleted_list_item: { rich_text: rich(m[1]) } })
    else if ((m = /^\s*\d+[.)]\s+(.*)$/.exec(l))) blocks.push({ type: 'numbered_list_item', numbered_list_item: { rich_text: rich(m[1]) } })
    else if ((m = /^>\s?(.*)$/.exec(l))) blocks.push({ type: 'quote', quote: { rich_text: rich(m[1]) } })
    else if (/^-{3,}$/.test(l.trim())) blocks.push({ type: 'divider', divider: {} })
    else blocks.push({ type: 'paragraph', paragraph: { rich_text: rich(l) } })
  }
  return blocks.slice(0, 100)
}

export function definitions(http) {
  const api = (token, path, opts) => notion(http, token, path, opts)
  const children = async (token, id, signal, limit) => {
    const out = []
    let cursor
    do {
      const page = await api(token, `/v1/blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ''}`, { signal })
      out.push(...(page?.results ?? []))
      cursor = page?.has_more ? page.next_cursor : undefined
    } while (cursor && out.length < limit)
    return out.slice(0, limit)
  }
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
      description: 'Read a Notion page: its properties and content (nested blocks one level deep).',
      parameters: { type: 'object', properties: { page: { type: 'string', description: 'Page id or URL.' } }, required: ['page'], additionalProperties: false },
      async run(args, token, signal) {
        const id = notionId(requireString(args, 'page'))
        const page = await api(token, `/v1/pages/${id}`, { signal })
        const blocks = await children(token, id, signal, 300)
        let nested = 0
        for (const b of blocks) {
          if (b.has_children && nested < 15 && !['child_page', 'child_database'].includes(b.type)) {
            nested += 1
            b._children = await children(token, b.id, signal, 50).catch(() => [])
          }
        }
        const props = Object.entries(page.properties ?? {})
          .filter(([, p]) => p.type !== 'title')
          .map(([k, p]) => [k, propertyText(p)])
          .filter(([, v]) => v !== '')
        return [`# ${titleOf(page)}`, `edited ${shortTime(page.last_edited_time)} · ${page.url ?? ''}`, ...props.map(([k, v]) => `${k}: ${v}`), '', clip(blocksToText(blocks), 30_000)].join('\n')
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
      description: 'Create a page under a page or a database, with markdown-like content (# headings, - lists, - [ ] to-dos, > quotes). Only when the user asked.',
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
        const blocks = textToBlocks(args.content)
        if (blocks.length) body.children = blocks
        const page = await api(token, '/v1/pages', { method: 'POST', body, signal })
        return `Created "${title}": ${page.url ?? page.id}`
      },
    },
    {
      name: 'notion_append',
      description: 'Append markdown-like content to the end of a Notion page. Only when the user asked.',
      parameters: { type: 'object', properties: { page: { type: 'string' }, content: { type: 'string' } }, required: ['page', 'content'], additionalProperties: false },
      async run(args, token, signal) {
        const id = notionId(requireString(args, 'page'))
        const blocks = textToBlocks(requireString(args, 'content'))
        if (!blocks.length) throw new Error('content is empty')
        await api(token, `/v1/blocks/${id}/children`, { method: 'PATCH', body: { children: blocks }, signal })
        return `Appended ${blocks.length} block(s).`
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
