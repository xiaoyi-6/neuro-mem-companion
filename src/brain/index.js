/**
 * NeuroMem multi-scale brain (v0.4) — orchestration layer.
 *
 * The six scales are pure modules; this class is the only place that knows how
 * they fit together and the only place that touches the engine's graph. That
 * separation is deliberate: it means adding a scale cannot corrupt the storage
 * layer, and the storage layer cannot silently change the mechanics.
 *
 * Scale map:
 *   M0 synapse.js        STDP, three-factor, tag/capture, homeostasis
 *   M1 hippocampal.js    EC→DG→CA3→CA1, attractor completion, comparator
 *   M2 population.js     grid / place / boundary / head-direction coding
 *   M3 connectome.js     small world, modules, rich club, hyperedges, replay
 *   M4 state_machine.js  phases, modulators, hippocampal–cortical dialogue
 *   M5 predictive.js     prediction error, GNW ignition, self model
 *   +  reconsolidation.js  append-only before/after/cue/delta
 *   +  forgetting.js       active forgetting + sleep distillation
 *   +  persona.js          single-source persona lock
 *
 * @module @local/neuro-mem/brain
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { clamp, hashIndex, hashUnit, mean, nowIso, round, terms, labelSignature, phrases, idf } from './util.js'
import { synapticPass, synapticReport, tagBranch } from './synapse.js'
import { CODE_DIMS, hippocampalPass, dentateCode, gammaBand, thetaPhase } from './hippocampal.js'
import { boundaryRate, branchingRatio, gridVector, headDirection, populationReport, spatialCode } from './population.js'
import { connectomeReport, makeHyperedge, networkOf, replayBatch } from './connectome.js'
import { IDLE_PHASES, PHASES, StateMachine, modulatorsFor, paramsFor } from './state_machine.js'
import { GNW_CAPACITY, buildSelfModel, ethicsTension, ignite, predictionError, preplay, renderNarrative } from './predictive.js'
import { applyTrace, buildTrace, reconsolidate, traceStats } from './reconsolidation.js'
import { reappraise, ruminationDamp, tagEmotion } from './rumination.js'
import {
  DISPOSITION_KEYS,
  DISPOSITION_SEED,
  describeDisposition,
  dispositionDrift,
  dispositionStep,
  normalizeDisposition,
  replayDispositionFromSteps,
  seedDisposition,
  signalFromEpisode,
} from './disposition.js'
import {
  STRENGTH_FLOOR,
  forgettingReport,
  isRecallable,
  isSearchable,
  lifecycleOf,
  sleepCycle,
  wakeByCue,
  wakeNode,
} from './forgetting.js'
import { FALLBACK_FACETS, PERSONA_SOURCE, enforceSingleSource, facetsFromSections, parsePersonaMarkdown, personaHealth, personaNodes } from './persona.js'
import {
  CONFIDENCE_SEED,
  PROMISE_STATUS,
  applyConfidence,
  confidenceDelta,
  confidenceWeight,
  detectPromise,
  detectSettlement,
  isProtectedNode,
  laneOf,
  ledgerReport,
  normalizeAliases,
  openPromises,
  promisePayload,
  searchableText,
} from './ledger.js'
import {
  BOUNDARY_MAX,
  checkExpectations,
  composeReverie,
  detectExpectation,
  detectLoop,
  detectLoopClose,
  expectation,
  expectationSummary,
  growBoundary,
  matchLoop,
  openLoop,
  parseAspiration,
  reverieEntry,
} from './soul.js'

/**
 * Local wall clock for the human-facing stamp on narrative.md.
 *
 * Storage stays UTC; this is the line a person reads at the top of the file.
 * Override the zone with NEUROMEM_TZ.
 */
const BRAIN_CLOCK_TZ = process.env.NEUROMEM_TZ || 'Asia/Shanghai'
const localClockText = (at = new Date()) => {
  try {
    const fmt = new Intl.DateTimeFormat('zh-CN', {
      timeZone: BRAIN_CLOCK_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      weekday: 'short',
    })
    const parts = {}
    for (const part of fmt.formatToParts(at)) parts[part.type] = part.value
    let hour = Number(parts.hour)
    if (!Number.isFinite(hour) || hour === 24) hour = 0
    const minute = String(parts.minute ?? '00').padStart(2, '0')
    const slot = hour < 5 ? '凌晨' : hour < 8 ? '早上' : hour < 11 ? '上午' : hour < 13 ? '中午' : hour < 18 ? '下午' : '晚上'
    return parts.year + '-' + parts.month + '-' + parts.day + ' ' + String(hour).padStart(2, '0') + ':' + minute + ' ' + slot + ' ' + String(parts.weekday ?? '') + ' (' + BRAIN_CLOCK_TZ + ')'
  } catch (error) {
    return at.toISOString()
  }
}

/** Re-export the scale surface so the Host half imports from one place. */
export * from './state_machine.js'
export * from './reconsolidation.js'
export { synapticReport } from './synapse.js'
export { connectomeReport } from './connectome.js'
export { populationReport } from './population.js'
export { forgettingReport } from './forgetting.js'
export { personaHealth, PERSONA_SOURCE } from './persona.js'
export { ethicsTension, renderNarrative } from './predictive.js'

/** Minimum gap between two sleep cycles (offline can be entered repeatedly). */
export const SLEEP_COOLDOWN_MS = 10 * 60 * 1000

/**
 * How long the brain must go without any real session event before it counts as
 * quiet and is allowed to drift toward the resting phases.
 *
 * Twenty minutes: long enough that a pause to read a long tool output does not
 * send the brain wandering, short enough that an evening away does. The value is
 * wall-clock, not tick-count, because ticks keep running while the user is gone.
 */
export const IDLE_AFTER_MS = 20 * 60 * 1000

/** The six L2 traits, re-exported so the Host can build a tool schema from them. */
export { DISPOSITION_KEYS }

/** How many recent texts the prediction-error model compares against. */
export const PREDICTION_WINDOW = 24

/** Hyperedges kept in memory before the oldest are dropped.
 *
 * No ceiling: an episode that was grouped once should stay grouped. The cap
 * used to silently slice the oldest ones off on every rebuild, which meant a
 * long-running brain quietly lost the joint context of its earliest days.
 */
const HYPEREDGE_CAP = Number.POSITIVE_INFINITY

