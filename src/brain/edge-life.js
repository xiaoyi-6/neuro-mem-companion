/**
 * Edge life — a learned link can stop being true without being deleted.
 *
 * Two kinds of edge live in this graph, and they age differently.
 *
 * A *structural* edge states how the mind is built: the persona spine, a
 * chapter and its members, a distilled node and its sources. It was never a
 * hypothesis, so there is nothing for experience to falsify. It must never be
 * retired, no matter how weak or old it looks.
 *
 * A *learned* edge is a guess that two things belong together — an association
 * found at ingest, a co-activation synapse between a cue and its memory. Guesses
 * should be allowed to die. If two memories were linked once and then never
 * fired together again, keeping the link is not memory, it is clutter: it makes
 * the mind claim a connection it no longer has any evidence for.
 *
 * Retirement is not deletion. A retired edge moves to `graph.invalidEdges` with
 * the moment and the reason, so "did I ever connect these two?" stays
 * answerable, and so a genuine re-learning of the same pair reads as a revival
 * instead of a first meeting.
 *
 * ---------------------------------------------------------------------------
 * Two verdicts, and why the second one exists
 * ---------------------------------------------------------------------------
 *
 * `floorVerdict` was the original rule: retire a learned edge that is still
 * sitting at the weight floor after a fortnight. Measured on a live 20k-edge
 * brain it has never fired — **zero** edges qualified. The reason is in
 * `synapse.js`: pass 2 rescales every source node's outgoing weights so they
 * sum to WEIGHT_TARGET (3.2). That normalisation keeps the *mean* weight
 * pinned near `WEIGHT_TARGET / out-degree`, so the floor (wMin * 1.5 = 0.03) is
 * only reachable by nodes with ~100 links. Measured weight percentiles across
 * 3460 learned edges: p05 = 0.343, p25 = 0.453, p50 = 0.536. The floor is not a
 * rare state, it is a state the dynamics never produce.
 *
 * The second signal, `cofireCount`, was supposed to be the fallback — its
 * docstring argues it is monotone and cannot be faked by a bulk rewrite. That
 * was wrong too, in a measurable way: `synapticPass` increments it once per
 * tick for every edge whose endpoints are merely warm, and ticks are 900 ms. On
 * the same graph the minimum co-fire count across learned edges was 16,999 and
 * the max 369,360, so `cofires / ageDays` was never below 1 and that gate also
 * never fired. Measured the same way: 0 retirements either way.
 *
 * A signal that must survive a bulk rewrite cannot itself be produced by one.
 * So the sleeping-pair verdict deliberately keys on **node lifecycle**, which
 * is only written when a specific node is actually sunk or woken:
 *
 *   retire a learned edge when *both* of its endpoints have been asleep for a
 *   while and the edge itself has had time to prove itself.
 *
 * That is the same claim the module always wanted to make ("nothing has fired
 * here for a long time") expressed in units the passes cannot forge. It is also
 * the case the graph is actually carrying: measured 1055 learned edges with
 * both endpoints dormant, 1027 of them on edges older than the 14 day floor,
 * sitting at a median weight of 1.0 — the loudest-looking links in the graph,
 * connecting two memories neither of which has been recalled for a week.
 *
 * @module @local/neuro-mem/brain/edge-life
 */

/** Edge kinds the mind learned. Only these may retire. */
export const RETIRABLE_KINDS = new Set(['association', 'assoc-live', 'co-activation'])

/** A learned edge must be at (or near) its weight floor to qualify. */
export const FLOOR_TOLERANCE = 1.5

/** Do not judge an edge before it has had a chance to be used. */
export const MIN_AGE_MS = 14 * 24 * 60 * 60 * 1000

/**
 * Minimum co-fires per day for an edge to count as alive.
 *
 * Kept deliberately low, because this counter is coarse: the synaptic pass
 * increments once per tick while both ends are warm, and ticks are 900ms, so a
 * healthy edge accumulates tens of thousands of co-fires within a fortnight
 * (measured: mean 61,267 across learned edges, including those sitting at the
 * weight floor). Reading it as "did these two ever really fire together" is
 * therefore only sound at the bottom of the scale — an edge at the floor that
 * still cannot show one co-fire a day is the one case where the absence of
 * activity is unambiguous. Anything finer has to be measured, not assumed.
 *
 * Kept as documented history rather than deleted: on the live graph this gate
 * never opens (see the module note above), so `floorVerdict` is inert in
 * practice and `asleepPairVerdict` is what actually retires edges today.
 */
export const MIN_COFIRE_PER_DAY = 1

