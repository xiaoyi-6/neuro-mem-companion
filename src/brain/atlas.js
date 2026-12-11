/**
 * Anatomical atlas: the single source of truth for where everything sits.
 *
 * Before this module the organ anchors existed twice — once in the Host half
 * (`index.js` / `ORGAN_ANCHORS`) and once in the Client half (`client.js` /
 * `ORGAN_ANCHOR`) — so moving a structure in one place silently left the other
 * drawing the old picture. Both halves now derive from here, and the Client
 * keeps its table only as a fallback for an older Host.
 *
 * Coordinates are in brain units (bu), the frame defined by the reference
 * document: right-handed, +Y superior, +Z anterior, origin slightly above the
 * anterior commissure. `SCENE_SCALE` converts bu into the renderer's world
 * units; it is chosen so the six legacy organ anchors land on exactly the same
 * world positions they had before this file existed, which is what makes the
 * first integration a no-op for the picture and a pure win for the data.
 *
 * Nothing here touches memory: a structure is geometry and a colour, never a
 * judgement about a memory. `placeIn()` only answers "which box does this node
 * fall in", and a node that matches no structure keeps its organic anchor.
 */

import { gridVector, spatialCode } from './population.js'

/** Brain bounding box in brain units (bu). */
export const BRAIN_BOUNDS = {
  x: [-0.41, 0.41],
  y: [-0.5, 0.5],
  z: [-0.31, 0.31],
}

/** bu -> renderer world units. Matches the legacy organ anchors exactly. */
export const SCENE_SCALE = 1.5

export const ATLAS_VERSION = 1

const r3 = (v) => Math.round(v * 1000) / 1000
const scale = (v) => [r3(v[0] * SCENE_SCALE), r3(v[1] * SCENE_SCALE), r3(v[2] * SCENE_SCALE)]

