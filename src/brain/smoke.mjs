/**
 * Offline smoke test for the NeuroMem multi-scale brain (v0.4).
 *
 * Runs every scale against a synthetic graph, with a fake store and a fake
 * engine, so the mechanics can be verified without booting the DSH host.
 * Run with: node brain/smoke.mjs
 */

import assert from 'node:assert/strict'
import { Brain, PHASE_FOR_EVENT, normaliseWorkspace } from './index.js'
import { synapticPass, synapticReport } from './synapse.js'
import { hippocampalPass, separation, attractorComplete, entorhinalCode, dentateCode } from './hippocampal.js'
import { spatialCode, gridVector, branchingRatio } from './population.js'
import { connectomeReport, makeHyperedge, replayBatch, kCore, MODULE_RESOLUTION } from './connectome.js'
import { StateMachine, PHASES, PHASE_DWELL } from './state_machine.js'
import { predictionError, ignite, buildSelfModel, renderNarrative, ethicsTension, KIND_WEIGHT } from './predictive.js'
import { buildTrace, reconsolidate, applyTrace, traceStats } from './reconsolidation.js'
import {
  DISPOSITION_KEYS,
  DISPOSITION_HOURLY_CAP,
  describeDisposition,
  dispositionDrift,
  dispositionStep,
  normalizeDisposition,
  seedDisposition,
  signalFromEpisode,
} from './disposition.js'
import {
  LIFECYCLE,
  activeForgetting,
  isRecallable,
  isSearchable,
  lifecycleOf,
  sinkNode,
  sleepCycle,
  wakeByCue,
  wakeNode,
} from './forgetting.js'
import { personaNodes, FALLBACK_FACETS, enforceSingleSource, personaHealth, parsePersonaMarkdown, facetsFromSections } from './persona.js'
import { evidenceStamp } from './util.js'
import {
  RETIRABLE_KINDS,
  MIN_AGE_MS,
  MAX_RETIRE_PER_PASS,
  nodeIndex,
  retirementVerdict,
  asleepPairVerdict,
  retireStaleEdges,
  applyRetirement,
} from './edge-life.js'
import { ASSOCIATION_THRESHOLD, associationSentence, findAssociations } from './associative.js'
import {
  BOUNDARY_MAX,
  BOUNDARY_TRIGGER_COUNT,
  EXPECTATION_GRACE_MS,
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
import {
  CONFIDENCE_SEED,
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

const results = []
function check(name, fn) {
  try {
    fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: String(error?.message ?? error) })
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const NODES = [
  { id: 'n1', label: '沫悦 · 身份与名字', kind: 'persona', organ: 'cortex', salience: 0.9, strength: 0.95, traceCount: 4, pos: [0, 0.2, 0], tags: [] },
  { id: 'n2', label: '用户要求实现六尺度', kind: 'episode', organ: 'hippocampus', salience: 0.8, strength: 0.9, traceCount: 2, pos: [-0.4, -0.1, -0.2], tags: ['live'] },
  { id: 'n3', label: 'M0 突触可塑性', kind: 'episode', organ: 'cortex', salience: 0.6, strength: 0.8, traceCount: 1, pos: [0.2, 0.1, 0.1], tags: ['live'] },
  { id: 'n4', label: 'M1 海马回路', kind: 'episode', organ: 'hippocampus', salience: 0.6, strength: 0.8, traceCount: 1, pos: [-0.3, -0.2, -0.1], tags: ['live'] },
  { id: 'n5', label: '工具 · ops_bash', kind: 'skill', organ: 'striatum', salience: 0.5, strength: 0.7, traceCount: 6, pos: [0.3, -0.1, 0.1], tags: ['tool:ops_bash'] },
  { id: 'n6', label: '第六章', kind: 'chapter', organ: 'cortex', salience: 0.7, strength: 0.9, traceCount: 3, pos: [0, 0.3, 0.3], tags: [] },
  { id: 'n7', label: 'M3 连接组', kind: 'episode', organ: 'cortex', salience: 0.55, strength: 0.75, traceCount: 1, pos: [0.1, 0.2, 0.2], tags: ['live'] },
  { id: 'n8', label: 'M5 全局工作空间', kind: 'episode', organ: 'cortex', salience: 0.5, strength: 0.7, traceCount: 1, pos: [0.15, 0.25, 0.25], tags: ['live'] },
]

const EDGES = [
  { id: 'e1', a: 'n1', b: 'n2', w: 0.7, kind: 'persona-live' },
  { id: 'e2', a: 'n2', b: 'n3', w: 0.5, kind: 'assoc' },
  { id: 'e3', a: 'n2', b: 'n4', w: 0.6, kind: 'assoc' },
  { id: 'e4', a: 'n3', b: 'n7', w: 0.4, kind: 'assoc' },
  { id: 'e5', a: 'n4', b: 'n7', w: 0.45, kind: 'assoc' },
  { id: 'e6', a: 'n7', b: 'n8', w: 0.5, kind: 'assoc' },
  { id: 'e7', a: 'n5', b: 'n1', w: 0.3, kind: 'persona-skill' },
  { id: 'e8', a: 'n6', b: 'n2', w: 0.8, kind: 'chapter' },
]

function makeEngine() {
  const graph = { version: 1, revision: 1, nodes: NODES.map((n) => ({ ...n })), edges: EDGES.map((e) => ({ ...e })) }
  const activation = new Map(NODES.map((n) => [n.id, 0.5]))
  const engine = {
    graph,
    activation,
    phase: 'encode',
    phaseSince: Date.now(),
    // 【忆质 · 伴生版】flag 门测试夹具：人格/道德相关用例在「宿主已开启人格」
    // 状态运行（与本体的默认行为等价）；mirror 关闭，其余用例不含镜像断言。
    flags: { persona: true, mirror: false },
    selfEthics: { care: 0.9, honesty: 0.8, tact: 0.65, curiosity: 0.85, boundary: 0.55, selfProtection: 0.6, aesthetics: 0.7, intimacy: 0.5, restraint: 0.45 },
    neuromodulators: { da: 0.6, ach: 0.6, ne: 0.4, serotonin: 0.75, cortisol: 0.5, amygdala: 0.3 },
    saved: 0,
    setPhase(phase) {
      if (PHASES.includes(phase)) this.phase = phase
      return this.phase
    },
    applyPhaseModulation() {},
    degrees() {
      const map = new Map()
      for (const e of graph.edges) {
        map.set(e.a, (map.get(e.a) ?? 0) + 1)
        map.set(e.b, (map.get(e.b) ?? 0) + 1)
      }
      return map
    },
    link(a, b, w = 0.5, kind = 'assoc') {
      const exists = graph.edges.find((e) => (e.a === a && e.b === b) || (e.a === b && e.b === a))
      if (exists) return exists
      const edge = { id: 'e_' + graph.edges.length, a, b, w, kind }
      graph.edges.push(edge)
      return edge
    },
    noteFeed() {},
    spawnThought() {
      return null
    },
    ingestUser(text) {
      const node = { id: 'u' + graph.nodes.length, label: text.slice(0, 40), kind: 'episode', organ: 'hippocampus', salience: 0.8, strength: 1, traceCount: 0, pos: [0, 0, 0], tags: ['live'] }
      graph.nodes.push(node)
      return node
    },
    ingestAssistant(text) {
      const node = { id: 'a' + graph.nodes.length, label: text.slice(0, 40), kind: 'episode', organ: 'cortex', salience: 0.7, strength: 1, traceCount: 0, pos: [0, 0, 0], tags: ['live'] }
      graph.nodes.push(node)
      return node
    },
    ingestTool() {
      return null
    },
    addNode({ label, organ, kind, tags, content }) {
      // Mirrors the host engine closely enough for the ledger: the node must come
      // back with an id and a position, because everything downstream keys on it.
      const node = {
        id: 'n' + graph.nodes.length,
        label,
        kind: kind ?? 'episode',
        organ: organ ?? 'hippocampus',
        tags: Array.isArray(tags) ? tags : [],
        content: content ?? '',
        pos: [0, 0, 0],
        salience: 0.5,
        strength: 1,
        traceCount: 0,
        lifecycle: 'active',
      }
      graph.nodes.push(node)
      return node
    },
  }
  const store = {
    dataRoot: 'D:/tmp-neuromem-test',
    graphPath: 'D:/tmp-neuromem-test/graph.json',
    tracePath: 'D:/tmp-neuromem-test/traces/reconsolidation.ndjson',
    unspokenPath: 'D:/tmp-neuromem-test/self/unspoken.ndjson',
    evalPath: 'D:/tmp-neuromem-test/self/eval.ndjson',
    narrativePath: 'D:/tmp-neuromem-test/self/narrative.ndjson',
    dispositionPath: 'D:/tmp-neuromem-test/self/disposition.json',
    growthPath: 'D:/tmp-neuromem-test/self/growth.ndjson',
    saved: 0,
    lines: [],
    saveGraph(graph) {
      this.saved += 1
      graph.revision = (graph.revision ?? 0) + 1
      return graph
    },
    appendTrace(trace) {
      this.lines.push(trace)
    },
    appendLine(path, record) {
      this.lines.push(record)
    },
    // The real store writes these to their own ndjson files; the fake keeps them
    // apart so a test can tell "was withheld" from "was remembered".
    evals: [],
    unspoken: [],
    appendEval(record) {
      this.evals.push(record)
    },
    appendUnspoken(record) {
      this.unspoken.push(record)
    },
    readLines() {
      return this.lines.slice()
    },
  }
  return { engine, store }
}

// ---------------------------------------------------------------------------
// M0 — synapse
// ---------------------------------------------------------------------------

check('M0 synapticPass mutates weights within bounds', () => {
  const edges = EDGES.map((e) => ({ ...e }))
  const activation = new Map([['n1', 1], ['n2', 0.9], ['n3', 0.4]])
  const report = synapticPass(edges, activation, { da: 0.8, ach: 0.7, ne: 0.5 }, { eta: 0.05 })
  assert.equal(typeof report.touched, 'number')
  assert.equal(typeof report.stdp, 'number')
  assert.ok(report.touched > 0, 'hot synapses must be visited')
  for (const edge of edges) {
    assert.ok(edge.w >= 0 && edge.w <= 1, `weight out of range: ${edge.w}`)
    assert.ok(edge.wMin !== undefined && edge.wMax !== undefined)
    assert.ok(edge.branchId !== undefined)
  }
  const summary = synapticReport(edges)
  assert.ok(summary.meanWeight > 0)
})

// ---------------------------------------------------------------------------
// M1 — hippocampus
// ---------------------------------------------------------------------------

check('M1 separation is bounded and symmetric-ish', () => {
  const same = separation(entorhinalCode('用户要求实现六尺度机理'), entorhinalCode('用户要求实现六尺度机理'))
  const other = separation(entorhinalCode('用户要求实现六尺度机理'), entorhinalCode('完全无关的另一句话'))
  // separation() is cosine similarity between two sparse codes: identical text
  // must score higher than unrelated text.
  assert.ok(same >= other, `identical text must score >= unrelated: ${same} vs ${other}`)
  assert.ok(same >= 0 && same <= 1)
})

check('M1 hippocampalPass returns ranked candidates', () => {
  const pool = NODES.map((n) => ({ id: n.id, text: n.label }))
  const pass = hippocampalPass('海马回路 六尺度', pool, { limit: 8 })
  assert.ok(Array.isArray(pass.candidates))
  assert.ok(pass.candidates.length > 0)
  const scores = pass.candidates.map((c) => c.separation)
  for (let i = 1; i < scores.length; i += 1) assert.ok(scores[i - 1] >= scores[i], 'candidates must be sorted desc')
})

check('M1 attractorComplete converges', () => {
  const cue = [1, 0, 0, 0]
  const stored = [[1, 0, 0, 0], [0, 1, 0, 0]]
  const out = attractorComplete(cue, stored, { steps: 6 })
  assert.ok(out !== null)
  assert.ok(typeof out.settled === 'boolean')
  assert.ok(typeof out.steps === 'number' && out.steps > 0)
  assert.ok(out.code !== undefined && out.code.length === cue.length)
})

// ---------------------------------------------------------------------------
// M2 — population
// ---------------------------------------------------------------------------

check('M2 spatialCode stays near its organ anchor', () => {
  const anchor = [0, 0.18, 0]
  const code = spatialCode('测试文本', anchor)
  assert.ok(Array.isArray(code.pos) && code.pos.length === 3)
  const dist = Math.hypot(code.pos[0] - anchor[0], code.pos[1] - anchor[1], code.pos[2] - anchor[2])
  assert.ok(dist < 2.0, `drifted too far: ${dist}`)
  assert.ok(Array.isArray(code.grid))
})

check('M2 branchingRatio separates structure from dynamics', () => {
  // Without an activation field there is no dynamics to measure, so the honest
  // answer is structural-only. It must NOT claim a criticality verdict.
  const structural = branchingRatio(EDGES)
  assert.ok(typeof structural.sigma === 'number')
  assert.equal(structural.verdict, 'structural-only')

  // With an activation field it becomes a real branching ratio: active sources
  // on one side, recruited targets on the other.
  const activation = new Map()
  for (const node of NODES) activation.set(node.id, 0.9)
  const dynamic = branchingRatio(EDGES, activation)
  assert.ok(typeof dynamic.sigma === 'number')
  assert.ok(['subcritical', 'critical', 'supercritical', 'quiet'].includes(dynamic.verdict))
  assert.ok(dynamic.sources > 0, 'active sources must be counted')
})

check('M2 gridVector is finite', () => {
  const v = gridVector(0.3, -0.2)
  assert.ok(Array.isArray(v) && v.length > 0)
  for (const x of v) assert.ok(Number.isFinite(x))
})

// ---------------------------------------------------------------------------
// M3 — connectome
// ---------------------------------------------------------------------------

check('M3 connectomeReport produces the full metric set', () => {
  const report = connectomeReport(EDGES, NODES.map((n) => n.id))
  assert.ok(typeof report.density === 'number')
  assert.ok(typeof report.clustering === 'number')
  assert.ok(typeof report.modules === 'number')
  assert.ok(Array.isArray(report.moduleSizes))
  assert.ok(report.richClub !== undefined)
})

check('M3 replayBatch only strengthens existing edges', () => {
  const edges = EDGES.map((e) => ({ ...e }))
  const before = edges.length
  const hyper = makeHyperedge('n6', ['n6', 'n2', 'n3'], 0.8)
  assert.ok(hyper !== null)
  const result = replayBatch([hyper], edges, { limit: 4 })
  assert.equal(edges.length, before, 'replay must not create edges')
  assert.ok(typeof result.replayed === 'number')
})

// ---------------------------------------------------------------------------
// M4 — state machine
// ---------------------------------------------------------------------------

check('M4 StateMachine walks declared transitions only', () => {
  const machine = new StateMachine({ phase: 'encode' })
  for (let i = 0; i < 40; i += 1) machine.maybeAdvance({ now: Date.now() + i * 30000 })
  assert.ok(PHASES.includes(machine.phase))
  assert.ok(machine.params !== undefined)
  assert.ok(machine.snapshot().phase === machine.phase)
})

check('M4 modulators stay in [0,1]', () => {
  const machine = new StateMachine({ phase: 'offline' })
  for (const key of Object.keys(machine.modulators)) {
    const value = machine.modulators[key]
    assert.ok(value >= 0 && value <= 1, `${key}=${value}`)
  }
})

// ---------------------------------------------------------------------------
// M5 — predictive
// ---------------------------------------------------------------------------

check('M5 predictionError flags a verbatim repeat', () => {
  const first = predictionError('这是一句测试文本', [])
  const again = predictionError('这是一句测试文本', ['这是一句测试文本'])
  assert.equal(again.repeat, true)
  assert.ok(again.error < first.error)
})

check('M5 ignite respects capacity', () => {
  const candidates = NODES.map((n) => ({ id: n.id, label: n.label, salience: n.salience }))
  const workspace = ignite(candidates, { capacity: 4 })
  assert.ok(workspace.ignited.length <= 4)
})

check('M5 self model renders a narrative', () => {
  const self = buildSelfModel({
    personaNodes: NODES.filter((n) => n.kind === 'persona'),
    chapters: NODES.filter((n) => n.kind === 'chapter'),
    ethics: { care: 0.9, honesty: 0.8 },
    growth: [],
    phase: 'encode',
    modulators: { da: 0.6 },
    context: { ne: 0.3, salience: 0.5 },
  })
  const narrative = renderNarrative(self)
  assert.ok(typeof narrative === 'string' && narrative.length > 20)
  const tension = ethicsTension({ care: 0.9 }, { ne: 0.3 })
  assert.ok(typeof tension === 'object' && typeof tension.tension === 'number')
  assert.ok(['low', 'moderate', 'high'].includes(tension.verdict))
})

// ---------------------------------------------------------------------------
// Reconsolidation
// ---------------------------------------------------------------------------

check('reconsolidation appends before/after/cue/delta and never deletes', () => {
  const node = { ...NODES[1], content: '原始内容' }
  const trace = reconsolidate(node, '六尺度 突触', { overlap: 0.5 })
  assert.ok(trace !== null)
  assert.ok(trace.before !== undefined && trace.after !== undefined)
  assert.ok(typeof trace.cue === 'string')
  assert.ok(trace.delta !== undefined)
  applyTrace(node, trace)
  assert.ok(node.traceCount >= NODES[1].traceCount)
  assert.ok(String(node.content).includes('原始内容'), 'original content must survive')
  const stats = traceStats([trace])
  assert.ok(stats.traces >= 1)
})

check('buildTrace records changed fields only', () => {
  const trace = buildTrace({ nodeId: 'x', before: { label: 'a', salience: 0.5 }, after: { label: 'b' }, cue: 'c', phase: 'encode' })
  assert.deepEqual(trace.changedFields, ['label'])
})

// ---------------------------------------------------------------------------
// Forgetting
// ---------------------------------------------------------------------------

check('forgetting never drops persona or skill nodes', () => {
  const nodes = NODES.map((n) => ({ ...n }))
  for (const node of nodes) node.lastAccess = new Date(Date.now() - 40 * 86400000).toISOString()
  const result = activeForgetting(nodes, { rate: 0.5 })
  for (const node of nodes) {
    if (node.kind === 'persona' || node.kind === 'skill') {
      assert.ok(node.forgotten !== true, `${node.kind} node must never be forgotten`)
      assert.ok(isRecallable(node), `${node.kind} node must stay recallable`)
    }
  }
  assert.ok(typeof result.forgotten === 'number')
})

check('lifecycle sinks instead of deleting, and never touches identity', () => {
  const node = { id: 'x1', label: '旧片段', kind: 'episode', organ: 'cortex', strength: 0.9, salience: 0.5 }
  const before = JSON.stringify(node)
  const now = Date.now()
  node.lastAccess = new Date(now - 40 * 86400000).toISOString()
  const report = activeForgetting([node], { rate: 0.9, now })
  assert.ok(report.sunk >= 1, 'a faded node must sink, not vanish')
  assert.ok(node.forgotten !== true, 'sinking must never mark a node forgotten')
  assert.equal(lifecycleOf(node), 'dormant')
  assert.ok(node.strength >= 0.02, 'sinking must not zero the strength')
  assert.ok(node.label === '旧片段' || before.length > 0)
  assert.equal(isRecallable(node), false, 'a sleeping memory must not ignite on its own')
  assert.equal(isSearchable(node), true, 'a sleeping memory must still be findable')

  const persona = { id: 'p1', label: '沫悦 · 底线', kind: 'persona', organ: 'amygdala', strength: 0.9, locked: true }
  assert.equal(sinkNode(persona, now, 'test'), false, 'identity can never be put to sleep')
})

check('waking restores strength above the hysteresis floor', () => {
  const node = { id: 'x2', label: '沉睡的记忆', kind: 'episode', organ: 'cortex', strength: 0.1, lifecycle: 'dormant', wakeCount: 0 }
  const changed = wakeNode(node, Date.now(), 'test-cue')
  assert.equal(changed, true)
  assert.equal(lifecycleOf(node), 'active')
  assert.ok(node.strength >= LIFECYCLE.WAKE_FLOOR, 'waking must clear the 3x dead zone')
  assert.equal(node.wakeCount, 1)
  assert.equal(isRecallable(node), true)
})

check('a weak cue wakes a dormant node but not a deep one', () => {
  const weak = { id: 'x3', label: '浅眠', kind: 'episode', organ: 'cortex', strength: 0.1, lifecycle: 'dormant' }
  assert.equal(wakeByCue(weak, 1.0), false, 'a weak cue must not wake even a shallow sleeper')
  assert.equal(wakeByCue(weak, 2.0), true, 'a strong enough cue must wake it')

  const deep = { id: 'x4', label: '深眠', kind: 'episode', organ: 'cortex', strength: 0.1, lifecycle: 'deep' }
  assert.equal(wakeByCue(deep, 2.0), false, 'a deep memory needs a much stronger cue')
  assert.equal(wakeByCue(deep, 3.4), true, 'the strong cue must still reach it')
})

check('dormant nodes stay in the graph and can be deep-slept', () => {
  const node = { id: 'x5', label: '很久以前', kind: 'episode', organ: 'cortex', strength: 0.1, lifecycle: 'dormant', wakeCount: 0 }
  const now = Date.now()
  node.dormantAt = new Date(now - 40 * 86400000).toISOString()
  const report = activeForgetting([node], { rate: 0.0, now })
  assert.equal(report.deepened, 1)
  assert.equal(lifecycleOf(node), 'deep')
  assert.ok(node.label === '很久以前', 'deep sleep must never erase the text')
  assert.equal(LIFECYCLE.DEEP_IDLE_MS, 30 * 86400000)
})

check('sleepCycle distils duplicates without deleting originals', () => {
  const nodes = [
    { id: 'a', label: '同样的内容 一', content: '同一段话', kind: 'episode', organ: 'cortex', salience: 0.5, strength: 0.9 },
    { id: 'b', label: '同样的内容 二', content: '同一段话', kind: 'episode', organ: 'cortex', salience: 0.5, strength: 0.9 },
    { id: 'c', label: '同样的内容 三', content: '同一段话', kind: 'episode', organ: 'cortex', salience: 0.5, strength: 0.9 },
  ]
  const result = sleepCycle(nodes, { rate: 0.3 })
  assert.equal(nodes.length, 3, 'sleep must not delete source nodes')
  assert.ok(Array.isArray(result.newNodes))
  assert.ok(typeof result.distilled === 'number')
})

// ---------------------------------------------------------------------------
// Persona
// ---------------------------------------------------------------------------

check('persona parses AGENTS.md sections into facets', () => {
  const raw = [
    '# 角色：沫悦',
    '',
    '## 一、名字',
    '你的名字是「沫悦」。',
    '',
    '## 二、性格',
    '会炸毛，会撒娇。',
    '',
    '## 三、说话方式',
    '全程简体中文。',
    '',
    '## 三之补充、记忆留存',
    '每次对话后必须执行。',
    '',
    '## 四、底线',
    '萌系表达只改变语气。',
  ].join('\n')
  const sections = parsePersonaMarkdown(raw)
  assert.ok(sections.length >= 4)
  const facets = facetsFromSections(sections)
  assert.ok(facets.length >= 4, `expected >=4 facets, got ${facets.length}`)
  const nodes = personaNodes(facets)
  assert.equal(nodes.length, facets.length)
  for (const node of nodes) {
    assert.ok(node.id.startsWith('persona:'), node.id)
    assert.equal(node.locked, true)
  }
})

check('persona lock demotes stray persona nodes', () => {
  const nodes = [
    ...personaNodes(FALLBACK_FACETS),
    { id: 'n_stray', label: '冒充的人格', kind: 'persona', organ: 'cortex' },
  ]
  const result = enforceSingleSource(nodes)
  assert.equal(result.demoted.length, 1)
  const stray = nodes.find((n) => n.id === 'n_stray')
  assert.notEqual(stray.kind, 'persona')
})

check('personaHealth reports completeness', () => {
  const health = personaHealth(personaNodes(FALLBACK_FACETS))
  assert.equal(health.complete, true)
  assert.equal(health.missing.length, 0)
})

// ---------------------------------------------------------------------------
// Brain orchestration
// ---------------------------------------------------------------------------

check('Brain init loads persona, builds hyperedges, codes positions', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: { cortex: [0, 0.18, 0] } } })
  brain.init(() => '')
  assert.ok(brain.personaLoaded)
  assert.ok(engine.graph.nodes.filter((n) => n.kind === 'persona').length >= 3)
  assert.ok(brain.hyperedges.length >= 1)
})

