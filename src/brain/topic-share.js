// Topic share for the "hot nodes" working set.
//
// Twelve rows where eight are the same conversation replayed from different
// turns is not twelve memories; it is one memory wearing twelve hats. Salience
// and recency cannot fix that, because all eight genuinely are salient and
// recent. What is missing is a cap on how many seats one line of thought may
// hold.
//
// The grouping has to work without a model call and without a hardcoded list of
// themes: themes change faster than any list I could write. Two labels are
// treated as the same topic when they share enough rare surface tokens, which
// for Chinese means shared bigrams and for English means shared words. This
// over-groups occasionally (two unrelated sentences about 脑图 land together),
// and that is the right failure direction: a wrong merge costs one row, a wrong
// split costs the diversity the list exists for.

export const DEFAULT_TOPIC_BUDGET = 4

// Function words. Bigrams made only of these carry no topic and would merge
// every pair of sentences in the graph.
const PARTICLE = new Set('的了是我你他她它们在有和就都不也很吗呢吧啊着过把被让给对从到与及这那个些么什'.split(''))
const EN_STOP = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'you', 'are', 'was', 'not', 'have', 'can',
  'all', 'out', 'from', 'one', 'its', 'his', 'her', 'our', 'has', 'had', 'but', 'who',
  'how', 'what', 'when', 'which', 'some', 'then', 'than', 'them', 'they', 'will',
  'would', 'could', 'should', 'about', 'into', 'over', 'more', 'most', 'only', 'also',
  'just', 'like', 'make', 'made', 'use', 'used', 'get', 'got', 'see', 'saw', 'say',
  'said', 'does', 'done', 'being', 'been', 'because', 'after', 'before', 'while',
  'where', 'why', 'same', 'other', 'each', 'every', 'very', 'much', 'many', 'such',
  'own', 'too', 'off', 'down', 'nor', 'yet', 'per', 'via', 'does', 'did',
])

export function topicTokens(text) {
  const raw = String(text ?? '')
  const tokens = new Set()
  const lower = raw.toLowerCase()
  for (const word of lower.match(/[a-z0-9_-]{3,}/g) ?? []) {
    if (EN_STOP.has(word)) continue
    tokens.add(word)
  }
  // Chinese has no spaces, so consecutive character pairs stand in for words.
  // A pair that is nothing but particles ("的我") says nothing about a topic.
  for (const run of raw.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    for (let i = 0; i + 1 < run.length; i += 1) {
      const a = run[i]
      const b = run[i + 1]
      if (PARTICLE.has(a) && PARTICLE.has(b)) continue
      tokens.add(a + b)
    }
  }
  return tokens
}

export function sameTopic(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return false
  let shared = 0
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  for (const token of small) {
    if (large.has(token)) shared += 1
    if (shared >= 3) break
  }
  if (shared >= 3) return true
  return shared >= 2 && shared / small.size >= 0.25
}

// Greedy online grouping. The first member of a group is its representative and
// is never rewritten, so a chain of loosely related labels cannot slowly pull
// the whole graph into one group.
export function createTopicLimiter(budget = DEFAULT_TOPIC_BUDGET) {
  const limit = Number.isFinite(budget) && budget >= 1 ? Math.floor(budget) : DEFAULT_TOPIC_BUDGET
  const groups = []
  return {
    // true when this row may take a seat, and records it as taken.
    allow(text) {
      const tokens = topicTokens(text)
      if (tokens.size === 0) return true
      for (const group of groups) {
        if (!sameTopic(group.keys, tokens)) continue
        if (group.count >= limit) return false
        group.count += 1
        return true
      }
      groups.push({ keys: tokens, count: 1 })
      return true
    },
    get groups() {
      return groups.map((g) => ({ size: g.keys.size, count: g.count }))
    },
  }
}
