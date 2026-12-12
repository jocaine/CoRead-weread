import fs from 'fs'
import path from 'path'
import { READING_LOG } from './paths.js'

/**
 * 代读过程的现场日志（2026-12-11）。
 *
 * ── 为什么要有 ────────────────────────────────────────────────────────────────
 * 代读失败时，用户能看到的只有一句「本次代读未能完成内容核对」，**为什么没通过一个字都没有**。
 * 2026-12 一支视频两次代读都失败，查了三个小时才从 agent 的标准输出里挖出那两行
 * 「代读分段第1版未通过：第4个观点和上一段之间没接上」——而那份文件当时显示 0 字节
 *（Node 写标准输出是先攒在内存缓冲区、不立刻落盘的），差点被当成"没有日志可查"。
 *
 * 所以这份日志**同步写盘**：`appendFileSync` 每写一条就落一次，进程崩了也不丢。它记两类东西：
 *   · log  ——代码里每一步的人类可读进度（润色补了几行、分段第几版没过、为什么没过）；
 *   · step ——模型每一步的**原始返回**（`reading-step` 的 raw）。这条最值钱：出问题时能看到
 *            模型到底给了什么，而不是只看程序对它的判决。
 *   · step.data ——逐段实际给模型的旧讨论、模型自报的选用理由、最终采用结果。
 *            结构化材料完整保留，不受 raw 的 8000 字截断影响；仍受整个日志的轮转限制。
 *
 * ── 边界 ────────────────────────────────────────────────────────────────────
 * · 写日志是旁路：任何失败都吞掉，绝不影响代读本身（它不参与任何判定）；
 * · 文件超过 2 MB 只留最近 800 行，免得长视频把盘写满；轮转失败也不抛；
 * · 放 logs\（可随时清空的定位），但**别在出问题后急着清**——那是唯一的现场。
 *
 * 读法：`node -e "..."` 或直接打开 `logs\reading.jsonl`，一行一次事件，按 `at` 排。
 */
const MAX_BYTES = 2 * 1024 * 1024
const KEEP_LINES = 800
/** 模型原始返回最多留这么多字：分段 JSON 通常几 KB，留全；异常超长的截断并标明原长度。 */
const RAW_MAX = 8000

/**
 * 追加一条代读日志。
 * @param {{conv?: string, type: 'begin'|'log'|'step', [key: string]: unknown}} entry
 *   conv = 对话 key（video_… / rd_…），用来把一次代读的多条记录串起来
 * @param {string} [file] 测试可注入
 */
export function appendReadingTrace(entry, file = READING_LOG) {
  if (!entry || typeof entry !== 'object') return
  const row = { at: Date.now(), ...entry }
  if (typeof row.raw === 'string' && row.raw.length > RAW_MAX) {
    row.raw = row.raw.slice(0, RAW_MAX) + `…（已截断，原始 ${row.raw.length} 字）`
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, JSON.stringify(row) + '\n')
    if (fs.statSync(file).size > MAX_BYTES) {
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
      fs.writeFileSync(file, lines.slice(-KEEP_LINES).join('\n') + '\n')
    }
  } catch {}
}
