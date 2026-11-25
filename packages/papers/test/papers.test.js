// The papers plugin against a fake dsh context, fake HTTP, and a fake poppler (unless the real
// one is installed, for the last test). No network.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../lib/index.js'
import { Library, slug } from '../lib/library.js'
import { pageTexts, parsePages, pdfInfo, tidy } from '../lib/pdf.js'
import { merge, parseArxiv, parseOpenAlex, rebuildAbstract } from '../lib/sources.js'

const exec = () => ({ signal: new AbortController().signal })

function fakeCtx() {
  const tools = new Map()
  return {
    tools: { register: def => tools.set(def.name, def) },
    // Only records: these tests drive the tools directly; the gate is covered in ../reminders/test/permissions.test.js.
    on: () => () => {},
    call: (name, args) => tools.get(name).execute(args, exec()),
    names: () => [...tools.keys()],
    tool: name => tools.get(name),
  }
}

/** A "PDF" the fake poppler understands: a PDF header, then JSON with the pages. */
const fakePdf = (pages, title = '') => Buffer.from(`%PDF-1.4\n${JSON.stringify({ title, pages })}`)

/** pdfinfo / pdftotext for fakePdf files. */
async function fakeRun(file, args) {
  const path = args.at(file === 'pdftotext' ? -2 : -1)
  const doc = JSON.parse(readFileSync(path, 'utf8').split('\n').slice(1).join('\n'))
  if (file === 'pdfinfo') return `Title:          ${doc.title}\nPages:          ${doc.pages.length}\n`
  const first = Number(args[args.indexOf('-f') + 1])
  const last = Number(args[args.indexOf('-l') + 1])
  return doc.pages.slice(first - 1, last).map(p => `${p}\f`).join('')
}

const ARXIV_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <published>2017-06-12T17:57:34Z</published>
    <title>Attention Is All
      You Need</title>
    <summary>The dominant sequence transduction models &amp; more.</summary>
    <author><name>Ashish Vaswani</name></author>
    <author><name>Noam Shazeer</name></author>
  </entry>
