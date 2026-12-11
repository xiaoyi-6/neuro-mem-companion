/**
 * Rekindling: being thought about is a recall.
 *
 * The association pool can now reach memories a month old, but reaching them
 * was free. A pair was compared, a sentence was written, two in-memory
 * activation values were nudged, and nothing about the two memories changed on
 * disk. So the same quiet node could be plucked again tomorrow at exactly the
 * same temperature — "想起" and "看一眼" were the same event.
 *
 * Real recall is asymmetric. A fresh memory barely notices being called to
 * mind; a memory that has sat untouched for a month comes back warmer than it
 * went in, and its lastAccess moves, which is the only thing that makes the
 * next pool draw treat it differently. The gain is deliberately small and
 * capped: thinking about something is not the same as deciding it matters, and
 * a runaway lift would turn the reranker into a feedback loop that promotes
 * whatever it happened to mention first.
 */

/** How much a single recall may lift salience. */
export const REKINDLE = {
  // A floor so that even today's memories register the touch.
  BASE: 0.02,
  // Extra per day of neglect, up to CEILING. 0.004 * 30 days = 0.12, plus the
  // base, so a month-old memory gains ~0.14 and anything older stops there.
  PER_DAY: 0.004,
  CEILING: 0.15,
  // Below this, the memory was effectively already in mind; lift nothing.
  FRESH_MS: 60 * 1000,
  // Strength drifts up toward 1 rather than being added to, so it saturates.
  STRENGTH_LIFT: 0.03,
}

const round4 = (value) => Math.round(Number(value ?? 0) * 10000) / 10000

function accessMs(node) {
  const raw = node?.lastAccess ?? node?.created
  const parsed = Date.parse(String(raw ?? ''))
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Lift one node as if it had just been recalled.
 * Returns null when the node is missing, archived, or was already in mind.
 */
export function rekindle(node, now = Date.now(), options = {}) {
  if (node === null || node === undefined) return null
  if (node.archived === true) return null
  const ceiling = Number(options.ceiling ?? REKINDLE.CEILING)
  const freshMs = Number(options.freshMs ?? REKINDLE.FRESH_MS)
  const at = accessMs(node)
  if (at !== null && now - at < freshMs) return null
  const ageDays = at === null ? 30 : (now - at) / 86400000
  const before = Number(node.salience ?? 0)
  if (before >= 0.995) return null
  const gain = Math.min(ceiling, REKINDLE.BASE + REKINDLE.PER_DAY * ageDays)
  const after = round4(Math.min(0.995, before + gain))
  if (after <= before) return null
  node.salience = after
  const strength = Number(node.strength ?? 0)
  node.strength = round4(strength + REKINDLE.STRENGTH_LIFT * (1 - Math.min(1, strength)))
  node.lastAccess = new Date(now).toISOString()
  node.rekindleCount = Number(node.rekindleCount ?? 0) + 1
  node.lastRekindleAt = new Date(now).toISOString()
  return {
    id: node.id,
    ageDays: Math.round(ageDays * 100) / 100,
    salienceBefore: before,
    salienceAfter: after,
    gain: round4(after - before),
  }
}

/** Rekindle every id that resolves to a node. Order preserved, misses skipped. */
export function rekindlePair(nodes, ids, now = Date.now(), options = {}) {
  if (!Array.isArray(nodes) || !Array.isArray(ids)) return []
  const wanted = new Set(ids.filter((id) => typeof id === 'string' && id !== ''))
  if (wanted.size === 0) return []
  const out = []
  for (const node of nodes) {
    if (!wanted.has(node?.id)) continue
    const report = rekindle(node, now, options)
    wanted.delete(node.id)
    if (report !== null) out.push(report)
    if (wanted.size === 0) break
  }
  return out
}
