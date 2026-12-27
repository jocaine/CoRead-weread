#!/usr/bin/env node
import { readerFormat, READER_MIME } from '../extension/shared/reader-format.js'
import { validOnwardHandoff } from '../extension/shared/onward-handoff-model.js'
/**
 * CoRead 本地接收端
 * 监听来自 Chrome 扩展的标注、正文、章节事件，写入本地文件。
 * 启动：node receiver/index.js
 */

import http from 'http'
import { randomUUID, createHash } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import fs from 'fs'
import path from 'path'
import { execSync, spawn, spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import desktopPackage from './package.json' with { type: 'json' }
import { GRAPH_FILE, readGraphFile, buildDemoGraph } from './graph-data.js'  // AI-020：会意图图数据
import {
  resolveApiConfig, isConfigured,
  resolveVisionConfig, resolveTtsConfig,
  apiConfigForClient, updateApiConfigFromForm, updateVisionConfigFromForm, updateTtsConfigFromForm,
} from '../agent/lib/api-config.js'  // 模型配置（侧栏「⋯」入口的读写端；给扩展的响应已脱敏）
import { runTranslateChat, translateStatus } from '../agent/lib/translate-chat.js'  // 翻译/识图的模型调用入口（扩展不再直连模型、不再持有 Key）
import { completionOnce } from '../agent/lib/llm-api.js'
import { askReader } from '../agent/lib/ask-reader.js'  // 自由模式（含无痕）对话：13 个读者入口 + 联网搜索的调查 Agent
import {
  searchAllSources, listSourcesForUi, saveCustomSourcesRaw, loadCustomSources,
  resolveCustomDownload, isAllowedGutenbergDownload, fetchImportBytes, findPresetSource,
} from '../agent/lib/book-sources.js'  // 找书：书源注册表（内置书格/古腾堡 + data\\config\\book-sources.json 自定义书源）
import { isZlibDownloadUrl, fetchZlibDownloadBytes, hasZlibAuthCookies, normalizeZlibAuthCandidates, checkZlibAuth } from '../agent/lib/zlib.js'  // 找书：Z-Library 镜像搜索/下载（下载需自动过浏览器检查）
import { loadZlibAuth, saveZlibAuth } from '../agent/lib/zlib-auth.js'  // 找书：记住浏览器里登录 Z-Library 后的账号 Cookie
import { readRules, writeRules, MAX_RULES, handleCommand as handleAgreement, isLegacyProse, AGREEMENT_PREVIEW_QUESTION, agreementFingerprint } from '../agent/lib/agreement.js'
import { localEmbeddingStatus } from '../agent/lib/local-embedding.js'
import { MAX_CANDIDATES } from '../agent/lib/graph-vector-search.js'
// 普通自由对话共用同一份注册表。无痕对话无需登记。
import {
  isFreeKey, LEGACY_FREE_KEY, readRegistry, createConversation,
  renameConversation, touchConversation, dropConversation,
  activeConversations, archivedConversations, findConversation, freeConversationFile, recentFreeHistory,
} from '../agent/lib/free-conversation.js'
// 存档整文件重写一律原子替换（2026-09-30）：agent 每 300ms 轮询读 chat_input/annotations，
// 原地 writeFileSync 的"先截断再写"空窗会让它读到 0 行 → 游标归零 → 全量重放（2026-09-28 实例）
import { writeFileAtomic } from '../agent/lib/atomic-write.js'
// 聊天存储（2026-10-02 方案 B）：消息改存 SQLite（agent 与 receiver 共用同一个库，
// WAL 下可同时读写）。旧 chat_input/chat_output.jsonl 迁移后只作备份，不再读写。
import { createFunnels } from '../agent/lib/usage-funnels.js'
import { MAX_READING_CHARS } from '../agent/lib/reading-source.js'
import { openChatStore, visibleHistoryRows } from '../agent/lib/chat-store.js'
import { isBalanceError } from '../agent/lib/error-classify.js'
import {
  MAX_SPEECH_BYTES, MAX_VIDEO_CHUNK_BYTES, speechStatus, startSpeechDownload, transcribeSpeech, removeLocalSpeechModel,
  setSpeechProvider, setTtsVoice, streamSpeech, synthesizeSpeech, updateSpeechSettings,
} from '../agent/lib/local-speech.js'
import { checkCapability } from '../agent/lib/model-capabilities.js'
import { readVideoTranscript, saveVideoTranscript } from '../agent/lib/video-transcripts.js'
import { normalizeReplyAnnotations } from '../agent/lib/reply-annotations.js'
import { getReadingDocument, changeReadingNote, listReadingSummaries, manageReading, readingConversationAnnotation } from '../agent/lib/guided-reading-document.js'
import { normalizeReadingAnchors } from '../extension/shared/guided-reading-model.js'
import { syncVideoMeta, syncVideoViewed } from '../agent/lib/video-meta.js'

// 启动即读回上次记住的 Z-Library 登录态（没有文件 = 匿名下载，没问题）。
const _zlibAuth = loadZlibAuth()
if (_zlibAuth.ok) console.log('[找书] 已读回 Z-Library 登录态（' + _zlibAuth.names.join('、') + '）')

function readingSummary(message) {
  const r = message.payload?.guidedReading
  if (r?.scope === 'onward' && r.finished) return { guidedReading: { scope: r.scope, resume: r.resume, handoff: r.handoff } }
  return r?.sourceText ? { guidedReading: { title: r.title, scope: r.scope, chars: r.chars } } : {}
}

function readingElapsedSeconds(message) {
  if (message.payload?.guidedReading?.scope !== '整个视频' || !message.replyTo) return undefined
  const question = chatStore().getMessage(message.replyTo)
  if (!question || !Number.isFinite(question.ts) || message.timestamp < question.ts) return undefined
  return Math.round((message.timestamp - question.ts) / 1000)
}

function isSilentReading(message) {
  if (message.payload?.videoRecommendation) return true
  let request = message.payload?.guidedReading
  if (!request && message.replyTo) {
    const row = chatStore().getMessage(message.replyTo)
    try { request = row?.payload && JSON.parse(row.payload).guidedReading } catch {}
  }
  return !!request
}

const __dirname = path.dirname(fileURLToPath(import.meta.url))
// 数据路径：全部来自 agent/lib/paths.js（唯一真源，agent 与 receiver 共用）。
// 2026-10 目录重构：数据集中在 <包根>\data\，按类型分格；路径规则与分格依据见该文件头部。
import {
  CHAT_DB, STREAM_FILE, AGENT_STATE_FILE, TOPIC_STACK_FILE, TOOLBOX_DIR, TOOL_HISTORY_FILE,
  BOOKS_DIR, ANNOTATIONS_FILE, SESSIONS_DIR, DEBUG_LOG, LOGS_DIR, layoutSummary, ensureDirs,
  sessionStopFile, EXTENSION_ID_FILE, isExtensionId, BUILTIN_DIR, READING_DIR, AGREEMENT_FILE, AGREEMENT_PREVIEW_DIR, AGREEMENT_PREVIEW_CACHE_FILE,
  QQ_CONFIG_FILE, QQ_NAPCAT_WEBUI_FILE,
  ONLINE_MODE_PREF_FILE, ONLINE_MODE_LID_FILE,
} from '../agent/lib/paths.js'
// 内置教程书：随包放在 builtin\，第一次启动时拷进书库（2026-10-21，规矩见该文件头部）
import { seedGuideBook, seedGuideConversation } from './guide-book.js'
// QQ 接入（NapCat 直连，2026-12-18）：本机 NapCat 用正向 WebSocket 把私聊事件发过来，
// CoRead 自己提交到 QQ 专用自由对话并按提问编号取回回答，不再经过 AstrBot。
import { QqBridge, QqRuntime } from './qq-bridge.js'
import { NapCatClient } from './qq-napcat.js'
import { exportReadingPdf, exportReadingHtml } from './reading-export.js'
import { QqAutoShare } from './qq-autoshare.js'
import { isQqConversation } from './qq-conversation-guard.js'
import { isVideoConversationKey } from '../agent/lib/conversation-ownership.js'
import { buildOtherQqCheckScript, hostStateAlive } from './qq-host-state.js'
import { readOnlineModeStatus } from './online-mode-status.js'
import { EXPORTS_DIR, LAYOUT_KIND, PACKAGE_ROOT } from '../agent/lib/paths.js'

const PORT = parseInt(process.env.COREAD_PORT || '7239')
/**
 * /history 的两个窗口（条数）。
 * - RECENT：不带 ?book= 时的首屏，全库按时间取最近这么多条。侧栏"等回答"时每 2 秒
 *   重拉一次，所以不能把整库都塞给它（1623 条约几 MB）。
 * - BOOK：带 ?book= 时的单本补拉。不设全局窗口，只防极端（一本书几千条会拖死 DOM）。
 * 为什么是 1000：现役最大的书 264 条，留足余量；再多的书渲染本身也不适合一屏铺开。
 */
const HISTORY_RECENT_LIMIT = 500
const HISTORY_BOOK_LIMIT = 1000
// 兼容旧变量名：Inbox 以前指"标注/聊天文件所在目录"，现在是 data\reading\（标注落点）
const INBOX_DIR = path.dirname(ANNOTATIONS_FILE)
const TOOL_HISTORY = TOOL_HISTORY_FILE

// 数据目录先建齐（全新安装时 data\ 整个不存在）。幂等，agent 启动时也会调一次。
ensureDirs()


// ── SSE ──────────────────────────────────────────────────────────────────────
const sseClients = new Set()
const onwardPageRequests = new Map()
const onwardProgress = new Map()
let lastChatTimestamp = 0
const desktopVideoCompletions = []
// 固定范围代读的逐段进度（2026-12-09）：agent 写 agent_state 行（step=reading），这里留着
// 最近一份，给 /video-conversations 的「正在代读」行显示"5/19 · 段标题"用（侧栏 4 秒轮询）。
const readingProgress = new Map()
/**
 * 删掉的视频记录 → 删除时间（短期墓碑，2026-12-09）。
 *
 * 为什么需要：用户删一条**还在代读**的项时，侧栏会先发停止信号再删库；但停止信号
 * 要等 agent 走到下一个检查点才生效，若它已经过了最后一个检查点，结果仍会晚一步写回。
 * 那条结果没有提问行可挂，列表（按 role='user' 聚合）也永远查不到它——不拦就是一条
 * 谁都打不开的孤儿数据；侧栏若恰好开着，还会自动弹出一个"已删项"的结果页。
 * 所以删除时记一笔，轮询里看到这个 conv 的新消息就直接删掉、不广播。
 * 同一支视频重新发起代读时由 /chat 把墓碑清掉，不会误删新结果。只放内存：重启后消失
 * 也无妨（迟到结果只在几分钟内出现，而且那时已经没有侧栏在等它）。
 */
const deletedVideoKeys = new Map()
const DELETED_VIDEO_TTL = 60 * 60 * 1000
function markDeletedVideo(key) {
  const k = String(key || '')
  if (!k) return
  deletedVideoKeys.set(k, Date.now())
  const now = Date.now()
  for (const [old, at] of deletedVideoKeys) if (now - at > DELETED_VIDEO_TTL) deletedVideoKeys.delete(old)
  while (deletedVideoKeys.size > 200) deletedVideoKeys.delete(deletedVideoKeys.keys().next().value)
}

/**
 * 删掉一场视频代读对话（整项删除，以及整项归档入队失败时的兜底），返回被删掉的结果编号。
 *
 * 列表里的一项 = 推荐结论 + 可选的深度代读（2026-12-26）。列表垃圾桶删整项走这里；
 * 结果页的「删除代读」只在旧版没有推荐结论的纯代读项上才退回这里。删整项会一起带走
 * 推荐、深度代读、普通追问和这场对话；已打开的结果页靠 deletedIds / deletedConversation 事件退出。
 */
function forgetVideoConversation(key) {
  const k = String(key || '')
  let deletedIds = []
  try {
    deletedIds = chatStore().db.prepare(
      "SELECT id FROM messages WHERE conv = ? AND role = 'assistant' AND (json_extract(payload, '$.guidedReading') IS NOT NULL OR json_extract(payload, '$.videoRecommendation') IS NOT NULL)",
    ).all(k).map(row => Number(row.id))
  } catch {}
  let removed = { messages: 0, events: 0 }
  try { removed = chatStore().deleteConversation(k) } catch {}
  // conversations 表里那行（如果建过）一并清掉：列表读的是消息，但墓碑留着会让
  // 以后"按对话查历史"翻出空壳。
  try { chatStore().db.prepare('DELETE FROM conversations WHERE key = ?').run(k) } catch {}
  // 删除时这一轮可能还在跑：记墓碑挡住迟到的结果，并把逐段进度清掉（见 markDeletedVideo）
  markDeletedVideo(k)
  readingProgress.delete(k)
  return { removed, deletedIds }
}

/** 这一项是否已经有推荐结论（用户请求或 AI 结果任意一条都算；旧版纯代读项没有）。 */
function videoConversationHasRecommendation(key) {
  const k = String(key || '')
  if (!k) return false
  try {
    return !!chatStore().db.prepare(
      "SELECT 1 FROM messages WHERE conv = ? AND json_type(payload, '$.videoRecommendation') IS NOT NULL LIMIT 1",
    ).get(k)
  } catch { return false }
}

/**
 * 结果页删除深度代读 = 只删 guidedReading 的请求 / 回答，保留推荐结论与普通追问（2026-12-26）。
 * 正在深度代读时顺手写本轮的停止信号，免得 agent 空跑；请求行已被删，迟到回答也写不回来
 * （agent 写回复时 requireQuestion 查不到原提问），不会再把已删结果复活。
 */
function forgetVideoReadingResults(key) {
  const k = String(key || '')
  let pendingTs = []
  try {
    pendingTs = chatStore().db.prepare(
      "SELECT ts FROM messages WHERE conv = ? AND role = 'user' AND status = 'pending' AND json_type(payload, '$.guidedReading') IS NOT NULL",
    ).all(k).map(row => Number(row.ts) || 0).filter(Boolean)
  } catch {}
  let result = { removed: 0, deletedIds: [] }
  try { result = chatStore().deleteVideoReadings(k) }
  catch (e) { console.log(`[video-conversation] 删除深度代读失败 ${k}: ${e.message}`); throw e }
  for (const ts of pendingTs) {
    try {
      const file = sessionStopFile(k, ts)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify({ conv: k, targetTs: ts, ts: Date.now() }))
    } catch (e) { console.log(`[video-conversation] 写停止信号失败 ${k}: ${e.message}`) }
  }
  readingProgress.delete(k)
  return result
}

/**
 * 「归档中」的视频对话（2026-12-19）：key → { at, deletedIds }。
 * delete 请求不再直接删库，而是入队一条归档指令让 agent 先收口再删（见 requestVideoArchive）。
 * 指令被消费掉之前，这一项在列表里当作已经不在——否则用户会看到一条"删了又回来"的项。
 */
const archivingVideoKeys = new Map()
function markArchivingVideo(key, deletedIds) {
  const k = String(key || '')
  if (!k) return
  archivingVideoKeys.set(k, { at: Date.now(), deletedIds: Array.isArray(deletedIds) ? deletedIds.slice() : [] })
  const now = Date.now()
  for (const [old, info] of archivingVideoKeys) if (now - info.at > DELETED_VIDEO_TTL) archivingVideoKeys.delete(old)
  while (archivingVideoKeys.size > 200) archivingVideoKeys.delete(archivingVideoKeys.keys().next().value)
}

/**
 * 删除一场视频代读对话 = 删除即收口归档（2026-12-19 用户定调）。
 *
 * 不能在这里直接删库：agent 得先把这场对话的讨论栈收口成知识点（视频不算书——节点恒无书名，
 * 与自由对话的节点同池），再清栈、清消息。所以这里只入队一条 '/归档视频对话' 指令（与自由对话
 * 自动整理同一条队列协议），由 agent 处理。入队成功才把这项记作"归档中"并返回结果编号；
 * 入队失败由调用方退回旧的立即删除（forgetVideoConversation），不能让用户删不掉。
 */
function requestVideoArchive(key) {
  const k = String(key || '')
  let deletedIds = []
  try {
    deletedIds = chatStore().db.prepare(
      "SELECT id FROM messages WHERE conv = ? AND role = 'assistant' AND (json_extract(payload, '$.guidedReading') IS NOT NULL OR json_extract(payload, '$.videoRecommendation') IS NOT NULL)",
    ).all(k).map(row => Number(row.id))
  } catch {}
  const ts = Date.now()
  chatStore().insertMessage({
    conv: k, role: 'user', content: '/归档视频对话', ts, status: 'pending', payload: { videoArchive: { key: k } },
  })
  // 挡住删除前已发起的代读在收口期间冒出来的迟到结果；逐段进度也没必要留了
  markDeletedVideo(k)
  markArchivingVideo(k, deletedIds)
  readingProgress.delete(k)
  return { ts, deletedIds }
}

// 事件缓冲区：带递增 _seq，用于断点续传
let _eventSeq = 0
const recentEvents = []  // [{ type, ...data, _seq }]
const MAX_RECENT = 100

function pushSSE(type, data) {
  _eventSeq++
  // payloadData 同时作为断点续传缓冲条目：含 _seq，客户端据此记录进度，
  // 重连后只重放 _seq > lastId 的事件（AI-006）。
  const payloadData = { type, ...data, _seq: _eventSeq }
  recentEvents.push(payloadData)
  if (recentEvents.length > MAX_RECENT) recentEvents.shift()
  if (sseClients.size === 0) return
  const payload = `id: ${_eventSeq}\ndata: ${JSON.stringify(payloadData)}\n\n`
  for (const client of sseClients) {
    try { client.write(payload) } catch { sseClients.delete(client) }
  }
}

// 初始化推送水位线：消息用库里的自增 id（只推新行，不重读历史），
// 流式通道用字节偏移（文件按累计文本追加，可随时被 agent 清空）。
let _store = null

// 「插件报到」上一次收到的扩展 ID：只用于日志去重（见 POST /hello）。
let _helloLastId = ''

// 回复直接指回原问题取引用，避免一次失败把后续重试的引用配对消耗掉。
function replyReference(m) {
  if (!m.replyTo) return null
  const question = chatStore().getMessage(m.replyTo)
  return question?.selected_text ? {
    bookId: question.book_id, bookTitle: question.book_title,
    chapter: question.chapter, chapterUid: question.chapter_uid, selectedText: question.selected_text,
  } : null
}

function chatStore() {
  if (!_store) _store = openChatStore(CHAT_DB)
  return _store
}
/**
 * 退出前关掉聊天库。**每次退出都必须走这里。**
 * 为什么：SQLite 在最后一个连接正常 close() 时，会自动把暂存本（-wal）搬回主库、
 * 并删掉 -wal 与 -shm。不 close 直接退出的话这两个文件会一直留着，主库停在旧版本。
 * 数据不会因此损坏（下次连接会自动恢复），但"干净退出"这道安全网就失效了。
 */
function closeChatStore() {
  if (!_store) return
  try { _store.close() } catch (e) { console.error(`⚠️ 关闭聊天库失败：${e.message}`) }
  _store = null
}
const funnels = createFunnels()
setInterval(() => { void funnels.flush().catch(() => {}) }, 10000).unref()
process.once('exit', () => { try { funnels.persist() } catch {} })
let chatLastMessageId = (() => { try { return chatStore().lastMessageId() } catch { return 0 } })()
let chatLastEventId = (() => { try { return chatStore().lastEventId() } catch { return 0 } })()
let streamOffset = (() => { try { return fs.statSync(STREAM_FILE).size } catch { return 0 } })()
// agent 处理步骤游标（agent_state.jsonl）：跳过已有内容，只推送新步骤（2026-10）
let agentStateLastLine = (() => {
  try { return fs.readFileSync(AGENT_STATE_FILE, 'utf8').trim().split('\n').filter(Boolean).length } catch { return 0 }
})()

// 每 100ms 轮询一次，推给所有 SSE 客户端：
//   ① 瞬态流式通道：按字节偏移 tail（打字机效果），文件被清空时按"长度回缩"复位；
//   ② 聊天库：id > 水位线的新消息（替代旧"整读 63MB chat_output 再按行数切片"，
//      旧做法 40 小时烧了约 2700 秒 CPU）；
//   ③ 处理步骤 agent_state.jsonl：按行数增量。
//
// ⚠️ **① 必须排在 ② 前面**（2026-10-07 修）。原因：
// 流式结束标记（_stream === -1）与最终完整回复经常落在同一轮轮询里。侧栏靠
// "-1 先到"才知道该把流式气泡**就地补齐**（extension/sidebar.js 的 _streamDone 分支）；
// 顺序一旦颠倒，它会先把最终回复当成一条普通新消息**另画一个气泡**，而先前那个流式
// 气泡没人清 —— 屏幕上就是"同一条回复出现两次"，刷新后才恢复正常（库里始终只有一条）。
// 症状最容易在**短回复**上命中：回复结束得快，两样东西挤进同一轮。
setInterval(() => {
  // ① 瞬态流式通道（打字机）：只读新增字节，不整读文件。必须最先——见上面那条 ⚠️
  try {
    const size = fs.statSync(STREAM_FILE).size
    if (size < streamOffset) streamOffset = 0        // agent 启动时清空过 → 从头读
    if (size > streamOffset) {
      const fd = fs.openSync(STREAM_FILE, 'r')
      const buf = Buffer.alloc(size - streamOffset)
      const read = fs.readSync(fd, buf, 0, buf.length, streamOffset)
      fs.closeSync(fd)
      const text = buf.slice(0, read).toString('utf8')
      const lastNl = text.lastIndexOf('\n')
      // 只处理完整行；半行留到下一轮（offset 不推进到最后一行之后）
      if (lastNl >= 0) {
        streamOffset += Buffer.byteLength(text.slice(0, lastNl + 1), 'utf8')
        for (const line of text.slice(0, lastNl).split('\n')) {
          if (!line.trim()) continue
          try {
            const part = JSON.parse(line)
            pushSSE('message', part)
            if (part._stream !== -1 && part.content) funnels.signal('first_text', part.replyToTs)
          } catch {}
        }
      }
    }
  } catch {}
  // ② 聊天库新消息 + 图命中事件
  try {
    const store = chatStore()
    const fresh = store.listMessages({ sinceId: chatLastMessageId })
    if (fresh.length) {
      chatLastMessageId = fresh[fresh.length - 1].id
      for (const m of fresh) {
        // 只广播"已完成/失败"两种状态（2026-02 用户定调）。
        // 新提问本来由侧栏自己先渲染（发出去就地画气泡），不需要回推；
        // 而"排队中"与"已停止"的行推回去只会让屏幕上多出一个重复气泡。
        if (m.status !== 'ok' && m.status !== 'failed') continue
        // 删除时还在代读的迟到结果（见 markDeletedVideo）：直接删掉，不弹结果页、不留孤儿。
        // 墓碑由 /chat 在同名对话重新发起代读时清掉，所以这里删到的只会是被取消的那一轮。
        if (deletedVideoKeys.has(m.conv)) {
          try { chatStore().deleteMessages([m.id]) } catch {}
          readingProgress.delete(m.conv)   // 这一轮已经作废，逐段进度没必要留着
          console.log(`[video-conversation] 丢弃删除后迟到的结果 ${m.conv}（消息 #${m.id}）`)
          continue
        }
        if (m.payload?.videoRecommendation) {
          pushSSE('readings-changed', { bookKey: m.conv, refresh: true })
          continue
        }
        funnels.finish(m)
        const elapsedSeconds = readingElapsedSeconds(m)
        if (m.role === 'assistant' && m.status === 'ok' && m.payload?.guidedReading?.scope === '整个视频') {
          desktopVideoCompletions.push({ resultId: m.id, title: String(m.payload.guidedReading.title || '视频代读').slice(0, 120), elapsedSeconds })
          if (desktopVideoCompletions.length > 100) desktopVideoCompletions.shift()
        }
        pushSSE('message', {
          id: m.id, role: m.role, content: m.content, timestamp: m.timestamp, bookKey: m.conv,
          replyAnnotations: m.payload?.replyAnnotations || [],
          readingTask: isSilentReading(m), replyTo: m.replyTo,
          replyRef: replyReference(m),
          ...(m.status === 'failed' ? { failed: true, retryReplyId: m.replyTo ? m.id : undefined } : {}),
          // 终稿正文里的 [编号] 要能点开看原话（2026-10-27）：条目跟着消息一起走，
          // 不另开一条通道——否则重连补发、历史回放两处都得再对齐一次。
          ...(m.payload && Array.isArray(m.payload.sources) ? { sources: m.payload.sources } : {}),
          ...readingSummary(m),
        })
      }
    }
    // 图命中事件（events 表）：侧栏图视图据此高亮，不渲染为消息气泡
    const events = store.listEvents({ sinceId: chatLastEventId, limit: 50 })
    if (events.length) {
      chatLastEventId = events[events.length - 1].id
      for (const e of events) {
        if (e.kind !== 'graph-hit') continue
        pushSSE('message', {
          role: 'graph-hit', hits: (e.payload && e.payload.hits) || [],
          reason: (e.payload && e.payload.reason) || '', timestamp: e.ts, bookKey: e.conv,
          // 其中属于「本轮引用命中」的那几条（2026-10-27）：自由模式的引用窗体只并这些；
          // L3 往下追读到的父节点是模型自己读的，不在窗体里出现。
          ...(e.payload && Array.isArray(e.payload.cites) ? { cites: e.payload.cites } : {}),
          // 这一轮提问的身份证（2026-11）：侧栏据此丢弃"已被停止的那一轮"的命中事件，
          // 不然图会在停止收尾之后又被点亮（命中是在生成回答期间写出来的）。
          ...(e.payload && e.payload.replyToTs ? { replyToTs: Number(e.payload.replyToTs) } : {}),
        })
      }
    }
  } catch {}
  // agent 处理步骤（agent_state.jsonl）→ SSE type=agent-state：侧栏思考气泡按步骤换文案。
  // agent 端裁剪重写会让行数回缩 → 游标复位（旧行不回放——状态是瞬态的，只关心当轮）
  try {
    const sl = fs.readFileSync(AGENT_STATE_FILE, 'utf8').trim().split('\n').filter(Boolean)
    if (sl.length < agentStateLastLine) agentStateLastLine = sl.length
    if (sl.length > agentStateLastLine) {
      const freshState = sl.slice(agentStateLastLine)
      agentStateLastLine = sl.length
      for (const line of freshState) {
        try {
          const entry = JSON.parse(line)
          // 固定范围代读的逐段进度（2026-12-09）：agent 写 step=reading，这里留最近一份，
          // 给 /video-conversations 的「正在代读」行显示"5/19 · 段标题"用（侧栏 4 秒轮询）。
          // 进度随提问时间归属；普通追问的 answer 事件不应清掉视频代读进度。
          if (entry && entry.bookKey) {
            if (entry.step === 'reading') {
              if (!readingProgress.has(entry.bookKey) && readingProgress.size >= 64) readingProgress.delete(readingProgress.keys().next().value)
              readingProgress.set(entry.bookKey, {
                done: Number(entry.done) || 0, total: Number(entry.total) || 0,
                title: String(entry.title || '').slice(0, 60), at: Number(entry.timestamp) || Date.now(),
                turnTs: Number(entry.turnTs) || 0,
              })
            }
          }
          pushSSE('agent-state', entry)
        } catch {}
      }
    }
  } catch {}
}, 100)

