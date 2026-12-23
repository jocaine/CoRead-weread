import { renderOnwardHandoff, selectionWithinOnwardSource } from './onward-handoff-view.js'
import { readingLineRects, lineBottomAbove, pagePercent, pagePercentOffset, pagePercentClamp, setFlagTop, setFlagLeft, placeAiFlag, alignFlagConnector } from './reading-line-geometry.js'

/**
 * 用户当前选区是否落在 element 里；是就返回「选中的文字 + 相对 element 的起止位置」。
 *
 * 交代是普通 DOM 文本，可以直接选中。偏移以 element.textContent 为准——服务端拿它核对
 * 「加进来的这段确实来自这条交代」，所以不能换成选区自己的坐标。
 */
export function selectionWithin(element) {
  if (!element || typeof window === 'undefined' || !window.getSelection) return null
  const picked = window.getSelection()
  if (!picked || picked.isCollapsed || !picked.rangeCount) return null
  const range = picked.getRangeAt(0)
  if (!element.contains(range.startContainer) || !element.contains(range.endContainer)) return null
  const offsetOf = (node, offset) => {
    const head = element.ownerDocument.createRange()
    head.selectNodeContents(element)
    head.setEnd(node, offset)
    return head.toString().length
  }
  const start = offsetOf(range.startContainer, range.startOffset)
  const end = offsetOf(range.endContainer, range.endOffset)
  const raw = String(element.textContent || '').slice(start, end)
  const lead = raw.length - raw.trimStart().length
  const text = raw.trim()
  if (!text) return null
  return { text, startOffset: start + lead, endOffset: start + lead + text.length }
}

/**
 * 一条「交代」（自主代读的几句话）上已经加入对话的注释。
 * 只收类型、来源编号、全文、选区偏移和所选文字全部对得上的；按在交代里出现的顺序返回，
 * 供结果卡画高亮和 1、2、3… 的编号角标（与侧栏 AI 回复气泡的角标同一套编号规则）。
 */
export function onwardHandoffNotes(messageId, summary, annotations) {
  const id = Number(messageId)
  const text = String(summary || '')
  if (!Number.isSafeInteger(id) || id <= 0 || !text || !Array.isArray(annotations)) return []
  const byId = new Map()
  for (const annotation of annotations) {
    const source = annotation?.source
    if (!source || source.format !== 'onward-handoff-v1' || Number(source.messageId) !== id) continue
    if (typeof annotation.id !== 'string' || !annotation.id || source.text !== text) continue
    const { startOffset: start, endOffset: end } = source
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > text.length) continue
    if (text.slice(start, end) !== String(annotation.text || '')) continue
    byId.set(annotation.id, annotation)
  }
  return [...byId.values()].sort((a, b) => a.source.startOffset - b.source.startOffset || a.source.endOffset - b.source.endOffset)
}

/** 把一批锚点按页合并成页边轨道需要的范围（top/bottom/left）。 */
function railGroups(anchors, getPage, resolveAnchor) {
  const map = new Map()
  for (const anchor of anchors || []) {
    const page = getPage(anchor.page)
    const range = resolveAnchor(anchor)
    if (!page || !range) continue
    let lines
    let pageRect
    try {
      pageRect = page.wrap.getBoundingClientRect()
      lines = readingLineRects(range, pageRect)
    } catch { continue }
    if (!lines.length) continue
    const group = map.get(anchor.page) || { page, pageNum: Number(anchor.page), lines: [], rect: pageRect }
    group.lines.push(...lines)
    map.set(anchor.page, group)
  }
  return [...map.values()].map(group => {
    const top = Math.min(...group.lines.map(line => line.top))
    const bottom = Math.max(...group.lines.map(line => line.top + line.height))
    const left = Math.min(...group.lines.map(line => line.left))
    const right = Math.max(...group.lines.map(line => line.left + line.width))
    return { ...group, top, bottom, left, right }
  }).sort((a, b) => a.pageNum - b.pageNum)
}

/**
 * 自主代读（从这里替我读）的页边进度。
 *
 * 2026-12 三次改版：正文里不再涂任何底色/竖线；进度只画在页边，是一根**开口的实线轨道**
 * （起点一个实心点、当前终点一个空心点 + 「正在读」）。它和段落代读的**闭合虚线括号**
 * 靠形状区分：闭合＝范围已定，开口＝终点由 AI 决定。颜色统一为石墨灰。
 */