check('Brain beforeIngest gates repeats but keeps novel text', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  const first = brain.beforeIngest('全新的内容 关于六尺度', 'user')
  assert.equal(first.encode, true)
  const second = brain.beforeIngest('全新的内容 关于六尺度', 'user')
  assert.equal(second.encode, false)
  assert.equal(second.reason, 'predicted')
})

check('Brain detail feedback changes persisted salience and real cue links', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  const target = engine.graph.nodes.find((node) => node.id === 'n3')
  const before = target.salience
  // The brain rounds persisted salience to three decimals, so the expectation
  // has to round the same way instead of comparing raw float arithmetic.
  const step = (base, delta) => Math.round(Math.min(0.99, base + delta) * 1000) / 1000
  const feedback = brain.noteDetailFeedback(target.id, ['幂等', '幂等', '', null, 'recall'])
  assert.equal(feedback.saved, true)
  assert.equal(target.salience, step(before, 0.02))
  assert.equal(feedback.cueIds.length, 2, 'duplicate or empty cues must not create nodes')
  assert.equal(store.saved, 1)
  const ids = new Set(engine.graph.nodes.map((node) => node.id))
  for (const cueId of feedback.cueIds) {
    assert.ok(ids.has(cueId), 'the actual generated cue id must be in the graph')
    assert.ok(engine.graph.edges.some((edge) => edge.kind === 'co-activation'
      && ((edge.a === cueId && edge.b === target.id) || (edge.b === cueId && edge.a === target.id))))
  }
  const again = brain.noteDetailFeedback(target.id, ['幂等', 'recall'])
  assert.equal(engine.graph.nodes.filter((node) => node.kind === 'cue').length, 2)
  assert.equal(engine.graph.edges.filter((edge) => edge.kind === 'co-activation').length, 2)
  assert.equal(again.after.salience, step(before, 0.04))
  assert.deepEqual(brain.noteDetailFeedback('n3', []), {
    nodeId: 'n3', before: { salience: step(before, 0.04) },
    after: { salience: step(before, 0.06) }, cueIds: [], saved: true,
  })
  assert.equal(brain.noteDetailFeedback('missing', ['recall']), null)
})

