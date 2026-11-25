// Literature search across Semantic Scholar, OpenAlex and arXiv, merged and de-duplicated.
// Each source returns records of one shape; one source failing (no key, rate limit, network)
// never stops the others.
//
// Environment:
// - OPENALEX_API_KEY: OpenAlex's free key (without it OpenAlex is skipped)
// - SEMANTIC_SCHOLAR_API_KEY: optional, makes Semantic Scholar requests steadier

export const ALL_SOURCES = ['semantic_scholar', 'openalex', 'arxiv']
export const SOURCE_NAMES = { semantic_scholar: 'Semantic Scholar', openalex: 'OpenAlex', arxiv: 'arXiv' }
const USER_AGENT = 'circle-papers/0.1'

export class SourceUnavailable extends Error {}

function record(fields) {
  const base = {
    title: '', authors: [], year: null, venue: '', type: '', abstract: '',
    citations: null, doi: '', url: '', pdfUrl: '', arxivId: '', sources: [],
  }
  for (const [key, value] of Object.entries(fields)) if (value !== undefined && value !== null && value !== '') base[key] = value
  return base
}

async function get(http, url, { headers = {}, signal, retries = 1, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  for (let attempt = 0; ; attempt++) {
    let res
    try {
      res = await http(url, { headers: { 'user-agent': USER_AGENT, ...headers }, signal })
    } catch (error) {
      if (signal?.aborted) throw error
      throw new SourceUnavailable(`network error (${error?.cause?.code ?? error?.message ?? error})`)
    }
    if (res.ok) return res
    if (res.status === 429 && attempt < retries) {
      await sleep(2000)
      continue
    }
    if (res.status === 429) throw new SourceUnavailable('rate limited, try again later')
    if (res.status === 401 || res.status === 403) throw new SourceUnavailable('API key invalid or not allowed')
    throw new SourceUnavailable(`HTTP ${res.status}`)
  }
}

// ---- Semantic Scholar --------------------------------------------------------------------

export async function searchSemanticScholar(http, query, limit, { yearFrom, yearTo, env = {}, signal } = {}) {
  const params = new URLSearchParams({
    query,
    limit: String(limit),
    fields: 'title,authors,year,venue,abstract,citationCount,externalIds,openAccessPdf,url,publicationTypes',
  })
  if (yearFrom || yearTo) params.set('year', `${yearFrom ?? ''}-${yearTo ?? ''}`)
  const headers = env.SEMANTIC_SCHOLAR_API_KEY ? { 'x-api-key': env.SEMANTIC_SCHOLAR_API_KEY } : {}
  const res = await get(http, `https://api.semanticscholar.org/graph/v1/paper/search?${params}`, { headers, signal })
  return parseSemanticScholar(await res.json())
}

export function parseSemanticScholar(data) {
  return (data?.data ?? []).map(p => {
    const ext = p.externalIds ?? {}
    return record({
      title: (p.title ?? '').trim(),
      authors: (p.authors ?? []).map(a => a.name ?? ''),
      year: p.year,
      venue: p.venue,
      type: (p.publicationTypes ?? []).join(', '),
      abstract: p.abstract,
      citations: p.citationCount,
      doi: (ext.DOI ?? '').toLowerCase(),
      url: p.url,
      pdfUrl: p.openAccessPdf?.url,
      arxivId: ext.ArXiv,
      sources: ['semantic_scholar'],
    })
  })
}

// ---- OpenAlex ----------------------------------------------------------------------------

export async function searchOpenAlex(http, query, limit, { yearFrom, yearTo, env = {}, signal } = {}) {
  const key = env.OPENALEX_API_KEY
  if (!key) throw new SourceUnavailable('OPENALEX_API_KEY is not set')
  const params = new URLSearchParams({
    search: query,
    per_page: String(limit),
    api_key: key,
    select: 'id,doi,display_name,publication_year,type,cited_by_count,authorships,primary_location,open_access,abstract_inverted_index',
  })
  const filters = []
  if (yearFrom) filters.push(`from_publication_date:${yearFrom}-01-01`)
  if (yearTo) filters.push(`to_publication_date:${yearTo}-12-31`)
  if (filters.length) params.set('filter', filters.join(','))
  const res = await get(http, `https://api.openalex.org/works?${params}`, { signal })
  return parseOpenAlex(await res.json())
}

/** OpenAlex ships abstracts as an inverted index (word -> positions); put the words back in order. */
export function rebuildAbstract(inverted) {
  if (!inverted) return ''
  const positions = []
  for (const [word, idxs] of Object.entries(inverted)) for (const i of idxs) positions.push([i, word])
  return positions.sort((a, b) => a[0] - b[0]).map(([, w]) => w).join(' ')
}

export function parseOpenAlex(data) {
  return (data?.results ?? []).map(w => {
    const loc = w.primary_location ?? {}
    const oa = w.open_access ?? {}
    const doi = (w.doi ?? '').toLowerCase().replace(/^https:\/\/doi\.org\//, '')
    return record({
      title: (w.display_name ?? '').trim(),
      authors: (w.authorships ?? []).map(a => a.author?.display_name ?? ''),
      year: w.publication_year,
      venue: loc.source?.display_name,
      type: w.type,
      abstract: rebuildAbstract(w.abstract_inverted_index),
      citations: w.cited_by_count,
      doi,
      url: loc.landing_page_url || (doi ? `https://doi.org/${doi}` : w.id),
      pdfUrl: loc.pdf_url || (oa.is_oa ? oa.oa_url : ''),
      sources: ['openalex'],
    })
  })
}

// ---- arXiv -------------------------------------------------------------------------------

export async function searchArxiv(http, query, limit, { yearFrom, yearTo, signal } = {}) {
  // arXiv's query syntax wants terms joined with AND, otherwise results are noisy.
  const searchQuery = query.split(/\s+/).filter(Boolean).map(w => `all:${w}`).join(' AND ')
  const params = new URLSearchParams({ search_query: searchQuery, start: '0', max_results: String(limit), sortBy: 'relevance' })
  const res = await get(http, `https://export.arxiv.org/api/query?${params}`, { signal })
  return parseArxiv(await res.text()).filter(r => (!yearFrom || (r.year ?? 0) >= yearFrom) && (!yearTo || (r.year ?? 9999) <= yearTo))
}

/** Metadata for one arXiv id (title, authors, year), or undefined when arXiv does not know it. */
export async function arxivMetadata(http, id, { signal } = {}) {
  const params = new URLSearchParams({ id_list: id, max_results: '1' })
  const res = await get(http, `https://export.arxiv.org/api/query?${params}`, { signal })
  const [entry] = parseArxiv(await res.text())
  return entry?.title ? entry : undefined
}

function decodeXml(text) {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&')
}

function tag(xml, name) {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml)
  return m ? decodeXml(m[1]) : ''
}

const squash = s => s.split(/\s+/).filter(Boolean).join(' ')

/** The arXiv Atom feed's entries. A small reader is enough: arXiv's feed is regular. */
export function parseArxiv(xml) {
  const entries = String(xml).match(/<entry>[\s\S]*?<\/entry>/g) ?? []
  return entries.map(entry => {
    const rawId = tag(entry, 'id').trim().split('/abs/').pop()
    const published = tag(entry, 'published')
    const authors = (entry.match(/<author>[\s\S]*?<\/author>/g) ?? []).map(a => squash(tag(a, 'name')))
    return record({
      title: squash(tag(entry, 'title')),
      authors,
      year: /^\d{4}/.test(published) ? Number(published.slice(0, 4)) : null,
      venue: 'arXiv',
      type: 'preprint',
      abstract: squash(tag(entry, 'summary')),
      url: `https://arxiv.org/abs/${rawId}`,
      pdfUrl: `https://arxiv.org/pdf/${rawId}`,
      arxivId: rawId.replace(/v\d+$/, ''),
      sources: ['arxiv'],
    })
  })
}

const SEARCHERS = { semantic_scholar: searchSemanticScholar, openalex: searchOpenAlex, arxiv: searchArxiv }

// ---- merge -------------------------------------------------------------------------------

const normTitle = t => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

function same(a, b) {
  if (a.doi && b.doi) return a.doi === b.doi
  if (a.arxivId && b.arxivId) return a.arxivId === b.arxivId
  return Boolean(a.title) && normTitle(a.title) === normTitle(b.title)
}

/** Interleave the sources (keeping each one's relevance order), keep one record per paper, fill gaps from twins. */
export function merge(groups) {
  const merged = []
  const longest = Math.max(0, ...groups.map(g => g.length))
  for (let i = 0; i < longest; i++) {
    for (const group of groups) {
      const rec = group[i]
      if (!rec) continue
      const twin = merged.find(m => same(m, rec))
      if (!twin) {
        merged.push({ ...rec, sources: [...rec.sources] })
        continue
      }
      for (const [key, value] of Object.entries(rec)) {
        if (key === 'sources') twin.sources.push(...value.filter(s => !twin.sources.includes(s)))
        else if (key === 'citations') {
          if (value !== null && (twin.citations === null || value > twin.citations)) twin.citations = value
        } else if ((!twin[key] || (Array.isArray(twin[key]) && twin[key].length === 0)) && value) twin[key] = value
      }
    }
  }
  return merged
}

/** Search the chosen sources; returns the merged records and a status line per source. */
export async function search(http, query, { sources, maxResults = 5, yearFrom, yearTo, env = {}, signal } = {}) {
  const chosen = (sources ?? []).filter(s => s in SEARCHERS)
  const names = chosen.length ? chosen : ALL_SOURCES
  const limit = Math.max(1, Math.min(Number(maxResults) || 5, 20))
  const settled = await Promise.all(
    names.map(async name => {
      try {
        const found = await SEARCHERS[name](http, query, limit, { yearFrom, yearTo, env, signal })
        return { name, found, status: `${found.length} results` }
      } catch (error) {
        if (signal?.aborted) throw error
        return { name, found: [], status: error instanceof SourceUnavailable ? `skipped: ${error.message}` : `error: ${error?.name ?? 'Error'}` }
      }
    }),
  )
  return {
    records: merge(settled.map(s => s.found)),
    status: Object.fromEntries(settled.map(s => [s.name, s.status])),
  }
}

export function formatResults(records, status, maxItems = 12) {
  const head = Object.entries(status).map(([k, v]) => `${SOURCE_NAMES[k]}: ${v}`).join('; ')
  if (records.length === 0) return `No results (${head}). Try other keywords, in English.`
  const blocks = records.slice(0, maxItems).map((r, i) => {
    const authors = r.authors.slice(0, 4).join(', ') + (r.authors.length > 4 ? ' et al.' : '')
    const meta = [
      String(r.year ?? 'year unknown'),
      r.venue,
      r.type,
      r.citations !== null ? `cited ${r.citations}` : '',
      `from ${r.sources.map(s => SOURCE_NAMES[s]).join('/')}`,
    ].filter(Boolean)
    const lines = [`[${i + 1}] ${r.title}`, `    ${meta.join(' | ')}`]
    if (authors) lines.push(`    Authors: ${authors}`)
    if (r.doi) lines.push(`    DOI: ${r.doi}`)
    if (r.arxivId) lines.push(`    arXiv: ${r.arxivId}`)
    if (r.pdfUrl) lines.push(`    Open-access PDF (papers_load can load it): ${r.pdfUrl}`)
    else if (r.url) lines.push(`    Link (may need library access): ${r.url}`)
    if (r.abstract) lines.push(`    Abstract: ${r.abstract.slice(0, 500)}${r.abstract.length > 500 ? '…' : ''}`)
    return lines.join('\n')
  })
  return [`Results (${head}), duplicates merged:`, ...blocks].join('\n\n')
}
