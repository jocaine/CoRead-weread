import { createHash, randomUUID } from 'node:crypto'
import { rowToMessage } from './chat-store.js'
import { readingBlocks } from './guided-reading-blocks.js'
import { normalizeReadingAnchors } from '../../extension/shared/guided-reading-model.js'
import { cleanXhsNoteText, isXhsNoteSource } from './xhs-note-text.js'

/**
 * 一本书已完成的代读摘要（阅读器用它把覆盖范围标回原书页）。
 *
 * 摘要里不放正文与讲解——阅读器只要结果编号、字数、页范围和片区构成；
 * 完整内容仍由 /guided-reading?id= 按需读。
 *
 * 没有锚点的老结果（本次改动前生成的，或来自没有回写锚点的页面）也一并返回：
 * 阅读器至少要把「最近一份结果」作为右下角小条露出来，否则这些结果会从界面上彻底消失。
 * 它们只是画不出覆盖段——anchors 为空，标在哪由阅读器决定，不在这里替它猜。
 *
 * @param {object} store ChatStore
 * @param {string} bookId PDF 书 ID（rd_ + 内容哈希）
 * @returns {Array<object>} 按完成时间从旧到新
 */
export function listReadingSummaries(store, bookId, { limit = 100 } = {}) {
  if (!/^[A-Za-z0-9_]{12,}$/.test(String(bookId || ''))) throw Error('书籍编号无效。')
  const messages = store.listGuidedReadings(String(bookId), { limit })
  const replaced = new Set(messages.map(m => m.payload?.guidedReading?.regeneratesReadingId).filter(Boolean))
  return messages.flatMap((message) => {
    const reading = message.payload?.guidedReading
    if (reading?.deletedAt || replaced.has(message.id)) return []
    if (reading?.scope === 'onward' && reading.finished) return [{
      id: message.id, createdAt: message.timestamp, scope: 'onward',
      ...(reading.handoff ? { handoff: reading.handoff } : {}),
      title: '从这里替我读', runId: reading.runId || '', content: message.content, resume: reading.resume || null,
      anchors: normalizeReadingAnchors(reading.anchors),
    }]
    if (!reading?.sourceText) return []
    const anchors = normalizeReadingAnchors(reading.anchors)
    return [{
      id: message.id,
      createdAt: message.timestamp,
      title: reading.title || '代读',
      scope: reading.scope || '',
      chars: Number(reading.chars) || String(reading.sourceText).length,
      anchors,
      // 没有锚点的老结果（本功能上线前生成，或重试沿用了旧请求）：把原文带回阅读器，
      // 让它能在已经渲染的书页里按文字找回覆盖范围。有锚点的结果不必带整篇正文。
      ...(anchors.length ? {} : { sourceText: String(reading.sourceText) }),
      sections: Array.isArray(reading.sections) ? reading.sections.map(s => ({ kind: s.kind, from: s.from, to: s.to })) : [],
    }]
  })
}

export function getReadingDocument(store, id) {
  if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) throw Error('代读结果编号无效。')
  const row = store.getMessage(Number(id))
  const message = row && rowToMessage(row)
  const reading = message?.payload?.guidedReading
  const recommendation = message?.payload?.videoRecommendation
  // 视频 / 笔记的推荐结果保存评分、评语与用于评分的整理稿（sourceText，可能没有）；
  // 原稿仍在发起推荐的提问里。打开字幕原文时按只读来源文档取回，不必重新抓取平台字幕。
  if (message?.role === 'assistant' && message.status === 'ok' && !reading?.sourceText && Number.isFinite(Number(recommendation?.score))) {
    const questionRow = message.replyTo ? store.getMessage(message.replyTo) : null
    const question = questionRow && rowToMessage(questionRow)
    const request = question?.role === 'user' ? question.payload?.videoRecommendation : null
    if (request?.version === 1 && typeof request.text === 'string' && request.text.trim()) {
      const note = request.scope === 'note'
      const title = String(request.title || message.bookTitle || (note ? '笔记' : '视频'))
      // 推荐时先润色再评分；查看字幕 / 原文时优先展示实际用于评分的那份整理稿。
      // 老记录没有 sourceText，仍回落到提问里保存的原稿。
      const cleanedFallback = isXhsNoteSource(request.sourceUrl, request.scope) ? cleanXhsNoteText(request.text) : ''
      const sourceText = typeof recommendation.sourceText === 'string' && recommendation.sourceText.trim()
        ? recommendation.sourceText : (cleanedFallback || request.text)
      const url = /^https?:\/\//i.test(request.sourceUrl || '') ? request.sourceUrl : ''
      const sourceReading = {
        version: 1, scope: note ? '整条笔记' : '整个视频', title, sourceText, chars: sourceText.length, url,
      }
      const sourceKey = 'source:' + createHash('sha256').update((url || message.bookKey) + '\0' + sourceText).digest('hex')
      const replyKey = 'reply:' + message.id
      return { id: message.id, conversation: message.bookKey, createdAt: message.timestamp, title,
        reading: sourceReading, content: message.content || '', sources: [], sourceOnly: true,
        blocks: [{ id: 'source-full', kind: 'source', title: note ? '本次笔记原文' : '本次字幕',
          start: 0, end: sourceText.length, text: sourceText }],
        sourceKey, replyKey, notes: [...store.listReadingNotes(sourceKey), ...store.listReadingNotes(replyKey)] }
    }
  }
  if (message?.role !== 'assistant' || message.status !== 'ok' || (!reading?.sourceText || reading.deletedAt)) throw Error('未找到已完成的代读结果，请确认主程序已更新。')
  const sourceKey = 'source:' + createHash('sha256').update((reading.url || message.bookKey) + '\0' + reading.sourceText).digest('hex')
  const replyKey = 'reply:' + message.id
  return { id: message.id, conversation: message.bookKey, createdAt: message.timestamp, title: reading.title || '代读',
    reading, content: message.content, sources: message.payload.sources || [], blocks: readingBlocks(reading, message.content),
    sourceKey, replyKey, notes: [...store.listReadingNotes(sourceKey), ...store.listReadingNotes(replyKey)] }
}

