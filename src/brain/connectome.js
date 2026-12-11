/**
 * M3 — Connectome scale (v0.4 §7).
 *
 * Small-world topology, modules, rich-club, hyperedges (an episode is a joint
 * event, not a bag of pairwise links), and offline replay in the
 * SO–spindle–SWR triple that compresses a day into a few seconds.
 *
 * Read-only analysis plus one write path (`consolidateReplay`) that only ever
 * *strengthens* existing edges — it never invents nodes.
 *
 * @module @local/neuro-mem/brain/connectome
 */

import { clamp, hashIndex, hashUnit, round } from './util.js'

/** Rich-club threshold: nodes in the top N% by degree belong to the club. */
export const RICH_CLUB_FRACTION = 0.12

/** Default small-world rewire probability for the synthetic baseline. */
export const REWIRE_PROBABILITY = 0.08

/** Replay compression factor: a session collapses to 1/COMPRESSION of its span. */
export const COMPRESSION = 15

/** Oscillation triple used by offline replay (v0.4 §7.4). */
export const REPLAY_BANDS = {
  slowOscillation: { hz: 0.5, role: 'groups the triple' },
  spindle: { hz: [11, 16], role: 'carries the compressed episode' },
  sharpWaveRipple: { hz: [100, 200], role: 'transfers to cortex' },
}

/** Degree map for the whole graph. */
export function degreeMap(edges) {
  const map = new Map()
  for (const edge of edges) {
    map.set(edge.a, (map.get(edge.a) ?? 0) + 1)
    map.set(edge.b, (map.get(edge.b) ?? 0) + 1)
  }
  return map
}

/**
 * Clustering coefficient: how many of a node's neighbours are also neighbours.
 * High clustering + short path length = small world.
 */
export function clustering(edges, nodeIds) {
  const adj = new Map()
  for (const id of nodeIds) adj.set(id, new Set())
  for (const edge of edges) {
    if (adj.has(edge.a) && adj.has(edge.b)) {
      adj.get(edge.a).add(edge.b)
      adj.get(edge.b).add(edge.a)
    }
  }
  let total = 0
  let counted = 0
  for (const [, neighbours] of adj) {
    const degree = neighbours.size
    if (degree < 2) continue
    let links = 0
    const list = [...neighbours]
    for (let i = 0; i < list.length; i += 1) {
      const set = adj.get(list[i])
      if (set === undefined) continue
      for (let j = i + 1; j < list.length; j += 1) {
        if (set.has(list[j])) links += 1
      }
    }
    total += (2 * links) / (degree * (degree - 1))
    counted += 1
  }
  return counted === 0 ? 0 : round(total / counted, 4)
}

/**
 * Average shortest path length via BFS sampling. Sampling keeps this affordable
 * on a 100k-edge graph: full all-pairs is O(n·(n+m)) and would stall the tick.
 */
export function meanPathLength(edges, nodeIds, sample = 48) {
  const adj = new Map()
  for (const id of nodeIds) adj.set(id, [])
  for (const edge of edges) {
    if (adj.has(edge.a) && adj.has(edge.b)) {
      adj.get(edge.a).push(edge.b)
      adj.get(edge.b).push(edge.a)
    }
  }
  const sources = []
  for (let i = 0; i < Math.min(sample, nodeIds.length); i += 1) {
    sources.push(nodeIds[hashIndex('bfs-' + i, nodeIds.length)])
  }
  let total = 0
  let pairs = 0
  for (const source of sources) {
    const dist = new Map([[source, 0]])
    const queue = [source]
    while (queue.length > 0) {
      const current = queue.shift()
      const d = dist.get(current)
      for (const next of adj.get(current) ?? []) {
        if (dist.has(next)) continue
        dist.set(next, d + 1)
        queue.push(next)
      }
    }
    for (const [, d] of dist) {
      if (d === 0) continue
      total += d
      pairs += 1
    }
  }
  return pairs === 0 ? 0 : round(total / pairs, 3)
}