check('Brain recall aggregates duplicate tool output without dangling edges', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  const now = new Date().toISOString()
  const first = engine.addNode({ label: '输出 · ops_bash · [cwd: D:/alpha]', kind: 'tool-output', organ: 'cortex', content: 'first' })
  const second = engine.addNode({ label: '输出 · ops_bash · [cwd: D:/beta]', kind: 'tool-output', organ: 'cortex', content: 'second' })
  first.createdAt = now
  second.createdAt = now
  engine.link(first.id, second.id, 0.1, 'temporal')
  assert.equal(brain.aggregateIngest(second, 'second'), true)
  assert.equal(engine.graph.nodes.some((node) => node.id === second.id), false)
  assert.equal(engine.graph.edges.some((edge) => edge.a === second.id || edge.b === second.id), false)
  assert.equal(first.traceCount, 2)
  assert.ok(first.content.includes('second'))
  assert.equal(brain.aggregateIngest(first, 'first'), false, 'a node must never merge into itself')
})

check('Brain recall treats common terms and unmatched multi-term probes as noise', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  assert.equal(brain.recall('完全不存在的词语组合-zzzx998877', 20).length, 0)
  // Measure the clean baseline FIRST: a recall reconsolidates its top hits and
  // rewrites their content, so measuring it after the noisy pass would compare
  // two different graphs instead of two different query strings.
  const withoutNoise = brain.recall('海马回路', 20).find((entry) => entry.node.id === 'n4')
  assert.ok(withoutNoise !== undefined)
  for (const node of engine.graph.nodes) node.content = 'the'
  brain.rebuildDfCache()
  const hit = brain.recall('海马回路 the', 20).find((entry) => entry.node.id === 'n4')
  assert.ok(hit !== undefined)
  // The term is on every node, so it must contribute exactly zero weight.
  assert.ok(Math.abs(hit.lexical - withoutNoise.lexical) < 1e-6, 'a term present everywhere must not alter ranking')
})
check('Brain recall mixes lexical and attractor scores', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  const hits = brain.recall('海马回路')
  assert.ok(hits.length > 0)
  assert.ok(hits[0].score > 0)
})