/** How long both endpoints must have been asleep before their link is retired. */
export const SLEEP_PAIR_MIN_MS = 3 * 24 * 60 * 60 * 1000

/** Lifecycles that count as "not currently being recalled". */
export const SLEEPING_LIFECYCLES = new Set(['dormant', 'deep'])

/**
 * Ceiling on how many edges one pass may retire.
 *
 * Letting go is a slow process. A single pass over a graph that has been
 * accumulating clutter for three weeks can find a thousand dead pairs at once;
 * dropping them all in one tick would be a cliff, not a memory. The remainder
 * is picked up by the next pass, longest-asleep first.
 */
export const MAX_RETIRE_PER_PASS = 200

/** Cap on the retirement ledger so it cannot grow without bound. */
export const INVALID_CAP = 6000

function edgeAgeMs(edge, now) {
  const born = Date.parse(String(edge.created ?? ''))
  if (!Number.isFinite(born)) return null
  return now - born
}

/** A tag that has not expired means the mind marked this link as worth keeping. */
function liveTag(edge, now) {
  if (Number(edge.tag ?? 0) <= 0) return false
  const expiry = Number(edge.tagExpiry ?? 0)
  // Only an unexpired window is a reason to spare. A tag with no expiry
  // recorded cannot be shown to be current, so it is treated as expired.
  return expiry > now
}

function atWeightFloor(edge) {
  const w = Number(edge.w ?? 0)
  const floor = Number(edge.wMin ?? 0.02)
  return w <= floor * FLOOR_TOLERANCE
}

/** Accept a Map or a plain id->node object. A missing node is evidence, not a pass. */
function lookupNode(index, id) {
  if (index === null || index === undefined || id === null || id === undefined) return null
  if (index instanceof Map) return index.get(id) ?? null
  if (typeof index === 'object') return index[id] ?? null
  return null
}

/** When this node went to sleep, or null if it is awake / undated. */
function sleepSince(node) {
  if (node === null || typeof node !== 'object') return null
  if (!SLEEPING_LIFECYCLES.has(String(node.lifecycle ?? ''))) return null
  const stamp = Date.parse(String(node.dormantAt ?? node.deepAt ?? ''))
  return Number.isFinite(stamp) ? stamp : null
}

/**
 * Build an id -> node index from a node array. Cheap enough to build once per
 * retirement pass (a Map of 14k ids is a few milliseconds) and it keeps the
 * verdict functions pure.
 */
export function nodeIndex(nodes) {
  const index = new Map()
  if (!Array.isArray(nodes)) return index
  for (const node of nodes) {
    if (node !== null && typeof node === 'object' && node.id !== undefined) index.set(node.id, node)
  }
  return index
}

/**
 * Verdict 1 — the original rule. An old learned edge still at the weight floor
 * that never managed one co-fire per day.
 *
 * @returns {null | {reason: string, cofirePerDay: number, ageDays: number}}
 */
export function retirementVerdict(edge, now = Date.now()) {
  if (edge === null || typeof edge !== 'object') return null
  if (!RETIRABLE_KINDS.has(String(edge.kind ?? ''))) return null

  // A tagged synapse is one the mind has marked as worth remembering right now.
  // Only a tag that has not expired counts: tag is a 36 second flag
  // (TAG_TTL * 900), and a stale one left behind by a skipped cleanup pass is
  // evidence of nothing. Measured 314 such orphans on a 19 day old graph.
  if (liveTag(edge, now)) return null

  const ageMs = edgeAgeMs(edge, now)
  if (ageMs === null || ageMs < MIN_AGE_MS) return null

  if (!atWeightFloor(edge)) return null

  const ageDays = ageMs / 86400000
  const cofires = Number(edge.cofireCount ?? 0)
  const cofirePerDay = cofires / Math.max(1, ageDays)
  if (cofirePerDay >= MIN_COFIRE_PER_DAY) return null

  return {
    reason: 'never took hold: at weight floor after ' + Math.round(ageDays) + 'd with ' + cofires + ' co-fires',
    cofirePerDay: Math.round(cofirePerDay * 1000) / 1000,
    ageDays: Math.round(ageDays),
    by: 'floor',
  }
}

/**
 * Verdict 2 — both ends asleep. The signal that actually fires.
 *
 * Every condition here reads something a bulk rewrite cannot set: lifecycle is
 * flipped only for the one node that was sunk or woken, and `dormantAt` records
 * when that happened. Weight and co-fire counts are deliberately *not*
 * consulted, because both are normalised or incremented for the whole array on
 * every tick and therefore say nothing about this particular pair.
 *
 * @param {object} edge
 * @param {number} now
 * @param {Map|object} index id -> node
 * @returns {null | {reason: string, sleepDays: number, ageDays: number, by: string}}
 */
