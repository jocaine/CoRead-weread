export function sourceReferenceCopy({ video = false, handoff = false, preview = false, context = false } = {}) {
  const material = video ? '字幕' : '原文'
  const voice = handoff ? '交代' : '讲解'
  return {
    help: `标黄的${voice}有对应${material}，鼠标停留或点击查看。`,
    title: preview ? '后文预览 · 这句预告对应的原文' : `这句${voice}对应的${material}`,
    detail: preview ? '这是从接读位置开始的后文，用来说明接下来读什么。'
      : `黄色标出与这句${voice}对应的内容。${context ? '其余文字是前后文。' : ''}`,
  }
}

// 用等长空格替换内部标记，保留备注使用的文字位置，同时找出可见句子的完整起止。
export function sentenceSourceAnchors(text, limit) {
  text = String(text || '')
  const plain = text.replaceAll('[原文]', '    ')
  const spans = [...plain.matchAll(/[^。！？!?…；;\n]+[。！？!?…；;]?/gu)]
    .map(m => ({ start: m.index + m[0].length - m[0].trimStart().length, end: m.index + m[0].trimEnd().length }))
    .filter(s => s.end > s.start)
  const out = []
  for (const [hit, match] of [...text.matchAll(/\[原文\]/g)].entries()) {
    if (hit >= limit) break
    let at = match.index - 1
    while (at >= 0 && /\s/.test(plain[at])) at--
    const span = spans.find(s => at >= s.start && at < s.end)
    if (!span) continue
    const previous = out.find(s => s.start === span.start && s.end === span.end)
    if (previous) previous.hits.push(hit)
    else out.push({ ...span, hits: [hit] })
  }
  return out
}

export function sourcePreviewParts(text, ranges, context = 90) {
  const valid = ranges.filter(r => Number.isSafeInteger(r?.start) && Number.isSafeInteger(r?.end)
    && r.start >= 0 && r.end > r.start && r.end <= text.length).sort((a, b) => a.start - b.start)
  // 每一处摘句各带前后文，远隔的两处不把中间整篇塞进浮窗。
  const windows = []
  for (const r of valid) {
    const start = Math.max(0, r.start - context), end = Math.min(text.length, r.end + context)
    const last = windows.at(-1)
    if (last && start <= last.end) last.end = Math.max(last.end, end)
    else windows.push({ start, end })
  }
  return windows.map(w => {
    const edges = [...new Set([w.start, w.end, ...valid.flatMap(r => [Math.max(w.start, r.start), Math.min(w.end, r.end)])
      .filter(n => n >= w.start && n <= w.end)])].sort((a, b) => a - b)
    return { before: w.start > 0, after: w.end < text.length, pieces: edges.slice(0, -1).map((start, i) => ({
      text: text.slice(start, edges[i + 1]), highlighted: valid.some(r => r.start < edges[i + 1] && r.end > start),
    })) }
  })
}
