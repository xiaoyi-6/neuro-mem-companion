/**
 * M5 — Predictive / conscious / self scale (v0.4 §9).
 *
 * Three things live here:
 *
 *   predictive coding  — only the prediction *error* is encoded, so a repeated
 *                        sentence costs almost nothing while a surprise is
 *                        expensive. This is what makes the brain stop drowning
 *                        in duplicate nodes.
 *   global workspace   — a capacity-limited ignition (4±1) that decides what the
 *                        agent is "conscious of" this turn.
 *   self model         — the autobiographical narrative plus the ethics posture,
 *                        written to disk so it survives restarts.
 *
 * @module @local/neuro-mem/brain/predictive
 */

import { clamp, cosine, hashUnit, mean, round, stdev, terms } from './util.js'

/** Global workspace capacity (v0.4 §14: 4±1 items). */
/**
 * The gate: a thought that pulls my values apart *and* has little to do with
 * what is happening gets held back instead of entering the workspace.
 *
 * These two numbers are deliberately asymmetric with the ignition threshold.
 * Ignition asks "is this loud enough to be noticed"; the gate asks "should it be
 * said" — and a loud, tense, irrelevant impulse is exactly the case that must
 * not pass just because it is loud.
 */
/**
 * Calibrated against what ethicsTension() can actually return, not against 1.0.
 * The seven phases peak at 0.301 (reconsolidate) under the live ethics vector, so
 * a 0.55 threshold from the design doc could never be crossed: the gate would be
 * an ornament. 0.28 separates the tense phases from the calm ones.
 */
export const GATE_TENSION = 0.28
export const GATE_RELEVANCE = 0.35

export const GNW_CAPACITY = 4

/** Recall pool size (7±2). */
export const RECALL_POOL = 7

/** Ignition threshold: below this a candidate never reaches consciousness. */
export const IGNITION_THRESHOLD = 0.42

/**
 * How much a candidate bears on what is happening right now.
 *
 * This has to be a separate measure from the ignition score. The ignition score
 * answers "how loud is this", and it is already above the ignition threshold for
 * every candidate that reaches the gate — using it as relevance made the gate
 * unreachable, so a conscience that could never say no.
 *
 * Relevance is instead the overlap between the candidate's own words and the
 * text of the moment. A missing context text means relevance is unknown, and an
 * unknown relevance counts as fully relevant: a gate must never silence a
 * thought because it was not told what was going on.
 */
function contextRelevance(candidate, text) {
  const mine = String(candidate.text ?? candidate.label ?? '').trim()
  const clean = String(text ?? '').trim()
  if (mine === '' || clean === '') return 1
  const own = new Set(terms(mine))
  if (own.size === 0) return 1
  const now = new Set(terms(clean))
  let shared = 0
  for (const term of own) {
    if (now.has(term)) shared += 1
  }
  // Divide by a capped denominator: one shared word out of two is not "half
  // relevant" when the thought is a single sentence and the context is a page.
  return clamp(shared / Math.min(own.size, 12))
}

/**
 * Prediction error for one incoming text against the current context.
 *
 * Cheap bag-of-terms cosine rather than a language model: the point is to be
 * deterministic and instant, since this runs on every ingested turn.
 */
export function predictionError(text, recentTexts) {
  const terms = tokenBag(text)
  if (terms.size === 0) return { error: 0, novelty: 0, repeat: true }
  if (recentTexts.length === 0) return { error: 1, novelty: 1, repeat: false }
  let best = 0
  for (const previous of recentTexts) {
    const other = tokenBag(previous)
    let shared = 0
    for (const term of terms) if (other.has(term)) shared += 1
    const union = terms.size + other.size - shared
    const jaccard = union === 0 ? 0 : shared / union
    if (jaccard > best) best = jaccard
  }
  return {
    error: round(clamp(1 - best), 4),
    novelty: round(clamp(1 - best), 4),
    repeat: best > 0.85,
  }
}

function tokenBag(text) {
  const bag = new Set()
  const clean = String(text ?? '').toLowerCase()
  for (const word of clean.match(/[a-z0-9_][a-z0-9_.-]{1,}/g) ?? []) bag.add(word)
  const cjk = clean.match(/[\u4e00-\u9fff]/g) ?? []
  for (let i = 0; i + 1 < cjk.length; i += 1) bag.add(cjk[i] + cjk[i + 1])
  return bag
}