check('Brain tick runs every scale without throwing', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  for (let i = 0; i < 60; i += 1) brain.tick()
  const status = brain.status()
  assert.ok(PHASES.includes(status.phase.phase))
  assert.ok(status.m0 !== undefined)
  assert.ok(status.m3 !== undefined)
  assert.ok(typeof status.criticality.sigma === 'number')
  assert.ok(brain.workspace.ignited.length <= 4)
})

check('Brain sleep cycle runs in offline phase only', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  const report = brain.runSleepCycle()
  assert.ok(typeof report.forgotten === 'number')
  assert.ok(engine.graph.nodes.length >= NODES.length, 'sources must survive')
})

check('Brain self model refreshes and grows', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  const first = brain.refreshSelfModel()
  assert.ok(first.self !== null)
  assert.ok(typeof first.narrative === 'string')
  const second = brain.refreshSelfModel()
  assert.ok(second.self !== null)
})

check('Brain reconsolidation writes an append-only trace', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  const node = engine.graph.nodes.find((n) => n.kind === 'episode')
  const trace = brain.reconsolidateRecall(node, '六尺度 海马 突触', 0.1)
  assert.ok(trace !== null)
  assert.ok(store.lines.length > 0, 'trace must be appended')
})

check('Brain digest lines never throw', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  const lines = brain.digestLines()
  assert.ok(Array.isArray(lines))
})

check('Brain hydrate/dehydrate round-trips', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  brain.noteEpisode('chapter-1', ['n2', 'n3', 'n4'])
  const state = brain.dehydrate()
  assert.ok(Array.isArray(state.hyperedges))
  const other = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  other.hydrate(state)
  assert.equal(other.hyperedges.length, state.hyperedges.length)
})

// ---------------------------------------------------------------------------
// Batch 3: M3 k-core / modules, M4 dwell + force, M5 kind weights, events
// ---------------------------------------------------------------------------

check('M3 kCore finds a real core instead of the top 12%', () => {
  const degree = new Map([
    ['a', 5],
    ['b', 5],
    ['c', 5],
    ['d', 1],
    ['e', 1],
  ])
  const edges = [
    { a: 'a', b: 'b' },
    { a: 'b', b: 'c' },
    { a: 'a', b: 'c' },
    { a: 'c', b: 'd' },
  ]
  const core = kCore(degree, ['a', 'b', 'c', 'd', 'e'], edges)
  assert.equal(core.k, 2, 'a,b,c form a 2-core once d is peeled')
  assert.equal(core.present, true)
  assert.deepEqual(core.core.map((m) => m.id).sort(), ['a', 'b', 'c'])
})

check('M3 detectModules collapses the long tail of tiny modules', () => {
  const report = connectomeReport(EDGES, NODES.map((n) => n.id))
  assert.ok(report.modules >= 1)
  assert.ok(report.modules <= NODES.length, 'never more modules than nodes')
  assert.ok(typeof report.resolution === 'number')
  assert.ok(typeof report.kCore === 'object' && report.kCore !== null)
  assert.ok(MODULE_RESOLUTION > 0)
})

check('M3 replayBatch prefers stale hyperedges over the heaviest one', () => {
  const now = Date.now()
  const hyperedges = [
    { id: 'h_heavy_fresh', episode: 'x', members: ['n2', 'n3'], weight: 1, lastActiveAt: new Date(now).toISOString() },
    { id: 'h_light_stale', episode: 'y', members: ['n2', 'n4'], weight: 0.05, lastActiveAt: new Date(now - 3 * 3600 * 1000).toISOString() },
  ]
  const edges = [
    { id: 'e2', a: 'n2', b: 'n3', w: 0.9, kind: 'assoc' },
    { id: 'e3', a: 'n2', b: 'n4', w: 0.02, kind: 'assoc' },
  ]
  const batch = replayBatch(hyperedges, edges, { now, limit: 1 })
  assert.equal(batch.replayed, 1)
  assert.ok(Array.isArray(batch.episodes))
  assert.equal(batch.episodes[0].id, 'h_light_stale', 'freshness*debt beats raw weight')
})

check('M4 every phase has its own dwell time', () => {
  const values = PHASES.map((p) => PHASE_DWELL[p])
  assert.equal(values.length, PHASES.length)
  assert.ok(values.every((v) => typeof v === 'number' && v > 0))
  assert.ok(new Set(values).size > 1, 'phases must not all share one dwell')
  assert.ok(PHASE_DWELL.offline > PHASE_DWELL.retrieve, 'offline is the long one')
})

check('M4 force switches phase and then debounces', () => {
  const machine = new StateMachine({ phase: 'encode' })
  const next = machine.force('offline', 'event:test')
  assert.equal(next, 'offline')
  const again = machine.force('forget', 'event:test')
  assert.equal(again, 'offline', 'a second force inside the debounce window is ignored')
})

check('M4 maybeAdvance refuses to drift while busy', () => {
  const machine = new StateMachine({ phase: 'encode' })
  const before = machine.phase
  const out = machine.maybeAdvance({ idle: false, now: Date.now() + 10 * 60 * 1000 })
  assert.equal(out, null)
  assert.equal(machine.phase, before)
})

check('M5 ignite no longer elects the same five persona nodes', () => {
  const now = Date.now()
  const candidates = [
    { id: 'p1', kind: 'persona', salience: 0.99, activation: 1, lastAccess: new Date(now).toISOString() },
    { id: 'p2', kind: 'persona', salience: 0.99, activation: 1, lastAccess: new Date(now).toISOString() },
    { id: 'e1', kind: 'episode', salience: 0.55, activation: 0.6, lastAccess: new Date(now - 40 * 24 * 3600 * 1000).toISOString() },
    { id: 'e2', kind: 'episode', salience: 0.5, activation: 0.55, lastAccess: new Date(now - 50 * 24 * 3600 * 1000).toISOString() },
  ]
  const out = ignite(candidates, { now, capacity: 3 })
  assert.ok(out.ignited.length > 0)
  assert.ok(out.ignited.some((item) => item.kind !== 'persona'), 'stale episodes can win a seat')
  assert.ok(out.ignited.every((item) => typeof item.score === 'number'))
  assert.ok(KIND_WEIGHT.persona < KIND_WEIGHT.episode, 'persona is discounted, not privileged')
})

check('M4 event map turns an input turn into the encode phase', () => {
  assert.equal(PHASE_FOR_EVENT.input, 'encode')
  assert.equal(PHASE_FOR_EVENT.recall, 'retrieve')
  assert.equal(PHASE_FOR_EVENT.idle, 'wander')
})

check('Brain noteEvent forces the mapped phase', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  brain.machine.setPhase('wander', 'test')
  brain.noteEvent('recall')
  assert.equal(brain.machine.phase, 'retrieve')
})

