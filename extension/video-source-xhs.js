/**
 * CoRead 视频源 —— 小红书视频字幕抓取（content script，隔离世界，经典脚本，不 import 模块）
 *
 * 只做一件事：把当前小红书视频笔记的字幕抓下来，合并成「按时间切好的段落」，
 * 连同每段的起止秒数一起交出去。代读怎么读是下一步的事，这里不碰。
 *
 * 数据从哪来（2026-12 实测）：
 *   页面自己的 `window.__INITIAL_STATE__.note.noteDetailMap[笔记id].note` 里，
 *   `video.mediaV2` 是一个 JSON 字符串，解析后 `video.subtitles` 有
 *   `source`（原声）/ `zh-CN` / `en-US` 等语言轨，每轨的 url 是 xhscdn 上的 SRT。
 *   隔离世界读不到页面全局变量，所以由同目录的 `xiaohongshu-page-state.js`
 *   （world: MAIN）读出数据、用 window.postMessage 回给我们；SRT 由本脚本
 *   （扩展权限，manifest 里授了 *.xhscdn.com）直接 fetch。
 *
 * 和 B 站 video-source.js 的关系：流程同构（取轨 → 取时间轴 → 合段 → 交出去），
 * 合段规则也保持一致（GAP_SEC / MAX_SEG / MIN_END），两边的"段落"语义相同。
 * 差别只有数据来源：B 站走官方接口，小红书走页面数据 + SRT 文件。
 *
 * 验证方式：打开任意小红书视频笔记页 → F12 → Console 过滤 "[CoRead xhs]"。
 *   也可以从扩展内部发消息 { action: 'coreadVideoTranscript' } 取完整结果。
 */
