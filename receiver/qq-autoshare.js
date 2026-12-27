/**
 * 视频推荐与代读结果自动发送到绑定的 QQ。
 * receiver 每 2 秒查一次库：
 *  · 新完成的视频推荐 → 发一条文字（分数、两条评语和「深读」用法）；只认成功评分且 scope=video 的推荐。
 *  · 绑定账号回复「深读」/「深读 编号」→ 走同一条 queueDeepVideoReading 排队深度代读，不经过自由对话。
 *  · 新完成的深度代读（整个视频）→ 导出 PDF/HTML 并发文件；QQ 发起但失败时回一句说明。
 * 只处理配置生效之后新完成的推荐/代读结果；状态写本机文件防重复。
 */
import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic } from '../agent/lib/atomic-write.js'
import { getReadingDocument } from '../agent/lib/guided-reading-document.js'
import { exportReadingPdf, exportReadingHtml } from './reading-export.js'

const VIDEO_RESULT = "role='assistant' AND status='ok' AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.guidedReading.scope') END = '整个视频'"
const TRANSIENT_SEND_ERROR = /未连接|还没有连上|断开|not available|fetch failed/i
const DEEP_READ_COMMAND = /^(?:请)?(?:开始)?(?:深度带读|深度代读|深读)(?:[ \u3000]*#?(\d+))?$/u
const MAX_STATE_RECORDS = 200
const MAX_PENDING = 50
const MAX_MESSAGE_LINKS = 500

/** 只认整句指令，不把「我想深读这篇文章」之类的自由聊天截走。 */
export function parseDeepReadCommand(text) {
  const raw = String(text || '').trim().replace(/[。.!！?？]+$/u, '').trim()
  const match = raw.match(DEEP_READ_COMMAND)
  if (!match) return null
  return { code: match[1] ? Number(match[1]) : 0 }
}

/** 推荐卡的纯文本版：QQ 里不渲染 Markdown，也不发原始字幕。 */
export function formatVideoRecommendationMessage(recommendation, id) {
  const rec = recommendation && typeof recommendation === 'object' ? recommendation : {}
  const title = String(rec.title || '视频').trim() || '视频'
  const score = Number(rec.score)
  const quality = Number(rec.qualityScore)
  const personal = Number(rec.personalScore)
  const lines = [
    '【视频推荐】《' + title + '》',
    'AI 推荐度 ' + (Number.isFinite(score) ? score : '?') + '/100 · ' + (rec.recommended === true ? '推荐' : '不推荐'),
  ]
  if (Number.isInteger(quality) && Number.isInteger(personal)) lines.push('内容质量 ' + quality + ' · 个性价值 ' + personal)
  const qualityComment = String(rec.qualityComment || '').trim()
  const personalComment = String(rec.personalComment || '').trim()
  if (qualityComment || personalComment) {
    if (qualityComment) lines.push('视频质量｜' + qualityComment)
    if (personalComment) lines.push('对你而言｜' + personalComment)
  } else {
    const comment = String(rec.comment || '').trim()
    if (comment) lines.push(comment)
  }
  lines.push('', '回复「深读」深度带读最新收到推荐的那条；引用本消息回复「深读」，或回复「深读 ' + id + '」可指定这一条。')
  return lines.join('\n')
}

export class QqAutoShare {
  constructor({ stateFile, exportsDir, store, getStatus, sendFile, sendText, queueDeepRead, nextTimestamp, onDeepReadQueued, exportPdf = exportReadingPdf, exportHtml = exportReadingHtml, getDocument = getReadingDocument, log = (l) => console.log(l), intervalMs = 2000, now = () => Date.now() }) {
    this.exportPdf = exportPdf
    this.exportHtml = exportHtml
    this.getDocument = getDocument
    this.stateFile = stateFile
    this.exportsDir = exportsDir
    this.store = store
    this.getStatus = getStatus
    this.sendFile = sendFile
    this.sendText = sendText
    this.queueDeepRead = queueDeepRead
    this.nextTimestamp = nextTimestamp
    this.onDeepReadQueued = typeof onDeepReadQueued === 'function' ? onDeepReadQueued : null
    this.log = log
    this.intervalMs = intervalMs
    this.now = now
    this.timer = null
    this.busy = false
    this.state = this._load()
  }

  _log(line) { try { this.log('[qq] ' + line) } catch {} }
  _load() {
    try {
      const s = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))
      if (s && typeof s === 'object') {
        const recommendationRecords = s.recommendationRecords && typeof s.recommendationRecords === 'object' && !Array.isArray(s.recommendationRecords) ? s.recommendationRecords : {}
        const pending = Array.isArray(s.pending) ? s.pending.flatMap((item) => {
          const id = Number(item && item.id)
          const conv = String(item && item.conv || '')
          if (!Number.isSafeInteger(id) || id <= 0 || !/^video_[A-Za-z0-9_]+$/.test(conv)) return []
          return [{ id, conv, title: String(item.title || '视频'), at: Number(item.at) || 0 }]
        }) : []
        const jobs = s.jobs && typeof s.jobs === 'object' && !Array.isArray(s.jobs) ? s.jobs : {}
        const messageToRecommendation = {}
        if (s.messageToRecommendation && typeof s.messageToRecommendation === 'object' && !Array.isArray(s.messageToRecommendation)) {
          for (const [messageId, recommendationId] of Object.entries(s.messageToRecommendation)) {
            const id = Number(recommendationId)
            if (String(messageId).trim() && Number.isSafeInteger(id) && id > 0) messageToRecommendation[String(messageId)] = id
          }
        }
        return {
          active: !!s.active,
          recipient: String(s.recipient || ''),
          format: s.format === 'html' ? 'html' : 'pdf',
          lastScannedId: Number(s.lastScannedId || 0),
          lastRecommendationId: Number.isInteger(s.lastRecommendationId) && s.lastRecommendationId >= 0 ? s.lastRecommendationId : null,
          records: s.records && typeof s.records === 'object' ? s.records : {},
          recommendationRecords,
          pending,
          jobs,
          messageToRecommendation,
        }
      }
    } catch {}
    return { active: false, recipient: '', format: 'pdf', lastScannedId: 0, lastRecommendationId: null, records: {}, recommendationRecords: {}, pending: [], jobs: {}, messageToRecommendation: {} }
  }
  _save() {
    try { fs.mkdirSync(path.dirname(this.stateFile), { recursive: true }); writeFileAtomic(this.stateFile, JSON.stringify(this.state)) } catch (e) { this._log('保存自动发送状态失败：' + e.message) }
  }
  _maxResultId() {
    try { return Number(this.store.db.prepare(`SELECT COALESCE(MAX(id),0) AS id FROM messages WHERE ${VIDEO_RESULT}`).get().id) || 0 } catch { return 0 }
  }
  _maxRecommendationId() {
    try {
      return Number(this.store.db.prepare(`SELECT COALESCE(MAX(id),0) AS id FROM messages WHERE role='assistant' AND status='ok' AND json_valid(payload) AND json_type(payload, '$.videoRecommendation.score') = 'integer' AND json_extract(payload, '$.videoRecommendation.scope') = 'video'`).get().id) || 0
    } catch { return 0 }
  }
  _pendingResultIds() {
    try { return this.store.db.prepare(`SELECT id FROM messages WHERE ${VIDEO_RESULT} AND id > ? ORDER BY id ASC LIMIT 20`).all(Number(this.state.lastScannedId || 0)).map(r => Number(r.id)) } catch { return [] }
  }
  _pendingRecommendations() {
    try {
      const rows = this.store.db.prepare(`SELECT a.id AS id, a.payload AS payload, q.conv AS conv, q.book_title AS bookTitle FROM messages a JOIN messages q ON q.id = a.reply_to WHERE a.role='assistant' AND a.status='ok' AND json_valid(a.payload) AND json_extract(a.payload, '$.videoRecommendation.scope') = 'video' AND json_type(a.payload, '$.videoRecommendation.score') = 'integer' AND a.id > ? ORDER BY a.id ASC LIMIT 20`).all(Number(this.state.lastRecommendationId || 0))
      return rows.flatMap((row) => {
        try {
          const recommendation = JSON.parse(row.payload || '{}').videoRecommendation
          const id = Number(row.id)
          if (!recommendation || recommendation.scope !== 'video' || !Number.isInteger(Number(recommendation.score)) || !Number.isSafeInteger(id) || id <= 0 || !row.conv) return []
          return [{ id, conv: String(row.conv), bookTitle: String(row.bookTitle || ''), recommendation }]
        } catch { return [] }
      })
    } catch { return [] }
  }

  _isCurrentBinding() {
    const st = this.getStatus()
    return !!(this.state.active && st && st.enabled && st.autoShareEnabled && String(st.autoShareQq || '') === this.state.recipient)
  }

  /** 配置变化时调用：只在开启或换接收人时重置基线；旧状态文件没有推荐游标时从当下接续。 */
  configure(status) {
    const active = !!(status && status.enabled && status.autoShareEnabled && status.autoShareQq)
    const qq = active ? String(status.autoShareQq) : ''
    const format = status && status.autoShareFormat === 'html' ? 'html' : 'pdf'
    if (!active) {
      if (this.state.active || this.state.pending.length || Object.keys(this.state.jobs).length) {
        this.state.active = false; this.state.pending = []; this.state.jobs = {}; this._save()
      }
      return
    }
    const sameBinding = this.state.active && this.state.recipient === qq
    const sameConfig = sameBinding && this.state.format === format
    if (!sameConfig) {
      const formatOnly = sameBinding
      const keepPending = formatOnly ? this.state.pending : []
      const keepJobs = formatOnly ? this.state.jobs : {}
      this.state = {
        active: true, recipient: qq, format,
        lastScannedId: this._maxResultId(),
        // 换格式只影响结果文件；已经发出去的推荐照旧可以回复「深读」。
        lastRecommendationId: formatOnly && this.state.lastRecommendationId != null ? this.state.lastRecommendationId : this._maxRecommendationId(),
        records: this.state.records || {},
        recommendationRecords: this.state.recommendationRecords || {},
        pending: keepPending,
        jobs: keepJobs,
        // QQ 消息编号只在仍发往同一接收人时有用；换接收人或重新开启后旧引用不再生效。
        messageToRecommendation: formatOnly ? (this.state.messageToRecommendation || {}) : {},
      }
      this._save()
      this._log('自动发送代读已绑定接收账号 ' + qq + '（' + (format === 'html' ? '网页版 HTML' : 'PDF') + '；从下一份完成的推荐/代读开始）')
    } else {
      if (this.state.lastRecommendationId == null) {
        this.state.lastRecommendationId = this._maxRecommendationId()
        this._log('旧版自动发送状态已接续：视频推荐从之后完成的那份开始发')
      }
      this._save()
    }
  }
  start() { if (this.timer) return; this.timer = setInterval(() => { void this.tick() }, this.intervalMs); this.timer.unref?.(); void this.tick() }
  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null } }
  getInfo() {
    const ids = Object.keys(this.state.records || {}).map(Number).sort((a, b) => b - a)
    const lastId = ids.find((id) => this.state.records[id]?.status === 'sent' || this.state.records[id]?.status === 'failed') || 0
    return { active: this.state.active, recipient: this.state.recipient, format: this.state.format, last: lastId ? { id: lastId, ...this.state.records[lastId] } : null, pending: this.state.pending.map((item) => ({ ...item })), pendingJobs: Object.keys(this.state.jobs || {}).length }
  }
  async tick() { if (this.busy) return; this.busy = true; try { await this._process() } catch (e) { this._log('自动发送检查失败：' + ((e && e.message) || e)) } finally { this.busy = false } }

  /** 供 QQ 私聊入口在提交自由对话之前调用；返回 null 表示不是指令，交回原流程。 */
  handleCommand(userId, text, { replyId = '' } = {}) {
    if (!this.state.active || String(userId) !== String(this.state.recipient)) return null
    const command = parseDeepReadCommand(text)
    if (!command) return null
    const st = this.getStatus()
    if (!st || !st.enabled || !st.autoShareEnabled || String(st.autoShareQq || '') !== this.state.recipient) return null
    let entry
    if (replyId) {
      const linked = Number((this.state.messageToRecommendation || {})[String(replyId)] || 0)
      if (linked) {
        entry = this.state.pending.find((item) => item.id === linked)
        if (!entry) return { handled: true, reply: '你引用的那条推荐已经不能发起深度带读了：可能已经在读、读过了，或者这条视频后来有了新推荐。回复「深读」可带读最新收到推荐的那条。' }
      } else if (!command.code) {
        return { handled: true, reply: '没有找到你引用的那条推荐，可能已经超过保存时间。回复「深读」可带读最新收到推荐的那条，或回复推荐卡上的编号，例如「深读 4821」。' }
      }
    }
    if (!entry && command.code) {
      entry = this.state.pending.find((item) => item.id === command.code)
      if (!entry) return { handled: true, reply: '没有找到编号为 ' + command.code + ' 的待深读视频。回复「深读」可以带读最新收到推荐的那条。' }
    } else if (!entry) {
      entry = this.state.pending[this.state.pending.length - 1]
      if (!entry) return { handled: true, reply: '现在没有等着深读的视频。先在视频页取得推荐，推荐发到这个 QQ 后，回复「深读」就能开始。' }
    }
    let queued = null
    try {
      const ts = typeof this.nextTimestamp === 'function' ? this.nextTimestamp() : this.now()
      queued = this.queueDeepRead(entry.conv, entry.id, ts)
    } catch (e) {
      this._log('QQ 回复发起深度带读失败：' + ((e && e.message) || e))
      return { handled: true, reply: '这次没能开始深度带读，请稍后再回复「深读」试一次。' }
    }
    // 无论是否排上，这条推荐都不能再重复触发；旧条目留给用户重试只会再次失败。
    this.state.pending = this.state.pending.filter((item) => item.id !== entry.id)
    if (!queued) {
      this._save()
      return { handled: true, reply: '《' + entry.title + '》现在不能开始深度带读：可能已经在读，或者之后又有了更新的推荐。可以到 CoRead 的视频列表里查看进度。' }
    }
    if (queued.existingId) {
      this._save()
      return { handled: true, reply: '《' + entry.title + '》之前已经深度带读过了，这次没有重复开始。可以在 CoRead 的视频列表里打开已有结果；想重读请到结果页点「重新代读」。' }
    }
    this.state.jobs[queued.id] = { conv: entry.conv, recommendationId: entry.id, title: entry.title, at: this.now() }
    const jobIds = Object.keys(this.state.jobs).sort((a, b) => (Number(this.state.jobs[a]?.at) || 0) - (Number(this.state.jobs[b]?.at) || 0))
    while (jobIds.length > MAX_PENDING) delete this.state.jobs[jobIds.shift()]
    this._save()
    try { if (this.onDeepReadQueued) this.onDeepReadQueued({ ...queued, key: entry.conv }) } catch (e) { this._log('通知扩展刷新深度代读失败：' + ((e && e.message) || e)) }
    this._log('QQ 回复发起深度带读：推荐 #' + entry.id + ' → 提问 #' + queued.id)
    return { handled: true, reply: '已开始深度带读《' + entry.title + '》。完成后会把结果发到这个 QQ。' }
  }

  async _process() {
    if (!this.state.active) return
    const status = this.getStatus()
    if (!status || !status.enabled || !status.autoShareEnabled || String(status.autoShareQq || '') !== this.state.recipient) return
    if (!status.connected) return                       // 没连上时先攒着，连上再发，不当成失败
    await this._processJobs()
    await this._processRecommendations()
    await this._processResults()
  }

  /** QQ 发起的深度代读没有生成结果时，在原 QQ 会话里说明，不让用户一直等文件。 */
  async _processJobs() {
    const jobs = this.state.jobs || {}
    for (const questionId of Object.keys(jobs)) {
      if (!this._isCurrentBinding()) return
      const job = jobs[questionId]
      let row = null
      try { row = this.store.db.prepare("SELECT status FROM messages WHERE role='assistant' AND reply_to = ? ORDER BY id DESC LIMIT 1").get(Number(questionId)) } catch { continue }
      if (!row) {
        // 提问本身已被归档删除：这次深度代读不会再有结果，别再永久等下去。
        let question = null
        try { question = this.store.db.prepare("SELECT status FROM messages WHERE id = ? AND role = 'user'").get(Number(questionId)) } catch { continue }
        if (!question) { delete jobs[questionId]; this._save() }
        continue
      }
      if (row.status === 'ok') { delete jobs[questionId]; this._save(); continue }
      if (row.status !== 'failed') continue
      const st = this.getStatus()
      if (!st || !st.connected) return
      try {
        await this.sendText(Number(this.state.recipient), '深度带读《' + (job.title || '这条视频') + '》这次没有完成，结果没有生成。可以在 CoRead 的视频列表里重试，或重新获取推荐后再回复「深读」。')
        delete jobs[questionId]; this._save()
        this._log('已告知 QQ 深度带读失败：提问 #' + questionId)
      } catch (e) {
        const msg = (e && e.message) || String(e)
        if (TRANSIENT_SEND_ERROR.test(msg)) { this._save(); return }
        delete jobs[questionId]; this._save()
        this._log('告知深度带读失败时发送失败：' + msg)
      }
    }
  }

  async _processRecommendations() {
    if (this.state.lastRecommendationId == null) { this.state.lastRecommendationId = this._maxRecommendationId(); this._save() }
    for (const item of this._pendingRecommendations()) {
      if (!this._isCurrentBinding()) return
      const st = this.getStatus()
      if (!st || !st.connected) return
      const known = this.state.recommendationRecords[item.id]
      if (known && (known.status === 'sent' || known.status === 'failed')) { this.state.lastRecommendationId = item.id; this._save(); continue }
      try {
        const sent = await this.sendText(Number(this.state.recipient), formatVideoRecommendationMessage(item.recommendation, item.id))
        const title = String(item.recommendation.title || item.bookTitle || '视频').trim() || '视频'
        // 记下推荐卡在 QQ 里的消息编号：用户引用这张卡回复「深读」时才知道指的是哪一条。
        const sentIds = Array.isArray(sent) ? sent : (sent && sent.message_id != null ? [sent.message_id] : [])
        for (const messageId of sentIds) {
          const key = String(messageId == null ? '' : messageId).trim()
          if (key) this.state.messageToRecommendation[key] = item.id
        }
        this.state.recommendationRecords[item.id] = { status: 'sent', title, conv: item.conv, at: this.now() }
        // 同一场视频只保留最近一次成功推荐可被深读；与 queueDeepVideoReading 只认最新推荐的规则一致。
        this.state.pending = this.state.pending.filter((p) => p.conv !== item.conv)
        this.state.pending.push({ id: item.id, conv: item.conv, title, at: this.now() })
        while (this.state.pending.length > MAX_PENDING) this.state.pending.shift()
        this.state.lastRecommendationId = item.id
        this._prune(); this._save()
        this._log('已自动发送视频推荐 #' + item.id + ' 给 ' + this.state.recipient)
      } catch (e) {
        const msg = (e && e.message) || String(e)
        if (TRANSIENT_SEND_ERROR.test(msg)) { this._save(); return }
        this.state.recommendationRecords[item.id] = { status: 'failed', error: msg.slice(0, 200), conv: item.conv, at: this.now() }
        this.state.lastRecommendationId = item.id
        this._prune(); this._save()
        this._log('自动发送视频推荐 #' + item.id + ' 失败：' + msg)
      }
    }
  }

  async _processResults() {
    const format = this.state.format === 'html' ? 'html' : 'pdf'
    const formatLabel = format === 'html' ? '网页版 HTML' : 'PDF'
    for (const id of this._pendingResultIds()) {
      if (!this._isCurrentBinding()) return
      const st = this.getStatus()
      if (!st || !st.connected) return
      let rec = this.state.records[id]
      if (rec && (rec.status === 'sent' || rec.status === 'failed')) { this.state.lastScannedId = id; this._save(); continue }
      try {
        const doc = this.getDocument(this.store, id)
        if (!rec || !rec.filePath || !fs.existsSync(rec.filePath) || rec.format !== format) {
          const exporter = format === 'html' ? this.exportHtml : this.exportPdf
          const exported = exporter({ title: doc.title, content: doc.content, scope: doc.reading?.scope || '', createdAt: doc.createdAt, exportsDir: this.exportsDir, now: this.now(), document: doc })
          rec = this.state.records[id] = { status: 'pending', format, fileName: exported.fileName, filePath: exported.filePath, bytes: exported.bytes, qq: this.state.recipient, at: this.now() }
          this._save()
        }
        await this.sendFile(Number(this.state.recipient), rec.filePath, rec.fileName)
        rec.status = 'sent'; rec.sentAt = this.now(); rec.error = ''
        try { await this.sendText(Number(this.state.recipient), '视频代读《' + doc.title + '》已整理成 ' + formatLabel + '，请查收，' + (format === 'html' ? '用浏览器打开就能读。' : '点开就能读。')) } catch {}
        this.state.lastScannedId = id; this._prune(); this._save()
        this._log('已自动发送代读 ' + formatLabel + ' #' + id + ' 给 ' + this.state.recipient)
      } catch (e) {
        const msg = (e && e.message) || String(e)
        if (TRANSIENT_SEND_ERROR.test(msg)) { this._save(); return }
        this.state.records[id] = { ...(rec || {}), status: 'failed', error: msg.slice(0, 200), qq: this.state.recipient, at: this.now() }
        this.state.lastScannedId = id; this._prune(); this._save()
        this._log('自动发送代读 ' + formatLabel + ' #' + id + ' 失败：' + msg)
      }
    }
  }
  _prune() {
    for (const key of ['records', 'recommendationRecords']) {
      const ids = Object.keys(this.state[key] || {}).map(Number).sort((a, b) => a - b)
      while (ids.length > MAX_STATE_RECORDS) delete this.state[key][ids.shift()]
    }
    const messageIds = Object.keys(this.state.messageToRecommendation || {})
    while (messageIds.length > MAX_MESSAGE_LINKS) delete this.state.messageToRecommendation[messageIds.shift()]
  }
}
