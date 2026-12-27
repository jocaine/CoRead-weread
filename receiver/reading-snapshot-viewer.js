/* CoRead 离线代读快照：随导出的 HTML 内嵌运行，不联网、不读取 chrome.*，只操作本文件内的数据。 */
;(() => {
  'use strict'
  const dataNode = document.getElementById('coread-reading-data')
  if (!dataNode) return
  let snapshot
  try { snapshot = JSON.parse(dataNode.textContent || '{}') } catch { return }
  const result = snapshot.result
  if (!result || !Array.isArray(result.blocks)) return
  const $ = (id) => document.getElementById(id)
  const make = (tag, className = '', text = '') => { const el = document.createElement(tag); el.className = className; el.textContent = text; return el }
  const safeUrl = (value) => { try { const u = new URL(String(value)); return /^https?:$/.test(u.protocol) ? u.href : '' } catch { return '' } }
  const isVideo = String(result.reading && result.reading.scope || '') === '整个视频'
  const isNote = result.reading && result.reading.scope === '整条笔记'
  const deepReading = result.reading && result.reading.deepReading === true
  const SRC = isVideo ? '字幕' : '原文'
  const notes = result.notes || []
  let noteSeq = 0

  // ── 目录 ───────────────────────────────────────────────────────────────
  const toc = { entries: Array.isArray(snapshot.toc) ? snapshot.toc : [], buttons: [], open: false }
  function syncTocCurrent() {
    const scroll = $('reading-scroll'); if (!scroll || !toc.buttons.length) return 0
    const line = scroll.getBoundingClientRect().top + 16
    let current = 0
    toc.entries.forEach((entry, index) => { const target = document.getElementById(entry.targetId); if (target && target.getBoundingClientRect().top <= line) current = index })
    toc.buttons.forEach((button, index) => { if (index === current) button.setAttribute('aria-current', 'location'); else button.removeAttribute('aria-current') })
    return current
  }
  function placeToc() {
    const panel = $('toc-panel'), toggle = $('toc-btn'); if (!panel || !toggle) return
    const rect = toggle.getBoundingClientRect(); const top = Math.round(rect.bottom + 8)
    panel.style.top = top + 'px'; panel.style.right = Math.max(12, Math.round(innerWidth - rect.right)) + 'px'; panel.style.maxHeight = Math.max(180, Math.min(560, innerHeight - top - 16)) + 'px'
  }
  function openToc() {
    if (toc.open || !toc.entries.length) return
    if ($('workspace').dataset.front !== 'result') showPage('result')
    placeToc(); const panel = $('toc-panel'); if (!panel) return
    const current = syncTocCurrent(); panel.hidden = false; toc.open = true; $('toc-btn').setAttribute('aria-expanded', 'true')
    ;(toc.buttons[current] || toc.buttons[0])?.focus({ preventScroll: true })
  }
  function closeToc(returnFocus = false) {
    const panel = $('toc-panel'); if (!panel || !toc.open) return
    panel.hidden = true; toc.open = false; $('toc-btn').setAttribute('aria-expanded', 'false'); if (returnFocus) $('toc-btn').focus()
  }
  function jumpTocTo(targetId) {
    const target = document.getElementById(targetId); closeToc(); if (!target) return
    const scroll = $('reading-scroll'); const topbar = document.querySelector('.topbar'); const offset = (topbar ? topbar.getBoundingClientRect().height : 0) + 12
    const delta = target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - offset
    scroll.scrollTop = Math.max(0, scroll.scrollTop + delta)
    const focusTarget = target.querySelector('h2, summary, .reading-copy') || target
    if (!focusTarget.hasAttribute('tabindex')) focusTarget.tabIndex = -1
    focusTarget.focus({ preventScroll: true })
  }
  function buildToc() {
    const list = $('toc-list'); if (!list) return
    list.replaceChildren(); toc.buttons = []
    for (const entry of toc.entries) {
      const item = make('li', 'toc-item'); const button = document.createElement('button'); button.type = 'button'
      button.append(make('span', 'toc-label', entry.title))
      if (entry.mode === 'read') button.append(make('span', 'toc-mode', '亲读'))
      button.addEventListener('click', () => jumpTocTo(entry.targetId)); item.append(button); list.append(item); toc.buttons.push(button)
    }
    const show = toc.entries.length >= 2; const toggle = $('toc-btn'); if (toggle) toggle.hidden = !show
    if (!show) closeToc()
  }

  // ── 文字节点切分：给讲解里的 [原文] 句、引述、核查角标做标记，不改变正文任何一个字。 ──
  function wrapTextRange(root, start, end, create) {
    if (!(end > start)) return
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); const nodes = []; let pos = 1000000000
    // 只统计可见正文：不是所有节点都从 0 开始（aria 隐藏的标记等不会先出现）。重新从 0 累加。
    pos = 0; const all = []
    while (walker.nextNode()) { const node = walker.currentNode; all.push({ node, pos }); pos += node.data.length }
    for (const item of all) { const from = Math.max(start, item.pos), to = Math.min(end, item.pos + item.node.data.length); if (from < to) nodes.push({ node: item.node, from: from - item.pos, to: to - item.pos }) }
    for (const { node, from, to } of nodes.reverse()) { const range = document.createRange(); range.setStart(node, from); range.setEnd(node, to); try { range.surroundContents(create()) } catch {} }
  }
  function wrapOccurrences(root, needle, create) {
    if (!needle) return 0
    const hits = []; const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) { const node = walker.currentNode; for (let at = node.data.indexOf(needle); at >= 0; at = node.data.indexOf(needle, at + needle.length)) hits.push({ node, at }) }
    let n = 0
    for (const { node, at } of hits.reverse()) { const range = document.createRange(); range.setStart(node, at); range.setEnd(node, at + needle.length); try { range.surroundContents(create()); n++ } catch {} }
    return n
  }
  function sentenceAnchors(text, limit) {
    text = String(text || ''); const plain = text.replaceAll('[原文]', '    ')
    const spans = [...plain.matchAll(/[^。！？!?…；;\n]+[。！？!?…；;]?/gu)].map(m => ({ start: m.index + m[0].length - m[0].trimStart().length, end: m.index + m[0].trimEnd().length })).filter(s => s.end > s.start)
    const out = []
    for (const [hit, match] of [...text.matchAll(/\[原文\]/g)].entries()) {
      if (hit >= limit) break
      let at = match.index - 1; while (at >= 0 && /\s/.test(plain[at])) at--
      const span = spans.find(s => at >= s.start && at < s.end); if (!span) continue
      const prev = out.find(s => s.start === span.start && s.end === span.end)
      if (prev) prev.hits.push(hit); else out.push({ ...span, hits: [hit] })
    }
    return out
  }
  // ── 讲解 ↔ 原文：原文页里被讲解引用到的范围，悬停/点击可看对应讲解并跳回代读结果 ──
  // 数据来源：每个 source-N 块带 start（在整篇源文里的偏移）和 highlights（块内偏移）。
  // 键 source-N:i = 第 N 段的第 i 处高亮，和讲解块里 [原文] 的 data-hits 序号一一对应。
  const sourceRefs = new Map()
  let sourceQuoteSeq = 0
  function buildSourceRefs() {
    sourceRefs.clear()
    for (const explanation of result.blocks) {
      if (!String(explanation.id || '').startsWith('section-')) continue
      const source = result.blocks.find(b => b.kind === 'source' && b.id === String(explanation.id).replace('section-', 'source-'))
      if (!source || !Array.isArray(source.highlights) || !source.highlights.length) continue
      const sentences = sentenceAnchors(explanation.text, source.highlights.length)
      const byHit = new Map()
      for (const sentence of sentences) for (const hit of sentence.hits) byHit.set(hit, explanation.text.slice(sentence.start, sentence.end).replace(/\s*\[原文\]/g, '').replace(/\s+([，。；：！？])/g, '$1').trim())
      const sourceText = String(result.reading && result.reading.sourceText || '')
      const base = Number.isFinite(source.start) ? Number(source.start) : (source.text ? sourceText.indexOf(String(source.text)) : -1) >= 0 ? sourceText.indexOf(String(source.text)) : null
      source.highlights.forEach((hit, index) => {
        const start = Number(hit && hit.start), end = Number(hit && hit.end)
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) return
        sourceRefs.set(source.id + ':' + index, {
          key: source.id + ':' + index, hit: index, explanationId: explanation.id,
          sentence: byHit.get(index) || '', title: String(explanation.title || ''),
          ...(base != null ? { start: base + start, end: base + end } : {}),
        })
      })
    }
  }
  /** 原文全文里被讲解引用的范围：常驻标黄（和讲解句里的标黄同色），每段可独立交互。 */
  function decorateFullSource(copy) {
    const ranges = [...sourceRefs.values()].filter(r => Number.isFinite(r.start) && Number.isFinite(r.end))
    if (!ranges.length) return
    const points = new Set([0, String(copy.textContent || '').length]); for (const r of ranges) { points.add(r.start); points.add(r.end) }
    const sorted = [...points].sort((a, b) => a - b); const pieces = []
    for (let i = 0; i < sorted.length - 1; i++) {
      const start = sorted[i], end = sorted[i + 1]; if (end <= start) continue
      const refs = ranges.filter(r => start >= r.start && end <= r.end)
      if (refs.length) pieces.push({ start, end, refs })
    }
    for (const piece of pieces.sort((a, b) => b.start - a.start)) {
      wrapTextRange(copy, piece.start, piece.end, () => {
        const span = make('span', 'source-used'); span.dataset.refs = piece.refs.map(r => r.key).join(',')
        span.tabIndex = 0; span.setAttribute('role', 'button'); span.setAttribute('aria-label', '查看引用这段' + SRC + '的讲解'); span.setAttribute('aria-haspopup', 'dialog')
        return span
      })
    }
  }

  function decorateSourceMarks(copy, block) {
    const source = result.blocks.find(b => b.id === String(block.id).replace('section-', 'source-'))
    const anchors = sentenceAnchors(block.text, source && source.highlights ? source.highlights.length : 0)
    wrapOccurrences(copy, '[原文]', () => { const el = make('span', 'source-marker-token'); el.hidden = true; return el })
    for (const anchor of anchors.slice().reverse()) {
      wrapTextRange(copy, anchor.start, anchor.end, () => {
        const mark = make('span', 'source-mark'); mark.dataset.hits = anchor.hits.join(','); mark.dataset.sourceGroup = anchor.start + ':' + anchor.end
        mark.setAttribute('role', 'button'); mark.setAttribute('aria-label', '查看这句话对应的原文'); mark.setAttribute('aria-haspopup', 'dialog'); mark.tabIndex = 0
        return mark
      })
    }
  }
  function decorateSourceAnnotations(root, block) {
    const hits = (Array.isArray(block.highlights) ? block.highlights : []).filter(h => Number.isInteger(h.start) && Number.isInteger(h.end) && h.end > h.start).map((hit, index) => ({ ...hit, index }))
    const cites = (Array.isArray(block.citations) ? block.citations : []).filter(c => Number.isInteger(c.start) && Number.isInteger(c.end) && c.end > c.start)
    if (!hits.length && !cites.length) return
    const points = new Set([0, String(block.text || '').length]); for (const item of [...hits, ...cites]) { points.add(item.start); points.add(item.end) }
    const sorted = [...points].sort((a, b) => a - b); const pieces = []
    for (let i = 0; i < sorted.length - 1; i++) { const start = sorted[i], end = sorted[i + 1]; if (end <= start) continue; const hit = hits.find(item => start >= item.start && end <= item.end); const cite = cites.find(item => start >= item.start && end <= item.end); if (hit || cite) pieces.push({ start, end, hit, cite }) }
    for (const piece of pieces.sort((a, b) => b.start - a.start)) {
      wrapTextRange(root, piece.start, piece.end, () => {
        const span = make('span', [piece.hit ? 'source-hit' : '', piece.cite ? 'source-cite' : ''].filter(Boolean).join(' '))
        if (piece.hit) { span.dataset.hit = String(piece.hit.index); span.dataset.hitRefs = block.id + ':' + piece.hit.index }
        if (piece.cite) { span.tabIndex = 0; span.dataset.cite = '作者' + piece.cite.stance + '：' + piece.cite.speaker; if (piece.cite.check?.status) span.dataset.check = piece.cite.check.status; if (piece.cite.check?.finding) span.dataset.finding = piece.cite.check.finding; span.setAttribute('role', 'note'); span.setAttribute('aria-label', '引述：作者' + piece.cite.stance + ' ' + piece.cite.speaker) }
        return span
      })
    }
  }
  function decorateCitations(root) {
    const known = new Set((result.sources || []).map(s => Number(s.n))); if (!known.size) return
    const hits = []; const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); const re = /\[(\d{1,4})\]/g
    while (walker.nextNode()) { const node = walker.currentNode; re.lastIndex = 0; let m; while ((m = re.exec(node.data))) { const n = Number(m[1]); if (known.has(n)) hits.push({ node, at: m.index, end: m.index + m[0].length, n, digits: m[1] }) } }
    for (const hit of hits.reverse()) { const range = document.createRange(); range.setStart(hit.node, hit.at); range.setEnd(hit.node, hit.end); const marker = make('button', 'cite'); marker.type = 'button'; marker.dataset.n = String(hit.n); marker.setAttribute('aria-label', '核查资料 ' + hit.n); try { range.surroundContents(marker); marker.replaceChildren(make('span', 'cite-bracket', '['), make('span', 'cite-num', hit.digits), make('span', 'cite-bracket', ']')) } catch {} }
  }

  // ── 对应原文浮窗：悬停/点击/键盘聚焦讲解里标黄的句子都能看来源。 ───────────────
  const sourceTip = make('div', 'source-preview'); sourceTip.id = 'reading-source-preview'; sourceTip.setAttribute('role', 'dialog'); sourceTip.setAttribute('aria-label', '对应原文'); sourceTip.hidden = true; document.body.append(sourceTip)
  function sourcePreviewParts(text, ranges, context = 90) {
    const valid = ranges.filter(r => Number.isSafeInteger(r?.start) && Number.isSafeInteger(r?.end) && r.start >= 0 && r.end > r.start && r.end <= text.length).sort((a, b) => a.start - b.start)
    const windows = []
    for (const r of valid) { const start = Math.max(0, r.start - context), end = Math.min(text.length, r.end + context); const last = windows.at(-1); if (last && start <= last.end) last.end = Math.max(last.end, end); else windows.push({ start, end }) }
    return windows.map(w => { const edges = [...new Set([w.start, w.end, ...valid.flatMap(r => [Math.max(w.start, r.start), Math.min(w.end, r.end)]).filter(n => n >= w.start && n <= w.end)])].sort((a, b) => a - b); return { before: w.start > 0, after: w.end < text.length, pieces: edges.slice(0, -1).map((start, i) => ({ text: text.slice(start, edges[i + 1]), highlighted: valid.some(r => r.start < edges[i + 1] && r.end > start) })) } })
  }
  let tipOwner = null, hideTimer = null, activeSourceRanges = [], tipPinned = false
  function clearSourceRangeHits() { for (const el of activeSourceRanges) el.classList.remove('is-active'); activeSourceRanges = [] }
  function clearTip() { clearTimeout(hideTimer); if (tipOwner) for (const el of document.querySelectorAll('.source-mark.is-source-active')) el.classList.remove('is-source-active'); clearSourceRangeHits(); sourceTip.hidden = true; tipOwner = null; tipPinned = false }
  function scheduleTipHide() {
    clearTimeout(hideTimer)
    if (!tipPinned) hideTimer = setTimeout(clearTip, 160)
  }
  function showTip(mark, pin = false) {
    clearTimeout(hideTimer)
    if (tipPinned && !pin) return
    const copy = mark.closest('.reading-copy'); const block = copy && result.blocks.find(b => b.id === copy.dataset.block); if (!block) return
    if (tipOwner?.closest('.reading-copy') === copy && tipOwner.dataset.sourceGroup === mark.dataset.sourceGroup) {
      tipPinned ||= pin
      return
    }
    const source = result.blocks.find(b => b.id === String(block.id).replace('section-', 'source-'))
    if (!source) return
    const hits = mark.dataset.hits.split(',')
    const ranges = hits.map(n => source.highlights?.[Number(n)]).filter(Boolean)
    const excerpts = sourcePreviewParts(source.text, ranges)
    if (!excerpts.length) return
    clearTip()
    tipOwner = mark; tipPinned = pin
    const marks = [...copy.querySelectorAll('.source-mark')].filter(other => other.dataset.sourceGroup === mark.dataset.sourceGroup)
    for (const el of marks) el.classList.add('is-source-active')
    // 讲解句标黄的同时，把原文块里对应的那一处、以及原文页全文里对应的那一处点亮（原文页常驻标黄，这里只加亮）。
    const wanted = new Set(hits.map(n => source.id + ':' + n))
    activeSourceRanges = [...document.querySelectorAll('#reading-document .source-hit[data-hit-refs], #source-reader-content .source-used')].filter(el => el.classList.contains('source-used')
      ? el.dataset.refs.split(',').some(k => wanted.has(k)) : wanted.has(el.dataset.hitRefs))
    for (const el of activeSourceRanges) el.classList.add('is-active')
    const context = excerpts.some(e => e.pieces.some(p => !p.highlighted))
    sourceTip.replaceChildren(make('p', 'source-preview-title', isVideo ? '这句讲解对应的字幕' : '这句讲解对应的原文'), make('p', 'source-preview-explanation', '黄色标出与这句讲解对应的内容。' + (context ? '其余文字是前后文。' : '')))
    const actions = make('div', 'source-preview-actions')
    const target = activeSourceRanges.find(el => el.classList.contains('source-used'))
    if (target) {
      target.id ||= 'quote-' + ++sourceQuoteSeq
      const jump = make('a', '', '在' + SRC + '中定位')
      jump.href = '#' + target.id
      jump.addEventListener('click', event => {
        event.preventDefault()
        showPage('reader')
        const scroll = $('source-reader-scroll')
        const line = target.getClientRects()[0]
        if (line) {
          const top = scroll.scrollTop + line.top - scroll.getBoundingClientRect().top - scroll.clientHeight / 3
          scroll.scrollTo({ top, behavior: 'instant' })
        }
      })
      actions.append(jump)
    }
    const originalUrl = safeUrl(result.reading?.url)
    if (originalUrl) {
      const link = make('a', '', isVideo ? '打开原视频' : '打开原出处')
      link.href = originalUrl; link.target = '_blank'; link.rel = 'noopener noreferrer'
      actions.append(link)
    }
    if (actions.childElementCount) sourceTip.append(actions)
    for (const excerpt of excerpts) { const p = make('p', 'source-preview-copy'); if (excerpt.before) p.append(document.createTextNode('…')); for (const piece of excerpt.pieces) p.append(piece.highlighted ? make('mark', '', piece.text) : document.createTextNode(piece.text)); if (excerpt.after) p.append(document.createTextNode('…')); sourceTip.append(p) }
    sourceTip.hidden = false
    if (!placeSourcePopover(sourceTip, marks)) return clearTip()
    revealSourceHighlight(sourceTip)
  }
  document.addEventListener('pointerover', event => { const mark = event.target.closest?.('.source-mark'); if (mark) { clearTimeout(hideTimer); showTip(mark); return } const cite = event.target.closest?.('.source-cite'); if (cite) showCiteTip(cite) })
  document.addEventListener('pointerout', event => { if (event.target.closest?.('.source-mark') && !event.relatedTarget?.closest?.('.source-mark')) scheduleTipHide(); if (event.target.closest?.('.source-cite') && !event.relatedTarget?.closest?.('.source-cite')) hideCiteTip() })
  document.addEventListener('focusin', event => { const mark = event.target.closest?.('.source-mark'); if (mark) showTip(mark); const cite = event.target.closest?.('.source-cite'); if (cite) showCiteTip(cite) })
  document.addEventListener('focusout', event => { if (event.target.closest?.('.source-mark')) scheduleTipHide(); if (event.target.closest?.('.source-cite')) hideCiteTip() })
  document.addEventListener('click', event => { const mark = event.target.closest?.('.source-mark'); if (mark) { showTip(mark, true); return } const cite = event.target.closest?.('button.cite'); if (cite) jumpToSource(Number(cite.dataset.n)) })
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      if (sourceTip.contains(event.target)) tipOwner?.focus({ preventScroll: true })
      clearTip(); closeToc(true)
    }
    const mark = event.target.closest?.('.source-mark')
    if (mark && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault()
      showTip(mark, true)
      sourceTip.querySelector('a')?.focus({ preventScroll: true })
    }
  })
  sourceTip.addEventListener('pointerenter', () => clearTimeout(hideTimer)); sourceTip.addEventListener('pointerleave', scheduleTipHide)
  document.addEventListener('scroll', event => { if (!sourceTip.contains(event.target)) clearTip() }, true)
  window.addEventListener('resize', () => { closeToc(); clearTip() })

  // ── 原文页反向交互：原文页里常驻标黄的范围，悬停/点击/聚焦时显示引用它的讲解句，可一键跳回 ──
  const refTip = make('div', 'source-preview source-ref-preview'); refTip.id = 'reading-explanation-preview'; refTip.setAttribute('role', 'dialog'); refTip.setAttribute('aria-label', '这段原文对应的讲解'); refTip.hidden = true; document.body.append(refTip)
  const refStyle = document.createElement('style')
  refStyle.textContent = '.source-used{background:linear-gradient(transparent 48%,var(--source-band) 48%,var(--source-band) 94%,transparent 94%);border-radius:4px;cursor:help;box-decoration-break:clone;-webkit-box-decoration-break:clone;transition:background-color 120ms ease-out}.source-used.is-active,.source-used.is-source-active,.source-used:active{background:var(--source-band-active)}.source-used:focus-visible{outline:2px solid var(--focus);outline-offset:2px;box-shadow:none}#reading-explanation-preview{z-index:45;max-height:min(440px,calc(100vh - 24px))}.source-ref-item+.source-ref-item{margin-top:12px;padding-top:10px;border-top:1px solid var(--hairline)}.source-ref-sentence{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}.source-ref-jump{margin-top:6px;padding:4px 10px;font:inherit;font-size:12px;line-height:1.6;color:var(--accent-text);background:var(--canvas);border:1px solid var(--hairline);border-radius:8px;cursor:pointer}.source-ref-jump:hover{background:var(--fill-1)}'
  document.head.append(refStyle)
  let refHideTimer = null, activeRefSpans = []
  function clearRefActives() { for (const el of activeRefSpans) el.classList.remove('is-source-active'); activeRefSpans = [] }
  function hideRefTip() { clearTimeout(refHideTimer); clearRefActives(); refTip.hidden = true }
  function showRefTip(span) {
    clearTimeout(refHideTimer)
    const keys = String(span.dataset.refs || '').split(',').filter(Boolean)
    const items = keys.map(k => sourceRefs.get(k)).filter(Boolean)
    if (!items.length) return hideRefTip()
    for (const el of activeRefSpans) el.classList.remove('is-source-active')
    activeRefSpans = [...document.querySelectorAll('#source-reader-content .source-used')].filter(el => String(el.dataset.refs || '').split(',').some(k => keys.includes(k)))
    for (const el of activeRefSpans) el.classList.add('is-source-active')
    refTip.replaceChildren(make('p', 'source-preview-title', '这段' + SRC + '对应的讲解'), make('p', 'source-preview-explanation', '黄色标出的是讲解用到的' + SRC + '。点击「看讲解」跳回代读结果里引用的那段。'))
    const seen = new Set()
    for (const item of items) {
      const id = item.explanationId + ':' + item.hit; if (seen.has(id)) continue; seen.add(id)
      const box = make('div', 'source-ref-item')
      const sentence = String(item.sentence || item.title || '查看对应讲解')
      box.append(make('p', 'source-ref-sentence', sentence.length > 180 ? sentence.slice(0, 180) + '…' : sentence))
      const jump = make('button', 'source-ref-jump', '看讲解 →'); jump.type = 'button'
      jump.addEventListener('click', event => { event.stopPropagation(); hideRefTip(); jumpToExplanation(item.explanationId, item.hit) })
      box.append(jump); refTip.append(box)
    }
    refTip.hidden = false
    const box = span.getBoundingClientRect(), tw = refTip.offsetWidth, th = refTip.offsetHeight
    let left = Math.min(innerWidth - tw - 12, Math.max(12, box.left)), top = box.bottom + 8
    if (top + th > innerHeight - 12) top = Math.max(12, box.top - th - 8)
    top = Math.max(12, Math.min(innerHeight - th - 12, top))
    refTip.style.left = Math.max(12, left) + 'px'; refTip.style.top = top + 'px'
  }
  document.addEventListener('pointerover', event => { const span = event.target.closest?.('.source-used'); if (span) { clearTimeout(refHideTimer); showRefTip(span) } })
  document.addEventListener('pointerout', event => { if (event.target.closest?.('.source-used') && !event.relatedTarget?.closest?.('.source-used')) { clearTimeout(refHideTimer); refHideTimer = setTimeout(hideRefTip, 160) } })
  document.addEventListener('focusin', event => { const span = event.target.closest?.('.source-used'); if (span) showRefTip(span) })
  document.addEventListener('focusout', event => { if (event.target.closest?.('.source-used')) { clearTimeout(refHideTimer); refHideTimer = setTimeout(hideRefTip, 160) } })
  document.addEventListener('click', event => { const span = event.target.closest?.('.source-used'); if (span) { showRefTip(span); return } })
  document.addEventListener('keydown', event => { const span = event.target.closest?.('.source-used'); if (span && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); showRefTip(span) } if (event.key === 'Escape') hideRefTip() })
  refTip.addEventListener('pointerenter', () => clearTimeout(refHideTimer)); refTip.addEventListener('pointerleave', () => { refHideTimer = setTimeout(hideRefTip, 160) })
  document.addEventListener('pointerdown', event => { if (!refTip.contains(event.target) && !event.target.closest?.('.source-used')) hideRefTip() })
  document.addEventListener('scroll', event => { if (!refTip.contains(event.target)) hideRefTip() }, true)
  window.addEventListener('resize', hideRefTip)
  /** 从原文页点「看讲解」：切回代读结果、滚到引用了这段原文的那一段，并把对应的标黄句闪亮一下。 */
  function jumpToExplanation(explanationId, hit) {
    const section = document.getElementById(explanationId); if (!section) return
    if ($('workspace').dataset.front !== 'result') showPage('result')
    const scroll = $('reading-scroll'); if (!scroll) return
    const delta = section.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 16
    scroll.scrollTop = Math.max(0, scroll.scrollTop + delta)
    const marks = [...section.querySelectorAll('.source-mark')].filter(m => String(m.dataset.hits || '').split(',').includes(String(hit)))
    for (const m of marks) m.classList.add('is-source-active')
    setTimeout(() => { for (const m of marks) m.classList.remove('is-source-active') }, 1800)
  }

  const citeTip = make('div', 'cite-tip'); citeTip.hidden = true; document.body.append(citeTip)
  function showCiteTip(anchor) { citeTip.replaceChildren(); const status = anchor.dataset.check || ''; citeTip.append(make('p', 'cite-head', (anchor.dataset.cite || '') + (status ? ' · ' + status : ''))); if (anchor.dataset.finding) citeTip.append(make('p', 'cite-finding', anchor.dataset.finding)); citeTip.hidden = false; const box = anchor.getBoundingClientRect(), tip = citeTip.getBoundingClientRect(); citeTip.style.left = Math.max(12, Math.min(innerWidth - tip.width - 12, box.left + box.width / 2 - tip.width / 2)) + 'px'; citeTip.style.top = (box.top - tip.height - 8 >= 8 ? box.top - tip.height - 8 : box.bottom + 8) + 'px' }
  function hideCiteTip() { citeTip.hidden = true }

  function jumpToSource(n) {
    const details = $('sources'), item = details?.querySelector('li[data-n="' + n + '"]'); if (!details || !item) return
    details.open = true; const scroll = $('reading-scroll'); const delta = item.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 24; scroll.scrollTop = Math.max(0, scroll.scrollTop + delta)
    item.classList.remove('is-flash'); void item.offsetWidth; item.classList.add('is-flash'); item.flashTimer = setTimeout(() => item.classList.remove('is-flash'), 1600)
  }

  function contentBlock(block) {
    const wrapper = make('div', 'annotatable-block'); const copy = make('div', 'reading-copy'); copy.dataset.block = block.id
    if (block.kind === 'explanation' && typeof block.html === 'string') copy.innerHTML = block.html; else copy.textContent = String(block.text || '')
    if (block.kind === 'source') decorateSourceAnnotations(copy, block)
    if (block.kind === 'explanation') {
      decorateSourceMarks(copy, block)
      if (String(block.id).startsWith('section-')) decorateCitations(copy)
    }
    wrapper.append(copy); return wrapper
  }
  function paragraph(text, className = '') { return make('p', className, text) }

  function render() {
    buildSourceRefs()
    const article = $('reading-document'); article.replaceChildren()
    document.title = (result.title || '代读') + ' · 代读 · CoRead'
    const reading = result.reading || {}; const scope = String(reading.scope || '')
    const head = make('header', 'doc-head'); const metaRow = make('div', 'doc-meta')
    for (const bit of [scope, (reading.chars || String(reading.sourceText || '').length || 0) + ' 个字符', result.createdAt ? new Date(result.createdAt).toLocaleString('zh-CN', { hour12: false }) : ''].filter(Boolean)) metaRow.append(make('span', '', bit))
    head.append(make('h1', '', result.title || '代读'), metaRow); article.append(head)
    const purpose = String(reading.intent || '').trim(); const burden = reading.burden; const coverage = String(reading.coverage || '').trim(); const noticeText = String(reading.notice || '').trim(); const lines = []
    if (purpose) lines.push('本次取舍：' + (purpose.length > 160 ? purpose.slice(0, 160) + '…' : purpose))
    if (burden) { const num = n => Number(n || 0).toLocaleString('zh-CN'); lines.push(deepReading ? '篇幅：深度带读 ' + num(burden.aiChars) + ' 字，原文 ' + num(burden.originalChars) + ' 字（' + Math.round((burden.totalRatio || 0) * 100) + '%）' : '篇幅：AI 讲解 ' + num(burden.aiChars) + ' 字，建议亲读' + SRC + ' ' + num(burden.readChars) + ' 字（' + Math.round((burden.readRatio || 0) * 100) + '%）') }
    if (coverage) lines.push('覆盖：' + coverage); if (noticeText) lines.push('说明：' + noticeText)
    if (lines.length) { const box = make('div', 'doc-lines'); for (const line of lines) box.append(paragraph(line, 'doc-line')); article.append(box) }
    if (result.blocks.some(block => block.kind === 'source' && block.highlights?.length)) { const help = make('div', 'source-reference-help'); help.id = 'reading-source-help'; help.append(make('span', 'source-reference-swatch'), document.createTextNode('标黄的讲解有对应' + SRC + '，鼠标停留或点击查看。')); help.firstChild.setAttribute('aria-hidden', 'true'); article.append(help) }
    if (result.blocks[0] && String(result.blocks[0].text || '').trim()) { const intro = make('section', 'doc-intro'); intro.id = 'intro'; intro.append(contentBlock(result.blocks[0])); article.append(intro) }
    for (const explanation of result.blocks.filter(b => String(b.id).startsWith('section-'))) {
      const source = result.blocks.find(b => b.id === explanation.id.replace('section-', 'source-')); if (!source) continue
      const section = make('section', 'reading-section'); section.dataset.mode = explanation.mode || ''; section.id = explanation.id
      const secHead = make('div', 'sec-head'); secHead.append(make('h2', '', explanation.title || '这一段'), make('span', 'mode' + (deepReading || explanation.mode === 'read' ? ' read' : ''), deepReading ? '深度带读' : explanation.mode === 'read' ? '建议亲读' : '概括带过')); section.append(secHead)
      if (String(explanation.text || '').trim()) section.append(contentBlock(explanation))
      const details = make('details', 'source-range'); details.id = source.id; details.append(make('summary', '', deepReading ? '查看本段原文' : explanation.mode === 'read' ? '本处亲读' + SRC : '查看带过的' + SRC))
      const original = make('div', 'source-content'); original.append(paragraph('指定' + SRC + '范围 · 开始', 'range-boundary'), contentBlock(source), paragraph('指定' + SRC + '范围 · 结束', 'range-boundary end'))
      const href = safeUrl(reading.url)
      if (href) { const host = new URL(href).hostname; const label = isVideo || isNote ? (/xiaohongshu\.com$/i.test(host) ? '去小红书看这条笔记' : /douyin\.com$/i.test(host) ? (isNote ? '去抖音看这篇图文' : '去抖音看这个视频') : '去 B 站看这个视频') : '打开原出处，查看上下文'; const link = make('a', 'source-link', label); link.href = href; link.target = '_blank'; link.rel = 'noopener noreferrer'; original.append(link) }
      details.append(original); section.append(details); article.append(section)
    }
    if ((result.sources || []).length) { const details = make('details', 'sources'); details.id = 'sources'; details.append(make('summary', '', '核查资料 · ' + result.sources.length + ' 条')); const list = document.createElement('ol'); for (const source of result.sources) { const item = make('li', '', '[' + source.n + '] '); item.dataset.n = String(source.n); const label = source.title || source.url || '资料'; const href = safeUrl(source.url); if (href) { const link = make('a', '', label); link.href = href; link.target = '_blank'; link.rel = 'noopener noreferrer'; item.append(link) } else item.append(make('span', '', label)); if (source.shown || source.text) item.append(paragraph(source.shown || source.text)); list.append(item) } details.append(list); article.append(details) }
    const sourceText = String(reading.sourceText || ''); const readerTab = $('reader-tab'); const readerLabel = $('reader-tab-label')
    if (readerLabel) readerLabel.textContent = isVideo ? '字幕' : '原文'
    if (!sourceText) { if (readerTab) readerTab.hidden = true } else {
      const source = { id: 'source-full', kind: 'source', title: '本次' + SRC, start: 0, end: sourceText.length, text: sourceText }
      const sourceHead = make('header', 'doc-head'); sourceHead.append(make('h1', '', result.title || '代读')); const href = safeUrl(reading.url); if (href) { const host = new URL(href).hostname; const label = isVideo || isNote ? (/xiaohongshu\.com$/i.test(host) ? '去小红书看这条笔记' : /douyin\.com$/i.test(host) ? (isNote ? '去抖音看这篇图文' : '去抖音看这个视频') : '去 B 站看这个视频') : '打开网页原出处'; const link = make('a', 'source-link', label); link.href = href; link.target = '_blank'; link.rel = 'noopener noreferrer'; sourceHead.append(link) }
      const full = contentBlock(source)
      decorateFullSource(full.querySelector('.reading-copy') || full)
      const useHelp = sourceRefs.size ? make('div', 'source-reference-help') : null
      if (useHelp) { useHelp.id = 'reading-source-help-full'; useHelp.append(make('span', 'source-reference-swatch'), document.createTextNode('标黄的是讲解用到的' + SRC + '，鼠标停留或点击查看对应讲解。')); useHelp.firstChild.setAttribute('aria-hidden', 'true') }
      $('source-reader-content').append(sourceHead, ...(useHelp ? [useHelp] : []), full)
    }
    buildToc(); showPage('result'); paintProgress()
  }

  function showPage(page, pin = false) {
    if (page === 'reader' && $('reader-tab').hidden) return
    $('workspace').dataset.front = page
    for (const name of ['reader', 'result']) { const active = page === name, sheet = $(name + '-sheet'), tab = $(name + '-tab'); sheet.classList.toggle('front-sheet', active); sheet.classList.toggle('back-sheet', !active); sheet.inert = !active; tab.setAttribute('aria-selected', String(active)); tab.tabIndex = active ? 0 : -1 }
    const progress = $('read-progress'); const scroll = page === 'reader' ? $('source-reader-scroll') : $('reading-scroll'); if (progress) progress.hidden = page !== 'result'; paintProgress(); syncTopbar(); $('page-notice').hidden = true; if (page !== 'result') closeToc(); clearTip(); hideRefTip()
  }
  for (const [index, page] of ['reader', 'result'].entries()) { const tab = $(page + '-tab'); tab.addEventListener('click', () => showPage(page, true)); tab.addEventListener('keydown', e => { if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return; e.preventDefault(); const next = e.key === 'Home' ? 'result' : e.key === 'End' ? 'reader' : index ? 'reader' : 'result'; if (next === 'reader' && $('reader-tab').hidden) return; showPage(next, true); $(next + '-tab').focus() }) }
  const appearance = window.CoReadReaderAppearance, appearancePanel = $('appearance-panel')
  function syncAppearanceInputs() { if (!appearance || !appearancePanel) return; const current = appearance.get().id; for (const input of appearancePanel.querySelectorAll('input[name="gd-appearance"]')) input.checked = input.value === current }
  if (appearance && appearancePanel) { const options = $('appearance-options'); for (const preset of appearance.presets) { const label = document.createElement('label'); const input = document.createElement('input'); input.type = 'radio'; input.name = 'gd-appearance'; input.value = preset.id; const preview = make('span', 'appearance-preview', 'Aa'); preview.style.backgroundColor = preset.background; preview.style.color = preset.foreground; preview.setAttribute('aria-hidden', 'true'); label.append(input, preview, make('span', 'appearance-name', preset.name)); options.append(label) } appearancePanel.addEventListener('change', event => { const input = event.target.closest?.('input[name="gd-appearance"]'); if (input) appearance.set(input.value, true) }); window.addEventListener('coread-appearance-change', syncAppearanceInputs); syncAppearanceInputs() }
  $('toc-btn')?.addEventListener('click', event => { event.stopPropagation(); if (toc.open) closeToc(true); else openToc() })
  document.addEventListener('click', event => { if (toc.open && !event.target.closest?.('#toc-panel, #toc-btn')) closeToc(); if (event.target.closest?.('.source-cite')) return })
  document.addEventListener('pointerdown', event => { if (!sourceTip.contains(event.target) && !event.target.closest?.('.source-mark')) clearTip() })
  function paintProgress() { const bar = $('read-progress'), scroll = $('reading-scroll'); if (!bar || !scroll) return; const max = scroll.scrollHeight - scroll.clientHeight; const ratio = max > 0 ? Math.min(1, Math.max(0, scroll.scrollTop / max)) : 0; bar.style.width = (ratio * 100).toFixed(2) + '%' }
  function syncTopbar() { const topbar = document.querySelector('.topbar'); if (!topbar) return; const front = $('workspace')?.dataset.front === 'reader' ? $('source-reader-scroll') : $('reading-scroll'); topbar.classList.toggle('scrolled', (front?.scrollTop || 0) > 2) }
  $('reading-scroll').addEventListener('scroll', () => { paintProgress(); syncTopbar(); if (toc.open) syncTocCurrent() })
  $('source-reader-scroll').addEventListener('scroll', syncTopbar)
  render()
})();