/** FNV-1a over a string; deterministic and dependency free. */
function hash32(text) {
  let h = 0x811c9dc5
  const s = String(text)
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

const unit = (text, salt) => hash32(salt + '|' + String(text)) / 4294967296

// ---------------------------------------------------------------------------
// Palette (reference document chapter 5)
// ---------------------------------------------------------------------------

export const ATLAS_COLORS = {
  frontal: '#8E2A22',
  parietal: '#A93226',
  temporal: '#B8483C',
  occipital: '#C9574C',
  insula: '#D36B5F',
  cerebellum: '#A8554E',
  brainstem: '#9E6A62',
  spinal: '#C0A79E',
  thalamus: '#D97B62',
  hypothalamus: '#C25A50',
  mammillary: '#B04A42',
  amygdala: '#E04B4B',
  hippocampus: '#E8B7A0',
  dentate: '#F2D3B8',
  fornix: '#EDE6D6',
  caudate: '#9E5A5A',
  putamen: '#8E4E4E',
  pallidum: '#7C4444',
  accumbens: '#C98A82',
  substantia: '#7A5A58',
  subthalamic: '#8C6A66',
  septum: '#D8C9C0',
  claustrum: '#C4B0A8',
  pituitary: '#C98F8F',
  ventricle: '#F2E6DC',
  csf: '#FAF3EA',
  wmCorpus: '#EDE6D6',
  wmFornix: '#E7D9C6',
  wmCapsule: '#DFD6C4',
  wmCorona: '#D8CEBB',
  wmPerforant: '#E0B08E',
  wmMossy: '#D3B292',
  wmSchaffer: '#E3C9AE',
}

const hex = (value) => {
  const text = String(value).replace('#', '')
  return [
    r3(parseInt(text.slice(0, 2), 16) / 255),
    r3(parseInt(text.slice(2, 4), 16) / 255),
    r3(parseInt(text.slice(4, 6), 16) / 255),
  ]
}

// ---------------------------------------------------------------------------
// Structures
// ---------------------------------------------------------------------------

/**
 * Every entry is one drawable thing.
 *
 *   kind   lobe | nucleus | tract | ventricle | trunk | cortex_region
 *   level  L1 gross part, L2 lobe/Brodmann, L3 nucleus, L4 white matter
 *   shape  ellipsoid (default) | tube | sheet | arc
 *   lobes  which cortical lobes a tract belongs to, for filtering
 *   mirror true when the structure exists once per hemisphere
 */
const RAW_STRUCTURES = [
  // --- L1 gross parts -----------------------------------------------------
  { id: 'hemisphere_L', name: '左半球', nameEn: 'hemisphere_L', kind: 'lobe', level: 1, organ: 'cortex',
    center: [-0.16, 0.10, 0.0], radii: [0.24, 0.26, 0.30], color: 'frontal' },
  { id: 'hemisphere_R', name: '右半球', nameEn: 'hemisphere_R', kind: 'lobe', level: 1, organ: 'cortex',
    center: [0.16, 0.10, 0.0], radii: [0.24, 0.26, 0.30], color: 'frontal' },
  { id: 'cerebellum', name: '小脑', nameEn: 'cerebellum', kind: 'trunk', level: 2, organ: 'striatum',
    center: [0.0, -0.26, -0.24], radii: [0.16, 0.09, 0.10], color: 'cerebellum' },
  { id: 'brainstem', name: '脑干', nameEn: 'brainstem', kind: 'trunk', level: 2, organ: 'thalamus',
    center: [0.0, -0.22, -0.02], radii: [0.05, 0.13, 0.05], color: 'brainstem' },
  { id: 'spinal_cord', name: '脊髓', nameEn: 'spinal_cord', kind: 'trunk', level: 2, organ: 'thalamus',
    center: [0.0, -0.44, -0.04], radii: [0.018, 0.10, 0.018], color: 'spinal' },

  // --- L2 cortical lobes (mirrored) --------------------------------------
  { id: 'lobe_frontal', name: '额叶', nameEn: 'lobe_frontal', kind: 'lobe', level: 2, organ: 'cortex', mirror: true,
    center: [0.19, 0.22, 0.16], radii: [0.17, 0.15, 0.13], color: 'frontal' },
  { id: 'lobe_parietal', name: '顶叶', nameEn: 'lobe_parietal', kind: 'lobe', level: 2, organ: 'cortex', mirror: true,
    center: [0.18, 0.25, -0.09], radii: [0.15, 0.12, 0.11], color: 'parietal' },
  { id: 'lobe_temporal', name: '颞叶', nameEn: 'lobe_temporal', kind: 'lobe', level: 2, organ: 'cortex', mirror: true,
    center: [0.27, -0.06, 0.06], radii: [0.11, 0.09, 0.15], color: 'temporal' },
  { id: 'lobe_occipital', name: '枕叶', nameEn: 'lobe_occipital', kind: 'lobe', level: 2, organ: 'cortex', mirror: true,
    center: [0.15, 0.12, -0.26], radii: [0.13, 0.11, 0.09], color: 'occipital' },
  { id: 'lobe_insula', name: '岛叶', nameEn: 'lobe_insula', kind: 'lobe', level: 2, organ: 'cortex', mirror: true,
    center: [0.22, 0.02, 0.08], radii: [0.05, 0.05, 0.06], color: 'insula' },

  // --- L3 subcortical nuclei ---------------------------------------------
  { id: 'thalamus', name: '丘脑', nameEn: 'thalamus', kind: 'nucleus', level: 3, organ: 'thalamus', mirror: true,
    center: [0.042, -0.02, -0.02], radii: [0.055, 0.045, 0.055], color: 'thalamus' },
  { id: 'hypothalamus', name: '下丘脑', nameEn: 'hypothalamus', kind: 'nucleus', level: 3, organ: 'thalamus', mirror: true,
    center: [0.032, -0.105, 0.02], radii: [0.030, 0.025, 0.035], color: 'hypothalamus' },
  { id: 'mammillary_body', name: '乳头体', nameEn: 'mammillary_body', kind: 'nucleus', level: 3, organ: 'thalamus', mirror: true,
    center: [0.022, -0.148, 0.03], radii: [0.015, 0.015, 0.015], color: 'mammillary' },
  { id: 'amygdala', name: '杏仁核', nameEn: 'amygdala', kind: 'nucleus', level: 3, organ: 'amygdala', mirror: true,
    center: [0.2267, -0.1467, 0.16], radii: [0.035, 0.030, 0.035], color: 'amygdala' },
  { id: 'hippocampus', name: '海马', nameEn: 'hippocampus', kind: 'nucleus', level: 3, organ: 'hippocampus', mirror: true,
    center: [0.28, -0.08, -0.12], radii: [0.13, 0.05, 0.06], color: 'hippocampus', shape: 'tube' },
  { id: 'dentate_gyrus', name: '齿状回', nameEn: 'dentate_gyrus', kind: 'nucleus', level: 3, organ: 'hippocampus', mirror: true,
    center: [0.275, -0.072, -0.13], radii: [0.09, 0.030, 0.045], color: 'dentate', shape: 'arc' },
  { id: 'caudate', name: '尾状核', nameEn: 'caudate', kind: 'nucleus', level: 3, organ: 'striatum', mirror: true,
    center: [0.10, 0.02, 0.02], radii: [0.05, 0.04, 0.07], color: 'caudate' },
  { id: 'putamen', name: '壳核', nameEn: 'putamen', kind: 'nucleus', level: 3, organ: 'striatum', mirror: true,
    center: [0.20, -0.02, 0.02], radii: [0.055, 0.045, 0.065], color: 'putamen' },
  { id: 'globus_pallidus', name: '苍白球', nameEn: 'globus_pallidus', kind: 'nucleus', level: 3, organ: 'striatum', mirror: true,
    center: [0.165, -0.035, 0.01], radii: [0.030, 0.035, 0.045], color: 'pallidum' },
  { id: 'nucleus_accumbens', name: '伏隔核', nameEn: 'nucleus_accumbens', kind: 'nucleus', level: 3, organ: 'striatum', mirror: true,
    center: [0.062, -0.06, 0.10], radii: [0.025, 0.020, 0.025], color: 'accumbens' },
  { id: 'substantia_nigra', name: '黑质', nameEn: 'substantia_nigra', kind: 'nucleus', level: 3, organ: 'striatum', mirror: true,
    center: [0.05, -0.13, -0.03], radii: [0.020, 0.012, 0.030], color: 'substantia' },
  { id: 'subthalamic_nucleus', name: '底丘脑核', nameEn: 'subthalamic_nucleus', kind: 'nucleus', level: 3, organ: 'striatum', mirror: true,
    center: [0.08, -0.12, -0.02], radii: [0.015, 0.015, 0.015], color: 'subthalamic' },
  { id: 'septum', name: '隔区', nameEn: 'septum', kind: 'nucleus', level: 3, organ: 'dmn',
    center: [0.0, -0.02, 0.10], radii: [0.020, 0.030, 0.020], color: 'septum' },
  { id: 'claustrum', name: '屏状核', nameEn: 'claustrum', kind: 'nucleus', level: 3, organ: 'cortex', mirror: true,
    center: [0.235, 0.0, 0.05], radii: [0.008, 0.040, 0.050], color: 'claustrum' },
  { id: 'pituitary', name: '垂体', nameEn: 'pituitary', kind: 'nucleus', level: 3, organ: 'thalamus',
    center: [0.0, -0.20, 0.05], radii: [0.020, 0.020, 0.020], color: 'pituitary' },

  // --- L4 white-matter tracts --------------------------------------------
  { id: 'corpus_callosum', name: '胼胝体', nameEn: 'corpus_callosum', kind: 'tract', level: 4, organ: 'cortex',
    color: 'wmCorpus', shape: 'arc',
    points: [[-0.16, 0.10, 0.20], [-0.10, 0.16, 0.24], [0.0, 0.18, 0.25], [0.10, 0.16, 0.24], [0.16, 0.10, 0.20],
      [0.10, 0.06, -0.18], [0.0, 0.05, -0.22], [-0.10, 0.06, -0.18]] },
  { id: 'fornix', name: '穹窿', nameEn: 'fornix', kind: 'tract', level: 4, organ: 'hippocampus', mirror: true,
    color: 'wmFornix', shape: 'arc',
    points: [[0.28, -0.08, -0.12], [0.22, -0.02, 0.02], [0.12, 0.02, 0.08], [0.03, -0.02, 0.06],
      [0.022, -0.12, 0.04], [0.022, -0.148, 0.03]] },
  { id: 'internal_capsule', name: '内囊', nameEn: 'internal_capsule', kind: 'tract', level: 4, organ: 'striatum', mirror: true,
    color: 'wmCapsule', shape: 'arc',
    points: [[0.14, -0.02, 0.12], [0.13, 0.04, 0.06], [0.12, 0.10, 0.0], [0.12, 0.18, -0.04]] },
  { id: 'corona_radiata', name: '放射冠', nameEn: 'corona_radiata', kind: 'tract', level: 4, organ: 'cortex', mirror: true,
    color: 'wmCorona', shape: 'arc',
    points: [[0.12, 0.18, -0.04], [0.14, 0.24, 0.02], [0.16, 0.27, 0.10], [0.17, 0.28, -0.10]] },
  { id: 'perforant_path', name: '穿通通路', nameEn: 'perforant_path', kind: 'tract', level: 4, organ: 'hippocampus', mirror: true,
    color: 'wmPerforant', shape: 'arc',
    points: [[0.32, -0.02, 0.06], [0.30, -0.05, -0.04], [0.28, -0.07, -0.11], [0.275, -0.072, -0.13]] },
  { id: 'mossy_fiber', name: '苔藓纤维', nameEn: 'mossy_fiber', kind: 'tract', level: 4, organ: 'hippocampus', mirror: true,
    color: 'wmMossy', shape: 'arc',
    points: [[0.275, -0.072, -0.13], [0.282, -0.075, -0.125], [0.288, -0.078, -0.118]] },
  { id: 'schaffer_collateral', name: 'Schaffer 侧支', nameEn: 'schaffer_collateral', kind: 'tract', level: 4,
    organ: 'hippocampus', mirror: true, color: 'wmSchaffer', shape: 'arc',
    points: [[0.288, -0.078, -0.118], [0.290, -0.082, -0.108], [0.286, -0.085, -0.100]] },

  // --- L4 ventricles ------------------------------------------------------
  { id: 'ventricle_lateral', name: '侧脑室', nameEn: 'ventricle_lateral', kind: 'ventricle', level: 4, organ: 'cortex', mirror: true,
    center: [0.075, 0.05, 0.0], radii: [0.045, 0.055, 0.16], color: 'ventricle', shape: 'sheet' },
  { id: 'ventricle_third', name: '第三脑室', nameEn: 'ventricle_third', kind: 'ventricle', level: 4, organ: 'thalamus',
    center: [0.0, -0.01, 0.0], radii: [0.006, 0.055, 0.020], color: 'ventricle', shape: 'sheet' },
  { id: 'ventricle_fourth', name: '第四脑室', nameEn: 'ventricle_fourth', kind: 'ventricle', level: 4, organ: 'thalamus',
    center: [0.0, -0.20, -0.06], radii: [0.018, 0.025, 0.020], color: 'ventricle', shape: 'sheet' },
  { id: 'cerebral_aqueduct', name: '中脑水管', nameEn: 'cerebral_aqueduct', kind: 'ventricle', level: 4, organ: 'thalamus',
    center: [0.0, -0.13, -0.04], radii: [0.005, 0.045, 0.005], color: 'csf', shape: 'tube' },
]

/** Expand `mirror: true` entries into an L and an R variant. */
function expand(items) {
  const out = []
  for (const item of items) {
    if (item.mirror !== true) {
      out.push(freezeStructure(item, item.id, 1))
      continue
    }
    out.push(freezeStructure(item, item.id + '_L', -1))
    out.push(freezeStructure(item, item.id + '_R', 1))
  }
  return out
}

function freezeStructure(item, id, side) {
  const flip = (v) => [r3(v[0] * side), v[1], v[2]]
  const record = {
    id,
    name: side < 0 ? item.name + '（左）' : item.name + '（右）',
    nameEn: id,
    kind: item.kind,
    level: item.level,
    organ: item.organ,
    side,
    shape: item.shape ?? 'ellipsoid',
    color: hex(ATLAS_COLORS[item.color] ?? '#9FB0C8'),
    colorName: item.color,
    sourceId: item.id,
  }
  if (Array.isArray(item.center)) record.center = flip(item.center)
  if (Array.isArray(item.radii)) record.radii = item.radii.slice()
  if (Array.isArray(item.points)) record.points = item.points.map(flip)
  // World-space centre for the renderer; tracts get the midpoint of their arc.
  const centre = record.center ?? midpoint(item.points ?? [[0, 0, 0]])
  record.world = scale(centre)
  record.worldRadii = (record.radii ?? [0.02, 0.02, 0.02]).map((v) => r3(v * SCENE_SCALE))
  return Object.freeze(record)
}

function midpoint(points) {
  if (points.length === 0) return [0, 0, 0]
  const sum = [0, 0, 0]
  for (const p of points) {
    sum[0] += p[0]
    sum[1] += p[1]
    sum[2] += p[2]
  }
  return [sum[0] / points.length, sum[1] / points.length, sum[2] / points.length]
}

export const STRUCTURES = Object.freeze(expand(RAW_STRUCTURES))

export const STRUCTURE_BY_ID = new Map(STRUCTURES.map((s) => [s.id, s]))

// ---------------------------------------------------------------------------
// Organ -> structures
// ---------------------------------------------------------------------------

/**
 * The six organs keep their identity: every memory still belongs to exactly one
 * organ. An organ may now own several structures, which is what lets "the
 * hippocampus organ" be a C-shaped tube plus a dentate gyrus plus a fornix
 * instead of one anonymous ball.
 *
 * The anchors are written in bu and chosen so `anchor * SCENE_SCALE` reproduces
 * the pre-atlas world positions to the last decimal.
 */
export const ORGAN_ATLAS = Object.freeze({
  cortex: { anchor: [0, 0.12, 0], structures: ['lobe_frontal', 'lobe_parietal', 'lobe_temporal', 'lobe_occipital', 'lobe_insula', 'claustrum', 'ventricle_lateral'] },
  hippocampus: { anchor: [-0.28, -0.08, -0.12], structures: ['hippocampus', 'dentate_gyrus', 'fornix', 'perforant_path', 'mossy_fiber', 'schaffer_collateral'] },
  striatum: { anchor: [0.2267, -0.04, 0.04], structures: ['caudate', 'putamen', 'globus_pallidus', 'nucleus_accumbens', 'substantia_nigra', 'subthalamic_nucleus', 'internal_capsule', 'cerebellum'] },
  amygdala: { anchor: [-0.2267, -0.1467, 0.16], structures: ['amygdala'] },
  thalamus: { anchor: [0.0133, -0.1067, -0.0267], structures: ['thalamus', 'hypothalamus', 'mammillary_body', 'pituitary', 'ventricle_third', 'ventricle_fourth', 'cerebral_aqueduct', 'brainstem', 'spinal_cord'] },
  dmn: { anchor: [0, 0.2267, 0.2267], structures: ['septum'] },
})

export const ORGAN_IDS = Object.freeze(Object.keys(ORGAN_ATLAS))

/** World-space anchor for an organ, in renderer units. */
export function anchorOf(organ) {
  const entry = ORGAN_ATLAS[organ]
  if (entry === undefined) return [0, 0, 0]
  return scale(entry.anchor)
}

/** Structures owned by an organ, expanded to their mirrored halves. */
export function structuresFor(organ) {
  const entry = ORGAN_ATLAS[organ]
  if (entry === undefined) return []
  const out = []
  for (const base of entry.structures) {
    for (const structure of STRUCTURES) {
      if (structure.sourceId === base) out.push(structure)
    }
  }
  return out
}

/**
 * Deterministically choose which structure a memory belongs to.
 *
 * Weighted by volume so a memory is more likely to land in a big lobe than in a
 * 0.015 bu nucleus, but every structure stays reachable: a rare structure with
 * nothing in it cannot be explored, and exploration is the point of the view.
 */
const STRUCTURE_POOLS = new Map()

function poolFor(organ) {
  const cached = STRUCTURE_POOLS.get(organ)
  if (cached !== undefined) return cached
  const list = structuresFor(organ)
  if (list.length === 0) {
    STRUCTURE_POOLS.set(organ, [])
    return []
  }
  // Cumulative weights: ellipsoid volume, floored so a thin tract still gets
  // picked occasionally instead of never.
  const weights = list.map((s) => {
    const [rx, ry, rz] = s.worldRadii ?? [0.02, 0.02, 0.02]
    return Math.max(0.05, rx * ry * rz)
  })
  const total = weights.reduce((a, b) => a + b, 0)
  const cumulative = []
  let run = 0
  for (const w of weights) {
    run += w / total
    cumulative.push(run)
  }
  const pool = { list, cumulative }
  STRUCTURE_POOLS.set(organ, pool)
  return pool
}

export function pickStructure(organ, seed) {
  const pool = poolFor(organ)
  if (pool === undefined || pool.list === undefined || pool.list.length === 0) return null
  const u = unit(seed, 'structure')
  for (let i = 0; i < pool.cumulative.length; i += 1) {
    if (u <= pool.cumulative[i]) return pool.list[i]
  }
  return pool.list[pool.list.length - 1]
}

/**
 * Place one memory in the scene.
 *
 * The positional maths is delegated to `spatialCode` on purpose: this module's
 * job is to say *which structure*, not to invent a second layout algorithm that
 * would drift away from the first one.
 */
export function placeIn(organ, seed, options = {}) {
  const anchor = anchorOf(organ)
  const code = spatialCode(String(seed), anchor, options)
  const structure = pickStructure(organ, seed)
  return {
    pos: code.pos,
    grid: code.grid,
    structure: structure === null ? null : structure.id,
    organ,
  }
}

/** Everything the Client needs once at startup. */
export function atlasSnapshot() {
  return {
    version: ATLAS_VERSION,
    scale: SCENE_SCALE,
    bounds: BRAIN_BOUNDS,
    anchors: Object.fromEntries(ORGAN_IDS.map((id) => [id, anchorOf(id)])),
    organs: ORGAN_IDS.map((id) => ({
      id,
      anchor: anchorOf(id),
      structures: structuresFor(id).map((s) => s.id),
    })),
    structures: STRUCTURES,
  }
}

/** Grid coordinate helper re-exported so callers do not import two modules. */
export { gridVector }

// --- moved from index.js (refactor batch 1): placement cluster ---
/**
 * Deterministic position for a memory, derived from its id.
 *
 * The maths moved into the atlas so that "which structure does this belong to"
 * and "where inside that structure does it sit" are answered by one function
 * instead of two that could disagree. The signature is unchanged because three
 * call sites already depend on it.
 */
// placeIn() is deterministic for a given (organ, seed), but snapshot() asks it
// once per node on every poll. At six thousand nodes that was four hundred
// milliseconds per frame of pure recomputation — enough to block the event loop
// long enough for the browser to give up and report "Failed to fetch". The
// answer never changes, so it is memoised. The table is bounded by the number
// of distinct ids the brain has seen and is cleared if that ever gets silly.
const PLACE_CACHE = new Map()

export function placeInCached(id, organ) {
  const key = String(organ) + '\u0000' + String(id)
  const hit = PLACE_CACHE.get(key)
  if (hit !== undefined) return hit
  const value = placeIn(organ, String(id))
  if (PLACE_CACHE.size > 400000) PLACE_CACHE.clear()
  PLACE_CACHE.set(key, value)
  return value
}

export function scatter(id, organ) {
  return placeInCached(id, organ).pos
}

/** Which anatomical structure a memory lands in, for colouring and drill-down. */
export function structureOf(id, organ) {
  return placeInCached(id, organ).structure
}
