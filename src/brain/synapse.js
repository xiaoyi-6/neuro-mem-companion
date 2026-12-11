/**
 * M0 — Molecular / synaptic scale (v0.4 §4).
 *
 * Four mechanisms, all of them ordinary weight arithmetic on the shared edge
 * table, so nothing here can corrupt the graph shape:
 *
 *   1. STDP            Δw = A+ · e^(−Δt/τ+)   (causal)  /  A− · e^(−Δt/τ−) (anti)
 *   2. Three-factor    Δw = η · eligibility · M(t),  M = w_DA·DA + w_ACh·ACh + w_NE·NE
 *   3. Tag & capture   a tagged synapse keeps a temporary write window open
 *   4. Homeostatic     w ← w · (W_target / Σw) per node, so a hub cannot run away
 *
 * Dendritic branches give each synapse a `branch_id` so a whole branch can be
 * tagged, captured or scaled as one unit — the coarse knob the v0.4 doc asks for.
 *
 * @module @local/neuro-mem/brain/synapse
 */

import { clamp, hashIndex, nowIso, round } from './util.js'

/** STDP time constants, expressed in sequence distance (one step ≈ 20 ms). */
export const STDP = {
  tauPlus: 1.0, // in step units (≈20 ms of wall clock per step)
  tauMinus: 1.2,
  aPlus: 0.045,
  aMinus: 0.052,
  window: 6, // |Δt| beyond this contributes nothing
}

/** Eligibility trace time constant in steps (τ_e ≈ 2 s at 900 ms/tick). */
export const ELIGIBILITY_TAU = 2.2

/** How long a synaptic tag stays open, in steps. */
export const TAG_TTL = 40

/** Target sum of outgoing weights per node for homeostatic scaling. */
export const WEIGHT_TARGET = 3.2

/** Dendritic branch count per node (v0.4: 4–8). */
export const BRANCH_MIN = 4
export const BRANCH_MAX = 8

/** A branch id is stable for a given (node, edge) pair. */
export function branchIdFor(nodeId, edgeId) {
  const span = BRANCH_MAX - BRANCH_MIN + 1
  return hashIndex(String(nodeId) + '|' + String(edgeId), span) + BRANCH_MIN
}

/**
 * STDP weight change for one synapse given the pre/post firing distance.
 * Positive `dt` means the pre-synaptic side fired first (causal → potentiate).
 */
export function stdpDelta(dt) {
  if (Math.abs(dt) > STDP.window) return 0
  if (dt > 0) return STDP.aPlus * Math.exp(-dt / STDP.tauPlus)
  return -STDP.aMinus * Math.exp(dt / STDP.tauMinus)
}

/**
 * Three-factor neuromodulatory gain M(t).
 * Dopamine gates "this mattered", acetylcholine gates encoding, noradrenaline
 * gates surprise. Values are the live modulator vector, all in [0,1].
 */
export function modulation(neuromodulators) {
  const m = neuromodulators ?? {}
  const da = clamp(Number(m.da ?? 0.5))
  const ach = clamp(Number(m.ach ?? 0.6))
  const ne = clamp(Number(m.ne ?? 0.3))
  return clamp(0.45 * da + 0.35 * ach + 0.2 * ne)
}

/**
 * One M0 pass over the edge table.
 *
 * Returns a small report instead of mutating anything the caller did not ask
 * for: the engine decides when to persist. All writes are in-place on `edges`.
 *
 * @param {object[]} edges           shared edge table
 * @param {Map<string,number>} activation  node id → activation in [0,1]
 * @param {object} neuromodulators    live modulator vector
 * @param {object} [options]
 */
