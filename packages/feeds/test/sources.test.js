// Feeds the user subscribes to, near-duplicate stories, and what the user reads.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bareTitle, dedupeCandidates, sameStory } from '../lib/dedupe.js'
import { digestNote, localDay, localHour } from '../lib/digest.js'
import { readingSignals } from '../lib/pick.js'
import { keepSubscriptions, profileSubscriptions, profileTopics } from '../lib/profile.js'
import { gatherCandidates, parseFeed, SearchFailed, subscriptionFeed } from '../lib/sources.js'

const NOW = Date.parse('2026-12-04T09:00:00+08:00')
const DAY = 86_400_000

test('RSS 2.0, RSS 1.0 and Atom entries', () => {
  const rss = parseFeed(
    '<rss><channel><title>Simon Willison</title><item><title>Notes &amp; links</title><link>https://s.example/1</link><pubDate>Thu, 03 Dec 2026 10:00:00 GMT</pubDate><description><![CDATA[<p>Hello <b>there</b></p>]]></description></item>' +
      '<item><title>No link</title></item></channel></rss>',
  )
  assert.deepEqual(rss, [{ url: 'https://s.example/1', title: 'Notes & links', snippet: 'Hello there', source: 'Simon Willison', publishedAt: Date.parse('2026-12-03T10:00:00Z') }])
  const atom = parseFeed(
    '<feed><title>r/LocalLLaMA</title><entry><title>Qwen 4</title><link rel="replies" href="https://r.example/c"/><link rel="alternate" href="https://r.example/p"/><published>2026-12-04T00:00:00Z</published><summary>tl;dr</summary></entry></feed>',
  )
  assert.equal(atom[0].url, 'https://r.example/p')
  assert.equal(atom[0].source, 'r/LocalLLaMA')
  assert.equal(atom[0].snippet, 'tl;dr')
  const rdf = parseFeed('<rdf:RDF><channel><title>arXiv cs.CL</title></channel><item rdf:about="x"><title>A paper</title><link>https://arxiv.org/abs/1</link><dc:date>2026-12-04</dc:date></item></rdf:RDF>')
  assert.equal(rdf[0].publishedAt, Date.parse('2026-12-04'))
})

