// 旧代读的 [原文] 只是来源标记。显示时去掉；校验仍使用原 quote/offset，不能用显示文字改数据。
const displayQuoteText = value => String(value || '').replace(/[ \t]*\[原文\](?:[ \t]*\n)?/g, '')

// 角标固定在选区最后一个字的右上方，不避让、不改变正文宽度。
function chooseReplyCommentBadge({ anchor, height, bounds }) {
  if (anchor.top < bounds.top || anchor.bottom > bounds.bottom) return null
  return { left: anchor.right + 2, top: anchor.top - height + 8 }
}

// 选区浮层跟着被选的文字走。文字还在消息区的可见范围内才显示；滚出去时返回 null，
// 调用方只暂时收起面板、保留待添加的选区，滚回来还能原位出现。
function chooseReplyCommentPopover({ anchor, size, viewport, bounds }) {
  if (!anchor || !size || !bounds || anchor.width <= 0 || anchor.height <= 0) return null
  const left = Math.max(0, bounds.left), right = Math.min(viewport.width, bounds.right)
  const top = Math.max(0, bounds.top), bottom = Math.min(viewport.height, bounds.bottom)
  if (anchor.right <= left || anchor.left >= right || anchor.bottom <= top || anchor.top >= bottom) return null
  return {
    left: Math.max(8, Math.min(anchor.left, viewport.width - size.width - 8)),
    top: Math.max(8, Math.min(anchor.top - size.height - 8, viewport.height - size.height - 8)),
  }
}

// 角标表示本条回复中的第几处划线，不累加其他回复的历史注释。
function replyCommentNumbers(entries) {
  const groups = new Map(), numbers = new Map()
  for (const entry of entries) {
    const key = entry.source.messageId
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(entry)
  }
  for (const group of groups.values()) {
    group.sort((a, b) => a.source.startOffset - b.source.startOffset || a.source.endOffset - b.source.endOffset)
    group.forEach((entry, i) => numbers.set(entry.id, i + 1))
  }
  return numbers
}

