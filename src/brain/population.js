/**
 * M2 — Population coding scale (v0.4 §6).
 *
 * Grid cells, place cells, boundary cells and head-direction cells. This is the
 * scale that decides *where* a memory sits in brain space: instead of scattering
 * nodes randomly, each node gets a coordinate from a grid-cell module set, which
 * is why memories that resemble each other end up physically close.
 *
 * Grid modules: G modules, scale ratio ≈1.4, orientations 60° apart (v0.4 §14).
 *
 * @module @local/neuro-mem/brain/population
 */

import { TAU, clamp, hashUnit, round } from './util.js'

/** Number of grid modules (v0.4 §14: G=5). */
export const GRID_MODULES = 5

/** Scale ratio between modules (≈1.4). */
export const SCALE_RATIO = 1.4

/** Base grid spacing in brain-space units. */
export const BASE_SPACING = 0.34

/** Orientation step between modules, 60° in radians. */
export const ORIENTATION_STEP = Math.PI / 3

/** Place-field radius for the attractor pool (v0.4 §14: r=32 → normalised). */
export const PLACE_RADIUS = 0.28

/** Precomputed module parameters: spacing, orientation, offset. */
export const MODULES = Array.from({ length: GRID_MODULES }, (_, i) => ({
  id: i,
  spacing: BASE_SPACING * Math.pow(SCALE_RATIO, i),
  orientation: i * ORIENTATION_STEP,
  offset: [hashUnit('grid-offset-x-' + i) * 2 - 1, hashUnit('grid-offset-y-' + i) * 2 - 1],
}))

/**
 * Firing rate of one grid module at a point.
 *
 * A triangular lattice approximated with three cosine gratings 60° apart, which
 * is the standard cheap approximation of a hexagonal grid cell.
 */
export function gridRate(module, x, y) {
  const { spacing, orientation, offset } = module
  let sum = 0
  for (let k = 0; k < 3; k += 1) {
    const angle = orientation + (k * TAU) / 3
    const px = (x + offset[0] * spacing) * Math.cos(angle)
    const py = (y + offset[1] * spacing) * Math.sin(angle)
    sum += Math.cos((TAU * (px + py)) / spacing)
  }
  return (sum / 3 + 1) / 2
}

/** The full grid-cell population vector at a point: one rate per module. */
export function gridVector(x, y) {
  return MODULES.map((m) => round(gridRate(m, x, y), 4))
}

/**
 * Inverse: find the brain-space point whose grid population best matches a
 * target vector. A coarse-to-fine search over a small lattice — cheap enough to
 * run for every ingested node.
 */
export function gridDecode(target, options = {}) {
  const resolution = Number(options.resolution ?? 13)
  let best = { x: 0, y: 0, error: Infinity }
  for (let i = 0; i < resolution; i += 1) {
    for (let j = 0; j < resolution; j += 1) {
      const x = (i / (resolution - 1)) * 2 - 1
      const y = (j / (resolution - 1)) * 2 - 1
      const vec = gridVector(x, y)
      let error = 0
      for (let k = 0; k < vec.length; k += 1) {
        const d = vec[k] - (target[k] ?? 0)
        error += d * d
      }
      if (error < best.error) best = { x, y, error }
    }
  }
  return best
}

/**
 * Place-cell code: a Gaussian bump around the node's location. Two memories near
 * each other share place fields, which is what makes the brain view cluster.
 */
export function placeCode(x, y, centres, radius = PLACE_RADIUS) {
  const code = []
  for (const c of centres) {
    const dx = x - c[0]
    const dy = y - c[1]
    const dz = (c[2] ?? 0) - 0
    const d2 = dx * dx + dy * dy + dz * dz
    code.push(round(Math.exp(-d2 / (2 * radius * radius)), 4))
  }
  return code
}

/** Boundary cell: fires when the point is close to the shell surface. */
export function boundaryRate(x, y, z, shellRadius = 1) {
  const r = Math.sqrt(x * x + y * y + z * z)
  const distance = Math.abs(shellRadius - r)
  return round(Math.exp(-(distance * distance) / 0.06), 4)
}

/**
 * Head-direction population: eight direction bins around the circle.
 * Used to give each node a stable "facing" so fibres leave it consistently.
 */
export const HD_BINS = 8

export function headDirection(seedText) {
  const angle = hashUnit('hd|' + String(seedText)) * TAU
  const rates = []
  for (let i = 0; i < HD_BINS; i += 1) {
    const bin = (i / HD_BINS) * TAU
    let delta = Math.abs(angle - bin)
    if (delta > Math.PI) delta = TAU - delta
    rates.push(round(Math.exp(-(delta * delta) / 0.5), 4))
  }
  const index = rates.indexOf(Math.max(...rates))
  return { angle: round(angle, 4), bin: index, rates }
}

