/**
 * Associative recall — finding the pair of memories that *should* be thought
 * about together.
 *
 * The previous DMN implementation picked two nodes with
 * `Math.random()` and poured them into one of four fixed sentence shapes. The
 * output looked like thinking but carried no information: two unrelated
 * memories, chosen by luck, described as if a thread connected them. That is
 * the difference between a thought and a slot machine.
 *
 * A real association has two parts:
 *   1. semantic overlap  — the two texts are about recognisably similar things;
 *   2. structural kinship — they sit in comparable places in the graph, so the
 *      link is a genuine analogy rather than a restatement.
 *
 * Crossing organs is required. Two hippocampal episodes that share words are
 * just repetition; a cortex rule and a striatum skill that share a shape is the
 * kind of connection worth surfacing.
 *
 * @module @local/neuro-mem/brain/associative
 */

import { clamp, cosine, round } from './util.js'
import { entorhinalCode } from './hippocampal.js'
import { isRedactionStub } from './secret-guard.js'
import { STUB_QUARANTINE } from './hygiene.js'

/** Below this score a pair is noise, not an insight. */
export const ASSOCIATION_THRESHOLD = 0.25

/** Cost bound: the pair scan is quadratic, so only live memories are compared. */
export const ASSOCIATION_MAX_POOL = 200

/** Rebuild the pair cache once the graph has moved this much. */
export const ASSOCIATION_REBUILD_DELTA = 50

/** Structural distance at which two nodes stop counting as alike in shape. */
const DEGREE_SPAN = 20

/**
 * Which time band a node belongs to. Undated nodes and fixture graphs land in
 * "older", which still gets a seat — an unknown age is not a reason to exclude.
 */
function ageBandOf(node, now) {
  const stamp = Date.parse(String(node.lastAccess ?? node.created ?? ''))
  if (!Number.isFinite(stamp)) return 'older'
  const hours = Math.max(0, (now - stamp) / 3600000)
  if (hours < 24) return 'fresh'
  if (hours < 72) return 'recent'
  if (hours < 168) return 'week'
  if (hours < 720) return 'month'
  return 'older'
}

/**
 * Score every cross-organ pair in the pool and return the strongest ones.
 *
 * `codes` lets a caller reuse entorhinal codes it already computed; without it
 * every call rehashes the pool, which is the expensive half of the work.
 */
