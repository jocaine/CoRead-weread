/**
 * QQ 接入（NapCat 直连版，2026-12-18 第一版）
 *
 * 目标：本机用 NapCat 登录专用 QQ，CoRead 自己当 OneBot v11 客户端，通过 NapCat 的
 * 「正向 WebSocket」收发私聊。不再需要 AstrBot：CoRead 已有 Node 运行时，只多这一个模块。
 *
 * 第一版的边界：
 *   - 只收私聊：纯文本直接提交；语音先经 NapCat 转成 WAV，解成 PCM 后走 CoRead 的语音识别再提交。
 *     群聊、图片等仍一律不送进 CoRead。
 *   - 每条消息按提问编号（/chat 返回的 id）取回对应回答，再让 NapCat 发回同一个 QQ；
 *     多条同时提问时不会把回答发错人。
 *   - QQ 专用对话在「自由对话」注册表里自动建一场，标题「QQ」；它就是普通的自由对话，
 *     不参与会话流水账/自动记忆固化。它的 key 保存在 data/config/qq.json 的 conversationKey。
 *   - 配置只在 receiver 启动时读一次；改完配置要重启 CoRead。
 *
 * 这个文件只做 QQ 收发与配对，不直接开 HTTP 端口；提交与取回答由 receiver/index.js
 * 注入进来，测试时可换成假的实现。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeFileAtomic } from '../agent/lib/atomic-write.js'
import { isFreeKey, readRegistry, createConversation, findConversation } from '../agent/lib/free-conversation.js'
import { decodeWavToPcm, speechTextFromMarkdown, splitReplySpeechChunks } from './qq-voice.js'
import { qqFaceName } from './qq-face-names.js'

export const DEFAULT_WS_URL = 'ws://127.0.0.1:3001'
export const DEFAULT_WAIT_SECONDS = 300
export const DEFAULT_POLL_INTERVAL_MS = 800
export const DEFAULT_ACTION_TIMEOUT_MS = 15000
export const QQ_TEXT_CHUNK_CHARS = 3000
export const MAX_SAVED_QQ_RECIPIENTS = 50
const QQ_NUMBER_RE = /^[1-9]\d{4,14}$/
const DEFAULT_RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000, 30000]
const MAX_SEEN_MESSAGE_IDS = 1000
const MAX_VOICE_WAV_BYTES = 32 * 1024 * 1024
const MAX_QUOTED_CHARS = 4000

/** QQ 号只收 5～15 位、首位不为 0 的数字；不合法的值一律当作没填。 */
function normalizeQqNumber(value) {
  const s = String(value == null ? '' : value).trim()
  return QQ_NUMBER_RE.test(s) ? s : ''
}

/** 昵称、备注来自 QQ，进配置或回给页面前去掉控制字符并限长，避免把奇怪内容带进日志和界面。 */
function cleanQqLabel(value, max = 80) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

function cleanQqTimestamp(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/** 已保存接收账号：只留 QQ、昵称、备注和两个时间，旧版仅有一个 QQ 号时补成名字为空的条目。 */
function normalizeSavedRecipients(raw, activeQq = '') {
  const out = []
  const seen = new Set()
  for (const item of Array.isArray(raw) ? raw : []) {
    const source = item && typeof item === 'object' && !Array.isArray(item) ? item : { qq: item }
    const qq = normalizeQqNumber(source.qq == null ? source.user_id : source.qq)
    if (!qq || seen.has(qq)) continue
    seen.add(qq)
    out.push({
      qq,
      nickname: cleanQqLabel(source.nickname),
      remark: cleanQqLabel(source.remark),
      savedAt: cleanQqTimestamp(source.savedAt),
      verifiedAt: cleanQqTimestamp(source.verifiedAt),
    })
    if (out.length >= MAX_SAVED_QQ_RECIPIENTS) break
  }
  if (activeQq && !seen.has(activeQq)) out.unshift({ qq: activeQq, nickname: '', remark: '', savedAt: 0, verifiedAt: 0 })
  return out.slice(0, MAX_SAVED_QQ_RECIPIENTS)
}

export function defaultQqConfig() {
  return {
    enabled: false,
    wsUrl: DEFAULT_WS_URL,
    accessToken: '',
    conversationKey: '',
    waitSeconds: DEFAULT_WAIT_SECONDS,
    autoShareEnabled: false,
    autoShareQq: '',
    autoShareFormat: 'pdf',
    autoShareRecipients: [],
  }
}

/** 把用户手写的 JSON 规整成程序认识的样子；不认识的字段丢掉，非法数值回到默认。 */
export function normalizeQqConfig(raw) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const wsUrl = typeof r.wsUrl === 'string' && r.wsUrl.trim() ? r.wsUrl.trim() : DEFAULT_WS_URL
  const accessToken = typeof r.accessToken === 'string' ? r.accessToken : ''
  const conversationKey = typeof r.conversationKey === 'string' ? r.conversationKey.trim() : ''
  const n = Number(r.waitSeconds)
  const waitSeconds = Number.isFinite(n) ? Math.min(1800, Math.max(30, Math.round(n))) : DEFAULT_WAIT_SECONDS
  const autoShareQq = normalizeQqNumber(r.autoShareQq)
  const autoShareEnabled = r.autoShareEnabled === true && !!autoShareQq
  const autoShareFormat = r.autoShareFormat === 'html' ? 'html' : 'pdf'
  const autoShareRecipients = normalizeSavedRecipients(r.autoShareRecipients, autoShareQq)
  return { enabled: r.enabled === true, wsUrl, accessToken, conversationKey, waitSeconds, autoShareEnabled, autoShareQq, autoShareFormat, autoShareRecipients }
}

/**
 * 读配置；文件不存在时生成一份默认（未启用）的模板并返回它。
 * 文件存在但坏了时返回 error 且**不覆盖**原文件——让用户自己看清哪里写错了。
 */
export function loadOrCreateQqConfig(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      const config = defaultQqConfig()
      try { fs.mkdirSync(path.dirname(file), { recursive: true }) } catch {}
      if (!writeFileAtomic(file, JSON.stringify(config, null, 2) + '\n')) {
        return { config, created: false, error: '默认配置写入失败' }
      }
      return { config, created: true, error: null }
    }
    return { config: defaultQqConfig(), created: false, error: '读取失败：' + ((e && e.message) || e) }
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch (e) {
    return { config: defaultQqConfig(), created: false, error: 'JSON 格式不对：' + ((e && e.message) || e) }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { config: defaultQqConfig(), created: false, error: '配置最外层必须是一个对象' }
  }
  return { config: normalizeQqConfig(raw), created: false, error: null }
}

/** 把规整好的配置写回文件（原子替换）；返回是否成功。 */
export function saveQqConfig(file, config) {
  const normalized = normalizeQqConfig(config)
  try { fs.mkdirSync(path.dirname(file), { recursive: true }) } catch {}
  return writeFileAtomic(file, JSON.stringify(normalized, null, 2) + '\n')
}

