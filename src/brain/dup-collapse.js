// Collapse backfill duplicates that already sit in the graph.
//
// A session's turns arrive twice: once live through ingestUser/ingestAssistant,
// and again from its zstd log when history backfill replays the session. The
// backfill guard now prevents new ones, but 160 pairs are already in, and a
// duplicated sentence gets two ids, two positions in the graph and two seats in
// any list that ranks by salience. That is why 此刻最热 repeated itself.
//
// Nothing is deleted. The history copy is marked archived with a pointer to the
// live twin that carries the same words, and every edge touching the duplicate
// is re-pointed at the twin, so the sentence keeps its place in the temporal
// chain and in its chapter. One sentence, one id.
//
// This lives here rather than in a script because the running engine holds the
// graph in memory and flushes it every few seconds: a fix applied to graph.json
// from outside is overwritten before it can be read back.

// A short turn is not evidence of duplication: "ok", "补上" and "✕" are things
// people say more than once on purpose. Twelve characters is long enough that a
// repeat means the same words were replayed, not that the same word came back.
const MIN_DUP_LEN = 12

/** Normalise a turn's text so the same sentence compares equal. */
function turnKey(node) {
  return String(node?.content ?? node?.label ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 160)
}

/** Only turns are collapsed; tool output and drafts keep their own lifecycle. */
function isTurn(node) {
  if (node === null || typeof node !== 'object') return false
  if (node.kind !== 'episode') return false
  if (node.archived === true) return false
  return true
}

/**
 * Find history episodes that repeat an episode we already hold, and fold them
 * into it. The live copy wins when there is one, because that is the memory
 * formed when the words were actually said, with its associations; otherwise
 * the earliest history copy wins, which keeps the temporal order intact.
 *
 * Returns a report rather than mutating silently so the caller can log what
 * happened and so a dry run can ask for the plan without applying it.
 */
export function collapseBackfillDuplicates(graph, options = {}) {
  const { dry = false, now = new Date().toISOString() } = options
  if (graph === null || typeof graph !== 'object') {
    return { found: 0, applied: 0, repointed: 0, collapsed: 0 }
  }
  const nodes = Array.isArray(graph.nodes) ? graph.nodes : []
  const edges = Array.isArray(graph.edges) ? graph.edges : []

  const liveByText = new Map()
  for (const n of nodes) {
    if (!isTurn(n)) continue
    if (!(n.tags ?? []).includes('live')) continue
    const key = turnKey(n)
    if (key.length < MIN_DUP_LEN) continue
    if (!liveByText.has(key)) liveByText.set(key, n)
  }

  // history copies: fold each onto its live twin, or onto the earliest history
  // copy of the same sentence when the session was never seen live.
  const historyByText = new Map()
  for (const n of nodes) {
    if (!isTurn(n)) continue
    if (!(n.tags ?? []).includes('history')) continue
    const key = turnKey(n)
    if (key.length < MIN_DUP_LEN) continue
    const prev = historyByText.get(key)
    if (prev === undefined) {
      historyByText.set(key, n)
      continue
    }
    const prevAt = String(prev.created ?? '')
    const thisAt = String(n.created ?? '')
    if (thisAt !== '' && (prevAt === '' || thisAt < prevAt)) historyByText.set(key, n)
  }

  const remap = new Map()
  let found = 0
  for (const n of nodes) {
    if (!isTurn(n)) continue
    if (!(n.tags ?? []).includes('history')) continue
    const key = turnKey(n)
    if (key.length < MIN_DUP_LEN) continue
    const twin = liveByText.get(key) ?? historyByText.get(key)
    if (twin === undefined || twin.id === n.id) continue
    found += 1
    remap.set(n.id, twin)
  }

  if (found === 0) {
    return { found: 0, applied: 0, repointed: 0, collapsed: 0, edgesBefore: edges.length, edgesAfter: edges.length }
  }

  if (!dry) {
    for (const [dupId, twin] of remap) {
      const dup = nodes.find((n) => n.id === dupId)
      if (dup === undefined) continue
      // The two were one memory, so the surviving id carries the stronger
      // evidence of the two rather than whichever happened to be created first.
      twin.salience = Math.max(Number(twin.salience ?? 0), Number(dup.salience ?? 0))
      twin.strength = Math.max(Number(twin.strength ?? 0), Number(dup.strength ?? 0))
      dup.archived = true
      dup.archivedReason = 'duplicate of live turn'
      dup.supersededBy = twin.id
      dup.archivedAt = now
    }
  }

  // Re-point edges onto the surviving id, then drop edges that became the same
  // pair of endpoints with the same relation.
  let repointed = 0
  const edgesBefore = edges.length
  const kept = []
  const seen = new Map()
  let collapsed = 0
  for (const e of edges) {
    const a = remap.get(e.a)
    const b = remap.get(e.b)
    if (a !== undefined) {
      if (!dry) e.a = a.id
      repointed += 1
    }
    if (b !== undefined) {
      if (!dry) e.b = b.id
      repointed += 1
    }
    const pairA = a !== undefined ? a.id : e.a
    const pairB = b !== undefined ? b.id : e.b
    if (pairA === pairB) {
      collapsed += 1
      continue
    }
    const key = `${pairA}|${pairB}|${e.kind ?? ''}`
    const prev = seen.get(key)
    if (prev === undefined) {
      seen.set(key, e)
      kept.push(e)
      continue
    }
    if (!dry) {
      prev.w = Math.max(Number(prev.w ?? 0), Number(e.w ?? 0))
      if (String(e.lastUsed ?? '') > String(prev.lastUsed ?? '')) prev.lastUsed = e.lastUsed
    }
    collapsed += 1
  }

  if (!dry) {
    graph.edges = kept
    graph.revision = Number(graph.revision ?? 0) + 1
  }

  return {
    found,
    applied: dry ? 0 : found,
    repointed,
    collapsed,
    edgesBefore,
    edgesAfter: kept.length,
  }
}
