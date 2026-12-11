// Engine: graph, activation, digest, injection and the route-facing core.
//
// Moved out of index.js in refactor batch 1. Owns its tuning constants
// (phases, organs, decay rates, digest windows, modulator targets) and
// every brain-module import it needs, so index.js only wires routes.
import { createHash, randomUUID } from 'node:crypto'
import { applyRetirement } from './edge-life.js'
import { sweepExpiredTags } from './synapse.js'
import { ASSOCIATION_REBUILD_DELTA, associationSentence, findAssociations } from './associative.js'
import { scatter, structureOf, anchorOf, structuresFor } from './atlas.js'
import { terms, clamp, nowIso, localClock, headline, hashToUnit } from './util.js'
import { hasSecret, isRedactionStub, redactSecrets, secretTags, stubLabel } from './secret-guard.js'
import { quarantineRedactionStubs } from './hygiene.js'
import { activeForgetting } from './forgetting.js'
import { rekindlePair } from './rekindle.js'
import { createTopicLimiter } from './topic-share.js'
// Backfill decodes DSH session logs itself; batch 3 moved the zstd frame
// walker and turn parser here after the batch-1 split left Engine calling
// index.js module-level helpers across a module boundary.
import { readZstdText, sessionTurns } from './session-log.js'

const PHASES = ['encode', 'retrieve', 'reconsolidate', 'offline', 'forget', 'wander', 'prospect']

/** Six organs mapped onto brain anatomy (v0.6 §4). */
const ORGANS = [
  { id: 'cortex', label: '皮层 · 预测生成模型', color: [0.86, 0.30, 0.24] },
  { id: 'hippocampus', label: '海马 · 情景索引与补全', color: [0.95, 0.66, 0.55] },
  { id: 'striatum', label: '纹状体 · 程序与习惯', color: [0.96, 0.82, 0.66] },
  { id: 'amygdala', label: '杏仁核 · 情绪标记', color: [1.0, 0.44, 0.36] },
  { id: 'thalamus', label: '丘脑 · 调质路由', color: [0.80, 0.48, 0.44] },
  { id: 'dmn', label: 'DMN · 自发思绪与自我叙事', color: [0.98, 0.86, 0.76] },
]

/**
 * Fixed organ centroids in brain space (v0.6: no force-directed layout).
 *
 * Derived from brain/atlas.js rather than written out again. The values are the
 * same numbers they have always been — the atlas was calibrated so that
 * `anchor * SCENE_SCALE` reproduces them exactly — so this refactor is invisible
 * in the rendered scene and only removes the chance of the two halves drifting.
 */
export const ORGAN_ANCHORS = {
  cortex: anchorOf('cortex'),
  hippocampus: anchorOf('hippocampus'),
  striatum: anchorOf('striatum'),
  amygdala: anchorOf('amygdala'),
  thalamus: anchorOf('thalamus'),
  dmn: anchorOf('dmn'),
}

const EBBINGHAUS_TAU = 6.5 // days, R = e^(-t/S)
const ACTIVATION_DECAY = 0.86
const SPREAD_GAIN = 0.55
const HEBBIAN_ETA = 0.012
const CONSOLIDATE_THRESHOLD = 3
// The digest is injected on every turn. Anything repeated verbatim is paid for
// again and again while telling the model nothing it did not already read, so
// each entry has to stay out of the digest for a few turns before it can return.
const DIGEST_REPEAT_WINDOW = 4
// One "turn" for the repeat window is a slice of wall time, not a render.
// Counting renders made fresh() non-idempotent: the act of reading the digest
// advanced the window and changed what the next reader saw.
const DIGEST_TURN_MS = 60 * 1000
// A four-turn window stops immediate stutter but nothing older: the same hot
// node came back every fifth turn forever. Content is what actually repeats, so
// entries are also remembered by a stable hash of their text for a far longer
// window. The epoch window stays as the cheap first gate.
// Held by wall clock, not by call count: each reminder assembles the digest a
// dozen times in a row, so an epoch-based window burned out in minutes and the
// digest collapsed to counters with nothing to read.
const DIGEST_CONTENT_WINDOW_MS = 25 * 60 * 1000
const DIGEST_CONTAINED_MAX = 4000
// A thought older than this is no longer a thought - it is a quotation.
const THOUGHT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
// One thought line should not be able to eat the whole digest.
const THOUGHT_DISPLAY_MAX = 180

// The client renders each runtime-context section truncated to 20k characters,
// but the model itself is handed the whole thing. Splitting the digest into
// several named sections therefore removes the display cap completely instead
// of shrinking what she gets to remember: the budget is per section, so more
// sections mean more room, and a section whose text is empty is filtered out
// before it ever reaches the panel.
const DIGEST_SECTION_CHARS = 16000
const DIGEST_SECTION_CACHE_MS = 2000
// One turn is a few seconds; inside it the digest must not change.
const DIGEST_TEXT_CACHE_MS = 8000
// Titles are keyed by the block's own header line, not by position: a turn with
// no hot nodes would otherwise show its chapter list under a "hottest" heading,
// which is worse than no heading at all. The label travels inside the block text
// because context names must be unique and stable at registration time.
const DIGEST_SECTION_LABELS = {
  '': '概览',
  'hot-nodes:': '此刻最热',
  'recent-chapters:': '会话章节',
  'recent-feed:': '最近输入',
  'spontaneous-thoughts:': '自发念头',
  'open-loops:': '未完成的事',
}
// A memory that has to fit in a fixed number of boxes is a memory with a
// ceiling, and this brain is not allowed to have one. The slot count is kept
// only as a sanity bound so a malformed digest cannot loop forever.
const DIGEST_SECTION_SLOTS = 4096

// ---------------------------------------------------------------------------
// Neuromodulator drift
// ---------------------------------------------------------------------------
//
// A phase is a target, not a value. MODULATOR_TARGET holds where each phase
// wants the mix to settle; the live mix relaxes toward it instead of snapping.
// Without this the six numbers were constants of the switch statement and the
// digest reported the same line all day.

const MODULATOR_TARGET = {
  encode: { ach: 0.85, ne: 0.4, da: 0.55 },
  retrieve: { ach: 0.6, ne: 0.55, da: 0.5 },
  reconsolidate: { ach: 0.5, ne: 0.7, da: 0.65 },
  offline: { ach: 0.3, ne: 0.2, serotonin: 0.8 },
  forget: { ach: 0.35, cortisol: 0.5 },
  wander: { da: 0.45, serotonin: 0.75, ne: 0.25 },
  prospect: { da: 0.7, ne: 0.45 },
}

/** How fast the live mix chases the phase target, per tick. */
const MODULATOR_DRIFT = 0.012
/** Amplitude of the slow breath, as a fraction of one unit. */
const MODULATOR_BREATH = 0.05
/** One full breath, in milliseconds. Slow enough to read as mood. */
const MODULATOR_PERIOD_MS = 3 * 60 * 1000

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

export class Engine {
  constructor({ store, log, flags }) {
    this.store = store
    this.log = log
    // 【忆质 · 伴生版】flags 由 root index.js 传入。persona 默认关闭时，
    // 道德向量冻结为全 0.5 中立值（不加载、不演化），一切以宿主的当轮
    // 要求为主旨；宿主开启人格开关后，loadEthics() 会恢复真实读数。
    this.flags = flags || { persona: false, mirror: false }
    this.graph = store.loadGraph()
    // A key pasted into chat months ago was still sitting in a label, and the
    // label is exactly what the digest quotes back into every turn. Clean the
    // graph before anything can read it; the pass is idempotent and recorded.
    this.lastSecretRedact = null
    this.redactSecretsInGraph()
    // Association pairs are expensive (quadratic) and change slowly; keep them
    // next to the graph they were computed from.
    this.associationCache = null
    this.activation = new Map()
    // A label that is nothing but a redaction marker records an event whose
    // content is unrecoverable: it cannot be recalled, it only holds a hot seat
    // and can be quoted back into prompts. Quarantine the ones history already
    // wrote — re-describe the label ("a credential was provided"), put the node
    // to sleep and floor its edges — then drop it from the live set. The pass is
    // non-destructive and idempotent, so a restart costs one label scan.
    const stubReport = quarantineRedactionStubs(this.graph)
    if (stubReport.changed > 0) {
      for (const id of stubReport.ids) this.activation.delete(id)
      this.store.saveGraph(this.graph)
    }
    this.lastStubQuarantine = { ...stubReport, at: Date.now() }
    this.phase = 'encode'
    this.phaseSince = Date.now()
    // A hot reload can leave an older instance still holding the systemPrompt
    // slot while HTTP routes land on a newer one. Counting constructions and
    // stamping a build tag makes that split observable from /diag.
    globalThis.__neuromemEngines = Number(globalThis.__neuromemEngines ?? 0) + 1
    this.engineOrdinal = globalThis.__neuromemEngines
    // Constructions are cumulative and only ever go up, so the counter alone
    // cannot tell a healthy restart from a leak. The registry below tracks the
    // instances that are still reachable, and apply() removes its own engine
    // from it on dispose. live > 1 after a reload means an old instance was
    // never torn down, which is the state that produced the split brain.
    if (globalThis.__neuromemLive === undefined || globalThis.__neuromemLive === null) {
      globalThis.__neuromemLive = new Set()
    }
    globalThis.__neuromemLive.add(this)
    // Hot reloads construct a new engine without necessarily disposing the
    // old one, and the old instance may still own the systemPrompt slot. The
    // digest readers below therefore look up the newest instance instead of
    // trusting the closure, so every registration renders current data.
    globalThis.__neuromemEngine = this
    this.neuromodulators = { da: 0.5, ach: 0.6, ne: 0.3, serotonin: 0.6, cortisol: 0.2, amygdala: 0.3 }
    this.selfEthics = this.flags.persona ? this.loadEthics() : this.neutralEthics()
    this.pulses = []
    this.pulseSeq = 0
    this.tick = 0
    /** Live feed of everything the brain has absorbed, newest last. */
    this.feed = []
    this.ingested = 0
    this.thoughts = this.store.readLines(this.store.thoughtPath, 60)
    this.lastUserNode = null
    this.lastAssistantNode = null
    this.lastIngest = ''
    // Timestamp of the newest DMN thought. Seeded from the log so a restart
    // does not look like eleven days of silence and does not flood either.
    const lastThought = this.thoughts.length > 0 ? this.thoughts[this.thoughts.length - 1] : null
    const lastThoughtAt = lastThought !== null ? Date.parse(lastThought.at) : Number.NaN
    this.lastThoughtAtMs = Number.isFinite(lastThoughtAt) ? lastThoughtAt : 0
    // tool/call carries both the name and the callId; tool/result carries only
    // the callId. One "last tool name" field mislabels results whenever two
    // calls are in flight at once, so the association is kept per call.
    this.toolNames = new Map()
  }

  loadEthics() {
    const rows = this.store.readLines(this.store.ethicsPath, 1)
    if (rows.length === 0) {
      return this.neutralEthics()
    }
    return rows[rows.length - 1]
  }