// AI-020：会意图图文件变化轮询（3s 一次 stat）→ mtime 变化时 SSE graph-updated，
// 侧栏图视图开着就自动重拉（图由会意系统固化到 data\profile\knowledge-graph.json）。
// 2026-11：沙盒图（knowledge-graph.free.json）的轮询已删——自由对话不再写沙盒图
// （收编与否由归档弹窗决定，收编就直接写正式图），所以它永远不会有 mtime 变化，
// 那条推送是死代码。
let _graphFileMtime = 0
setInterval(() => {
  let m = 0
  try { m = fs.statSync(GRAPH_FILE).mtimeMs } catch {}
  if (m > 0 && m !== _graphFileMtime) {
    _graphFileMtime = m
    pushSSE('graph-updated', {})
  }
}, 3000)

// 实时讨论栈变化轮询（3s stat agent/topic_stack.json）→ mtime 变化时 SSE
// stack-updated：侧栏据此重拉 /stack-hits，恢复/清除"当前讨论命中"高亮
//（2026-09 用户定调：命中 = 当前实时栈 cites 的节点脉络，栈结束即命中结束）。
let _stackFileMtime = 0
setInterval(() => {
  let m = 0
  try { m = fs.statSync(TOPIC_STACK_FILE).mtimeMs } catch {}
  if (m > 0 && m !== _stackFileMtime) {
    _stackFileMtime = m
    pushSSE('stack-updated', {})
  }
}, 3000)

// 自由对话注册表变化轮询（3s stat agent/data/free-conversations.json）→ SSE
// free-conversations-updated：侧栏对话条/对话列表实时刷新。**归档是 agent 写的**
//（它要顺手做记忆合并与收口固化），只靠 receiver 自己的写点通知不到侧栏——
// 所以这里像图文件那样盯 mtime，收发两侧谁写都能推。
let _freeConvFileMtime = 0
setInterval(() => {
  let m = 0
  try { m = fs.statSync(freeConversationFile(SESSIONS_DIR)).mtimeMs } catch {}
  if (m > 0 && m !== _freeConvFileMtime) {
    _freeConvFileMtime = m
    pushSSE('free-conversations-updated', {})
  }
}, 3000)

// 视频对话的"归档中"标记收尾（2026-12-19）：归档指令消息被 agent 连同整场对话一起删掉
// = 收口与删除做完了。判据就是"库里查不到这条指令"——不另造完成信号。
// 清掉标记后推一个 refresh：侧栏按服务端事实重拉视频列表（若用户在此期间又发起了新代读，
// 这一项此刻会以"正在代读…"重新出现）。
setInterval(() => {
  if (!archivingVideoKeys.size) return
  for (const key of [...archivingVideoKeys.keys()]) {
    let stillQueued = false
    try {
      stillQueued = !!chatStore().db.prepare(
        "SELECT 1 FROM messages WHERE conv = ? AND role = 'user' AND json_extract(payload, '$.videoArchive.key') = ? LIMIT 1",
      ).get(key, key)
    } catch { continue }
    if (stillQueued) continue
    archivingVideoKeys.delete(key)
    pushSSE('readings-changed', { bookKey: key, refresh: true })
  }
}, 1000)

function bookDir(bookId) {
  // 归一化：去掉微信读书的 k-suffix 会话变体，一本书只对应一个目录。
  // 再做路径安全化：即使 bookId 夹带 '..' / 分隔符，落点仍在 BOOKS_DIR 内
  // （空结果回退 '_invalid'，不塌缩到根目录）。
  const normalized = sanitizePathPart(baseBookId(bookId)) || '_invalid'
  const d = path.join(BOOKS_DIR, normalized)
  fs.mkdirSync(path.join(d, 'chapters'), { recursive: true })
  return d
}

function baseBookId(bookId) {
  return String(bookId || '').replace(/k[0-9a-f]{16,}$/i, '')
}

// 路径安全化：只保留字母数字、下划线、连字符，剥离路径分隔符、点与 '..'，
// 杜绝 bookId/chapterUid 夹带路径穿越（评审 P1）。微信读书的 bookId 与章节
// 文件名只用到这些字符，不影响正常目录/文件名。
function sanitizePathPart(id) {
  return String(id || '').replace(/[^A-Za-z0-9_-]/g, '')
}

// GET 数据接口只允许扩展来源调用：阻止任意网页触发本地端扫描/建目录/读数据。
// 扩展页面因 host_permissions 绕过 CORS，请求不带 Origin 头（实测 Sec-Fetch-Mode:cors / Sec-Fetch-Dest:empty）。
// 任意网页的 fetch 必带 Origin（白名单拦）；<img>/导航/脚本客户端(curl) 的 Sec-Fetch 值不同（no-cors/image/navigate/缺失）。
// 网页阅读源（AI-021 网页源适配器）来源白名单：只认精确/子域匹配的 host，
// 避免伪造相近域名。新增阅读源站点在这里登记（同时需 manifest 匹配 + 适配器 SITES）。
function isPageSourceOrigin(origin) {
  try {
    const host = String(new URL(String(origin || '')).hostname).toLowerCase()
    return host === 'marxists.org' || host.endsWith('.marxists.org')
      || host === 'bilibili.com' || host === 'www.bilibili.com'
  } catch { return false }
}

function originAllowed(origin, req) {
  if (String(origin || '').includes('weread.qq.com')
    || isPageSourceOrigin(origin)) return true
  // 2026-12：按要求不再核对扩展 ID 的具体值（本地测试版从任意文件夹加载也能用）；
  // 只按协议前缀认扩展来源。网页来源仍只限上面的阅读源白名单。
  if (String(origin || '').startsWith('chrome-extension://')) return true
  // 无 Origin：仅放行扩展页/内容脚本发起的浏览器请求指纹
  if (!origin) {
    const mode = req.headers['sec-fetch-mode'] || ''
    const dest = req.headers['sec-fetch-dest'] || ''
    return mode === 'cors' && dest === 'empty'
  }
  return false
}

// 比 originAllowed 更严：用于 /api-config、/hello、翻译等敏感/写接口。只拦网页，不认具体扩展：
//   1. Host 必须是回环地址：挡 DNS rebinding（攻击者域名解析到 127.0.0.1 时浏览器视为
//      同源、请求不带 Origin，响应会被其页面读到）。
//   2. Origin 以 chrome-extension:// 开头即放行——不再核对扩展 ID 的具体值（2026-12 决定）。
//      因此本地打包、从任意文件夹加载的测试版扩展也能连本机服务；代价是别的扩展同样能调用，
//      这里不是强身份验证。
//   3. 没有 Origin（扩展页 GET / 本机脚本）也放行；任意网页的 https:// Origin 仍被拒。
function isExtensionOnly(origin, req) {
  const host = String(req.headers.host || '').toLowerCase()
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) return false
  if (String(origin || '').startsWith('chrome-extension://')) return true
  return !origin
}

function readBody(req) {
  // 必须收集全部 Buffer 后再一次性 toString('utf8') 解码：
  // 逐个 chunk 做 body += chunk 时，若一个多字节 UTF-8 字符跨 chunk 边界，
  // 每次转换都会把不完整的字节解码成 U+FFFD（�），选中文字里就会混入乱码。
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
      catch (e) { reject(e) }
    })
    req.on('error', reject)
  })
}

function readIfExists(p) {
  try { return fs.readFileSync(p, 'utf8') } catch { return '' }
}

// ── 自由模式多对话（2026-11 用户定调）────────────────────────────────────────
// 注册表（agent/data/free-conversations.json）只存标题与状态；"这场对话有多少条消息、
// 最后说话是什么时候"直接数聊天存档——不引入会与真实落库漂移的冗余计数。
// 一次扫描把两个文件的计数都算出来（列表/单条查询共用）。
function conversationCounts() {
  // ── 自由对话实时计数（消息数/最后活跃/首条提问）──
  // 旧实现每 3s 把 chat_input + chat_output 两个文件全读一遍并逐行 parse；
  // 现在是一次 SQL（按 conv 聚合 + 每组取首条提问）。
  const counts = new Map()   // key -> { user, assistant, lastAt, firstUser }
  try {
    for (const r of chatStore().db.prepare(
      "SELECT conv, role, COUNT(*) AS n, MAX(ts) AS lastAt FROM messages WHERE role IN ('user','assistant') AND NOT (role='user' AND content IN ('/归档','/自动整理自由对话')) GROUP BY conv, role",
    ).all()) {
      const c = counts.get(r.conv) || { user: 0, assistant: 0, lastAt: 0, firstUser: '' }
      if (r.role === 'user') c.user += Number(r.n)
      else c.assistant += Number(r.n)
      c.lastAt = Math.max(c.lastAt, Number(r.lastAt) || 0)
      counts.set(r.conv, c)
    }
    for (const r of chatStore().db.prepare(
      "SELECT conv, content, MIN(id) AS firstId FROM messages WHERE role='user' GROUP BY conv",
    ).all()) {
      const c = counts.get(r.conv)
      if (c && !c.firstUser) c.firstUser = String(r.content || '')
    }
    for (const row of chatStore().db.prepare(
      `SELECT conv, MAX(json_extract(payload, '$.freeConsolidation.through')) AS through
         FROM messages WHERE role='user' AND content='/自动整理自由对话'
           AND status='ok' AND json_valid(payload) GROUP BY conv`,
    ).all()) {
      const conversation = counts.get(row.conv)
      if (conversation) conversation.consolidatedThrough = Number(row.through) || 0
    }
  } catch {}
  return counts
}

// 注册表条目 + 实时计数 → 侧栏用的结构。title 为空（还没起名的新对话）时用首条
// 用户消息兜底显示（不写回注册表：标题由侧栏在首条发送后正式落库）。
function decorateConversation(c, counts) {
  const n = counts.get(c.key) || { user: 0, assistant: 0, lastAt: 0, firstUser: '' }
  const fallback = String(n.firstUser || '').replace(/\s+/g, ' ').trim().slice(0, 24)
  return {
    key: c.key,
    title: c.title || fallback || '',
    createdAt: c.createdAt || 0,
    updatedAt: c.updatedAt || c.createdAt || 0,
    lastAt: n.lastAt || c.updatedAt || c.createdAt || 0,
    messages: n.user + n.assistant,
    status: c.status === 'archived' ? 'archived' : 'active',
    archivedAt: c.archivedAt || 0,
    archive: c.archive || null,
    // QQ 专用自由对话不可删除（侧栏据此不画删除按钮；服务端 delete 也拦）。
    deletable: !isQqConversation(QQ_CONFIG_FILE, c.key),
  }
}

/** 读注册表和实时消息计数，旧版默认对话不再显示。 */
function conversationsSnapshot() {
  const registry = readRegistry(SESSIONS_DIR)
  const counts = conversationCounts()
  registry.conversations = registry.conversations.filter((c) => c.key !== LEGACY_FREE_KEY)
  return { registry, counts }
}

// ── 阅读器书库 ────────────────────────────────────────────────────────────────
// 放进来过的 PDF 存原件，下次不用再手动选文件。位置：data\reading\books\<hash>\
//   source.pdf       原件
//   reader-meta.json 书名、页数、打开时间等（书库列表就靠它）
//   meta.json        共读侧记录（书名/更新时间）——「已读过的书籍」列表靠它，
//                    由 registerReaderBook 写；见下面那段"删除语义严格分开"的说明
// 书的内容哈希当目录名，所以同一份文件重复打开只会有一份。
const READER_META = 'reader-meta.json'
const MAX_READER_FILE = 300 * 1024 * 1024     // 单个 PDF 上限 300MB

/** 阅读器哈希的校验：只接受十六进制内容哈希（带不带 `rd_` 前缀都认，顺手挡路径穿越） */
function normalizeReaderHash(h) {
  let s = String(h || '').trim().toLowerCase()
  if (s.startsWith('rd_')) s = s.slice(3)
  return /^[a-f0-9]{16,64}$/.test(s) ? s : ''
}

// 阅读器的书**只有一个目录名**：`rd_` + 内容哈希。
//
// 为什么必须只有一种写法（2026-11 实测踩到）：书库侧与共读侧共用同一个目录，
// 若书库侧按裸哈希建 `books\<hash>\`、共读侧按 `rd_<hash>` 建，同一本 PDF 会裂成
// 两个目录 —— 实测表现是 reader-meta.json 与 meta.json 各躺一边，而
// `reader-book-file?hash=<hash>` 找不到原件（它落在另一个目录里）。
// 所以：**进来先归一化**。裸哈希（老扩展 / 老书库列表）与带前缀的都认，出来一律带前缀。
const READER_BOOK_PREFIX = 'rd_'

/** 阅读器元信息里的"新鲜度"字段：合并时取两边较新者，不参与"信息是否已覆盖"的比对 */
const RECENCY_KEYS = new Set(['lastOpenedAt', 'updatedAt'])

/** 任意形态的阅读器哈希/书 ID → 目录名（`rd_<32~64位十六进制>`）；不像则返空串 */
function readerBookHash(input) {
  const s = String(input || '').trim().toLowerCase()
  const bare = s.startsWith(READER_BOOK_PREFIX) ? s.slice(READER_BOOK_PREFIX.length) : s
  const hash = normalizeReaderHash(bare)
  return hash ? READER_BOOK_PREFIX + hash : ''
}

function readerDir(hash) { return path.join(BOOKS_DIR, readerBookHash(hash) || String(hash || '')) }
function readerFilePath(hash, format) {
  const type = format || readReaderMeta(hash)?.format || 'pdf'
  return path.join(readerDir(hash), 'source.' + (Object.hasOwn(READER_MIME, type) ? type : 'pdf'))
}

/**
 * 这个名字是**真书名**，还是"磁盘上的兜底文件名"？（2026-11 加，用户实测踩到）
 *
 * ── 为什么必须有这道判断 ──────────────────────────────────────────────────────
 * 书库把原件统一存成 `<hash>\source.pdf`。于是"这个文件叫什么"和"这本书叫什么"
 * 在**一条路径上重合了**：从书库里再打开一次原件、或者把那份原件拖进窗口，
 * 浏览器给出来的文件名就是 `source.pdf` —— 它会被当成书名一路存下去。
 * 而 `writeReaderMeta` 是**合并覆盖**（后写的盖先写的），所以真名一旦被这么盖掉
 * 就再也回不来了：用户在书库界面看到的就是一本叫 `source.pdf` 的书。
 * 用户实测报的正是这个（两本真书的名字都变成了 `source.pdf`）。
 *
 * ── 判据取"我们自己的内部文件名"，而不是"看着像不像书名" ─────────────────────
 * 只挡两种我们**自己制造**的名字：
 *   · `source.pdf`  —— 书库内部原件的固定名（见 readerFilePath）
 *   · `未命名.pdf`  —— 阅读器读不到文件名时的占位（extension/reader.js）
 * 不挡 `sample.pdf` / `scan.pdf` / `many.pdf` 这类：它们**可能真是用户自己的文件名**，
 * 挡掉等于替用户判断"你这名字不像书名"——那是越权，而且会静默吞掉真名。
 *
 * ⚠️ 只在**已经有真名**时才拿它做判据（见 writeReaderMeta）：首次存书时哪怕名字是
 * `source.pdf` 也照存——空着比存个兜底名更糟，而且用户能自己改。
 */
const GENERIC_READER_NAMES = new Set(['source.pdf', '未命名.pdf', 'source.epub', '未命名.epub', 'source.mobi', '未命名.mobi'])
function isRealBookName(name) {
  const n = String(name == null ? '' : name).trim()
  if (!n) return false
  return !GENERIC_READER_NAMES.has(n.toLowerCase())
}

// ── 阅读器的书在「共读侧」的身份（2026-11）─────────────────────────────────────
// 背景：以前只有微信读书的书有共读侧身份（内容脚本从阅读页 URL 取 bookId），我们自己的
// 阅读器是另一套（内容哈希 + reader-meta.json）。后果：打开 PDF 不进「已读过的书籍」，
// 在阅读器里点「设为引用」被后台判成"当前页面未关联任何书籍"。
//
// 现在统一成一个 ID 形态：`rd_` + PDF 内容哈希。开口在 extension/reader.js 的
// readerBookId，**两处必须一致**；它与 PDF 一一对应，也与微信读书的 CB_xxx 天然不撞。
/** 这个共读侧 bookId 是不是阅读器的书 */
function isReaderBookId(bookId) {
  const s = String(bookId || '')
  return s.startsWith(READER_BOOK_PREFIX) && /^[a-f0-9]{32,64}$/i.test(s.slice(READER_BOOK_PREFIX.length))
}

/** 阅读器书 ID → 内容哈希（不是阅读器的书返空串） */
function readerHashOf(bookId) {
  return isReaderBookId(bookId) ? String(bookId).slice(READER_BOOK_PREFIX.length).toLowerCase() : ''
}

/**
 * 把阅读器的书登记到共读侧（写 `<hash>/meta.json`，即「已读过的书籍」列表的数据源）。
 *
 * ⚠️ 与书库那条线的关系（动这里之前先读这段）：
 *   · `<hash>/reader-meta.json` + `source.pdf` = **书库侧**：PDF 原件、页数、阅读器进度/译文；
 *   · `<hash>/meta.json` + `chapters/`         = **共读侧**：书名、引用、聊天记录。
 * 两边共用同一个目录（都挂在 data\reading\books\ 下），但**删除语义严格分开**：
 *   · /book-delete        只清共读侧，**绝不删 source.pdf**；
 *   · /reader-book-delete 只清书库侧，**绝不删 meta.json / 引用 / 聊天**。
 * 即使用同一个书 ID 把两边串起来展示，两个删除入口也不互相触发、不做"是否一并删除"的联动。
 *
 * reader-meta.json 不存在时补一份：这样书库列表（listReaderBooks）也能看到这本，
 * 用户在阅读器书库里能直接删原件。目录名是原件内容的指纹，补 writeReaderMeta 是安全的。
 */
function registerReaderBook({ bookId, name = '' }) {
  const hash = readerHashOf(bookId)
  if (!hash) return null
  fs.mkdirSync(readerDir(hash), { recursive: true })
  if (!readReaderMeta(hash)) writeReaderMeta(hash, { name: String(name || '').slice(0, 200) })
  return writeBookMeta(bookId, { bookId, baseBookId: bookId, bookTitle: String(name || '') })
}

function readReaderMeta(hash) {
  try { return JSON.parse(fs.readFileSync(path.join(readerDir(hash), READER_META), 'utf8')) } catch { return null }
}

function writeReaderMeta(hash, patch) {
  const dir = readerDir(hash)
  fs.mkdirSync(dir, { recursive: true })
  const prev = readReaderMeta(hash) || {}
  /**
   * ⚠️ **兜底文件名不许覆盖已有的真名**（2026-11，用户实测报的 bug）。
   *
   * 这是全仓库唯一写 `reader-meta.json` 的地方，三条路都经过它：
   *   · `POST /reader-book-file`（打开本地文件、或把书库原件再打开一次）
   *   · `POST /reader-book`（阅读器保存进度时顺带报名字，见 reader.js 的 touchLibraryMeta）
   *   · `registerReaderBook`（登记共读侧）
   * 其中第二条每次翻页/翻译都会调，所以一旦某个调用方手里是错名字，
   * 一次误写就会被**反复加固**、再也回不去。
   *
   * 留痕：被挡下来时把那个名字记进 `nameRejected`，不是静默丢弃——
   * 排查"书名怎么不对"时，这一格直接告诉你"有人拿 source.pdf 想覆盖过"。
   */
  const next = Object.assign({}, prev, patch, { hash, updatedAt: Date.now() })
  if (isRealBookName(prev.name) && 'name' in patch && !isRealBookName(patch.name)) {
    next.name = prev.name
    next.nameRejected = String(patch.name == null ? '' : patch.name).slice(0, 200)
    next.nameRejectedAt = Date.now()
    console.log(`[reader] 拒绝用兜底文件名覆盖书名：${hash.slice(0, 12)}… 保留「${prev.name}」，挡下「${next.nameRejected}」`)
  }
  fs.writeFileSync(path.join(dir, READER_META), JSON.stringify(next, null, 2))
  return next
}

/**
 * 把老目录名（裸哈希）**合并进**规范目录（`rd_` + 哈希）。返回合并了几本。
 *
 * 为什么必须有这一步（2026-11 实测踩到，用户当场看到"书库里两条相同的项、都点不动"）：
 * 目录名曾经是裸哈希，后来规范成 `rd_<hash>`。只要有一瞬间的读写不同步
 *（最典型：扩展已更新、本机服务还是旧进程），同一本 PDF 就会裂成两个目录 ——
 * 老目录里有 source.pdf，新目录里只有记录。列表按"有没有 reader-meta.json"判定，
 * 于是同一本书出现两条；两条又都因为"记录在 A、原件在 B"而 hasFile=0，全部变灰不可点。
 *
 * 所以合并做成**读列表时的常规动作**，不指望"大家都记得重启"。规则：
 *   · 规范目录里的东西（更新的元信息、共读侧 meta.json/引用/聊天）**一律不动**；
 *   · 只从老目录搬走缺的东西（原件、缺失的元信息字段），然后把老目录清掉；
 *   · 老目录里若有认不出的文件（用户自己放的笔记之类）→ **不删目录**，只提示，绝不吞数据。
 * 幂等：合并过一次之后，老目录已不存在，之后再跑什么都不做。
 */
function mergeLegacyReaderDirs() {
  let names = []
  try { names = fs.readdirSync(BOOKS_DIR) } catch { return 0 }
  let merged = 0
  for (const name of names) {
    if (name.startsWith(READER_BOOK_PREFIX)) continue          // 已是规范目录名
    const bare = normalizeReaderHash(name)
    if (!bare || bare !== name) continue                       // 不是裸哈希目录，别碰
    const legacyDir = path.join(BOOKS_DIR, name)
    const canonDir = readerDir(bare)                           // = rd_<hash>
    if (legacyDir === canonDir) continue
    let st = null
    try { st = fs.statSync(legacyDir) } catch { continue }
    if (!st.isDirectory()) continue
    const legacyHasReaderMeta = fs.existsSync(path.join(legacyDir, READER_META))
    const legacyHasSource = fs.existsSync(path.join(legacyDir, 'source.pdf'))
    if (!legacyHasReaderMeta && !legacyHasSource) continue     // 老目录里没有书库侧的东西 → 与本次合并无关

    try {
      fs.mkdirSync(canonDir, { recursive: true })
      let moved = ''
      if (legacyHasSource && !fs.existsSync(readerFilePath(bare))) {
        fs.copyFileSync(path.join(legacyDir, 'source.pdf'), readerFilePath(bare))
        moved = 'source.pdf'
      }
      if (legacyHasReaderMeta) {
        // 缺什么补什么：规范目录里已有的字段不动（那边的 lastOpenedAt/pages 更新）
        const legacyMeta = JSON.parse(fs.readFileSync(path.join(legacyDir, READER_META), 'utf8'))
        const cur = readReaderMeta(bare) || {}
        const patch = {}
        for (const [k, v] of Object.entries(legacyMeta)) {
          if (RECENCY_KEYS.has(k)) continue                  // 新鲜度字段：取两边里更新的那个
          if (cur[k] === undefined || cur[k] === '' || cur[k] === null) patch[k] = v
        }
        // 老目录更晚打开过（少见但可能：先老后新之后又用旧版扩展打开过）→ 新鲜度也取较大的
        if (Number(legacyMeta.lastOpenedAt) > Number(cur.lastOpenedAt || 0)) patch.lastOpenedAt = legacyMeta.lastOpenedAt
        if (Object.keys(patch).length) {
          writeReaderMeta(bare, patch)
          moved = moved ? moved + '+meta' : 'meta'
        }
      }
      // 老目录里的残留：只删"内容已经被规范目录覆盖"的同名文件，认不出的一律留着。
      //   · source.pdf      → 两处都逐字节读出来比，一致才删（原件是用户的东西，从严）
      //   · reader-meta.json → **不是比字节，是比信息**：老文件里每个字段在规范目录里
      //     都有相同值（合并时"缺什么补什么"已把它带过去了），老文件就是冗余的。
      //     踩过两次：先是把刚复制走的原件当成"未知文件"→ 老目录永远留着、列表永远两条；
      //     再是要求两文件逐字节相同 → 只差一个 lastOpenedAt 就被判成"内容不同"，
      //     同样卡住不删。判据必须是"信息是否已经都在"，不是"字节是否一样"。
      const sameFile = (a, b) => {
        try {
          const x = fs.readFileSync(a)
          const y = fs.readFileSync(b)
          // 注意：node:fs 的 readFileSync 返回 **Buffer**（Uint8Array），Buffer 没有
          // Uint8Array.prototype.equals —— 写成 x.equals(y) 会抛 TypeError，被 catch
          // 吞掉后一律判成"不一致"。用 Buffer.compare。
          return x.length === y.length && Buffer.compare(x, y) === 0
        } catch { return false }
      }
      const metaCovered = () => {
        try {
          const legacyMeta = JSON.parse(fs.readFileSync(path.join(legacyDir, READER_META), 'utf8'))
          const cur = readReaderMeta(bare) || {}
          // 时间戳这类"新鲜度"字段不参与比对：规范目录那边本来就更新，取值以它为准
          // （比 lastOpenedAt 是踩过的坑：老=1、新=2 被判成"信息没覆盖"，老目录就永远删不掉）
          return Object.entries(legacyMeta)
            .every(([k, v]) => RECENCY_KEYS.has(k) || cur[k] === v)
        } catch { return false }
      }
      const sourceCovered = () => sameFile(path.join(legacyDir, 'source.pdf'), readerFilePath(bare))
      const leftovers = fs.readdirSync(legacyDir).filter((n) => {
        if (n === 'source.pdf') return !sourceCovered()
        if (n === READER_META) return !metaCovered()
        return true                                  // 不认识的东西：留着，不删
      })
      if (leftovers.length) {
        console.log(`[reader] 老目录 ${name.slice(0, 12)}… 合并了 ${moved}，但还剩 ${leftovers.join(',')}，暂不删除`)
      } else {
        fs.rmSync(legacyDir, { recursive: true, force: true })
        console.log(`[reader] 老目录 ${name.slice(0, 12)}… 已并入 ${path.basename(canonDir).slice(0, 15)}…（${moved || '无文件'}）`)
      }
      merged++
    } catch (e) {
      console.log(`[reader] 合并老目录失败（跳过，不影响其它书）：${name.slice(0, 12)}… ${e.message}`)
    }
  }
  return merged
}

