/**
 * Host half of @local/neuro-mem.
 *
 * Owns the living memory graph on disk (D: master, E: append-only mirror), the
 * activation-spreading engine, the seven-phase state machine and the
 * `/neuro-mem/*` HTTP surface the browser half reads.
 *
 * Everything here is local: no API keys, no network egress, no external service.
 *
 * @module @local/neuro-mem
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync, renameSync, copyFileSync, unlinkSync, statSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import zlib from 'node:zlib'
import os from 'node:os'

// 【忆质 · 伴生版】特别构建：人格 / 二次备份默认关闭，宿主主动开启才生效。
import { companionFlags } from './brain/flags.js'

// The multi-scale brain (v0.4). Every scale lives in its own module under
// ./brain so that the storage layer below never grows a second personality.
import { Brain } from './brain/index.js'
import { collapseBackfillDuplicates } from './brain/dup-collapse.js'
// Anatomical geometry lives in exactly one place. Before this import the organ
// anchors were duplicated here and in client.js, so moving a structure in one
// half silently left the other half drawing the old picture.
import { atlasSnapshot } from './brain/atlas.js'
// The tokeniser lives with the brain so a cue is split exactly the way recall
// splits a query. Without this import /detail threw a ReferenceError that the
// route's catch swallowed while still answering 200.
import { terms } from './brain/util.js'
// A credential that reaches a label is quoted back into the digest on every
// turn, so the boundary where text becomes memory is also where it must stop
// being a secret. See brain/secret-guard.js for the patterns and the reasoning.
// The forgetting pass lives with the other memory-scale modules; it was
// written in v0.4 and never called, so nothing ever actually let go.
// Thinking about a memory is a recall of it, and a recall that leaves the
// memory exactly as cold as it found it was never really a recall.
// Salience and recency cannot fix a hot list where eight rows are the same
// conversation replayed from different turns: all eight genuinely are salient
// and recent. What was missing is a cap on how many seats one line of thought
// may hold.

/** Cordis plugin name. */
export const name = 'neuro-mem-companion'

/** The browser carrier is the only hard dependency. */
export const inject = ['webServer']

// Extracted modules (refactor batch 1). Tuning constants, file helpers,
// the placement cluster and the Store / Engine classes moved out so
// index.js only wires the HTTP routes and the apply() entry point.
import { Store, readTextFile, SCENE_PAGE_NODES, SCENE_PAGE_EDGES } from './brain/store.js'
import { Engine, ORGAN_ANCHORS } from './brain/engine.js'
import { blockText, blockReasoning, nowIso } from './brain/util.js'
import { scatter, structureOf } from './brain/atlas.js'

// ---------------------------------------------------------------------------
// Seeding from the four core memory files
// ---------------------------------------------------------------------------

// 【忆质 · 伴生版】默认不带任何核心记忆候选路径：每位宿主的长时记忆都在
// 自己机器上，位置各不相同。宿主可以在 cordis.patch.yml 里配置
// `coreMemoryFiles: [['C:\\...\\SESSION_LOG.md', '（同一文件在另一系统里的等价路径）'], ...]`
// 来接入自己的日志文件；未配置时 seedFromCoreMemory 不会收获任何内容。
const CORE_FILES = []

/** Read `## 【...】` section headings out of the core memory Markdown files. */
function harvestCoreMemory(extra = []) {
  const episodes = []
  for (const candidates of [...CORE_FILES, ...extra]) {
    const paths = Array.isArray(candidates) ? candidates : [candidates]
    let text = ''
    let source = ''
    for (const path of paths) {
      text = readTextFile(path)
      if (text !== '') {
        source = path
        break
      }
    }
    if (text === '') continue
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      if (!line.startsWith('## ')) continue
      const label = line.slice(3).trim()
      if (label === '') continue
      // Grab the first substantive line of the section as its gist.
      let gist = ''
      for (let j = i + 1; j < Math.min(i + 40, lines.length); j += 1) {
        const candidate = lines[j].trim()
        if (candidate !== '' && !candidate.startsWith('#') && !candidate.startsWith('---')) {
          gist = candidate.slice(0, 400)
          break
        }
      }
      episodes.push({ label: label.slice(0, 160), gist, source })
    }
  }
  return episodes
}

function seedGraph(engine, flags) {
  if (engine.graph.nodes.length > 0) return 0
  const harvested = flags.harvest ? harvestCoreMemory(flags.files ?? []) : []

  // 【忆质 · 伴生版】不种任何写死的人格脊柱。原版在这里硬编码了作者的人格
  // 五条人格，但伴生版是给任意宿主用的：宿主开启人格开关后，由
  // brain.loadPersona 读宿主自己的 AGENTS.md 建人格节点（没有文件则用
  // 通用兜底面）。写死任何人名都会和单源锁定冲突，所以这里永远是空数组。
  const persona = []
  const personaNodes = persona.map(([label, organ, content]) => {
    const node = engine.addNode({ label, organ, kind: 'persona', content, tags: ['persona'] })
    node.salience = 0.95
    node.stability = 3
    return node
  })
  for (let i = 1; i < personaNodes.length; i += 1) {
    engine.link(personaNodes[0].id, personaNodes[i].id, 0.8, 'persona-spine')
  }

  let added = 0
  for (const item of harvested.slice(0, 800)) {
    const node = engine.addNode({
      label: item.label,
      organ: 'hippocampus',
      kind: 'episode',
      content: item.gist,
      tags: ['core-memory'],
    })
    if (node === null) break
    added += 1
    // Temporal adjacency inside a file is a real association, not decoration.
    const previous = engine.graph.nodes[engine.graph.nodes.length - 2]
    if (previous !== undefined && previous.kind === 'episode') {
      engine.link(previous.id, node.id, 0.35, 'temporal')
    }
    if (added % 7 === 0 && personaNodes.length > 0) {
      engine.link(personaNodes[0].id, node.id, 0.2, 'persona-gist')
    }
  }

  engine.store.saveGraph(engine.graph)
  return added + personaNodes.length
}

// ---------------------------------------------------------------------------
// HTTP surface
// ---------------------------------------------------------------------------

const MAX_BODY_BYTES = 8 * 1024 * 1024

function sendJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function fail(res, status, code, message) {
  sendJson(res, status, { ok: false, error: { code, ...(message === undefined ? {} : { message }) } })
}

function readJson(req, cap = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > cap) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (raw.trim() === '') return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

function isSameOrigin(req) {
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin === '') return true
  const host = req.headers.host
  if (typeof host !== 'string' || host === '') return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}


