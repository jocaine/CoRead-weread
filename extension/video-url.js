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

  root.CoReadVideoUrl = { parse, isVideoUrl }
})(typeof window !== 'undefined' ? window : globalThis)
