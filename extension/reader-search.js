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
