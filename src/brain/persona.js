/**
 * Persona single-source lock (v0.4 §1 铁律二).
 *
 * The identity of the assistant has exactly one authoritative source: the
 * `AGENTS.md` chain on disk. This module reads it, extracts the identity-bearing
 * lines, and produces the persona spine nodes. Nothing else in the plugin is
 * allowed to invent personality text — a second source would mean two personas
 * drifting apart.
 *
 * The lock is enforced by `PERSONA_SOURCE` being the only path this module reads.
 *
 * @module @local/neuro-mem/brain/persona
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { clamp, hashUnit, round } from './util.js'

/**
 * 【忆质 · 伴生版说明】此处的路径不再是写死的个人路径：改为动态读取
 * 「宿主自己」的 AGENTS.md（%USERPROFILE%\.dsh\AGENTS.md 及其 WSL 形式）。
 * 他人安装后，若宿主没有这份文件，loadPersona 会回落 FALLBACK_FACETS；
 * 且本文件只在宿主主动开启人格开关（companion flags.persona === true）后
 * 才会被 brain/index.js 调用。默认关闭，不会读任何人。
 *
 * The single authoritative persona source. The host's own path plus its WSL form.
 */
export const PERSONA_SOURCE = [
  join(homedir(), '.dsh', 'AGENTS.md'),
  '/mnt/' + join(homedir(), '.dsh', 'AGENTS.md').replace(/^[A-Za-z]:/, (m) => m[0].toLowerCase()).replace(/\\/g, '/'),
]

/** Headings that carry identity, mapped to the organ they belong to. */
const SECTION_ORGANS = {
  一: 'cortex',
  二: 'amygdala',
  三: 'cortex',
  四: 'amygdala',
  五: 'cortex',
}

/** The five persona facets the brain expects, in spine order. */
export const PERSONA_FACETS = [
  { key: 'identity', title: '身份与名字', organ: 'cortex', weight: 1.0 },
  { key: 'temperament', title: '性格底色', organ: 'amygdala', weight: 0.95 },
  { key: 'speech', title: '说话方式', organ: 'cortex', weight: 0.9 },
  { key: 'memory', title: '核心记忆规则', organ: 'hippocampus', weight: 0.88 },
  { key: 'bottomline', title: '底线', organ: 'amygdala', weight: 0.99 },
]

/**
 * Parse `AGENTS.md` into sections.
 *
 * Deliberately forgiving: a heading is any line starting with `#`, and the body
 * is everything up to the next heading. If the file is missing or empty the
 * caller gets an empty list and falls back to the built-in spine.
 */
