import { numberedSourceUnits } from './reading-source-units.js'
// 代读页与本机服务共用的文字和定位规则；不依赖浏览器或磁盘。
export function readableText(value = '') {
  return String(value).replace(/^```[^\n]*\n([\s\S]*?)^```\s*$/gm, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '').replace(/^>\s?/gm, '').replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1').replace(/`([^`]+)`/g, '$1').trim()
}

/**
 * 新版逐段正文只允许两种行内强调（**加粗**、*斜体*，见 guided-reading.js 的 BITE_RULES）。
 *
 * 这里给出"去掉强调标记后的纯文本"，页面渲染与它必须逐字一致：结果页的备注/注释用
 * 这些字符偏移定位，标记多算少算一个字符，注释就会标到别的句子上。所以页面只认这两种
 * 标记（其它 Markdown 语法原样显示，不剥也不认），两边用同一条规则。
 */
export function emphasisText(value = '') {
  return String(value)
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
    .replace(/(^|[^\w*])\*([^*\n]+?)\*(?!\*)/g, '$1$2')
}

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

function unitsOf(body) {
  const units = []
  for (const paragraph of String(body).split(/\n+/).map(s => s.trim()).filter(Boolean)) {
    let current = ''
    for (const s of paragraph.match(/[^。！？!?]+[。！？!?]*|[。！？!?]+/g) || [paragraph]) {
      if (current.length >= 500) { units.push(current); current = '' }
      current += s
    }
    if (current) units.push(current)
  }
  return units
}

/**
 * 原文高亮：模型给的是这一段原文里的逐字片段（agent 侧 validateReadingBite 已核对过是原文
 * 里真有的字），这里换算成**相对原文块**的字符偏移，页面据此刻 `<span class="source-hit">`。
 * 对不上的跳过（旧结果没有这个字段；片段跨了原文里的换行也可能对不上）——画错位置比不画坏。
 */
function sourceHighlights(section, sourceText) {
  if (!Array.isArray(section?.highlights)) return []
  const out = []
  let from = 0
  const numbered = numberedSourceUnits(sourceText)
  for (const [index, quote] of section.highlights.entries()) {
    if (typeof quote !== 'string' || !quote) continue
    const unitId = section.highlightUnitIds?.[index]
    const unit = Number.isSafeInteger(unitId) ? numbered[unitId - 1] : null
    if (Number.isSafeInteger(unitId) && unit?.text !== quote) continue
    let at = unit ? unit.start : sourceText.indexOf(quote, from)
    if (at < 0) at = sourceText.indexOf(quote)
    if (at < 0) continue
    out.push({ start: at, end: at + quote.length })
    from = at + quote.length
  }
  return out
}

const CITATION_STANCES = new Set(['支持', '批驳', '转述', '举例'])
const CITATION_CHECK_STATUS = new Set(['原文可查', '需谨慎', '查无出处', '疑似断章取义', '语境不符', '未核实'])
/**
 * 原文里的"引述"标注：段里被引用的句子在**原文块内**的字符区间（相对偏移）。
 *
 * 2026-12-09 用户否掉"每段标题下列一份引述清单"（"这样向用户表示很奇怪"）后改成：
 * 不占正文一行，等读者展开原文时，被引述的句子自己带标注（下划线 + 悬停显示谁说的）。
 * agent 存的是原文全文里的绝对偏移，这里换算成本段原文块的相对偏移；跨段/越界/和硬事实
 * 高亮重叠的都不画（画错位置比不画坏）。
 */
function sourceCitations(section, first, last) {
  if (!Array.isArray(section?.citations)) return []
  const out = []
  for (const entry of section.citations) {
    const speaker = typeof entry?.speaker === 'string' ? entry.speaker.trim().slice(0, 40) : ''
    const quote = typeof entry?.quote === 'string' ? entry.quote.trim() : ''
    const start = Number(entry?.start), end = Number(entry?.end)
    if (!speaker || !quote || !CITATION_STANCES.has(entry?.stance)) continue
    if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) continue
    if (start < first.start || end > last.end) continue
    // 引述核查结论（谁说的之外，再说"这句引文本身靠不靠得住"）
    const status = CITATION_CHECK_STATUS.has(entry?.check?.status) ? entry.check.status : ''
    const finding = typeof entry?.check?.finding === 'string' ? entry.check.finding.trim().slice(0, 300) : ''
    out.push({ start: start - first.start, end: end - first.start, speaker, stance: entry.stance, quote,
      ...(status || finding ? { check: { ...(status ? { status } : {}), ...(finding ? { finding } : {}) } } : {}) })
  }
  out.sort((a, b) => a.start - b.start)
  const keep = []
  for (const cite of out) {
    if (keep.length && cite.start < keep[keep.length - 1].end) continue
    keep.push(cite)
  }
  return keep
}