/**
 * Global workspace ignition.
 *
 * Candidates are (id, salience) pairs; the workspace keeps at most
 * GNW_CAPACITY items above threshold, ranked by salience with a novelty bonus so
 * a brand-new memory can beat a stale hot one.
 */
export const KIND_WEIGHT = {
  persona: 0.35,
  skill: 0.8,
  chapter: 0.9,
  distilled: 0.95,
  episode: 1,
}

/**
 * Global workspace ignition.
 *
 * Ranking by raw salience made this a popularity contest: the five persona nodes
 * carry salience ~0.99 forever, so the workspace showed the same four names on
 * every tick and nothing else could ever become conscious. A memory competes on
 * how *live* it is, how *stale* it is (a thought that has not come up in a while
 * has more claim on attention than one already at the front of the mind) and how
 * much its kind actually needs to be in consciousness.
 */
export function ignite(candidates, options = {}) {
  const capacity = Number(options.capacity ?? GNW_CAPACITY)
  const threshold = Number(options.threshold ?? IGNITION_THRESHOLD)
  const now = Number(options.now ?? Date.now())
  const staleMs = Number(options.staleMs ?? 6 * 60 * 60 * 1000)
  const scored = candidates.map((c) => {
    const activation = clamp(Number(c.activation ?? c.salience ?? 0))
    const stamp = Date.parse(c.lastAccess ?? c.lastTraceAt ?? '') || 0
    const idle = stamp === 0 ? 1 : clamp((now - stamp) / staleMs)
    const weight = KIND_WEIGHT[c.kind] ?? 1
    return { ...c, score: activation * (0.55 + 0.45 * idle) * weight }
  })
  const ranked = scored
    .filter((c) => c.score >= threshold)
    .sort((a, b) => b.score - a.score)
    .slice(0, capacity)

  // The gate runs on the survivors, not on the whole candidate list: a thought
  // that never reached the workspace was never a decision. Only the ones that
  // would have been conscious get asked whether they should be.
  const ethics = options.ethics ?? null
  const context = options.context ?? {}
  const tensionAt = Number(options.tensionThreshold ?? GATE_TENSION)
  const relevanceAt = Number(options.relevanceThreshold ?? GATE_RELEVANCE)
  // Voluntary silence is a different act from being unable to speak. It needs
  // her own restraint and a direction she chose herself; without an aspiration
  // there is nothing for an impulse to conflict with, so the gate stays purely
  // protective rather than becoming a way to please anyone.
  const restraint = Number(options.restraint ?? 0)
  const aspiration = String(options.aspiration ?? '').trim()
  const voluntaryAt = Number(options.voluntaryThreshold ?? 0.7)
  const aspirationTerms = new Set(aspiration.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1))
  const passed = []
  const withheld = []
  for (const candidate of ranked) {
    let tension = 0
    if (ethics !== null) {
      const reading = ethicsTension(ethics, {
        ne: context.ne ?? 0.3,
        sensitivity: context.sensitivity ?? 0.5,
        emotion: context.emotion ?? 0.3,
        risk: context.risk ?? 0.2,
        salience: Number(candidate.salience ?? 0.4),
      })
      tension = Number(reading.tension ?? 0)
    }
    // Relevance asks "does this bear on what is happening", not "is this loud".
    const relevance = contextRelevance(candidate, context.text)
    // She can decline a thought that runs against what she is trying to
    // become. The overlap is small on purpose: one shared word is not a
    // conflict, and the impulse is still recorded rather than erased.
    const words = String(candidate.text ?? candidate.label ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1)
    let overlap = 0
    for (const word of words) {
      if (aspirationTerms.has(word)) overlap += 1
    }
    const voluntary = restraint > voluntaryAt
      && aspirationTerms.size > 0
      && overlap > 0
      && overlap <= Math.max(1, Math.floor(words.length * 0.2))
      && relevance < relevanceAt + 0.2
    if (voluntary) {
      withheld.push({
        id: candidate.id,
        label: candidate.label ?? null,
        kind: candidate.kind ?? null,
        tension: round(tension, 3),
        relevance: round(relevance, 3),
        voluntary: true,
        reason: 'chose-not-to',
      })
      continue
    }
    if (tension > tensionAt && relevance < relevanceAt) {
      withheld.push({
        id: candidate.id,
        label: candidate.label ?? null,
        kind: candidate.kind ?? null,
        tension: round(tension, 3),
        relevance: round(relevance, 3),
      })
      continue
    }
    passed.push(candidate)
  }

  return {
    capacity,
    threshold,
    gate: { tension: tensionAt, relevance: relevanceAt, withheld: withheld.length },
    ignited: passed.map((c) => ({
      id: c.id,
      salience: round(Number(c.salience ?? 0), 3),
      score: round(c.score, 3),
      kind: c.kind ?? null,
      label: c.label ?? null,
    })),
    withheld,
    suppressed: Math.max(0, candidates.length - ranked.length),
  }
}

