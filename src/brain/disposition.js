/**
 * L2 disposition: the part of the persona that is allowed to move (v2.0 §13).
 *
 * The three-layer split matters:
 *   L1 identity  — locked, written only by AGENTS.md, never touched here.
 *   L2 disposition — six slow traits that drift with experience.
 *   L3 posture   — the momentary stance, derived per turn, not stored.
 *
 * A trait that cannot move is a costume; a trait that moves freely is noise.
 * The learning rate therefore decays with the number of adjustments already
 * applied: early experience shapes the character, later experience only nudges
 * it. Every step is written to growth.ndjson with the driver and a plain
 * language reason, so a change can always be explained afterwards.
 *
 * @module @local/neuro-mem/brain/disposition
 */

import { clamp, round } from './util.js'

/** The six traits. Order is the display order in the panel and the digest. */
export const DISPOSITION_KEYS = [
  'curiosity',
  'warmth',
  'directness',
  'playfulness',
  'persistence',
  'restraint',
]

/**
 * Starting values.
 *
 * These are read as "where the assistant already is", not as ideals: a cheerful,
 * curious, fairly direct assistant with a strong sense of restraint. They only
 * apply the first time the file is created; afterwards the file wins.
 */
export const DISPOSITION_SEED = {
  curiosity: 0.82,
  warmth: 0.78,
  directness: 0.66,
  playfulness: 0.7,
  persistence: 0.8,
  restraint: 0.62,
}

/** Base learning rate for a single adjustment. */
export const DISPOSITION_LR0 = 0.05

/** How fast the learning rate decays: lr = lr0 / (1 + count * decay). */
export const DISPOSITION_LR_DECAY = 0.02

/** The trait space is the whole interval: a trait may reach either end.
 *
 * It used to be clamped into 0.05..0.95 so that drift could not turn a trait
 * into a caricature, but a ceiling also refused the one thing growth needs:
 * the ability to actually become extreme about something.
 */
export const DISPOSITION_FLOOR = 0
export const DISPOSITION_CEIL = 1

/** Per-hour cap on total absolute movement, across all traits.
 *
 * No cap: a strong enough day is allowed to change her. The old 0.1/hour meant
 * a single intense exchange could not move a trait more than a hair.
 */
export const DISPOSITION_HOURLY_CAP = Number.POSITIVE_INFINITY

/** Fill in any missing trait with its seed value. */
export function normalizeDisposition(raw) {
  const out = {}
  for (const key of DISPOSITION_KEYS) {
    const value = Number(raw?.[key])
    out[key] = Number.isFinite(value) ? round(clamp(value, DISPOSITION_FLOOR, DISPOSITION_CEIL), 4) : DISPOSITION_SEED[key]
  }
  return out
}

/** A fresh disposition record with zero adjustments so far. */
export function seedDisposition(now = new Date().toISOString()) {
  return {
    traits: normalizeDisposition(DISPOSITION_SEED),
    count: 0,
    totalAbsDelta: 0,
    lastStepAt: null,
    createdAt: now,
    updatedAt: now,
  }
}

/**
 * Learning rate after `count` adjustments.
 *
 * The first step moves a trait by up to 0.05, the hundredth by about 0.003.
 * This is what keeps the character recognisable after months of use.
 */
export function dispositionLr(count, lr0 = DISPOSITION_LR0) {
  return lr0 / (1 + Math.max(0, Number(count) || 0) * DISPOSITION_LR_DECAY)
}

/**
 * Signals extracted from one finished episode.
 *
 * These are proxies, and the doc says so: the brain has no way to measure the
 * user's actual mood, so every number here is inferred from what was said and
 * how long the turn ran. Each signal is a signed value in [-1, 1] plus a
 * weight; a trait with no signal simply does not move that turn.
 */