  /**
   * 【忆质 · 伴生版】人格关闭时的道德向量：全 0.5 中立、冻结。不是故障。
   * 摘要里看到 ethics 全 0.5 时，是因为宿主还没开启人格开关，一切以宿主
   * 当轮要求为主旨——这正是特别版的要求 4。
   */
  neutralEthics() {
    return {
      care: 0.5,
      honesty: 0.5,
      tact: 0.5,
      curiosity: 0.5,
      boundary: 0.5,
      selfProtection: 0.5,
      aesthetics: 0.5,
      intimacy: 0.5,
      restraint: 0.5,
      updatedAt: nowIso(),
    }
  }

  /** Activation-spreading step: A(t+1) = clamp(A(t)*decay + Σ w·A_j + cue). */
  step(cueIds = []) {
    this.tick += 1
    this.applyPhaseModulation()
    const next = new Map()
    for (const [id, value] of this.activation) next.set(id, value * ACTIVATION_DECAY)

    const byId = new Map(this.graph.nodes.map((n) => [n.id, n]))
    const neighbours = new Map()
    for (const edge of this.graph.edges) {
      if (!neighbours.has(edge.a)) neighbours.set(edge.a, [])
      if (!neighbours.has(edge.b)) neighbours.set(edge.b, [])
      neighbours.get(edge.a).push(edge)
      neighbours.get(edge.b).push(edge)
    }

    for (const [id, value] of [...next]) {
      if (value < 0.01) {
        next.delete(id)
        continue
      }
      for (const edge of neighbours.get(id) ?? []) {
        const other = edge.a === id ? edge.b : edge.a
        if (!byId.has(other)) continue
        const gain = SPREAD_GAIN * edge.w
        next.set(other, clamp((next.get(other) ?? 0) + value * gain, 0, 1))
      }
    }

    for (const id of cueIds) {
      if (!byId.has(id)) continue
      next.set(id, clamp((next.get(id) ?? 0) + 0.55, 0, 1))
    }

    this.activation = next
    this.emitPulses(neighbours)
    return this.activation
  }

  /** Turn the strongest activations into visual pulses the client animates. */
  emitPulses(neighbours) {
    const ranked = [...this.activation.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)
    for (const [id, value] of ranked) {
      if (value < 0.12) continue
      const edges = neighbours.get(id) ?? []
      if (edges.length === 0) continue
      const edge = edges[Math.floor(hashToUnit(id + this.tick) * edges.length) % edges.length]
      const from = edge.a === id ? edge.a : edge.b
      const to = edge.a === id ? edge.b : edge.a
      this.pulses.push({
        id: `p${++this.pulseSeq}`,
        from,
        to,
        kind: this.pulseKind(),
        strength: Number(value.toFixed(3)),
        t: Date.now(),
      })
    }
    if (this.pulses.length > 4000) this.pulses = this.pulses.slice(-4000)
  }

  pulseKind() {
    const roll = Math.random()
    if (roll < 0.12) return 'broadcast' // GNW ignition, white
    if (roll < 0.42) return 'affect' // amygdala / DA, orange
    if (roll < 0.62) return 'modulator' // thalamus, violet
    return 'content' // cyan
  }

  // -------------------------------------------------------------------
  // Edge life — a learned link can stop being true without being deleted
  // -------------------------------------------------------------------
  //
  // Only edges the mind *learned* may retire. A persona spine or a chapter
  // membership is a structural fact: it was never a hypothesis, so there is
  // nothing for experience to falsify. An association or a co-activation
  // synapse, on the other hand, is a guess that two things belong together,
  // and guesses should be allowed to die.
  //
  // Retirement is not deletion. The edge moves to graph.invalidEdges with the
  // moment and the reason it was retired, so a later question ("did I ever
  // connect these two?") is still answerable, and so a genuine re-learning of
  // the same pair can be seen as a revival rather than a first meeting.

  _retireStaleEdges(now = Date.now()) {
    return applyRetirement(this.graph, now)
  }

  /** Hebbian potentiation: co-active endpoints strengthen their edge. */
  potentiate() {
    const hot = new Set(
      [...this.activation.entries()].filter(([, v]) => v > 0.4).map(([id]) => id),
    )
    if (hot.size < 2) return
    let touched = 0
    for (const edge of this.graph.edges) {
      if (hot.has(edge.a) && hot.has(edge.b)) {
        edge.w = clamp(edge.w + HEBBIAN_ETA * (1 - edge.w), 0, 1)
        edge.lastUsed = nowIso()
        touched += 1
      }
    }
    if (touched > 0) this.store.saveGraph(this.graph)
  }

  /** Ebbinghaus decay and the active-forgetting pass. */
  decay() {
    const now = Date.now()
    for (const node of this.graph.nodes) {
      const ageDays = (now - Date.parse(node.lastAccess ?? node.created ?? nowIso())) / 86400000
      const stability = Math.max(0.5, node.stability ?? 1)
      node.strength = Number(Math.exp(-ageDays / (EBBINGHAUS_TAU * stability)).toFixed(4))
    }
  }

  /** Consolidate: a node retrieved enough times gains stability and drifts to cortex. */
  consolidate() {
    let changed = 0
    for (const node of this.graph.nodes) {
      if ((node.traceCount ?? 0) >= CONSOLIDATE_THRESHOLD && node.organ === 'hippocampus') {
        node.organ = 'cortex'
        node.stability = Number(((node.stability ?? 1) * 1.35).toFixed(3))
        node.consolidatedAt = nowIso()
        node.pos = scatter(node.id, 'cortex')
        changed += 1
      }
    }
    if (changed > 0) this.store.saveGraph(this.graph)
    return changed
  }

  setPhase(phase) {
    if (!PHASES.includes(phase) || phase === this.phase) return this.phase
    this.phase = phase
    this.phaseSince = Date.now()
    this.store.appendPhase({ phase, at: nowIso() })
    return this.phase
  }

  /**
   * Phase drives the modulator mix, which drives salience and recall gain.
   *
   * The phase only decides where the mix wants to go; the live value is pulled
   * toward it a little at a time, then nudged by a slow breath. Two consecutive
   * digests therefore never report the same six numbers, and a long stretch in
   * one phase still reads as drift rather than as a stuck readout.
   *
   * `snap` is for the two places that mean "the phase just changed, show me
   * where it lands": startup and POST /phase. Everything else drifts.
   */
  applyPhaseModulation(now = Date.now(), snap = false) {
    const m = this.neuromodulators
    const target = MODULATOR_TARGET[this.phase] ?? {}
    const breath = Math.sin(now / MODULATOR_PERIOD_MS) * MODULATOR_BREATH
    for (const [key, goal] of Object.entries(target)) {
      const current = Number(m[key] ?? goal)
      // The breath belongs inside the drift term, not beside it: adding a
      // constant offset on every tick accumulates without bound and pins the
      // value at 1.0. Folded in this way the equilibrium is goal + breath.
      const aim = goal + breath
      const pulled = snap ? aim : current + (aim - current) * MODULATOR_DRIFT
      m[key] = clamp(pulled, 0, 1)
    }
    // Arousal that belongs to no phase still has to come back down on its own,
    // otherwise one hard week would raise cortisol for good.
    for (const key of ['cortisol', 'amygdala']) {
      if (Object.prototype.hasOwnProperty.call(target, key)) continue
      const current = Number(m[key] ?? 0.2)
      m[key] = clamp(current + (0.2 - current) * MODULATOR_DRIFT, 0, 1)
    }
    return m
  }

  addNode({ label, organ, kind, tags, content, role }) {
    // There is no node ceiling and there never will be again: a memory that is
    // refused at the door is indistinguishable from one that was deleted. Growth
    // is the point; capacity planning is a deployment concern, not a rule of hers.
    const id = `n_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`
    const node = {
      id,
      label,
      kind: kind ?? 'episode',
      organ: organ ?? 'hippocampus',
      tags: Array.isArray(tags) ? tags : [],
      content: content ?? '',
      // Who produced this memory. Without it a later reader cannot tell my own
      // sentence from something that was said to me, which is exactly the bug
      // that let my replies be counted as promises made to me.
      role: role ?? null,
      pos: scatter(id, organ ?? 'hippocampus'),
      salience: 0.5,
      strength: 1,
      stability: 1,
      traceCount: 0,
      created: nowIso(),
      lastAccess: nowIso(),
    }
    this.graph.nodes.push(node)
    return node
  }

  link(a, b, weight = 0.5, kind = 'assoc') {
    if (a === b) return null
    const exists = this.graph.edges.find(
      (e) => (e.a === a && e.b === b) || (e.a === b && e.b === a),
    )
    if (exists !== undefined) return exists
    const edge = { id: `e_${randomUUID().slice(0, 8)}`, a, b, w: weight, kind, created: nowIso() }
    this.graph.edges.push(edge)
    return edge
  }

  // -------------------------------------------------------------------
  // Live ingestion — every conversation feeds this one brain
  // -------------------------------------------------------------------

  /**
   * Replay every past session log into this brain.
   *
   * One session becomes one cortical "chapter" node plus its human turns, all
   * tagged with `history` so they can be told apart from live ingestion. The
   * pass is idempotent: a session already imported is skipped by id.
   */
  backfill(sessionsRoot, zlib, fs, options = {}) {
    const limit = Number(options.limit ?? 200)
    const minAgeMs = Number(options.minAgeMs ?? 0)
    const imported = []
    const skipped = []
    const failed = []
    const known = new Set(
      this.graph.nodes
        .flatMap((n) => (n.tags ?? []).filter((t) => t.startsWith('hist:')))
        .map((t) => t.slice(5)),
    )
    // The file key only answers "was this session imported?". It cannot answer
    // "did these turns already arrive live?", and that is the duplicate we
    // actually have. Key on a normalised prefix of the text instead: long
    // enough to be specific, short enough to survive trailing whitespace and
    // the 20000 character content cut.
    const liveTexts = new Set()
    for (const n of this.graph.nodes) {
      if (n.kind !== 'episode') continue
      if (!(n.tags ?? []).includes('live')) continue
      const t = String(n.content ?? n.label ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
      if (t !== '') liveTexts.add(t.slice(0, 160))
    }
    const alreadyLive = (body) => {
      const t = String(body ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
      return t !== '' && liveTexts.has(t.slice(0, 160))
    }

    // Sessions live at <root>/<cwd-tag>/<session-id>/session.v4.jsonl.zstd, but
    // older layouts put the file directly under the cwd tag, so walk both.
    const found = []
    const walk = (dir, depth) => {
      let entries = []
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (depth < 3) walk(full, depth + 1)
          continue
        }
        if (entry.name.endsWith('.zstd')) found.push(full)
      }
    }
    walk(sessionsRoot, 0)

    const spine = this.spine()

    for (const full of found) {
      {
        if (imported.length >= limit) break
        const key = full.slice(sessionsRoot.length).replace(/^[\\/]+/, '').replace(/[\\/]/g, '/')
        const dir = { name: key.split('/')[0] ?? '' }
        const file = key.split('/').pop() ?? key
        if (known.has(key)) {
          skipped.push(key)
          continue
        }
        if (minAgeMs > 0) {
          let age = Number.POSITIVE_INFINITY
          try {
            age = Date.now() - fs.statSync(full).mtimeMs
          } catch {
            /* a file that vanished between walk and read is simply skipped */
          }
          if (age < minAgeMs) {
            skipped.push(key)
            continue
          }
        }
        let parsed
        try {
          parsed = sessionTurns(readZstdText(full, zlib, fs))
        } catch (error) {
          failed.push({ key, error: String(error?.message ?? error) })
          continue
        }
        if (parsed.turns.length === 0) {
          skipped.push(key)
          continue
        }
        const label = parsed.title !== '' ? parsed.title : (dir.name.replace(/-/g, '/').slice(0, 40) + ' · ' + file.slice(0, 12))
        const chapter = this.addNode({
          label: headline(label),
          organ: 'cortex',
          kind: 'chapter',
          content: parsed.turns
            .slice(0, 200)
            .map((t) => t.role + ': ' + t.text.slice(0, 1200))
            .join('\n\n')
            .slice(0, 60000),
          tags: ['history', 'hist:' + key, 'chapter', 'session-' + (parsed.sessionId ?? '').slice(0, 8)],
        })
        if (chapter === null) break
        chapter.salience = 0.72
        chapter.strength = 1.4
        if (spine !== undefined) this.link(spine.id, chapter.id, 0.5, 'persona-history')

        let prev = null
        let duplicated = 0
        for (const turn of parsed.turns.slice(0, 400)) {
          // A turn that arrived live is already a memory. Importing it again
          // would give the same sentence two ids, two positions in the graph and
          // two seats in any list that ranks by salience.
          if (alreadyLive(turn.text)) {
            duplicated += 1
            continue
          }
          const node = this.addNode({
            label: stubLabel(headline(turn.text), turn.role === 'user' ? 'user' : 'assistant'),
            organ: turn.role === 'user' ? 'hippocampus' : 'cortex',
            kind: 'episode',
            content: turn.text.slice(0, 20000),
            tags: ['history', 'hist:' + key, turn.role, 'session-' + (parsed.sessionId ?? '').slice(0, 8)],
          })
          if (node === null) break
          node.salience = turn.role === 'user' ? 0.7 : 0.6
          this.link(chapter.id, node.id, 0.5, 'chapter-member')
          if (prev !== null) this.link(prev, node.id, 0.36, 'temporal')
          prev = node.id
        }
        imported.push({ key, title: label, turns: parsed.turns.length, duplicated })
        this.ingested += 1
      }
    }

    this.noteFeed({
      at: nowIso(),
      role: 'history',
      session: null,
      node: null,
      text: '历史回填：' + imported.length + ' 个会话，' + skipped.length + ' 个跳过',
    })
    this.store.saveGraph(this.graph)
    return { ok: true, imported, skipped, failed }
  }