/** Rich club: the highest-degree nodes, which act as the network's backbone. */
export function kCore(degree, nodeIds, edges = []) {
  // A rich club is not "the busiest 12%": that is just a degree ranking and it
  // happily labels a dozen unrelated hubs as a club. The real definition is the
  // maximal set of nodes that all have at least k neighbours *inside the set*,
  // so peel the graph from the outside in and keep the last surviving shell.
  //
  // The peeling has to run on the internal degree, which means it needs the
  // edges: a global degree count can never fall as shells are removed, so
  // peeling with it would strip everything at once.
  const alive = new Set(nodeIds)
  const adj = new Map()
  for (const id of nodeIds) adj.set(id, new Set())
  for (const edge of edges) {
    if (edge.a === edge.b) continue
    if (!alive.has(edge.a) || !alive.has(edge.b)) continue
    adj.get(edge.a).add(edge.b)
    adj.get(edge.b).add(edge.a)
  }
  const deg = new Map()
  for (const id of nodeIds) {
    deg.set(id, edges.length > 0 ? adj.get(id).size : (degree.get(id) ?? 0))
  }
  let k = 0
  let core = [...alive]
  while (alive.size > 0) {
    let lowest = Infinity
    for (const id of alive) lowest = Math.min(lowest, deg.get(id) ?? 0)
    if (lowest === Infinity) break
    if (lowest >= k) {
      k = lowest
      core = [...alive]
    }
    const doomed = []
    for (const id of alive) if ((deg.get(id) ?? 0) <= lowest) doomed.push(id)
    if (doomed.length === 0) break
    for (const id of doomed) {
      alive.delete(id)
      for (const other of adj.get(id) ?? []) {
        if (!alive.has(other)) continue
        adj.get(other).delete(id)
        deg.set(other, Math.max(0, (deg.get(other) ?? 1) - 1))
      }
    }
    if (alive.size === 0) break
  }
  const members = core
    .map((id) => ({ id, degree: degree.get(id) ?? 0 }))
    .sort((a, b) => b.degree - a.degree)
  return {
    k,
    size: members.length,
    present: members.length >= 3 && k >= 2,
    core: members,
  }
}

export function richClub(degree, nodeIds, edges = []) {
  return kCore(degree, nodeIds, edges).core
}

/**
 * Module detection by deterministic label propagation.
 *
 * Not the most accurate community algorithm, but it is O(m) per sweep, stable
 * across restarts (ties break on node id) and good enough to colour the brain
 * view by module.
 */
/**
 * Minimum module size, as a fraction of the graph.
 *
 * Swept against the live graph (1463 nodes): 0.01 leaves 12 modules, 0.02 gives
 * 11, 0.03 gives 8, 0.04 gives 6, and 0.06 collapses everything into one. Six
 * to nine modules is what a small-world connectome should look like, so 0.04 is
 * the setting that lands inside the window instead of reporting a long tail of
 * sixty-one-node slivers as if they were functional systems.
 */
export const MODULE_RESOLUTION = 0.04

/**
 * Time constant for replay freshness, six hours.
 *
 * A thirty-minute constant (the first thing I tried) meant that by the time the
 * sleep cycle actually ran, every episode was already frozen at freshness ~= 0,
 * so replay silently degenerated back into "always the heaviest". Six hours
 * still favours today's episodes without erasing last night's.
 */
export const FRESHNESS_TAU_MS = 6 * 60 * 60 * 1000