/** 生成真正用于连接的地址：令牌走查询参数，不放进日志。只允许连本机，避免把令牌发给外部。 */
export function qqWebSocketUrl(wsUrl, accessToken = '') {
  let url
  try { url = new URL(String(wsUrl || '').trim()) } catch { throw new Error('wsUrl 不是有效的地址') }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') throw new Error('wsUrl 必须以 ws:// 或 wss:// 开头')
  const host = url.hostname.toLowerCase()
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) throw new Error('wsUrl 只能指向本机（127.0.0.1 / localhost / ::1）')
  const token = String(accessToken || '')
  if (token) url.searchParams.set('access_token', token)
  else url.searchParams.delete('access_token')
  return url.toString()
}

/** 给日志看的地址：去掉查询参数，令牌不落日志。 */
export function publicWsLabel(wsUrl) {
  try {
    const u = new URL(String(wsUrl || '').trim())
    return u.protocol + '//' + u.host + u.pathname
  } catch { return '(无效地址)' }
}

/**
 * 确保 QQ 有一场自己的自由对话（标题默认「QQ」），并把它记进配置文件。
 * 已经指定过且仍在注册表里、未归档 → 原样使用；否则新建一场并写回 conversationKey。
 */
export function ensureQqConversation({ agentDir, configFile, config, title = 'QQ', now = Date.now() }) {
  const registry = readRegistry(agentDir)
  const wanted = String(config.conversationKey || '').trim()
  if (wanted && isFreeKey(wanted)) {
    const found = findConversation(registry, wanted)
    if (found && found.status !== 'archived') return { key: wanted, config }
  }
  const { key } = createConversation(agentDir, { title, now })
  const next = { ...config, conversationKey: key }
  if (!writeFileAtomic(configFile, JSON.stringify(next, null, 2) + '\n')) {
    throw new Error('无法把 QQ 专用对话的标识保存到配置文件')
  }
  return { key, config: next }
}

/**
 * 只看一条 OneBot 11 事件里的私聊内容：纯文本（含 QQ 小黄脸 emoji 段），或单独一条语音。
 * 返回 { kind:'text', text, userId } / { kind:'voice', userId, file } /
 *      { kind:'unsupported', reason } / { kind:'ignore' }。
 * 群聊、自己发的、空消息都归 ignore；图片等非文字段混进文字，或语音和别的内容混在一条里，
 * 整条当不支持，不截一半送进去。face 段只有数字 id，要先翻成 [微笑] 这类中文名再交给模型。
 */
export function extractIncomingMessage(event) {
  if (!event || typeof event !== 'object') return { kind: 'ignore' }
  if (event.post_type !== 'message' || event.message_type !== 'private') return { kind: 'ignore' }
  if (event.user_id == null) return { kind: 'ignore' }
  if (event.self_id != null && String(event.self_id) === String(event.user_id)) return { kind: 'ignore' }
  const userId = event.user_id
  const message = event.message
  if (Array.isArray(message)) {
    // QQ 的「引用回复」会在正文前多一个 reply 段，里面只有被引用消息的编号。
    // 它不是图片或附件：抽出来当定位信息，剩下的文字/语音照常识别，别把整条引用消息判成不支持。
    let replyId = ''
    const body = []
    for (const seg of message) {
      if (seg && seg.type === 'reply') {
        const id = seg.data && typeof seg.data === 'object' ? (seg.data.id != null ? seg.data.id : seg.data.message_id) : null
        if (id != null && String(id).trim()) replyId = String(id).trim()
        continue
      }
      body.push(seg)
    }
    const withReply = (value) => (replyId ? { ...value, replyId } : value)
    if (body.length === 1 && body[0] && body[0].type === 'record') {
      const data = body[0].data && typeof body[0].data === 'object' ? body[0].data : {}
      const raw = data.file != null ? data.file : data.file_id
      return withReply({ kind: 'voice', userId, file: raw == null ? '' : String(raw).trim() })
    }
    let text = ''
    for (const seg of body) {
      if (!seg) return { kind: 'unsupported', reason: 'unknown' }
      const data = seg.data && typeof seg.data === 'object' ? seg.data : {}
      if (seg.type === 'text') {
        text += String(data.text != null ? data.text : '')
        continue
      }
      if (seg.type === 'face') {
        const id = data.id != null ? String(data.id).trim() : (data.faceId != null ? String(data.faceId).trim() : '')
        const name = qqFaceName(id)
        text += name ? '[' + name + ']' : (id ? '[表情#' + id + ']' : '[表情]')
        continue
      }
      if (seg.type === 'mface' || seg.type === 'bface') {
        const summary = String(data.summary != null ? data.summary : (data.text != null ? data.text : '')).trim()
        text += summary ? (summary.startsWith('[') ? summary : '[' + summary + ']') : '[表情]'
        continue
      }
      return { kind: 'unsupported', reason: seg.type || 'unknown' }
    }
    text = text.trim()
    if (!text) return { kind: 'ignore' }
    return withReply({ kind: 'text', text, userId })
  }
  if (typeof message === 'string') {
    if (/\[CQ:/.test(message)) return { kind: 'unsupported', reason: 'cq-code' }
    const text = message.trim()
    if (!text) return { kind: 'ignore' }
    return { kind: 'text', text, userId }
  }
  if (typeof event.raw_message === 'string' && !Array.isArray(message)) {
    if (/\[CQ:/.test(event.raw_message)) return { kind: 'unsupported', reason: 'cq-code' }
    const text = event.raw_message.trim()
    if (!text) return { kind: 'ignore' }
    return { kind: 'text', text, userId }
  }
  return { kind: 'ignore' }
}

/** 旧入口：只认纯文本；语音归到暂不支持（保留给旧的调用方和测试）。 */
export function extractIncomingText(event) {
  const parsed = extractIncomingMessage(event)
  return parsed.kind === 'voice' ? { kind: 'unsupported', reason: 'record' } : parsed
}

/** 把 get_msg 或引用段里的一条 QQ 消息摘成纯文字；图片/语音等只留占位，不试图识别内容。 */
export function extractQuotedText(data) {
  const message = data && typeof data === 'object' ? (data.message != null ? data.message : data.raw_message) : null
  if (Array.isArray(message)) {
    const parts = []
    for (const seg of message) {
      if (!seg || typeof seg !== 'object') continue
      const type = String(seg.type || '')
      const d = seg.data && typeof seg.data === 'object' ? seg.data : {}
      if (type === 'reply') continue
      if (type === 'text') { parts.push(String(d.text != null ? d.text : '')); continue }
      if (type === 'face') {
        const id = d.id != null ? String(d.id).trim() : (d.faceId != null ? String(d.faceId).trim() : '')
        const name = qqFaceName(id)
        parts.push(name ? '[' + name + ']' : (id ? '[表情#' + id + ']' : '[表情]'))
        continue
      }
      if (type === 'mface' || type === 'bface' || type === 'marketface') {
        const summary = String(d.summary != null ? d.summary : (d.text != null ? d.text : '')).trim()
        parts.push(summary ? (summary.startsWith('[') ? summary : '[' + summary + ']') : '[表情]')
        continue
      }
      if (type === 'at') {
        const name = String(d.name != null ? d.name : (d.qq != null ? d.qq : '')).trim()
        if (name) parts.push('@' + name)
        continue
      }
      if (type === 'image') { parts.push(d.summary ? '[' + String(d.summary).replace(/^\[|\]$/g, '') + ']' : '[图片]'); continue }
      if (type === 'record') { parts.push('[语音]'); continue }
      if (type === 'video') { parts.push('[视频]'); continue }
      if (type === 'file') { parts.push('[文件]'); continue }
      if (type === 'json' || type === 'xml') { parts.push('[卡片消息]'); continue }
      parts.push('[' + type + ']')
    }
    return parts.join('').trim()
  }
  if (typeof message === 'string') {
    return message
      .replace(/\[CQ:reply[^\]]*\]/g, '')
      .replace(/\[CQ:image[^\]]*\]/g, '[图片]')
      .replace(/\[CQ:face[^\]]*\]/g, '[表情]')
      .replace(/\[CQ:record[^\]]*\]/g, '[语音]')
      .replace(/\[CQ:video[^\]]*\]/g, '[视频]')
      .replace(/\[CQ:at,[^\]]*qq=([^,\]]+)[^\]]*\]/g, '@$1')
      .replace(/\[CQ:[^\]]+\]/g, '')
      .replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&#44;/g, ',').replace(/&amp;/g, '&')
      .trim()
  }
  return ''
}