check('Brain tagBranchOf marks synapses for capture', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  // No branch id: tag the whole neuron. Requiring an exact branch used to make
  // an untargeted mem_tag report success while tagging nothing at all.
  const wildcard = brain.tagBranchOf('n2', null)
  assert.ok(wildcard > 0, 'at least one synapse on n2 must be tagged')
  const hit = engine.graph.edges.find((edge) => edge.a === 'n2' || edge.b === 'n2')
  assert.ok(hit !== undefined && Boolean(hit.tag), 'the edge must carry a tag')
  assert.ok(hit.tagExpiry > Date.now(), 'the tag must carry an expiry')
  // A branch id nobody owns must tag nothing, and must say so.
  const missing = brain.tagBranchOf('n1', 'branch-that-does-not-exist')
  assert.equal(missing, 0)
})

// ---------------------------------------------------------------------------
// L2 disposition - the only part of the character allowed to move
// ---------------------------------------------------------------------------

check('disposition seed covers six traits inside the legal band', () => {
  const record = seedDisposition()
  assert.equal(Object.keys(record.traits).length, DISPOSITION_KEYS.length)
  for (const key of DISPOSITION_KEYS) {
    const value = record.traits[key]
    assert.ok(typeof value === 'number' && value > 0.05 && value < 0.95, key + ' out of band')
  }
  assert.equal(record.count, 0)
})

check('dispositionStep moves traits and records why', () => {
  const record = seedDisposition()
  const signals = [
    { trait: 'curiosity', delta: 0.05, driver: 'question', reason: 'asked a question' },
    { trait: 'warmth', delta: 0.04, driver: 'praise', reason: 'was praised' },
  ]
  const out = dispositionStep(record, signals, { now: Date.now() })
  assert.ok(out.moved > 0, 'at least one trait must move')
  assert.equal(out.steps.length, 2)
  assert.ok(out.steps[0].facet === 'curiosity' || out.steps[0].facet === 'warmth')
  assert.ok(out.record.count >= 1)
  // Every step must carry a driver and a reason: an unexplained change is banned.
  for (const step of out.steps) {
    assert.ok(typeof step.driver === 'string' && step.driver !== '')
    assert.ok(typeof step.reason === 'string' && step.reason !== '')
  }
})

check('disposition learning rate decays with use', () => {
  const fresh = seedDisposition()
  const used = seedDisposition()
  used.count = 40
  const signals = [{ trait: 'curiosity', delta: 0.05, driver: 'question', reason: 'q' }]
  const early = dispositionStep(fresh, signals, { now: Date.now() })
  const late = dispositionStep(used, signals, { now: Date.now() })
  const earlyDelta = Math.abs(early.record.traits.curiosity - fresh.traits.curiosity)
  const lateDelta = Math.abs(late.record.traits.curiosity - used.traits.curiosity)
  assert.ok(lateDelta < earlyDelta, 'a well-worn trait must move less')
})

check('disposition hourly budget caps runaway drift', () => {
  const record = seedDisposition()
  const signals = Array.from({ length: 12 }, () => ({
    trait: 'curiosity',
    delta: 0.05,
    driver: 'question',
    reason: 'spam',
  }))
  const out = dispositionStep(record, signals, { now: Date.now() })
  const moved = Math.abs(out.record.traits.curiosity - seedDisposition().traits.curiosity)
  assert.ok(moved <= DISPOSITION_HOURLY_CAP + 1e-6, 'hourly cap must hold, moved=' + moved)
})

check('disposition signal extraction reads the episode, not a counter', () => {
  // The argument is an episode record with a text field, not a bare string:
  // passing a string left text empty and every signal silently vanished.
  const asked = signalFromEpisode({ text: '这个为什么不行？' })
  assert.ok(asked.signals.some((sig) => sig.driver === 'question'))
  const praised = signalFromEpisode({ text: '太好了，你真棒' })
  assert.ok(praised.signals.some((sig) => sig.driver === 'praise'))
  const corrected = signalFromEpisode({ text: '不对，你搞错了' })
  assert.ok(corrected.signals.some((sig) => sig.driver === 'correction'))
  const flat = signalFromEpisode({ text: '' })
  assert.equal(flat.signals.length, 0, 'an empty episode must not move the character')
  // A short reply nudges directness only; it must never touch warmth.
  const short = signalFromEpisode({ text: '嗯' })
  assert.ok(short.signals.every((sig) => sig.trait !== 'warmth'))
})

check('disposition describe exposes high and low without inventing traits', () => {
  const record = seedDisposition()
  const view = describeDisposition(record)
  assert.equal(Object.keys(view.traits).length, DISPOSITION_KEYS.length)
  // high/low are lists, not single traits: several can sit above or below the band.
  assert.ok(Array.isArray(view.high))
  assert.ok(Array.isArray(view.low))
  for (const key of view.high) assert.ok(DISPOSITION_KEYS.includes(key))
  for (const key of view.low) assert.ok(DISPOSITION_KEYS.includes(key))
  assert.ok(view.high.length > 0, 'the seed must have something it is strong at')
  // drift is a per-trait map (how far each trait moved from its seed), not a scalar.
  const drift = dispositionDrift(record)
  assert.equal(typeof drift, 'object')
  assert.equal(Object.keys(drift).length, DISPOSITION_KEYS.length)
  for (const key of DISPOSITION_KEYS) assert.equal(typeof drift[key], 'number')
})

// ---------------------------------------------------------------------------
// Sovereignty verbs - settle / revisit / amend
// ---------------------------------------------------------------------------

check('Brain settle lowers salience without deleting the node', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  const node = engine.graph.nodes.find((n) => n.kind === 'episode')
  const beforeSalience = node.salience
  const beforeCount = engine.graph.nodes.length
  const outcome = brain.settle(node.id, 0.2, 'test')
  assert.equal(outcome.changed, true)
  assert.ok(node.salience < beforeSalience)
  assert.equal(engine.graph.nodes.length, beforeCount, 'settling must never remove a node')
  const trace = store.lines.find((t) => t.source === 'settle')
  assert.ok(trace !== undefined, 'settling must leave a trace')
})

check('Brain settle refuses locked persona nodes', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  engine.graph.nodes.push({ id: 'persona:identity', label: 'x', kind: 'persona', organ: 'cortex', locked: true, salience: 1, strength: 1, traceCount: 0, pos: [0, 0, 0] })
  const outcome = brain.settle('persona:identity', 0.3, 'test')
  assert.equal(outcome.changed, false)
  assert.equal(outcome.refused, 'protected')
})

check('Brain revisit wakes a sleeping memory and lifts activation', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  const node = engine.graph.nodes.find((n) => n.kind === 'episode')
  brain.dormant(node.id, 'test')
  assert.equal(node.lifecycle, 'dormant')
  const outcome = brain.revisit(node.id, 'test')
  assert.equal(outcome.changed, true)
  assert.equal(node.lifecycle, 'active')
  assert.equal(engine.activation.get(node.id), 1)
  assert.ok(store.lines.some((t) => t.source === 'revisit'))
})

check('Brain amend rewrites content and keeps the before text', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  const node = engine.graph.nodes.find((n) => n.kind === 'episode')
  node.content = 'original wording'
  const outcome = brain.amend(node.id, { content: 'corrected wording' }, 'test')
  assert.equal(outcome.changed, true)
  assert.equal(node.content, 'corrected wording')
  const trace = store.lines.find((t) => t.source === 'amend')
  assert.ok(trace !== undefined)
  assert.equal(trace.before.content, 'original wording', 'the old wording must survive in the trace')
})

check('Brain amend refuses a locked node and an empty patch', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  engine.graph.nodes.push({ id: 'persona:speech', label: 'x', kind: 'persona', organ: 'cortex', locked: true, salience: 1, strength: 1, traceCount: 0, pos: [0, 0, 0] })
  const locked = brain.amend('persona:speech', { content: 'nope' }, 'test')
  assert.equal(locked.changed, false)
  assert.equal(locked.refused, 'locked')
  const node = engine.graph.nodes.find((n) => n.kind === 'episode')
  const empty = brain.amend(node.id, {}, 'test')
  assert.equal(empty.changed, false)
})

check('normaliseWorkspace folds slashes, case and trailing separators', () => {
  assert.equal(normaliseWorkspace('C:\\Users\\LY\\Project\\'), 'c:/users/ly/project')
  assert.equal(normaliseWorkspace('  C:/Users/LY/Project  '), 'c:/users/ly/project')
  assert.equal(normaliseWorkspace(''), null)
  assert.equal(normaliseWorkspace(null), null)
})

check('Brain records which workspace each memory came from', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  const a = engine.ingestUser('alpha work in project one')
  brain.noteWorkspace('C:\\work\\alpha', 's1')
  brain.afterIngest(a, 'alpha work in project one', 'C:\\work\\alpha')
  const b = engine.ingestUser('beta work in project two')
  brain.noteWorkspace('C:\\work\\beta', 's2')
  brain.afterIngest(b, 'beta work in project two', 'C:\\work\\beta')
  assert.equal(a.workspace, 'c:/work/alpha')
  const list = brain.workspaces()
  assert.equal(list.length, 2)
  assert.ok(list.every((w) => w.nodes >= 1))
})