/**
 * Spatial code for a memory: the coordinate the brain view should place it at.
 *
 * `organAnchor` keeps the organ identity (cortex is up, amygdala is down-left,
 * and so on) while the grid population decides the fine position inside it, so
 * two nodes about the same subject sit next to each other.
 */
export function spatialCode(text, organAnchor, options = {}) {
  const jitter = Number(options.jitter ?? 0.42)
  const gx = hashUnit('gx|' + String(text)) * 2 - 1
  const gy = hashUnit('gy|' + String(text)) * 2 - 1
  const gz = hashUnit('gz|' + String(text)) * 2 - 1
  const decoded = gridDecode(gridVector(gx, gy), { resolution: options.resolution ?? 9 })
  const x = (organAnchor?.[0] ?? 0) + (gx * 0.55 + decoded.x * 0.45) * jitter
  const y = (organAnchor?.[1] ?? 0) + (gy * 0.55 + decoded.y * 0.45) * jitter
  const z = (organAnchor?.[2] ?? 0) + gz * jitter
  return { pos: [round(x, 4), round(y, 4), round(z, 4)], grid: gridVector(gx, gy) }
}

/**
 * Criticality estimate: the branching ratio σ. Near 1 the network sits at the
 * edge of chaos, which is where memory capacity is highest.
 */
/**
 * Criticality: the branching ratio sigma.
 *
 * The old version averaged the out-degree, which is a static property of the
 * graph and therefore never moved (measured 2.215 forever). A real branching
 * ratio is a *dynamics* measure: after one synchronous step, how many neurons
 * does an active neuron recruit? sigma < 1 decays, sigma > 1 explodes, and a
 * healthy brain sits near 1.
 *
 * sigma = (active targets reached next step) / (active sources this step)
 */
export function branchingRatio(edges, activation = null, options = {}) {
  const threshold = Number(options.threshold ?? 0.12)
  const gain = Number(options.gain ?? 0.55)
  if (edges.length === 0) return { sigma: 0, verdict: 'empty', sources: 0, targets: 0 }

  if (activation === null || activation === undefined) {
    // Without an activation field we can still report structure, but we must
    // not pretend it is criticality: return the mean out-degree under its own
    // honest name.
    const out = new Map()
    for (const edge of edges) out.set(edge.a, (out.get(edge.a) ?? 0) + 1)
    const degrees = [...out.values()]
    let sum = 0
    for (const d of degrees) sum += d
    const mean = degrees.length === 0 ? 0 : sum / degrees.length
    return { sigma: round(mean, 3), verdict: 'structural-only', sources: degrees.length, targets: 0 }
  }

  const sources = []
  for (const [id, value] of activation) if (value >= threshold) sources.push(id)
  if (sources.length === 0) return { sigma: 0, verdict: 'quiet', sources: 0, targets: 0 }

  const isSource = new Set(sources)
  const reached = new Set()
  for (const edge of edges) {
    const aActive = isSource.has(edge.a)
    const bActive = isSource.has(edge.b)
    if (aActive === bActive) continue
    const sourceId = aActive ? edge.a : edge.b
    const targetId = aActive ? edge.b : edge.a
    const value = activation.get(sourceId) ?? 0
    if (value * gain * Number(edge.w ?? 0.3) >= threshold) reached.add(targetId)
  }

  const sigma = reached.size / sources.length
  let verdict = 'subcritical'
  if (sigma > 1.25) verdict = 'supercritical'
  else if (sigma >= 0.8) verdict = 'critical'
  return { sigma: round(sigma, 3), verdict, sources: sources.length, targets: reached.size }
}

/** Sparse population summary for the status surface. */
export function populationReport(nodes) {
  const organSpread = new Map()
  for (const node of nodes) {
    const pos = node.pos ?? [0, 0, 0]
    const r = Math.sqrt(pos[0] * pos[0] + pos[1] * pos[1] + pos[2] * pos[2])
    const bucket = clamp(Math.round(r * 4) / 4, 0, 2)
    organSpread.set(bucket, (organSpread.get(bucket) ?? 0) + 1)
  }
  return {
    modules: GRID_MODULES,
    spacing: round(BASE_SPACING, 3),
    ratio: SCALE_RATIO,
    radialBuckets: [...organSpread.entries()].sort((a, b) => a[0] - b[0]).map(([r, n]) => ({ r, n })),
  }
}