export function asleepPairVerdict(edge, now = Date.now(), index = null) {
  if (edge === null || typeof edge !== 'object') return null
  if (!RETIRABLE_KINDS.has(String(edge.kind ?? ''))) return null
  if (liveTag(edge, now)) return null

  const ageMs = edgeAgeMs(edge, now)
  if (ageMs === null || ageMs < MIN_AGE_MS) return null

  const a = lookupNode(index, edge.a)
  const b = lookupNode(index, edge.b)
  if (a === null || b === null) return null

  const sinceA = sleepSince(a)
  const sinceB = sleepSince(b)
  if (sinceA === null || sinceB === null) return null

  // The pair only counts as asleep once the *more recently* woken end has also
  // been down long enough: one side still warm means the link could still be
  // carrying the next recall.
  const sleepingMs = Math.min(now - sinceA, now - sinceB)
  if (sleepingMs < SLEEP_PAIR_MIN_MS) return null

  const sleepDays = Math.round((sleepingMs / 86400000) * 10) / 10
  const ageDays = Math.round(ageMs / 86400000)
  return {
    reason: 'both ends asleep ' + sleepDays + 'd, link ' + ageDays + 'd old, never recalled together since',
    sleepDays,
    ageDays,
    by: 'sleeping-pair',
  }
}

/**
 * Split edges into the ones that stay live and the ones that retire.
 *
 * Pure: returns new arrays, mutates nothing, so it is safe to call from a tick
 * and trivially testable without a graph on disk.
 *
 * @param {object[]} edges
 * @param {number} now
 * @param {Map|object|null} index id -> node, enables the sleeping-pair verdict
 * @returns {{live: object[], retired: object[]}}
 */
export function retireStaleEdges(edges, now = Date.now(), index = null) {
  const live = []
  const retired = []
  if (!Array.isArray(edges)) return { live, retired }
  for (const edge of edges) {
    const verdict = retirementVerdict(edge, now) ?? asleepPairVerdict(edge, now, index)
    if (verdict === null) {
      live.push(edge)
      continue
    }
    retired.push({
      id: edge.id,
      a: edge.a,
      b: edge.b,
      kind: edge.kind,
      w: Number(edge.w ?? 0),
      cofireCount: Number(edge.cofireCount ?? 0),
      created: edge.created ?? null,
      lastUsed: edge.lastUsed ?? null,
      invalidatedAt: new Date(now).toISOString(),
      invalidatedBy: verdict.by,
      invalidatedReason: verdict.reason,
      sleepDays: verdict.sleepDays ?? null,
    })
  }
  return { live, retired }
}

/**
 * Apply retirement to a graph in place. Returns what happened.
 *
 * At most MAX_RETIRE_PER_PASS edges go per pass, longest-asleep first, so a
 * backlog drains over several passes instead of in one cliff.
 */
export function applyRetirement(graph, now = Date.now()) {
  if (graph === null || typeof graph !== 'object') return { retired: 0, kept: 0, deferred: 0, byKind: {} }
  const index = nodeIndex(graph.nodes)
  const { live, retired } = retireStaleEdges(graph.edges, now, index)
  if (retired.length === 0) {
    return { retired: 0, kept: Array.isArray(graph.edges) ? graph.edges.length : 0, deferred: 0, byKind: {} }
  }

  let chosen = retired
  let deferred = 0
  if (retired.length > MAX_RETIRE_PER_PASS) {
    // Longest asleep first: those are the pairs least likely to be missed.
    chosen = [...retired]
      .sort((x, y) => Number(y.sleepDays ?? -1) - Number(x.sleepDays ?? -1))
      .slice(0, MAX_RETIRE_PER_PASS)
    deferred = retired.length - chosen.length
    const dropped = new Set(chosen)
    live.push(...retired.filter((edge) => !dropped.has(edge)))
  }

  const byKind = {}
  for (const edge of chosen) byKind[edge.invalidatedBy] = (byKind[edge.invalidatedBy] ?? 0) + 1

  graph.edges = live
  if (!Array.isArray(graph.invalidEdges)) graph.invalidEdges = []
  graph.invalidEdges.push(...chosen)
  if (graph.invalidEdges.length > INVALID_CAP) {
    graph.invalidEdges = graph.invalidEdges.slice(-INVALID_CAP)
  }
  graph.revision = (graph.revision ?? 0) + 1
  return { retired: chosen.length, kept: live.length, deferred, byKind }
}
