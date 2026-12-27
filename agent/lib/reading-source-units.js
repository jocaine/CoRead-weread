// 段内编号只用于选原句；位置仍以保存的原文字数为准，重复句也能准确定位。
export function numberedSourceUnits(text) {
  return Array.from(String(text || '').matchAll(/[^。！？!?\n]+[。！？!?]*|[。！？!?]+/gu), match => {
    const trimmed = match[0].trim()
    const start = match.index + match[0].indexOf(trimmed)
    return { text: trimmed, start, end: start + trimmed.length }
  }).filter(unit => unit.text).map((unit, index) => ({ id: index + 1, ...unit }))
}
