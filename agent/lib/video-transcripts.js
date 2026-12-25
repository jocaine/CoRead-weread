import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { VIDEO_TRANSCRIPTS_DIR } from './paths.js'

function fileOf(key, directory) {
  // 抖音按作品编号 / 推荐流摘要，B 站按 BV 号 + 分 P；其他视频平台还没有语音转写缓存。
  if (!/^video_(?:dy_(?:\d{15,25}|feed_[a-f0-9]{24})|BV[0-9A-Za-z]+(?:_p[1-9]\d*)?)$/.test(key)) {
    throw Error('视频字幕编号无效')
  }
  return path.join(directory, key + '.json')
}

export function readVideoTranscript(key, directory = VIDEO_TRANSCRIPTS_DIR) {
  const file = fileOf(key, directory)
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (value.version === 1 && value.key === key && typeof value.text === 'string' && value.text.trim()) return value
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
  return null
}

export function saveVideoTranscript(key, input, directory = VIDEO_TRANSCRIPTS_DIR) {
  const file = fileOf(key, directory)
  if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 200000) throw Error('字幕正文为空或过长')
  const segments = (Array.isArray(input.segments) ? input.segments : []).map(segment => {
    const { start, end, text } = segment
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start ||
      end > Number.MAX_SAFE_INTEGER / 1000 || typeof text !== 'string' || !text.trim()) throw Error('字幕时间或文字无效')
    return { start, end, text }
  })
  if (segments.length > 10000) throw Error('字幕段数过多')
  const value = { version: 1, key, text: input.text, segments,
    title: String(input.title || '').slice(0, 500), createdAt: Date.now() }
  fs.mkdirSync(directory, { recursive: true })
  const temporary = file + '.' + randomUUID() + '.tmp'
  try {
    fs.writeFileSync(temporary, JSON.stringify(value), 'utf8')
    fs.renameSync(temporary, file)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
  return value
}