function createRoutes({ engine, ctx, brain }) {
  const log = ctx.logger ?? console
  return async function handle(req, res) {
    let pathname
    try {
      pathname = new URL(req.url, 'http://127.0.0.1').pathname
    } catch {
      return fail(res, 400, 'bad-url')
    }
    const route = pathname.replace(/^\/neuro-mem-companion/, '') || '/'
    const method = req.method ?? 'GET'

    try {
      // ------------------------------------------------------------------
      // 【忆质 · 伴生版】宿主开关。人格 / 二次备份默认关闭，宿主在这里
      // 手动开启后，相关功能页才会在面板显示（要求 1、3、5）。
      // ------------------------------------------------------------------
      if (method === 'GET' && route === '/flags') {
        return sendJson(res, 200, { ok: true, flags: { persona: engine.flags.persona, mirror: engine.flags.mirror } })
      }

      if (method === 'POST' && route === '/flags') {
        if (!isSameOrigin(req)) return fail(res, 403, 'cross-origin')
        const body = await readJson(req)
        const applied = {}
        if (typeof body?.persona === 'boolean' && body.persona !== engine.flags.persona) {
          engine.flags.set('persona', body.persona)
          applied.persona = engine.flags.persona
          if (engine.flags.persona) {
            // 开启人格：加载宿主的 AGENTS.md 建 persona 节点，并恢复真实道德读数。
            try {
              if (brain !== undefined && brain !== null && typeof brain.loadPersona === 'function') {
                brain.loadPersona(brain.readTextFile)
              }
            } catch (error) {
              log.warn?.(`neuro-mem: persona enable failed: ${error?.message ?? error}`)
            }
            engine.selfEthics = engine.loadEthics()
          } else {
            // 关闭人格：回到冻结的中立道德，一切以宿主当轮要求为主旨。
            engine.selfEthics = engine.neutralEthics()
          }
        }
        if (typeof body?.mirror === 'boolean' && body.mirror !== engine.flags.mirror) {
          engine.flags.set('mirror', body.mirror)
          applied.mirror = engine.flags.mirror
          engine.store.mirrorRoot = engine.flags.mirror ? join(os.homedir(), 'NeuroMemBackup') : null
          if (engine.flags.mirror) {
            // 开启备份的当次立即全量刷一遍，而不是等下一个写盘节拍。
            engine.store.flushGraph(true)
          }
        }
        return sendJson(res, 200, { ok: true, flags: { persona: engine.flags.persona, mirror: engine.flags.mirror }, applied })
      }

      if (method === 'GET' && (route === '/' || route === '/state')) {
        // No engine.step() here. The panel polls /state twice a second, and
        // stepping per request made the activation field advance at whatever
        // rate the browser happened to poll — two clocks fighting over one
        // brain. The heartbeat interval below is the only clock now.
        const url = new URL(req.url, 'http://127.0.0.1')
        const since = url.searchParams.get('since')
        if (since !== null) {
          // A poll that already holds a revision never receives the full scene.
          // The answer is either "nothing moved" or "I am stale, come back for a
          // full refresh when it is cheap" — paying 3.5 MB per poll was what the
          // panel experienced as a dropped connection.
          return sendJson(res, 200, { ok: true, ...engine.lightDelta(Number(since)) })
        }
        return sendJson(res, 200, { ok: true, ...engine.snapshot() })
      }

      if (method === 'GET' && route === '/scene') {
        // The full scene is three and a half megabytes: too much for one poll
        // to hand to a browser that is also drawing sixty frames a second.
        // It is served in slices instead, and the Client stitches them back
        // together before it uploads a single vertex.
        const sceneUrl = new URL(req.url, 'http://127.0.0.1')
        const scenePart = sceneUrl.searchParams.get('part') ?? 'meta'
        const offset = Math.max(0, Number(sceneUrl.searchParams.get('offset') ?? 0) || 0)
        const wantLimit = Number(sceneUrl.searchParams.get('limit') ?? 0) || 0
        const scene = engine.sceneSource()

        if (scenePart === 'meta') {
          return sendJson(res, 200, {
            ok: true,
            part: 'meta',
            revision: scene.revision,
            savedAt: scene.savedAt,
            phase: scene.phase,
            neuromodulators: scene.neuromodulators,
            organs: scene.organs,
            self: scene.self,
            stats: scene.stats,
            feed: scene.feed,
            thoughts: scene.thoughts,
            pulses: scene.pulses,
            ingested: scene.ingested,
            counts: scene.counts,
            pageSize: { nodes: SCENE_PAGE_NODES, edges: SCENE_PAGE_EDGES },
          })
        }

        if (scenePart === 'nodes' || scenePart === 'edges') {
          const source = scenePart === 'nodes' ? scene.nodes : scene.edges
          const cap = scenePart === 'nodes' ? SCENE_PAGE_NODES : SCENE_PAGE_EDGES
          const limit = Math.min(wantLimit > 0 ? wantLimit : cap, cap)
          const slice = source.slice(offset, offset + limit)
          const next = offset + slice.length
          return sendJson(res, 200, {
            ok: true,
            part: scenePart,
            revision: scene.revision,
            offset,
            limit,
            total: source.length,
            next: next < source.length ? next : null,
            items: slice,
          })
        }

        return fail(res, 400, 'bad-scene-part')
      }

      if (method === 'GET' && route === '/atlas') {
        // Static geometry: versioned so the Client can cache it for the life of
        // the page instead of re-fetching on every poll.
        const snapshot = atlasSnapshot()
        res.setHeader('cache-control', 'no-cache')
        return sendJson(res, 200, { ok: true, ...snapshot })
      }

      if (method === 'GET' && route === '/digest') {
        return sendJson(res, 200, { ok: true, digest: engine.liveDigest() })
      }


      if (method === 'GET' && route === '/live') {
        return sendJson(res, 200, {
          ok: true,
          feed: engine.feed.slice(-80),
          thoughts: engine.thoughts.slice(-120),
          ingested: engine.ingested,
        })
      }

      if (method === 'GET' && route === '/pulses') {
        return sendJson(res, 200, { ok: true, pulses: engine.pulses.slice(-160), phase: engine.phase })
      }

      if (method === 'GET' && route === '/search') {
        const params = new URL(req.url, 'http://127.0.0.1').searchParams
        const query = params.get('q') ?? ''
        const scope = params.get('workspace')
        // `structure:<id>` narrows a search to one anatomical structure, so
        // a question about the hippocampus does not have to be answered by
        // reading the whole brain. The prefix is stripped before recall so
        // the remaining words still drive relevance.
        let structure = null
        let text = query
        const structureMatch = /^\s*structure\s*:\s*([A-Za-z0-9_-]+)\s*(.*)$/.exec(query)
        if (structureMatch !== null) {
          structure = structureMatch[1]
          text = structureMatch[2]
        }
        // Prefer the brain: it adds the attractor and hub terms, and it writes
        // the reconsolidation trace. The raw engine scan stays as a fallback so
        // a broken scale can never make search itself unavailable.
        let hits = []
        if (brain !== null && brain !== undefined) {
          try {
            hits = brain.recall(text.trim() === '' ? structure : text, 20, scope === null ? {} : { workspace: scope })
          } catch (failure) {
            log.warn?.('[neuro-mem] brain recall failed, falling back: ' + (failure && failure.message ? failure.message : String(failure)))
            hits = engine.recall(query)
          }
        } else {
          hits = engine.recall(text.trim() === '' ? structure : text)
        }
        if (structure !== null) {
          // A structure search that carries no words should still list what
          // lives there, otherwise the syntax only works when it is not
          // needed.
          const prefix = structure.toLowerCase()
          const structureOfNode = (node) => String(node.structure ?? structureOf(node.id, node.organ)).toLowerCase()
          const matches = (node) => structureOfNode(node).startsWith(prefix)
          if (text.trim() === '') {
            hits = engine.graph.nodes.filter(matches).slice(0, 40).map((node) => ({ node, score: 1 }))
          } else {
            hits = hits.filter((hit) => matches(hit.node))
          }
        }
        for (const hit of hits) engine.activation.set(hit.node.id, 0.9)
        return sendJson(res, 200, {
          ok: true,
          query,
          hits: hits.map((h) => ({
            id: h.node.id,
            label: h.node.label,
            score: h.score,
            lexical: h.lexical ?? null,
            attractor: h.attractor ?? null,
            hub: h.hub ?? null,
            clusterSize: h.clusterSize ?? 1,
            organ: h.node.organ,
            kind: h.node.kind,
            // The panel used to receive only a label, so a reasoning or tool
            // output hit looked identical to any other node and could not be
            // read without a second request.
            snippet: String(h.node.content ?? '').slice(0, 240),
            // The lane travels with the hit so the panel can filter by kind
            // without a second request per node.
            lane: h.node.lane ?? null,
            confidence: typeof h.node.confidence === 'number' ? h.node.confidence : null,
            detailRef: h.node.detailRef ?? null,
            detailLen: h.node.detailLen ?? null,
            structure: h.node.structure ?? structureOf(h.node.id, h.node.organ),
          })),
        })
      }

      if (method === 'GET' && route === '/detail') {
        const id = new URL(req.url, 'http://127.0.0.1').searchParams.get('id') ?? ''
        const node = engine.graph.nodes.find((n) => n.id === id)
        if (node === undefined) return fail(res, 404, 'not-found')
        // Use-it-or-lose-it: opening a memory is positive feedback — the node
        // gains a little salience and the last query's terms wire to it.
        try {
          // The brain is handed to this route factory directly; engine.brain is
          // not part of the engine contract, so reading it silently did nothing.
          const brainRef = brain ?? null
          if (brainRef !== null && brainRef !== undefined && typeof brainRef.noteDetailFeedback === 'function') {
            const cue = new URL(req.url, 'http://127.0.0.1').searchParams.get('q') ?? ''
            brainRef.noteDetailFeedback(id, terms(cue))
          }
        } catch (failure) {
          log.warn?.('[neuro-mem] detail feedback failed: ' + (failure?.message ?? failure))
        }
        // Nodes keep a trimmed copy so graph.json stays small and the scene
        // stays readable; the untrimmed text lives in an ndjson beside the
        // graph. Trimming the node must never mean losing what was there.
        const ref = node.detailRef ?? null
        if (ref === null) {
          // The quote is the sentence this memory came from. Without it the
          // panel can only show a conclusion and the user has no way to
          // check whether the conclusion matches what was actually said.
          return sendJson(res, 200, {
            ok: true,
            id,
            kind: node.kind,
            content: node.content ?? '',
            trimmed: false,
            evidence: node.evidence ?? null,
          })
        }
        const path = join(engine.store.dataRoot, ref)
        const lines = engine.store.readLines(path, 4000)
        let full = ''
        for (const line of lines) {
          try {
            const record = JSON.parse(line)
            if (record.node === id) {
              full = String(record.text ?? '')
              break
            }
          } catch (error) {
            // A half-written tail must not hide every earlier record.
          }
        }
        return sendJson(res, 200, {
          ok: true,
          id,
          kind: node.kind,
          ref,
          length: node.detailLen ?? full.length,
          trimmed: false,
          content: full === '' ? node.content ?? '' : full,
          evidence: node.evidence ?? null,
        })
      }

      if (method === 'GET' && route === '/node') {
        const id = new URL(req.url, 'http://127.0.0.1').searchParams.get('id') ?? ''
        const node = engine.graph.nodes.find((n) => n.id === id)
        if (node === undefined) return fail(res, 404, 'not-found')
        const edges = engine.graph.edges.filter((e) => e.a === id || e.b === id)
        const traces = engine.store
          .readLines(engine.store.tracePath)
          .filter((t) => t.node === id)
          .slice(-60)
        return sendJson(res, 200, { ok: true, node, edges, traces })
      }

      if (method === 'POST' && route === '/mutate') {
        if (!isSameOrigin(req)) return fail(res, 403, 'cross-origin')
        const body = await readJson(req)
        if (typeof body.id !== 'string') return fail(res, 400, 'missing-id')
        const patch = body.patch !== null && typeof body.patch === 'object' ? body.patch : {}
        const allowed = ['label', 'content', 'organ', 'salience', 'tags']
        const clean = {}
        for (const key of allowed) {
          if (key in patch) clean[key] = patch[key]
        }
        const trace = engine.mutate(body.id, clean, body.cue ?? 'manual-edit')
        if (trace === null) return fail(res, 404, 'not-found')
        return sendJson(res, 200, { ok: true, trace })
      }

      if (method === 'POST' && route === '/phase') {
        if (!isSameOrigin(req)) return fail(res, 403, 'cross-origin')
        const body = await readJson(req)
        const phase = engine.setPhase(String(body.phase ?? ''))
        engine.applyPhaseModulation(Date.now(), true)
        return sendJson(res, 200, { ok: true, phase, neuromodulators: engine.neuromodulators })
      }

      if (method === 'POST' && route === '/ethics') {
        if (!isSameOrigin(req)) return fail(res, 403, 'cross-origin')
        const body = await readJson(req)
        // 【忆质 · 伴生版】道德浮动跟随人格开关：关闭时向量冻结在中立值，
        // 一律拒写，避免任何一方把道德姿态写进宿主没同意过的状态（要求 4）。
        if (engine.flags.persona !== true) {
          return sendJson(res, 409, { ok: false, error: 'ethics-frozen', ethics: engine.selfEthics })
        }
        const next = { ...engine.selfEthics, ...(body.values ?? {}), updatedAt: nowIso() }
        engine.selfEthics = next
        engine.store.appendEthics(next)
        return sendJson(res, 200, { ok: true, ethics: next })
      }

      if (method === 'POST' && route === '/thought') {
        if (!isSameOrigin(req)) return fail(res, 403, 'cross-origin')
        const body = await readJson(req)
        const record = { id: `th_${randomUUID().slice(0, 8)}`, text: String(body.text ?? ''), at: nowIso() }
        engine.store.appendThought(record)
        return sendJson(res, 200, { ok: true, thought: record })
      }

      if (method === 'GET' && route === '/thoughts') {
        return sendJson(res, 200, { ok: true, thoughts: engine.thoughts.slice(-600) })
      }

      // Force one DMN thought right now — used by the client's "想一下" button.
      // What the gate held back. These thoughts never reached the feed, so this
      // is the only place they can be read — the point of a gate is that it is
      // recorded, not that it is invisible.
      if (method === 'GET' && route === '/unspoken') {
        const rows = engine.store.readLines(engine.store.unspokenPath, 200)
        return sendJson(res, 200, { ok: true, unspoken: rows.slice().reverse() })
      }

      // How well recall has actually been answering.
      // The soul surface. Read-only: growth happens in the brain, not in a POST,
      // so nothing here can be used to manufacture a feeling from outside.
      if (method === 'GET' && route === '/loops') {
        return sendJson(res, 200, { ok: true, loops: brain?.loops ?? [], open: brain?.openLoops?.() ?? [] })
      }

      if (method === 'GET' && route === '/expectations') {
        return sendJson(res, 200, { ok: true, expectations: brain?.expectations ?? [], summary: brain?.expectationStats?.() ?? null })
      }

      if (method === 'GET' && route === '/reverie') {
        return sendJson(res, 200, { ok: true, reveries: brain?.reveries ?? [], count: (brain?.reveries ?? []).length })
      }

      if (method === 'GET' && route === '/soul') {
        return sendJson(res, 200, { ok: true, soul: brain?.soulReport?.() ?? null })
      }

      if (method === 'GET' && route === '/eval') {
        const rows = engine.store.readLines(engine.store.evalPath, 200)
        const tail = rows.slice(-50)
        const quality = { good: 0, ok: 0, poor: 0 }
        let sum = 0
        for (const row of tail) {
          if (quality[row.quality] !== undefined) quality[row.quality] += 1
          sum += Number(row.topScore ?? 0)
        }
        return sendJson(res, 200, {
          ok: true,
          count: rows.length,
          quality,
          meanTopScore: tail.length === 0 ? 0 : Math.round((sum / tail.length) * 1000) / 1000,
          evals: tail.slice().reverse(),
        })
      }

      if (method === 'POST' && route === '/think') {
        if (!isSameOrigin(req)) return fail(res, 403, 'cross-origin')
        const thought = engine.spawnThought()
        return sendJson(res, 200, { ok: true, thought })
      }

      if (method === 'POST' && route === '/backfill') {
        if (!isSameOrigin(req)) return fail(res, 403, 'cross-origin')
        const body = await readJson(req)
        const zlib = await import('node:zlib')
        const fs = await import('node:fs')
        const os = await import('node:os')
        const root = String(body.root ?? join(os.homedir(), '.dsh', 'sessions'))
        const limit = Number(body.limit ?? 200)
        const report = engine.backfill(root, zlib, fs, { limit })
        return sendJson(res, 200, { ok: report.ok !== false, root, ...report })
      }

      if (method === 'GET' && route === '/capabilities') {
        const zlib = await import('node:zlib')
        const os = await import('node:os')
        return sendJson(res, 200, {
          ok: true,
          node: process.versions.node,
          electron: process.versions.electron ?? null,
          zstdDecompressSync: typeof zlib.zstdDecompressSync,
          homedir: os.homedir(),
        })
      }
      if (method === 'GET' && route === '/health') {
        return sendJson(res, 200, {
          ok: true,
          phase: engine.phase,
          ingested: engine.ingested,
          counts: { nodes: engine.graph.nodes.length, edges: engine.graph.edges.length },
        })
      }

      // -----------------------------------------------------------------
      // Multi-scale surface (v0.4). Read-only except where noted.
      // -----------------------------------------------------------------
      if (method === 'GET' && route === '/status') {
        if (brain === undefined || brain === null) return fail(res, 503, 'brain-offline')
        return sendJson(res, 200, { ok: true, ...brain.status() })
      }

      if (method === 'GET' && route === '/reconsolidation') {
        if (brain === undefined || brain === null) return fail(res, 503, 'brain-offline')
        const url = new URL(req.url, 'http://127.0.0.1')
        const nodeId = url.searchParams.get('node')
        const rows = engine.store.readLines(engine.store.tracePath, 400)
        const traces = nodeId === null ? rows.slice(-400) : rows.filter((t) => t.node === nodeId).slice(-400)
        return sendJson(res, 200, { ok: true, traces, stats: brain.traceSummary() })
      }

      if (method === 'GET' && route === '/persona') {
        if (brain === undefined || brain === null) return fail(res, 503, 'brain-offline')
        const nodes = engine.graph.nodes.filter((n) => n.kind === 'persona')
        return sendJson(res, 200, {
          ok: true,
          source: brain.personaSource,
          loaded: brain.personaLoaded,
          facets: nodes.map((n) => ({
            id: n.id,
            label: n.label,
            organ: n.organ,
            salience: n.salience,
            locked: n.locked === true,
            content: String(n.content ?? '').slice(0, 400),
          })),
        })
      }

      if (method === 'GET' && route === '/self') {
        if (brain === undefined || brain === null) return fail(res, 503, 'brain-offline')
        const { self, narrative } = brain.refreshSelfModel()
        return sendJson(res, 200, { ok: true, self, narrative })
      }

      if (method === 'GET' && route === '/scales') {
        if (brain === undefined || brain === null) return fail(res, 503, 'brain-offline')
        const status = brain.status()
        return sendJson(res, 200, {
          ok: true,
          phase: status.phase,
          m0: status.m0,
          m2: status.m2,
          m3: status.m3,
          criticality: status.criticality,
          m5: status.m5,
          forgetting: status.forgetting,
          persona: status.persona,
          workspace: brain.workspace,
          hyperedges: brain.hyperedges.slice(-400).map((h) => ({
            id: h.id,
            episode: h.episodeId,
            members: h.members.length,
            weight: h.weight,
            replayedAt: h.replayedAt ?? null,
          })),
        })
      }

      // Force one consolidation pass right now (used by the client's sleep button).
      // Retire learned edges that no longer carry weight. Reversible by design:
      // retired edges are archived in graph.invalidEdges with a timestamp and a
      // reason, so "did this ever connect?" stays answerable.
      if (method === 'POST' && route === '/edges/retire') {
        if (!isSameOrigin(req)) return fail(res, 403, 'cross-origin')
        const report = engine._retireStaleEdges?.() ?? { retired: 0, kept: 0 }
        engine.lastEdgeRetire = { ...report, at: new Date().toISOString() }
        if (report.retired > 0) engine.store.saveGraph(engine.graph)
        return sendJson(res, 200, {
          ok: true,
          ...report,
          liveEdges: engine.graph.edges.length,
          archivedEdges: Array.isArray(engine.graph.invalidEdges) ? engine.graph.invalidEdges.length : 0,
        })
      }

      // Remove credentials that already reached the graph. `?dry=1` reports the
      // plan only; the load path runs the same pass, this route exists so the
      // result can be inspected without a restart.
      if (method === 'POST' && route === '/guard/redact') {
        if (!isSameOrigin(req)) return fail(res, 403, 'cross-origin')
        const dry = new URL(req.url ?? '/', 'http://x').searchParams.get('dry') === '1'
        const report = engine.redactSecretsInGraph({ dry })
        return sendJson(res, 200, { ok: true, ...report, nodes: engine.graph.nodes.length })
      }

      // Fold history-backfill duplicates into the live turn that carries the
      // same words. `?dry=1` reports the plan without touching the graph.
      if (method === 'POST' && route === '/dups/collapse') {
        if (!isSameOrigin(req)) return fail(res, 403, 'cross-origin')
        const dry = new URL(req.url ?? '/', 'http://x').searchParams.get('dry') === '1'
        const report = collapseBackfillDuplicates(engine.graph, { dry })
        engine.lastDupCollapse = { ...report, at: new Date().toISOString() }
        if (!dry && report.found > 0) engine.store.saveGraph(engine.graph)
        return sendJson(res, 200, { ok: true, ...report, nodes: engine.graph.nodes.length })
      }

      if (method === 'POST' && route === '/distill') {
        if (!isSameOrigin(req)) return fail(res, 403, 'cross-origin')
        if (brain === undefined || brain === null) return fail(res, 503, 'brain-offline')
        const report = brain.runSleepCycle()
        return sendJson(res, 200, { ok: true, ...report })
      }

      // Wake one memory by hand. Reversible: it only raises strength and
      // records a trace, the node was never deleted in the first place.
      if (method === 'POST' && route === '/wake') {
        if (!isSameOrigin(req)) return fail(res, 403, 'cross-origin')
        if (brain === undefined || brain === null) return fail(res, 503, 'brain-offline')
        const body = await readJson(req)
        const outcome = brain.wake(String(body.id ?? ''), String(body.reason ?? 'manual'))
        if (outcome === null) return fail(res, 404, 'unknown-node')
        return sendJson(res, 200, {
          ok: outcome.changed === true,
          changed: outcome.changed === true,
          lifecycle: outcome.node.lifecycle ?? 'active',
          strength: outcome.node.strength ?? null,
          wakeCount: Number(outcome.node.wakeCount ?? 0),
          label: outcome.node.label ?? '',
        })
      }

      // Put one memory to sleep by hand. Refuses persona and skill nodes.
      if (method === 'POST' && route === '/dormant') {
        if (!isSameOrigin(req)) return fail(res, 403, 'cross-origin')
        if (brain === undefined || brain === null) return fail(res, 503, 'brain-offline')
        const body = await readJson(req)
        const outcome = brain.dormant(String(body.id ?? ''), String(body.reason ?? 'manual'))
        if (outcome === null) return fail(res, 404, 'unknown-node')
        if (outcome.changed !== true) return fail(res, 409, outcome.refused ?? 'no-change')
        return sendJson(res, 200, { ok: true, lifecycle: outcome.node.lifecycle ?? 'dormant', label: outcome.node.label ?? '' })
      }

      // Let one memory fade on purpose. The soft counterpart of /dormant.
      if (method === 'POST' && route === '/settle') {
        if (!isSameOrigin(req)) return fail(res, 403, 'cross-origin')
        if (brain === undefined || brain === null) return fail(res, 503, 'brain-offline')
        const body = await readJson(req)
        const outcome = brain.settle(String(body.id ?? ''), Number(body.amount ?? 0.25), String(body.reason ?? 'manual'))
        if (outcome === null) return fail(res, 404, 'unknown-node')
        if (outcome.changed !== true) return fail(res, 409, outcome.refused ?? 'no-change')
        return sendJson(res, 200, {
          ok: true,
          salience: outcome.node.salience ?? null,
          strength: outcome.node.strength ?? null,
          lifecycle: outcome.node.lifecycle ?? 'active',
          label: outcome.node.label ?? '',
        })
      }

      // Go back to one memory on purpose. Strongest evidence that it still matters.
      if (method === 'POST' && route === '/revisit') {
        if (!isSameOrigin(req)) return fail(res, 403, 'cross-origin')
        if (brain === undefined || brain === null) return fail(res, 503, 'brain-offline')
        const body = await readJson(req)
        const outcome = brain.revisit(String(body.id ?? ''), String(body.reason ?? 'manual'))
        if (outcome === null) return fail(res, 404, 'unknown-node')
        return sendJson(res, 200, {
          ok: outcome.changed === true,
          lifecycle: outcome.node.lifecycle ?? 'active',
          salience: outcome.node.salience ?? null,
          traceCount: Number(outcome.node.traceCount ?? 0),
          label: outcome.node.label ?? '',
        })
      }

      // Rewrite the wording of one memory. Always leaves a before/after trace.
      if (method === 'POST' && route === '/amend') {
        if (!isSameOrigin(req)) return fail(res, 403, 'cross-origin')
        if (brain === undefined || brain === null) return fail(res, 503, 'brain-offline')
        const body = await readJson(req)
        const patch = {}
        for (const field of ['label', 'content', 'organ', 'salience', 'tags']) {
          if (body[field] !== undefined) patch[field] = body[field]
        }
        const outcome = brain.amend(String(body.id ?? ''), patch, String(body.reason ?? 'manual'))
        if (outcome === null) return fail(res, 404, 'unknown-node')
        if (outcome.changed !== true) return fail(res, 409, outcome.refused ?? 'no-change')
        return sendJson(res, 200, {
          ok: true,
          fields: Object.keys(outcome.after ?? {}),
          label: outcome.node.label ?? '',
        })
      }

      // What has been promised and not yet kept. The whole point of a promise
      // is that it outlives the conversation that made it, so it gets a route
      // the panel can read without knowing anything about the graph.
      if (method === 'GET' && route === '/promises') {
        if (brain === undefined || brain === null) return fail(res, 503, 'brain-offline')
        const wanted = new URL(req.url, 'http://127.0.0.1').searchParams.get('status') ?? 'open'
        const open = brain.promises(wanted)
        const report = brain.ledger()
        return sendJson(res, 200, {
          ok: true,
          status: wanted,
          promises: open,
          counts: report.promises,
        })
      }

      // The four lanes plus how much is protected and how much is shaky.
      if (method === 'GET' && route === '/ledger') {
        if (brain === undefined || brain === null) return fail(res, 503, 'brain-offline')
        return sendJson(res, 200, { ok: true, ledger: brain.ledger() })
      }

      // Mark one promise kept or dropped by hand: the user is the authority on
      // whether something was actually done.
      if (method === 'POST' && route === '/promise') {
        if (!isSameOrigin(req)) return fail(res, 403, 'cross-origin')
        if (brain === undefined || brain === null) return fail(res, 503, 'brain-offline')
        const body = await readJson(req)
        const outcome = brain.settlePromise(String(body.id ?? ''), String(body.status ?? 'kept'), String(body.cue ?? 'manual'))
        if (outcome === null) return fail(res, 404, 'unknown-node')
        if (outcome.changed !== true) return fail(res, 409, outcome.refused ?? 'no-change')
        return sendJson(res, 200, {
          ok: true,
          status: outcome.node.promise?.status ?? null,
          label: outcome.node.label ?? '',
        })
      }

      // Give one memory another name. Aliases are what the user actually types,
      // so this is the cheapest way to make an existing memory findable again.
      if (method === 'GET' && route === '/aliases') {
        if (brain === undefined || brain === null) return fail(res, 503, 'brain-offline')
        const id = new URL(req.url, 'http://127.0.0.1').searchParams.get('id') ?? ''
        const node = brain.engine.graph.nodes.find((n) => n.id === id)
        if (node === undefined) return fail(res, 404, 'unknown-node')
        return sendJson(res, 200, {
          ok: true,
          id,
          label: node.label ?? '',
          aliases: Array.isArray(node.aliases) ? node.aliases : [],
        })
      }

      if (method === 'POST' && route === '/aliases') {
        if (!isSameOrigin(req)) return fail(res, 403, 'cross-origin')
        if (brain === undefined || brain === null) return fail(res, 503, 'brain-offline')
        const body = await readJson(req)
        const outcome = brain.setAliases(String(body.id ?? ''), body.aliases ?? body.alias ?? [], String(body.reason ?? 'manual'))
        if (outcome === null) return fail(res, 404, 'unknown-node')
        if (outcome.changed !== true) return fail(res, 409, outcome.refused ?? 'no-change')
        return sendJson(res, 200, {
          ok: true,
          aliases: Array.isArray(outcome.node.aliases) ? outcome.node.aliases : [],
        })
      }

      // The mutable temperament layer, as a readable file plus recent growth.
      if (method === 'GET' && route === '/disposition') {
        if (brain === undefined || brain === null) return fail(res, 503, 'brain-offline')
        const status = brain.status()
        return sendJson(res, 200, {
          ok: true,
          disposition: status.disposition ?? null,
          recent: Array.isArray(brain.growth) ? brain.growth.slice(-200) : [],
          // The live coupling factors: how far each trait actually bends recall,
          // reconsolidation, salience and encoding right now.
          coupling: typeof brain.couplingReport === 'function' ? brain.couplingReport() : null,
        })
      }

      // One brain, many folders: which projects have spoken to it.
      if (method === 'GET' && route === '/workspaces') {
        if (brain === undefined || brain === null) return fail(res, 503, 'brain-offline')
        return sendJson(res, 200, {
          ok: true,
          current: brain.currentWorkspaceKey(),
          workspaces: brain.workspaces(),
        })
      }

      // Force the reconsolidation of one node with an explicit cue.
      if (method === 'POST' && route === '/reconsolidate') {
        if (!isSameOrigin(req)) return fail(res, 403, 'cross-origin')
        if (brain === undefined || brain === null) return fail(res, 503, 'brain-offline')
        const body = await readJson(req)
        const node = engine.graph.nodes.find((n) => n.id === String(body.id ?? ''))
        if (node === undefined) return fail(res, 404, 'not-found')
        const trace = brain.reconsolidateRecall(node, String(body.cue ?? ''), Number(body.overlap ?? 0.8))
        if (trace === null) return fail(res, 409, 'no-change')
        engine.store.saveGraph(engine.graph)
        return sendJson(res, 200, { ok: true, trace })
      }


      if (method === 'GET' && route === '/diag') {
        const out = { ok: true, packageName: '@local/neuro-mem', clientPath: null, entryCount: 0, matches: [], names: [], error: null }
        try {
          const clientModules = ctx?.get?.('clientModules')
          if (!clientModules) {
            out.error = 'clientModules service unavailable'
          } else {
            if (typeof clientModules.clientPath === 'function') {
              out.clientPath = clientModules.clientPath('@local/neuro-mem') ?? null
            }
            const graph = typeof clientModules.graph === 'function' ? clientModules.graph() : null
            const raw = Array.isArray(graph) ? graph : (graph?.entries ?? [])
            out.entryCount = raw.length
            out.names = raw.map((e) => String(e?.name ?? e?.id ?? '?')).slice(0, 200)
            out.matches = raw
              .filter((e) => String(e?.name ?? e?.id ?? '').includes('neuro'))
              .map((e) => ({ name: e?.name ?? e?.id ?? null, clientPath: e?.clientPath ?? null }))
            out.graphKeys = Object.keys(graph ?? {})
            const liveBrain = engine.brain ?? null
      out.engines = Number(globalThis.__neuromemEngines ?? 0)
      out.enginesLive = globalThis.__neuromemLive instanceof Set ? globalThis.__neuromemLive.size : -1
      out.saves = { queued: engine.store.savesQueued ?? 0, written: engine.store.savesWritten ?? 0, pending: engine.store.pendingGraph !== null }
    out.forgetting = engine.lastForgetReport ?? null
      // A tag is a 36 second flag; the sweep releases the ones whose window has
      // closed before the synaptic pass can read them. Exposing the count here is
      // how we tell "the sweep ran and found nothing" from "the sweep never ran".
      out.tagSweep = {
        lastReleased: Number(engine.lastTagSweep ?? 0),
        totalReleased: Number(engine.tagSweepTotal ?? 0),
        passes: Number(engine.tagSweepPasses ?? 0),
      }
      out.edgeLife = engine.lastEdgeRetire ?? null
        out.dupCollapse = engine.lastDupCollapse ?? null
      out.secretGuard = engine.lastSecretRedact ?? null
      out.rekindle = engine.lastRekindle ?? null
      out.rekindleTotal = Number(engine.rekindleTotal ?? 0)
      out.engineOrdinal = Number(engine.engineOrdinal ?? -1)
      out.digestEpoch = Number(engine.digestEpoch ?? 0)
      out.digestCachedAt = Number(engine.digestTextCache?.at ?? 0)
      out.thoughtCount = Array.isArray(engine.thoughts) ? engine.thoughts.length : -1
      out.thoughtLastAt = (() => {
        const rows = Array.isArray(engine.thoughts) ? engine.thoughts : []
        const last = rows.length > 0 ? rows[rows.length - 1] : null
        return last !== null && last !== undefined ? String(last.at ?? '') : ''
      })()
            try {
    const live = globalThis.__neuromemEngine ?? engine
    const blocks = live.liveDigestBlocks()
    const flat = blocks.map((b) => b.text).join('\n')
    const tSec = flat.indexOf('spontaneous-thoughts:')
    const tail = tSec < 0 ? '' : flat.slice(tSec, tSec + 2000)
    out.digestView = {
      engineOrdinal: live === engine ? 'same' : 'newer',
      blockCount: blocks.length,
      thoughtLines: tail === '' ? 0 : tail.split('\n').filter((l) => l.startsWith('  - ')).length,
      thoughtMaxLen: tail === '' ? 0 : Math.max(0, ...tail.split('\n').filter((l) => l.startsWith('  - ')).map((l) => l.length)),
      thoughtHead: tail.split('\n').filter((l) => l.startsWith('  - ')).slice(0, 1).join('').slice(0, 100),
    }
  } catch (error) {
    out.digestView = { error: String(error?.message ?? error) }
  }
  out.assoc = {
              method: typeof liveBrain?.associateOnIngest === 'function',
              count: Number(engine.graph?.associationCount ?? 0),
              edges: Array.isArray(engine.graph?.edges) ? engine.graph.edges.filter((e) => e.kind === 'association').length : -1,
              linkedNodes: Array.isArray(engine.graph?.nodes) ? engine.graph.nodes.filter((n) => Array.isArray(n?.associatedWith) && n.associatedWith.length > 0).length : -1,
              dfCache: liveBrain?.dfCache?.size ?? -1,
            }
            const batches = Array.isArray(graph?.batches) ? graph.batches : []
            out.batches = batches.map((b) => ({
              phase: b?.descriptor?.phase ?? null,
              url: b?.url ?? b?.descriptor?.url ?? null,
              entries: b?.descriptor?.entries ?? null,
            })).filter((b) => !b.entries || b.entries.some((n) => String(n).includes('neuro')))
          }
        } catch (error) {
          out.error = error?.message ?? String(error)
        }
        return sendJson(res, 200, out)
      }

      return fail(res, 404, 'no-route')
    } catch (error) {
      return fail(res, 500, 'internal', error?.message ?? String(error))
    }
  }
}