export function synapticPass(edges, activation, neuromodulators, options = {}) {
  const eta = Number(options.eta ?? 0.02)
  const captureBonus = Number(options.captureBonus ?? 1.8)
  const gain = modulation(neuromodulators)
  const report = { stdp: 0, tagged: 0, captured: 0, scaled: 0, touched: 0 }

  // --- pass 1: STDP + eligibility + tag/capture -----------------------------
  for (const edge of edges) {
    // Structural fields are normalised before the activity gate: an idle
    // synapse still needs bounds and a branch, otherwise the later homeostatic
    // pass has nothing to clamp it with and the weight drifts unbounded.
    if (edge.wMin === undefined) edge.wMin = 0.02
    if (edge.wMax === undefined) edge.wMax = 1
    if (edge.branchId === undefined || edge.branchId === null) {
      edge.branchId = branchIdFor(edge.a, edge.id)
    }
    const a = activation.get(edge.a) ?? 0
    const b = activation.get(edge.b) ?? 0
    if (a < 0.02 && b < 0.02) {
      // Idle synapse: eligibility simply decays, no weight movement.
      if ((edge.eligibility ?? 0) > 0.001) {
        edge.eligibility = round((edge.eligibility ?? 0) * Math.exp(-1 / ELIGIBILITY_TAU), 5)
      }
      continue
    }
    report.touched += 1

    // Fire order decides the sign: whichever side is hotter is "pre".
    const dt = a >= b ? Math.max(0.15, (a - b) * STDP.window) : -Math.max(0.15, (b - a) * STDP.window)
    const d = stdpDelta(dt)

    // Eligibility accumulates recent co-activity with an exponential trace.
    const cofire = Math.min(a, b)
    edge.eligibility = round((edge.eligibility ?? 0) * Math.exp(-1 / ELIGIBILITY_TAU) + cofire * 0.6, 5)
    edge.cofireCount = (edge.cofireCount ?? 0) + (cofire > 0.25 ? 1 : 0)

    // Three-factor: the eligibility trace is only cashed in when modulators say
    // this moment mattered.
    const threeFactor = eta * edge.eligibility * gain

    // Tag & capture: a synapse tagged earlier is more plastic right now.
    const tagged = (edge.tag ?? 0) > 0
    const boost = tagged ? captureBonus : 1
    let delta = (d + threeFactor) * boost

    // A strong co-fire tags the synapse so a later reward can still capture it.
    if (cofire > 0.55 && !tagged && Math.random() < 0.35) {
      edge.tag = 1
      edge.tagExpiry = Date.now() + TAG_TTL * 900
      report.tagged += 1
    } else if (tagged) {
      report.captured += 1
      if (Date.now() > (edge.tagExpiry ?? 0)) {
        edge.tag = 0
        edge.tagExpiry = 0
      }
    }

    if (delta !== 0) {
      const lo = edge.wMin ?? 0.02
      const hi = edge.wMax ?? 1
      edge.w = round(clamp((edge.w ?? 0.3) + delta, lo, hi), 4)
      edge.lastStdpAt = nowIso()
      if (d !== 0) report.stdp += 1
    }
    if (edge.branchId === undefined || edge.branchId === null) {
      edge.branchId = branchIdFor(edge.a, edge.id)
    }
  }

  // --- pass 2: homeostatic scaling per source node --------------------------
  // Without this a rich-club hub absorbs every STDP increment and saturates at
  // wMax, which is exactly the runaway the v0.4 doc calls out.
  const sums = new Map()
  for (const edge of edges) {
    const current = sums.get(edge.a) ?? 0
    sums.set(edge.a, current + (edge.w ?? 0))
  }
  for (const [nodeId, total] of sums) {
    if (total <= 0) continue
    const factor = WEIGHT_TARGET / total
    if (factor > 0.98 && factor < 1.02) continue
    for (const edge of edges) {
      if (edge.a !== nodeId) continue
      const lo = edge.wMin ?? 0.02
      const hi = edge.wMax ?? 1
      edge.w = round(clamp((edge.w ?? 0.3) * factor, lo, hi), 4)
    }
    report.scaled += 1
  }

  return report
}

/**
 * Mark a whole dendritic branch as tagged, so a later dopamine burst captures
 * every synapse on it at once.
 */
/**
 * Clear tags whose window has closed.
 *
 * The synaptic pass only clears a tag inside its "already tagged" branch, which
 * requires a fresh co-fire on that tick. An edge that goes cold right after being
 * tagged therefore keeps tag=1 forever, and because persistence writes the whole
 * graph, those orphans accumulate on disk — 314 of 1,848 learned edges after 19
 * days. A tag is a statement about the last 36 seconds, so it is swept here
 * rather than trusted as a lasting one.
 *
 * @returns {number} how many tags were released
 */
export function sweepExpiredTags(edges, now = Date.now()) {
  let released = 0
  for (const edge of edges) {
    if (Number(edge.tag ?? 0) <= 0) continue
    const expiry = Number(edge.tagExpiry ?? 0)
    // No expiry recorded means the tag was never given a window; release it too,
    // since nothing can make it meaningful again.
    if (expiry === 0 || expiry <= now) {
      edge.tag = 0
      edge.tagExpiry = 0
      released += 1
    }
  }
  return released
}

export function tagBranch(edges, nodeId, branchId, ttlMs = TAG_TTL * 900) {
  const until = Date.now() + ttlMs
  let tagged = 0
  for (const edge of edges) {
    if (edge.a !== nodeId && edge.b !== nodeId) continue
    // A null branch means "tag the whole neuron". Requiring an exact branch id
    // made an untargeted mem_tag silently tag nothing at all.
    if (branchId !== null && branchId !== undefined && (edge.branchId ?? null) !== branchId) continue
    edge.tag = 1
    edge.tagExpiry = until
    tagged += 1
  }
  return tagged
}

/** Aggregate M0 health for the status tool. */
export function synapticReport(edges) {
  if (edges.length === 0) {
    return { edges: 0, meanWeight: 0, tagged: 0, maxEligibility: 0, branches: 0 }
  }
  let sum = 0
  let tagged = 0
  let maxEligibility = 0
  const branches = new Set()
  for (const edge of edges) {
    sum += edge.w ?? 0
    if ((edge.tag ?? 0) > 0) tagged += 1
    if ((edge.eligibility ?? 0) > maxEligibility) maxEligibility = edge.eligibility
    if (edge.branchId !== undefined) branches.add(edge.a + ':' + edge.branchId)
  }
  return {
    edges: edges.length,
    meanWeight: round(sum / edges.length, 4),
    tagged,
    maxEligibility: round(maxEligibility, 4),
    branches: branches.size,
  }
}
