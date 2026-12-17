(() => {
  if (window.__coreadSocialEntry) return
  window.__coreadSocialEntry = true
  document.getElementById('coread-social-video-pill')?.remove()
  document.getElementById('coread-xhs-video-pill')?.remove()
  // ── 页面右下角的胶囊入口（2026-12，和 B 站同一交互）──────────────────────
  /**
   * 笔记页上的入口，点一下把侧栏打开到图文和视频共用的代读列表。
   */
  const PILL_ID = 'coread-social-video-pill'
  const PILL_STYLE_ID = 'coread-social-video-pill-style'

  window.addEventListener?.('coread-appearance-change', () => {
    document.querySelectorAll('#coread-social-video-pill, .coread-social-video-notice').forEach(el => window.CoReadReaderAppearance?.applyTo(el))
  })

  function ensurePillStyle() {
    if (document.getElementById(PILL_STYLE_ID)) return
    const style = document.createElement('style')
    style.id = PILL_STYLE_ID
    style.textContent = '#coread-social-video-pill{cursor:pointer;transition:background-color 120ms}'
      + '#coread-social-video-pill:hover{background:var(--rd-hover,#06ad56)}'
      + '#coread-social-video-pill:disabled{opacity:.6;cursor:default}'
    ;(document.head || document.documentElement).appendChild(style)
  }

  /** 一句人话提示：浏览器不让自动开面板时，别让用户以为点了没反应 */
  function notice(text) {
    const el = document.createElement('div')
    el.className = 'coread-social-video-notice'
    el.textContent = text
    el.style.cssText = 'position:fixed;bottom:64px;right:14px;z-index:2147483001;max-width:78vw;'
      + 'background:var(--rd-card,#26332d);color:var(--rd-fg,#fff);padding:9px 14px;border-radius:8px;font:12.5px/1.6 '
      + '-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;box-shadow:0 2px 10px rgba(0,0,0,.2)'
    window.CoReadReaderAppearance?.applyTo(el)
    document.body.appendChild(el)
    setTimeout(function () { el.remove() }, 5000)
  }

  function onPillClick() {
    const pill = document.getElementById(PILL_ID)
    if (pill) { pill.disabled = true; pill.textContent = '正在打开侧栏…' }
    const restore = function () {
      const el = document.getElementById(PILL_ID)
      if (el) { el.disabled = false; el.textContent = label() }
    }
    try {
      // 侧栏已经开着 → 让它切到「视频」页签并去取字幕；没开着 → 消息到不了，开面板后侧栏自己也会检测
      chrome.runtime.sendMessage({ action: 'coreadVideoEntry', url: location.href }).catch(function () {})
      chrome.runtime.sendMessage({ action: 'openPanel' }).then(function (r) {
        if (!r || (!r.opened && !r.alreadyOpen)) {
          notice('侧栏没能自动打开：点浏览器右上角的 CoRead 图标，再打开「代读」。')
        }
      }).catch(function () {
        notice('侧栏没能自动打开：点浏览器右上角的 CoRead 图标，再打开「代读」。')
      }).finally(restore)
    } catch (e) {
      restore()
      notice('CoRead 扩展刚更新过？刷新一下这个页面再点。')
    }
  }

  function ensurePill() {
    ensurePillStyle()
    let pill = document.getElementById(PILL_ID)
    if (pill) return pill
    pill = document.createElement('button')
    pill.id = PILL_ID
    pill.type = 'button'
    pill.textContent = label()
    pill.title = label()
    pill.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483000;border:0;'
      + 'border-radius:999px;padding:8px 14px;background:var(--rd-card,#07c160);color:var(--rd-fg,#fff);'
      + 'font:12.5px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;'
      + 'box-shadow:0 2px 10px rgba(0,0,0,.18)'
    window.CoReadReaderAppearance?.applyTo(pill)
    pill.addEventListener('click', onPillClick)
    document.body.appendChild(pill)
    return pill
  }

  function syncPill() {
    if (current && document.body) {
      const pill = ensurePill()
      if (!pill.disabled) pill.textContent = pill.title = label()
      return
    }
    const pill = document.getElementById(PILL_ID)
    if (pill) pill.remove()
  }

  const urls = window.CoReadVideoUrl
  let current = ''
  const dy = location.hostname === 'www.douyin.com'
  let lastSource = ''
  let feed = null
  async function updateFeed(player) {
    const source = player?.source || ''
    if (lastSource === source && feed?.id === player?.id) return
    lastSource = source
    feed = player && { id: player.id, title: player.title, duration: player.duration }
    if (feed && !feed.id && source) {
      // 没有作品编号时按媒体路径区分，去掉会更新的下载参数。
      const key = player.address ? new URL(player.address).pathname : source
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))
      if (lastSource !== source) return
      feed.key = 'feed_' + [...new Uint8Array(digest).slice(0, 12)].map(n => n.toString(16).padStart(2, '0')).join('')
    }
    chrome.runtime.sendMessage({ action: 'coreadFeedChanged' }).catch(() => {})
  }
  if (dy) chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (msg.action === 'coreadFeedCurrent') { respond(feed); return }
    // V2 只给新版侧栏用：旧标签页里的老内容脚本不认它，侧栏补注入当前脚本后重新问。
    if (msg.action === 'coreadDouyinNote' || msg.action === 'coreadDouyinNoteV2') {
      const id = String(msg.id || '')
      if (!/^\d{15,25}$/.test(id)) { respond({ ok: false, error: '抖音图文编号无效' }); return }
      if (!window.CoReadDouyinMedia) {
        respond({ ok: false, error: '页面读取脚本还没就绪', transient: true })
        return
      }
      window.CoReadDouyinMedia.request(id, 8000).then(media => {
        if (!media) {
          respond({ ok: false, error: '还没取到这条图文的正文', transient: true })
          return
        }
        if (media.kind !== 'note') {
          respond({ ok: false, error: media.kind === 'video' ? '这条链接打开的是视频，不是图文' : '这条链接的内容类型无法确认' })
          return
        }
        const text = String(media.text || '')
        const images = (Array.isArray(media.images) ? media.images : [])
          .filter(url => typeof url === 'string' && /^https:\/\//.test(url))
        if (!text.trim() && !images.length) {
          respond({ ok: false, error: '这条图文没有可读的正文，也没有取到图片' })
          return
        }
        // 抖音的描述里常带话题标签；判断"正文够不够长"时先剔掉标签，别让一串 # 冒充有正文。
        const bodyChars = (text.replace(/#[^\s#]+/g, ' ').match(/[\p{L}\p{N}]/gu) || []).length
        respond({
          ok: true, site: 'douyin', kind: 'note', douyinId: id, noteId: id,
          title: media.title || String(document.title || '').replace(/\s*-\s*抖音\s*$/, ''),
          text, images, cover: media.cover || images[0] || '', owner: media.owner || '',
          duration: 0, chars: text.length,
          // 和图文笔记同一口径：描述里有实质文字就先读描述；只剩标题/话题时再识别图片文字。
          needsImageText: images.length > 0 && bodyChars < 60,
        })
      }, () => respond({ ok: false, error: '还没取到这条图文的正文', transient: true }))
      return true
    }
    if (msg.action !== 'coreadDouyinCover') return
    if (!/^\d{15,25}$/.test(String(msg.id || ''))) { respond({ cover: '', duration: 0 }); return }
    if (!window.CoReadDouyinMedia) { respond({ cover: '', duration: 0 }); return }
    // 封面跟着作品详情走，所以只读已经拿到的详情；等不到就直接放弃，不额外发请求。
    window.CoReadDouyinMedia.request(msg.id, 6000).then(
      media => respond({ cover: media?.cover || '', duration: Number(media?.duration) || 0 }),
      () => respond({ cover: '', duration: 0 }),
    )
    return true
  })
  function label() {
    if (urls.xhsId(location.href) && !document.querySelector('.note-container video, #noteContainer video')) {
      return '▶ 代读这条笔记'
    }
    return urls.douyinKind?.(location.href) === 'note' ? '▶ 代读这篇图文' : '▶ 代读当前视频'
  }
  function watchUrl() {
    if (!chrome.runtime?.id) { clearInterval(timer); return }
    if (document.hidden) return
    if (dy) void updateFeed(urls.douyinPlayer())
    const next = urls.douyinId(location.href) || urls.xhsId(location.href) || feed?.id || feed?.key || ''
    if (next === current && (!next || document.getElementById(PILL_ID)?.textContent === label())) return
    current = next
    syncPill()
  }
  document.addEventListener('visibilitychange', watchUrl)
  const timer = setInterval(watchUrl, 1000)
  watchUrl()
})()
