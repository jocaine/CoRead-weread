/**
 * CoRead 视频源 —— B 站视频字幕抓取（content script，经典脚本，不 import 模块）
 *
 * 只做一件事：把当前视频的字幕抓下来，合并成「按时间切好的段落」，连同每段的
 * 起止秒数一起交出去。代读怎么读是下一步的事，这里不碰。
 *
 * 为什么在页面里抓、不交给本地 7239 服务：
 *   player/wbi/v2 的 subtitle 字段要求登录态，不登录直接返回空数组。只有页面上下文
 *   （origin 是 bilibili.com）发的 fetch 才自带用户的 SESSDATA；本地服务拿不到这个
 *   cookie，除非让用户把 cookie 交出来，那是另一回事。
 *
 * 为什么合段：字幕是一行 5~10 秒的碎片，AI 字幕往往一路逗号到底。代读按句子切
 *   （onward-reading.js 用 /[^。！？!?\n]/ 断句），整段没有标点会被当成一句话吃满窗口。
 *   所以这里用换行分段：每段一行，段内不改一个字，段与段之间用 \n 分隔——代读的
 *   句子正则正好在换行处断开。
 *
 * 体积：单文件，无依赖（WBI 签名用的 md5 是纯 JS 实现，约 60 行）。
 *   不下载视频、不落盘、不打包模型。
 *
 * 为什么带 WBI 签名：`/x/player/wbi/v2` 不带签名时，线上会按账号/IP/调用频率风控 ——
 *   轻则 HTTP 412，重则 HTTP 200 却返回**别支视频**的字幕（看着成功，内容全错）。
 *   2026-12 曾凭一次「不带签名也返回 200」的实测把签名删掉，那是运气，不是接口行为；
 *   现在一直签，并且校验返回的 bvid/cid 是不是这支视频。
 *
 * 字幕拿不到时（没登录 / UP 主没传 / AI 字幕还在生成 / 字幕文件为空或取不到），侧栏会
 *   改走语音转写：这里提供 coreadVideoAudio，从 /x/player/wbi/playurl 的 DASH 音轨
 *   里取可直接下载的音频地址（优先 AAC），交给扩展下载、解码。音轨也按当前分 P 的时长
 *   校验归属，超过 30 分钟或取不到音轨都如实报错。
 *
 * 验证方式：打开任意 B 站视频页 → 让侧栏取一次字幕（点页面胶囊或打开侧栏）→
 *   F12 → Console 过滤 "[CoRead video]"。也可以从扩展内部发消息
 *   { action: 'coreadVideoTranscript' } 取完整结果（失败时带 code）。
 */
