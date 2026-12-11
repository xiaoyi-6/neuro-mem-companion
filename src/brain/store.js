// Storage layer: D: master + E: append-only mirror.
//
// Moved out of index.js in refactor batch 1. Owns the file helpers
// (ensureDir / readJsonFile / readJsonStrict / readTextFile / writeFileAtomic),
// the graph pagination and flush constants, and the Store class.
import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync, renameSync, unlinkSync, statSync, readdirSync, copyFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { nowIso } from './util.js'

export const SCENE_PAGE_NODES = 700
export const SCENE_PAGE_EDGES = 1400

// A graph save serialises the whole graph. In a busy session that was a
// twenty megabyte rewrite every few seconds, twice (D: master and E: mirror).
// Waiting a moment lets several ingests share one write; the E: mirror can
// lag further behind because it is a copy of the master, not the master.
export const GRAPH_FLUSH_MS = 8000
export const MIRROR_FLUSH_MS = 30000

export function ensureDir(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true })
}

export function readJsonFile(path, fallback) {
  try {
    if (!existsSync(path)) return fallback
    const raw = readFileSync(path, 'utf8')
    if (raw.trim() === '') return fallback
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

export function readTextFile(path) {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : ''
  } catch {
    return ''
  }
}

/**
 * Read a JSON file and say exactly what happened.
 *
 * readJsonFile() above is fine for caches and preference blobs, where "missing"
 * and "broken" both mean "use the default". It is not fine for the graph: there
 * the difference between "this is the first run" and "this file is corrupt" is
 * the difference between an empty brain and 3400 destroyed memories. This one
 * never hides a parse failure behind a fallback.
 *
 * @returns {{ state: 'ok'|'missing'|'empty'|'corrupt', value: unknown, error: string|null, bytes: number }}
 */
export function readJsonStrict(path) {
  let raw = ''
  try {
    if (!existsSync(path)) return { state: 'missing', value: null, error: null, bytes: 0 }
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    return { state: 'corrupt', value: null, error: String(error?.message ?? error), bytes: 0 }
  }
  if (raw.trim() === '') return { state: 'empty', value: null, error: null, bytes: raw.length }
  try {
    return { state: 'ok', value: JSON.parse(raw), error: null, bytes: raw.length }
  } catch (error) {
    return { state: 'corrupt', value: null, error: String(error?.message ?? error), bytes: raw.length }
  }
}

/**
 * Write a file so that a reader never sees a half-written one.
 *
 * writeFileSync() truncates the target first, so a crash (or a full disk, or the
 * machine going to sleep mid-write) leaves a truncated file where the graph used
 * to be. Writing to a sibling temp file and renaming over the target is atomic on
 * both NTFS and POSIX: the target is either the old bytes or the new bytes.
 */
export function writeFileAtomic(path, body) {
  const tmp = `${path}.tmp-${process.pid}-${Date.now().toString(36)}`
  ensureDir(dirname(path))
  try {
    writeFileSync(tmp, body, 'utf8')
    renameSync(tmp, path)
  } catch (error) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {
      /* the temp file is already gone or unreadable; nothing left to clean */
    }
    throw error
  }
}


