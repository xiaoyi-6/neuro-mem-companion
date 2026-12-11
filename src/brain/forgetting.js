/**
 * Active forgetting and sleep distillation (v0.4 §8.4 / §7.4).
 *
 * Two rules make this safe:
 *
 *   1. Nothing is ever deleted from disk. "Forgetting" lowers a node's strength
 *      and salience and drops it out of recall — the record stays.
 *   2. Distillation only *merges*: a cluster of near-duplicate episodes collapses
 *      into one distilled node that keeps a pointer list to every original. The
 *      originals are marked `distilledInto`, never removed.
 *
 * @module @local/neuro-mem/brain/forgetting
 */

import { clamp, cosine, mean, round, terms } from './util.js'
import { isProtectedNode } from './ledger.js'

/** Strength below which a node stops being recallable. */
export const FORGET_FLOOR = 0.08

/** Salience below which a node may be distilled away. */
export const DISTILL_FLOOR = 0.22

/** Minimum cluster size before distillation is worth doing. */
export const DISTILL_MIN_CLUSTER = 3

/** How similar two episodes must be to be considered duplicates. */
export const DISTILL_SIMILARITY = 0.82

/**
 * Three-state lifecycle (v0.4 §12).
 *
 * Nothing is ever deleted. A memory that stops being useful sinks to `dormant`
 * and then `deep`; it keeps its text, its edges and its place in the graph. The
 * only thing that changes is whether recall will hand it back without a fight.
 *
 * The gap between DORMANT_STRENGTH (sink) and WAKE_FLOOR (float) is deliberate:
 * hysteresis stops a node sitting on the boundary from flapping between states
 * on every pass.
 */
export const LIFECYCLE = {
  DORMANT_STRENGTH: 0.16,
  DORMANT_IDLE_MS: 6 * 3600 * 1000,
  DEEP_IDLE_MS: 30 * 24 * 3600 * 1000,
  WAKE_FLOOR: 0.45,
}

/** A cue must score at least this much to wake a dormant / deep memory. */
export const WAKE_SCORE_DORMANT = 1.6
export const WAKE_SCORE_DEEP = 3.2

/** How many active neighbours (activation >= 0.5) it takes to wake a node. */
export const WAKE_NEIGHBOURS = 2

/** Strength is never allowed to reach zero: the record must stay readable. */
export const STRENGTH_FLOOR = 0.02

/** Read the lifecycle, treating "never set" as active. */
export function lifecycleOf(node) {
  if (node.lifecycle === 'dormant' || node.lifecycle === 'deep') return node.lifecycle
  return 'active'
}

/** Sink a node. Reversible, and the reason is recorded so the graph explains itself. */
export function sinkNode(node, now = Date.now(), reason = 'low-strength') {
  if (node.locked === true) return false
  if (node.kind === 'persona' || node.kind === 'skill') return false
  if (lifecycleOf(node) !== 'active') return false
  node.lifecycle = 'dormant'
  node.dormantAt = new Date(now).toISOString()
  node.dormantReason = reason
  return true
}

/** Float a node back up. `strength` is raised to the floor so it can be recalled. */
export function wakeNode(node, now = Date.now(), reason = 'manual') {
  if (node === null || node === undefined) return false
  const before = lifecycleOf(node)
  node.lifecycle = 'active'
  node.strength = round(Math.max(Number(node.strength ?? 0), LIFECYCLE.WAKE_FLOOR), 4)
  node.wakeCount = Number(node.wakeCount ?? 0) + 1
  node.lastWakeAt = new Date(now).toISOString()
  node.wakeReason = reason
  node.lastAccess = new Date(now).toISOString()
  delete node.deepAt
  return before !== 'active'
}

/** Wake on a strong cue. Returns true when the node actually changed state. */
export function wakeByCue(node, score, now = Date.now()) {
  const state = lifecycleOf(node)
  if (state === 'active') return false
  const threshold = state === 'deep' ? WAKE_SCORE_DEEP : WAKE_SCORE_DORMANT
  if (Number(score ?? 0) < threshold) return false
  return wakeNode(node, now, 'cue')
}

/** Wake when enough active neighbours are firing. */
export function wakeByNeighbours(node, activeNeighbours, now = Date.now()) {
  const state = lifecycleOf(node)
  if (state === 'active') return false
  if (Number(activeNeighbours ?? 0) < WAKE_NEIGHBOURS) return false
  return wakeNode(node, now, 'neighbour')
}

/** Dormant long enough and never woken: promote to deep sleep. */
export function deepen(node, now = Date.now()) {
  if (lifecycleOf(node) !== 'dormant') return false
  if (Number(node.wakeCount ?? 0) > 0) return false
  const since = Date.parse(node.dormantAt ?? '')
  if (!Number.isFinite(since)) return false
  if (now - since < LIFECYCLE.DEEP_IDLE_MS) return false
  node.lifecycle = 'deep'
  node.deepAt = new Date(now).toISOString()
  return true
}

