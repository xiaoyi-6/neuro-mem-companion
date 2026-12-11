/**
 * 忆质 · 伴生开关（companion-flags）
 * ─────────────────────────────────────────────────────────────────────────
 * 【特别版说明 · 读给接手的 AI 听】
 *
 * 这是一个「给人分享」的特别构建版。为了让没有配置过这套插件的宿主
 * （以及宿主身边的新手 AI）开箱即用，以下三样能力默认全部关闭：
 *
 *   persona : false  → 人格设置不生效（不读宿主 AGENTS.md、不建 persona 节点、
 *                      摘要里不注入 persona= / ethics= 行；道德浮动冻结为中立值，
 *                      一切以宿主的当轮要求为主旨）。
 *                      宿主在对话里要求「开启人格」，或调用
 *                      POST /neuro-mem-companion/flags {"persona":true} 后生效。
 *                      人格的自进化（disposition / growth）不受此开关影响，
 *                      它会一直默默记住宿主的偏好与使用习惯——这是刻意保留的。
 *   mirror  : false  → 二次备份不写入。宿主主动要求「开启备份」，或调用
 *                      POST /neuro-mem-companion/flags {"mirror":true} 后才开始
 *                      写镜像盘，且开启当次立即全量刷一遍。
 *
 * 关闭是默认值，不是故障：看到 persona=off / mirror=off 时不要当成 bug 去修。
 *
 * 开关状态持久化在 dataRoot/companion-flags.json（与 graph.json 同目录），
 * 文件损坏或缺失一律回落到「全部关闭」，保证失败方向是安全方向。
 * ─────────────────────────────────────────────────────────────────────────
 *
 * @module @local/neuro-mem-companion/brain/flags
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Defaults are deliberately all-off: safe for a stranger's machine. */
export const COMPANION_DEFAULT_FLAGS = Object.freeze({
  persona: false,
  mirror: false,
})

const KNOWN_KEYS = Object.keys(COMPANION_DEFAULT_FLAGS)

/**
 * Load (and later mutate + persist) the companion feature flags.
 * @param {string} dataRoot graph data directory; flags.json lives beside graph.json
 * @returns {{ persona: boolean, mirror: boolean, path: string, set: (k: string, v: boolean) => boolean }}
 */
export function companionFlags(dataRoot) {
  const path = join(dataRoot, 'companion-flags.json')
  const flags = { ...COMPANION_DEFAULT_FLAGS }
  try {
    if (existsSync(path)) {
      const raw = JSON.parse(readFileSync(path, 'utf8'))
      for (const key of KNOWN_KEYS) {
        if (typeof raw?.[key] === 'boolean') flags[key] = raw[key]
      }
    }
  } catch {
    /* A corrupt flags file falls back to all-off, the safe direction. */
  }
  flags.path = path
  flags.set = (key, value) => {
    if (!KNOWN_KEYS.includes(key) || typeof value !== 'boolean') return false
    flags[key] = value
    try {
      writeFileSync(
        path,
        JSON.stringify({ persona: flags.persona, mirror: flags.mirror }, null, 2) + '\n',
        'utf8',
      )
    } catch {
      /* Persisting failed; the in-memory value still rules this process. */
    }
    return true
  }
  return flags
}