function listReaderBooks() {
  // 先合并历史遗留的目录名（幂等，见函数内注释）：不合并的话同一本 PDF 会列出两条、
  // 且因为"记录在一边、原件在另一边"而两条都点不动
  mergeLegacyReaderDirs()
  const out = []
  let names = []
  try { names = fs.readdirSync(BOOKS_DIR) } catch { return out }
  for (const name of names) {
    const meta = readReaderMeta(name)
    if (!meta) continue                       // 不是阅读器的书（微信读书的书目录没有这个文件）
    let size = 0
    try { size = fs.statSync(readerFilePath(name)).size } catch {}
    /**
     * ⚠️ **原件不在了 = 这一项就不存在**（2026-11 用户定调："没有就是没有了"）。
     *
     * 为什么不留"只有记录"的空项：书库这一栏代表的就是**那个 PDF 文件**。
     * 文件没了，留一条点不开、又删不掉的记录只会让人困惑——
     * 用户实测报过两轮："书库里有一个 sample.pdf 无法删除"。
     * 所以规则只有一条，不再看名字、不再看别的条件：**没有 source.pdf 就不列**，
     * 顺手把那份 reader-meta.json 清掉（否则它会一直躺在那儿）。
     *
     * 代价（用户明确接受）：这份文件上"读到第几页、译过哪些段落"的记录跟着没。
     * 侧栏的划线 / 讨论 / 聊天不受影响（那是共读侧，另一条线，见 /reader-book-delete）。
     *
     * 历史（别再走回去）：我们试过两种折中，都被否了——
     *   · 列出来但点不动（用户："无法删除"）；
     *   · 列出来并给一个"清掉这一项"的按钮（用户："我们为什么要有借书卡这个机制"）。
     */
    if (size === 0) {
      try {
        fs.rmSync(path.join(readerDir(name), READER_META), { force: true })
        console.log(`[reader] 原件不在了，清掉这一项记录：${normalizeReaderHash(name).slice(0, 12)}…`)
      } catch (e) {
        console.log(`[reader] 清记录失败（跳过，不影响其它书）：${name.slice(0, 12)}… ${e.message}`)
      }
      continue
    }
    // hash 回裸哈希（去掉目录名上的 rd_ 前缀）：扩展那边一律用裸哈希当键
    //（chrome.storage 的 rd:book:<hash>、/reader-book-file?hash=），别在这里换形态
    out.push(Object.assign({}, meta, { hash: normalizeReaderHash(name), size, hasFile: size > 0 }))
  }
  out.sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0))
  return out
}

/** 读原始字节的请求体（PDF 上传不能套 JSON/base64） */
function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(Object.assign(new Error('too large'), { code: 'TOO_LARGE' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function normalizeText(text) {
  return String(text || '').replace(/\s+/g, '')
}

function looksWereadEncoded(text) {
  return /^[0-9A-Fa-f]{32}[A-Za-z0-9+/=]{100,}$/.test(String(text || '').trim())
}

function cjkCount(text) {
  return (String(text || '').match(/[\u4e00-\u9fff]/g) || []).length
}

/**
 * 译文（2026-11）：PDF 阅读器「设为引用」时随标注一起报上来的那半边。
 *
 * 为什么要在这里收口：它从 /annotation 的请求体一路被写进 annotations.jsonl，
 * 再由 SSE 推送、GET /annotations、/history 三条路读回去。只要有一处漏掉，
 * 用户看到的就是"设为引用之后译文不见了"——2026-11 之前三处全漏，
 * 译文压根没落过盘（实测 data\reading\annotations.jsonl 里 19 条 translate-tool
 * 记录一条都没有这个字段）。所以长度上限只在这一处定，别的分支一律用它。
 *
 * 超长直接截断而不是拒绝：引用本身仍然可用（原文才是引用的身份），
 * 不该因为译文过长让整次「设为引用」失败。
 */
const MAX_TRANSLATION_CHARS = 4000
function annTranslation(v) {
  const t = String(v || '').trim()
  return t ? t.slice(0, MAX_TRANSLATION_CHARS) : ''
}

function safeWriteContent(bookId, chapterUid, text, selectedText) {
  const chapterFile = path.join(bookDir(bookId), 'chapters', `${sanitizePathPart(chapterUid) || '_invalid'}.txt`)
  const existing = readIfExists(chapterFile)
  if (existing && existing.length > text.length) {
    if (looksWereadEncoded(existing) && cjkCount(text) > 50) {
      fs.writeFileSync(chapterFile, text)
      return 'replacedEncoded'
    }
    const existingHasSelection = selectedText && normalizeText(existing).includes(normalizeText(selectedText))
    const textHasSelection = selectedText && normalizeText(text).includes(normalizeText(selectedText))
    if (selectedText && (existingHasSelection || !textHasSelection)) {
      return 'keptExisting'
    }
    if (!selectedText) {
      return 'keptExisting'
    }
  }
  fs.writeFileSync(chapterFile, text)
  return 'written'
}

/**
 * 翻译记录（工具箱「贴回本页译文」的数据源）：一行一条 JSON。
 * 存 url / 页面标题 / 原文 / 译文 / 页面坐标，用于把译文重新贴回原来的位置。
 */
function readToolRecords() {
  const out = []
  let raw = ''
  try { raw = fs.readFileSync(TOOL_HISTORY, 'utf8') } catch { return out }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch {}
  }
  return out
}

function writeToolRecords(records) {
  const body = records.map((r) => JSON.stringify(r)).join('\n')
  fs.writeFileSync(TOOL_HISTORY, body + (records.length ? '\n' : ''))
}

function writeBookMeta(bookId, data) {
  if (!bookId) return
  const file = path.join(bookDir(bookId), 'meta.json')
  const prev = (() => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return {} }
  })()
  const next = {
    ...prev,
    bookId,
    baseBookId: data.baseBookId || baseBookId(bookId),
    bookTitle: data.bookTitle || prev.bookTitle || '',
    wereadBookId: data.wereadBookId || prev.wereadBookId || '',
    updatedAt: Date.now(),
  }
  fs.writeFileSync(file, JSON.stringify(next))
}

function triggerInject(message) {
  const pendingFile = path.join(INBOX_DIR, 'pending.txt')
  fs.appendFileSync(pendingFile, message + '\n')
  const injectScript = path.join(__dirname, '..', 'agent', 'scripts', 'inject.sh')
  if (fs.existsSync(injectScript)) {
    try { execSync(`bash "${injectScript}"`, { timeout: 5000 }) }
    catch (e) { /* inject 失败不影响接收端运行 */ }
  }
}

// 相处规则面板（2026-12）：设置菜单「⋯ → 相处规则」的数据端。
// 增删是机械操作（不调模型）；整理走 agreement.js 的同一套提示词与校验，
// 模型调用从 receiver 发（不需要正在进行的对话，规则是全局的）。
const AGREEMENT_JUDGE_SYSTEM = '你只负责按用户的指令输出要求格式的结果，不附加任何解释。'

async function agreementLLM(prompt, maxTokens) {
  const cfg = resolveApiConfig()
  if (!isConfigured(cfg)) {
    throw new Error('模型 API 未配置：请在侧栏右上角「⋯ → 模型配置」里填写 API 地址与 Key')
  }
  const out = await completionOnce({
    apiBase: cfg.apiBase,
    apiKey: cfg.apiKey,
    model: cfg.model,
    system: AGREEMENT_JUDGE_SYSTEM,
    prompt,
    maxTokens: maxTokens || 2048,
    temperature: 0,
  })
  if (!out.ok) throw new Error('模型输出被截断，请稍后重试')
  return out.text
}

function agreementPayload(extra = {}) {
  const { raw, rules } = readRules(AGREEMENT_FILE)
  return { rules, max: MAX_RULES, invalid: isLegacyProse(raw), ...extra }
}

// 相处规则「效果预览」（2026-12）：不在 receiver 里另拼一份提示词、另调一次模型。
// 改成把固定提问交给 agent，由它走和正式聊天同一条 say({ preview: true })：
// 同一份 AGENT.md + persona + 【本轮消息】锚点 + 提纲/查证/汇总流水线，
// 相处规则仍由 currentSystem 从 agreement.md 现读；只隔离掉历史与落库。
const AGREEMENT_PREVIEW_TIMEOUT_MS = 180000
async function requestAgentAgreementPreview(question, timeoutMs = AGREEMENT_PREVIEW_TIMEOUT_MS) {
  fs.mkdirSync(AGREEMENT_PREVIEW_DIR, { recursive: true })
  const id = randomUUID()
  const reqFile = path.join(AGREEMENT_PREVIEW_DIR, id + '.req.json')
  const resFile = path.join(AGREEMENT_PREVIEW_DIR, id + '.res.json')
  const tmpReq = reqFile + '.tmp'
  fs.writeFileSync(tmpReq, JSON.stringify({ id, question, ts: Date.now() }), 'utf8')
  fs.renameSync(tmpReq, reqFile)
  const started = Date.now()
  while (Date.now() - started <= timeoutMs) {
    try {
      if (fs.existsSync(resFile)) {
        let out = null
        try { out = JSON.parse(fs.readFileSync(resFile, 'utf8')) } catch {}
        if (out) {
          try { fs.unlinkSync(resFile) } catch {}
          return out
        }
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 150))
  }
  try { fs.unlinkSync(reqFile) } catch {}
  throw new Error('AI 试答超时（后台没有回应）。请确认 CoRead 已启动、模型 API 可用，稍后点「重试」')
}

