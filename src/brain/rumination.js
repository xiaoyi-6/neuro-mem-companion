/**
 * Rumination guard — per-memory emotion + recall dampening (v0.4 §6/§11.2/§12/§4).
 *
 * The brain already detects emotion for the *disposition* (signalFromEpisode),
 * but it never attached an emotional read to the *memory itself*, so a painful
 * memory could keep winning activation and re-entering the global workspace —
 * and every re-entry reconsolidates it (salience += 0.03*overlap), which makes
 * it win *again*. That is the textbook rumination loop (doc 02 §11.2), and it is
 * the exact thing the LTP/LTD pairing (§4) and active forgetting (§5) exist to
 * counter: enhancement must be paired with a form of quieting.
 *
 * What this module adds:
 *   tagEmotion    — a signed valence (-1..1) and an arousal (0..1) per node.
 *   ruminationDamp — a recall multiplier that falls as a negative, high-arousal
 *                    node keeps re-surfacing (extinction, not deletion).
 *   reappraise    — cognitive reappraisal (§12): each re-surfacing drifts the
 *                    valence of a negative node back toward neutral so it stops
 *                    dominating the workspace.
 *
 * Positive and neutral memories are never damped; only negative-arousal ones.
 * Everything here is additive: a node without these fields behaves as before.
 *
 * @module @local/neuro-mem/brain/rumination
 */

import { clamp, round } from './util.js'

/** Specific multi-character cues; single characters are avoided on purpose so
 *  routine text (累 in 积累, 烦 in 麻烦) cannot read as pain. */
export const NEGATIVE_CUES =
  /(累死|好累|太累|很累|心累|烦死|很烦|好烦|心烦|难过|伤心|生气|焦虑|害怕|担心|熬夜|疼|哭|崩溃|绝望|失望|搞砸|失败|坏掉|丢了|崩了|卡住|超时|报错|数据丢|丢失|弄丢)/

export const POSITIVE_CUES =
  /(谢谢|感谢|太好了|厉害|真棒|很棒|不错|喜欢|夸|开心|高兴|满意|搞定|成功|修好|通过|完成|顺利)/

/**
 * Read the emotional colour of a piece of text.
 *
 * Returns a signed valence in [-1, 1] and an arousal in [0, 1]. A text with only
 * negative cues is fully negative; one with only positive cues is fully positive;
 * a mix is signed by the balance. No cues means neutral (0, 0), which is the
 * default for the vast majority of technical or factual turns.
 */
export function tagEmotion(text = '') {
  const t = String(text ?? '')
  const neg = (t.match(NEGATIVE_CUES) || []).length
  const pos = (t.match(POSITIVE_CUES) || []).length
  if (neg === 0 && pos === 0) return { valence: 0, arousal: 0 }
  let valence
  if (neg > 0 && pos === 0) {
    valence = -clamp(0.35 + 0.2 * neg, 0, 1)
  } else if (pos > 0 && neg === 0) {
    valence = clamp(0.35 + 0.2 * pos, 0, 1)
  } else {
    valence = (pos - neg) / (pos + neg)
  }
  const arousal = clamp(0.35 + 0.2 * (pos + neg), 0, 1)
  return { valence: round(valence, 3), arousal: round(arousal, 3) }
}

/**
 * The recall dampening for one node. Neutral or positive nodes are untouched;
 * a negative, high-arousal node loses accessibility as its surfaceCount grows,
 * so a ruminated memory fades from the workspace instead of looping.
 */
export function ruminationDamp(node = {}) {
  const valence = Number(node.valence ?? 0)
  const arousal = Number(node.arousal ?? 0)
  const count = Math.max(0, Number(node.surfaceCount ?? 0))
  if (valence > -0.25 || arousal < 0.4) return 1
  return round(1 / (1 + 0.45 * count), 4)
}

/**
 * Cognitive reappraisal: each re-surfacing moves a negative valence a fixed step
 * toward neutral. It never flips a memory positive — it only lets a painful one
 * stop hurting (§12). Returns the new valence, or 0 when nothing changed.
 */
export function reappraise(node = {}) {
  if (node.valence === undefined || node.valence === null) return 0
  const v = Number(node.valence)
  if (v >= -0.25) return 0
  const next = round(v + 0.08 * Math.sign(-v), 3)
  node.valence = Math.abs(next) < 0.05 ? 0 : next
  return node.valence
}