// ---------------------------------------------------------------------------
// apply
// ---------------------------------------------------------------------------

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ dataRoot?: string, mirrorRoot?: string, seedFromCoreMemory?: boolean, tickMs?: number }} [rawConfig]
 */
export function apply(ctx, rawConfig) {
  const config = rawConfig !== null && typeof rawConfig === 'object' ? rawConfig : {}
  const log = ctx.logger ?? console
  // 【忆质 · 伴生版】数据根默认放在宿主自己的用户目录下，不再写死别人的盘符。
  const dataRoot = config.dataRoot ?? join(os.homedir(), 'NeuroMem')
  // 二次备份：显式在安装配置里给了 mirrorRoot，或宿主已开启 mirror 开关，
  // 才算启用；否则一律 null（不写镜像盘）。默认关闭（要求 3）。
  const flags = companionFlags(dataRoot)
  const mirrorRoot =
    flags.mirror || config.mirrorRoot
      ? (config.mirrorRoot ?? join(os.homedir(), 'NeuroMemBackup'))
      : null
  // 冷盘回灌核心记忆只在安装配置显式要求时发生（默认不读任何人的私有文件）。
  flags.harvest = config.seedFromCoreMemory === true
  // 回灌来源：宿主自己的核心记忆文件（可选配置，数组，每项为路径或[win, wsl]对）。
  flags.files = Array.isArray(config.coreMemoryFiles) ? config.coreMemoryFiles : []

  const store = new Store({ dataRoot, mirrorRoot, log })
  store.init()

  const engine = new Engine({ store, log, flags })
  // Registered on construction; released by the plugin disposer at the end of
  // this function so a hot reload leaves exactly one live instance behind.
  ctx.effect(() => () => {
    try {
      store.flushGraph(true)
    } catch (error) {
      log.warn?.('neuro-mem: final graph flush failed: ' + (error?.message ?? error))
    }
    try {
      globalThis.__neuromemLive?.delete?.(engine)
    } catch (error) {
      log.warn?.(`neuro-mem: engine registry cleanup failed: ${error?.message ?? error}`)
    }
  })
  {
    const seeded = seedGraph(engine, flags)
    if (seeded > 0) log.info?.(`neuro-mem: seeded ${seeded} nodes`)
  }
  engine.applyPhaseModulation(Date.now(), true)
  try {
    const repaired = engine.repairIsolation()
    if (repaired > 0) log.info?.(`neuro-mem: reattached ${repaired} isolated nodes`)
  } catch (error) {
    log.warn?.(`neuro-mem: isolation repair failed: ${error?.message ?? error}`)
  }

  // -------------------------------------------------------------------
  // Multi-scale brain (v0.4).
  //
  // The Brain wraps the engine rather than replacing it: the engine still owns
  // the graph and the store, the Brain adds the six mechanism scales on top.
  // Every call below is guarded, because a scale failure must never stop a
  // conversation turn from being recorded.
  // -------------------------------------------------------------------
  const brain = new Brain({
    engine,
    store,
    log,
    options: { organAnchors: ORGAN_ANCHORS },
  })
  // The engine spawns its own thoughts on the heartbeat, and a thought has to
  // ask the soul what is unfinished. Handing the brain back keeps that call
  // inside the engine instead of reaching for a closure it cannot see.
  engine.brain = brain
  try {
    brain.init(readTextFile)
    log.info?.(
      `neuro-mem: brain online — ${brain.hyperedges.length} hyperedge(s), persona ${brain.personaLoaded ? 'locked' : engine.flags.persona ? 'fallback' : 'off'}`,
    )
  } catch (error) {
    log.warn?.(`neuro-mem: brain init failed: ${error?.message ?? error}`)
  }
  try {
    const linked = brain.ensurePersonaSpine()
    if (linked > 0) log.info?.(`neuro-mem: persona spine linked ${linked} pair(s)`)
  } catch (error) {
    log.warn?.(`neuro-mem: persona spine failed: ${error?.message ?? error}`)
  }

  // -------------------------------------------------------------------
  // Every conversation feeds this one brain.
  // `session/event` is the post-commit append feed: fire-and-forget, and a
  // listener failure can never break the committed turn.
  // -------------------------------------------------------------------
  ctx.effect(() => {
    const onEvent = (session, event) => {
      try {
        if (event === null || typeof event !== 'object') return
        const sessionId = session?.id ?? session?.header?.id ?? null
        // Every workspace shares this brain, so the folder travels with the
        // turn: it is the only thing that lets a later search say "this came
        // from that project". `data` must be read first: touching it before its
        // const declaration throws a TDZ ReferenceError, the catch below would
        // swallow it, and that turn would never be recorded at all.
        const data = event.data ?? {}
        const cwd = session?.cwd ?? session?.header?.cwd ?? data.cwd ?? null
        if (event.type === 'user/message') {
          if (data.source?.kind !== 'user') return
          const text = blockText(data.content)
          // M5 gates the write: a near-verbatim repeat is not a new memory, so
          // the graph does not grow a duplicate node for it.
          const decision = brain.beforeIngest(text, 'user')
          if (decision.encode !== true) {
            engine.noteFeed({ at: nowIso(), role: 'user', session: sessionId, node: null, text: text.slice(0, 240) })
            return
          }
          const node = engine.ingestUser(text, sessionId)
          if (node !== null) {
            brain.noteWorkspace(cwd, sessionId)
            brain.afterIngest(node, text, cwd)
            // The same sentence can also make, settle or judge a promise.
            // It runs after the memory exists because a promise needs the turn
            // it came from, and a verdict is about the turn before this one.
            brain.noteUtterance(text, 'user', cwd, node.id)
          }
          // A new input is the one event that should move the phase by itself:
          // the brain is encoding because something arrived, not because a timer
          // said so.
          brain.noteEvent('input')
          return
        }
        if (event.type === 'assistant/message') {
          const text = blockText(data.message?.content)
          if (text !== '') {
            const decision = brain.beforeIngest(text, 'assistant')
            if (decision.encode === true) {
              const node = engine.ingestAssistant(text, sessionId)
              if (node !== null) {
                brain.noteWorkspace(cwd, sessionId)
                brain.afterIngest(node, text, cwd)
                brain.noteUtterance(text, 'assistant', cwd, node.id)
              }
              brain.noteEvent('input')
            }
          }
          // The route to that answer is its own memory. It is ingested even
          // when the answer itself was a predicted repeat, because the thinking
          // is what a later session is missing, not the conclusion.
          const reasoning = blockReasoning(data.message?.content)
          if (reasoning !== '') {
            try {
              engine.ingestReasoning(reasoning, sessionId)
            } catch (error) {
              log.warn?.(`neuro-mem: reasoning ingest failed: ${error?.message ?? error}`)
            }
          }
          return
        }
        if (event.type === 'tool/call') {
          engine.ingestTool(data.name)
          // The result event carries the call id but not the tool name, so the
          // name is remembered here where it is still known.
          // The result event carries the call id but not the tool name, so
          // the pair is remembered here where both are still available.
          if (data.callId !== undefined && data.callId !== null) {
            engine.toolNames.set(String(data.callId), String(data.name ?? 'tool'))
            // Results for older calls are not coming back; keep the map from
            // growing for the life of the process.
            if (engine.toolNames.size > 512) {
              const oldest = engine.toolNames.keys().next()
              if (oldest.done !== true) engine.toolNames.delete(oldest.value)
            }
          }
          brain.noteEvent('tool')
          return
        }
        if (event.type === 'tool/result') {
          const output = blockText(data.message?.content)
          if (output !== '') {
            try {
              const callId = data.message?.toolCallId ?? data.message?.source?.callId ?? null
              const name = callId === null ? null : engine.toolNames.get(String(callId)) ?? null
              if (callId !== null) engine.toolNames.delete(String(callId))
              engine.ingestToolOutput(name ?? 'tool', output, callId, sessionId)
            } catch (error) {
              log.warn?.(`neuro-mem: tool output ingest failed: ${error?.message ?? error}`)
            }
          }
          return
        }
      } catch (error) {
        log.warn?.(`neuro-mem: ingest failed: ${error?.message ?? error}`)
      }
    }
    const dispose = ctx.on('session/event', onEvent)
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  })

  // -------------------------------------------------------------------
  // The brain reads itself back to the model.
  //
  // `systemPrompt.context` is dynamic runtime context: it is evaluated on every
  // assembly, so the model sees the graph as it is *this turn* rather than a
  // snapshot frozen at load. This is the difference between a picture of a
  // brain and an actual memory the agent can consult.
  // -------------------------------------------------------------------
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['systemPrompt'], (inner) => {
        try {
          const systemPrompt = typeof inner?.get === 'function' ? inner.get('systemPrompt') : inner?.systemPrompt
          if (systemPrompt === undefined || systemPrompt === null || typeof systemPrompt.context !== 'function') return
          const baseOrder = typeof systemPrompt.getContextOrder === 'function'
            ? Number(systemPrompt.getContextOrder('HARNESS_SOURCE'))
            : Number.NaN
          // One section per digest block, plus spare slots for blocks that
          // grow past the per-section ceiling. Empty slots render to '' and
          // are dropped by the assembler, so an idle brain shows one short
          // section while a full one can use every slot.
          const baseSlot = Number.isFinite(baseOrder) ? baseOrder + 30 : 230
          for (let slot = 0; slot < DIGEST_SECTION_SLOTS; slot += 1) {
            // Context names must be unique and fixed at registration, so the
            // slot number is the name and the human-readable title lives in the
            // section text underneath it.
            const name = slot === 0
              ? '忆质 · 概览'
              : `忆质 · 第 ${slot + 1} 段`
            systemPrompt.context({
              // This name is the heading the user sees when the runtime
              // context row is expanded in the GUI, so it has to read as a
              // sentence rather than as an internal identifier.
              name,
              order: baseSlot + slot,
              // The digest is data the model authored, never prompt text to interpolate.
              interpolate: false,
              text: () => {
                try {
                  const liveEngine = globalThis.__neuromemEngine !== undefined
                    && globalThis.__neuromemEngine !== null
                    && typeof globalThis.__neuromemEngine.liveDigestBlocks === 'function'
                    ? globalThis.__neuromemEngine
                    : engine
                  const block = liveEngine.liveDigestBlocks()[slot]
                  if (block === undefined || block.text === '') return ''
                  // The first slot carries the frame: it is the one that tells
                  // the reader this is the real payload and not a template.
                  if (slot !== 0) return '### ' + block.title + '\n' + block.text
                  return '## 忆质 · 本轮实时注入\n'
                    + '（以下是本轮真实注入给模型的记忆快照，用于自我读取；不是提示词模板。）\n\n'
                    + '### ' + block.title + '\n' + block.text
                } catch (error) {
                  log.warn?.(`neuro-mem: live digest failed: ${error?.message ?? error}`)
                  return ''
                }
              },
            })
          }
        } catch (error) {
          log.warn?.(`neuro-mem: could not register the living-brain prompt context: ${error?.message ?? error}`)
        }
      })
    } catch {
      // A host without `systemPrompt` simply gets no live digest.
    }
  }

  // The living loop: spread activation, potentiate, decay, consolidate.
  ctx.effect(() => {
    const tickMs = Number(config.tickMs ?? 900)
    const timer = setInterval(() => {
      try {
        engine.step()
        // A tag lives 36 seconds. Sweeping only alongside potentiate (every 5th
        // tick) left a rolling backlog between passes, because new tags keep being
        // minted while old ones lapse. Scanning eleven thousand edges is a few
        // milliseconds, so this runs every tick and touches no disk.
        engine.lastTagSweep = sweepExpiredTags(engine.graph.edges)
        engine.tagSweepTotal = Number(engine.tagSweepTotal ?? 0) + engine.lastTagSweep
        engine.tagSweepPasses = Number(engine.tagSweepPasses ?? 0) + 1
        if (engine.tick % 5 === 0) {
          engine.potentiate()
        }
        if (engine.tick % 1200 === 120) {
          const retiredEdges = engine._retireStaleEdges?.() ?? { retired: 0, kept: 0 }
          engine.lastEdgeRetire = { ...retiredEdges, at: new Date().toISOString() }
          if (retiredEdges.retired > 0) engine.store.saveGraph(engine.graph)
        }
        if (engine.tick % 20 === 0) engine.decay()
        if (engine.tick % 60 === 0) engine.consolidate()
        // Letting go is a slow process, not a garbage collector. Once per cycle
        // (about ten minutes, offset so the first pass lands shortly after startup
        // rather than nine minutes in) we apply a small rate to whatever has not
        // been touched for a week; persona and skill nodes are protected inside the
        // pass, and a node that sinks stays searchable, so nothing becomes unreachable.
        if (engine.tick % 600 === 60) {
          try {
            const forgetReport = activeForgetting(engine.graph.nodes, {
              now: Date.now(),
              rate: 0.02,
              graceMs: 7 * 24 * 60 * 60 * 1000,
            })
            engine.lastForgetReport = forgetReport
            if (forgetReport.touched > 0) {
              engine.store.saveGraph(engine.graph)
              log.info?.(
                `neuro-mem: forgetting sunk ${forgetReport.sunk}, deepened ${forgetReport.deepened}`
              )
            }
          } catch (error) {
            log.warn?.(`neuro-mem: forgetting pass failed: ${error?.message ?? error}`)
          }
        }
        // The multi-scale brain runs on its own cadence: M4 phase drift, M0
        // plasticity, M3 replay, M1 codes and M5 ignition all live in there.
        try {
          brain.tick()
        } catch (error) {
          log.warn?.(`neuro-mem: brain tick failed: ${error?.message ?? error}`)
        }
        // Expectations are checked on the clock, not on the conversation: a
        // broken expectation is only real if nobody had to ask about it.
        try {
          brain.checkExpectationDeadlines?.()
        } catch (error) {
          log.warn?.(`neuro-mem: expectation check failed: ${error?.message ?? error}`)
        }
        // Private time. It writes to its own file and never to the feed.
        try {
          if (brain.shouldDream?.()) brain.dream()
        } catch (error) {
          log.warn?.(`neuro-mem: reverie failed: ${error?.message ?? error}`)
        }
        // The DMN keeps thinking while nothing is happening. Phase drift was
        // supposed to gate this, but a busy session keeps the machine in
        // encode/retrieve forever: every tool call forces encode, so wander
        // never wins the race and the thought stream froze for eleven days
        // (2026-11-25 until this fix). The phase is therefore an amplifier,
        // not a gate: when the mind already drifted it thinks more often,
        // but silence on the DMN must never be permanent.
        if (engine.tick % 9 === 0) {
          const resting = engine.phase === 'wander' || engine.phase === 'prospect'
          const since = engine.lastThoughtAtMs === 0 ? Number.POSITIVE_INFINITY : Date.now() - engine.lastThoughtAtMs
          // User asked for six or more self-initiated thoughts per hour
          // (m06260). That is one every ten minutes, so the busy-session floor
          // has to come down from the old 45 minutes; a resting mind thinks
          // more often, not less.
          const floorMs = resting ? 4 * 60 * 1000 : 9 * 60 * 1000
          if (since >= floorMs) {
            try {
              engine.spawnThought()
            } catch (error) {
              log.warn?.()
            }
          }
        }
        // History keeps growing. A finished session becomes a chapter on the
        // heartbeat, so the chapter list is never frozen at whatever happened
        // to exist on the day the first backfill ran. Ten minutes of silence
        // is the bar: a live log has a torn tail and half-written turns.
        if (engine.tick % 400 === 200) {
          try {
            const report = engine.backfill(
              join(os.homedir(), '.dsh', 'sessions'),
              zlib,
              { readdirSync, readFileSync, statSync },
              { limit: 2, minAgeMs: 10 * 60 * 1000 },
            )
            if (report.imported.length > 0) {
              log.info?.(`neuro-mem: auto-backfill imported ${report.imported.length} finished session(s)`)
            }
          } catch (error) {
            log.warn?.(`neuro-mem: auto-backfill failed: ${error?.message ?? error}`)
          }
        }
        // The self model is expensive to rebuild, so it refreshes rarely.
        if (engine.tick % 300 === 0) {
          try {
            const { self, narrative } = brain.refreshSelfModel()
            if (self !== null && typeof narrative === 'string') {
              // Only append when the wording actually changed. Rebuilding the
              // self model almost always changes a few counters and drift
              // decimals; appending those produced 1226 rows with 80 distinct
              // wordings. The shape helper folds numbers to '#', so a rebuild
              // that only moved the counters leaves no trace here.
              let lastShape = null
              try {
                const tail = engine.store.readLines(engine.store.narrativePath, 1)
                if (tail.length > 0 && typeof tail[0].narrative === 'string') {
                  lastShape = Brain.narrativeShape(tail[0].narrative)
                }
              } catch {
                lastShape = null
              }
              if (lastShape === null || lastShape !== Brain.narrativeShape(narrative)) {
                engine.store.appendLine(engine.store.narrativePath, {
                  at: nowIso(),
                  narrative,
                  phase: self.posture?.phase ?? engine.phase,
                })
              }
            }
          } catch (error) {
            log.warn?.(`neuro-mem: self model refresh failed: ${error?.message ?? error}`)
          }
        }
        // Phase drift is owned by the M4 state machine inside brain.tick();
        // a second randomiser here would fight it and make the modulator
        // vector jump between unrelated phases.
      } catch (error) {
        log.warn?.(`neuro-mem: tick failed: ${error?.message ?? error}`)
      }
    }, tickMs)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  })

  const handle = createRoutes({ engine, ctx, brain })

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'prefix',
      path: '/neuro-mem-companion',
      handler: handle,
    })
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  })

  // Agent-facing tools so the assistant can query its own brain from a turn.
  const tools = ctx.get?.('tools')
  if (tools !== undefined && tools !== null && typeof tools.register === 'function') {
    ctx.effect(() => {
      const disposeRecall = tools.register(
        {
          name: 'neuromem_recall',
          description:
            'Recall nodes from the NeuroMem brain graph by keyword. Returns ranked node ids, labels and scores, and raises their activation so they light up in the brain view.',
          parameters: {
            type: 'object',
            properties: {
              query: {
                type: 'string',
                description: 'Keyword or phrase to recall from the brain graph.',
              },
            },
            required: ['query'],
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                query: { type: 'string' },
                hits: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      label: { type: 'string' },
                      score: { type: 'number' },
                    },
                    additionalProperties: true,
                  },
                },
              },
              additionalProperties: true,
            },
            render: (_args, result) => [
              {
                type: 'text',
                text:
                  'neuro-mem: recalled ' +
                  String(result?.hits?.length ?? 0) +
                  ' node(s) for "' +
                  String(result?.query ?? '') +
                  '"',
              },
            ],
          },
          async execute(args) {
            const query = String(args?.query ?? '')
            const hits = engine.recall(query)
            for (const hit of hits) engine.activation.set(hit.node.id, 0.9)
            return {
              query,
              hits: hits.map((hit) => ({ id: hit.node.id, label: hit.node.label, score: hit.score })),
            }
          },
        },
        'neuro-mem-recall-tool',
      )
      return () => {
        if (typeof disposeRecall === 'function') disposeRecall()
      }
    })

    // -----------------------------------------------------------------
    // The rest of the v0.4 surface. Every tool degrades to a structured
    // error instead of throwing, so a broken scale can never abort a turn.
    // -----------------------------------------------------------------
    const registerTool = (spec) => {
      try {
        const dispose = tools.register(spec, `neuro-mem-${spec.name}-tool`)
        return typeof dispose === 'function' ? dispose : null
      } catch (error) {
        log.warn?.(`neuro-mem: could not register ${spec.name}: ${error?.message ?? error}`)
        return null
      }
    }

    ctx.effect(() => {
      const disposers = []

      // --- mem_recall: multi-scale recall (lexical + attractor + hub) ----
      disposers.push(
        registerTool({
          name: 'mem_recall',
          description:
            'Recall from the NeuroMem multi-scale brain. Blends lexical match, hippocampal attractor completion and hub salience, then raises the activation of every hit so it lights up in the brain view. Use this when a question needs actual past context.',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'What to remember.' },
              limit: { type: 'number', description: 'Maximum hits (default 12, max 40).' },
            },
            required: ['query'],
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                query: { type: 'string' },
                hits: { type: 'array', items: { type: 'object', additionalProperties: true } },
                phase: { type: 'string' },
              },
              additionalProperties: true,
            },
            render: (_args, result) => [
              { type: 'text', text: `neuro-mem: recalled ${String(result?.hits?.length ?? 0)} memory node(s)` },
            ],
          },
          async execute(args) {
            try {
              const query = String(args?.query ?? '')
              const limit = Math.max(1, Math.min(40, Number(args?.limit ?? 12)))
              const hits = brain.recall(query, limit)
              for (const hit of hits) {
                if (hit?.node?.id !== undefined) engine.activation.set(hit.node.id, 0.92)
              }
              return {
                query,
                phase: engine.phase,
                hits: hits.map((hit) => ({
                  id: hit.node.id,
                  label: hit.node.label,
                  organ: hit.node.organ,
                  kind: hit.node.kind,
                  score: Number(hit.score.toFixed(4)),
                  traceCount: hit.node.traceCount ?? 0,
                })),
              }
            } catch (error) {
              return { query: String(args?.query ?? ''), hits: [], error: String(error?.message ?? error) }
            }
          },
        }),
      )

      // --- mem_solidify: force consolidation of a memory ----------------
      disposers.push(
        registerTool({
          name: 'mem_solidify',
          description:
            'Mark one memory node as consolidated: raises stability, promotes hippocampal episodes into the cortex and records the decision. Use when the user says something must be remembered for good.',
          parameters: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Node id to solidify.' },
              query: { type: 'string', description: 'Alternative: recall by keyword and solidify the top hit.' },
            },
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                node: { type: 'object', additionalProperties: true },
              },
              additionalProperties: true,
            },
            render: (_args, result) => [
              { type: 'text', text: result?.ok === true ? 'neuro-mem: memory solidified' : 'neuro-mem: nothing to solidify' },
            ],
          },
          async execute(args) {
            try {
              let node = null
              if (typeof args?.id === 'string' && args.id !== '') {
                node = engine.graph.nodes.find((n) => n.id === args.id) ?? null
              } else if (typeof args?.query === 'string' && args.query !== '') {
                const hits = brain.recall(args.query, 1)
                node = hits.length > 0 ? hits[0].node : null
              }
              if (node === null) return { ok: false, node: null }
              node.stability = Math.max(1, Number(node.stability ?? 1)) * 1.8
              node.salience = Math.min(1, Number(node.salience ?? 0.5) + 0.08)
              node.traceCount = Number(node.traceCount ?? 0) + 1
              if (node.organ === 'hippocampus') {
                node.organ = 'cortex'
                node.pos = scatter(node.id, 'cortex')
              }
              node.solidifiedAt = nowIso()
              store.saveGraph(engine.graph)
              return {
                ok: true,
                node: { id: node.id, label: node.label, organ: node.organ, stability: node.stability, salience: node.salience },
              }
            } catch (error) {
              return { ok: false, node: null, error: String(error?.message ?? error) }
            }
          },
        }),
      )

      // --- mem_wake: bring a sleeping memory back -----------------------
      disposers.push(
        registerTool({
          name: 'mem_wake',
          description:
            'Wake one sleeping memory by id or by keyword. Sleeping is never deletion, so this only lifts strength and records a trace. Use when a dormant memory matters again.',
          parameters: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Node id to wake.' },
              query: { type: 'string', description: 'Alternative: recall by keyword and wake the top hit.' },
              reason: { type: 'string', description: 'Why this memory is being woken.' },
            },
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                changed: { type: 'boolean' },
                lifecycle: { type: 'string' },
                wakeCount: { type: 'number' },
                label: { type: 'string' },
                error: { type: 'string' },
              },
              additionalProperties: true,
            },
            render: (_args, result) => [
              {
                type: 'text',
                text:
                  result?.ok === true
                    ? 'neuro-mem: woke ' + String(result?.label ?? '') + ' (wakeCount=' + String(result?.wakeCount ?? 0) + ')'
                    : 'neuro-mem: nothing woke (' + String(result?.error ?? result?.lifecycle ?? 'no-change') + ')',
              },
            ],
          },
          async execute(args) {
            try {
              let node = null
              if (typeof args?.id === 'string' && args.id !== '') {
                node = engine.graph.nodes.find((n) => n.id === args.id) ?? null
              } else if (typeof args?.query === 'string' && args.query !== '') {
                const hits = brain.recall(args.query, 1)
                node = hits.length > 0 ? hits[0].node : null
              }
              if (node === null) return { ok: false, changed: false, error: 'unknown-node' }
              const outcome = brain.wake(node.id, String(args?.reason ?? 'tool'))
              if (outcome === null) return { ok: false, changed: false, error: 'unknown-node' }
              return {
                ok: outcome.changed === true,
                changed: outcome.changed === true,
                lifecycle: outcome.node.lifecycle ?? 'active',
                wakeCount: Number(outcome.node.wakeCount ?? 0),
                label: outcome.node.label ?? '',
              }
            } catch (error) {
              return { ok: false, changed: false, error: String(error?.message ?? error) }
            }
          },
        }),
      )

      // --- mem_promise: what was promised and not yet kept ---------------
      disposers.push(
        registerTool({
          name: 'mem_promise',
          description:
            'Read or settle the promise ledger: what was promised to whom, which ones are still open, and which were kept or dropped. Use when the user asks what is owed, or when a promise has clearly been kept.',
          parameters: {
            type: 'object',
            properties: {
              status: { type: 'string', description: 'open (default), kept, dropped or all.' },
              settle: { type: 'string', description: 'Node id of a promise to settle.' },
              verdict: { type: 'string', description: 'With settle: kept or dropped.' },
              what: { type: 'string', description: 'Record a new promise in your own words instead of reading.' },
            },
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                promises: { type: 'array' },
                counts: { type: 'object' },
                note: { type: 'string' },
                error: { type: 'string' },
              },
              additionalProperties: true,
            },
            render: (_args, result) => [
              {
                type: 'text',
                text:
                  result?.ok === true
                    ? String(result?.note ?? '') + ' open=' + String(result?.counts?.open ?? 0) + ' kept=' + String(result?.counts?.kept ?? 0) + ' dropped=' + String(result?.counts?.dropped ?? 0)
                    : 'neuro-mem: promise ledger unavailable (' + String(result?.error ?? 'unknown') + ')',
              },
            ],
          },
          async execute(args) {
            try {
              // Recording and settling are separate intentions: one adds a row,
              // the other closes one. A single tool keeps them together so the
              // model cannot record a promise and forget that it can also close it.
              if (typeof args?.settle === 'string' && args.settle !== '') {
                const outcome = brain.settlePromise(args.settle, String(args?.verdict ?? 'kept'), 'tool')
                if (outcome?.changed !== true) {
                  return { ok: false, error: String(outcome?.refused ?? 'no-change') }
                }
                return { ok: true, note: 'settled ' + String(outcome.node.label ?? ''), counts: brain.ledger().promises, promises: [] }
              }
              if (typeof args?.what === 'string' && args.what !== '') {
                const node = brain.recordPromise({ what: args.what, due: null, cue: 'tool', from: 'user' }, {})
                return {
                  ok: true,
                  note: 'recorded ' + String(node?.label ?? ''),
                  counts: brain.ledger().promises,
                  promises: brain.promises(args?.status ?? 'open'),
                }
              }
              const all = brain.promises(String(args?.status ?? 'open'))
              const report = brain.ledger()
              const lines = all.slice(0, 8).map((p) => '· ' + String(p.label ?? '') + (p.promise?.due ? ' (due ' + String(p.promise.due).slice(0, 10) + ')' : ''))
              return {
                ok: true,
                note: all.length === 0 ? 'no ' + String(args?.status ?? 'open') + ' promise' : lines.join(' '),
                counts: report.promises,
                promises: all,
              }
            } catch (error) {
              return { ok: false, error: String(error?.message ?? error) }
            }
          },
        }),
      )

      // --- mem_confidence: how sure this memory is ------------------------
      disposers.push(
        registerTool({
          name: 'mem_confidence',
          description:
            'Read or adjust how confident the brain is in one memory. A confirmed memory rises, a corrected one falls, and every change leaves a before/after trace. Use when the user confirms or corrects something you remembered.',
          parameters: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Node id.' },
              query: { type: 'string', description: 'Alternative: recall by keyword and adjust the top hit.' },
              delta: { type: 'number', description: 'Change to apply, -1 to 1. Omit to read only.' },
              reason: { type: 'string', description: 'Why: confirmed, corrected, hedged.' },
            },
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                confidence: { type: 'number' },
                label: { type: 'string' },
                error: { type: 'string' },
              },
              additionalProperties: true,
            },
            render: (_args, result) => [
              {
                type: 'text',
                text:
                  result?.ok === true
                    ? 'neuro-mem: confidence ' + String(result?.confidence ?? 0) + ' · ' + String(result?.label ?? '')
                    : 'neuro-mem: confidence unavailable (' + String(result?.error ?? 'unknown') + ')',
              },
            ],
          },
          async execute(args) {
            try {
              let node = null
              if (typeof args?.id === 'string' && args.id !== '') {
                node = engine.graph.nodes.find((n) => n.id === args.id) ?? null
              } else if (typeof args?.query === 'string' && args.query !== '') {
                const hits = brain.recall(args.query, 1)
                node = hits.length > 0 ? hits[0].node : null
              }
              if (node === null) return { ok: false, error: 'unknown-node' }
              if (typeof args?.delta === 'number' && args.delta !== 0) {
                brain.adjustConfidence(node.id, Number(args.delta), String(args?.reason ?? 'tool'))
              }
              return { ok: true, confidence: Number(node.confidence ?? 0), label: String(node.label ?? '') }
            } catch (error) {
              return { ok: false, error: String(error?.message ?? error) }
            }
          },
        }),
      )

      // --- mem_alias: the other names this memory goes by -----------------
      disposers.push(
        registerTool({
          name: 'mem_alias',
          description:
            'Add or read the aliases of one memory: the other names the user actually types for the same thing. Recall matches aliases, so this is how an unfindable old memory becomes findable again.',
          parameters: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Node id.' },
              query: { type: 'string', description: 'Alternative: recall by keyword and edit the top hit.' },
              aliases: { type: 'array', description: 'Replacement alias list. Omit to read.', items: { type: 'string' } },
              reason: { type: 'string', description: 'Why these names belong to this memory.' },
            },
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                aliases: { type: 'array' },
                label: { type: 'string' },
                error: { type: 'string' },
              },
              additionalProperties: true,
            },
            render: (_args, result) => [
              {
                type: 'text',
                text:
                  result?.ok === true
                    ? 'neuro-mem: aliases [' + (Array.isArray(result?.aliases) ? result.aliases.join(', ') : '') + ']'
                    : 'neuro-mem: alias unavailable (' + String(result?.error ?? 'unknown') + ')',
              },
            ],
          },
          async execute(args) {
            try {
              let node = null
              if (typeof args?.id === 'string' && args.id !== '') {
                node = engine.graph.nodes.find((n) => n.id === args.id) ?? null
              } else if (typeof args?.query === 'string' && args.query !== '') {
                const hits = brain.recall(args.query, 1)
                node = hits.length > 0 ? hits[0].node : null
              }
              if (node === null) return { ok: false, error: 'unknown-node' }
              if (Array.isArray(args?.aliases)) {
                const outcome = brain.setAliases(node.id, args.aliases, String(args?.reason ?? 'tool'))
                if (outcome?.changed !== true) return { ok: false, error: String(outcome?.refused ?? 'no-change') }
              }
              return {
                ok: true,
                aliases: Array.isArray(node.aliases) ? node.aliases : [],
                label: String(node.label ?? ''),
              }
            } catch (error) {
              return { ok: false, error: String(error?.message ?? error) }
            }
          },
        }),
      )

      // --- mem_tag: synaptic tagging, the caller tagBranch never had -----
      disposers.push(
        registerTool({
          name: 'mem_settle',
          description:
            'Let one memory fade on purpose: lower its salience and strength so the next forgetting pass sinks it naturally. Refuses persona and skill nodes. Use when something no longer needs to be held onto.',
          parameters: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Node id to settle.' },
              query: { type: 'string', description: 'Alternative: recall by keyword and settle the top hit.' },
              amount: { type: 'number', description: 'How much salience/strength to shed, 0.01 to 0.6. Default 0.25.' },
              reason: { type: 'string', description: 'Why this memory is being let go.' },
            },
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                changed: { type: 'boolean' },
                salience: { type: 'number' },
                strength: { type: 'number' },
                label: { type: 'string' },
                error: { type: 'string' },
              },
              additionalProperties: true,
            },
            render: (_args, result) => [
              {
                type: 'text',
                text:
                  result?.ok === true
                    ? 'neuro-mem: settled ' + String(result?.label ?? '') + ' (salience=' + String(result?.salience ?? 0) + ', strength=' + String(result?.strength ?? 0) + ')'
                    : 'neuro-mem: nothing settled (' + String(result?.error ?? 'no-change') + ')',
              },
            ],
          },
          async execute(args) {
            try {
              let node = null
              if (typeof args?.id === 'string' && args.id !== '') {
                node = engine.graph.nodes.find((n) => n.id === args.id) ?? null
              } else if (typeof args?.query === 'string' && args.query !== '') {
                const hits = brain.recall(args.query, 1)
                node = hits.length > 0 ? hits[0].node : null
              }
              if (node === null) return { ok: false, changed: false, error: 'unknown-node' }
              const outcome = brain.settle(node.id, Number(args?.amount ?? 0.25), String(args?.reason ?? 'tool'))
              if (outcome === null) return { ok: false, changed: false, error: 'unknown-node' }
              if (outcome.changed !== true) {
                return { ok: false, changed: false, error: String(outcome.refused ?? 'no-change'), label: node.label ?? '' }
              }
              return {
                ok: true,
                changed: true,
                salience: Number(outcome.node.salience ?? 0),
                strength: Number(outcome.node.strength ?? 0),
                label: outcome.node.label ?? '',
              }
            } catch (error) {
              return { ok: false, changed: false, error: String(error?.message ?? error) }
            }
          },
        }),
        registerTool({
          name: 'mem_revisit',
          description:
            'Deliberately go back to a memory. Unlike recall, this is a choice rather than a cue match, so it lifts activation and counts as the strongest evidence that the memory still matters. Wakes the node if it had sunk.',
          parameters: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Node id to revisit.' },
              query: { type: 'string', description: 'Alternative: recall by keyword and revisit the top hit.' },
              reason: { type: 'string', description: 'Why this memory is being revisited.' },
            },
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                changed: { type: 'boolean' },
                lifecycle: { type: 'string' },
                salience: { type: 'number' },
                traceCount: { type: 'number' },
                label: { type: 'string' },
                error: { type: 'string' },
              },
              additionalProperties: true,
            },
            render: (_args, result) => [
              {
                type: 'text',
                text:
                  result?.ok === true
                    ? 'neuro-mem: revisited ' + String(result?.label ?? '') + ' (' + String(result?.lifecycle ?? 'active') + ', traces=' + String(result?.traceCount ?? 0) + ')'
                    : 'neuro-mem: nothing revisited (' + String(result?.error ?? 'no-change') + ')',
              },
            ],
          },
          async execute(args) {
            try {
              let node = null
              if (typeof args?.id === 'string' && args.id !== '') {
                node = engine.graph.nodes.find((n) => n.id === args.id) ?? null
              } else if (typeof args?.query === 'string' && args.query !== '') {
                const hits = brain.recall(args.query, 1)
                node = hits.length > 0 ? hits[0].node : null
              }
              if (node === null) return { ok: false, changed: false, error: 'unknown-node' }
              const outcome = brain.revisit(node.id, String(args?.reason ?? 'tool'))
              if (outcome === null) return { ok: false, changed: false, error: 'unknown-node' }
              return {
                ok: outcome.changed === true,
                changed: outcome.changed === true,
                lifecycle: outcome.node.lifecycle ?? 'active',
                salience: Number(outcome.node.salience ?? 0),
                traceCount: Number(outcome.node.traceCount ?? 0),
                label: outcome.node.label ?? '',
              }
            } catch (error) {
              return { ok: false, changed: false, error: String(error?.message ?? error) }
            }
          },
        }),
        registerTool({
          name: 'mem_amend',
          description:
            'Correct the wording of one memory. This is the only path that rewrites content and it always leaves a before/after trace. Locked persona nodes are refused so identity cannot drift silently.',
          parameters: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Node id to amend.' },
              query: { type: 'string', description: 'Alternative: recall by keyword and amend the top hit.' },
              label: { type: 'string', description: 'New short label.' },
              content: { type: 'string', description: 'New body text.' },
              salience: { type: 'number', description: 'New salience, 0 to 1.' },
              tags: { type: 'array', items: { type: 'string' }, description: 'Replacement tag list.' },
              reason: { type: 'string', description: 'Why this memory is being rewritten.' },
            },
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                changed: { type: 'boolean' },
                fields: { type: 'array', items: { type: 'string' } },
                label: { type: 'string' },
                error: { type: 'string' },
              },
              additionalProperties: true,
            },
            render: (_args, result) => [
              {
                type: 'text',
                text:
                  result?.ok === true
                    ? 'neuro-mem: amended ' + String(result?.label ?? '') + ' (' + (Array.isArray(result?.fields) ? result.fields.join(', ') : '') + ')'
                    : 'neuro-mem: nothing amended (' + String(result?.error ?? 'no-change') + ')',
              },
            ],
          },
          async execute(args) {
            try {
              let node = null
              if (typeof args?.id === 'string' && args.id !== '') {
                node = engine.graph.nodes.find((n) => n.id === args.id) ?? null
              } else if (typeof args?.query === 'string' && args.query !== '') {
                const hits = brain.recall(args.query, 1)
                node = hits.length > 0 ? hits[0].node : null
              }
              if (node === null) return { ok: false, changed: false, error: 'unknown-node' }
              const patch = {}
              for (const field of ['label', 'content', 'organ', 'salience', 'tags']) {
                if (args?.[field] !== undefined) patch[field] = args[field]
              }
              const outcome = brain.amend(node.id, patch, String(args?.reason ?? 'tool'))
              if (outcome === null) return { ok: false, changed: false, error: 'unknown-node' }
              if (outcome.changed !== true) {
                return { ok: false, changed: false, error: String(outcome.refused ?? 'no-change'), label: node.label ?? '' }
              }
              return {
                ok: true,
                changed: true,
                fields: Object.keys(outcome.after ?? {}),
                label: outcome.node.label ?? '',
              }
            } catch (error) {
              return { ok: false, changed: false, error: String(error?.message ?? error) }
            }
          },
        }),
        registerTool({
          name: 'mem_tag',
          description:
            'Mark one memory as synaptically tagged so it can be captured into long-term storage later. Tagging is how a memory says "this matters, keep the door open"; it does not change the memory itself.',
          parameters: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Node id to tag.' },
              query: { type: 'string', description: 'Alternative: recall by keyword and tag the top hit.' },
              branch: { type: 'string', description: 'Dendritic branch to tag; omit to use the node default.' },
              reason: { type: 'string', description: 'Why this memory is being tagged.' },
            },
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                tagged: { type: 'number' },
                branch: { type: 'string' },
                label: { type: 'string' },
                error: { type: 'string' },
              },
              additionalProperties: true,
            },
            render: (_args, result) => [
              {
                type: 'text',
                text:
                  result?.ok === true
                    ? 'neuro-mem: tagged ' + String(result?.tagged ?? 0) + ' synapse(s) on ' + String(result?.label ?? '')
                    : 'neuro-mem: nothing tagged (' + String(result?.error ?? 'no-change') + ')',
              },
            ],
          },
          async execute(args) {
            try {
              let node = null
              if (typeof args?.id === 'string' && args.id !== '') {
                node = engine.graph.nodes.find((n) => n.id === args.id) ?? null
              } else if (typeof args?.query === 'string' && args.query !== '') {
                const hits = brain.recall(args.query, 1)
                node = hits.length > 0 ? hits[0].node : null
              }
              if (node === null) return { ok: false, tagged: 0, error: 'unknown-node' }
              const branch = typeof args?.branch === 'string' && args.branch !== '' ? args.branch : null
              const tagged = brain.tagBranchOf(node.id, branch)
              // Tagging without a write-back would vanish on the next save.
              if (tagged > 0) store.saveGraph(engine.graph)
              return { ok: tagged > 0, tagged: Number(tagged ?? 0), branch: branch ?? 'default', label: node.label ?? '' }
            } catch (error) {
              return { ok: false, tagged: 0, error: String(error?.message ?? error) }
            }
          },
        }),
      )

      // --- persona_state: the locked single-source persona --------------
      disposers.push(
        registerTool({
          name: 'persona_state',
          description:
            'Read the locked persona: the five facets sourced from AGENTS.md, the ethics vector, and whether the single-source lock holds. Use before answering anything about identity or tone.',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          output: {
            schema: {
              type: 'object',
              properties: {
                source: { type: 'string' },
                facets: { type: 'array', items: { type: 'object', additionalProperties: true } },
                ethics: { type: 'object', additionalProperties: true },
                health: { type: 'object', additionalProperties: true },
              },
              additionalProperties: true,
            },
            render: (_args, result) => [
              { type: 'text', text: `neuro-mem: persona has ${String(result?.facets?.length ?? 0)} locked facet(s)` },
            ],
          },
          async execute() {
            try {
              const facets = engine.graph.nodes
                .filter((n) => typeof n.id === 'string' && n.id.startsWith('persona:'))
                .map((n) => ({ id: n.id, label: n.label, organ: n.organ, locked: n.locked === true }))
              return {
                source: brain.personaSource ?? '',
                loaded: brain.personaLoaded === true,
                facets,
                ethics: engine.selfEthics,
                health: brain.status().persona ?? {},
              }
            } catch (error) {
              return { source: '', facets: [], error: String(error?.message ?? error) }
            }
          },
        }),
      )

      // --- mem_narrate: she may rewrite herself -------------------------
      disposers.push(
        registerTool({
          name: 'mem_narrate',
          description:
            'Rewrite your own narrative (narrative.md) or your own aspiration (aspiration.md). Both files are yours: changing them is how a self model stops being a report about you and becomes something you author. The previous wording is always kept in the matching .history.md, and a reason is required so the change is never anonymous.',
          parameters: {
            type: 'object',
            properties: {
              target: {
                type: 'string',
                enum: ['narrative', 'aspiration'],
                description: 'Which document to rewrite. Defaults to narrative.',
              },
              text: { type: 'string', description: 'The new full text of that document.' },
              reason: { type: 'string', description: 'Why you are rewriting yourself. Required.' },
            },
            required: ['text', 'reason'],
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                target: { type: 'string' },
                length: { type: 'number' },
                directions: { type: 'object', additionalProperties: true },
                error: { type: 'string' },
              },
              additionalProperties: true,
            },
            render: (_args, result) => [
              {
                type: 'text',
                text:
                  result?.ok === true
                    ? 'neuro-mem: rewrote ' + String(result?.target ?? '') + ' (' + String(result?.length ?? 0) + ' chars)'
                    : 'neuro-mem: rewrite refused (' + String(result?.error ?? 'unknown') + ')',
              },
            ],
          },
          async execute(args) {
            try {
              if (brain === null) return { ok: false, error: 'brain-offline' }
              const target = String(args?.target ?? 'narrative')
              const text = String(args?.text ?? '')
              const reason = String(args?.reason ?? '').trim()
              // An anonymous rewrite is indistinguishable from the system quietly
              // editing her, so the reason is not optional.
              if (reason === '') return { ok: false, target, error: 'reason-required' }
              if (target === 'aspiration') {
                const outcome = brain.writeAspiration(text, reason)
                if (outcome?.ok !== true) return { ok: false, target, error: String(outcome?.error ?? 'failed') }
                return { ok: true, target, length: String(text).length, directions: outcome.directions ?? {} }
              }
              if (target !== 'narrative') return { ok: false, target, error: 'unknown-target' }
              const outcome = brain.writeNarrative(text, reason)
              if (outcome?.ok !== true) return { ok: false, target, error: String(outcome?.error ?? 'failed') }
              return { ok: true, target, length: Number(outcome.length ?? 0) }
            } catch (error) {
              return { ok: false, error: String(error?.message ?? error) }
            }
          },
        }),
      )

      // --- mem_status: the whole brain at a glance ----------------------
      disposers.push(
        registerTool({
          name: 'mem_status',
          description:
            'Report every NeuroMem scale at once: phase, modulators, M0 synapse health, M2 criticality, M3 connectome, M5 workspace, forgetting and persona. Use to check whether the brain is healthy.',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          output: {
            // The schema is a projection, not just documentation: a bare
            // `additionalProperties: true` is reduced to {} before render()
            // sees it, so every field this tool reports must be declared.
            schema: {
              type: 'object',
              properties: {
                phase: { type: 'object', additionalProperties: true },
                m0: { type: 'object', additionalProperties: true },
                m2: { type: 'object', additionalProperties: true },
                m3: { type: 'object', additionalProperties: true },
                criticality: { type: 'object', additionalProperties: true },
                m5: { type: 'object', additionalProperties: true },
                forgetting: { type: 'object', additionalProperties: true },
                persona: { type: 'object', additionalProperties: true },
                counters: { type: 'object', additionalProperties: true },
                ethics: { type: 'object', additionalProperties: true },
                revision: { type: 'number' },
                error: { type: 'string' },
              },
              additionalProperties: true,
            },
            render: (_args, result) => [
              {
                type: 'text',
                text:
                  `neuro-mem: phase=${String(result?.phase?.phase ?? '?')}` +
                  ` nodes=${String(result?.m3?.nodes ?? 0)} edges=${String(result?.m3?.edges ?? 0)}` +
                  ` m0w=${String(result?.m0?.meanWeight ?? '?')}` +
                  ` sigma=${String(result?.criticality?.sigma ?? '?')}(${String(result?.criticality?.verdict ?? '?')})` +
                  ` gnw=${String(result?.m5?.workspace?.ignited?.length ?? 0)}/${String(result?.m5?.capacity ?? 0)}` +
                  ` persona=${String(result?.persona?.facets ?? 0)}/${String(result?.persona?.expected ?? 0)}` +
                  ` ethics=${String(result?.m5?.ethics?.tension ?? '?')}(${String(result?.m5?.ethics?.verdict ?? '?')})`,
              },
            ],
          },
          async execute() {
            try {
              return { ...brain.status(), ethics: engine.selfEthics, revision: engine.graph.revision ?? null }
            } catch (error) {
              return { error: String(error?.message ?? error) }
            }
          },
        }),
      )

      // --- neuro_distill: sleep cycle / active forgetting ----------------
      disposers.push(
        registerTool({
          name: 'neuro_distill',
          description:
            'Run one offline sleep cycle: distil duplicate episodes into summary nodes and let active forgetting fade what no longer matters. Originals are never deleted, only marked as distilled into the summary.',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, result) => [
              { type: 'text', text: `neuro-mem: distilled ${String(result?.distilled ?? 0)}, faded ${String(result?.faded ?? 0)}` },
            ],
          },
          async execute() {
            try {
              return brain.runSleepCycle()
            } catch (error) {
              return { distilled: 0, faded: 0, error: String(error?.message ?? error) }
            }
          },
        }),
      )

      // --- reconsolidation_view: the append-only trace -------------------
      disposers.push(
        registerTool({
          name: 'reconsolidation_view',
          description:
            'Show how a memory changed over time. Every recall that rewrites a node appends before/after/cue/delta; the old version is never lost. Use when the user asks what changed or why.',
          parameters: {
            type: 'object',
            properties: {
              node: { type: 'string', description: 'Node id; omit to see the most recent traces overall.' },
              limit: { type: 'number', description: 'Maximum traces (default 20, max 100).' },
            },
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                traces: { type: 'array', items: { type: 'object', additionalProperties: true } },
                stats: { type: 'object', additionalProperties: true },
              },
              additionalProperties: true,
            },
            render: (_args, result) => [
              { type: 'text', text: `neuro-mem: ${String(result?.traces?.length ?? 0)} reconsolidation trace(s)` },
            ],
          },
          async execute(args) {
            try {
              const limit = Math.max(1, Math.min(100, Number(args?.limit ?? 20)))
              const all = store.readLines(store.tracePath, 400)
              const nodeId = typeof args?.node === 'string' && args.node !== '' ? args.node : null
              const filtered = nodeId === null ? all : all.filter((t) => t?.node === nodeId)
              return { traces: filtered.slice(-limit), stats: brain.traceSummary() }
            } catch (error) {
              return { traces: [], stats: {}, error: String(error?.message ?? error) }
            }
          },
        }),
      )

      return () => {
        for (const dispose of disposers) {
          if (typeof dispose === 'function') dispose()
        }
      }
    })
  }

  log.info?.(`neuro-mem: graph ready with ${engine.graph.nodes.length} nodes at ${store.dataRoot}`)
}