/** 把被引用的原话和用户新打的话拼成一条提问；引用内容只用文字和占位，不假装看过图片或语音。 */
export function formatQuotedQuestion(text, quoted, maxChars = MAX_QUOTED_CHARS) {
  const raw = String(quoted && quoted.text != null ? quoted.text : '').replace(/\r\n?/g, '\n').trim()
  const limit = Math.max(200, Number(maxChars) || MAX_QUOTED_CHARS)
  const cut = raw.length > limit
  const body = (cut ? raw.slice(0, limit) : raw) || '（没有可读的文字）'
  const lines = body.split('\n').map((line) => '> ' + line).join('\n')
  const label = quoted && quoted.fromSelf === true ? '引用你之前的回复'
    : quoted && quoted.fromSelf === false ? '引用用户之前发的话' : '引用之前的消息'
  return '【' + label + '】\n' + lines + (cut ? '\n> （被引用内容较长，后面已省略）' : '') + '\n\n【用户现在说】\n' + String(text == null ? '' : text)
}

function voiceError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/** 读 NapCat 的 get_record 回执：优先读本机转好的 WAV 文件，路径读不到时退回它附带的 base64。 */
async function readVoiceWav(data) {
  if (!data || typeof data !== 'object') throw new Error('NapCat 没有返回语音文件')
  let readError = null
  const file = typeof data.file === 'string' ? data.file.trim() : ''
  if (file) {
    try {
      const stat = await fs.promises.stat(file)
      if (!stat.isFile()) throw new Error('返回的语音路径不是文件')
      if (stat.size > MAX_VOICE_WAV_BYTES) throw new Error('语音文件过大')
      return await fs.promises.readFile(file)
    } catch (e) {
      readError = e
    }
  }
  const base64 = typeof data.base64 === 'string' ? data.base64.replace(/^base64:\/\//, '').trim() : ''
  if (base64) return Buffer.from(base64, 'base64')
  throw readError || new Error('NapCat 没有返回可读的语音文件')
}

/** 把识别失败翻成给 QQ 用户看的一句话；内部错误只进日志，不原样发出去。 */
function voiceFailureTip(error) {
  const code = error && error.code
  if (code === 'voice-fetch') return '这条语音暂时取不到，可能已经过期，请稍后再发一次或改用文字。'
  if (code === 'voice-format') return '这条语音的格式暂时无法识别，请改用文字再发一次。'
  if (code === 'voice-empty') return '这条语音里没有识别到文字，可以再说一遍或改用文字。'
  const message = String((error && error.message) || '')
  if (/请先下载本地语音模型|本地语音模型/.test(message)) {
    return '语音识别用的本机模型还没准备好，请先在 CoRead 的「模型配置 → 语音识别」里下载，或改用文字。'
  }
  if (/语音识别方式还没配置完整|API Key|未配置/.test(message)) {
    return '语音识别还没配置好，请检查 CoRead 的「模型配置 → 语音识别」，或改用文字。'
  }
  if (/没有识别到人声|没有识别到文字/.test(message)) return '这条语音里没有识别到文字，可以再说一遍或改用文字。'
  return '这条语音没能转成文字，请稍后再试，或改用文字再发一次。'
}

/** QQ 单条文本太长会发不出去：按换行优先切成若干段，每段不超过 maxChars 个 UTF-16 单元。 */
export function splitTextForQq(text, maxChars = QQ_TEXT_CHUNK_CHARS) {
  const s = String(text == null ? '' : text)
  if (!s) return []
  const limit = Math.max(1, Math.floor(Number(maxChars) || QQ_TEXT_CHUNK_CHARS))
  if (s.length <= limit) return [s]
  const chunks = []
  let rest = s
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit)
    if (cut < Math.floor(limit / 2)) cut = limit
    // 别把代理对（表情等）从中间劈开
    const code = rest.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff && cut > 1) cut -= 1
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest) chunks.push(rest)
  return chunks
}

/**
 * 回答文字的 QQ 分段：按空行切成多段，每段单独发成一条消息，和语音按段发回一致。
 * 只认空行（可夹空格/制表符）：单换行留在段内，不把多行代码、列表或故意分行的一句话拆碎。
 */
export function splitReplyTextSegments(text) {
  const s = String(text == null ? '' : text).replace(/\r\n?/g, '\n').trim()
  if (!s) return []
  return s.split(/\n[ \t]*\n+/).map(part => part.trim()).filter(Boolean)
}

/**
 * 在机器人当前登录账号的好友里按 QQ 号、昵称或备注查找接收人。
 * 好友列表是 NapCat 返回的原始对象；这里只摘出 QQ、昵称、备注，不把手机号、邮箱等资料带给页面。
 * 搜索结果只证明「这是机器人已添加的好友」，不是实际送达回执。
 */