// ── 预览状态缓存（2026-12）───────────────────────────────────────────────────
// 用户要「保存上一次这份相处规则拿出来的结果」，且打开时不主动重跑：
//   · 成功结果（含规则指纹、固定提问、回答、时间）→ 下次打开只显示「上次结果」，点开直接看；
//   · 规则改了、还没等到结果就退出 → 这里留一个 pending 标记（同一规则指纹），下次打开自动弹出继续生成/等待；
//   · 从没试过、规则改过但没请求过 → 无标记，前端保持收起不调模型。
// 按 agreementFingerprint(raw) 判断是否属于当前规则，另外核对固定提问没变。
// 放在 runtime（可随时删）：删了只是回到「未试答」，不影响任何正式对话。
function readAgreementPreviewStateFile() {
  try {
    const o = JSON.parse(fs.readFileSync(AGREEMENT_PREVIEW_CACHE_FILE, 'utf8'))
    if (o && o.version === 1 && typeof o.rulesHash === 'string') return o
  } catch {}
  return null
}
/** 先看当前规则对应的状态：ready（已保存结果）/ pending（上次没等到结果）/ null（未试答或旧规则）。 */
function agreementPreviewStateForCurrent() {
  const { raw } = readRules(AGREEMENT_FILE)
  const rulesHash = agreementFingerprint(raw)
  const c = readAgreementPreviewStateFile()
  if (!c || c.rulesHash !== rulesHash || c.question !== AGREEMENT_PREVIEW_QUESTION) return null
  if (typeof c.reply === 'string' && c.reply.trim()) return { status: 'ready', reply: c.reply, ts: c.ts || 0, rulesHash }
  if (c.pending === true) return { status: 'pending', rulesHash }
  return null
}
function writeAgreementPreviewStateFile(obj) {
  try { writeFileAtomic(AGREEMENT_PREVIEW_CACHE_FILE, JSON.stringify({ version: 1, question: AGREEMENT_PREVIEW_QUESTION, ...obj })) }
  catch (e) { console.log(`  ⚠️ 相处预览状态缓存写入失败（不影响本次显示）：${e.message}`) }
}
function writeAgreementPreviewPending(rulesHash) {
  if (!rulesHash) return
  writeAgreementPreviewStateFile({ rulesHash, reply: '', pending: true, ts: Date.now() })
}
function writeAgreementPreviewCache(rulesHash, reply) {
  const text = String(reply || '')
  if (!rulesHash || !text.trim()) return
  writeAgreementPreviewStateFile({ rulesHash, reply: text, pending: false, ts: Date.now() })
}
// 同一份规则同时只让 agent 跑一次：关闭后马上重开、或旧请求还在路上时，新请求等同一次结果。
const agreementPreviewJobs = new Map()

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || ''
  res.setHeader('Access-Control-Allow-Origin', origin || '*')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')

  // OPTIONS 预检直接放行
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.writeHead(204); res.end(); return
  }

  if (req.url === '/usage') {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Type', 'application/json')
    if (!isExtensionOnly(origin, req) || (!origin && req.headers['sec-fetch-mode'] !== 'cors')) {
      res.writeHead(403); res.end('{}'); return
    }
    try {
      if (req.method === 'POST') {
        if (!req.headers['content-type']?.startsWith('application/json')) throw Error()
        const item = JSON.parse(await readRawBody(req, 32768))
        if (item.name === 'consent') {
          if (typeof item.enabled !== 'boolean' || !funnels.consent(item.enabled, item)) res.statusCode = 409
        } else if (Array.isArray(item)) {
          for (const event of item.slice(0, 100)) funnels.event(event)
        } else funnels.event(item)
      } else if (req.method !== 'GET') res.statusCode = 405
      res.end(JSON.stringify(funnels.status()))
    } catch { res.writeHead(400); res.end('{}') }
    return
  }

  if (req.url.split('?')[0] === '/video-transcript') {
    if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    try {
      const key = new URL(req.url, 'http://localhost').searchParams.get('key') || ''
      if (req.method === 'GET') res.end(JSON.stringify({ transcript: readVideoTranscript(key) }))
      else if (req.method === 'POST') {
        const input = JSON.parse(await readRawBody(req, 4 * 1024 * 1024))
        res.end(JSON.stringify({ transcript: saveVideoTranscript(key, input) }))
      } else { res.writeHead(405); res.end('{}') }
    } catch (error) { res.statusCode = 400; res.end(JSON.stringify({ error: error.message })) }
    return
  }

  if (req.url === '/speech/voices' || req.url === '/speech/preview') {
    if (!isExtensionOnly(origin, req) || req.method !== 'POST') {
      res.writeHead(403); res.end('{}'); return
    }
    try {
      const { voiceList } = await import('../agent/lib/tts-voices.js')
      const { validateSpeechOptions, speechType } = await import('../agent/lib/tts-provider.js')
      const data = JSON.parse(await readRawBody(req, 128 * 1024))
      const saved = data.followChat === true ? resolveApiConfig() : resolveTtsConfig().effective
      if (data.followChat === true) {
        data.ttsBase = saved.apiBase
        data.ttsModel = saved.model
        data.speech = {type:'auto',voice:data.speech?.voice || ''}
      }
      const apiBase = String(data.ttsBase || resolveApiConfig().apiBase || '').trim()
      const url = new URL(apiBase)
      if (!['https:', 'http:'].includes(url.protocol)) throw Error('请检查朗读地址。')
      const apiKey = data.ttsKey || (!data.clearTtsKey && saved.apiBase && url.origin === new URL(saved.apiBase).origin ? saved.apiKey : '')
      const config = { apiBase, apiKey, model:data.ttsModel || resolveApiConfig().model, speech:data.speech }
      res.setHeader('Cache-Control','no-store')
      if (req.url === '/speech/voices') {
        res.setHeader('Content-Type','application/json')
        res.end(JSON.stringify(await voiceList(config,data.refresh)))
      } else {
        if (!apiKey) throw Error('请先填写该服务的密钥。')
        config.speech = validateSpeechOptions(data.speech)
        const voice = speechType(config) === 'deepseek' ? config.speech.voice : undefined
        const audio = await synthesizeSpeech('你好，我是 CoRead。一起读一本好书吧。',{config,voice})
        res.setHeader('Content-Type','audio/wav')
        res.end(audio)
      }
    } catch (e) {
      res.writeHead(400,{'Content-Type':'application/json'})
      res.end(JSON.stringify({error:e.message}))
    }
    return
  }

  if (req.url === '/speech/tts') {
    if (!isExtensionOnly(origin, req) || req.method !== 'POST') {
      res.writeHead(403); res.end('{}'); return
    }
    try {
      const body = JSON.parse(await readRawBody(req, 128 * 1024))
      const audio = await synthesizeSpeech(body?.text, body?.voice ? { voice: body.voice } : {})
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': audio.length, 'Cache-Control': 'no-store' })
      res.end(audio)
    } catch (error) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: error.message }))
    }
    return
  }

  // 流式朗读：把 DeepSeek 的 PCM 响应原样转给扩展，不在这里攒整段。
  if (req.url === '/speech/tts-stream') {
    if (!isExtensionOnly(origin, req) || req.method !== 'POST') {
      res.writeHead(403); res.end('{}'); return
    }
    const abort = new AbortController()
    const onClose = () => { if (!res.writableEnded) abort.abort() }
    res.on('close', onClose)
    try {
      const body = JSON.parse(await readRawBody(req, 128 * 1024))
      const stream = await streamSpeech(body?.text, {
        ...(body?.voice ? { voice: body.voice } : {}),
        signal: abort.signal,
      })
      res.writeHead(200, {
        'Content-Type': 'audio/pcm',
        'Cache-Control': 'no-store',
        'X-Audio-Sample-Rate': '24000',
        'X-Audio-Channels': '1',
        'X-Audio-Bits': '16',
      })
      if (typeof res.flushHeaders === 'function') res.flushHeaders()
      await pipeline(stream, res)
    } catch (error) {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: error.message }))
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy()
      }
    } finally {
      res.off('close', onClose)
    }
    return
  }

  const videoChunk = /^\/speech\/video-chunk\/(local|deepseek|custom)$/.exec(req.url)
  if (videoChunk || ['/speech/status', '/speech/download', '/speech/provider', '/speech/settings', '/speech/tts-voice', '/speech/transcribe', '/speech/remove'].includes(req.url)) {
    const method = req.url === '/speech/status' ? 'GET' : 'POST'
    if (!isExtensionOnly(origin, req) || req.method !== method) {
      res.writeHead(403); res.end('{}'); return
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    try {
      let result
      if (videoChunk || req.url === '/speech/transcribe') {
        const limit = videoChunk ? MAX_VIDEO_CHUNK_BYTES : MAX_SPEECH_BYTES
        // 扩展停止下载本次响应时，只中断这一段的本地识别或云端请求。
        const controller = new AbortController()
        const onClose = () => controller.abort()
        res.once('close', onClose)
        try {
          result = await transcribeSpeech(await readRawBody(req, limit), videoChunk?.[1], controller.signal)
        } finally { res.off('close', onClose) }
      } else if (req.url === '/speech/remove') {
        result = await removeLocalSpeechModel()
      } else {
        if (req.url === '/speech/download') {
          startSpeechDownload()
        }
        if (req.url === '/speech/provider') {
          const { provider } = JSON.parse(await readRawBody(req, 8192))
          await setSpeechProvider(provider)
        }
        if (req.url === '/speech/settings') {
          const input = JSON.parse(await readRawBody(req, 128 * 1024))
          const saved = await updateSpeechSettings(input)
          if (!saved.ok) {
            res.statusCode = 400
            res.end(JSON.stringify({ error: saved.error }))
            return
          }
          res.end(JSON.stringify(saved.value))
          return
        }
        if (req.url === '/speech/tts-voice') {
          const { voice } = JSON.parse(await readRawBody(req, 8192))
          await setTtsVoice(voice)
        }
        result = await speechStatus()
      }
      res.end(JSON.stringify(result))
    } catch (error) {
      res.statusCode = 400
      if (res.destroyed) return
      const tooLarge = videoChunk ? '单段视频音频过长，请更新扩展。' : '音频超过 30 分钟。'
      res.end(JSON.stringify({ error: error.code === 'TOO_LARGE' ? tooLarge : error.message }))
    }
    return
  }

  if (req.url === '/tray/video-completions' && req.method === 'POST') {
    if (origin || req.headers.host !== '127.0.0.1:7239' || req.headers['x-coread-client'] !== 'tray') {
      res.writeHead(403); res.end('{}'); return
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ videos: desktopVideoCompletions.splice(0).filter(video => chatStore().hasMessage(video.resultId)) }))
    return
  }

  // 一键更新（2026-12）：扩展「连接与更新」页的「一键更新」按钮调用这个接口。
  // 浏览器扩展不能自己运行本机程序，所以它只负责"按键"；真正干活的是托盘那套自动更新
  // （internal\self-update.ps1：验证配套清单签名 → 下载 → 核对 SHA-256 → 交给 Update-CoRead.cmd 替换、重启）。
  // 只在便携包里可用（开发目录没有更新器）；返回 { ok:true } 只表示"更新窗口已经拉起来"，
  // 后面用户还要在电脑上弹出的窗口里点一次确认（那里会显示下载进度）。
  if (req.url === '/desktop/self-update' && req.method === 'POST') {
    if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
    const reply = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(value))
    }
    if (LAYOUT_KIND !== 'package') { reply(409, { ok: false, error: 'dev-layout' }); return }
    const helper = path.join(PACKAGE_ROOT, 'internal', 'self-update.ps1')
    if (!fs.existsSync(helper)) { reply(409, { ok: false, error: 'missing-helper' }); return }
    try {
      const powershellExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const child = spawn(fs.existsSync(powershellExe) ? powershellExe : 'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', helper, '-Root', PACKAGE_ROOT],
        { detached: true, stdio: 'ignore', windowsHide: true })
      child.on('error', () => {})
      child.unref()
      reply(200, { ok: true })
    } catch (error) {
      reply(500, { ok: false, error: String(error?.message || error) })
    }
    return
  }

  // agent 按需向打开的 PDF 阅读器取原文。书籍切换、关闭或断线都不能当作读到书末。
  if (req.url.split('?')[0] === '/onward-progress') {
    if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    try {
      if (req.method === 'GET') {
        const params = new URL(req.url, 'http://localhost').searchParams
        const tasks = [...onwardProgress.values()]
          .filter(task => task.bookId === params.get('bookId') && Date.now() - task.updatedAt < 300000)
          .sort((a, b) => b.startedAt - a.startedAt)
        res.end(JSON.stringify(params.has('all') ? tasks : tasks[0] || null))
        return
      }
      if (req.method !== 'POST') { res.writeHead(405); res.end('{}'); return }
      const data = await readBody(req)
      if (!/^rd_[a-f0-9]+$/i.test(data.bookId || '') || typeof data.runId !== 'string' ||
          !['reading', 'reviewing', 'summarizing', 'done', 'stopped', 'error'].includes(data.phase)) throw Error('无效的代读进度')
      const previous = onwardProgress.get(data.runId)
      if (!Number.isFinite(data.startedAt) || previous?.startedAt > data.startedAt) { res.end('{}'); return }
      const value = { bookId: data.bookId, runId: data.runId, startedAt: data.startedAt, phase: data.phase, turnTs: Number(data.turnTs) || 0,
        current: normalizeReadingAnchors(data.current), passed: normalizeReadingAnchors(data.passed),
        resume: normalizeReadingAnchors(data.resume), summary: typeof data.summary === 'string' ? data.summary.slice(0, 12000) : '', handoff: validOnwardHandoff(data.handoff, String(data.summary || '').slice(0, 12000)), updatedAt: Date.now() }
      // 有上限的瞬时状态，进度不写进聊天记录。
      if (!previous && onwardProgress.size >= 64) onwardProgress.delete(onwardProgress.keys().next().value)
      onwardProgress.set(value.runId, value)
      pushSSE('onward-progress', value)
      res.end('{}')
    } catch (e) { res.writeHead(400); res.end(JSON.stringify({ error: e.message })) }
    return
  }

  if (req.url.split('?')[0] === '/reader-onward' && req.method === 'POST') {
    if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    try {
      const data = await readBody(req)
      if (data.action === 'reply') {
        const pending = onwardPageRequests.get(data.id)
        if (pending && pending.bookId === data.bookId) pending.finish(data)
        res.end('{}')
        return
      }
      if (!/^rd_[a-f0-9]+$/i.test(data.bookId || '') ||
          !Number.isSafeInteger(data.page) || data.page < 1 ||
          !Number.isSafeInteger(data.offset) || data.offset < 0) throw Error('无效的 PDF 阅读位置。')
      const id = randomUUID()
      const finish = result => {
        clearTimeout(timer)
        onwardPageRequests.delete(id)
        if (!res.destroyed) res.end(JSON.stringify(result))
      }
      const timer = setTimeout(() => finish({ error: 'PDF 阅读器未响应，请保持这本书打开后重试。' }), 20000)
      onwardPageRequests.set(id, { bookId: data.bookId, finish })
      res.on('close', () => { clearTimeout(timer); onwardPageRequests.delete(id) })
      pushSSE('reader-onward', { id, bookId: data.bookId, page: data.page, offset: data.offset })
    } catch (e) { res.writeHead(400); res.end(JSON.stringify({ error: e.message })) }
    return
  }

  // 专页只读固定版本；备注独立保存，不进入 /chat 或模型调用。
  if (req.url.split('?')[0] === '/guided-reading') {
    if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    try {
      const url = new URL(req.url, 'http://localhost')
      const id = Number(url.searchParams.get('id'))
      if (req.method === 'GET') { res.end(JSON.stringify(getReadingDocument(chatStore(), id))); return }
      if (req.method === 'POST') {
        const request = await readBody(req)
        // 视频 / 笔记 / 图文结果页的删除：推荐结论已独立留下时只删深度代读；
        // 旧版没有推荐的纯代读项才删整场对话并归档（2026-12-26 按“先推荐”重定）。
        if (request.action === 'delete-result') {
          const row = chatStore().getMessage(id)
          let reading = null
          try { reading = row?.payload ? JSON.parse(row.payload).guidedReading : null } catch {}
          const conv = String(row?.conv || '')
          if (row?.role === 'assistant' && reading && /^video_/.test(conv)) {
            // 有推荐结论时只删深度代读：推荐和原文是独立留下的那一项，删结果后它回到
            // “只有推荐”的状态，继续可看、可再次深度代读（2026-12-26）。旧版直接代读、
            // 没有推荐结论的项仍按原逻辑删整项并归档，避免留下打不开的空壳。
            if (videoConversationHasRecommendation(conv)) {
              const { deletedIds } = forgetVideoReadingResults(conv)
              pushSSE('readings-changed', { bookKey: conv, deletedIds, resultDeleted: true })
              res.end(JSON.stringify({ ok: true, bookId: conv, deletedIds, resultDeleted: true }))
              return
            }
            // 旧版纯代读项：删除即收口归档，先入队归档指令让 agent 收口节点再删；
            // 入队失败退回直接删，结果页照样退得出去。
            let deletedIds = []
            try { ({ deletedIds } = requestVideoArchive(conv)) }
            catch (e) {
              console.log(`[video-conversation] 归档请求入队失败，改为直接删除 ${conv}: ${e.message}`)
              ;({ deletedIds } = forgetVideoConversation(conv))
            }
            pushSSE('readings-changed', { bookKey: conv, deletedConversation: true, deletedIds })
            res.end(JSON.stringify({ ok: true, bookId: conv, deletedConversation: true, deletedIds }))
            return
          }
        }
        const manages = ['delete-result', 'regenerate'].includes(request.action)
        const document = manages ? null : getReadingDocument(chatStore(), id)
        const result = manages ? manageReading(chatStore(), id, request.action)
          : request.action === 'comment' ? readingConversationAnnotation(document, request) : changeReadingNote(chatStore(), document, request)
        if (manages) {
          if (request.action === 'delete-result') onwardProgress.delete(result.runId)
          pushSSE('message', { type: 'readings-changed', bookKey: result.bookId,
            ...(request.action === 'delete-result' ? { deletedId: id, runId: result.runId } : {}),
            ...(result.deletedIds?.length ? { deletedIds: result.deletedIds } : {}) })
        }
        res.end(JSON.stringify(result)); return
      }
      res.writeHead(405); res.end('{}')
    } catch (e) { res.writeHead(400); res.end(JSON.stringify({ error: e.message })) }
    return
  }

  // 代读结果导出 / 发给指定 QQ：本地 Markdown 原文不动，只在导出时排版。
  // 新调用走 /guided-reading/export-reading + format（pdf/html）；旧 /export-pdf 路径保留，默认 PDF。
  if (req.method === 'POST' && (req.url.split('?')[0] === '/guided-reading/export-reading' || req.url.split('?')[0] === '/guided-reading/export-pdf')) {
    if (!isExtensionOnly(origin, req)) { res.writeHead(403, { 'Content-Type': 'application/json' }); res.end('{}'); return }
    try {
      const request = await readBody(req)
      const id = Number(request.id)
      const targetQq = String(request.targetQq || '').trim()
      const format = request.format === undefined ? 'pdf' : request.format
      if (format !== 'pdf' && format !== 'html') throw new Error('发送格式只支持 PDF 或网页 HTML。')
      if (targetQq && !/^[1-9]\d{4,14}$/.test(targetQq)) throw new Error('请填写正确的 QQ 号。')
      const document = getReadingDocument(chatStore(), id)
      if (targetQq && document.reading?.scope !== '整个视频') throw new Error('只有视频代读可以发送到 QQ。')
      const args = {
        title: document.title, content: document.content, scope: document.reading?.scope || '',
        createdAt: document.createdAt, exportsDir: EXPORTS_DIR, document,
      }
      const exported = format === 'html' ? exportReadingHtml(args) : exportReadingPdf(args)
      let sent = false
      if (targetQq) {
        if (!qqRuntime) throw new Error('手机聊天服务尚未就绪，暂时发不出去。')
        const uid = Number(targetQq)
        await qqRuntime.sendPrivateFile(uid, exported.filePath, exported.fileName)
        sent = true
        const label = format === 'html' ? '网页版 HTML' : 'PDF'
        try { await qqRuntime.sendPrivateText(uid, '视频代读《' + document.title + '》已导出为' + label + '，请查收，' + (format === 'html' ? '用浏览器打开就能读。' : '点开就能读。')) } catch {}
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: true, format, ...exported, sent }))
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: (e && e.message) || '导出失败' }))
    }
    return
  }
  // 在本机 Chrome 新标签里查看刚导出的 PDF（只读导出目录里的 .pdf）。
  if (req.method === 'GET' && req.url.split('?')[0] === '/exported-file') {
    if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end(); return }
    const u = new URL(req.url, 'http://localhost')
    const name = String(u.searchParams.get('name') || '')
    if (!name || path.basename(name) !== name || !/\.pdf$/i.test(name)) { res.writeHead(400); res.end(); return }
    const full = path.join(EXPORTS_DIR, name)
    try {
      const st = fs.statSync(full)
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': String(st.size), 'Content-Disposition': "inline; filename*=UTF-8''" + encodeURIComponent(name), 'Cache-Control': 'no-store' })
      fs.createReadStream(full).pipe(res)
    } catch { res.writeHead(404); res.end() }
    return
  }

  // 这本书已完成的代读（PDF 阅读器用）：重开阅读器后把覆盖范围标回来、把结果入口放在原书页里。
  // 只回扩展页：结果虽不含正文全文，但带着阅读范围与标题，不该让任意网页读到。
  if (req.method === 'GET' && req.url.split('?')[0] === '/guided-readings') {
    if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    try {
      const url = new URL(req.url, 'http://localhost')
      const bookId = String(url.searchParams.get('bookId') || '')
      const readings = listReadingSummaries(chatStore(), bookId)
      res.end(JSON.stringify({ readings }))
    } catch (e) { res.writeHead(400); res.end(JSON.stringify({ error: e.message })) }
    return
  }

  // 存活探测（2026-10）：插件侧栏每 5 秒轮询一次，用来驱动右上角那个连接指示灯，
  // 并决定「能不能发送」。刻意做成极轻：不读盘、不查库、不碰任何数据、无副作用。
  // 不做来源限制：它不返回任何数据（任意网页本来就能用 OPTIONS 预检探到这个端口开着），
  // 而插件侧栏必须在任何情况下都能拿到明确答案。
  if (req.method === 'GET' && req.url.split('?')[0] === '/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, t: Date.now(), desktopVersion: desktopPackage.version, replyAnnotationsVersion: 2, guidedReadingVersion: 1, videoRecommendationVersion: 1, onwardReadingVersion: 1, noteReadingVersion: 1, bookFinderVersion: 4 }))
    return
  }

  // 历史记录（GET /history[?book=<base>]）
  if (req.method === 'GET' && req.url.split('?')[0] === '/history') {
    // 来源限制：只允许扩展读历史，任意网页不可读走聊天/标注数据（评审 P1）
    if (!originAllowed(origin, req)) { res.writeHead(403); res.end('{}'); return }
    /**
     * `?book=<base>`：只回这一本书（侧栏点开某本书时按需补拉）。
     *
     * 为什么有这一支（2026-10-25）：不带参数时只回「全库最近 500 条」（见下方
     * chatWindow），旧书会被新消息挤出窗口 —— 侧栏按书过滤后一条不剩，用户看到的
     * 是"我的聊天记录全没了"。实测两本 9 月的书（214 / 107 条）全在窗口外。
     * 单本补拉不设全局窗口，只留一个防极端的上限（一本书几千条会拖死侧栏 DOM）。
     */
    const u = new URL(req.url, 'http://localhost')
    const bookFilter = baseBookId(u.searchParams.get('book') || '')
    const readJsonl = (file) => {
      try {
        return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
      } catch { return [] }
    }
    // 标注全部保留，聊天消息截最近 200 条
    // AI-010：标注一律是"引用"，历史回放时侧栏只把它们并入引用列表 + 参与对账清理，
    // 不渲染消息气泡（见 sidebar loadHistory）。silent 概念已移除，这里不需要再透传。
    const annItems = []
    for (const d of readJsonl(path.join(INBOX_DIR, 'annotations.jsonl'))) {
      // 单本模式只回这本书的引用：侧栏按书补拉时不需要别的书的划线
      if (bookFilter && baseBookId(d.bookId) !== bookFilter) continue
      annItems.push({ role: 'annotation', content: `《${d.bookTitle}》${d.chapter || ''}`,
        selectedText: d.selectedText, userNote: d.userNote || '',
        // 译文（2026-11）：回放时也要带上，否则侧栏重开一次（本地引用被对账清理掉后
        // 从 /history 重建）译文就没了——那正是用户看到"时好时坏"的成因。
        ...(d.translation ? { translation: d.translation } : {}),
        bookId: d.bookId, bookTitle: d.bookTitle,
        chapter: d.chapter || '', chapterUid: d.chapterUid || '', chapterUidInt: d.chapterUidInt || 0,
        bookmarkRange: d.bookmarkRange || '', bookmarkId: d.bookmarkId || '',
        sourceUrl: d.sourceUrl || '',
        _ts: d.receivedAt || d.timestamp * 1000 })
    }
    const chatItems = []
    /**
     * 「带引用的提问」回放时要按原文认回译文（2026-11）。
     *
     * 为什么要在这里做：译文只存在标注存档里（annotations.jsonl 的 `translation`），
     * 聊天库的 messages 表没这一列 —— 而 PDF 那条引用的横幅该显示译文。
     * 与其给表加一列、改 schema、迁移历史库（为一个纯展示字段不值得），
     * 不如回放时按「书 + 原文」把译文认回来：这两样消息里都有（bookId / selectedText）。
     *
     * 键用**归一化后的原文**（去掉所有空白）：pdf.js 抽文字时行尾断词会让同一段文字
     * 在标注里与消息里差一个空格（agent 侧 findAnnotationContext 也是这个口径）。
     */
    const translationIndex = new Map()
    for (const d of readJsonl(path.join(INBOX_DIR, 'annotations.jsonl'))) {
      const tr = annTranslation(d.translation)
      if (!tr || !d.selectedText) continue
      translationIndex.set(baseBookId(d.bookId) + '::' + normalizeText(d.selectedText), tr)
    }
    /** 这条消息的引用有没有译文（认不到 → 'undefined'，侧栏照旧显示原文）。 */
    const translationOf = (m) => {
      if (!m.selectedText) return undefined
      const tr = translationIndex.get(baseBookId(m.bookId) + '::' + normalizeText(m.selectedText))
      if (tr) return tr
      // 兜底：按前 24 字找（与阅读器 locateText 同一个口径）——重开一本书之后再点同一条
      // 引用，两次抽出来的文字可能在断词处差一个字符，精确比不中。
      const head = normalizeText(m.selectedText).slice(0, 24)
      if (!head) return undefined
      const b = baseBookId(m.bookId) + '::'
      for (const [k, v] of translationIndex) {
        if (k.startsWith(b) && k.slice(b.length).startsWith(head)) return v
      }
      return undefined
    }

    // 聊天消息来自聊天库（一个查询，替代"读两个 jsonl 再各自排序拼接"）：
    // id 序 = 到达顺序；回答带 reply_to，与提问天然相邻。
    //
    // ⚠️ 这个 catch 以前是空的 `catch {}`（2026-10-07 改）。后果实测过：
    // 某次启动时 SQLite 没能正常建立 WAL 的 -shm（多进程共用索引），之后每次
    // listMessages 都抛错、被这里无声吞掉 —— 侧栏于是**安静地一条对话都不显示**，
    // 用户看到的是"我的聊天记录全没了"，而库里 957 条一条不少。前端只有一串
    // annotation、没有任何报错线索，排查花了两小时。
    // 所以：出错必须留痕。日志里这一行就是"侧栏空了"与"数据丢了"的分界线。
    let chatRows = []
    try {
      // 单本模式：这本书的全部消息（整书会话 + 各章节会话），不受全局窗口限制
      chatRows = bookFilter
        ? chatStore().listMessagesForBook(bookFilter, { limit: HISTORY_BOOK_LIMIT })
        : chatStore().listMessages({})
    } catch (e) {
      console.error(`[history] 读聊天库失败，本次不返回任何对话：${e.message}`)
      console.error(`[history] 库=${CHAT_DB}` + (fs.existsSync(CHAT_DB + '-shm') ? '（-shm 存在：可能是 -shm/-wal 状态异常，先退出主程序再重启）' : ''))
    }
    // 失败回复按"重试替换"的口径回放（2026-12，规则见 chat-store 的 visibleHistoryRows）：
    // 一条提问重试成功之后就只回放回答，修补前库里残留的旧 ⚠️ 不再显示；重试又失败的
    // 历史数据里只留最新那条，不会每点一次多一条。
    chatRows = visibleHistoryRows(chatRows)
    for (const m of chatRows) {
      if (m.role === 'user' && (m.payload?.archive || m.payload?.freeConsolidation)) continue
      // 「在途提问」也要回放（2026-11 修）。原先这里是不管角色一律 `status==='pending'` 跳过，
      // 后果实测成一条 bug：面板在 AI 回答期间被关掉再打开时，库里只有这条 pending 提问、
      // 回复还没落库 —— 把它滤掉，侧栏就既画不出提问气泡、也恢复不了"思考中"状态
      //（恢复轮询本来就是靠"最新一条是提问、且没有回复"触发的），屏幕上空的，只能等回复
      // 落库后再重开面板才看得见。所以 user 行的 pending **要**回放，并带上 pending 标记，
      // 侧栏据此把它当"还在等回答"处理（气泡重复由侧栏的 _histKeys 幂等挡住：面板自己
      // 发出去的那条提问在发送成功时就登记过 key）。
      // 非 user 的 pending 行仍然跳过：assistant 落库即 ok/failed，本来不存在"在途回答"。
      if (m.status === 'pending' && m.role !== 'user') continue
      if (m.role === 'user') {
        // 带书上下文的消息保留 bookId，供侧栏按书隔离引用与对话（AI-001）
        const item = { id: m.id, role: 'user', content: m.content, _ts: m.timestamp, bookKey: m.conv, replyAnnotations: m.payload?.replyAnnotations || [], readingTask: isSilentReading(m) }
        if (m.status === 'pending') item.pending = true
        if (m.bookId) {
          item.bookId = m.bookId
          item.bookTitle = m.bookTitle || ''
          item.chapter = m.chapter || ''
          item.chapterUid = m.chapterUid || ''
          item.chapterUidInt = 0
          item.selectedText = m.selectedText || ''
          // 译文（2026-11）：PDF 引用的横幅要显示用户读到的那句。认不到就不带字段，
          // 侧栏一律回落原文（微读的提问、没翻译过的段落都走这条）。
          const tr = translationOf(m)
          if (tr) item.translation = tr
        }
        chatItems.push(item)
      } else {
        // 失败气泡也回放（侧栏显示为错误气泡）；system = 指令回复。
        // bookKey = 这条回复真实所属的对话（2026-10-02）：旧版这里不带 bookKey，侧栏只能把
        // 回复归给"最近前序提问的那本书"——2026-09-28 重放留下的 74 条《静静的顿河》回复
        // 因此堆到了《大国大城》视图的末尾。带上它，侧栏就能精确归属。
        chatItems.push({
          id: m.id, role: m.role, content: m.content, _ts: m.timestamp || 0, bookKey: m.conv,
          readingTask: isSilentReading(m),
          replyRef: replyReference(m),
          // 失败回复挂在哪个提问上：回答成功后侧栏据此把屏幕上残留的 ⚠️ 气泡撤掉。
          replyTo: m.replyTo || undefined,
          ...(m.status === 'failed' ? { failed: true, retryReplyId: m.replyTo ? m.id : undefined } : {}),
          // 历史回放也要带条目：否则刷新一次面板，正文里的 [编号] 就退化成纯文字（2026-10-27）
          ...(m.payload && Array.isArray(m.payload.sources) ? { sources: m.payload.sources } : {}),
          ...readingSummary(m),
        })
      }
    }
    // 聊天消息先按时间戳混排、再截窗口：user/assistant 交错后截取，
    // 避免数组顺序里"全部 user 在前、assistant 在后"导致截尾把提问整个裁掉。
    // 200 太小——agent 回复数是提问的 2~3 倍，200 窗口把老提问挤没（修：AI-016）。
    // ⚠️ 这个窗口是**全局**的：旧书的会话会被新消息整段挤出（2026-10-25 实测）。
    // 单本模式（?book=）不截窗口 —— 它本来就是"把被挤出去的那本捞回来"。
    const chatSorted = chatItems.sort((a, b) => (a._ts || 0) - (b._ts || 0))
    const chatWindow = bookFilter ? chatSorted : chatSorted.slice(-HISTORY_RECENT_LIMIT)
    const includedIds = new Set(chatWindow.map(m => m.id))
    const sourceMessages = new Map(chatSorted.filter(m => m.role === 'assistant').map(m => [m.id, m]))
    const draftSourceIds = String(u.searchParams.get('replySources') || '').split(',').slice(0, 32).map(Number)
    for (const id of draftSourceIds) {
      const source = sourceMessages.get(id)
      if (source && !includedIds.has(id)) { chatWindow.push(source); includedIds.add(id) }
    }
    for (const item of [...chatWindow]) {
      for (const annotation of item.replyAnnotations || []) {
        const source = sourceMessages.get(annotation.source.messageId)
        if (source && !includedIds.has(source.id)) { chatWindow.push(source); includedIds.add(source.id) }
      }
    }
    // 标注 + 聊天按时间戳交错排序：让标注与其自动回复相邻，
    // 侧栏既按时间顺序展示，也能据此为回复继承正确的书籍书签（AI-001）
    const allItems = [...annItems, ...chatWindow]
      .sort((a, b) => (a._ts || 0) - (b._ts || 0))
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(allItems))
    return
  }

  // 模型配置（GET /api-config）——侧栏「⋯ → 模型配置」弹窗的数据源。
  // 返回生效配置的形状，但 Key 只有尾号掩码与“是否已保存”（apiConfigForClient）；
  // 侧栏输入框留空表示不改，要清空得显式勾选清除。来源只要求是扩展或本机（见 isExtensionOnly）。
  // 翻译工具箱的状态（GET /translate/status）：只回答“配没配、用哪个模型”，不含地址与 Key。
  // 翻译的模型调用现在也全部经本机服务，扩展不需要知道 Key，更不需要 host permission。
  if (req.method === 'GET' && req.url.split('?')[0] === '/translate/status') {
    if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ ok: true, status: translateStatus() }))
    return
  }

  if (req.method === 'GET' && req.url.split('?')[0] === '/api-config') {
    if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
    // 2026-12：不再返回明文 Key。侧栏输入框留空；只给尾号掩码与“是否已保存”让用户认得出是哪一把。
    // 响应形状见 agent/lib/api-config.js 的 apiConfigForClient（chat / vision / tts 全部脱敏）。
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(apiConfigForClient()))
    return
  }

  // 相处规则清单（GET /agreement）——「⋯ → 相处规则」面板的数据源。
  // 规则是全局的，不需要先打开书或进入任何对话。
  if (req.method === 'GET' && req.url.split('?')[0] === '/agreement') {
    if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(agreementPayload()))
    return
  }

  // 相处规则预览状态（GET /agreement/preview-cache）：只报「当前这份规则」的状态。
  // ready = 有成功结果（前端只写「上次结果」，不调模型）；pending = 上次改完没等到结果就退出了（前端自动展开继续）；
  // 无状态 = 从没试过/规则改过但没请求过（前端保持收起，点开时才试答）。
  if (req.method === 'GET' && req.url.split('?')[0] === '/agreement/preview-cache') {
    if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
    const st = agreementPreviewStateForCurrent()
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    if (st && st.status === 'ready') res.end(JSON.stringify({ ok: true, cached: true, pending: false, question: AGREEMENT_PREVIEW_QUESTION, reply: st.reply, ts: st.ts, rulesHash: st.rulesHash }))
    else if (st && st.status === 'pending') res.end(JSON.stringify({ ok: false, cached: false, pending: true, question: AGREEMENT_PREVIEW_QUESTION, rulesHash: st.rulesHash }))
    else res.end(JSON.stringify({ ok: false, cached: false, pending: false, question: AGREEMENT_PREVIEW_QUESTION }))
    return
  }

  if (req.method === 'GET' && req.url.split('?')[0] === '/local-embedding-status') {
    if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ ...localEmbeddingStatus(), maxCandidates: MAX_CANDIDATES }))
    return
  }

  // ── 找书（2026-12）：侧栏找书面板用的接口 ────────────────────────────────────
  // POST /book-finder/search { query, limit?, cursor? } → { ok, query, source:'multi', sources, total, books, nextCursor, totalPages }
  // 书源 = 内置书格 + 古腾堡中文公版书 + data\config\book-sources.json 里启用的自定义书源。
  // 自定义书源是声明式配置（URL 模板 + 正则），不执行脚本；可以指向任意公开站点，
  // 包括非官方/民间书源。这里只返回书目信息和书源自己给出的下载链接；
  // 「直接导入阅读器」走 /book-finder/import（只收 PDF / EPUB / MOBI）。
  // GET  /book-finder/sources → 内置清单 + 自定义书源清单 + 原始 JSON（给编辑器）
  // POST /book-finder/sources { raw } → 校验并保存自定义书源
  // 旧版 /book-finder/download 已停用（2026-12 用户要求中文优先）。
  if (req.method === 'GET' && req.url.split('?')[0] === '/book-finder/sources') {
    if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ ok: true, ...listSourcesForUi() }))
    return
  }

  if (req.url.split('?')[0] === '/book-finder/search' || req.url.split('?')[0] === '/book-finder/download') {
    const route = req.url.split('?')[0]
    const reply = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(value))
    }
    if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
    if (route.endsWith('/download')) { reply(410, { ok: false, error: '新版找书只打开书源自己的页面或下载链接，旧版下载接口已停用。' }); return }
    if (req.method !== 'POST') { res.writeHead(405); res.end('{}'); return }
    let data
    try { data = JSON.parse((await readRawBody(req, 4096)).toString('utf8') || '{}') }
    catch { reply(400, { ok: false, error: '请求内容不是有效的 JSON。' }); return }
    if (!data || typeof data !== 'object' || Array.isArray(data)) { reply(400, { ok: false, error: '请求内容格式不正确。' }); return }
    try {
      const q = typeof data.query === 'string' ? data.query.trim() : ''
      if (!q) { reply(400, { ok: false, error: '请先输入中文书名、作者或关键词。' }); return }
      if (q.length > 120) { reply(400, { ok: false, error: '搜索内容太长了，请缩短到 120 个字以内。' }); return }
      const cursor = typeof data.cursor === 'string' ? data.cursor.trim() : ''
      if (cursor.length > 4096) { reply(400, { ok: false, error: '分页游标不合法，请重新搜索。' }); return }
      const { sources, books, nextCursor, totalPages } = await searchAllSources(q, { limit: data.limit, cursor })
      if (!sources.some(item => item.ok)) {
        reply(502, { ok: false, error: (sources.find(item => item.error) || {}).error || '所有书源都没有响应，请稍后再试。' })
        return
      }
      reply(200, { ok: true, query: q, source: 'multi', sources, total: books.length, books, nextCursor: nextCursor || '', totalPages: Math.max(1, Number(totalPages) || 1) })
    } catch (error) {
      const raw = String(error?.message || error || '未知错误')
      const message = /timeout|aborted|fetch failed|socket|ECONN|ENOTFOUND/i.test(raw) ? '书源这次没有响应，请稍后再试。' : raw
      console.log('  [找书] ' + message)
      reply(502, { ok: false, error: message })
    }
    return
  }

  // 已读书籍列表（GET /books）——读书模式「无书默认界面」手动选书的数据源。
  // 返回 { books: [{ base, bookTitle, wereadBookId, updatedAt }] }，按最近更新倒序。
  // 数据源：books/<base>/meta.json（每次标注/正文/进度写入都会更新），并用聊天与
  // 标注存档里出现过的 bookId 兜底——只有聊天记录、没有 meta 的书也能被选中查看。
  // 侧栏据此列出「已读过的书籍」：读完的书不在微信读书中打开时，也有查看聊天记录的入口。
  if (req.method === 'GET' && req.url.split('?')[0] === '/books') {
    // 来源限制：只允许扩展读列表，任意网页不可枚举本地已读书籍（评审 P1 同款）
    if (!originAllowed(origin, req)) { res.writeHead(403); res.end('{}'); return }
    const books = new Map()  // base -> { base, bookTitle, wereadBookId, updatedAt }
    const touch = (base, bookTitle, wereadBookId, updatedAt) => {
      if (!base) return
      const cur = books.get(base) || { base, bookTitle: '', wereadBookId: '', updatedAt: 0 }
      if (bookTitle) cur.bookTitle = bookTitle
      if (wereadBookId) cur.wereadBookId = wereadBookId
      if (updatedAt) cur.updatedAt = Math.max(cur.updatedAt, updatedAt)
      books.set(base, cur)
    }
    try {
      for (const name of fs.readdirSync(BOOKS_DIR)) {
        const dir = path.join(BOOKS_DIR, name)
        let st
        try { st = fs.statSync(dir) } catch { continue }
        if (!st.isDirectory()) continue
        let meta
        try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) } catch { continue }
        touch(baseBookId(meta.baseBookId || meta.bookId || name),
          meta.bookTitle || '', meta.wereadBookId || '', meta.updatedAt || 0)
      }
    } catch {}
    const scanLines = (file) => {
      try { return fs.readFileSync(file, 'utf8').split('\n') } catch { return [] }
    }
    // 书籍足迹来源：库里的消息（提问自带 bookId/bookTitle）——不再读 chat_input.jsonl
    try {
      for (const r of chatStore().db.prepare(
        "SELECT conv, book_id, book_title, MAX(ts) AS lastAt FROM messages WHERE role='user' GROUP BY conv",
      ).all()) {
        const id = r.book_id || r.conv
        if (id) touch(baseBookId(id), r.book_title || '', '', Number(r.lastAt) || 0)
      }
    } catch {}
    for (const line of scanLines(path.join(INBOX_DIR, 'annotations.jsonl'))) {
      if (!line) continue
      try {
        const d = JSON.parse(line)
        if (d.bookId) touch(baseBookId(d.bookId), d.bookTitle || '', '', d.receivedAt || 0)
      } catch {}
    }
    const list = [...books.values()]
      // 与侧栏防御一致：只认形如真实书 ID 的 base（排除测试/垃圾 bookId），
      // 保证选出的书能通过侧栏的上下文校验；双下划线前缀的哨兵上下文
      //（如自由模式 __coread_free_mode__）不是真实书籍，一并排除
      // 视频代读的对话（video_ 开头）也不是书：它有自己的入口（侧栏「视频」页签的列表，
      // 见 /video-conversations），混进书籍列表会让用户以为刚读的视频是一本书（2026-12 实报）。
      .filter(b => /^[A-Za-z0-9_]{12,}$/.test(b.base) && !b.base.startsWith('__') && !/^video_/.test(b.base))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ books: list }))
    return
  }

  // 视频代读列表（GET /video-conversations）——2026-12
  // 视频代读的对话按 video_<bvid>[_pN] 存（见 extension/sidebar.js 的 videoConversationKey），
  // 它们不是书，不能进 /books；但用户总得能翻到"读过的视频"。这里只回列表需要的最小字段：
  //   { videos: [{ key, title, count, updatedAt, latestId, chars, url }] }
  // latestId = 该视频最近一次**成功**代读的结果消息 id：点列表就是打开那一份。
  if (req.method === 'GET' && req.url.split('?')[0] === '/video-conversations') {
    if (!originAllowed(origin, req)) { res.writeHead(403); res.end('{}'); return }
    let videos = []
    try {
      const store = chatStore()
      const rows = store.db.prepare(
        "SELECT conv, book_title, MAX(ts) AS lastAt, COUNT(CASE WHEN json_type(payload, '$.videoRecommendation') IS NULL THEN 1 END) AS n FROM messages WHERE role = 'user' AND conv GLOB 'video_*' GROUP BY conv ORDER BY lastAt DESC",
      ).all()
      const latest = store.db.prepare(
        "SELECT id, ts, payload FROM messages WHERE conv = ? AND role = 'assistant' AND status = 'ok' AND payload LIKE '%\"guidedReading\"%' ORDER BY id DESC LIMIT 1",
      )
      const latestRecommendation = store.db.prepare(`
        SELECT id, ts, payload FROM messages WHERE conv = ? AND role = 'assistant' AND status = 'ok'
        AND reply_to = (SELECT id FROM messages WHERE conv = ? AND role = 'user'
          AND json_type(payload, '$.videoRecommendation') IS NOT NULL ORDER BY id DESC LIMIT 1)
        AND json_type(payload, '$.videoRecommendation.score') = 'integer' ORDER BY id DESC LIMIT 1`)
      const latestReply = store.db.prepare(
        "SELECT id FROM messages WHERE conv = ? AND role = 'assistant' AND status = 'ok' AND reply_to IS NOT NULL AND json_type(payload, '$.guidedReading') IS NULL AND json_type(payload, '$.videoRecommendation') IS NULL ORDER BY id DESC LIMIT 1",
      )
      // 最近一次失败（2026-12 用户实报"这一项点不开"）。一场视频代读可能从头到尾一次都没成功
      //（代读在分段那一步被拒，见 agent/lib/guided-reading.js 的 deliveryError），这时列表行
      // 必须自己说出"失败了"——否则它和成功的行长得一模一样，点下去又没有结果可开，
      // 用户的判断只能是"界面坏了"。
      const lastFail = store.db.prepare(
        "SELECT id, ts, reply_to, error, content FROM messages WHERE conv = ? AND role = 'assistant' AND status = 'failed' ORDER BY id DESC LIMIT 1",
      )
      // 失败的那条回复能不能重试：它的提问必须还停在 failed。能重试就把失败回复的 id 带回列表，
      // 侧栏据此放「重试」按钮（复用 /chat-retry，正文取提问里已经落库的字幕，不再回原页面）。
      const questionStatus = store.db.prepare("SELECT status, json_type(payload, '$.videoRecommendation') AS scoring FROM messages WHERE id = ? AND role = 'user'")
      // 还在跑：这场对话里有 status=pending 的消息（agent 处理完才会置 ok/failed）。
      // 侧栏靠它显示「正在代读…」，并在面板重开、切标签页之后仍然看得到进度——
      // 这是服务端事实，不依赖侧栏内存（2026-12 用户实报"过一会儿就不知道有没有在工作"）。
      const pendingStmt = store.db.prepare(
        "SELECT COUNT(*) AS n, MIN(ts) AS since, MAX(json_extract(payload, '$.videoRecommendation.scope') IN ('video', 'note')) AS scoring FROM messages WHERE conv = ? AND role = 'user' AND status = 'pending' AND (json_extract(payload, '$.guidedReading.scope') IN ('video', 'note', 'article') OR json_extract(payload, '$.videoRecommendation.scope') IN ('video', 'note'))",
      )
      for (const r of rows) {
        // 归档指令还在队列里：这一项已经在"删除即收口归档"的路上，列表里不再出现
        if (archivingVideoKeys.has(r.conv)) continue
        const pend = pendingStmt.get(r.conv) || {}
        const recommendationPending = Number(pend.scoring) > 0
        const hit = Number(pend.n) > 0 ? null : latest.get(r.conv) || null
        const recommendationHit = latestRecommendation.get(r.conv, r.conv) || null
        let meta = {}
        try { meta = hit ? (JSON.parse(hit.payload || '{}').guidedReading || {}) : {} } catch {}
        let recommendation = null
        try {
          const value = recommendationHit ? JSON.parse(recommendationHit.payload || '{}').videoRecommendation : null
          if (value && Number.isFinite(Number(value.score))) recommendation = {
            score: Math.max(0, Math.min(100, Number(value.score))),
            scope: value.scope === 'note' ? 'note' : 'video',
            qualityScore: Number.isInteger(Number(value.qualityScore)) ? Math.max(0, Math.min(100, Number(value.qualityScore))) : null,
            personalScore: Number.isInteger(Number(value.personalScore)) ? Math.max(0, Math.min(100, Number(value.personalScore))) : null,
            recommended: value.recommended === true,
            ...(typeof value.qualityComment === 'string' && typeof value.personalComment === 'string' && {
              qualityComment: value.qualityComment, personalComment: value.personalComment,
            }),
            comment: [...String(value.comment || '')].slice(0, 240).join(''),
            chars: Number(value.chars) || 0,
            url: String(value.url || ''),
          }
        } catch {}
        const progress = readingProgress.get(r.conv)
        // 三种状态互斥，列表只能处在其中一种：
        //   · 有 hit   → 点开的是最近一次成功的结果（正在跑的话侧栏会另说"打开的是上一次的"）
        //   · 在跑     → 运行态（pending），等它跑完
        //   · 都没有   → 这次列表项的"失败"：一次成功的结果都没有。只有这种才带 failed，
        //               免得"以前成功过、这次失败"也被标成失败（那样点开明明是有内容的）。
        const failure = !hit && !Number(pend.n) ? lastFail.get(r.conv) : null
        const fail = failure && failure.id > (recommendationHit?.id || 0) ? failure : null
        const retryable = !!(fail && Number(fail.reply_to) && questionStatus.get(Number(fail.reply_to))?.status === 'failed')
        videos.push({
          key: r.conv,
          title: String(r.book_title || meta.title || '视频代读'),
          count: Number(r.n) || 0,
          updatedAt: Number((hit && hit.ts) || (recommendationHit && recommendationHit.ts) || r.lastAt) || 0,
          latestId: (hit && Number(hit.id)) || 0,
          recommendationId: (recommendationHit && Number(recommendationHit.id)) || 0,
          recommendation,
          latestReplyId: Number(latestReply.get(r.conv)?.id) || 0,
          chars: Number(meta.chars) || Number(recommendation?.chars) || 0,
          url: String(meta.url || recommendation?.url || ''),
          pending: Number(pend.n) > 0,
          recommendationPending,
          pendingSince: Number(pend.since) || 0,
          // 逐段进度（可能为空：还在分段、或旧主程序没有这个通道）。只在 pending 时有用。
          progress: Number(pend.n) > 0 && progress && (!progress.turnTs || progress.turnTs === Number(pend.since)) ? progress : null,
          // 失败态（只在"没有结果可开"时给）：文案来自那条 failed 消息的 error，去掉开头的 ⚠️
          //（侧栏 toast 自己会加语气，符号留给气泡用）。
          ...(fail ? {
            failed: true,
            lastError: String(fail.error || fail.content || '').replace(/^⚠️\s*/, '').slice(0, 200),
            failedAt: Number(fail.ts) || 0,
            recommendationFailed: !!questionStatus.get(Number(fail.reply_to))?.scoring,
            ...(questionStatus.get(Number(fail.reply_to))?.scoring
              ? { recommendationErrorKind: isBalanceError(fail.content || fail.error || '') ? 'balance' : 'error' } : {}),
            ...(retryable ? { failedReplyId: Number(fail.id) || 0 } : {}),
          } : {}),
        })
      }
    } catch (e) { videos = [] }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ videos, usageEpoch: isExtensionOnly(origin, req) ? funnels.epoch() : undefined }))
    return
  }

  // 会意图拓扑图（GET /graph[?demo=1][?free=1]）——AI-020
  // 返回 { nodes, edges, updatedAt, demo, free, source }：节点 = 知识点
  // （point/aliases/discussions），边 = 用户问题意识轨迹（from → to，kind: user|derived）。
  //
  // 数据源按参数**互斥**地选一条，绝不混：
  //   · 默认（不带参数）→ data\profile\knowledge-graph.json，用户自己的图
  //   · ?demo=1     → 演示拓扑（builtin\knowledge-graph-demo.json），真实图为空时预览用
  //（`?tutorial=1` 那条路随内置教程书一起删掉了，2026-10-20）
  //
  // ?free=1（2026-11 起**不再切换数据源**）：旧实现返回 knowledge-graph.free.json——
  // 那是 2026-09 自由模式沙盒的产物（正式图深拷贝 + 测试节点）。沙盒早已没有写入方，
  // 文件冻结在 2026-09-19；而 2026-11 的自由对话产物一律写正式图。两侧错位导致
  // "归档后自由模式里看不到新节点"。现在这个参数被忽略、一律返回正式图——
  // 老侧栏仍会带它发请求，所以参数本身不能删（删了老版本侧栏会拿到别的分支）。
  if (req.method === 'GET' && req.url.split('?')[0] === '/graph') {
    // 来源限制：只允许扩展读图（评审 P1 同款）
    if (!originAllowed(origin, req)) { res.writeHead(403); res.end('{}'); return }
    const u = new URL(req.url, 'http://localhost')
    let out = readGraphFile()
    if (u.searchParams.get('demo') === '1') {
      const dg = buildDemoGraph()
      if (dg) out = { nodes: dg.nodes, edges: dg.edges, updatedAt: Date.now(), demo: true }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(out))
    return
  }

  // 当前实时栈的引用命中（GET /stack-hits?book=..）——2026-09 用户定调：
  // 图视图显示的"当前讨论命中" = 实时讨论栈（agent/topic_stack.json）里 user 条目
  // 挂的 cites（去重）。侧栏打开图 / 收到 stack-updated / 切书时重拉：非空恢复
  // 高亮 + 横幅；栈收口清空后为空 → 侧栏清除 hit 态高亮。
  //
  // 2026-10-27 加 `used`（用户定：图只亮"当前这一轮真读到、交了料"的节点）：
  // 每个 user 条目上可能记着本轮真用上的节点（agent 的 applyStackTurn 写的），
  // 取**最近一轮**那一份。`hits`（累积 cites）仍返回——自由模式的引用窗体用它。
  // 没有 used（升级前写的栈、或最近这一轮没有命中）= null，侧栏按老规矩退回 hits。
  if (req.method === 'GET' && req.url.split('?')[0] === '/stack-hits') {
    if (!originAllowed(origin, req)) { res.writeHead(403); res.end('{}'); return }
    const u = new URL(req.url, 'http://localhost')
    const book = baseBookId(u.searchParams.get('book') || '')
    const hits = []
    let used = null
    try {
      const stacks = JSON.parse(fs.readFileSync(TOPIC_STACK_FILE, 'utf8'))
      const stack = stacks[book] || []
      for (const e of stack) {
        if (!e || e.role !== 'user') continue
        if (Array.isArray(e.cites)) {
          for (const c of e.cites) if (c && !hits.includes(c)) hits.push(c)
        }
        // 顺序遍历：最后一条带 used 的 user 条目 = 最近这一轮的清单
        if (Array.isArray(e.used)) used = e.used.filter(Boolean)
      }
      // 迁移兜底（2026-10-27）：老栈没写 used 时，用最近一条 graph-hit 里记的有效节点。
      // 只认「它引用的节点全在当前这场讨论的 cites 里」那条——否则可能把上一场讨论的旧命中翻出来。
      if (used === null && hits.length) {
        const ev = chatStore().latestGraphHit(book)
        const p = (ev && ev.payload) || null
        const evCites = p && Array.isArray(p.cites) ? p.cites.filter(Boolean) : null
        if (evCites && evCites.length && evCites.every((id) => hits.includes(id)) && Array.isArray(p.hits)) {
          used = p.hits.filter(Boolean)
        }
      }
    } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ hits, used }))
    return
  }

  /** 读书讨论显示用的书名：先读 meta.json / reader-meta.json，再回落到聊天库的 book_title。只读，不建目录。 */
  function idleBookTitle(bookId) {
    const dir = path.join(BOOKS_DIR, sanitizePathPart(baseBookId(bookId)) || '_invalid')
    for (const [file, key] of [['meta.json', 'bookTitle'], ['reader-meta.json', 'name']]) {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
        const title = String((meta && meta[key]) || '').trim()
        if (title) return title
      } catch {}
    }
    try {
      const row = chatStore().db.prepare(
        "SELECT book_title FROM messages WHERE conv = ? AND book_title IS NOT NULL AND TRIM(book_title) <> '' ORDER BY ts DESC LIMIT 1",
      ).get(bookId)
      return row ? String(row.book_title || '').trim() : ''
    } catch { return '' }
  }

  // 闲置整理清单的数据源（GET /idle-conversations）——自动提醒和手动弹窗共用这一份。
  // 候选：自由对话（有消息、且在上次整理之后又说过话）+ 读书模式的讨论栈（非空、非自由/视频/公共栈）。
  // 每条必须带 title：弹窗要能指名到具体哪一场会话；只有 key 或条数，用户无从判断要整理什么。
  // 7 天提醒 / 14 天自动 / 弹窗限频的判定仍在侧栏（它有 storage、也负责 UI 与定时）。
  if (req.method === 'GET' && req.url.split('?')[0] === '/idle-conversations') {
    if (!originAllowed(origin, req)) { res.writeHead(403); res.end('{}'); return }
    const { registry, counts } = conversationsSnapshot()
    const items = []
    for (const c of activeConversations(registry)) {
      // QQ 专用对话不参与闲置提醒/自动整理（整理即归档删除，违背「QQ 项不可删除」）。
      if (isQqConversation(QQ_CONFIG_FILE, c.key)) continue
      const n = counts.get(c.key) || { user: 0, assistant: 0, lastAt: 0, firstUser: '' }
      const total = (n.user || 0) + (n.assistant || 0)
      if (!total || n.lastAt <= (n.consolidatedThrough || 0)) continue
      items.push({
        kind: 'free', key: c.key,
        title: c.title || String(n.firstUser || '').replace(/\s+/g, ' ').trim().slice(0, 24) || '',
        lastAt: n.lastAt || c.updatedAt || c.createdAt || 0,
        messages: total,
      })
    }
    try {
      const stacks = JSON.parse(fs.readFileSync(TOPIC_STACK_FILE, 'utf8'))
      for (const [key, stack] of Object.entries(stacks || {})) {
        if (!Array.isArray(stack) || !stack.length) continue
        if (isFreeKey(key) || key === '_common' || key === '_meta' || isVideoConversationKey(key)) continue
        const n = counts.get(key) || {}
        const lastAt = Number(n.lastAt) || 0
        if (!lastAt) continue
        items.push({ kind: 'reading', key, title: idleBookTitle(key), lastAt, rounds: stack.length })
      }
    } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, now: Date.now(), items }))
    return
  }

  // 自由模式对话列表（GET /free-conversations）——2026-11 用户定调（自由模式多对话）。
  // 返回 { current: key|null, active: [...], archived: [...] }：每条含 key/title/消息数/
  // 最近活跃时间/状态。侧栏「自由对话」弹窗与对话条据此渲染；current = 最近活跃的
  // 活动对话（侧栏首次进入自由模式时恢复它，之后由侧栏自己记住选择）。
  if (req.method === 'GET' && req.url.split('?')[0] === '/free-conversations') {
    if (!originAllowed(origin, req)) { res.writeHead(403); res.end('{}'); return }
    const { registry, counts } = conversationsSnapshot()
    // 排序口径 = 最近说话时间（聊天存档实测），注册表的 updatedAt 只作兜底：
    // 手动改标题/登记活动都会刷 updatedAt，用它排序会让"刚改过名字的老对话"跳最前
    const sortByLast = (list) => list
      .map((c) => decorateConversation(c, counts))
      .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0))
    const active = sortByLast(activeConversations(registry))
    const archived = archivedConversations(registry)
      .map((c) => decorateConversation(c, counts))
      .sort((a, b) => (b.archivedAt || 0) - (a.archivedAt || 0))
    res.writeHead(200, { 'Content-Type': 'application/json' })
    // current = 最近有实际说话的对话（lastAt 最大的那条，不是"最近被改过名字"的那条）：
    // 侧栏首次进入自由模式时恢复它——网页端的"回到上次那场对话"。
    // lastActive 缺省时（所有对话都还没说过话）回落到 current（= 第一条活动对话）。
    const spoken = active.find((c) => c.lastAt)
    res.end(JSON.stringify({
      current: (spoken || active[0] || {}).key || null,
      lastActive: spoken ? spoken.key : null,
      active,
      archived,
    }))
    return
  }

  // 反查章节（GET /find-chapter?bookId=..&text=..）
  // 用引用文字在本地正文缓存里找到对应章节文件，返回可跳转的章节定位：
  //   chapterUid（数字文件名，可用 k-suffix URL）或 slot（e_0/t_1 原生 hash 槽位）。
  // 用于旧标注 chapterUidInt 为空、无法直接用 k-suffix 跳转时的兜底（AI-006）。
  if (req.method === 'GET' && req.url.startsWith('/find-chapter?')) {
    const u = new URL(req.url, 'http://localhost')
    const bookId = u.searchParams.get('bookId') || ''
    const text = u.searchParams.get('text') || ''
    if (!bookId || !text) { res.writeHead(400); res.end('{}'); return }
    // 来源限制：只允许扩展调用，任意网页的简单 GET 无法触发本地扫描/建目录（评审 P1）
    if (!originAllowed(origin, req)) { res.writeHead(403); res.end('{}'); return }
    const chaptersDir = path.join(bookDir(bookId), 'chapters')
    const needle = normalizeText(text).slice(0, 60)
    let best = null
    let bestLen = 0
    try {
      for (const name of fs.readdirSync(chaptersDir)) {
        if (!name.endsWith('.txt')) continue
        const t = fs.readFileSync(path.join(chaptersDir, name), 'utf8')
        if (!t) continue
        if (normalizeText(t).indexOf(needle) !== -1 && t.length > bestLen) {
          bestLen = t.length
          const base = name.replace(/\.txt$/, '')
          let chapterUid = ''
          let slot = ''
          if (/^[te]_\d+$/.test(base)) slot = base
          else if (/^\d+$/.test(base)) chapterUid = base
          else {
            const m = base.match(/(?:^|_)([te]_\d+)$/)
            if (m) slot = m[1]
            // 都不是：**文件名本身就是它的章节标识**（内置教程书用的就是这种，如 `c01`）。
            // 为什么要回填而不是留空：agent 那边是拿 chapterUid 去拼 `chapters\<uid>.txt` 的
            //（agent/index.js:442），留空就只能靠"扫全部文件 + 模糊匹配"兜底，能work但绕远。
            // 回填成文件名正好对上——文件就叫这个名字。
            else chapterUid = base
          }
          best = { filename: name, chapterUid, slot }
        }
      }
    } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(best || { chapterUid: '', slot: '' }))
    return
  }

  // 翻译记录（GET /tool-records?url=..&limit=..）——「贴回本页译文」的数据源
  if (req.method === 'GET' && req.url.split('?')[0] === '/tool-records') {
    // 来源限制：翻译记录含用户读过的原文，只允许扩展读（与 /annotations 同级）
    if (!originAllowed(origin, req)) { res.writeHead(403); res.end('{}'); return }
    const u = new URL(req.url, 'http://localhost')
    const target = u.searchParams.get('url') || ''
    const limit = Math.min(parseInt(u.searchParams.get('limit'), 10) || 50, 500)
    const all = readToolRecords().filter((r) => !target || r.url === target)
    all.reverse()  // 新的在前
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ records: all.slice(0, limit), total: all.length }))
    return
  }

  // 阅读器书库：已放进来的 PDF（GET /reader-books）
  // 书库列表属于个人数据，只允许扩展读
  if (req.method === 'GET' && req.url.split('?')[0] === '/reader-books') {
    if (!originAllowed(origin, req)) { res.writeHead(403); res.end('{}'); return }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ books: listReaderBooks() }))
    return
  }

  // 取回书库里的 PDF 原件（GET /reader-book-file?hash=..）
  if (req.method === 'GET' && req.url.split('?')[0] === '/reader-book-file') {
    if (!originAllowed(origin, req)) { res.writeHead(403); res.end(); return }
    const u = new URL(req.url, 'http://localhost')
    const hash = normalizeReaderHash(u.searchParams.get('hash'))
    if (!hash) { res.writeHead(400); res.end('bad hash'); return }
    let buf
    try { buf = fs.readFileSync(readerFilePath(hash)) } catch { res.writeHead(404); res.end('not found'); return }    res.writeHead(200, {
      'Content-Type': READER_MIME[readReaderMeta(hash)?.format || 'pdf'] || READER_MIME.pdf,
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
    })
    res.end(buf)
    return
  }

  // 共读标注列表（GET /annotations?bookId=..）
  // 返回该书所有已共读标注（selectedText 等），供内容脚本在书页里标记共读段落。
  if (req.method === 'GET' && req.url.startsWith('/annotations?')) {
    // 来源限制：只允许扩展读标注，任意网页不可读走划线数据（评审 P1）
    if (!originAllowed(origin, req)) { res.writeHead(403); res.end('{}'); return }
    const u = new URL(req.url, 'http://localhost')
    const bookId = u.searchParams.get('bookId') || ''
    const base = baseBookId(bookId)
    const out = []
    if (base) {
      try {
        const lines = fs.readFileSync(path.join(INBOX_DIR, 'annotations.jsonl'), 'utf8').trim().split('\n')
        for (const line of lines) {
          if (!line) continue
          let d
          try { d = JSON.parse(line) } catch { continue }
          if (!d.selectedText) continue
          if (d.bookId && baseBookId(d.bookId) === base) {
            out.push({
              selectedText: d.selectedText,
              // 译文（2026-11）：PDF 阅读器那条引用才有。侧栏靠它显示"你读到的那句"，
              // 与 SSE 推送（annotation-select）保持同一份字段，两条路各漏一处就会时有时无。
              ...(d.translation ? { translation: d.translation } : {}),
              /**
               * 这条引用落在书里哪一处（2026-10-25）：阅读器设引用时随引用报上来的
               * 「页号 + 页内字符偏移」。阅读器靠它把"跳到原文"落到**划线那一处**
               *（只按文字找会跳到同一句话的另一个出现位置，见 reader.js 的 locateRef）。
               * 老记录没有这一格 —— 读取侧按"没有"处理，不要补默认值。
               */
              ...(Array.isArray(d.anchors) && d.anchors.length ? { anchors: d.anchors } : {}),
              chapter: d.chapter || '',
              chapterUid: d.chapterUid || '',
              chapterUidInt: d.chapterUidInt || 0,
              // 返回完整记录：侧栏据此把该书标注合并进引用列表（抽屉打开/SSE重连时
              // 拉全量补齐，不依赖 SSE 是否恰好送达；AI-012）
              bookId: d.bookId || '',
              bookTitle: d.bookTitle || '',
              bookmarkRange: d.bookmarkRange || '',
              bookmarkId: d.bookmarkId || '',
              userNote: d.userNote || '',
              sourceUrl: d.sourceUrl || '',
              timestamp: d.receivedAt || (d.timestamp ? d.timestamp * 1000 : 0),
            })
          }
        }
      } catch {}
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(out))
    return
  }

  // LangBot 本机桥接只按提问 ID 取回对应回答，不开放聊天历史或全局事件流。
  if (req.method === 'GET' && req.url.split('?')[0] === '/bridge/result') {
    if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
    const u = new URL(req.url, 'http://localhost')
    const questionId = Number(u.searchParams.get('id'))
    if (!Number.isSafeInteger(questionId) || questionId <= 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'bad id' })); return
    }
    const question = chatStore().getMessage(questionId)
    if (!question || question.role !== 'user' || question.conv !== '_common') {
      res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'question not found' })); return
    }
    const reply = chatStore().getReply(questionId)
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({
      ok: true,
      done: Boolean(reply),
      ...(reply ? { reply: { content: reply.content, status: reply.status } } : {}),
    }))
    return
  }

  // QQ 接入设置页读状态：只允许本机扩展；不返回令牌本身。
  if (req.method === 'GET' && req.url.split('?')[0] === '/qq/status') {
    if (!isExtensionOnly(origin, req)) { res.writeHead(403, { 'Content-Type': 'application/json' }); res.end('{}'); return }
    const status = qqRuntime ? qqRuntime.getStatus() : {
      enabled: false, state: 'stopped', connected: false, selfId: '', conversationTitle: 'QQ', conversationKey: '',
      waitSeconds: 300, wsUrl: '', hasAccessToken: false, autoShareEnabled: false, autoShareQq: '', autoShareFormat: 'pdf', autoShareRecipients: [], loadError: '', lastError: '',
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ ok: true, ...status }))
    return
  }

  // QQ 登录状态与二维码：后台向 NapCat 本机管理接口读取，页面只拿进度和二维码内容，不接触管理令牌。
  if (req.method === 'GET' && req.url.split('?')[0] === '/qq/login') {
    if (!isExtensionOnly(origin, req)) { res.writeHead(403, { 'Content-Type': 'application/json' }); res.end('{}'); return }
    try {
      if (!qqNapcat) throw new Error('QQ 服务尚未就绪')
      const st = await qqNapcat.loginStatus()
      // 没登录时看看本机是否另有一个普通 QQ：两个实例会抢同一个登录入口，表现成一直“离线”、刷新不出二维码。
      const conflict = reconcileQqConflict(st.isLogin === true)
      // 扫码/自动登录成功时，聊天 WebSocket 可能还停在旧的 30 秒重试间隔里。立刻叫它试一次，
      // 否则账号已经显示“已登录”，接收代读却还要再空等半分钟才出现可以操作的入口。
      if (st.isLogin && qqRuntime && !qqRuntime.getStatus().connected) {
        try { qqRuntime.nudgeReconnect() } catch {}
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: true, available: true, otherQqOpen: conflict.otherOpen, onlineMode: readOnlineModeStatus(ONLINE_MODE_PREF_FILE, ONLINE_MODE_LID_FILE), ...st }))
    } catch (e) {
      const conflict = reconcileQqConflict(false)
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: true, available: false, isLogin: false, phase: '', qrcode: '', otherQqOpen: conflict.otherOpen, onlineMode: readOnlineModeStatus(ONLINE_MODE_PREF_FILE, ONLINE_MODE_LID_FILE), error: String((e && e.message) || e).slice(0, 160) }))
    }
    return
  }

  // SSE 订阅（GET /events[?lastId=..]）
  if (req.method === 'GET' && req.url.split('?')[0] === '/events') {
    // 来源限制：只允许扩展订阅事件流，任意网页不可偷听聊天推送（评审 P1）
    if (!originAllowed(origin, req)) { res.writeHead(403); res.end('{}'); return }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    })
    res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`)
    // 断点续传：只重放客户端没收到的事件（_seq > lastId）。lastId 来自 EventSource
    // 自动重连时的 Last-Event-ID 头，或侧栏重建连接时通过 ?lastId= 传入（AI-006）。
    // 首次连接（lastId=0）不回放——侧栏已通过 /history 加载历史。
    const u = new URL(req.url, 'http://localhost')
    const queryLastId = parseInt(u.searchParams.get('lastId'), 10) || 0
    const lastId = parseInt(req.headers['last-event-id'], 10) || queryLastId || 0
    if (lastId > 0) {
      for (const evt of recentEvents) {
        if (evt._seq > lastId) {
          res.write(`id: ${evt._seq}\ndata: ${JSON.stringify(evt)}\n\n`)
        }
      }
    }
    sseClients.add(res)
    req.on('close', () => sseClients.delete(res))
    return
  }

  // POST 只允许 weread.qq.com、网页阅读源（marxists.org / bilibili.com）和 扩展 sidebar
  if (req.method === 'POST' && origin
    && !origin.includes('weread.qq.com')
    && !isPageSourceOrigin(origin)
    && !origin.startsWith('chrome-extension://')) {
    res.writeHead(403); res.end('Forbidden'); return
  }
  if (req.method !== 'POST') { res.writeHead(405); res.end(); return }

  // 存 PDF 原件：请求体是**原始字节**，不能走 JSON 解析，所以在 readBody 之前拦下来
  if (req.url.split('?')[0] === '/reader-book-file') {
    const u = new URL(req.url, 'http://localhost')
    const hash = normalizeReaderHash(u.searchParams.get('hash'))
    if (!hash) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end('{"ok":false,"error":"bad hash"}'); return }
    let buf
    try {
      buf = await readRawBody(req, MAX_READER_FILE)
    } catch (e) {
      const tooLarge = e && e.code === 'TOO_LARGE'
      res.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: tooLarge ? '文件超过 300MB，未存入书库' : '读取请求体失败' }))
      return
    }
    let format
    try { format = readerFormat(buf) } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end('{"ok":false,"error":"请选择 PDF、EPUB 或 MOBI 文件"}')
      return
    }
    try {
      const dir = readerDir(hash)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(readerFilePath(hash, format), buf)
      const name = u.searchParams.get('name') || ''
      const meta = writeReaderMeta(hash, { name, format, size: buf.length, lastOpenedAt: Date.now() })
      // 存原件的同时登记共读侧（此时书名一定拿得到——浏览器给的文件名）
      registerReaderBook({ bookId: READER_BOOK_PREFIX + hash, name })
      console.log(`[reader] 存入书库 ${hash.slice(0, 12)}… ${name || '(未命名)'} ${(buf.length / 1048576).toFixed(1)}MB`)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, hash, size: meta.size }))
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: '写入失败：' + e.message }))
    }
    return
  }

  let data
  try { data = await readBody(req) }
  catch { res.writeHead(400); res.end('Bad JSON'); return }

  const url = req.url

  try {
    // 自检报告落盘（POST /selfcheck）——**只给开发者用**，进 logs\ 不进 data\：
    // 它不是用户数据，是"扩展在真实环境里跑了一遍自检"的结果，给 AI 助手读回来定位问题。
    // 为什么要这条通道：Chrome 137 起 --load-extension 被移除，自动化浏览器装不进未打包
    // 扩展（本机 154 实测，连最小扩展也装不进去），于是"侧栏里的东西"没法自动验。
    // 就让扩展在用户真实的浏览器里自己跑一遍、把结构化结果写出来——
    // 这比让用户口述现象可靠得多。
    //
    // 为什么放在这个 try 里面（而不是上面那个 GET 分发里）：POST 的请求体是在这里
    // 才解析好的（上面的 `data = await readBody(req)`），放外面会拿到 404 与空 body。
    if (url === '/selfcheck') {
      if (!originAllowed(origin, req)) { res.writeHead(403); res.end('{}'); return }
      const file = path.join(LOGS_DIR, 'selfcheck.json')
      try {
        fs.mkdirSync(LOGS_DIR, { recursive: true })
        fs.writeFileSync(file, JSON.stringify(data, null, 2))
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: e.message }))
        return
      }
      console.log(`[selfcheck] 收到自检报告：${data && data.passed}/${data && data.total} 项通过 → ${file}`)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, file }))
      return
    }

    if (url === '/hello') {
      // 插件报到（2026-10）：把**扩展 ID** 落到 data\runtime\extension-id。
      //
      // ⚠️ 2026-10-07 修正定位：托盘打开阅读器的**主路是自己算**这个 ID（扩展目录绝对
      // 路径的 SHA256 前 16 字节，算法固定可复现），不读这个文件。所以这个接口是**回退**：
      //   ① 浏览器哪天改了 ID 派生算法 → 浏览器亲口报的这个值仍然对；
      //   ② 出问题时，这份文件是"浏览器当时到底用的哪个 ID"的现场记录。
      // 曾经把它当主路，结果很脆：插件只在浏览器启动/重载/装上时报一次，文件一旦缺失
      // 而浏览器又一直开着，就再也没有第二次机会补上（实测把这个功能整断了）。
      //
      // 来源限制用 isExtensionOnly（比 originAllowed 更严）：它写的是托盘可能拿去用的
      // 编号，不能让网页脚本改 —— 只认回环地址 + 无 Origin/显式扩展来源。
      if (!isExtensionOnly(origin, req)) {
        res.writeHead(403); res.end(JSON.stringify({ ok: false, error: 'forbidden' })); return
      }
      const id = String((data && data.id) || '').trim()
      if (!isExtensionId(id)) {
        // 形状不对一律拒收，绝不把没校验过的字符串落到盘上：托盘会拿它拼 URL
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'bad extension id' }))
        return
      }
      try {
        writeFileAtomic(EXTENSION_ID_FILE, id + '\n')
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: '写入失败：' + e.message }))
        return
      }
      // 只在 ID 变了时打日志：插件每次开浏览器都会报到，逐次刷屏会把日志淹掉，
      // 而"ID 变了"正是最该留痕的事（换了浏览器 / 插件被重新加载 / 文件夹挪了位置）。
      if (id !== _helloLastId) {
        console.log(`[hello] 插件扩展 ID ${_helloLastId ? '已更新' : '已登记'}：${id}`)
        _helloLastId = id
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, id, version: String((data && data.version) || '') }))
      return

      return

    } else if (url === '/book-finder/sources') {
      // 保存自定义书源（POST /book-finder/sources { raw }）。先整体校验，通过才原子写
      // data\config\book-sources.json；写错就 400 把原因回给界面，旧文件保持不动。
      if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
      const reply = (status, value) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(value))
      }
      const raw = data && typeof data.raw === 'string'
        ? data.raw
        : (data && Array.isArray(data.sources) ? JSON.stringify({ sources: data.sources }) : null)
      if (raw == null) { reply(400, { ok: false, error: '请求里缺少 raw（书源定义的 JSON 文本）。' }); return }
      try {
        const saved = saveCustomSourcesRaw(raw)
        console.log('[找书] 已保存自定义书源：' + (saved.sources.map(item => item.label).join('、') || '（清空）'))
        reply(200, {
          ok: true, count: saved.sources.length, raw: saved.raw,
          custom: saved.sources.map(item => ({ id: item.id, label: item.label, enabled: item.enabled })),
        })
      } catch (e) {
        reply(400, { ok: false, error: String((e && e.message) || e) })
      }
      return

    } else if (url === '/book-finder/import') {
      // 直接导入阅读器（2026-12）：服务端按书源声明下载电子书文件 → 存进书库（data\reading\books\rd_<hash>\）
      // → 返回 hash；侧栏拿到后发 openReaderBook 在阅读器里打开。
      // 只接受扩展页请求；下载地址必须属于该书源声明的站点且是公开地址（逐跳校验，防内网 SSRF）。
      // 只收 PDF / EPUB / MOBI（readerFormat 判定），TXT/网页章节/压缩包一律明确报错，不存半个文件。
      if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
      const reply = (status, value) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(value))
      }
      try {
        const sourceId = String((data && data.source) || '').trim()
        const bookId = String((data && data.id) || '').trim()
        const title = String((data && data.title) || '').trim().slice(0, 120)
        const downloadUrl = String((data && data.downloadUrl) || '').trim()
        let target
        let preloaded = null
        let nameBase = title || '未命名'
        if (sourceId === 'zlib') {
          if (!isZlibDownloadUrl(downloadUrl)) {
            reply(400, { ok: false, error: 'Z-Library 下载地址不合法。' }); return
          }
          // 扩展若带来浏览器里已登录 Z-Library 的账号 Cookie，先记住（落盘 + 立即对后续请求生效）。
          // 新版扩展总会带 zlibAuth（没找到就是 []）；没有这个字段说明请求来自旧版扩展。
          if (data && data.zlibAuth && typeof data.zlibAuth === 'object') {
            try {
              const candidates = normalizeZlibAuthCandidates(data.zlibAuth)
              if (!candidates.length) {
                console.log('[找书] Z-Library 导入：扩展查过登录态但没找到账号 Cookie（来源 ' + (origin || '?') + '）')
              } else {
                // 扩展按域送来多组候选：用 Z-Library 的当前用户接口验证哪组真的登录着，避免旧域名的过期 Cookie 覆盖新的。
                const host = new URL(downloadUrl).hostname.toLowerCase()
                let chosen = null
                let anyChecked = false
                for (const group of candidates) {
                  const check = await checkZlibAuth(group.cookies, host)
                  if (check.checked) anyChecked = true
                  if (check.ok) { chosen = group; break }
                  console.log('[找书] Z-Library 登录态候选 domain=' + (group.domain || '?') + '：' + (check.checked ? '校验无效' : '校验接口不可用') + (check.error ? '（' + check.error + '）' : ''))
                }
                // 校验接口不可用（网络/反爬）时不能把 Cookie 丢掉：先用第一组，让下载流程自己试。
                if (!chosen && !anyChecked) chosen = candidates[0]
                if (chosen) {
                  const savedAuth = saveZlibAuth(chosen.cookies)
                  if (savedAuth.ok) console.log('[找书] 已记住 Z-Library 登录态（' + savedAuth.names.join('、') + '；domain=' + (chosen.domain || '?') + '；来源 ' + (origin || '?') + '）')
                } else {
                  console.log('[找书] Z-Library 登录态全部校验无效（' + candidates.length + ' 组：' + candidates.map(item => item.domain || '?').join('、') + '）；请在运行 CoRead 的同一个浏览器里登录 Z-Library')
                }
              }
            } catch (error) {
              console.log('[找书] 保存 Z-Library 登录态失败：' + String((error && error.message) || error))
            }
          } else {
            console.log('[找书] Z-Library 导入：请求里没有 zlibAuth，扩展是旧版或侧栏没重新打开（来源 ' + (origin || '?') + '）')
          }
          preloaded = await fetchZlibDownloadBytes(downloadUrl)
          nameBase = title || '未命名'
        } else if (sourceId === 'gutenberg-zh') {
          if (!isAllowedGutenbergDownload(downloadUrl)) {
            reply(400, { ok: false, error: '古腾堡只直接导入 gutenberg.org 上的 EPUB 文件。' }); return
          }
          target = { url: downloadUrl, headers: {} }
        } else {
          const loaded = loadCustomSources()
          // 自定义书源与内置预设同 id 时自定义优先（与 searchAllSources 同一条规则）。
          const customHit = loaded.sources.find(item => item.id === sourceId)
          const source = customHit ? (customHit.enabled !== false ? customHit : null) : findPresetSource(sourceId)
          if (!source) {
            reply(404, { ok: false, error: customHit ? '这个书源在自定义书源里被停用了。' : (loaded.error ? '自定义书源配置有误：' + loaded.error : '找不到这个书源；它可能已被停用或删除。') }); return
          }
          const rawId = bookId.startsWith(sourceId + ':') ? bookId.slice(sourceId.length + 1) : String((data && data.rawId) || '')
          target = resolveCustomDownload(source, { rawId, title, downloadUrl })
          nameBase = title || rawId || '未命名'
        }
        const bytes = preloaded ? preloaded.bytes : (await fetchImportBytes(target.url, { headers: target.headers })).bytes
        let format
        try { format = readerFormat(bytes) } catch {
          reply(415, { ok: false, error: '这个书源给的不是 PDF、EPUB 或 MOBI 电子书文件（TXT、网页章节、压缩包暂不能直接导入）。' }); return
        }
        const hash = createHash('sha256').update(bytes).digest('hex')
        const safeName = nameBase.replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 120) || '未命名'
        const name = /\.(pdf|epub|mobi)$/i.test(safeName) ? safeName : safeName + '.' + format
        fs.mkdirSync(readerDir(hash), { recursive: true })
        fs.writeFileSync(readerFilePath(hash, format), bytes)
        writeReaderMeta(hash, { name, format, size: bytes.length, lastOpenedAt: Date.now() })
        registerReaderBook({ bookId: READER_BOOK_PREFIX + hash, name })
        console.log(`[找书] 已导入书库《${name}》${(bytes.length / 1048576).toFixed(1)}MB (${format})`)
        reply(200, { ok: true, hash, bookId: READER_BOOK_PREFIX + hash, name, format, size: bytes.length })
      } catch (e) {
        const errText = String((e && e.message) || e)
        console.log('  [找书] 导入失败：' + errText)
        let replyText = errText
        if (String((data && data.source) || '').trim() === 'zlib' && !hasZlibAuthCookies() && /额度已用完/.test(errText)) {
          replyText += '（未检测到登录态：请在运行 CoRead 插件的同一个浏览器里登录 Z-Library 镜像后重试）'
        }
        reply(400, { ok: false, error: replyText })
      }
      return

    } else if (url === '/api-config') {
      // 保存对话模型配置（2026-12 表单语义）：apiKey 留空且没有 clearApiKey = 保留已保存的 Key；
      // 填了新 Key 才替换；clearApiKey:true 才写空。掩码字符串永远不会被当成新 Key（它只在响应里，不在输入框里）。
      if (!isExtensionOnly(origin, req)) {
        res.writeHead(403); res.end(JSON.stringify({ ok: false, error: 'forbidden' })); return
      }
      let v
      try { v = updateApiConfigFromForm(data) } catch (e) {
        console.error('[api-config] 写入失败：', e.message)
        res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '写入配置失败：' + e.message })); return
      }
      if (!v.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: v.error }))
        return
      }
      // 日志只记地址与模型，绝不打印 key
      console.log(`[api-config] 已更新 base=${v.value.apiBase} model=${v.value.model} key=${v.value.keyAction}`)
      const view = apiConfigForClient()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, apiBase: view.apiBase, model: view.model, configured: view.configured, source: 'plugin' }))
      return

    } else if (url === '/api-config/vision') {
      // 保存「识图」覆盖项。visionKey 留空且未 clearVisionKey = 保留原覆盖 Key；清除 = 写空（回退到对话模型 Key）。
      if (!isExtensionOnly(origin, req)) {
        res.writeHead(403); res.end(JSON.stringify({ ok: false, error: 'forbidden' })); return
      }
      let v
      try { v = updateVisionConfigFromForm(data) } catch (e) {
        console.error('[api-config] 识图配置写入失败：', e.message)
        res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '写入配置失败：' + e.message })); return
      }
      if (!v.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: v.error }))
        return
      }
      console.log(`[api-config] 已更新识图 base=${v.value.visionBase || '沿用对话模型'} model=${v.value.visionModel || '沿用对话模型'} key=${v.value.keyAction}`)
      const view = apiConfigForClient()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, vision: { custom: view.vision.custom } }))
      return

    } else if (url === '/api-config/tts') {
      if (!isExtensionOnly(origin, req)) {
        res.writeHead(403); res.end(JSON.stringify({ ok: false, error: 'forbidden' })); return
      }
      let v
      try { v = updateTtsConfigFromForm(data) } catch (e) {
        console.error('[api-config] 语音合成配置写入失败：', e.message)
        res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '写入配置失败：' + e.message })); return
      }
      if (!v.ok) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: v.error })); return }
      console.log(`[api-config] 已更新语音合成 base=${v.value.ttsBase || '沿用对话模型'} model=${v.value.ttsModel || '沿用对话模型'} key=${v.value.keyAction}`)
      const view = apiConfigForClient()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, tts: { custom: view.tts.custom } }))
      return

    } else if (url === '/api-config/capability') {
      // 对话模型多模态能力探测（2026-12）：只在配置页要显示「能否沿用」时调用；结果缓存见 model-capabilities.js。
      if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end(JSON.stringify({ ok: false, error: 'forbidden' })); return }
      try {
        const result = await checkCapability(data?.modality, { refresh: data?.refresh === true })
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: true, ...result }))
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: e.message || '能力检测失败' }))
      }
      return

    } else if (url === '/translate/chat') {
      // 翻译/识图的模型请求（2026-12）：扩展只发“要翻什么”，Key 与模型地址留在这个进程里。
      // 只认扩展页/扩展后台（它们经 host_permissions 访问本机服务）；网页与任意来源一律 403。
      if (!isExtensionOnly(origin, req)) {
        res.writeHead(403); res.end(JSON.stringify({ ok: false, error: { code: 'FORBIDDEN', message: 'forbidden' } })); return
      }
      let out
      try { out = await runTranslateChat(data) }
      catch (e) { out = { ok: false, error: { code: 'LOCAL_SERVICE', message: '本机翻译服务出错：' + String(e?.message || e) } } }
      if (!out.ok && out.error && out.error.code !== 'NOT_CONFIGURED') {
        // 只记错误类别，不记内容、不记 Key。
        console.warn(`[translate] 模型请求未完成：${out.error.code}${out.error.detail ? '（' + String(out.error.detail).slice(0, 200) + '）' : ''}`)
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(out))
      return

    } else if (url === '/agreement/preview') {
      // 效果预览：不在 receiver 里直接问模型——交给 agent 走和正式对话同一条 say({ preview: true })，
      // 带同一份 AGENT.md + persona + 【本轮消息】锚点 + 提纲/查证/汇总流水线；只隔离历史与落库。
      if (!isExtensionOnly(origin, req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'forbidden' })); return
      }
      try {
        const cfg = resolveApiConfig()
        if (!isConfigured(cfg)) throw new Error('模型 API 未配置：请先在「⋯ → 模型配置」里填写地址与 Key，再回来预览')
        const { raw } = readRules(AGREEMENT_FILE)
        const rulesHash = agreementFingerprint(raw)
        let out
        // 当前规则已有成功结果 → 直接用保存的那份，不再调模型。
        const state = agreementPreviewStateForCurrent()
        if (state && state.status === 'ready') {
          out = { ok: true, cached: true, reply: state.reply, rulesHash: state.rulesHash }
        } else {
          // 同一份规则同时只跑一次：关闭后马上重开/旧请求仍在路上时，新请求等同一次结果。
          let job = agreementPreviewJobs.get(rulesHash)
          if (!job) {
            // 先留 pending 标记：用户这轮改完没等到结果就退出，下次打开会自动弹出继续试答。
            writeAgreementPreviewPending(rulesHash)
            job = requestAgentAgreementPreview(AGREEMENT_PREVIEW_QUESTION)
              .then((r) => {
                if (r && r.ok && r.reply) writeAgreementPreviewCache(String(r.rulesHash || rulesHash), r.reply)
                return r
              })
              .finally(() => { if (agreementPreviewJobs.get(rulesHash) === job) agreementPreviewJobs.delete(rulesHash) })
            agreementPreviewJobs.set(rulesHash, job)
          }
          out = await job
        }
        if (!out || out.ok === false) throw new Error((out && out.error) || '试答失败')
        if (!String(out.reply || '').trim()) throw new Error('后台没有返回回答内容')
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: true, cached: !!out.cached, question: AGREEMENT_PREVIEW_QUESTION, reply: String(out.reply), rulesHash: out.rulesHash || rulesHash }))
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: (e && e.message) || '预览失败', question: AGREEMENT_PREVIEW_QUESTION }))
      }
      return

    } else if (url === '/agreement/organize') {
      // 相处规则：用户说原始要求 → AI 整理 → 写盘。与 agent 里的 /相处 共用
      // agreement.js 的提示词、校验与回执（不要求有正在进行的对话）。
      if (!isExtensionOnly(origin, req)) {
        res.writeHead(403); res.end(JSON.stringify({ ok: false, error: 'forbidden' })); return
      }
      const text = String(data && data.text || '').trim()
      if (!text) {
        res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '请先输入你的要求' })); return
      }
      const sr = await handleAgreement(text, AGREEMENT_FILE, {
        callLLM: agreementLLM,
        maxTokens: 8192,
        log: (m) => console.log(`  [相处] ${m}`),
      })
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(agreementPayload({ ok: true, reply: sr.reply })))
      return

    } else if (url === '/agreement/update') {
      // 手动改一条（不调模型）：添加只能走 AI 整理（防重复/冲突/说不清），
      // 但已整理好的条目允许用户直接改措辞。按条目原文匹配，避免序号错位。
      if (!isExtensionOnly(origin, req)) {
        res.writeHead(403); res.end(JSON.stringify({ ok: false, error: 'forbidden' })); return
      }
      const { raw, rules } = readRules(AGREEMENT_FILE)
      if (isLegacyProse(raw)) {
        res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '现有 agreement.md 不是条目清单（旧版散文格式），未改动。' })); return
      }
      const from = String(data && data.from || '').trim()
      const to = String(data && data.to || '').replace(/\s*\n\s*/g, ' ').trim()
      const at = rules.indexOf(from)
      if (!from || at < 0) {
        res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '这条规则已不存在，请刷新列表' })); return
      }
      if (!to) {
        res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '内容不能为空' })); return
      }
      if (to !== from && rules.includes(to)) {
        res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '清单里已经有一条一模一样的内容' })); return
      }
      const next = rules.slice()
      next[at] = to
      if (!writeRules(AGREEMENT_FILE, next)) {
        res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '写入失败（文件被占用？），未改动。' })); return
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(agreementPayload({ ok: true })))
      return

    } else if (url === '/agreement/delete') {
      // 手动删一条（不调模型）：按条目原文匹配，避免列表刷新导致序号错位。
      if (!isExtensionOnly(origin, req)) {
        res.writeHead(403); res.end(JSON.stringify({ ok: false, error: 'forbidden' })); return
      }
      const { raw, rules } = readRules(AGREEMENT_FILE)
      if (isLegacyProse(raw)) {
        res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '现有 agreement.md 不是条目清单（旧版散文格式），未改动。' })); return
      }
      const target = String(data && data.text || '').trim()
      const at = rules.indexOf(target)
      if (!target || at < 0) {
        res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '这条规则已不存在，请刷新列表' })); return
      }
      const next = rules.slice(0, at).concat(rules.slice(at + 1))
      if (!writeRules(AGREEMENT_FILE, next)) {
        res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '写入失败（文件被占用？），未改动。' })); return
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(agreementPayload({ ok: true })))
      return

    } else if (url === '/annotation') {
      // 标注写入 inbox
      //
      // 译文（2026-11）在这里收口成 `translation` 一个字段：写盘、下面三处读回
      //（SSE / GET /annotations / GET /history）都只认它。空字符串 = 这条引用没有译文
      //（微信读书的划线、PDF 里没翻译过的段落），此时**不写这个字段**——老记录里
      // 没有它是常态，读取侧一律按"没有译文"回落原文。
      const translation = annTranslation(data.translation)
      const { translation: _dropTranslation, ...rest } = data
      const line = JSON.stringify({
        ...rest,
        ...(translation ? { translation } : {}),
        receivedAt: Date.now(),
      })
      fs.appendFileSync(path.join(INBOX_DIR, 'annotations.jsonl'), line + '\n')
      writeBookMeta(data.bookId, data)
      // 阅读器来的引用（2026-11）：顺手把这本书登记齐（共读侧 meta.json + 书库侧
      // reader-meta.json）。为什么在这里也要做：阅读器可能没走 /reader-book
      //（receiver 当时没起来、或引用来自更早的版本），但"有引用"就说明这本书
      // 确实被读过——列表里该有它，书库里也该能删它的原件。
      if (isReaderBookId(data.bookId)) registerReaderBook({ bookId: data.bookId, name: data.bookTitle || '' })
      console.log(`[annotation] ${data.bookTitle} · ${data.chapter} · "${data.selectedText?.slice(0, 20)}..."`)
      // AI-010：标注一律是"引用"（划线共读设为引用 / 微信读书划线同步），不触发 agent
      // 自动讨论、不推 annotation 消息气泡；只按来源推送引用事件让侧栏实时加进引用列表。
      // （旧的"划线即讨论"非静默分支已无入口，silent 概念整体移除。）
      if (data.setRef) {
        // 划线共读弹窗只"设为当前引用"，不触发 agent 讨论：推送 annotation-select 事件，
        // 侧栏收到后把该标注加入引用列表并选中为当前引用
        pushSSE('message', {
          role: 'annotation-select',
          selectedText: data.selectedText,
          // 译文（2026-11）：PDF 阅读器那条路才有。**必须透传**——侧栏的引用卡与
          // 对话里的引用横幅显示的是"用户读到的那半边"，而 PDF 场景下用户读的是译文。
          // 落盘时如果把它筛掉，用户看到的就是"设为引用之后译文不见了"。
          ...(translation ? { translation } : {}),
          bookId: data.bookId,
          bookTitle: data.bookTitle,
          chapter: data.chapter || '',
          chapterUid: data.chapterUid || '',
          chapterUidInt: data.chapterUidInt || 0,
          sourceUrl: data.sourceUrl || '',
        })
      } else if (data.source === 'bookmark-sync') {
        // 微信读书划线同步：静默入库（不触发 agent），推送轻量事件让侧栏实时把
        // 划线加进引用列表（不弹气泡、不强制选中），便于看到同步生效。
        pushSSE('message', {
          role: 'annotation-sync',
          selectedText: data.selectedText,
          bookId: data.bookId,
          bookTitle: data.bookTitle,
          chapter: data.chapter || '',
          chapterUidInt: data.chapterUidInt || 0,
          bookmarkRange: data.bookmarkRange || '',
          bookmarkId: data.bookmarkId || '',
          sourceUrl: data.sourceUrl || '',
        })
      }

    } else if (url === '/annotation-delete') {
      // 删除引用：优先按 bookmarkId 精确匹配（划线同步来的引用，能区分同文本的多条划线）；
      // 其次按 chapterUidInt + bookmarkRange；兜底按 bookId + selectedText。
      // 从 annotations.jsonl 移除所有匹配行，并推送 annotation-removed 事件让侧栏同步移除。
      const { bookId, selectedText, bookmarkId, chapterUidInt, bookmarkRange } = data
      if ((!bookId || !selectedText) && !bookmarkId) { res.writeHead(400); res.end(JSON.stringify({ error: 'missing fields' })); return }
      const base = baseBookId(bookId || '')
      const needle = normalizeText(selectedText || '')
      const uidInt = Number(chapterUidInt) || 0
      const file = path.join(INBOX_DIR, 'annotations.jsonl')
      let lines = []
      try { lines = fs.readFileSync(file, 'utf8').split('\n') } catch { lines = [] }
      const kept = []
      const removed = []
      let deleted = 0
      for (const line of lines) {
        if (!line.trim()) continue
        let d
        try { d = JSON.parse(line) } catch { kept.push(line); continue }
        let isMatch = false
        if (bookmarkId) {
          // 精确 bookmarkId 优先；旧数据没有 bookmarkId 时按章节+范围兜底
          isMatch = (!!d.bookmarkId && String(d.bookmarkId) === String(bookmarkId))
            || (uidInt && Number(d.chapterUidInt) === uidInt && String(d.bookmarkRange || '') === String(bookmarkRange))
        } else if (uidInt && bookmarkRange) {
          isMatch = Number(d.chapterUidInt) === uidInt && String(d.bookmarkRange || '') === String(bookmarkRange)
        } else {
          isMatch = !!d.bookId && baseBookId(d.bookId) === base && normalizeText(d.selectedText || '') === needle
        }
        if (isMatch) { deleted++; removed.push(d) } else kept.push(line)
      }
      writeFileAtomic(file, kept.join('\n') + (kept.length ? '\n' : ''))
      // 推删除事件：侧栏据此移除引用列表 + 刷新书页共读标记（微信读书内删划线时）
      if (removed.length) {
        pushSSE('message', {
          role: 'annotation-removed',
          removed: removed.map(r => ({
            bookId: r.bookId, bookTitle: r.bookTitle || '',
            chapter: r.chapter || '', selectedText: r.selectedText,
            bookmarkRange: r.bookmarkRange || '', bookmarkId: r.bookmarkId || '',
          })),
        })
      }
      console.log(`[annotation-delete] book=${base.slice(0, 12)}… deleted=${deleted}`)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ deleted }))
      return  // 必须 return：否则会落到底部公共 res.writeHead(200)，对已结束的响应二次 writeHead 抛 ERR_HTTP_HEADERS_SENT，导致进程崩溃

    } else if (url === '/book-delete') {
      // 删除一本书（侧栏「已读过的书籍」列表的删除操作）。清理三处：
      // 1) 该书的共读侧存档（meta.json/章节缓存/discussions/progress，含书籍足迹数据源）；
      // 2) annotations.jsonl 中该书标注（引用列表数据源，删净后不再出现在 /history）；
      // 3) 聊天库中该对话的全部消息与事件（事务删除、按 conv 精确命中）。
      // 2026-10-02（方案 B）：3) 以前是"读 63MB chat_output + 按 bookKey/配对归属过滤 + 整文件重写"，
      // 那个重写空窗正是 09-28 重放事故的起点；现在是一条 DELETE。
      //
      // 2026-11（阅读器的书进入这个列表后新增）：**这个入口只清共读侧，绝不碰 PDF 原件。**
      // 阅读器的书与书库共用 data\reading\books\<hash>\ 一个目录，其中
      //   source.pdf + reader-meta.json = 书库侧（用户的书）
      //   meta.json + chapters/         = 共读侧（聊天与引用的记录）
      // 所以这里改成"删指定文件"而不是 `rm -rf 整个目录`——旧写法在阅读器的书上一跑
      // 就会把 PDF 原件一起删掉。反方向同理：/reader-book-delete 只删书库侧两件，
      // 不碰 meta.json / 引用 / 聊天。两个入口互不触发，也不做"是否一并删除"的联动。
      const { base } = data
      if (!base || !/^[A-Za-z0-9_]{12,}$/.test(base) || base.startsWith('__')) {
        res.writeHead(400); res.end(JSON.stringify({ error: 'invalid base' })); return
      }
      const norm = sanitizePathPart(base) || base
      // 按 bookId 过滤 jsonl 存档（文件不存在时跳过，不新建空文件）——只剩标注文件还在用文件存储
      const filterByBook = (file) => {
        let raw = null
        try { raw = fs.readFileSync(file, 'utf8') } catch { return 0 }
        let removed = 0
        const kept = []
        for (const line of raw.split('\n')) {
          if (!line.trim()) continue
          let d
          try { d = JSON.parse(line) } catch { kept.push(line); continue }
          if (d.bookId && baseBookId(d.bookId) === base) { removed++; continue }
          kept.push(line)
        }
        writeFileAtomic(file, kept.join('\n') + (kept.length ? '\n' : ''))
        return removed
      }
      const annRemoved = filterByBook(path.join(INBOX_DIR, 'annotations.jsonl'))
      const chatRemoved = (() => {
        try { return chatStore().deleteConversation(base) } catch (e) { console.log('[book-delete] 删库失败: ' + e.message); return { messages: 0, events: 0 } }
      })()
      // 共读侧存档：逐件删（白名单式列举，删错了也不会误伤书库侧的两个文件）。
      // 实测这些目录里出现过的文件就这四样（另加 chapters/ 目录）。
      const bookDirPath = path.join(BOOKS_DIR, norm)
      const CHAT_SIDE = ['meta.json', 'progress.json', 'chapters', 'discussions.jsonl']
      const removedFiles = []
      const keptFiles = []
      let entries = []
      try { entries = fs.readdirSync(bookDirPath) } catch { entries = [] }
      for (const name of entries) {
        const full = path.join(bookDirPath, name)
        if (CHAT_SIDE.includes(name)) {
          try { fs.rmSync(full, { recursive: true, force: true }); removedFiles.push(name) } catch {}
        } else {
          // 剩下的就是书库侧的 source.pdf / reader-meta.json（以及将来新增的别的东西）——留着
          keptFiles.push(name)
        }
      }
      // 共读侧的东西删干净了、书库侧也没东西 → 目录本身是空的，可以收掉；
      // 只要还留着原件（或任何不认识的残留文件）就不动目录
      let dirRemoved = false
      if (!keptFiles.length) {
        try { fs.rmdirSync(bookDirPath); dirRemoved = true } catch {}
      }
      console.log('[book-delete] base=' + norm.slice(0, 16) + '… 共读侧删=' + removedFiles.join(',') +
        ' 保留=' + (keptFiles.join(',') || '无') + ' ann=' + annRemoved +
        ' messages=' + chatRemoved.messages + ' events=' + chatRemoved.events)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: true, dirRemoved, annRemoved,
        removedFiles, keptFiles,
        chatInRemoved: chatRemoved.messages, chatOutRemoved: chatRemoved.events,
      }))
      return

    } else if (url === '/book-create') {
      // 网页阅读源：读者手动建书（AI-021 用户定调：不做 URL 自动归书，
      // 由读者在网页上建书并把页面绑定到书；书名由读者输入，不抓远程页面，
      // 避免旧页面 GB2312/GBK 按 UTF-8 误读造成的乱码）
      const title = String((data && data.bookTitle) || '').trim()
      if (!title || title.length > 200) { res.writeHead(400); res.end(JSON.stringify({ error: 'bad title' })); return }
      let bookId = ''
      for (let tries = 0; tries < 5 && !bookId; tries++) {
        const cand = 'mia_' + Array.from({ length: 20 }, function () { return '0123456789abcdef'.charAt(Math.floor(Math.random() * 16)) }).join('')
        if (!fs.existsSync(path.join(BOOKS_DIR, cand))) bookId = cand
      }
      if (!bookId) { res.writeHead(500); res.end(JSON.stringify({ error: 'id exhausted' })); return }
      writeBookMeta(bookId, { bookId: bookId, baseBookId: bookId, bookTitle: title })
      console.log('[book-create] ' + bookId + ' 《' + title + '》')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, bookId: bookId, bookTitle: title }))
      return

    } else if (url === '/chat-retry') {
      if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
      const msg = chatStore().retryFailedReply(Number(data.replyId))
      if (msg) funnels.signal('retry', Number(data.replyId), msg.timestamp)
      res.writeHead(msg ? 200 : 409, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(msg ? {
        ok: true, timestamp: msg.timestamp, content: msg.content, bookKey: msg.bookKey, replyAnnotations: msg.payload?.replyAnnotations || [],
        ref: msg.selectedText ? { bookId: msg.bookId, bookTitle: msg.bookTitle, chapter: msg.chapter, chapterUid: msg.chapterUid, selectedText: msg.selectedText } : null,
      } : { error: '这条问题已在处理或已完成，无需重复重试。' }))
      return

    } else if (url === '/qq/account/switch') {
      // 换机器人 QQ：先暂停自动发送，再清掉 NapCat“下次自动登录旧账号”，只退出本程序代管的 QQ 进程树。
      // 然后立刻重新启动，让用户在侧栏扫码登录新账号。旧号的登录凭据留在本机，验证失败可据此恢复。
      if (!isExtensionOnly(origin, req)) { res.writeHead(403, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '仅允许 CoRead 扩展访问' })); return }
      if (!qqRuntime || !qqNapcat) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'QQ 服务尚未就绪，请稍后再试' })); return }
      const current = qqRuntime.getStatus()
      if (!current.enabled) { res.writeHead(409, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '请先开启随身共读，再切换机器人账号。' })); return }
      if (swapInFlight) { res.writeHead(409, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '正在切换机器人账号，请稍候。' })); return }
      swapInFlight = true
      let prevQq = String(current.selfId || '')
      let resumeAutoShare = false
      try {
        if (!/^[1-9]\d{4,14}$/.test(prevQq)) {
          try { const before = await qqNapcat.loginStatus(); prevQq = String(before.uin || '') } catch {}
        }
        if (current.autoShareEnabled) {
          const paused = qqRuntime.updateSettings({ autoShareEnabled: false })
          if (!paused.ok) throw new Error(paused.error || '暂停自动发送失败')
          if (qqAutoShare) qqAutoShare.configure(paused.status)
          resumeAutoShare = true
        }
        await qqNapcat.forgetAutoLoginAccount()
        stopQqHost()
        const deadline = Date.now() + 9000
        while (qqHostAlive() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 150))
        if (qqHostAlive()) throw new Error('原机器人 QQ 还没有完全退出')
        qqHostLaunchAt = 0
        ensureQqHost()
        console.log('[qq] 已退出原机器人，等待用新 QQ 扫码登录；自动发送已暂停')
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: true, switching: true, ...qqRuntime.getStatus() }))
      } catch (e) {
        console.log('[qq] 切换机器人账号没有完成：' + ((e && e.message) || e))
        // 没走到“成功启动新登录页”就把自动登录旧号还原；若旧代管已经退出，巡检会把它拉回来。
        try { if (/^[1-9]\d{4,14}$/.test(prevQq)) await qqNapcat.rememberLoginAccount(prevQq) } catch {}
        if (resumeAutoShare) {
          try {
            const resumed = qqRuntime.updateSettings({ autoShareEnabled: true })
            if (resumed.ok && qqAutoShare) qqAutoShare.configure(resumed.status)
          } catch {}
        }
        if (qqRuntime.getStatus().enabled && !qqHostAlive()) { qqHostLaunchAt = 0; ensureQqHost() }
        res.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: '暂时没能切换机器人账号。原账号没有被删除，请稍后再试。' }))
      } finally { swapInFlight = false }
      return

    } else if (url === '/qq/refresh-qr') {
      if (!isExtensionOnly(origin, req)) { res.writeHead(403, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '仅允许 CoRead 扩展访问' })); return }
      const conflict = reconcileQqConflict(false)
      if (conflict.otherOpen) {
        res.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, code: 'OTHER_QQ_OPEN', error: '电脑上还开着另一个 QQ。先退出电脑 QQ，再点重试；手机 QQ 不用退。' }))
        return
      }
      if (conflict.restarted) {
        // 刚才挡住登录的 QQ 已退出，后台已经重新拉起机器人登录页；下一轮状态会给出新二维码。
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: true, starting: true }))
        return
      }
      try {
        if (!qqNapcat) throw new Error('QQ 服务尚未就绪')
        const r = await qqNapcat.refreshQr()
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: true, ...r }))
      } catch (e) {
        res.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 160) }))
      }
      return

    } else if (url === '/qq/config') {
      // 工具箱「QQ」页的开关与高级连接设置：保存后立即启停/重连，不用改文件、不用重启 CoRead。
      if (!isExtensionOnly(origin, req)) { res.writeHead(403, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '仅允许 CoRead 扩展访问' })); return }
      if (!qqRuntime) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'QQ 服务尚未就绪，请稍后再试' })); return }
      const patch = {}
      if (typeof data?.enabled === 'boolean') patch.enabled = data.enabled
      if (typeof data?.wsUrl === 'string') patch.wsUrl = data.wsUrl
      if (data && data.waitSeconds !== undefined) patch.waitSeconds = data.waitSeconds
      // 令牌输入框留空 = 保持原令牌；避免改别的字段时被清空。
      if (typeof data?.accessToken === 'string' && data.accessToken.trim()) patch.accessToken = data.accessToken.trim()
      if (typeof data?.autoShareQq === 'string') patch.autoShareQq = data.autoShareQq
      if (typeof data?.autoShareEnabled === 'boolean') patch.autoShareEnabled = data.autoShareEnabled
      if (typeof data?.autoShareFormat === 'string') patch.autoShareFormat = data.autoShareFormat
      const result = qqRuntime.updateSettings(patch)
      if (result.ok) {
        if (qqAutoShare) qqAutoShare.configure(result.status)
        if (result.status && result.status.enabled) ensureQqHost()
        else if (data && data.enabled === false) stopQqHost()
      }
      res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(result.ok ? { ok: true, ...result.status } : { ok: false, error: result.error, ...(result.status || {}) }))
      return

    } else if (url === '/qq/recipient/search') {
      // 只在当前机器人 QQ 的好友里搜接收账号。结果仅含 QQ、昵称、备注，不把好友的手机号、邮箱等资料交给页面。
      if (!isExtensionOnly(origin, req)) { res.writeHead(403, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '仅允许 CoRead 扩展访问' })); return }
      if (!qqRuntime) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'QQ 服务尚未就绪，请稍后再试' })); return }
      try {
        const found = await qqRuntime.searchFriends(data && data.query)
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: true, ...found }))
      } catch (e) {
        const expose = e && e.expose === true
        if (!expose) console.log('[qq] 搜索接收账号失败：' + ((e && e.message) || e))
        res.writeHead(expose ? 400 : 502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: expose ? e.message : '暂时查不到机器人好友，请确认 QQ 已登录后再试。' }))
      }
      return

    } else if (url === '/qq/recipient') {
      // 已保存接收账号：save 保存并绑定 / use 切换 / remove 移除 / unbind 停止自动发送但保留列表。
      if (!isExtensionOnly(origin, req)) { res.writeHead(403, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '仅允许 CoRead 扩展访问' })); return }
      if (!qqRuntime) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'QQ 服务尚未就绪，请稍后再试' })); return }
      const action = String((data && data.action) || '')
      let result
      try {
        if (action === 'save') result = qqRuntime.saveAutoShareRecipient({ qq: data && data.qq, nickname: data && data.nickname, remark: data && data.remark })
        else if (action === 'use') result = qqRuntime.useAutoShareRecipient(data && data.qq)
        else if (action === 'remove') result = qqRuntime.removeAutoShareRecipient(data && data.qq)
        else if (action === 'unbind') result = qqRuntime.unbindAutoShare()
        else result = { ok: false, error: '不支持的接收账号操作。', status: qqRuntime.getStatus() }
      } catch (e) {
        console.log('[qq] 保存接收账号失败：' + ((e && e.message) || e))
        result = { ok: false, error: '保存接收账号失败，请稍后再试。', status: qqRuntime.getStatus() }
      }
      if (result.ok) {
        if (qqAutoShare) qqAutoShare.configure(result.status)
      }
      res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(result.ok ? { ok: true, ...result.status } : { ok: false, error: result.error, ...(result.status || {}) }))
      return

    } else if (url === '/free-incognito') {
      if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
      const messages = data?.messages
      const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
      if (!Array.isArray(messages) || !messages.length || messages.length % 2 !== 1 ||
          messages.some((m, i) => m?.role !== (i % 2 ? 'assistant' : 'user') || typeof m.content !== 'string' || !m.content.trim())) {
        res.writeHead(400, headers); res.end(JSON.stringify({ error: '无痕对话内容无效。' })); return
      }
      const cfg = resolveApiConfig()
      if (!isConfigured(cfg)) {
        res.writeHead(503, headers); res.end(JSON.stringify({ error: '请先配置对话模型。' })); return
      }
      const controller = new AbortController()
      const abort = () => controller.abort()
      res.once('close', abort)
      try {
        // 无痕对话也属于自由模式（2026-12 用户定调）：和普通自由对话共用 13 个读者入口 + 联网搜索的
        // 读者调查 Agent。前文只用来理解指代；对话本身仍不落库。
        const question = messages.at(-1).content
        const history = recentFreeHistory(messages.slice(0, -1))
        const result = await askReader(question, { history, signal: controller.signal, allowDirect: true, conversational: true, webSearch: true })
        res.writeHead(200, headers)
        res.end(JSON.stringify({ reply: result.answer }))
      } catch {
        if (!res.destroyed) {
          res.writeHead(502, headers)
          res.end(JSON.stringify({ error: '模型未能完成回答，请重试。' }))
        }
      } finally {
        res.off('close', abort)
      }
      return

    } else if (url === '/chat') {
      // 来自侧栏或共读弹窗的用户消息
      const { content: rawContent, bookId, bookTitle, chapter, chapterUid, selectedText, refs } = data
      const content = String(rawContent || '')
      const conversationKey = baseBookId(bookId)
      if (conversationKey === LEGACY_FREE_KEY || String(bookId || '').startsWith('__coread_free_incognito_') ||
          (isFreeKey(conversationKey) && ['/归档', '/自动整理自由对话'].includes(content.trim()))) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: '请从侧栏打开或新建自由对话后发送。' }))
        return
      }
      if (isFreeKey(conversationKey)) {
        const conversation = findConversation(readRegistry(SESSIONS_DIR), conversationKey)
        if (!conversation || conversation.status === 'archived') {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: '这场自由对话已关闭，请打开或新建一场对话。' }))
          return
        }
      }
      if (data.videoRecommendation != null) {
        if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
        const rec = data.videoRecommendation
        const recScope = rec.version === 1 && ['video', 'note'].includes(rec.scope) ? rec.scope : ''
        if (data.guidedReading || !/^video_[A-Za-z0-9_]+$/.test(conversationKey) ||
            !recScope || typeof rec.text !== 'string' || !rec.text.trim() ||
            rec.text.length > MAX_READING_CHARS) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: '视频或笔记推荐需要完整原文，最多 ' + MAX_READING_CHARS + ' 个字符。' }))
          return
        }
      }
      const readingAnchors = ['selection', 'onward'].includes(data.guidedReading?.scope) ? normalizeReadingAnchors(data.guidedReading?.anchors) : []
      // 读者这次的目的（可选）：决定带过/亲读的取舍，不进正文；最多 500 字，首尾空白丢掉。
      const readingIntent = typeof data.guidedReading?.intent === 'string' ? data.guidedReading.intent.trim().slice(0, 500) : ''
      const videoRecommendation = data.videoRecommendation?.version === 1 && ['video', 'note'].includes(data.videoRecommendation.scope)
        ? {
          version: 1, scope: data.videoRecommendation.scope,
          text: data.videoRecommendation.text,
          title: String(data.videoRecommendation.title || bookTitle || '视频').slice(0, 300),
          ...(typeof data.videoRecommendation.intent === 'string' && data.videoRecommendation.intent.trim()
            ? { intent: data.videoRecommendation.intent.trim().slice(0, 500) } : {}),
          ...(typeof data.videoRecommendation.sourceUrl === 'string' && /^https?:\/\//i.test(data.videoRecommendation.sourceUrl)
            ? { sourceUrl: data.videoRecommendation.sourceUrl } : {}),
        } : null
      const guidedReading = data.guidedReading?.version === 1 && typeof data.guidedReading.input === 'string'
        ? { version: 1, input: data.guidedReading.input,
          ...(data.guidedReading.scope === 'onward' && Number.isSafeInteger(data.guidedReading.chapterUidInt)
            ? { chapterUidInt: data.guidedReading.chapterUidInt } : {}),
          ...(['selection', 'chapter', 'article', 'onward', 'video', 'note'].includes(data.guidedReading.scope) ? { scope: data.guidedReading.scope } : {}),
          ...(typeof data.guidedReading.sourceUrl === 'string' && /^https?:\/\//i.test(data.guidedReading.sourceUrl) ? { sourceUrl: data.guidedReading.sourceUrl } : {}),
          /**
           * 视频代读的正文与标题：**必须原样落库**。
           *
          * 视频文字只能在浏览器里取（B 站 / 小红书的站点字幕、抖音的语音转写），agent 读的是
           * 库里这条 payload；这里少写一个字段，agent 那边就是"没有可读正文"。
           * 2026-12 实测踩过：白名单只放 version/input/scope/sourceUrl，scope 也不认
           * video，于是整次代读当场失败，报的却是"请选择正文"（见 guided-reading.js 的
           * resolveReadingSource）。正文按 20 万字兜底，真正的上限由 agent 的
           * MAX_READING_CHARS（8 万）把关，那里报错更清楚，不要在这里静默截断。
           */
          ...(['video', 'note'].includes(data.guidedReading.scope)
            ? { text: String(data.guidedReading.text || '').slice(0, 200000),
              title: String(data.guidedReading.title || '').slice(0, 300) }
            : {}),
          ...(readingIntent ? { intent: readingIntent } : {}),
          // PDF 阅读器送来的覆盖范围（页号 + 页内偏移）：随提问落库，成稿时再由 agent 写进结果。
          ...(readingAnchors.length ? { anchors: readingAnchors } : {}),
        } : null
      let replyAnnotations
      try {
        replyAnnotations = normalizeReplyAnnotations(data.replyAnnotations, { store: chatStore(), conv: bookId ? baseBookId(bookId) : '_common', normalizeConv: baseBookId })
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); return
      }
      if (!String(content || '').trim() && !replyAnnotations.length) { res.writeHead(400); res.end(); return }
      lastChatTimestamp = Math.max(Date.now(), lastChatTimestamp + 1)
      const entry = { role: 'user', content: String(content || ''), timestamp: lastChatTimestamp }
      if (bookId) {
        entry.bookId = bookId
        entry.bookTitle = bookTitle || ''
        entry.chapter = chapter || ''
        entry.chapterUid = chapterUid || ''
        entry.selectedText = selectedText || ''
      }
      // 自由模式手动引用（2026-09）：侧栏窗体携带的引用节点 id 清单，原样落库，
      // agent 收口建边时以它为 cites（是否与语义解析命中合并由 agent 决定）
      if (Array.isArray(refs)) entry.refs = refs
      // 入库为"待处理"（status=pending）：agent 轮询到就回答，答完置 ok、失败置 failed（可重试）。
      // 旧实现是往 chat_input.jsonl 追加一行 + 由 agent 维护游标与指纹台账去重（三套机制）。
      const queued = (() => {
        try {
          const message = {
            conv: bookId ? baseBookId(bookId) : '_common',
            role: 'user', content: entry.content, ts: entry.timestamp, status: 'pending',
            payload: replyAnnotations.length || guidedReading || videoRecommendation ? {
              ...(replyAnnotations.length ? { replyAnnotations } : {}),
              ...(guidedReading ? { guidedReading } : {}),
              ...(videoRecommendation ? { videoRecommendation } : {}),
            } : undefined,
            bookId, bookTitle: bookTitle || '', chapter: chapter || '', chapterUid: chapterUid || '',
            selectedText: selectedText || '', refs: Array.isArray(refs) ? refs : undefined,
          }
          return videoRecommendation || ['video', 'note', 'article'].includes(guidedReading?.scope)
            ? chatStore().queueVideoReading(message)
            : { id: chatStore().insertMessage(message), ts: entry.timestamp, deletedIds: [] }
        } catch (e) { console.log('[chat] 写库失败: ' + e.message); return null }
      })()
      if (!queued?.id) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'CoRead 暂时无法保存消息，请稍后重试。' }))
        return
      }
      // 同一支视频重新发起代读：删掉它的墓碑，否则刚排队的新结果会被当成
      // "删除后迟到的旧结果"直接删掉（见 markDeletedVideo）。
      if (bookId && /^video_/.test(baseBookId(bookId))) deletedVideoKeys.delete(baseBookId(bookId))
      if (isExtensionOnly(origin, req) && conversationKey && !isFreeKey(conversationKey)) {
        funnels.accepted(data.usage, queued, conversationKey)
      }
      if (queued.deletedIds.length) pushSSE('readings-changed', { bookKey: baseBookId(bookId), deletedIds: queued.deletedIds })

      // 自由对话活动登记（2026-11 多对话）：刷新该对话的最近活跃时间，并在它还没有
      // 标题时用首条用户消息兜底起名（不覆盖用户手动改过的标题，见 touchConversation）
      if (isFreeKey(bookId)) {
        try {
          const c = touchConversation(SESSIONS_DIR, bookId, { title: content, now: entry.timestamp })
          if (c) pushSSE('free-conversations-updated', {})
        } catch {}
      }

      // 来自共读弹窗的消息（不是侧栏）：推送用户消息到侧栏 + 显示思考状态。
      // 翻译气泡的「设为引用」走的是 /annotation（setRef: true），不经过这里。
      if (bookId && selectedText && !origin.startsWith('chrome-extension://')) {
        pushSSE('message', {
          role: 'user-popup',
          content: content,
          bookId: bookId,
          bookTitle: bookTitle || '',
          chapter: chapter || '',
          chapterUid: chapterUid || '',
          selectedText: selectedText,
        })
      }

      console.log(`[chat] ${content.slice(0, 50)}`)

      // 返回落库 timestamp：侧栏据此把本地渲染的提问注册为"历史已渲染"（_histKeys），
      // 使面板打开期间的增量历史重拉（回复恢复轮询）不会把用户刚发的提问重复渲染一遍
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, id: queued.id, timestamp: queued.ts }))
      return

    } else if (url === '/session-stop') {
      // 停止当前回答（2026-02 用户定调）。侧栏点「停止」时调用。
      //
      // 为什么只写一个信号文件：agent 在另一个进程里，能让 fetch 中断的 AbortController
      // 是它进程内的对象，这里够不着 —— 只能留信号让它自己看见（它在流式循环与两处闸门读）。
      //
      // 这里**只做入队**，不等 agent 的结果：侧栏的收尾是本地立刻做的（删气泡、清高亮、
      // 回填原文），不等回执，否则 agent 被强杀时按钮会永远卡在「停止」。
      const conv = baseBookId(String((data && data.conv) || ''))
      const targetTs = Number((data && data.targetTs) || 0)
      // 会话 key 形态闸（2026-11 修）：文件名本身是 key 的 sha256 短哈希（见 paths.js
      // sessionStopFile），所以这里挡的是"垃圾 key 落盘"，不是路径穿越。原先只认
      // _common / mia_ / 自由对话三种，于是**微信读书的书 ID 与阅读器的 rd_ 书全被 400 拒掉**
      // —— 表现为"在微读书里点「停止」从来没生效过"：本地气泡先删了、看着像停了，
      // 而 agent 那头还在生成（信号文件压根没写）。这里补齐实际的对话 key 形态。
      const okShape = conv === '_common'
        || /^mia_[0-9a-z]+$/i.test(conv)          // marxists.org 网页阅读源
        || /^[0-9a-f]{16,}$/i.test(conv)          // 微信读书：纯十六进制书 ID
        || /^rd_[0-9a-f]+$/i.test(conv)           // CoRead 自己的阅读器（PDF）
        || /^video_[A-Za-z0-9_]+$/.test(conv)     // 视频代读（video_<bvid>[_pN]）
        || isFreeKey(conv)                        // 自由对话（哨兵 + 多对话）
      if (!conv || !okShape) {
        res.writeHead(400); res.end(JSON.stringify({ error: 'bad conv' })); return
      }
      try {
        fs.mkdirSync(path.dirname(sessionStopFile(conv, targetTs)), { recursive: true })
        fs.writeFileSync(sessionStopFile(conv, targetTs), JSON.stringify({ conv, targetTs, ts: Date.now() }))
      } catch (e) {
        console.log('[session-stop] 写信号失败: ' + e.message)
        res.writeHead(500); res.end(JSON.stringify({ error: e.message })); return
      }
      console.log(`[session-stop] ${conv}（提问 ts=${targetTs}）`)
      // 推给侧栏：侧栏据此做收尾（删提问与半截回答两颗气泡、清命中高亮、回填原文）
      funnels.signal('stopped', targetTs)
      pushSSE('message-stopped', { bookKey: conv, timestamp: targetTs })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return

    } else if (url === '/video-meta') {
      if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
      try {
        const entries = syncVideoMeta(chatStore().db, data?.entries, { onlyMissing: data?.onlyMissing === true })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        const viewed = syncVideoViewed(chatStore().db, data?.viewed)
        res.end(JSON.stringify({ entries, viewed }))
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: error.message }))
      }
      return

    } else if (url === '/video-conversations') {
      // 视频对话删除（POST /video-conversations）——2026-12 用户定调：
      // 删一项 = **连带这场对话里的代读结果一起删**。代读结果就是这场对话里的
      // assistant 消息（payload 带 guidedReading），所以删整个 conv 就够，不用再逐个删。
      // 2026-12-19 起：删除即收口归档——不在这里直接删库，先入队归档指令让 agent 收口成节点
      // （视频不算书：节点恒无书名，与自由对话节点同池）再清栈删消息；见 requestVideoArchive。
      // 这里只认 video_ 开头的 key：这个接口不该成为"删任意书对话"的后门。
      const action = String((data && data.action) || '')
      if (action === 'deep-read') {
        if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
        const key = String(data.key || '')
        if (!/^video_[A-Za-z0-9_]+$/.test(key)) { res.writeHead(400); res.end(JSON.stringify({ error: 'bad key' })); return }
        const ts = Math.max(Date.now(), lastChatTimestamp + 1)
        const queued = !archivingVideoKeys.has(key) && chatStore().queueDeepVideoReading(key, data.recommendationId, ts)
        if (!queued) {
          res.writeHead(409, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: '视频状态已变化，请刷新后查看推荐或代读进度。' }))
          return
        }
        // 当前推荐已经有一份完成的代读：不重复排队，也不广播删除旧稿；把旧结果编号交回侧栏直接打开。
        if (queued.existingId) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, existingId: queued.existingId }))
          return
        }
        lastChatTimestamp = ts
        pushSSE('readings-changed', { bookKey: key, refresh: true, deletedIds: queued.deletedIds })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, questionId: queued.id, timestamp: queued.ts }))
        return
      }
      if (action !== 'delete') { res.writeHead(400); res.end(JSON.stringify({ error: 'unknown action' })); return }
      const key = String((data && data.key) || '')
      if (!/^video_[A-Za-z0-9_]+$/.test(key)) { res.writeHead(400); res.end(JSON.stringify({ error: 'bad key' })); return }
      let deletedIds = []
      let archiving = true
      try { ({ deletedIds } = requestVideoArchive(key)) }
      catch (e) {
        // 入队失败（库写不进去）时退回旧的直接删除：删除是用户的明确动作，不能删不掉
        archiving = false
        console.log(`[video-conversation] 归档请求入队失败，改为直接删除 ${key}: ${e.message}`)
        ;({ deletedIds } = forgetVideoConversation(key))
      }
      console.log(`[video-conversation] delete ${key} → ${archiving ? '归档指令已入队（agent 收口后删除）' : '已直接删除'}`)
      // 列表与可能开着的视频结果页一起收尾：删掉这一项，它的结果页直接退出。
      pushSSE('readings-changed', { bookKey: key, deletedConversation: true, deletedIds })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, archiving }))
      return

    } else if (url === '/free-conversations') {
      // 普通自由对话可新建、改名。
      const action = String((data && data.action) || '')
      if (action === 'create') {
        const { key, conversation } = createConversation(SESSIONS_DIR, { title: String((data && data.title) || '') })
        console.log('[free-conversation] create ' + key)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, key, conversation: decorateConversation(conversation, new Map()) }))
        pushSSE('free-conversations-updated', {})
        return
      }
      if (action === 'rename') {
        const key = String((data && data.key) || '')
        const c = isFreeKey(key) ? renameConversation(SESSIONS_DIR, key, (data && data.title) || '') : null
        if (!c) { res.writeHead(404); res.end(JSON.stringify({ error: 'not found' })); return }
        console.log('[free-conversation] rename ' + key + ' → ' + (c.title || '(空)'))
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, conversation: decorateConversation(c, conversationCounts()) }))
        pushSSE('free-conversations-updated', {})
        return
      }
      if (action === 'delete') {
        const key = String((data && data.key) || '')
        if (isQqConversation(QQ_CONFIG_FILE, key)) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: 'QQ 专用对话不能删除。' }))
          return
        }
        const conversation = isFreeKey(key) && key !== LEGACY_FREE_KEY && findConversation(readRegistry(SESSIONS_DIR), key)
        if (!conversation || conversation.status === 'archived') {
          res.writeHead(404)
          res.end(JSON.stringify({ error: '这场自由对话已关闭。' }))
          return
        }
        const store = chatStore()
        if (store.db.prepare("SELECT 1 FROM messages WHERE conv = ? AND status IN ('pending', 'streaming') LIMIT 1").get(key)) {
          res.writeHead(409)
          res.end(JSON.stringify({ error: '这场对话仍在处理消息，请稍后再删除。' }))
          return
        }
        store.deleteConversation(key)
        dropConversation(SESSIONS_DIR, key)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        pushSSE('free-conversations-updated', {})
        return
      }
      res.writeHead(400); res.end(JSON.stringify({ error: 'unknown action' }))
      return

    } else if (url === '/free-consolidate') {
      // 保留原文的自动整理。自动入口校验闲置时间；用户在清单里明确勾选的 manual 不受 14 天限制。
      // 两边都避免同场对话重复排队。
      const key = String((data && data.key) || '')
      const manual = data && data.manual === true
      // QQ 专用对话永不整理归档（归档 = 删除原文与这场对话），原文必须一直留着。
      if (isQqConversation(QQ_CONFIG_FILE, key)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'QQ 专用对话不参与自动整理。' }))
        return
      }
      const conversation = isFreeKey(key) && key !== LEGACY_FREE_KEY && findConversation(readRegistry(SESSIONS_DIR), key)
      const activity = conversationCounts().get(key)
      const lastAt = activity?.lastAt || 0
      if (!conversation || conversation.status === 'archived' || data.through !== lastAt ||
          lastAt <= (activity?.consolidatedThrough || 0) || (!manual && Date.now() - lastAt < 14 * 86_400_000) ||
          chatStore().db.prepare("SELECT 1 FROM messages WHERE conv = ? AND status = 'pending' LIMIT 1").get(key)) {
        res.writeHead(409); res.end('{}'); return
      }
      const freeConsolidation = { key, through: lastAt }
      const ts = Date.now()
      try {
        chatStore().insertMessage({
          conv: key, role: 'user', content: '/自动整理自由对话', ts, status: 'pending', payload: { freeConsolidation },
        })
      } catch (e) {
        console.log('[free-consolidate] 写库失败: ' + e.message)
        res.writeHead(500); res.end(JSON.stringify({ error: 'store failed' })); return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, timestamp: ts }))
      return

    } else if (url === '/content') {
      // 章节正文缓存
      const { bookId, chapterUid, text, selectedText } = data
      if (!bookId || !chapterUid || !text) {
        console.warn(`[content] 400 missing fields: bookId=${bookId} chapterUid=${chapterUid} textLen=${text?.length}`)
        res.writeHead(400); res.end(); return
      }
      const result = safeWriteContent(bookId, chapterUid, text, selectedText)
      writeBookMeta(bookId, data)
      console.log(`[content] bookId=${bookId} chapterUid=${chapterUid} (${text.length} chars) ${result}`)

    } else if (url === '/debug') {
      const line = JSON.stringify({ ...data, receivedAt: Date.now() })
      fs.appendFileSync(DEBUG_LOG, line + '\n')
      console.log(`[debug] ${data.source || 'unknown'} ${data.stage || ''} ${data.bookTitle || data.bookId || ''}`)

    } else if (url === '/chapter-complete') {
      // 章节结束事件
      const { bookId, chapterUid, chapterTitle, bookTitle } = data
      console.log(`[chapter-complete] 《${bookTitle}》${chapterTitle}`)
      // 更新进度
      const progressFile = path.join(bookDir(bookId), 'progress.json')
      const prev = fs.existsSync(progressFile) ? JSON.parse(fs.readFileSync(progressFile)) : {}
      fs.writeFileSync(progressFile, JSON.stringify({ ...prev, lastChapterUid: chapterUid, updatedAt: Date.now() }))
      const msg = `【章节完成】《${bookTitle}》${chapterTitle} 已读完，请问我这章的 learning。`
      triggerInject(msg)

    } else if (url === '/progress') {
      // 进度同步（来自 weread API 兜底轮询，后期用）
      const { bookId } = data
      if (bookId) {
        const payload = JSON.stringify({ ...data, updatedAt: Date.now() })
        fs.writeFileSync(path.join(bookDir(bookId), 'progress.json'), payload)
        writeBookMeta(bookId, data)
      }

    } else if (url === '/reader-book') {
      // 登记/更新一本阅读器里的书（书库列表的元信息）。原件走 /reader-book-file。
      //
      // 2026-11：这一步同时把书登记到**共读侧**（meta.json），于是「已读过的书籍」
      // 列表里会出现这本 PDF、在阅读器里对它提问也才有归属书。bookId 可选：
      // 老版扩展只发 hash，这里自己拼成 rd_<hash>，语义一致。
      const hash = normalizeReaderHash(data && data.hash) || readerHashOf(data && data.bookId)
      if (!hash) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end('{"ok":false,"error":"bad hash"}')
        return
      }
      const patch = { lastOpenedAt: Date.now() }
      if (data.name !== undefined) patch.name = String(data.name).slice(0, 200)
      if (Number.isFinite(data.pages)) patch.pages = data.pages
      if (Number.isFinite(data.entries)) patch.entries = data.entries
      if (data.page !== undefined) patch.page = data.page
      const meta = writeReaderMeta(hash, patch)
      // 共读侧记录：page/entries 是阅读器专有的，不进 meta.json（那是给共读列表看的）
      registerReaderBook({ bookId: READER_BOOK_PREFIX + hash, name: patch.name !== undefined ? patch.name : (meta.name || '') })
      // hash 回**裸哈希**（不带 rd_）：扩展那边 state.hash 一直就是这个形态，
      // 内部目录名带前缀是实现细节，不该从接口漏出去（回传前缀会与扩展的旧记录对不上）
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, meta: Object.assign({}, meta, { hash }) }))
      return
    } else if (url === '/reader-book-delete') {
      // 从书库删掉一本（连同原件）。
      //
      // 2026-11：**这个入口只清书库侧**——source.pdf 与 reader-meta.json。
      // 同一目录里的 meta.json / chapters / 引用 / 聊天记录是共读侧的东西，一律不动：
      // 书库侧和共读侧是两条独立的线，删原件不等于删掉"读过这本书"的记录
      //（反方向见 /book-delete：那边也绝不碰原件）。不做"是否一并删除"的联动。
      const hash = normalizeReaderHash(data && data.hash)
      if (!hash) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end('{"ok":false,"error":"bad hash"}')
        return
      }
      const dir = readerDir(hash)
      const removedFiles = []
      for (const name of ['source.pdf', 'source.epub', 'source.mobi', READER_META]) {
        try { fs.rmSync(path.join(dir, name), { force: true }); removedFiles.push(name) } catch {}
      }
      // 书库侧两件都清掉了、目录里也没别的东西（没有 meta.json 等共读侧残留）→ 收掉空目录
      let dirRemoved = false
      try {
        if (!fs.readdirSync(dir).length) { fs.rmdirSync(dir); dirRemoved = true }
      } catch {}
      console.log(`[reader] 已从书库删除 ${hash.slice(0, 12)}…（${removedFiles.join(',') || '无文件'}）` +
        '，共读侧记录保留:' + (dirRemoved ? '目录已空' : '有'))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, removedFiles, dirRemoved }))
      return
    } else if (url === '/tool-record') {
      // 翻译记录：扩展每次翻译成功后落一行，「贴回本页译文」据此把气泡还原回原位。
      // 尽力而为的旁路存储，不参与共读的任何链路（不写 inbox、不触发 agent）。
      const pageUrl = String((data && data.url) || '')
      const translation = String((data && data.translation) || '')
      if (!pageUrl || !translation) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'missing url or translation' }))
        return
      }
      const rec = {
        id: 'tr_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        at: Date.now(),
        url: pageUrl.slice(0, 2000),
        pageTitle: String((data && data.pageTitle) || '').slice(0, 300),
        kind: data && data.kind === 'image' ? 'image' : 'text',
        original: String((data && data.original) || '').slice(0, 20000),
        translation: translation.slice(0, 20000),
        pageX: Math.round(Number(data && data.pageX) || 0),
        pageY: Math.round(Number(data && data.pageY) || 0),
        pageW: Math.round(Number(data && data.pageW) || 0),
        pageH: Math.round(Number(data && data.pageH) || 0),
        // overlay 版本号：排查"改了代码但页面里跑的还是旧实例"时一眼能看出来
        overlayV: Math.round(Number(data && data.overlayV) || 0),
        // 是否拿到了 DOM 锚点：页面重排（打开侧栏、拉伸窗口）后能不能自动跟随
        anchored: !!(data && data.anchored),
        anchorReason: String((data && data.anchorReason) || '').slice(0, 20),
        // 滚动链里内层滚动容器的个数：掉到 0 就是"只跟窗口滚动"
        chain: Math.round(Number(data && data.chain) || 0),
        // 画布书：拿到 canvas 比例锚点没有、canvas 是否被按新宽度重绘过
        canvasAnchor: !!(data && data.canvasAnchor),
        canvasChanged: !!(data && data.canvasChanged),
        canvasInfo: (data && data.canvasInfo) ? {
          rect: String(data.canvasInfo.rect || '').slice(0, 20),
          intrinsic: String(data.canvasInfo.intrinsic || '').slice(0, 20),
        } : null,
        // 诊断：这段文字落在哪些 frame 里（每个 { url, has, len }）
        frames: Array.isArray(data && data.frames)
          ? data.frames.slice(0, 6).map((f) => ({
            url: String((f && f.url) || '').slice(0, 110),
            has: !!(f && f.has),
            len: Math.round(Number(f && f.len) || 0),
            shadows: Math.round(Number(f && f.shadows) || 0),
            // 正文不在文字节点里时，这两个是判断"画布书"还是"跨源 iframe"的依据
            canvas: (f && f.canvas) ? {
              n: Math.round(Number(f.canvas.n) || 0),
              maxW: Math.round(Number(f.canvas.maxW) || 0),
              maxH: Math.round(Number(f.canvas.maxH) || 0),
            } : null,
            iframes: Array.isArray(f && f.iframes)
              ? f.iframes.slice(0, 6).map((x) => ({
                src: String((x && x.src) || '').slice(0, 110),
                w: Math.round(Number(x && x.w) || 0),
                h: Math.round(Number(x && x.h) || 0),
                readable: !!(x && x.readable),
              }))
              : [],
          }))
          : [],
      }
      fs.appendFileSync(TOOL_HISTORY, JSON.stringify(rec) + '\n')
      console.log(`[tool-record] ${rec.kind} ${rec.url.slice(0, 70)}`)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, id: rec.id }))
      return

    } else if (url === '/tool-records-clear') {
      // 清除某页的翻译记录（工具箱的「清除本页记录」）
      const target = String((data && data.url) || '')
      if (!target) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'missing url' }))
        return
      }
      const all = readToolRecords()
      const kept = all.filter((r) => r.url !== target)
      writeToolRecords(kept)
      console.log(`[tool-records-clear] removed=${all.length - kept.length}`)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, removed: all.length - kept.length }))
      return

    } else {
      res.writeHead(404); res.end(); return
    }

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  } catch (e) {
    console.error('[error]', e)
    res.writeHead(500)
    res.end(e.message)
  }
})

// ── 内置教程书：随包放在 builtin\，首次启动时放进书库 + 写好开场会话 ──────────
// 为什么放在这里、而不是文件开头：开场会话要写聊天库，而 `_store`（chatStore 的缓存）
// 在文件靠前的位置才初始化 —— 在它之前调会撞 TDZ（实测报 "Cannot access '_store'
// before initialization"，被下面的 try/catch 接住，于是"教程在、会话空"，静默失效）。
// 唯一的时间要求是"开始监听之前跑完"：书库列表一来就要能看到它。
// 开发目录没有 builtin\ 里的 PDF，这里会静默跳过（reason = 'no-builtin'）。
{
  const log = (m) => console.log('[reader] ' + m)
  seedGuideBook({
    builtinDir: BUILTIN_DIR,
    booksDir: BOOKS_DIR,
    readingDir: READING_DIR,
    log,
  })
  try {
    seedGuideConversation({ store: chatStore(), readingDir: READING_DIR, log })
  } catch (e) {
    // 对话库打不开也不能拖垮本机服务：教程照常能读，只是会话是空的
    log(`写教程开场会话失败（不影响启动）：${(e && e.message) || e}`)
  }
}

let qqRuntime = null
let qqNapcat = null
let qqAutoShare = null

// QQ 接入（NapCat 直连）：默认不启用；侧栏「工具箱 → QQ」的开关通过 /qq/config 即时启停，不用重启。
// 任何失败只记日志，不影响 CoRead 主功能。
function startQqService() {
  try {
    qqNapcat = new NapCatClient({ configFile: QQ_NAPCAT_WEBUI_FILE })
    qqRuntime = new QqRuntime({
      configFile: QQ_CONFIG_FILE,
      agentDir: SESSIONS_DIR,
      log: (line) => console.log(line),
      createBridge: (config) => {
        const conversationKey = config.conversationKey
        return new QqBridge({
          config,
          log: (line) => console.log(line),
          // 绑定账号在 QQ 里回复「深读」时，先由自动发送模块排队深度代读，不写进自由对话。
          interceptText: (userId, text, meta) => (qqAutoShare ? qqAutoShare.handleCommand(userId, text, meta) : null),
          // 提交走本机 /chat：与侧栏提问走同一条入库路（时间戳、pending 队列、自由对话登记都不另写一套）。
          submitQuestion: async (text) => {
            const resp = await fetch(`http://127.0.0.1:${PORT}/chat`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ content: text, bookId: conversationKey }),
            })
            const data = await resp.json().catch(() => ({}))
            if (!resp.ok || !data.id) throw new Error(`/chat 返回 HTTP ${resp.status}`)
            return data.id
          },
          // 回答与提问的配对由 chat-store 的 reply_to 保证；这里只按提问编号取最新的一条回答。
          getReply: (questionId) => {
            const reply = chatStore().getReply(questionId)
            return reply ? { content: reply.content, status: reply.status } : null
          },
          // QQ 语音先由 bridge 取回并解成 16 kHz 单声道 PCM；这里沿用现有语音识别设置（本机模型或所选 API）。
          transcribeVoice: (pcm) => transcribeSpeech(pcm),
          // 收到语音时用同一套语音合成设置把回答读成 WAV，再由 bridge 交给 NapCat 发回 QQ 语音。
          synthesizeVoice: (text) => synthesizeSpeech(text),
        })
      },
    })
    const st = qqRuntime.init()
    qqAutoShare = new QqAutoShare({
      stateFile: path.join(qqHostPaths().runtimeDir, 'auto-share-state.json'), exportsDir: EXPORTS_DIR,
      store: chatStore(), getStatus: () => qqRuntime.getStatus(),
      sendFile: (uid, filePath, name) => qqRuntime.sendPrivateFile(uid, filePath, name),
      sendText: (uid, text) => qqRuntime.sendPrivateText(uid, text), log: (line) => console.log(line),
      // 与 /video-conversations 的 deep-read 动作同一队列、同一套时间戳，成功后通知侧栏刷新。
      queueDeepRead: (conv, recommendationId, ts) => chatStore().queueDeepVideoReading(conv, recommendationId, ts),
      nextTimestamp: () => { lastChatTimestamp = Math.max(Date.now(), lastChatTimestamp + 1); return lastChatTimestamp },
      onDeepReadQueued: (queued) => pushSSE('readings-changed', { bookKey: queued.key, refresh: true, deletedIds: queued.deletedIds }),
    })
    qqAutoShare.configure(st)
    qqAutoShare.start()
    if (st && st.enabled) ensureQqHost()
    startQqHostWatchdog()
  } catch (e) {
    console.log(`[qq] 启动失败（不影响 CoRead 其它功能）：${(e && e.message) || e}`)
  }
}

