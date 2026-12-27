/**
 * 代读结果：前后端共用的显示规则（唯一一份）。
 * 只放两端生产代码都调用的：加粗/斜体 HTML、结果页目录、原文范围锚点校验。
 * 后台专用的切块/字符定位/句子编号在 agent/lib/guided-reading-blocks.js 与 reading-source-units.js。
 */

const escapeHtml = text => String(text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
/**
 * 同一套强调规则的 HTML 版本（结果页用）。两个函数必须逐字对应：换成标签后文字节点
 * 拼起来要等于 emphasisText 的结果，否则备注偏移会错位。标签全部由这里生成，正文先转义。
 */
export function emphasisHtml(value = '') {
  return escapeHtml(value)
    .replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w*])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>')
}

/**
 * 结果页目录：从已整理好的 blocks 里挑出值得跳转的条目。
 *
 * 只列"读者会从头看"的东西——导语、逐段判断、页尾核查资料。原文块（source-*）
 * 是某一段的展开附件，不单独进目录；没有导语、没有资料时那两条也不出现。
 * 条目里的 targetId 就是结果页对应元素的 id（见 guided-reading-page.js 的 render）。
 * 条目太少（< 2）时页面不显示目录入口，所以这里只管"能跳什么"。
 *
 * @param {Array<{id:string,kind:string,text:string,title?:string,mode?:string}>} blocks readingBlocks() 的结果
 * @param {number} sourceCount 核查资料条数
 * @returns {Array<{targetId:string,title:string,mode:string}>}
 */
export function tocEntries(blocks = [], sourceCount = 0) {
  const entries = []
  const list = Array.isArray(blocks) ? blocks : []
  const intro = list.find(block => block?.id === 'intro' && block.kind === 'explanation')
  if (intro && String(intro.text || '').trim()) entries.push({ targetId: 'intro', title: '导语', mode: 'intro' })
  for (const block of list) {
    if (block?.kind !== 'explanation' || typeof block.id !== 'string' || !block.id.startsWith('section-')) continue
    entries.push({ targetId: block.id, title: String(block.title || '').trim() || '这一段', mode: block.mode || '' })
  }
  if (Number(sourceCount) > 0) entries.push({ targetId: 'sources', title: '核查资料', mode: 'sources' })
  return entries
}

/**
 * 代读覆盖范围在原文里的锚点（PDF 阅读器用：页号 + 页内字符偏移）。
 *
 * 为什么放在这个共用模块：这份数据的写入方是阅读器（划选那一刻），读它的有侧栏、
 * 接收端和结果页三处；不留在阅读器本地是因为重开阅读器之后还要能把范围标回来。
 * 只认纯整数与有限长度，坏数据一律丢弃——它会被渲染成书页上的标记，给错位置比不标更坏。
 *
 * @param {unknown} value 待校验的锚点数组
 * @returns {Array<{page:number,start:number,end:number}>} 合规锚点（最多 64 段）
 */
export function normalizeReadingAnchors(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const anchor of value.slice(0, 64)) {
    const page = anchor?.page
    const start = anchor?.start
    const end = anchor?.end
    // 只认 JSON 里的真数字：字符串 "3" 这种靠 Number() 也能转，但来源不可信，
    // 转出来的偏移一旦错位就会把标记画到别的段落上。
    if (typeof page !== 'number' || typeof start !== 'number' || typeof end !== 'number') continue
    if (!Number.isInteger(page) || page < 1 || page > 100000) continue
    if (!Number.isInteger(start) || start < 0 || !Number.isInteger(end) || end <= start) continue
    if (end - start > 200000) continue
    out.push({ page, start, end })
  }
  return out
}