export function searchQqFriends(friends, query, { selfId = '', limit = 20 } = {}) {
  const q = cleanQqLabel(query).toLowerCase()
  if (!q) return []
  const me = String(selfId == null ? '' : selfId).trim()
  const seen = new Set()
  const matches = []
  for (const friend of Array.isArray(friends) ? friends : []) {
    if (!friend || typeof friend !== 'object') continue
    const qq = normalizeQqNumber(friend.user_id == null ? friend.qq : friend.user_id)
    if (!qq || qq === me || seen.has(qq)) continue
    seen.add(qq)
    const nickname = cleanQqLabel(friend.nickname)
    const remark = cleanQqLabel(friend.remark)
    const name = remark || nickname
    const fields = [qq, nickname, remark].map((s) => s.toLowerCase())
    if (!fields.some((s) => s && s.includes(q))) continue
    let score = 10
    if (qq === q) score = 100
    else if (remark && remark.toLowerCase() === q) score = 90
    else if (nickname && nickname.toLowerCase() === q) score = 80
    else if (qq.startsWith(q)) score = 60
    else if (remark && remark.toLowerCase().startsWith(q)) score = 50
    else if (nickname && nickname.toLowerCase().startsWith(q)) score = 40
    matches.push({ score, qq, nickname, remark, displayName: name || qq })
  }
  matches.sort((a, b) => b.score - a.score || a.displayName.localeCompare(b.displayName, 'zh-CN'))
  return matches.slice(0, Math.max(1, Math.min(50, Number(limit) || 20))).map(({ score, ...item }) => item)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))

/**
 * QqBridge：维护一条到 NapCat 的 WebSocket 连接，收私聊事件、提交问题、轮询回答、发回原用户。
 * 断线自动重连（1s→2s→5s→10s→30s 封顶）。依赖由构造参数注入，单测用假 socket / 假存取回答。
 */
export class QqBridge {
  constructor(options = {}) {
    if (!options.config) throw new Error('QqBridge 需要 config')
    this.config = options.config
    this.submitQuestion = options.submitQuestion
    this.getReply = options.getReply
    this.transcribeVoice = typeof options.transcribeVoice === 'function' ? options.transcribeVoice : null
    this.synthesizeVoice = typeof options.synthesizeVoice === 'function' ? options.synthesizeVoice : null
    // 在把文字交给自由对话之前先问一遍：例如已绑定的 QQ 回复「深读」要排队视频深度代读，不能当普通聊天。
    this.interceptText = typeof options.interceptText === 'function' ? options.interceptText : null
    this.createSocket = options.createSocket || ((url) => new WebSocket(url))
    this.log = typeof options.log === 'function' ? options.log : ((line) => console.log(line))
    this.pollIntervalMs = Number(options.pollIntervalMs) > 0 ? Number(options.pollIntervalMs) : DEFAULT_POLL_INTERVAL_MS
    this.actionTimeoutMs = Number(options.actionTimeoutMs) > 0 ? Number(options.actionTimeoutMs) : DEFAULT_ACTION_TIMEOUT_MS
    this.reconnectDelaysMs = Array.isArray(options.reconnectDelaysMs) && options.reconnectDelaysMs.length
      ? options.reconnectDelaysMs : DEFAULT_RECONNECT_DELAYS_MS
    this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null
    this.state = 'stopped'        // stopped | connecting | connected | error
    this.lastError = ''
    this.selfId = ''
    this._stopped = true
    this._socket = null
    this._reconnectTimer = null
    this._reconnectAttempt = 0
    this._pending = new Map()
    this._echoSeq = 0
    this._seen = new Set()
    this._seenQueue = []
    this._voiceChain = Promise.resolve()
  }

  _log(line) { try { this.log('[qq] ' + line) } catch {} }

  _notify() {
    if (!this.onStateChange) return
    try { this.onStateChange(this.status()) } catch {}
  }

  _setState(state, lastError = '') {
    const changed = this.state !== state || this.lastError !== lastError
    this.state = state
    this.lastError = lastError
    if (changed) this._notify()
  }

  /** 给界面读的当前状态（不含令牌、不暴露内部异常栈）。 */
  status() {
    return { state: this.state, connected: this.state === 'connected', lastError: this.lastError, selfId: this.selfId }
  }

  start() {
    if (!this._stopped) return
    this._stopped = false
    this._setState('connecting', '')
    this._connect()
  }