let qqHostLaunchAt = 0
let qqHostWatchdog = null
let qqLoginKeepaliveBusy = false
let qqLoginKeepaliveAt = 0
let swapInFlight = false
let qqBlockedByOtherQq = false
let qqConflictCache = { at: 0, bootPid: -1, other: false }

/**
 * 本机是否另有一个不是 CoRead 拉起的普通 QQ 主进程。
 * NapCat 要接管自己启动的那个 QQ；如果同时开着普通 QQ，它可能抢不到登录服务，UI 会一直停在“离线”。
 * 只数没有 --type= 的主进程，并把 CoRead 代管进程的子进程排除掉；不改动普通 QQ。
 */
function otherQqRunning(fresh = false) {
  if (process.env.COREAD_QQ_DISABLE_HOST === '1') return false
  let bootPid = 0
  try { bootPid = Number(JSON.parse(fs.readFileSync(qqHostPaths().stateFile, 'utf8')).childPid) || 0 } catch {}
  const now = Date.now()
  if (!fresh && qqConflictCache.bootPid === bootPid && now - qqConflictCache.at < 4000) return qqConflictCache.other
  const script = buildOtherQqCheckScript(qqHostPaths().napcatDir, bootPid)
  let other = false
  try {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 3500 })
    if (r.status === 0) other = Math.max(0, parseInt(String(r.stdout || '').trim(), 10) || 0) > 0
  } catch {}
  qqConflictCache = { at: now, bootPid, other }
  return other
}

