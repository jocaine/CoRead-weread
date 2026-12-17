import { matchBookPassages, normalizeForQuote, voiceQuoteVariants } from './voice-quote-match.js'

/** 旧引用没有位置记录时，只接受全书唯一的完整文字匹配，避免跳到同文的另一处。 */
export async function findUniqueText(doc, text, isCurrent = () => true) {
  const needle = String(text || '').replace(/\s/g, '')
  if (needle.length < 4) return { found: false, reason: 'short' }
  // 先接成全书文字。逐页匹配会漏掉跨页长引用，即使每个字都完全一致。
  const pages = []
  let bookText = ''
  for (let page = 1; page <= doc.numPages; page++) {
    if (!isCurrent()) return { found: false, reason: 'cancelled' }
    const pdfPage = await doc.getPage(page)
    const content = await pdfPage.getTextContent()
    if (!isCurrent()) return { found: false, reason: 'cancelled' }
    const raw = content.items.filter(it => typeof it.str === 'string').map(it => it.str).join('')
    const offsets = []
    let compact = ''
    for (let i = 0; i < raw.length; i++) {
      if (/\s/.test(raw[i])) continue
      offsets.push(i)
      compact += raw[i]
    }
    pages.push({ page, begin: bookText.length, end: bookText.length + compact.length, offsets })
    bookText += compact
  }
  const at = bookText.indexOf(needle)
  if (at < 0) return { found: false, reason: 'missing' }
  if (bookText.indexOf(needle, at + 1) >= 0) return { found: false, reason: 'ambiguous' }
  const anchors = pages.filter(p => p.begin < at + needle.length && p.end > at && p.end > p.begin).map(p => ({
    page: p.page,
    start: p.offsets[Math.max(at, p.begin) - p.begin],
    end: p.offsets[Math.min(at + needle.length, p.end) - p.begin - 1] + 1,
  }))
  // 起点用来滚动，完整的各页范围用来划线，不能只留下第一页。
  return { found: true, anchor: anchors[0], anchors }
}

// ── 语音近似找原文 ────────────────────────────────────────────────────────────
/** 与 voice-quote-match 的 normalizeForQuote 同一口径：留下可比较的字符。 */
const SEARCHABLE_CHAR = /[\p{L}\p{N}\p{M}]/u

/**
 * 把一页原文转成"只含可比较字符"的检索串，同时记下每个检索字符来自原文的哪个位置。
 * 匹配时用检索串，落到书页时再用这张表换回原文偏移（第几页 + 第几个字）。
 */
function searchCharsOf(raw) {
  let text = ''
  const offsets = []
  const lengths = []
  for (let i = 0; i < raw.length;) {
    const ch = String.fromCodePoint(raw.codePointAt(i))
    // 与 normalizeForQuote 一样先做全半角/大小写归一；一个原字符可能变成多个检索字符
    const norm = ch.normalize('NFKC').toLowerCase()
    for (const c of norm) {
      if (!SEARCHABLE_CHAR.test(c)) continue
      text += c
      offsets.push(i)
      lengths.push(ch.length)
    }
    i += ch.length
  }
  return { text, offsets: Uint32Array.from(offsets), lengths: Uint8Array.from(lengths) }
}

/**
 * 提取检索文字。默认整本；也支持只取一段页（from/to）——阅读器会先只取
 * 当前页附近几页，找不到再按需补整本（见 reader.js 的 getNearbyVoiceSearchModel）。
 * 这一步不依赖页面已经渲染；大书整本提取要逐页 getTextContent，所以别在打开书时就做。
 *
 * isCurrent 在逐页循环里检查：换书/关书后立即返回 cancelled，避免把上一本的位置用在新书上。
 */
