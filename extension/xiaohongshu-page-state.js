/**
 * CoRead 小红书页面数据桥（content script，world: MAIN，经典脚本，不 import 模块）
 *
 * 只做一件事：把当前笔记页里**页面自己已经拿到的数据**读出来，回给隔离世界的
 * video-source-xhs.js。图文返回正文，视频返回时长和字幕轨地址，两者都返回封面。
 *
 * 2026-12 增加「专辑页」一种读法：返回专辑里的笔记列表（含签名参数 xsecToken）。
 * 专辑页卡片的 <a href> 是裸路由，只有点击时页面才用这个 token 拼出带签名的地址；
 * 不读它，隔离世界就只能拿到裸链接，打开笔记时会被平台 302 到 404（error 300031）。
 *
 * 为什么必须跑在 MAIN world：
 *   `window.__INITIAL_STATE__` 是小红书页面自己的 JS 全局变量，隔离世界看不见；
 *   页面里的字段还包了一层 Vue 的 ref 盒子（`__v_isRef`），要 `.value` 解包。
 *
 * 为什么字幕在 mediaV2 里（2026-12 实测）：
 *   笔记对象的 `video` 只有 media / image / capa / mediaV2，没有 subtitles；
 *   真正的字幕在 `video.mediaV2` —— 一个 JSON **字符串**，解析后
 *   `video.subtitles` 才有 `source`（原声）、`zh-CN`、`en-US` 等轨，
 *   每轨是 [{ language, url, ... }]，url 是 sns-subtitle-*.xhscdn.com 的 SRT。
 *
 * 通信（和隔离世界之间）：
 *   window.postMessage({ __coreadXhs: 'coread-xhs-request', reqId })
 *   → 本脚本回 { __coreadXhs: 'coread-xhs-response', reqId, data }
 *
 * 不做的事：不发网络请求、不点页面按钮、不改页面数据、不读 cookie。
 */
