#!/usr/bin/env node
import { readerFormat, READER_MIME } from '../extension/reader-format.js'
import { validOnwardHandoff } from '../extension/onward-handoff-model.js'
/**
 * CoRead 本地接收端
 * 监听来自 Chrome 扩展的标注、正文、章节事件，写入本地文件。
 * 启动：node receiver/index.js
 */

import http from 'http'
import { randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import fs from 'fs'
import path from 'path'
import { execSync } from 'child_process'
import { fileURLToPath } from 'url'
import desktopPackage from './package.json' with { type: 'json' }
import { GRAPH_FILE, readGraphFile, buildDemoGraph } from './graph-data.js'  // AI-020：会意图图数据
import {
  writeApiConfig, validateApiConfigInput, resolveApiConfig, isConfigured,
  writeVisionConfig, validateVisionConfigInput, resolveVisionConfig,
  writeTtsConfig, validateTtsConfigInput, resolveTtsConfig,
} from '../agent/lib/api-config.js'  // 模型 API 配置（侧栏「⋯」入口的读写端）
import { completionOnce } from '../agent/lib/llm-api.js'
import { readRules, writeRules, MAX_RULES, handleCommand as handleAgreement, isLegacyProse } from '../agent/lib/agreement.js'
import { localEmbeddingStatus } from '../agent/lib/local-embedding.js'
import { MAX_CANDIDATES } from '../agent/lib/graph-vector-search.js'
// 自由模式多对话（2026-11 用户定调）：对话注册表（新建 / 列表 / 重命名 / 删除 + 消息计数）。
// agent 在归档时写同一份注册表（留墓碑记录），两边都用同一个 lib 保证读写口径一致。
import {
  isFreeKey, readRegistry, createConversation, ensureLegacyConversation,
  renameConversation, dropConversation, deleteConversationMessages, touchConversation,
  activeConversations, archivedConversations, findConversation, freeConversationFile,
} from '../agent/lib/free-conversation.js'
// 存档整文件重写一律原子替换（2026-09-30）：agent 每 300ms 轮询读 chat_input/annotations，
// 原地 writeFileSync 的"先截断再写"空窗会让它读到 0 行 → 游标归零 → 全量重放（2026-09-28 实例）
import { writeFileAtomic } from '../agent/lib/atomic-write.js'
// 聊天存储（2026-10-02 方案 B）：消息改存 SQLite（agent 与 receiver 共用同一个库，
// WAL 下可同时读写）。旧 chat_input/chat_output.jsonl 迁移后只作备份，不再读写。
import { openChatStore, visibleHistoryRows } from '../agent/lib/chat-store.js'
import {
  MAX_SPEECH_BYTES, speechStatus, startSpeechDownload, transcribeSpeech, removeLocalSpeechModel,
  setSpeechProvider, setTtsVoice, streamSpeech, synthesizeSpeech,
} from '../agent/lib/local-speech.js'
import { readVideoTranscript, saveVideoTranscript } from '../agent/lib/video-transcripts.js'
import { normalizeReplyAnnotations } from '../agent/lib/reply-annotations.js'
import { getReadingDocument, changeReadingNote, listReadingSummaries, manageReading, readingConversationAnnotation } from '../agent/lib/guided-reading-document.js'
import { normalizeReadingAnchors } from '../extension/guided-reading-model.js'
import { syncVideoMeta, syncVideoViewed } from '../agent/lib/video-meta.js'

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
  sessionStopFile, EXTENSION_ID_FILE, isExtensionId, BUILTIN_DIR, READING_DIR, AGREEMENT_FILE,
} from '../agent/lib/paths.js'
// 内置教程书：随包放在 builtin\，第一次启动时拷进书库（2026-10-21，规矩见该文件头部）
import { seedGuideBook, seedGuideConversation } from './guide-book.js'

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
          try { pushSSE('message', JSON.parse(line)) } catch {}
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
    || isPageSourceOrigin(origin)
    || String(origin || '').startsWith('chrome-extension://')) return true
  // 无 Origin：仅放行扩展页/内容脚本发起的浏览器请求指纹
  if (!origin) {
    const mode = req.headers['sec-fetch-mode'] || ''
    const dest = req.headers['sec-fetch-dest'] || ''
    return mode === 'cors' && dest === 'empty'
  }
  return false
}