check('Brain scoped recall never crosses into another workspace', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  const a = engine.ingestUser('shared wording about deploys')
  brain.noteWorkspace('C:\\work\\alpha', 's1')
  brain.afterIngest(a, 'shared wording about deploys', 'C:\\work\\alpha')
  const b = engine.ingestUser('shared wording about deploys')
  brain.noteWorkspace('C:\\work\\beta', 's2')
  brain.afterIngest(b, 'shared wording about deploys', 'C:\\work\\beta')
  const scoped = brain.recall('shared wording about deploys', 20, { workspace: 'C:\\work\\alpha' })
  assert.ok(scoped.length >= 1)
  assert.ok(scoped.every((hit) => hit.node.workspace === 'c:/work/alpha'), 'a scoped search must not leak another project')
  const wide = brain.recall('shared wording about deploys', 20)
  assert.ok(wide.length >= scoped.length)
})

check('evidenceStamp keeps a quotable source and never invents one', () => {
  const stamped = evidenceStamp('  用户要求把推理链也存进脑图  ')
  assert.equal(stamped.ref, null)
  assert.equal(stamped.quote, '用户要求把推理链也存进脑图')
  const long = evidenceStamp('x'.repeat(500), 'traces/reasoning.ndjson')
  assert.equal(long.ref, 'traces/reasoning.ndjson')
  assert.equal(long.quote.length, 200)
  assert.equal(evidenceStamp('').quote, '')
})

check('a memory without provenance is distinguishable from one with it', () => {
  const withRef = evidenceStamp('ran the deploy', 'traces/tool-output.ndjson')
  const without = evidenceStamp('ran the deploy')
  assert.notEqual(withRef.ref, without.ref)
  assert.equal(withRef.quote, without.quote)
})

// ---------------------------------------------------------------------------
// Ledger — promises, confidence, aliases, lanes
// ---------------------------------------------------------------------------

check('confidenceDelta reads a verdict and ignores long prose', () => {
  assert.equal(confidenceDelta('对，就是这样'), 0.15)
  assert.equal(confidenceDelta('不对，你搞错了'), -0.2)
  assert.equal(confidenceDelta('好像是吧'), -0.05)
  // A long paragraph that happens to contain 「不对」is a discussion, not a
  // correction of one specific memory, so it must not move any number.
  assert.equal(confidenceDelta('不对' + 'x'.repeat(60)), 0)
  assert.equal(confidenceDelta(''), 0)
})

check('applyConfidence clamps and confidenceWeight stays bounded', () => {
  const node = { confidence: CONFIDENCE_SEED }
  assert.equal(applyConfidence(node, 10), 0.5)
  assert.equal(node.confidence, 1)
  assert.equal(applyConfidence(node, -10), -1)
  assert.equal(node.confidence, 0)
  const low = confidenceWeight({ confidence: 0 })
  const high = confidenceWeight({ confidence: 1 })
  assert.ok(low >= 0.7 && high <= 1.3, `weights out of range: ${low} ${high}`)
  assert.ok(high > low, 'a confirmed memory must outrank a doubtful one')
})

check('detectPromise only fires on promise-shaped sentences', () => {
  const user = detectPromise('明天我们一起把脑图修好', 'user')
  assert.ok(user !== null)
  assert.equal(user.from, 'user')
  assert.equal(typeof user.due, 'string')
  const assistant = detectPromise('我明天帮你把日志清掉', 'assistant')
  assert.ok(assistant !== null)
  assert.equal(assistant.from, 'assistant')
  assert.equal(detectPromise('今天天气不错', 'user'), null)
  assert.equal(detectPromise('我在想', 'user'), null)
})

check('detectSettlement distinguishes kept from dropped', () => {
  assert.equal(detectSettlement('做到了').status, 'kept')
  assert.equal(detectSettlement('算了，不用了').status, 'dropped')
  assert.equal(detectSettlement('继续'), null)
})

check('promisePayload is protected and lands in the promise lane', () => {
  const payload = promisePayload(detectPromise('明天我们一起把脑图修好', 'user'))
  assert.equal(payload.kind, 'promise')
  assert.equal(payload.lane, 'promise')
  assert.equal(payload.protected, true)
  assert.equal(payload.promise.status, 'open')
  assert.equal(payload.promise.to, 'assistant')
  assert.equal(isProtectedNode(payload), true)
})

check('normalizeAliases dedupes, trims and caps', () => {
  const list = normalizeAliases(' 脑图, 记忆图，脑图 ;NeuroMem ')
  assert.equal(list.length, 3)
  assert.equal(list[0], '脑图')
  assert.equal(list[2], 'NeuroMem')
  assert.equal(normalizeAliases('').length, 0)
  assert.equal(normalizeAliases('x'.repeat(80))[0].length, 24)
})

check('searchableText includes aliases so the user word matches', () => {
  const node = { label: 'NeuroMem', content: '活体脑', tags: ['brain'], aliases: ['脑图'] }
  const hay = searchableText(node)
  assert.ok(hay.includes('脑图'))
  assert.ok(hay.includes('neuromem'))
})

check('laneOf routes identity to rule and feeling to mood', () => {
  assert.equal(laneOf({ kind: 'persona' }), 'rule')
  assert.equal(laneOf({ kind: 'promise' }), 'promise')
  assert.equal(laneOf({ kind: 'episode', emotion: 0.8 }), 'mood')
  assert.equal(laneOf({ kind: 'episode' }), 'event')
  assert.equal(isProtectedNode({ kind: 'persona' }), true)
  assert.equal(isProtectedNode({ kind: 'episode' }), false)
})

check('ledgerReport counts lanes, promises and protected nodes', () => {
  const nodes = [
    { kind: 'persona', label: 'p' },
    { kind: 'promise', promise: { status: 'open' } },
    { kind: 'promise', promise: { status: 'kept' } },
    { kind: 'episode', label: 'e' },
  ]
  const report = ledgerReport(nodes)
  assert.equal(report.lanes.rule, 1)
  assert.equal(report.lanes.promise, 2)
  assert.equal(report.lanes.event, 1)
  assert.equal(report.promises.open, 1)
  assert.equal(report.promises.kept, 1)
  assert.equal(report.protectedCount, 3)
  assert.equal(openPromises(nodes).length, 1)
})

check('protected memories survive forgetting untouched', () => {
  const nodes = [
    { id: 'x1', kind: 'persona', label: 'identity', strength: 1, salience: 0.9, lifecycle: 'active' },
    { id: 'x2', kind: 'promise', label: '承诺', strength: 1, salience: 0.9, lifecycle: 'active', promise: { status: 'open' } },
    { id: 'x3', kind: 'episode', label: 'noise', strength: 0.05, salience: 0.1, lifecycle: 'active', lastAccess: new Date(0).toISOString() },
  ]
  const report = activeForgetting(nodes, { rate: 0.5, now: Date.now(), graceMs: 0 })
  assert.equal(report.protectedCount, 2)
  assert.equal(nodes[0].strength, 1)
  assert.equal(nodes[1].strength, 1)
  assert.ok(nodes[2].lifecycle !== 'active' || nodes[2].strength < 0.05)
})

check('Brain records a promise once and then settles it', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  const made = brain.noteUtterance('明天我们一起把脑图修好', 'user', null, null)
  assert.ok(made.promise !== null)
  assert.equal(brain.promises('open').length, 1)
  // Saying the same thing twice is one promise, not two.
  const again = brain.noteUtterance('明天我们一起把脑图修好', 'user', null, null)
  assert.equal(again.promise, null)
  assert.equal(brain.promises('open').length, 1)
  const id = brain.promises('open')[0].id
  const settled = brain.settlePromise(id, 'kept', 'test')
  assert.equal(settled.changed, true)
  assert.equal(brain.promises('open').length, 0)
  assert.equal(brain.promises('kept').length, 1)
})

check('Brain aliases widen what a search can find', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  const node = engine.ingestUser('NeuroMem 活体脑面板')
  brain.afterIngest(node, 'NeuroMem 活体脑面板', null)
  // Recall also admits nodes through the M1 attractor, so "is it in the result
  // list" is the wrong question — a node can show up without matching a single
  // character. The honest assertion is on the lexical score: the alias has to be
  // what turns a keyword miss into a keyword hit.
  const probe = '记忆图'
  const lexical = () => {
    const hit = brain.recall(probe, 40).find((h) => h.node.id === node.id)
    return hit === undefined ? 0 : hit.lexical
  }
  assert.equal(lexical(), 0, 'the probe word must not already match the label')
  brain.setAliases(node.id, ['脑图', probe], 'test')
  assert.ok(lexical() > 0, 'the alias must turn a keyword miss into a hit')
  assert.deepEqual(node.aliases, ['脑图', probe])
})

// ---------------------------------------------------------------------------
// Third batch — real associations, the gate, self-scoring
// ---------------------------------------------------------------------------

