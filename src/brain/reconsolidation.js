/**
 * Reconsolidation traces — the "会改写 but 只增不减" rule (v0.4 §1 铁律六).
 *
 * A memory is allowed to change when it is recalled, but the *old version must
 * survive forever*. Every rewrite therefore appends a trace holding
 * before / after / cue / delta / when, and the trace log is never pruned.
 *
 * This module owns the trace record shape and the diff. The store owns the file.
 *
 * @module @local/neuro-mem/brain/reconsolidation
 */

import { nowIso, round } from './util.js'

/** Fields that a reconsolidation is allowed to rewrite. */
export const MUTABLE_FIELDS = [
  'label',
  'content',
  'organ',
  'salience',
  'tags',
  'kind',
  'stability',
  // Lifecycle is mutable on purpose: sinking and waking are changes to the
  // memory, so they belong in the same before/after trace as a text edit.
  'lifecycle',
  'dormantAt',
  'dormantReason',
  'deepAt',
  'wakeCount',
  'lastWakeAt',
  'wakeReason',
]

/**
 * Compute the delta between two versions of the same field.
 * Returns a JSON-safe value that a UI can render without extra logic.
 */
export function fieldDelta(before, after) {
  if (before === after) return null
  if (typeof before === 'number' && typeof after === 'number') {
    return { kind: 'number', before: round(before, 4), after: round(after, 4), delta: round(after - before, 4) }
  }
  if (Array.isArray(before) || Array.isArray(after)) {
    const a = Array.isArray(before) ? before : []
    const b = Array.isArray(after) ? after : []
    const added = b.filter((x) => !a.includes(x))
    const removed = a.filter((x) => !b.includes(x))
    return { kind: 'list', added, removed, before: a, after: b }
  }
  const a = String(before ?? '')
  const b = String(after ?? '')
  return { kind: 'text', before: a, after: b, beforeLength: a.length, afterLength: b.length }
}

/**
 * Build a complete reconsolidation trace.
 *
 * @param {object} args
 * @param {string} args.nodeId
 * @param {object} args.before   full field snapshot before the change
 * @param {object} args.after    only the changed fields
 * @param {string|null} args.cue what recalled the memory
 * @param {string} args.phase    phase at the time
 * @param {string} [args.source] 'recall' | 'manual-edit' | 'consolidation'
 */
export function buildTrace({ nodeId, before, after, cue = null, phase = 'reconsolidate', source = 'recall' }) {
  const delta = {}
  for (const key of Object.keys(after)) {
    const change = fieldDelta(before[key], after[key])
    if (change !== null) delta[key] = change
  }
  return {
    id: 't_' + Math.random().toString(36).slice(2, 10),
    node: nodeId,
    cue,
    source,
    phase,
    before,
    after,
    delta,
    changedFields: Object.keys(delta),
    at: nowIso(),
  }
}

/**
 * Recall-triggered rewrite.
 *
 * A memory that is recalled often should drift: its salience rises, and if the
 * cue overlaps enough it gets re-tagged into the current context. Crucially this
 * only ever *adds* to the trace log; the previous label and content stay readable
 * in the history.
 */
export function reconsolidate(node, cue, options = {}) {
  const overlap = Number(options.overlap ?? 0.5)
  const before = {}
  for (const key of MUTABLE_FIELDS) before[key] = node[key]

  const after = {}
  const nextSalience = Math.min(1, Number(node.salience ?? 0.5) + 0.03 * overlap + 0.01)
  if (Math.abs(nextSalience - Number(node.salience ?? 0.5)) > 0.0005) {
    after.salience = round(nextSalience, 4)
  }
  // A strong cue re-anchors the memory into the current context, which is how
  // a memory "means something slightly different" the next time you use it.
  if (overlap > 0.72 && cue !== null && cue !== undefined && String(cue).trim() !== '') {
    const note = String(cue).trim().slice(0, 120)
    const previousContent = String(node.content ?? '')
    if (!previousContent.includes(note)) {
      after.content = (previousContent + (previousContent === '' ? '' : '\n') + '↺ 再巩固线索：' + note).slice(0, 2400)
    }
  }
  if (Object.keys(after).length === 0) return null
  return buildTrace({ nodeId: node.id, before, after, cue, phase: options.phase ?? 'reconsolidate', source: options.source ?? 'recall' })
}

/**
 * Apply a trace to a node. Kept separate from `reconsolidate` so a manual edit
 * and an automatic recall both go through exactly one write path.
 */
export function applyTrace(node, trace) {
  for (const key of Object.keys(trace.after ?? {})) {
    if (!MUTABLE_FIELDS.includes(key)) continue
    node[key] = trace.after[key]
  }
  node.traceCount = (node.traceCount ?? 0) + 1
  node.lastAccess = nowIso()
  node.lastTraceId = trace.id
  return node
}

/**
 * A human-readable "time travel" view: what this memory used to say and what it
 * says now, newest change first. This is what the reconsolidation comparator
 * panel renders.
 */
export function traceView(traces, nodeId) {
  const own = traces.filter((t) => t.node === nodeId)
  return {
    node: nodeId,
    recalls: own.length,
    latest: own.length > 0 ? own[own.length - 1] : null,
    timeline: own.slice(-20).map((t) => ({
      id: t.id,
      at: t.at,
      cue: t.cue,
      source: t.source,
      changed: t.changedFields ?? Object.keys(t.after ?? {}),
      before: t.before,
      after: t.after,
      delta: t.delta,
    })),
  }
}

/** Aggregate statistics for the status surface. */
export function traceStats(traces) {
  if (traces.length === 0) {
    return { traces: 0, nodes: 0, cues: 0, lastAt: null }
  }
  const nodes = new Set()
  const cues = new Set()
  let lastAt = null
  for (const t of traces) {
    if (t.node !== undefined) nodes.add(t.node)
    if (t.cue !== null && t.cue !== undefined && String(t.cue).trim() !== '') cues.add(String(t.cue))
    if (t.at !== undefined && (lastAt === null || String(t.at) > lastAt)) lastAt = String(t.at)
  }
  return { traces: traces.length, nodes: nodes.size, cues: cues.size, lastAt }
}
