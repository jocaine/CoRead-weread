// 同一次交代生成同时返回文字和原文编号；程序核对编号，绝不再让模型抄原文。
export function buildOnwardHandoff(raw, units) {
  let value
  try { value = JSON.parse(String(raw).replace(/^```(?:json)?\s*|\s*```$/g, '')) } catch { throw Error('代读交代未返回有效的文字与原文对应关系，请重试。') }
  if (!Array.isArray(value?.parts) || !value.parts.length) throw Error('代读交代缺少文字与原文对应关系。')
  const byId = new Map(units.map(u => [u.id, u]))
  let content = ''
  const parts = value.parts.map(part => {
    const text = typeof part?.text === 'string' ? part.text : ''
    if (!text.trim() || !['covered', 'preview', 'judgment'].includes(part.kind) || !Array.isArray(part.sourceIds)
      || part.sourceIds.some(id => !Number.isSafeInteger(id) || !byId.has(id))) throw Error('代读交代的原文编号或文字无效。')
    const sourceIds = [...new Set(part.sourceIds)]
    if (part.kind === 'judgment' ? sourceIds.length : !sourceIds.length || sourceIds.some(id => byId.get(id).kind !== part.kind)) {
      throw Error('代读交代混淆了已代读原文、后文预览或 AI 判断。')
    }
    const start = content.length
    content += text
    return { start, end: content.length, kind: part.kind, sourceIds }
  })
  const used = new Set(parts.flatMap(p => p.sourceIds))
  return { content, handoff: { version: 1, parts, units: units.filter(u => used.has(u.id)) } }
}

// 从已保存结果或进度恢复时，再核对文字范围；坏记录只显示普通交代，不制造错误映射。
export function validOnwardHandoff(value, content) {
  if (value?.version !== 1 || !Array.isArray(value.parts) || !Array.isArray(value.units)) return null
  try {
    const ids = new Set()
    for (const u of value.units) {
      if (!Number.isSafeInteger(u.id) || u.id <= 0 || ids.has(u.id) || typeof u.text !== 'string' || !u.text
        || !['covered', 'preview'].includes(u.kind)) return null
      ids.add(u.id)
    }
    let end = 0
    const parts = value.parts.map(p => {
      if (p.start !== end || !Number.isSafeInteger(p.end) || p.end <= p.start || p.end > content.length) throw Error()
      end = p.end
      return { text: content.slice(p.start, p.end), kind: p.kind, sourceIds: p.sourceIds }
    })
    if (end !== content.length) return null
    const checked = buildOnwardHandoff(JSON.stringify({ parts }), value.units)
    return checked.content === content ? checked.handoff : null
  } catch { return null }
}

export function handoffPartsInSelection(handoff, start, end) {
  return handoff.parts.filter(p => p.start < end && p.end > start)
}