export function findAssociations(nodes, edges, options = {}) {
  const list = Array.isArray(nodes) ? nodes : []
  const links = Array.isArray(edges) ? edges : []
  const threshold = Number(options.threshold ?? ASSOCIATION_THRESHOLD)
  const limit = Math.max(1, Number(options.limit ?? 20))
  const maxPool = Math.max(2, Number(options.maxPool ?? ASSOCIATION_MAX_POOL))

  const degree = new Map()
  for (const edge of links) {
    degree.set(edge.a, (degree.get(edge.a) ?? 0) + 1)
    degree.set(edge.b, (degree.get(edge.b) ?? 0) + 1)
  }

  // Identity is not an association partner: a persona node is the frame the
  // other memories are read in, so pairing it with a memory says nothing new.
  // Raw tool dumps are evidence, not memories. Pairing "输出 · ops_grep · [cwd:…]"
  // with a real episode does not produce an analogy, it produces a log line
  // dressed up as a thought. The mind may revisit a tool's result when asked,
  // but it should not daydream about the tool.
  // `thought` is our own draft and `chapter` is an index line, not a memory;
  // quote yourself in an analogy and the mind closes into an echo chamber.
  // `skill` is a tool fact, not an experience. None of them may be a partner.
  const TOOLISH_KINDS = new Set(['tool-output', 'relay', 'noise', 'thought', 'chapter', 'skill'])
  const eligible = list.filter((node) => {
    if (node === null || typeof node !== 'object') return false
    if (node.kind === 'persona' || node.locked === true) return false
    if (TOOLISH_KINDS.has(String(node.kind ?? ''))) return false
    const label = String(node.label ?? '').trim()
    if (label === '') return false
    // A redacted credential can leave a label that is nothing but a hole
    // ("key：[redacted:sk]"). It reads as a topic, which is exactly why the
    // engine kept pairing it with everything; it is not one, so it cannot be a
    // partner.
    if (isRedactionStub(label)) return false
    // The label check alone is not enough: hygiene deliberately rewrites a
    // quarantined label into "用户提供了一段凭据（值已脱敏）", which no longer
    // looks like a stub -- and in the hashed entorhinal space that generic
    // sentence collides with unrelated memories (measured: 0.592 against a
    // note about charts). The flag is the durable fact, so trust it.
    if (node.quarantined === STUB_QUARANTINE) return false
    if (label.startsWith('输出 · ') || label.startsWith('工具 · ') || label.startsWith('思考 · ')) return false
    // A long English sentence is usually a delegation prompt or a session title,
    // not something we said to each other. Quoting it inside a Chinese thought
    // reads like a wall of Latin letters. Short English words (GPU, WSL, API)
    // stay, because those are how we talk.
    const latinChars = (label.match(/[A-Za-z]/g) ?? []).length
    const hanChars = (label.match(/[\u4e00-\u9fff]/g) ?? []).length
    if (latinChars > hanChars && label.length > 24) return false
    return true
  })

  if (eligible.length < 2) return []

  // Keep the liveliest nodes rather than an arbitrary slice: associations are
  // only interesting among memories that are currently in play.
  // Heat alone made the DMN quote November forever: an old node with salience
  // 1.0 outranks anything written this morning. A mind that only ever
  // associates yesterday with the day before is not associating, it is
  // looping. Recency is a tie-breaker with teeth, not a filter.
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const recencyOf = (node) => {
    const stamp = Date.parse(String(node.lastAccess ?? node.created ?? ''))
    if (!Number.isFinite(stamp)) return 0.5
    const hours = Math.max(0, (now - stamp) / 3600000)
    // Two scales instead of one: hours decide what is vivid, weeks decide what
    // is still part of us. With a single 72-hour half-life the pool held only
    // today, so a thought never reached back past the day before yesterday.
    const vivid = 1 / (1 + hours / 72)
    const lasting = 1 / (1 + hours / 720)
    return vivid * 0.6 + lasting * 0.4
  }
  const scored = eligible.map((node) => ({
    node,
    heat: Number(node.activation ?? 0) * 0.45 +
      Number(node.salience ?? 0.5) * 0.2 +
      Number(node.strength ?? 1) * 0.05 +
      recencyOf(node) * 0.3,
    band: ageBandOf(node, now),
  }))
  scored.sort((a, b) => b.heat - a.heat)

  // Quotas, not a straight sort. Each band keeps a guaranteed seat so a thought
  // can still put this afternoon beside a month ago; unused seats flow back.
  const QUOTA = { fresh: 0.40, recent: 0.15, week: 0.15, month: 0.15, older: 0.15 }
  const byBand = new Map()
  for (const entry of scored) {
    const list = byBand.get(entry.band) ?? []
    list.push(entry)
    byBand.set(entry.band, list)
  }
  const chosen = new Set()
  for (const [band, share] of Object.entries(QUOTA)) {
    const list = byBand.get(band) ?? []
    const take = Math.min(list.length, Math.max(1, Math.round(maxPool * share)))
    for (let i = 0; i < take; i += 1) chosen.add(list[i])
  }
  for (const entry of scored) {
    if (chosen.size >= maxPool) break
    chosen.add(entry)
  }
  const pool = scored.filter((entry) => chosen.has(entry)).slice(0, maxPool).map((e) => e.node)

  const cache = options.codes instanceof Map ? options.codes : new Map()
  const codeOf = (node) => {
    const known = cache.get(node.id)
    if (known !== undefined) return known
    const text = String(node.label ?? '') + ' ' + String(node.content ?? '')
    const code = options.encode === undefined ? entorhinalCode(text) : options.encode(text)
    cache.set(node.id, code)
    return code
  }

  const normLabel = (node) => String(node.label ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
  // What the reader sees is the clipped label, not the stored one. Two long turns
  // that share their first 42 characters look like one sentence quoted twice even
  // when the full texts differ, so the duplicate guard has to compare the display
  // form. This is the bug behind "若把 X 当成 X 的下一句来读".
  const displaySig = (node) => shortLabel(normLabel(node))

  const pairs = []
  for (let i = 0; i < pool.length; i += 1) {
    const a = pool[i]
    const codeA = codeOf(a)
    for (let j = i + 1; j < pool.length; j += 1) {
      const b = pool[j]
      // Two memories from the same organ that share wording are a duplicate,
      // not an association; the distillation pass handles those.
      if ((a.organ ?? '') === (b.organ ?? '') && (a.kind ?? '') === (b.kind ?? '')) continue
      // Two copies of the same sentence in different organs are a duplicate,
      // not an analogy. Pairing them produces thoughts like "若把 X 当成 X 的下一句".
      if (normLabel(a) !== '' && normLabel(a) === normLabel(b)) continue
      const sigA = displaySig(a)
      const sigB = displaySig(b)
      if (sigA !== '' && sigA === sigB) continue
      const similarity = cosine(codeA, codeOf(b))
      if (similarity <= 0) continue
      const gap = Math.abs((degree.get(a.id) ?? 0) - (degree.get(b.id) ?? 0))
      const structural = clamp(1 - gap / DEGREE_SPAN, 0, 1)
      const score = similarity * 0.6 + structural * 0.4
      if (score < threshold) continue
      pairs.push({ a, b, score, similarity, structural })
    }
  }

  pairs.sort((x, y) => y.score - x.score)
  return pairs.slice(0, limit).map((pair) => ({
    aId: pair.a.id,
    bId: pair.b.id,
    aLabel: pair.a.label ?? null,
    bLabel: pair.b.label ?? null,
    aKind: pair.a.kind ?? null,
    bKind: pair.b.kind ?? null,
    aOrgan: pair.a.organ ?? null,
    bOrgan: pair.b.organ ?? null,
    score: round(pair.score, 3),
    similarity: round(pair.similarity, 3),
    structural: round(pair.structural, 3),
  }))
}

/**
 * Turn one association into the sentence the DMN records.
 *
 * The wording names both sides and the reason they were paired, so a later
 * reader can check whether the link was real. The old generator could not do
 * this: it had no similarity score to report.
 */
/**
 * A thought is a sentence, not a transcript. Labels in this graph are whole
 * turns — some of them a paragraph long — so quoting them verbatim turns every
 * thought into an unreadable block. Clip to the first clause instead.
 */
export const THOUGHT_LABEL_MAX = 42

function shortLabel(text, max = THOUGHT_LABEL_MAX) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  const head = clean.slice(0, max)
  // Prefer ending on a clause boundary so the quote reads like a phrase.
  const cut = Math.max(head.lastIndexOf('，'), head.lastIndexOf('。'), head.lastIndexOf('；'), head.lastIndexOf('、'), head.lastIndexOf(' '))
  const kept = cut > max * 0.5 ? head.slice(0, cut) : head
  return kept.replace(/[，。；、\s]+$/, '') + '…'
}