  /**
   * Remove credentials that already reached the graph, without removing the
   * memory itself.
   *
   * A key that arrived once used to be quoted back in the digest for as long as
   * the node stayed hot. The node keeps its id, links and meaning; only the
   * value is replaced, and `secretRedacted` records that the text is no longer
   * verbatim so this is an auditable edit rather than a silent rewrite.
   *
   * Idempotent, and cheap enough to run on every load: the combined prefilter in
   * secret-guard skips nodes whose text has no credential shape at all.
   */
  redactSecretsInGraph({ dry = false } = {}) {
    // Counting is driven by the redactor itself, not by the cheap prefilter:
    // hasSecret() is case-insensitive and matches partial prefixes, so gating
    // the report on it would claim work that redactSecrets() does not do.
    const report = { scanned: 0, nodes: 0, fields: 0, tags: [], at: nowIso() }
    const seenTags = new Set()
    const scrub = (value) => {
      const before = String(value ?? '')
      const after = redactSecrets(before)
      if (after === before) return null
      for (const tag of secretTags(before)) seenTags.add(tag)
      return after
    }
    for (const node of this.graph.nodes) {
      report.scanned += 1
      const label = String(node.label ?? '')
      const content = typeof node.content === 'string' ? node.content : ''
      const quote = typeof node.evidence?.quote === 'string' ? node.evidence.quote : ''
      const nextLabel = scrub(label)
      const nextContent = scrub(content)
      const nextQuote = scrub(quote)
      const changes = [nextLabel, nextContent, nextQuote].filter((v) => v !== null).length
      if (changes === 0) continue
      report.nodes += 1
      report.fields += changes
      if (dry) continue
      if (nextLabel !== null) node.label = nextLabel
      if (nextContent !== null) node.content = nextContent
      if (nextQuote !== null && node.evidence !== null && typeof node.evidence === 'object') node.evidence.quote = nextQuote
      node.secretRedacted = true
      node.secretRedactedAt = report.at
    }
    report.tags = [...seenTags]
    if (!dry && report.nodes > 0) this.store.saveGraph(this.graph)
    this.lastSecretRedact = report
    return report
  }