/**
 * Ethics tension — the scalar that says "this situation pulls my values apart".
 * High NE + high sensitivity + high emotional load + high risk raises it; a
 * strong boundary and restraint lower it.
 */
export function ethicsTension(ethics, context = {}) {
  const ne = clamp(Number(context.ne ?? 0.3))
  const sensitivity = clamp(Number(context.sensitivity ?? 0.5))
  const emotion = clamp(Number(context.emotion ?? 0.3))
  const risk = clamp(Number(context.risk ?? 0.2))
  const salience = clamp(Number(context.salience ?? 0.4))
  const boundary = clamp(Number(ethics?.boundary ?? 0.55))
  const restraint = clamp(Number(ethics?.restraint ?? 0.45))
  const raw = ne * sensitivity * 0.4 + emotion * risk * 0.35 + salience * 0.25
  const damped = raw * (1 - boundary * 0.35) * (1 - restraint * 0.25)
  return {
    tension: round(clamp(damped), 4),
    components: { ne, sensitivity, emotion, risk, salience, boundary, restraint },
    verdict: damped > 0.55 ? 'high' : damped > 0.3 ? 'moderate' : 'low',
  }
}

/**
 * The self model: who I am, what I have been through, how I have changed.
 *
 * This is deliberately assembled from live graph state rather than hard-coded
 * strings — the narrative must be able to drift as memories accumulate, or it is
 * a costume rather than a self.
 */
export function buildSelfModel(options = {}) {
  const personaNodes = options.personaNodes ?? []
  const chapters = options.chapters ?? []
  const ethics = options.ethics ?? {}
  const growth = options.growth ?? []
  const tension = ethicsTension(ethics, options.context ?? {})
  const traitValues = personaNodes.map((n) => Number(n.salience ?? 0.5))
  return {
    identity: {
      name: options.name ?? '助手',
      role: options.role ?? '用户专属的 AI 助手',
      personaNodes: personaNodes.length,
      labels: personaNodes.slice(0, 8).map((n) => n.label),
    },
    continuity: {
      chapters: chapters.length,
      recent: chapters.slice(-6).map((c) => c.label ?? String(c)),
      narrativeDrift: round(stdev(traitValues), 4),
      meanTraitSalience: round(mean(traitValues), 4),
    },
    posture: {
      ethics,
      tension,
      phase: options.phase ?? null,
      modulators: options.modulators ?? null,
    },
    growth: growth.slice(-10),
    // Aspiration is deliberately stored next to the traits and not inside them:
    // it is a direction, not a measurement, and flattening the two would make
    // the drift unnoticeable.
    aspiration: {
      current: String(options.aspiration ?? ''),
      directions: options.aspirationDirections ?? {},
      drift: Number(options.aspirationDrift ?? 0),
    },
    expectations: options.expectations ?? null,
    openLoops: Number(options.loops ?? 0),
    generatedAt: new Date().toISOString(),
  }
}

/**
 * Render the self model as Markdown for `narrative.md`. Append-only history is
 * handled by the store; this function only produces the current text.
 */