  stop() {
    this._stopped = true
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null }
    const ws = this._socket
    this._socket = null
    this._rejectPending(new Error('QQ 接入已停止'))
    try { if (ws && typeof ws.close === 'function') ws.close() } catch {}
    this._setState('stopped', '')
  }

  /**
   * 账号刚登录成功时立刻试连一次，不等之前因为服务未就绪累积的重试退避。
   * 已有连接尝试就不叠第二个；正常断开后的自动重连仍按原节奏走。
   */
  nudgeReconnect() {
    if (this._stopped || this._socket) return false
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer)
      this._reconnectTimer = null
    }
    this._reconnectAttempt = 0
    this._setState('connecting', '')
    this._connect()
    return !!this._socket
  }

  _connect() {
    if (this._stopped) return
    let url
    try { url = qqWebSocketUrl(this.config.wsUrl, this.config.accessToken) } catch (e) {
      this._log('配置无效：' + e.message)
      this._setState('error', e.message)
      return
    }
    this._log('正在连接 NapCat：' + publicWsLabel(this.config.wsUrl))
    let ws
    try { ws = this.createSocket(url) } catch (e) {
      this._log('创建连接失败：' + ((e && e.message) || e))
      this._setState('connecting', '创建连接失败，正在重试')
      this._scheduleReconnect()
      return
    }
    this._socket = ws
    const current = () => this._socket === ws
    ws.addEventListener('open', () => {
      if (!current() || this._stopped) return
      this._reconnectAttempt = 0
      this._log('已连接 NapCat')
      this._setState('connected', '')
    })
    ws.addEventListener('message', (event) => {
      if (!current() || this._stopped) return
      let data
      try { data = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data)) } catch { return }
      this._handlePayload(data)
    })
    ws.addEventListener('error', () => {
      if (!current()) return
      this._log('连接出错（若断开会自动重连）')
      this._setState('connecting', 'NapCat 连接出错，正在重试')
    })
    ws.addEventListener('close', () => {
      if (!current()) return
      this._socket = null
      this._rejectPending(new Error('NapCat 连接已断开'))
      if (!this._stopped) {
        this._setState('connecting', 'NapCat 连接已断开，正在重试')
        this._scheduleReconnect()
      }
    })
  }

  _scheduleReconnect() {
    if (this._stopped || this._reconnectTimer) return
    const list = this.reconnectDelaysMs
    const delay = list[Math.min(this._reconnectAttempt, list.length - 1)]
    this._reconnectAttempt++
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null
      this._connect()
    }, delay)
  }

  _handlePayload(data) {
    if (!data || typeof data !== 'object') return
    if (data.self_id != null && String(data.self_id) !== this.selfId) {
      this.selfId = String(data.self_id)
      this._notify()
    }
    if (data.echo != null && this._pending.has(String(data.echo))) {
      this._settleAction(String(data.echo), data)
      return
    }
    if (data.post_type !== 'message' || data.message_type !== 'private') return
    if (data.message_id != null) {
      const id = String(data.message_id)
      if (this._seen.has(id)) return
      this._seen.add(id)
      this._seenQueue.push(id)
      if (this._seenQueue.length > MAX_SEEN_MESSAGE_IDS) {
        const old = this._seenQueue.shift()
        this._seen.delete(old)
      }
    }
    this._handleIncoming(data).catch((e) => this._log('处理消息失败：' + ((e && e.message) || e)))
  }

  /** 用 QQ 引用段里的消息编号取回被引用的原消息，只摘文字和来源（AI 还是用户）。 */
  async _readQuotedMessage(replyId) {
    const raw = String(replyId == null ? '' : replyId).trim()
    if (!raw) return null
    let messageId = raw
    if (/^-?\d+$/.test(raw) && Number.isSafeInteger(Number(raw))) messageId = Number(raw)
    const data = await this._callAction('get_msg', { message_id: messageId })
    if (!data || typeof data !== 'object') return { text: '', fromSelf: null }
    const sender = data.sender && typeof data.sender === 'object' ? data.sender : {}
    const senderId = sender.user_id != null ? sender.user_id : (data.user_id != null ? data.user_id : null)
    const fromSelf = senderId != null && this.selfId ? String(senderId) === String(this.selfId) : null
    return { text: extractQuotedText(data), fromSelf }
  }

  async _handleIncoming(event) {
    const parsed = extractIncomingMessage(event)
    if (!parsed || parsed.kind === 'ignore') return
    // unsupported 结果以前不带 userId（提示发不出去，NapCat 会报缺 user_id）；私聊事件本身有，兜底用它。
    const userId = parsed.userId != null ? parsed.userId : event.user_id
    if (parsed.kind === 'unsupported') {
      this._log('收到暂不支持的私聊消息类型：' + parsed.reason)
      try { await this._sendText(userId, '目前只支持纯文本和语音消息，图片等暂时还不能处理。') } catch (e) { this._log('发送提示失败：' + ((e && e.message) || e)) }
      return
    }
    let text
    if (parsed.kind === 'voice') {
      this._log('收到语音消息，开始转文字')
      try {
        text = await this._transcribeVoiceQueued(parsed)
      } catch (e) {
        if (this._stopped) return
        this._log('语音转文字失败：' + ((e && e.message) || e))
        try { await this._sendText(userId, voiceFailureTip(e)) } catch (err) { this._log('发送提示失败：' + ((err && err.message) || err)) }
        return
      }
      if (this._stopped) return
      this._log('语音已转成文字（' + text.length + ' 字）')
    } else {
      text = parsed.text
    }
    if (this.interceptText) {
      let handled = null
      try { handled = await this.interceptText(userId, text, { replyId: parsed.replyId || '' }) } catch (e) { this._log('处理文字指令失败：' + ((e && e.message) || e)) }
      if (handled && handled.handled) {
        if (handled.reply) {
          try { await this._sendText(userId, handled.reply) } catch (e) { this._log('发送指令回执失败：' + ((e && e.message) || e)) }
        }
        return
      }
    }
    // 普通聊天里引用 AI 回复或用户自己的话：把被引用的原话取出来，随这次提问一起交给 CoRead。
    // 深度带读指令若已被 interceptText 接走，会在这里之前 return，不会多查一次。
    let promptText = text
    if (parsed.replyId) {
      try {
        const quoted = await this._readQuotedMessage(parsed.replyId)
        if (this._stopped) return
        if (quoted) promptText = formatQuotedQuestion(text, quoted)
      } catch (e) {
        this._log('读取被引用的消息失败：' + ((e && e.message) || e))
        try { await this._sendText(userId, '被引用的那条消息暂时读取不到，我先只按你新打的话来回答。') } catch (err) { this._log('发送引用读取失败提示失败：' + ((err && err.message) || err)) }
      }
    }
    let questionId
    try {
      questionId = await this.submitQuestion(promptText)
    } catch (e) {
      this._log('提交到 CoRead 失败：' + ((e && e.message) || e))
      try { await this._sendText(userId, '暂时无法把消息交给 CoRead，请确认 CoRead 正在运行后重试。') } catch (err) { this._log('发送提示失败：' + ((err && err.message) || err)) }
      return
    }
    this._log('已提交问题 #' + questionId)
    const result = await this._waitForReply(questionId)
    if (this._stopped) return
    if (result === null) {
      try { await this._sendText(userId, 'CoRead 还在处理这条消息，等待超时了。稍后可以在 CoRead 的「QQ」对话里查看结果。') } catch (e) { this._log('发送超时提示失败：' + ((e && e.message) || e)) }
      return
    }
    if (result.kind !== 'ok') {
      this._log('问题 #' + questionId + ' 没有拿到可用回答：' + result.kind)
      try { await this._sendText(userId, 'CoRead 这次没能完成回答，请稍后再试。') } catch (e) { this._log('发送失败提示失败：' + ((e && e.message) || e)) }
      return
    }
    try {
      await this._deliverReply(userId, result.content, parsed.kind === 'voice')
    } catch (e) {
      this._log('发送回答失败：' + ((e && e.message) || e))
    }
  }

  /**
   * 按来消息的方式回复：文字提问只回文字；语音提问把回答合成语音逐段发回。
   * 回答太长时按约 30 秒一段切成多条语音；文字回答和语音回退都按空行分段逐条发文字消息，
   * 和语音逐段发回的观感一致。语音合成没配置/失败时退回文字，保证答案送得到。
   */
  async _deliverReply(userId, text, asVoice) {
    if (!asVoice) { await this._sendText(userId, text, { splitParagraphs: true }); return }
    const spoken = speechTextFromMarkdown(text)
    const chunks = splitReplySpeechChunks(spoken)
    if (!chunks.length) {
      this._log('回答里没有可朗读的文字，改用文字发送')
      await this._sendText(userId, text, { splitParagraphs: true })
      return
    }
    if (typeof this.synthesizeVoice !== 'function') {
      this._log('语音合成未接入，回答改用文字发送')
      await this._sendText(userId, text, { splitParagraphs: true })
      return
    }
    let sent = 0
    let failure = null
    for (const chunk of chunks) {
      if (this._stopped) return
      try {
        const audio = await this.synthesizeVoice(chunk)
        if (this._stopped) return
        const buffer = Buffer.isBuffer(audio) ? audio : Buffer.from(audio || [])
        if (!buffer.length) throw new Error('语音合成没有返回音频')
        await this._sendVoiceAudio(userId, buffer)
        sent++
      } catch (e) {
        failure = e
        break
      }
    }
    if (!failure) return
    if (this._stopped) return
    this._log('语音回答失败（已发 ' + sent + '/' + chunks.length + ' 段）：' + ((failure && failure.message) || failure))
    if (sent) {
      // 已经发出的段不重复；剩下的内容改用文字，保证整段回答都能送到。
      try { await this._sendText(userId, chunks.slice(sent).join('\n\n'), { splitParagraphs: true }) } catch (e) { this._log('补发剩余文字失败：' + ((e && e.message) || e)) }
      return
    }
    try { await this._sendText(userId, text, { splitParagraphs: true }) } catch (e) { this._log('回退文字发送失败：' + ((e && e.message) || e)) }
  }

  /** 把一段合成好的 WAV 临时落到本机，交给 NapCat 转成 QQ 语音发出去，发完立刻删临时文件。 */
  async _sendVoiceAudio(userId, audio) {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coread-qq-voice-'))
    const file = path.join(dir, 'reply.wav')
    try {
      await fs.promises.writeFile(file, audio)
      await this.sendPrivateVoice(userId, file)
    } finally {
      try { await fs.promises.rm(dir, { recursive: true, force: true }) } catch {}
    }
  }

  /** 多条语音同时进来时排队识别：本机语音识别同一时刻只跑一段。 */
  _transcribeVoiceQueued(parsed) {
    const run = this._voiceChain.then(() => this._transcribeVoice(parsed))
    this._voiceChain = run.then(() => {}, () => {})
    return run
  }

  /** 通过 NapCat 的 get_record 取回 WAV（本机路径或 base64），解成 16 kHz 单声道 PCM 后交给语音识别。 */
  async _transcribeVoice(parsed) {
    if (!parsed || !parsed.file) throw voiceError('voice-fetch', '语音消息没有文件标识')
    if (!this._socket || this._socket.readyState !== 1) throw voiceError('voice-fetch', 'NapCat 连接不可用')
    let got
    try {
      got = await this._callAction('get_record', { file: parsed.file, out_format: 'wav' }, Math.max(this.actionTimeoutMs, 30000))
    } catch (e) {
      throw voiceError('voice-fetch', '获取语音失败：' + ((e && e.message) || e))
    }
    if (this._stopped) throw voiceError('voice-fetch', 'QQ 接入已停止')
    let wav
    try {
      wav = await readVoiceWav(got)
    } catch (e) {
      throw voiceError('voice-fetch', '读取语音文件失败：' + ((e && e.message) || e))
    }
    if (!wav || !wav.length) throw voiceError('voice-format', '语音文件为空')
    if (wav.length > MAX_VOICE_WAV_BYTES) throw voiceError('voice-format', '语音文件过大')
    let pcm
    try {
      pcm = decodeWavToPcm(wav)
    } catch (e) {
      throw voiceError('voice-format', '语音解码失败：' + ((e && e.message) || e))
    }
    if (typeof this.transcribeVoice !== 'function') throw voiceError('voice-config', '语音识别未接入')
    let result
    try {
      result = await this.transcribeVoice(pcm)
    } catch (e) {
      if (this._stopped) throw voiceError('voice-fetch', 'QQ 接入已停止')
      throw voiceError('voice-recognize', (e && e.message) || String(e))
    }
    const text = typeof result === 'string' ? result : String((result && result.text) || '')
    const cleaned = text.trim()
    if (!cleaned) throw voiceError('voice-empty', '没有识别到文字')
    return cleaned
  }

  async _waitForReply(questionId) {
    const n = Number(this.config.waitSeconds)
    const seconds = Number.isFinite(n) && n > 0 ? n : DEFAULT_WAIT_SECONDS
    const deadline = Date.now() + seconds * 1000
    while (!this._stopped) {
      let reply = null
      try { reply = await this.getReply(questionId) } catch (e) { this._log('读取回答失败：' + ((e && e.message) || e)) }
      if (reply) {
        if (reply.status === 'ok') {
          const content = String(reply.content == null ? '' : reply.content).trim()
          return content ? { kind: 'ok', content } : { kind: 'empty' }
        }
        return { kind: 'failed' }
      }
      if (Date.now() >= deadline) return null
      await sleep(Math.min(this.pollIntervalMs, Math.max(0, deadline - Date.now())))
    }
    return null
  }

  /** 主动给某个 QQ 发一段文字（代读结果分享用）；不要求对方先发过消息。 */
  async sendPrivateText(userId, text) {
    if (this._stopped || !this._socket || this._socket.readyState !== 1) throw new Error('手机聊天未连接，无法发送到 QQ。')
    return await this._sendText(userId, text)
  }

  /** 发一条 QQ 语音消息：file 是本机 WAV 路径，NapCat 会转成 QQ 的 SILK 语音再发；不是文件附件。 */
  async sendPrivateVoice(userId, filePath) {
    if (this._stopped || !this._socket || this._socket.readyState !== 1) throw new Error('手机聊天未连接，无法发送语音到 QQ。')
    if (!filePath || !fs.existsSync(String(filePath))) throw new Error('要发送的语音文件不存在。')
    return this._callAction('send_private_msg', {
      user_id: userId,
      message: [{ type: 'record', data: { file: String(filePath) } }],
    }, Math.max(this.actionTimeoutMs, 60000))
  }

  /** 主动给某个 QQ 发本机文件（OneBot 11 的 upload_private_file，路径由本机 NapCat 读取）。 */
  async sendPrivateFile(userId, filePath, name) {
    if (this._stopped || !this._socket || this._socket.readyState !== 1) throw new Error('手机聊天未连接，无法发送文件到 QQ。')
    return this._callAction('upload_private_file', { user_id: userId, file: String(filePath), name: String(name || '') })
  }

  /** 读取当前机器人账号的好友列表（搜索接收账号时用）；只取 QQ、昵称、备注。 */
  async getFriendList() {
    if (this._stopped || !this._socket || this._socket.readyState !== 1) throw new Error('随身共读还没连上机器人 QQ，请登录后再搜索。')
    const data = await this._callAction('get_friend_list', { no_cache: false })
    if (!Array.isArray(data)) throw new Error('QQ 没有返回好友列表。')
    return data.map((friend) => ({
      qq: String(friend && friend.user_id != null ? friend.user_id : ''),
      nickname: cleanQqLabel(friend && friend.nickname),
      remark: cleanQqLabel(friend && friend.remark),
    }))
  }

  async _sendText(userId, text, { splitParagraphs = false } = {}) {
    const pieces = splitParagraphs ? splitReplyTextSegments(text) : [text]
    const ids = []
    for (const piece of pieces) {
      for (const chunk of splitTextForQq(piece)) {
        if (this._stopped) return ids
        const data = await this._callAction('send_private_msg', {
          user_id: userId,
          message: [{ type: 'text', data: { text: chunk } }],
        })
        if (data && data.message_id != null) ids.push(String(data.message_id))
      }
    }
    return ids
  }

  _callAction(action, params, timeoutMs = this.actionTimeoutMs) {
    const ws = this._socket
    if (!ws || ws.readyState !== 1) return Promise.reject(new Error('NapCat 连接不可用'))
    const echo = 'coread-qq-' + Date.now().toString(36) + '-' + (++this._echoSeq)
    const wait = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.actionTimeoutMs
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this._pending.has(echo)) return
        this._pending.delete(echo)
        reject(new Error(action + ' 等待回执超时'))
      }, wait)
      this._pending.set(echo, { resolve, reject, timer })
      try {
        ws.send(JSON.stringify({ action, params, echo }))
      } catch (e) {
        clearTimeout(timer)
        this._pending.delete(echo)
        reject(e)
      }
    })
  }

  _settleAction(echo, data) {
    const p = this._pending.get(echo)
    if (!p) return
    this._pending.delete(echo)
    clearTimeout(p.timer)
    const ok = data.status === 'ok' || Number(data.retcode) === 0
    if (ok) p.resolve(data.data)
    else p.reject(new Error('NapCat 返回失败：' + (data.message || data.wording || '未知原因') + '（retcode=' + (data.retcode == null ? '?' : data.retcode) + '）'))
  }

  _rejectPending(error) {
    for (const [, p] of this._pending) {
      clearTimeout(p.timer)
      try { p.reject(error) } catch {}
    }
    this._pending.clear()
  }
}