export async function collectSearchBook(doc, isCurrent = () => true, opts = {}) {
  const from = Math.max(1, Math.trunc(Number(opts.from) || 1))
  const to = Math.min(doc.numPages, Math.trunc(Number(opts.to) || doc.numPages))
  const pages = []
  let text = ''
  for (let page = from; page <= to; page++) {
    if (!isCurrent()) return { cancelled: true, pages: [], text: '' }
    const pdfPage = await doc.getPage(page)
    const content = await pdfPage.getTextContent()
    if (!isCurrent()) return { cancelled: true, pages: [], text: '' }
    const raw = content.items.filter(it => typeof it.str === 'string').map(it => it.str).join('')
    const chars = searchCharsOf(raw)
    pages.push({
      page,
      begin: text.length,
      end: text.length + chars.text.length,
      offsets: chars.offsets,
      lengths: chars.lengths,
    })
    text += chars.text
  }
  return { cancelled: false, pages, text }
}

/** 检索串里的位置属于哪一页。落在边界上时归后一页（与逐页切分一致）。 */
function pageOfSearchIndex(pages, index) {
  for (const p of pages) {
    if (index >= p.begin && index < p.end) return p.page
  }
  return 0
}

/** 检索串范围 → 页内原始偏移锚点（可跨页，一段一条）。 */
function anchorsForSearchRange(book, start, end) {
  const out = []
  for (const p of book.pages) {
    if (p.end <= start) continue
    if (p.begin >= end) break
    const a = Math.max(start, p.begin)
    const b = Math.min(end, p.end)
    if (b <= a) continue
    const s = p.offsets[a - p.begin]
    const last = b - p.begin - 1
    const e = p.offsets[last] + p.lengths[last]
    if (e > s) out.push({ page: p.page, start: s, end: e })
  }
  return out
}

/**
 * 语音 → 书里最像的一段原文（有文字层的 PDF）。
 *
 * 判"能画"有三道闸：
 *   ① 分数 ≥ minScore（matchBookPassages 里筛）
 *   ② 候选句本身够长（太短的话任何常见词都能撞上）
 *   ③ 第二名必须明显更低（margin），否则宁可不选——同一句话在书里出现两次时，
 *      两处分数一样，硬选一处就会画到别的页上。
 *
 * preferPages 只用来解"当前页和远处一样像"：当前页那处不差太多时优先它；
 * 但若当前页的候选与另一处同样像，仍按 ambiguous 放弃。
 */
export function findApproximateText(book, transcript, opts = {}) {
  if (!book || book.cancelled) return { found: false, reason: 'cancelled' }
  const text = String(book.text || '')
  if (text.length < 8) return { found: false, reason: 'no-text' }
  const variants = voiceQuoteVariants(transcript)
  if (!variants.length) return { found: false, reason: 'short' }

  const minMargin = Number.isFinite(opts.minMargin) ? opts.minMargin : 0.05
  const preferSlack = Number.isFinite(opts.preferSlack) ? opts.preferSlack : 0.06
  const prefer = new Set((Array.isArray(opts.preferPages) ? opts.preferPages : []).map(Number))

  const all = matchBookPassages(text, variants, {
    minScore: opts.minScore,
    minOverlap: opts.minOverlap,
    maxCandidates: opts.maxCandidates,
  })
  if (!all.length) return { found: false, reason: 'missing' }

  const withPages = all.map(c => ({
    ...c,
    page: pageOfSearchIndex(book.pages, c.start),
    pageEnd: pageOfSearchIndex(book.pages, c.end - 1),
  }))
  const top = withPages[0]

  // 当前页附近有"不比第一名差太多"的候选时，只在那一组里比。否则仍看全书。
  let pool = withPages
  if (prefer.size) {
    const near = withPages.filter(c =>
      (prefer.has(c.page) || prefer.has(c.pageEnd)) && c.score >= top.score - preferSlack)
    if (near.length) pool = near
  }
  const best = pool[0]
  const second = pool[1]
  if (second && best.score - second.score < minMargin) {
    return { found: false, reason: 'ambiguous', score: best.score, runnerUp: second.score, page: best.page }
  }

  const anchors = anchorsForSearchRange(book, best.start, best.end)
  if (!anchors.length) return { found: false, reason: 'missing' }
  return {
    found: true,
    reason: 'matched',
    score: best.score,
    start: best.start,
    end: best.end,
    page: best.page,
    anchor: anchors[0],
    anchors,
    query: best.query,
  }
}