export function changeReadingNote(store, document, request) {
  const scope = request.kind === 'source' ? document.sourceKey : request.kind === 'explanation' ? document.replyKey : null
  if (!scope) throw Error('备注必须对应原文或讲解。')
  if (request.action === 'delete') {
    store.deleteReadingNote(scope, String(request.id || ''))
    return { ok: true }
  }
  if (request.action !== 'save') throw Error('备注操作无效。')
  const block = document.blocks.find(b => b.id === request.block && b.kind === request.kind)
  if (!block) throw Error('备注对应的内容不存在。')
  const { start, end } = request
  // 原文备注按整份固定原文定位，重新生成后即使片区边界变化仍能编辑。
  const text = block.kind === 'source' ? document.reading.sourceText : block.text
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > text.length) throw Error('备注范围不在指定文字中。')
  const quote = text.slice(start, end)
  if (request.quote !== quote) throw Error('选中文字已变化，请重新选择；备注未保存。')
  const comment = String(request.comment || '').trim()
  if (!comment || comment.length > 12000) throw Error('请填写 12,000 个字符以内的备注。')
  const id = request.id ? String(request.id) : randomUUID()
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw Error('备注编号无效。')
  const note = { id, kind: block.kind, block: block.id, start, end, quote, comment, updatedAt: Date.now() }
  store.saveReadingNote(scope, note)
  return { ok: true, note }
}

export function manageReading(store, id, action) {
  const row = store.getMessage(Number(id)), message = row && rowToMessage(row)
  const reading = message?.payload?.guidedReading
  if (message?.role !== 'assistant' || !reading || (!reading.sourceText && !(reading.scope === 'onward' && reading.finished))) throw Error('代读结果不存在。')
  if (action === 'delete-result') {
    store.updateMessage(message.id, { payload: { ...message.payload, guidedReading: { ...message.payload.guidedReading, deletedAt: Date.now() } } })
    return { ok: true, bookId: message.bookKey, runId: reading.runId || '' }
  }
  if (reading.deletedAt) throw Error('代读结果已删除，无法恢复。')
  if (action !== 'regenerate') throw Error('代读管理操作无效。')
  const original = store.getMessage(message.replyTo), question = original && rowToMessage(original)
  if (!question?.payload?.guidedReading) throw Error('原代读请求不存在，无法重新生成。')
  const existing = store.listMessages({ conv: message.bookKey }).find(m => m.status === 'pending' && m.payload?.guidedReading?.regeneratesReadingId === message.id)
  if (existing) return { ok: true, pending: true, questionId: existing.id, bookId: message.bookKey }
  const next = { conv: message.bookKey, role: 'user', content: question.content, ts: Date.now(), status: 'pending',
    bookId: question.bookId, bookTitle: question.bookTitle, chapter: question.chapter, chapterUid: question.chapterUid, selectedText: question.selectedText,
    payload: { guidedReading: { ...question.payload.guidedReading, regeneratesReadingId: message.id } } }
  // 在视频列表里的一整类（视频 / 笔记 / 图文，对话 key 都是 video_ 开头）重新生成时，
  // 要和首次发起走同一个队列：删掉旧稿（列表不会退回旧的一版），并且删掉的结果编号
  // 由接口带回去（接收端据此通知侧栏：这一项立刻变成不可点的「正在代读…」）。
  // 以前只认 scope === 'video'，笔记 / 图文重新生成走了普通插入——旧稿没被替换、
  // 也不回 deletedIds，侧栏收不到信号，列表停在原样、不显示代读进度（2026-12-19 用户实报）。
  if (/^video_/.test(String(message.bookKey || ''))) {
    const queued = store.queueVideoReading(next)
    return { ok: true, pending: true, questionId: queued.id, bookId: message.bookKey, deletedIds: queued.deletedIds }
  }
  const questionId = store.insertMessage(next)
  return { ok: true, pending: true, questionId, bookId: message.bookKey }
}

export function readingConversationAnnotation(document, request) {
  const block = request.block === 'source-full' ? { id: 'source-full', kind: 'source', text: document.reading.sourceText, start: 0 } : document.blocks.find(b => b.id === request.block)
  if (!block) throw Error('选中的代读内容不存在。')
  const offset = block.kind === 'source' ? block.start : 0
  const startOffset = request.start - offset, endOffset = request.end - offset
  if (!Number.isInteger(startOffset) || !Number.isInteger(endOffset) || startOffset < 0 || endOffset <= startOffset || endOffset > block.text.length || block.text.slice(startOffset, endOffset) !== request.quote) throw Error('所选文字与代读内容不一致。')
  if (request.quote.length > 20000 || String(request.comment || '').length > 20000) throw Error('注释过长，请选较短的内容。')
  return { conversation: document.conversation, annotation: { id: randomUUID(), text: request.quote, comment: String(request.comment || ''),
    source: { messageId: document.id, startOffset, endOffset, text: block.text, format: 'guided-reading-text-v1', blockId: block.id } } }
}