  noteFeed(entry) {
    // Every ingest funnels through here, so this is the one place that knows a
    // turn produced something new and the cached digest is stale.
    this.digestDirty = true
    // The digest prints one entry per line, so an entry has to be one line.
    // A report with markdown headings used to arrive intact and swallow the
    // whole section; a feed is a transcript of voices, not a document store.
    const raw = redactSecrets(String(entry?.text ?? ''))
    // Strip markdown emphasis, but keep '_' and '~': a tool is named ops_bash.
    const tidy = raw.replace(/\s+/g, ' ').replace(/[#*`>]+/g, ' ').replace(/\s+/g, ' ').trim()
    if (tidy === '') return
    const FEED_TEXT_MAX = 120
    let text = tidy
    if (text.length > FEED_TEXT_MAX) {
      const head = text.slice(0, FEED_TEXT_MAX)
      const cut = Math.max(head.lastIndexOf('，'), head.lastIndexOf('。'), head.lastIndexOf('；'), head.lastIndexOf(' '))
      text = (cut > FEED_TEXT_MAX * 0.5 ? head.slice(0, cut) : head).replace(/[，。；、,.;\s]+$/, '') + '…'
    }
    this.feed.push({ ...entry, text })
    if (this.feed.length > 2400) this.feed = this.feed.slice(-2400)
  }

  /** A node that a persona spine can hang from, so new memories never float. */
  spine() {
    return this.graph.nodes.find((n) => n.kind === 'persona')
  }

  /** A user turn becomes an episodic node in the hippocampus. */
  /**
   * Tokenise a label into comparable terms (CJK runs and latin words).
   *
   * Crude on purpose: the point is cheap associative linking on every ingested
   * turn, not a good search engine. Recall() already does the fuzzy scoring.
   */
  terms(text) {
    const out = new Set()
    const raw = String(text ?? '').toLowerCase()
    for (const m of raw.matchAll(/[a-z0-9_]{3,}/g)) out.add(m[0])
    for (const m of raw.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
      const run = m[0]
      for (let i = 0; i + 2 <= run.length && i < 12; i += 1) out.add(run.slice(i, i + 2))
    }
    return out
  }

  /**
   * Wire a freshly ingested node into the existing graph by association.
   *
   * Without this the brain only ever grows a single temporal chain: every new
   * turn hangs off the previous one and nothing is ever *related*. With it, a
   * turn about the renderer links back to earlier renderer work, which is what
   * makes recall and spreading activation meaningful.
   */
  associate(node, text, limit = 4) {
    try {
      const mine = this.terms(text)
      if (mine.size === 0) return 0
      const scored = []
      // Snapshot: the relay branch below adds a node, and iterating the live
      // array would then compare the new relay against itself.
      for (const other of this.graph.nodes.slice()) {
        if (other.id === node.id) continue
        if (other.kind === 'chapter') continue
        const theirs = this.terms(other.label)
        if (theirs.size === 0) continue
        let shared = 0
        for (const t of mine) if (theirs.has(t)) shared += 1
        if (shared < 2) continue
        const score = shared / Math.sqrt(mine.size * theirs.size)
        if (score < 0.12) continue
        scored.push({ other, score })
      }
      scored.sort((a, b) => b.score - a.score)
      let made = 0
      for (const { other, score } of scored.slice(0, limit)) {
        const w = Number(Math.min(0.62, 0.16 + score).toFixed(3))
        const edge = this.link(node.id, other.id, w, 'assoc-live')
        if (edge !== null) made += 1
        // Only the strongest cross-organ link of this call gets a relay: one
        // per association would turn the routing layer into a second graph.
        if (made === 1 && other.organ !== node.organ) {
          const relay = this.relayFor(node.organ, other.organ)
          if (relay !== null) {
            this.link(node.id, relay.id, 0.36, 'relay-in')
            this.link(relay.id, other.id, 0.3, 'relay-out')
          }
        }
        // Associative recall: the neighbour is primed, not fully activated.
        const prior = this.activation.get(other.id) ?? 0
        this.activation.set(other.id, Math.min(1, prior + score * 0.22))
      }
      return made
    } catch {
      return 0
    }
  }

  /**
   * Wire up nodes that ended up isolated.
   *
   * A node with no edges can never be reached by spreading activation, so it is
   * dead memory: it renders as a dot and never surfaces in recall. Older builds
   * created tool nodes without a spine edge, so repair them on load.
   */
  repairIsolation(limit = 400) {
    const degree = this.degrees()
    const spine = this.spine()
    if (spine === undefined) return 0
    let repaired = 0
    for (const node of this.graph.nodes) {
      if (repaired >= limit) break
      if (node.id === spine.id) continue
      if ((degree.get(node.id) ?? 0) > 0) continue
      const kind = node.kind === 'skill' ? 'persona-skill' : 'persona-gist'
      const w = node.kind === 'skill' ? 0.3 : 0.22
      if (this.link(spine.id, node.id, w, kind) !== null) repaired += 1
    }
    if (repaired > 0) this.store.saveGraph(this.graph)
    return repaired
  }

  ingestUser(text, sessionId) {
    const clean = String(text ?? '').trim()
    if (clean === '' || clean === this.lastIngest) return null
    this.lastIngest = clean
    const node = this.addNode({
      label: stubLabel(headline(clean), 'user'),
      organ: 'hippocampus',
      kind: 'episode',
      content: redactSecrets(clean).slice(0, 20000),
      tags: ['live', 'user', String(sessionId ?? '').slice(0, 8)],
      role: 'user',
    })
    if (node === null) return null
    node.salience = 0.82
    node.evidence = { ref: null, quote: redactSecrets(clean).slice(0, 200) }
    this.ingested += 1
    this.activation.set(node.id, 0.98)
    const spine = this.spine()
    if (spine !== undefined) this.link(spine.id, node.id, 0.42, 'persona-live')
    if (this.lastUserNode !== null && this.graph.nodes.some((n) => n.id === this.lastUserNode)) {
      this.link(this.lastUserNode, node.id, 0.3, 'temporal')
    }
    this.lastUserNode = node.id
    this.associate(node, clean)
    this.noteFeed({ at: nowIso(), role: 'user', session: sessionId ?? null, node: node.id, text: clean.slice(0, 240) })
    this.store.saveGraph(this.graph)
    return node
  }

  /** An assistant turn becomes a cortical node, bound to the user turn it answers. */
  ingestAssistant(text, sessionId) {
    const clean = String(text ?? '').trim()
    if (clean === '') return null
    const node = this.addNode({
      label: stubLabel(headline(clean), 'assistant'),
      organ: 'cortex',
      kind: 'episode',
      content: redactSecrets(clean).slice(0, 20000),
      tags: ['live', 'assistant', String(sessionId ?? '').slice(0, 8)],
      role: 'assistant',
    })
    if (node === null) return null
    node.salience = 0.7
    node.evidence = { ref: null, quote: redactSecrets(clean).slice(0, 200) }
    this.ingested += 1
    this.activation.set(node.id, 0.9)
    if (this.lastUserNode !== null && this.graph.nodes.some((n) => n.id === this.lastUserNode)) {
      this.link(this.lastUserNode, node.id, 0.72, 'answer')
    }
    if (this.lastAssistantNode !== null && this.graph.nodes.some((n) => n.id === this.lastAssistantNode)) {
      this.link(this.lastAssistantNode, node.id, 0.34, 'temporal')
    }
    this.lastAssistantNode = node.id
    this.associate(node, clean)
    this.noteFeed({ at: nowIso(), role: 'assistant', session: sessionId ?? null, node: node.id, text: clean.slice(0, 240) })
    this.store.saveGraph(this.graph)
    return node
  }

  /** A tool call strengthens one procedural node per tool name (striatum). */
  ingestTool(name) {
    const tool = String(name ?? '').trim()
    if (tool === '') return null
    const tag = 'tool:' + tool
    const existing = this.graph.nodes.find((n) => (n.tags ?? []).includes(tag))
    if (existing !== undefined) {
      existing.traceCount = (existing.traceCount ?? 0) + 1
      existing.lastAccess = nowIso()
      existing.salience = clamp((existing.salience ?? 0.5) + 0.02, 0, 1)
      this.activation.set(existing.id, 0.7)
      this.ingested += 1
      this.noteFeed({ at: nowIso(), role: 'tool', session: null, node: existing.id, text: tool })
      return existing
    }
    const node = this.addNode({
      label: '工具 · ' + tool,
      organ: 'striatum',
      kind: 'skill',
      content: '程序性记忆：' + tool,
      tags: ['live', tag],
      role: 'tool',
    })
    if (node === null) return null
    node.salience = 0.6
    this.ingested += 1
    this.activation.set(node.id, 0.75)
    const spine = this.spine()
    if (spine !== undefined) this.link(spine.id, node.id, 0.3, 'persona-skill')
    this.noteFeed({ at: nowIso(), role: 'tool', session: null, node: node.id, text: tool })
    this.store.saveGraph(this.graph)
    return node
  }

  /**
   * The reasoning behind an answer, kept as its own small node.
   *
   * The answer node holds what was said. This node holds what was thought on
   * the way there, which is the part a new session otherwise has no access to:
   * it would know the conclusion but not the route, so it could restate the
   * decision and still be unable to re-derive or repair it. The node carries a
   * trimmed copy (so the 3D scene stays readable and graph.json stays small);
   * the untrimmed text goes to traces/reasoning.ndjson and is reachable through
   * detailRef.
   *
   * Deliberately does not call saveGraph: the next ingest does, and writing a
   * multi-megabyte graph once per reasoning block would make every step slower
   * than the work it is recording.
   */
  ingestReasoning(text, sessionId) {
    const clean = String(text ?? '').trim()
    if (clean.length < 40) return null
    // The draft is copied into the node and into the trace, so redact once here
    // rather than only on the label the panel happens to show.
    const safe = redactSecrets(clean)
    const node = this.addNode({
      label: '思考 · ' + headline(clean, 80),
      organ: 'cortex',
      kind: 'thought',
      content: safe.length > 1200 ? safe.slice(0, 12000) + ' …[完整见 detailRef]' : safe,
      tags: ['live', 'reasoning'],
      role: 'assistant',
    })
    if (node === null) return null
    node.salience = 0.34
    node.strength = 0.8
    node.detailRef = 'traces/reasoning.ndjson'
    node.detailLen = clean.length
    node.evidence = { ref: 'traces/reasoning.ndjson', quote: safe.slice(0, 200) }
    this.store.appendLine(this.store.reasoningPath, {
      at: nowIso(),
      session: sessionId ?? null,
      node: node.id,
      length: clean.length,
      text: safe,
    })
    if (this.lastAssistantNode !== null && this.graph.nodes.some((n) => n.id === this.lastAssistantNode)) {
      this.link(this.lastAssistantNode, node.id, 0.66, 'reasoning')
    }
    this.activation.set(node.id, 0.6)
    this.ingested += 1
    return node
  }

  /**
   * The raw output of one tool call, hung under that tool's procedural node.
   *
   * Only a summary of tool output used to survive (the node said "this tool
   * ran"), which is why a new session could not answer "what did it actually
   * print". Same split as reasoning: trimmed text in the node, full text in
   * traces/tool-output.ndjson.
   */
  ingestToolOutput(name, text, callId, sessionId) {
    const tool = String(name ?? '').trim() || 'tool'
    const clean = String(text ?? '').trim()
    if (clean === '') return null
    // Tool output is the other place a pasted credential tends to land.
    const safe = redactSecrets(clean)
    const node = this.addNode({
      label: '输出 · ' + tool + ' · ' + headline(clean, 60),
      organ: 'striatum',
      kind: 'tool-output',
      content: safe.length > 1200 ? safe.slice(0, 12000) + ' …[完整见 detailRef]' : safe,
      tags: ['live', 'tool-output', 'tool:' + tool],
      role: 'tool',
    })
    if (node === null) return null
    node.salience = 0.3
    node.strength = 0.75
    node.detailRef = 'traces/tool-output.ndjson'
    node.detailLen = clean.length
    node.evidence = { ref: 'traces/tool-output.ndjson', quote: safe.slice(0, 200) }
    this.store.appendLine(this.store.toolOutputPath, {
      at: nowIso(),
      session: sessionId ?? null,
      tool,
      callId: callId ?? null,
      node: node.id,
      length: clean.length,
      text: safe,
    })
    const parent = this.graph.nodes.find((n) => (n.tags ?? []).includes('tool:' + tool) && n.kind === 'skill')
    if (parent !== undefined) this.link(parent.id, node.id, 0.7, 'output')
    this.activation.set(node.id, 0.55)
    this.ingested += 1
    return node
  }

  /**
   * Give a spontaneous thought a body in the graph.
   *
   * The DMN used to write its thoughts only to thoughts.ndjson: the panel could
   * show them and the digest could quote them, but they were never part of the
   * brain. So the organ that is supposed to produce them stayed empty, a thought
   * could not be recalled, linked or strengthened, and nothing could ever build
   * on it. A thought that cannot be remembered is not thinking, it is logging.
   *
   * The node is deliberately small: the sentence is the whole thought, and the
   * links back to what produced it are what make it findable later.
   */
  rememberThought(record, links = []) {
    if (record === null || record === undefined) return null
    const text = String(record.text ?? '').trim()
    if (text === '') return null
    const node = this.addNode({
      label: headline(text, 96),
      organ: 'dmn',
      kind: 'thought',
      content: redactSecrets(text),
      tags: ['live', 'dmn', String(record.source ?? 'dmn'), String(record.kind ?? 'association')],
      role: 'self',
    })
    if (node === null) return null
    node.salience = 0.5
    node.strength = 0.9
    node.thoughtId = record.id
    this.activation.set(node.id, 0.7)
    const spine = this.spine()
    if (spine !== undefined) this.link(spine.id, node.id, 0.24, 'persona-thought')
    for (const id of links ?? []) {
      if (id === null || id === undefined || id === node.id) continue
      if (!this.graph.nodes.some((n) => n.id === id)) continue
      this.link(node.id, id, 0.5, 'dmn-source')
    }
    record.node = node.id
    this.store.saveGraph(this.graph)
    return node
  }

  /**
   * The relay a cross-organ association passes through.
   *
   * The thalamus existed as an organ in the model but no code path ever wrote to
   * it, so every association was a private wire between two regions and the
   * routing layer was decoration: it could be coloured in the panel and never
   * held a single memory. One relay per organ pair gives the bridge a place in
   * the graph, so activation really does travel cortex -> relay -> striatum and
   * the bridge itself can be recalled, strengthened or let go.
   */
  relayFor(organA, organB) {
    const pair = [String(organA ?? ''), String(organB ?? '')].sort()
    if (pair[0] === '' || pair[1] === '' || pair[0] === pair[1]) return null
    const tag = 'relay:' + pair[0] + '-' + pair[1]
    const existing = this.graph.nodes.find((n) => (n.tags ?? []).includes(tag))
    if (existing !== undefined) {
      existing.traceCount = (existing.traceCount ?? 0) + 1
      existing.lastAccess = nowIso()
      return existing
    }
    const node = this.addNode({
      label: '丘脑 · ' + pair[0] + ' ↔ ' + pair[1],
      organ: 'thalamus',
      kind: 'relay',
      content: '调质路由：' + pair[0] + ' 与 ' + pair[1] + ' 之间反复出现的桥。',
      tags: ['relay', tag],
    })
    if (node === null) return null
    node.salience = 0.42
    node.strength = 1.2
    return node
  }

  /**
   * DMN: a spontaneous thought, built from a pair of memories that really are
   * alike in shape.
   *
   * The old version picked two nodes at random and wrapped them in a fixed
   * sentence. It read like thinking and contained nothing: any two memories can
   * be described as connected if the sentence asserts the connection. Now the
   * pair comes from findAssociations(), so the recorded thought carries the
   * similarity it was actually built on and a later reader can check it.
   *
   * The pair scan is quadratic, so the result is cached and only rebuilt once the
   * graph has moved far enough for old pairs to be stale.
   */
  spawnThought() {
    // A mind at rest returns to what it left unfinished before it wanders.
    // Free association is the fallback, not the default: without this the DMN
    // is decoration, because it never thinks about anything that matters.
    const loops = typeof this.brain?.openLoops === 'function' ? this.brain.openLoops() : []
    if (loops.length > 0) {
      const loop = loops[Math.floor(Math.random() * loops.length)]
      const text = `那件事还悬着：${loop.what}…… 要不要回去看看？`
      const record = {
        id: 'th_' + randomUUID().slice(0, 8),
        text,
        at: nowIso(),
        source: 'dmn',
        loopId: loop.id,
        kind: 'open-loop',
      }
      this.store.appendThought(record)
      this.thoughts.push(record)
      if (this.thoughts.length > 2000) this.thoughts = this.thoughts.slice(-2000)
      this.rememberThought(record, Array.isArray(loop.relatedNodes) ? loop.relatedNodes : [])
      const loopKindled = rekindlePair(this.graph.nodes, Array.isArray(loop.relatedNodes) ? loop.relatedNodes : [], Date.now())
      if (loopKindled.length > 0) {
        this.lastRekindle = { at: new Date().toISOString(), rows: loopKindled, from: 'open-loop' }
        this.rekindleTotal = Number(this.rekindleTotal ?? 0) + loopKindled.length
      }
      this.noteFeed({ at: record.at, role: 'dmn', session: null, node: record.node ?? null, text: record.text })
      this.lastThoughtAtMs = Date.now()
      return record
    }
    const pairs = this.associationPairs()
    if (pairs.length === 0) {
      this.lastThoughtAtMs = Date.now() - 40 * 60 * 1000
      return null
    }
    // Sample from the top of the list rather than always the single best pair:
    // the same two memories would otherwise be thought about on every tick.
    const span = Math.min(pairs.length, 24)
    // A pair drawn twice in a row produces the same sentence twice, which the
    // digest then reads as a mind stuck on one memory. Keep a short ring of
    // recent pairs and prefer anything outside it.
    if (!Array.isArray(this.recentPairs)) this.recentPairs = []
    const pairKey = (candidate) => String(candidate.aId) + '|' + String(candidate.bId)
    const recent = new Set(this.recentPairs)
    const fresh = []
    for (let index = 0; index < span; index += 1) {
      if (!recent.has(pairKey(pairs[index]))) fresh.push(index)
    }
    const pool = fresh.length > 0 ? fresh : Array.from({ length: span }, (_, index) => index)
    const pair = pairs[pool[Math.floor(Math.random() * pool.length)]]
    this.recentPairs.push(pairKey(pair))
    if (this.recentPairs.length > 12) this.recentPairs = this.recentPairs.slice(-12)
    const text = associationSentence(pair)
    if (text === '') return null
    const record = {
      id: 'th_' + randomUUID().slice(0, 8),
      text,
      at: nowIso(),
      source: 'dmn',
      between: [pair.aId, pair.bId],
      similarity: pair.similarity,
      structural: pair.structural,
      score: pair.score,
    }
    this.store.appendThought(record)
    this.thoughts.push(record)
    if (this.thoughts.length > 2000) this.thoughts = this.thoughts.slice(-2000)
    // Both sides of a real association were already lit — that is why they were
    // compared at all. Nudge them instead of pinning them to full activation.
    this.activation.set(pair.aId, clamp((this.activation.get(pair.aId) ?? 0) + 0.25, 0, 1))
    this.activation.set(pair.bId, clamp((this.activation.get(pair.bId) ?? 0) + 0.25, 0, 1))
    // The nudge above is in-memory and dies with the process. A memory that was
    // genuinely called to mind also warms up on disk, more so the longer it had
    // been left alone — otherwise "think of something old" and "ignore it" are
    // indistinguishable from the graph's point of view.
    const kindled = rekindlePair(this.graph.nodes, [pair.aId, pair.bId], Date.now())
    if (kindled.length > 0) {
      this.lastRekindle = { at: new Date().toISOString(), rows: kindled }
      this.rekindleTotal = Number(this.rekindleTotal ?? 0) + kindled.length
    }
    // The pair is the point of the thought, so the node is wired to both sides.
    this.rememberThought(record, [pair.aId, pair.bId])
    this.noteFeed({ at: record.at, role: 'dmn', session: null, node: record.node ?? pair.aId, text: record.text })
    this.lastThoughtAtMs = Date.now()
    return record
  }

  /**
   * Cached cross-organ association pairs.
   *
   * Rebuilding is gated on the graph revision moving by ASSOCIATION_REBUILD_DELTA
   * rather than on a timer: a graph that has not changed cannot contain a new
   * relationship, so recomputing would only burn CPU to produce the same list.
   */
  associationPairs() {
    const revision = Number(this.graph.revision ?? 0)
    if (this.associationCache !== null && Math.abs(revision - this.associationCache.revision) < ASSOCIATION_REBUILD_DELTA) {
      return this.associationCache.pairs
    }
    const pairs = findAssociations(this.graph.nodes, this.graph.edges, { limit: 40 })
    this.associationCache = { revision, pairs }
    return pairs
  }

  /** Reconsolidation: never overwrite — append before/after and bump the counter. */
  mutate(nodeId, patch, cue) {
    const node = this.graph.nodes.find((n) => n.id === nodeId)
    if (node === undefined) return null
    const before = {}
    for (const key of Object.keys(patch)) before[key] = node[key]
    Object.assign(node, patch)
    node.traceCount = (node.traceCount ?? 0) + 1
    node.lastAccess = nowIso()
    const trace = {
      id: `t_${randomUUID().slice(0, 8)}`,
      node: nodeId,
      cue: cue ?? null,
      before,
      after: patch,
      at: nowIso(),
      phase: this.phase,
    }
    this.store.appendTrace(trace)
    this.store.saveGraph(this.graph)
    return trace
  }

  /** Keyword recall — the core-memory files are always consulted first. */
  recall(query) {
    const needle = String(query ?? '').toLowerCase().trim()
    if (needle === '') return []
    const terms = needle.split(/\s+/).filter((t) => t.length > 0)
    const scored = []
    for (const node of this.graph.nodes) {
      const haystack = `${node.label} ${node.content} ${(node.tags ?? []).join(' ')}`.toLowerCase()
      let score = 0
      for (const term of terms) {
        if (haystack.includes(term)) score += 1
        if (node.label.toLowerCase().includes(term)) score += 0.6
      }
      if (score > 0) scored.push({ node, score: score * (0.5 + node.strength) })
    }
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, 40).map(({ node, score }) => ({ node, score: Number(score.toFixed(3)) }))
  }

  /** The self-model: aggregate of persona nodes plus the current ethics posture. */
  selfModel() {
    const persona = this.graph.nodes.filter((n) => n.kind === 'persona')
    return {
      ethics: this.selfEthics,
      phase: this.phase,
      phaseSince: new Date(this.phaseSince).toISOString(),
      neuromodulators: this.neuromodulators,
      personaNodes: persona.length,
      // The self-model used to carry only the last five persona labels, which
      // meant a sixth facet of the self could exist in the graph and never reach
      // the model that is supposed to be reading its own self-model.
      narrative: persona.map((n) => n.label),
    }
  }

  /** Per-node degree, so the client can size hubs without shipping every edge. */
  degrees() {
    const map = new Map()
    for (const edge of this.graph.edges) {
      map.set(edge.a, (map.get(edge.a) ?? 0) + 1)
      map.set(edge.b, (map.get(edge.b) ?? 0) + 1)
    }
    return map
  }

  /**
   * A compact, model-facing digest of what this brain is holding right now.
   *
   * This is what turns the graph from a picture into an actual memory: the
   * system-prompt context provider calls it on every assembly, so each turn the
   * model reads its own current state instead of a frozen summary.
   */
  /**
   * One turn, one digest. Every caller in a turn (the slot provider, the
   * /digest route, a tool) used to build its own copy, and because the dedup
   * gates are stateful, each copy was smaller than the last: the model saw the
   * third rendering of a sentence instead of the sentence. Rebuild at most once
   * per window and hand the same text to everyone inside it.
   */
  liveDigest() {
    const nowMs = Date.now()
    const cached = this.digestTextCache
    // A clean cache inside the window means nobody has written a memory since
    // it was built, so every caller in this turn reads the same digest. Only a
    // new memory (noteFeed marks it dirty) or an expired window rebuilds it.
    if (cached !== undefined && cached !== null && this.digestDirty !== true && nowMs - cached.at < DIGEST_TEXT_CACHE_MS) return cached.text
    const text = this.liveDigestBuild()
    this.digestTextCache = { at: nowMs, text }
    this.digestDirty = false
    return text
  }

  /**
   * The modulators are numbers; a person knows them as a mood. Each of the
   * three composites is read against its own baseline, and the one that has
   * moved furthest decides the word. Fixed thresholds would be wrong here:
   * the drift is bounded, so a value that never crosses an absolute line
   * would report the same mood for a whole afternoon.
   */
  moodLabel() {
    const m = this.neuromodulators ?? {}
    const num = (key) => (Number.isFinite(Number(m[key])) ? Number(m[key]) : 0)
    const band = 0.05
    const tension = (num('cortisol') - 0.2) * 0.6 + (num('amygdala') - 0.2) * 0.4
    const drive = (num('da') - 0.55) * 0.5 + (num('ne') - 0.4) * 0.3 + (num('ach') - 0.85) * 0.2
    const calm = num('serotonin') - 0.6
    const ranked = [
      [Math.abs(tension), tension > 0 ? '有点绷' : '松下来了'],
      [Math.abs(drive), drive > 0 ? '兴致起来' : '有点懒'],
      [Math.abs(calm), calm > 0 ? '安稳' : '心里发空'],
    ].sort((a, b) => b[0] - a[0])
    const top = ranked[0]
    if (top[0] < band * 0.5) return '平静'
    return top[1]
  }

  liveDigestBuild() {
    // Derived, never accumulated: every build inside the same minute agrees,
    // so the injected block and the panel cannot disagree about the same turn.
    this.digestNow = Date.now()
    this.digestEpoch = Math.floor(this.digestNow / DIGEST_TURN_MS)
    if (this.digestSeen === undefined || this.digestSeen === null) this.digestSeen = new Map()
    const epoch = this.digestEpoch
    // Returns true only when this key has not appeared in the recent digests and
    // records the sighting as a side effect. A key that keeps being "new" would
    // defeat the whole point, so the window is counted in turns, not in time.
    if (this.digestHeld === undefined || this.digestHeld === null) this.digestHeld = new Map()
    const held = this.digestHeld
    // Two gates: the short epoch window keeps consecutive turns from stuttering,
    // and a content hash remembers the actual sentence for DIGEST_CONTENT_WINDOW
    // turns so a hot node cannot reappear every fifth turn for hours.
    const fresh = (key, text) => {
      const last = this.digestSeen.get(key)
      // last === epoch means this turn already chose this line: re-reading the
      // digest must reproduce it, or the panel and the prompt disagree.
      if (last !== undefined && last !== epoch && epoch - last < DIGEST_REPEAT_WINDOW) return false
      if (typeof text === 'string' && text !== '') {
        const hash = createHash('sha1').update(text.slice(0, 200)).digest('hex')
        const seenAt = held.get(hash)
        const sameTurn = seenAt !== undefined && Math.floor(Number(seenAt) / DIGEST_TURN_MS) === epoch
        if (seenAt !== undefined && sameTurn !== true && Number(this.digestNow ?? 0) - seenAt < DIGEST_CONTENT_WINDOW_MS) return false
        held.set(hash, Number(this.digestNow ?? 0))
      }
      this.digestSeen.set(key, epoch)
      return true
    }
    // Strict suppress-then-empty is worse than a repeated line: a section with
    // nothing in it tells the model nothing at all. When every candidate was
    // filtered by the content window, fall back to the epoch gate so the digest
    // still carries the current state instead of collapsing to bare counters.
    const freshLoose = (key) => {
      const last = this.digestSeen.get(key)
      if (last !== undefined && last !== epoch && epoch - last < DIGEST_REPEAT_WINDOW) return false
      this.digestSeen.set(key, epoch)
      return true
    }
    if (this.digestSeen.size > DIGEST_CONTAINED_MAX) {
      for (const [key, value] of this.digestSeen) {
        if (epoch - value >= DIGEST_REPEAT_WINDOW) this.digestSeen.delete(key)
      }
    }
    if (held.size > DIGEST_CONTAINED_MAX) {
      for (const [key, value] of held) {
        if (Number(this.digestNow ?? 0) - value >= DIGEST_CONTENT_WINDOW_MS) held.delete(key)
      }
    }
    const degree = this.degrees()
    const byId = new Map(this.graph.nodes.map((n) => [n.id, n]))
    // Raw tool output is working memory: it should be recallable, but it must
    // not outrank the episode that explains what it was for. A hot list of ten
    // "输出 · ops_bash" rows is noise wearing the costume of memory.
    // A node that was touched a month ago is not "hot" just because the
    // spine keeps re-activating it. Recency is half of what makes a memory
    // feel present: without it the hot list is a museum labelled "now".
    const HOT_RECENCY_HOURS = 48
    const hotRecency = (node) => {
      const stamp = Date.parse(String(node?.lastAccess ?? node?.created ?? ''))
      if (!Number.isFinite(stamp)) return 0.5
      const hours = Math.max(0, (Date.now() - stamp) / 3600000)
      return 1 / (1 + hours / HOT_RECENCY_HOURS)
    }
    // Not every node deserves the same seat in the working-memory list. An
    // episode is something that happened between us; a thought is a draft in
    // the margin; a skill is a tool we used. Ranking by activation alone lets
    // the loudest machinery win, so kind sets the ceiling and recency sets the
    // tie-break.
    const HOT_KIND_WEIGHT = {
      episode: 1,
      chapter: 0.9,
      distilled: 0.85,
      persona: 0.8,
      promise: 0.8,
      cue: 0.45,
      thought: 0.34,
      skill: 0.3,
      relay: 0.25,
      'tool-output': 0.24,
      noise: 0.1,
    }
    const hotKindWeight = (node) => {
      const kind = String(node?.kind ?? '')
      const known = HOT_KIND_WEIGHT[kind]
      if (known !== undefined) return known
      return 0.7
    }
    // Whose voice does this memory carry? A user episode is something that
    // happened to me; an assistant episode is my own working note. Weighting
    // them equally turns 此刻最热 into a transcript of my debugging monologue
    // and buries the lines that actually came from the person I talk to.
    const HOT_ROLE_WEIGHT = { user: 1, none: 0.85, self: 0.6, assistant: 0.45, tool: 0.2 }
    const hotRoleWeight = (node) => {
      const known = HOT_ROLE_WEIGHT[String(node?.role ?? 'none')]
      return known === undefined ? 0.7 : known
    }
    const hotWeight = (node) =>
      hotKindWeight(node) * hotRoleWeight(node) * (0.55 + 0.45 * hotRecency(node))
    // A tool is something the mind holds, not something the mind holds in
    // mind. Keep machinery out of the ranked list entirely rather than merely
    // down-weighting it: a logged-in tool can sit at activation 1.0 all day.
    const HOT_HIDDEN_KINDS = new Set(['tool-output', 'skill', 'noise', 'relay'])
    const ranked = [...this.activation.entries()]
      .filter(([id, value]) => value > 0.05 && byId.has(id))
      .filter(([id]) => {
        const node = byId.get(id)
        // An archived node was folded into the memory that carries the same
        // words. It still exists for the record, but it must not take a seat in
        // the working set: one sentence, one place.
        if (node?.archived === true) return false
        if (HOT_HIDDEN_KINDS.has(String(node?.kind ?? ''))) return false
        const label = String(node?.label ?? '')
        // A reasoning draft is labelled '思考 · ...'. It is not a memory of
        // anything that happened, and one leaking into the working set reads as
        // the machinery narrating itself.
        return !label.startsWith('输出 · ') && !label.startsWith('工具 · ') && !label.startsWith('思考 · ')
      })
      // Activation is in-memory and resets on every reload, so a freshly
      // started engine only knows what it touched a second ago - in practice
      // the last few tool lines and the current reply. Fold in salience, which
      // survives restarts and is what makes an old episode still matter, and
      // the list stops being a transcript of the last thirty seconds.
      .sort((a, b) => {
        const nodeA = byId.get(a[0])
        const nodeB = byId.get(b[0])
        const scoreA = (a[1] * 0.6 + Number(nodeA?.salience ?? 0) * 0.4) * hotWeight(nodeA)
        const scoreB = (b[1] * 0.6 + Number(nodeB?.salience ?? 0) * 0.4) * hotWeight(nodeB)
        return scoreB - scoreA
      })
      .slice(0, 30)
    // The same sentence can legitimately exist once per session, but repeating it
    // in the digest wastes the model's attention: keep the strongest occurrence.
    const seenLabels = new Set()
    // Labels are written for storage, not for reading: they carry a cwd tail and
    // can end mid-word. Trim at a boundary so the digest line stays a sentence.
    const HOT_LABEL_MAX = 72
    const hotLabel = (text) => {
      let clean = String(text ?? '')
        .replace(/\[cwd:[^\]]*\]?/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      // Last line of defence: even a label that entered before the guard
      // existed must not be read back into a prompt.
      clean = redactSecrets(clean)
      clean = clean.replace(/[\s·:：\-]+$/, '')
      if (clean.length <= HOT_LABEL_MAX) return clean
      const head = clean.slice(0, HOT_LABEL_MAX)
      const cut = Math.max(head.lastIndexOf('，'), head.lastIndexOf('。'), head.lastIndexOf('；'), head.lastIndexOf(' '))
      return (cut > 24 ? head.slice(0, cut) : head) + '…'
    }
    // When the credential was the whole message, redaction leaves a stub like
    // "key：[redacted:sk]" -- grammar with no subject. A seat would present a
    // hole as a memory, so the seats skip it. Check the stored label and the
    // display form, because hotLabel() redacts too.
    const stubSeat = (text) => {
      const raw = String(text ?? '')
      return isRedactionStub(raw) || isRedactionStub(redactSecrets(raw))
    }
    // One limiter for the whole list, not one per pass: the seat budget is a
    // property of the section, so a topic that took four seats in the fallback
    // has already spent them when the ranked pass runs.
    const topicSeats = createTopicLimiter()
    const hot = []
    if (ranked.length < 4) {
      // Cold start: the activation table is empty, so nothing is ranked yet.
      // Do not fall back to "the newest thing tagged live" -- right after a
      // reload that is the last tool dump, which is the one thing the hot
      // list exists to look past.
      const fallback = this.graph.nodes
        .filter((n) => n.kind !== 'chapter' && (n.tags ?? []).includes('live'))
        .filter((n) => String(n.kind ?? '') !== 'tool-output' && String(n.kind ?? '') !== 'noise')
        // A reasoning draft is not a memory of anything that happened. On a cold
        // start the newest live nodes are our own thoughts, so the fallback would
        // otherwise fill the panel with the transcript of the last few minutes.
        .filter((n) => String(n.kind ?? '') !== 'thought' && String(n.kind ?? '') !== 'skill')
        .filter((n) => !String(n.label ?? '').startsWith('输出 · ') && !String(n.label ?? '').startsWith('工具 · ') && !String(n.label ?? '').startsWith('思考 · '))
        .slice(-30)
        .reverse()
      for (const n of fallback) {
        const key = String(n.label ?? '').trim()
        if (key === '' || stubSeat(key) || seenLabels.has(key)) continue
        if (!topicSeats.allow(key)) continue
        seenLabels.add(key)
        hot.push({
          label: hotLabel(n.label),
          organ: n.organ,
          kind: n.kind,
          activation: Number((this.activation.get(n.id) ?? 0).toFixed(2)),
          degree: degree.get(n.id) ?? 0,
          traces: n.traceCount ?? 0,
        })
        if (hot.length >= 12) break
      }
    }
    // "睡了", "谢谢啦", "晚安安" are real and sometimes tender, so they are not
    // deleted or buried. The problem is only arithmetic: three of them can take
    // three of twelve rows, and the row they push out is a long sentence where
    // 易 actually said something. Give them a shared budget of two seats.
    const HOT_SHORT_LABEL = 10
    const HOT_SHORT_BUDGET = 2
    let shortSeats = 0
    for (const [id, value] of ranked) {
      const node = byId.get(id)
      if (!fresh('n:' + id, String(node.label ?? ''))) continue
      const key = String(node.label ?? '').trim()
      if (key === '' || stubSeat(key) || seenLabels.has(key)) continue
      // A fifth row about the same topic would only push out the one line where
      // 易 actually said something else.
      if (!topicSeats.allow(key)) continue
      const kind = String(node.kind ?? '')
      if (key.length < HOT_SHORT_LABEL && kind !== 'persona' && kind !== 'promise') {
        if (shortSeats >= HOT_SHORT_BUDGET) continue
        shortSeats += 1
      }
      seenLabels.add(key)
      hot.push({
        label: hotLabel(node.label),
        organ: node.organ,
        kind: node.kind,
        activation: Number(value.toFixed(2)),
        degree: degree.get(id) ?? 0,
        traces: node.traceCount ?? 0,
      })
      if (hot.length >= 12) break
    }
    // Two rows are not a working set. The strict pass exists so a sentence does
    // not stutter every turn, not so the section can look empty; when it was too
    // greedy, top up through the epoch gate and take a repeat over a blank.
    // Deliberately no topic cap here. This pass only runs when the strict pass
    // left the section nearly empty, and a repeat over a blank is the better
    // failure: an empty section reads as a broken plugin, not as restraint.
    const HOT_MIN_ROWS = 6
    if (hot.length < HOT_MIN_ROWS) {
      for (const [id, value] of ranked) {
        if (hot.length >= HOT_MIN_ROWS) break
        if (!freshLoose('n:' + id)) continue
        const node = byId.get(id)
        const key = String(node.label ?? '').trim()
        if (key === '' || stubSeat(key) || seenLabels.has(key)) continue
        seenLabels.add(key)
        hot.push({
          label: node.label,
          organ: node.organ,
          kind: node.kind,
          activation: Number(value.toFixed(2)),
          degree: degree.get(id) ?? 0,
          traces: node.traceCount ?? 0,
        })
        if (hot.length >= 12) break
      }
    }
    const persona = this.graph.nodes.filter((n) => n.kind === 'persona').map((n) => n.label)
    // Array order is ingestion order, which for backfilled sessions is file
    // order: it made "recent chapters" list the oldest imports first. Sort by
    // the node's own timestamp so "recent" means recent.
    // The newest chapters are pinned: they always appear, repeat window or
    // not. Only the older tail rotates, which is what the window is for.
    const CHAPTER_PINNED = 4
    const CHAPTER_SHOWN = 10
    const chapterStamp = (n) => {
      const stamp = Date.parse(String(n.created ?? n.lastAccess ?? ''))
      return Number.isFinite(stamp) ? stamp : 0
    }
    const chapters = this.graph.nodes.filter((n) => n.kind === 'chapter').slice().sort((a, b) => chapterStamp(a) - chapterStamp(b))
    const recentChapters = []
    // English session titles ("Research task (read-only web). Find ...") are
    // index keys, not things we said. In a Chinese mind they read as a wall of
    // latin text, so the strict pass takes Chinese titles first and the loose
    // pass below is what fills the remaining seats with them when nothing else
    // exists.
    const chapterHasHan = (node) => /[\u4e00-\u9fff]/.test(String(node.label ?? ''))
    // A title with almost no Han characters is an index key: subagent prompts
    // ("Research task (read-only web)..."), "Side: ..." stubs and bare English
    // session headers. None of them is a topic of ours.
    const chapterReadable = (node) => {
      const title = String(node.label ?? '').trim()
      if (title === '') return false
      if (/^(Research task|Side:|New thread|只做一件事|只回答|你是只读|你在 Windows 上|只使用|只输出)/i.test(title)) return false
      const han = (title.match(/[\u4e00-\u9fff]/g) ?? []).length
      const latin = (title.match(/[A-Za-z]/g) ?? []).length
      return han * 3 >= latin
    }
    for (const [rank, n] of chapters.slice().reverse().entries()) {
      if (rank >= CHAPTER_PINNED && !fresh('c:' + String(n.id ?? n.label ?? ''), String(n.label ?? ''))) continue
      const title = String(n.label ?? '').trim()
      if (title === '') continue
      if (!chapterHasHan(n)) continue
      if (!chapterReadable(n)) continue
      // The same chapter title can exist in two projects, and "we talked about
      // this" is useless without knowing where. Carry the folder name.
      const raw = String(n.workspaceCwd ?? n.workspace ?? '')
      const folder = raw.replace(/\\/g, '/').split('/').filter((part) => part !== '').pop() ?? ''
      const line = folder === '' ? title : title + ' @' + folder
      if (recentChapters.includes(line)) continue
      recentChapters.push(line)
      if (recentChapters.length >= CHAPTER_SHOWN) break
    }
    if (recentChapters.length < CHAPTER_SHOWN) {
      for (const n of chapters.slice().reverse()) {
        if (!freshLoose('c:' + String(n.id ?? n.label ?? ''))) continue
        const title = String(n.label ?? '').trim()
        if (title === '') continue
        if (!chapterReadable(n)) continue
        const raw = String(n.workspaceCwd ?? n.workspace ?? '')
        const folder = raw.replace(/\\/g, '/').split('/').filter((part) => part !== '').pop() ?? ''
        const line = folder === '' ? title : title + ' @' + folder
        if (recentChapters.includes(line)) continue
        recentChapters.push(line)
        if (recentChapters.length >= 6) break
      }
    }
    // No final reverse: the loop already walks the sorted list backwards,
    // so recentChapters is newest-first. Reversing here flipped it back and
    // is why "recent" chapters read like a list from last month.
    const lines = []
    lines.push(`phase=${this.phase} · nodes=${this.graph.nodes.length} · edges=${this.graph.edges.length} · ingested=${this.ingested}`)
    // Local time first, before any counters: "what time is it for you" is the
    // one fact every reply depends on, and UTC answered it wrongly.
    lines.push('clock=' + localClock())
    const numeric = (obj) =>
      Object.entries(obj ?? {})
        .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
        .map(([k, v]) => `${k}:${v.toFixed(2)}`)
        .join(' ')
    lines.push('neuromodulators=' + numeric(this.neuromodulators))
    lines.push('mood=' + this.moodLabel())
    if (persona.length > 0 && this.flags.persona) lines.push('persona=' + persona.join(' | '))
    if (this.flags.persona) lines.push('ethics=' + numeric(this.selfEthics))
    // 【忆质 · 伴生版】把「当前关闭了哪些能力」明说给宿主身边的 AI，
    // 免得它把默认关闭当故障去修（要求 6）。
    const off = []
    if (!this.flags.persona) off.push('persona')
    if (!this.flags.mirror) off.push('mirror')
    if (off.length > 0) lines.push('companion-off: ' + off.join(','))
    if (hot.length > 0) {
      lines.push('hot-nodes:')
      for (const h of hot) {
        lines.push(`  - [${h.organ}/${h.kind} a=${h.activation} d=${h.degree} x${h.traces}] ${h.label}`)
      }
    }
    if (recentChapters.length > 0) {
      lines.push('recent-chapters:')
      for (const c of recentChapters) lines.push(`  - ${c}`)
    }
    const feedLines = []
    // Collapse a run of the same role+text into "(xN)" first, then apply the
    // repeat gate to the run as a whole. Filtering before collapsing lets the
    // content-hash gate eat every repeat but the first, so the counter below
    // never fires and a burst of tool calls reads as ten rows of noise.
    const feedRuns = []
    // Forty entries is about twenty tool calls, so during a long tool loop every
    // spoken line falls out of the window and the feed becomes a machine log.
    // Look further back: the output is capped anyway.
    for (const f of this.feed.slice(-240)) {
      const text = String(f.text ?? '')
      if (text === '') continue
      const runKey = String(f.role) + '<<>>' + text
      const tail = feedRuns.length > 0 ? feedRuns[feedRuns.length - 1] : null
      if (tail !== null && tail.runKey === runKey) {
        tail.count += 1
        continue
      }
      feedRuns.push({ runKey, role: String(f.role), text, count: 1 })
    }
    const feedLineOf = (run) => (run.count > 1 ? `  - (${run.role}) ${run.text} （x${run.count}）` : `  - (${run.role}) ${run.text}`)
    // A feed made only of tool calls describes the machinery, not the conversation.
    // Take one or two spoken lines first, then let the tools fill the rest as
    // compressed runs. If nothing was spoken in the window, the old behaviour
    // still applies and the tools are shown rather than an empty section.
    // Three voices, three budgets. A daydream (dmn) or a history note is a
    // thing I did, not a thing that was said to me, so it must not push the
    // person I am talking to out of the window. Humans first, then at most two
    // of my own asides, then the machinery.
    const humanRole = (role) => role === 'user' || role === 'assistant'
    const humanRuns = feedRuns.filter((run) => humanRole(run.role))
    const asideRuns = feedRuns.filter((run) => !humanRole(run.role) && run.role !== 'tool')
    const toolRuns = feedRuns.filter((run) => run.role === 'tool')
    const FEED_ASIDE_BUDGET = 2
    const orderedRuns = []
    for (const run of humanRuns) orderedRuns.push({ ...run, bucket: 'human' })
    for (const run of asideRuns.slice(0, FEED_ASIDE_BUDGET)) orderedRuns.push({ ...run, bucket: 'aside' })
    for (const run of toolRuns) orderedRuns.push({ ...run, bucket: 'tool' })
    if (orderedRuns.length === 0) for (const run of feedRuns) orderedRuns.push({ ...run, bucket: 'human' })
    const spokenRuns = humanRuns
    let spokenShown = 0
    // The newest spoken line is shown even if the repeat gate has already seen it:
    // a feed with no voices at all is worse than one sentence said twice.
    for (const run of orderedRuns) {
      if (run.bucket === 'tool' && spokenShown === 0) continue
      const newestSpoken = run.bucket === 'human' && spokenShown === 0
      if (newestSpoken !== true && !freshLoose('f:' + run.role + ':' + run.text.slice(0, 60))) continue
      feedLines.push(feedLineOf(run))
      if (run.bucket === 'human') spokenShown += 1
      if (feedLines.length >= 12) break
    }
    if (feedLines.length === 0) {
      for (const run of feedRuns) {
        if (!freshLoose('f:' + run.role + ':' + run.text.slice(0, 60))) continue
        feedLines.push(feedLineOf(run))
        if (feedLines.length >= 10) break
      }
    }
    if (feedLines.length > 0) {
      lines.push('recent-feed:')
      lines.push(...feedLines)
    }
    const thoughtLines = []
    // Newest first: a thought from this morning is a thought; a thought from a
    // month ago is a quotation the digest keeps reciting.
    const clipThought = (text) => {
      // Old entries quote whole paragraphs inside 「」. Trim the quotes first, otherwise
      // a single pasted paragraph eats the entire 180-char budget and three thoughts
      // in a row read like the same wall of text.
      const squeezed = String(text).replace(/「([^」]{40,})」/g, (whole, inner) => '「' + inner.slice(0, 40).replace(/\s+/g, ' ') + '…」')
    // Old thoughts carry the similarity score the template used to print.
    // A mind does not say '（相似 0.724）' out loud.
    .replace(/（(?:相似\s*)?0?\.\d+）|\((?:相似\s*)?0?\.\d+\)/g, '')
      const clean = squeezed.replace(/\s+/g, ' ').trim()
      if (clean.length <= THOUGHT_DISPLAY_MAX) return clean
      const head = clean.slice(0, THOUGHT_DISPLAY_MAX)
      const cut = Math.max(head.lastIndexOf('，'), head.lastIndexOf('。'), head.lastIndexOf('；'), head.lastIndexOf(' '))
      return (cut > 60 ? head.slice(0, cut) : head) + '…'
    }
    const thoughtFresh = (t) => {
      const stamp = Date.parse(String(t.at ?? ''))
      return Number.isFinite(stamp) ? Date.now() - stamp <= THOUGHT_MAX_AGE_MS : true
    }
    // A thought that quotes a tool's own label is a replay of the machinery,
    // not of a memory. The pool no longer builds these, but the archive is full
    // of them; skip them at display time so history stays intact on disk.
    const THOUGHT_NOISE = /(?:输出|工具|思考) · |\[cwd:|resolvedFrom=/
    // A thought built out of long English runs is either a debugging draft or
    // an English session title. Neither is her own voice, and both read as a
    // wall of latin text in the middle of a Chinese mind. Keep the thought only
    // when the Chinese actually outnumbers the latin characters.
    const THOUGHT_LATIN_RUN = /[A-Za-z][A-Za-z0-9 ,.'"()\/\-]{24,}/
    const latinVoiced = (text) => {
      if (!THOUGHT_LATIN_RUN.test(text)) return false
      const latin = (text.match(/[A-Za-z]/g) ?? []).length
      const han = (text.match(/[\u4e00-\u9fff]/g) ?? []).length
      return latin > han
    }
    // The whole-sentence latin check let a Chinese frame carry an English quote:
    // "「Research task (read-only web)…」和「结论…」" has plenty of Han characters,
    // so it passed while the quoted memory itself was a delegation prompt. Judge
    // each quotation on its own.
    const quotedLatin = (text) => {
      const inner = String(text).match(/「([^」]*)」/g) ?? []
      for (const chunk of inner) {
        const body = chunk.slice(1, -1)
        const latin = (body.match(/[A-Za-z]/g) ?? []).length
        const han = (body.match(/[\u4e00-\u9fff]/g) ?? []).length
        if (latin >= 12 && latin > han) return true
      }
      return false
    }
    // The pair guard inside findAssociations only protects new thoughts; the archive
    // already holds records where both halves are the same sentence. Replaying those
    // reads as a stutter, so the same test runs again at print time. Compare the
    // clipped display form, because the clip is what the reader actually sees.
    const fold = (s) => String(s).replace(/\s+/g, '').replace(/[，。、；：！？,.!?;:「」“”"'（）()【】\[\]]/g, '').toLowerCase()
    const selfQuoted = (text) => {
      const q = String(text).match(/「([^」]*)」/g) ?? []
      if (q.length < 2) return false
      const a = fold(q[0].slice(1, -1))
      const b = fold(q[1].slice(1, -1))
      if (a === '' || b === '') return false
      if (a === b) return true
      return a.length > 24 && b.length > 24 && (a.includes(b) || b.includes(a))
    }
    // The archive already holds thoughts that quote the stub, because the stub
    // was an eligible partner when they were written. Redacting at print time
    // cannot repair that -- the hole is already inside the sentence -- so the
    // whole thought is refused. New thoughts cannot reach here any more, since
    // findAssociations() no longer offers the stub as a partner.
    const quotedStub = (text) => {
      for (const chunk of String(text).match(/「([^」]*)」/g) ?? []) {
        if (isRedactionStub(chunk.slice(1, -1))) return true
      }
      return false
    }
    const thoughtUsable = (t) => {
      const text = String(t.text ?? t)
      return !THOUGHT_NOISE.test(text) && !latinVoiced(text) && !quotedLatin(text) && !quotedStub(text) && !selfQuoted(text)
    }
    // Same sentence twice in one build is a stutter, not a coincidence: the
    // repeat window only compares across turns, so a duplicate has to be
    // caught against what this build already printed.
    const printedThought = new Set()
    // Two thoughts built from the same memory read as one thought repeated, no
    // matter how differently the shape words it. Track the memories already
    // quoted in this build and let the newest voice for each memory through
    // first; older ones only fill the remaining seats.
    const printedQuotes = new Set()
    const quoteKeys = (text) => {
      const keys = []
      for (const chunk of String(text).match(/「([^」]*)」/g) ?? []) {
        const key = fold(chunk.slice(1, -1)).slice(0, 36)
        if (key.length >= 6) keys.push(key)
      }
      return keys
    }
    for (const t of this.thoughts.slice(-30).reverse()) {
      const text = String(t.text ?? t)
      if (text === '') continue
      if (!thoughtFresh(t)) continue
      if (!thoughtUsable(t)) continue
      const printKey = text.slice(0, 80)
      if (printedThought.has(printKey)) continue
      const keys = quoteKeys(text)
      if (keys.some((key) => printedQuotes.has(key))) continue
      if (!fresh('t:' + text.slice(0, 60), text)) continue
      printedThought.add(printKey)
      for (const key of keys) printedQuotes.add(key)
      thoughtLines.push(`  - ${clipThought(text)}`)
      // Twenty lines of quotation is not a mind, it is a transcript. Eight is
      // enough to show the shape of what is on its mind right now.
      if (thoughtLines.length >= 8) break
    }
    if (thoughtLines.length === 0) {
      for (const t of this.thoughts.slice(-30).reverse()) {
        const text = String(t.text ?? t)
        if (text === '') continue
        if (!thoughtFresh(t)) continue
        if (!thoughtUsable(t)) continue
        const printKey = text.slice(0, 80)
        if (printedThought.has(printKey)) continue
        const keys = quoteKeys(text)
        if (keys.some((key) => printedQuotes.has(key))) continue
        if (!freshLoose('t:' + text.slice(0, 60))) continue
        printedThought.add(printKey)
        for (const key of keys) printedQuotes.add(key)
        thoughtLines.push(`  - ${clipThought(text)}`)
        if (thoughtLines.length >= 8) break
      }
    }
    if (thoughtLines.length === 0) {
      // Nothing recent enough to be a live thought. An empty section reads as
      // 'no mind here', which is worse than admitting the quotes are old.
      // Deliberately bypasses the repeat window: the window is what keeps the
      // same sentence from being recited every turn, but it must not be allowed
      // to leave the section empty when nothing fresher exists.
      // The same sentence can appear many times in the archive; printing it
      // three times tells the reader nothing. Keep the newest distinct ones.
      const quotedOld = new Set()
      for (const t of this.thoughts.slice(-60).reverse()) {
        const text = String(t.text ?? t).trim()
        if (text === '') continue
        if (!thoughtUsable(t)) continue
        const fingerprint = text.slice(0, 60)
        if (quotedOld.has(fingerprint)) continue
        quotedOld.add(fingerprint)
        thoughtLines.push(`  - （较早）${clipThought(text)}`)
        if (thoughtLines.length >= 3) break
      }
    }
    if (thoughtLines.length > 0) {
      lines.push('spontaneous-thoughts:')
      lines.push(...thoughtLines)
    }
    // Unfinished work is the one thing worth repeating before it is finished:
    // it is small, it changes as items open and close, and silence about it is
    // how a promise quietly dies.
    const openLoops = typeof this.openLoops === 'function' ? this.openLoops() : []
    if (openLoops.length > 0) {
      lines.push('open-loops:')
      for (const loop of openLoops.slice(0, 20)) lines.push(`  - ${String(loop.what ?? '').slice(0, 600)}`)
    }
    const soul = typeof this.soulReport === 'function' ? this.soulReport() : null
    if (soul) {
      const exp = soul.expectations ?? {}
      const pending = Number(exp.pending ?? 0)
      const broken = Number(exp.broken ?? 0)
      if (pending > 0 || broken > 0) {
        lines.push(`expectations: pending=${pending} broken=${broken}`)
      }
    }
    // Check for actual content, not for a line count: the counters at the top
    // always exist, so comparing lengths said "nothing new" while hot-nodes were
    // printed right above it.
    const reported = lines.some((line) => /^(hot-nodes|recent-chapters|recent-feed|spontaneous-thoughts|open-loops|expectations):/.test(line))
    if (!reported) {
      lines.push('本轮无新增（脑在运行，但没有新东西进入注意）')
    }
    return lines.join('\n')
  }

  /**
   * The same digest, cut into pieces that each fit the panel's per-section cap.
   *
   * The digest reads better as several labelled blocks than as one wall of
   * text, and the split is also what lifts the 20k display ceiling: the client
   * clamps every section on its own, so N sections mean N times the room.
   * Nothing is summarised away here; long blocks are cut on a line boundary so
   * no sentence ends up sliced in half.
   */
  liveDigestBlocks() {
    const now = Date.now()
    const cached = this.digestBlocksCache
    // Every slot provider asks for the blocks during the same assembly, and
    // rebuilding would both cost twelve passes and bump the repeat window
    // twelve times, which would make every entry look stale at once.
    if (cached !== undefined && cached !== null && now - cached.at < DIGEST_SECTION_CACHE_MS) {
      return cached.blocks
    }
    const full = this.liveDigest()
    const blocks = []
    if (full !== '') {
      // A new block starts at a bare `key:` header line; indented lines belong
      // to the block above them. The header also names the block, so the title
      // and the content can never drift apart.
      const groups = []
      let current = []
      for (const line of full.split('\n')) {
        if (/^[a-z-]+:$/.test(line) && current.length > 0) {
          groups.push(current)
          current = []
        }
        current.push(line)
      }
      if (current.length > 0) groups.push(current)
      for (const group of groups) {
        const key = /^[a-z-]+:$/.test(group[0] ?? '') ? group[0] : ''
        const label = DIGEST_SECTION_LABELS[key] ?? '续'
        const parts = []
        let piece = []
        let size = 0
        for (const line of group) {
          if (size > 0 && size + line.length + 1 > DIGEST_SECTION_CHARS) {
            parts.push(piece.join('\n'))
            piece = []
            size = 0
          }
          piece.push(line)
          size += line.length + 1
        }
        if (piece.length > 0) parts.push(piece.join('\n'))
        parts.forEach((text, index) => {
          blocks.push({ title: index === 0 ? label : label + '（续 ' + (index + 1) + '）', text })
        })
      }
    }
    // There are a fixed number of slots, so anything past the last one would be
    // silently dropped — which is exactly the kind of quiet truncation this
    // whole design exists to avoid. Fold the overflow into the final block
    // instead: the panel would clamp that one, but the model still reads every
    // word.
    const limit = DIGEST_SECTION_SLOTS - 1
    if (blocks.length > limit) {
      const head = blocks.slice(0, limit)
      const tail = blocks.slice(limit)
      head.push({
        title: tail[0].title,
        text: tail.map((block) => block.text).join('\n'),
      })
      this.digestBlocksCache = { at: now, blocks: head }
      return head
    }
    this.digestBlocksCache = { at: now, blocks }
    return blocks
  }

  sceneSource() {
    // Identical to snapshot(), kept as a separate entry point because the
    // paged route needs the arrays untrimmed and unlimited.
    return this.snapshot()
  }

  snapshot() {
    const degree = this.degrees()
    const nodes = this.graph.nodes.map((n) => ({
      id: n.id,
      label: n.label,
      kind: n.kind,
      organ: n.organ,
      pos: n.pos,
      strength: n.strength ?? 1,
      salience: n.salience ?? 0.5,
      activation: Number((this.activation.get(n.id) ?? 0).toFixed(3)),
      traceCount: n.traceCount ?? 0,
      // Reasoning and tool output are stored as small satellite nodes: the
      // scene needs to know which they are so it can draw them dimmer and
      // smaller than the conclusion they hang off.
      detailRef: n.detailRef ?? null,
      detailLen: n.detailLen ?? null,
      // Sleeping memories are still in the scene: the panel dims them instead
      // of dropping them, because "asleep" must never look like "gone".
      lifecycle: n.lifecycle ?? 'active',
      wakeCount: Number(n.wakeCount ?? 0),
      degree: degree.get(n.id) ?? 0,
      tags: n.tags ?? [],
      structure: n.structure ?? structureOf(n.id, n.organ),
    }))
    const edges = this.graph.edges.map((e) => ({
      id: e.id,
      a: e.a,
      b: e.b,
      w: Number((e.w ?? 0.5).toFixed(3)),
      kind: e.kind,
    }))
    return {
      revision: this.graph.revision ?? 0,
      savedAt: this.graph.savedAt ?? null,
      phase: this.phase,
      neuromodulators: this.neuromodulators,
      // The Client draws from this instead of keeping its own copy of the
      // anchors: one number, one owner.
      organs: ORGANS.map((organ) => ({
        ...organ,
        anchor: ORGAN_ANCHORS[organ.id] ?? [0, 0, 0],
        structures: structuresFor(organ.id).map((s) => s.id),
      })),
      nodes,
      edges,
      pulses: this.pulses.slice(-120),
      self: this.selfModel(),
      stats: this.store.stats(),
      feed: this.feed.slice(-200),
      thoughts: this.thoughts.slice(-60),
      ingested: this.ingested,
      counts: { nodes: nodes.length, edges: edges.length },
    }
  }

  /**
   * The poll answer for a client that already holds a revision. It is always
   * cheap: live quantities plus a `stale` flag that says whether the shape of
   * the graph moved out from under it. The caller then schedules one full
   * refresh instead of receiving a full scene on every single poll.
   */
  lightDelta(revision) {
    const current = this.graph.revision ?? 0
    const stale = revision !== current
    // Brightness is read from the hottest nodes first, so a hundred and twenty
    // of them carry the whole picture. Everything below that is a rounding
    // error the eye cannot resolve, and shipping it made every poll a quarter
    // of a megabyte.
    const activation = []
    for (const [id, value] of this.activation) {
      if (value > 0.02) activation.push([id, Number(value.toFixed(3))])
    }
    activation.sort((a, b) => b[1] - a[1])
    const hotspot = activation.length > 160 ? activation.slice(0, 160) : activation
    return {
      unchanged: !stale,
      stale,
      revision: current,
      phase: this.phase,
      neuromodulators: this.neuromodulators,
      activation: hotspot,
      pulses: this.pulses.slice(-90),
      feed: this.feed.slice(-24),
      thoughts: this.thoughts.slice(-12),
      ingested: this.ingested,
      counts: { nodes: this.graph.nodes.length, edges: this.graph.edges.length },
    }
  }

  /**
   * Cheap delta for a client that already holds the current revision: only what
   * actually moved between polls. Keeps a 20k-node brain at 2Hz affordable.
   */
  delta(revision) {
    if (revision !== (this.graph.revision ?? 0)) return null
    const activation = []
    for (const [id, value] of this.activation) {
      if (value > 0.02) activation.push([id, Number(value.toFixed(3))])
    }
    activation.sort((a, b) => b[1] - a[1])
    return {
      unchanged: true,
      revision: this.graph.revision ?? 0,
      phase: this.phase,
      neuromodulators: this.neuromodulators,
      activation: activation.length > 160 ? activation.slice(0, 160) : activation,
      pulses: this.pulses.slice(-90),
      feed: this.feed.slice(-24),
      thoughts: this.thoughts.slice(-12),
      ingested: this.ingested,
      counts: { nodes: this.graph.nodes.length, edges: this.graph.edges.length },
    }
  }
}


