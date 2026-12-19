// 读取已登录网页的收藏专辑。笔记地址优先从页面状态里取（带签名参数），结构变了再退回抠 DOM；
// 另外提供「点开某条笔记」的动作，作为拿不到签名时的最后兜底。
(() => {
  const board = location.pathname.match(/^\/board\/([a-z0-9_-]+)\/?$/i)?.[1]
  if (!board) return

  const REQ_TAG = 'coread-xhs-request'
  const RES_TAG = 'coread-xhs-response'
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const noteIdOf = url => window.CoReadVideoUrl?.xhsId?.(url)
    || String(url || '').match(/\/(?:explore|discovery\/item)\/([0-9a-f]{24})/i)?.[1]?.toLowerCase()
    || ''

  /** 向 MAIN world 要页面状态（__INITIAL_STATE__ 只有那一边看得见）。 */
  function requestState(kind, extra) {
    return new Promise(resolve => {
      const reqId = 'b' + Date.now() + Math.random().toString(36).slice(2)
      let timer = 0
      function cleanup() { clearTimeout(timer); window.removeEventListener('message', onMessage) }
      function onMessage(event) {
        if (event.source !== window) return
        const data = event.data
        if (!data || data.__coreadXhs !== RES_TAG || data.reqId !== reqId) return
        cleanup()
        resolve(data.data || null)
      }
      window.addEventListener('message', onMessage, false)
      timer = setTimeout(() => { cleanup(); resolve(null) }, 1500)
      window.postMessage({ __coreadXhs: REQ_TAG, reqId: reqId, kind: kind, ...(extra || {}) }, '*')
    })
  }

  /**
   * 带签名的笔记地址。小红书的笔记页只认带分享签名的地址：裸 /explore/<id> 会被平台
   * 302 到 /404/sec_…（error_code=300031），登录与否都一样。
   * 拼法用 /discovery/item/ + source=webshare + xsec_source=pc_share（实测少了 xsec_source 也打不开）。
   */
  function noteUrl(noteId, token) {
    const id = String(noteId || '').toLowerCase()
    if (!/^[0-9a-f]{24}$/.test(id) || !token) return ''
    const url = new URL('/discovery/item/' + id, location.origin)
    url.searchParams.set('source', 'webshare')
    url.searchParams.set('xhsshare', 'pc_web')
    url.searchParams.set('xsec_token', token)
    url.searchParams.set('xsec_source', 'pc_share')
    return url.href
  }

  /** 当前 DOM 里这条笔记的卡片链接：优先能看见的那一个。 */
  function cardLink(noteId) {
    let hidden = null
    for (const link of document.querySelectorAll('a[href]')) {
      const url = new URL(link.href, location.href)
      if (url.origin !== location.origin || noteIdOf(url) !== noteId) continue
      const found = { link: link, url: url }
      if (link.getClientRects().length) return found
      hidden ||= found
    }
    return hidden
  }

  /** 同样的笔记只留一份：有签名地址就用签名地址，没拿到签名时保留已有值。 */
  function mergeItem(items, item) {
    const prior = items.get(item.id)
    items.set(item.id, {
      id: item.id,
      url: item.url || prior?.url || '',
      token: item.token || prior?.token || '',
      title: item.title || prior?.title || '',
      cover: item.cover || prior?.cover || '',
    })
  }

  function listFromDom(items) {
    for (const link of document.querySelectorAll('a[href]')) {
      const url = new URL(link.href, location.href)
      const id = noteIdOf(url)
      if (url.origin !== location.origin || !id) continue
      const card = link.closest('.note-item, [data-note-id]') || link
      const image = card.querySelector('img')
      const title = card.querySelector('.title')?.textContent?.trim() || link.textContent.trim() || image?.alt
      const cover = image?.currentSrc || image?.src
      mergeItem(items, { id: id, url: url.href, title: title || '', cover: /^https?:\/\//.test(cover || '') ? cover : '' })
    }
  }

  async function list() {
    const items = new Map()
    let stable = 0
    for (let step = 0; step < 18; step++) {
      const before = items.size
      const page = await requestState('board', { boardId: board })
      for (const note of page?.notes || []) {
        mergeItem(items, {
          id: note.noteId,
          url: noteUrl(note.noteId, note.token),
          token: note.token,
          title: note.title,
          cover: note.cover,
        })
      }
      // 页面状态里读不到（平台改了结构）才退回抠 DOM：至少把清单列出来，
      // 打开笔记时还有「点卡片」那条兜底，不会整条链路断掉。
      if (!page?.notes?.length) listFromDom(items)
      const title = page?.title || document.querySelector('h1, .board-title')?.textContent?.trim() || document.title
      if (!items.size) {
        const copy = document.body?.innerText || ''
        if (/暂无笔记|还没有笔记|专辑为空|专辑里还没有|还没有收藏任何笔记/.test(copy)) return { ok: true, title, items: [], complete: true, ordered: true }
        if (/专辑不存在|无权访问|无权限查看|当前内容无法展示|访问受限|安全验证/.test(copy)) {
          return { ok: false, error: '小红书专辑无法打开，请登录并在网页版确认能查看此专辑' }
        }
        return { ok: false, loading: true }
      }
      stable = items.size === before ? stable + 1 : 0
      // 页面状态明确说没有更多了，就不用再等三轮稳定判定
      if (page?.notes?.length && page.hasMore === false) {
        const ids = [...new Set(page.notes.map(note => note.noteId))]
        const complete = page.allNotesRecognized === true
        const ordered = complete && ids.length === items.size
        return { ok: true, title, items: ordered ? ids.map(id => items.get(id)) : [...items.values()], complete, ordered }
      }
      if (stable >= 3 && !document.querySelector('[aria-busy="true"]')) return { ok: true, title, items: [...items.values()] }
      // 触发加载更多：滚到目前最后一张卡片；DOM 里还没有卡片时粗粒度往下滚一屏。
      const last = [...items.keys()].pop()
      const found = cardLink(last)
      if (found) found.link.scrollIntoView({ block: 'start', behavior: 'instant' })
      else window.scrollBy({ top: window.innerHeight || 800, behavior: 'instant' })
      await sleep(650)
    }
    return { ok: false, error: '专辑笔记未加载完整，请稍后检查，或绑定一个较小的专用专辑' }
  }

  /**
   * 兜底：模拟点开这张卡片，让小红书自己的点击逻辑把签名地址拼出来（背景页再读地址栏）。
   * 只点「含目标笔记 id 的 <a>」本身，不点收藏/点赞这些叠在卡片上的按钮。
   */
  async function openNote(noteId) {
    for (let step = 0; step < 12; step++) {
      const found = cardLink(noteId)
      if (found) { found.link.click(); return { ok: true } }
      window.scrollBy({ top: Math.round((window.innerHeight || 800) * 0.8), behavior: 'instant' })
      await sleep(500)
    }
    return { ok: false, error: '专辑页里没找到这条笔记的卡片' }
  }

  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (!msg || msg.boardId !== board) return
    if (msg.action === 'coreadXhsFavoritePage') {
      list().then(respond, () => respond({ ok: false, error: '小红书专辑页面读取失败' }))
      return true
    }
    if (msg.action === 'coreadXhsOpenNote' && msg.noteId) {
      openNote(String(msg.noteId).toLowerCase()).then(respond, e => respond({ ok: false, error: String(e?.message || e) }))
      return true
    }
  })
})()