export function createOnwardProgress({ container, getBookId, getPage, resolveAnchor, onJump = () => {}, onMarksChanged = null, onPreview = null, mountResult, onDelete = async () => false, onError = () => {}, onResize = () => {}, onAddToConversation = null, onLayout = () => {}, getActiveRuns, onSelectRun, onStopRun, getAnnotations = null }) {
  let disposeHandoff = () => {}
  let current = null
let chip = null, chipLabel = null, chipKind = null, chipExcerpt = null, chipToggle = null, chipSummary = null, chipAdd = null, chipDelete = null
  let chipAddTimer = null, selectionAdd = null, selectionAddTimer = null
  // 已加入对话的注释：只画蓝色编号角标（与侧栏 AI 回复气泡同一套角标）；点角标时
  // 用一段蓝色范围标出它对应的原文。角标放在独立浮层里，不写进摘要文字节点。
  let noteBadgeLayer = null, noteBadgeNotes = [], noteBadgeFrame = 0, activeNoteId = ''
  // 划选完成后保存一份选区副本。滚动时实时选区可能被浏览器收起，不能因此把浮钮永久弄丢。
  let selectionAnchor = null
  // 备注弹窗开着、还在等用户确认时：任何按钮都不许重新冒出来（焦点/选区变化会触发重新定位）。
  let addingSelection = false
  let marks = []
  let expiry = null
  let sweepKey = ''
  let sweepStarted = 0
  let expanded = false
  let lastRun = ''
  // 定下范围之后还要写那句交代（"最后的思考"），这一步主程序推来的 current 是空的。
  // 记住上一刻在被读的那段，免得页边轨道在这一步撤掉（2026-12-08 用户实报"实线又不见了"）。
  let stickyCurrent = []
  let stickyRun = ''
  // 结果默认不弹：页边只留一枚小旗，点开才把浮动结果卡叫出来。这样读完不会压着正文。
  let resultOpen = false
  // 从历史结果（不是页边进度）打开的卡：只显示卡，不重画页边标记——
  // 标记由阅读器统一按"所有已完成代读"画（见 reader.js 的 renderOnwardHistory）。
  let silentMarks = false
  // 打开历史结果卡之前页边进度代表的那一条；关掉卡后还回去（否则正在读的进度会被顶掉）
  let savedReturn = null
  let stopTimer = null
  let runPicker = null
  let stopRun = null
  const labels = { reading: '正在读', reviewing: '正在回看', summarizing: '正在整理',
    done: '代读结果', stopped: '已停止', error: '代读中断' }

  /** 取这条代读覆盖范围最前面的一小段原文，用来让页边标签认得出是哪一段。 */
  function startSnippet(anchors, max = 14) {
    for (const anchor of anchors || []) {
      const range = resolveAnchor(anchor)
      let text = ''
      try { text = String(range?.toString?.() || '').replace(/\s+/g, '') } catch {}
      if (text) return text.length > max ? text.slice(0, max) + '…' : text
    }
    return ''
  }

  /**
   * 页边轨道/起点小旗被点：读完 → 直接打开结果卡；还在读 → 跳到此刻读到的那一行。
   *
   * 为什么要有这条快捷入口（2026-12-10 用户实报）：结果入口原本只在范围**末尾**的接读线旁，
   * 一段代读跨几页时，用户得先滚到最末尾才点得到；而页边轨道从头到尾都看得见，
   * 让它像绳索一样"点哪儿都能到"才是对的。
   */
  function activateReading() {
    if (!current) return
    if (current.phase === 'done' && current.resultId) { resultOpen = true; render(); return }
    const list = current.current?.length ? current.current : stickyCurrent
    const anchor = list?.at?.(-1)
    if (anchor) onJump(anchor)
  }

  /**
   * 把结果卡里选中的文字加入侧栏待发送注释。
   *
   * 结果卡收起时仍要看得见「添加到对话」（用户 2026-12-15 实报：打开结果卡只看到
   * 「展开」，根本找不到入口）；没选字时整段交代加进去，选了字就只加选中的那一句，
   * 黄色原文浮层里的选区优先。
   */
  async function addSelection(button, fallbackToSummary = false) {
    const summary = String(current?.summary || '')
    if (!summary || !current?.resultId || !onAddToConversation || addingSelection) return
    const sourcePick = selectionWithinOnwardSource(chipSummary)
    if (sourcePick?.invalid) { onError('请在同一段对应原文中选择要添加的文字。'); return }
    const picked = sourcePick || selectionWithin(chipSummary)
      || (fallbackToSummary ? { text: summary, startOffset: 0, endOffset: summary.length } : null)
    if (!picked) return
    const floating = button === selectionAdd
    // 弹窗要贴着按钮原来的位置出现：隐藏按钮前先记下它的矩形，定位只用这份快照，
    // 否则隐藏后的按钮量出来是 0×0，弹窗会跑到屏幕角落。
    const buttonRect = typeof button.getBoundingClientRect === 'function' ? button.getBoundingClientRect() : null
    const anchor = buttonRect ? { getBoundingClientRect: () => buttonRect } : button
    addingSelection = true
    // 备注弹窗已经弹出来了，发起它的那颗「添加到对话」按钮就该收起，别留在弹窗旁边。
    hideSelectionAdd()
    if (chipAdd) chipAdd.hidden = true
    button.disabled = true
    let succeeded = false
    try {
      const accepted = await onAddToConversation({ messageId: current.resultId,
        sourceText: sourcePick ? sourcePick.sourceText : summary, ...picked, anchor })
      if (accepted === false) return
      succeeded = true
      if (floating) { clearSelectionAdd(); return }
      button.textContent = '已加入对话'
      clearTimeout(chipAddTimer)
      chipAddTimer = setTimeout(() => { if (chipAdd) chipAdd.textContent = '添加到对话' }, 2200)
      clearSelectionAdd()
    } catch (e) { onError(e.message) }
    finally {
      addingSelection = false
      button.disabled = false
      // 卡片上的按钮按当前展开态恢复；取消备注或失败时浮动按钮也还回去，用户还能重试。
      if (chipAdd) chipAdd.hidden = !expanded || current?.phase !== 'done' || !current.resultId || !onAddToConversation
      if (floating) {
        button.textContent = '添加到对话'
        if (succeeded) hideSelectionAdd()
        else syncSelectionAdd()
      } else if (succeeded) button.hidden = false
    }
  }

  function selectedRange() {
    const selection = globalThis.window?.getSelection?.()
    if (!selection || selection.isCollapsed || !selection.rangeCount) return null
    return selection.getRangeAt(0)
  }

  function hideSelectionAdd() {
    if (!selectionAdd) return
    clearTimeout(selectionAddTimer)
    selectionAdd.hidden = true
    selectionAdd.textContent = '添加到对话'
  }

  /** 用户点别处、按 Esc 或结果被换掉：明确放弃这次选区，之后滚回来也不能再弹旧按钮。 */
  function clearSelectionAdd() {
    selectionAnchor = null
    hideSelectionAdd()
  }

  function placeSelectionAdd(range) {
    if (!selectionAdd) return false
    // 没有布局能力的环境（例如单测的假选区）不做可见性判断，仍按原样露出按钮。
    if (!range?.getBoundingClientRect) return true
    const rect = range.getBoundingClientRect()
    const win = globalThis.window
    const width = Number(selectionAdd.offsetWidth) || 88
    const height = Number(selectionAdd.offsetHeight) || 32
    const vw = Number(win?.innerWidth) || 0
    const vh = Number(win?.innerHeight) || 0
    if (!rect || rect.width <= 0 || rect.height <= 0) return false
    // 选区滚出窗口，或从结果卡自己的可视区滚出去时，暂时藏起按钮，不夹在边缘假装还贴着选区。
    let clip = { left: 0, top: 0, right: vw, bottom: vh }
    const cardClip = chipSummary?.getBoundingClientRect?.()
    if (cardClip && Number.isFinite(cardClip.width) && Number.isFinite(cardClip.height) && cardClip.width > 0 && cardClip.height > 0) {
      clip = {
        left: Math.max(clip.left, cardClip.left), right: Math.min(clip.right, cardClip.right),
        top: Math.max(clip.top, cardClip.top), bottom: Math.min(clip.bottom, cardClip.bottom),
      }
    }
    if ((vw && vh) || clip.right > clip.left) {
      if (rect.right <= clip.left || rect.left >= clip.right || rect.bottom <= clip.top || rect.top >= clip.bottom) return false
    }
    const left = vw ? Math.max(8, Math.min(rect.left, vw - width - 8)) : rect.left
    const above = rect.top - height - 8
    // 始终贴在选区上方；上方不够时贴住顶边，不翻面。翻面会让小幅滚轮经过顶边时按钮反向跳。
    const top = vh ? Math.max(8, Math.min(above, vh - height - 8)) : above
    selectionAdd.style.left = Math.round(left) + 'px'
    selectionAdd.style.top = Math.round(top) + 'px'
    return true
  }

  function ensureSelectionAdd() {
    if (selectionAdd) return selectionAdd
    const doc = container?.ownerDocument || globalThis.document
    selectionAdd = (doc || document).createElement('button')
    selectionAdd.type = 'button'
    // 沿用 rd-onward-add：onward-handoff-view 的 pointerdown 靠这个类名识别“点的是添加按钮”，
    // 否则鼠标从黄色原文浮层移到按钮时，浮层会先把自己收掉，选区跟着丢。
    selectionAdd.className = 'rd-onward-add rd-onward-selection-add'
    selectionAdd.textContent = '添加到对话'
    selectionAdd.hidden = true
    selectionAdd.onmousedown = event => event.preventDefault()
    selectionAdd.onclick = () => addSelection(selectionAdd)
    container.appendChild(selectionAdd)
    return selectionAdd
  }

  function syncSelectionAdd() {
    if (addingSelection) { hideSelectionAdd(); return }
    if (!chip || chip.hidden || !chipSummary || !current || current.phase !== 'done'
      || !current.resultId || !onAddToConversation || chipSummary.hidden) { clearSelectionAdd(); return }
    const range = selectedRange()
    if (range) {
      // 黄色原文浮层里的选区优先（invalid 也要显示，点下去会给出“同一段里选”的提示）。
      const sourcePick = selectionWithinOnwardSource(chipSummary)
      const summaryPick = sourcePick ? null : selectionWithin(chipSummary)
      if (sourcePick || summaryPick) {
        selectionAnchor = { range: range.cloneRange(), resultId: current.resultId, summary: String(current.summary || '') }
      } else {
        // 读者在别处另选了文字：旧按钮明确作废。
        selectionAnchor = null
      }
    } else if (selectionAnchor && (selectionAnchor.resultId !== current.resultId
      || selectionAnchor.summary !== String(current.summary || '')
      || !selectionAnchor.range.startContainer?.isConnected
      || !selectionAnchor.range.endContainer?.isConnected)) {
      selectionAnchor = null
    }
    if (!selectionAnchor) { hideSelectionAdd(); return }
    const button = ensureSelectionAdd()
    if (!placeSelectionAdd(selectionAnchor.range)) { hideSelectionAdd(); return }
    button.hidden = false
  }

  /** 当前结果卡上应该显示的注释：只认「交代」正文的选区，并按出现顺序编号。 */
  function noteBadgesForCurrent() {
    if (!current || current.phase !== 'done') return []
    return onwardHandoffNotes(current.resultId, current.summary, typeof getAnnotations === 'function' ? getAnnotations() : [])
  }
  /** 把摘要文字里 [start,end) 逐文字节点包进 <mark>；只包原文，不增删字符。 */
  function wrapOnwardNote(root, start, end, noteId) {
    if (!root || !(end > start)) return
    const owner = root.ownerDocument || doc
    const walker = owner.createTreeWalker(root, 4)
    const nodes = []
    let pos = 0
    while (walker.nextNode()) {
      const node = walker.currentNode
      const from = Math.max(start, pos), to = Math.min(end, pos + node.data.length)
      if (from < to) nodes.push({ node, from: from - pos, to: to - pos })
      pos += node.data.length
    }
    for (const { node, from, to } of nodes.reverse()) {
      const range = owner.createRange()
      range.setStart(node, from); range.setEnd(node, to)
      const mark = owner.createElement('mark')
      mark.className = 'rd-onward-note-mark'
      mark.dataset.note = noteId
      try { range.surroundContents(mark) } catch {}
    }
  }
  function ensureNoteBadgeLayer() {
    if (noteBadgeLayer?.isConnected) return noteBadgeLayer
    const owner = container?.ownerDocument || doc
    const layer = owner.createElement('div')
    layer.className = 'rd-onward-note-badges'
    layer.hidden = true
    ;(owner.body || container).appendChild(layer)
    noteBadgeLayer = layer
    return layer
  }
  function clearNoteBadges() {
    noteBadgeNotes = []
    activeNoteId = ''
    if (!noteBadgeLayer) return
    noteBadgeLayer.replaceChildren?.()
    noteBadgeLayer.hidden = true
  }
  /** 点角标：对应的原文范围亮起蓝色；再点同一条或点别处熄灭。 */
  function syncActiveNote() {
    if (activeNoteId && !noteBadgeNotes.some(note => note.id === activeNoteId)) activeNoteId = ''
    if (noteBadgeLayer) {
      for (const badge of Array.from(noteBadgeLayer.children || [])) {
        const on = !!activeNoteId && badge.dataset.note === activeNoteId
        badge.classList?.toggle('is-active', on)
        badge.setAttribute?.('aria-pressed', String(on))
      }
    }
    for (const mark of Array.from(chipSummary?.querySelectorAll?.('mark.rd-onward-note-mark') || [])) {
      mark.classList?.toggle('is-note-active', !!activeNoteId && mark.dataset.note === activeNoteId)
    }
  }
  function toggleActiveNote(noteId) {
    activeNoteId = activeNoteId === noteId ? '' : noteId
    syncActiveNote()
  }
  function paintNoteBadges() {
    noteBadgeNotes = noteBadgesForCurrent()
    if (!noteBadgeNotes.length) { clearNoteBadges(); return }
    const layer = ensureNoteBadgeLayer()
    layer.replaceChildren()
    noteBadgeNotes.forEach((note, i) => {
      wrapOnwardNote(chipSummary, note.source.startOffset, note.source.endOffset, note.id)
      const badge = doc.createElement('button')
      badge.type = 'button'
      badge.className = 'rd-onward-note-badge'
      badge.textContent = String(i + 1)
      badge.dataset.note = note.id
      const label = '第 ' + (i + 1) + ' 条注释' + (note.comment ? '：' + note.comment : '')
      badge.title = label
      badge.setAttribute?.('aria-label', label)
      badge.onclick = () => toggleActiveNote(note.id)
      layer.appendChild(badge)
    })
    layer.hidden = false
    syncActiveNote()
    positionNoteBadges()
  }
  /** 角标贴在选区最后一个字的右上方；最后一个字滚出摘要可见区或窗口时只隐藏角标。 */
  function placeOnwardNoteBadge(anchor, height, bounds) {
    if (!anchor || !bounds || anchor.top < bounds.top || anchor.bottom > bounds.bottom) return null
    return { left: anchor.right + 2, top: anchor.top - height + 8 }
  }
  function noteMarkTailRect(mark) {
    if (!mark?.isConnected) return null
    const owner = mark.ownerDocument || doc
    const nodes = []
    const walker = owner.createTreeWalker(mark, 4)
    while (walker.nextNode()) nodes.push(walker.currentNode)
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i]
      let end = node.data.length
      while (end > 0 && /\s/.test(node.data[end - 1])) end--
      if (!end) continue
      const range = owner.createRange()
      range.setStart(node, end - 1); range.setEnd(node, end)
      const rect = Array.from(range.getClientRects()).find(item => item.width > 0 && item.height > 0)
      if (rect) return rect
    }
    return null
  }
  function positionNoteBadges() {
    if (!noteBadgeLayer) return
    const badges = Array.from(noteBadgeLayer.children || [])
    if (!badges.length || !current || current.phase !== 'done' || !chip || chip.hidden || !chipSummary || chipSummary.hidden) {
      noteBadgeLayer.hidden = true
      return
    }
    const view = doc.defaultView || globalThis
    const box = chipSummary.getBoundingClientRect?.()
    const vw = Number(view?.innerWidth) || 0
    const vh = Number(view?.innerHeight) || 0
    if (!box || !(box.width > 0) || !(box.height > 0)) { noteBadgeLayer.hidden = true; return }
    const bounds = { top: Math.max(0, box.top), bottom: Math.min(vh || box.bottom, box.bottom) }
    let shown = false
    badges.forEach((badge, i) => {
      const note = noteBadgeNotes[i]
      const mark = note ? Array.from(chipSummary.querySelectorAll?.('mark.rd-onward-note-mark') || []).filter(item => item.dataset.note === note.id).at(-1) : null
      const anchor = noteMarkTailRect(mark)
      const placed = placeOnwardNoteBadge(anchor, badge.offsetHeight || 26, bounds)
      badge.hidden = !placed
      if (!placed) return
      shown = true
      badge.style.left = placed.left + 'px'; badge.style.top = placed.top + 'px'
    })
    noteBadgeLayer.hidden = !shown
  }
  function queueNoteBadges() {
    if (noteBadgeFrame) return
    const raf = globalThis.requestAnimationFrame || (fn => setTimeout(fn, 0))
    noteBadgeFrame = raf(() => { noteBadgeFrame = 0; positionNoteBadges() })
  }

  function render() {
    for (const mark of marks) mark.remove()
    marks = []
    if (!current || current.bookId !== getBookId()) {
      disposeHandoff(); disposeHandoff = () => {}
      if (chip) chip.hidden = true
      clearSelectionAdd()
      clearNoteBadges()
      return
    }
    if (selectionAnchor && (selectionAnchor.resultId !== current.resultId
      || selectionAnchor.summary !== String(current.summary || ''))) selectionAnchor = null
    if (!chip) {
      chip = document.createElement('div')
      chip.className = 'rd-onward-status'
      chipLabel = document.createElement('span')
      chipLabel.className = 'rd-onward-label'
      chipLabel.setAttribute('role', 'status')
      chipLabel.setAttribute('aria-live', 'polite')
      chipKind = document.createElement('span')
      chipKind.className = 'rd-onward-kind'
      chipExcerpt = document.createElement('span')
      chipExcerpt.className = 'rd-onward-excerpt'
      chipLabel.append(chipKind, chipExcerpt)
      // 整行标签也能点开/收起，不必瞄准右下角那个小字按钮。
      chipLabel.onclick = () => {
        if (!current || current.phase !== 'done') return
        expanded = !expanded
        applyExpanded()
        onResize()
      }
      // 默认收成一行。它是覆盖在书页上的，铺开就会盖住正文；
      // 先只占一行，用户点开才铺（2026-12-08 用户定）。
      chipToggle = document.createElement('button')
      chipToggle.className = 'rd-onward-toggle'
      chipToggle.onclick = () => { expanded = !expanded; applyExpanded(); onResize() }
      chipSummary = document.createElement('p')
      chipSummary.className = 'rd-onward-summary'
      // 交代是 AI 写给人看的一段话：用户可能只认其中一句，要能指着那句去问（2026-12-08 用户定）。
      // 选中哪句就加哪句，没选中就整段加；加的是"侧栏待发送注释"，发送前还能改、能删。
      chipAdd = document.createElement('button')
      chipAdd.className = 'rd-onward-add'
      chipAdd.textContent = '添加到对话'
      // 保留原文浮层里的选区，避免按钮取得焦点时把选中的原文清掉。
      chipAdd.onmousedown = event => event.preventDefault()
      chipAdd.onclick = () => addSelection(chipAdd, true)
      chipDelete = document.createElement('button')
      chipDelete.className = 'rd-onward-delete'
      chipDelete.textContent = '删除'
      chipDelete.title = '删除这条自主代读结果'
      chipDelete.onclick = async () => {
        const target = current
        chipDelete.disabled = true
        try {
          if (await onDelete(target) && current?.runId === target.runId) reset()
        } catch (e) { onError(e.message) }
        finally { if (current) chipDelete.disabled = !current.resultId }
      }
      chip.append(chipLabel, chipToggle, chipSummary, chipAdd, chipDelete)
      if (getActiveRuns) {
        runPicker = document.createElement('select')
        runPicker.setAttribute('aria-label', '切换正在代读的任务')
        runPicker.onchange = () => onSelectRun(runPicker.value)
        stopRun = document.createElement('button')
        stopRun.type = 'button'
        stopRun.textContent = '停止'
        stopRun.onclick = () => onStopRun(current)
        chip.append(runPicker, stopRun)
      }
      container.appendChild(chip)
    }
    const phase = current.phase
    if (lastRun !== current.runId) { lastRun = current.runId; expanded = false; resultOpen = false }
    // 读完之后结果卡默认不弹，只在页边留小旗；点小旗才打开。停止/中断也不留常驻卡。
    const showChip = phase === 'done' ? resultOpen
      : phase === 'stopped' || phase === 'error' ? false : true
    chip.hidden = !showChip
    if (!showChip) clearSelectionAdd()
    if (runPicker) {
      const runs = getActiveRuns()
      runPicker.hidden = runs.length < 2 || !runs.some(run => run.runId === current.runId)
      const options = runs.map((run, index) => {
        const option = document.createElement('option')
        option.value = run.runId
        const page = (run.passed?.[0] || run.current?.[0])?.page
        option.textContent = page ? `代读 ${index + 1} · 第 ${page} 页` : `代读 ${index + 1}`
        return option
      })
      runPicker.replaceChildren(...options)
      runPicker.value = current.runId
      stopRun.hidden = !current.turnTs || !runs.some(run => run.runId === current.runId)
    }
    // 定下范围后还要写那段交代，这一步推来的 current 是空的。
    // 不能因为 current 空了就把「正在读」的页边轨道撤掉——用户会以为代读断了。
    const shown = current.current?.length ? current.current
      : current.phase === 'summarizing' ? stickyCurrent : []
    const active = ['reading', 'reviewing', 'summarizing'].includes(current.phase) && shown.length > 0
    chip.classList.toggle('is-active', active)
    const target = shown.length ? shown : current.resume || []
    const pages = [...new Set(target.map(a => a.page))]
    // 嵌入书页之后，页码是冗余信息——结果就贴在被读的那一段下面，用户看得见自己在第几页。
    const pageSuffix = current.phase === 'done' || !pages.length ? ''
      : ' · 第 ' + pages[0] + (pages.length > 1 ? '–' + pages.at(-1) : '') + ' 页'
    // 结果卡右下角的小标签：带上这段最开头的原文，读者一眼知道这张卡对应哪一段。
    const resultSnippet = current.phase === 'done'
      ? startSnippet([...(current.passed || []), ...(current.current || [])], 10)
      : ''
    if (current.phase === 'done') {
      chipKind.hidden = false
      chipKind.textContent = 'AI 代读'
      chipExcerpt.textContent = resultSnippet
        ? '从「' + resultSnippet + '」'
        : (current.resume?.length ? '结果' : '完成')
    } else {
      chipKind.hidden = true
      chipKind.textContent = ''
      chipExcerpt.textContent = labels[current.phase] + pageSuffix
    }
    chipLabel.style.cursor = current.phase === 'done' ? 'pointer' : ''
    disposeHandoff()
    disposeHandoff = renderOnwardHandoff(chipSummary, current.phase === 'done' ? current.summary || '' : '', current.handoff)
    paintNoteBadges()
    chipDelete.disabled = !current.resultId
    chipToggle.hidden = current.phase !== 'done'
    applyExpanded()
    if (chip.parentElement !== container) container.appendChild(chip)
    // ── 页边：一根开口实线轨道 ─────────────────────────────────────────────
    const covered = [...(current.passed || []), ...(active ? shown : [])]
    const coveredSnippet = current.phase === 'done' ? startSnippet(covered) : ''
    const groups = railGroups(covered, getPage, resolveAnchor)
    const column = new Map(groups.map(group => [group.pageNum, { left: Math.round(group.left), right: Math.round(group.right) }]))
    // 历史结果卡：轨道和小旗由阅读器统一按"所有已完成代读"画，避免重复；
    // 但「从这里接着读」的分隔线只有这里会画。以前连它也跳过，滚动把当前结果切成历史卡后，
    // 这条横线就再也回不来（2026-12-17 用户实报）。静默模式只补这条线，不重复画轨道。
    if (silentMarks) {
      if (current.phase === 'done') drawHandoff(current.resume, column, null, null, coveredSnippet)
      return
    }

    const railAction = current.phase === 'done' && current.resultId
      ? '查看自主代读结果' : '跳到 AI 正在读的位置'
    const preview = onPreview ? () => onPreview(covered) : null
    const clearPreview = onPreview ? () => onPreview(null) : null
    for (const group of groups) {
      const rect = group.rect
      const railLeft = Math.max(2, Math.round(group.left - 32))
      const rail = document.createElement('button')
      rail.type = 'button'
      rail.className = 'rd-ai-rail is-onward'
      rail.title = railAction
      rail.setAttribute('aria-label', railAction)
      // 纵向/横向都挂在页盒子上（百分比 + 固定像素边距）：缩放时自动跟着文字走
      rail.style.left = pagePercentClamp(group.left, rect, -32, 2, 'width') || railLeft + 'px'
      rail.style.top = pagePercent(Math.round(group.top), rect) || Math.round(group.top) + 'px'
      rail.style.height = pagePercent(Math.max(2, Math.round(group.bottom - group.top)), rect) || Math.max(2, Math.round(group.bottom - group.top)) + 'px'
      // 点轨道任意一处 = 打开结果 / 跳到此刻读到的那行：结果入口不再只在范围末尾
      rail.onclick = (event) => { event?.preventDefault?.(); event?.stopPropagation?.(); activateReading() }
      if (preview) {
        rail.onmouseenter = preview
        rail.onmouseleave = clearPreview
        rail.onfocus = preview
        rail.onblur = clearPreview
      }
      group.page.wrap.appendChild(rail)
      marks.push(rail)
    }
    const first = groups[0]
    if (first) {
      const rect = first.rect
      const railLeft = Math.max(2, Math.round(first.left - 32))
      const dot = document.createElement('span')
      dot.className = 'rd-ai-dot'
      dot.setAttribute('aria-hidden', 'true')
      dot.style.left = pagePercentClamp(first.left, rect, -35, 0, 'width') || Math.max(0, railLeft - 3) + 'px'
      dot.style.top = pagePercentOffset(Math.round(first.top), rect, -4) || (Math.round(first.top) - 4) + 'px'
      first.page.wrap.appendChild(dot)
      marks.push(dot)
      // 起点小旗：也做成入口（与轨道同一个动作），但外形仍是静态标识，不抢结果小旗的语义。
      const wrap = document.createElement('div')
      wrap.className = 'rd-ai-flag-wrap'
      const flag = document.createElement('button')
      flag.type = 'button'
      flag.className = 'rd-ai-flag is-static is-actionable'
      flag.title = railAction
      flag.setAttribute('aria-label', railAction)
      flag.onclick = (event) => { event?.preventDefault?.(); event?.stopPropagation?.(); activateReading() }
      const flagLabel = document.createElement('b')
      flagLabel.textContent = 'AI 从这里读'
      const flagMeta = document.createElement('span')
      flagMeta.textContent = '第 ' + first.pageNum + ' 页'
      flag.append(flagLabel, flagMeta)
      wrap.appendChild(flag)
      placeAiFlag(wrap, flag, {
        pageRect: rect, textLeft: first.left, top: Math.max(2, Math.round(first.top) - 2),
        sideOffset: -132, railOffset: -32, narrowText: '从这里读',
      })
      first.page.wrap.appendChild(wrap)
      alignFlagConnector(wrap, first.top, rect)
      if (preview) {
        wrap.onmouseenter = preview
        wrap.onmouseleave = clearPreview
      }
      marks.push(wrap)
    }
    if (active) {
      const last = groups.at(-1)
      if (last) {
        const rect = last.rect
        const dot = document.createElement('span')
        dot.className = 'rd-ai-dot is-end'
        dot.setAttribute('aria-hidden', 'true')
        dot.style.left = pagePercentClamp(last.left, rect, -36, 0, 'width') || Math.max(0, Math.round(last.left - 32) - 4) + 'px'
        dot.style.top = pagePercentOffset(Math.round(last.bottom), rect, -5) || (Math.round(last.bottom) - 5) + 'px'
        last.page.wrap.appendChild(dot)
        marks.push(dot)
        const busy = document.createElement('i')
        busy.className = 'rd-ai-busy'
        busy.textContent = current.phase === 'summarizing' ? '正在整理'
          : current.phase === 'reviewing' ? '正在回看' : '正在读'
        // 右端对齐到空心点左边 8px（CSS 里 transform: translateX(-100%)）：
        // 原来用固定 left，标签宽度会随“正在整理”这类文字变宽、压到空心点上，
        // 看上去像被裁掉一块（2026-12-10 用户实报“正在读样式不完整”）。
        busy.style.left = pagePercentOffset(last.left, rect, -43, 'width')
          || Math.max(0, Math.round(last.left) - 43) + 'px'
        busy.style.top = pagePercentOffset(Math.round(last.bottom), rect, -10) || (Math.round(last.bottom) - 10) + 'px'
        last.page.wrap.appendChild(busy)
        marks.push(busy)
      }
    }
    // 接读位置用「分隔线 + 从这里接着读」，不用色块：
    // AI 停下的地方由 AI 决定，读者从这里接手。
    if (current.phase === 'done') drawHandoff(current.resume, column, preview, clearPreview, coveredSnippet)
    // 把页边所有小旗排一遍：段落代读和自主代读重叠时上下错开，不叠在一起。
    onLayout()
  }
  /** 收起态只留一行标签；摘要和两个动作都放进展开态。 */
  function applyExpanded() {
    if (!chip) return
    chip.classList.toggle('is-collapsed', !expanded)
    chip.classList.toggle('is-expanded', expanded)
    chipToggle.textContent = expanded ? '收起' : '展开'
    chipToggle.setAttribute('aria-expanded', String(expanded))
    chipSummary.hidden = !expanded || !chipSummary.textContent
    if (!chipSummary.hidden && current?.phase === 'done') globalThis.CoreadUsage?.view(chipSummary, current.resultId)
    chipAdd.hidden = addingSelection || !expanded || current?.phase !== 'done' || !current.resultId || !onAddToConversation
    chipDelete.hidden = !expanded || current?.phase !== 'done'
    positionNoteBadges()
  }
  /**
   * 在 AI 停下的那一行上方画一道分隔线，线上标「从这里接着读」。
   *
   * 起点可能在行首，也可能在一句的中间。所以分两件事：
   *   · 线：通栏，取这一页正文的左右边界——它表达"以下是你要自己读的"；
   *   · 标签：对准起点那个字——它表达"具体从哪个字开始"。
   * 起点在行中时，线不从半空开始，标签也不会跟着线跑到左边。
   */
  function drawHandoff(anchors, column, preview = null, clearPreview = null, snippet = '') {
    let flagged = false
    for (const anchor of anchors || []) {
      const page = getPage(anchor.page)
      const range = resolveAnchor(anchor)
      if (!page || !range) continue
      const pageRect = page.wrap.getBoundingClientRect()
      const rects = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0)
      if (!rects.length) continue
      // 起点取「第一个矩形」，不能取最左边界：区间跨行时，后面每一行都从行首开始，
      // 取最左会把起点错算到行首去（2026-12-08 用户问"起点在行中间怎么办"时踩到的）。
      const first = rects[0]
      const startX = Math.round(first.left - pageRect.left)
      const rangeRight = Math.round(Math.max(...rects.map(r => r.right)) - pageRect.left)
      const top = first.top - pageRect.top
      // 线画在「上一行下沿」和「这段上沿」的中间。有真实行边界就按它算，
      // 量不到才退回 12px——固定像素碰上大字号会压到字上（2026-12-08 实报）。
      const gapTop = lineBottomAbove(page.layer, top, pageRect)
      const gap = gapTop == null ? null : top - gapTop
      const dividerY = gapTop == null ? top - 12 : gapTop + Math.max(0, gap) / 2
      // 标签高 18px。上下两行之间真有一整条空白时照常把「从这里接着读 · 摘录」放在线上；
      // 行距紧的 PDF 中间缝不够时，不藏掉它，也不让底板压住字，而是原句竖排到页边空白。
      const roomy = gap != null && gap >= 20
      const span = column.get(anchor.page)
      const lineLeft = Math.max(0, Math.min(span ? span.left : startX - 12, startX))
      const lineRight = Math.max(span ? span.right : rangeRight, startX + 1)
      const mark = document.createElement('span')
      mark.className = 'rd-ai-handoff'
      mark.setAttribute('aria-hidden', 'true')
      mark.style.left = pagePercent(lineLeft, pageRect, 'width') || lineLeft + 'px'
      mark.style.width = pagePercent(Math.max(1, lineRight - lineLeft), pageRect, 'width') || Math.max(1, lineRight - lineLeft) + 'px'
      mark.style.top = pagePercent(Math.round(dividerY), pageRect) || Math.round(dividerY) + 'px'
      mark.style.height = '1px'
      const label = document.createElement('i')
      label.className = 'rd-ai-handoff-label'
      mark.appendChild(label)
      page.wrap.appendChild(mark)
      marks.push(mark)
      const labelText = snippet ? '从这里接着读 · ' + snippet : '从这里接着读'
      if (roomy) {
        // 只写「从这里接着读」时，多条自主代读都长一样；带上这段最前面的原文，
        // 读者一眼能认出这条标记对应的是哪一段。
        label.textContent = labelText
        // 标签贴着起点；起点太靠右时往里收，别跑出这一栏。
        const labelLeft = Math.max(0, Math.min(startX - lineLeft, lineRight - lineLeft - 96))
        label.style.left = labelLeft + 'px'
        // 原文摘录可能比原来的固定标签长：按剩余行宽截断，别越出正文栏。
        label.style.maxWidth = Math.max(80, lineRight - lineLeft - labelLeft) + 'px'
      } else {
        label.textContent = labelText
        const pad = 4
        const width = label.offsetWidth || 84
        const leftRoom = lineLeft - pad, rightRoom = pageRect.width - lineRight - pad
        if (rightRoom >= width) {
          label.style.left = (lineRight - lineLeft + pad) + 'px'
        } else if (leftRoom >= width) {
          label.style.left = (-width - pad) + 'px'
        } else {
          // 页边横向也放不下整句时竖排贴在正文栏右侧的空白里（不碰文字，也不再消失）。
          label.classList.add('is-side')
          label.style.writingMode = 'vertical-rl'
          label.style.textOrientation = 'upright'
          label.style.left = (lineRight - lineLeft + pad) + 'px'
          label.style.top = '-2px'
          const sideHeight = label.offsetHeight || 0
          if (sideHeight && pageRect.height - dividerY - 4 < sideHeight && dividerY - 4 >= sideHeight) {
            label.style.top = (-sideHeight + 2) + 'px'
          }
        }
      }
      // 结果入口：页边一枚小旗；打开的是右下角浮动卡，读完不会把正文压住。
      if (!flagged) {
        flagged = true
        const flagWrap = document.createElement('div')
        flagWrap.className = 'rd-ai-flag-wrap'
        const flag = document.createElement('button')
        flag.type = 'button'
        flag.className = 'rd-ai-flag is-result'
        flag.title = '查看自主代读结果' + (snippet ? ' · ' + snippet : '')
        flag.setAttribute('aria-label', '查看自主代读结果')
        const flagLabel = document.createElement('b')
        flagLabel.textContent = 'AI 代读结果'
        const flagSpan = document.createElement('span')
        flagSpan.textContent = snippet ? '从「' + snippet + '」' : '查看'
        flag.append(flagLabel, flagSpan)
        flag.onclick = () => { resultOpen = true; render() }
        flagWrap.appendChild(flag)
        placeAiFlag(flagWrap, flag, {
          pageRect, textLeft: Math.min(lineLeft, startX), top: Math.max(2, Math.round(dividerY) - 40),
          sideOffset: -134, railOffset: -32, narrowText: '查看结果',
        })
        page.wrap.appendChild(flagWrap)
        // 连接线对准「从这里接着读」这条线，而不是旗子一半高度处
        alignFlagConnector(flagWrap, dividerY, pageRect)
        if (preview) {
          flagWrap.onmouseenter = preview
          flagWrap.onmouseleave = clearPreview
        }
        marks.push(flagWrap)
      }
    }
  }
  function update(data) {
    if (data.bookId !== getBookId()) return
    const restoresId = current && current.runId === data.runId && current.phase === 'done' && data.phase === 'done' && data.resultId
    if (current && data.runId === current.runId && data.updatedAt < current.updatedAt && !restoresId) return
    silentMarks = false
    savedReturn = null
    clearTimeout(expiry)
    clearTimeout(stopTimer)
    if (data.runId !== stickyRun) { stickyRun = data.runId; stickyCurrent = [] }
    if (data.current?.length) stickyCurrent = data.current
    const key = [data.runId, data.phase, JSON.stringify(data.current)].join(':')
    if (key !== sweepKey) { sweepKey = key; sweepStarted = Date.now() }
    current = data
    render()
    if (!['done', 'stopped', 'error'].includes(data.phase)) {
      expiry = setTimeout(() => { current = { ...current, phase: 'error', current: [] }; render() }, 300000)
    }
    // 已停止/中断不再留下常驻卡（2026-12-09 用户实报）；过几秒把页边轨道也收掉。
    if (['stopped', 'error'].includes(data.phase)) {
      stopTimer = setTimeout(() => {
        if (current && ['stopped', 'error'].includes(current.phase)) reset()
      }, 5000)
    }
  }
  function reset() {
    clearTimeout(expiry)
    clearTimeout(stopTimer)
    current = null
    stickyCurrent = []
    stickyRun = ''
    resultOpen = false
    silentMarks = false
    savedReturn = null
    render()
  }
  /**
   * 打开一条**历史**自主代读的结果卡（页边轨道不止一条时要能分别查看）。
   * 只画卡、不重画页边标记：标记由阅读器统一按"所有已完成代读"画，
   * 否则同一段范围会被画两遍（一条来自这里，一条来自历史）。
   */
  function openSaved(reading) {
    const id = Number(reading?.id)
    if (!Number.isSafeInteger(id) || id <= 0) return
    if (!silentMarks) savedReturn = current
    silentMarks = true
    current = {
      bookId: getBookId(), runId: reading.runId || 'saved:' + id, phase: 'done',
      updatedAt: Number(reading.createdAt) || Date.now(), resultId: id,
      current: [], passed: reading.anchors || [], resume: reading.resume || [],
      summary: String(reading.content || ''), handoff: reading.handoff,
    }
    lastRun = current.runId
    expanded = false
    resultOpen = true
    // 让阅读器按"所有已完成代读"重画一遍页边标记（这条自己由历史层画）；
    // 没有回调（单测）时退回本地 render，至少把卡显示出来。
    if (onMarksChanged) onMarksChanged()
    else render()
  }
  /** 当前由页边进度自己画的那条完成结果（历史标记渲染要避开它，免得画两遍）。 */
  function marksResultId() {
    if (!current || silentMarks) return null
    const id = Number(current.resultId)
    return Number.isSafeInteger(id) && id > 0 ? id : null
  }
  function removeResult(id, runId) {
    if (current && (current.resultId === id || (runId && current.runId === runId))) reset()
  }
  const doc = container?.ownerDocument || globalThis.document
  doc?.addEventListener?.('selectionchange', syncSelectionAdd)
  // 滚轮只移动视图：重新量一次选区和按钮位置，选区还在可见范围就继续显示，不再一律收起。
  doc?.addEventListener?.('scroll', () => { syncSelectionAdd(); queueNoteBadges() }, true)
  // 点页面别处 / 按 Esc 才算放弃这次选区；点浮钮本身不能把锚点清掉。
  doc?.addEventListener?.('pointerdown', event => {
    if (activeNoteId && !event.target?.closest?.('.rd-onward-note-badge')) { activeNoteId = ''; syncActiveNote() }
    if (event.target?.closest?.('.rd-onward-selection-add, .rd-comment-pop')) return
    if (selectionAnchor) clearSelectionAdd()
  }, true)
  doc?.addEventListener?.('keydown', event => {
    if (event.key === 'Escape' && activeNoteId) { activeNoteId = ''; syncActiveNote() }
    if (event.key === 'Escape' && selectionAnchor) clearSelectionAdd()
  })
  // 展开的结果卡：点到卡片外面就收起成一行（不再用「×」整张关掉，标签留着当入口）。
  doc?.addEventListener?.('pointerdown', (event) => {
    if (!expanded || !chip || chip.hidden) return
    if (chip.contains?.(event.target)) return
    // 角标浮层、原文浮窗、选区旁的「添加到对话」浮钮、备注弹窗都不在结果卡里，
    // 但它们是卡片的操作路径：点它们（包括在备注框里打字、点取消/添加）不能把卡片收起。
    if (event.target?.closest?.('.rd-onward-note-badge, .onward-source-preview, .rd-onward-selection-add, .rd-comment-pop')) return
    expanded = false
    applyExpanded()
    onResize()
  }, true)
  globalThis.window?.addEventListener?.('resize', () => { hideSelectionAdd(); queueNoteBadges() })
  // 注释存储（草稿 / 侧栏待接手 / 已发送）更新后，重画结果卡上的高亮与角标。
  function refreshAnnotations() { render() }
  return { update, reset, render, removeResult, openSaved, marksResultId, refreshAnnotations }
}