test('subscription lines in USER.md', () => {
  assert.equal(subscriptionFeed('r/LocalLLaMA').url, 'https://www.reddit.com/r/LocalLLaMA/top/.rss?t=day')
  assert.equal(subscriptionFeed('arxiv:cs.CL').url, 'https://rss.arxiv.org/rss/cs.CL')
  assert.equal(subscriptionFeed('youtube:UCbfYPyITQ-7l4upoX8nvctg').url, 'https://www.youtube.com/feeds/videos.xml?channel_id=UCbfYPyITQ-7l4upoX8nvctg')
  assert.equal(subscriptionFeed('https://a.example/feed.xml').name, 'a.example')
  assert.equal(subscriptionFeed('Hacker News'), undefined)
  const profile = '## 关注的话题\n- AI — ai news\n\n## 订阅\n- r/LocalLLaMA\n- **arxiv:cs.CL** — NLP 论文\n- <https://a.example/feed.xml> — A\n- 随便看看\n\n## 不感兴趣\n- 体育'
  assert.deepEqual(
    profileSubscriptions(profile).map(s => [s.name, s.topic]),
    [
      ['r/LocalLLaMA', 'r/LocalLLaMA'],
      ['arXiv cs.CL', 'NLP 论文'],
      ['a.example', 'A'],
    ],
  )
  assert.deepEqual(profileTopics(profile), [{ topic: 'AI', query: 'ai news' }]) // subscriptions are not topics
  // The rewrite keeps the user's 订阅 as written, wherever the model put it or if it dropped it.
  const rewritten = '# USER.md\n\n## 关注的话题\n- AI — ai\n\n## 订阅\n- r/other\n\n## 不感兴趣\n- 体育'
  assert.match(keepSubscriptions(rewritten, profile), /## 订阅\n- r\/LocalLLaMA\n- \*\*arxiv:cs\.CL\*\* — NLP 论文\n- <https:\/\/a\.example\/feed\.xml> — A\n- 随便看看\n\n## 不感兴趣/)
  assert.doesNotMatch(keepSubscriptions(rewritten, profile), /r\/other/)
  assert.match(keepSubscriptions('# USER.md\n\n## 不感兴趣\n- 体育', profile), /## 订阅\n- r\/LocalLLaMA[\s\S]*\n\n## 不感兴趣/)
})

test('candidates from subscriptions; only when every source fails is it a failure', async () => {
  const feed = '<rss><channel><title>Blog</title><item><title>Post</title><link>https://b.example/p</link><pubDate>Thu, 03 Dec 2026 10:00:00 GMT</pubDate></item></channel></rss>'
  const http = async url => (url.startsWith('https://b.example/') ? new Response(feed) : new Response('no', { status: 503 }))
  const subscriptions = [{ name: 'Blog', url: 'https://b.example/feed', topic: '博客' }]
  const out = await gatherCandidates({ http, topics: [{ topic: 'AI', query: 'ai' }], subscriptions, now: NOW })
  assert.deepEqual(
    out.map(c => [c.title, c.topic, c.subscribed]),
    [['Post', '博客', true]],
  )
  await assert.rejects(gatherCandidates({ http: async () => new Response('no', { status: 503 }), topics: [{ topic: 'AI', query: 'ai' }], subscriptions, now: NOW }), SearchFailed)
  // A past day (the evaluation): Google News is asked for that window, and entries outside it are dropped.
  const asked = []
  const news = async url => {
    asked.push(new URL(url).searchParams.get('q'))
    return new Response('<rss><item><title>Old - X</title><link>https://n.example/1</link><pubDate>Mon, 30 Nov 2026 10:00:00 GMT</pubDate></item><item><title>Then - X</title><link>https://n.example/2</link><pubDate>Wed, 02 Dec 2026 10:00:00 GMT</pubDate></item></rss>')
  }
  const past = await gatherCandidates({ http: news, topics: [{ topic: 'AI', query: 'ai' }], window: { after: '2026-12-02', before: '2026-12-03' }, now: NOW })
  assert.deepEqual(asked, ['ai after:2026-12-02 before:2026-12-03'])
  assert.deepEqual(
    past.map(c => c.title),
    ['Then - X'],
  )
})

test('the same story from several outlets is merged; one already shown is dropped', () => {
  assert.equal(bareTitle('GPT-6: what we know | Reuters'), 'GPT-6: what we know')
  assert.equal(sameStory('DeepSeek 发布 V4 模型，推理能力大幅提升', 'DeepSeek发布V4模型 推理能力提升明显'), true)
  assert.equal(sameStory('Apple unveils new iPad Pro', 'Apple unveils new MacBook Pro'), false)
  const { candidates, repeats, merged } = dedupeCandidates(
    [
      { title: 'OpenAI releases GPT-6 with new reasoning mode', source: 'The Verge', snippet: '' },
      { title: 'OpenAI Releases GPT-6 With New Reasoning Mode - Reuters', source: 'Reuters', snippet: 'Text' },
      { title: 'Nvidia tops $6 trillion in market value', source: 'CNBC' },
      { title: 'Singapore budget 2027 announced today in parliament', source: 'ST' },
    ],
    ['Nvidia tops $6 trillion in market value - Bloomberg'],
  )
  assert.equal(repeats, 1)
  assert.equal(merged, 1)
  assert.deepEqual(
    candidates.map(c => [c.source, c.alsoIn, c.snippet]),
    [
      ['The Verge', ['Reuters'], 'Text'],
      ['ST', undefined, undefined],
    ],
  )
})

test('what the user reads: opens count from the first opened item; a day unopened is a skip', () => {
  const item = (id, topic, hoursAgo, extra = {}) => ({ id, kind: 'news', title: id, topic, createdAt: NOW - hoursAgo * 3600_000, liked: false, ...extra })
  const recent = [
    item('fresh', 'AI', 2), // too new to count as skipped
    item('read1', 'AI', 30, { openedAt: NOW - 20 * 3600_000 }),
    item('skip1', '加密', 30),
    item('skip2', '加密', 40),
    item('liked', '加密', 40, { liked: true }),
    item('hidden', '加密', 40, { hidden: true }),
    item('read2', 'AI', 50, { openedAt: NOW - 40 * 3600_000 }),
    item('before', '加密', 90), // before opens were reported: not a skip
    { id: 'note', kind: 'note', title: 'note', createdAt: NOW - 30 * 3600_000 },
  ]
  const s = readingSignals(recent, NOW)
  assert.deepEqual(
    s.opened.map(r => r.id),
    ['read1', 'read2'],
  )
  assert.deepEqual(
    s.skipped.map(r => r.id),
    ['skip1', 'skip2'],
  )
  assert.deepEqual(s.topics, [
    { topic: 'AI', shown: 2, read: 2 },
    { topic: '加密', shown: 3, read: 1 },
  ])
  assert.deepEqual(readingSignals([item('a', 'AI', 50)], NOW), { opened: [], skipped: [], topics: [] })
})

test('digest day, hour and note text', () => {
  assert.equal(localDay(Date.parse('2026-12-03T17:00:00Z'), 'Asia/Singapore'), '2026-12-04')
  assert.equal(localHour(Date.parse('2026-12-03T23:30:00Z'), 'Asia/Singapore'), 7)
  const note = digestNote([{ title: 'A', topic: 'AI', why: 'w' }, { title: 'B', follows: 0 }], [{ title: 'Y1' }, { title: 'Y2' }], '2026-12-08')
  assert.equal(note.title, '今日 Top 2 · 12月8日')
  assert.equal(note.summary, '1.【新】A（AI） — w\n2.【跟进昨天第 1 条】B\n\n和昨天比：1 条新故事，1 条是昨天的后续；昨天的「Y2」等 1 条今天没有新进展。')
  assert.equal(DAY, 86_400_000)
})
