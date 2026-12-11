/**
 * NeuroMem · 承诺账本 + 可信度 + 别名 + 记忆分栏
 *
 * 这一层回答四个「她到底知道什么」的问题，全部是数据层，不碰渲染：
 *
 *   1. promise  谁答应谁什么、还欠着还是已经兑现。一个不记录「我答应过你」的
 *               助手，每次都是第一次见面。
 *   2. confidence 这条记忆有多可信。用户说「对，就是这样」该升，说「不对」该降。
 *               没有这个字段，一条被明确否掉的记忆和一条被确认的记忆一样重。
 *   3. aliases  同一个东西的多个叫法。「脑图」「NeuroMem」「记忆图」指的是同一个
 *               东西，只按 label 匹配会漏掉用户真实使用的词。
 *   4. lane     四类记忆分栏：发生过的事 / 当时的心情 / 你定的规矩 / 答应过的事。
 *               rule 与 promise 是 protected：遗忘与蒸馏永远不许碰。
 *
 * 所有函数都是纯函数（除了显式接收 node 并原地写入的那几个），方便 smoke 直接断言。
 */

/** 四类记忆分栏。 */
export const LANES = ['event', 'mood', 'rule', 'promise']

/** 人类可读的分栏名，面板与注入都用它。 */
export const LANE_LABEL = {
  event: '发生过的事',
  mood: '当时的心情',
  rule: '你定的规矩',
  promise: '答应过的事',
}

/** 可信度：一条新记忆从「不知道真假」开始，而不是从「确定」开始。 */
export const CONFIDENCE_SEED = 0.5
export const CONFIDENCE_FLOOR = 0
export const CONFIDENCE_CEIL = 1
export const CONFIDENCE_UP = 0.15
export const CONFIDENCE_DOWN = -0.2
export const CONFIDENCE_HEDGE = -0.05

/** 用户明确肯定 / 否定 / 含糊的措辞。命中越靠前，越强。 */
const AFFIRM = ['就是这样', '对对对', '没错', '对了', '就是这个', '正确', '正是', '是的', '嗯对', '对的', '好使', '有效']
const DENY = ['不对', '不是这样', '错了', '搞错', '不正确', '并非', '没有这回事', '你记错']
const HEDGE = ['可能是', '大概是', '好像是', '也许', '不确定', '记不清', '似乎是']

/**
 * 从一句用户回复里读可信度调整量。
 *
 * 只在句子足够短的时候生效：一段长解释里出现「不对」多半是在讨论别的事，
 * 不是在纠正这条记忆。
 */
export function confidenceDelta(text, options = {}) {
  const clean = String(text ?? '').trim()
  if (clean === '') return 0
  const cap = Number(options.maxLength ?? 40)
  if (clean.length > cap) return 0
  const lower = clean.toLowerCase()
  for (const word of DENY) if (lower.includes(word)) return CONFIDENCE_DOWN
  for (const word of AFFIRM) if (lower.includes(word)) return CONFIDENCE_UP
  for (const word of HEDGE) if (lower.includes(word)) return CONFIDENCE_HEDGE
  return 0
}

/** 把调整量落到节点上，返回实际变化量（被上下限夹住之后）。 */
export function applyConfidence(node, delta) {
  const before = Number(node.confidence ?? CONFIDENCE_SEED)
  const next = Math.min(CONFIDENCE_CEIL, Math.max(CONFIDENCE_FLOOR, before + Number(delta ?? 0)))
  node.confidence = Math.round(next * 1000) / 1000
  node.confidenceUpdatedAt = new Date().toISOString()
  return Math.round((node.confidence - before) * 1000) / 1000
}

/** 检索时的可信度权重：0.5 可信 = 1.0 倍，最不可信 ~0.7 倍，最可信 ~1.3 倍。 */
export function confidenceWeight(node) {
  const value = Number(node?.confidence ?? CONFIDENCE_SEED)
  return 0.7 + Math.max(0, Math.min(1, value)) * 0.6
}

/**
 * 分栏判定。已有 lane 就尊重它；否则按节点形状推断。
 *
 * persona 与 locked 节点天然是 rule（身份与底线就是规矩），
 * 情绪强的 episode 是 mood，其余是 event。
 */
export function laneOf(node) {
  if (node === null || node === undefined) return 'event'
  if (LANES.includes(node.lane)) return node.lane
  if (node.kind === 'persona') return 'rule'
  if (node.kind === 'promise') return 'promise'
  if (node.kind === 'episode' && Number(node.emotion ?? 0) >= 0.55) return 'mood'
  return 'event'
}

/**
 * 是否受保护：规矩与承诺永不被遗忘、蒸馏、下沉。
 *
 * 这是「不得删除」铁律在数据层的落点：protected 的节点连 salience 都不许被动。
 */
export function isProtectedNode(node) {
  if (node === null || node === undefined) return false
  if (node.protected === true) return true
  if (node.locked === true) return true
  const lane = laneOf(node)
  return lane === 'rule' || lane === 'promise'
}

/* ------------------------------------------------------------------ */
/* 承诺账本                                                            */
/* ------------------------------------------------------------------ */

/** 承诺状态。open 欠着，kept 兑现了，dropped 作废了。 */
export const PROMISE_STATUS = ['open', 'kept', 'dropped']