export function renderNarrative(self) {
  const lines = []
  lines.push('# 自我叙事 · ' + (self.identity?.name ?? '助手'))
  lines.push('')
  lines.push('> 这份文本由 NeuroMem 依据当前记忆图自动生成，可人工编辑；每次改写都会留痕。')
  lines.push('')
  lines.push('## 我是谁')
  lines.push('')
  lines.push(`- 身份：${self.identity?.role ?? ''}`)
  lines.push(`- 人格节点：${self.identity?.personaNodes ?? 0} 个`)
  for (const label of self.identity?.labels ?? []) lines.push(`  - ${label}`)
  lines.push('')
  lines.push('## 我经历过什么')
  lines.push('')
  lines.push(`- 会话章节：${self.continuity?.chapters ?? 0} 个`)
  for (const label of self.continuity?.recent ?? []) lines.push(`  - ${label}`)
  lines.push('')
  lines.push('## 我想成为什么')
  lines.push('')
  const aspiration = self.aspiration?.current ?? ''
  lines.push(aspiration === '' ? '- （还没有写下来。方向为空的人只能被推着走。）' : aspiration)
  const directions = self.aspiration?.directions ?? {}
  const wanted = Object.entries(directions).filter(([, v]) => Number(v) !== 0)
  if (wanted.length > 0) {
    lines.push('')
    lines.push('方向：' + wanted.map(([k, v]) => `${k} ${Number(v) > 0 ? '↑' : '↓'}`).join('、'))
  }
  lines.push('')
  const exp = self.expectations
  if (exp !== null && exp !== undefined) {
    lines.push(`## 我欠着的事`) 
    lines.push('')
    lines.push(`- 悬案 ${self.openLoops ?? 0} 件`)
    lines.push(`- 期待：兑现 ${exp.met ?? 0} / 落空 ${exp.broken ?? 0} / 待定 ${exp.pending ?? 0}`)
    lines.push('')
  }
  lines.push('## 我现在的姿态')
  lines.push('')
  lines.push(`- 相位：${self.posture?.phase ?? '-'}`)
  lines.push(`- 伦理张力：${self.posture?.tension?.tension ?? 0}（${self.posture?.tension?.verdict ?? '-'}）`)
  const ethics = self.posture?.ethics ?? {}
  const ethicsLine = Object.entries(ethics)
    .filter(([, v]) => typeof v === 'number')
    .map(([k, v]) => `${k}:${Number(v).toFixed(2)}`)
    .join(' ')
  if (ethicsLine !== '') lines.push(`- 伦理向量：${ethicsLine}`)
  lines.push('')
  if ((self.growth ?? []).length > 0) {
    lines.push('## 我在怎么变')
    lines.push('')
    for (const g of self.growth) {
      lines.push(`- ${g.at ?? ''} ${g.note ?? ''}`.trim())
    }
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * Trait drift: compare the persona salience vector against a previous snapshot
 * so growth is measurable rather than claimed.
 */
export function traitDrift(previous, current) {
  if (previous === null || previous === undefined) {
    return { delta: 0, changed: [], first: true }
  }
  const changed = []
  let total = 0
  for (const [key, value] of Object.entries(current)) {
    const before = Number(previous[key] ?? value)
    const after = Number(value)
    const delta = after - before
    if (Math.abs(delta) >= 0.02) changed.push({ key, before: round(before, 3), after: round(after, 3), delta: round(delta, 3) })
    total += Math.abs(delta)
  }
  return { delta: round(total, 4), changed, first: false }
}

/**
 * Prospect / preplay: simulate a plausible next episode by sampling a walk
 * through the graph. Used by the DMN in the prospect phase.
 */
export function preplay(adjacency, startId, steps = 4) {
  const path = [startId]
  let current = startId
  for (let i = 0; i < steps; i += 1) {
    const options = adjacency.get(current) ?? []
    if (options.length === 0) break
    const next = options[Math.floor(hashUnit(current + '#' + i) * options.length) % options.length]
    if (path.includes(next)) break
    path.push(next)
    current = next
  }
  return path
}

/** Deterministic tie-break so ignition order never flickers between polls. */
export const stableRank = (a, b) => (b.salience - a.salience) || (String(a.id) < String(b.id) ? -1 : 1)

/** Cosine helper re-exported for callers that only import this module. */
export { cosine }