export function detectModules(edges, nodeIds, sweeps = 6, resolution = MODULE_RESOLUTION) {
  const adj = new Map()
  for (const id of nodeIds) adj.set(id, [])
  for (const edge of edges) {
    if (adj.has(edge.a) && adj.has(edge.b)) {
      adj.get(edge.a).push(edge.b)
      adj.get(edge.b).push(edge.a)
    }
  }
  const label = new Map()
  for (const id of nodeIds) label.set(id, id)
  const order = nodeIds.slice().sort()
  for (let sweep = 0; sweep < sweeps; sweep += 1) {
    let changed = 0
    for (const id of order) {
      const counts = new Map()
      for (const neighbour of adj.get(id) ?? []) {
        const l = label.get(neighbour)
        counts.set(l, (counts.get(l) ?? 0) + 1)
      }
      if (counts.size === 0) continue
      let bestLabel = label.get(id)
      let bestCount = -1
      for (const [l, c] of [...counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        if (c > bestCount) {
          bestCount = c
          bestLabel = l
        }
      }
      if (bestLabel !== label.get(id)) {
        label.set(id, bestLabel)
        changed += 1
      }
    }
    if (changed === 0) break
  }
  // Label propagation always overshoots: a handful of one-edge memories each
  // keep their own label forever and the report ends up claiming 21 "modules".
  // Resolution is the minimum share a module must hold to survive as its own
  // community; anything smaller is absorbed by the community it shares the most
  // edges with, which is what a coarser granularity actually means.
  const minSize = Math.max(2, Math.round(nodeIds.length * clamp(resolution, 0, 0.2)))
  let modules = new Map()
  for (const [id, l] of label) {
    if (!modules.has(l)) modules.set(l, [])
    modules.get(l).push(id)
  }
  const tooSmall = () => [...modules.entries()].filter(([, m]) => m.length < minSize)
  for (let pass = 0; pass < 4; pass += 1) {
    const small = tooSmall()
    if (small.length === 0) break
    for (const [l, members] of small) {
      if (!modules.has(l)) continue
      const tally = new Map()
      for (const id of members) {
        for (const neighbour of adj.get(id) ?? []) {
          const target = label.get(neighbour)
          if (target === undefined || target === l) continue
          tally.set(target, (tally.get(target) ?? 0) + 1)
        }
      }
      const ranked = [...tally.entries()].sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : 1))
      const host = ranked.length > 0 ? ranked[0][0] : null
      if (host === null || !modules.has(host)) {
        // An island module with no outside edge keeps its label: absorbing it
        // would be a lie about the structure, not a resolution choice.
        continue
      }
      modules.get(host).push(...members)
      for (const id of members) label.set(id, host)
      modules.delete(l)
    }
  }
  // Renumber modules by size so the ids are stable and human-readable.
  const ordered = [...modules.entries()].sort((a, b) => b[1].length - a[1].length)
  const result = new Map()
  ordered.forEach(([l, members], index) => {
    for (const id of members) result.set(id, index)
  })
  return { label: result, count: ordered.length, sizes: ordered.map(([, m]) => m.length) }
}

/**
 * Hyperedge: one episode as a joint event.
 *
 * A hyperedge is not a clique — it records that these nodes fired *together* in
 * one context, which is what lets the brain replay the whole scene instead of a
 * chain of pairwise associations.
 */
export function makeHyperedge(episodeId, nodeIds, weight = 1) {
  const members = [...new Set(nodeIds)].slice(0, 24)
  if (members.length < 2) return null
  return {
    id: 'h_' + String(episodeId).slice(0, 12),
    episode: episodeId,
    members,
    w: round(clamp(weight), 4),
    created: new Date().toISOString(),
  }
}

/**
 * Offline replay in the SO–spindle–SWR triple.
 *
 * Order: slow oscillation groups the batch, spindle carries the compressed
 * episode, ripple does the transfer. We model that as: pick the strongest recent
 * episode, walk its hyperedge members in theta-precessed order, and strengthen
 * the edges between them — the same "compressed replay" the doc describes.
 */