</feed>`

function fakeWeb(routes) {
  const seen = []
  const http = async (url, init = {}) => {
    seen.push(url)
    for (const [prefix, respond] of routes) if (url.startsWith(prefix)) return respond(url, init)
    return new Response('not found', { status: 404 })
  }
  return { http, seen }
}

function setup(routes = [], files = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'circle-papers-'))
  for (const [name, bytes] of Object.entries(files)) {
    mkdirSync(join(workspace, name, '..'), { recursive: true })
    writeFileSync(join(workspace, name), bytes)
  }
  const web = fakeWeb(routes)
  const ctx = fakeCtx()
  apply(ctx, {}, { env: { CIRCLE_WORKSPACE: workspace }, fetch: web.http, run: fakeRun, now: () => Date.parse('2026-11-24T10:00:00Z') })
  return { ctx, web, workspace, library: new Library(join(workspace, 'papers')), done: () => rmSync(workspace, { recursive: true, force: true }) }
}

const ATTENTION = fakePdf(['Attention Is All You Need\nAbstract. The Transformer.', 'Introduction text.', 'Model archi-\ntecture.', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10'])

test('the plugin registers its tools', () => {
  const { ctx, done } = setup()
  assert.deepEqual(ctx.names().sort(), [
    'papers_library', 'papers_load', 'papers_read', 'papers_save_note', 'papers_save_translation', 'papers_search', 'papers_translation_style',
  ])
  done()
})

test('arXiv feed parsing: ids without version, squashed titles, entities, authors', () => {
  const [r] = parseArxiv(ARXIV_FEED)
  assert.equal(r.title, 'Attention Is All You Need')
  assert.equal(r.arxivId, '1706.03762')
  assert.equal(r.pdfUrl, 'https://arxiv.org/pdf/1706.03762v7')
  assert.equal(r.year, 2017)
  assert.deepEqual(r.authors, ['Ashish Vaswani', 'Noam Shazeer'])
  assert.equal(r.abstract, 'The dominant sequence transduction models & more.')
})

test('OpenAlex abstracts are rebuilt from the inverted index; DOIs lose their prefix', () => {
  assert.equal(rebuildAbstract({ world: [1], hello: [0], again: [2] }), 'hello world again')
  const [r] = parseOpenAlex({ results: [{ display_name: 'X', doi: 'https://doi.org/10.1/ABC', open_access: { is_oa: true, oa_url: 'https://oa/x.pdf' } }] })
  assert.equal(r.doi, '10.1/abc')
  assert.equal(r.pdfUrl, 'https://oa/x.pdf')
})

test('search keys come from dsh credentials when there is a service, read at each search', async () => {
  // Placeholders, not real keys.
  const store = { OPENALEX_API_KEY: 'test-openalex-placeholder' }
  const asked = []
  const workspace = mkdtempSync(join(tmpdir(), 'circle-papers-'))
  const web = fakeWeb([
    ['https://api.openalex.org/works', () => Response.json({ results: [] })],
    ['https://api.semanticscholar.org/', (_url, init) => (asked.push(init.headers?.['x-api-key'] ?? null), Response.json({ data: [] }))],
    ['https://export.arxiv.org/api/query', () => new Response('<feed></feed>')],
  ])
  const ctx = fakeCtx()
  ctx.get = name => (name === 'credentials' ? { resolve: async ref => (store[ref] ? { value: store[ref], source: 'file' } : undefined) } : undefined)
  // The environment has a different Semantic Scholar key: with a credentials service, the service decides.
  apply(ctx, {}, { env: { CIRCLE_WORKSPACE: workspace, SEMANTIC_SCHOLAR_API_KEY: 'env-placeholder' }, fetch: web.http, run: fakeRun })
  try {
    const first = await ctx.call('papers_search', { query: 'attention' })
    assert.doesNotMatch(first, /OPENALEX_API_KEY is not set/)
    const openalex = web.seen.find(u => u.startsWith('https://api.openalex.org/'))
    assert.equal(new URL(openalex).searchParams.get('api_key'), 'test-openalex-placeholder')
    assert.deepEqual(asked, [null], 'the service has no Semantic Scholar key, so none is sent')

    // Set later (the user saves it in Circle): the next search uses it, no restart.
    store.SEMANTIC_SCHOLAR_API_KEY = 'test-s2-placeholder'
    delete store.OPENALEX_API_KEY
    const second = await ctx.call('papers_search', { query: 'attention' })
    assert.match(second, /OPENALEX_API_KEY is not set/)
    assert.deepEqual(asked, [null, 'test-s2-placeholder'])
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('merging: one record per paper across sources, gaps filled, highest citation count kept', () => {
  const s2 = [{ title: 'Attention is all you need', authors: [], year: 2017, venue: 'NeurIPS', type: '', abstract: '', citations: 100, doi: '', url: 'u', pdfUrl: '', arxivId: '1706.03762', sources: ['semantic_scholar'] }]
  const ax = [{ title: 'Attention Is All You Need', authors: ['A'], year: 2017, venue: 'arXiv', type: 'preprint', abstract: 'abs', citations: null, doi: '', url: '', pdfUrl: 'https://arxiv.org/pdf/1706.03762', arxivId: '1706.03762', sources: ['arxiv'] }]
  const [one, ...rest] = merge([s2, ax])
  assert.equal(rest.length, 0)
  assert.deepEqual(one.sources, ['semantic_scholar', 'arxiv'])
  assert.equal(one.citations, 100)
  assert.equal(one.venue, 'NeurIPS')
  assert.equal(one.abstract, 'abs')
  assert.deepEqual(one.authors, ['A'])
  assert.equal(one.pdfUrl, 'https://arxiv.org/pdf/1706.03762')
})

test('search: sources run together, OpenAlex is skipped without a key, failures do not stop the rest', async () => {
  const { ctx, done } = setup([
    ['https://api.semanticscholar.org/', () => new Response('busy', { status: 500 })],
    ['https://export.arxiv.org/api/query', () => new Response(ARXIV_FEED)],
  ])
  const out = await ctx.call('papers_search', { query: 'transformer attention' })
  assert.match(out, /Semantic Scholar: error|Semantic Scholar: skipped: HTTP 500/)
  assert.match(out, /OpenAlex: skipped: OPENALEX_API_KEY is not set/)
  assert.match(out, /arXiv: 1 results/)
  assert.match(out, /\[1\] Attention Is All You Need/)
  assert.match(out, /Open-access PDF \(papers_load can load it\): https:\/\/arxiv\.org\/pdf\/1706\.03762v7/)
  await assert.rejects(ctx.call('papers_search', { query: '  ' }), /query is required/)
  done()
})

test('loading from arXiv: metadata title, stored once, first page shown with its marker', async () => {
  const { ctx, web, library, done } = setup([
    ['https://export.arxiv.org/api/query', () => new Response(ARXIV_FEED)],
    ['https://arxiv.org/pdf/1706.03762', () => new Response(ATTENTION, { headers: { 'content-type': 'application/pdf' } })],
  ])
  const out = await ctx.call('papers_load', { source: 'https://arxiv.org/abs/1706.03762' })
  assert.match(out, /^Added to the library: p1 《Attention Is All You Need》 · Ashish Vaswani, Noam Shazeer · 2017 · 10 pages/)
  assert.match(out, /=== p\.1 ===\nAttention Is All You Need\nAbstract\. The Transformer\./)
  assert.match(out, /papers\/pdfs\/Attention-Is-All-You-Need-[0-9a-f]{8}\.pdf/)
  const [entry] = library.entries()
  assert.equal(entry.source, 'arXiv 1706.03762')
  assert.equal(entry.pages, 10)

  const again = await ctx.call('papers_load', { source: '1706.03762' })
  assert.match(again, /^Already in the library: p1/)
  assert.equal(library.entries().length, 1)
  assert.equal(web.seen.filter(u => u.startsWith('https://arxiv.org/pdf/')).length, 2, 'downloaded again, recognised by content')
  done()
})

test('loading an attachment from the workspace: the PDF title wins over the file name when it is useful', async () => {
  const { ctx, library, done } = setup([], {
    'attachments/a1/heavenly.pdf': fakePdf(['Heavenly Bodies', 'two'], 'Heavenly Bodies: Film Stars and Society'),
    'attachments/a2/scan.pdf': fakePdf(['', 'text'], 'Microsoft Word - draft3.docx'),
  })
  assert.match(await ctx.call('papers_load', { source: 'attachments/a1/heavenly.pdf' }), /p1 《Heavenly Bodies: Film Stars and Society》 · 2 pages/)
  const scan = await ctx.call('papers_load', { source: 'attachments/a2/scan.pdf' })
  assert.match(scan, /p2 《scan》/)
  assert.match(scan, /no text on this page: it may be a scan/)
  assert.match(await ctx.call('papers_load', { source: 'Heavenly' }), /^Already in the library: p1/)
  assert.equal(library.entries()[0].source, 'attachments/a1/heavenly.pdf')
  done()
})

test('loading refuses what is not a PDF, and says what it could not understand', async () => {
  const { ctx, library, done } = setup([
    ['https://example.org/paper', () => new Response('<html>login</html>', { headers: { 'content-type': 'text/html' } })],
    ['https://example.org/locked.pdf', () => new Response('no', { status: 403 })],
  ])
  await assert.rejects(ctx.call('papers_load', { source: 'https://example.org/paper' }), /not a PDF/)
  await assert.rejects(ctx.call('papers_load', { source: 'https://example.org/locked.pdf' }), /HTTP 403 \(it may need a library login/)
  await assert.rejects(ctx.call('papers_load', { source: 'missing.pdf' }), /no file at missing\.pdf/)
  await assert.rejects(ctx.call('papers_load', { source: 'something vague' }), /can't tell what "something vague" is/)
  assert.equal(library.entries().length, 0)
  done()
})

test('reading: page markers, at most 8 pages a call with a pointer to the rest, and clear errors', async () => {
  const { ctx, done } = setup([], { 'a.pdf': ATTENTION })
  await ctx.call('papers_load', { source: 'a.pdf', title: 'Attention' })
  const out = await ctx.call('papers_read', { paper: 'p1', pages: '2-10' })
  assert.match(out, /^p1 《Attention》, 10 pages\. Cite the pages/)
  assert.match(out, /=== p\.2 ===\nIntroduction text\./)
  assert.match(out, /=== p\.3 ===\nModel architecture\./, 'hyphenated line breaks are joined')
  assert.match(out, /=== p\.9 ===/)
  assert.doesNotMatch(out, /=== p\.10 ===/)
  assert.match(out, /Call papers_read again with pages "10-10"/)
  // Every result ends by saying what was read, so the model does not claim the paper lacks something.
  assert.match(out, /\[This call showed p\.2–9 of 10\. Pages not read yet may hold what you are looking for: before saying the paper lacks something .* read the rest; results tables are usually late\.\]$/)
  assert.match(await ctx.call('papers_read', { paper: 'attention', pages: 'p.10' }), /=== p\.10 ===\np10\n\n\[This call showed p\.10 of 10\./)
  const two = setup([], { 'b.pdf': fakePdf(['one', 'two']) })
  await two.ctx.call('papers_load', { source: 'b.pdf' })
  assert.match(await two.ctx.call('papers_read', { paper: 'p1' }), /\[This call showed all 2 pages\.\]$/)
  two.done()
  await assert.rejects(ctx.call('papers_read', { paper: 'p1', pages: '11' }), /has 10 pages; page 11 does not exist/)
  await assert.rejects(ctx.call('papers_read', { paper: 'p1', pages: 'intro' }), /pages must look like/)
  await assert.rejects(ctx.call('papers_read', { paper: 'p9' }), /no paper "p9" in the library/)
  done()
})

test('notes, translations and the library listing; the style guide is seeded and then the user\'s', async () => {
  const { ctx, workspace, done } = setup([], { 'a.pdf': ATTENTION, 'b.pdf': fakePdf(['x'], 'Attention Revisited Again') })
  await ctx.call('papers_load', { source: 'a.pdf', title: 'Attention' })
  await ctx.call('papers_load', { source: 'b.pdf' })
  await assert.rejects(ctx.call('papers_read', { paper: 'attention' }), /matches 2 papers: p1 Attention; p2 Attention Revisited Again/)

  assert.match(await ctx.call('papers_save_note', { title: 'Attention 精读笔记', content: '- 多头 [p.5]' }), /papers\/notes\/Attention-精读笔记\.md/)
  assert.equal(readFileSync(join(workspace, 'papers', 'notes', 'Attention-精读笔记.md'), 'utf8'), '# Attention 精读笔记\n\n- 多头 [p.5]\n')

  const pair = { original: 'Line one.\n\nLine two.', translation: '第一行。第二行。' }
  await ctx.call('papers_save_translation', { paper_title: 'Attention', section: '摘要', paragraphs: [pair] })
  await ctx.call('papers_save_translation', { paper_title: 'Attention', section: '第 2 页', paragraphs: [pair, { original: ' ', translation: 'dropped' }] })
  const translated = readFileSync(join(workspace, 'papers', 'translations', 'Attention.md'), 'utf8')
  assert.match(translated, /^# Attention（中英对照）\n\n## 摘要\n\n> Line one\.\n>\n> Line two\.\n\n第一行。第二行。\n/)
  assert.equal(translated.match(/^## /gm).length, 2)
  assert.doesNotMatch(translated, /dropped/)
  await assert.rejects(ctx.call('papers_save_translation', { paper_title: 'A', section: 'B', paragraphs: [] }), /at least one/)

  const listing = await ctx.call('papers_library', {})
  assert.match(listing, /Papers \(2\):\n- p1 · 《Attention》 · 10 pages · a\.pdf/)
  assert.match(listing, /Notes \(1\):\n- notes\/Attention-精读笔记\.md · Attention 精读笔记/)
  assert.match(listing, /Translations \(1\):\n- translations\/Attention\.md · Attention（中英对照）/)
  assert.match(await ctx.call('papers_library', { query: 'revisited' }), /Papers \(1\):\n- p2/)

  assert.match(await ctx.call('papers_translation_style', {}), /appearance → 形象/)
  writeFileSync(join(workspace, 'papers', 'translation_style.md'), '# 我的风格\n- star → 明星\n')
  assert.match(await ctx.call('papers_translation_style', {}), /star → 明星/)
  done()
})

test('in Circle the library is mirrored to the gateway: a full sync on start, then each change; a down gateway never fails a tool', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'circle-papers-mirror-'))
  writeFileSync(join(workspace, 'a.pdf'), ATTENTION)
  writeFileSync(join(workspace, 'b.pdf'), fakePdf(['B'], 'Second Paper Title'))
  // A library from before: one paper already there.
  const seed = new Library(join(workspace, 'papers'))
  seed.add(ATTENTION, { title: 'Attention', source: 'a.pdf', pages: 10 })

  // Just enough of the gateway: it keeps each PDF's SHA-256 and returns it with the details.
  const gateway = { requests: [], down: false, sha: new Map() }
  const http = async (url, init = {}) => {
    if (gateway.down) throw new TypeError('fetch failed')
    assert.equal(init.headers.authorization, 'Bearer agent-cred')
    const path = url.replace('http://gateway:8081', '')
    gateway.requests.push(`${init.method} ${path}`)
    const pdf = /^\/v1\/agent\/papers\/(p\d+)\/pdf$/.exec(path)
    if (pdf) gateway.sha.set(pdf[1], createHash('sha256').update(init.body).digest('hex'))
    const paper = /^\/v1\/agent\/papers\/(p\d+)/.exec(path)
    return Response.json(paper && gateway.sha.has(paper[1]) ? { id: paper[1], sha256: gateway.sha.get(paper[1]) } : { ok: true })
  }
  const env = { CIRCLE_WORKSPACE: workspace, CIRCLE_GATEWAY_URL: 'ws://gateway:8081/v1/agent', CIRCLE_AGENT_TOKEN: 'agent-cred' }
  const ctx = fakeCtx()
  apply(ctx, {}, { env, fetch: http, run: fakeRun })

  await ctx.call('papers_load', { source: 'b.pdf' })
  assert.deepEqual(gateway.requests, [
    'PUT /v1/agent/papers/p1',
    'PUT /v1/agent/papers/p1/pdf',
    'PUT /v1/agent/papers/p2',
    'PUT /v1/agent/papers/p2/pdf',
  ])

  // dsh restarts (every abort does): the plugin loads again, and the start-up sync sends only details.
  gateway.requests.length = 0
  const restarted = fakeCtx()
  apply(restarted, {}, { env, fetch: http, run: fakeRun })
  await restarted.call('papers_save_note', { title: '重启后', content: 'y' })
  assert.deepEqual(gateway.requests.slice(0, 2), ['PUT /v1/agent/papers/p1', 'PUT /v1/agent/papers/p2'], 'no PDF sent again')
  assert.ok(!gateway.requests.some(r => r.endsWith('/pdf')))

  // A PDF the gateway has a different copy of (or lost) is sent again.
  gateway.sha.set('p1', 'something-else')
  gateway.requests.length = 0
  apply(fakeCtx(), {}, { env, fetch: http, run: fakeRun })
  await new Promise(r => setTimeout(r, 50))
  assert.ok(gateway.requests.includes('PUT /v1/agent/papers/p1/pdf'))
  assert.ok(!gateway.requests.includes('PUT /v1/agent/papers/p2/pdf'))

  gateway.requests.length = 0
  await ctx.call('papers_save_note', { title: 'B 笔记', content: 'x' })
  await ctx.call('papers_save_translation', { paper_title: 'B', section: '摘要', paragraphs: [{ original: 'a', translation: '甲' }] })
  assert.deepEqual(gateway.requests, [
    `PUT /v1/agent/papers/documents/note/${encodeURIComponent('B-笔记.md')}`,
    'PUT /v1/agent/papers/documents/translation/B.md',
  ])

  gateway.down = true
  writeFileSync(join(workspace, 'c.pdf'), fakePdf(['C'], 'Third Paper Title'))
  assert.match(await ctx.call('papers_load', { source: 'c.pdf' }), /Added to the library: p3/)
  rmSync(workspace, { recursive: true, force: true })
})

test('a PDF poppler cannot read leaves neither an entry nor a file behind', async () => {
  const { ctx, library, workspace, done } = setup([], { 'broken.pdf': Buffer.from('%PDF-1.4\nnot json') })
  await assert.rejects(ctx.call('papers_load', { source: 'broken.pdf' }))
  assert.deepEqual(library.entries(), [])
  const pdfs = join(workspace, 'papers', 'pdfs')
  assert.deepEqual(existsSync(pdfs) ? readdirSync(pdfs) : [], [])
  done()
})

test('tool descriptions: sentences are spaced, and translation never stalls on the style guide', () => {
  const { ctx, done } = setup()
  for (const name of ctx.names()) {
    const { description } = ctx.tool(name)
    // "here.Copy": a word, a full stop and the next sentence with no space (not "p.N").
    assert.doesNotMatch(description, /[a-z]{2}\.[A-Z][a-z]/, `${name}: two sentences run together`)
  }
  for (const name of ['papers_save_translation', 'papers_translation_style']) {
    assert.match(ctx.tool(name).description, /If the style guide cannot be read, do not stop: translate on the default principles/)
  }
  done()
})

test('helpers: page ranges, tidying, slugs', () => {
  assert.deepEqual(parsePages('3', 10), { first: 3, last: 3 })
  assert.deepEqual(parsePages('pp. 4–20', 10), { first: 4, last: 10 })
  assert.throws(() => parsePages('5-2', 10), /not a valid page range/)
  assert.equal(tidy('trans-\nformer   \n\n\n\nnext'), 'transformer\n\nnext')
  assert.equal(slug('Attention: Is All / You Need?'), 'Attention-Is-All-You-Need')
  assert.equal(slug('明星研究 RP'), '明星研究-RP')
  assert.equal(slug('???'), 'untitled')
})

/** A real two-page PDF, written by hand: enough for poppler. */
function realPdf(pages) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`]
  const font = 3 + pages.length * 2
  pages.forEach((line, i) => {
    const stream = `BT /F1 18 Tf 72 720 Td (${line}) Tj ET`
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`)
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  })
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  let out = '%PDF-1.4\n'
  const offsets = objects.map((body, i) => {
    const at = out.length
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
    return at
  })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

let poppler = true
try {
  execFileSync('pdftotext', ['-v'], { stdio: 'ignore' })
} catch {
  poppler = false
}

test('real poppler: page count and per-page text', { skip: !poppler && 'pdftotext is not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circle-papers-real-'))
  const path = join(dir, 'two.pdf')
  writeFileSync(path, realPdf(['First page here', 'Second page here']))
  assert.equal((await pdfInfo(path)).pages, 2)
  assert.deepEqual(await pageTexts(path, 1, 2), ['First page here', 'Second page here'])
  assert.deepEqual(await pageTexts(path, 2, 2), ['Second page here'])
  rmSync(dir, { recursive: true, force: true })
})
