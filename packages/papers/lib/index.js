// Paper reading for dsh: find papers, keep the PDFs in a library in the workspace, read them
// page by page with page numbers the answer can cite, and save notes and side-by-side
// translations next to them. Ported from the standalone paper-agent (Python, Claude API).
//
// That agent handed whole PDFs to Claude and used its Citations feature. dsh's models take
// text, so here the plugin extracts each page's text (poppler's pdftotext, see pdf.js) and
// marks it "=== p.N ===" so the model can cite pages itself as [p.N].
//
// In Circle the user can turn the plugin off and set each tool to allow / ask / deny
// (Settings → 插件 → 文献); see ./permissions.js.
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'
import { Library, LibraryError } from './library.js'
import { gatewayMirrorFromEnv } from './mirror.js'
import { enforcePluginSettings, pluginSettingsFromEnv } from './permissions.js'
import { looksLikePdf, pageTexts, parsePages, PdfError, pdfInfo, runCommand } from './pdf.js'
import { arxivMetadata, ALL_SOURCES, formatResults, search, SourceUnavailable } from './sources.js'

export const name = 'circle-papers'
export const inject = ['tools']

/**
 * The tools, how much they change, and the policy until the user picks one in Circle. Must match
 * the gateway's plugin catalog (circle-gateway `gateway/src/plugins.ts`). All allowed by default:
 * the writes only add to the library in the workspace, and still go through the Auto review.
 */
export const TOOLS = {
  papers_search: { title: '搜索论文', access: 'read', defaultPolicy: 'allow' },
  papers_read: { title: '阅读论文', access: 'read', defaultPolicy: 'allow' },
  papers_library: { title: '查看文献库', access: 'read', defaultPolicy: 'allow' },
  papers_translation_style: { title: '读取翻译规范', access: 'read', defaultPolicy: 'allow' },
  papers_load: { title: '收入文献库', access: 'write', defaultPolicy: 'allow' },
  papers_save_note: { title: '存阅读笔记', access: 'write', defaultPolicy: 'allow' },
  papers_save_translation: { title: '存译文', access: 'write', defaultPolicy: 'allow' },
}

/**
 * Keys for the search sources (see sources.js), by credential name. In Circle the user sets them on
 * the plugin's settings page; they land in dsh's credential store, which also falls back to the
 * environment. Must match the keys in the gateway's plugin catalog.
 */
export const KEYS = ['OPENALEX_API_KEY', 'SEMANTIC_SCHOLAR_API_KEY']

const MAX_PAGES_PER_READ = 8
const MAX_CHARS_PER_READ = 60_000
const FIRST_PAGE_CHARS = 6_000
const MAX_PDF_BYTES = 50 * 1024 * 1024
const MAX_PARAGRAPHS = 200