// 比 originAllowed 更严：只认扩展页（或本机进程）。用于 /api-config —— 该接口会明文
// 返回 API Key，不能像 /history 那样连 weread.qq.com 和网页阅读源一起放行
//（密钥不该流给页面脚本）。判定分两层：
//   1. Host 必须是回环地址：挡 DNS rebinding（攻击者域名解析到 127.0.0.1 时浏览器视为
//      同源、请求不带 Origin，响应会被其页面读到）。
//   2. Origin 为空（扩展页经 host_permissions 绕过 CORS 时实测不带 Origin，见上方注释；
//      也可能是 curl 等本机进程——本机进程本就能直接读配置文件，不算额外泄露）
//      或显式是 chrome-extension://。带页面 Origin 的请求一律拒绝。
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
      "SELECT conv, role, COUNT(*) AS n, MAX(ts) AS lastAt FROM messages GROUP BY conv, role",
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
  }
}

/** 读注册表（顺带把历史遗留的默认对话补登记）。返回 { conversations, counts } */
function conversationsSnapshot() {
  ensureLegacyConversation(SESSIONS_DIR)
  return { registry: readRegistry(SESSIONS_DIR), counts: conversationCounts() }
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
    throw new Error('模型 API 未配置：请在侧栏右上角「⋯ → 模型 API 配置」里填写 API 地址与 Key')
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

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || ''
  res.setHeader('Access-Control-Allow-Origin', origin || '*')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')

  // OPTIONS 预检直接放行
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.writeHead(204); res.end(); return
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

  if (['/speech/status', '/speech/download', '/speech/provider', '/speech/tts-voice', '/speech/transcribe', '/speech/remove'].includes(req.url)) {
    const method = req.url === '/speech/status' ? 'GET' : 'POST'
    if (!isExtensionOnly(origin, req) || req.method !== method) {
      res.writeHead(403); res.end('{}'); return
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    try {
      let result
      if (req.url === '/speech/transcribe') {
        result = await transcribeSpeech(await readRawBody(req, MAX_SPEECH_BYTES))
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
        if (req.url === '/speech/tts-voice') {
          const { voice } = JSON.parse(await readRawBody(req, 8192))
          await setTtsVoice(voice)
        }
        result = await speechStatus()
      }
      res.end(JSON.stringify(result))
    } catch (error) {
      res.statusCode = 400
      res.end(JSON.stringify({ error: error.code === 'TOO_LARGE' ? '音频超过 30 分钟。' : error.message }))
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
    res.end(JSON.stringify({ ok: true, t: Date.now(), desktopVersion: desktopPackage.version, replyAnnotationsVersion: 2, guidedReadingVersion: 1, onwardReadingVersion: 1, noteReadingVersion: 1 }))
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

  // 模型 API 配置（GET /api-config）——侧栏「⋯ → 模型 API 配置」弹窗的数据源。
  // 返回生效配置（插件文件 > .env，见 agent/lib/api-config.js）。**明文返回 apiKey**：
  // 本机单用户工具，弹窗要用它预填输入框（"给一个 edit" 直接改），因此这里比
  // /history 更严 —— 只认扩展页，weread 页面源与任意网页一律 403（见 isExtensionOnly）。
  if (req.method === 'GET' && req.url.split('?')[0] === '/api-config') {
    if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
    const cfg = resolveApiConfig()
    const vision = resolveVisionConfig()
    const tts = resolveTtsConfig()
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      apiBase: cfg.apiBase,
      apiKey: cfg.apiKey,
      model: cfg.model,
      configured: isConfigured(cfg),
      source: cfg.source,
      // 翻译 / 识图模型（2026-12）：custom 是用户自己填的覆盖项，effective 是
      // 与对话模型合并后的生效值（空项沿用对话模型）。两套都给，面板才能既显示
      // 「我填了什么」又显示「实际会打到哪里」。
      vision: {
        custom: { apiBase: vision.visionBase, apiKey: vision.visionKey, model: vision.visionModel },
        effective: vision.effective,
        configured: vision.configured,
      },
      tts: {
        custom: { apiBase: tts.ttsBase, apiKey: tts.ttsKey, model: tts.ttsModel },
        effective: tts.effective,
        configured: tts.configured,
      },
    }))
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

  if (req.method === 'GET' && req.url.split('?')[0] === '/local-embedding-status') {
    if (!isExtensionOnly(origin, req)) { res.writeHead(403); res.end('{}'); return }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ ...localEmbeddingStatus(), maxCandidates: MAX_CANDIDATES }))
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
        "SELECT conv, book_title, MAX(ts) AS lastAt, COUNT(*) AS n FROM messages WHERE role = 'user' AND conv GLOB 'video_*' GROUP BY conv ORDER BY lastAt DESC",
      ).all()
      const latest = store.db.prepare(
        "SELECT id, ts, payload FROM messages WHERE conv = ? AND role = 'assistant' AND status = 'ok' AND payload LIKE '%\"guidedReading\"%' ORDER BY id DESC LIMIT 1",
      )
      // 最近一次失败（2026-12 用户实报"这一项点不开"）。一场视频代读可能从头到尾一次都没成功
      //（代读在分段那一步被拒，见 agent/lib/guided-reading.js 的 deliveryError），这时列表行
      // 必须自己说出"失败了"——否则它和成功的行长得一模一样，点下去又没有结果可开，
      // 用户的判断只能是"界面坏了"。
      const lastFail = store.db.prepare(
        "SELECT ts, error, content FROM messages WHERE conv = ? AND role = 'assistant' AND status = 'failed' ORDER BY id DESC LIMIT 1",
      )
      // 还在跑：这场对话里有 status=pending 的消息（agent 处理完才会置 ok/failed）。
      // 侧栏靠它显示「正在代读…」，并在面板重开、切标签页之后仍然看得到进度——
      // 这是服务端事实，不依赖侧栏内存（2026-12 用户实报"过一会儿就不知道有没有在工作"）。
      const pendingStmt = store.db.prepare(
        "SELECT COUNT(*) AS n, MIN(ts) AS since FROM messages WHERE conv = ? AND role = 'user' AND status = 'pending' AND json_extract(payload, '$.guidedReading.scope') IN ('video', 'note', 'article')",
      )
      for (const r of rows) {
        const pend = pendingStmt.get(r.conv) || {}
        const hit = Number(pend.n) > 0 ? null : latest.get(r.conv) || null
        let meta = {}
        try { meta = hit ? (JSON.parse(hit.payload || '{}').guidedReading || {}) : {} } catch {}
        const progress = readingProgress.get(r.conv)
        // 三种状态互斥，列表只能处在其中一种：
        //   · 有 hit   → 点开的是最近一次成功的结果（正在跑的话侧栏会另说"打开的是上一次的"）
        //   · 在跑     → 运行态（pending），等它跑完
        //   · 都没有   → 这次列表项的"失败"：一次成功的结果都没有。只有这种才带 failed，
        //               免得"以前成功过、这次失败"也被标成失败（那样点开明明是有内容的）。
        const fail = !hit && !(Number(pend.n) > 0) ? (lastFail.get(r.conv) || null) : null
        videos.push({
          key: r.conv,
          title: String(r.book_title || meta.title || '视频代读'),
          count: Number(r.n) || 0,
          updatedAt: Number((hit && hit.ts) || r.lastAt) || 0,
          latestId: (hit && Number(hit.id)) || 0,
          chars: Number(meta.chars) || 0,
          url: String(meta.url || ''),
          pending: Number(pend.n) > 0,
          pendingSince: Number(pend.since) || 0,
          // 逐段进度（可能为空：还在分段、或旧主程序没有这个通道）。只在 pending 时有用。
          progress: Number(pend.n) > 0 && progress && (!progress.turnTs || progress.turnTs === Number(pend.since)) ? progress : null,
          // 失败态（只在"没有结果可开"时给）：文案来自那条 failed 消息的 error，去掉开头的 ⚠️
          //（侧栏 toast 自己会加语气，符号留给气泡用）。
          ...(fail ? {
            failed: true,
            lastError: String(fail.error || fail.content || '').replace(/^⚠️\s*/, '').slice(0, 200),
            failedAt: Number(fail.ts) || 0,
          } : {}),
        })
      }
    } catch (e) { videos = [] }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ videos }))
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

    } else if (url === '/api-config') {
      // 保存模型 API 配置（侧栏「⋯ → 模型 API 配置」保存按钮）。写入 agent/api-config.json，
      // agent 每次调用 LLM 前重读该文件 —— 保存后立即生效，不需要重启 agent。
      // 与 GET 同样只认扩展页：不能让页面脚本改写用户的密钥/把请求导向别处。
      if (!isExtensionOnly(origin, req)) {
        res.writeHead(403); res.end(JSON.stringify({ ok: false, error: 'forbidden' })); return
      }
      const v = validateApiConfigInput(data)
      if (!v.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: v.error }))
        return
      }
      try {
        writeApiConfig(v.value)
      } catch (e) {
        console.error('[api-config] 写入失败：', e.message)
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: '写入配置失败：' + e.message }))
        return
      }
      // 日志只记地址与模型，绝不打印 key
      console.log(`[api-config] 已更新 base=${v.value.apiBase} model=${v.value.model}`)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: true, apiBase: v.value.apiBase, model: v.value.model, configured: true, source: 'plugin',
      }))
      return

    } else if (url === '/api-config/vision') {
      // 保存「翻译与识图」模型配置（模型 API 配置里的同名页签）。
      // 与 /api-config 同一份文件、同样只认扩展页；三项都可留空 = 沿用对话模型。
      if (!isExtensionOnly(origin, req)) {
        res.writeHead(403); res.end(JSON.stringify({ ok: false, error: 'forbidden' })); return
      }
      const v = validateVisionConfigInput(data)
      if (!v.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: v.error }))
        return
      }
      try {
        writeVisionConfig(v.value)
      } catch (e) {
        console.error('[api-config] 翻译与识图配置写入失败：', e.message)
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: '写入配置失败：' + e.message }))
        return
      }
      console.log(`[api-config] 已更新翻译与识图 base=${v.value.visionBase || '沿用对话模型'} model=${v.value.visionModel || '沿用对话模型'}`)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, vision: {
        custom: { apiBase: v.value.visionBase, apiKey: v.value.visionKey, model: v.value.visionModel },
      } }))
      return

    } else if (url === '/api-config/tts') {
      if (!isExtensionOnly(origin, req)) {
        res.writeHead(403); res.end(JSON.stringify({ ok: false, error: 'forbidden' })); return
      }
      const v = validateTtsConfigInput(data)
      if (!v.ok) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: v.error })); return }
      try { writeTtsConfig(v.value) } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '写入配置失败：' + e.message })); return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, tts: { custom: { apiBase: v.value.ttsBase, apiKey: v.value.ttsKey, model: v.value.ttsModel } } }))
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
      res.writeHead(msg ? 200 : 409, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(msg ? {
        ok: true, timestamp: msg.timestamp, content: msg.content, bookKey: msg.bookKey, replyAnnotations: msg.payload?.replyAnnotations || [],
        ref: msg.selectedText ? { bookId: msg.bookId, bookTitle: msg.bookTitle, chapter: msg.chapter, chapterUid: msg.chapterUid, selectedText: msg.selectedText } : null,
      } : { error: '这条问题已在处理或已完成，无需重复重试。' }))
      return

    } else if (url === '/chat') {
      // 来自侧栏或共读弹窗的用户消息
      const { content: rawContent, bookId, bookTitle, chapter, chapterUid, selectedText, refs } = data
      const content = String(rawContent || '')
      const readingAnchors = ['selection', 'onward'].includes(data.guidedReading?.scope) ? normalizeReadingAnchors(data.guidedReading?.anchors) : []
      // 读者这次的目的（可选）：决定带过/亲读的取舍，不进正文；最多 500 字，首尾空白丢掉。
      const readingIntent = typeof data.guidedReading?.intent === 'string' ? data.guidedReading.intent.trim().slice(0, 500) : ''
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
            payload: replyAnnotations.length || guidedReading ? {
              ...(replyAnnotations.length ? { replyAnnotations } : {}),
              ...(guidedReading ? { guidedReading } : {}),
            } : undefined,
            bookId, bookTitle: bookTitle || '', chapter: chapter || '', chapterUid: chapterUid || '',
            selectedText: selectedText || '', refs: Array.isArray(refs) ? refs : undefined,
          }
          return ['video', 'note', 'article'].includes(guidedReading?.scope)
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
      // 这里只认 video_ 开头的 key：这个接口不该成为"删任意书对话"的后门。
      const action = String((data && data.action) || '')
      if (action !== 'delete') { res.writeHead(400); res.end(JSON.stringify({ error: 'unknown action' })); return }
      const key = String((data && data.key) || '')
      if (!/^video_[A-Za-z0-9_]+$/.test(key)) { res.writeHead(400); res.end(JSON.stringify({ error: 'bad key' })); return }
      const removed = (() => { try { return chatStore().deleteConversation(key) } catch { return { messages: 0, events: 0 } } })()
      // conversations 表里那行（如果建过）一并清掉：列表读的是消息，但墓碑留着会让
      // 以后"按对话查历史"翻出空壳。
      try { chatStore().db.prepare('DELETE FROM conversations WHERE key = ?').run(key) } catch {}
      // 删除时这一轮可能还在跑：记墓碑挡住迟到的结果，并把逐段进度清掉（见 markDeletedVideo）
      markDeletedVideo(key)
      readingProgress.delete(key)
      console.log(`[video-conversation] delete ${key}（消息 ×${removed.messages} 事件 ×${removed.events}）`)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, removed: { messages: removed.messages, events: removed.events } }))
      return

    } else if (url === '/free-conversations') {
      // 自由对话增删改（POST /free-conversations）——2026-11 用户定调。action：
      //   create → 新建一场空对话（返回 key，侧栏切过去并清空消息区）
      //   rename → 改标题（title 空串 = 回到"新对话"）
      //   delete → 彻底删除（含消息；用于清理不想要的空对话/测试残留）
      // 归档走的是 /free-archive（要交给 agent 做记忆与收口，不能只改注册表）。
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
        if (!isFreeKey(key)) { res.writeHead(400); res.end(JSON.stringify({ error: 'bad key' })); return }
        const removed = (() => { try { return chatStore().deleteConversation(key) } catch { return { messages: 0, events: 0 } } })()
        const dropped = dropConversation(SESSIONS_DIR, key)
        console.log(`[free-conversation] delete ${key}（消息 ×${removed.messages} 事件 ×${removed.events}）`)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: dropped, removed: { input: removed.messages, output: removed.events } }))
        pushSSE('free-conversations-updated', {})
        return
      }
      res.writeHead(400); res.end(JSON.stringify({ error: 'unknown action' }))
      return

    } else if (url === '/free-archive') {
      // 归档一场自由对话（POST /free-archive）——2026-11 用户定调。
      // 归档要动的东西（记忆合并、收口固化、清栈清消息）都在 agent 侧，这里只把
      // 请求入队（content='/归档' + payload.archive 勾选项），agent 轮询到就执行；
      // 结果以 role=system 入库 → SSE 回侧栏（toast + 系统气泡）。
      const key = String((data && data.key) || '')
      if (!isFreeKey(key)) { res.writeHead(400); res.end(JSON.stringify({ error: 'bad key' })); return }
      const archive = { key, memory: !!(data && data.memory), graph: !!(data && data.graph) }
      const ts = Date.now()
      try {
        chatStore().insertMessage({
          conv: baseBookId(key), role: 'user', content: '/归档', ts, status: 'pending', payload: { archive },
        })
      } catch (e) {
        console.log('[free-archive] 写库失败: ' + e.message)
        res.writeHead(500); res.end(JSON.stringify({ error: 'store failed' })); return
      }
      console.log(`[free-archive] ${key} memory=${archive.memory} graph=${archive.graph}`)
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

server.listen(PORT, '127.0.0.1', () => {
  console.log(`CoRead receiver listening on http://localhost:${PORT}`)
  console.log(layoutSummary())
  console.log(`Annotations: ${ANNOTATIONS_FILE}`)
  console.log(`Books:       ${BOOKS_DIR}`)
  console.log(`Chat DB:     ${CHAT_DB}`)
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
  closeChatStore()
  server.close(() => process.exit(0))
  // 有 SSE 长连接挂着时 close() 的回调可能迟迟不来，兜底 2 秒后强制退出
  setTimeout(() => process.exit(0), 2000).unref()
}
process.on('SIGINT', () => gracefulExit('SIGINT'))
process.on('SIGTERM', () => gracefulExit('SIGTERM'))