export function replayBatch(hyperedges, edges, options = {}) {
  const limit = Number(options.limit ?? 4)
  const gain = Number(options.gain ?? 0.03)
  if (hyperedges.length === 0) return { replayed: 0, strengthened: 0, episodes: [] }
  const edgeIndex = new Map()
  for (const edge of edges) {
    edgeIndex.set(edge.a + '|' + edge.b, edge)
    edgeIndex.set(edge.b + '|' + edge.a, edge)
  }
  const now = Number(options.now ?? Date.now())
  // Replaying the heaviest episode over and over just freezes the graph. What an
  // offline night is for is the episode that is *recent* but still *weak*: high
  // freshness times high debt (debt = how far its edges still are from saturated).
  const scored = hyperedges.map((h) => {
    const stamp = Date.parse(h.lastActiveAt ?? h.created ?? '') || 0
    const ageMs = stamp === 0 ? 0 : Math.max(0, now - stamp)
    const freshness = Math.exp(-ageMs / FRESHNESS_TAU_MS)
    const members = h.members ?? []
    let sum = 0
    let count = 0
    for (let i = 0; i < members.length; i += 1) {
      for (let j = i + 1; j < members.length; j += 1) {
        const edge = edgeIndex.get(members[i] + '|' + members[j])
        if (edge === undefined) continue
        sum += edge.w ?? 0.3
        count += 1
      }
    }
    const mean = count === 0 ? 0.3 : sum / count
    const debt = clamp(1 - mean)
    return { h, score: freshness * debt, freshness, debt }
  })
  const ranked = scored
    .sort((a, b) => (b.score - a.score) || ((b.h.w ?? 0) - (a.h.w ?? 0)))
    .slice(0, limit)
    .map((entry) => entry.h)
  let strengthened = 0
  const episodes = []
  for (const hyper of ranked) {
    const members = hyper.members ?? []
    let touched = 0
    for (let i = 0; i < members.length; i += 1) {
      for (let j = i + 1; j < members.length; j += 1) {
        const edge = edgeIndex.get(members[i] + '|' + members[j])
        if (edge === undefined) continue
        // Compressed replay only ever strengthens; it never creates an edge.
        edge.w = round(clamp((edge.w ?? 0.3) + gain * (1 - (edge.w ?? 0.3))), 4)
        edge.replayedAt = new Date().toISOString()
        touched += 1
      }
    }
    strengthened += touched
    episodes.push({
      id: hyper.id,
      members: members.length,
      weight: hyper.w ?? 0,
      compressedMs: round((members.length * 900) / COMPRESSION, 1),
      touched,
    })
  }
  return { replayed: episodes.length, strengthened, episodes }
}

/** Whole-connectome report for the status surface and the L0 panel. */
export function connectomeReport(edges, nodeIds, options = {}) {
  const degree = degreeMap(edges)
  const modules = detectModules(edges, nodeIds, 6, Number(options.resolution ?? MODULE_RESOLUTION))
  const club = kCore(degree, nodeIds, edges)
  const clusteringCoefficient = clustering(edges, nodeIds)
  const pathLength = meanPathLength(edges, nodeIds)
  const density = nodeIds.length < 2 ? 0 : (2 * edges.length) / (nodeIds.length * (nodeIds.length - 1))
  let verdict = 'fragmented'
  if (clusteringCoefficient > 0.15 && pathLength > 0 && pathLength < 4) verdict = 'small-world'
  else if (density > 0.08) verdict = 'dense'
  return {
    nodes: nodeIds.length,
    edges: edges.length,
    density: round(density, 5),
    clustering: clusteringCoefficient,
    pathLength,
    modules: modules.count,
    moduleSizes: modules.sizes.slice(0, 12),
    richClub: club.core.slice(0, 12).map((c) => ({ id: c.id, degree: c.degree })),
    kCore: { k: club.k, size: club.size, present: club.present },
    resolution: Number(options.resolution ?? MODULE_RESOLUTION),
    verdict,
    replayBands: REPLAY_BANDS,
  }
}

/** The three canonical networks the L0 panel highlights (v0.4 §7.2). */
export const NETWORKS = {
  defaultMode: ['dmn'],
  salience: ['amygdala', 'thalamus'],
  executive: ['cortex', 'striatum'],
}

/** Which canonical network a node belongs to, by organ. */
export function networkOf(organ) {
  for (const [name, organs] of Object.entries(NETWORKS)) {
    if (organs.includes(organ)) return name
  }
  return 'hippocampal'
}

/** Deterministic per-node module colour index, used by the client. */
export const moduleHue = (moduleIndex) => (hashUnit('module-hue-' + moduleIndex) + moduleIndex * 0.37) % 1