/**
 * 把“另一个 QQ 占着登录入口”这件事收敛成两个状态：另一个在就停掉自有代管；它退出就自动重新启动。
 * 只发送停止哨兵结束 CoRead 自己拉起的进程树，不关闭用户另外开的普通 QQ。
 */
function reconcileQqConflict(isLogin) {
  if (!qqRuntime || !qqRuntime.getStatus().enabled || isLogin) {
    if (isLogin) qqBlockedByOtherQq = false
    return { otherOpen: false, restarted: false }
  }
  const other = otherQqRunning()
  if (other) {
    if (!qqBlockedByOtherQq) {
      qqBlockedByOtherQq = true
      console.log('[qq] 检测到电脑上另有普通 QQ 在运行，先停下本条机器人的登录组件；普通 QQ 退出后会自动重试')
      stopQqHost()
    }
    return { otherOpen: true, restarted: false }
  }
  if (qqBlockedByOtherQq) {
    qqBlockedByOtherQq = false
    qqHostLaunchAt = 0
    ensureQqHost()
    console.log('[qq] 普通 QQ 已退出，重新启动随身共读的 QQ 登录组件')
    return { otherOpen: false, restarted: true }
  }
  return { otherOpen: false, restarted: false }
}
function qqHostPaths() {
  const napcatDir = path.dirname(path.dirname(QQ_NAPCAT_WEBUI_FILE))
  const runtimeDir = path.join(path.dirname(napcatDir), 'runtime')
  return { napcatDir, runtimeDir, stateFile: path.join(runtimeDir, 'qq-host.json'), stopFile: path.join(runtimeDir, 'qq-stop-request') }
}
function qqHostAlive() {
  return hostStateAlive(qqHostPaths().stateFile)
}
/**
 * 后台拉起隐藏的 NapCat 代管进程。
 * 用当前 CoRead 同一个普通用户直接启动，不走管理员提权：代管进程只需要拉起本用户的 QQ、
 * 读写 data\qq 和 logs。以前绕一层隐藏 PowerShell 的 -Verb RunAs，关闭后再打开时
 * 系统确认框从隐藏窗口弹不出来，启动请求静默失败，界面就永远停在“正在连接”。
 */