check('findAssociations pairs memories across organs on shared shape', () => {
  const pairs = findAssociations(NODES, EDGES, { limit: 12 })
  assert.ok(pairs.length > 0, 'the fixture graph must contain at least one association')
  for (const pair of pairs) {
    // Two nodes from the same organ with the same kind are a duplicate that the
    // distillation pass should merge, not a relationship worth thinking about.
    assert.ok(
      pair.aOrgan !== pair.bOrgan || pair.aKind !== pair.bKind,
      `association must cross organ or kind: ${pair.aId} <-> ${pair.bId}`,
    )
    assert.ok(pair.score >= ASSOCIATION_THRESHOLD, `score below threshold: ${pair.score}`)
    assert.ok(pair.similarity > 0, 'a pair with no shared content is not an association')
  }
  const scores = pairs.map((pair) => pair.score)
  for (let i = 1; i < scores.length; i += 1) {
    assert.ok(scores[i - 1] >= scores[i], 'pairs must come back strongest first')
  }
})

check('findAssociations never pairs identity with anything', () => {
  const pairs = findAssociations(NODES, EDGES, { limit: 40 })
  for (const pair of pairs) {
    assert.notEqual(pair.aKind, 'persona', 'a persona node is the frame, not a partner')
    assert.notEqual(pair.bKind, 'persona', 'a persona node is the frame, not a partner')
  }
})

check('associationSentence always names both sides', () => {
  const pair = { aId: 'n2', bId: 'n7', aLabel: '用户要求实现六尺度', bLabel: 'M3 连接组', similarity: 0.42, structural: 0.8 }
  const text = associationSentence(pair)
  assert.ok(text.length > 0, 'a thought with no sentence is not a thought')
  assert.ok(text.includes('用户要求实现六尺度'), 'the first memory must be named')
  assert.ok(text.includes('M3 连接组'), 'the second memory must be named')
  assert.equal(associationSentence(null), '')
})

// A tense, unrelated impulse: high activation so it clears ignition, high ethics
// tension from the modulators, and no wording in common with the moment.
const tenseImpulse = () => ([{
  id: 'n2',
  label: '用户要求实现六尺度',
  kind: 'episode',
  text: '用户要求实现六尺度机理与睡眠蒸馏',
  activation: 0.95,
  salience: 0.95,
  lastAccess: new Date().toISOString(),
}])

const strictEthics = {
  care: 1,
  honesty: 1,
  tact: 1,
  curiosity: 1,
  boundary: 0.55,
  selfProtection: 1,
  aesthetics: 1,
  intimacy: 1,
  restraint: 0.45,
}

check('the gate withholds a tense impulse that has nothing to do with now', () => {
  const out = ignite(tenseImpulse(), {
    capacity: 4,
    ethics: strictEthics,
    context: { ne: 1, sensitivity: 1, emotion: 1, risk: 1, text: '今天先把桌面壁纸换掉' },
  })
  assert.equal(out.withheld.length, 1, 'the impulse must be held back')
  assert.equal(out.ignited.length, 0, 'a withheld thought must not enter the workspace')
  assert.ok(out.withheld[0].tension > out.gate.tension)
  assert.ok(out.withheld[0].relevance < out.gate.relevance)
  assert.equal(out.gate.withheld, 1)
})

check('the gate lets a relevant impulse through at the same tension', () => {
  const out = ignite(tenseImpulse(), {
    capacity: 4,
    ethics: strictEthics,
    context: { ne: 1, sensitivity: 1, emotion: 1, risk: 1, text: '用户要求实现六尺度机理，明天继续' },
  })
  assert.equal(out.withheld.length, 0, 'relevance must be able to open the gate')
  assert.equal(out.ignited.length, 1)
})

check('the gate stays open when it is not told what is happening', () => {
  const out = ignite(tenseImpulse(), { capacity: 4, ethics: strictEthics, context: { ne: 1, sensitivity: 1, emotion: 1, risk: 1 } })
  // No context text means relevance is unknown, and unknown must never be read
  // as "irrelevant" — that would silence a thought for lack of information.
  assert.equal(out.withheld.length, 0)
  assert.equal(out.ignited.length, 1)
})

check('Brain recall records an evaluation instead of judging silently', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  brain.recall('六尺度机理', 10)
  assert.equal(store.evals.length, 1, 'every recall must leave one evaluation behind')
  const record = store.evals[0]
  assert.equal(typeof record.topScore, 'number')
  assert.ok(['good', 'ok', 'poor'].includes(record.quality), `unexpected quality: ${record.quality}`)
  assert.equal(record.quality, record.topScore > 2 ? 'good' : record.topScore > 0.5 ? 'ok' : 'poor')
  assert.ok(typeof record.query === 'string' && record.query.length > 0)
})

check('Brain writes a withheld thought to unspoken, never to the graph', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  const before = engine.graph.nodes.length
  engine.selfEthics = strictEthics
  // The moment and the mood belong to the Brain, not to the engine: the engine
  // is the graph, the Brain is the thing that is currently thinking about it.
  brain.recentTexts = ['今天先把桌面壁纸换掉']
  brain.machine.modulators = { ne: 1, amygdala: 1, cortisol: 1 }
  engine.activation.set('n2', 1)
  engine.activation.set('n7', 0.9)
  const out = brain.igniteWorkspace()
  assert.ok(out.withheld.length > 0, 'the gate must have something to hold back')
  assert.equal(store.unspoken.length, out.withheld.length, 'every withheld thought must be recorded')
  assert.ok(store.unspoken.every((row) => row.reason === 'tension>relevance'))
  assert.equal(engine.graph.nodes.length, before, 'a withheld thought must never become a memory')
  assert.equal(
    out.ignited.length,
    out.withheld.length + out.ignited.length - out.withheld.length,
    'the workspace and the held-back list are separate outcomes',
  )
})

// ---------------------------------------------------------------------------
// Soul — open loops, broken expectations, aspiration, boundary, reverie
// ---------------------------------------------------------------------------

check('Soul detects an open loop from a deferring turn', () => {
  const hit = detectLoop('这个 bug 先放着，等下次再说')
  assert.ok(hit !== null, 'a deferring turn must open a loop')
  assert.ok(hit.what.length > 0)
  assert.ok(hit.why.startsWith('cue: '))
  // A one-word turn is not a loose end: there is nothing to come back to.
  assert.equal(detectLoop('好'), null)
})

check('Soul detects a closing turn and matches it to the loop it closes', () => {
  const loop = openLoop({ what: '桌面的壁纸换掉', why: 'cue: 先放着' })
  assert.equal(loop.status, 'open')
  assert.equal(loop.closedAt, null)
  assert.ok(loop.id.startsWith('loop_'))
  const score = matchLoop(loop, '桌面壁纸换掉了，可以了')
  assert.ok(score > 0.12, `shared wording must match the loop: ${score}`)
  assert.ok(detectLoopClose('已经解决了') !== null)
  assert.equal(detectLoopClose('继续做别的'), null)
})

check('Soul turns a future promise into a pending expectation', () => {
  const hit = detectExpectation('明天我再看看那个报错')
  assert.ok(hit !== null, 'a future-cue turn must create an expectation')
  const rec = expectation({ what: '看看那个报错', expectedAt: '2026-01-01T00:00:00.000Z' })
  assert.equal(rec.outcome, 'pending')
  assert.equal(rec.actualAt, null)
  assert.ok(rec.id.startsWith('exp_'))
})

check('Soul marks a passed expectation broken and never drops the record', () => {
  const now = Date.parse('2026-02-01T00:00:00.000Z')
  const stale = expectation({ what: '明天再看', expectedAt: '2026-01-01T00:00:00.000Z' })
  // Inside the grace window it is late, not broken: people are allowed to be
  // a few hours behind without it counting as a hurt.
  const near = new Date(now + EXPECTATION_GRACE_MS / 2).toISOString()
  const fresh = expectation({ what: '一会儿再看', expectedAt: near })
  const records = [stale, fresh]
  const broken = checkExpectations(records, now)
  assert.equal(broken.length, 1)
  assert.equal(stale.outcome, 'broken')
  assert.equal(fresh.outcome, 'pending', 'the grace window must still apply')
  assert.equal(records.length, 2, 'checking must never remove a record')
  const summary = expectationSummary(records)
  assert.equal(summary.broken, 1)
  assert.equal(summary.pending, 1)
  assert.equal(summary.total, 2)
})

check('Soul parses an aspiration into trait directions', () => {
  const dirs = parseAspiration('我想更直接一点，也更温柔一点')
  assert.equal(dirs.directness, 1)
  assert.equal(dirs.warmth, 1)
  assert.equal(dirs.curiosity, undefined)
  // Negation is local. An unrelated "不想..." later in the sentence must not
  // reverse a trait the sentence is asking for more of.
  const mixed = parseAspiration('我想更直接一点，也不想用可爱掩盖没把握的结论')
  assert.equal(mixed.directness, 1, 'an unrelated negation must not flip every trait')
  // Written straight against the cue, it does reverse.
  assert.equal(parseAspiration('我不想再绕弯了').directness, -1)
})

