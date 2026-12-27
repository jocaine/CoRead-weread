/**
 * 代读结果的切块与字符定位（后台专用，前端不再调用；2026-12-27 从共享模块搬回）。
 * 前端结果页直接显示后台算好的块；导出 HTML 也用这里的规则。
 */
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