const ARXIV_ID = /^(\d{4}\.\d{4,5}(v\d+)?|[a-z-]+(\.[A-Z]{2})?\/\d{7}(v\d+)?)$/
const ARXIV_URL = /arxiv\.org\/(?:abs|pdf)\/([^\s?#]+?)(?:\.pdf)?\/?$/

const CITE =
  'Cite the pages you rely on right after the claim as [p.N] or [p.N–M] (with several papers loaded, [short title p.N]); ' +
  'use only page numbers from the "=== p.N ===" markers, never guess one.'

/** A translation must not stall on the style guide (e.g. when a call to read it is refused). */
const STYLE_FALLBACK =
  'If the style guide cannot be read, do not stop: translate on the default principles (accurate, natural in the target language, ' +
  'the original term in parentheses the first time it appears) and tell the user the guide was not applied.'

const text = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
}

class ToolError extends Error {}

export function apply(ctx, config = {}, { env = process.env, fetch: http = globalThis.fetch, run = runCommand, now = Date.now } = {}) {
  const logger = ctx.logger?.('circle-papers')
  const workspace = resolve(config?.workspace ?? env.CIRCLE_WORKSPACE ?? process.cwd())
  const library = new Library(resolve(workspace, config?.dir ?? 'papers'), now)
  logger?.info?.(`paper library in ${library.dir}`)

  // In Circle, mirror the library to the gateway for the client's 文献 panel (best effort).
  const mirror = config?.mirror === false ? undefined : gatewayMirrorFromEnv(env, http, line => logger?.warn?.(line))
  const mirrored = mirror ? mirror.syncAll(library).catch(error => logger?.warn?.(`mirroring the library failed: ${error.message}`)) : Promise.resolve()
  /** Waits for the start-up sync, then pushes one change; failures are only logged. */
  const push = async fn => {
    if (!mirror) return
    await mirrored
    try {
      await fn(mirror)
    } catch (error) {
      logger?.warn?.(`mirroring a library change failed: ${error.message}`)
    }
  }

  // The approval card names what the call is about, where the arguments say.
  const describe = exec => {
    const args = exec.arguments ?? {}
    const pick = (...keys) => keys.map(k => args[k]).find(v => typeof v === 'string' && v.trim())?.trim().slice(0, 80)
    const what = pick('title', 'paper_title', 'paper', 'source', 'query')
    return what ? `${TOOLS[exec.name].title}：「${what}」` : TOOLS[exec.name].title
  }
  const { register } = enforcePluginSettings(ctx, { id: 'papers', label: '文献', tools: TOOLS, settings: pluginSettingsFromEnv(env, http, now), describe })

  /**
   * The search keys right now: dsh's credentials service when there is one (the store, then the
   * environment, like a model key), else the plain environment. Read per search, so a key set in
   * Circle works without a restart. A failed lookup only means searching without that key.
   */
  const searchKeys = async () => {
    const credentials = ctx.get?.('credentials')
    const out = {}
    for (const name of KEYS) {
      let value
      try {
        value = credentials ? (await credentials.resolve(name))?.value : env[name]
      } catch (error) {
        logger?.warn?.(`could not read ${name} from the credential store: ${error.message}`)
      }
      if (typeof value === 'string' && value.trim()) out[name] = value.trim()
    }
    return out
  }

  const guard = async fn => {
    try {
      return await fn()
    } catch (error) {
      if (error instanceof ToolError || error instanceof LibraryError || error instanceof PdfError || error instanceof SourceUnavailable)
        throw new Error(error.message)
      throw error
    }
  }

  // ---- find --------------------------------------------------------------------------------

  register({
    name: 'papers_search',
    description:
      'Search scholarly databases for papers: title, authors, year, venue, citation count, abstract, and an open-access PDF link when there is one. ' +
      'Sources: semantic_scholar (all fields), openalex (widest; humanities, monographs and book chapters too; needs OPENALEX_API_KEY, skipped without it), arxiv (STEM preprints). ' +
      'All three by default, merged and de-duplicated. For humanities and social science topics semantic_scholar + openalex are usually enough; include arxiv for CS, physics and maths. ' +
      'English queries work best; try a few phrasings if the first finds little. Use it when the user wants papers on a topic, related work, or only knows a title. ' +
      'When recommending, say who, when, where and why it fits, and never invent papers that are not in the results. ' +
      'Papers with an open-access PDF can be loaded with papers_load; for the rest, tell the user they may need to get the PDF through their library and send it.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: "Keywords in English, e.g. 'Dragon Lady stereotype Asian American actresses'." },
        sources: { type: 'array', items: { type: 'string', enum: ALL_SOURCES }, description: 'Which sources to search; all of them when left out.' },
        max_results: { type: 'integer', minimum: 1, maximum: 20, description: 'Results per source, default 5.' },
        year_from: { type: 'integer', description: 'Only papers from this year on.' },
        year_to: { type: 'integer', description: 'Only papers up to this year.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: text,
    timeoutMs: 90_000,
    isConcurrencySafe: () => true,
    execute: (args, exec) =>
      guard(async () => {
        const query = typeof args?.query === 'string' ? args.query.trim() : ''
        if (!query) throw new ToolError('query is required')
        const { records, status } = await search(http, query, {
          sources: args.sources,
          maxResults: args.max_results,
          yearFrom: args.year_from,
          yearTo: args.year_to,
          env: await searchKeys(),
          signal: exec.signal,
        })
        return formatResults(records, status)
      }),
  })

  // ---- load --------------------------------------------------------------------------------

  register({
    name: 'papers_load',
    description:
      "Add a paper's PDF to the user's paper library (a papers/ folder in the workspace) and show its first page. " +
      'The source can be: a PDF in the workspace (for example a file the user attached, under attachments/), an arXiv id (1706.03762) or link, ' +
      "a direct PDF link (such as an open-access link from papers_search), or a paper already in the library (its id like p2, or a word of its title). " +
      'The same PDF is never stored twice. After loading, read the pages you need with papers_read before answering questions about the paper.',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Workspace path to a PDF, arXiv id or link, PDF link, or library id / title word.' },
        title: { type: 'string', description: 'A short title for the paper, used in the library and in citations. Leave out if unknown.' },
      },
      required: ['source'],
      additionalProperties: false,
    },
    output: text,
    timeoutMs: 180_000,
    execute: (args, exec) =>
      guard(async () => {
        const source = typeof args?.source === 'string' ? args.source.trim().replace(/^["']|["']$/g, '') : ''
        if (!source) throw new ToolError('source is required')
        const title = typeof args?.title === 'string' && args.title.trim() ? args.title.trim() : undefined
        const { entry, how } = await load(source, title, exec.signal)
        const [first] = await pageTexts(library.pdfPath(entry), 1, 1, { run, signal: exec.signal })
        const firstPage = first.length > FIRST_PAGE_CHARS ? `${first.slice(0, FIRST_PAGE_CHARS)}\n[… rest of page 1 cut; read it with papers_read]` : first
        return [
          `${how}: ${entry.id} 《${entry.title}》${entry.authors?.length ? ` · ${entry.authors.slice(0, 3).join(', ')}${entry.authors.length > 3 ? ' et al.' : ''}` : ''}${entry.year ? ` · ${entry.year}` : ''} · ${entry.pages} pages`,
          `Saved at ${relative(library.pdfPath(entry))}.`,
          `Read more pages with papers_read (up to ${MAX_PAGES_PER_READ} at a time). ${CITE}`,
          '',
          '=== p.1 ===',
          firstPage || '(no text on this page: it may be a scan or an image; say so if it matters)',
        ].join('\n')
      }),
  })

  async function load(source, title, signal) {
    // A local PDF: anywhere readable, relative paths from the workspace.
    if (/\.pdf$/i.test(source) && !/^https?:\/\//i.test(source)) {
      const path = isAbsolute(source) ? source : join(workspace, source)
      if (!existsSync(path)) throw new ToolError(`no file at ${source} (paths are relative to the workspace ${workspace})`)
      const bytes = readFileSync(path)
      return store(bytes, { title, source: relative(path), fallbackTitle: basename(path, '.pdf') }, signal)
    }
    const arxiv = ARXIV_ID.test(source) ? source : ARXIV_URL.exec(source)?.[1]
    if (arxiv) {
      const meta = await arxivMetadata(http, arxiv, { signal }).catch(error => {
        if (signal?.aborted) throw error
        return undefined
      })
      const bytes = await download(`https://arxiv.org/pdf/${arxiv}`, signal)
      return store(bytes, { title: title ?? meta?.title, authors: meta?.authors, year: meta?.year, source: `arXiv ${arxiv}`, fallbackTitle: arxiv }, signal)
    }
    if (/^https?:\/\//i.test(source)) {
      const bytes = await download(source, signal)
      const name = decodeURIComponent(new URL(source).pathname.split('/').filter(Boolean).pop() ?? '').replace(/\.pdf$/i, '')
      return store(bytes, { title, source, fallbackTitle: name || 'paper' }, signal)
    }
    const known = library.find(source)
    if (known) {
      if (!existsSync(library.pdfPath(known))) throw new ToolError(`${known.id}'s PDF is missing from ${relative(library.pdfPath(known))}; load it again from its source (${known.source})`)
      return { entry: known, how: 'Already in the library' }
    }
    throw new ToolError(
      `can't tell what "${source}" is: give a workspace path ending in .pdf, an arXiv id or link, a PDF link, or a library id / title word (see papers_library)`,
    )
  }

  async function store(bytes, { title, authors, year, source, fallbackTitle }, signal) {
    if (!looksLikePdf(bytes)) throw new ToolError('that is not a PDF (a link may lead to a web page or a login instead of the file)')
    // pdfinfo needs a file: write the bytes into the library first, then read them back.
    const { entry, added } = library.add(bytes, { title: title ?? fallbackTitle, authors, year, source, pages: 0 })
    if (!added) return { entry, how: 'Already in the library' }
    try {
      const info = await pdfInfo(library.pdfPath(entry), { run, signal })
      const better = !title && usefulTitle(info.title) ? info.title : entry.title
      const entries = library.entries().map(e => (e.id === entry.id ? { ...e, pages: info.pages, title: better } : e))
      library.save(entries)
      const saved = entries.find(e => e.id === entry.id)
      await push(m => m.paper(library, saved))
      return { entry: saved, how: 'Added to the library' }
    } catch (error) {
      // An unreadable file should not stay in the library: neither its entry nor the copy in pdfs/.
      library.save(library.entries().filter(e => e.id !== entry.id))
      rmSync(library.pdfPath(entry), { force: true })
      throw error
    }
  }

  async function download(url, signal) {
    let res
    try {
      res = await http(url, { signal, redirect: 'follow', headers: { 'user-agent': 'circle-papers/0.1', accept: 'application/pdf,*/*' } })
    } catch (error) {
      if (signal?.aborted) throw error
      throw new ToolError(`could not download ${url}: ${error?.cause?.code ?? error?.message ?? error}`)
    }
    if (!res.ok) throw new ToolError(`could not download ${url}: HTTP ${res.status}${res.status === 403 || res.status === 401 ? ' (it may need a library login; ask the user to download it and send it)' : ''}`)
    const size = Number(res.headers.get('content-length'))
    if (size > MAX_PDF_BYTES) throw new ToolError(`the PDF is ${(size / 1048576).toFixed(0)} MB; the limit is ${MAX_PDF_BYTES / 1048576} MB`)
    const bytes = Buffer.from(await res.arrayBuffer())
    if (bytes.length > MAX_PDF_BYTES) throw new ToolError(`the PDF is over ${MAX_PDF_BYTES / 1048576} MB`)
    return bytes
  }

  // ---- read --------------------------------------------------------------------------------

  register({
    name: 'papers_read',
    description:
      `Read pages of a paper in the library, as text marked "=== p.N ===" per page (up to ${MAX_PAGES_PER_READ} pages per call; call again for more). ` +
      'Base every answer about a paper on pages you have read, and mark your own inference as yours. ' +
      'Never claim the paper lacks something (an experiment, an ablation, a definition) from a few pages: read the rest first (results tables are usually late), ' +
      'or say which pages you read, e.g. "pp. 4–5 don\'t say; I haven\'t read the experiments". ' +
      `${CITE} ` +
      'Answer in the user\'s language (Chinese by default); the first time a term appears keep the original, e.g. 注意力机制（attention）. ' +
      'For a summary or close reading (精读), read the whole paper first, then answer in this order: 1. one-sentence summary; 2. research question and motivation; ' +
      '3. core method (the intuition behind key formulas or modules); 4. setup and main results (data, baselines, key numbers); 5. limitations and good follow-up questions. ' +
      'Figures and formulas come through as text only, sometimes garbled: say so rather than guess.',
    parameters: {
      type: 'object',
      properties: {
        paper: { type: 'string', description: 'Library id (p1), list number, or a word of the title.' },
        pages: { type: 'string', description: 'A page or a range: "5", "3-7". Defaults to the first pages.' },
      },
      required: ['paper'],
      additionalProperties: false,
    },
    output: text,
    timeoutMs: 120_000,
    isConcurrencySafe: () => true,
    execute: (args, exec) =>
      guard(async () => {
        const entry = library.find(args?.paper)
        if (!entry) throw new ToolError(`no paper "${args?.paper}" in the library; see papers_library, or add it with papers_load`)
        const path = library.pdfPath(entry)
        if (!existsSync(path)) throw new ToolError(`${entry.id}'s PDF is missing; load it again from ${entry.source}`)
        const { first, last: asked } = args?.pages ? parsePages(args.pages, entry.pages) : { first: 1, last: entry.pages }
        const last = Math.min(asked, first + MAX_PAGES_PER_READ - 1)
        const texts = await pageTexts(path, first, last, { run, signal: exec.signal })
        const out = [`${entry.id} 《${entry.title}》, ${entry.pages} pages. ${CITE}`]
        let used = out[0].length
        let shown = first - 1
        for (const [i, page] of texts.entries()) {
          const block = `\n=== p.${first + i} ===\n${page || '(no text on this page: a scan, an image, or a blank page)'}`
          if (used + block.length > MAX_CHARS_PER_READ && i > 0) break
          out.push(block)
          used += block.length
          shown = first + i
        }
        if (shown < asked) out.push(`\n[Showed p.${first}–${shown}. Call papers_read again with pages "${shown + 1}-${asked}" for the rest.]`)
        out.push(`\n${coverageNote(first, shown, entry.pages)}`)
        return out.join('\n')
      }),
  })

  // ---- library -----------------------------------------------------------------------------

  register({
    name: 'papers_library',
    description:
      "List the user's paper library (id, title, pages, source), plus the reading notes and translations saved so far. " +
      'Use it when the user mentions a paper they sent or loaded before, asks what is in their library, or before loading by title.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Only papers whose title or source contains this text.' } },
      additionalProperties: false,
    },
    output: text,
    timeoutMs: 30_000,
    isConcurrencySafe: () => true,
    execute: args =>
      guard(async () => {
        const needle = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : ''
        const papers = library.entries().filter(e => !needle || e.title.toLowerCase().includes(needle) || (e.source ?? '').toLowerCase().includes(needle))
        const lines = [`Library folder: ${relative(library.dir)}`]
        if (papers.length === 0) lines.push(needle ? `No papers match "${args.query}".` : 'No papers yet.')
        else lines.push(`Papers (${papers.length}):`, ...papers.map(e => `- ${e.id} · 《${e.title}》 · ${e.pages} pages · ${e.source}`))
        if (!needle) {
          const docs = library.documents()
          const notes = docs.filter(d => d.kind === 'notes')
          const translations = docs.filter(d => d.kind === 'translations')
          lines.push(`Notes (${notes.length}):`, ...(notes.length ? notes.map(d => `- notes/${d.name} · ${d.title}`) : ['(none)']))
          lines.push(`Translations (${translations.length}):`, ...(translations.length ? translations.map(d => `- translations/${d.name} · ${d.title}`) : ['(none)']))
        }
        return lines.join('\n')
      }),
  })

  // ---- notes and translations --------------------------------------------------------------

  register({
    name: 'papers_save_note',
    description:
      'Save reading notes as a Markdown file in the library (papers/notes/). Use it when the user asks to keep notes or save a summary. ' +
      'A note with the same title is replaced, so to add to one, include what it already says. Keep the page citations in the note.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: "The note's title, usually the paper's title." },
        content: { type: 'string', description: 'The note in Markdown.' },
      },
      required: ['title', 'content'],
      additionalProperties: false,
    },
    output: text,
    timeoutMs: 30_000,
    execute: args =>
      guard(async () => {
        const title = typeof args?.title === 'string' ? args.title.trim() : ''
        const content = typeof args?.content === 'string' ? args.content.trim() : ''
        if (!title || !content) throw new ToolError('title and content are both required')
        const path = library.saveNote(title, content)
        await push(m => m.document(library, 'notes', basename(path)))
        return `Saved the note to ${relative(path)}.`
      }),
  })

  register({
    name: 'papers_save_translation',
    description:
      'Save a side-by-side translation (original paragraph, then its translation) of part of a paper; repeated calls for the same paper append to one file in papers/translations/. ' +
      'When the user asks to translate a section, pages or paragraphs: read the style guide with papers_translation_style and those pages with papers_read, translate paragraph by paragraph following the guide strictly, and pass the pairs here. ' +
      `${STYLE_FALLBACK} ` +
      'Copy the original word for word; do not summarise or skip in the translation, though sentences may be rebuilt the way the target language reads naturally. ' +
      'Keep formulas, variable names and reference numbers like [12] as they are; translate figure and table captions. ' +
      'More than about 6 pages at once: tell the user and suggest doing it in parts. ' +
      'The translation goes only through this tool: afterwards, reply in a sentence or two (what was translated, how many paragraphs), list the key term choices in one line, ' +
      'and point out anything the user should check. Do not repeat the translation in the reply.',
    parameters: {
      type: 'object',
      properties: {
        paper_title: { type: 'string', description: "The paper's title, used for the file name." },
        section: { type: 'string', description: 'What this part is, e.g. "3.2 Attention" or "第 5 页".' },
        paragraphs: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_PARAGRAPHS,
          description: 'Paragraph pairs in the original order.',
          items: {
            type: 'object',
            properties: {
              original: { type: 'string', description: 'The original paragraph, word for word.' },
              translation: { type: 'string', description: 'Its translation.' },
            },
            required: ['original', 'translation'],
            additionalProperties: false,
          },
        },
      },
      required: ['paper_title', 'section', 'paragraphs'],
      additionalProperties: false,
    },
    output: text,
    timeoutMs: 30_000,
    execute: args =>
      guard(async () => {
        const paperTitle = typeof args?.paper_title === 'string' ? args.paper_title.trim() : ''
        const section = typeof args?.section === 'string' ? args.section.trim() : ''
        const paragraphs = Array.isArray(args?.paragraphs)
          ? args.paragraphs.filter(p => typeof p?.original === 'string' && typeof p?.translation === 'string' && p.original.trim() && p.translation.trim())
          : []
        if (!paperTitle || !section) throw new ToolError('paper_title and section are required')
        if (paragraphs.length === 0) throw new ToolError('paragraphs needs at least one { original, translation } pair')
        const path = library.appendTranslation(paperTitle, section, paragraphs)
        await push(m => m.document(library, 'translations', basename(path)))
        return `Saved "${section}" (${paragraphs.length} paragraph${paragraphs.length === 1 ? '' : 's'}) to ${relative(path)}.`
      }),
  })

  register({
    name: 'papers_translation_style',
    description:
      "The user's translation style guide for papers (sentence patterns, word choices, fixed term translations). Read it before every translation and follow it strictly. " +
      `It is a file the user can edit (papers/translation_style.md). ${STYLE_FALLBACK}`,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: text,
    timeoutMs: 30_000,
    isConcurrencySafe: () => true,
    execute: () =>
      guard(async () => {
        const { path, text: style } = library.translationStyle()
        return style ? `${relative(path)}:\n\n${style}` : 'No style guide; translate accurately and naturally.'
      }),
  })

  /** A path as the user and the model see it: relative to the workspace, with forward slashes. */
  function relative(path) {
    const abs = resolve(path)
    const rel = abs.startsWith(workspace) ? abs.slice(workspace.length).replace(/^[\\/]+/, '') || '.' : abs
    return rel.split(sep).join('/')
  }
}

/**
 * The last line of every papers_read result. Weaker models ignore the tool description's
 * "don't claim the paper lacks something from a few pages", but follow a note in the result
 * they are reading.
 */
export function coverageNote(first, last, total) {
  if (first <= 1 && last >= total) return `[This call showed all ${total} pages.]`
  const range = first === last ? `p.${first}` : `p.${first}–${last}`
  return (
    `[This call showed ${range} of ${total}. Pages not read yet may hold what you are looking for: ` +
    'before saying the paper lacks something (an experiment, an ablation, a table, a definition), read the rest; results tables are usually late.]'
  )
}

/** A PDF's embedded title is often empty, a file name, or a word processor's placeholder. */
function usefulTitle(title) {
  if (!title || title.length < 4 || title.length > 300) return false
  if (/^(untitled|microsoft word|document\d*|\S+\.(docx?|tex|dvi|pdf))/i.test(title)) return false
  return /\p{L}{3}/u.test(title)
}
