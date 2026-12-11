import { createHash } from 'node:crypto'
import { redactSecrets } from './secret-guard.js'

/**
 * Shared primitives for the NeuroMem multi-scale mechanics stack (v0.4).
 *
 * Every module in `brain/` is a pure function or a class over plain data: no
 * file IO, no timers, no imports from the Host half. `brain/index.js` owns the
 * orchestration and hands each scale the same live graph, so scales can never
 * fight over the store.
 *
 * @module @local/neuro-mem/brain/util
 */

export const clamp = (v, lo = 0, hi = 1) => (v < lo ? lo : v > hi ? hi : v)
export const nowIso = () => new Date().toISOString()
export const TAU = Math.PI * 2

/** Deterministic 32-bit hash; the same text always yields the same unit value. */
export function hash32(text) {
  let h = 2166136261 >>> 0
  const s = String(text ?? '')
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return h >>> 0
}

/** Hash to [0,1). */
export const hashUnit = (text) => hash32(text) / 4294967296

/** Hash to an integer in [0, n). */
export const hashIndex = (text, n) => (n <= 0 ? 0 : hash32(text) % n)

/** Cosine similarity of two equal-length numeric arrays; 0 when either is empty. */
export function cosine(a, b) {
  const n = Math.min(a.length, b.length)
  if (n === 0) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < n; i += 1) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    dot += x * y
    na += x * x
    nb += y * y
  }
  if (na === 0 || nb === 0) return 0
  return dot / Math.sqrt(na * nb)
}

/** L2-normalise in place and return the same array. */
export function normalize(vec) {
  let sum = 0
  for (const v of vec) sum += v * v
  const len = Math.sqrt(sum)
  if (len === 0) return vec
  for (let i = 0; i < vec.length; i += 1) vec[i] /= len
  return vec
}

/** Top-k indices by value, descending. */
export function topK(entries, k) {
  return entries.slice().sort((a, b) => b[1] - a[1]).slice(0, k)
}

/** Mean of a numeric array; 0 for an empty array. */
export function mean(values) {
  if (values.length === 0) return 0
  let sum = 0
  for (const v of values) sum += v
  return sum / values.length
}

/** Population standard deviation. */
export function stdev(values) {
  if (values.length < 2) return 0
  const m = mean(values)
  let acc = 0
  for (const v of values) acc += (v - m) * (v - m)
  return Math.sqrt(acc / values.length)
}

/** Tokenise free text into lowercase content terms, keeping CJK bigrams. */
export function terms(text) {
  const clean = String(text ?? '').toLowerCase()
  const latin = clean.match(/[a-z0-9_][a-z0-9_.-]{1,}/g) ?? []
  const cjkChars = clean.match(/[\u4e00-\u9fff]/g) ?? []
  const bigrams = []
  for (let i = 0; i + 1 < cjkChars.length; i += 1) bigrams.push(cjkChars[i] + cjkChars[i + 1])
  return [...new Set([...latin, ...bigrams])]
}


/**
 * Normalise a label into a stable signature: volatile tokens (paths, cwds,
 * timestamps, uuids, ports, hashes) collapse to '#', so 250 identical
 * `输出 · ops_bash · [cwd:...]` lines share one signature. Used to cluster
 * duplicate hits and to aggregate repetitive tool outputs at ingest time.
 */
