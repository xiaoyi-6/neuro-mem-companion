/**
 * Credential redaction for everything that becomes a memory label or digest line.
 *
 * The graph is not a vault. A label is quoted into the hot list, the hot list is
 * injected into every turn, and one node can sit there for days. When a key is
 * pasted into chat, the useful memory is "a key was given", not the key itself:
 * keeping the value turns the memory system into a second place the secret is
 * stored and a place it is read back from on every prompt.
 *
 * The patterns are literal credential shapes, not an entropy guesser. A
 * random-looking string is often a hash, an id or prose, and a guard that
 * redacts those would quietly damage real memories. Only unambiguous formats
 * are touched, and the surrounding sentence is always kept.
 *
 * Dependency-free on purpose: this module is imported by the host engine and by
 * the test script, and it must never be the reason the brain fails to start.
 *
 * @module @local/neuro-mem/brain/secret-guard
 */

/** Replacements keep the tag so a reader can tell a redaction from a deletion. */
const mark = (tag) => `[redacted:${tag}]`

/**
 * Ordered: specific formats first so the label says *what* was removed, then
 * the generic `key: <value>` form as a catch-all for formats not listed.
 */
const RULES = [
  { tag: 'sk', re: /sk-[A-Za-z0-9_-]{20,}/g },
  { tag: 'github', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { tag: 'github', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { tag: 'aws', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { tag: 'google', re: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { tag: 'slack', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { tag: 'bearer', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g },
  {
    tag: 'credential',
    // Keep the `key：` prefix: the sentence still has to read as the same event.
    re: /((?:api[_-]?key|access[_-]?key|secret[_-]?key|token|secret|password|passwd|密码|密钥|令牌)\s*[:：=]\s*["'`]?)([A-Za-z0-9_\-./+=]{16,})(["'`]?)/gi,
    repl: (match, head, value, tail) => `${head}${mark('credential')}${tail}`,
  },
]

/**
 * One cheap combined test over a long field. Used as a prefilter so scrubbing a
 * whole graph does not run seven regexes over every 20 KB content string.
 */
const HINT = new RegExp(
  [
    'sk-[A-Za-z0-9_-]{20,}',
    '\\bgh[pousr]_[A-Za-z0-9]{20,}\\b',
    '\\bgithub_pat_',
    '\\bAKIA[0-9A-Z]{16}\\b',
    '\\bAIza[0-9A-Za-z_-]{30,}',
    '\\bxox[baprs]-',
    '\\bBearer\\s+[A-Za-z0-9._~+/=-]{16,}',
    '(?:api[_-]?key|access[_-]?key|secret[_-]?key|token|secret|password|passwd|密码|密钥|令牌)\\s*[:：=]\\s*["\'`]?[A-Za-z0-9_\\-./+=]{16,}',
  ].join('|'),
  'i',
)

/**
 * Whether a string contains something this module would redact.
 *
 * Kept separate from {@link redactSecrets} so callers can skip work on the vast
 * majority of nodes that are ordinary sentences.
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function hasSecret(text) {
  if (typeof text !== 'string' || text === '') return false
  return HINT.test(text)
}

/**
 * Replace credential values with `[redacted:<tag>]`, leaving the rest intact.
 *
 * Idempotent: a marker never matches any rule, so scrubbing twice is the same
 * as scrubbing once. Non-strings become '' rather than "undefined".
 *
 * @param {unknown} text
 * @returns {string}
 */
export function redactSecrets(text) {
  let out = String(text ?? '')
  if (out === '' || !HINT.test(out)) return out
  for (const rule of RULES) {
    out = rule.repl === undefined ? out.replace(rule.re, mark(rule.tag)) : out.replace(rule.re, rule.repl)
  }
  return out
}

/**
 * Tags of every credential shape found in a string, for reporting. Values are
 * never returned, so a report can be logged without leaking the secret.
 *
 * @param {unknown} text
 * @returns {string[]}
 */
export function secretTags(text) {
  const out = String(text ?? '')
  if (out === '' || !HINT.test(out)) return []
  const tags = []
  for (const rule of RULES) {
    const copy = new RegExp(rule.re.source, rule.re.flags)
    if (copy.test(out) && !tags.includes(rule.tag)) tags.push(rule.tag)
  }
  return tags
}

// The words that can legitimately survive a redaction without turning the line
// into a topic of its own. "key：[redacted:sk]" is grammar with no subject.
const STUB_WORDS = new Set([
  'api_key', 'apikey', 'access_key', 'secret_key', 'authorization',
  'key', 'token', 'secret', 'password', 'passwd', 'credential', 'auth', 'bearer',
  '密码', '密钥', '秘钥', '令牌', '凭证', '钥匙',
])

/**
 * Whether a label is nothing but the wreckage of a redaction.
 *
 * `redactSecrets` keeps the sentence around a credential, which is the point:
 * the memory stays readable. But when the credential *was* the whole message,
 * what survives is a stub — "key：[redacted:sk]" — and a stub must not become a
 * topic. Given a seat it holds the hot list with a hole; given to the
 * associative engine it gets paired with everything and grows thought nodes
 * that quote the hole. The guard keeps the value out of the mind; this keeps
 * the hole out of it too.
 *
 * True only when nothing but credential vocabulary and punctuation remains.
 * "我把 key：[redacted:sk] 发给你了" is still a memory and still passes.
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function isRedactionStub(text) {
  const out = String(text ?? '')
  if (!out.includes('[redacted:')) return false
  const rest = out.replace(/\[redacted:[a-z0-9_-]+\]/gi, ' ')
  const words = rest.split(/[\s\u3000·:：=＝\-—_/\\|,，.。;；!！?？"'“”‘’()（）\[\]【】<>《》]+/).filter(Boolean)
  return words.every((word) => STUB_WORDS.has(word.toLowerCase()))
}

/**
 * What a turn that was nothing but a credential should be remembered as.
 *
 * "A credential was provided" is a true memory of the event, and it is the one
 * part of the exchange that survives being useful: it tells a later reader that
 * the user once handed something over and had it stripped. The value itself is
 * gone, which is the point. Both lanes are kept because an assistant reply that
 * consisted only of an echo of a key is a different event from the paste.
 */
export const REDACTION_STUB_LABELS = {
  user: '用户提供了一段凭据（值已脱敏）',
  assistant: '回复里出现了一段凭据（值已脱敏）',
}

/**
 * Replace a label that collapsed into a bare redaction marker with the event it
 * stands for, and leave every other label untouched.
 *
 * @param {unknown} text       label candidate, already redacted
 * @param {'user'|'assistant'} [lane]
 * @returns {string}
 */
export function stubLabel(text, lane = 'user') {
  const out = String(text ?? '')
  if (!isRedactionStub(out)) return out
  return REDACTION_STUB_LABELS[lane] ?? REDACTION_STUB_LABELS.user
}
