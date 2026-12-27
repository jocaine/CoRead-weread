// 前后端共用的原文摘句定位（唯一一份）；其余浮窗文案/切段逻辑留在 extension/reading-source-preview.js。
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