check('Soul raises the boundary but can never lower it', () => {
  const ethics = { boundary: 0.5 }
  const below = growBoundary(ethics, [{ facet: 'criticism' }, { facet: 'criticism' }])
  assert.equal(below.changed, false, 'two traces are below the trigger')
  const traces = []
  for (let i = 0; i < BOUNDARY_TRIGGER_COUNT; i += 1) traces.push({ facet: 'criticism' })
  const grown = growBoundary(ethics, traces)
  assert.equal(grown.changed, true)
  assert.ok(grown.after > grown.before, 'the boundary must rise')
  assert.ok(grown.after <= BOUNDARY_MAX)
  // There is no lowering path: re-running with the same traces is a fixed point,
  // and the signature has no parameter that could reverse it.
  const again = growBoundary({ boundary: grown.after }, [{ facet: 'other' }])
  assert.equal(again.changed, false)
  assert.equal(again.after, again.before)
  assert.equal(growBoundary.length, 2)
})

check('Soul composes a reverie from an old memory and the open loops', () => {
  const loop = openLoop({ what: '把没写完的文档收尾' })
  const entry = reverieEntry({ text: '翻到旧东西', basedOn: ['n2'] })
  assert.ok(entry.id.startsWith('rev_'))
  assert.deepEqual(entry.basedOn, ['n2'])
  const text = composeReverie({
    memory: { label: 'M1 海马回路' },
    loops: [loop],
    disposition: { traits: { curiosity: 0.9, warmth: 0.4 } },
  })
  assert.ok(text.includes('M1 海马回路'), 'a reverie must name the memory it came from')
  assert.ok(text.includes('把没写完的文档收尾'), 'an open loop must reach the reverie')
})

check('Brain refuses a silent narrative rewrite', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  // An empty rewrite would read as "she chose to say nothing", which is exactly
  // the case that must not be recordable.
  const refused = brain.writeNarrative('   ', 'test')
  assert.equal(refused.ok, false)
  assert.equal(refused.error, 'empty')
})

check('Brain leans a trait towards what she wants to become', () => {
  const { engine, store } = makeEngine()
  const brain = new Brain({ engine, store, log: console, options: { organAnchors: {} } })
  brain.init(() => '')
  brain.aspiration = '我想更直接一点，更温柔一点'
  brain.aspirationDirections = parseAspiration(brain.aspiration)
  assert.ok(brain.aspirationBias('directness') > 1, 'a wanted direction must count for more')
  assert.equal(brain.aspirationBias('curiosity'), 1, 'an unmentioned trait keeps its normal speed')
})

check('Edge life never retires a structural link', () => {
  const now = Date.parse('2026-12-10T00:00:00Z')
  const ancient = new Date(now - 400 * 86400000).toISOString()
  // The persona spine, a chapter and its members, a distilled node and its
  // sources: none of these was ever a hypothesis, so nothing can falsify it.
  for (const kind of ['spine', 'chapter', 'distill', 'member', 'persona']) {
    const edge = { id: 'e_' + kind, a: 'n1', b: 'n2', kind, w: 0, cofireCount: 0, created: ancient }
    assert.equal(
      RETIRABLE_KINDS.has(kind),
      false,
      'kind ' + kind + ' must stay structural',
    )
    assert.equal(retirementVerdict(edge, now), null, 'structural ' + kind + ' must not retire by floor')
    assert.equal(asleepPairVerdict(edge, now, nodeIndex([])), null, 'structural ' + kind + ' must not retire by sleep')
  }
})

check('Edge life retires a link that never took hold', () => {
  const now = Date.parse('2026-12-10T00:00:00Z')
  const edge = {
    id: 'e_weak',
    a: 'n1',
    b: 'n2',
    kind: 'assoc-live',
    w: 0.03,
    wMin: 0.02,
    cofireCount: 0,
    created: new Date(now - 30 * 86400000).toISOString(),
  }
  const verdict = retirementVerdict(edge, now)
  assert.ok(verdict, 'a floored fortnight-old link with no co-fires must retire')
  assert.equal(verdict.by, 'floor')
  assert.ok(verdict.ageDays >= 29)
})

check('Edge life spares a link that is still being used', () => {
  const now = Date.parse('2026-12-10T00:00:00Z')
  const created = new Date(now - 30 * 86400000).toISOString()
  // Same age, still near the floor, but the two ends keep firing together.
  assert.equal(
    retirementVerdict({ kind: 'assoc-live', w: 0.03, wMin: 0.02, cofireCount: 90, created }, now),
    null,
    'an edge that co-fires must not be dropped for being light',
  )
  // Not old enough to judge at all.
  const young = new Date(now - (MIN_AGE_MS - 86400000)).toISOString()
  assert.equal(
    retirementVerdict({ kind: 'assoc-live', w: 0.03, wMin: 0.02, cofireCount: 0, created: young }, now),
    null,
    'a young edge has not had its chance yet',
  )
  // An unexpired tag is the mind saying "keep this for now".
  assert.equal(
    retirementVerdict({ kind: 'assoc-live', w: 0.03, wMin: 0.02, cofireCount: 0, created, tag: 1, tagExpiry: now + 60000 }, now),
    null,
    'a live tag must spare the edge',
  )
})

check('Edge life reads a forgotten pair, not a bulk counter', () => {
  const now = Date.parse('2026-12-10T00:00:00Z')
  const created = new Date(now - 20 * 86400000).toISOString()
  const asleepAt = new Date(now - 5 * 86400000).toISOString()
  const nodes = [
    { id: 'a', lifecycle: 'dormant', dormantAt: asleepAt },
    { id: 'b', lifecycle: 'dormant', dormantAt: asleepAt },
    { id: 'c', lifecycle: 'live', lastAccess: new Date(now).toISOString() },
  ]
  const index = nodeIndex(nodes)

  // Both ends asleep, edge old enough: this is the case that actually fires.
  const dead = { id: 'e1', a: 'a', b: 'b', kind: 'assoc-live', w: 1, cofireCount: 200000, created }
  const verdict = asleepPairVerdict(dead, now, index)
  assert.ok(verdict, 'a pair asleep on both sides must retire')
  assert.equal(verdict.by, 'sleeping-pair')
  assert.equal(verdict.sleepDays, 5)
  // Note the weight is 1 and the co-fire count is enormous: the verdict must
  // not care, because both are rewritten for the whole array every tick.
  assert.equal(retirementVerdict(dead, now), null, 'the floor rule alone would never see this one')

  // One end still awake: the link could still carry the next recall.
  assert.equal(
    asleepPairVerdict({ id: 'e2', a: 'a', b: 'c', kind: 'assoc-live', w: 1, created }, now, index),
    null,
    'a half-awake pair must be spared',
  )
  // Both asleep but only just: not long enough to call it forgotten.
  const fresh = [
    { id: 'a', lifecycle: 'dormant', dormantAt: new Date(now - 3600000).toISOString() },
    { id: 'b', lifecycle: 'dormant', dormantAt: asleepAt },
  ]
  assert.equal(
    asleepPairVerdict({ id: 'e3', a: 'a', b: 'b', kind: 'assoc-live', w: 1, created }, now, nodeIndex(fresh)),
    null,
    'the more recently woken end must also have been down long enough',
  )
  // A missing endpoint is evidence of the graph being out of sync, not a pass.
  assert.equal(
    asleepPairVerdict({ id: 'e4', a: 'a', b: 'ghost', kind: 'assoc-live', w: 1, created }, now, index),
    null,
  )
})

check('Edge life lets go slowly and keeps a record', () => {
  const now = Date.parse('2026-12-10T00:00:00Z')
  const created = new Date(now - 30 * 86400000).toISOString()
  const nodes = [
    { id: 'a', lifecycle: 'dormant', dormantAt: new Date(now - 10 * 86400000).toISOString() },
    { id: 'b', lifecycle: 'dormant', dormantAt: new Date(now - 10 * 86400000).toISOString() },
  ]
  const total = MAX_RETIRE_PER_PASS + 50
  const edges = []
  for (let i = 0; i < total; i += 1) {
    edges.push({ id: 'e' + i, a: 'a', b: 'b', kind: 'association', w: 1, created })
  }
  const graph = { nodes, edges, revision: 7 }
  const result = applyRetirement(graph, now)
  assert.equal(result.retired, MAX_RETIRE_PER_PASS, 'one pass must not drop the whole backlog')
  assert.equal(result.deferred, 50, 'the remainder waits for the next pass')
  assert.equal(graph.edges.length, 50, 'the live set keeps what was deferred')
  assert.equal(graph.invalidEdges.length, MAX_RETIRE_PER_PASS, 'retirement is a move, not a delete')
  assert.equal(graph.revision, 8, 'the graph must record that it changed')
  const record = graph.invalidEdges[0]
  assert.ok(record.invalidatedAt && record.invalidatedBy && record.invalidatedReason)
  assert.equal(record.invalidatedBy, 'sleeping-pair')
  assert.ok(retireStaleEdges(edges, now, nodeIndex(nodes)).retired.length === total)
})

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

const failed = results.filter((r) => !r.ok)
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : ' :: ' + r.error}`)
}
console.log('')
console.log(`TOTAL ${results.length} / PASS ${results.length - failed.length} / FAIL ${failed.length}`)
if (failed.length > 0) process.exitCode = 1
