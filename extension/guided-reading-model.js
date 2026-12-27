/**
 * 代读结果页前端专用：注释角标顺序、注释分段。
 * 与后台共用的块/强调/锚点规则在 shared/guided-reading-model.js（唯一一份，前端这里再导出）。
 */
export {
  emphasisHtml, tocEntries, normalizeReadingAnchors,
} from './shared/guided-reading-model.js'

export function noteInBlock(note, block) {
  return note.kind === block.kind && (block.kind === 'source'
    ? note.start < block.end && note.end > block.start : note.block === block.id)
}

/**
 * 代读结果页的注释角标顺序：同一条结果的注释按它们在页面正文里出现的先后编号。
 * 结果块在页面里按 blocks 的顺序排（导语 → 逐段讲解 → 对应原文），所以先比块序号，
 * 同块再比起始位置。找不到所属块、或块类型对不上的注释在页面上没有可锚定的位置，不编号。
 *
 * @param {Array<{block:string,kind:string,start:number,end:number}>} notes
 * @param {Array<{id:string,kind:string}>} blocks
 * @returns {Array} 按页面出现顺序排好的新数组（不改入参）
 */
export function notesInReadingOrder(notes, blocks) {
  const order = new Map((blocks || []).map((block, index) => [block.id, { index, kind: block.kind }]))
  return (notes || [])
    .filter(note => order.get(note.block)?.kind === note.kind)
    .sort((a, b) => order.get(a.block).index - order.get(b.block).index || a.start - b.start || a.end - b.end)
}

export function noteSegments(block, notes) {
  const offset = block.kind === 'source' ? block.start : 0
  const relevant = notes.filter(n => noteInBlock(n, block))
  const cuts = [...new Set([0, block.text.length, ...relevant.flatMap(n => [Math.max(0, n.start - offset), Math.min(block.text.length, n.end - offset)])])].sort((a, b) => a - b)
  return cuts.slice(0, -1).map((start, i) => ({ text: block.text.slice(start, cuts[i + 1]),
    notes: relevant.filter(n => n.start - offset < cuts[i + 1] && n.end - offset > start).map(n => n.id) }))
}