function ensureQqHost() {
  if (process.env.COREAD_QQ_DISABLE_HOST === '1') return
  if (qqHostAlive() || Date.now() - qqHostLaunchAt < 12000) return
  if (otherQqRunning()) {
    if (!qqBlockedByOtherQq) console.log('[qq] 电脑上另有普通 QQ 在运行，暂不启动机器人 QQ；退出电脑 QQ 后会自动重试')
    qqBlockedByOtherQq = true
    return
  }
  qqBlockedByOtherQq = false
  qqHostLaunchAt = Date.now()
  const { napcatDir, runtimeDir } = qqHostPaths()
  if (!fs.existsSync(path.join(napcatDir, 'NapCatWinBootMain.exe'))) { console.log('[qq] 未找到内置的 NapCat 协议组件：' + napcatDir); return }
  const host = path.join(__dirname, 'qq-host.js')
  const logFile = path.join(LOGS_DIR, 'qq-host.log')
  try {
    const p = spawn(process.execPath, [host, 'napcatDir=' + napcatDir, 'runtimeDir=' + runtimeDir, 'logFile=' + logFile], { detached: true, stdio: 'ignore', windowsHide: true })
    p.on('error', (e) => { qqHostLaunchAt = 0; console.log('[qq] 启动 NapCat 代管进程失败：' + ((e && e.message) || e)) })
    p.unref()
    console.log('[qq] 已在后台启动 NapCat 代管进程')
  } catch (e) { qqHostLaunchAt = 0; console.log('[qq] 启动 NapCat 代管进程失败：' + e.message) }
}
/** 总开关开着但代管进程不在（启动失败、刚关闭又立刻打开、异常退出）时自动补起来，不等用户再点一次。 */
function startQqHostWatchdog() {
  if (qqHostWatchdog) return
  qqHostWatchdog = setInterval(() => {
    try {
      if (_closing || !qqRuntime) return
      if (!qqRuntime.getStatus().enabled) return
      if (qqBlockedByOtherQq) { reconcileQqConflict(false); return }
      if (!qqHostAlive()) ensureQqHost()
      // 不依赖用户是否打开 QQ 设置页来保存快速登录账号。登录成功后定期读取一次状态，
      // loginStatus() 会把当前 QQ 写入 NapCat 的快速登录账号，避免下次重启又要求扫码。
      if (!qqLoginKeepaliveBusy && Date.now() - qqLoginKeepaliveAt >= 60000 && qqNapcat && qqHostAlive()) {
        qqLoginKeepaliveAt = Date.now()
        qqLoginKeepaliveBusy = true
        void qqNapcat.loginStatus().catch(() => {}).finally(() => { qqLoginKeepaliveBusy = false })
      }
    } catch {}
  }, 5000)
  qqHostWatchdog.unref?.()
}
function stopQqHost() {
  try { fs.writeFileSync(qqHostPaths().stopFile, JSON.stringify({ at: Date.now() })) } catch {}
  qqHostLaunchAt = 0
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`CoRead receiver listening on http://localhost:${PORT}`)
  console.log(layoutSummary())
  console.log(`Annotations: ${ANNOTATIONS_FILE}`)
  console.log(`Books:       ${BOOKS_DIR}`)
  console.log(`Chat DB:     ${CHAT_DB}`)
  startQqService()
})

