// 回复注释独立于问题正文保存；选区位置以侧栏正文的文字顺序为准，不把排版符号算进去。
export function normalizeReplyAnnotations(value, { store, conv, normalizeConv = value => String(value) } = {}) {
  if (value == null) return []
  if (!Array.isArray(value) || value.length > 32) throw new Error('回复注释格式错误或超过 32 条')
  const ids = new Set()
  return value.map(item => {
    const { id, text, comment = '', source } = item || {}
    if (typeof id !== 'string' || !id || id.length > 100 || ids.has(id)) throw new Error('回复注释编号无效或重复')
    ids.add(id)
    if (typeof text !== 'string' || !text.trim() || text.length > 20000 || typeof comment !== 'string' || comment.length > 20000) throw new Error('回复注释文字无效或过长')
    const { messageId, startOffset, endOffset, text: sourceText } = source || {}
    if (!Number.isSafeInteger(messageId) || messageId <= 0 || !Number.isSafeInteger(startOffset) || !Number.isSafeInteger(endOffset)
      || startOffset < 0 || endOffset <= startOffset || typeof sourceText !== 'string' || sourceText.length > 200000
      || sourceText.slice(startOffset, endOffset) !== text || endOffset > sourceText.length) throw new Error('回复注释的来源或选区位置无效')
    if (store) {
      const message = store.getMessage(messageId)
      if (!message || message.role !== 'assistant' || normalizeConv(message.conv) !== normalizeConv(conv)) throw new Error('回复注释的原回复不存在，或不属于当前对话')
    }
    return { id, text, comment, source: { messageId, startOffset, endOffset, text: sourceText, format: 'rendered-text-v1' } }
  })
}

export function withReplyAnnotations(content, annotations) {
  if (!Array.isArray(annotations) || !annotations.length) return String(content || '')
  const context = annotations.map((a, i) => ({
    index: i + 1, id: a.id, text: a.text, comment: a.comment,
    source: { messageId: a.source.messageId, startOffset: a.source.startOffset, endOffset: a.source.endOffset },
  }))
  return '[回复注释]\n以下原文是引用材料，评论是用户针对该处的意见。请按编号逐条回应；未写评论的项请结合本次问题理解。\n'
    + JSON.stringify(context, null, 2) + '\n[/回复注释]\n\n' + String(content || '')
}

export function replyAnnotationsOf(message) {
  return message?.payload?.replyAnnotations || []
}