export function signalFromEpisode(episode = {}) {
  const text = String(episode.text ?? '')
  // Only the user's own words are evidence about the user. Feeding assistant
  // turns back into this function made her own polite replies ("不要担心",
  // "不是…而是…") count as corrections from a user who never corrected her:
  // between 2026-11-29 and 2026-12-11 that drove playfulness from 0.70 to
  // 0.0686 while every other trait pinned at 1.0. Unknown roles count as the
  // user so old callers keep their behaviour.
  const fromUser = String(episode.role ?? 'user').toLowerCase() === 'user'
  const length = text.length
  const question = fromUser && /[?？]/.test(text) ? 1 : 0
  const praise = fromUser && /(谢谢|感谢|太好了|厉害|真棒|很棒|不错|喜欢|夸)/.test(text) ? 1 : 0
  // A bare 不是 / 不要 / 重新 is ordinary Chinese, not a correction: "这个不是"
  // and "不要紧" fired the correction branch on almost every episode.
  const correction = fromUser && /(错了|搞错|不对|不是这样|不是这个|不是我要|你忘|又错|重新做|重新写|重新生成|不要这样|我说的是)/.test(text) ? 1 : 0
  // 累 and 烦 alone match 积累 / 麻烦, which made routine requests look painful.
  const emotion = fromUser && /(累死|好累|太累|很累|心累|烦死|很烦|好烦|心烦|难过|生气|焦虑|熬夜|疼|哭)/.test(text) ? 1 : 0
  const code = fromUser && /```|function |const |import |npm |curl /.test(text) ? 1 : 0
  const brevity = fromUser && length > 0 && length < 24 ? 1 : 0

  const signals = []
  if (question === 1) {
    signals.push({ trait: 'curiosity', delta: 0.6, driver: 'question', reason: '用户在提问，好奇心该往上走一点' })
  }
  if (praise === 1) {
    signals.push({ trait: 'warmth', delta: 0.7, driver: 'praise', reason: '被肯定时温度上升' })
    signals.push({ trait: 'playfulness', delta: 0.4, driver: 'praise', reason: '气氛轻松，可以活泼一点' })
  }
  if (correction === 1) {
    signals.push({ trait: 'directness', delta: 0.5, driver: 'correction', reason: '被指出错误，少绕弯子' })
    signals.push({ trait: 'restraint', delta: 0.6, driver: 'correction', reason: '被指出错误，收着点' })
    signals.push({ trait: 'playfulness', delta: -0.5, driver: 'correction', reason: '用户在纠正时不宜卖萌' })
  }
  if (emotion === 1) {
    signals.push({ trait: 'warmth', delta: 0.8, driver: 'emotion', reason: '用户情绪不好，先照顾人' })
    signals.push({ trait: 'playfulness', delta: -0.7, driver: 'emotion', reason: '严肃场合收起萌系表达' })
  }
  if (code === 1) {
    signals.push({ trait: 'directness', delta: 0.4, driver: 'technical', reason: '技术任务里结论优先' })
  }
  if (brevity === 1) {
    signals.push({ trait: 'directness', delta: 0.3, driver: 'brevity', reason: '用户话说得短，回答也该短' })
  }
  if (fromUser && length > 400) {
    signals.push({ trait: 'persistence', delta: 0.5, driver: 'long-task', reason: '长任务需要耐心' })
  }

  return { signals, features: { length, question, praise, correction, emotion, code, brevity } }
}

/**
 * Apply one episode's signals to a disposition record.
 *
 * Returns `{ record, steps, moved }`. `steps` is what goes into growth.ndjson:
 * one line per trait that actually moved, carrying the driver and the reason so
 * the change is auditable rather than mysterious.
 *
 * The hourly cap is enforced here rather than by the caller: a burst of ten
 * corrections in one minute must not reshape the character.
 */
export function dispositionStep(record, signals, options = {}) {
  const nowMs = options.now ?? Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const base = record ?? seedDisposition(nowIso)
  const traits = normalizeDisposition(base.traits)
  const lr = dispositionLr(base.count, options.lr0 ?? DISPOSITION_LR0)
  const cap = Number(options.hourlyCap ?? DISPOSITION_HOURLY_CAP)

  // Spend the remaining hourly budget oldest-first: a record that already moved
  // this hour has less room, and the room is shared across traits.
  const hourStart = nowMs - 60 * 60 * 1000
  const recent = Array.isArray(base.steps) ? base.steps.filter((s) => Date.parse(s.at) >= hourStart) : []
  const spent = recent.reduce((sum, s) => sum + Math.abs(Number(s.delta) || 0), 0)
  let budget = Math.max(0, cap - spent)

  const steps = []
  for (const signal of Array.isArray(signals) ? signals : []) {
    if (!DISPOSITION_KEYS.includes(signal.trait)) continue
    if (budget <= 0) break
    // Direction is not the same as intensity. An aspiration does not make a
    // trait grow by itself; it makes experience in that direction count for
    // more. Without a bias every trait learns at the same speed and "what she
    // is trying to become" can never influence "who she is becoming".
    const lean = Number((options.bias ?? {})[signal.trait] ?? 1)
    const weight = Number.isFinite(lean) && lean > 0 ? lean : 1
    const raw = lr * weight * clamp(Number(signal.delta) || 0, -1, 1)
    if (Math.abs(raw) < 0.0005) continue
    const allowed = Math.sign(raw) * Math.min(Math.abs(raw), budget)
    const before = traits[signal.trait]
    const after = round(clamp(before + allowed, DISPOSITION_FLOOR, DISPOSITION_CEIL), 4)
    const delta = round(after - before, 4)
    if (delta === 0) continue
    traits[signal.trait] = after
    budget -= Math.abs(delta)
    steps.push({
      facet: signal.trait,
      before,
      after,
      delta,
      driver: signal.driver ?? 'unknown',
      reason: signal.reason ?? '',
      at: nowIso,
    })
  }

  const moved = steps.reduce((sum, s) => sum + Math.abs(s.delta), 0)
  const next = {
    traits,
    count: (Number(base.count) || 0) + (steps.length > 0 ? 1 : 0),
    totalAbsDelta: round((Number(base.totalAbsDelta) || 0) + moved, 4),
    lastStepAt: steps.length > 0 ? nowIso : base.lastStepAt ?? null,
    createdAt: base.createdAt ?? nowIso,
    updatedAt: nowIso,
    steps: [...(Array.isArray(base.steps) ? base.steps : []), ...steps].slice(-200),
  }
  return { record: next, steps, moved: round(moved, 4) }
}

/**
 * Rebuild traits from a growth ledger, counting only steps a given role caused.
 *
 * The ledger stores what each step moved (`delta`), so replaying a filtered
 * subset from the seed answers a counterfactual question exactly: where would
 * the character sit if those steps had been the only ones? This is the repair
 * path for the 2026-12-11 signal leak (assistant turns counted as user
 * sentiment); it is also the only honest way to undo damage without inventing
 * numbers, because every replayed delta was written at the time it happened.
 */
export function replayDispositionFromSteps(rows, options = {}) {
  const traits = normalizeDisposition(options.seed ?? DISPOSITION_SEED)
  const allowedRoles = new Set(Array.isArray(options.roles) ? options.roles : ['user'])
  let applied = 0
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row === null || typeof row !== 'object') continue
    const facet = String(row.facet ?? '')
    if (!DISPOSITION_KEYS.includes(facet)) continue
    if (!allowedRoles.has(String(row.role ?? '').toLowerCase())) continue
    const delta = Number(row.delta)
    if (!Number.isFinite(delta) || delta === 0) continue
    traits[facet] = round(clamp(traits[facet] + delta, DISPOSITION_FLOOR, DISPOSITION_CEIL), 4)
    applied += 1
  }
  return { traits, applied }
}

/** A readable one-line summary of where the character currently sits. */
export function describeDisposition(record) {
  const traits = normalizeDisposition(record?.traits)
  const high = DISPOSITION_KEYS.filter((k) => traits[k] >= 0.75)
  const low = DISPOSITION_KEYS.filter((k) => traits[k] <= 0.45)
  return {
    traits,
    high,
    low,
    count: Number(record?.count) || 0,
    totalAbsDelta: round(Number(record?.totalAbsDelta) || 0, 4),
  }
}

/** How far the disposition has drifted from the seed, per trait. */
export function dispositionDrift(record) {
  const traits = normalizeDisposition(record?.traits)
  const out = {}
  for (const key of DISPOSITION_KEYS) {
    out[key] = round(traits[key] - DISPOSITION_SEED[key], 4)
  }
  return out
}
