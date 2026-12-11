/**
 * Graph hygiene for memories that are nothing but a redaction marker.
 *
 * secret-guard keeps the credential value out of the graph. It cannot stop the
 * sentence itself from collapsing into nothing: when the whole turn was a
 * credential, the label becomes `key：[redacted:sk]`, which records an event
 * whose content is unrecoverable. Such a node can never be recalled usefully,
 * but it still holds salience, still takes a seat in the hot list, and is still
 * a legal partner for the association engine — attention spent on nothing.
 *
 * The pass is deliberately non-destructive, because the graph is a history and
 * history is rewritten only to remove a secret, never to pretend it did not
 * happen:
 *   - the label is rewritten to the event that actually took place ("a
 *     credential was provided"), which is the part worth remembering;
 *   - the node is put to sleep and its edges are floored, never removed;
 *   - thoughts whose only premise was such a node are put to sleep with a
 *     reason that names the premise.
 *
 * Idempotent: a second run reports no changes, so calling it on every startup
 * is safe and cheap (it only scans labels of episode nodes).
 *
 * @module @local/neuro-mem/brain/hygiene
 */

import { isRedactionStub, stubLabel } from './secret-guard.js'

/** Marker written on a quarantined stub node and on its edges. */
export const STUB_QUARANTINE = 'redaction-stub'

/** Marker written on a thought whose premise was a quarantined stub. */
export const PREMISE_QUARANTINE = 'premise-quarantined'

/** A quarantined node keeps its text but loses all pull on recall. */
export const STUB_STRENGTH_MAX = 0.05

/** Tags that make a node read as current; they are what a wake would restore. */
const LIVE_TAG = /^(live|user|assistant|session-)/i

function tagList(node) {
  return Array.isArray(node.tags) ? node.tags : []
}

/**
 * Put every redaction-stub episode to sleep and detach its derived thoughts.
 *
 * @param {object} graph                 graph with `nodes` (and optionally `edges`)
 * @param {number} [now]
 * @returns {{stubs:number, thoughts:number, edges:number, changed:number,
 *            ids:string[], thoughtIds:string[]}}
 */
export function quarantineRedactionStubs(graph, now = Date.now()) {
  const report = { stubs: 0, thoughts: 0, edges: 0, changed: 0, ids: [], thoughtIds: [] }
  if (graph === null || typeof graph !== 'object' || !Array.isArray(graph.nodes)) return report
  const edges = Array.isArray(graph.edges) ? graph.edges : []
  const at = new Date(now).toISOString()
  const stubs = new Set()

  // --- 1. stub episodes -----------------------------------------------------
  for (const node of graph.nodes) {
    if (node === null || typeof node !== 'object' || node.kind !== 'episode') continue
    const marked = node.quarantined === STUB_QUARANTINE
    const label = String(node.label ?? '')
    if (!marked && !isRedactionStub(label)) continue
    stubs.add(node.id)

    if (!marked) {
      report.stubs += 1
      report.ids.push(node.id)
      // Keep the marker for audit, then say what actually happened. The marker
      // carries no value, so this is a re-description, not a rewrite of fact.
      node.labelBeforeQuarantine = label.slice(0, 120)
      node.label = stubLabel(label, node.role === 'assistant' ? 'assistant' : 'user')
      node.quarantined = STUB_QUARANTINE
      node.quarantinedAt = at
    }

    // Re-applied every run: a wake must not be able to re-light a stub unless a
    // human deliberately clears `quarantined`, which is an explicit act.
    const tags = tagList(node)
    const kept = tags.filter((tag) => !LIVE_TAG.test(String(tag)))
    const demoted =
      node.lifecycle !== 'dormant' ||
      node.dormantReason !== STUB_QUARANTINE ||
      Number(node.salience ?? 0) !== 0 ||
      Number(node.strength ?? 0) > STUB_STRENGTH_MAX ||
      kept.length !== tags.length
    node.lifecycle = 'dormant'
    node.dormantAt = at
    node.dormantReason = STUB_QUARANTINE
    node.salience = 0
    node.strength = Math.min(Number(node.strength ?? 0), STUB_STRENGTH_MAX)
    if (kept.length !== tags.length) node.tags = kept
    // `tags` may be a fresh array when the node never had one, so write it back
    // instead of assuming node.tags exists. A quarantined node created by older
    // code has no `tags`, and the old line threw here before it could be cleaned.
    if (!tags.includes('quarantined')) tags.push('quarantined')
    node.tags = tags
    if (!marked && demoted) report.changed += 1
  }

  // --- 2. edges that touch a stub ------------------------------------------
  for (const edge of edges) {
    if (edge === null || typeof edge !== 'object') continue
    if (!stubs.has(edge.a) && !stubs.has(edge.b)) continue
    const floor = Number(edge.wMin ?? 0.02)
    const already =
      edge.quarantined === STUB_QUARANTINE &&
      Number(edge.w ?? 0) <= floor &&
      Number(edge.eligibility ?? 0) === 0
    if (already) continue
    edge.w = floor
    edge.eligibility = 0
    edge.tag = 0
    edge.tagExpiry = 0
    edge.quarantined = STUB_QUARANTINE
    edge.quarantinedAt = at
    report.edges += 1
  }

  // --- 3. thoughts with nothing but a stub as premise ----------------------
  // `dmn-source` is the edge the DMN writes from a thought back to the two
  // memories it was made of. A thought whose every premise is a stub is a
  // reflection on an empty sentence: keep the text, stop the ranking. One that
  // still has a real premise keeps its content and simply keeps the display
  // guard it already has, so it is left alone here.
  const byId = new Map()
  for (const node of graph.nodes) {
    if (node !== null && typeof node === 'object' && typeof node.id === 'string') byId.set(node.id, node)
  }
  const premise = new Map() // thought id -> { total, stubs }
  for (const edge of edges) {
    if (edge === null || typeof edge !== 'object' || edge.kind !== 'dmn-source') continue
    const a = byId.get(edge.a)
    const b = byId.get(edge.b)
    let thoughtId = null
    let premiseId = null
    if (a?.kind === 'thought') {
      thoughtId = a.id
      premiseId = edge.b
    } else if (b?.kind === 'thought') {
      thoughtId = b.id
      premiseId = edge.a
    }
    if (thoughtId === null) continue
    const row = premise.get(thoughtId) ?? { total: 0, stubs: 0 }
    row.total += 1
    if (stubs.has(premiseId)) row.stubs += 1
    premise.set(thoughtId, row)
  }
  for (const node of graph.nodes) {
    const row = premise.get(node.id)
    if (row === undefined || row.total === 0 || row.stubs !== row.total) continue
    if (node.quarantined === PREMISE_QUARANTINE) continue
    node.quarantined = PREMISE_QUARANTINE
    node.quarantinedAt = at
    node.lifecycle = 'dormant'
    node.dormantAt = at
    node.dormantReason = PREMISE_QUARANTINE
    node.salience = Math.min(Number(node.salience ?? 0), 0.05)
    report.thoughts += 1
    report.thoughtIds.push(node.id)
  }

  report.changed = report.stubs + report.thoughts + report.edges
  return report
}
