// Session-log decoding: zstd frame walking, frame decompression and the
// JSONL turn parser shared by the /backfill route and the heartbeat autopilot.
//
// Moved out of index.js in refactor batch 3: Engine.backfill had been calling
// these module-level helpers across a module boundary (ReferenceError), which
// the smoke suites never exercised because backfill needs real session logs.
import { blockText } from './util.js'

const ZSTD_MAGIC = 0xfd2fb528
const ZSTD_SKIPPABLE = 0x184d2a50

/** Walk one zstd stream and return [start, end) for every frame in it. */
export function zstdFrames(buf) {
  const frames = []
  let off = 0
  while (off + 4 <= buf.length) {
    const magic = buf.readUInt32LE(off)
    if ((magic & 0xfffffff0) === ZSTD_SKIPPABLE) {
      if (off + 8 > buf.length) break
      const size = buf.readUInt32LE(off + 4)
      off += 8 + size
      continue
    }
    if (magic !== ZSTD_MAGIC) break
    const start = off
    off += 4
    if (off >= buf.length) break
    const descriptor = buf[off]
    off += 1
    const fcsFlag = descriptor >> 6
    const singleSegment = (descriptor >> 5) & 1
    const hasChecksum = (descriptor >> 2) & 1
    const dictFlag = descriptor & 3
    if (!singleSegment) off += 1
    off += [0, 1, 2, 4][dictFlag]
    off += [singleSegment ? 1 : 0, 2, 4, 8][fcsFlag]
    for (;;) {
      if (off + 3 > buf.length) { off = buf.length; break }
      const header = buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16)
      off += 3
      const last = header & 1
      const type = (header >> 1) & 3
      const size = header >> 3
      if (type === 3) { off = buf.length; break }
      off += size
      if (last === 1) break
    }
    if (hasChecksum) off += 4
    if (off > buf.length) off = buf.length
    frames.push([start, off])
  }
  return frames
}

/** Decompress every frame of a session log into one text buffer. */
export function readZstdText(filePath, zlib, fs) {
  const raw = fs.readFileSync(filePath)
  const frames = zstdFrames(raw)
  const parts = []
  for (const [start, end] of frames) {
    try {
      parts.push(zlib.zstdDecompressSync(raw.subarray(start, end)))
    } catch {
      /* a torn tail frame is normal for a live log */
    }
  }
  return Buffer.concat(parts).toString('utf8')
}

/** Pull the human-visible turns out of one session JSONL. */
export function sessionTurns(text) {
  const turns = []
  let title = ''
  let cwd = ''
  let sessionId = ''
  for (const line of text.split('\n')) {
    if (line === '') continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (row.type === 'session') {
      sessionId = row.data?.id ?? ''
      cwd = row.data?.cwd ?? ''
      continue
    }
    if (row.type === 'session/title') {
      title = row.data?.title ?? title
      continue
    }
    if (row.type === 'user/message') {
      if (row.data?.source?.kind !== 'user') continue
      const body = blockText(row.data?.content)
      if (body !== '') turns.push({ role: 'user', text: body })
      continue
    }
    if (row.type === 'assistant/message') {
      const body = blockText(row.data?.message?.content)
      if (body !== '') turns.push({ role: 'assistant', text: body })
    }
  }
  return { sessionId, cwd, title, turns }
}