// ── 优雅退出 ─────────────────────────────────────────────────────────────────
// 以前这里没有任何退出处理：stop.bat / start.bat 都是 taskkill /F 直接杀进程，
// 聊天库从来没有被 close() 过，于是 -wal 一直不清空（见 scripts/chat.db.diag-wal.mjs 的判读）。
// 注意：Windows 上 taskkill /F 属于强杀，进程收不到信号，所以任务管理器里结束进程
// 仍会留下 -wal/-shm —— 那种情况下靠下次连接自动恢复，数据不丢。
let _closing = false
function gracefulExit(signal) {
  if (_closing) return
  _closing = true
  console.log(`\n收到 ${signal}，正在关闭…`)
  if (qqHostWatchdog) { clearInterval(qqHostWatchdog); qqHostWatchdog = null }
  try { if (qqAutoShare) qqAutoShare.stop() } catch {}
  try { if (qqRuntime) qqRuntime.stop() } catch {}
  stopQqHost()
  closeChatStore()
  server.close(() => process.exit(0))
  // 有 SSE 长连接挂着时 close() 的回调可能迟迟不来，兜底 2 秒后强制退出
  setTimeout(() => process.exit(0), 2000).unref()
}
process.on('SIGINT', () => gracefulExit('SIGINT'))
process.on('SIGTERM', () => gracefulExit('SIGTERM'))