/**
 * Active forgetting pass.
 *
 * Applies the phase's forget rate to every node's strength, with a protection
 * rule: persona and skill nodes are never forgotten, and a node that has been
 * recalled recently gets a grace period. This is the "self-destruct lock" from
 * v0.4 §1 — the brain may forget experiences, never its identity.
 */
export function activeForgetting(nodes, options = {}) {
  const rate = Number(options.rate ?? 0.03)
  const now = Number(options.now ?? Date.now())
  const graceMs = Number(options.graceMs ?? 86400000)
  const protectedKinds = options.protectedKinds ?? ['persona', 'skill']
  const report = { touched: 0, faded: 0, forgotten: 0, sunk: 0, deepened: 0, protectedCount: 0 }
  for (const node of nodes) {
    // Rules the user set and promises she made are never touched by forgetting.
    // Losing them silently would be a kind of lying: a promise that fades on its
    // own is indistinguishable from one that was broken.
    if (protectedKinds.includes(node.kind) || isProtectedNode(node)) {
      report.protectedCount += 1
      continue
    }
    // Deep-sleep promotion runs even for nodes the grace period protects: a node
    // that has been dormant for a month should not be kept awake by one old
    // access timestamp.
    if (deepen(node, now)) report.deepened += 1
    const lastAccess = Date.parse(node.lastAccess ?? node.created ?? new Date(now).toISOString())
    const recent = Number.isFinite(lastAccess) && now - lastAccess < graceMs
    const strength = Number(node.strength ?? 1)
    if (recent && strength > FORGET_FLOOR * 2) continue
    const next = clamp(strength * (1 - rate), STRENGTH_FLOOR, 1)
    if (Math.abs(next - strength) < 1e-5) continue
    node.strength = round(next, 4)
    report.touched += 1
    if (next <= LIFECYCLE.DORMANT_STRENGTH) {
      // Sink, never delete. The old implementation wrote `forgotten = true` here,
      // which dropped the node out of every surface for good — that is deletion
      // wearing a different name, and it breaks the "nothing is destroyed" rule.
      if (sinkNode(node, now, 'low-strength')) {
        report.sunk += 1
        if (typeof options.onFade === 'function') options.onFade(node)
      }
    } else if (next < strength) {
      report.faded += 1
    }
  }
  return report
}

/** An awake memory: what ignition, distillation and recall-without-friction see. */
export function isRecallable(node) {
  if (node.forgotten === true) return false
  if (Number(node.strength ?? 1) < FORGET_FLOOR) return false
  if (node.distilledInto !== undefined && node.distilledInto !== null) return false
  if (lifecycleOf(node) !== 'active') return false
  return true
}

/**
 * A memory that still exists and can be searched, awake or not.
 *
 * Search must reach dormant nodes, otherwise sinking a memory would make it
 * unfindable and the user could never bring it back by naming it.
 */
export function isSearchable(node) {
  if (node.distilledInto !== undefined && node.distilledInto !== null) return false
  if (Number(node.strength ?? 1) < STRENGTH_FLOOR) return false
  return true
}

/** Term-frequency bag for similarity, shared by the distiller. */
function bag(text) {
  const counts = new Map()
  for (const term of terms(text)) counts.set(term, (counts.get(term) ?? 0) + 1)
  return counts
}

/** Jaccard similarity over term bags. */
function similarity(a, b) {
  const A = bag(a)
  const B = bag(b)
  if (A.size === 0 || B.size === 0) return 0
  let shared = 0
  for (const [term, count] of A) {
    const other = B.get(term) ?? 0
    shared += Math.min(count, other)
  }
  const total = Math.max(A.size, B.size)
  return total === 0 ? 0 : shared / total
}

/**
 * Group near-duplicate episodes.
 *
 * Greedy single-pass clustering on term similarity: the first item seeds a
 * cluster, every later item joins the first cluster it is similar enough to.
 * O(n·k) with k clusters, which is fine because this only runs in the offline
 * phase and only over low-salience episodes.
 */
export function findDuplicateClusters(nodes, options = {}) {
  const threshold = Number(options.threshold ?? DISTILL_SIMILARITY)
  const minCluster = Number(options.minCluster ?? DISTILL_MIN_CLUSTER)
  // The distiller only ever looks at plain episodes: a promise collapsed into a
  // summary would read as "something was said" instead of "something is owed".
  const candidates = nodes.filter(
    (n) => n.kind === 'episode'
      && isRecallable(n)
      && !isProtectedNode(n)
      && Number(n.salience ?? 0.5) <= Number(options.maxSalience ?? 0.62),
  )
  const clusters = []
  const assigned = new Set()
  for (const node of candidates) {
    if (assigned.has(node.id)) continue
    const text = String(node.content ?? node.label ?? '')
    const members = [node]
    for (const other of candidates) {
      if (other.id === node.id || assigned.has(other.id)) continue
      const sim = similarity(text, String(other.content ?? other.label ?? ''))
      if (sim >= threshold) members.push(other)
    }
    if (members.length < minCluster) continue
    for (const m of members) assigned.add(m.id)
    clusters.push(members)
  }
  return clusters
}