(function () {
  'use strict'

  if (!/(^|\.)xiaohongshu\.com$/.test(location.hostname)) return

  const GAP_SEC = 1.2      // 相邻字幕行间隔超过它，断段
  const MAX_SEG = 420      // 单段上限：超过它强制断开，避免一段吃满代读的句子窗口
  const MIN_END = 40       // 段内至少这么多字，才允许按句末标点断（否则太碎）
  const PAGE_TIMEOUT_MS = 6000
  const FETCH_TIMEOUT_MS = 15000

  // 优先原声轨：结果页「字幕/原文」显示的就是视频里真正说的话；
  // zh-CN / en-US 是平台的机器翻译轨，只在原声缺失时兜底。
  const TRACK_PRIORITY = ['source', 'zh-CN', 'en-US']

  function isNotePage() { return !!window.CoReadVideoUrl.xhsId(location.href) }

  // ── 向 MAIN world 要页面数据 ─────────────────────────────────────────────
  function requestPageData(kind) {
    return new Promise(function (resolve) {
      const reqId = 'r' + Date.now() + Math.random().toString(36).slice(2)
      let timer = 0
      function cleanup() {
        clearTimeout(timer)
        window.removeEventListener('message', onMessage)
      }
      function onMessage(event) {
        if (event.source !== window) return
        const data = event.data
        if (!data || data.__coreadXhs !== 'coread-xhs-response' || data.reqId !== reqId) return
        cleanup()
        resolve(data.data || { ok: false, error: '页面没有返回数据' })
      }
      window.addEventListener('message', onMessage, false)
      timer = setTimeout(function () {
        cleanup()
        resolve({ ok: false, error: '读取页面数据超时，请刷新笔记页后点「重试」' })
      }, PAGE_TIMEOUT_MS)
      window.postMessage({ __coreadXhs: 'coread-xhs-request', reqId: reqId, kind }, '*')
    })
  }

  // ── 纯函数：选轨、解析 SRT、合段 ─────────────────────────────────────────
  function pickTrack(tracks) {
    if (!tracks) return null
    const langs = Object.keys(tracks)
    const order = TRACK_PRIORITY.concat(langs.filter(function (l) { return !TRACK_PRIORITY.includes(l) }))
    for (const lang of order) {
      const list = tracks[lang]
      if (Array.isArray(list) && list.length) return { lang: lang, url: list[0] }
    }
    return null
  }

  /**
   * SRT → [{ from, to, content }]。
   * 兼容逗号/点号毫秒、缺序号、带 <> 标签或 HTML 实体的常见变体；解析不出时间轴的块直接跳过。
   */
  function parseSrt(srt) {
    const text = String(srt || '').replace(/^\uFEFF/, '').replace(/\r/g, '')
    const cues = []
    const timeRe = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/
    const toSec = function (h, m, s, ms) {
      return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(String(ms).padEnd(3, '0')) / 1000
    }
    for (const block of text.split(/\n{2,}/)) {
      const lines = block.split('\n').map(function (s) { return s.trim() }).filter(Boolean)
      if (!lines.length) continue
      const at = lines.findIndex(function (l) { return timeRe.test(l) })
      if (at < 0) continue
      const m = lines[at].match(timeRe)
      if (!m) continue
      const content = lines.slice(at + 1).join(' ')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/\s+/g, ' ')
        .trim()
      if (!content) continue
      cues.push({
        from: toSec(m[1], m[2], m[3], m[4]),
        to: toSec(m[5], m[6], m[7], m[8]),
        content: content,
      })
    }
    return cues
  }

  /**
   * 把逐行字幕合并成段落。段内不改一个字，只拼接。
   * 断段条件（任一）：与上一行间隔 > GAP_SEC、上一行已到句末且不短于 MIN_END、
   * 或拼接后超过 MAX_SEG 字。—— 和 B 站 video-source.js 的规则保持一致。
   */
  function mergeCues(cues) {
    const segs = []
    let cur = null
    for (const cue of cues || []) {
      const text = String((cue && cue.content) || '').replace(/\s+/g, ' ').trim()
      if (!text) continue
      const from = Number(cue.from) || 0
      const to = Number(cue.to) || from
      if (!cur) { cur = { from: from, to: to, text: text }; continue }
      const gap = from - cur.to
      const tooLong = cur.text.length + text.length > MAX_SEG
      const ended = cur.text.length >= MIN_END && /[。！？!?…]$/.test(cur.text)
      if (gap > GAP_SEC || tooLong || ended) {
        segs.push(cur)
        cur = { from: from, to: to, text: text }
      } else {
        // 中文之间直接拼；两端都是拉丁字母数字时补一个空格，别把两个英文词粘成一个
        const needSpace = /[A-Za-z0-9]$/.test(cur.text) && /^[A-Za-z0-9]/.test(text)
        cur.text += (needSpace ? ' ' : '') + text
        cur.to = to
      }
    }
    if (cur) segs.push(cur)
    return segs
  }

  /** 字幕主体是不是拉丁文字（按去掉空白后的字符里 CJK 的占比粗判） */
  function looksLatin(cues) {
    const sample = (cues || []).slice(0, 60).map(function (c) { return c.content }).join(' ')
    const dense = sample.replace(/\s/g, '')
    if (!dense) return false
    const cjk = (dense.match(/[\u3400-\u9fff]/g) || []).length
    return cjk / dense.length < 0.3
  }

  /**
   * 分段策略按字幕文字来：
   *   - 中文（CJK）：沿用 B 站的合段规则。AI 字幕常常一路逗号到底，合段后才有完整句子。
   *   - 拉丁文字：**逐条保留**。英文靠空格分词，硬合并会把 "GIF" 和 "After" 粘成
   *     "GIFAfter"，代读前还得再猜断词；SRT 本身已经按语义断好条了。
   */
  function shapeSegments(cues) {
    if (looksLatin(cues)) {
      return cues.map(function (c) { return { from: c.from, to: c.to, text: c.content } })
    }
    return mergeCues(cues)
  }

  function stamp(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0))
    return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0')
  }

  // ── 主流程 ───────────────────────────────────────────────────────────────
  const inflight = new Map()

  function fetchSrt(url) {
    const ctrl = (typeof AbortController === 'function') ? new AbortController() : null
    const timer = ctrl ? setTimeout(function () { ctrl.abort() }, FETCH_TIMEOUT_MS) : 0
    return fetch(url, ctrl ? { signal: ctrl.signal } : {}).then(function (resp) {
      if (!resp.ok) throw Error('HTTP ' + resp.status)
      return resp.text()
    }).finally(function () { if (timer) clearTimeout(timer) })
  }

  /**
   * 小红书正文里的「话题」写法：`#HarnessEngineering[话题]#`。它不是正文——
   * 2026-12-14 实测：一条笔记的 desc 可能只有一串话题标签（100+ 字），正文全画在图片里。
   * 按字符数看它"不短"，按有意义的内容看是 0 字，所以判断正文够不够长之前先把它剔掉。
   */
  const TOPIC_RE = /#\s*[^#\s]{1,40}?\[话题\]#/g

  function stripTopics(value) {
    return String(value || '').replace(TOPIC_RE, ' ').replace(/\s+/g, ' ').trim()
  }

  async function readNote(allowText = false) {
    if (!isNotePage()) throw Error('当前页面不是小红书笔记页')
    const key = location.href + '|' + allowText
    if (inflight.has(key)) return inflight.get(key)
    const job = (async function () {
      const noteId = window.CoReadVideoUrl.xhsId(location.href)
      let page = await requestPageData()
      // 站内弹层先给出视频类型，随后才填充字幕。等待时只重新读取页面数据。
      for (let attempt = 0; attempt < 10 && page?.ok && page.kind === 'video' && !pickTrack(page.tracks); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 500))
        if (window.CoReadVideoUrl.xhsId(location.href) !== noteId) return { ok: false, loading: true }
        page = await requestPageData()
      }
      if (page?.ok && page.noteId !== noteId) return { ok: false, loading: true }
      if (!page?.ok) return page || { ok: false, error: '没有取到页面数据' }
      if (page.kind === 'note') {
        if (!allowText) return { ok: false, error: '这条是图文笔记' }
        // 正文优先用 note.desc（先剔掉话题标签）；**不能拿标题兜底**（2026-12-14 用户实报：
        // 很多图文笔记的 desc 是空的或只有话题，干货全画在图片里。描述长度不能证明图片里没正文，
        // 因此只要有图片就识图，纯照片由 OCR 自己返回空文本。
        const imagesOf = function (p) {
          return Array.isArray(p.images) ? p.images.filter(function (url) {
            return /^https?:\/\//i.test(String(url || ''))
          }) : []
        }
        let text = stripTopics(page.text)
        let images = imagesOf(page)
        // 从信息流点开笔记时，页面状态可能先落一份只有封面、没有描述的占位数据，详情随后才补齐。
        // 见到这种半截笔记先等一拍（最多 1.5 秒）再重新读：侧栏会把第一次读到的结果记下来，
        // 之后不会再问页面；不等就会把封面这一张当成整条笔记的全部图片
        // （2026-12-19 实报：16 张图的笔记只识别了第一张的 254 字）。
        for (let attempt = 0; attempt < 5 && !text && images.length <= 1; attempt++) {
          await new Promise(function (resolve) { setTimeout(resolve, 300) })
          if (window.CoReadVideoUrl.xhsId(location.href) !== noteId) return { ok: false, loading: true }
          const again = await requestPageData()
          if (again?.ok && again.noteId !== noteId) return { ok: false, loading: true }
          if (again?.ok && again.kind === 'note') {
            page = again
            text = stripTopics(page.text)
            images = imagesOf(page)
          }
        }
        if (!text && !images.length) {
          return { ok: false, error: '这条图文笔记的正文在图片里，读不到文字（也没取到图片地址）' }
        }
        return {
          ...page,
          kind: 'note',
          title: page.title || '小红书图文笔记',
          text: text,
          images: images,
          needsImageText: images.length > 0,
          chars: text.length,
        }
      }
      const track = pickTrack(page.tracks)
      if (!track) throw Error('这条视频没有平台字幕（或字幕还在生成），暂时不能代读')

      let srt = ''
      try { srt = await fetchSrt(track.url) } catch (e) {
        throw Error('字幕文件取不下来：' + String((e && e.message) || e))
      }
      const cues = parseSrt(srt)
      if (!cues.length) throw Error('字幕文件是空的')

      const segments = shapeSegments(cues)
      const text = segments.map(function (s) { return s.text }).join('\n')
      return {
        ok: true,
        site: 'xiaohongshu',
        kind: 'video',
        noteId: page.noteId || '',
        title: page.title || '',
        owner: page.owner || '',
        cover: page.cover || '',
        duration: Number(page.duration) || 0,
        track: track.lang,
        cueCount: cues.length,
        segmentCount: segments.length,
        chars: text.length,
        // 代读要的就是这两个：整段文本 + 每段的起止秒
        text: text,
        segments: segments,
      }
    })().finally(function () { inflight.delete(key) })
    inflight.set(key, job)
    return job
  }

  /** 日志里只报图床域名：不刷一整条长地址，也能一眼判断封面有没有取到 */
  function coverHost(url) {
    try { return new URL(String(url)).host } catch (e) { return '已取到' }
  }

  function logResult(r) {
    console.info('[CoRead xhs] ' + r.noteId + ' · ' + (r.title || ''))
    console.info('[CoRead xhs] 字幕轨 ' + r.track + ' · ' + r.cueCount + ' 条 → ' + r.segmentCount + ' 段 · ' + r.chars + ' 字'
      + ' · 封面 ' + (r.cover ? coverHost(r.cover) : '没取到'))
    if (r.segments.length) {
      console.table(r.segments.slice(0, 8).map(function (s) {
        return { 起: stamp(s.from), 止: stamp(s.to), 字数: s.text.length, 文本: s.text.slice(0, 60) }
      }))
      console.info('[CoRead xhs] 前 3 段原文：\n' + r.segments.slice(0, 3).map(function (s) {
        return '[' + stamp(s.from) + '] ' + s.text
      }).join('\n'))
    }
  }

  // 给侧栏取完整结果用
  try {
    chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
      if (!msg) return
      if (msg.action === 'coreadPlatformAccountPage') {
        requestPageData('account').then(function (account) {
          const me = document.querySelector('.main-container .user .link-wrapper .channel')
          if (account.state === 'signed-in' || (me?.getClientRects().length && /^我$/.test(me.textContent.trim()))) {
            return { state: 'signed-in', name: account.name || '' }
          }
          const dialog = document.querySelector('.login-container')
          const login = [...document.querySelector('.main-container')?.querySelectorAll('button, a, [role="button"], .login-btn') || []]
            .find(el => /^(登录|立即登录)$/.test(el.textContent.trim()) && el.getClientRects().length)
          if (dialog?.getClientRects().length || login || account.state === 'signed-out') {
            if (msg.openLogin && !dialog?.getClientRects().length) login?.click()
            return { state: 'signed-out' }
          }
          return { state: 'unknown' }
        }).then(sendResponse, () => sendResponse({ state: 'unknown' }))
        return true
      }
      // V2 只给新版侧栏用：旧标签页里的老内容脚本不认它，侧栏补注入当前脚本后重新问。
      if (msg.action === 'coreadVideoTranscript' || msg.action === 'coreadVideoTranscriptV2'
        || msg.action === 'coreadXhsNote' || msg.action === 'coreadXhsNoteV2') {
        readNote(msg.action === 'coreadXhsNote' || msg.action === 'coreadXhsNoteV2').then(function (r) {
          if (r.ok && r.kind === 'video' && !msg.background) logResult(r)
          sendResponse(r)
        }).catch(function (e) {
          sendResponse({ ok: false, error: String((e && e.message) || e) })
        })
        return true
      }
    })
  } catch (e) {}
})()