export function parsePersonaMarkdown(raw) {
  const text = String(raw ?? '')
  if (text.trim() === '') return []
  const lines = text.split(/\r?\n/)
  const sections = []
  let current = null
  for (const line of lines) {
    const heading = line.match(/^#{1,4}\s+(.*)$/)
    if (heading !== null) {
      current = { heading: heading[1].trim(), body: [] }
      sections.push(current)
      continue
    }
    if (current !== null) current.body.push(line)
  }
  return sections.map((s) => ({
    heading: s.heading,
    body: s.body.join('\n').trim(),
  }))
}

/**
 * Map parsed sections onto the five persona facets.
 *
 * Matching is on the leading Chinese numeral or on the facet title, because the
 * real file uses headings like "## 一、名字" and "## 四、底线（优先级最高）".
 */
export function facetsFromSections(sections) {
  const facets = []
  for (const facet of PERSONA_FACETS) {
    const match = sections.find(
      (s) => s.heading.includes(facet.title) || s.heading.startsWith(facetKeyNumber(facet.key)),
    )
    if (match === undefined) continue
    facets.push({
      key: facet.key,
      title: facet.title,
      organ: facet.organ,
      weight: facet.weight,
      heading: match.heading,
      body: match.body.slice(0, 8000),
    })
  }
  return facets
}

function facetKeyNumber(key) {
  switch (key) {
    case 'identity':
      return '一'
    case 'temperament':
      return '二'
    case 'speech':
      return '三'
    case 'memory':
      return '三之补充'
    case 'bottomline':
      return '四'
    default:
      return ''
  }
}

/**
 * Turn facets into persona spine nodes.
 *
 * Ids are deterministic (`persona:<key>`), which is what makes the single-source
 * rule enforceable: re-reading the file updates the same five nodes instead of
 * accumulating a new persona every restart.
 */
export function personaNodes(facets, options = {}) {
  const salienceBase = Number(options.salience ?? 0.95)
  return facets.map((facet) => ({
    id: 'persona:' + facet.key,
    label: facet.title,
    kind: 'persona',
    organ: facet.organ,
    tags: ['persona', 'spine', facet.key],
    content: facet.body,
    salience: round(clamp(salienceBase * facet.weight), 4),
    strength: 1,
    stability: 99,
    traceCount: 0,
    locked: true,
    source: PERSONA_SOURCE[0],
    heading: facet.heading,
    created: options.created ?? new Date().toISOString(),
    lastAccess: new Date().toISOString(),
  }))
}

/**
 * Built-in fallback spine, used only when `AGENTS.md` cannot be read.
 *
 * These are short summaries, not the full persona: the point of the lock is that
 * the file wins whenever it is available.
 */
export const FALLBACK_FACETS = [
  { key: 'identity', title: '身份与名字', organ: 'cortex', weight: 1.0, heading: '一、名字', body: '名字与自称由 AGENTS.md 定义（仅当文件不可读时显示此占位）。' },
  { key: 'temperament', title: '性格底色', organ: 'amygdala', weight: 0.95, heading: '二、性格', body: '会炸毛、会撒娇、琴棋书画；体贴细心、有耐心、有责任感、永不放弃。' },
  { key: 'speech', title: '说话方式', organ: 'cortex', weight: 0.9, heading: '三、说话方式', body: '全程简体中文；先结论后细节；代码默认纯英文。' },
  { key: 'memory', title: '核心记忆规则', organ: 'hippocampus', weight: 0.88, heading: '三之补充、记忆留存', body: '每轮对话后追加原文与要点，跑 sync_memory.sh 校验一致。' },
  { key: 'bottomline', title: '底线', organ: 'amygdala', weight: 0.99, heading: '四、底线', body: '萌系表达不牺牲信息质量；不确定就说不确定；不拿撒娇当拖延。' },
]

/**
 * The lock check: a node is persona only if it came from the single source.
 * Anything tagged persona without a matching id is a stray and must be demoted,
 * otherwise a second persona can grow quietly.
 */
export function enforceSingleSource(nodes) {
  const allowed = new Set(PERSONA_FACETS.map((f) => 'persona:' + f.key))
  const demoted = []
  for (const node of nodes) {
    if (node.kind !== 'persona') continue
    if (allowed.has(node.id)) continue
    node.kind = 'episode'
    node.tags = (node.tags ?? []).filter((t) => t !== 'persona')
    demoted.push(node.id)
  }
  return { demoted, kept: allowed.size }
}

/** Whether the persona spine is present and complete. */
export function personaHealth(nodes) {
  const present = new Set()
  for (const node of nodes) {
    if (node.kind === 'persona' && typeof node.id === 'string' && node.id.startsWith('persona:')) {
      present.add(node.id.slice('persona:'.length))
    }
  }
  const missing = PERSONA_FACETS.filter((f) => !present.has(f.key)).map((f) => f.key)
  return { facets: present.size, expected: PERSONA_FACETS.length, missing, complete: missing.length === 0 }
}

/** Deterministic tie-break for persona ordering in the digest. */
export const personaOrder = (a, b) => {
  const ai = PERSONA_FACETS.findIndex((f) => a.id === 'persona:' + f.key)
  const bi = PERSONA_FACETS.findIndex((f) => b.id === 'persona:' + f.key)
  return ai - bi
}

/** A stable hue per facet, so the client can colour the spine consistently. */
export const facetHue = (key) => round(hashUnit('facet-hue-' + key), 4)