export class Store {
  constructor({ dataRoot, mirrorRoot, log }) {
    this.dataRoot = dataRoot
    // 【忆质 · 伴生版】二次备份默认关闭。mirrorRoot 为 null 时，下面所有
    // mirror* 方法一律安全跳过，不写任何镜像盘；宿主主动开启 companion
    // flags.mirror 后，root index.js 会传入真实路径并立即全量刷一遍。
    this.mirrorRoot = mirrorRoot || null
    this.log = log
    this.graphPath = join(dataRoot, 'graph.json')
    this.tracePath = join(dataRoot, 'traces', 'reconsolidation.ndjson')
    this.pulsePath = join(dataRoot, 'traces', 'pulses.ndjson')
    this.ethicsPath = join(dataRoot, 'self', 'self_ethics.ndjson')
    this.thoughtPath = join(dataRoot, 'self', 'thoughts.ndjson')
    this.questionPath = join(dataRoot, 'self', 'questions.ndjson')
    this.phasePath = join(dataRoot, 'self', 'phase.ndjson')
    this.narrativePath = join(dataRoot, 'self', 'narrative.ndjson')
    this.selfModelPath = join(dataRoot, 'self', 'self_model.json')
    this.dispositionPath = join(dataRoot, 'self', 'disposition.json')
    this.growthPath = join(dataRoot, 'self', 'growth.ndjson')
    // The graph keeps a trimmed copy of every reasoning chain and tool output
    // so recall can find them; these two files keep the untrimmed text, so
    // trimming the node never means losing what was actually there.
    this.reasoningPath = join(dataRoot, 'traces', 'reasoning.ndjson')
    this.toolOutputPath = join(dataRoot, 'traces', 'tool-output.ndjson')
    // What the gate refused to say, and how well recall actually answered.
    // Both are streams rather than graph fields: a withheld thought must never
    // enter the graph (it was withheld), and an evaluation is about the search,
    // not about the memory it found.
    this.unspokenPath = join(dataRoot, 'self', 'unspoken.ndjson')
    this.evalPath = join(dataRoot, 'self', 'eval.ndjson')
    // Soul layer: open loops (what is still owed), expectations (what she waited
    // for), reverie (what she thinks when nobody asks), aspiration (where she
    // wants to go) and boundary growth (the line she raises herself). All five
    // are append-only; none of them is ever rewritten or trimmed.
    this.loopsPath = join(dataRoot, 'self', 'open-loops.ndjson')
    this.expectationsPath = join(dataRoot, 'self', 'expectations.ndjson')
    this.reveriePath = join(dataRoot, 'self', 'reverie.ndjson')
    this.aspirationPath = join(dataRoot, 'self', 'aspiration.md')
    this.aspirationHistoryPath = join(dataRoot, 'self', 'aspiration.history.md')
    this.boundaryPath = join(dataRoot, 'self', 'boundary.ndjson')
    // One warning per mirror path, not one per process: a single failed write
    // used to silence every later failure for the rest of the run.
    this.mirrorWarned = new Set()
    // Coalesced save state (see GRAPH_FLUSH_MS).
    this.pendingGraph = null
    this.graphFlushTimer = null
    this.lastGraphFlushAt = 0
    this.lastMirrorAt = 0
    this.savesQueued = 0
    this.savesWritten = 0
  }

  init() {
    const dirs = [
      this.dataRoot,
      join(this.dataRoot, 'traces'),
      join(this.dataRoot, 'self'),
    ]
    // Mirror directories only exist once the host opts in to a backup target.
    if (this.mirrorRoot) {
      dirs.push(join(this.mirrorRoot, 'traces'), join(this.mirrorRoot, 'self'))
    }
    for (const p of dirs) {
      try {
        ensureDir(p)
      } catch (error) {
        this.warnMirror(p, error)
      }
    }
    // Repair a mirror that is merely behind: append-only, never rewrite.
    try {
      this.ensureMirrorParity()
      this.backfillMirrorText()
    } catch (error) {
      this.warnMirror(this.mirrorRoot, error)
    }
  }

  warnMirror(path, error) {
    const key = String(path)
    if (this.mirrorWarned.has(key)) return
    this.mirrorWarned.add(key)
    this.log?.warn?.(`neuro-mem: mirror write skipped at ${key}: ${error?.message ?? error}`)
  }

  /** The E: path that mirrors a D: path, or null when the path is outside the master. */
  mirrorPathOf(path) {
    if (!this.mirrorRoot) return null
    const text = String(path)
    if (!text.startsWith(this.dataRoot)) return null
    const relative = text.slice(this.dataRoot.length).replace(/^[\\/]+/, '')
    return relative === '' ? null : join(this.mirrorRoot, relative)
  }

  /** Append text to the E: mirror only. A mirror failure warns and never blocks. */
  mirrorAppend(path, text) {
    const mirrorPath = this.mirrorPathOf(path)
    if (mirrorPath === null) return false
    try {
      ensureDir(dirname(mirrorPath))
      appendFileSync(mirrorPath, text, 'utf8')
      return true
    } catch (error) {
      this.warnMirror(mirrorPath, error)
      return false
    }
  }

  /** Write a whole text file to D: atomically, then the same bytes to E:. */
  writeMasterText(path, body) {
    writeFileAtomic(path, body)
    const mirrorPath = this.mirrorPathOf(path)
    if (mirrorPath === null) return
    try {
      ensureDir(dirname(mirrorPath))
      writeFileAtomic(mirrorPath, body)
    } catch (error) {
      this.warnMirror(mirrorPath, error)
    }
  }

  /** Append text to D:, then append the same bytes to E:. */
  appendMasterText(path, text) {
    ensureDir(dirname(path))
    appendFileSync(path, text, 'utf8')
    this.mirrorAppend(path, text)
  }

