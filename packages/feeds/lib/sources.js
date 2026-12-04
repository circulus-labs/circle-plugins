// Where feed candidates come from: dsh's web search (`ctx.web.search`, DeepSeek's search API in
// Circle) for each topic in USER.md, with Google News RSS when the search is not set up or fails;
// and the preview picture of a picked article (its og:image).

const PER_TOPIC = 6
const MAX_CANDIDATES = 48
const MAX_AGE_MS = 10 * 86_400_000
const PAGE_LIMIT = 768 * 1024
const IMAGE_LIMIT = 3 * 1024 * 1024
const USER_AGENT = 'Mozilla/5.0 (compatible; CircleFeeds/0.1)'
const TRACKING = /^(utm_\w+|fbclid|gclid|mc_cid|mc_eid|ref|ref_src|spm|from|share_token)$/i

export class SearchFailed extends Error {}

/** A link's identity for de-duplication: no scheme, www, tracking parameters, fragment or trailing slash (like the gateway's). */
export function urlKey(raw) {
  try {
    const url = new URL(raw)
    for (const key of [...url.searchParams.keys()]) if (TRACKING.test(key)) url.searchParams.delete(key)
    const query = url.searchParams.toString()
    return `${url.hostname.replace(/^www\./, '').toLowerCase()}${url.pathname.replace(/\/+$/, '')}${query ? `?${query}` : ''}`
  } catch {
    return raw
  }
}

function published(value) {
  if (value === undefined || value === null || value === '') return undefined
  const ms = typeof value === 'number' ? value : Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

/** Results from dsh's web search for one query. */
async function webSearch(web, query, signal) {
  const result = await web.search({ query, maxResults: PER_TOPIC }, signal)
  return (result?.sources ?? [])
    .filter(s => typeof s?.url === 'string' && /^https?:/i.test(s.url))
    .map(s => ({
      url: s.url,
      title: (s.title ?? '').trim(),
      snippet: (s.summary ?? s.snippet ?? '').trim(),
      source: s.siteName ?? s.source ?? hostname(s.url),
      publishedAt: published(s.publishedAt ?? s.published ?? s.date),
    }))
}

const decode = text =>
  text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&')
const stripTags = html => decode(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
const tag = (xml, name) => new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(xml)?.[1]

/** Google News RSS for one query, past week, in Chinese or English by the query's script. */
async function newsRss(http, query, signal) {
  const chinese = /[㐀-鿿]/.test(query)
  const params = new URLSearchParams({ q: `${query} when:7d`, ...(chinese ? { hl: 'zh-CN', gl: 'CN', ceid: 'CN:zh-Hans' } : { hl: 'en-SG', gl: 'SG', ceid: 'SG:en' }) })
  const res = await http(`https://news.google.com/rss/search?${params}`, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(15_000)]) })
  if (!res.ok) throw new Error(`Google News answered HTTP ${res.status}`)
  const xml = await res.text()
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, PER_TOPIC).map(([, item]) => {
    const source = stripTags(tag(item, 'source') ?? '')
    let title = stripTags(tag(item, 'title') ?? '')
    if (source && title.endsWith(` - ${source}`)) title = title.slice(0, -(source.length + 3))
    const description = stripTags(tag(item, 'description') ?? '')
    return {
      url: decode(tag(item, 'link') ?? '').trim(),
      title,
      snippet: description && description !== title ? description : '',
      source: source || 'Google News',
      publishedAt: published(tag(item, 'pubDate')),
    }
  })
}

function hostname(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return undefined
  }
}

/**
 * Candidates for the feed across the topics: new links only (not in `known`), not older than ten
 * days when the date is known, interleaved across topics so one topic cannot fill the list.
 * Throws SearchFailed when no topic could be searched at all.
 */
export async function gatherCandidates({ web, http, topics, known = new Set(), now = Date.now(), signal, log = () => {} }) {
  const canSearch = typeof web?.search === 'function'
  let failures = 0
  let lastError
  const perTopic = await Promise.all(
    topics.map(async ({ topic, query }) => {
      let results
      if (canSearch) {
        try {
          results = await webSearch(web, query, signal)
        } catch (error) {
          if (signal?.aborted) throw error
          log(`web search for "${query}" failed (${error.message}); trying Google News`)
          lastError = error
        }
      }
      if (!results?.length) {
        try {
          results = await newsRss(http, query, signal)
        } catch (error) {
          if (signal?.aborted) throw error
          log(`Google News for "${query}" failed (${error.message})`)
          lastError = error
          failures += 1
          return []
        }
      }
      return results.map(r => ({ ...r, topic }))
    }),
  )
  if (topics.length && failures === topics.length) throw new SearchFailed(lastError?.message ?? 'no search source answered')

  const seen = new Set(known)
  const lists = perTopic.map(list =>
    list.filter(c => {
      const key = urlKey(c.url)
      if (!c.title || seen.has(key)) return false
      if (c.publishedAt && (now - c.publishedAt > MAX_AGE_MS || c.publishedAt > now + 86_400_000)) return false
      seen.add(key)
      return true
    }),
  )
  const out = []
  for (let i = 0; out.length < MAX_CANDIDATES && lists.some(l => l.length > i); i++) {
    for (const list of lists) if (list[i] && out.length < MAX_CANDIDATES) out.push(list[i])
  }
  return out
}