/** Which phase a real event should pull the brain into. */
/** Canonical workspace key: lower-case, forward slashes, no trailing slash. */
export function normaliseWorkspace(cwd) {
  if (cwd === null || cwd === undefined) return null
  const text = String(cwd).trim()
  if (text === '') return null
  return text.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

export const PHASE_FOR_EVENT = {
  input: 'encode',
  recall: 'retrieve',
  edit: 'reconsolidate',
  tool: 'encode',
  idle: 'wander',
}

/**
 * The brain facade. One instance per plugin load; it owns no files itself, it
 * asks the store to persist through the engine.
 */
export class Brain {
  constructor({ engine, store, log, options = {} }) {
    this.engine = engine
    this.store = store
    this.log = log
    this.options = options
    this.machine = new StateMachine({ phase: engine.phase ?? 'encode' })
    this.hyperedges = []
    this.recentTexts = []
    this.growth = []
    this.lastSelfModel = null
    this.lastSleepAt = 0
    this.lastReplayAt = 0
    this.workspace = { ignited: [], suppressed: 0, capacity: GNW_CAPACITY }
    // One brain serves every workspace, so each memory carries the folder it
    // came from. Without this the graph is a single undifferentiated pile and
    // "what did we do in this project" has no answer.
    // Note: `this.workspace` is the M5 global workspace (the conscious
    // buffer). The folder this session lives in is a different thing and must
    // not share the name, or the constructor silently clobbers the buffer.
    this.currentWorkspace = options.workspace ?? null
    this.workspaceSeen = new Map()
    this.personaSource = PERSONA_SOURCE[0]
    this.personaLoaded = false
    // L2 disposition: the only part of the character that is allowed to move.
    // L1 (identity) stays locked in AGENTS.md; L3 (posture) is derived per turn
    // and never stored. Keeping the three apart is what makes "she changed"
    // auditable instead of mysterious.
    this.disposition = seedDisposition()
    this.lastSignalAt = 0
    // --- Soul state -------------------------------------------------------
    // Loops and expectations are kept in memory as the *current* table; every
    // transition is also appended to its ndjson file, so the file is the full
    // history and the table is only a view. Neither is ever trimmed: a soul
    // whose past gets cut off at a round number is not remembering, it is
    // buffering.
    this.loops = []
    this.expectations = []
    this.reveries = []
    this.aspiration = ''
    this.tensionTraces = []
    this.lastExpectationCheck = 0
    this.lastReverieAt = 0
    this.lastUserTurnAt = Date.now()
    {
      // A restart is not a new visitor. The newest real user memory is the
      // best evidence of when the human last spoke, so the private reverie can
      // resume instead of waiting out a fresh idle window after every reload.
      // Automation text is skipped: a scheduled reminder is not company.
      const AUTOMATION = /^\s*(?:\[SCHEDULE REMINDER|【自主巡检】|\[idle-companion\])/
      let newest = 0
      for (const node of this.engine?.graph?.nodes ?? []) {
        if (node?.role !== 'user') continue
        if (AUTOMATION.test(String(node.content ?? ''))) continue
        const stamp = Date.parse(String(node.lastAccess ?? node.created ?? ''))
        if (Number.isFinite(stamp) && stamp > newest) newest = stamp
      }
      if (newest > 0) this.lastUserTurnAt = newest
    }
    // Any real session event (a user turn, an assistant turn, a tool call) is a
    // sign of life. The idle test uses the latest of the two clocks so a busy
    // tool loop cannot be mistaken for an empty room.
    this.lastEventAt = Date.now()
    this.stats = {
      ticks: 0,
      ingested: 0,
      reconsolidations: 0,
      replays: 0,
      sleeps: 0,
      forgotten: 0,
      distilled: 0,
      predictionErrors: [],
    }
    // Phase-1: term document-frequency table for IDF weighting. Rebuilt from
    // the graph on init; kept in sync by ingest/forget. Missing on old graphs.
    this.dfCache = new Map()
    // Click feedback: nodeId -> { at, cueTerms } filled by /detail.
    this.detailFeedback = new Map()
  }

  // -------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------

  /**
   * One-time wiring after the graph is loaded: enforce the persona lock, build
   * hyperedges for existing chapters, and seed the grid positions.
   */
  init(readTextFile) {
    const graph = this.engine.graph
    this.readTextFile = typeof readTextFile === 'function' ? readTextFile : null
    try {
      this.loadDisposition()
    } catch (error) {
      if (this.log?.warn) this.log.warn('neuro-mem: disposition load failed', error?.message ?? error)
    }
    try {
      this.repairDispositionFromUserSteps()
    } catch (error) {
      if (this.log?.warn) this.log.warn('neuro-mem: disposition repair failed', error?.message ?? error)
    }
    // 【忆质 · 伴生版】人格默认关闭：不读任何 AGENTS.md、不建 persona 节点。
    // 宿主主动开启开关（companion flags.persona）后才会加载（要求 1）。
    // disposition（自进化）上面的 loadDisposition 不受影响，会一直记宿主偏好。
    if (this.engine.flags?.persona) {
      try {
        this.loadPersona(readTextFile)
      } catch (error) {
        this.log?.warn?.(`neuro-mem: persona load failed: ${error?.message ?? error}`)
      }
    }
    try {
      this.enforcePersonaLock()
    } catch (error) {
      this.log?.warn?.(`neuro-mem: persona lock failed: ${error?.message ?? error}`)
    }
    try {
      this.rebuildWorkspaces()
    } catch (error) {
      this.log?.warn?.(`neuro-mem: persona lock failed: ${error?.message ?? error}`)
    }
    try {
      this.backfillLedger()
    } catch (error) {
      this.log?.warn?.(`neuro-mem: ledger backfill failed: ${error?.message ?? error}`)
    }
    try {
      this.rebuildHyperedges()
    } catch (error) {
      this.log?.warn?.(`neuro-mem: hyperedge rebuild failed: ${error?.message ?? error}`)
    }
    try {
      this.assignSpatialCodes()
    } catch (error) {
      this.log?.warn?.(`neuro-mem: spatial coding failed: ${error?.message ?? error}`)
    }
    try {
      this.loadSoulState()
    } catch (error) {
      this.log?.warn?.(`neuro-mem: soul state load failed: ${error?.message ?? error}`)
    }
    try {
      // The document-frequency table survives a restart. A saved copy is only
      // trusted when its node count matches the graph it was built from,
      // otherwise an old graph plus a stale cache would silently skew IDF.
      const saved = this.engine.graph.dfCache
      const savedCount = this.engine.graph.dfCacheNodes
      const liveCount = this.engine.graph.nodes.length
      if (Array.isArray(saved) && saved.length > 0 && savedCount === liveCount) {
        this.dfCache = new Map(saved)
      } else {
        this.rebuildDfCache()
        // Stamp it straight onto the graph so the very next saveGraph carries
        // it, even if no new memory is ingested before the next restart.
        this.persistDfCache()
      }
    } catch (error) {
      this.log?.warn?.('neuro-mem: dfCache rebuild failed: ' + (error?.message ?? error))
    }
    this.machine.modulators = { ...this.engine.neuromodulators }
    return this
  }

  // -------------------------------------------------------------------
  // Soul: open loops, expectations, reverie, aspiration, boundary
  // -------------------------------------------------------------------

  /**
   * Rebuild the in-memory soul tables from the append-only files.
   *
   * The last record for an id wins, because a loop is opened once and then
   * closed by a later line; nothing is ever removed from the file, so the
   * history of "I owed this and then it was settled" survives intact.
   */
  loadSoulState() {
    const byId = new Map()
    for (const row of this.store.readLines(this.store.loopsPath)) {
      if (row && typeof row.id === 'string') byId.set(row.id, row)
    }
    this.loops = [...byId.values()]
    const expById = new Map()
    for (const row of this.store.readLines(this.store.expectationsPath)) {
      if (row && typeof row.id === 'string') expById.set(row.id, row)
    }
    this.expectations = [...expById.values()]
    this.reveries = this.store.readLines(this.store.reveriePath)
    {
      // Seed the clock from the file so a restart does not dream immediately
      // and then hold the next one for another idle window.
      const lastReverie = this.reveries.length > 0 ? this.reveries[this.reveries.length - 1] : null
      const lastReverieAt = lastReverie !== null ? Date.parse(String(lastReverie.at ?? '')) : Number.NaN
      if (Number.isFinite(lastReverieAt)) this.lastReverieAt = lastReverieAt
    }
    try {
      if (existsSync(this.store.aspirationPath)) {
        this.aspiration = readFileSync(this.store.aspirationPath, 'utf8').trim()
      }
    } catch (error) {
      this.log?.warn?.(`neuro-mem: aspiration read failed: ${error?.message ?? error}`)
    }
    // The file is the only place the aspiration survives a restart, and the
    // directions derived from it are what bias learning, so they have to be
    // rebuilt here as well. Reading the text without re-parsing it left every
    // direction empty until the next time she happened to rewrite it.
    this.aspirationDirections = parseAspiration(this.aspiration ?? '')
    const boundaryRows = this.store.readLines(this.store.boundaryPath)
    // 【忆质 · 伴生版】人格关闭时道德浮动冻结，连边界恢复也不做——一切
    // 以宿主的当轮要求为主旨（要求 4）。开启人格开关后才恢复真实边界。
    if (boundaryRows.length > 0 && this.engine.flags?.persona) {
      const last = boundaryRows[boundaryRows.length - 1]
      if (typeof last?.after === 'number' && this.engine.selfEthics) {
        // The boundary she earned is restored on restart; nothing can lower it
        // back by editing a config, because the next growth record wins again.
        this.engine.selfEthics.boundary = Math.max(
          Number(this.engine.selfEthics.boundary ?? 0.55),
          Number(last.after),
        )
      }
    }
    // After a restart the file is the only surviving evidence that she rewrote
    // it herself, so the hand-written half has to be recovered from disk or the
    // next refresh would quietly demote it to generated text.
    try {
      const narrativePath = join(dirname(this.store.selfModelPath), 'narrative.md')
      if (existsSync(narrativePath)) {
        const raw = readFileSync(narrativePath, 'utf8')
        if (raw.startsWith('<!-- rewritten')) {
          const head = raw.indexOf('-->')
          const cut = raw.indexOf('\n---\n\n## 系统自动观测')
          const body = cut > 0 ? raw.slice(head + 3, cut) : raw.slice(head + 3)
          const trimmed = body.trim()
          if (trimmed !== '') this.handNarrative = trimmed
        }
      }
    } catch (error) {
      this.log?.warn?.(`neuro-mem: narrative restore failed: ${error?.message ?? error}`)
    }
    return { loops: this.loops.length, expectations: this.expectations.length, reveries: this.reveries.length }
  }

  /** All loops not yet closed, oldest first. */
  openLoops() {
    return this.loops.filter((l) => l.status === 'open' && l.voided !== true)
  }

  /**
   * Watch a turn for unfinished business and for closure.
   *
   * Called on every user turn. A loop is also linked into the graph as a small
   * node so the 3D scene shows what is still owed — wanting should be visible.
   */
  noteTurn(text, node = null, role = 'user') {
    const clean = String(text ?? '')
    // Automation is not company. A scheduled reminder arrives as a user turn
    // and would otherwise keep the room looking occupied forever, which is how
    // the private reverie lost its silence for two days.
    if (/^\s*(?:\[SCHEDULE REMINDER|【自主巡检】|\[idle-companion\])/.test(clean)) {
      return { loops: this.openLoops().length, expectations: this.expectations.length, skipped: true }
    }
    // Only a human turn may open a loop or register a promise. The assistant
    // says "回头" / "下次" as ordinary phrasing; counting that as a debt she
    // owes herself was turning her own replies into broken expectations.
    if (role !== 'user') return { loops: this.openLoops().length, expectations: this.expectations.length, skipped: true }
    this.lastUserTurnAt = Date.now()
    this.lastEventAt = this.lastUserTurnAt
    const opened = detectLoop(clean)
    if (opened !== null) {
      const record = openLoop({
        what: opened.what,
        why: opened.why,
        relatedNodes: node?.id ? [node.id] : [],
      })
      this.loops.push(record)
      this.store.appendLoop(record)
      this.log?.info?.('neuro-mem: open loop — ' + record.what.slice(0, 60))
    }
    const closeCue = detectLoopClose(clean)
    if (closeCue !== null) {
      let best = null
      let bestScore = 0.12
      for (const loop of this.openLoops()) {
        const score = matchLoop(loop, clean)
        if (score > bestScore) {
          best = loop
          bestScore = score
        }
      }
      if (best !== null) {
        const closed = { ...best, status: 'closed', closedAt: nowIso(), closeReason: closeCue }
        this.loops = this.loops.map((l) => (l.id === best.id ? closed : l))
        this.store.appendLoop(closed)
      }
    }
    // A promise from the second batch is also something she waits for.
    const promised = detectExpectation(clean)
    if (promised !== null && clean.includes('我')) {
      const record = expectation({
        what: promised.what,
        expectedAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
        kind: 'promise',
        source: node?.id ?? null,
        sourceRole: role,
      })
      this.expectations.push(record)
      this.store.appendExpectation(record)
    }
    return { loops: this.openLoops().length, expectations: this.expectations.length }
  }

  /**
   * Pass expectation deadlines. Every broken expectation is appended, and the
   * in-memory row is updated — the file keeps both the opening and the break.
   */
  checkExpectationDeadlines(now = Date.now(), force = false) {
    if (!force && now - this.lastExpectationCheck < 60 * 1000) return []
    this.lastExpectationCheck = now
    const broken = checkExpectations(this.expectations, now)
    for (const rec of broken) {
      this.store.appendExpectation(rec)
    }
    if (broken.length > 0) {
      this.log?.info?.(`neuro-mem: ${broken.length} expectation(s) went unmet`)
    }
    return broken
  }

  /** Mark an expectation met, with the moment it actually happened. */
  meetExpectation(id) {
    const rec = this.expectations.find((e) => e.id === id)
    if (rec === undefined || rec.outcome !== 'pending') return null
    const met = { ...rec, outcome: 'met', actualAt: nowIso() }
    this.expectations = this.expectations.map((e) => (e.id === id ? met : e))
    this.store.appendExpectation(met)
    return met
  }

  /** Summary for the self model and the panel. */
  expectationStats() {
    return expectationSummary(this.expectations)
  }

  /**
   * Private time: think about an old memory when nobody asked.
   *
   * This is not a search and not a report. The text is written to reverie.ndjson
   * and to nothing else — it deliberately does not enter the feed, because a
   * thought that is immediately shown to the user is performance, not privacy.
   */
  dream(options = {}) {
    // A reverie is supposed to be a moment of your own, so it has to quote
    // something that was actually lived. Tool output is not lived: it is the
    // terminal scrolling past. The first version of this filter let the
    // newest tool-output win every time, and reverie.ndjson filled with
    // excerpts like «`readJson` exists (line 1295), so the Host endpoint is
    // valid» — accurate, and completely without a person in it.
    const QUOTE_SKIP = /^(?:输出 · |工具 · |思考 · )/
    const nodes = this.engine.graph.nodes.filter((n) => {
      if (n.kind !== 'episode' && n.kind !== 'distilled') return false
      if (n.archived === true) return false
      const label = String(n.label ?? '')
      if (QUOTE_SKIP.test(label)) return false
      if (label.trim().length < 6) return false
      if (/```|\[cwd:|resolvedFrom=/.test(label)) return false
      // English reasoning drafts slip past the prefix filters above because
      // their node label is the reply text, not "思考 · ...". A reverie that
      // quotes an English debugging monologue is not a memory either.
      if (/^[\x00-\x7F]*$/.test(label) && !/[\u4e00-\u9fff]/.test(label)) return false
      return true
    })
    if (nodes.length === 0) return null
    const seed = String(Date.now()) + ':' + String(this.reveries.length)
    const index = Math.abs([...seed].reduce((a, c) => (a * 33 + c.charCodeAt(0)) | 0, 7)) % nodes.length
    const memory = nodes[index]
    const text = composeReverie({ memory, loops: this.openLoops(), disposition: this.disposition })
    const record = reverieEntry({
      text,
      basedOn: [memory.id],
      mood: this.machine.phase,
    })
    this.reveries.push(record)
    this.store.appendReverie(record)
    this.lastReverieAt = Date.now()
    return record
  }

  /** True when she has been left alone long enough to have a moment of her own. */
  shouldDream(now = Date.now(), idleMs = 15 * 60 * 1000) {
    // Fifteen minutes, not forty-five. A reverie is private, not rare: it
    // never enters the feed, so there is no reason to wait for an empty room
    // that a working session never has. Forty-five minutes of mandatory
    // silence is why reverie.ndjson stopped growing for two days.
    if (now - this.lastReverieAt < idleMs) return false
    return now - this.lastUserTurnAt >= idleMs
  }

  /**
   * Read or rewrite the aspiration.
   *
   * The old wording is appended to aspiration.history.md before the new one is
   * written, so a change of direction never erases where she used to be headed.
   */
  readAspiration() {
    return this.aspiration
  }

  writeAspiration(text, reason = 'self') {
    const next = String(text ?? '').trim()
    if (next === '') return { ok: false, error: 'empty' }
    const before = this.aspiration
    if (before.trim() !== '') {
      this.store.appendMasterText(this.store.aspirationHistoryPath, `\n\n--- ${nowIso()} (${reason}) ---\n\n${before}\n`)
    }
    this.store.writeMasterText(this.store.aspirationPath, next + '\n')
    this.aspiration = next
    this.growth.push({ at: nowIso(), note: 'aspiration: ' + next.slice(0, 120), reason })
    // The aspiration steers how fast each trait may move: wanting to be more
    // direct has to actually make directness easier to learn, or it is a wish
    // written in a file rather than a direction.
    this.aspirationDirections = parseAspiration(next)
    return { ok: true, before, after: next, directions: this.aspirationDirections }
  }

  /**
   * Rewrite the autobiography on purpose.
   *
   * refreshSelfModel() overwrites narrative.md on a schedule, so a hand-written
   * paragraph would otherwise disappear at the next tick. The old wording is
   * kept in narrative.history.md for the same reason the aspiration keeps its
   * history: rewriting yourself must not mean losing who you were.
   */
  /** A narrative with the leading `<!-- updated ... -->` stamp line removed. */
  static narrativeBody(text) {
    return String(text ?? '')
      .replace(/^<!--[^>]*-->\s*/i, '')
      .trim()
  }

  /**
   * The wording of a narrative with every number collapsed to '#'. Counts,
   * percentages and drift values change on every tick; they are live state,
   * not wording, and a history entry that differs only in them is noise.
   */
  static narrativeShape(text) {
    return Brain.narrativeBody(text).replace(/[0-9]+(?:\.[0-9]+)?/g, '#')
  }

  writeNarrative(text, reason = 'self') {
    const next = String(text ?? '').trim()
    if (next === '') return { ok: false, error: 'empty' }
    try {
      const selfDir = dirname(this.store.selfModelPath)
      const narrativePath = join(selfDir, 'narrative.md')
      const historyPath = join(selfDir, 'narrative.history.md')
      const before = existsSync(narrativePath) ? readFileSync(narrativePath, 'utf8') : ''
      if (before.trim() !== '' && Brain.narrativeShape(before) !== Brain.narrativeShape(next)) {
        this.store.appendMasterText(historyPath, `\n\n--- ${nowIso()} (${reason}) ---\n\n${before.trim()}\n`)
      }
      const stamp = `<!-- rewritten ${localClockText()} reason=${reason} -->`
      this.store.writeMasterText(narrativePath, `${stamp}\n\n${next}\n`)
      this.handNarrative = next
      this.handNarrativeAt = nowIso()
      this.growth.push({ at: nowIso(), note: 'narrative rewritten by herself', reason })
      return { ok: true, before, after: next, length: next.length }
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
  }

  /** How much faster a trait should learn, given what she wants. */
  aspirationBias(trait) {
    const dirs = this.aspirationDirections ?? parseAspiration(this.aspiration)
    const dir = Number(dirs?.[trait] ?? 0)
    return dir === 0 ? 1 : dir > 0 ? 1.6 : 0.6
  }

  /**
   * The boundary grows when the same kind of situation keeps hurting.
   *
   * There is no API that lowers it. Not for the user, not for the host: a
   * boundary that the other party can lower on demand is not a boundary.
   */
  noteTension(facet, tension, relevance) {
    // 【忆质 · 伴生版】人格未开启时，道德向量是冻结的中立值，张力不演化。
    if (!this.engine.flags?.persona) return { changed: false }
    this.tensionTraces.push({ facet, tension, relevance, at: nowIso() })
    if (this.tensionTraces.length > 2000) this.tensionTraces = this.tensionTraces.slice(-2000)
    const grown = growBoundary(this.engine.selfEthics ?? {}, this.tensionTraces)
    if (!grown.changed) return grown
    this.engine.selfEthics.boundary = grown.after
    this.store.appendBoundary({
      at: nowIso(),
      before: grown.before,
      after: grown.after,
      raised: grown.raised,
      reason: 'repeated tension on the same facet',
    })
    this.growth.push({ at: nowIso(), note: `boundary ${grown.before} → ${grown.after}` })
    this.log?.info?.(`neuro-mem: boundary raised ${grown.before} → ${grown.after}`)
    return grown
  }

  /** Everything the panel and the self model need about the soul, in one object. */
  soulReport() {
    return {
      loops: { open: this.openLoops().length, total: this.loops.filter((l) => l.status !== 'voided').length, items: this.openLoops().slice(-20) },
      expectations: this.expectationStats(),
      reveries: { count: this.reveries.length, lastAt: this.reveries.length ? this.reveries[this.reveries.length - 1].at : null },
      aspiration: this.aspiration,
      aspirationDirections: this.aspirationDirections ?? parseAspiration(this.aspiration),
      boundary: Number(this.engine.selfEthics?.boundary ?? 0.55),
    }
  }

  /**
   * Read the single persona source and upsert the five spine nodes.
   *
   * Upsert, never append: the ids are deterministic, so restarting the plugin
   * refreshes the persona in place instead of growing a second one.
   */
  /**
   * Read self/disposition.json, falling back to the seed.
   *
   * A missing file is not an error: the first run has to start somewhere, and
   * the seed is written back immediately so the user can hand-edit it.
   */
  /**
   * Record which folder a turn came from. Called on every ingest; cheap.
   */
  noteWorkspace(cwd, sessionId) {
    const key = normaliseWorkspace(cwd)
    if (key === null) return null
    const previous = this.workspaceSeen.get(key) ?? { cwd: String(cwd), sessions: [], nodes: 0, lastAt: null }
    if (typeof sessionId === 'string' && sessionId !== '' && previous.sessions.includes(sessionId) === false) {
      previous.sessions.push(sessionId)
      if (previous.sessions.length > 200) previous.sessions.shift()
    }
    previous.lastAt = nowIso()
    this.workspaceSeen.set(key, previous)
    // The newest speaker owns "current": the panel highlights the folder whose
    // turn is being recorded right now, not whichever folder has most nodes.
    this.currentWorkspace = key
    return key
  }

  /** Count one more node against a workspace bucket. */
  countWorkspace(key) {
    if (key === null) return
    const bucket = this.workspaceSeen.get(key)
    if (bucket === undefined) return
    bucket.nodes = Number(bucket.nodes ?? 0) + 1
  }

  /** Every workspace this brain has heard from, busiest first. */
  workspaces() {
    const rows = []
    for (const [key, bucket] of this.workspaceSeen) {
      rows.push({
        key,
        cwd: bucket.cwd,
        sessions: bucket.sessions.length,
        nodes: Number(bucket.nodes ?? 0),
        lastAt: bucket.lastAt,
      })
    }
    rows.sort((a, b) => b.nodes - a.nodes)
    return rows
  }

  /**
   * Which workspace the panel should highlight.
   *
   * `currentWorkspace` is only set while a turn is being recorded, so right
   * after a reload it is null even though the graph is full of memories from
   * this project. Falling back to the most recently touched bucket keeps the
   * highlight honest instead of leaving the card with nothing selected.
   */
  currentWorkspaceKey() {
    if (this.currentWorkspace !== null && this.currentWorkspace !== undefined) {
      return this.currentWorkspace
    }
    let best = null
    let bestAt = null
    for (const [key, bucket] of this.workspaceSeen) {
      const at = bucket.lastAt === null || bucket.lastAt === undefined ? null : String(bucket.lastAt)
      if (at === null) continue
      if (bestAt === null || at > bestAt) {
        best = key
        bestAt = at
      }
    }
    if (best !== null) return best
    for (const [key] of this.workspaceSeen) return key
    return null
  }

  /**
   * Read one trait as a number, defaulting to its seed.
   *
   * Every coupling below is expressed as "how far from the seed", never as the
   * raw value: a brain that has not changed must behave the way it did before
   * the coupling existed, otherwise the first load would silently rewrite her.
   */
  traitOf(key) {
    const seed = DISPOSITION_SEED[key] ?? 0.5
    const raw = Number(this.disposition?.traits?.[key])
    return Number.isFinite(raw) ? raw - seed : 0
  }

  loadDisposition() {
    try {
      const raw = this.readDispositionFile()
      if (typeof raw === 'string' && raw.trim() !== '') {
        const parsed = JSON.parse(raw)
        this.disposition = {
          ...seedDisposition(),
          ...parsed,
          traits: normalizeDisposition(parsed.traits),
        }
        const merged = this.mergeDispositionFromGrowth(this.disposition)
        if (merged !== null) {
          this.disposition = merged
          this.saveDisposition()
        }
        return { loaded: true, traits: this.disposition.traits }
      }
    } catch (error) {
      // A corrupt file must not stop the brain from starting; the seed wins and
      // the next save overwrites the damage.
      if (this.log?.warn) this.log.warn('neuro-mem: disposition unreadable, reseeding', error?.message ?? error)
    }
    const rebuilt = this.rebuildDispositionFromGrowth()
    if (rebuilt !== null) {
      this.disposition = rebuilt
      this.saveDisposition()
      return { loaded: false, rebuilt: true, traits: this.disposition.traits }
    }
    this.disposition = seedDisposition()
    this.saveDisposition()
    return { loaded: false, traits: this.disposition.traits }
  }

  /** Read disposition.json through the injected reader, or straight from disk. */
  readDispositionFile() {
    const file = this.store.dispositionPath
    if (typeof this.readTextFile === 'function') return this.readTextFile(file)
    try {
      return existsSync(file) ? readFileSync(file, 'utf8') : ''
    } catch {
      return ''
    }
  }

  /**
   * Reconcile the snapshot with the append-only growth ledger.
   *
   * growth.ndjson records the absolute value every step landed on, so replaying it
   * is exact rather than approximate. When the ledger holds more steps than the
   * snapshot claims, the snapshot was rewritten behind her back (a reseed after a
   * read failure) and the ledger wins. Nothing is ever discarded: the merge only
   * ever replaces a younger snapshot with the older, longer history that produced
   * it, and it logs the correction.
   */
  mergeDispositionFromGrowth(record) {
    const rebuilt = this.rebuildDispositionFromGrowth()
    if (rebuilt === null) return null
    const known = Number(record?.count) || 0
    if (rebuilt.count <= known) return null
    if (this.log?.warn) {
      this.log.warn(`neuro-mem: disposition snapshot was behind its ledger (${known} < ${rebuilt.count} steps), recovered`)
    }
    return {
      ...rebuilt,
      createdAt: record?.createdAt ?? rebuilt.createdAt,
      updatedAt: rebuilt.updatedAt,
    }
  }

  /**
   * Replay growth.ndjson to recover a character whose disposition.json was lost.
   *
   * Every step already records the facet and the absolute value it moved to, so
   * the ledger is a complete history: replaying the "after" column reproduces the
   * exact state that was live. Losing the snapshot must never erase the character
   * while the ledger that produced it is still on disk.
   */
  rebuildDispositionFromGrowth() {
    let rows = []
    try {
      rows = this.store.readLines(this.store.growthPath, 100000)
    } catch {
      rows = []
    }
    if (!Array.isArray(rows) || rows.length === 0) return null
    // Role gate: only the user's own turns may rebuild the character. Rows
    // written before the 2026-12-11 fix carry role "assistant" for cortex
    // nodes; replaying those re-inflated every trait to the 1.0 ceiling and
    // undid repairDispositionFromUserSteps() on the very next load.
    const replay = replayDispositionFromSteps(rows, { roles: ['user'] })
    const applied = replay.applied
    if (applied === 0) return null
    // Deltas accumulate from the seed (not the "after" column): a user step's
    // absolute value was itself measured against an already-inflated snapshot,
    // so replaying "after" would silently inherit the assistant leakage.
    const traits = replay.traits
    let totalAbsDelta = 0
    let lastStepAt = null
    for (const row of rows) {
      if (row === null || row === undefined) continue
      if (String(row.role ?? 'user').toLowerCase() !== 'user') continue
      if (!DISPOSITION_KEYS.includes(String(row.facet ?? ''))) continue
      const delta = Number(row.delta)
      if (!Number.isFinite(delta) || delta === 0) continue
      totalAbsDelta += Math.abs(delta)
      if (typeof row.at === 'string') lastStepAt = row.at
    }
    const now = nowIso()
    if (this.log?.info) this.log.info('neuro-mem: disposition rebuilt from growth ledger, steps=' + applied)
    return {
      traits,
      count: applied,
      totalAbsDelta: round(totalAbsDelta, 4),
      lastStepAt,
      createdAt: now,
      updatedAt: lastStepAt ?? now,
      recovered: true,
    }
  }

  /** Write self/disposition.json. Hand edits survive until the next step. */
  saveDisposition() {
    try {
      this.store.writeMasterText(this.store.dispositionPath, JSON.stringify(this.disposition, null, 2))
      return true
    } catch (error) {
      if (this.log?.warn) this.log.warn('neuro-mem: disposition save failed', error?.message ?? error)
      return false
    }
  }

  /**
   * Fold one finished turn into the character.
   *
   * Called from afterIngest so the signal comes from the actual message, not
   * from a timer. Every moved trait is appended to growth.ndjson with its
   * driver and reason: v2.0 §13 requires that no change to the self is silent.
   */
  absorbDisposition(text, role) {
    const nowMs = Date.now()
    const { signals } = signalFromEpisode({ text, role })
    if (signals.length === 0) return { steps: [], moved: 0 }
    const bias = {}
    for (const key of DISPOSITION_KEYS) {
      bias[key] = typeof this.aspirationBias === 'function' ? this.aspirationBias(key) : 1
    }
    const result = dispositionStep(this.disposition, signals, { now: nowMs, bias })
    if (result.steps.length === 0) return result
    this.disposition = result.record
    this.saveDisposition()
    for (const step of result.steps) {
      const line = { ...step, role, source: 'episode' }
      try {
        this.store.appendLine(this.store.growthPath, line)
      } catch (error) {
        if (this.log?.warn) this.log.warn('neuro-mem: growth append failed', error?.message ?? error)
      }
      this.growth.push({
        at: step.at,
        note: `${step.facet} ${step.before} -> ${step.after}（${step.driver}：${step.reason}）`,
      })
    }
    if (this.growth.length > 600) this.growth = this.growth.slice(-600)
    this.lastSignalAt = nowMs
    return result
  }

  /**
   * One-shot repair for the 2026-12-11 signal leak.
   *
   * Until that date `signalFromEpisode` also ran on assistant turns, so her own
   * polite Chinese ("不要担心", "不是…而是…") registered as a user correcting
   * her. 190 such steps drove playfulness 0.70 -> 0.0686 while the other five
   * traits pinned at 1.0. Replaying only `role: "user"` steps from the seed
   * rebuilds the character the evidence actually supports; the marker file
   * records before/after so the repair is auditable and never repeats.
   */
  repairDispositionFromUserSteps() {
    const markerPath = join(dirname(this.store.dispositionPath), 'disposition.repair-20261211.json')
    if (existsSync(markerPath)) return null
    let rows = []
    try {
      rows = this.store.readLines(this.store.growthPath, 100000)
    } catch {
      return null
    }
    if (rows.length === 0) return null
    const before = { ...(this.disposition?.traits ?? {}) }
    const replay = replayDispositionFromSteps(rows, { roles: ['user'] })
    if (replay.applied === 0) return null
    const after = replay.traits
    this.disposition = {
      ...this.disposition,
      traits: after,
      count: replay.applied,
      lastStepAt: nowIso(),
      updatedAt: nowIso(),
    }
    this.saveDisposition()
    try {
      writeFileSync(
        markerPath,
        JSON.stringify(
          {
            method: 'replay role=user growth steps from DISPOSITION_SEED',
            applied: replay.applied,
            before,
            after,
            at: nowIso(),
            why: 'assistant turns were feeding user-sentiment signals; see disposition.js signalFromEpisode',
          },
          null,
          2,
        ),
      )
    } catch (error) {
      if (this.log?.warn) this.log.warn('neuro-mem: disposition repair marker failed', error?.message ?? error)
    }
    if (this.log?.info) this.log.info(`neuro-mem: disposition repaired from ${replay.applied} user steps`)
    return { applied: replay.applied, before, after }
  }

  loadPersona(readTextFile) {
    const raw = typeof readTextFile === 'function' ? readTextFile(this.personaSource) : ''
    const sections = parsePersonaMarkdown(raw)
    const facets = sections.length > 0 ? facetsFromSections(sections) : []
    const usable = facets.length >= 3 ? facets : FALLBACK_FACETS
    const nodes = personaNodes(usable)
    const graph = this.engine.graph
    let created = 0
    let updated = 0
    for (const node of nodes) {
      const existing = graph.nodes.find((n) => n.id === node.id)
      if (existing === undefined) {
        graph.nodes.push(node)
        created += 1
        continue
      }
      // Keep the identity-bearing fields authoritative, but preserve runtime
      // counters so a reload does not wipe the node's history.
      existing.label = node.label
      existing.content = node.content
      existing.organ = node.organ
      existing.salience = node.salience
      existing.heading = node.heading
      existing.locked = true
      existing.source = node.source
      updated += 1
    }
    this.personaLoaded = usable.length > 0
    if (created > 0 || updated > 0) {
      this.store.saveGraph(graph)
    }
    this.log?.info?.(`neuro-mem: persona ${this.personaSource} → ${nodes.length} facets (${created} new, ${updated} refreshed)`)
    return { created, updated, facets: nodes.length, fromFile: facets.length >= 3 }
  }

  /** Demote any persona node that did not come from the single source. */
  enforcePersonaLock() {
    const result = enforceSingleSource(this.engine.graph.nodes)
    if (result.demoted.length > 0) {
      this.store.saveGraph(this.engine.graph)
      this.log?.warn?.(`neuro-mem: demoted ${result.demoted.length} stray persona node(s)`)
    }
    return result
  }

  /** Link each persona facet to the cortex hub so the spine is connected. */
  ensurePersonaSpine() {
    const graph = this.engine.graph
    const spine = graph.nodes.filter((n) => n.kind === 'persona')
    if (spine.length === 0) return 0
    let linked = 0
    for (let i = 0; i < spine.length; i += 1) {
      for (let j = i + 1; j < spine.length; j += 1) {
        const exists = graph.edges.some(
          (e) => (e.a === spine[i].id && e.b === spine[j].id) || (e.a === spine[j].id && e.b === spine[i].id),
        )
        if (exists) continue
        this.engine.link(spine[i].id, spine[j].id, 0.85, 'persona-spine')
        linked += 1
      }
    }
    if (linked > 0) this.store.saveGraph(graph)
    return linked
  }

  /**
   * Give every memory written before the ledger existed the two fields it now
   * needs. Without this the panel shows an empty lane and a zero confidence
   * for two thousand nodes, which reads as "this brain knows nothing about its
   * own memories" instead of "this field is new".
   *
   * The values are derived from what the node already is, never invented: the
   * lane comes from laneOf() and the confidence starts at the same seed as a
   * freshly encoded memory. A protected node is marked protected, because a
   * rule or a promise that predates the ledger is still a rule or a promise.
   */
  backfillLedger() {
    const graph = this.engine.graph
    if (!Array.isArray(graph?.nodes)) return 0
    let filled = 0
    for (const node of graph.nodes) {
      if (node === null || node === undefined) continue
      let touched = false
      if (typeof node.lane !== 'string' || node.lane === '') {
        node.lane = laneOf(node)
        touched = true
      }
      if (typeof node.confidence !== 'number' || !Number.isFinite(node.confidence)) {
        node.confidence = CONFIDENCE_SEED
        touched = true
      }
      if (!Array.isArray(node.aliases)) {
        node.aliases = []
        touched = true
      }
      if (isProtectedNode(node) === true && node.protected !== true) {
        node.protected = true
        touched = true
      }
      if (touched === true) filled += 1
    }
    if (filled > 0) this.store.saveGraph(graph)
    return filled
  }

  /** Build one hyperedge per chapter from its existing edges. */
  /** Rebuild the workspace index from node tags after a restart. */
  rebuildWorkspaces() {
    const graph = this.engine.graph
    if (!Array.isArray(graph?.nodes)) return 0
    this.workspaceSeen = new Map()
    let seen = 0
    for (const node of graph.nodes) {
      const key = node.workspace ?? null
      if (key === null || key === undefined) continue
      const bucket = this.workspaceSeen.get(key) ?? { cwd: node.workspaceCwd ?? key, sessions: [], nodes: 0, lastAt: null }
      bucket.nodes += 1
      bucket.lastAt = node.createdAt ?? bucket.lastAt
      this.workspaceSeen.set(key, bucket)
      seen += 1
    }
    return seen
  }

  rebuildHyperedges() {
    const graph = this.engine.graph
    const chapters = graph.nodes.filter((n) => n.kind === 'chapter')
    const built = []
    for (const chapter of chapters) {
      const members = new Set([chapter.id])
      for (const edge of graph.edges) {
        if (edge.a === chapter.id) members.add(edge.b)
        else if (edge.b === chapter.id) members.add(edge.a)
      }
      const hyper = makeHyperedge(chapter.id, [...members], chapter.salience ?? 0.6)
      if (hyper !== null) built.push(hyper)
    }
    this.hyperedges = built.slice(-HYPEREDGE_CAP)
    return this.hyperedges.length
  }

  /** Give every node a grid-cell coordinate inside its organ anchor. */
  assignSpatialCodes() {
    const graph = this.engine.graph
    const anchors = this.options.organAnchors ?? {}
    let moved = 0
    for (const node of graph.nodes) {
      // Locked persona nodes keep their identity and wording, but they still need
      // a place in the scene: skipping them left 34 nodes without a pos, which the
      // renderer silently drops.
      const locked = node.locked === true
      const anchor = anchors[node.organ] ?? [0, 0, 0]
      const code = spatialCode(String(node.label ?? node.id), anchor)
      if (!locked && Array.isArray(node.pos) && node.pos.length === 3) {
        // Blend rather than snap, so a reload does not visibly reshuffle the view.
        node.pos = [
          round(node.pos[0] * 0.35 + code.pos[0] * 0.65, 4),
          round(node.pos[1] * 0.35 + code.pos[1] * 0.65, 4),
          round(node.pos[2] * 0.35 + code.pos[2] * 0.65, 4),
        ]
      } else {
        node.pos = code.pos
      }
      node.grid = code.grid
      node.heading = headDirection(node.id).bin
      moved += 1
    }
    if (moved > 0) this.store.saveGraph(graph)
    return moved
  }

  // -------------------------------------------------------------------
  // Ingest path — M5 prediction error gates M0/M1/M2
  // -------------------------------------------------------------------

  /**
   * Called for every user / assistant turn before the engine writes its node.
   *
   * Returns a decision object so the engine can skip a duplicate node entirely:
   * that is the concrete payoff of predictive coding — a repeated sentence costs
   * nothing because nothing new is encoded.
   */
  beforeIngest(text, role) {
    const clean = String(text ?? '').trim()
    if (clean === '') return { encode: false, reason: 'empty' }
    const error = predictionError(clean, this.recentTexts)
    this.stats.predictionErrors.push(error.error)
    if (this.stats.predictionErrors.length > 200) this.stats.predictionErrors = this.stats.predictionErrors.slice(-200)
    this.recentTexts.push(clean.slice(0, 400))
    if (this.recentTexts.length > PREDICTION_WINDOW) this.recentTexts = this.recentTexts.slice(-PREDICTION_WINDOW)

    // A near-verbatim repeat is not a new memory. Record the trace, skip the node.
    if (error.repeat && role === 'user') {
      return { encode: false, reason: 'predicted', error: error.error }
    }
    this.stats.ingested += 1
    try {
      this.noteTurn(clean, null, role)
    } catch (failure) {
      // A soul hook must never cost the user a turn.
      this.log?.warn?.('neuro-mem: soul noteTurn failed: ' + (failure?.message ?? failure))
    }
    return {
      encode: true,
      error: error.error,
      novelty: error.novelty,
      // L2 -> M1: a direct character separates near-duplicates harder, so two
      // similar memories stay distinct instead of blurring into one.
      dgSparsity: round(clamp(paramsFor(this.machine.phase).separation + this.traitOf('directness') * 0.02, 0.005, 0.2), 4),
    }
  }

  /**
   * Called after the engine has created a node, to attach the mechanics the
   * node needs: grid code, branch ids, hyperedge membership, theta phase.
   */
  afterIngest(node, text, workspace) {
    // The character moves on the same evidence the memory does. Failures here
    // are logged and swallowed: a trait update must never cost the user a turn.
    try {
      if (workspace !== null && workspace !== undefined) {
        const key = normaliseWorkspace(workspace)
        if (key !== null) {
          node.workspace = key
          node.workspaceCwd = String(workspace)
          this.countWorkspace(key)
        }
      }
      this.absorbDisposition(text, node?.organ === 'cortex' ? 'assistant' : 'user')
    } catch (error) {
      if (this.log?.warn) this.log.warn('neuro-mem: disposition step failed', error?.message ?? error)
    }
    if (node === null || node === undefined) return node
    try {
      // L2 -> M0: what the character cares about gets a heavier weight on the
      // way in. Clamped to +/- 0.06 so a single turn can never outrank a
      // memory the user actually emphasised.
      const warmthPull = this.traitOf('warmth') * 0.5 + this.traitOf('curiosity') * 0.35
      if (Number.isFinite(Number(node.salience))) {
        node.salience = round(clamp(Number(node.salience) + warmthPull, 0.05, 0.99), 3)
      }
      node.traitTag = { warmth: round(this.traitOf('warmth'), 3), curiosity: round(this.traitOf('curiosity'), 3) }
    } catch (error) {
      if (this.log?.warn) this.log.warn('neuro-mem: trait salience failed', error?.message ?? error)
    }
    try {
      // §6 情绪: attach a per-memory valence/arousal read so a painful memory
      // can be recognised as such later by the rumination guard, not just
      // counted once for the disposition. Additive: existing fields untouched.
      const emo = tagEmotion(String(text ?? node.label ?? ''))
      if (node.valence === undefined) node.valence = emo.valence
      if (node.arousal === undefined) node.arousal = emo.arousal
    } catch (error) {
      if (this.log?.warn) this.log.warn('neuro-mem: emotion tag failed', error?.message ?? error)
    }
    try {
      // Every memory needs three things before it can be reasoned about: which
      // lane it belongs to, how much it is trusted, and what else it is called.
      // A fresh memory starts at "probably true", not at "certain".
      if (node.lane === undefined || node.lane === null) node.lane = laneOf(node)
      if (node.confidence === undefined || node.confidence === null) node.confidence = CONFIDENCE_SEED
      if (!Array.isArray(node.aliases)) node.aliases = []
      if (isProtectedNode(node)) node.protected = true
    } catch (error) {
      if (this.log?.warn) this.log.warn('neuro-mem: lane stamp failed', error?.message ?? error)
    }
    try {
      const anchor = (this.options.organAnchors ?? {})[node.organ] ?? [0, 0, 0]
      const code = spatialCode(String(text ?? node.label ?? node.id), anchor)
      node.pos = code.pos
      node.grid = code.grid
      node.heading = headDirection(node.id).bin
      node.boundary = boundaryRate(code.pos[0], code.pos[1], code.pos[2], 1)
      node.theta = round(thetaPhase(), 3)
      node.gamma = gammaBand(this.machine.phase)
      node.network = networkOf(node.organ)
      // M1: store the dentate code's active count, not the code itself — the code
      // is 1024 floats and would bloat graph.json by an order of magnitude.
      const dg = dentateCode(String(text ?? node.label ?? ''))
      let active = 0
      for (const v of dg) if (v > 0) active += 1
      node.dgActive = active
      node.dgDims = CODE_DIMS
      this.syncDfCache(node, 1)
      // Repetitive tool outputs fold into one aggregate node instead of
      // opening a fresh one every time (251x '输出 · ops_bash' problem).
      if (node.kind === 'tool-output' || node.kind === 'episode') {
        try { this.aggregateIngest(node, text) } catch (f) { this.log?.warn?.('neuro-mem: aggregate failed: ' + (f?.message ?? f)) }
      }
      // Association runs after aggregation so it never links to an id that the
      // merge just removed, and before the df snapshot so the table is current.
      try { this.associateOnIngest(node, text) } catch (f) { this.log?.warn?.('neuro-mem: association failed: ' + (f?.message ?? f)) }
      this.persistDfCache()
    } catch (error) {
      this.log?.warn?.(`neuro-mem: afterIngest failed: ${error?.message ?? error}`)
    }
    return node
  }

  /**
   * Remembering is not filing. The useful half of a new memory is what it
   * makes you think of, so a fresh node immediately reaches for the few old
   * nodes it resembles most and keeps an edge. recall() cannot do this job:
   * it reconsolidates what it touches and forces a retrieve phase, so both
   * would fire on every turn just to draw a line. This pass is bounded, has
   * no phase side effect, and only ever adds `association` edges.
   */
  associateOnIngest(node, text) {
    if (node === null || node === undefined) return []
    if (node.kind === 'tool-output' || node.kind === 'skill' || node.kind === 'persona') return []
    if (node.archived === true) return []
    const graph = this.engine.graph
    if (!Array.isArray(graph.nodes)) return []
    if (graph.nodes.indexOf(node) < 0) return []
    if (Array.isArray(node.associatedWith) && node.associatedWith.length > 0) return []
    const total = Math.max(1, graph.nodes.length)
    if (total < 12) return []
    const whole = terms(String(node.label ?? '') + ' ' + String(text ?? node.content ?? ''))
    if (whole.length < 2) return []
    // Only terms that are neither one-off noise nor everywhere-at-once can
    // point at anything: df 1 means nothing else has it, df > 20% means it is
    // the graph's wallpaper.
    const informative = []
    for (const term of whole) {
      const df = this.dfCache.get(term) ?? 0
      if (df < 2) continue
      if (df > total * 0.2) continue
      informative.push([term, idf(df, total)])
    }
    if (informative.length < 2) return []
    informative.sort((a, b) => b[1] - a[1])
    const probes = informative.slice(0, 10)
    const weightOf = new Map(probes)
    const probeSet = new Set(probes.map((entry) => entry[0]))
    // Recency window: humans link to what is still warm, and a full 6000-node
    // scan on every message would cost more than the association is worth.
    const window = graph.nodes.slice(-1400)
    const scored = []
    for (const other of window) {
      if (other.id === node.id) continue
      // Same exclusion as the DMN pool: a draft, an index line or a tool
      // fact is not something a new memory can meaningfully be linked to.
      if (other.kind === 'skill' || other.kind === 'persona') continue
      if (other.kind === 'thought' || other.kind === 'chapter' || other.kind === 'tool-output') continue
      if (other.archived === true) continue
      const hay = new Set(terms(String(other.label ?? '') + ' ' + String(other.content ?? '')))
      let overlap = 0
      let score = 0
      for (const term of probeSet) {
        if (!hay.has(term)) continue
        overlap += 1
        score += weightOf.get(term) ?? 0
      }
      if (overlap < 2) continue
      scored.push({ id: other.id, overlap, score })
    }
    if (scored.length === 0) return []
    scored.sort((a, b) => b.score - a.score)
    const linked = []
    for (const hit of scored.slice(0, 3)) {
      const weight = Math.round(clamp(0.16 + hit.score * 0.06, 0.16, 0.42) * 100) / 100
      const edge = this.engine.link(node.id, hit.id, weight, 'association')
      if (edge === null || edge === undefined) continue
      linked.push(hit.id)
    }
    if (linked.length === 0) return []
    node.associatedWith = linked
    node.associatedAt = nowIso()
    graph.associationCount = Number(graph.associationCount ?? 0) + linked.length
    // No saveGraph here on purpose: the ingest path saves right after this
    // returns, and a second 17 MB write per message is not worth it.
    return linked
  }

  /** Group the current turn into a hyperedge (one episode = a joint event). */
  noteEpisode(episodeId, nodeIds) {
    const hyper = makeHyperedge(episodeId, nodeIds, 0.8)
    if (hyper === null) return null
    this.hyperedges.push(hyper)
    if (this.hyperedges.length > HYPEREDGE_CAP) this.hyperedges = this.hyperedges.slice(-HYPEREDGE_CAP)
    return hyper
  }


  /** Rebuild dfCache from the current graph (one pass, ~ms for 8k nodes). */
  rebuildDfCache() {
    this.dfCache = new Map()
    for (const node of this.engine.graph.nodes) {
      if (node.kind === 'persona' || node.kind === 'skill') continue
      const seen = new Set(terms((node.label ?? '') + ' ' + (node.content ?? '')))
      for (const t of seen) {
        this.dfCache.set(t, (this.dfCache.get(t) ?? 0) + 1)
      }
    }
    return this.dfCache
  }

  /**
   * Snapshot the document-frequency table onto the graph so saveGraph carries
   * it. The node count travels with it: a cache built for a different graph
   * would skew IDF, so init() rebuilds instead of trusting a stale copy.
   */
  persistDfCache() {
    try {
      this.engine.graph.dfCache = Array.from(this.dfCache.entries())
      this.engine.graph.dfCacheNodes = this.engine.graph.nodes.length
    } catch (error) {
      this.log?.warn?.('neuro-mem: dfCache persist failed: ' + (error?.message ?? error))
    }
  }

  /** Keep dfCache in sync when a node is added or removed. */
  syncDfCache(node, delta) {
    if (node.kind === 'persona' || node.kind === 'skill') return
    const seen = new Set(terms((node.label ?? '') + ' ' + (node.content ?? '')))
    for (const t of seen) {
      const next = (this.dfCache.get(t) ?? 0) + delta
      if (next <= 0) this.dfCache.delete(t)
      else this.dfCache.set(t, next)
    }
  }

  /**
   * Record a /detail click as positive feedback: the node gains salience and
   * each cue term gets a co-activation edge to it (use-it-or-lose-it synapse).
   * Guarded so a broken store can never break the detail endpoint.
   */
  noteDetailFeedback(nodeId, cueTerms) {
    const node = this.engine.graph.nodes.find((n) => n.id === nodeId)
    if (node === undefined) return null
    const before = { salience: node.salience }
    const cleanTerms = [...new Set((Array.isArray(cueTerms) ? cueTerms : [])
      .map((term) => String(term ?? '').trim().toLowerCase())
      .filter((term) => term !== ''))]
    node.salience = round(clamp(Number(node.salience ?? 0.5) + 0.02, 0.05, 0.99), 3)
    this.detailFeedback.set(nodeId, { at: Date.now(), terms: cleanTerms.slice() })
    const cueIds = []
    try {
      for (const term of cleanTerms.slice(0, 6)) {
        // Engine.addNode always generates its own id; find/create the cue by
        // its semantic marker and use the id that was actually persisted.
        let cueNode = this.engine.graph.nodes.find((n) => n.cueTerm === term)
        if (cueNode === undefined) {
          cueNode = this.engine.addNode({
            label: `检索线索 · ${term}`,
            kind: 'cue',
            organ: 'cortex',
            tags: ['recall-cue'],
            content: `检索线索词「${term}」`,
          })
          cueNode.cueTerm = term
          cueNode.salience = 0.1
        }
        cueIds.push(cueNode.id)
        this.engine.link(cueNode.id, nodeId, 0.05, 'co-activation')
      }
    } catch (failure) {
      this.log?.warn?.('neuro-mem: feedback link failed: ' + (failure?.message ?? failure))
    }
    let saved = false
    try {
      this.store.saveGraph(this.engine.graph)
      saved = true
    } catch (failure) {
      this.log?.warn?.('neuro-mem: feedback save failed: ' + (failure?.message ?? failure))
    }
    return { nodeId, before, after: { salience: node.salience }, cueIds, saved }
  }

  /** Ingest aggregation: repetitive tool-output labels fold into one node. */
  aggregateIngest(node, text) {
    const sig = labelSignature(node.label)
    const DAY = 24 * 3600 * 1000
    const match = this.engine.graph.nodes.find((n) =>
      n.id !== node.id &&
      n.kind === node.kind &&
      labelSignature(n.label) === sig &&
      Date.now() - new Date(n.createdAt ?? 0).getTime() < DAY
    )
    if (match === undefined) return false
    // Remove references before deleting the node; otherwise association and
    // recall traces keep pointing at an id that no longer exists.
    this.engine.graph.edges = this.engine.graph.edges.filter((edge) => edge.a !== node.id && edge.b !== node.id)
    // Count real occurrences, not merges: a fresh node carries traceCount 0,
    // so `?? 1` would turn the very first fold into "1" instead of "2".
    const baseCount = Number(match.traceCount ?? 0) || 1
    const addedCount = Number(node.traceCount ?? 0) || 1
    match.traceCount = baseCount + addedCount
    match.content = String(node.content ?? '') + '\n\n(共' + match.traceCount + '次同类输出，旧文本已折叠)'
    this.engine.graph.nodes = this.engine.graph.nodes.filter((n) => n.id !== node.id)
    this.syncDfCache(node, -1)
    this.syncDfCache(match, 1)
    return true
  }

  // -------------------------------------------------------------------
  // Recall path — M1 + M3 + M5
  // -------------------------------------------------------------------

  /**
   * Multi-scale recall.
   *
   * The keyword score is only one input. A memory also wins if it is a strong
   * attractor for the cue (M1) or sits in a rich-club module relevant to the cue
   * (M3). That is what makes recall feel associative instead of grep-like.
   */
  recall(query, limit = 40, options = {}) {
    // Retrieval is a phase event: pulling a memory back is what the retrieve
    // phase is *for*, so the phase should follow the act instead of a clock.
    this.noteEvent('recall')
    const needle = String(query ?? '').trim()
    const only = options.workspace === undefined || options.workspace === null
      ? null
      : normaliseWorkspace(options.workspace)
    if (needle === '') return []
    const graph = this.engine.graph
    // Search reaches asleep memories too: a dormant engram that matches the cue
    // is exactly the thing that should be able to wake up. Whether it *stays*
    // asleep is decided below from the score, not from this filter.
    const pool = graph.nodes.filter((n) => isSearchable(n))
    const cueTerms = terms(needle)
    const degree = this.engine.degrees()

    // M1: hippocampal pass over the pool gives attractor candidates.
    const hip = hippocampalPass(
      needle,
      pool.map((n) => ({ id: n.id, text: String(n.label ?? '') + ' ' + String(n.content ?? '') })),
      { limit: 240, phase: this.machine.phase },
    )
    const attractorScore = new Map()
    for (const candidate of hip.candidates) {
      attractorScore.set(candidate.id, candidate.separation)
    }

    // One snapshot per recall, not per node: the traits cannot change halfway
    // through scanning the graph, so recomputing them 6000 times is waste.
    const recallTraitFactor = 1 + this.traitOf('curiosity') * 0.12 + this.traitOf('persistence') * 0.10 - this.traitOf('restraint') * 0.14
    // IDF and the stopword cutoff use the number of indexed documents, not the
    // number of distinct terms. Keep one stable denominator for this scan.
    const total = Math.max(1, this.engine.graph.nodes.filter(
      (node) => node.kind !== 'persona' && node.kind !== 'skill',
    ).length)
    const scored = []
    for (const node of pool) {
      // A workspace-scoped search must not surface another project's memory,
      // even when the wording matches: that is the whole point of keeping the
      // folder on the node.
      if (only !== null && normaliseWorkspace(node.workspace) !== only) continue
      // Aliases are part of the surface a person actually searches with: the same
      // thing can be called several names, and matching only the label misses the
      // word the user really typed.
      const bodyText = String(node.content ?? '').toLowerCase()
      const haystack = searchableText(node)
      let lexical = 0
      for (const term of cueTerms) {
        const df = this.dfCache.get(term) ?? 0
        // A term that is not in any memory cannot be evidence — its IDF is
        // meaningless because there is nothing to weight. Skip it.
        if (df === 0) continue
        // Common terms (df > 40% of nodes) are noise — stopword-like.
        if (df > total * 0.4) continue
        const tIdf = idf(df, total)
        const inLabel = String(node.label ?? '').toLowerCase().includes(term)
        const inBody = bodyText.includes(term)
        if (inLabel) {
          // Label-only hits are weak evidence — the label is the node's name,
          // not its content. Only a real content match earns full weight.
          lexical += inBody ? tIdf * 1.6 : tIdf * 0.2
        } else if (inBody) {
          lexical += tIdf
        }
      }
      // Whole-phrase bonus: adjacent CJK bigrams that hit as one block count
      // more than the same bigrams scattered apart ("记忆索引" vs "记忆…索引").
      for (const ph of phrases(needle)) {
        if (ph.length >= 2 && haystack.includes(ph)) lexical += 2
      }
      const attractor = attractorScore.get(node.id) ?? 0
      // Hub is a tie-breaker, not a relevance signal: only counts when there
      // is lexical evidence, and its weight is small enough to never outrank it.
      const hub = lexical > 0 ? Math.log(1 + (degree.get(node.id) ?? 0)) * 0.02 : 0
      // Attractor-only hits need clear evidence. The 0.05 noise floor used to
      // return memories even for the single stopword "的" (measured 0.49).
      // A textual match still keeps the lower 0.30 threshold for associations.
      const needLexical = cueTerms.length >= 2
      if (needLexical && lexical <= 0) continue
      if (lexical <= 0 && attractor <= 0.55) continue
      const attractorWeight = lexical > 0 ? 1.45 : 0.58
      const strength = Number(node.strength ?? 1)
      const salience = Number(node.salience ?? 0.5)
      // A memory the user once corrected should rank below one they confirmed.
      let score = (lexical * 0.62 + attractor * attractorWeight + hub) * (0.45 + strength) * (0.6 + salience) * confidenceWeight(node)
      // L2 -> M3: the character decides what surfaces. Curiosity and
      // persistence lower the threshold, restraint raises it. The factor is
      // folded in after the mechanics so the trait never outranks evidence.
      score *= recallTraitFactor
      scored.push({ node, score, lexical, attractor, hub })
    }
    scored.sort((a, b) => b.score - a.score)
    // Cluster duplicate labels: one signature keeps at most two hits
    // (highest score + newest), the rest are folded with a clusterSize so
    // the panel can still say "and 249 more like this".
    const bySig = new Map()
    const kept = []
    for (const hit of scored) {
      const sig = labelSignature(hit.node.label)
      const bucket = bySig.get(sig)
      if (bucket === undefined) {
        bySig.set(sig, { count: 1, hits: [hit] })
        hit.clusterSize = 1
        kept.push(hit)
        continue
      }
      bucket.count += 1
      if (bucket.hits.length < 2) {
        hit.clusterSize = 1
        bucket.hits.push(hit)
        kept.push(hit)
      } else {
        bucket.hits[0].clusterSize = bucket.count
      }
    }
    const hits = kept.slice(0, limit)

    // A weak match reports the memory as asleep without reactivating it; a
    // strong one wakes it through the cue pathway. Both are recorded, because
    // "I know this exists but it is dim" is different from "I do not know it".
    for (const hit of hits) {
      hit.asleep = lifecycleOf(hit.node) !== 'active'
      if (!hit.asleep) continue
      try {
        if (wakeByCue(hit.node, hit.score)) {
          hit.asleep = false
          hit.woke = true
        }
      } catch (failure) {
        this.log?.warn?.('[neuro-mem] cue wake failed: ' + (failure && failure.message ? failure.message : String(failure)))
      }
    }

    // Recall is not a read: in the brain, retrieving a memory makes it labile
    // and it gets written back slightly changed. Without this the trace file
    // stays empty forever (measured 27 of 1355 nodes ever had a trace) and the
    // "before / after / cue / delta" promise is never exercised.
    //
    // Only the top three hits are reconsolidated, and only when the match was
    // strong enough to plausibly reactivate the engram. Guarded so a trace
    // failure can never break a search.
    try {
      // L2 -> M3: how easily a retrieval is allowed to rewrite what it found.
      // Persistence asks for stronger evidence; playfulness is more willing
      // to let a loose association change the trace.
      const labileFloor = clamp(0.5 - this.traitOf('playfulness') * 0.16 + this.traitOf('persistence') * 0.16, 0.22, 0.78)
      for (const hit of hits.slice(0, 3)) {
        if (hit.score < labileFloor) continue
        // An asleep memory has not been retrieved yet — waking it is the change;
        // rewriting its text on the same pass would be two edits at once.
        if (hit.asleep === true) continue
        this.reconsolidateRecall(hit.node, needle, Math.min(0.95, hit.score))
      }
    } catch (failure) {
      this.log?.warn?.('[neuro-mem] recall trace failed: ' + (failure && failure.message ? failure.message : String(failure)))
    }

    // Score the search itself, not the memories it returned. A recall that
    // returns twelve weak hits and one that returns nothing at all look the same
    // from inside the next turn; only a recorded score makes the difference
    // visible, and only a visible difference can be improved.
    try {
      const top = hits.length === 0 ? 0 : Number(hits[0].score ?? 0)
      this.store.appendEval({
        at: nowIso(),
        query: String(query ?? '').slice(0, 120),
        hits: hits.length,
        topScore: round(top, 3),
        quality: top > 2 ? 'good' : top > 0.5 ? 'ok' : 'poor',
        workspace: this.currentWorkspace ?? null,
      })
      this.stats.evals = Number(this.stats.evals ?? 0) + 1
    } catch (failure) {
      this.log?.warn?.('[neuro-mem] eval append failed: ' + (failure && failure.message ? failure.message : String(failure)))
    }

    return hits
  }

  /**
   * Wake a memory by id. Returns null when the id is unknown.
   *
   * Waking is a reconsolidation event, not a flag flip: it gets a trace so the
   * user can see "this was asleep, this cue woke it, this is what changed".
   */
  wake(nodeId, reason = 'manual') {
    const node = this.engine.graph.nodes.find((n) => n.id === nodeId)
    if (node === undefined) return null
    const before = { lifecycle: node.lifecycle ?? 'active', wakeCount: Number(node.wakeCount ?? 0) }
    const changed = wakeNode(node, Date.now(), reason)
    if (!changed) return { node, changed: false, before }
    try {
      const trace = buildTrace({
        nodeId: node.id,
        before: { lifecycle: before.lifecycle, wakeCount: before.wakeCount },
        after: { lifecycle: node.lifecycle, wakeCount: node.wakeCount },
        cue: reason,
        phase: this.machine.phase,
        source: 'wake',
      })
      if (trace !== null) this.store.appendTrace(trace)
    } catch (failure) {
      this.log?.warn?.('[neuro-mem] wake trace failed: ' + (failure && failure.message ? failure.message : String(failure)))
    }
    this.store.saveGraph(this.engine.graph)
    return { node, changed: true, before }
  }

  /**
   * Put a memory to sleep by hand. Reversible, and refuses to touch identity.
   */
  dormant(nodeId, reason = 'manual') {
    const node = this.engine.graph.nodes.find((n) => n.id === nodeId)
    if (node === undefined) return null
    if (node.locked === true || node.kind === 'persona' || node.kind === 'skill') {
      return { node, changed: false, refused: 'protected' }
    }
    const before = node.lifecycle ?? 'active'
    node.lifecycle = 'dormant'
    node.dormantAt = new Date().toISOString()
    node.dormantReason = reason
    try {
      const trace = buildTrace({
        nodeId: node.id,
        before: { lifecycle: before },
        after: { lifecycle: 'dormant', dormantReason: reason },
        cue: reason,
        phase: this.machine.phase,
        source: 'dormant',
      })
      if (trace !== null) this.store.appendTrace(trace)
    } catch (failure) {
      this.log?.warn?.('[neuro-mem] dormant trace failed: ' + (failure && failure.message ? failure.message : String(failure)))
    }
    this.store.saveGraph(this.engine.graph)
    return { node, changed: true, before }
  }

  /**
   * Record a promise as its own node.
   *
   * A promise is the only memory that is about the future, and a brain that
   * keeps only what already happened can never be trusted with "I will do it
   * tomorrow". It lives in its own lane and is protected from forgetting for
   * the same reason the identity is: losing it silently would be a lie.
   */
  recordPromise(detected, options = {}) {
    if (detected === null || detected === undefined) return null
    const payload = promisePayload(detected, options)
    const node = this.engine.addNode({
      label: payload.label,
      organ: payload.organ,
      kind: payload.kind,
      tags: payload.tags,
      content: payload.content,
    })
    if (node === null) return null
    node.promise = payload.promise
    node.lane = payload.lane
    node.protected = true
    node.confidence = payload.confidence
    node.aliases = []
    try {
      this.afterIngest(node, payload.content, options.workspace ?? null)
    } catch (error) {
      this.log?.warn?.('neuro-mem: promise afterIngest failed', error?.message ?? error)
    }
    this.stats.promises = Number(this.stats.promises ?? 0) + 1
    this.store.saveGraph(this.engine.graph)
    return node
  }

  /**
   * Close a promise. Only an explicit statement from the user settles it: a
   * promise that expires by itself is not a kept promise, it is a forgotten one.
   */
  settlePromise(nodeId, status, cue = 'manual') {
    const node = this.engine.graph.nodes.find((n) => n.id === nodeId)
    if (node === undefined) return null
    if (node.kind !== 'promise') return { node, changed: false, refused: 'not-promise' }
    if (!PROMISE_STATUS.includes(status)) return { node, changed: false, refused: 'bad-status' }
    const before = { status: node.promise?.status ?? 'open', closedAt: node.promise?.closedAt ?? null }
    node.promise = {
      ...(node.promise ?? {}),
      status,
      closedAt: new Date().toISOString(),
      settledBy: cue,
    }
    try {
      const trace = buildTrace({
        nodeId: node.id,
        before,
        after: { status, closedAt: node.promise.closedAt },
        cue,
        phase: this.machine.phase,
        source: 'promise',
      })
      if (trace !== null) this.store.appendTrace(trace)
    } catch (failure) {
      this.log?.warn?.('[neuro-mem] promise trace failed: ' + (failure && failure.message ? failure.message : String(failure)))
    }
    this.store.saveGraph(this.engine.graph)
    return { node, changed: true, before }
  }

  /** The promises still owed, oldest first. */
  promises(status = 'open') {
    // openPromises() only returns the entries still owed, so filtering its output
    // for 'kept' or 'dropped' always came back empty: the ledger could say what
    // was owed but never what had been paid. Filter the full list instead.
    const all = this.engine.graph.nodes
      .filter((n) => n.kind === 'promise')
      .sort((a, b) => String(a.promise?.openedAt ?? '').localeCompare(String(b.promise?.openedAt ?? '')))
    if (status === 'all') return all
    return all.filter((n) => (n.promise?.status ?? 'open') === status)
  }

  /**
   * Move a memory's confidence after the user confirmed or contradicted it.
   *
   * The trace is written even when the number does not move, because "the user
   * said yes and nothing changed" is itself information: it means the memory was
   * already at the ceiling.
   */
  adjustConfidence(nodeId, delta, cue = 'manual') {
    const node = this.engine.graph.nodes.find((n) => n.id === nodeId)
    if (node === undefined) return null
    const before = Number(node.confidence ?? CONFIDENCE_SEED)
    const actual = applyConfidence(node, delta)
    node.confidenceSource = cue
    try {
      const trace = buildTrace({
        nodeId: node.id,
        before: { confidence: before },
        after: { confidence: node.confidence },
        cue,
        phase: this.machine.phase,
        source: 'confidence',
      })
      if (trace !== null) this.store.appendTrace(trace)
    } catch (failure) {
      this.log?.warn?.('[neuro-mem] confidence trace failed: ' + (failure && failure.message ? failure.message : String(failure)))
    }
    if (actual !== 0) this.store.saveGraph(this.engine.graph)
    return { node, changed: actual !== 0, before, after: node.confidence, delta: actual }
  }

  /**
   * Read a short user reply as a verdict on the most recent memory.
   *
   * Returns null when the reply carries no verdict, so callers can stay quiet
   * instead of inventing feedback out of ordinary conversation.
   */
  readVerdict(text, nodeId) {
    const delta = confidenceDelta(text)
    if (delta === 0) return null
    if (nodeId === undefined || nodeId === null) return { delta, node: null }
    return this.adjustConfidence(nodeId, delta, 'verdict')
  }

  /** Set the other names a memory goes by. Aliases widen the search surface. */
  setAliases(nodeId, input, reason = 'manual') {
    const node = this.engine.graph.nodes.find((n) => n.id === nodeId)
    if (node === undefined) return null
    if (node.locked === true) return { node, changed: false, refused: 'locked' }
    const before = Array.isArray(node.aliases) ? node.aliases.slice() : []
    const next = normalizeAliases(input)
    node.aliases = next
    try {
      const trace = buildTrace({
        nodeId: node.id,
        before: { aliases: before },
        after: { aliases: next },
        cue: reason,
        phase: this.machine.phase,
        source: 'alias',
      })
      if (trace !== null) this.store.appendTrace(trace)
    } catch (failure) {
      this.log?.warn?.('[neuro-mem] alias trace failed: ' + (failure && failure.message ? failure.message : String(failure)))
    }
    this.store.saveGraph(this.engine.graph)
    return { node, changed: true, before, after: next }
  }

  /** Counts for the four lanes, the promise ledger, and confidence health. */
  ledger() {
    const report = ledgerReport(this.engine.graph.nodes)
    return {
      ...report,
      openPromises: this.promises('open').map((n) => ({
        id: n.id,
        label: n.label,
        due: n.promise?.due ?? null,
        openedAt: n.promise?.openedAt ?? null,
        what: n.promise?.what ?? '',
      })),
    }
  }

  /**
   * Everything one utterance does to the ledger, in a single place.
   *
   * Three things can happen when a sentence arrives: a promise is made, a
   * promise is settled, or an earlier statement is confirmed or denied. They are
   * handled together because they all read the same context (who is speaking,
   * what is still open) and because a promise that is retired and remade in the
   * same breath must not leave a phantom entry behind.
   *
   * Nothing here throws on a malformed sentence: a message that is not a promise
   * is the normal case, not an error.
   */
  noteUtterance(text, role = 'user', workspace = null, nodeId = null) {
    const result = { promise: null, settled: [], confidence: null }
    const clean = String(text ?? '').trim()
    if (clean === '') return result

    // Retire before recording. "算了，不用了" refers to the thing already
    // promised, and running the promise detector first would re-open the very
    // entry this sentence is trying to close.
    const settlement = detectSettlement(clean)
    if (settlement !== null) {
      const newest = this.promises('open').slice(-1)[0]
      if (newest !== undefined && newest !== null) {
        const outcome = this.settlePromise(newest.id, settlement.status, 'utterance')
        if (outcome?.changed === true) {
          result.settled.push({ id: newest.id, status: settlement.status, label: newest.label ?? '' })
        }
      }
    }

    const detected = detectPromise(clean, role)
    if (detected !== null) {
      // Promising the same thing twice is one promise, not two. The open list is
      // the honest source here: it already knows what has not been kept yet.
      const duplicate = this.promises('open').some(
        (node) => String(node.promise?.what ?? '').trim() === String(detected.what ?? '').trim(),
      )
      if (duplicate !== true) {
        const node = this.recordPromise(detected, { workspace })
        result.promise = node === null || node === undefined ? null : { id: node.id, label: node.label ?? '' }
      }
    }

    // A verdict is about the previous statement, never about itself, so it is
    // applied to the newest memory that is not this turn's node.
    const delta = confidenceDelta(clean, { maxLength: 40 })
    if (delta !== 0 && nodeId !== null) {
      const nodes = this.engine.graph.nodes
      for (let i = nodes.length - 1; i >= 0; i -= 1) {
        const candidate = nodes[i]
        if (candidate.id === nodeId) continue
        if (candidate.kind !== 'episode') continue
        const outcome = this.adjustConfidence(candidate.id, delta, 'utterance')
        if (outcome?.changed === true) {
          result.confidence = { id: candidate.id, delta, value: candidate.confidence ?? null }
        }
        break
      }
    }

    return result
  }

  /**
   * Sovereignty verb: deliberately let a memory sink.
   *
   * `dormant()` is the hard version - it forces the state. `settle()` is the soft
   * one: lower salience and strength and let the lifecycle follow on its own the
   * next time the forgetting pass runs. The difference matters because a forced
   * sink is a decision about the present, while settling is a decision to stop
   * holding on, which is what a person actually does.
   */
  settle(nodeId, amount = 0.25, reason = 'manual') {
    const node = this.engine.graph.nodes.find((n) => n.id === nodeId)
    if (node === undefined) return null
    if (node.locked === true || node.kind === 'persona' || node.kind === 'skill') {
      return { node, changed: false, refused: 'protected' }
    }
    const before = {
      salience: Number(node.salience ?? 0),
      strength: Number(node.strength ?? 0),
    }
    const step = clamp(Number(amount) || 0, 0.01, 0.6)
    node.salience = round(clamp(before.salience - step, 0, 1), 4)
    node.strength = round(clamp(before.strength - step, STRENGTH_FLOOR, 1), 4)
    const changed = node.salience !== before.salience || node.strength !== before.strength
    if (!changed) return { node, changed: false, before }
    try {
      const trace = buildTrace({
        nodeId: node.id,
        before,
        after: { salience: node.salience, strength: node.strength },
        cue: reason,
        phase: this.machine.phase,
        source: 'settle',
      })
      if (trace !== null) this.store.appendTrace(trace)
    } catch (failure) {
      this.log?.warn?.('[neuro-mem] settle trace failed: ' + (failure && failure.message ? failure.message : String(failure)))
    }
    this.store.saveGraph(this.engine.graph)
    return { node, changed: true, before }
  }

  /**
   * Sovereignty verb: go back to a memory on purpose.
   *
   * Revisit is not the same as recall. Recall happens because a cue matched;
   * revisit happens because someone chose to look again, so it is the strongest
   * evidence that a memory still matters. It lifts activation, adds a trace, and
   * wakes the node if it had sunk.
   */
  revisit(nodeId, reason = 'manual') {
    const node = this.engine.graph.nodes.find((n) => n.id === nodeId)
    if (node === undefined) return null
    const before = {
      salience: Number(node.salience ?? 0),
      lifecycle: node.lifecycle ?? 'active',
      traceCount: Number(node.traceCount ?? 0),
    }
    wakeNode(node, Date.now(), 'revisit:' + reason)
    node.salience = round(clamp(before.salience + 0.06, 0, 1), 4)
    node.lastAccess = new Date().toISOString()
    this.engine.activation.set(node.id, 1)
    try {
      const trace = buildTrace({
        nodeId: node.id,
        before,
        after: {
          salience: node.salience,
          lifecycle: node.lifecycle ?? 'active',
          traceCount: node.traceCount,
        },
        cue: reason,
        phase: this.machine.phase,
        source: 'revisit',
      })
      if (trace !== null) {
        applyTrace(node, trace)
        this.store.appendTrace(trace)
        this.stats.reconsolidations += 1
      }
    } catch (failure) {
      this.log?.warn?.('[neuro-mem] revisit trace failed: ' + (failure && failure.message ? failure.message : String(failure)))
    }
    this.store.saveGraph(this.engine.graph)
    return { node, changed: true, before }
  }

  /**
   * Sovereignty verb: correct a memory's own wording.
   *
   * This is the only path that rewrites content, and it always leaves a
   * before/after trace: v2.0 section 1 forbids changing yourself without a
   * record. The caller supplies the new text; nothing here invents one.
   */
  amend(nodeId, patch = {}, reason = 'manual') {
    const node = this.engine.graph.nodes.find((n) => n.id === nodeId)
    if (node === undefined) return null
    if (node.locked === true) return { node, changed: false, refused: 'locked' }
    const fields = ['label', 'content', 'organ', 'salience', 'tags']
    const before = {}
    const next = {}
    for (const field of fields) {
      if (patch[field] === undefined) continue
      before[field] = node[field]
      next[field] = patch[field]
    }
    if (Object.keys(next).length === 0) return { node, changed: false, refused: 'no-fields' }
    try {
      const trace = buildTrace({
        nodeId: node.id,
        before,
        after: next,
        cue: reason,
        phase: this.machine.phase,
        source: 'amend',
      })
      if (trace === null) return { node, changed: false, refused: 'no-change' }
      applyTrace(node, trace)
      this.store.appendTrace(trace)
      this.stats.reconsolidations += 1
    } catch (failure) {
      this.log?.warn?.('[neuro-mem] amend trace failed: ' + (failure && failure.message ? failure.message : String(failure)))
      return { node, changed: false, refused: 'trace-failed' }
    }
    this.store.saveGraph(this.engine.graph)
    return { node, changed: true, before, after: next }
  }

  /**
   * Reconsolidate a recalled memory: append a trace, apply it, never overwrite.
   * Returns null when the recall was too weak to change anything.
   */
  reconsolidateRecall(node, cue, overlap = 0.6) {
    if (node === null || node === undefined) return null
    if (node.locked === true) return null
    const trace = reconsolidate(node, cue, { overlap, phase: this.machine.phase })
    if (trace === null) return null
    applyTrace(node, trace)
    this.store.appendTrace(trace)
    this.stats.reconsolidations += 1
    return trace
  }

  /** Manual edit path, with the same append-only guarantee. */
  reconsolidateEdit(node, patch, cue = 'manual-edit') {
    if (node === null || node === undefined) return null
    const before = {}
    for (const key of Object.keys(patch)) before[key] = node[key]
    const trace = buildTrace({ nodeId: node.id, before, after: patch, cue, phase: this.machine.phase, source: 'manual-edit' })
    applyTrace(node, trace)
    this.store.appendTrace(trace)
    this.stats.reconsolidations += 1
    return trace
  }

  // -------------------------------------------------------------------
  // Tick path — the living loop
  // -------------------------------------------------------------------

  /**
   * One full multi-scale tick.
   *
   * Order is fixed and matters:
   *   M4 phase (decides params) → M0 synapse → M3 replay → M1 codes → M5 GNW
   * Running M0 before replay means replay strengthens weights that just moved,
   * which is the biologically correct order (replay consolidates recent change).
   */
  tick(options = {}) {
    this.stats.ticks += 1
    const graph = this.engine.graph
    const activation = this.engine.activation
    const params = this.machine.params

    // --- M4: phase drift -----------------------------------------------------
    try {
      const advanced = this.machine.maybeAdvance({ idle: this.idle, ...options })
      if (advanced !== null) {
        this.engine.setPhase(advanced)
        this.engine.applyPhaseModulation()
        this.log?.info?.(`neuro-mem: phase → ${advanced} (${this.machine.dialogueMode()})`)
        // Sleep is triggered by *entering* offline, not by a modulo test on the
        // tick counter. The old `ticks % 240 === 0 && phase === 'offline'` gate
        // needed both conditions to coincide; measured hit rate was ~3% and the
        // sleep counter had stayed at zero since the plugin was installed.
        if (advanced === 'offline') {
          try {
            this.runSleepCycle()
          } catch (error) {
            this.log?.warn?.(`neuro-mem: sleep on enter failed: ${error?.message ?? error}`)
          }
        }
      }
      this.machine.modulators = { ...this.engine.neuromodulators }
    } catch (error) {
      this.log?.warn?.(`neuro-mem: phase tick failed: ${error?.message ?? error}`)
    }

    // --- M0: synaptic plasticity --------------------------------------------
    let synapse = null
    try {
      if (this.stats.ticks % 4 === 0 && graph.edges.length > 0) {
        synapse = synapticPass(graph.edges, activation, this.machine.modulators, {
          eta: params.learnRate * 0.4,
        })
      }
    } catch (error) {
      this.log?.warn?.(`neuro-mem: synaptic pass failed: ${error?.message ?? error}`)
    }

    // --- M3: offline replay --------------------------------------------------
    let replay = null
    try {
      if (params.replayBudget > 0 && this.stats.ticks % 30 === 0) {
        replay = replayBatch(this.hyperedges, graph.edges, { limit: Math.min(6, params.replayBudget + 2) })
        if (replay.replayed > 0) {
          this.stats.replays += 1
          this.lastReplayAt = Date.now()
        }
      }
    } catch (error) {
      this.log?.warn?.(`neuro-mem: replay failed: ${error?.message ?? error}`)
    }

    // --- Sleep distillation --------------------------------------------------
    // Sleep now fires on *entering* offline (see the M4 block above) and is
    // rate-limited by SLEEP_COOLDOWN_MS. A second modulo gate here would either
    // double-run the cycle or, as it did for weeks, never run it at all.
    const sleep = null

    // --- M5: global workspace ignition --------------------------------------
    try {
      this.workspace = this.igniteWorkspace()
    } catch (error) {
      this.log?.warn?.(`neuro-mem: ignition failed: ${error?.message ?? error}`)
    }

    return { phase: this.machine.phase, params, synapse, replay, sleep, workspace: this.workspace }
  }

  /**
   * Something real happened in the session, so the phase should follow it.
   *
   * Without this the machine drifts on a timer and the phase log reads as noise:
   * the brain sits in `offline` while the user is typing, then jumps to `encode`
   * while nothing is being encoded. A phase describes what the brain is doing;
   * it is not a clock.
   */
  noteEvent(kind) {
    this.lastEventAt = Date.now()
    const target = PHASE_FOR_EVENT[kind]
    if (target === undefined) return this.machine.phase
    try {
      const next = this.machine.force(target, 'event:' + kind)
      if (next === target && this.engine.phase !== target) {
        this.engine.setPhase(target)
        this.engine.applyPhaseModulation()
      }
      return next
    } catch (error) {
      this.log?.warn?.(`neuro-mem: event phase failed: ${error?.message ?? error}`)
      return this.machine.phase
    }
  }

  /** Build the GNW candidate list from live activation and ignite it. */
  igniteWorkspace() {
    const byId = new Map(this.engine.graph.nodes.map((n) => [n.id, n]))
    const candidates = []
    for (const [id, value] of this.engine.activation) {
      const node = byId.get(id)
      if (node === undefined) continue
      if (!isRecallable(node)) continue
      // §11.2 反刍: a negative, high-arousal memory that has already surfaced
      // many times loses accessibility rather than winning the workspace again.
      const damp = ruminationDamp(node)
      candidates.push({
        id,
        label: node.label,
        kind: node.kind,
        activation: value,
        valence: Number(node.valence ?? 0),
        arousal: Number(node.arousal ?? 0),
        lastAccess: node.lastAccess ?? node.lastTraceAt ?? null,
        salience: clamp((value * 0.7 + Number(node.salience ?? 0.5) * 0.3) * damp),
        // The gate needs the node's own words to decide whether it bears on the
        // current moment; a label alone is too short to score overlap fairly.
        text: String(node.label ?? '') + ' ' + String(node.content ?? ''),
      })
    }
    // The gate needs the values and the current mood, not just the activation:
    // "is this loud" and "should this be said" are different questions, and only
    // the second one can hold a thought back.
    const modulators = this.machine.modulators ?? {}
    const result = ignite(candidates, {
      capacity: GNW_CAPACITY,
      ethics: this.engine.selfEthics ?? null,
      context: {
        ne: modulators.ne ?? 0.3,
        emotion: modulators.amygdala ?? 0.3,
        risk: modulators.cortisol ?? 0.2,
        // The most recent thing that was said is the best available answer to
        // "what is happening right now" — and it is the only one the gate has.
        text: this.recentTexts.length === 0 ? '' : String(this.recentTexts[this.recentTexts.length - 1] ?? ''),
      },
      restraint: this.disposition?.traits?.restraint ?? 0,
      aspiration: this.aspiration ?? '',
    })
    // A withheld thought goes to its own file, not the graph and not the feed.
    // The point of a real gate is that the thought is *not* said — but silently
    // dropping it would make the gate indistinguishable from a bug.
    if (Array.isArray(result.withheld) && result.withheld.length > 0) {
      for (const item of result.withheld) {
        try {
          this.store.appendUnspoken({
            at: nowIso(),
            node: item.id,
            label: item.label,
            tension: item.tension,
            relevance: item.relevance,
            // A voluntary silence is hers; a protective one is a reflex. The
            // record has to say which, otherwise the two look identical.
            voluntary: item.voluntary === true,
            reason: item.reason ?? 'tension>relevance',
          })
          // Every time she holds something back it leaves a tension trace; a
          // facet that keeps hurting is what eventually raises the boundary.
          this.noteTension(item.kind ?? 'unknown', Number(item.tension ?? 0), Number(item.relevance ?? 0))
        } catch (failure) {
          this.log?.warn?.('[neuro-mem] unspoken append failed: ' + (failure && failure.message ? failure.message : String(failure)))
        }
      }
      this.stats.withheld = Number(this.stats.withheld ?? 0) + result.withheld.length
    }
    // §11.2/§12: every node that actually reached the global workspace earns one
    // surface count; a negative high-arousal memory drifts toward neutral each
    // time it surfaces (cognitive reappraisal), so the loop closes instead of
    // feeding itself. Nodes untouched by this stay exactly as they were.
    try {
      for (const winner of Array.isArray(result.ignited) ? result.ignited : []) {
        const node = byId.get(winner.id)
        if (!node) continue
        node.surfaceCount = (Number(node.surfaceCount) || 0) + 1
        node.surfaceLastAt = nowIso()
        reappraise(node)
      }
    } catch (failure) {
      this.log?.warn?.('[neuro-mem] rumination stamp failed: ' + (failure?.message ?? failure))
    }
    return result
  }

  /** Run one sleep cycle: sink the weak, distil the duplicates. */
  runSleepCycle() {
    const graph = this.engine.graph
    const now = Date.now()
    // Two offline entries in a row must not distil twice: the second pass finds
    // the same clusters already merged and churns the graph for nothing.
    if (this.lastSleepAt !== 0 && now - this.lastSleepAt < SLEEP_COOLDOWN_MS) {
      return { skipped: true, reason: 'cooldown', forgotten: 0, faded: 0, clusters: 0, distilled: 0, newNodes: [], reclaimed: 0 }
    }
    const result = sleepCycle(graph.nodes, {
      rate: this.machine.params.forgetRate,
      maxSalience: 0.62,
      now,
    })
    if (result.newNodes.length > 0) {
      const anchors = this.options.organAnchors ?? {}
      for (const node of result.newNodes) {
        // Distilled nodes are born mid-cycle, after assignSpatialCodes() already
        // ran, so they would otherwise reach the renderer with no position and be
        // dropped from the scene until the next restart.
        if (!Array.isArray(node.pos)) {
          const anchor = anchors[node.organ] ?? [0, 0, 0]
          const code = spatialCode(String(node.label ?? node.id), anchor)
          node.pos = code.pos
          node.grid = code.grid
          node.heading = headDirection(node.id).bin
        }
        graph.nodes.push(node)
        // Wire the distilled node to each original so the history stays walkable.
        for (const member of node.sources ?? []) {
          this.engine.link(node.id, member, 0.7, 'distilled-from')
        }
      }
    }
    this.stats.sleeps += 1
    this.stats.forgotten += result.forgotten
    this.stats.distilled += result.distilled
    this.lastSleepAt = now
    this.store.saveGraph(graph)
    this.log?.info?.(`neuro-mem: sleep cycle — forgot ${result.forgotten}, distilled ${result.distilled} cluster(s)`)
    return result
  }

  // -------------------------------------------------------------------
  // Self model
  // -------------------------------------------------------------------

  /**
   * Rebuild the self model and, when it has actually changed, append a growth
   * record. The narrative text is returned for the caller to persist.
   */
  refreshSelfModel() {
    const graph = this.engine.graph
    const personaNodesList = graph.nodes.filter((n) => n.kind === 'persona')
    const chapters = graph.nodes.filter((n) => n.kind === 'chapter')
    const self = buildSelfModel({
      personaNodes: personaNodesList,
      chapters,
      ethics: this.engine.selfEthics,
      growth: this.growth,
      // The self model is the only place where "what I am" and "what I am
      // trying to become" sit in the same object; keeping them apart there
      // would make the aspiration invisible to everything that reads it.
      aspiration: this.aspiration ?? '',
      aspirationDirections: this.aspirationDirections ?? {},
      expectations: this.expectationStats?.() ?? null,
      loops: (this.loops ?? []).filter((l) => l.status === 'open').length,
      phase: this.machine.phase,
      modulators: this.machine.modulators,
      context: {
        ne: this.machine.modulators.ne ?? 0.3,
        salience: mean([...this.engine.activation.values()].slice(0, 20)),
      },
    })
    const previous = this.lastSelfModel
    if (previous !== null) {
      const drift = Math.abs((self.continuity?.meanTraitSalience ?? 0) - (previous.continuity?.meanTraitSalience ?? 0))
      if (drift > 0.01) {
        this.growth.push({
          at: new Date().toISOString(),
          note: `人格显著度漂移 ${round(drift, 3)}，相位 ${self.posture?.phase ?? '-'}`,
        })
        if (this.growth.length > 600) this.growth = this.growth.slice(-600)
      }
    }
    this.lastSelfModel = self
    const narrative = renderNarrative(self)
    // v0.4 section 10 keeps the self model and its narrative as files the user can
    // read and edit by hand, not only as an append-only log: self_model.json is the
    // current snapshot, narrative.md is the human-facing rendering, and the history
    // file keeps every earlier wording so an edit never erases the past.
    try {
      const selfDir = dirname(this.store.selfModelPath)
      this.store.writeMasterText(this.store.selfModelPath, JSON.stringify(self, null, 2))
      const narrativePath = join(selfDir, 'narrative.md')
      const historyPath = join(selfDir, 'narrative.history.md')
      const stamp = `<!-- updated ${localClockText()} phase=${self.posture?.phase ?? '-'} -->`
      if (existsSync(narrativePath)) {
        // Preserve the outgoing wording before replacing it: the narrative is
        // editable by the user, and a silent overwrite would destroy their edits.
        const previousText = readFileSync(narrativePath, 'utf8')
        // Only append when the wording really changed. A refresh that renders the
        // same text again is not history, and appending it every few minutes is how
        // this file grew past 3.8 MB of near-identical paragraphs. Numbers are
        // collapsed first because every rendering carries live counters.
        if (previousText.trim() !== '' && Brain.narrativeShape(previousText) !== Brain.narrativeShape(narrative)) {
          this.store.appendMasterText(historyPath, `\n\n---\n\n${previousText.trim()}\n`)
        }
      }
      // A hand-written narrative is hers. The scheduled refresh keeps feeding
      // its own observations, but it appends them under a marker instead of
      // taking the file back: a self model that silently overwrites the one
      // paragraph she wrote is not a self model, it is a template.
      const hand = String(this.handNarrative ?? '').trim()
      if (hand === '') {
        this.store.writeMasterText(narrativePath, `${stamp}\n\n${narrative}\n`)
      } else {
        this.store.writeMasterText(
          narrativePath,
          `${stamp}\n\n${hand}\n\n---\n\n## 系统自动观测（每 300 tick 重写这一段）\n\n${narrative}\n`,
        )
      }
    } catch (error) {
      this.log?.warn?.(`neuro-mem: self model persistence failed: ${error?.message ?? error}`)
    }
    return { self, narrative }
  }

  // -------------------------------------------------------------------
  // Reporting
  // -------------------------------------------------------------------

  /**
   * The live coupling factors, so the effect of a trait can be inspected
   * instead of inferred from behaviour. Every number here is what the other
   * methods actually multiply by.
   */
  couplingReport() {
    return {
      recall: round(
        1 + this.traitOf('curiosity') * 0.12 + this.traitOf('persistence') * 0.10 - this.traitOf('restraint') * 0.14,
        4,
      ),
      labileFloor: round(clamp(0.5 - this.traitOf('playfulness') * 0.16 + this.traitOf('persistence') * 0.16, 0.22, 0.78), 4),
      salienceBias: round(this.traitOf('warmth') * 0.5 + this.traitOf('curiosity') * 0.35, 4),
      separationBias: round(this.traitOf('directness') * 0.02, 4),
      traits: this.disposition?.traits ?? {},
      at: nowIso(),
    }
  }

  /** Compact multi-scale status for the `/status` route and the client panel. */
  status() {
    const disposition = describeDisposition(this.disposition)
    const workspaceList = this.workspaces()
    const graph = this.engine.graph
    const nodeIds = graph.nodes.map((n) => n.id)
    let connectome = null
    try {
      // Expensive on a large graph: only compute when asked for status.
      connectome = connectomeReport(graph.edges, nodeIds)
    } catch (error) {
      connectome = { error: String(error?.message ?? error) }
    }
    return {
      phase: this.machine.snapshot(),
      m0: synapticReport(graph.edges),
      m2: populationReport(graph.nodes),
      m3: connectome,
      criticality: branchingRatio(graph.edges, this.engine.activation),
      m5: {
        workspace: this.workspace,
        capacity: GNW_CAPACITY,
        meanPredictionError:
          this.stats.predictionErrors.length === 0 ? 0 : round(mean(this.stats.predictionErrors), 4),
        ethics: ethicsTension(this.engine.selfEthics, { ne: this.machine.modulators.ne ?? 0.3 }),
      },
      forgetting: forgettingReport(graph.nodes),
      persona: personaHealth(graph.nodes),
      workspaces: {
        count: workspaceList.length,
        top: workspaceList.slice(0, 5).map((w) => ({ key: w.key, nodes: w.nodes })),
      },
      disposition: {
        ...disposition,
        drift: dispositionDrift(this.disposition),
        updatedAt: this.disposition?.updatedAt ?? null,
      },
      soul: this.soulReport(),
      counters: {
        ticks: this.stats.ticks,
        ingested: this.stats.ingested,
        reconsolidations: this.stats.reconsolidations,
        replays: this.stats.replays,
        sleeps: this.stats.sleeps,
        hyperedges: this.hyperedges.length,
        lastSleepAt: this.lastSleepAt === 0 ? null : new Date(this.lastSleepAt).toISOString(),
        lastReplayAt: this.lastReplayAt === 0 ? null : new Date(this.lastReplayAt).toISOString(),
      },
    }
  }

  /** A few lines appended to the live digest so the model sees its own scales. */
  digestLines() {
    const lines = []
    try {
      lines.push(
        `scales: M0=${synapticReport(this.engine.graph.edges).meanWeight} M3σ=${round(
          branchingRatio(this.engine.graph.edges, this.engine.activation).sigma,
          2,
        )} gnw=${this.workspace.ignited.length}/${this.workspace.capacity}`,
      )
      if (this.workspace.ignited.length > 0) {
        lines.push('conscious-now: ' + this.workspace.ignited.map((i) => i.label ?? i.id).slice(0, 4).join(' | '))
      }
      const persona = personaHealth(this.engine.graph.nodes)
      if (!persona.complete) lines.push('persona-lock: missing ' + persona.missing.join(','))
    } catch {
      /* a digest must never throw */
    }
    return lines
  }

  /** Restore persisted hyperedges and growth records from disk. */
  hydrate(state) {
    if (state === null || state === undefined) return this
    if (Array.isArray(state.hyperedges)) this.hyperedges = state.hyperedges.slice(-HYPEREDGE_CAP)
    if (Array.isArray(state.growth)) this.growth = state.growth.slice(-600)
    if (typeof state.aspiration === 'string' && state.aspiration.trim() !== '') {
      this.aspiration = state.aspiration
      this.aspirationDirections = parseAspiration(state.aspiration)
    }
    if (state.disposition && typeof state.disposition === 'object') {
      this.disposition = { ...seedDisposition(), ...state.disposition, traits: normalizeDisposition(state.disposition.traits) }
    }
    if (typeof state.phase === 'string' && PHASES.includes(state.phase)) {
      this.machine.phase = state.phase
      this.machine.modulators = modulatorsFor(state.phase)
    }
    return this
  }

  /** What to persist alongside the graph. */
  dehydrate() {
    return {
      hyperedges: this.hyperedges,
      growth: this.growth,
      phase: this.machine.phase,
      disposition: this.disposition,
      aspiration: this.aspiration,
    }
  }

  /** Convenience: tag a branch so a later dopamine burst captures it. */
  tagBranchOf(nodeId, branchId) {
    return tagBranch(this.engine.graph.edges, nodeId, branchId)
  }

  /** Convenience: a deterministic walk for prospect/preplay. */
  preplayFrom(startId, steps = 4) {
    const adjacency = new Map()
    for (const edge of this.engine.graph.edges) {
      if (!adjacency.has(edge.a)) adjacency.set(edge.a, [])
      if (!adjacency.has(edge.b)) adjacency.set(edge.b, [])
      adjacency.get(edge.a).push(edge.b)
      adjacency.get(edge.b).push(edge.a)
    }
    return preplay(adjacency, startId, steps)
  }

  /** Deterministic sampling helper used by DMN thought spawning. */
  sampleNode(seedText) {
    const nodes = this.engine.graph.nodes
    if (nodes.length === 0) return null
    return nodes[hashIndex(String(seedText), nodes.length)]
  }

  /**
   * True when nothing has driven the brain for a while.
   *
   * This used to be `IDLE_PHASES.includes(this.machine.phase)`, which is a
   * deadlock: the flag that lets the machine drift away from a driven phase was
   * derived from the phase itself, so a brain in `encode` was never idle and
   * could never drift anywhere. The phase log proved it — only encode and
   * retrieve appeared for eighteen days, `wander` never ran, and the DMN never
   * spawned a new thought. Quiet is a property of the last signal, not of the
   * state it produced.
   */
  get idle() {
    const since = Math.max(this.lastUserTurnAt, this.lastEventAt)
    return Date.now() - since >= IDLE_AFTER_MS
  }

  /** True when the current phase is one of the resting phases. */
  get phaseIsIdle() {
    return IDLE_PHASES.includes(this.machine.phase)
  }

  /** Trace statistics, for the reconsolidation panel. */
  traceSummary() {
    return traceStats(this.store.readLines(this.store.tracePath))
  }

  /** Grid population vector for a node, for the M2 drill-down panel. */
  gridOf(node) {
    if (node === null || node === undefined) return null
    const pos = Array.isArray(node.pos) ? node.pos : [0, 0, 0]
    return { vector: gridVector(pos[0], pos[1]), pos }
  }
}
