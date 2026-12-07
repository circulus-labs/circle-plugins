// Near-duplicate stories: the same news from several outlets, or again a day later under a new
// link. Links are already de-duplicated (urlKey); this compares titles. Words for Latin script,
// pairs of characters (bigrams) for Chinese, then the share of tokens two titles have in common.
// Cheap and predictable, so it runs before the model sees the candidates; the model is also told
// to skip repeats, which catches the rephrased ones this misses.

const STOP = new Set(
  'a an the of to in on for and or with from by at as is are was were be been its it this that these those new how why what when who after over into vs via says said will can could may about than more most just now here there your you our we they their his her has have had not no up out off'.split(
    ' ',
  ),
)

/** A title without the outlet's name some sources append ("… - The Verge", "… | Reuters", "…_新浪财经"). */
export function bareTitle(title) {
  return String(title ?? '')
    .normalize('NFKC')
    .replace(/\s+(?:[-|–—]|::)\s+[^-|–—]{2,40}$/, '')
    .replace(/\s*[_|｜]\s*[^_|｜]{2,20}$/, '')
    .trim()
}

/** A title's tokens: lower-case words (no stop words, a plural "s" dropped) and Chinese bigrams. */
export function titleTokens(title) {
  const text = bareTitle(title).toLowerCase()
  const tokens = new Set()
  for (const raw of text.match(/[a-z0-9][a-z0-9.+#-]*/g) ?? []) {
    let word = raw.replace(/[.+#-]+$/, '')
    if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) word = word.slice(0, -1)
    if (word.length >= 2 && !STOP.has(word)) tokens.add(word)
  }
  for (const run of text.match(/[㐀-鿿]+/g) ?? []) {
    if (run.length === 1) tokens.add(run)
    for (let i = 0; i + 1 < run.length; i++) tokens.add(run.slice(i, i + 2))
  }
  return tokens
}

const tokensOf = value => (value instanceof Set ? value : titleTokens(value))

/** Whether two titles (or token sets) tell the same story. */
export function sameStory(a, b) {
  const x = tokensOf(a)
  const y = tokensOf(b)
  const smaller = Math.min(x.size, y.size)
  if (smaller === 0) return false
  let shared = 0
  for (const token of x) if (y.has(token)) shared += 1
  const jaccard = shared / (x.size + y.size - shared)
  // Short titles differ by one word that matters ("new iPad Pro" / "new MacBook Pro"): near-equal only.
  if (smaller < 5) return jaccard >= 0.75
  return jaccard >= 0.55 || shared / smaller >= 0.8
}

/**
 * Drops candidates that repeat a story already shown (`shownTitles`: the original titles of items
 * posted before) and merges candidates that tell the same story: the first one stays, with
 * `alsoIn` listing the other outlets (several outlets covering a story is a sign it matters).
 * Answers `{ candidates, repeats, merged }`.
 */
export function dedupeCandidates(candidates, shownTitles = []) {
  const shown = shownTitles.map(titleTokens)
  const kept = []
  let repeats = 0
  let merged = 0
  for (const candidate of candidates) {
    const tokens = titleTokens(candidate.title)
    if (shown.some(s => sameStory(tokens, s))) {
      repeats += 1
      continue
    }
    const same = kept.find(k => sameStory(tokens, k.tokens))
    if (same) {
      merged += 1
      const outlet = candidate.source ?? candidate.url
      if (outlet && outlet !== same.candidate.source && !(same.candidate.alsoIn ?? []).includes(outlet)) same.candidate.alsoIn = [...(same.candidate.alsoIn ?? []), outlet]
      if (!same.candidate.snippet && candidate.snippet) same.candidate.snippet = candidate.snippet
      continue
    }
    kept.push({ candidate: { ...candidate }, tokens })
  }
  return { candidates: kept.map(k => k.candidate), repeats, merged }
}