/** Reads a response body up to `limit` bytes; undefined when it is bigger. */
async function readLimited(res, limit) {
  const declared = Number(res.headers.get('content-length'))
  if (declared > limit) return undefined
  const reader = res.body?.getReader()
  if (!reader) return undefined
  const chunks = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => {})
      return undefined
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

/** The page's preview picture (og:image or twitter:image), resolved against the page. */
export function previewImageUrl(html, pageUrl) {
  const absolute = value => {
    try {
      const url = new URL(decode(String(value).trim()), pageUrl)
      return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined
    } catch {
      return undefined
    }
  }
  const fromMeta = metaImage(html, absolute)
  if (fromMeta) return fromMeta
  // <link rel="image_src">, then an image in the page's JSON-LD (schema.org NewsArticle and the like).
  for (const [link] of html.matchAll(/<link\b[^>]*>/gi)) {
    if (!/\brel\s*=\s*["']?image_src\b/i.test(link)) continue
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(link)
    const url = href && absolute(href[1] ?? href[2] ?? '')
    if (url) return url
  }
  for (const [, json] of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const match = /"image"\s*:\s*(?:\[\s*)?(?:\{[^}]*?"url"\s*:\s*)?"([^"]+)"/.exec(json)
    const url = match && absolute(match[1].replace(/\\\//g, '/'))
    if (url) return url
  }
  // Last, the first sizeable picture in the article body.
  const body = /<article\b[\s\S]*?<\/article>/i.exec(html)?.[0] ?? html
  for (const [img] of body.matchAll(/<img\b[^>]*>/gi)) {
    const width = Number(/\bwidth\s*=\s*["']?(\d+)/i.exec(img)?.[1] ?? 0)
    if (width && width < 300) continue
    if (!width && !/<article\b/i.test(body)) continue
    const src = /\b(?:data-src|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(img)
    const value = src?.[1] ?? src?.[2] ?? ''
    if (!value || value.startsWith('data:') || /\.svg(\?|$)|logo|icon|avatar|sprite|pixel/i.test(value)) continue
    const url = absolute(value)
    if (url) return url
  }
  return undefined
}

function metaImage(html, absolute) {
  for (const [meta] of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attr = name => new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(meta)
    const key = attr('property') ?? attr('name')
    const keyValue = (key?.[1] ?? key?.[2] ?? '').toLowerCase()
    if (!['og:image', 'og:image:url', 'og:image:secure_url', 'twitter:image', 'twitter:image:src'].includes(keyValue)) continue
    const content = attr('content')
    const url = absolute(content?.[1] ?? content?.[2] ?? '')
    if (url) return url
  }
  return undefined
}

/** Fetches an article's preview picture: bytes (PNG/JPEG/GIF/WebP, up to 3 MB), or undefined. Never throws. */
export async function fetchPreviewImage(http, pageUrl, signal) {
  try {
    if (hostname(pageUrl) === 'news.google.com') return undefined // a redirect page, no picture of its own
    const timeout = () => AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(12_000)])
    const page = await http(pageUrl, { headers: { 'user-agent': USER_AGENT, accept: 'text/html' }, redirect: 'follow', signal: timeout() })
    if (!page.ok || !/html/i.test(page.headers.get('content-type') ?? '')) return undefined
    const html = await readLimited(page, PAGE_LIMIT)
    const src = html && previewImageUrl(html.toString('utf8'), page.url || pageUrl)
    if (!src) return undefined
    const image = await http(src, { headers: { 'user-agent': USER_AGENT, accept: 'image/*' }, redirect: 'follow', signal: timeout() })
    if (!image.ok || !/^image\/(png|jpe?g|gif|webp)/i.test(image.headers.get('content-type') ?? '')) return undefined
    const bytes = await readLimited(image, IMAGE_LIMIT)
    return bytes && bytes.byteLength > 1024 ? new Uint8Array(bytes) : undefined // skip tracking pixels and tiny icons
  } catch {
    return undefined
  }
}