// 回复选区只绘制高亮，不改动正文中的链接、代码和排版。
(() => {
  const drafts = new Map(), turns = new Map(), sent = new Map(), replies = new Map(), cancelled = new Set()
  const storage = globalThis.chrome?.storage?.local
  const storageKey = 'replyCommentDraftsV1'
  let scopeFor = key => key || '', configured = false, writeQueue = Promise.resolve()
  let context = () => '', active = '', selection = null, frame = 0, editing = null, editingBefore = '', pinnedActions = null
  const msgs = document.getElementById('msgs'), wrap = document.getElementById('input-wrap')
  const panel = document.createElement('div')
  panel.id = 'reply-comment-popover'; panel.hidden = true
  const add = document.createElement('button')
  add.type = 'button'; add.textContent = '添加到对话'
  panel.appendChild(add); document.body.appendChild(panel)
  const tray = document.createElement('div')
  tray.id = 'reply-comment-drafts'; tray.hidden = true; wrap.prepend(tray)
  const badges = document.createElement('div')
  badges.id = 'reply-comment-badges'; document.body.appendChild(badges)

  const list = document.createElement('div')
  list.id = 'reply-comment-list'; list.hidden = true
  list.setAttribute('aria-label', '对话注释')
  document.body.appendChild(list)
  const editorPanel = document.createElement('form')
  editorPanel.id = 'reply-comment-editor'; editorPanel.hidden = true
  // 语音快捷键要把它当成最上层弹窗：焦点在侧栏输入框上时，转写也要落进这里的评论框。
  editorPanel.setAttribute('role', 'dialog')
  editorPanel.setAttribute('aria-modal', 'true')
  editorPanel.setAttribute('aria-label', '编辑注释')
  editorPanel.innerHTML = '<textarea rows="2" placeholder="添加可选评论…" aria-label="评论内容"></textarea><div class="rc-editor-actions"><button type="button" class="rc-delete" aria-label="删除注释"></button><button type="button" class="rc-mic" aria-label="语音输入" title="语音输入"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5 11v1a7 7 0 0 0 14 0v-1m-7 8v3m-3 0h6"/></svg><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" hidden><rect x="6" y="6" width="12" height="12" rx="2"/></svg></button><span></span><button type="button" class="rc-cancel">取消</button><button type="submit" class="rc-save">保存</button></div>'
  document.body.appendChild(editorPanel)
  const commentInput = editorPanel.querySelector('textarea')
  const commentMic = editorPanel.querySelector('.rc-mic')
  const icons = {
    edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="m16 3 5 5-12 12-6 1 1-6Z"/><path d="m14 5 5 5"/></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7"/></svg>',
  }
  editorPanel.querySelector('.rc-delete').innerHTML = icons.trash

  const current = () => drafts.get(context()) || []
  const asData = entry => ({
    id: entry.id, text: entry.quote, comment: entry.comment,
    source: { ...entry.source },
  })
  const fromData = (data, key, sentMessageId) => ({
    id: data.id, quote: data.text, comment: data.comment || '', source: { ...data.source },
    key, range: null, sentMessageId,
  })
  // 代读结果与自主代读交代的注释画在各自的结果页/结果卡上，侧栏里没有对应的 AI 气泡可以挂角标。
  // 发送成功后把这些注释另外存一份，结果页据此继续显示已发送的角标与高亮。
  const sentReadingPrefix = 'replyCommentSent:'
  function rememberSentReading(entries) {
    const records = entries.filter(e => ['guided-reading-text-v1', 'onward-handoff-v1'].includes(e?.source?.format))
    if (!records.length || !storage?.set) return
    storage.set(Object.fromEntries(records.map(e => [sentReadingPrefix + e.id, { ...asData(e), sent: true }])))
      .catch(error => console.warn('[CoRead] 已发送注释存档失败', error))
  }
  const markers = () => {
    const merged = new Map([...sent.values()].filter(e => e.key === context()).map(e => [e.id, e]))
    current().forEach(e => merged.set(e.id, e))
    return [...merged.values()]
  }
  function textNodes(bubble) {
    const nodes = [], walker = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const node = walker.currentNode
      if (!node.parentElement.closest('.cite-box, .ref-quote-preview, .retry-answer, .rc-question-annotations, .reply-actions')) nodes.push(node)
    }
    return nodes
  }
  function captureSource(bubble, range) {
    const messageId = Number(bubble.closest('.msg-assistant').dataset.messageId)
    if (!messageId) return null
    const nodes = textNodes(bubble)
    let text = '', start = null, end = null
    for (const node of nodes) {
      const offset = text.length
      text += node.textContent
      if (!range.intersectsNode(node)) continue
      const a = node === range.startContainer ? range.startOffset : 0
      const b = node === range.endContainer ? range.endOffset : node.length
      if (b <= a) continue
      if (start === null) start = offset + a
      end = offset + b
    }
    if (start === null || end === null) return null
    while (start < end && /\s/.test(text[start])) start++
    while (end > start && /\s/.test(text[end - 1])) end--
    if (start === end) return null
    return { messageId, startOffset: start, endOffset: end, text, format: 'rendered-text-v1' }
  }
  function resolveRange(entry) {
    const message = replies.get(Number(entry.source?.messageId))
    const bubble = message?.isConnected && message.querySelector('.bubble')
    if (!bubble) { entry.range = null; return }
    const nodes = textNodes(bubble), text = nodes.map(n => n.textContent).join('')
    const { startOffset, endOffset } = entry.source
    // 原回复有变化时不按相似文字猜位置；同一句话可能出现多次。
    if (text !== entry.source.text || text.slice(startOffset, endOffset) !== entry.quote) { entry.range = null; return }
    const range = document.createRange()
    let offset = 0, started = false
    for (const node of nodes) {
      const end = offset + node.length
      if (!started && startOffset < end) { range.setStart(node, startOffset - offset); started = true }
      if (started && endOffset <= end) { range.setEnd(node, endOffset - offset); entry.range = range; return }
      offset = end
    }
    entry.range = null
  }
  function rebind() { markers().forEach(resolveRange) }
  function persistDrafts() {
    writeQueue = writeQueue.then(() => ready).then(() => storage?.set({ [storageKey]: Object.fromEntries([...drafts].map(([key, entries]) => [key, entries.map(asData)])) })).catch(e => console.warn('[CoRead] 注释草稿保存失败', e))
    return writeQueue
  }
  const ready = Promise.resolve(storage?.get(storageKey)).then(data => {
    for (const [key, entries] of Object.entries(data?.[storageKey] || {})) {
      if (!drafts.has(key) && Array.isArray(entries)) drafts.set(key, entries.filter(e => e?.source && typeof e.text === 'string').map(e => fromData(e, key)))
    }
    rebind(); paint()
  }).catch(e => console.warn('[CoRead] 注释草稿读取失败', e))
  let externalQueue = Promise.resolve()
  function consumeReadingComments() {
    externalQueue = externalQueue.then(async () => {
      await ready
      if (!configured) return
      const all = await storage?.get(null)
      const consumed = []
      for (const [key, value] of Object.entries(all || {})) {
        if (!key.startsWith('readingComment:') || !value?.annotation?.source || !value.conversation) continue
        const scope = scopeFor(value.conversation)
        const entry = fromData(value.annotation, scope)
        const entries = drafts.get(scope) || []
        if (value.remove) drafts.set(scope, entries.filter(e => e.id !== entry.id))
        else if (!sent.has(entry.id)) drafts.set(scope, [...entries.filter(e => e.id !== entry.id), entry])
        consumed.push(key)
      }
      if (consumed.length) { await persistDrafts(); await storage.remove(consumed); rebind(); paint() }
    }).catch(e => console.warn('[CoRead] 代读注释接收失败', e))
    return externalQueue
  }
  globalThis.chrome?.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && Object.entries(changes).some(([key, change]) => key.startsWith('readingComment:') && change.newValue)) consumeReadingComments()
  })
  ready.then(consumeReadingComments)

  function closeEditor() {
    if (commentMic?.dataset.state === 'recording') localSpeech.cancel()
    editorPanel.hidden = true; editing = null; editingBefore = ''
    if (globalThis.CSS?.highlights) CSS.highlights.delete('reply-comment-focus')
    badges.querySelectorAll('.is-active').forEach(b => b.classList.remove('is-active'))
  }
  /**
   * 评论输入即时写回这条注释。以前只在点「保存」/按回车时才写：
   * 输入后直接点角标、点主输入框或点发送，都会用旧的空值覆盖或丢掉刚打的内容，
   * 再次打开角标只剩空框（2026-12-17 用户实报）。点「取消」或按 Esc 恢复打开时的原值；
   * 点到别处关闭编辑框则保留已输入的内容（不再静默丢弃）。
   */
  function syncEditorComment() {
    if (!editing || commentInput.readOnly) return false
    editing.comment = commentInput.value.trim()
    return true
  }
  function cancelEditor() {
    if (editing && !commentInput.readOnly) {
      editing.comment = editingBefore
      persistDrafts()
    }
    closeEditor()
  }
  function place(popup, rect) {
    popup.hidden = false
    popup.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - popup.offsetWidth - 8)) + 'px'
    const above = rect.top - popup.offsetHeight - 10
    popup.style.top = Math.max(8, Math.min(above >= 8 ? above : rect.bottom + 10, window.innerHeight - popup.offsetHeight - 8)) + 'px'
  }
  function openEditor(entry, anchor) {
    const rect = anchor.getBoundingClientRect()
    close(); closeEditor(); list.hidden = true
    if (entry.range && globalThis.CSS?.highlights && globalThis.Highlight) CSS.highlights.set('reply-comment-focus', new Highlight(entry.range))
    const index = markers().findIndex(e => e.id === entry.id)
    if (index >= 0) badges.children[index]?.classList.add('is-active')
    editing = entry; editingBefore = entry.comment || ''; commentInput.value = entry.comment || ''
    commentInput.readOnly = !!entry.sentMessageId
    editorPanel.querySelector('.rc-save').hidden = !!entry.sentMessageId
    editorPanel.querySelector('.rc-delete').hidden = !!entry.sentMessageId
    commentMic.hidden = !!entry.sentMessageId
    editorPanel.querySelector('.rc-cancel').textContent = entry.sentMessageId ? '关闭' : '取消'
    // 有原文选区的注释跟着原文走；找不到原文时才退回按触发按钮定位。
    if (!positionEditor()) place(editorPanel, rect)
    commentInput.focus()
  }
  function removeEntry(entry) {
    drafts.set(context(), current().filter(e => e !== entry))
    closeEditor(); persistDrafts(); paint()
  }
  editorPanel.addEventListener('submit', event => {
    event.preventDefault()
    if (!editing || !current().includes(editing)) return
    syncEditorComment()
    closeEditor(); persistDrafts(); paint()
    // 保存完把焦点还给对话输入框：接着按回车就能直接发送，全程不用碰鼠标。
    const mainInput = document.getElementById('input')
    if (mainInput && mainInput.getClientRects().length) mainInput.focus()
  })
  commentInput.addEventListener('input', () => {
    if (syncEditorComment()) persistDrafts()
  })
  editorPanel.querySelector('.rc-cancel').addEventListener('click', cancelEditor)
  editorPanel.querySelector('.rc-delete').addEventListener('click', () => { if (editing) removeEntry(editing) })
  commentMic.addEventListener('click', () => {
    if (!editing || commentInput.readOnly) return
    void localSpeech.microphone(commentInput, commentMic)
  })
  commentInput.addEventListener('keydown', event => {
    event.stopPropagation()
    if (event.key === 'Escape') { event.preventDefault(); cancelEditor() }
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault(); editorPanel.requestSubmit()
    }
  })

  /**
   * 选区浮层开着时，把这条回复的朗读按钮钉住保持可见（浮层收起后解除）。
   * 朗读按钮现在绝对定位、不参与排版高度；这里只保留可见性，不再靠高度切换。
   */
  function pinActions(message) {
    if (pinnedActions && pinnedActions !== message) pinnedActions.classList.remove('reply-comments-open')
    pinnedActions = message || null
    pinnedActions?.classList.add('reply-comments-open')
  }
  function close() {
    panel.hidden = true; selection = null
    pinnedActions?.classList.remove('reply-comments-open'); pinnedActions = null
  }
  /**
   * 让「添加到对话」浮层贴着当前选区。滚轮只移动视图，不再把待添加的选区关掉：
   * 选区仍在可见消息区内就跟着文字重新落位；滚出可视区只暂时隐藏，滚回来重新出现。
   */
  function positionSelectionPopover() {
    if (!selection) return false
    if (!selection.range?.startContainer?.isConnected) { close(); return false }
    // 隐藏时量不到宽高，先显示再按当前选区算位置；同步完成，不会在旧位置闪一下。
    panel.hidden = false
    const box = chooseReplyCommentPopover({
      anchor: selection.range.getBoundingClientRect(),
      size: { width: panel.offsetWidth, height: panel.offsetHeight },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      bounds: msgs.getBoundingClientRect(),
    })
    if (!box) { panel.hidden = true; return false }
    panel.style.left = box.left + 'px'; panel.style.top = box.top + 'px'
    return true
  }
  /**
   * 评论编辑框也跟着所注释的原文走。滚出消息区只暂时藏起，编辑状态和已输入内容都保留；
   * 滚回来再按同一段的选区位置出现。始终贴在选区上方，不在顶边翻面。
   */
  function positionEditor() {
    if (!editing) return false
    const range = editing.range
    if (!range?.startContainer?.isConnected) return false
    // 隐藏时量不到宽高，先显示再按当前选区算位置。
    editorPanel.hidden = false
    const box = chooseReplyCommentPopover({
      anchor: range.getBoundingClientRect(),
      size: { width: editorPanel.offsetWidth, height: editorPanel.offsetHeight },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      bounds: msgs.getBoundingClientRect(),
    })
    if (!box) { editorPanel.hidden = true; return false }
    editorPanel.style.left = box.left + 'px'; editorPanel.style.top = box.top + 'px'
    return true
  }
  function endRect(range) {
    if (!range?.startContainer.isConnected) return null
    const root = range.commonAncestorContainer
    const nodes = []
    if (root.nodeType === Node.TEXT_NODE) nodes.push(root)
    else {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) if (range.intersectsNode(walker.currentNode)) nodes.push(walker.currentNode)
    }
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i]
      const start = node === range.startContainer ? range.startOffset : 0
      let end = node === range.endContainer ? range.endOffset : node.length
      while (end > start && /\s/.test(node.textContent[end - 1])) end--
      if (end <= start) continue
      const tail = document.createRange()
      tail.setStart(node, Math.max(start, end - 1)); tail.setEnd(node, end)
      const rect = Array.from(tail.getClientRects()).find(r => r.width > 0 && r.height > 0)
      if (rect) return rect
    }
    return null
  }
  function positionBadges() {
    const visibleMarkers = markers()
    if (!visibleMarkers.length) return
    const outer = msgs.getBoundingClientRect()
    const bounds = { left: outer.left, right: outer.left + msgs.clientWidth, top: outer.top, bottom: outer.bottom }
    Array.from(badges.children).forEach((badge, i) => {
      const anchor = endRect(visibleMarkers[i].range)
      badge.hidden = false
      const placed = anchor && chooseReplyCommentBadge({ anchor, height: badge.offsetHeight, bounds })
      badge.hidden = !placed
      if (!placed) return
      badge.style.left = placed.left + 'px'; badge.style.top = placed.top + 'px'
    })
  }
  function queuePosition() {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; positionBadges() })
  }
  function paint() {
    const entries = current()
    const listWasOpen = !list.hidden
    if (globalThis.CSS?.highlights) CSS.highlights.delete('reply-comment-focus')
    tray.replaceChildren(); badges.replaceChildren(); list.replaceChildren(); tray.hidden = !entries.length
    list.hidden = !entries.length || !listWasOpen
    wrap.classList.toggle('has-reply-comments', !!entries.length)
    const summary = document.createElement('button')
    summary.type = 'button'; summary.className = 'rc-summary'
    summary.textContent = '▤  ' + entries.length + ' 条注释'
    summary.setAttribute('aria-expanded', String(!list.hidden))
    summary.addEventListener('click', () => {
      closeEditor(); close()
      if (!list.hidden) { list.hidden = true; summary.setAttribute('aria-expanded', 'false') }
      else { place(list, summary.getBoundingClientRect()); summary.setAttribute('aria-expanded', 'true') }
    })
    const clear = document.createElement('button')
    clear.type = 'button'; clear.className = 'rc-clear'; clear.textContent = '×'
    clear.setAttribute('aria-label', '移除全部注释')
    clear.addEventListener('click', () => { drafts.set(context(), []); closeEditor(); persistDrafts(); paint() })
    tray.append(summary, clear)
    entries.forEach((entry, i) => {
      const row = document.createElement('div'); row.className = 'rc-list-row'
      const number = document.createElement('span'); number.className = 'rc-list-number'; number.textContent = (i + 1) + '。'
      const content = document.createElement('div'); content.className = 'rc-list-content'
      const label = document.createElement('div'); label.className = 'rc-list-label'; label.textContent = '所选文本：'
      const quote = document.createElement('div'); quote.className = 'rc-list-quote'; quote.textContent = displayQuoteText(entry.quote)
      content.append(label, quote)
      if (entry.comment) {
        const note = document.createElement('div'); note.className = 'rc-list-note'; note.textContent = entry.comment
        content.appendChild(note)
      }
      const edit = document.createElement('button'); edit.type = 'button'; edit.className = 'rc-icon'
      edit.innerHTML = icons.edit; edit.setAttribute('aria-label', '编辑第 ' + (i + 1) + ' 条注释')
      edit.addEventListener('click', () => openEditor(entry, edit))
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'rc-icon'
      remove.innerHTML = icons.trash; remove.setAttribute('aria-label', '删除第 ' + (i + 1) + ' 条注释')
      remove.addEventListener('click', () => removeEntry(entry))
      row.append(number, content, edit, remove); list.appendChild(row)
    })
    const numberedMarkers = markers()
    const numbers = replyCommentNumbers(numberedMarkers)
    numberedMarkers.forEach(entry => {
      const number = numbers.get(entry.id)
      const badge = document.createElement('button')
      badge.type = 'button'; badge.className = 'reply-comment-badge'; badge.textContent = number
      badge.dataset.annotationId = entry.id
      badge.setAttribute('aria-label', (entry.sentMessageId ? '查看' : '编辑') + '本条回复的第 ' + number + ' 条评论')
      badge.addEventListener('click', () => openEditor(entry, badge))
      badges.appendChild(badge)
    })
    if (!list.hidden) place(list, summary.getBoundingClientRect())
    if (editing) {
      const entry = markers().find(e => e.id === editing.id)
      if (entry?.range && globalThis.CSS?.highlights && globalThis.Highlight) CSS.highlights.set('reply-comment-focus', new Highlight(entry.range))
      Array.from(badges.children).find(b => b.dataset.annotationId === editing.id)?.classList.add('is-active')
      positionEditor()
    }
    queuePosition()
  }
  // 在整页松手都算：选区从 AI 回复里开始、在气泡外松手时，原来也应当出现「添加到对话」。
  document.addEventListener('mouseup', event => {
    if (event.button !== 0) return
    if (event.target?.closest?.('#reply-comment-popover, #reply-comment-editor, #reply-comment-list, #reply-comment-drafts, .reply-comment-badge')) return
    const picked = window.getSelection()
    if (!picked || picked.isCollapsed || !picked.rangeCount) { close(); return }
    const range = picked.getRangeAt(0).cloneRange()
    const element = node => node.nodeType === 1 ? node : node.parentElement
    const bubble = element(range.startContainer)?.closest('.msg-assistant .bubble')
    if (!bubble || !bubble.contains(range.endContainer) || bubble.closest('[hidden]')) { close(); return }
    if (element(range.startContainer)?.closest('.ref-quote-preview, .cite-box') || element(range.endContainer)?.closest('.ref-quote-preview, .cite-box')) { close(); return }
    const quote = range.toString().trim()
    if (!quote) return
    closeEditor(); list.hidden = true
    const source = captureSource(bubble, range)
    if (!source) {
      document.getElementById('toast').textContent = '请等这条回复保存完成后再添加注释'
      const toast = document.getElementById('toast'); toast.classList.add('on')
      setTimeout(() => toast.classList.remove('on'), 3000)
      return
    }
    active = context(); selection = { id: crypto.randomUUID(), quote: source.text.slice(source.startOffset, source.endOffset), range, comment: '', source, key: context() }; panel.hidden = false
    pinActions(bubble.closest('.msg-assistant'))
    positionSelectionPopover()
    // 选字不转移焦点，也不立即进入评论编辑。
  })
  panel.addEventListener('mousedown', event => event.preventDefault())
  add.addEventListener('click', () => {
    if (!selection || active !== context()) { close(); return }
    const entry = selection
    const entries = current(); entries.push(entry); drafts.set(context(), entries)
    close(); persistDrafts(); paint(); window.getSelection()?.removeAllRanges()
    // 等草稿托盘落位、角标重新排好后再打开评论框，避免位置还没算好就按旧坐标展示。
    requestAnimationFrame(() => {
      positionBadges()
      const badge = Array.from(badges.children).find(b => b.dataset.annotationId === entry.id)
      openEditor(entry, badge && !badge.hidden ? badge : { getBoundingClientRect: () => entry.range.getBoundingClientRect() })
    })
  })
  document.addEventListener('keydown', event => { if (event.key === 'Escape') { close(); closeEditor(); list.hidden = true } })
  document.addEventListener('mousedown', event => {
    if (!panel.contains(event.target)) close()
    if (!editorPanel.contains(event.target) && !event.target.closest('.reply-comment-badge, .rc-icon')) closeEditor()
    if (!list.contains(event.target) && !tray.contains(event.target)) list.hidden = true
  })
  document.addEventListener('scroll', event => {
    if (event.target !== msgs && event.target !== document) return
    // 滚动只让浮层重新追逐各自锚定的原文，不取消选区，也不关掉正在写的评论编辑框。
    list.hidden = true
    if (selection) positionSelectionPopover()
    if (editing) positionEditor()
    queuePosition()
  }, true)
  window.addEventListener('resize', () => { close(); closeEditor(); list.hidden = true; queuePosition() })
  new MutationObserver(() => {
    if (active !== context()) { active = context(); close(); closeEditor(); list.hidden = true; rebind(); paint() }
    else { rebind(); queuePosition() }
  }).observe(msgs, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] })
  window.CoreadReplyComments = {
    ready,
    configure(getContext, getScope) { context = getContext; if (getScope) scopeFor = getScope; configured = true; active = context(); rebind(); paint(); consumeReadingComments() },
    bindReply(el, id) {
      if (!el || !Number(id)) return
      el.dataset.messageId = String(id); replies.set(Number(id), el)
      rebind(); queuePosition()
    },
    serialize(snapshot) { return snapshot.entries.map(asData) },
    sourceIds() { return [...new Set(current().map(e => e.source.messageId))] },
    attachToQuestion(el, annotations) {
      if (!el || !annotations.length) return
      const details = document.createElement('details')
      details.className = 'rc-question-annotations'
      const summary = document.createElement('summary'); summary.textContent = annotations.length + ' 条注释'
      details.appendChild(summary)
      annotations.forEach((data, i) => {
        const item = document.createElement('div'); item.className = 'rc-sent-annotation'
        const quote = document.createElement('button'); quote.type = 'button'
        quote.textContent = (i + 1) + '. ' + displayQuoteText(data.text || data.quote)
        quote.title = '查看原回复中的选中文字'
        quote.addEventListener('click', () => {
          const entry = sent.get(data.id) || current().find(e => e.id === data.id)
          if (!entry) return
          resolveRange(entry)
          if (entry.range) entry.range.startContainer.parentElement.scrollIntoView({ block: 'center' })
          const badge = Array.from(badges.children).find(b => b.dataset.annotationId === data.id)
          openEditor(entry, badge || quote)
        })
        const note = document.createElement('div'); note.textContent = data.comment || '未填写评论'
        item.append(quote, note); details.appendChild(item)
      })
      ;(el.querySelector('.bubble') || el).appendChild(details)
    },
    importHistory(items) {
      for (const message of items) {
        if (message.role !== 'user' || !message.replyAnnotations?.length) continue
        const key = scopeFor(message.bookKey || message.bookId || '_common')
        const entries = message.replyAnnotations.filter(data => !cancelled.has(data.id)).map(data => fromData(data, key, message.id || 'sent'))
        entries.forEach(entry => sent.set(entry.id, entry))
        rememberSentReading(entries)
        const pendingDrafts = drafts.get(key) || []
        if (pendingDrafts.some(e => entries.some(s => s.id === e.id))) {
          drafts.set(key, pendingDrafts.filter(e => !entries.some(s => s.id === e.id)))
          persistDrafts()
        }
        if (message.pending) {
          const plain = message.content || ''
          const snap = { key, entries }
          const turnKey = key + '\0' + plain
          if (!turns.has(turnKey)) turns.set(turnKey, { snapshot: snap, plainContent: plain })
        }
      }
      rebind(); paint()
    },
    snapshot() { return { key: context(), entries: [...current()] } },
    prepareStop(content, stopText) {
      const key = context() + '\0'
      const turn = turns.get(key + content)
      if (turn) { turn.plainContent = stopText; turns.set(key + stopText, turn) }
    },
    stageTurn(snapshot, plainContent, content) {
      if (!snapshot.entries.length) return
      snapshot.entries.forEach(e => cancelled.delete(e.id))
      turns.set(snapshot.key + '\0' + content, { snapshot, plainContent })
      if (turns.size > 20) turns.delete(turns.keys().next().value)
    },
    restoreStopped(content) {
      const turn = turns.get(context() + '\0' + content)
      if (!turn) return null
      const { snapshot, plainContent } = turn
      // 停止先于发送回执时，迟到的 commit 不能删除刚恢复的卡片。
      snapshot.stopped = true
      snapshot.entries.forEach(e => { cancelled.add(e.id); sent.delete(e.id); delete e.sentMessageId })
      const entries = drafts.get(snapshot.key) || []
      drafts.set(snapshot.key, [...snapshot.entries, ...entries.filter(e => !snapshot.entries.some(s => s.id === e.id))])
      persistDrafts(); rebind(); paint()
      return plainContent
    },
    commit(snapshot) {
      if (snapshot.stopped) return
      closeEditor(); list.hidden = true
      snapshot.entries.forEach(e => { if (!sent.has(e.id)) sent.set(e.id, { ...e, sentMessageId: 'sent' }) })
      rememberSentReading(snapshot.entries)
      drafts.set(snapshot.key, (drafts.get(snapshot.key) || []).filter(e => !snapshot.entries.some(s => s.id === e.id)))
      persistDrafts(); rebind(); paint()
    },
  }
})()