/**
 * QqRuntime：把「配置文件 + 当前正在跑的 QqBridge」收在一起，供 receiver 的 HTTP 接口
 * 读状态、保存设置、立即启停，不必重启 CoRead。设置页的开关最终就是调这里的 setEnabled。
 *
 * createBridge(config) 由 receiver 注入：它负责把「提交到本机 /chat」「按编号取回答」
 * 接到同一个 QqBridge 上。测试里同样换成假的连接对象。
 */
export class QqRuntime {
  constructor({ configFile, agentDir, createBridge, log = (line) => console.log(line) }) {
    if (!configFile) throw new Error('QqRuntime 需要 configFile')
    if (typeof createBridge !== 'function') throw new Error('QqRuntime 需要 createBridge')
    this.configFile = configFile
    this.agentDir = agentDir
    this.createBridge = createBridge
    this.log = log
    this.config = defaultQqConfig()
    this.loadError = ''
    this.runtimeError = ''
    this.conversationKey = ''
    this.bridge = null
  }

  _log(line) { try { this.log('[qq] ' + line) } catch {} }

  /** receiver 启动时调一次：读（或生成）配置；已启用就开始连接。 */
  init() {
    const loaded = loadOrCreateQqConfig(this.configFile)
    this.config = loaded.config
    this.loadError = loaded.error || ''
    if (loaded.created) this._log('已生成配置文件：' + this.configFile + '（默认未启用）')
    if (this.loadError) {
      this._log('配置有问题，QQ 接入未启动：' + this.loadError)
      return this.getStatus()
    }
    if (!this.config.enabled) {
      this._log('QQ 接入未启用（可在侧栏「拓展功能与快捷键 → 随身共读」打开）')
      return this.getStatus()
    }
    this._start()
    return this.getStatus()
  }

