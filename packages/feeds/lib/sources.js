// Where feed candidates come from: dsh's web search (`ctx.web.search`, DeepSeek's search API in
// Circle) for each topic in USER.md, with Google News RSS when the search is not set up or fails;
// the RSS/Atom feeds the user subscribed to in USER.md (## 订阅: subreddits, arXiv lists, YouTube
// channels, blogs); and the preview picture of a picked article (its og:image).

const PER_TOPIC = 6
const PER_FEED = 8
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

/**
 * Google News RSS for one query, in Chinese or English by the query's script: the past week, or
 * one window of days (`{ after, before }`, YYYY-MM-DD; the evaluation uses it to look at a past day).
 */
export async function newsRss(http, query, signal, window) {
  const chinese = /[㐀-鿿]/.test(query)
  const when = window ? `after:${window.after} before:${window.before}` : 'when:7d'
  const params = new URLSearchParams({ q: `${query} ${when}`, ...(chinese ? { hl: 'zh-CN', gl: 'CN', ceid: 'CN:zh-Hans' } : { hl: 'en-SG', gl: 'SG', ceid: 'SG:en' }) })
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

/** The entries of an RSS 2.0, RSS 1.0 (RDF) or Atom document, in the feed's order. */
export function parseFeed(xml, fallbackSource) {
  const head = xml.replace(/<(item|entry)\b[\s\S]*$/i, '')
  const feedTitle = stripTags(tag(head, 'title') ?? '') || fallbackSource
  return [...xml.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi)]
    .map(([, kind, body]) => {
      let url
      if (kind.toLowerCase() === 'entry') {
        const links = [...body.matchAll(/<link\b([^>]*)>/gi)].map(m => m[1])
        const link = links.find(a => /\brel\s*=\s*["']alternate["']/i.test(a)) ?? links.find(a => !/\brel\s*=/i.test(a)) ?? links[0]
        url = link && /\bhref\s*=\s*["']([^"']+)["']/i.exec(link)?.[1]
      } else {
        url = tag(body, 'link') ?? /<guid\b[^>]*isPermaLink\s*=\s*["']?true[^>]*>([^<]+)</i.exec(body)?.[1]
      }
      const title = stripTags(tag(body, 'title') ?? '')
      const text = stripTags(tag(body, 'description') ?? tag(body, 'summary') ?? tag(body, 'media:description') ?? tag(body, 'content') ?? '')
      return {
        url: decode(url ?? '').trim(),
        title,
        snippet: text && text !== title ? text.slice(0, 1200) : '',
        source: feedTitle,
        publishedAt: published(tag(body, 'pubDate') ?? tag(body, 'published') ?? tag(body, 'dc:date') ?? tag(body, 'updated')),
      }
    })
    .filter(entry => /^https?:/i.test(entry.url) && entry.title)
}

/**
 * The feed behind one 订阅 line: `r/<subreddit>` (the day's top posts), `arxiv:<list>` (e.g.
 * arxiv:cs.CL), `youtube:<channel id>`, or the link of any RSS or Atom feed. Undefined for anything else.
 */
export function subscriptionFeed(spec) {
  const value = String(spec ?? '').trim()
  let m
  if ((m = /^\/?r\/([A-Za-z0-9_]{2,21})\/?$/.exec(value))) return { url: `https://www.reddit.com/r/${m[1]}/top/.rss?t=day`, name: `r/${m[1]}` }
  if ((m = /^arxiv:\s*([a-z-]+(?:\.[A-Za-z-]+)?)$/i.exec(value))) return { url: `https://rss.arxiv.org/rss/${m[1]}`, name: `arXiv ${m[1]}` }
  if ((m = /^youtube:\s*(UC[\w-]{22})$/i.exec(value))) return { url: `https://www.youtube.com/feeds/videos.xml?channel_id=${m[1]}`, name: 'YouTube' }
  if (/^https?:\/\/\S+$/i.test(value)) return { url: value, name: hostname(value) ?? value }
  return undefined
}

/** One subscribed feed's newest entries. */
export async function fetchFeed(http, url, signal, fallbackSource) {
  const res = await http(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5' },
    redirect: 'follow',
    signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(15_000)]),
  })
  if (!res.ok) throw new Error(`${hostname(url) ?? url} answered HTTP ${res.status}`)
  const body = await readLimited(res, PAGE_LIMIT * 2)
  if (!body) throw new Error(`${hostname(url) ?? url} sent too much`)
  return parseFeed(body.toString('utf8'), fallbackSource).slice(0, PER_FEED)
}

function hostname(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return undefined
  }
}

/**
 * Candidates for the feed across the topics and the user's subscriptions: new links only (not in
 * `known`), not older than ten days when the date is known (or inside `window` when given),
 * interleaved across sources so one cannot fill the list. Throws SearchFailed when no topic and
 * no subscription could be read at all.
 */
export async function gatherCandidates({ web, http, topics, subscriptions = [], known = new Set(), now = Date.now(), window, signal, log = () => {} }) {
  const canSearch = typeof web?.search === 'function' && !window
  let failures = 0
  let lastError
  const fromFeeds = subscriptions.map(async ({ name, url, topic }) => {
    try {
      return (await fetchFeed(http, url, signal, name)).map(r => ({ ...r, topic: topic ?? name, subscribed: true }))
    } catch (error) {
      if (signal?.aborted) throw error
      log(`subscription ${name} failed (${error.message})`)
      lastError = error
      failures += 1
      return []
    }
  })
  const perTopic = await Promise.all([
    ...topics.map(async ({ topic, query }) => {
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
          results = await newsRss(http, query, signal, window)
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
    ...fromFeeds,
  ])
  const sources = topics.length + subscriptions.length
  if (sources && failures === sources) throw new SearchFailed(lastError?.message ?? 'no search source answered')
  const windowStart = window && Date.parse(`${window.after}T00:00:00Z`) - 86_400_000
  const windowEnd = window && Date.parse(`${window.before}T00:00:00Z`) + 86_400_000

  const seen = new Set(known)
  const lists = perTopic.map(list =>
    list.filter(c => {
      const key = urlKey(c.url)
      if (!c.title || seen.has(key)) return false
      if (c.publishedAt && window && (c.publishedAt < windowStart || c.publishedAt > windowEnd)) return false
      if (c.publishedAt && !window && (now - c.publishedAt > MAX_AGE_MS || c.publishedAt > now + 86_400_000)) return false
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