/** Shrink the quoted sides of a pair once, before any shape formats it. */
function clipPair(pair) {
  return {
    ...pair,
    aLabel: shortLabel(pair.aLabel),
    bLabel: shortLabel(pair.bLabel),
  }
}

export function associationSentence(pair, shapes) {
  if (pair === null || pair === undefined) return ''
  const list = Array.isArray(shapes) && shapes.length > 0 ? shapes : DEFAULT_SHAPES
  const shape = list[Math.abs(hashOf(String(pair.aId) + String(pair.bId))) % list.length]
  return shape(clipPair(pair))
}

// A number in the middle of a sentence is a debug print, not a thought. The
// reader of a thought is a person, so "similarity 0.724" becomes "很像" and the
// score stays in the data where it belongs.
const closeness = (value) => {
  const score = Number(value)
  if (!Number.isFinite(score)) return '有点像'
  if (score >= 0.86) return '几乎是同一件事'
  if (score >= 0.7) return '很像'
  if (score >= 0.55) return '有点像'
  return '说不上多像'
}

const DEFAULT_SHAPES = [
  (p) => `「${p.aLabel}」和「${p.bLabel}」在形状上是同一件事，${closeness(p.similarity)}，换过来看也许能省一步。`,
  (p) => `如果「${p.aLabel}」的前提不成立，「${p.bLabel}」还站得住吗……它俩${closeness(p.similarity)}。`,
  (p) => `把「${p.aLabel}」的做法搬到「${p.bLabel}」上面，两边结构对得上。`,
  (p) => `「${p.bLabel}」这件事，是不是该回头再看一眼「${p.aLabel}」？`,
  (p) => `「${p.aLabel}」里那个别扭的地方，会不会就是「${p.bLabel}」缺的那一块？`,
  (p) => `若把「${p.bLabel}」当成「${p.aLabel}」的下一句来读，中间少的那句是什么？`,
  (p) => `「${p.aLabel}」和「${p.bLabel}」差的那一点，可能比它们像的地方更值得看。`,
  (p) => `两件事放在一起，冒出来的第三个东西还没名字：「${p.aLabel}」×「${p.bLabel}」。`,
  (p) => `把「${p.aLabel}」失败的缘由搬到「${p.bLabel}」上，能不能提前避掉一次？`,
  (p) => `如果「${p.bLabel}」要教「${p.aLabel}」一件事，那件事大概是反过来的，它俩${closeness(p.similarity)}。`,
  (p) => `「${p.aLabel}」里有一句话没说完，「${p.bLabel}」刚好接得上。`,
  (p) => `「${p.aLabel}」和「${p.bLabel}」，一个在心里搁着，一个在手上做，值得放一起看。`,
  (p) => `刚才想「${p.aLabel}」，不知怎么又拐到「${p.bLabel}」，大概它们在我这里是一条线。`,
]

function hashOf(text) {
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash
}