/** 用户的承诺触发词（用户答应她，或者要求她答应）。 */
const USER_PROMISE_CUES = [
  '明天我们', '明天再', '下次我们', '下次再', '以后我们', '以后都',
  '你记得', '记得帮我', '记得提醒', '帮我记', '别忘了', '说好了', '答应我',
]
/** 助手的承诺触发词（她说出口的承诺才算数）。 */
const ASSISTANT_PROMISE_CUES = [
  '我明天', '我下次', '我以后', '我会帮你', '我帮你', '我记得', '我答应', '交给我',
]
/** 兑现触发词：只有用户明确说完成了才算兑现，不能自动过期。 */
const KEEP_CUES = ['做到了', '完成了', '搞定了', '弄好了', '修好了', '已经好了', '兑现了', 'done']
/** 作废触发词：用户主动取消。 */
const DROP_CUES = ['算了', '不用了', '别弄了', '取消吧', '不要了', '先不']

function hitsAny(text, cues) {
  const lower = String(text ?? '').toLowerCase()
  for (const cue of cues) if (lower.includes(cue)) return cue
  return null
}

/**
 * 读一句话里有没有新承诺。
 *
 * 返回 { what, due, cue } 或 null。what 是原句（截断），due 只做粗略的相对日期
 * 解析——这里不追求精确排期，只求「她还记得有这么件事」。
 */
export function detectPromise(text, role) {
  const clean = String(text ?? '').trim()
  if (clean === '' || clean.length < 6) return null
  const cues = role === 'assistant' ? ASSISTANT_PROMISE_CUES : USER_PROMISE_CUES
  const cue = hitsAny(clean, cues)
  if (cue === null) return null
  return {
    what: clean.slice(0, 300),
    due: roughDue(clean),
    cue,
    from: role === 'assistant' ? 'assistant' : 'user',
  }
}

/** 粗略的相对日期：「明天」「后天」「下周」→ ISO 日期；认不出就 null。 */
export function roughDue(text, now = Date.now()) {
  const clean = String(text ?? '')
  const day = 86400000
  const base = new Date(now)
  const offsets = [
    ['后天', 2], ['明天', 1], ['今天', 0], ['今晚', 0],
  ]
  for (const [word, days] of offsets) {
    if (clean.includes(word)) {
      const stamp = new Date(base.getTime() + days * day)
      return stamp.toISOString().slice(0, 10)
    }
  }
  if (clean.includes('下周')) {
    return new Date(base.getTime() + 7 * day).toISOString().slice(0, 10)
  }
  if (clean.includes('下个月')) {
    return new Date(base.getTime() + 30 * day).toISOString().slice(0, 10)
  }
  return null
}

/** 读一句话有没有在结算某条承诺。返回 { status, cue } 或 null。 */
export function detectSettlement(text) {
  const clean = String(text ?? '').trim()
  if (clean === '') return null
  const keep = hitsAny(clean, KEEP_CUES)
  if (keep !== null) return { status: 'kept', cue: keep }
  const drop = hitsAny(clean, DROP_CUES)
  if (drop !== null) return { status: 'dropped', cue: drop }
  return null
}

/** 造一条承诺节点（还没进图，由调用方 addNode/link）。 */
export function promisePayload(detected, options = {}) {
  const now = options.now ?? new Date().toISOString()
  const what = String(detected?.what ?? '').slice(0, 300)
  const from = detected?.from === 'assistant' ? 'assistant' : 'user'
  return {
    label: '承诺 · ' + what.slice(0, 60),
    organ: 'hippocampus',
    kind: 'promise',
    tags: ['promise', 'lane:promise', 'from:' + from],
    content: what,
    promise: {
      from,
      to: from === 'user' ? 'assistant' : 'user',
      what,
      due: detected?.due ?? null,
      status: 'open',
      openedAt: now,
      closedAt: null,
      cue: detected?.cue ?? null,
    },
    lane: 'promise',
    protected: true,
    confidence: CONFIDENCE_SEED,
  }
}

/** 未结算的承诺（按开启时间排序，最老的在前）。 */
export function openPromises(nodes) {
  return (nodes ?? [])
    .filter((n) => n !== null && n !== undefined && n.kind === 'promise' && (n.promise?.status ?? 'open') === 'open')
    .sort((a, b) => String(a.promise?.openedAt ?? '').localeCompare(String(b.promise?.openedAt ?? '')))
}

/** 各种分栏与承诺状态的计数，给 status 与面板用。 */
export function ledgerReport(nodes) {
  const list = nodes ?? []
  const byLane = { event: 0, mood: 0, rule: 0, promise: 0 }
  let open = 0
  let kept = 0
  let dropped = 0
  let protectedCount = 0
  let lowConfidence = 0
  for (const node of list) {
    if (node === null || node === undefined) continue
    const lane = laneOf(node)
    byLane[lane] = (byLane[lane] ?? 0) + 1
    if (isProtectedNode(node)) protectedCount += 1
    if (Number(node.confidence ?? CONFIDENCE_SEED) < 0.35) lowConfidence += 1
    if (node.kind === 'promise') {
      const status = node.promise?.status ?? 'open'
      if (status === 'open') open += 1
      else if (status === 'kept') kept += 1
      else if (status === 'dropped') dropped += 1
    }
  }
  return { lanes: byLane, promises: { open, kept, dropped }, protectedCount, lowConfidence }
}

/** 别名归一：去重、去空、保序、单条最长 24 字。 */
export function normalizeAliases(input) {
  const list = Array.isArray(input) ? input : String(input ?? '').split(/[,，;；\s]+/)
  const seen = new Set()
  const out = []
  for (const raw of list) {
    const value = String(raw ?? '').trim()
    if (value === '') continue
    const key = value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(value.slice(0, 24))
    if (out.length >= 12) break
  }
  return out
}

/** 一个节点所有可被检索到的字符串（label + content + tags + aliases）。 */
export function searchableText(node) {
  const parts = [
    String(node?.label ?? ''),
    String(node?.content ?? ''),
    (node?.tags ?? []).join(' '),
    (node?.aliases ?? []).join(' '),
  ]
  return parts.join(' ').toLowerCase()
}