export function readingBlocks(reading, content = '') {
  const source = String(reading.sourceText || '')
  let cursor = 0
  const units = (reading.units || unitsOf(source)).map(value => {
    const text = typeof value === 'string' ? value : value.text
    const start = source.indexOf(text, cursor)
    if (start < 0) throw Error('原文定位不完整，未展示推测范围。')
    cursor = start + text.length
    return { start, end: cursor }
  })
  // 兼容已经保存的第一版代读，不需要重新生成，旧讲解保留完整内容。
  const old = String(content).split(/\n---\n/)
  // 新版结果带 introduction / sections[].body，正文里可能有用 **加粗**、*斜体* 强调；
  // 结果页据此渲染 Markdown。text 则始终是"去掉强调标记"的纯文本——备注、注释和
  // 选中核对都拿它算字符偏移，渲染层与纯文本必须逐字对应（见 emphasisText 的注释）。
  // 旧版结果没有这些字段，只能从渲染后的 content 里拆，按原样纯文本处理。
  const hasIntro = typeof reading.introduction === 'string'
  const introduction = hasIntro ? reading.introduction : (old[0]?.split('\n\n').slice(1).join('\n\n') ?? '')
  const blocks = [{ id: 'intro', kind: 'explanation', title: '引入',
    text: hasIntro ? emphasisText(introduction) : readableText(introduction),
    ...(hasIntro && introduction.trim() ? { markdown: introduction } : {}) }]
  for (const [i, section] of (reading.sections || []).entries()) {
    const chunk = old[i + 1] || ''
    const title = section.title || chunk.match(/[|｜]/u) && chunk.split(/[|｜]/u).slice(1).join('｜').split('**')[0].trim() || `阅读片区 ${i + 1}`
    const hasBody = typeof section.body === 'string'
    const rawBody = hasBody ? section.body : chunk.split('\n').filter(line => !/^\*\*(?:📖|🤖|为什么|原文范围)/u.test(line) && !/^\[到原文读这里\]/u.test(line)).join('\n').trim()
    const first = units[section.from - 1], last = units[section.to - 1]
    if (!first || !last || section.to < section.from) throw Error('代读片区超出了保存的原文范围。')
    blocks.push({ id: `section-${i}`, kind: 'explanation', title, text: hasBody ? emphasisText(rawBody) : readableText(rawBody),
      ...(hasBody && rawBody.trim() ? { markdown: rawBody } : {}), mode: section.kind, reason: section.reason || '',
      // 程序核对后才插入的旧讨论用户原话（见 guided-reading.js 的 validateReadingBite）。页面按这段
      // 文字把“…”包起来加斜体；旧结果没有这个字段，照旧按普通引号显示。
      ...(Array.isArray(section.userQuotes) && section.userQuotes.some(quote => typeof quote === 'string' && quote.trim())
        ? { userQuotes: section.userQuotes.filter(quote => typeof quote === 'string' && quote.trim()) } : {}) })
    const sourceText = source.slice(first.start, last.end)
    const highlights = sourceHighlights(section, sourceText)
    // 引述标注放在原文块上：展开原文时才出现，不占正文阅读流一行（2026-12-09 用户否掉清单式展示）。
    // 和硬事实高亮重叠也保留——页面把两种标注按字符区间拆开、同一段文字可以同时带两种，
    // 不能因为重叠就整条不画（2026-12-10 用户实报"一个标识都没有了"就是这个过滤造成的）。
    const citations = sourceCitations(section, first, last)
    blocks.push({ id: `source-${i}`, kind: 'source', title, text: sourceText, start: first.start, end: last.end, mode: section.kind,
      ...(highlights.length ? { highlights } : {}),
      ...(citations.length ? { citations } : {}) })
  }
  return blocks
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