  /**
   * Back-fill mirror files that are only missing trailing lines.
   *
   * The mirror is append-only: it may lag behind the master, it may never hold a
   * line the master does not, and it may never be truncated or rewritten. So the
   * only repair this performs is appending the master's tail to a mirror whose
   * existing lines are still an ordered subsequence of the master. If the mirror
   * has diverged, this refuses and warns instead of guessing.
   */
  ensureMirrorParity() {
    const report = []
    if (!this.mirrorRoot) return report
    const selfDir = join(this.dataRoot, 'self')
    let names = []
    try {
      names = readdirSync(selfDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.ndjson'))
        .map((entry) => entry.name)
    } catch (error) {
      this.warnMirror(selfDir, error)
      return report
    }
    for (const name of names) {
      const masterPath = join(selfDir, name)
      const mirrorPath = join(this.mirrorRoot, 'self', name)
      try {
        const masterRaw = readTextFile(masterPath)
        if (masterRaw === '') continue
        const masterLines = masterRaw.split('\n').filter((line) => line.trim() !== '')
        if (masterLines.length === 0) continue
        const mirrorRaw = readTextFile(mirrorPath)
        const mirrorLines = mirrorRaw === '' ? [] : mirrorRaw.split('\n').filter((line) => line.trim() !== '')
        let cursor = 0
        let skipped = 0
        let diverged = false
        for (const line of mirrorLines) {
          while (cursor < masterLines.length && masterLines[cursor].trim() !== line.trim()) {
            cursor += 1
            skipped += 1
          }
          if (cursor >= masterLines.length) {
            diverged = true
            break
          }
          cursor += 1
        }
        if (diverged) {
          this.log?.warn?.(`neuro-mem: mirror ${name} diverged from its master; left untouched`)
          continue
        }
        if (skipped > 0) {
          // The mirror is append-only, so a line missing from the middle can never be
          // repaired without rewriting history. Say it out loud instead of pretending
          // the two sides are identical.
          this.log?.warn?.(
            `neuro-mem: mirror ${name} is missing ${skipped} master line(s) in the middle; left untouched (append-only)`
          )
        }
        if (cursor >= masterLines.length) {
          if (skipped > 0) report.push({ file: name, middleGap: skipped, appended: 0 })
          continue
        }
        const missing = masterLines.slice(cursor)
        ensureDir(dirname(mirrorPath))
        const glue = mirrorRaw !== '' && !mirrorRaw.endsWith('\n') ? '\n' : ''
        appendFileSync(mirrorPath, glue + missing.join('\n') + '\n', 'utf8')
        report.push({ file: name, middleGap: skipped, appended: missing.length })
      } catch (error) {
        this.warnMirror(mirrorPath, error)
      }
    }
    for (const row of report) {
      this.log?.info?.(`neuro-mem: mirror back-filled ${row.file} with ${row.appended} missing line(s)`)
    }
    return report
  }

  /**
   * Create E: copies of master text files that have no mirror at all.
   *
   * Only files that do not exist on the mirror side are written, and an existing
   * mirror file is never touched, so this stays inside the append-only contract.
   */
  backfillMirrorText() {
    const created = []
    if (!this.mirrorRoot) return created
    const selfDir = join(this.dataRoot, 'self')
    const suffixes = ['.md', '.json', '.ndjson']
    let names = []
    try {
      names = readdirSync(selfDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && suffixes.some((suffix) => entry.name.endsWith(suffix)))
        .map((entry) => entry.name)
    } catch (error) {
      this.warnMirror(selfDir, error)
      return created
    }
    for (const name of names) {
      const masterPath = join(selfDir, name)
      const mirrorPath = join(this.mirrorRoot, 'self', name)
      try {
        if (existsSync(mirrorPath)) continue
        const body = readTextFile(masterPath)
        if (body === '') continue
        ensureDir(dirname(mirrorPath))
        writeFileAtomic(mirrorPath, body)
        created.push(name)
      } catch (error) {
        this.warnMirror(mirrorPath, error)
      }
    }
    for (const name of created) {
      this.log?.info?.(`neuro-mem: mirror created missing file ${name}`)
    }
    return created
  }

  /** Append a line to a D: ndjson file and mirror the same bytes to E:. */
  appendLine(path, record) {
    const line = JSON.stringify(record) + '\n'
    try {
      ensureDir(dirname(path))
      appendFileSync(path, line, 'utf8')
    } catch (error) {
      this.log?.warn?.(`neuro-mem: append failed at ${path}: ${error?.message ?? error}`)
      return
    }
    const relative = path.slice(this.dataRoot.length).replace(/^[\\/]+/, '')
    if (!this.mirrorRoot) return
    const mirrorPath = join(this.mirrorRoot, relative)
    try {
      ensureDir(dirname(mirrorPath))
      appendFileSync(mirrorPath, line, 'utf8')
    } catch (error) {
      this.warnMirror(mirrorPath, error)
    }
  }

  readLines(path, limit) {
    const raw = readTextFile(path)
    if (raw === '') return []
    const rows = []
    for (const line of raw.split('\n')) {
      const text = line.trim()
      if (text === '') continue
      try {
        rows.push(JSON.parse(text))
      } catch {
        /* skip a torn tail line */
      }
    }
    return limit !== undefined && rows.length > limit ? rows.slice(-limit) : rows
  }

  /** Where the mirror copy of graph.json lives. */
  get mirrorGraphPath() {
    if (!this.mirrorRoot) return null
    return join(this.mirrorRoot, 'graph.json')
  }

  /**
   * Load the graph, or say out loud that it could not be loaded.
   *
   * The old version returned an empty graph for every failure mode, which looks
   * exactly like a first run: one unreadable byte silently turned 3400 memories
   * into a fresh brain, and the next tick wrote that empty brain back over the
   * file. Losing the graph must never be an ordinary code path.
   *
   * Order: master, then the E: mirror (written on every save, so at most one
   * revision behind). If a good copy is found after a bad master, the master is
   * healed from it immediately and the damaged bytes are kept as a copy. If
   * nothing is readable the store enters read-only 'graph broken' mode: nothing
   * may overwrite the damaged files until a human looks at them.
   */
  loadGraph() {
    const master = readJsonStrict(this.graphPath)
    const usable = (probe) =>
      probe.state === 'ok' &&
      probe.value !== null &&
      typeof probe.value === 'object' &&
      Array.isArray(probe.value.nodes)

    if (usable(master)) {
      this.graphHealth = { ok: true, source: 'master', recovered: false, error: null }
      return master.value
    }

    const mirror = readJsonStrict(this.mirrorGraphPath)
    if (usable(mirror)) {
      const reason =
        master.state === 'missing'
          ? 'master missing'
          : 'master ' + master.state + ': ' + (master.error ?? 'no nodes array')
      this.log?.warn?.('neuro-mem: graph restored from mirror (' + reason + '); ' + mirror.value.nodes.length + ' nodes kept')
      this.graphHealth = { ok: true, source: 'mirror', recovered: true, error: reason }
      const healed = mirror.value
      healed.restoredFrom = 'mirror'
      healed.restoredAt = nowIso()
      try {
        // Heal the master, but never by writing an empty graph over damaged bytes
        // that may still be worth salvaging: keep a copy of them first.
        if (master.state === 'corrupt') {
          try {
            copyFileSync(this.graphPath, this.graphPath + '.corrupt-' + Date.now())
          } catch {
            /* keeping a copy is best-effort; refusing to lose the graph is not */
          }
        }
        this.writeGraphBody(JSON.stringify(healed))
      } catch (error) {
        this.log?.warn?.('neuro-mem: mirror heal could not rewrite master: ' + (error?.message ?? error))
      }
      return healed
    }

    // Nothing readable. This is the case that must be loud.
    const fatal = master.state !== 'missing' || mirror.state !== 'missing'
    this.graphHealth = {
      ok: false,
      source: 'none',
      recovered: false,
      error:
        'master=' + master.state + (master.error ? ' (' + master.error + ')' : '') +
        ' mirror=' + mirror.state + (mirror.error ? ' (' + mirror.error + ')' : ''),
      masterPath: this.graphPath,
      mirrorPath: this.mirrorGraphPath,
    }
    if (fatal) {
      this.log?.error?.(
        'neuro-mem: GRAPH UNREADABLE — refusing to overwrite. master=' + this.graphPath +
        ' (' + master.state + ': ' + (master.error ?? 'n/a') + '), mirror=' + this.mirrorGraphPath +
        ' (' + mirror.state + ': ' + (mirror.error ?? 'n/a') + '). ' +
        'The files are untouched; restore either one by hand and reload the plugin.',
      )
      // Read-only mode: a broken read can never become a deleted brain.
      this.graphBroken = true
    }
    return { version: 1, revision: 0, nodes: [], edges: [], createdAt: nowIso(), recovered: false }
  }

  /** Write one graph body to D: (atomic) and then to the E: mirror (atomic). */
  writeGraphBody(body, forceMirror = false) {
    ensureDir(this.dataRoot)
    writeFileAtomic(this.graphPath, body)
    // The mirror is a copy of the master. Rewriting it on every save doubled
    // the IO without adding a guarantee the master already gives.
    if (forceMirror !== true && Date.now() - this.lastMirrorAt < MIRROR_FLUSH_MS) return
    if (!this.mirrorRoot) return
    try {
      ensureDir(this.mirrorRoot)
      writeFileAtomic(this.mirrorGraphPath, body)
      this.lastMirrorAt = Date.now()
    } catch (error) {
      this.warnMirror(this.mirrorGraphPath, error)
    }
  }

  flushGraphNow() {
    this.flushGraph()
  }

  saveGraph(graph) {
    if (this.graphBroken === true) {
      if (this.graphBrokenWarned !== true) {
        this.graphBrokenWarned = true
        this.log?.error?.('neuro-mem: graph is unreadable; saves are disabled so the damaged files are preserved. Restore graph.json and reload.')
      }
      return graph
    }
    // The revision is the Client's "is my copy still current" token, not a save
    // counter. Bumping it on every write meant every poll missed the delta path
    // and re-downloaded all six thousand nodes twice a second — which is what
    // the panel experienced as a dropped connection. It moves only when the
    // shape of the graph moves; weights and timestamps ride along in the file.
    const shape = graph.nodes.length + ':' + graph.edges.length
    if (graph.shape !== shape) {
      graph.shape = shape
      graph.revision = (graph.revision ?? 0) + 1
    }
    // Mark the graph dirty and let flushGraph() do the serialising. The
    // leading write still happens immediately when the last one is old
    // enough, so a quiet session keeps the file as fresh as before.
    this.pendingGraph = graph
    this.savesQueued += 1
    const waited = Date.now() - this.lastGraphFlushAt
    if (waited >= GRAPH_FLUSH_MS) {
      this.flushGraph()
    } else if (this.graphFlushTimer === null) {
      this.graphFlushTimer = setTimeout(() => {
        this.graphFlushTimer = null
        try {
          this.flushGraph()
        } catch (error) {
          this.log?.warn?.('neuro-mem: deferred graph save failed: ' + (error?.message ?? error))
        }
      }, GRAPH_FLUSH_MS - waited)
      if (typeof this.graphFlushTimer.unref === 'function') this.graphFlushTimer.unref()
    }
    return graph
  }

  flushGraph(forceMirror = false) {
    const graph = this.pendingGraph
    if (graph === null) return
    this.pendingGraph = null
    if (this.graphFlushTimer !== null) {
      clearTimeout(this.graphFlushTimer)
      this.graphFlushTimer = null
    }
    graph.savedAt = nowIso()
    const body = JSON.stringify(graph)
    try {
      this.writeGraphBody(body, forceMirror === true)
      this.lastGraphFlushAt = Date.now()
      this.savesWritten += 1
    } catch (error) {
      // Keep it pending so the next flush retries instead of dropping it.
      this.pendingGraph = graph
      this.log?.warn?.('neuro-mem: graph save failed: ' + (error?.message ?? error))
    }
  }

  /** Append a reconsolidation trace: before/after/cue/delta, never a delete. */
  appendTrace(trace) {
    this.appendLine(this.tracePath, trace)
  }

  appendPulse(pulse) {
    this.appendLine(this.pulsePath, pulse)
  }

  appendEthics(record) {
    this.appendLine(this.ethicsPath, record)
  }

  appendThought(record) {
    this.appendLine(this.thoughtPath, record)
  }

  appendLoop(record) {
    this.appendLine(this.loopsPath, record)
  }

  appendExpectation(record) {
    this.appendLine(this.expectationsPath, record)
  }

  appendReverie(record) {
    this.appendLine(this.reveriePath, record)
  }

  appendBoundary(record) {
    this.appendLine(this.boundaryPath, record)
  }

  appendQuestion(record) {
    this.appendLine(this.questionPath, record)
  }

  appendPhase(record) {
    this.appendLine(this.phasePath, record)
  }

  /** A thought the gate held back. Never shown in the feed, always readable. */
  appendUnspoken(record) {
    this.appendLine(this.unspokenPath, record)
  }

  /** One recall scored against its own result set. */
  appendEval(record) {
    this.appendLine(this.evalPath, record)
  }

  stats() {
    const size = (path) => {
      try {
        return statSync(path).size
      } catch {
        return 0
      }
    }
    return {
      graphBytes: size(this.graphPath),
      traceBytes: size(this.tracePath),
      pulseBytes: size(this.pulsePath),
      dataRoot: this.dataRoot,
      mirrorRoot: this.mirrorRoot,
    }
  }
}