/**
 * Sleep distillation: collapse each duplicate cluster into one distilled node.
 *
 * Returns the distilled nodes to be added by the caller (this module never
 * mutates the graph's node list itself, so the caller keeps one write path).
 */
export function distill(nodes, clusters, options = {}) {
  const organ = options.organ ?? 'cortex'
  const created = []
  for (const members of clusters) {
    const labels = members.map((m) => String(m.label ?? '')).filter((l) => l !== '')
    // 结论优先：最显著的那条排回放首行，其余作支撑，而不是按入库顺序堆砌。
    const bySalience = [...members].sort((a, b) => Number(b.salience ?? 0.5) - Number(a.salience ?? 0.5))
    const contents = bySalience.map((m) => String(m.content ?? '')).filter((c) => c !== '')
    const salience = clamp(mean(members.map((m) => Number(m.salience ?? 0.5))) + 0.12, 0, 1)
    // 02 §3 CLS compressed replay keeps the emotional signature, not just the words.
    // Iteration #2: a distilled node carries the mean valence/arousal of what it
    // absorbed, so the compressed replay still knows "how this felt".
    const finiteVals = (arr) => arr.filter((v) => Number.isFinite(v))
    const vMembers = finiteVals(members.map((m) => Number(m.valence)))
    const aMembers = finiteVals(members.map((m) => Number(m.arousal)))
    const valence = vMembers.length > 0 ? round(mean(vMembers), 4) : undefined
    const arousal = aMembers.length > 0 ? round(mean(aMembers), 4) : undefined
    const node = {
      id: 'd_' + Math.random().toString(36).slice(2, 12),
      label: '蒸馏 · ' + (labels[0] ?? '重复记忆').slice(0, 60),
      kind: 'distilled',
      organ,
      content: [
        '由 ' + members.length + ' 条重复记忆蒸馏而成：',
        ...contents.slice(0, 8).map((c) => '- ' + c.slice(0, 160)),
      ].join('\n').slice(0, 2400),
      tags: ['distilled', 'sleep'],
      lifecycle: 'active',
      salience: round(salience, 4),
      valence,
      arousal,
      strength: 1,
      stability: 2,
      traceCount: 0,
      sources: members.map((m) => m.id),
      created: new Date().toISOString(),
      lastAccess: new Date().toISOString(),
    }
    created.push({ node, members })
  }
  return created
}

/**
 * Mark the originals as distilled. They keep their text and their id — they are
 * simply excluded from recall and drawn as faded, which is the append-only way
 * to "forget" without destroying anything.
 */
export function markDistilled(members, distilledId) {
  for (const member of members) {
    member.distilledInto = distilledId
    member.salience = round(clamp(Number(member.salience ?? 0.5) * 0.6, 0, 1), 4)
    // The originals keep their text but leave the awake set: the distilled node
    // is now the handle, and the sources list is how you walk back to the text.
    if (lifecycleOf(member) === 'active') {
      member.lifecycle = 'dormant'
      member.dormantAt = new Date().toISOString()
      member.dormantReason = 'distilled'
    }
  }
}

/**
 * Sleep cycle orchestration: the offline phase runs this once.
 *
 * Order matters — prune weak nodes first, then distil what remains, so we never
 * distil something that was about to be forgotten anyway.
 */
export function sleepCycle(nodes, options = {}) {
  const forgetReport = activeForgetting(nodes, { rate: options.forgetRate ?? 0.02, ...options })
  const clusters = findDuplicateClusters(nodes, options)
  const distilled = distill(nodes, clusters, options)
  for (const { node, members } of distilled) markDistilled(members, node.id)
  return {
    forgotten: forgetReport.forgotten,
    faded: forgetReport.faded,
    clusters: clusters.length,
    distilled: distilled.length,
    newNodes: distilled.map((d) => d.node),
    reclaimed: distilled.reduce((acc, d) => acc + d.members.length, 0),
  }
}

/** Report for the status surface: three-state counts, not a delete counter. */
export function forgettingReport(nodes) {
  const counts = { active: 0, dormant: 0, deep: 0 }
  let forgotten = 0
  let distilled = 0
  let faded = 0
  let minStrength = 1
  for (const node of nodes) {
    const state = lifecycleOf(node)
    counts[state] += 1
    if (node.forgotten === true) forgotten += 1
    if (node.distilledInto !== undefined && node.distilledInto !== null) distilled += 1
    const strength = Number(node.strength ?? 1)
    if (strength < 0.35) faded += 1
    if (strength < minStrength) minStrength = strength
  }
  return {
    ...counts,
    forgotten,
    distilled,
    faded,
    floor: FORGET_FLOOR,
    strengthFloor: STRENGTH_FLOOR,
    minStrength: round(minStrength, 4),
  }
}

/** Re-export for callers that want similarity without importing the bag helpers. */
export { similarity as memorySimilarity, cosine }