(function () {
  'use strict'

  if (!/(^|\.)bilibili\.com$/.test(location.hostname)) return
  if (!window.CoReadVideoUrl) {
    console.warn('[CoRead video] video-url.js 没有加载，视频页识别会失效（检查 manifest 的 content_scripts）')
  }

  const API = 'https://api.bilibili.com'
  const GAP_SEC = 1.2      // 相邻字幕行间隔超过它，断段
  const MAX_SEG = 420      // 单段上限：超过它强制断开，避免一段吃满代读的句子窗口
  const MIN_END = 40       // 段内至少这么多字，才允许按句末标点断（否则太碎）

  // ── 纯函数：选轨、合段 ───────────────────────────────────────────────────
  // B 站的 AI 字幕就是 lan === 'ai-zh' 的那一条，和 UP 主传的 CC 走同一个
  // subtitle_url，没有单独的接口。只选**已经有地址**的轨道：列表里出现 ai-zh
  // 但 subtitle_url 为空，说明字幕还在生成，不能当成"这个视频没字幕"。
  function pickTrack(tracks) {
    const list = (Array.isArray(tracks) ? tracks : []).filter(t => t && t.subtitle_url)
    return list.find(t => t.lan === 'ai-zh')
      || list.find(t => /^zh/i.test(t.lan || ''))
      || list[0]
      || null
  }

  /**
   * 把逐行字幕合并成段落。段内不改一个字，只拼接。
   * 断段条件（任一）：与上一行间隔 > GAP_SEC、上一行已到句末且不短于 MIN_END、
   * 或拼接后超过 MAX_SEG 字。
   */
  function mergeCues(cues) {
    const segs = []
    let cur = null
    for (const cue of cues || []) {
      const text = String(cue && cue.content || '').replace(/\s+/g, ' ').trim()
      if (!text) continue
      const from = Number(cue.from) || 0
      const to = Number(cue.to) || from
      if (!cur) { cur = { from, to, text }; continue }
      const gap = from - cur.to
      const tooLong = cur.text.length + text.length > MAX_SEG
      const ended = cur.text.length >= MIN_END && /[。！？!?…]$/.test(cur.text)
      if (gap > GAP_SEC || tooLong || ended) {
        segs.push(cur)
        cur = { from, to, text }
      } else {
        cur.text += text
        cur.to = to
      }
    }
    if (cur) segs.push(cur)
    return segs
  }

  /** 一条 DASH 音轨的地址：主地址在前、备用地址在后，去重后只留 https。 */
  function audioUrls(track) {
    const urls = []
    for (const value of [track && track.baseUrl, track && track.base_url,
      ...(Array.isArray(track && track.backupUrl) ? track.backupUrl : []),
      ...(Array.isArray(track && track.backup_url) ? track.backup_url : [])]) {
      if (typeof value === 'string' && /^https:\/\//.test(value) && !urls.includes(value)) urls.push(value)
    }
    return urls
  }

  /**
   * 从 DASH 音轨里挑浏览器能解码的：优先 AAC（mp4a），同编码按码率从高到低。
   * 不同码率的音轨内容相同，排在后面的只在前面下载/解码失败时兜底，所以地址按
   * 这个顺序全部交给侧栏逐条尝试。
   */
  function pickAudio(dash) {
    const tracks = (Array.isArray(dash && dash.audio) ? dash.audio : [])
      .map(track => ({ codecs: String(track && track.codecs || ''), bandwidth: Number(track && track.bandwidth) || 0,
        addresses: audioUrls(track) }))
      .filter(track => track.addresses.length)
    const rank = track => (/^mp4a/i.test(track.codecs) ? 0 : 1)
    tracks.sort((a, b) => rank(a) - rank(b) || b.bandwidth - a.bandwidth)
    return tracks
  }

  function stamp(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0))
    return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0')
  }

  // ── 小工具 / WBI 签名 ────────────────────────────────────────────────────
  /** 带错误码的失败：侧栏据此决定要不要自动重试，message 是给人看的。 */
  function fail(code, message) {
    const e = Error(message)
    e.code = code
    return e
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms) })
  }

  async function fetchJson(url, options) {
    let res
    try { res = await fetch(url, options) } catch (e) {
      throw fail('network', '连不上 B 站：' + ((e && e.message) || e))
    }
    if (!res.ok) {
      throw fail('http', res.status === 412
        ? 'B 站风控拦截（HTTP 412），请稍后点「重试」'
        : 'B 站返回 HTTP ' + res.status)
    }
    try { return await res.json() } catch (e) {
      throw fail('json', 'B 站返回的不是 JSON')
    }
  }

  /**
   * WBI 签名（B 站 2023 年起对 player/wbi/v2 等接口启用的防爬校验）。
   *
   * 算法（2026-12 按 bilibili-API-collect 的公开算法实现）：
   *   1. 从 /x/web-interface/nav 的 data.wbi_img 取 img_key、sub_key（各是 32 位十六进制）；
   *   2. 拼成 64 位，按 WBI_TAB 这张置换表重排，取前 32 位 = mixinKey；
   *   3. 请求参数按 key 排序、URL 编码，**把 wts 也放进参数里**拼成 query；
   *   4. w_rid = md5(query + mixinKey)，把 w_rid 拼到 query 末尾。
   * 第 3 步最容易写错：wts 必须参与 md5，只在最后拼上的写法服务端不认（实测 HTTP 412）。
   */
  const WBI_TAB = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
    27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
    37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
    22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
  ]

  // MD5（blueimp 版，纯 JS，与 node crypto 对 ASCII 输入一致）。内容脚本不能用
  // node:crypto，WebCrypto 又不提供 MD5，所以只能自己带一份。
  function md5(s) {
    function md5cycle(x, k) {
      var a = x[0], b = x[1], c = x[2], d = x[3]
      a = ff(a, b, c, d, k[0], 7, -680876936); d = ff(d, a, b, c, k[1], 12, -389564586)
      c = ff(c, d, a, b, k[2], 17, 606105819); b = ff(b, c, d, a, k[3], 22, -1044525330)
      a = ff(a, b, c, d, k[4], 7, -176418897); d = ff(d, a, b, c, k[5], 12, 1200080426)
      c = ff(c, d, a, b, k[6], 17, -1473231341); b = ff(b, c, d, a, k[7], 22, -45705983)
      a = ff(a, b, c, d, k[8], 7, 1770035416); d = ff(d, a, b, c, k[9], 12, -1958414417)
      c = ff(c, d, a, b, k[10], 17, -42063); b = ff(b, c, d, a, k[11], 22, -1990404162)
      a = ff(a, b, c, d, k[12], 7, 1804603682); d = ff(d, a, b, c, k[13], 12, -40341101)
      c = ff(c, d, a, b, k[14], 17, -1502002290); b = ff(b, c, d, a, k[15], 22, 1236535329)
      a = gg(a, b, c, d, k[1], 5, -165796510); d = gg(d, a, b, c, k[6], 9, -1069501632)
      c = gg(c, d, a, b, k[11], 14, 643717713); b = gg(b, c, d, a, k[0], 20, -373897302)
      a = gg(a, b, c, d, k[5], 5, -701558691); d = gg(d, a, b, c, k[10], 9, 38016083)
      c = gg(c, d, a, b, k[15], 14, -660478335); b = gg(b, c, d, a, k[4], 20, -405537848)
      a = gg(a, b, c, d, k[9], 5, 568446438); d = gg(d, a, b, c, k[14], 9, -1019803690)
      c = gg(c, d, a, b, k[3], 14, -187363961); b = gg(b, c, d, a, k[8], 20, 1163531501)
      a = gg(a, b, c, d, k[13], 5, -1444681467); d = gg(d, a, b, c, k[2], 9, -51403784)
      c = gg(c, d, a, b, k[7], 14, 1735328473); b = gg(b, c, d, a, k[12], 20, -1926607734)
      a = hh(a, b, c, d, k[5], 4, -378558); d = hh(d, a, b, c, k[8], 11, -2022574463)
      c = hh(c, d, a, b, k[11], 16, 1839030562); b = hh(b, c, d, a, k[14], 23, -35309556)
      a = hh(a, b, c, d, k[1], 4, -1530992060); d = hh(d, a, b, c, k[4], 11, 1272893353)
      c = hh(c, d, a, b, k[7], 16, -155497632); b = hh(b, c, d, a, k[10], 23, -1094730640)
      a = hh(a, b, c, d, k[13], 4, 681279174); d = hh(d, a, b, c, k[0], 11, -358537222)
      c = hh(c, d, a, b, k[3], 16, -722521979); b = hh(b, c, d, a, k[6], 23, 76029189)
      a = hh(a, b, c, d, k[9], 4, -640364487); d = hh(d, a, b, c, k[12], 11, -421815835)
      c = hh(c, d, a, b, k[15], 16, 530742520); b = hh(b, c, d, a, k[2], 23, -995338651)
      a = ii(a, b, c, d, k[0], 6, -198630844); d = ii(d, a, b, c, k[7], 10, 1126891415)
      c = ii(c, d, a, b, k[14], 15, -1416354905); b = ii(b, c, d, a, k[5], 21, -57434055)
      a = ii(a, b, c, d, k[12], 6, 1700485571); d = ii(d, a, b, c, k[3], 10, -1894986606)
      c = ii(c, d, a, b, k[10], 15, -1051523); b = ii(b, c, d, a, k[1], 21, -2054922799)
      a = ii(a, b, c, d, k[8], 6, 1873313359); d = ii(d, a, b, c, k[15], 10, -30611744)
      c = ii(c, d, a, b, k[6], 15, -1560198380); b = ii(b, c, d, a, k[13], 21, 1309151649)
      a = ii(a, b, c, d, k[4], 6, -145523070); d = ii(d, a, b, c, k[11], 10, -1120210379)
      c = ii(c, d, a, b, k[2], 15, 718787259); b = ii(b, c, d, a, k[9], 21, -343485551)
      x[0] = add32(a, x[0]); x[1] = add32(b, x[1]); x[2] = add32(c, x[2]); x[3] = add32(d, x[3])
    }
    function cmn(q, a, b, x, s, t) {
      a = add32(add32(a, q), add32(x, t)); return add32((a << s) | (a >>> (32 - s)), b)
    }
    function ff(a, b, c, d, x, s, t) { return cmn((b & c) | (~b & d), a, b, x, s, t) }
    function gg(a, b, c, d, x, s, t) { return cmn((b & d) | (c & ~d), a, b, x, s, t) }
    function hh(a, b, c, d, x, s, t) { return cmn(b ^ c ^ d, a, b, x, s, t) }
    function ii(a, b, c, d, x, s, t) { return cmn(c ^ (b | ~d), a, b, x, s, t) }
    function md51(s) {
      var n = s.length, state = [1732584193, -271733879, -1732584194, 271733878], i
      for (i = 64; i <= s.length; i += 64) md5cycle(state, md5blk(s.substring(i - 64, i)))
      s = s.substring(i - 64)
      var tail = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
      for (i = 0; i < s.length; i++) tail[i >> 2] |= s.charCodeAt(i) << ((i % 4) << 3)
      tail[i >> 2] |= 0x80 << ((i % 4) << 3)
      if (i > 55) { md5cycle(state, tail); for (i = 0; i < 16; i++) tail[i] = 0 }
      tail[14] = n * 8; md5cycle(state, tail); return state
    }
    function md5blk(s) {
      var md5blks = [], i
      for (i = 0; i < 64; i += 4) {
        md5blks[i >> 2] = s.charCodeAt(i) + (s.charCodeAt(i + 1) << 8) + (s.charCodeAt(i + 2) << 16) + (s.charCodeAt(i + 3) << 24)
      }
      return md5blks
    }
    function rhex(n) {
      var s = '', j
      for (j = 0; j < 4; j++) s += md5HexChars[(n >> (j * 8 + 4)) & 0x0f] + md5HexChars[(n >> (j * 8)) & 0x0f]
      return s
    }
    function hex(x) { for (var i = 0; i < x.length; i++) x[i] = rhex(x[i]); return x.join('') }
    function add32(a, b) { return (a + b) & 0xffffffff }
    var md5HexChars = '0123456789abcdef'.split('')
    return hex(md51(s))
  }

  function basenameKey(u) {
    return String(u || '').split('/').pop().split('.')[0]
  }

  /** 两张 32 位口令拼成 64 位，按置换表取前 32 位。长度不够说明 nav 返回异常。 */
  function mixinFromKeys(imgKey, subKey) {
    const raw = String(imgKey || '') + String(subKey || '')
    return raw.length >= 64 ? WBI_TAB.map(function (i) { return raw[i] }).join('').slice(0, 32) : ''
  }

  let wbiMixin = ''
  let wbiAt = 0
  const WBI_TTL = 30 * 60 * 1000

  async function getWbiMixin() {
    if (wbiMixin && Date.now() - wbiAt < WBI_TTL) return wbiMixin
    const nav = await fetchJson(API + '/x/web-interface/nav', { credentials: 'include' })
    const img = nav?.data?.wbi_img?.img_url || ''
    const sub = nav?.data?.wbi_img?.sub_url || ''
    const mixin = mixinFromKeys(basenameKey(img), basenameKey(sub))
    if (!mixin) throw fail('wbi', '取 B 站 WBI 密钥失败')
    wbiMixin = mixin
    wbiAt = Date.now()
    return mixin
  }

  /** 把参数拼成带 wts / w_rid 的查询串；拿不到密钥就退回无签名（下策，但比完全不可用强）。 */
  async function wbiQuery(params) {
    let mixin = ''
    try { mixin = await getWbiMixin() } catch (e) {
      console.warn('[CoRead video] ' + ((e && e.message) || e) + '，这次退回无签名请求')
    }
    const all = Object.assign({}, params)
    if (mixin) all.wts = Math.floor(Date.now() / 1000)
    const query = Object.keys(all).sort().map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(String(all[k]).replace(/[!'()*]/g, ''))
    }).join('&')
    return mixin ? query + '&w_rid=' + md5(query + mixin) : query
  }

  /**
   * 取播放信息（字幕轨在 data.subtitle.subtitles 里）。
   *
   * 带一次重试：412 是 B 站风控的典型回应（返回 HTML 而不是 JSON）；密钥过期或风控
   * 降级时清掉缓存口令重签一次。两次都失败就把最后一次的错误码/人话抛出去。
   */
  async function fetchPlayer(v, cid) {
    let last = null
    for (let attempt = 0; attempt < 2; attempt++) {
      const query = await wbiQuery({ bvid: v.bvid, cid: cid, isGaiaAvoided: 'false' })
      let res
      try {
        res = await fetch(API + '/x/player/wbi/v2?' + query, { credentials: 'include' })
      } catch (e) {
        last = fail('network', '连不上 B 站：' + ((e && e.message) || e))
        await sleep(700)
        continue
      }
      if (!res.ok) {
        last = fail('player-http', 'B 站风控拦截（HTTP ' + res.status + '），请稍后点「重试」')
        wbiMixin = ''     // 口令可能失效/被风控，下一轮重新取
        await sleep(700)
        continue
      }
      const player = await res.json().catch(function () { return null })
      if (!player) {
        last = fail('player-json', 'B 站返回的不是 JSON（多半被风控了），请稍后点「重试」')
        await sleep(700)
        continue
      }
      if (player.code !== 0) {
        last = fail('player-api', '取字幕列表失败（' + player.code + '：' + (player.message || '') + '）')
        if (player.code === -352 || player.code === -403) wbiMixin = ''
        await sleep(700)
        continue
      }
      return player.data || {}
    }
    throw last || fail('player', '取字幕列表失败')
  }

  /**
   * fetchPlayer + 归属校验。风控降级时 B 站会拿别支视频的数据糊弄（HTTP 200 假成功），
   * 不校验就会把不相干的字幕当成这支视频读掉 —— 这比报错严重得多。
   */
  async function playerData(v, cid) {
    const data = await fetchPlayer(v, cid)
    if (data.bvid && data.bvid !== v.bvid) {
      throw fail('mismatch', 'B 站返回的是另一支视频（' + data.bvid + '）的字幕，已拒绝；请重试')
    }
    if (data.cid && Number(data.cid) !== Number(cid)) {
      throw fail('mismatch', 'B 站返回的播放信息不属于当前分 P，已拒绝；请重试')
    }
    return data
  }

  /** 取视频信息并按分 P 定位当前这一集；卡片和字幕/音轨共用同一份字段。 */
  async function videoInfo(v) {
    const view = await fetchJson(API + '/x/web-interface/view?bvid=' + encodeURIComponent(v.bvid), { credentials: 'include' })
    if (view.code !== 0) throw fail('view-api', '取视频信息失败（' + view.code + '：' + (view.message || '') + '）')
    const d = view.data || {}
    const pages = Array.isArray(d.pages) && d.pages.length ? d.pages : [{ cid: d.cid, page: 1, part: d.title, duration: d.duration }]
    const page = pages.find(x => Number(x.page) === v.p) || pages[0]
    if (!page || !page.cid) throw fail('view-api', '取不到视频分 P 编号')
    const duration = Number(page.duration) || Number(d.duration) || 0
    return {
      cid: page.cid,
      duration,
      meta: {
        bvid: v.bvid,
        p: v.p,
        cid: page.cid,
        title: d.title || '',
        owner: (d.owner && d.owner.name) || '',
        // 封面：列表缩略图要用。B 站给的是 http://，扩展页是安全上下文，
        // 混不了 http 图片，统一升到 https（同一个 CDN，实测可用）。
        cover: String(d.pic || '').replace(/^http:\/\//i, 'https://'),
        // 简介截到 500 字：它是上下文，不是正文，长简介不该挤占代读的窗口。
        desc: String(d.desc || '').slice(0, 500),
        // 分P 列表让代读知道"这个视频还有哪几集"，合集场景用得上。
        pages: pages.map(x => ({ p: Number(x.page) || 0, title: x.part || '' })),
        part: page.part || '',
        duration,
      },
    }
  }

  /**
   * 取播放地址里的独立音轨（DASH audio）。字幕拿不到时，侧栏用这条音轨做语音转写。
   * 和 fetchPlayer 一样带签名、重试，风控时清掉口令重签。
   */
  async function fetchPlayurl(v, cid) {
    let last = null
    for (let attempt = 0; attempt < 2; attempt++) {
      const query = await wbiQuery({ bvid: v.bvid, cid, fnval: 16, qn: 0 })
      let res
      try {
        res = await fetch(API + '/x/player/wbi/playurl?' + query, { credentials: 'include' })
      } catch (e) {
        last = fail('audio-network', '连不上 B 站：' + ((e && e.message) || e))
        await sleep(700)
        continue
      }
      if (!res.ok) {
        last = fail('audio-http', 'B 站风控拦截（HTTP ' + res.status + '），请稍后点「重试」')
        wbiMixin = ''
        await sleep(700)
        continue
      }
      const data = await res.json().catch(function () { return null })
      if (!data) {
        last = fail('audio-json', 'B 站返回的不是 JSON（多半被风控了），请稍后点「重试」')
        await sleep(700)
        continue
      }
      if (data.code !== 0) {
        last = fail('audio-api', '取音轨失败（' + data.code + '：' + (data.message || '') + '）')
        if (data.code === -352 || data.code === -403) wbiMixin = ''
        await sleep(700)
        continue
      }
      return data.data || {}
    }
    throw last || fail('audio', '取音轨失败')
  }

  // ── 当前视频 ─────────────────────────────────────────────────────────────
  // 地址规则统一在 video-url.js：普通视频页 /video/BV…，以及稍后再看/收藏夹这类
  // 连播页（/list/…?bvid=…，bvid 只在查询串里）。侧栏与 source-mia.js 用的是同一份。
  // 2026-12 实报：原先只认 pathname 里的 /video/，于是稍后再看页面这颗胶囊不出现。
  function currentVideo() {
    const v = window.CoReadVideoUrl && window.CoReadVideoUrl.parse(location.href)
    if (!v) return null
    return { bvid: v.bvid, p: v.p }
  }
  function currentArticle() {
    return window.CoReadVideoUrl?.biliArticle?.(location.href) || null
  }
  function hasEntry() {
    return !!(currentVideo() || currentArticle())
  }

  // ── 主流程 ───────────────────────────────────────────────────────────────
  const inflight = new Map()

  // 字幕本来就没有、或取不到字幕文件：这些情况可以改走语音转写。
  // 风控/网络/归属校验这类失败不在这里——它们先按瞬态错误重试，不能拿别支视频的音轨顶替。
  const SUBTITLE_FALLBACK_CODES = new Set(['login', 'no-tracks', 'generating', 'subtitle-empty', 'subtitle-http'])

  async function readTranscript(video) {
    const v = video || currentVideo()
    if (!v) throw fail('not-video', '当前页面不是视频页')
    const key = v.bvid + '#p' + v.p
    if (inflight.has(key)) return inflight.get(key)
    const job = (async () => {
      const { cid, duration, meta } = await videoInfo(v)
      try {
        let data = await playerData(v, cid)
        let subs = (data.subtitle && data.subtitle.subtitles) || []

        // 没登录时 B 站连字幕轨都不列：这时说"视频没字幕"是误导，直接让用户去登录。
        if (!subs.length && data.login_mid === 0) {
          throw fail('login', '这个浏览器没有登录 B 站，B 站不提供字幕；请登录后刷新视频页再试')
        }
        // AI 字幕偶尔比视频晚一步：等一轮再看（只等一次，没字幕的视频不至于来回空打接口）。
        if (!subs.length) {
          await sleep(1200)
          data = await playerData(v, cid)
          subs = (data.subtitle && data.subtitle.subtitles) || []
        }
        if (!subs.length) {
          throw fail('no-tracks', 'B 站没有给这支视频提供字幕轨（UP 主没传字幕，或 AI 字幕还没生成）')
        }

        const track = pickTrack(subs)
        if (!track) throw fail('generating', '字幕轨还在生成中（AI 字幕常见），过一会儿点「重试」')
        let url = track.subtitle_url || ''
        if (url.startsWith('//')) url = 'https:' + url

        let sub
        try {
          const subRes = await fetch(url)
          if (!subRes.ok) throw fail('subtitle-http', '字幕文件取不到（HTTP ' + subRes.status + '）')
          sub = await subRes.json()
        } catch (e) {
          if (e && e.code) throw e
          throw fail('subtitle-http', '字幕文件取不到：' + ((e && e.message) || e))
        }
        const cues = Array.isArray(sub.body) ? sub.body : []
        if (!cues.length) throw fail('subtitle-empty', '字幕文件是空的')

        const segments = mergeCues(cues)
        const text = segments.map(s => s.text).join('\n')
        return {
          ok: true,
          ...meta,
          track: track.lan || '',
          cueCount: cues.length,
          segmentCount: segments.length,
          chars: text.length,
          // 代读要的就是这两个：整段文本 + 每段的起止秒
          text,
          segments,
        }
      } catch (e) {
        if (!e || !SUBTITLE_FALLBACK_CODES.has(e.code)) throw e
        // 超过 30 分钟的音频不识别；如实说明，不把卡片做成一个点了才报错的入口。
        if (duration > 1800) throw fail('too-long', '这个视频没有可用字幕，且超过 30 分钟，无法用语音转写')
        return {
          ok: false,
          ...meta,
          code: String(e.code),
          error: String(e.message || e),
          fallback: true,
        }
      }
    })().finally(() => inflight.delete(key))
    inflight.set(key, job)
    return job
  }

  /** 当前视频的可下载音轨地址；只有字幕走不通时，侧栏才会来取。 */
  async function readAudio(video) {
    const v = video || currentVideo()
    if (!v) throw fail('not-video', '当前页面不是视频页')
    const key = 'audio:' + v.bvid + '#p' + v.p
    if (inflight.has(key)) return inflight.get(key)
    const job = (async () => {
      const { cid, duration, meta } = await videoInfo(v)
      if (duration > 1800) throw fail('too-long', '这个视频超过 30 分钟，无法用语音转写')
      const data = await fetchPlayurl(v, cid)
      const dash = data.dash || {}
      // 风控降级时可能把别支视频的播放地址糊弄回来：时长对不上就整份拒掉。
      const dashDuration = Number(dash.duration) || 0
      if (dashDuration && duration && Math.abs(dashDuration - duration) > 3) {
        throw fail('mismatch', 'B 站返回的音轨不属于当前视频，已拒绝；请重试')
      }
      if (dashDuration > 1800) throw fail('too-long', '这个视频超过 30 分钟，无法用语音转写')
      const tracks = pickAudio(dash)
      if (!tracks.length) throw fail('no-audio', 'B 站没有给这支视频提供可直接读取的音轨，无法用语音转写')
      const addresses = []
      for (const track of tracks) {
        for (const url of track.addresses) if (!addresses.includes(url)) addresses.push(url)
      }
      return { ok: true, ...meta, addresses, codec: tracks[0].codecs, bandwidth: tracks[0].bandwidth }
    })().finally(() => inflight.delete(key))
    inflight.set(key, job)
    return job
  }

  function logResult(r) {
    const head = '[CoRead video] ' + r.bvid + (r.p > 1 ? ' P' + r.p : '') + ' · ' + (r.title || '')
    console.info(head)
    console.info('[CoRead video] 字幕轨 ' + r.track + ' · ' + r.cueCount + ' 条 → ' + r.segmentCount + ' 段 · ' + r.chars + ' 字')
    if (r.segments.length) {
      console.table(r.segments.slice(0, 8).map(s => ({ 起: stamp(s.from), 止: stamp(s.to), 字数: s.text.length, 文本: s.text.slice(0, 60) })))
      console.info('[CoRead video] 前 3 段原文：\n' + r.segments.slice(0, 3).map(s => '[' + stamp(s.from) + '] ' + s.text).join('\n'))
    }
  }

  // 页面一打开就自动抓一遍字幕是**旧的验证用代码**（只往 Console 打日志），它会让同一支
  // 视频在打开时多打两轮接口（view + player），视频切得快时更容易撞 B 站风控。侧栏要字幕时
  // 会自己发消息，所以这里不再自动抓；Console 诊断改在消息处理里打（见文件末尾）。

  // ── 页面右下角的胶囊入口（2026-12）──────────────────────────────────────
  /**
   * 视频页不是「网页阅读源」：没有正文可以绑定到书上，所以 source-mia.js 在视频页
   * 整段退出，绑定胶囊/对话框都不会出现。入口改成这一颗：**动态出现**（检测到视频
   * 或 B 站图文才有），点一下把侧栏叫出来并停在「代读」页签。
   *
   * 为什么两处都放（用户 2026-12 明确）：胶囊是"正在看视频时顺手点"，侧栏里那张卡是
   * "打开 CoRead 之后看得见入口"——两种时候人在看不同地方，只留一个就总有一边找不到。
   */
  const PILL_ID = 'coread-video-pill'
  const PILL_STYLE_ID = 'coread-video-pill-style'

  window.addEventListener?.('coread-appearance-change', () => {
    document.querySelectorAll('#coread-video-pill, .coread-video-notice').forEach(el => window.CoReadReaderAppearance?.applyTo(el))
  })

  function ensurePillStyle() {
    if (document.getElementById(PILL_STYLE_ID)) return
    const style = document.createElement('style')
    style.id = PILL_STYLE_ID
    style.textContent = '#coread-video-pill{cursor:pointer;transition:background-color 120ms}'
      + '#coread-video-pill:hover{background:var(--rd-hover,#06ad56)}'
      + '#coread-video-pill:disabled{opacity:.6;cursor:default}'
    ;(document.head || document.documentElement).appendChild(style)
  }

  /** 一句人话提示：浏览器不让自动开面板时，别让用户以为点了没反应 */
  function notice(text) {
    const el = document.createElement('div')
    el.className = 'coread-video-notice'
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
      if (el) { el.disabled = false; el.textContent = pillLabel() }
    }
    try {
      // 侧栏已经开着 → 这条消息让它切到「视频」页签并去取字幕；
      // 没开着 → 消息到不了，打开面板后侧栏自己也会检测到视频页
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

  function pillLabel() {
    return currentArticle() ? '▶ 代读这篇图文' : '▶ 代读当前视频'
  }
  function pillTitle() {
    return currentArticle()
      ? '让 CoRead 先替你看完这篇图文，再告诉你它值不值得看'
      : '让 CoRead 先替你看完这个视频，再告诉你它值不值得看'
  }

  function ensurePill() {
    ensurePillStyle()
    let pill = document.getElementById(PILL_ID)
    if (pill) return pill
    pill = document.createElement('button')
    pill.id = PILL_ID
    pill.type = 'button'
    pill.textContent = pillLabel()
    pill.title = pillTitle()
    pill.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483000;border:0;'
      + 'border-radius:999px;padding:8px 14px;background:var(--rd-card,#07c160);color:var(--rd-fg,#fff);'
      + 'font:12.5px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;'
      + 'box-shadow:0 2px 10px rgba(0,0,0,.18)'
    window.CoReadReaderAppearance?.applyTo(pill)
    pill.addEventListener('click', onPillClick)
    document.body.appendChild(pill)
    return pill
  }

  /** 跟着页面走：视频页有胶囊，别的页面（包括 B 站其它页）把胶囊撤掉 */
  function syncPill() {
    if (hasEntry()) {
      const pill = ensurePill()
      if (!pill.disabled) { pill.textContent = pillLabel(); pill.title = pillTitle() }
      return
    }
    const pill = document.getElementById(PILL_ID)
    if (pill) pill.remove()
  }

  let lastHref = ''
  function watchUrl() {
    if (location.href === lastHref) return
    lastHref = location.href
    syncPill()
  }
  watchUrl()
  setInterval(watchUrl, 1200)

  // 给侧栏 / 后台取完整结果用
  try {
    chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
      if (!msg) return
      if (msg.action === 'coreadPlatformAccountPage') {
        fetchJson(API + '/x/web-interface/nav', { credentials: 'include', signal: AbortSignal.timeout(8000) })
          .then(function (nav) {
            if (nav.data?.isLogin === true) return { state: 'signed-in', name: nav.data.uname }
            if (nav.code !== -101 && nav.data?.isLogin !== false) return { state: 'unknown' }
            if (msg.openLogin && !document.querySelector('.login-panel-popover, .bili-mini-login')) {
              document.querySelector('.header-login-entry, .header-avatar-unlogin-entry')?.click()
            }
            return { state: 'signed-out' }
          }).then(sendResponse, () => sendResponse({ state: 'unknown' }))
        return true
      }
      // V2 只给新版侧栏用：旧标签页里的老内容脚本不认它，侧栏补注入当前脚本后重新问。
      if (msg.action === 'coreadVideoTranscript' || msg.action === 'coreadVideoTranscriptV2') {
        const video = msg.video
        if (video && (!/^BV[0-9A-Za-z]+$/.test(String(video.bvid)) || !Number.isSafeInteger(video.p) || video.p < 1)) {
          sendResponse({ ok: false, error: '视频编号或分 P 无效' })
          return
        }
        readTranscript(video).then(function (r) {
          if (r.ok) logResult(r)   // 诊断只在这里打：侧栏真的来取字幕时才抓，不再页面一打开就空抓一遍
          else console.info('[CoRead video] 字幕不可用（' + r.code + '），侧栏会改用语音转写')
          sendResponse(r)
        }).catch(function (e) {
          sendResponse({ ok: false, error: String(e && e.message || e), code: String(e && e.code || 'unknown') })
        })
        return true
      }
      if (msg.action === 'coreadVideoAudio') {
        const video = msg.video
        if (video && (!/^BV[0-9A-Za-z]+$/.test(String(video.bvid)) || !Number.isSafeInteger(video.p) || video.p < 1)) {
          sendResponse({ ok: false, error: '视频编号或分 P 无效' })
          return
        }
        readAudio(video).then(function (r) {
          sendResponse(r)
        }).catch(function (e) {
          sendResponse({ ok: false, error: String(e && e.message || e), code: String(e && e.code || 'unknown') })
        })
        return true
      }
      if (msg.action === 'coreadFavoritePage') {
        if (!/^\d+$/.test(String(msg.folderId)) || !Number.isSafeInteger(msg.page) || msg.page < 1) {
          sendResponse({ ok: false, error: '收藏夹编号或页码无效' })
          return
        }
        fetchJson(API + '/x/v3/fav/resource/list?media_id=' + msg.folderId + '&pn=' + msg.page + '&ps=20&order=mtime&type=0', { credentials: 'include' })
          .then(function (j) {
            if (j.code !== 0 || !j.data) {
              const error = Error(j.message || '收藏夹读取失败，请检查登录状态和收藏夹权限')
              error.code = j.code
              throw error
            }
            sendResponse({ ok: true, title: String(j.data.info && j.data.info.title || ''),
              more: j.data.has_more, items: (j.data.medias || []).filter(x => x.type === 2 && /^BV[0-9A-Za-z]+$/.test(x.bvid)).map(x => ({ bvid: x.bvid, title: x.title,
                ...(Number.isSafeInteger(x.fav_time) && x.fav_time > 0 ? { addedAt: x.fav_time * 1000 } : {}),
                cover: String(x.cover || '').replace(/^http:\/\//i, 'https://'), duration: Number(x.duration) || 0, owner: String(x.upper && x.upper.name || '') })) })
          }).catch(function (e) { sendResponse({ ok: false, error: String(e.message || e), code: e && e.code }) })
        return true
      }
      // 批量取封面/时长/UP 主：「代读过的视频」列表要缩略图，但侧栏页拿不到
      // api.bilibili.com（CORS），只有页面里的脚本能带登录态去查。同站任意页面都行，
      // 不要求正停在视频页。上限 12 支，别让人开个侧栏就打一堆接口。
      if (msg.action === 'coreadVideoCovers' && Array.isArray(msg.bvids)) {
        const covers = {}
        Promise.all(msg.bvids.slice(0, 12).map(function (bvid) {
          if (!/^BV[0-9A-Za-z]+$/.test(String(bvid))) return null
          return fetch(API + '/x/web-interface/view?bvid=' + encodeURIComponent(bvid), { credentials: 'include' })
            .then(function (r) { return r.json() })
            .then(function (j) {
              if (j && j.code === 0 && j.data) {
                covers[bvid] = {
                  cover: String(j.data.pic || '').replace(/^http:\/\//i, 'https://'),
                  duration: Number(j.data.duration) || 0,
                  owner: (j.data.owner && j.data.owner.name) || '',
                }
              }
            })
            .catch(function () {})
        })).then(function () { sendResponse({ ok: true, covers: covers }) })
        return true
      }
    })
  } catch (e) {}
})()
