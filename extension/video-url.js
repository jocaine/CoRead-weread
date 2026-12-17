/**
 * CoRead 视频地址识别 —— 全项目唯一真源。
 *
 * 只回答两件事：这条地址是不是「正在播一支视频」的 B 站页面；是哪一支（bvid + 分 P）。
 * 不碰 DOM、不碰 chrome.*，所以内容脚本（video-source.js、source-mia.js）与侧栏
 * （sidebar.js）加载的是同一份 —— 否则三处各写一条正则，改一处漏两处。
 *
 * B 站有两种「正在播」的地址（2026-12 用户实报：原先只认第一种，于是稍后再看页面
 * 不出现「代读当前视频」胶囊，侧栏也不出「当前视频」卡）：
 *   1. 普通视频页：/video/BV1xx411c7mD?p=2
 *   2. 连播页：    /list/watchlater/?bvid=BV1xx411c7mD&oid=…（稍后再看）
 *                  /list/ml<收藏夹id>?bvid=…（收藏夹）
 *                  /medialist/play/…?bvid=…（旧版连播页）
 * 连播页的 bvid 只在查询串里，pathname 里没有 /video/，只看 pathname 必然认不出。
 * 连播页没带 bvid（空列表、旧地址）时不猜：宁可没有入口，也不能代读错视频。
 */
(function (root) {
  'use strict'

  const BVID_RE = /^BV[0-9A-Za-z]+$/
  // 连播页的 pathname 前缀；bvid 仍要从查询串里取，这里只负责「这是连播页吗」。
  // 末尾的「/ 或结尾」两种都认：实测两种写法都出现过（/list/watchlater 与 /list/watchlater/）。
  const LIST_PATH_RE = /^\/(?:list|medialist\/play)(?:\/|$)/

  /** @returns {{site:'bilibili', bvid:string, p:number}|null} */
  function parse(raw) {
    let url
    try { url = new URL(String(raw || ''), 'https://www.bilibili.com') } catch (e) { return null }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    const host = url.hostname.toLowerCase()
    // 只认扩展实际注入的两个主机名（manifest 的 matches 是 www.bilibili.com）：
    // m.bilibili.com 上内容脚本不在，认了也取不到字幕。
    if (host !== 'www.bilibili.com' && host !== 'bilibili.com') return null

    const m = url.pathname.match(/^\/video\/(BV[0-9A-Za-z]+)/)
    let bvid = m ? m[1] : ''
    if (!bvid && LIST_PATH_RE.test(url.pathname)) {
      const q = url.searchParams.get('bvid') || ''
      if (BVID_RE.test(q)) bvid = q
    }
    if (!bvid) return null

    const p = Number(url.searchParams.get('p') || 1)
    return { site: 'bilibili', bvid, p: Number.isFinite(p) && p >= 1 ? p : 1 }
  }

  function isVideoUrl(raw) {
    return !!parse(raw)
  }

  // 抖音的图文在网页版是 /note/<id>，视频是 /video/<id>，两者共用同一个作品编号。
  // 推荐流弹层（?modal_id=…）只看得到编号、看不出类型，因此 kind 留空。
  function douyinItem(raw) {
    let url
    try { url = new URL(raw) } catch { return null }
    if (url.origin !== 'https://www.douyin.com') return null
    const modal = url.searchParams.get('modal_id')
    if (modal !== null) return /^\d{15,25}$/.test(modal) ? { id: modal, kind: '' } : null
    const note = url.pathname.match(/^\/note\/(\d{15,25})\/?$/)
    if (note) return { id: note[1], kind: 'note' }
    const video = url.pathname.match(/^\/video\/(\d{15,25})\/?$/)
    return video ? { id: video[1], kind: 'video' } : null
  }

  function douyinId(raw) {
    return douyinItem(raw)?.id || ''
  }

  function douyinKind(raw) {
    return douyinItem(raw)?.kind || ''
  }

  // B站图文（动态的图文 / 旧版专栏）走整篇代读；和视频是两个入口。
  function biliArticle(raw) {
    let url
    try { url = new URL(String(raw || '')) } catch { return null }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    const host = url.hostname.toLowerCase()
    if (host !== 'www.bilibili.com' && host !== 'bilibili.com') return null
    const opus = url.pathname.match(/^\/opus\/(\d{1,25})\/?$/)
    if (opus) return { site: 'bilibili', kind: 'article', articleId: 'opus_' + opus[1],
      url: 'https://www.bilibili.com/opus/' + opus[1] }
    const cv = url.pathname.match(/^\/read\/cv(\d{1,25})\/?$/i)
    if (cv) return { site: 'bilibili', kind: 'article', articleId: 'cv_' + cv[1],
      url: 'https://www.bilibili.com/read/cv' + cv[1] }
    return null
  }

  function xhsId(raw) {
    let url
    try { url = new URL(raw) } catch { return '' }
    if (!/^https?:\/\/(?:www\.)?xiaohongshu\.com$/.test(url.origin)) return ''
    const id = url.pathname.match(/^\/(?:explore|search_result|board\/[a-z0-9_-]{1,80}|discovery\/item|user\/profile\/[0-9a-f]{24})\/([0-9a-f]{24})\/?$/i)?.[1]
      || url.searchParams.get('note_id') || url.searchParams.get('noteId') || ''
    return /^[0-9a-f]{24}$/i.test(id) ? id.toLowerCase() : ''
  }

  // 推荐流切换作品时地址可能不变。只认屏幕内面积最大的播放器，避开预加载的下一条。
  function douyinPlayer() {
    let video = null
    let area = 0
    for (const el of document.querySelectorAll('video')) {
      const r = el.getBoundingClientRect()
      const width = Math.min(innerWidth, r.right) - Math.max(0, r.left)
      const height = Math.min(innerHeight, r.bottom) - Math.max(0, r.top)
      if (width < 100 || height < 100 || !el.readyState || width * height <= area) continue
      video = el
      area = width * height
    }
    if (!video) return null
    let id = douyinId(location.href)
    const item = video.closest('[data-e2e="feed-active-video"],[data-e2e="feed-video"],[data-aweme-id],[data-vid]')
    if (!id && item) {
      const value = item.getAttribute('data-aweme-id') || item.getAttribute('data-vid')
      if (/^\d{15,25}$/.test(value)) id = value
      if (!id) id = douyinId(item.querySelector('a[href*="/video/"]')?.href)
    }
    const address = [video.currentSrc, video.src, ...[...video.querySelectorAll('source')].map(el => el.src)]
      .find(url => url.startsWith('https://')) || ''
    const title = item?.querySelector('[data-e2e="video-desc"],h1')?.textContent || document.querySelector('h1')?.textContent || document.title
    return { id, address, title, duration: video.duration, source: video.currentSrc }
  }

  root.CoReadVideoUrl = { parse, isVideoUrl, douyinId, douyinKind, biliArticle, xhsId, douyinPlayer }
})(typeof window !== 'undefined' ? window : globalThis)
