/**
 * 视频代读结果自动发送到绑定的 QQ。
 * receiver 每 2 秒查一次库：只处理「绑定之后新完成」的代读结果；按所选格式把 Markdown
 * 导成 PDF 或单文件网页（HTML），留在 data/exports，再通过当前手机聊天连接发给绑定账号。
 * 状态写本机文件防重复。
 */
import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic } from '../agent/lib/atomic-write.js'
import { getReadingDocument } from '../agent/lib/guided-reading-document.js'
import { exportReadingPdf, exportReadingHtml } from './reading-export.js'

const VIDEO_RESULT = "role='assistant' AND status='ok' AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.guidedReading.scope') END = '整个视频'"

export class QqAutoShare {
  constructor({ stateFile, exportsDir, store, getStatus, sendFile, sendText, exportPdf = exportReadingPdf, exportHtml = exportReadingHtml, getDocument = getReadingDocument, log = (l) => console.log(l), intervalMs = 2000, now = () => Date.now() }) {
    this.exportPdf = exportPdf
    this.exportHtml = exportHtml
    this.getDocument = getDocument
    this.stateFile = stateFile
    this.exportsDir = exportsDir
    this.store = store
    this.getStatus = getStatus
    this.sendFile = sendFile
    this.sendText = sendText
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
      if (s && typeof s === 'object') return { active: !!s.active, recipient: String(s.recipient || ''), format: s.format === 'html' ? 'html' : 'pdf', lastScannedId: Number(s.lastScannedId || 0), records: s.records && typeof s.records === 'object' ? s.records : {} }
    } catch {}
    return { active: false, recipient: '', format: 'pdf', lastScannedId: 0, records: {} }
  }
  _save() {
    try { fs.mkdirSync(path.dirname(this.stateFile), { recursive: true }); writeFileAtomic(this.stateFile, JSON.stringify(this.state)) } catch (e) { this._log('保存自动发送状态失败：' + e.message) }
  }
  _maxResultId() {
    try { return Number(this.store.db.prepare(`SELECT COALESCE(MAX(id),0) AS id FROM messages WHERE ${VIDEO_RESULT}`).get().id) || 0 } catch { return 0 }
  }
  _pendingResultIds() {
    try { return this.store.db.prepare(`SELECT id FROM messages WHERE ${VIDEO_RESULT} AND id > ? ORDER BY id ASC LIMIT 20`).all(Number(this.state.lastScannedId || 0)).map(r => Number(r.id)) } catch { return [] }
  }

  /** 配置变化时调用：从关闭到绑定、换接收人或换格式，都只对之后完成的结果生效；重启时接着上次进度。 */
  configure(status) {
    const active = !!(status && status.enabled && status.autoShareEnabled && status.autoShareQq)
    const qq = active ? String(status.autoShareQq) : ''
    const format = status && status.autoShareFormat === 'html' ? 'html' : 'pdf'
    if (!active) { if (this.state.active) { this.state.active = false; this._save() } return }
    if (!this.state.active || this.state.recipient !== qq || this.state.format !== format) {
      this.state = { active: true, recipient: qq, format, lastScannedId: this._maxResultId(), records: this.state.records || {} }
      this._save()
      this._log('自动发送代读已绑定接收账号 ' + qq + '（' + (format === 'html' ? '网页版 HTML' : 'PDF') + '；从下一份完成的代读开始）')
    } else { this._save() }
  }
  start() { if (this.timer) return; this.timer = setInterval(() => { void this.tick() }, this.intervalMs); this.timer.unref?.(); void this.tick() }
  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null } }
  getInfo() {
    const ids = Object.keys(this.state.records || {}).map(Number).sort((a, b) => b - a)
    const lastId = ids.find((id) => this.state.records[id]?.status === 'sent' || this.state.records[id]?.status === 'failed') || 0
    return { active: this.state.active, recipient: this.state.recipient, format: this.state.format, last: lastId ? { id: lastId, ...this.state.records[lastId] } : null }
  }
  async tick() { if (this.busy) return; this.busy = true; try { await this._process() } catch (e) { this._log('自动发送检查失败：' + ((e && e.message) || e)) } finally { this.busy = false } }

  async _process() {
    if (!this.state.active) return
    const format = this.state.format === 'html' ? 'html' : 'pdf'
    const formatLabel = format === 'html' ? '网页版 HTML' : 'PDF'
    for (const id of this._pendingResultIds()) {
      const st = this.getStatus()
      if (!st || !st.enabled || !st.autoShareEnabled || String(st.autoShareQq) !== this.state.recipient) return
      if (!st.connected) return                       // 没连上时先攒着，连上再发，不当成失败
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
        if (/未连接|还没有连上|断开|not available|fetch failed/i.test(msg)) { this._save(); return }
        this.state.records[id] = { ...(rec || {}), status: 'failed', error: msg.slice(0, 200), qq: this.state.recipient, at: this.now() }
        this.state.lastScannedId = id; this._prune(); this._save()
        this._log('自动发送代读 ' + formatLabel + ' #' + id + ' 失败：' + msg)
      }
    }
  }
  _prune() { const ids = Object.keys(this.state.records || {}).map(Number).sort((a, b) => a - b); while (ids.length > 200) delete this.state.records[ids.shift()] }
}