(function () {
  'use strict'

  if (!/(^|\.)xiaohongshu\.com$/.test(location.hostname)) return

  const REQ_TAG = 'coread-xhs-request'
  const RES_TAG = 'coread-xhs-response'
  const NOTE_ID_RE = /[0-9a-f]{24}/gi

  /** 当前地址里的笔记 id：/explore/<id>、/discovery/item/<id>、/user/profile/<uid>/<id> */
  function noteIdFromPath() {
    const query = new URLSearchParams(location.search)
    const hits = String(location.pathname || '').match(NOTE_ID_RE) || []
    if (!hits.length || (location.pathname.startsWith('/user/profile/') && hits.length === 1)) {
      const id = query.get('note_id') || query.get('noteId') || ''
      return /^[0-9a-f]{24}$/i.test(id) ? id.toLowerCase() : ''
    }
    return (hits[hits.length - 1] || '').toLowerCase()
  }

  /** Vue 3 的 ref 盒子：__v_isRef 为真时取 .value；读失败就当原值用 */
  function unref(v) {
    try { return (v && typeof v === 'object' && v.__v_isRef) ? v.value : v } catch (e) { return v }
  }

  /** 在 state.note.noteDetailMap[笔记id] 里找笔记；结构变了就按"没找到"处理 */
  function findNote(state, noteId) {
    try {
      const root = unref(state && state.note)
      const map = unref(root && (root.noteDetailMap || root.note_detail_map))
      if (!map || typeof map !== 'object') return null
      const key = noteId || Object.keys(map).find(k => /^[0-9a-f]{24}$/i.test(k)) || ''
      const entry = map[key]
      if (!entry) return null
      return unref(entry.note || entry)
    } catch (e) { return null }
  }

  /** 解析 video.mediaV2（字符串或对象），拿字幕轨；没有就 null */
  function subtitleTracks(video) {
    try {
      let m2 = unref(video && video.mediaV2)
      if (typeof m2 === 'string') {
        try { m2 = JSON.parse(m2) } catch (e) { return null }
      }
      if (!m2 || typeof m2 !== 'object') return null
      const subs = unref(m2.video && m2.video.subtitles)
      if (!subs || typeof subs !== 'object') return null
      const tracks = {}
      for (const [lang, list] of Object.entries(subs)) {
        const urls = (Array.isArray(list) ? list : []).map(function (t) {
          let url = String(unref(t && t.url) || '').trim()
          if (!url) return ''
          if (url.startsWith('//')) url = 'https:' + url
          return url
        }).filter(Boolean)
        if (urls.length) tracks[lang] = urls
      }
      return Object.keys(tracks).length ? tracks : null
    } catch (e) { return null }
  }

  /** 时长（秒）：媒体清单里可能是秒也可能是毫秒，用 36000 做个够用的判别 */
  function durationOf(video) {
    try {
      let m2 = unref(video && video.mediaV2)
      if (typeof m2 === 'string') { try { m2 = JSON.parse(m2) } catch (e) { m2 = null } }
      const v = unref(m2 && m2.video) || {}
      const n = Number(unref(v.duration) || unref(v.durationMs) || unref(v.duration_ms) || 0)
      if (!n) return 0
      return Math.round(n > 36000 ? n / 1000 : n)   // 超过 10 小时按毫秒算（视频元数据常见两种口径）
    } catch (e) { return 0 }
  }

  /**
   * 封面：视频笔记的封面就是 `note.imageList[0]`（yt-dlp / XHS-Downloader 都是这么取的）。
   * 但这一格在页面数据里有好几代写法，单个字段取不到就整张图丢：
   *   - 地址字段：`urlDefault`（当前主用）→ `urlPre` → `url`（老版本）
   *   - 老结构把地址藏在 `infoList[].url`（`imageScene` 为 `WB_DFT` 的是默认图）
   *   - 字段外面还套着 Vue ref 盒子（`__v_isRef`）或 JSON 字符串
   * 所以这里不押单个字段，逐个候选摊开找，**找到一个能用的 http(s) 图片地址就收**。
   * 全找不到时退回页面播放器的 poster（页面能播就一定有封面帧）。
   */
  const COVER_URL_KEYS = ['urlDefault', 'urlPre', 'url', 'thumbnail', 'cover', 'firstFrame', 'first_frame']

  function asImageUrl(value) {
    const s = String(value || '').trim()
    if (/^https?:\/\//i.test(s)) return s.replace(/^http:\/\//i, 'https://')
    if (s.startsWith('//')) return 'https:' + s   // 协议相对地址：侧栏是 chrome-extension://，不补就会解析成本地路径
    return ''
  }

  function pickImageUrl(value, depth) {
    const d = depth || 0
    if (value == null || d > 3) return ''
    const v = unref(value)
    if (typeof v === 'string') {
      const s = v.trim()
      if (!s) return ''
      if (s.charAt(0) === '{' || s.charAt(0) === '[') {
        try { return pickImageUrl(JSON.parse(s), d + 1) } catch (e) { return '' }
      }
      return asImageUrl(s)
    }
    if (Array.isArray(v)) {
      for (const item of v) {
        const url = pickImageUrl(item, d + 1)
        if (url) return url
      }
      return ''
    }
    if (typeof v === 'object') {
      for (const key of COVER_URL_KEYS) {
        const url = pickImageUrl(v[key], d + 1)
        if (url) return url
      }
      const info = unref(v.infoList || v.info_list)
      if (Array.isArray(info)) {
        const def = info.find(function (i) {
          const scene = String(unref(i && i.imageScene) || '')
          return scene === 'WB_DFT' || scene === 'CRD_WM_DEF'
        })
        return pickImageUrl(def || info, d + 1)
      }
      return pickImageUrl(info, d + 1)
    }
    return ''
  }

  function coverOf(note, video) {
    try {
      const candidates = [
        unref(note.imageList || note.image_list),
        unref(video && video.image),
        unref(video && (video.cover || video.thumbnail)),
        unref(note.cover || note.thumbnail),
      ]
      for (const candidate of candidates) {
        const url = pickImageUrl(candidate, 0)
        if (url) return url
      }
      // 数据字段全变了时的最后兜底：播放器自己已经显示的封面帧
      const player = document.querySelector('video')
      return asImageUrl(player && player.getAttribute('poster'))
    } catch (e) { return '' }
  }

  function ownerOf(note) {
    try {
      const user = unref(note.user) || {}
      return String(unref(user.nickname) || unref(user.name) || '')
    } catch (e) { return '' }
  }

  /**
   * 图文笔记的图片地址（顺序 = 笔记里的阅读顺序，去重）。
   * 很多笔记的正文就画在这些图里，desc 是空的；地址字段几代写法同封面（urlDefault → urlPre → infoList）。
   */
  function imageUrlsOf(note) {
    try {
      const list = unref(note.imageList || note.image_list)
      const urls = []
      for (const raw of Array.isArray(list) ? list : []) {
        const url = pickImageUrl(unref(raw), 0)
        if (url && !urls.includes(url)) urls.push(url)
      }
      return urls
    } catch (e) { return [] }
  }

  /** 读当前笔记；失败时给一句能直接显示在卡片上的原因 */
  function readNote() {
    const noteId = noteIdFromPath()
    if (!noteId) return { ok: false, error: '当前页面不是小红书笔记页' }
    const note = findNote(window.__INITIAL_STATE__, noteId)
    if (!note) return { ok: false, loading: true, error: '笔记数据还没加载好，请确认笔记可打开后点「重试」' }
    const type = String(unref(note.type) || '')
    const video = unref(note.video)
    const isVideo = type === 'video' || (!type && !!video)
    return {
      ok: true,
      site: 'xiaohongshu',
      noteId,
      title: String(unref(note.title) || '').trim(),
      owner: ownerOf(note),
      cover: coverOf(note, video),
      kind: isVideo ? 'video' : 'note',
      ...(isVideo ? { duration: durationOf(video), tracks: subtitleTracks(video) }
        : { text: String(unref(note.desc) || '').trim(), images: imageUrlsOf(note) }),
    }
  }

  /** 当前地址里的专辑 id：/board/<id> */
  function boardIdFromPath() {
    return String(location.pathname || '').match(/^\/board\/([a-z0-9_-]{1,80})\/?$/i)?.[1] || ''
  }

  /**
   * 专辑页的笔记列表（2026-12 实测结构）：
   *   window.__INITIAL_STATE__.board.boardFeedsMap（Vue 的 ref，真实数据在 _rawValue）
   *     └─ [专辑id].notes[]  →  { noteId, xsecToken, type, displayTitle, cover }
   * 平台改结构时这里会读不到；隔离世界那边有兜底（先抠 DOM 列表，打开笔记时再点卡片）。
   * 不在这里报错硬失败：列表读不到时返回空 notes + loading，让调用方继续等或降级。
   */
  function readBoard(requested) {
    const id = requested || boardIdFromPath()
    if (!id) return { ok: false, error: '当前页面不是小红书专辑页' }
    try {
      const board = unref(window.__INITIAL_STATE__ && window.__INITIAL_STATE__.board)
      const map = unref(board && (board.boardFeedsMap || board.board_feeds_map))
      const entry = unref(map && (map[id] || map[String(id)]))
      const details = unref(board && (board.boardDetails || board.board_details)) || {}
      const notes = unref(entry && entry.notes)
      const list = (Array.isArray(notes) ? notes : []).map(function (raw) {
        const note = unref(raw) || {}
        return {
          noteId: String(unref(note.noteId || note.note_id) || '').toLowerCase(),
          // 签名参数：没它就只能靠"在专辑页里点一下卡片"让页面自己拼地址
          token: String(unref(note.xsecToken || note.xsec_token) || ''),
          type: String(unref(note.type) || ''),
          title: String(unref(note.displayTitle || note.display_title || note.title) || '').trim(),
          cover: pickImageUrl(unref(note.cover || note.imageList || note.image_list), 0),
        }
      }).filter(function (n) { return /^[0-9a-f]{24}$/.test(n.noteId) })
      return {
        ok: true,
        boardId: id,
        title: String(unref(details.name) || document.title || '').trim(),
        hasMore: unref(entry && (entry.hasMore ?? entry.has_more)),
        allNotesRecognized: Array.isArray(notes) && notes.length === list.length,
        notes: list,
        loading: !list.length,
      }
    } catch (e) { return { ok: false, error: '读取专辑数据失败：' + String((e && e.message) || e) } }
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window) return
    const data = event.data
    if (!data || data.__coreadXhs !== REQ_TAG || !data.reqId) return
    let result
    try {
      if (data.kind === 'account') {
        const info = unref(unref(window.__INITIAL_STATE__?.user)?.userInfo)
        const id = String(unref(info?.userId || info?.user_id) || '')
        result = { state: info?.guest ? 'signed-out' : id ? 'signed-in' : 'unknown',
          name: id && !info?.guest ? String(unref(info.nickname) || '').slice(0, 80) : '' }
      } else if (data.kind === 'board') result = readBoard(data.boardId)
      else result = readNote()
    } catch (e) {
      result = { ok: false, error: '读取页面数据失败：' + String((e && e.message) || e) }
    }
    window.postMessage({ __coreadXhs: RES_TAG, reqId: data.reqId, data: result }, '*')
  }, false)
})()