  _stopBridge() {
    const old = this.bridge
    this.bridge = null
    if (old) { try { old.stop() } catch {} }
  }

  _start() {
    this._stopBridge()
    this.runtimeError = ''
    try {
      qqWebSocketUrl(this.config.wsUrl, this.config.accessToken)   // 地址不合法就别建对话、别起连接
      const ensured = ensureQqConversation({ agentDir: this.agentDir, configFile: this.configFile, config: this.config })
      this.config = ensured.config
      this.conversationKey = ensured.key
      this.bridge = this.createBridge({ ...this.config, conversationKey: ensured.key })
      this._log('QQ 接入已启用，使用自由对话「QQ」（' + ensured.key + '）')
      this.bridge.start()
    } catch (e) {
      this._stopBridge()
      this.runtimeError = (e && e.message) || String(e)
      this._log('启动失败（不影响 CoRead 其它功能）：' + this.runtimeError)
    }
  }

  /** 保存并应用配置；只有连接参数或总开关变了才重建 QQ 连接，改接收账号不打断正在进行的聊天。 */
  _commit(next) {
    try { qqWebSocketUrl(next.wsUrl, next.accessToken) } catch (e) {
      this.runtimeError = e.message
      return { ok: false, error: e.message, status: this.getStatus() }
    }
    if (!saveQqConfig(this.configFile, next)) {
      this.runtimeError = '配置保存失败'
      return { ok: false, error: '配置保存失败', status: this.getStatus() }
    }
    const prev = this.config
    const connectionChanged = next.enabled !== prev.enabled || next.wsUrl !== prev.wsUrl || next.accessToken !== prev.accessToken || Number(next.waitSeconds) !== Number(prev.waitSeconds)
    this.config = next
    if (next.enabled) {
      if (connectionChanged || !this.bridge || this.runtimeError) this._start()
    } else {
      this._stopBridge()
      this.runtimeError = ''
      if (prev.enabled) this._log('QQ 接入已关闭')
    }
    return { ok: true, status: this.getStatus() }
  }

  /**
   * 保存设置并立即生效。可改字段：enabled / wsUrl / accessToken / waitSeconds。
   * 只传想改的字段；没传的保持原样。令牌永远不会出现在返回值里。
   */
  updateSettings(patch = {}) {
    if (this.loadError) return { ok: false, error: '配置文件有问题，请先修好它：' + this.loadError, status: this.getStatus() }
    const candidate = { ...this.config }
    if (typeof patch.enabled === 'boolean') candidate.enabled = patch.enabled
    if (typeof patch.wsUrl === 'string') candidate.wsUrl = patch.wsUrl.trim()
    if (typeof patch.accessToken === 'string') candidate.accessToken = patch.accessToken
    if (patch.waitSeconds !== undefined) candidate.waitSeconds = patch.waitSeconds
    if (patch.autoShareQq !== undefined) {
      const q = String(patch.autoShareQq || '').trim()
      if (q && !QQ_NUMBER_RE.test(q)) return { ok: false, error: '请填写正确的 QQ 号（5～15 位数字）。', status: this.getStatus() }
      candidate.autoShareQq = q
      if (!q) candidate.autoShareEnabled = false
    }
    if (typeof patch.autoShareEnabled === 'boolean') {
      if (patch.autoShareEnabled && !candidate.autoShareQq) return { ok: false, error: '请先填写要接收文件的 QQ 号。', status: this.getStatus() }
      candidate.autoShareEnabled = patch.autoShareEnabled
    }
    if (patch.autoShareFormat !== undefined) {
      if (patch.autoShareFormat !== 'pdf' && patch.autoShareFormat !== 'html') return { ok: false, error: '发送格式只支持 PDF 或网页 HTML。', status: this.getStatus() }
      candidate.autoShareFormat = patch.autoShareFormat
    }
    return this._commit(normalizeQqConfig(candidate))
  }

