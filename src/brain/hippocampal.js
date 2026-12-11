/**
 * M1 — Microcircuit scale: the hippocampal trisynaptic loop (v0.4 §5).
 *
 *   EC-II ──► DG ──► CA3 ──► CA1
 *   EC-III ────────────────► CA1   (direct, item-based)
 *
 * DG performs pattern separation (sparse orthogonalisation), CA3 is an
 * autoassociative attractor that completes a partial cue, and CA1 is the
 * comparator that reports mismatch back to the cortex.
 *
 * Everything is computed on sparse distributed codes, so this scale never
 * touches the stored graph — it reads a node's text and returns codes/scores.
 *
 * @module @local/neuro-mem/brain/hippocampal
 */

import { clamp, cosine, hashUnit, normalize, semanticCode, sparseCode, topK, round } from './util.js'

/** Code dimensionality for the M1 layer (v0.4 §14: d=1024). */
export const CODE_DIMS = 1024

/** DG sparsity: 1–5 % of dimensions stay active (pattern separation). */
export const DG_SPARSITY = 0.03

/** Cortical sparsity is looser than DG by design. */
export const CORTEX_SPARSITY = 0.08

/** Attractor iterations before CA3 settles. */
export const ATTRACTOR_STEPS = 6

/** Oscillation bands, in Hz, as declared by v0.4 §5. */
export const BANDS = {
  theta: 6,
  slowGamma: [25, 50],
  fastGamma: [65, 140],
  sharpWaveRipple: [100, 200],
}

/** Encoding uses fast gamma, retrieval uses slow gamma. */
export function gammaBand(phase) {
  return phase === 'encode' ? BANDS.fastGamma : BANDS.slowGamma
}

/** Theta phase for a given wall-clock time, in [0,1). */
export function thetaPhase(atMs = Date.now()) {
  return (atMs / 1000) * BANDS.theta % 1
}

/**
 * EC layer II: turn text into a dense-ish entorhinal code.
 * Deterministic, so the same memory always maps back to the same code.
 */
export function entorhinalCode(text, dims = CODE_DIMS) {
  return normalize(semanticCode(text, dims))
}

/**
 * DG: aggressively sparse, near-orthogonal code. This is pattern separation.
 *
 * Sparsity is applied on top of the semantic code (keep the strongest k
 * projections) instead of hashing the whole string from scratch: DG must still
 * separate memories, but it must separate them along *meaning*, otherwise the
 * CA3 attractor has nothing real to complete.
 */
export function dentateCode(text, dims = CODE_DIMS) {
  const dense = semanticCode('dg|' + String(text), dims)
  const k = Math.max(8, Math.round(dims * DG_SPARSITY))
  const pairs = []
  for (let i = 0; i < dense.length; i += 1) if (dense[i] !== 0) pairs.push([i, dense[i]])
  const code = new Float64Array(dims)
  for (const pair of topK(pairs, k)) code[pair[0]] = dense[pair[0]]
  return normalize(code)
}

/** Overlap of two codes, 0..1. Two memories that collide here are confusable. */
export function separation(first, second) {
  return round(cosine(first, second), 4)
}

/**
 * CA3 autoassociative completion.
 *
 * A Hopfield-style settle on the sparse code: each iteration re-normalises and
 * sharpens the pattern, so a partial cue converges onto the nearest stored
 * attractor. Returns the completed code plus how many steps it needed.
 */
export function attractorComplete(cue, storedCodes, options = {}) {
  const steps = Number(options.steps ?? ATTRACTOR_STEPS)
  const gain = Number(options.gain ?? 1.6)
  let current = Float64Array.from(cue)
  let best = null
  for (let i = 0; i < steps; i += 1) {
    const mixed = new Float64Array(current.length)
    // Recurrent collateral pull toward every stored pattern weighted by overlap.
    for (const stored of storedCodes) {
      const overlap = cosine(current, stored)
      if (overlap <= 0.02) continue
      for (let d = 0; d < mixed.length; d += 1) mixed[d] += stored[d] * overlap
    }
    for (let d = 0; d < mixed.length; d += 1) {
      // Keep the cue itself in the mix so completion never drifts to a random
      // attractor when the cue is weak.
      mixed[d] = current[d] * 0.55 + mixed[d] * gain
      if (mixed[d] < 0) mixed[d] = 0
    }
    normalize(mixed)
    current = mixed
    if (best === null) best = current
    else {
      const drift = Math.abs(cosine(best, current) - 1)
      best = current
      if (drift < 1e-4) return { code: current, steps: i + 1, settled: true }
    }
  }
  return { code: current, steps, settled: false }
}

/**
 * CA1 comparator: how far the completed memory drifted from what the cue said.
 * `mismatch = 1 − cos(cue, completed)` is the prediction-error signal that the
 * cortex uses to decide whether to re-encode.
 */
export function comparator(cue, completed) {
  const similarity = clamp(cosine(cue, completed), -1, 1)
  return {
    similarity: round(similarity, 4),
    mismatch: round(1 - similarity, 4),
    novelty: round(clamp(1 - similarity), 4),
  }
}

/**
 * One full trisynaptic pass for a cue over the current memory pool.
 *
 * @param {string} cueText
 * @param {Array<{id:string,text:string}>} pool
 */
export function hippocampalPass(cueText, pool, options = {}) {
  const limit = Number(options.limit ?? 240)
  const cueEc = entorhinalCode(cueText)
  const cueDg = dentateCode(cueText)

  // Rank the pool by DG separation first — that is what the dentate gyrus is for.
  const scored = []
  for (const item of pool.slice(0, limit)) {
    const dg = dentateCode(item.text)
    const sep = cosine(cueDg, dg)
    if (sep > 0.0) scored.push({ item, dg, sep })
  }
  scored.sort((a, b) => b.sep - a.sep)
  const top = scored.slice(0, 12)
  const completed = attractorComplete(cueDg, top.map((t) => t.dg), options)
  const compared = comparator(cueDg, completed.code)

  return {
    cue: cueText.slice(0, 160),
    ec: { active: countActive(cueEc), dims: cueEc.length },
    dg: { active: countActive(cueDg), dims: cueDg.length, sparsity: DG_SPARSITY },
    candidates: top.map((t) => ({
      id: t.item.id,
      separation: round(t.sep, 4),
      label: String(t.item.text ?? '').slice(0, 90),
    })),
    attractor: { steps: completed.steps, settled: completed.settled },
    comparator: compared,
    thetaPhase: round(thetaPhase(), 3),
    gamma: gammaBand(options.phase ?? 'retrieve'),
  }
}

function countActive(code) {
  let n = 0
  for (const v of code) if (v > 0) n += 1
  return n
}

/**
 * Theta phase precession: a place cell fires earlier in the theta cycle as the
 * animal moves through its field. Used here to stagger replay ordering.
 */
export function phasePrecession(index, total, theta = BANDS.theta) {
  if (total <= 1) return 0
  const progress = index / (total - 1)
  const precess = (1 - progress) * 0.5
  return round(((progress * 0.5 + precess) % 1) * 1000 / theta, 3)
}

/** A tiny deterministic jitter helper so replay order never repeats exactly. */
export const jitter = (seed) => hashUnit(String(seed)) - 0.5