export function labelSignature(label) {
  const s = String(label ?? '')
  return s
    .toLowerCase()
    .replace(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/g, '#')
    .replace(/\d{4}-\d{2}-\d{2}[t ][\d:.z+-]*/g, '#')
    .replace(/[a-z]:[\\/][^\s\]\)"']+/g, '#')
    .replace(/cwd\s*[:=]\s*[^\]\)\s]+/g, '#')
    .replace(/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/g, '#')
    .replace(/:\\d{2,5}\b/g, '#')
    .replace(/[0-9a-f]{12,}/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Ordered adjacent bigram runs -> phrase strings for whole-phrase matching. */
export function phrases(text) {
  const clean = String(text ?? '').toLowerCase()
  const chars = clean.match(/[\u4e00-\u9fff]/g) ?? []
  if (chars.length < 2) return []
  const runs = []
  let start = 0
  for (let i = 1; i <= chars.length; i += 1) {
    const prev = chars[i - 1]
    const cur = chars[i]
    const prevC = clean.indexOf(prev)
    const curC = cur === undefined ? -1 : clean.indexOf(cur, prevC + prev.length)
    const adjacent = curC === prevC + prev.length
    if (i === chars.length || !adjacent) {
      if (i - start >= 2) runs.push(chars.slice(start, i).join(''))
      start = i
    }
  }
  return [...new Set(runs)]
}

/** idf = ln(1 + N / (1 + df)); df>60% of N -> idf ~ 0 (learned stopword). */
export function idf(df, total) {
  if (!Number.isFinite(df) || !Number.isFinite(total) || total <= 0) return 0
  return Math.log(1 + total / (1 + df))
}

/** Sparse distributed code: only a small fraction of dimensions stay on. */

export function sparseCode(text, dims, sparsity) {
  const code = new Float64Array(dims)
  const active = Math.max(1, Math.round(dims * clamp(sparsity, 0.005, 1)))
  const picked = new Set()
  let salt = 0
  while (picked.size < active && salt < active * 16) {
    const idx = hashIndex(String(text) + '#' + salt, dims)
    picked.add(idx)
    salt += 1
  }
  for (const idx of picked) code[idx] = 1
  return code
}

/**
 * Semantic distributed code.
 *
 * The old sparseCode hashed the *whole* string into a handful of dimensions,
 * so two sentences that meant the same thing shared almost nothing (measured
 * cosine ~0.03). This version hashes each *term* into its own small set of
 * signed projections and sums them -- the standard random-indexing trick:
 * texts that share words share dimensions, so cosine becomes a real semantic
 * measure instead of noise.
 */
export function semanticCode(text, dims = 1024, slots = 8) {
  const code = new Float64Array(dims)
  const tokens = terms(text)
  if (tokens.length === 0) return code
  const weight = 1 / Math.sqrt(tokens.length)
  for (const token of tokens) {
    for (let s = 0; s < slots; s += 1) {
      const key = token + '|' + s
      const idx = hashIndex(key, dims)
      const sign = (hash32(key + '#s') & 1) === 0 ? 1 : -1
      code[idx] += sign * weight
    }
  }
  return code
}

/**
 * Build the provenance stamp a memory carries.
 *
 * `ref` points at the untrimmed text (an ndjson beside the graph) and
 * `quote` keeps the first sentence that produced the node. Without this a
 * later session can only read the conclusion and has no way to check it
 * against what was actually said or run.
 */
export function evidenceStamp(text, ref = null, cap = 200) {
  const clean = String(text ?? '').trim()
  return { ref: ref === null ? null : String(ref), quote: clean.slice(0, cap) }
}

/** Linear interpolation. */
export const lerp = (a, b, t) => a + (b - a) * t

/** Exponential moving average. */
export const ema = (prev, next, alpha) => prev + (next - prev) * clamp(alpha, 0, 1)

/** Round to `digits` decimals without the float noise of toFixed. */
export const round = (v, digits = 3) => {
  const f = Math.pow(10, digits)
  return Math.round(v * f) / f
}

// --- moved from index.js (refactor batch 1): time / text helpers ---
/**
 * Local wall clock as a person reads it.
 *
 * The graph stores UTC because that is unambiguous, but the digest is read by
 * the model as a sentence about "now": 05:00Z is 13:00 in Shanghai, and a model
 * that only ever sees UTC greets people with 早上好 at one in the afternoon.
 * The timezone can be overridden with NEUROMEM_TZ.
 */
export const CLOCK_TZ = process.env.NEUROMEM_TZ || 'Asia/Shanghai'
export const localClock = (at = new Date()) => {
  try {
    const fmt = new Intl.DateTimeFormat('zh-CN', {
      timeZone: CLOCK_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      weekday: 'short',
    })
    const parts = {}
    for (const part of fmt.formatToParts(at)) parts[part.type] = part.value
    let hour = Number(parts.hour)
    if (!Number.isFinite(hour) || hour === 24) hour = 0
    const minute = String(parts.minute ?? '00').padStart(2, '0')
    const slot = hour < 5 ? '凌晨' : hour < 8 ? '早上' : hour < 11 ? '上午' : hour < 13 ? '中午' : hour < 18 ? '下午' : '晚上'
    const weekday = String(parts.weekday ?? '')
    return parts.year + '-' + parts.month + '-' + parts.day + ' ' + String(hour).padStart(2, '0') + ':' + minute + ' ' + slot + ' ' + weekday + ' (' + CLOCK_TZ + ')'
  } catch (error) {
    return at.toISOString()
  }
}

/** One-line headline out of arbitrary message text, for a node label. */
export function headline(text, cap = 120) {
  const raw = String(text ?? '')
  for (const line of raw.split('\n')) {
    const clean = line
      .replace(/^\s{0,3}#{1,6}\s*/, '')
      .replace(/^\s*[-*>]\s+/, '')
      .replace(/\s+/g, ' ')
      .trim()
    // Redact before the cut: a key split by the cap would still be a key.
    if (clean !== '') return redactSecrets(clean).slice(0, cap)
  }
  return ''
}

/** Pull the plain text out of a Message content block array. */
export function blockText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

/**
 * Pull the model's own reasoning out of a Message content block array.
 * `text` blocks are what was said; `reasoning` blocks are how it got there.
 * Keeping them separate is the whole point: the answer is a conclusion, the
 * reasoning is the route, and a later session that only has the conclusion can
 * repeat the decision but cannot re-derive or repair it.
 */
export function blockReasoning(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'reasoning' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

export function hashToUnit(text) {
  const h = createHash('sha256').update(text).digest()
  return h.readUInt32BE(0) / 0xffffffff
}