  /**
   * 把搜索到的机器人好友保存进「已保存账号」，并设为当前接收账号。
   * 昵称和备注只来自同一次好友查询；这里不采信调用方传来的其他 QQ 资料。
   */
  saveAutoShareRecipient(input = {}, now = Date.now()) {
    if (this.loadError) return { ok: false, error: '配置文件有问题，请先修好它：' + this.loadError, status: this.getStatus() }
    const qq = normalizeQqNumber(input && input.qq)
    if (!qq) return { ok: false, error: '请填写正确的 QQ 号（5～15 位数字）。', status: this.getStatus() }
    const nickname = cleanQqLabel(input && input.nickname)
    const remark = cleanQqLabel(input && input.remark)
    const list = (this.config.autoShareRecipients || []).slice()
    const index = list.findIndex((item) => item.qq === qq)
    if (index < 0 && list.length >= MAX_SAVED_QQ_RECIPIENTS) return { ok: false, error: '最多保存 ' + MAX_SAVED_QQ_RECIPIENTS + ' 个接收账号，请先移除不用的账号。', status: this.getStatus() }
    const stamp = cleanQqTimestamp(now) || Date.now()
    const old = index >= 0 ? list[index] : null
    if (index >= 0) list.splice(index, 1)
    list.unshift({
      qq,
      nickname: nickname || (old && old.nickname) || '',
      remark: remark || (old && old.remark) || '',
      savedAt: (old && old.savedAt) || stamp,
      verifiedAt: stamp,
    })
    const next = normalizeQqConfig({ ...this.config, autoShareRecipients: list, autoShareQq: qq, autoShareEnabled: true })
    return this._commit(next)
  }

  /** 把已保存的账号设为唯一接收账号；不重新学习该账号的好友资料。 */
  useAutoShareRecipient(qq, now = Date.now()) {
    if (this.loadError) return { ok: false, error: '配置文件有问题，请先修好它：' + this.loadError, status: this.getStatus() }
    const target = normalizeQqNumber(qq)
    const saved = (this.config.autoShareRecipients || []).find((item) => item.qq === target)
    if (!saved) return { ok: false, error: '这个 QQ 号还没有保存过，请先搜索并核对。', status: this.getStatus() }
    const stamp = cleanQqTimestamp(now) || Date.now()
    const list = (this.config.autoShareRecipients || []).map((item) => item.qq === target ? { ...item, verifiedAt: item.verifiedAt || stamp } : item)
    return this._commit(normalizeQqConfig({ ...this.config, autoShareRecipients: list, autoShareQq: target, autoShareEnabled: true }))
  }

  /** 从已保存列表移除；若正是当前接收账号，同时停止自动发送，不会自动改发给别人。 */
  removeAutoShareRecipient(qq) {
    if (this.loadError) return { ok: false, error: '配置文件有问题，请先修好它：' + this.loadError, status: this.getStatus() }
    const target = normalizeQqNumber(qq)
    const list = this.config.autoShareRecipients || []
    if (!list.some((item) => item.qq === target)) return { ok: false, error: '这个账号不在已保存列表里。', status: this.getStatus() }
    const next = { ...this.config, autoShareRecipients: list.filter((item) => item.qq !== target) }
    if (next.autoShareQq === target) { next.autoShareQq = ''; next.autoShareEnabled = false }
    return this._commit(normalizeQqConfig(next))
  }

  /** 停止自动发送但不删除已保存账号；下次点「设为接收」即可恢复。 */
  unbindAutoShare() {
    if (this.loadError) return { ok: false, error: '配置文件有问题，请先修好它：' + this.loadError, status: this.getStatus() }
    return this._commit(normalizeQqConfig({ ...this.config, autoShareQq: '', autoShareEnabled: false }))
  }

  /** 在当前机器人账号的好友里搜索。返回仅含 QQ、昵称、备注的结果，不返回好友的手机号、邮箱等资料。 */
  async searchFriends(query) {
    const q = cleanQqLabel(query)
    if (!q) { const e = new Error('请输入 QQ 号、好友昵称或备注。'); e.expose = true; throw e }
    if (!this.bridge || this.bridge.state !== 'connected' || typeof this.bridge.getFriendList !== 'function') {
      const e = new Error('随身共读还没连上机器人 QQ，登录后再搜索好友。'); e.expose = true; throw e
    }
    if (q === String(this.getStatus().selfId || '')) { const e = new Error('这是机器人自己的 QQ，不能作为接收账号。'); e.expose = true; throw e }
    const friends = await this.bridge.getFriendList()
    return { query: q, friends: searchQqFriends(friends, q, { selfId: this.getStatus().selfId }) }
  }

  setEnabled(enabled) { return this.updateSettings({ enabled: enabled === true }) }

  /** 给指定 QQ 私聊发文字；代读文件分享用。连接不可用会抛出人话错误。 */
  async sendPrivateText(userId, text) {
    if (!this.bridge || this.bridge.state !== 'connected') throw new Error('手机聊天还没有连上，暂时发不出去。')
    return this.bridge.sendPrivateText(userId, text)
  }

  async sendPrivateFile(userId, filePath, name) {
    if (!this.bridge || this.bridge.state !== 'connected') throw new Error('手机聊天还没有连上，暂时发不出去。')
    return this.bridge.sendPrivateFile(userId, filePath, name)
  }

  /** 主动给指定 QQ 发语音消息（QQ 语音气泡，不是文件附件）；连接不可用会抛出人话错误。 */
  async sendPrivateVoice(userId, filePath) {
    if (!this.bridge || this.bridge.state !== 'connected') throw new Error('手机聊天还没有连上，暂时发不出去。')
    return this.bridge.sendPrivateVoice(userId, filePath)
  }

  stop() { this._stopBridge() }

  /** 登录成功时由 receiver 叫一下，立即试连聊天服务，不使界面干等退避计时器。 */
  nudgeReconnect() {
    if (!this.config || !this.config.enabled || !this.bridge || typeof this.bridge.nudgeReconnect !== 'function') return false
    return this.bridge.nudgeReconnect()
  }

  /** 给设置页的当前状态：不含令牌；lastError 是给人看的一句话。 */
  getStatus() {
    const b = this.bridge
    const bs = b && typeof b.status === 'function' ? b.status() : null
    const enabled = !!(this.config && this.config.enabled)
    return {
      enabled,
      state: bs ? bs.state : (enabled ? 'error' : 'stopped'),   // stopped | connecting | connected | error
      connected: !!(bs && bs.connected),
      selfId: (bs && bs.selfId) || '',
      conversationTitle: 'QQ',
      conversationKey: this.conversationKey || (this.config && this.config.conversationKey) || '',
      waitSeconds: (this.config && this.config.waitSeconds) || DEFAULT_WAIT_SECONDS,
      wsUrl: (this.config && this.config.wsUrl) || DEFAULT_WS_URL,
      hasAccessToken: !!(this.config && this.config.accessToken),
      autoShareEnabled: !!(this.config && this.config.autoShareEnabled),
      autoShareQq: (this.config && this.config.autoShareQq) || '',
      autoShareFormat: this.config && this.config.autoShareFormat === 'html' ? 'html' : 'pdf',
      autoShareRecipients: ((this.config && this.config.autoShareRecipients) || []).map((item) => ({ ...item })),
      loadError: this.loadError || '',
      lastError: this.runtimeError || (bs && bs.lastError) || '',
    }
  }
}
