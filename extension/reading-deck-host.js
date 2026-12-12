// 结果接在原阅读内容之后，占用实际排版空间。
;(() => {
  if (window !== top || globalThis.CoreadReadingDeck) return
  let tabId = null, root, shadow, frame, currentId = null, handoffRoot, disposeHandoff = () => {}
  try { chrome.tabs?.getCurrent?.().then(tab => { tabId = tab?.id ?? null }).catch(() => {}) } catch {}
  // 与 PDF 阅读器里的自主代读结果同一套语言：发丝分隔线、无底色、12px 文字、4px 圆角。
  // 阴影 DOM 里拿不到 reader.css 的变量，所以色值写字面量；但刻度必须一致。
  const styles = `
    :host{display:block;position:relative;width:100%;box-sizing:border-box;margin:12px auto;max-width:1000px;font:13px/1.8 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#23262b}
    *{box-sizing:border-box}
    .deck-panel{display:flex;flex-direction:column;min-height:0;width:100%;position:relative}
    /* PDF 阅读器里结果是盖在书页上的一层 sheet，不是塞进书页的块：
       有遮罩、有明确关闭，书页保持原阅读位置不跳。 */
    :host(.coread-reading-sheet){
      position:fixed;inset:0;z-index:2147483646;display:flex;align-items:center;justify-content:center;
      margin:0;max-width:none;padding:24px;background:rgba(15,23,32,.34);
      animation:deck-fade 180ms ease-out;
    }
    :host(.coread-reading-sheet) .deck-panel{
      width:min(920px,100%);height:min(82vh,880px);background:#fff;border-radius:12px;overflow:hidden;
      box-shadow:0 24px 80px rgba(0,0,0,.35);animation:deck-pop 180ms cubic-bezier(.4,0,.2,1);
    }
    nav,footer{display:flex;align-items:center;gap:16px;padding:12px 24px;background:none;border-top:1px solid #dbe2ea}
    :host(.coread-reading-sheet) nav{flex:none;padding:0 16px;height:48px;border-top:0;border-bottom:1px solid #dbe2ea}
    nav [role=tablist]{display:flex;align-items:center;gap:16px}
    .deck-title{display:none;font-size:13px;font-weight:600;color:#23262b;letter-spacing:0}
    :host(.coread-reading-sheet) .deck-title{display:block}
    :host(.coread-reading-sheet) nav [role=tablist]{display:none}
    nav button{font-weight:600;letter-spacing:.04em;color:#6b7280}
    nav .deck-more{margin-left:auto;font-weight:400;font-size:16px;line-height:1;padding:6px 8px;letter-spacing:2px}
    nav .deck-close{font-weight:400;font-size:16px;line-height:1;padding:6px 8px;letter-spacing:0}
    button{font:inherit;font-size:12px;cursor:pointer;border:0;border-radius:4px;padding:4px 8px;background:transparent;color:#6b7280;transition:background-color 120ms,color 120ms}
    button:hover,button[aria-selected="true"]{background:rgba(100,116,139,.08);color:#23262b}
    button:focus-visible{outline:2px solid #0a7d43;outline-offset:2px}
    .deck-menu{position:absolute;top:48px;right:16px;z-index:10;min-width:136px;padding:4px;border-radius:10px;
      background:#fff;border:1px solid #e1e5eb;box-shadow:0 6px 24px rgba(0,0,0,.14)}
    .deck-menu button{display:block;width:100%;text-align:left;font-size:13px;padding:8px 10px}
    .deck-menu button.danger{color:#b03a2e}
    #panel{border-top:1px solid #dbe2ea;background:#ffffff}
    :host(.coread-reading-sheet) #panel{flex:1;min-height:0;display:flex;border-top:0;padding:0}
    #panel[hidden]{display:none}
    iframe{width:100%;height:75vh;min-height:380px;display:block;border:0;background:#ffffff}
    :host(.coread-reading-sheet) iframe{flex:1;min-height:0;height:auto}
    section{padding:12px 24px;background:none;border-top:1px solid #dbe2ea}
    p{margin:0 0 12px;white-space:pre-wrap;overflow-wrap:anywhere}
    /* 两个动作跟注记里一样靠右，「接着读」是唯一的主动作。 */
    footer{border:0;padding:0 0 12px;justify-content:flex-end;gap:8px}
    footer button:last-child{color:#0a7d43;font-weight:600}
    footer button:last-child:hover{background:#eaf7f0;color:#0a7d43}
    [hidden]{display:none!important}
    @keyframes deck-fade{from{opacity:0}to{opacity:1}}
    @keyframes deck-pop{from{opacity:0;transform:scale(.985) translateY(4px)}to{opacity:1;transform:none}}
    @media (prefers-reduced-motion: reduce){
      :host(.coread-reading-sheet),:host(.coread-reading-sheet) .deck-panel{animation:none}
    }
  `
  function show(page) {
    if (!root) return
    const active = page === 'result'
    root.dataset.front = page
    shadow.getElementById('panel').hidden = !active
    frame.inert = !active
    for (const name of ['reader', 'result']) shadow.getElementById(name).setAttribute('aria-selected', String(name === page))
  }
  function place(element, id, anchor) {
    if (window.__readerTest) {
      // PDF 阅读器：结果是盖在书页上的 sheet，不塞进页内排版。
      element.classList.add('coread-reading-sheet')
      document.body.appendChild(element)
      return
    }
    const reader = window.__readerTest
    if (reader?.mountReadingResult) reader.mountReadingResult(element, id, anchor)
    else if (!element.parentElement) (document.querySelector('article') || document.querySelector('main') || document.body).appendChild(element)
  }
  function mount() {
    root = document.createElement('div')
    root.className = 'coread-guided-ui coread-mia-ui'
    shadow = root.attachShadow({ mode: 'open' })
    shadow.innerHTML = '<style>' + styles + '</style><div class="deck-panel"><nav aria-label="代读结果"><span class="deck-title">代读结果</span><div role="tablist"><button id="reader" role="tab">阅读原文</button><button id="result" role="tab">代读结果</button></div><button id="deck-more" class="deck-more" type="button" aria-haspopup="menu" aria-expanded="false" aria-label="更多操作" title="更多操作">···</button><button id="deck-close" class="deck-close" type="button" aria-label="关闭代读结果" title="关闭（Esc）">✕</button></nav><div id="deck-menu" class="deck-menu" role="menu" hidden><button role="menuitem" type="button" data-action="regenerate">重新生成</button><button role="menuitem" type="button" data-action="delete-result" class="danger">删除代读</button></div><section id="panel" role="tabpanel" aria-label="代读结果"><iframe title="代读结果"></iframe></section></div>'
    frame = shadow.querySelector('iframe')
    // 点遮罩关闭（点面板里面不关）。shadow DOM 里用 composedPath 区分真正的点击目标。
    root.addEventListener('click', event => {
      if (event.composedPath()[0] === root) remove(currentId)
    })
    const more = shadow.getElementById('deck-more'), menu = shadow.getElementById('deck-menu')
    const closeMenu = () => { menu.hidden = true; more.setAttribute('aria-expanded', 'false') }
    more.onclick = event => {
      event.stopPropagation()
      menu.hidden = !menu.hidden
      more.setAttribute('aria-expanded', String(!menu.hidden))
    }
    menu.addEventListener('click', event => {
      const item = event.target.closest?.('[role="menuitem"]')
      if (!item) return
      const action = item.dataset.action
      closeMenu()
      frame?.contentWindow?.postMessage({ type: 'coread-reading-manage', action }, '*')
    })
    shadow.addEventListener('click', event => {
      if (!menu.hidden && !event.target.closest?.('#deck-menu, #deck-more')) closeMenu()
    })
    shadow.getElementById('deck-close').onclick = () => remove(currentId)
    for (const name of ['reader', 'result']) {
      shadow.getElementById(name).onclick = () => show(name)
      shadow.getElementById(name).onkeydown = event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        const next = event.key === 'Home' ? 'reader' : event.key === 'End' ? 'result' : name === 'reader' ? 'result' : 'reader'
        show(next)
        shadow.getElementById(next).focus()
      }
    }
  }
  function validBook(bookId) {
    return !bookId?.startsWith('rd_') || window.__readerTest?.currentBookId?.() === bookId
  }
  // 交代是 AI 写给人看的一段话：用户可能只认其中一句，要能指着那句去问（2026-12-08 用户定）。
  // 选中哪句就加哪句（影子里拿不到选区时退回整段）；加的是侧栏"待发送注释"，发送前还能改、能删。
  function pickedIn(root, el) {
    const offsetOf = (node, offset) => {
      const head = document.createRange()
      head.selectNodeContents(el)
      head.setEnd(node, offset)
      return head.toString().length
    }
    const from = sel => {
      if (!sel || sel.isCollapsed || !sel.rangeCount) return null
      const range = sel.getRangeAt(0)
      try {
        if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) return null
        const start = offsetOf(range.startContainer, range.startOffset)
        const end = offsetOf(range.endContainer, range.endOffset)
        const raw = String(el.textContent || '').slice(start, end)
        const lead = raw.length - raw.trimStart().length
        const text = raw.trim()
        if (!text) return null
        return { text, startOffset: start + lead, endOffset: start + lead + text.length }
      } catch { return null }
    }
    // 选区在 shadow tree 里时，document.getSelection() 未必给得到，先问影子自己（Chrome 有）。
    return from(typeof root.getSelection === 'function' ? root.getSelection() : null) || from(document.getSelection?.())
  }
  function openHandoff(handoff, bookId, id) {
    if (!validBook(bookId)) return { ok: false, error: '请回到这本书的原阅读器查看结果。' }
    disposeHandoff(); disposeHandoff = () => {}
    handoffRoot?.remove()
    handoffRoot = document.createElement('div')
    handoffRoot.className = 'coread-guided-ui coread-mia-ui'
    const ui = handoffRoot.attachShadow({ mode: 'open' })
    ui.innerHTML = '<style>' + styles + '</style><section aria-label="代读结果"><p></p><footer><button id="add">添加到对话</button><button id="delete">删除</button><button id="resume">接着读</button></footer></section>'
    const copy = ui.querySelector('p')
    copy.textContent = handoff.content
    if (handoff.mapping) import(chrome.runtime.getURL('onward-handoff-view.js')).then(({ renderOnwardHandoff }) => {
      if (copy.isConnected) disposeHandoff = renderOnwardHandoff(copy, handoff.content, handoff.mapping)
    }).catch(error => console.warn('[CoRead] 原文映射未显示', error))
    const add = ui.getElementById('add')
    add.onclick = async () => {
      const content = String(handoff.content || '')
      if (!content) return
      const picked = pickedIn(ui, ui.querySelector('p')) || { text: content, startOffset: 0, endOffset: content.length }
      const annotationId = 'rc_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
      try {
        add.disabled = true
        await chrome.storage.local.set({ ['readingComment:' + annotationId]: { conversation: String(bookId || ''), annotation: {
          id: annotationId, text: picked.text, comment: '',
          source: { messageId: Number(id), startOffset: picked.startOffset, endOffset: picked.endOffset, text: content, format: 'onward-handoff-v1' },
        } } })
        add.textContent = '已加入对话'
        setTimeout(() => { add.textContent = '添加到对话' }, 2200)
      } catch { add.textContent = '加入失败，重试' }
      finally { add.disabled = false }
    }
    const remove = ui.getElementById('delete')
    remove.onclick = async () => {
      const { confirmReadingDelete } = await import(chrome.runtime.getURL('reading-delete.js'))
      if (!await confirmReadingDelete()) return
      remove.disabled = true
      try {
        const result = await chrome.runtime.sendMessage({ action: 'deleteGuidedReading', messageId: Number(id) })
        if (!result?.ok) throw Error(result?.error || '删除未完成。')
        disposeHandoff(); handoffRoot.remove()
      } catch (e) { remove.textContent = '删除失败，重试'; remove.title = e.message }
      finally { remove.disabled = false }
    }
    const resume = ui.getElementById('resume')
    resume.hidden = !handoff.resume
    resume.onclick = async () => {
      const ref = handoff.resume
      if (bookId?.startsWith('rd_')) {
        await chrome.runtime.sendMessage({ action: 'readerCommand', type: 'locate', bookId,
          text: ref.selectedText, anchors: ref.anchors }).catch(() => {})
      } else {
        await chrome.storage.local.set({ pendingJump: { ...ref, ts: Date.now() } })
      }
    }
    place(handoffRoot, id, handoff.resume?.anchors?.[0])
    return { ok: true, openedInPlace: true }
  }
  function open(id, bookId) {
    if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) return { ok: false, error: '代读结果编号无效。' }
    if (!validBook(bookId)) return { ok: false, error: '请回到这本书的原阅读器查看结果。' }
    if (!root) mount()
    place(root, id)
    if (currentId !== Number(id)) {
      currentId = Number(id)
      frame.src = chrome.runtime.getURL('guided-reading.html') + '?id=' + currentId + '&embedded=1'
    }
    show('result')
    if (!root.classList.contains('coread-reading-sheet')) root.scrollIntoView({ block: 'start', behavior: 'smooth' })
    return { ok: true, openedInPlace: true }
  }
  function remove(id) {
    if (!root || Number(id) !== currentId) return
    root.remove()
    root = shadow = frame = null
    currentId = null
  }
  // Esc 关闭结果：结果块是浮在书页上的一层，必须有键盘出口；菜单开着先关菜单。
  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return
    const menu = shadow?.getElementById('deck-menu')
    if (menu && !menu.hidden) {
      event.preventDefault()
      menu.hidden = true
      shadow.getElementById('deck-more')?.setAttribute('aria-expanded', 'false')
      return
    }
    if (!root || !currentId) return
    event.preventDefault()
    remove(currentId)
  })
  window.addEventListener('message', event => {
    if (event.source !== frame?.contentWindow || event.data?.type !== 'coread-reading-deleted') return
    remove(event.data.id)
    window.dispatchEvent(new CustomEvent('coread-reading-deleted', { detail: { id: Number(event.data.id) } }))
  })
  globalThis.CoreadReadingDeck = { open, show, remove, get currentId() { return currentId } }
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.action !== 'coreadReadingDeckOpen') return
    if (message.route === 'extension' && (tabId === null || message.targetTabId !== tabId)) return
    respond(message.handoff ? openHandoff(message.handoff, message.bookId, message.messageId) : open(Number(message.messageId), message.bookId))
  })
})()
