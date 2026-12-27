// ── 托盘要用的一件事：把扩展 ID 报给本机服务（POST /hello）────────────────────
// 侧栏是经典脚本（sidebar.html 用 <script src> 引入），不能 import translate-protocol.js，
// 所以这里按同样的报文自己发一份 —— 字段名（id/version）与那个模块里的
// reportExtensionToHost 必须一致，改一处就要改另一处。
//
// 为什么侧栏也要报：service worker 可能因空闲被浏览器回收，而"浏览器启动"与"服务端启动"
// 的先后顺序也不固定（先开浏览器、后开托盘是常见顺序）。侧栏是用户最常打开的地方，
// 让它每次打开都补报一次，托盘就不必等 SW 被唤醒。
//
// 静默失败：接收端没起时这不是错误，吞掉即可，绝不能影响侧栏加载。
function reportExtensionToHost() {
  try {
    fetch(RECEIVER + '/hello', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: chrome.runtime.id, version: chrome.runtime.getManifest().version }),
    }).catch(() => {})
  } catch (e) {}
}

const RECEIVER = 'http://127.0.0.1:7239'
// 使用教程（帮助页）：托管在官网，从「⋯ → 使用教程」打开（2026-12-27）。
const HELP_PAGE_URL = 'https://aipitabox.site/coread/help/'
// 专页里的对话固定属于该代读；阅读其他标签页不改变它的归属。
const _readingEmbedContext = (() => {
  if (!String(location.href).includes('readingConversation=')) return null
  const params = new URL(location.href).searchParams
  const base = params.get('readingConversation') || ''
  if (!/^[A-Za-z0-9_]{12,}$/.test(base)) return null
  document.body.classList.add('reading-embedded')
  return { base, bookTitle: params.get('readingTitle') || '代读对话' }
})()
reportExtensionToHost()   // 必须在这行之后：函数体里用到 RECEIVER
const FREE_KEY = '__coread_free_mode__'   // 旧版默认对话
const FREE_KEY_RE = /^__coread_free_/
let _freeMode = false
let _freeKey = ''
let _freeConvs = []
let _freeArchived = []
const incognitoConversations = new Map()
let incognitoRequest = null

function isIncognitoFreeKey(key) {
  return String(key || '').startsWith('__coread_free_incognito_')
}

window.addEventListener('pagehide', () => {
  incognitoRequest?.abort()
  incognitoRequest = null
  incognitoConversations.clear()
})

function saveFreeState() {
  if (_readingEmbedContext || isIncognitoFreeKey(_freeKey)) return
  try { chrome.storage.local.set({ freeConvKey: _freeKey }) } catch {}
}
let _savedReadingAnn = null  // 进入自由模式前暂存的读书模式选中引用（退出自由模式时恢复）
let _savedExitCtx = null  // 进入自由模式前 _currentBook 的快照（退出时恢复实时上下文用）

// 是否自由对话 key（默认哨兵 + 新建对话都算）
function isFreeConvKey(key) {
  return FREE_KEY_RE.test(String(key || ''))
}

/**
 * 视频代读对话的 key（video_<bvid>[_pN] / video_xhs_<noteId> / video_dy_<…>，见 videoConversationKey）。
 *
 * 为什么侧栏要认识它：在代读结果页时，refreshCurrentBook 会把侧栏上下文切到
 * 「这场对话所属的那个对象」。视频的那场对话不是一本书——所有"这本书/读书"的文案
 * （顶栏书名号、开场卡主句）都得跟着换说法（2026-12 用户实报：视频结果页旁边
 * 侧栏写着"这本书还没有对话"）。
 */
function isVideoConvKey(key) {
  return /^video_/.test(String(key || ''))
}

// 侧栏调试上报（与 content.js 的 postDebug 同写 receiver/inbox/debug.jsonl，source=sidebar）
function postSidebarDebug(data) {
  if (_freeMode && isIncognitoFreeKey(_freeKey)) return
  try {
    fetch(`${RECEIVER}/debug`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'sidebar', ...data, timestamp: Date.now() }),
    }).catch(() => {})
  } catch {}
}
let sseConn = null
let _lastEventId = 0  // 已收到的最新 SSE 事件 id，断线重连时用于续传（AI-006）

// 不可见双向控制字符（bidi controls）：U+061C 阿拉伯字母标记、U+200E LRM、U+200F RLM、
// U+202A~U+202E 嵌入/覆盖、U+2066~U+2069 隔离。它们能把一整段文字的方向翻成 RTL，
// 从而让全角引号 “ ” 被镜像成 ” “（顺序整个反过来），而字符本身在界面上完全看不见。
// 用户从书籍正文 / 网页粘贴时可能带进来，这里统一在显示层剥掉（正文收发不受影响）。
const BIDI_INVISIBLE_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g

function stripInvisibleBidi(t) {
  return String(t == null ? '' : t).replace(BIDI_INVISIBLE_RE, '')
}

function esc(t) {
  return stripInvisibleBidi(t)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

// 属性值转义（href 等）：esc 之后补引号，避免内容提前闭合属性
function escAttr(t) {
  return esc(t).replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

// ── Markdown 渲染（2026-10）─────────────────────────────────────────────────
// AI 回复是 markdown（**加粗**、小标题、列表、引用、表格…），此前一律走 textContent +
// white-space:pre-wrap 原样显示，星号、竖线、# 直接暴露给用户。这里做一个自包含的
// 迷你渲染器：MV3 扩展页 CSP 不允许远程脚本，引 marked/markdown-it 还要多一份打包流程，
// 所以手写，只覆盖讨论回复里真实会出现的语法。
//
// 安全模型（重要）：整段文本先按行 HTML 转义，再在**转义后的结果**上套标记 →
// 正文里的 < > & 永远是实体，所有标签都只可能由本文件生成，不存在注入面。
// 链接 href 另走协议白名单（http/https/mailto），javascript: 之类退化成纯文本。
//
// 支持：段落 / 软换行（单换行按 <br>）、# 标题、**粗**、*斜*、~~删除~~、`行内码`、
//      ``` 围栏代码块 ```、> 引用、- / 1. 列表（更深的缩进做视觉下沉）、--- 分隔线、
//      | 表格 |、[文本](链接) 与裸链接。
// 材料折叠块（2026-10-27 用户定）：终稿正文里只写 `[3]`，点开才看到那一条的原话和链接。
//
// 为什么不用 <details>：标记是**行内**的，而 <details> 是块级元素，插进 <p> 里浏览器会把段落拆开
// （正文后半句跑到段外）。展开/收起用 JS + .open 类（见下方 click 委托），默认收起；
// 不用 <label> + 隐藏 checkbox：label 的原生激活会去 focus 那个 0×0 的控件，侧栏里曾导致点句子后整页白。
// 面板里的链接照常能点：点击委托遇到 .cite-box 直接放行，不做 stopPropagation。
//
// 材料是从网页来的，一律 esc / escAttr；URL 只认 http(s)，别的一律退成纯文字。
// 正文用 shown（服务端洗过的那一段，见 web-search.js 的 cleanSnippet）——snippet 原文常是
// 几段不相邻的话用「...」缝起来的，模型读得，人读不了（2026-10-28 用户：看不懂材料里写的东西）。
// 老数据没有 shown，退回 text。
function citeItemHtml(it) {
  const url = String(it.url || '')
  const href = /^https?:\/\//i.test(url)
    ? '<a class="cite-url" href="' + escAttr(url) + '" target="_blank" rel="noopener noreferrer">' + esc(url) + '</a>'
    : (url ? '<span class="cite-url">' + esc(url) + '</span>' : '')
  return '<span class="cite-item">'
    + '<span class="cite-meta">' + esc(it.title || '（无标题）') + (it.site ? '（' + esc(it.site) + '）' : '') + '</span>'
    + '<span class="cite-txt">' + esc(it.shown || it.text || '') + '</span>'
    + href
    + '</span>'
}

/**
 * 一条材料：正文里是个 `[n]`，点开是这一条的原话和链接。
 *
 * 2026-10-27 晚第三次改：试过 `✓N` 徽标、试过整句浅绿底，用户都说"不对味"——
 * 问题在于**这两样都是我们自己发明的符号**，读者得先学会才看得懂。所以回到约定俗成：
 * 「脚注编号 + 下划线」是人人认识的"这句话有出处"。编号照旧，被它标住的那一句加下划线
 * （见 verifiedInline），底色和 ✓N 都撤掉。
 */
function citeHtml(it) {
  return '<span class="cite" role="button" tabindex="0" aria-expanded="false">'
    + '<span class="cite-k">[' + Number(it.n) + ']</span>'
    + '<span class="cite-box">' + citeItemHtml(it) + '</span>'
    + '</span>'
}

/** 只画编号、不带面板：用在一整句已经是一个可点 .vt 的场合（见 verifiedInline）。 */
function citeMarkHtml(it) {
  return '<span class="cite-k">[' + Number(it.n) + ']</span>'
}

// 展开/收起由 JS 自己管，不再用 <label> + 隐藏 checkbox：
//   ① 点**展开的面板内部**不该把它关掉——想选一段原文、点来源链接就点没了。命中 .cite-box 直接放行，
//      不能用捕获阶段的 stopPropagation，否则面板里的 <a> 也收不到点击。
//   ② 点**别处**要把已经展开的收起来（2026-10-27 用户定）：一次只留一个开着，别让它占着屏。
// 外层用 role="button" 的 span，避免 label 的原生激活去 focus 一个 0×0 的隐藏控件（曾出现点句子后整页白）。
try {
  const openers = '.bubble.md .cite, .bubble.md .vt'
  const closeOpen = (except) => {
    for (const el of document.querySelectorAll(openers + '.open')) {
      if (el === except) continue
      el.classList.remove('open')
      el.setAttribute('aria-expanded', 'false')
    }
  }
  document.addEventListener('click', (e) => {
    const t = e.target
    if (!t || typeof t.closest !== 'function') return
    if (t.closest('.cite-box')) return
    const opener = t.closest(openers)
    if (opener) {
      if (t.closest('a') && !t.closest('.cite-k')) return
      e.preventDefault()
      const open = !opener.classList.contains('open')
      closeOpen(opener)
      opener.classList.toggle('open', open)
      opener.setAttribute('aria-expanded', String(open))
      return
    }
    closeOpen(null)
  }, true)
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return
    const t = e.target
    if (!t || typeof t.closest !== 'function') return
    const opener = t.closest(openers)
    if (!opener || t !== opener) return
    e.preventDefault()
    opener.click()
  })
} catch {}

/**
 * 把一行按句号类标点切句（2026-10-27 晚）：只有切到"句子"这个粒度，才能给被核对过的那一段
 * 加标记、又不把后面没核对的那句一起带上。
 *
 * 不切的地方：`**粗体**` 里面（`**先说它量的是什么。**` 这种整行加粗的伪标题，句号在粗体里，
 * 在这儿切会把 `**` 拆成两半）、`代码` 里面、`[文字](链接)` 里面。
 */
function splitSentences(line) {
  const out = []
  let buf = ''
  let bold = false
  let code = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (code) { buf += c; if (c === '`') code = false; continue }
    if (c === '`') { code = true; buf += c; continue }
    if (c === '*' && line[i + 1] === '*') { bold = !bold; buf += '**'; i++; continue }
    if (c === ']' && line[i + 1] === '(') {
      const close = line.indexOf(')', i + 2)
      const seg = close < 0 ? line.slice(i) : line.slice(i, close + 1)
      buf += seg
      i += seg.length - 1
      continue
    }
    buf += c
    if (!bold && '。！？；'.includes(c)) { out.push(buf); buf = '' }
  }
  if (buf) out.push(buf)
  return out
}

/**
 * 这一句里引到了哪几条材料（按出现先后，去重）。返回的是条目本身，用来拼展开面板。
 * 门槛是 1 条（2026-10-27 晚用户定）：一条材料核对过的也算核对过——他举的例子
 * （"新预算法实施以后，地方国有企业……举的债，法律上不属于政府债务"）只引了一条。
 */
function sentenceCiteItems(piece, cites) {
  if (!cites || !cites.size) return []
  const seen = new Set()
  const out = []
  for (const m of String(piece).matchAll(/\[(\d{1,2})\]/g)) {
    const n = Number(m[1])
    if (seen.has(n) || !cites.has(String(n))) continue
    seen.add(n)
    out.push(cites.get(String(n)))
  }
  return out
}

/**
 * 一行 → HTML，"被材料核对过的那一句"整句套一层可点的 `.vt`。
 *
 * 2026-10-27 晚第四版（用户定稿）：**文字直接换成链接色，点这一句的任何地方都能展开**。
 * 前三版都错在"标记"上：先只给句尾加东西，再给整句刷底色，都是我们自己发明的符号，
 * 读者看不明白；而"蓝绿色的字 = 可以点"是现成的约定，所以干脆让这一段就长成链接的样子，
 * 并且**整段真的可点**（整句套一层 role="button" 的 .vt，点哪儿都开，不必对准那个 [n]）。
 *
 * 句子边界必须在这一层切：过了 mdInline 就是 HTML 了，`<strong>` 会被切两半。
 * 切完各自渲染（引用只画编号，不各带一个面板），再拼回去；换行仍然只由 `<br>` 负责。
 */
function verifiedInline(line, mdI, cites) {
  const pieces = splitSentences(line)
  const one = (p) => {
    const items = sentenceCiteItems(p, cites)
    const body = mdI(esc(p), items.length ? 'mark' : '')
    if (!items.length) return body
    return '<span class="vt" role="button" tabindex="0" aria-expanded="false" title="这一句对照过 ' + items.length + ' 条网上材料，点一下展开">'
      + body
      + '<span class="cite-box">' + items.map(citeItemHtml).join('') + '</span>'
      + '</span>'
  }
  if (pieces.length < 2) return one(line)
  let html = ''
  for (const p of pieces) html += one(p)
  return html
}

function mdInline(s, cites, citeMode) {
  // 行内代码先摘出来占位：里面的 * _ ~~ 不该被当成强调标记
  const codes = []
  let t = String(s == null ? '' : s).replace(/`([^`\n]+)`/g, (m, c) => {
    codes.push(c)
    return '\u0001' + (codes.length - 1) + '\u0001'
  })
  // 链接 [文本](url)：白名单外的协议（javascript: / data: …）不建链，保留原文
  t = t.replace(/\[([^\]\n]+)\]\(([^()\s]+)\)/g, (m, text, url) => {
    const raw = url.replace(/&amp;/g, '&')
    if (!/^(?:https?:|mailto:)/i.test(raw)) return m
    return '<a href="' + escAttr(raw) + '" target="_blank" rel="noopener noreferrer">' + text + '</a>'
  })
  // 裸链接（前面是行首或空白等边界，避免把已生成的 href 再包一层）
  t = t.replace(/(^|[\s(（【])(https?:\/\/[^\s<>()（）【】"]+)/g, (m, pre, url) =>
    pre + '<a href="' + escAttr(url) + '" target="_blank" rel="noopener noreferrer">' + url + '</a>')
  t = t.replace(/\*\*([^\n]+?)\*\*/g, '<strong>$1</strong>')
  t = t.replace(/__([^\n]+?)__/g, '<strong>$1</strong>')
  t = t.replace(/(^|[^\w*])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>')
  t = t.replace(/(^|[^\w_])_([^_\n]+?)_(?!_)/g, '$1<em>$2</em>')
  t = t.replace(/~~([^\n]+?)~~/g, '<del>$1</del>')
  // 引用编号 [n]（2026-10-27）：这一轮真带回了材料才展开成可点开的折叠块。
  // 没有材料（历史消息、没联网的回合）时保持原样文字——宁可不认，也不猜它是引用。
  // 放在最后一步：上面那些强调/链接规则不该再碰一遍刚生成的 HTML。
  // 行内代码里的 [1] 此刻还是占位符（\u0001 包着），不会被误认。
  if (cites && cites.size) {
    t = t.replace(/\[(\d{1,2})\]/g, (m, d) => {
      const it = cites.get(String(Number(d)))
      if (!it) return m                       // 认不出的编号原样留着（能看见才查得了）
      // mark：只画编号。整句外层已经是一个可点的 label，面板由外层统一给（见 verifiedInline）
      return citeMode === 'mark' ? citeMarkHtml(it) : citeHtml(it)
    })
  }
  t = t.replace(/\u0001(\d+)\u0001/g, (m, i) => '<code class="md-code">' + codes[Number(i)] + '</code>')
  return t
}

// 表格分隔行（|---|:--:|）判定与单元格切分
function mdIsTableSep(line) {
  return !!line && line.includes('|') && line.includes('-') && /^\s*\|?[\s:|-]*\|?\s*$/.test(line)
}
function mdSplitRow(line) {
  return String(line).replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map(c => c.trim())
}
function mdColAlign(sepCell) {
  const s = String(sepCell).trim()
  if (/^:-+:$/.test(s)) return 'md-c'
  if (/^:-+$/.test(s)) return 'md-l'
  if (/^-+:$/.test(s)) return 'md-r'
  return ''
}

// 带读页的 [原文] 是定位句子的内部标记，不是回复内容。旧回复或模型转述里残留时，显示前去掉，
// 不把可见字符藏起来冒充已经清除；不改原数据库里的文字。
function displayReplyText(value) {
  return String(value == null ? '' : value).replace(/[ \t]*\[原文\](?:[ \t]*\n)?/g, '')
}

function mdToHtml(src, sources) {
  const lines = displayReplyText(src).replace(/\r\n?/g, '\n').split('\n')
  const out = []
  // 材料编号 → 折叠块 HTML（2026-10-27）：一次渲染共用一张表，正文里的 [3] 换成第 3 条的块。
  // 表里没有的编号保持原样文字（模型编了不存在的号，或者旧消息没带材料）——不猜、不藏。
  const cites = new Map()
  for (const it of (Array.isArray(sources) ? sources : [])) {
    const n = Number(it && it.n)
    if (Number.isFinite(n) && n > 0 && !cites.has(String(n))) cites.set(String(n), it)
  }
  const mdI = (s, mode) => mdInline(s, cites, mode)
  const para = []  // 段落缓冲：软换行渲染成 <br>
  const flushPara = () => {
    if (!para.length) return
    out.push('<p>' + para.join('<br>') + '</p>')
    para.length = 0
  }
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    // 围栏代码块：``` / ~~~ 起止，内容只转义不做高亮（AGENT.md 禁止回复带代码块，仅兜底）
    const fence = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fence) {
      flushPara()
      const closeRe = new RegExp('^\\s*' + fence[1][0] + '{3,}\\s*$')
      const buf = []
      i++
      while (i < lines.length && !closeRe.test(lines[i])) { buf.push(esc(lines[i])); i++ }
      if (i < lines.length) i++  // 吃掉闭合围栏（未闭合则吃到末尾）
      out.push('<pre class="md-pre"><code>' + buf.join('\n') + '</code></pre>')
      continue
    }
    // 空行 = 段落边界
    if (!line.trim()) { flushPara(); i++; continue }
    // 分隔线
    if (/^\s*(?:-\s*){3,}$/.test(line) || /^\s*(?:\*\s*){3,}$/.test(line) || /^\s*(?:_\s*){3,}$/.test(line)) {
      flushPara()
      out.push('<hr class="md-hr">')
      i++
      continue
    }
    // 标题：# 后必须有空格；级别往下压（+2），聊天气泡里 h1/h2 太抢眼
    const head = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (head) {
      flushPara()
      const lv = Math.min(head[1].length + 2, 6)
      out.push('<h' + lv + '>' + mdI(esc(head[2])) + '</h' + lv + '>')
      i++
      continue
    }
    // 引用块：连续 > 行合并成一个 blockquote
    if (/^\s{0,3}>/.test(line)) {
      flushPara()
      const buf = []
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) {
        buf.push(verifiedInline(lines[i].replace(/^\s{0,3}>\s?/, ''), mdI, cites))
        i++
      }
      out.push('<blockquote>' + buf.join('<br>') + '</blockquote>')
      continue
    }
    // 表格：本行含 | 且下一行是分隔行 → 表头 + 表体
    if (line.includes('|') && i + 1 < lines.length && mdIsTableSep(lines[i + 1])) {
      flushPara()
      const headCells = mdSplitRow(line)
      const aligns = mdSplitRow(lines[i + 1]).map(mdColAlign)
      i += 2
      let body = ''
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        const cells = mdSplitRow(lines[i])
        let tr = ''
        for (let c = 0; c < headCells.length; c++) {
          tr += '<td' + (aligns[c] ? ' class="' + aligns[c] + '"' : '') + '>' +
            mdI(esc(cells[c] || '')) + '</td>'
        }
        body += '<tr>' + tr + '</tr>'
        i++
      }
      let hr = ''
      for (let c = 0; c < headCells.length; c++) {
        hr += '<th' + (aligns[c] ? ' class="' + aligns[c] + '"' : '') + '>' +
          mdI(esc(headCells[c] || '')) + '</th>'
      }
      out.push('<table class="md-table"><thead><tr>' + hr + '</tr></thead><tbody>' + body + '</tbody></table>')
      continue
    }
    // 列表：连续同类项合成一个 ol/ul；缩进更深的项做视觉下沉（不做真正的嵌套层级，
    // 聊天气泡里够用，也避免层级算法的边界坑）
    const item = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(line)
    if (item) {
      flushPara()
      const ordered = /\d/.test(item[2])
      const baseIndent = item[1].replace(/\t/g, '  ').length
      let html = ordered ? '<ol class="md-list">' : '<ul class="md-list">'
      let j = i
      while (j < lines.length) {
        const m = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(lines[j])
        if (!m) break
        if (/\d/.test(m[2]) !== ordered) break  // 类型切换 → 结束本列表
        const indent = m[1].replace(/\t/g, '  ').length
        html += '<li' + (indent > baseIndent ? ' class="md-sub"' : '') + '>' + verifiedInline(m[3], mdI, cites)
        // 续行：缩进的非列表行并入本项（markdown 的 lazy continuation）
        let k = j + 1
        const cont = []
        while (k < lines.length && lines[k].trim() &&
               !/^\s*(?:[-*+]|\d{1,9}[.)])\s+/.test(lines[k]) && /^\s+/.test(lines[k])) {
          cont.push(verifiedInline(lines[k].trim(), mdI, cites))
          k++
        }
        if (cont.length) html += '<br>' + cont.join('<br>')
        html += '</li>'
        j = k
      }
      html += ordered ? '</ol>' : '</ul>'
      out.push(html)
      i = j
      continue
    }
    // 普通段落行
    para.push(verifiedInline(line, mdI, cites))
    i++
  }
  flushPara()
  return out.join('')
}

// 助理气泡正文（markdown）。.md 类在 CSS 里关掉白空格保留，改由块级元素负责排版——
// 生成 HTML 里没有多余空白，但 pre-wrap 仍会把源码换行当空白显示，直接关掉更稳。
function mdBubble(content, sources) {
  return '<div class="bubble md">' + mdToHtml(content, sources) + '</div>'
}

// ── 助手回复朗读（TTS）─────────────────────────────────────────────────────
// 每条完成的助手气泡底部有一个「朗读」按钮。正文从渲染后的 DOM 提取：跳过引用编号、
// 引用预览和按钮文字；再切成约 30 秒一段（默认 300 计费字符）。每段单独走流式 PCM，
// 收到第一块音频就排进 Web Audio；下一段要等已排队的音频降到 15 秒以内才请求，
// 这样点停止时最多只浪费一两小段，而不是整条回答。非 1× 语速由同目录 speech-stretch.js
// 在本机做时间伸缩（只改快慢、不改音高），不是把播放器的 playbackRate 直接调高。
const REPLY_SPEAK_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4z"></path><path d="M15.5 8.5a5 5 0 0 1 0 7"></path><path d="M18.5 5.5a9 9 0 0 1 0 13"></path></svg>'
let replySpeech = null
// 懒人模式：这一轮由语音自动发送，回答完成后自动朗读（见 maybeAutoSpeakReply）。
// 只认「语音自动发出的那一条」，正常打字发送会把它清掉，避免误读历史/别的回复。
let lazySpeakPending = false
// 语速只是本机播放设置，存在扩展存储里；DeepSeek 接口本身没有语速参数。
const TTS_SPEED_KEY = 'ttsSpeed'
const TTS_SPEED_OPTIONS = [0.75, 1, 1.25, 1.5]
let ttsSpeed = 1

function normalizeTtsSpeed(value) {
  const speed = Number(value)
  return TTS_SPEED_OPTIONS.includes(speed) ? speed : 1
}

function speechBilledChars(text) {
  let count = 0
  for (const char of String(text)) count += /\p{Script=Han}/u.test(char) ? 2 : 1
  return count
}

function splitSpeechSentences(text) {
  const source = String(text)
  const out = []
  let start = 0
  for (let i = 0; i < source.length; i++) {
    const char = source[i]
    const hard = '。！？；\n'.includes(char)
    const soft = '.!?;'.includes(char) && (i + 1 === source.length || /\s/.test(source[i + 1]))
    if (hard || soft) {
      out.push(source.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < source.length) out.push(source.slice(start))
  return out
}

// 超过一段上限的长句先在逗号、顿号、冒号处分小句，避免把词从中间硬切开。
function splitSpeechClauses(sentence) {
  const source = String(sentence)
  const out = []
  let start = 0
  for (let i = 0; i < source.length; i++) {
    if ('，,、：:'.includes(source[i])) {
      out.push(source.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < source.length) out.push(source.slice(start))
  return out
}

function splitSpeechChunks(text, maxBilled = 300) {
  const chunks = []
  let current = ''
  let currentBilled = 0
  const push = () => {
    const value = current.trim()
    if (value) chunks.push(value)
    current = ''
    currentBilled = 0
  }
  const addPiece = (sentence, billed) => {
    if (current && currentBilled + 1 + billed > maxBilled) push()
    if (current) {
      current += ' '
      currentBilled += 1
    }
    current += sentence
    currentBilled += billed
  }
  const addOverlong = (sentence) => {
    push()
    let piece = ''
    let pieceBilled = 0
    for (const clause of splitSpeechClauses(sentence)) {
      const clauseBilled = speechBilledChars(clause)
      if (piece && pieceBilled + clauseBilled > maxBilled) {
        chunks.push(piece)
        piece = ''
        pieceBilled = 0
      }
      if (clauseBilled <= maxBilled) {
        piece += clause
        pieceBilled += clauseBilled
        continue
      }
      // 单个小句也超上限（通常整句没有标点）：退回到逐字切，尽量填满每段。
      for (const char of clause) {
        const weight = /\p{Script=Han}/u.test(char) ? 2 : 1
        if (piece && pieceBilled + weight > maxBilled) {
          chunks.push(piece)
          piece = ''
          pieceBilled = 0
        }
        piece += char
        pieceBilled += weight
      }
    }
    if (piece) {
      current = piece
      currentBilled = pieceBilled
    }
  }
  for (const part of splitSpeechSentences(text)) {
    const sentence = part.trim()
    if (!sentence) continue
    const billed = speechBilledChars(sentence)
    if (billed <= maxBilled) {
      addPiece(sentence, billed)
      continue
    }
    addOverlong(sentence)
  }
  push()
  return chunks
}

function replySpeechText(bubble) {
  if (!bubble) return ''
  const skip = '.cite-box, .cite-k, .ref-quote-preview, .reply-actions, .retry-answer, .rc-question-annotations, .reply-comment-badge'
  const blocks = new Set(['P', 'LI', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TR', 'TABLE', 'UL', 'OL'])
  const walk = (node) => {
    if (node.nodeType === 3) return node.nodeValue || ''
    if (node.nodeType !== 1) return ''
    if (node.matches(skip) || node.hidden || /^(SCRIPT|STYLE|SVG|PRE)$/.test(node.tagName)) return ''
    if (node.tagName === 'BR') return '\n'
    let text = ''
    for (const child of node.childNodes) text += walk(child)
    if (blocks.has(node.tagName)) text += '\n'
    else if (node.tagName === 'TD' || node.tagName === 'TH') text += ' '
    return text
  }
  return walk(bubble)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^〔B · 新路径〕\s*/, '')
    .trim()
}

function setReplySpeakButton(button, mode) {
  if (!button) return
  const label = button.querySelector('.reply-speak-label')
  if (label) label.textContent = mode === 'loading' ? '准备中…' : mode === 'playing' ? '停止' : '朗读'
  const active = mode !== 'idle'
  const wasActive = button.getAttribute('aria-pressed') === 'true'
  button.setAttribute('aria-pressed', String(active))
  if (active !== wasActive) scheduleReplyJumpAvoidance()
  button.setAttribute('aria-label', active ? '停止朗读' : '朗读这条回答')
  button.title = active ? '点击停止朗读' : '朗读这条回答'
  if (mode !== 'idle') setReplySpeechControl(mode)
  else if (!replySpeech || replySpeech.button === button) setReplySpeechControl('idle')
}

function setReplySpeechControl(mode) {
  const indicator = document.getElementById('reply-speak-indicator')
  const control = document.getElementById('reply-speak-stop')
  if (!indicator || !control) return
  const active = mode !== 'idle'
  indicator.hidden = !active
  if (active) restoreReplySpeakIndicator()
  const label = document.getElementById('reply-speak-indicator-label')
  if (label) label.textContent = mode === 'loading' ? '正在准备朗读…' : '正在朗读'
  const controlLabel = mode === 'loading' ? '取消朗读' : '停止朗读'
  control.textContent = mode === 'loading' ? '取消' : '停止'
  control.setAttribute('aria-label', controlLabel)
  control.title = controlLabel
}

document.getElementById('reply-speak-stop')?.addEventListener('click', stopReplySpeech)

// 朗读浮层可以拖：松手吸附到左右一侧，并记住位置（下次打开还在原处）。
const REPLY_SPEAK_POS_KEY = 'replySpeakIndicatorPos'
function clampReplySpeakIndicator(el, x, y) {
  const margin = 8
  return {
    x: Math.min(Math.max(x, margin), Math.max(margin, window.innerWidth - el.offsetWidth - margin)),
    y: Math.min(Math.max(y, margin), Math.max(margin, window.innerHeight - el.offsetHeight - margin)),
  }
}
function restoreReplySpeakIndicator() {
  const el = document.getElementById('reply-speak-indicator')
  if (!el) return
  let saved = null
  try { saved = JSON.parse(localStorage.getItem(REPLY_SPEAK_POS_KEY) || 'null') } catch {}
  if (!saved || !Number.isFinite(saved.x) || !Number.isFinite(saved.y)) return
  const position = clampReplySpeakIndicator(el, saved.x, saved.y)
  el.style.left = position.x + 'px'
  el.style.top = position.y + 'px'
  el.style.right = 'auto'
}
;(() => {
  const el = document.getElementById('reply-speak-indicator')
  if (!el) return
  let drag = null
  el.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.target.closest('button')) return
    const rect = el.getBoundingClientRect()
    drag = { pointerId: event.pointerId, dx: event.clientX - rect.left, dy: event.clientY - rect.top }
    el.classList.add('dragging')
    try { el.setPointerCapture(event.pointerId) } catch {}
    event.preventDefault()
  })
  el.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.pointerId) return
    const position = clampReplySpeakIndicator(el, event.clientX - drag.dx, event.clientY - drag.dy)
    el.style.left = position.x + 'px'
    el.style.top = position.y + 'px'
    el.style.right = 'auto'
  })
  const finish = event => {
    if (!drag || (event && event.pointerId !== drag.pointerId)) return
    drag = null
    el.classList.remove('dragging')
    const rect = el.getBoundingClientRect()
    const snapX = rect.left + rect.width / 2 < window.innerWidth / 2 ? 8 : window.innerWidth - rect.width - 8
    const position = clampReplySpeakIndicator(el, snapX, rect.top)
    el.style.left = position.x + 'px'
    el.style.top = position.y + 'px'
    el.style.right = 'auto'
    try { localStorage.setItem(REPLY_SPEAK_POS_KEY, JSON.stringify(position)) } catch {}
  }
  el.addEventListener('pointerup', finish)
  el.addEventListener('pointercancel', finish)
  window.addEventListener('resize', () => {
    if (el.hidden || !el.style.left) return
    const position = clampReplySpeakIndicator(el, parseFloat(el.style.left), parseFloat(el.style.top))
    el.style.left = position.x + 'px'
    el.style.top = position.y + 'px'
  })
})()

const REPLY_PCM_SAMPLE_RATE = 24000
// 一段约 30 秒朗读：300 计费字符（中文约 150 字）。不能再按 8000 一整段提交，
// 那样点停止时第一段已经整段计费。
const REPLY_SPEECH_SEGMENT_BILLED = 300
// 已排队的音频只剩这么多秒时才请求下一段。30 秒一段留 15 秒缓冲，
// 够服务商返回第一块音频，也不会把后面很多段提前合成出来。
const REPLY_SPEECH_DISPATCH_BELOW_SECONDS = 15

function stopReplySpeechAudio(state) {
  for (const source of state.sources) {
    try { source.onended = null } catch {}
    try { source.stop() } catch {}
    try { source.disconnect() } catch {}
  }
  state.sources.clear()
  if (state.audioCtx) {
    const ctx = state.audioCtx
    state.audioCtx = null
    try { ctx.close().catch(() => {}) } catch {}
  }
}

// 停止、切走或读完时，统一清掉正在等待的定时器并唤醒等待者。
function clearReplySpeechWait(state) {
  if (state.playbackTimer) {
    clearTimeout(state.playbackTimer)
    state.playbackTimer = 0
  }
  const resolve = state.resolvePlayback
  state.resolvePlayback = null
  if (resolve) resolve()
}

function finishReplySpeech(state) {
  if (replySpeech === state) replySpeech = null
  state.stopped = true
  try { state.controller?.abort() } catch {}
  clearReplySpeechWait(state)
  stopReplySpeechAudio(state)
  setReplySpeakButton(state.button, 'idle')
}

function stopReplySpeech() {
  const state = replySpeech
  if (!state) return
  finishReplySpeech(state)
}

/**
 * 朗读按钮固定贴在气泡右下角外侧，位置不跳动。只有它真的和右侧提问跳转条叠在一起时，
 * 才给跳转条加一个临时让位类；指针离开气泡（或焦点离开朗读按钮）立即恢复。
 */
let replyJumpAvoidFrame = 0
function syncReplyJumpAvoidance() {
  const jump = document.getElementById('jump-fab')
  if (!jump) return
  // 先按原位测量，避免每次滚动都在避让位置和原位之间来回切换。
  jump.classList.remove('above-speech','below-speech')
  const playing = document.querySelector('.reply-speak[aria-pressed="true"]')
  const bubble = playing?.closest('.bubble') || document.querySelector('.msg-assistant .bubble:hover')
    || document.querySelector('.msg-assistant:focus-within .bubble')
  const actions = bubble?.querySelector(':scope > .reply-actions')
  let overlap = false
  if (actions) {
    const a = actions.getBoundingClientRect(), j = jump.getBoundingClientRect()
    overlap = a.width > 0 && a.height > 0 && j.width > 0 && j.height > 0
      && a.left < j.right && a.right > j.left && a.top < j.bottom && a.bottom > j.top
  }
  if (playing && overlap) {
    const rect = playing.getBoundingClientRect()
    jump.classList.add(rect.top + rect.bottom < window.innerHeight ? 'below-speech' : 'above-speech')
    overlap = false
  }
  jump.classList.toggle('is-yielding-reply', overlap)
}
function scheduleReplyJumpAvoidance() {
  if (replyJumpAvoidFrame) return
  replyJumpAvoidFrame = requestAnimationFrame(() => {
    replyJumpAvoidFrame = 0
    syncReplyJumpAvoidance()
  })
}
document.getElementById('msgs')?.addEventListener('scroll', scheduleReplyJumpAvoidance, { passive: true })
window.addEventListener('resize', scheduleReplyJumpAvoidance)

function ensureReplySpeakButton(el) {
  if (!el || el.querySelector('.retry-answer')) return
  const bubble = el.querySelector('.bubble')
  if (!bubble || bubble.querySelector('.reply-actions')) return
  const actions = document.createElement('div')
  actions.className = 'reply-actions'
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'reply-speak'
  button.innerHTML = REPLY_SPEAK_ICON + '<span class="reply-speak-label">朗读</span>'
  setReplySpeakButton(button, 'idle')
  button.addEventListener('click', () => toggleReplySpeech(button))
  actions.appendChild(button)
  bubble.appendChild(actions)
  bubble.addEventListener('pointerenter', scheduleReplyJumpAvoidance)
  bubble.addEventListener('pointerleave', scheduleReplyJumpAvoidance)
  actions.addEventListener('focusin', scheduleReplyJumpAvoidance)
  actions.addEventListener('focusout', scheduleReplyJumpAvoidance)
}

function replySpeechPcmToSamples(bytes) {
  const samples = Math.floor(bytes.length / 2)
  const data = new Float32Array(samples)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let i = 0; i < samples; i++) data[i] = view.getInt16(i * 2, true) / 32768
  return data
}

function scheduleReplySpeechSamples(state, samples) {
  if (!samples || !samples.length || !state.audioCtx) return
  const buffer = state.audioCtx.createBuffer(1, samples.length, REPLY_PCM_SAMPLE_RATE)
  buffer.getChannelData(0).set(samples)
  const source = state.audioCtx.createBufferSource()
  source.buffer = buffer
  source.connect(state.audioCtx.destination)
  const startAt = Math.max(state.nextStart, state.audioCtx.currentTime + 0.02)
  source.start(startAt)
  state.nextStart = startAt + buffer.duration
  state.sources.add(source)
  source.onended = () => state.sources.delete(source)
  state.scheduledSamples += samples.length
  if (!state.started) {
    state.started = true
    setReplySpeakButton(state.button, 'playing')
  }
}

function scheduleReplySpeechPcm(state, bytes) {
  if (!bytes || !bytes.length || !state.audioCtx) return
  scheduleReplySpeechSamples(state, replySpeechPcmToSamples(bytes))
}

async function streamReplySpeechChunk(state, text) {
  const response = await fetch(`${RECEIVER}/speech/tts-stream`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }), signal: state.controller.signal,
  })
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    throw Error(data?.error || (response.status === 404 ? '请重启 CoRead 主程序以启用流式朗读。' : '语音合成失败，请重试。'))
  }
  if (!response.body) throw Error('语音合成没有返回音频。')
  const stretch = state.ttsSpeed === 1 ? null
    : globalThis.CoreadSpeechStretch?.createSpeechStretcher?.(1 / state.ttsSpeed, REPLY_PCM_SAMPLE_RATE)
  if (state.ttsSpeed !== 1 && !stretch) throw Error('语速调节组件未加载，请重新加载 CoRead 扩展。')
  const reader = response.body.getReader()
  let carry = null
  try {
    while (true) {
      if (replySpeech !== state || state.stopped) return
      const { value, done } = await reader.read()
      if (done) break
      if (!value || !value.length) continue
      if (replySpeech !== state || state.stopped) return
      let bytes = value
      if (carry !== null) {
        const merged = new Uint8Array(value.length + 1)
        merged[0] = carry
        merged.set(value, 1)
        bytes = merged
        carry = null
      }
      if (bytes.length % 2) {
        carry = bytes[bytes.length - 1]
        bytes = bytes.subarray(0, bytes.length - 1)
      }
      if (stretch) scheduleReplySpeechSamples(state, stretch.push(replySpeechPcmToSamples(bytes)))
      else scheduleReplySpeechPcm(state, bytes)
    }
    if (replySpeech === state && !state.stopped && stretch) {
      scheduleReplySpeechSamples(state, stretch.flush())
    }
  } finally {
    try { reader.releaseLock() } catch {}
  }
}

// 等已排队、还没播的音频降到 maxRemaining 秒以内。
// 等待期间不会再排入新音频，所以按当前剩余时长挂一次定时器即可；
// 停止时由 finishReplySpeech 清掉定时器并唤醒这里，不会卡在等待上。
function waitReplySpeechQueueAtMost(state, maxRemaining) {
  return new Promise(resolve => {
    if (state.stopped || replySpeech !== state || !state.audioCtx) { resolve(); return }
    const remaining = Math.max(0, state.nextStart - state.audioCtx.currentTime)
    if (remaining <= maxRemaining) { resolve(); return }
    state.resolvePlayback = resolve
    state.playbackTimer = setTimeout(() => {
      state.playbackTimer = 0
      state.resolvePlayback = null
      resolve()
    }, (remaining - maxRemaining) * 1000 + 60)
  })
}

async function startReplySpeech(button, text) {
  stopReplySpeech()
  stopTtsPreview()
  const chunks = splitSpeechChunks(text, REPLY_SPEECH_SEGMENT_BILLED)
  if (!chunks.length) {
    showToast('这条回答没有可朗读的文字。', true)
    return
  }
  const AudioCtor = window.AudioContext || window.webkitAudioContext
  if (!AudioCtor) {
    showToast('这个浏览器不支持流式朗读。', true)
    return
  }
  const state = {
    button, controller: new AbortController(), audioCtx: null, sources: new Set(),
    nextStart: 0, started: false, stopped: false, scheduledSamples: 0,
    playbackTimer: 0, resolvePlayback: null, ttsSpeed: 1,
  }
  replySpeech = state
  setReplySpeakButton(button, 'loading')
  try {
    const ctx = new AudioCtor()
    state.audioCtx = ctx
    await ctx.resume()
    if (replySpeech !== state || state.stopped) return
    state.ttsSpeed = await loadTtsSpeed()
    if (replySpeech !== state || state.stopped) return
    for (const chunk of chunks) {
      if (replySpeech !== state || state.stopped) return
      if (!button.isConnected) { finishReplySpeech(state); return }
      if (state.scheduledSamples) {
        // 上一段已经开始播放：等排队音频降到阈值，再请求下一段。
        await waitReplySpeechQueueAtMost(state, REPLY_SPEECH_DISPATCH_BELOW_SECONDS)
        if (replySpeech !== state || state.stopped) return
      }
      await streamReplySpeechChunk(state, chunk)
    }
    if (replySpeech !== state || state.stopped) return
    if (!state.scheduledSamples) throw Error('语音合成没有返回音频。')
    await waitReplySpeechQueueAtMost(state, 0)
    if (replySpeech === state) finishReplySpeech(state)
  } catch (error) {
    if (replySpeech !== state) return
    finishReplySpeech(state)
    if (error?.name !== 'AbortError') {
      const message = error?.message === 'Failed to fetch' || error?.message === 'network error' || error?.name === 'TypeError'
        ? '朗读连接中断，请重试。'
        : (error?.message || '朗读失败，请重试。')
      showToast(message, true)
    }
  }
}

function toggleReplySpeech(button) {
  if (!button) return
  if (replySpeech?.button === button) { stopReplySpeech(); return }
  const bubble = button.closest('.msg-assistant')?.querySelector('.bubble')
  const text = replySpeechText(bubble)
  if (!text) {
    showToast('这条回答没有可朗读的文字。', true)
    return
  }
  void startReplySpeech(button, text)
}

/**
 * 懒人模式的自动朗读：只在标记为「语音自动发送」的那一轮结束后调用一次。
 * 由各条「回复已经完整渲染」的出口调用；历史回放不调用（否则开面板就会读旧消息）。
 */
function maybeAutoSpeakReply(el) {
  if (!lazySpeakPending) return
  lazySpeakPending = false
  if (!voiceLazyMode) return
  if (!el) {
    const list = document.querySelectorAll('#msgs .msg-assistant')
    el = list[list.length - 1] || null
  }
  const button = el?.querySelector('.reply-speak')
  if (!button) return
  const bubble = el.querySelector('.bubble')
  const text = replySpeechText(bubble)
  if (!text) return
  void startReplySpeech(button, text)
}

// 可靠的删除图标（SVG 描边垃圾桶，避免 🗑 emoji 在 Windows 下渲染异常/模糊）
const ICON_TRASH = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>'
// 表头「删除当前引用」按钮统一填充 SVG 图标（HTML 里的 🗑 仅作兜底）
try { document.getElementById('rc-del-btn').innerHTML = ICON_TRASH } catch {}

// ── 连接状态（2026-10 改：轮询当唯一真源）─────────────────────────────────
// 谁说了算：**轮询**。插件每 5 秒敲一次接收端的 /ping，问的是"你现在答不答得上来"。
// 为什么不用 SSE 的连接状态当判据：SSE 断线时浏览器会静默重连，状态可能长时间偏绿
//   （半开连接），而"灯是绿的、消息却发不出去"正是要消灭的那个假象。
// 为什么不在发送那一刻才探：那样用户打完字、按了发送才知道，字还可能被清掉。
//   常驻轮询让用户在**打字之前**就看见。
// 绿灯要同时满足两条：问得出去（轮询通过）+ 答得回来（SSE 连着）。
let _replyAnnotationsSupported = false
let _onwardSupported = false
let _guidedReadingSupported = false
let _videoRecommendationSupported = false
let _bookFinderSupported = false
let _noteReadingSupported = false
let _backendAlive = null    // null 表示首次检查还没结束，首次失败也要立即显示连接帮助
let _sseOpen = false        // SSE 连接：回复能不能实时推过来（决定灯够不够绿）
let _pingTimer = null

function refreshDot() {
  const dot = document.getElementById('dot')
  if (!dot) return
  dot.style.background = (_backendAlive && _sseOpen) ? '#07c160' : '#ddd'
  dot.title = !_backendAlive
    ? 'CoRead 本机服务未运行'
    : (!_sseOpen ? '推送通道已断开，正在重连' : 'CoRead 本机服务运行中')
}

function setBackendAlive(alive) {
  const was = _backendAlive
  _backendAlive = alive
  if (alive && !was) globalThis.CoreadUsage?.refresh()
  // 状态**变化**才记（每 5 秒刷一条日志会把 debug.jsonl 冲爆）。
  // 为什么必须留痕：指示灯灰着的时候，"轮询不通"和"推送通道没连上"是两种完全不同的
  // 故障，而它们都表现成一个灰点（2026-10-20 用户报"接收端在跑、灯是灰的"，
  // 就是靠这行日志分清的）。
  if (was !== alive) postSidebarDebug({ stage: 'conn-state', alive, sse: _sseOpen })
  refreshDot()
  if (was !== alive) {
    if (!alive) {
      closeFreeConvList()
      closeBookPicker()
      closeDrawer()
      const dialog = document.getElementById('free-create-dialog')
      if (dialog?.open) dialog.close()
    }
    renderNoBookView()
    // 离线时可能切过标签页，代读所属对话也只有连上后才能查到。首次在线由启动流程处理。
    if (alive && was === false) {
      if (_freeMode) void loadFreeConversations().then(syncIntro)
      void refreshCurrentBook()
      maybeLoadBookHistory()
    }
  }
}

function setSseOpen(open) {
  if (open === _sseOpen) return
  _sseOpen = open
  postSidebarDebug({ stage: 'conn-state', alive: _backendAlive, sse: _sseOpen })
  refreshDot()
}

async function pingOnce() {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 2000)   // 卡住的请求也要有个头，否则轮询会堆积
  try {
    const r = await fetch(RECEIVER + '/ping', { signal: ctl.signal, cache: 'no-store' })
    let info
    try { info = await r.json() } catch {}
    _replyAnnotationsSupported = r.ok && info?.replyAnnotationsVersion === 2
    _onwardSupported = r.ok && info?.onwardReadingVersion === 1
    _guidedReadingSupported = r.ok && info?.guidedReadingVersion === 1
    _videoRecommendationSupported = r.ok && info?.videoRecommendationVersion === 1
    _bookFinderSupported = r.ok && Number(info?.bookFinderVersion) >= 3
    _noteReadingSupported = r.ok && info?.noteReadingVersion === 1
    setBackendAlive(r.ok)
  } catch {
    setBackendAlive(false)
  } finally {
    clearTimeout(timer)
  }
}

function startPingLoop() {
  renderNoBookView()                             // 首轮结果回来前先画出连接提示，别让整个侧栏只剩顶栏
  refreshDot()
  pingOnce()                                     // 立刻探一次，别让灯先灰 5 秒
  if (_pingTimer) clearInterval(_pingTimer)
  _pingTimer = setInterval(pingOnce, 5000)
}

// AI-004：智能滚动。用户已滚回上方阅读时不强制拉到底部；仅在接近底部时跟随新内容。
function maybeAutoScroll(el) {
  const dist = el.scrollHeight - el.scrollTop - el.clientHeight
  if (dist < 80) el.scrollTop = el.scrollHeight
}

// ── 引用划线数据 ──────────────────────────────────────────────────────────
const RECENT_ANNS = []
// 本地工作列表上限。一本书正常最多几千条引用（隔离机制下面板一次只显示当前书的），
// 5000 留足余量；全量存档在 receiver 的 annotations.jsonl，本地列表只是工作缓存。
const MAX_RECENT = 5000
let selectedAnn = null
// 待渲染的「引用回复」队列（FIFO）。每条引用提交 push 一项，最终完整记录到达时
// shift 队首配对渲染。SSE 事件严格有序（agent 按 chat_input 顺序处理并流式输出），
// 所以最终记录与提交按序配对——用队列取代原单个 _pendingRef，解决「前一条引用
// 回复未结束时又发一条」导致串槽/丢回复的问题（AI-006）。
let _pendingRefs = []
let _refNumCounter = 0   // 引用序号计数器
let _selectionStateRestored = false  // 是否已从存储恢复过选中状态（含显式取消）
let _pendingSelectRef = null  // 划线共读"设为当前引用"的待选标记（来自 content.js storage）
let _pendingRefSearch = null  // AI-011：划线内容"引用栏搜索"的待搜词（来自 content.js storage）

// 当前阅读的书籍（AI-001 隔离）：由 content.js 广播 / 侧栏主动查询获得。
// 切书后只显示当前书的引用与对话，其他书的上下文隐藏不删除。
let _currentBook = null  // { base, bookTitle }
// 手动返回只在这次标签页停留期间生效；重新激活标签页才恢复跟随。
let _conversationExited = false
/**
 * 阅读器此刻**明确**报着一本真书吗（2026-11）。
 *
 * 用途：清空"当前书"之前的最后一道防线——**挡住那些"猜出来的清空"**（消息往返失败、
 * 页面还没起来之类）。与 `_currentBook` 的区别：这个是"阅读器说的"，
 * 那个是"侧栏当前认定的"，两者可能因为时序而不一致。
 *
 * ⚠️ 它**不等于**"用户在看这本书"（2026-11 二次改版，2026-10-27 补充）：阅读器标签页
 * 开着、但用户切到了**微读书架 / 别的阅读源**时，清空仍然是对的（与微信读书那本书
 * 表现一致）。所以由"活动标签页身份"得出的清空会带 `authoritative` 绕过这道防线，
 * 见 applyBookContext。但切到**跟阅读无关的网页**时不再清空：2026-10-27 起改为显示
 * "最后那个阅读器标签页"的对话（见 refreshCurrentBook 的 lastReader 分支）。
 */
let _readerReportsBook = false
// 上面那个事实是"什么时候知道的"（2026-11）。日志里带上它，
// 才能一眼分清"阅读器刚说过有书"和"是很久以前说的、中间可能已经关掉了"。
let _readerReportsBookAt = 0
// 手动选书（2026-10）：读书模式未检测到阅读书籍时，从「已读过的书籍」里手动选择
// 一本书查看它的历史记录——已读完的书在微信读书外没有聊天记录入口，这是查看/
// 继续讨论的兜底。有效上下文优先级：自由模式 > 手动选书 > 实时检测到的书；
// 检测到真实阅读上下文后自动退出手动选书，恢复跟随。持久化在 storage（manualBook）。
let _manualBook = null  // { base, bookTitle }
// 消息书签（AI-001）：流式回复归属的书。annotation / user-popup / 书绑定聊天设置它，
// 之后的 assistant 流式气泡继承，用于按书过滤消息区。
let _thinkingBook = ''

let _toastTimer = 0
// 最近的微信读书上下文（{ base, bookTitle }）：退出自由模式时恢复用（页面广播 / 面板打开时记录）
let _lastWereadContext = null
// 文本附件（上传后读取进本次讨论，不落盘保存原文件、不建已上传列表）：读到的文件正文暂存这里
let _pendingAttachment = null  // { fileName, text } | null

// 消息字号（AI-002）
const FONT_SIZE_MIN = 11
const FONT_SIZE_MAX = 18
let _fontSize = 13

// 引用身份比较：bookId 带会变的 k 会话后缀（同一本书每次打开 reader 后缀都不同），
// 必须用 baseBookId 归一化后再比较，否则同一引用会因后缀不同而重复堆积。
function sameRef(a, b) {
  return !!(a && b && baseBookId(a.bookId) === baseBookId(b.bookId) && a.selectedText === b.selectedText)
}

// 精确引用匹配（AI-007）：优先按 bookmarkId / 章节位置区分同文本的多条引用，
// 都缺失才退回「书 + 原文」。删除 / 划线移除时用它，避免同文本引用连坐删除。
function refMatches(a, b) {
  if (!a || !b) return false
  if (a.bookmarkId && b.bookmarkId) return String(a.bookmarkId) === String(b.bookmarkId)
  const aPos = Number(a.chapterUidInt) > 0 && a.bookmarkRange
  const bPos = Number(b.chapterUidInt) > 0 && b.bookmarkRange
  if (aPos && bPos) {
    return baseBookId(a.bookId) === baseBookId(b.bookId) &&
      Number(a.chapterUidInt) === Number(b.chapterUidInt) &&
      String(a.bookmarkRange) === String(b.bookmarkRange)
  }
  return sameRef(a, b)
}

// 从本地列表移除满足条件的引用；若移除的是当前选中的引用，一并清空选中态并清除
// 待选标记（AI-018）。划线删除（annotation-removed）、删除引用、/history 对账清理
// 共用此入口——保证"列表里没了，选中态也没了"，避免卡片继续显示已删除引用 /
// 已删划线的陈旧内容（此前 annotation-removed 与对账清理只 splice 不碰 selectedAnn，
// 卡片会把已删除引用的内容一直显示到面板重开）。
function removeAnns(pred) {
  let selectedRemoved = false
  for (let i = RECENT_ANNS.length - 1; i >= 0; i--) {
    const a = RECENT_ANNS[i]
    if (!pred(a)) continue
    if (selectedAnn && refMatches(selectedAnn, a)) selectedRemoved = true
    RECENT_ANNS.splice(i, 1)
  }
  if (selectedRemoved) {
    selectedAnn = null
    clearPendingSelect()
  }
}

// ── 持久化 ────────────────────────────────────────────────────────────────
// refs 大数组防抖写：划线狂点不落盘，安静 800ms 写一次，pagehide 兜底冲掉，
// 避免每次划线都全量重写整个列表（MAX_RECENT=5000 量级序列化毫秒级）。
// 关键小状态（选中引用、序号计数）仍由 saveState 立即写，防面板随时关闭丢失。
let _refsSaveTimer = 0
function serializeRefs() {
  return RECENT_ANNS.map(a => ({
    bookId: a.bookId, bookTitle: a.bookTitle, chapter: a.chapter,
    chapterUid: a.chapterUid, chapterUidInt: a.chapterUidInt || 0,
    bookmarkRange: a.bookmarkRange || '', bookmarkId: a.bookmarkId || '',
    sourceUrl: a.sourceUrl || '',
    selectedText: a.selectedText,
    // 译文（2026-11）：不写进这里，面板重开后引用卡就变回原文显示 ——
    // "刚设完是译文、重开一次成原文"正是这一处会漏的。
    ...(a.translation ? { translation: a.translation } : {}),
    refNum: a.refNum
  }))
}
function flushRefsSave() {
  clearTimeout(_refsSaveTimer)
  try { chrome.storage.local.set({ refs: serializeRefs() }) } catch {}
}
function scheduleRefsSave() {
  clearTimeout(_refsSaveTimer)
  _refsSaveTimer = setTimeout(flushRefsSave, 800)
}
window.addEventListener('pagehide', flushRefsSave)

function saveState() {
  if (_readingEmbedContext) return
  try {
    chrome.storage.local.set({
      refNumCounter: _refNumCounter,
      selectedRef: selectedAnn ? {
        bookId: selectedAnn.bookId, bookTitle: selectedAnn.bookTitle,
        chapter: selectedAnn.chapter, chapterUid: selectedAnn.chapterUid,
        chapterUidInt: selectedAnn.chapterUidInt || 0,
        bookmarkRange: selectedAnn.bookmarkRange || '', bookmarkId: selectedAnn.bookmarkId || '',
        sourceUrl: selectedAnn.sourceUrl || '',
        selectedText: selectedAnn.selectedText,
        // 译文（2026-11）：同上——选中的那条也要带着，否则重开后卡片又显示原文
        ...(selectedAnn.translation ? { translation: selectedAnn.translation } : {}),
        refNum: selectedAnn.refNum
      } : null,
      // 2026-10：手动选书持久化——面板重开后保持上次手动查看的书；
      // refreshCurrentBook 启动时会检测真实阅读上下文，检测到书则自动退出
      manualBook: _manualBook ? { base: _manualBook.base, bookTitle: _manualBook.bookTitle } : null
    })
  } catch {}
  saveFreeState()  // 当前自由对话（多对话，2026-11）
  scheduleRefsSave()
}

async function loadState() {
  try {
    const data = await chrome.storage.local.get(['refs', 'refNumCounter', 'selectedRef', 'pendingSelectRef', 'fontSize', 'manualBook', 'freeConvKey'])
    // 恢复自由模式上次所在的对话（2026-11 多对话）：清单拉到后 loadFreeConversations
    // 会校正失效的 key（对话已被归档/删除 → 落到最近活跃的一场）
    if (isFreeConvKey(data.freeConvKey) && data.freeConvKey !== FREE_KEY && !isIncognitoFreeKey(data.freeConvKey)) _freeKey = data.freeConvKey
    // 恢复用户设定的消息字号（AI-002）
    if (data.fontSize) { _fontSize = data.fontSize; applyFontSize() }
    if (data.refs?.length) {
      _refNumCounter = data.refNumCounter || 0
      for (const r of data.refs) {
        RECENT_ANNS.push({ ...r })
        if (RECENT_ANNS.length > MAX_RECENT) RECENT_ANNS.shift()
      }
    }
    // selectedRef 显式为 null 表示用户取消过引用，恢复后保持"未选中"，
    // 历史回放时不再自动重新选中。仅当从未保存过选中状态（首次启动）
    // 时才允许在加载历史后自动选中最新一条。
    if (data.selectedRef !== undefined) {
      _selectionStateRestored = true
      selectedAnn = data.selectedRef
        ? (RECENT_ANNS.find(a => sameRef(a, data.selectedRef)) || null)
        : null
    }
    // 划线共读"设为当前引用"的待选标记：只读入内存，先不从 storage 删除——
    // 若本次未能成功应用（/history 失败或标注尚未入库），保留在 storage，
    // 下次面板加载时重试；只有成功应用或被更新的显式选择取代时才清除。
    if (data.pendingSelectRef) {
      _pendingSelectRef = data.pendingSelectRef
    }
    // AI-011：划线内容"引用栏搜索"的待搜词（content.js 工具栏按钮写入）。
    // 应用后即清除（见 applyPendingRefSearch），不长期驻留。
    if (data.pendingRefSearch) {
      _pendingRefSearch = data.pendingRefSearch
    }
    // 2026-10：手动选书恢复——启动时先恢复，refreshCurrentBook 检测到真实阅读
    // 上下文会自动退出手动选书（见 applyBookContext）
    if (data.manualBook && typeof data.manualBook.base === 'string') {
      _manualBook = { base: data.manualBook.base, bookTitle: String(data.manualBook.bookTitle || '').trim() }
    }
    // 恢复的选中引用必须属于当前上下文：启动时上下文可能先被阅读器推上来了，
    // 旧书的 selectedRef 不能直接带进来（否则新书里会显示另一本书的"当前引用"）。
    if (selectedAnn) {
      const effBase = effectiveBookBase()
      if (effBase && baseBookId(selectedAnn.bookId) !== effBase) selectedAnn = null
    }
  } catch {}
  if (_readingEmbedContext) {
    _freeMode = isFreeConvKey(_readingEmbedContext.base)
    if (_freeMode) _freeKey = _readingEmbedContext.base
    _currentBook = { ..._readingEmbedContext }
    selectedAnn = null
    _selectionStateRestored = true
  }
}

// 清除"设为当前引用"的待选标记：意图被成功应用（applySetRef/applyPendingSelect）
// 或用户做出更新的显式选择（抽屉选中、取消）时调用，避免残留待办在下次加载时
// 把旧引用强制选中。
function clearPendingSelect() {
  _pendingSelectRef = null
  try { chrome.storage.local.remove('pendingSelectRef') } catch {}
}

// 应用"设为当前引用"的待选标记：在引用列表里找到该标注并选中
function applyPendingSelect() {
  if (!_pendingSelectRef) return
  const ref = _pendingSelectRef
  // AI-001：当前书（有效上下文，含手动选书）的待选引用才强制选中；其他书的等切回该书再处理
  const effBase = effectiveBookBase()
  if (effBase && baseBookId(ref.bookId) !== effBase) return
  const found = RECENT_ANNS.find(a => sameRef(a, ref))
  if (found) {
    // 待选引用带整数 chapterUid 时补进列表条目（旧数据可能缺失）
    if (!found.chapterUidInt && ref.chapterUidInt) { found.chapterUidInt = ref.chapterUidInt; saveState() }
    selectedAnn = found
    clearPendingSelect()
    saveState()
    renderRefUI()
  }
  // 未找到：保留 _pendingSelectRef 与 storage 中的待选标记，等后续
  // applySetRef（annotation-select SSE / 直连消息）或下次面板加载再试。
}

// AI-011：应用"划线内容 → 引用栏搜索"的待搜词（来自 content.js 工具栏按钮）。
// 打开引用抽屉并填入搜索词，然后清除待搜词，避免面板每次加载都重复弹抽屉。
async function applyPendingRefSearch() {
  if (!_pendingRefSearch) return
  const q = _pendingRefSearch.query || ''
  _pendingRefSearch = null
  try { await chrome.storage.local.remove('pendingRefSearch') } catch {}
  if (q) await openDrawerWithSearch(q)
}

// 把一条标注设为"当前引用"（划线共读）：加入引用列表并强制选中，不发送任何提问。
// 触发来源：receiver 的 annotation-select SSE 事件，或 content.js 的直接消息（coreadSetRefApply）。
function applySetRef(ann) {
  if (!ann || !ann.selectedText) return
  // 不在这里自动选中：addRecentAnn 的默认选中只对"当前书"生效，避免混入旧书
  addRecentAnn(ann, { select: false })
  // AI-001：当前书（有效上下文，含手动选书）之外的引用不强制选中（加入列表即可），
  // 避免聊天误绑定旧书；也**不要清掉当前书已有的选中引用**。
  const effBase = effectiveBookBase()
  if (!effBase || baseBookId(ann.bookId) !== effBase) {
    saveState()
    renderRefUI()
    return
  }
  selectedAnn = ann
  saveState()
  renderRefUI()
  // 已实时应用，清除待选标记（含内存态），避免下次加载重复强制选中
  clearPendingSelect()
}

// 划线共读的直接消息通道（来自 content.js）：即使 receiver 未重启（没有 annotation-select SSE），
// 侧栏已打开时也能实时把该标注设为当前引用。
// 2026-11 起 content.js 真的会发它（画一条微信读书划线时）：面板关着时这条消息没有收件人
// （静默失败），靠的是同一个动作里写下的 pendingSelectRef 待选标记——见 content.js 的
// syncBookmarkRef 与下面的 applyPendingSelect。
//
// ⚠️ 参数列表必须带 `sendResponse`：里面有分支要**同步回答**（侧栏探针），
// 漏了就报 `sendResponse is not defined`——自检报告里当场现形（2026-11）。
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.action === 'readerDeleteReference' && !_readingEmbedContext) {
    deleteRefFromNotes(msg.ref).then(ok => sendResponse({ ok }), () => sendResponse({ ok: false }))
    return true
  }
  if (_readingEmbedContext && msg?.action !== 'coreadSidebarProbe') return
  if (msg?.action === 'coreadSidebarProbe') {
    // 自检问侧栏的真实状态（2026-11）。为什么要这个口子：
    // 用户连报几轮"还是不行"，而我只能从日志反推"他点的是哪个按钮、抽屉里到底有没有东西"。
    // 有了它，自检可以直接问侧栏要一份**可读的事实**，不用猜。
    //
    // 注意是**同步回答**（sendResponse 立刻回，不返回 true 等异步）：
    // 它只读内存里的几个变量，没有异步成分。
    try {
      sendResponse(sidebarProbe())
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) })
    }
    return
  }
  /**
   * 自检要能"**真的点一下**"（2026-11 用户质问："为什么不能用插件内的来试试看"）。
   *
   * ── 为什么必须加这条通道 ────────────────────────────────────────────────────
   * 上面那条 `coreadSidebarProbe` 只能**问**状态，点不了任何东西。而用户报的
   * "点切换引用之后底层界面跳回选书界面"——问的时候一切正常，**点下去**才出事。
   * 于是自检一直是绿的，用户那边一直是坏的。
   *
   * 为什么不能让自检页自己去点：`chrome.scripting` / `tabs.sendMessage` 只能注入**网页**，
   * 侧栏是扩展自己的页面，浏览器**没有**任何 API 能从外面往里注入脚本。
   * 所以"点一下会怎样"只能在侧栏内部发生：这里列一张**动作表**，自检报动作名，
   * 侧栏真的去 `.click()` 那个真按钮——走的是用户点它时**完全同一条**代码路径。
   *
   * ⚠️ 只认表里的名字，**不接受代码字符串**：MV3 的 CSP 是 `script-src 'self'`，
   * `eval` / `new Function` 会被浏览器当场拒绝（踩过，见 selfcheck.js 里 readerOp 的注释）。
   */
  if (msg?.action === 'coreadSelfcheckOp') {
    /** 用户眼睛能看到的那几件事：当前书、无书视图露没露、抽屉开着没、引用卡上是什么 */
    const sideState = () => {
      const nbView = document.getElementById('no-book-view')
      return {
      book: effectiveBookBase(),
      picker: !!document.getElementById('book-picker')?.classList?.contains('on'),
      drawer: !!document.getElementById('ref-drawer')?.classList?.contains('on'),
      ref: String((document.getElementById('rc-text') || {}).textContent || ''),
      drawerItems: document.querySelectorAll('#drawer-list .drawer-item').length,
      // 「回到选书界面」的**准确**判据（2026-11 自检实测订正）：
      // 原先我用的是书单浮层 `#book-picker`，而用户看到的那一跳其实是**无书视图**
      //（`#no-book-view`：内联已读书籍列表 + 底部那格换成 PDF 入口条）。
      // 判据挂错元素 = 真出事时它还是绿的（实测：book 已经变空，picker 却是 false）。
      noBook: !!nbView && nbView.hidden === false,
      readerHasBook: _readerReportsBook,
      }
    }
    const selfcheckOps = {
      state: sideState,
      /** 用户点「切换引用 ▸」：就是那个按钮、就是那个处理器（openDrawer + 快照） */
      clickSwitchRef() {
        const b = document.getElementById('rc-switch-btn')
        if (!b) return { ok: false, error: '#rc-switch-btn 不在（界面改过？）' }
        b.click()
        return { ok: true, clicked: 'rc-switch-btn' }
      },
      /** 用户点抽屉里的第 N 条引用：走它自己的 click 处理器（pickReference + 关抽屉） */
      clickDrawerItem(arg) {
        const i = Number(arg) || 0
        const items = document.querySelectorAll('#drawer-list .drawer-item')
        if (!items[i]) return { ok: false, error: '抽屉里没有第 ' + i + ' 条（当前 ' + items.length + ' 条）' }
        // 报回去的是**引用原文**（`.di-text` 里那一句），不是整个条目的文字——
        // 条目里还带章节/书名等附注，拿它去比对引用卡会永远对不上。
        const text = String((items[i].querySelector('.di-text') || {}).textContent || '')
        items[i].click()
        return { ok: true, clicked: i, text: text }
      },
      closeRefDrawer() {
        closeDrawer()
        return { ok: true }
      },
    }
    const fn = selfcheckOps[String(msg.op || '')]
    if (!fn) {
      sendResponse({ ok: false, error: '未知动作：' + String(msg.op) + '（可用：' + Object.keys(selfcheckOps).join('/') + '）' })
      return
    }
    try {
      const r = fn(msg.arg)
      sendResponse(Object.assign({ ok: true }, r && typeof r === 'object' ? r : { value: r }))
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) })
    }
    return
  }
  if (msg?.action === 'coreadSetRefApply' && msg.ref) {
    const r = msg.ref
    // 带上划线定位字段（bookmarkRange / bookmarkId）：与 receiver 的 annotation-sync
    // 事件同形，删除引用时才认得出"是这条划线的引用"（否则同文本的多条会连坐）
    applySetRef({ bookId: r.bookId, bookTitle: r.bookTitle, chapter: r.chapter || '',
      chapterUid: r.chapterUid || '', chapterUidInt: r.chapterUidInt || 0, selectedText: r.selectedText,
      bookmarkRange: r.bookmarkRange || '', bookmarkId: r.bookmarkId || '',
      sourceUrl: r.sourceUrl || '' })
  }
  // AI-021 网页阅读源：读者在网页上手动建书/绑定页面后，把该书设为手动查看的书
  //（绑定是用户主动动作，非自动跟随；退出自由模式限制同 coreadBookContext）
  if (msg?.action === 'coreadManualBook') {
    if (_freeMode) return
    const base = String(msg.bookId || '')
    if (!/^[A-Za-z0-9_]{12,}$/.test(base)) return
    const title = String(msg.bookTitle || '').trim()
    _manualBook = { base: base, bookTitle: title }
    saveState()
    applyBookContext({ bookId: base, bookTitle: title })
  }
  // AI-011：划线内容 → 引用栏搜索（来自 content.js 工具栏按钮，侧栏已打开时的实时通道）。
  // 同时清掉 storage 待搜词，避免面板后续加载再重复开一次抽屉。
  if (msg?.action === 'coreadOpenRefSearch') {
    _pendingRefSearch = null
    try { chrome.storage.local.remove('pendingRefSearch') } catch {}
    openDrawerWithSearch(msg.query || '')
  }
  if (msg?.action === 'coreadOpenGuidedReading') {
    receiveReadingSelection(msg.request)
    sendResponse({ prepared: true })
  }
  // 视频页右下角那颗胶囊被点（2026-12）：把面板摆到「视频」页签并去取字幕。
  // 胶囊只管"叫醒侧栏"（开面板由 service worker 做，那条必须带用户手势），
  // 摆位置/取字幕是侧栏自己的活。
  if (msg?.action === 'coreadFeedChanged' && sender?.tab?.active) {
    refreshCurrentBook()
    refreshVideoEntry()
  }
  if (msg?.action === 'coreadVideoEntry') {
    _nbTabPinned = false      // 用户主动来要视频入口，之前手动点过页签也不再挡
    if (_nbTab !== 'video') setNbTab('video', { auto: true })
    refreshVideoEntry()
    sendResponse({ ok: true })
  }
  // AI-001：content.js 广播当前阅读书籍（切书 = 页面导航，content.js 重载即广播）。
  if (msg?.action === 'coreadBookContext') {
    // 自由模式期间忽略书页广播：测试上下文不被切书/页面导航打断，退出自由模式时恢复
    if (_freeMode) return
    if (typeof msg.bookId === 'string') {
      _lastWereadContext = { base: baseBookId(msg.bookId), bookTitle: String(msg.bookTitle || '').trim() }
    }
    applyWereadBroadcast(msg, sender)
  }
})

// 解析用户消息中的 [引用] 标记，提取引用信息。
// ⚠️ 走 splitQuotedQuestion，**不要**自己写正则：引用块可能是多行（译文一换行就会），
// 而正文里那个换行会提前结束引用块 —— 单行正则在这里会截出半句、进而配错引用。
function parseRefFromContent(content) {
  const q = splitQuotedQuestion(content)
  return q ? { bookTitle: q.book, chapter: q.chapter, selectedText: q.quote } : null
}

/**
 * 拆一条「带引用的提问」的 content：`[引用]《书名》章节` + `> "划线原文"` + 空行 + 提问正文。
 *
 * 为什么要拆：库里 user 消息对引用提问是**带前缀的**（写入侧见 submit 里的 body.content），
 * 而气泡以前只喂正文（本地回显就是正文），于是同一条提问有两种长相——刚发出去是干净的
 * 提问，重开面板后从历史回放却会连着 `[引用]《书名》…` 和 `> "原文"` 一起显示在绿气泡里。
 * 现在发送与回放**喂同一份文本**（见 submit 的 bubbleText），气泡把这段前缀渲染成
 * **上方横幅**（与回答气泡的 .ref-quote-preview 同一套视觉），正文另起一块。
 *
 * 返回 null = 不是引用提问（自由提问 / 斜杠命令 / 附件开头的消息），气泡照旧整段纯文本。
 * 注意**只在开头认**：附件消息是 `[附件]《…》…\n\n[引用]…`，前缀不在行首就整段照旧，
 * 免得把附件正文也误当引用块啃掉。
 */
function splitQuotedQuestion(content) {
  const s = String(content || '')
  const m = s.match(/^\[引用\]《([^》]*)》([^\n]*)\n/)
  if (!m) return null
  const lines = s.slice(m[0].length).split('\n')
  const quotes = []
  let i = 0
  for (; i < lines.length; i++) {
    const t = lines[i].trim()
    if (t.startsWith('>')) { quotes.push(t.replace(/^>\s?/, '').replace(/^"|"$/g, '')); continue }
    if (!t) { if (quotes.length) i++; break }   // 空行 = 引用块到此为止
    break
  }
  if (!quotes.length) return null
  return {
    book: (m[1] || '').trim(),
    chapter: (m[2] || '').trim(),
    quote: quotes.join('\n'),
    body: lines.slice(i).join('\n').replace(/^\n+/, '').replace(/\s+$/, ''),
  }
}

/**
 * 一个引用标记成什么文本：**扩展把译文设成的引用显示译文**（2026-11 用户定调）。
 *
 * 为什么要有这一层：PDF 场景下原文是外文、用户读的是译文，所以引用卡与对话里那条
 * 引用横幅都该显示译文；但原文仍是这条引用的**身份**（判重、删除匹配、跳回原文全用它，
 * 见 sameRef / refMatches），一个字都不能动。有译文用译文，没有就回落原文 ——
 * 微信读书的划线、以及没翻译过的段落都走回落，长相与改动前完全一致。
 */
function refDisplayText(a) {
  if (!a) return ''
  return String(a.translation || '').trim() || String(a.selectedText || '')
}

// 引用横幅里最多显示多少字：与回答气泡的引用条同一个 80 字口径（超出打省略号），
// 全文放 title —— 提问气泡的横幅是"这条提问引了哪段"，不是给人读原文的地方。
const QUOTE_BANNER_MAX = 80

/**
 * 把一条提问拼成 `[引用]《书名》章节` + `> "引用块"` + 空行 + 正文。
 * 引用块可多行：每行都带 `>`，因为正文里的换行会**提前结束**引用块（见 splitQuotedQuestion）。
 */
function buildQuotedQuestion(book, chapter, quoteText, body) {
  const quoted = String(quoteText || '').split('\n')
    .map((line) => '> "' + line + '"')
    .join('\n')
  return `[引用]《${book || ''}》${chapter || ''}\n${quoted}\n\n${body || ''}`
}

/**
 * 一条提问该显示成什么文本：能凑出 `[引用]《书名》章节` + `> "原文"` 的形态就凑出来，
 * 再由 splitQuotedQuestion 拆成"上方横幅 + 正文"。
 *
 * 为什么要有这一层：**两种提问在数据里的长相不一样**——
 *   · 侧栏提交：content 自带前缀（`[引用]…\n> "…"\n\n提问`，写入侧见 submit）；
 *   · 共读弹窗提交：content 只有提问，引用另存 selectedText 字段（receiver 的 /chat 落库）。
 * 后者若不在这里拼回来，同一条"带引用的提问"就会有两种下场：实时气泡靠 selectedText 画出
 * 引用行、重开面板后从历史回放却**连引用一起不见了**（历史回放只喂 content）。
 *
 * ⚠️ 2026-11：`msg.translation` 有值时横幅显示**译文**（见 refDisplayText）。
 * 历史消息落库的 content 里存的是当时的引用块（老消息里是原文），所以回放时用
 * `/history` 带回来的 translation 把那一块**重建**一遍 —— 不重建的话，同一条提问
 * "刚发出去显示译文、重开面板后变回原文"，又是一处"两种长相"。
 * 认不出是哪条引用时原样返回，绝不猜。
 */
function quotedQuestionText(msg) {
  const c = String((msg && msg.content) || '')
  const display = String((msg && msg.translation) || '').trim()
  if (/^\[引用\]/.test(c)) {
    if (!display) return c
    const q = splitQuotedQuestion(c)
    if (!q) return c
    return buildQuotedQuestion(q.book, q.chapter, display, q.body)
  }
  const sel = String((msg && msg.selectedText) || '')
  if (!sel) return c
  // PDF 那条路：selectedText 是原文（引用身份），translation 是用户读到的那半边
  return buildQuotedQuestion((msg && msg.bookTitle) || '', (msg && msg.chapter) || '',
    display || sel, c)
}

/** 带引用的提问气泡的 HTML：上方横幅（引用文本）+ 正文。
 *  横幅**只是横幅**：不出回答气泡那根竖排书名条（2026-11 用户定调"竖着的不要"）；
 *  书名与章节**也不显示在横幅上**（同日用户定调）——横幅就照回答气泡那条的样子，
 *  只有引用文本。悬停提示同理只放引用全文（横幅截断时能看到全的）。
 *  书名/章节仍在解析结果里（`q.book`/`q.chapter` 用于点击横幅时选回那条引用），
 *  只是不上屏。
 *
 *  `q.quote` 走的是 refDisplayText：PDF 那条引用带译文时这里显示**译文**，
 *  原文进 title —— 气泡是给人读的，而用户读得懂的是译文。 */
function userQuoteBubbleHTML(q) {
  const full = q.quote
  const shown = full.length > QUOTE_BANNER_MAX ? full.slice(0, QUOTE_BANNER_MAX) + '…' : full
  return (
    '<div class="bubble">' +
      // title 走 escAttr：原文里可能有半角引号（译文常见），esc 不转义 `"`，直接拼会把属性提前闭合
      '<div class="uq-quote" title="' + escAttr(full) + '">' +
        '<span class="uqq-text">"' + esc(shown) + '"</span>' +
      '</div>' +
      '<div class="uq-body">' + esc(q.body) + '</div>' +
    '</div>'
  )
}

/**
 * 把一条提问的文本渲染进气泡：拆得出引用 → 上方横幅 + 正文；拆不出 → 整段纯文本。
 * 横幅可点（与回答气泡的引用条同一个动作：把这条引用设回"当前引用"）。
 * 侧栏提交的提问、共读弹窗来的提问、历史回放三条路都走它——三种入口一种长相。
 */
function renderQuoteBubble(el, content) {
  const q = splitQuotedQuestion(content)
  if (!q) {
    el.innerHTML = `<div class="bubble">${esc(content)}</div>`
    return false
  }
  el.innerHTML = userQuoteBubbleHTML(q)
  const quoteEl = el.querySelector('.uq-quote')
  if (quoteEl) {
    quoteEl.addEventListener('click', () => selectRefByPending({
      bookTitle: q.book, chapter: q.chapter, selectedText: q.quote,
    }))
  }
  return true
}

function addRecentAnn(ann, opts = {}) {
  const dupIdx = RECENT_ANNS.findIndex(a => sameRef(a, ann))
  if (dupIdx !== -1) {
    // 已存在：保留原序号，只移到最前（避免重启回放时重新编号导致序号递增）
    const existing = RECENT_ANNS[dupIdx]
    RECENT_ANNS.splice(dupIdx, 1)
    ann.refNum = existing.refNum
    // 新对象缺划线定位字段时继承旧的：防止后续无 bookmarkId 的事件
    //（如 annotation-select / annotation）覆盖掉已同步的划线定位信息
    if (!ann.bookmarkRange && existing.bookmarkRange) ann.bookmarkRange = existing.bookmarkRange
    if (!ann.bookmarkId && existing.bookmarkId) ann.bookmarkId = existing.bookmarkId
    if (!ann.chapterUidInt && existing.chapterUidInt) ann.chapterUidInt = existing.chapterUidInt
  } else {
    _refNumCounter++
    ann.refNum = _refNumCounter
  }
  RECENT_ANNS.unshift(ann)
  if (RECENT_ANNS.length > MAX_RECENT) RECENT_ANNS.length = MAX_RECENT

  // 自动选中最新标注；历史回放（select:false）时跳过，避免覆盖已恢复/已取消的选中状态。
  // 只选当前书的：别的书的划线同步/弹窗提问进来时不能把当前引用抢走。
  const effBase = effectiveBookBase()
  if (opts.select !== false && effBase && baseBookId(ann.bookId) === effBase) {
    if (selectedAnn && sameRef(selectedAnn, ann)) {
      selectedAnn = ann
    } else if (!selectedAnn) {
      selectedAnn = ann
    }
  }
  saveState()
  renderRefUI()
}

/**
 * 书名比较（容错，2026-11）。
 *
 * 同一本书在数据里**可能有两种写法**：老数据把章节拼在书名里
 *（「大国大城：当代中国的统一、发展与平衡 1 欧洲正经历大考」），
 * 新数据从写入侧起只留干净书名（「大国大城：当代中国的统一、发展与平衡」）。
 *
 * 为什么必须容错：历史消息里的引用条、历史引用列表都还是老写法，而这两处
 *（findRefNum 找序号、selectRefByPending 点引用条切当前引用）以前是 `===` 比较——
 * 一旦一边干净一边带章节，就会**静默不匹配**：用户点引用条，界面上什么都不发生。
 * 两种写法之间恰好是"前缀"关系，用前缀判定既认得出同一本，又不会张冠李戴
 *（真正的身份另有 sameRef：bookId + 原文，这里只管显示与选中）。
 */
function titleMatches(a, b) {
  const x = String(a || '').trim()
  const y = String(b || '').trim()
  if (x === y) return true
  if (!x || !y) return false
  return x.indexOf(y) === 0 || y.indexOf(x) === 0
}

// 根据引用文本查找序号。
// ① 优先按 bookId + 原文：同一本书的显示书名可能换过来源（文件名 / PDF 元数据 / 老文件名），
//    只靠书名会把明明在列表里的引用认不出来，答案气泡就只能显示 #?。
// ② 没有 bookId 的老记录再退回书名比对。
function findRefNum(bookTitle, chapter, selectedText, bookId) {
  const want = String(selectedText || '')
  const base = baseBookId(bookId || '')
  const sameBook = (a) => !base || baseBookId(a.bookId || '') === base
  const bookMatches = (a) => {
    if (base) {
      const ab = baseBookId(a.bookId || '')
      if (ab) return ab === base
    }
    return titleMatches(a.bookTitle, bookTitle)
  }
  if (base) {
    for (const a of RECENT_ANNS) {
      if (sameBook(a) && a.selectedText === want) return a.refNum
    }
  }
  for (const a of RECENT_ANNS) {
    if (bookMatches(a) && a.selectedText === want) return a.refNum
  }
  for (const a of RECENT_ANNS) {
    if (!want) continue
    if (bookMatches(a) && (a.selectedText || '').includes(want.slice(0, 30))) return a.refNum
  }
  return ''
}

// 根据 pendingRef 信息选中对应的引用
function selectRefByPending(ref) {
  for (const a of RECENT_ANNS) {
    if (titleMatches(a.bookTitle, ref.bookTitle) && sameRef(a, ref)) {
      selectedAnn = a
      clearPendingSelect()  // 用户显式选择取代残留待办
      saveState()
      renderRefUI()
      return
    }
  }
  for (const a of RECENT_ANNS) {
    if (titleMatches(a.bookTitle, ref.bookTitle) && ref.selectedText &&
        (a.selectedText || '').includes(ref.selectedText.slice(0, 30))) {
      selectedAnn = a
      clearPendingSelect()  // 用户显式选择取代残留待办
      saveState()
      renderRefUI()
      return
    }
  }
}

// ── 当前引用卡片 ──────────────────────────────────────────────────────────
// 主体显示什么：refDisplayText —— 带译文的引用（PDF 翻译那条路）显示译文，
// 其余照旧显示原文。原文**不藏起来**：卡片里有"原文"一栏可展开（见 renderCurrentRef），
// 点「📍」跳回原文也永远按原文定位（引用身份始终是原文）。
//
// AI-018：折叠态缩略概览 = 书名 + 引用前文。选中引用时填充，空态/无选中时清空，
// 折叠时（.collapsed 且非 .empty）CSS 显示它——切换引用后折叠态也能直接看清当前引用。
function renderCollapsedPreview() {
  const pv = document.getElementById('rc-preview')
  if (!pv) return
  if (!selectedAnn) { pv.innerHTML = ''; return }
  const hasTr = !!String(selectedAnn.translation || '').trim()
  pv.innerHTML =
    `<div class="rcp-book">《${esc(selectedAnn.bookTitle || '')}》</div>` +
    `<div class="rcp-text"${hasTr ? ` title="${escAttr('原文：' + (selectedAnn.selectedText || ''))}"` : ''}>` +
    `${esc(refDisplayText(selectedAnn))}</div>`
}

function renderCurrentRef() {
  const card = document.getElementById('ref-current')

  // 自由模式隐藏「当前引用」窗体：测试上下文不显示任何引用卡片
  //（进入/退出自由模式都经 applyBookContext → renderCurrentRef 刷新）
  if (_freeMode) {
    card.classList.remove('on')
    return
  }

  // 无有效上下文（未检测到阅读书籍、未手动选书）：隐藏引用卡片，消息区由
  //「无书默认界面」接管——不再残留显示上一本书的选中引用（2026-10）
  const effBase = effectiveBookBase()
  if (!effBase) {
    card.classList.remove('on')
    return
  }
  // 兜底不变量：其他书的选中引用绝不在这本书里显示（换书/启动时序都靠各条写入路径防，
  // 这里再挡一道，任何路径漏清都不会把上一本书的引文挂到新书上）。
  if (selectedAnn && baseBookId(selectedAnn.bookId) !== effBase) {
    selectedAnn = null
    saveState()
  }

  // 没有标注时隐藏卡片
  if (RECENT_ANNS.length === 0) {
    card.classList.remove('on')
    return
  }

  card.classList.add('on')

  // 没有选中引用时，显示空状态：隐藏详情/操作区，仅保留表头和提示；
  // 「↩ 返回」例外：有跳转记录（可能刚跳过引用、未选中）时仍显示
  if (!selectedAnn) {
    card.classList.add('empty')
    document.getElementById('rc-jump-btn').style.display = 'none'
    document.getElementById('rc-del-btn').style.display = 'none'
    document.getElementById('rc-collapse-btn').style.display = 'none'
    document.getElementById('rc-deselect-btn').style.display = 'none'
    renderCollapsedPreview()  // 空态概览留空（CSS 也不显示）
    renderJumpBack()
    return
  }

  card.classList.remove('empty')
  document.getElementById('rc-jump-btn').style.display = ''
  document.getElementById('rc-del-btn').style.display = ''
  document.getElementById('rc-collapse-btn').style.display = ''
  document.getElementById('rc-deselect-btn').style.display = ''
  renderJumpBack()  // AI-006：有跳转记录才显示「↩ 返回」

  renderCollapsedPreview()
  renderCurrentRefBody(selectedAnn)
  document.getElementById('rc-book').textContent = selectedAnn.bookTitle || ''

  const chapter = selectedAnn.chapter || ''
  const len = (selectedAnn.selectedText || '').length
  document.getElementById('rc-meta').innerHTML =
    `${chapter ? `<span>章节：${esc(chapter)}</span>` : ''}<span>${len} 字</span>`
}

/**
 * 卡片正文：**主体是引用文本，译文优先**（见 refDisplayText）。
 *
 * 带译文时另起一栏「原文」——默认收起，点一下展开。
 * 为什么要留这一栏（而不是把原文彻底藏掉）：原文是这条引用的身份，
 * 用户核对"引的到底是哪一句"、以及把它跟书页对上时都要看它；
 * 但它不该跟译文抢主角位置（PDF 场景下用户根本读不懂它）。
 */
function renderCurrentRefBody(a) {
  const box = document.getElementById('rc-text')
  if (!box) return
  const original = String((a && a.selectedText) || '')
  const translation = String((a && a.translation) || '').trim()

  box.replaceChildren()
  const main = document.createElement('div')
  main.className = 'rc-main'
  main.textContent = refDisplayText(a)
  box.appendChild(main)

  if (!translation || !original) return   // 没有译文：就是原来的单块原文，一个字都不变

  const details = document.createElement('div')
  details.className = 'rc-orig'
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'rc-orig-toggle'
  btn.textContent = '原文 ▸'
  btn.title = '显示这条引用的原文（引用按原文定位、按原文判重）'
  const body = document.createElement('div')
  body.className = 'rc-orig-text'
  body.hidden = true
  body.textContent = original
  btn.addEventListener('click', () => {
    body.hidden = !body.hidden
    btn.textContent = body.hidden ? '原文 ▸' : '原文 ▾'
  })
  details.append(btn, body)
  box.appendChild(details)
}

// ── 引用列表抽屉 ──────────────────────────────────────────────────────────
let drawerSearchQuery = ''

// 引用在书里的位置排序键：章节号 + 章内偏移。
function refPosition(a) {
  const uid = Number(a.chapterUidInt) || 0
  const m = /^(\d+)/.exec(String(a.bookmarkRange || ''))
  const offset = m ? Number(m[1]) : -1
  return [uid, offset]
}
// 按书中位置倒序：位置最靠后的（最新章节 / 章内更靠后）排在最上面（AI-013）。
// 缺章节定位（uid=0）的引用沉底；同位置用 Array.prototype.sort 稳定序兜底。
function sortRefsByPositionDesc(list) {
  return list.slice().sort((a, b) => {
    const pa = refPosition(a), pb = refPosition(b)
    for (let i = 0; i < 2; i++) {
      if (pa[i] !== pb[i]) return pb[i] - pa[i]
    }
    return 0
  })
}

function filterAnns() {
  // AI-001：引用严格按有效上下文隔离。未读到书且未手动选书时不列任何引用，
  // 绝不回退成"全部"，否则抽屉会把多本书的引用混在一起（正是"没隔离"的根因）。
  // 手动选书（2026-10）时按选中的书隔离。
  const base = effectiveBookBase()
  if (!base) return []
  let list = RECENT_ANNS.filter(a => baseBookId(a.bookId) === base)
  // 检索两侧都剥掉不可见双向控制字符（见 esc 注释）：划线文本从书页抄来、搜索词从
  // 工具栏带过来，同一段文字两边可能一边带 RLM、一边不带，不归一化就会"明明有却搜不到"
  const q = stripInvisibleBidi(drawerSearchQuery).trim().toLowerCase()
  if (q) {
    list = list.filter(a => {
      return stripInvisibleBidi(a.bookTitle || '').toLowerCase().includes(q) ||
        stripInvisibleBidi(a.chapter || '').toLowerCase().includes(q) ||
        stripInvisibleBidi(a.selectedText || '').toLowerCase().includes(q)
    })
  }
  // AI-013：抽屉按书中位置倒序显示（只排序渲染副本，不影响 RECENT_ANNS 内部与选中逻辑）
  return sortRefsByPositionDesc(list)
}

// 搜索命中高亮：把文本按查询切分，命中的片段包 <mark>。分段后各自 esc，
// 避免先整体转义再套标签时把 &lt; 等实体的中间部分误当命中打坏。
// 两侧都先剥不可见双向控制字符（与 filterAnns 的检索口径一致，否则命中标不上）。
function hl(text, q) {
  const src = stripInvisibleBidi(text)
  const query = stripInvisibleBidi(q)
  if (!query) return esc(src)
  const safeQ = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(${safeQ})`, 'i')
  return src.split(re).map(p => {
    if (p && p.toLowerCase() === query.toLowerCase()) return `<mark>${esc(p)}</mark>`
    return esc(p)
  }).join('')
}

// 查询命中是否落在概览可见区（前30字 / 后20字）。
// 命中整段都在头 30 字或尾 20 字内 → 概览已可见；横跨省略号或被遮在中间 → 需展开。
function matchVisibleInPreview(text, q) {
  const src = stripInvisibleBidi(text)
  const len = src.length
  if (len <= 50) return true  // 概览即全文，必然可见
  const low = src.toLowerCase()
  const qi = stripInvisibleBidi(q).toLowerCase()
  const headEnd = 30
  const tailStart = len - 20
  let idx = low.indexOf(qi)
  while (idx !== -1) {
    const end = idx + qi.length
    if (end <= headEnd || idx >= tailStart) return true
    idx = low.indexOf(qi, idx + 1)
  }
  return false
}

/**
 * 侧栏的真实状态（供自检查询）。
 *
 * 这是"不要再猜"的落点：当前书认出来没、抽屉开着没、引用卡里现在是什么、卡上有哪些按钮
 * ——全部一次性读出来。这些都是本页面内存里的东西，回答没有异步成分。
 */
function sidebarProbe() {
  return {
    ok: true,
    drawerOpen: !!(document.getElementById('ref-drawer') || {}).classList
      && document.getElementById('ref-drawer').classList.contains('on'),
    bookBase: effectiveBookBase(),
    refText: String(((document.getElementById('rc-text') || {}).textContent) || '').slice(0, 40),
    // 抽屉里现在有几条引用（自检用它验"切换引用"这一步真的把东西摆出来了）
    drawerItems: document.querySelectorAll('#drawer-list .drawer-item').length,
    // 引用卡上那两个按钮的实际位置——"用户到底点了哪个"这个问题以后不必再靠日志反推
    refCardButtons: [...document.querySelectorAll('#ref-current button, .rc-head button')].map((b) => ({
      id: b.id, text: String(b.textContent || '').trim().slice(0, 12), title: String(b.title || '').slice(0, 20),
    })),
  }
}
window.__coreadSidebarProbe = sidebarProbe

/**
 * 把一条引用设为当前引用（抽屉里点一条、或"设为当前引用"那条链路都走它）。
 *
 * 为什么要把"选引用"抽出来：原来只有抽屉里那一条 DOM 处理器会这么干，
 * 于是别的地方想选一条只能**再写一遍**——而"再写一遍"的代价是两边会分叉
 * （一边清了待选标记、另一边忘了）。
 */
function pickReference(ann) {
  if (!ann) return false
  selectedAnn = ann
  clearPendingSelect()   // 用户显式选择取代残留待办
  saveState()
  renderRefUI()
  return true
}

function renderDrawer() {
  const list = document.getElementById('drawer-list')
  list.innerHTML = ''
  // AI-001：标题标注当前隔离范围——按有效上下文（实时检测 / 手动选书）列引用，
  // 未在读且未手动选书时提示先打开书（2026-10 手动选书也在这里）
  const titleEl = document.getElementById('drawer-title')
  const effBook = effectiveBook()
  if (titleEl) titleEl.textContent = !(effBook && effBook.bookTitle)
    ? '暂未关联书籍'
    // 视频代读的对话不是书：不加书名号（2026-12 文案体检）
    : isVideoConvKey(effBook.base)
      ? `引用 · ${effBook.bookTitle}`
      : `引用 · 《${effBook.bookTitle}》`

  const anns = filterAnns()

  if (anns.length === 0) {
    const hint = !effBook
      ? '未在读书籍页：请打开一本书，或从已读书籍中选择'
      : '无匹配引用'
    list.innerHTML = `<div style="text-align:center;color:#bbb;padding:20px;font-size:0.92em;">${hint}</div>`
    return
  }

  // 检索口径与 filterAnns 一致：两侧都剥不可见双向控制字符（否则高亮/自动展开会失灵）
  const q = stripInvisibleBidi(drawerSearchQuery).trim().toLowerCase()

  for (const ann of anns) {
    const isSel = sameRef(selectedAnn, ann)

    const raw = ann.selectedText || ''
    // 概览：前30字 + 省略号 + 后20字；50 字以内直接显示全文
    const exceeded = raw.length > 50
    const previewText = exceeded ? raw.slice(0, 30) + '…' + raw.slice(-20) : raw
    // 搜索时命中藏在省略号中间的文本 → 自动展开让命中可见（命中在概览里则保持折叠）
    const autoExpand = !!(q && exceeded && stripInvisibleBidi(raw).toLowerCase().includes(q) && !matchVisibleInPreview(raw, q))

    const item = document.createElement('div')
    item.className = 'drawer-item' + (isSel ? ' sel' : '') + (autoExpand ? ' expanded' : '')
    // 展开/折叠按钮放在正文下方：折叠时跟在概览后面，展开时跟在全文后面
    const toggleHtml = exceeded
      ? `<span class="di-toggle">${autoExpand ? '折叠 ▲' : '展开 ▼'}</span>`
      : ''  // 全文不足 50 字：概览即全文，无需展开按钮
    // 「章节：」标签跟着值走（2026-11）：chapter 为空时这一行留空，
    // **不留一句没下文的"章节："**。标签写在 hl() 外面，搜索命中只染章节名本身。
    const chapterHtml = ann.chapter ? `章节：${hl(ann.chapter.slice(0, 40), q)}` : ''
    item.innerHTML = `
      <div class="di-head">
        <span class="di-num">#${ann.refNum || '?'}</span>
        <span class="di-book">${hl(ann.bookTitle || '未知书籍', q)}</span>
      </div>
      <div class="di-chapter">${chapterHtml}</div>
      <div class="di-text">${hl(previewText, q)}</div>
      <div class="di-full">${hl(raw, q)}</div>
      ${toggleHtml}
      <div class="di-actions">
        <button class="di-jump-btn">📍 跳转</button>
        <button class="di-del-btn" title="删除这条引用">${ICON_TRASH}</button>
      </div>`

    /**
     * 整张卡片 = "选这条引用"的热区（2026-11 修用户报的"单击条目常常没反应"）。
     *
     * 原来只给 `.di-text` / `.di-full` 绑了处理器，而卡片上还有表头（#号 + 书名）、
     * 章节行、8px 内边距、按钮行左边的空白——那些地方点下去什么都不发生；可整卡都是
     * `cursor: pointer` + hover 绿框（sidebar.html 的 .drawer-item / :hover），
     * 看起来哪儿都能点。一条引用的卡片里"正文"通常只占三分之一高度，于是表现为
     * "时灵时不灵"，而不是"完全点不动"。
     *
     * 第二层原因（更隐蔽）：**按下与松开落在不同子元素上**时，click 的目标是两者的
     * 最近公共祖先（本文件 bindMaskClose 的注释里已经踩过同一个机制）——也就是这张
     * 卡片本身。手在正文上按下、松手时漂到上面那行章节，处理器挂在子元素上就接不到。
     *
     * 两件事挂在卡片上一起治掉；也顺带对上两处早有的约定：自检里的 `clickDrawerItem`
     * 直接 `items[i].click()`，注释写的就是"走它自己的 click 处理器（pickReference +
     * 关抽屉）"——那张卡上之前根本没有处理器，所以那条自检动作从来不可能生效。
     */
    item.addEventListener('click', (e) => {
      // 展开/折叠、📍跳转、🗑删除各有各的动作（按钮自带 stopPropagation，这里再兜一层，
      // 防止以后谁去掉那行 stopPropagation 就变成"删引用顺手把抽屉关了"）
      if (e.target.closest('button, .di-toggle')) return
      pickReference(ann)
      closeDrawer()
    })

    // 点击展开/折叠按钮
    item.querySelector('.di-toggle')?.addEventListener('click', (e) => {
      e.stopPropagation()
      const expanded = item.classList.contains('expanded')
      item.classList.toggle('expanded')
      item.querySelector('.di-toggle').textContent = expanded ? '展开 ▼' : '折叠 ▲'
    })

    // 点击跳转按钮：在微信读书打开引用所在章节。
    // 同时选中该引用并收起抽屉，让「当前引用」卡片显示它和「↩ 返回」按钮
    //（AI-006：否则跳转后卡片是空态，返回按钮不可见）
    item.querySelector('.di-jump-btn')?.addEventListener('click', (e) => {
      e.stopPropagation()
      selectedAnn = ann
      clearPendingSelect()
      saveState()
      closeDrawer()
      renderRefUI()
      jumpToAnnotation(ann)
    })

    // 点击删除按钮
    item.querySelector('.di-del-btn')?.addEventListener('click', (e) => {
      e.stopPropagation()
      deleteRef(ann)
    })

    list.appendChild(item)
  }
}

// AI-012：从 receiver 拉当前书的全部标注，合并进引用列表（缺的补上）。
// 根因：侧栏引用列表靠「面板加载时 loadHistory + 实时 SSE」维护，而 SSE 断点续传
// 缓冲有限（receiver 重启即清空），错过事件后列表会永久落后——书页画线却每次实时
// 读 /annotations 文件，于是出现「书上有线、抽屉里没有」的不一致。这里主动拉全量补齐，
// 不依赖 SSE 是否恰好送达。receiver 未启动时静默失败，沿用本地列表。
async function syncAnnsFromReceiver() {
  // 2026-10：按有效上下文拉取（手动选书时拉手动选中的书）
  const effBook = effectiveBook()
  if (!effBook || !effBook.base) return false
  try {
    const r = await fetch(`${RECEIVER}/annotations?bookId=${encodeURIComponent(effBook.base)}`)
    const list = await r.json()
    if (!Array.isArray(list)) return false
    let added = 0
    for (const d of list) {
      if (!d.selectedText) continue
      const exists = RECENT_ANNS.some(a => sameRef(a, d))
      if (!exists) {
        addRecentAnn({
          bookId: d.bookId || effBook.base,
          bookTitle: d.bookTitle || effBook.bookTitle,
          chapter: d.chapter || '', chapterUid: d.chapterUid || '',
          chapterUidInt: d.chapterUidInt || 0,
          bookmarkRange: d.bookmarkRange || '', bookmarkId: d.bookmarkId || '',
          selectedText: d.selectedText,
          // 译文（2026-11）：SSE 断线后靠这趟全量补齐，漏了它就会出现
          // "实时那条有译文、补齐出来的那条没有"
          ...(d.translation ? { translation: d.translation } : {}),
        }, { select: false })
        added++
      }
    }
    return added > 0
  } catch { return false }
}

async function openDrawer() {
  await openDrawerWithSearch('')
}

// AI-011：打开引用抽屉并预填搜索词（划线内容搜索用，来自 content.js 工具栏按钮）。
// query 为空等价于普通打开。与 openDrawer 一致：打开前重查当前书，防止显示错书的引用。
async function openDrawerWithSearch(query) {
  drawerSearchQuery = query || ''
  const searchEl = document.getElementById('drawer-search')
  searchEl.value = drawerSearchQuery
  cleanInputBidi(searchEl)  // 书页抄来的搜索词可能夹带不可见双向控制字符，先剥掉再显示
  drawerSearchQuery = searchEl.value
  document.getElementById('ref-drawer').classList.add('on')
  // AI-001：打开前向活动 tab 重新查询当前书。跨 tab 的最后一次广播可能把
  // _currentBook 带偏（后台 tab 加载晚于前台），不刷新就会显示错书的引用。
  await refreshCurrentBook()
  // AI-012：从 receiver 拉当前书全量标注合并进列表——补上 SSE 可能漏掉的最新划线，
  // 抽屉永远显示存档里的全量（书页画线实时读文件，这里对齐）。
  await syncAnnsFromReceiver()
  renderDrawer()
  setTimeout(() => document.getElementById('drawer-search').focus(), 100)
}

function closeDrawer() {
  document.getElementById('ref-drawer').classList.remove('on')
}

function renderRefUI() {
  renderCurrentRef()
}

// ── 消息字号（AI-002）─────────────────────────────────────────────────────
function applyFontSize() {
  document.body.style.setProperty('--msg-font-size', _fontSize + 'px')
  const up = document.getElementById('fs-up')
  const down = document.getElementById('fs-down')
  if (up) up.disabled = _fontSize >= FONT_SIZE_MAX
  if (down) down.disabled = _fontSize <= FONT_SIZE_MIN
}

function setFontSize(n) {
  _fontSize = Math.max(FONT_SIZE_MIN, Math.min(FONT_SIZE_MAX, n))
  applyFontSize()
  try { chrome.storage.local.set({ fontSize: _fontSize }) } catch {}
}

// ── 当前书籍上下文（AI-001）───────────────────────────────────────────────
// 有效上下文：自由模式 > 手动选书 > 实时检测到的书。所有"当前书"判定（消息过滤、
// 引用隔离、命中隔离、发送归属、头部显示）都走这里，保证手动选书时全链路按
// 选中的书工作（2026-10：无书默认界面 + 已读书籍手动选择）。
// 自由模式（2026-11 多对话）：base = 当前自由对话 key，title = 对话标题——
// 每个对话一个 key，消息区/讨论栈/命中按 key 隔离，切换对话 = 切上下文。
function effectiveBook() {
  if (_readingEmbedContext) return _readingEmbedContext
  if (_conversationExited) return null
  if (_freeMode) return _freeKey ? { base: _freeKey, bookTitle: freeConvTitle(_freeKey) } : null
  if (_manualBook) return _manualBook
  return _currentBook
}
function effectiveBookBase() {
  const b = effectiveBook()
  return b ? b.base : ''
}

// 头部队列显示有效上下文，无书时回落到格言；自由模式显示「自由模式 · 对话标题」
function renderCurrentBook() {
  const usageBook = effectiveBookBase()
  globalThis.CoreadUsage?.book(!_freeMode && !isVideoConvKey(usageBook) ? usageBook : '')
  const exit = document.getElementById('exit-conversation')
  if (exit) exit.hidden = !effectiveBookBase() || _freeMode || !!_readingEmbedContext
  const el = document.getElementById('current-book')
  if (!el) return
  const book = effectiveBook()
  if (book && book.bookTitle) {
    // 三种上下文各说各的：自由对话没有书名；视频代读不是一个"书名"，不加书名号
    // （2026-12 用户实报：视频结果页旁边顶栏把视频名写成《…》）。
    el.innerHTML = isFreeConvKey(book.base)
      ? '<span style="font-weight:600">自由模式</span>'
      : isVideoConvKey(book.base)
        ? `<span style="font-weight:600">${videoKindWords(book.base).noun}</span> · ${esc(book.bookTitle)}`
        : `《${esc(book.bookTitle)}》`
    el.title = book.bookTitle
  } else {
    el.innerHTML = '<em>We read to know we are not alone.</em>'
    el.title = ''
  }
}

// 按当前上下文过滤消息区：自由模式只显示**当前对话**的消息（该对话 key）；读书模式
// 只显示有效上下文（实时检测 / 手动选书）的书的消息；无有效上下文（书架/首页等且未
// 手动选书）时隐藏全部消息，消息区由「无书默认界面」接管——不再像旧逻辑那样
// 残留显示上一本书/全部书的内容（2026-10 修复）。自由对话之间同样按 key 隔离
//（2026-11 多对话）：切对话 = 切 key，天然只显示该场对话。
//
// ─────────────────────────────────────────────────────────────────────────────
// ⚠️ **消息区是"一个容器装所有会话"**：切书 / 切对话只把别的会话的气泡置成
// `display:none`，**不从 DOM 移除**。所以 #msgs 里躺着所有会话的历史，几百个隐藏
// 节点是常态。由此派生出一条铁律（2026-11 用一次真实故障换来）：
//
//   **任何想知道"这格有什么 / 有多少 / 是不是空的"的代码，都必须同时按
//   上下文归属 + 可见性判断，一律走下面 nodesInContext()。**
//
// 只数"有没有子元素"的判据会永远为真——2026-11 开场卡整整两轮没露面，就是
// hasRealMsg() 撞上别的书的隐藏气泡、认定"已有内容"（屏幕上什么都没有，日志却
// 说 real=true）。裸写 `for (const el of msgs.children)` 属于同类错误，
// test/selftest/check-msgs-walk.mjs 会在跑批时直接拦下。
// ─────────────────────────────────────────────────────────────────────────────
function applyBookFilter() {
  const book = effectiveBookBase()
  const msgs = document.getElementById('msgs')
  for (const el of msgs.children) {   // msgs-walk-ok: 规则的**源头**，它自己定义可见性
    const b = el.dataset.book || ''
    el.style.display = (book && b === book) ? '' : 'none'
  }
  // AI-005：切书后浮窗提问列表同步刷新（只列当前书可见的提问）
  renderJumpBars()
  if (jumpFab && jumpFab.classList.contains('open')) renderJumpList()
}

/**
 * 一条消息是不是属于**当前**上下文的？—— 与 applyBookFilter 同一把尺子。
 *
 * 这是"当前会话可见内容"的唯一定义。别的判据（数数、判空、收集提问、清理节点）都不
 * 该自己再写一遍：两边一旦分叉，就会出现"看得见的是空的、代码却认为有内容"这类
 * 幽灵 bug（2026-11 实测）。
 */
function msgInCurrentContext(el) {
  const book = effectiveBookBase()
  if (!book || !el) return false
  return String((el.dataset && el.dataset.book) || '') === book
}

/**
 * 当前上下文的节点（顺序 = DOM 顺序）。**遍历消息区一律用它**，别裸写 msgs.children：
 *   · 过滤掉别的书 / 别的对话的气泡（它们只是被隐藏，还在 DOM 里）
 *   · 过滤掉开场卡的壳（id=intro，它不属于"内容"）
 * 传 all=true 才返回不过滤的原始列表（只有 msgsDigest 这类诊断要用，见那边的 marker）。
 *
 * 返回的是**新数组**：调用方可以边遍历边 remove/append 而不受影响。
 */
function nodesInContext({ all = false } = {}) {
  const msgs = document.getElementById('msgs')
  if (!msgs) return []
  const out = []
  for (const el of msgs.children) {   // msgs-walk-ok: 唯一入口自身
    if (all) { out.push(el); continue }
    if (el.id === 'intro') continue
    if (msgInCurrentContext(el)) out.push(el)
  }
  return out
}

// 滚到底部展示当前上下文最新内容。必须在 #msgs 可见后调用：无书状态下
// renderNoBookView 把消息区设为 display:none，此时设置 scrollTop 是 no-op
//（恢复显示时会被重置为 0）——所以上下文切换的滚动统一放在调用方的
// renderNoBookView() 之后执行（applyBookContext / pickBook / exitManualBook）。
function scrollMsgsToBottom() {
  const msgs = document.getElementById('msgs')
  if (msgs) msgs.scrollTop = msgs.scrollHeight
}

// 有效上下文变化时的统一处理：取消异书选中引用、刷新引用/消息过滤、
// 恢复/清除"当前讨论命中"。切书 / 手动选书 / 退出手动选书 / 进出自由模式共用。
// 滚动到底部由各调用方在 renderNoBookView 恢复消息区可见之后调用 scrollMsgsToBottom。
function onEffectiveContextChange() {
  stopReplySpeech()
  const effBase = effectiveBookBase()
  // 命中脉络按书隔离（2026-09）：每本书的实时栈独立，命中显示只在它所属的上下文
  // 存在。上下文切换（切书 / 手动选书 / 进出自由模式）后，旧书或旧模式的命中高亮
  // 与挂起的命中动画不再属于当前上下文——取消动画并清掉高亮（自由模式进出也走
  // 这里：applyBookContext({bookId: FREE_KEY}) / 恢复读书上下文）
  if (_hitBook && _hitBook !== effBase) {
    _hitBook = ''
    if (graphView) {
      graphView._cancelAutoDismiss()
      graphView.clearHighlight()
    }
  }
  // 选中引用属于其他书 → 取消选中（保留在列表里），避免聊天误绑定旧书
  if (effBase && selectedAnn && baseBookId(selectedAnn.bookId) !== effBase) {
    selectedAnn = null
    saveState()
  }
  renderCurrentRef()
  renderDrawer()
  applyBookFilter()
  // 这本书的完整历史可能不在首屏窗口里（旧书）→ 按书补拉一趟。
  // 放在 applyBookFilter 之后：补拉请求要按**当前**上下文取书，别在切书半路发错。
  maybeLoadBookHistory()
  // 2026-09：切换/初始化后恢复新书的"当前讨论命中"高亮（实时栈 cites → /stack-hits）
  refreshStackHits()
}

// 手动选书期间检测到真实阅读（选的就是这本也算"已在读"）：退出兜底的手动
// 查看，恢复自动跟随。有效上下文没变（实时书 == 手动书）时不弹提示。
//
// 2026-11：这段逻辑从 applyBookContext 里抽出来单独一个函数——阅读器那条路
//（refreshCurrentBook 问后台"阅读器里开着哪本 PDF"）也要用同一套退出规则，
// 复制一遍必然走偏。
function leaveManualBookIfRealRead(next) {
  if (!_manualBook || !next || _freeMode) return
  const switched = _manualBook.base !== next.base
  _manualBook = null
  saveState()
  if (switched) showToast('检测到正在阅读《' + (next.bookTitle || '…') + '》，已恢复自动跟随')
}

// 应用阅读上下文：记录实时检测到的书；有效上下文变化时取消其他书的选中引用、
// 刷新引用/消息过滤。手动选书期间，实时上下文不打断手动查看；一旦检测到真实
// 阅读上下文（任何一本书），自动退出手动选书恢复跟随——手动选书是"无书时查看
// 历史记录"的兜底入口（2026-10）。
//
// ⚠️ 第三个参数 `opts.authoritative`（2026-11 二次改版）：
//   含义是"**这个结论来自问不倒的事实**，不要去质疑它"（目前只有一种来源：
//   活动标签页是哪一类页面 —— 只查 URL，不问消息，见 refreshCurrentBook）。
//   它唯一的作用是绕过下面 `_readerReportsBook` 那道防线。为什么必须能绕过：
//   那道防线是"阅读器开着书就不许清空"，而"阅读器开着"**不等于**"用户在看它" ——
//   用户切到毫不相干的网页时，侧栏就该回到无书界面（与微信读书标签页一致），
//   此时防线必须让路，否则又变回"只要那个标签页还在，侧栏就一直挂着它的会话"。
function applyBookContext(ctx, why, opts) {
  if (_conversationExited) return
  const rawBase = baseBookId(ctx && ctx.bookId)
  // 防御：只认形如真实书 ID 的 bookId。书架/首页等非阅读页的历史广播可能带
  // "shelf"、空串等垃圾值，若写入 _currentBook 会让引用隔离失效（AI-001）。
  const base = /^[A-Za-z0-9_]{12,}$/.test(rawBase) ? rawBase : ''
  const bookTitle = String((ctx && ctx.bookTitle) || '').trim()
  const next = base ? { base, bookTitle } : null
  const prevEffBase = effectiveBookBase()
  /**
   * 诊断（2026-11）：**"当前书被清空"这件事必须留痕**。
   *
   * 快照显示：点开切换引用后的 0.4 秒内，侧栏的"当前书"从 `rd_e0c91c…` 变成空，
   * 而阅读器**一直**好好地报着"第一次共读"。也就是说清空是侧栏自己干的，
   * 但日志里看不出是**哪条路**（`refreshCurrentBook` 的清空分支、阅读器快照的清空分支、
   * 退出自由模式、还是别的）——用户看到的"底层界面回到选书界面"就是它，而我没有证据只能猜。
   * 所以这里把调用来源（堆栈）一起记下来。
   */
  if (!next && _currentBook) {
    /**
     * ⚠️ **防线**（2026-11）：如果阅读器此刻报着一本真书，就不许清空。
     *
     * 为什么加它：快照显示点开抽屉后的 0.4 秒内"当前书"被清空，而阅读器**一直**
     * 好好地报着"第一次共读"。清空走的是哪条路我还没抓到（已加日志），
     * 但无论哪条路，**"阅读器开着书"这个事实优先于任何清空意图**——
     * 清了就是用户看到的"底层界面回到选书界面"（书单铺开 + 底部那格换成 PDF 入口条）。
     *
     * 这道防线不猜来源、不依赖时序，直接把最坏的结果挡住。
     *
     * ⚠️ 但它**只挡"猜出来的清空"**（2026-11 二次改版）：`authoritative` 的清空来自
     * 活动标签页的身份（问不倒的事实），那类清空必须放行——否则用户切到微读书架 /
     * 别的阅读源时，侧栏会一直挂着阅读器里那本书的会话，正是 2026-11 要修掉的现象。
     *（2026-10-27 起，"切到跟阅读无关的网页"不再走清空这条路，而是显示 lastReader
     * 那本书；所以这里的放行条件没有放宽，别把它误删。）
     */
    if (_readerReportsBook && !(opts && opts.authoritative)) {
      postSidebarDebug({
        stage: 'book-context-clear-blocked',
        was: String(_currentBook.base || '').slice(0, 20),
        why: String(why || '(未标注)'),
      })
      return
    }
    const st = (new Error()).stack || ''
    postSidebarDebug({
      stage: 'book-context-cleared',
      was: String(_currentBook.base || '').slice(0, 20),
      rawBase: String(rawBase || '').slice(0, 20),
      // `why` = **谁**要清空。调用栈只能告诉你"在 refreshCurrentBook 里"，
      // 而那个函数里有几条路都会清（阅读器说没书 / 活动标签页不是在读书 / 微读书页说没有书）——
      // 光看栈分不清是哪条，2026-11 就因此多猜了一轮。调用方现在必须自己报上来。
      why: String(why || '(未标注)'),
      readerReportsBook: _readerReportsBook,
      caller: st.split('\n').slice(1, 5).map((s) => s.trim().replace(/^at\s+/, '').split(' ')[0]).join(' < '),
    })
  }
  _currentBook = next
  leaveManualBookIfRealRead(next)
  const newEffBase = effectiveBookBase()
  const ctxChanged = !prevEffBase || prevEffBase !== newEffBase
  /**
   * **"当前书换了一本"必须留痕**（2026-11 用户报"读《大国大城》时会话莫名跳到教程"）。
   *
   * 原先只有"清空"留痕（book-context-cleared），而"从 A 换到 B"一声不响——
   * 于是用户说"莫名其妙跳了"时，日志里查不到任何东西，只能猜。
   * 这里把 from / to / why / 调用来源一起记下来：谁把上下文换掉的，一眼可读。
   */
  if (newEffBase !== prevEffBase) {
    const st = (new Error()).stack || ''
    postSidebarDebug({
      stage: 'book-context-changed',
      from: String(prevEffBase || '(空)').slice(0, 20),
      to: String(newEffBase || '(空)').slice(0, 20),
      why: String(why || '(未标注)'),
      caller: st.split('\n').slice(1, 5).map((s) => s.trim().replace(/^at\s+/, '').split(' ')[0]).join(' < '),
    })
  }
  if (ctxChanged) onEffectiveContextChange()
  renderCurrentBook()
  renderNoBookView()
  renderManualBanner()
  // 滚动必须等 renderNoBookView 恢复 #msgs 可见之后（无书→有书切换时，
  // 此前消息区是 display:none，在那之前设 scrollTop 会被重置为 0）
  if (ctxChanged) scrollMsgsToBottom()
}

/**
 * 侧栏打开 / 切换标签页时，问后台"我现在该认哪本书"。
 *
 * ── 规则一句话（2026-11 二次改版 + 2026-10-27 补充）──────────────────────────
 *   **当前书 = 活动标签页所代表的那本书；活动标签页不是阅读源时，看后台有没有
 *   "最后一个还开着的阅读器标签页"——有就显示它的对话，没有才回书单界面。**
 *
 *     活动标签页 = 我们的阅读器   → 它开着的那本 PDF（它答不上来就保持原样，绝不清）
 *     活动标签页 = 微读的**书页** → 那本书（书 ID 从 URL 就能读出来，书名问页面）
 *     活动标签页 = 别的任何网页   → 后台带回 `lastReader`（最后那个阅读器标签页）→ 显示它的对话；
 *                                  没有 / 上次跟的是微读/网页书 → 无书；答不上来 → 保持当前书
 *
 * ── 2026-10-27 为什么要补后半条（用户实测）──────────────────────────────────
 * 2026-11 改成"只跟随当前标签页"后，从 PDF 切到另一个毫不相干的标签页（聊天窗口 /
 * 查资料）侧栏会直接回首页，正在读的那场对话就从屏幕上消失了——而阅读器明明还开在
 * 旁边。用户要求：这时显示**最后那个标签页对应的那个对话**。
 * 注意这不是把 2026-11 整个退回去：微读书页 / 文库页仍是真正的阅读源，侧栏照旧跟随
 * 它们；只有"跟阅读无关的网页"才回落到 lastReader（详见 translate-background.js 的
 * lastReaderTab）。
 *
 * ── 2026-11 为什么改（旧现象，别忘）─────────────────────────────────────────
 * 改之前，只要标签栏里还开着那个 PDF 标签页，侧栏就一直挂着它的会话——哪怕用户正在
 * 看毫不相干的网页。两个原因叠加：
 *   ① 后台会"按 URL 在整条标签栏里找一个开着的阅读器标签页"顶上来（旧 readerBookInfo）；
 *   ② 这里还额外有一条"阅读器标签页还开着 → 绝不清空"的防线。
 * 两条都是治"点切换引用跳回选书界面"时加的，**治过头**：把"阅读器开着"当成了"正在读"。
 *
 * ── 仍然保留的谨慎（都是真 bug 换来的，别删）─────────────────────────────────
 *   · 后台答不上来 / 没带回 req（答话的不是后台） → **什么都不动**
 *   · 阅读器说"正在打开书"或答非所问（unknown/loading） → 保持上一次已知的书
 *   · 决定"有没有书"的只有**问不倒的事实**：活动标签页是哪一类页面（只查 URL，见
 *     translate-background.js 的 activeTabKind）。"问页面"拿到的东西只用来补书名/章节，
 *     问不到就退回 URL 里那个书 ID —— 绝不因为"问不到"而清空。
 */
async function refreshCurrentBook() {
  if (_conversationExited) return
  if (_readingEmbedContext) { renderCurrentBook(); renderNoBookView(); return }
  // 叠页只有阅读内容，对话仍在浏览器的插件侧栏。切到任何代读结果都认它自己的对话。
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    const own = chrome.runtime.getURL('guided-reading.html')
    if (tab?.url?.split('?')[0] === own) {
      const readingId = Number(new URL(tab.url).searchParams.get('id'))
      const response = await fetch(`${RECEIVER}/guided-reading?id=${readingId}`, { signal: AbortSignal.timeout(4000) })
      if (!response.ok) return
      const document = await response.json()
      if (_conversationExited) return
      if (!/^[A-Za-z0-9_]{12,}$/.test(document.conversation || '')) return
      if (isFreeConvKey(document.conversation)) {
        if (!_freeMode) await toggleFreeMode()
        await switchFreeConversation(document.conversation)
      } else {
        if (_freeMode) await toggleFreeMode({ refreshReading: false })
        leaveManualBookIfRealRead({ base: document.conversation, bookTitle: document.title })
        applyBookContext({ bookId: document.conversation, bookTitle: document.title }, 'guided-page:当前代读所属对话', { authoritative: true })
      }
      return
    }
  } catch {}
  // 自由模式期间保持自由上下文：不被面板重开/活动 tab 变化刷新覆盖（退出时手动恢复）
  if (_freeMode) {
    applyBookContext({ bookId: _freeKey, bookTitle: freeConvTitle(_freeKey) })
    return
  }
  let r = null
  /**
   * ⚠️ 问的是 `readerContextQuery`（**只给后台的一条**），不是 `readerBookInfo`。
   *
   * `readerBookInfo` 是**广播**，打开着的阅读器页面也会收到并作答（它那条监听是给
   * "后台点名问页面"用的），而广播**先答的赢**。页面只能说"我这儿开着哪本"，
   * 它不知道自己是前台还是后台标签页——于是用户切回微信读书时，页面抢先答一句
   * "我这儿开着教程书"，侧栏就永远回不到微读那本书（2026-11 用户实测）。
   * 带 `req` 随机串是第二道锁：答复必须原样带回来，才算后台那条路的答复。
   */
  const req = 'rc-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
  try {
    r = await chrome.runtime.sendMessage({ action: 'readerContextQuery', req })
  } catch (e) {
    // 抛错 ≠ 没有书（2026-11 实测：这里原先是个静默的 `catch {}`，
    // 于是一条"问不到"的路会静悄悄地走到下面的兜底，把当前书清掉）。
    postSidebarDebug({ stage: 'reader-info-threw', error: String((e && e.message) || e) })
    return
  }
  /**
   * ⚠️ 只认**后台**的答复：必须把 `req` 原样带回来（见 translate-background.js 里
   * readerContextQuery 的注释）。一份没有 req 的答复说明答话的不是后台
   *（阅读器页面 / 别的监听者），那种情况按"答不上来"处理——**什么都不动**。
   */
  if (!r || r.req !== req) {
    postSidebarDebug({
      stage: 'reader-info-shape-unknown',
      kept: String(effectiveBookBase() || '(空)').slice(0, 20),
      why: '答复里没有带回 req：答话的不是后台那条路，按"答不上来"处理',
    })
    return
  }
  /**
   * ① 活动标签页**就是**我们的阅读器 → 它说哪本就是哪本。
   *
   * ⚠️ 判据是"**没明说不是**，就按是来处理"（2026-11 根因）：`notReader` 缺字段的答复
   * 曾经被当成"后台说这不是阅读器"，于是掉进微读那条兜底、把当前书清空 ——
   * 用户看到的"底层界面回到选择书界面"就是它。
   */
  if (r.notReader !== true) {
    // 记住"阅读器此刻报着什么"——清空当前书之前会看它（见 applyBookContext 的防线）。
    // 覆盖 `unknown` 的情况：只有**明确**报了一本真书才算数。
    rememberReaderBook(r.book && r.book.bookId && !r.unknown)
    /**
     * `unknown` = 阅读器在，但**它现在答不上来**（页面正在加载/重载，内容脚本还没起来）。
     * 这种情况**绝不能当成"没有书"**——那会把当前书清掉：书单铺开、底部那格换成
     * PDF 入口条、引用变"暂未关联书籍"。正确做法：**保留上一次已知的书**。
     */
    if (r.unknown || r.loading) {
      postSidebarDebug({
        stage: 'reader-info-unknown',
        kept: (_currentBook && _currentBook.base || '').slice(0, 20),
        loading: !!r.loading,
      })
      return
    }
    const b = r.book
    if (b && b.bookId) {
      // 记进 _lastWereadContext？不：那个变量是"最近的微信读书上下文"，退出自由模式
      // 时恢复用；把 PDF 塞进去会让退出自由模式后显示一本没在微读里打开的书。
      //
      // 书名优先取 b.bookTitle（2026-12 起阅读器报 PDF 元数据里的完整书名），
      // 老版本阅读器 / 没有元数据时回落 b.name（文件名）。别把这两个顺序倒过来：
      // 此前只有 name，若先读不存在的 bookTitle，会变成"书 ID 对、书名空"。
      const bTitle = String(b.bookTitle || b.name || '').trim()
      leaveManualBookIfRealRead({ base: baseBookId(b.bookId), bookTitle: bTitle })
      applyBookContext({ bookId: b.bookId, bookTitle: bTitle },
        'reader-branch:活动标签页是阅读器，它报着这本书', { authoritative: true })
    } else {
      // 阅读器**明确**说"我这儿没开着书"（回到书库了）→ 无书。这话是它自己说的，照做。
      applyBookContext({ bookId: '' }, 'reader-branch:活动标签页是阅读器，它说没开着书', { authoritative: true })
    }
    return
  }
  /**
   * ② 活动标签页不是阅读器 → 它在不在"读书"由**它的身份**决定（后台的 `activeKind`）。
   *
   * 这一类结论只查 URL、不问消息，所以可以放心执行——包括清空：
   *   'weread'（书架/详情/搜索） → 没有书（离开书页回书单，既有规矩不变）
   *   'other'（任何别的网页）     → 先看后台带回的 `lastReader`：最后那个阅读器标签页
   *                                 对应的对话还开着就显示它；没有才回无书界面
   *   'page'（文库网页） → 页面自己知道它被绑定到哪本书（binding 存在 chrome.storage.local，
   *                        见 source-mia.js）；已绑定就认那本，未绑定才回到无书界面
   *   'unknown'（拿不到活动标签页：没有窗口 / 查询失败） → 什么都不知道，**别动侧栏**
   */
  const kind = String(r.activeKind || 'unknown')
  if (kind === 'other' || kind === 'weread') {
    /**
     * 2026-10-27：**"别的网页"不再一律回首页**。
     *
     * 用户从 PDF 阅读器切到另一个网页（聊天窗口 / 查资料），侧栏原先会清成无书界面，
     * 正在读的那场对话从屏幕上消失——而阅读器还开在旁边。现在后台会把"最后那个
     * 阅读器标签页"连同它报的书一起带回来（`lastReader`，见 translate-background.js
     * 的 lastReaderTab），这里直接显示那本书的对话。
     *
     * 用之前先看四条边界，都是防"抢上下文"：
     *   · **只对 `'other'` 生效**。`'weread'`（书架/详情）不回落：微读那边的既有规矩是
     *     "离开书页就回书单"，这次只动 PDF 这一种场景。
     *   · **侧栏原来跟的是微读/网页书时不抢**。`_currentBook` 记着上一次真正认到的
     *     上下文；如果它是微读/网页书（不是 `rd_`），说明用户最后在读的并不是 PDF，
     *     这时把后台的 PDF 顶上来就正是 2026-11 修过的那个 bug。让它照旧回首页。
     *     `_currentBook` 为空（侧栏刚打开、还没认过书）时才允许按 lastReader 认——
     *     那正是"重开侧栏后接着显示刚才那场 PDF 对话"的场景。
     *   · 用户手动选了一本书时不抢（`_manualBook`）：那是"我在翻历史记录"的明确意图，
     *     不该被后台的 PDF 拽走；退出手动查看时 refreshCurrentBook 会重新算。
     *   · 后台**答不上来**（阅读器正在加载 / 被冻结 / 消息失败）时带 `unknown:true` →
     *     保持当前书，不回首页（问不到 ≠ 没有）；只有页面**明确说没开书**或阅读器
     *     已经关掉时，才回无书界面。
     */
    const last = (kind === 'other' && r.lastReader) ? r.lastReader : null
    const lb = last && last.book
    const curBase = String((_currentBook && _currentBook.base) || '')
    // 空 = 还没认过书（值得按 lastReader 认）；`rd_` = 上一次跟的就是这本 PDF
    const wasReaderBook = !curBase || isReaderBook({ base: curBase })
    if (last && last.unknown) {
      postSidebarDebug({
        stage: 'active-tab-last-reader-unknown',
        kind,
        readerTabId: last.tabId,
        was: String(effectiveBookBase() || '(空)').slice(0, 20),
        why: '阅读器标签页在，但一时答不上来（加载/被冻结/消息失败）→ 保持当前书，不回首页',
      })
      return
    }
    if (lb && lb.bookId && wasReaderBook && !_manualBook) {
      // 阅读器回的 bookInfo 是 { bookId, hash, name, page, total }，书名取 `name`
      //（没有 bookTitle 字段，踩过：读错字段会变成"书 ID 对、书名空"）。
      const bTitle = String(lb.bookTitle || lb.name || '').trim()
      postSidebarDebug({
        stage: 'active-tab-last-reader',
        kind,
        readerTabId: last.tabId,
        book: String(lb.bookId).slice(0, 20),
        was: String(effectiveBookBase() || '(空)').slice(0, 20),
        why: '活动标签页不是在读书，但还有一个阅读器标签页开着 → 显示最后那个标签页的对话',
      })
      applyBookContext({ bookId: lb.bookId, bookTitle: bTitle },
        'active-tab:显示最后那个阅读器标签页的对话')
      return
    }
    postSidebarDebug({
      stage: 'active-tab-not-reading',
      kind,
      was: String(effectiveBookBase() || '(空)').slice(0, 20),
      lastReader: !!(lb && lb.bookId),
      lastReaderUnknown: !!(last && last.unknown),
      wasReaderBook,
      manual: !!_manualBook,
      why: _manualBook
        ? '活动标签页不是在读书，但用户手动选了一本书 → 保持手动查看，不回首页'
        : (lb && lb.bookId
          ? '活动标签页不是在读书，侧栏上一次跟的是微读/网页书 → 不拿后台 PDF 抢上下文'
          : '活动标签页不是在读书，且没有可显示的阅读器标签页 → 回到无书界面'),
    })
    applyBookContext({ bookId: '' }, 'active-tab:活动标签页是「' + kind + '」，不是在读书', { authoritative: true })
    return
  }
  if (kind === 'page') {
    /**
     * 网页阅读源：页面自己报绑定（AI-021）。
     *
     * 为什么必须问：绑定是**一次**用户动作（弹窗里点「绑定这本书」），而 `coreadManualBook`
     * 只在绑定的那一瞬间送到侧栏。用户切到别的标签页再切回来、或重开侧栏时，那条消息早没了；
     * 若不在这里补问，侧栏会按"活动标签页不是读书页"清成无书界面，而页面明明还绑着书，
     * 用户就得去书单里重新点一次——"加入一本书"看起来像没生效。
     *
     * 只问**活动标签页的顶层 frame**：source-mia 在 iframe 里也跑，广播式询问会被子 frame
     * 抢答（它按自己的路径解析绑定，可能解析出另一本书）。问不到就当未绑定：页面还在加载时
     * 内容脚本确实可能没起来，等 `tabs.onUpdated` 的 complete 会再问一次。
     */
    let binding = null
    const tabId = Number(r.tabId)
    if (Number.isFinite(tabId) && tabId > 0) {
      try {
        binding = await chrome.tabs.sendMessage(tabId, { action: 'coreadBindingQuery' }, { frameId: 0 }).catch(() => null)
      } catch (e) {}
    }
    if (binding && binding.ok && binding.bound && binding.bookId) {
      applyBookContext(
        { bookId: binding.bookId, bookTitle: binding.bookTitle || '' },
        'page-branch:网页阅读源页面已绑定这本书',
        { authoritative: true },
      )
      return
    }
    postSidebarDebug({
      stage: 'active-tab-page-unbound',
      was: String(effectiveBookBase() || '(空)').slice(0, 20),
      answered: !!binding,
      why: '活动标签页是文库网页，且页面没报出绑定 → 无书（侧栏给「加入一本书」入口）',
    })
    applyBookContext({ bookId: '' }, 'page-branch:网页阅读源页面未绑定', { authoritative: true })
    return
  }
  if (kind === 'unknown') {
    postSidebarDebug({ stage: 'active-tab-unknown', kept: String(effectiveBookBase() || '(空)').slice(0, 20) })
    return
  }
  // ③ 活动标签页是微读的**书页** → 问它要书名/章节（书 ID 从 URL 也能直接读出来）
  try {
    let ctx = null
    const tabId = Number(r.tabId)
    if (Number.isFinite(tabId) && tabId > 0) {
      // 定向问**活动标签页**的顶层 frame（不走广播：广播会被每个 content script 帧抢答，
      // 可能绑到非活动 tab 的书，AI-008）。tabId 用后台给的那个，不再自己查一次——
      // 两次查询之间用户切了 tab，两个答案就会打架。
      try {
        ctx = await chrome.tabs.sendMessage(tabId, { action: 'getReadingContext' }, { frameId: 0 }).catch(() => null)
      } catch (e) {}
    }
    if (ctx && typeof ctx.bookId === 'string' && ctx.bookId) {
      _lastWereadContext = { base: baseBookId(ctx.bookId), bookTitle: String(ctx.bookTitle || '').trim() }
      applyBookContext(ctx, 'weread-branch:活动标签页是微读书页，它报了这本书', { authoritative: true })
      return
    }
    if (ctx && typeof ctx.bookId === 'string') {
      // 页面答了、但说"我不是书页"：**页面比 URL 权威**（URL 可能刚导航过去、页面还没跟上）
      applyBookContext({ bookId: '' }, 'weread-branch:微读书页说自己没有书（页面更权威）', { authoritative: true })
      return
    }
    /**
     * 问不到（内容脚本还没起来 / 页面正在加载）→ 书 ID 直接**从 URL 读**：
     * `/web/reader/<书 ID>`，与 content.js 的 getReadingContext 读的是同一段路径，所以不算猜。
     * 书名尽力补（当前书同名 → 已读书单），补不到就空着：书对了、标题晚一拍，
     * 好过把上一本书留在界面上。
     */
    const base = bookIdFromReaderUrl(r.url || '')
    if (!base) {
      postSidebarDebug({ stage: 'weread-branch-no-book-id', url: String(r.url || '').slice(0, 80) })
      return
    }
    const known = (_currentBook && _currentBook.base === base ? _currentBook.bookTitle : '')
      || ((_bookPickerList || []).find((x) => x && x.base === base) || {}).bookTitle
      || ''
    _lastWereadContext = { base, bookTitle: String(known).trim() }
    applyBookContext({ bookId: base, bookTitle: known },
      'weread-branch:微读书页（页面还没应声，书 ID 取自 URL）', { authoritative: true })
  } catch (e) {
    postSidebarDebug({ stage: 'weread-branch-threw', error: String((e && e.message) || e) })
  }
}

/**
 * 记下"我们自己的阅读器此刻有没有书"（清空当前书之前的最后一道防线，**只挡猜出来的清空**）。
 *
 * 为什么必须是**黏性**的、不能只在 refreshCurrentBook 里更新（2026-11 自检实测的教训）：
 * 原先只有 refreshCurrentBook 的第 ① 条路会写这个变量，而那一条恰恰是**会被跳过的那条**——
 * 一旦跳过，变量还是旧值 false，防线就等于不存在，兜底照样把当前书清掉。
 * 现在改成两个来源：阅读器**自己推**上来的快照（最可靠）+ 第 ① 条路的回答。
 *
 * ⚠️ 2026-11 二次改版：这道防线**挡不住**来自"活动标签页身份"的清空 ——
 * 用户切到微读书架 / 别的阅读源时侧栏就该回到无书界面（见 applyBookContext 的
 * authoritative）。2026-10-27 起"切到无关网页"改走 lastReader、不再清空；
 * 但微读/文库那几条 authoritative 清空原样保留。
 */
function rememberReaderBook(has) {
  _readerReportsBook = !!has
  _readerReportsBookAt = Date.now()
}

/**
 * 阅读器换书了（打开 / 切换 / 关掉一份 PDF）——**它自己报上来的**，直接切过去。
 *
 * 为什么不复用 refreshCurrentBook（2026-11 用户实测"打开 PDF 但侧栏没跟过去"）：
 * 那条路要反过来问后台"现在哪个 tab 是活动的、它是不是阅读器"，而"活动 tab"这件事
 * 并不总是答案 —— 侧栏在 DevTools 里、用户刚点过别的 tab、面板刚打开还没轮到它，
 * 都会问出一个"不是阅读器"的结果，于是上下文没跟过去，而且**时灵时不灵**。
 * 换书是阅读器自己知道的事实，它推过来的那一刻就是最可靠的信号，直接采用。
 */
function applyReaderBookFromSnapshot(snapshot) {
  if (_freeMode) return                       // 自由模式优先，别被阅读器拽走
  const b = snapshot && snapshot.book
  const base = b ? baseBookId(b.bookId) : ''
  // 阅读器**自己推**上来的这份快照是最可靠的事实来源，所以它同时更新那道防线
  //（见 rememberReaderBook 的注释：原先只有会被跳过的那条路才写它，等于没有）。
  rememberReaderBook(!!base)
  if (!base) {                                // 阅读器回到书库了 → 离开这本书
    if (_currentBook && String(_currentBook.base).startsWith('rd_')) {
      applyBookContext({ bookId: '' }, 'reader-push:阅读器回到书库了')
    }
    return
  }
  const title = String(b.bookTitle || b.name || '').trim()
  const next = { base, bookTitle: title }
  if (_manualBook) {
    // 用户手动翻着另一本书时，不硬拽：只把实时上下文记下来（与微信读书那条路的规矩一致）
    if (_manualBook.base !== base) { _currentBook = next; return }
    leaveManualBookIfRealRead(next)
  }
  applyBookContext({ bookId: b.bookId, bookTitle: title }, 'reader-push:阅读器推上来的这本书')
  // 兜底：侧栏刚打开时可能还没跑完历史回放（那之前消息区是空的），而 applyBookFilter
  // 只对**已在 DOM 里**的气泡生效。loadHistory 幂等（_histKeys 去重），重跑只补增量。
  loadHistory().catch(() => {})
}

/**
 * 活动标签页的 id（判不出来 = null）。
 *
 * ⚠️ 它只用来**过滤推送**，所以失败时必须往"放行"那一侧倒：判不出来时调用方一律照旧
 * 处理（见 applyWereadBroadcast）。取的是"最后聚焦的那个窗口"的活动标签页 ——
 * 与本文件其它几处（网页绑定入口、绑定对话框）的取法一致。
 */
async function activeTabId() {
  try {
    const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    return t && typeof t.id === 'number' ? t.id : null
  } catch (e) {
    return null
  }
}

/**
 * 微读页面广播上来的"我现在读的是这本" —— **只有活动标签页的才算数**（2026-11 二次改版）。
 *
 * 为什么必须过滤（与阅读器那条推送同一个理由，见 readerUpdate 的处理）：
 *   · content.js 在**每个微读页面加载时**都会广播一次（书架页也会，那时 bookId 是空串）；
 *   · 中键点开一本书、浏览器恢复上次的会话、用户在后台刷新页面……都会触发广播；
 *   · 采纳它们等于让"用户没在看的标签页"改掉侧栏的当前书 —— 用户实测报的正是这类现象：
 *     "当前在毫不相关的标签页，侧栏还挂着另一个标签页那本书的会话"。
 *
 * ⚠️ 只认**顶层 frame**（`frameId === 0`）：content.js 跑在微读的每个 frame 里，而
 * getReadingContext 读的是 `window.top` 的路径 —— 子 frame 读到的是它自己的路径，
 * 于是会广播一个空 bookId（跨域 frame 必然如此），而空 bookId 会**把当前书清掉**。
 * 那种广播是纯噪声，一条都不该采纳。
 *
 * ⚠️ 判不出来时**放行**（tabs.query 失败 / sender 没带 tab）：宁可放过一份可疑的广播，
 * 也不要把"我问不出来"变成"侧栏不跟了"。
 */
async function applyWereadBroadcast(msg, sender) {
  const tabId = sender && sender.tab ? sender.tab.id : undefined
  const frameId = sender ? sender.frameId : undefined
  if (typeof frameId === 'number' && frameId !== 0) {
    postSidebarDebug({
      stage: 'weread-broadcast-ignored', why: '不是顶层 frame 的广播',
      frameId, bookId: String(msg.bookId || '').slice(0, 20),
    })
    return
  }
  if (typeof tabId === 'number') {
    const active = await activeTabId()
    if (active !== null && active !== tabId) {
      postSidebarDebug({
        stage: 'weread-broadcast-ignored', why: '广播来自非活动标签页',
        from: tabId, active, bookId: String(msg.bookId || '').slice(0, 20),
      })
      return
    }
  }
  applyBookContext(msg, 'weread-broadcast:微读页面广播的当前书')
}

// ── 无书默认界面 / 已读书籍（2026-10；2026-11 改版）────────────────────────
// 读书模式未检测到阅读书籍时，消息区显示默认界面（不再残留上一本书的内容）。
// 手动选书（_manualBook）解决的是同一件事：已读完的书在微信读书里不会再打开，
// 需要一个入口翻它的旧账。手动选书期间消息、引用、命中、发送归属全部按选中的书
// 工作（effectiveBook 统一判定）；一旦检测到真实阅读就自动退出。
//
// 2026-11 改版（用户要求）：**已读书籍直接列在界面上**，不必再点「从已读书籍中
// 选择」进弹窗。同一份书单（_bookPickerList）仍被弹窗复用——书读着的时候（无书
// 界面不可见）也要能从「⋯ 菜单 / 手动选书横幅」翻别本书的记录。
let _bookPickerList = []   // GET /books 的结果（无书界面书单 + 弹窗共用一份）
let _booksLoaded = false   // 成功拉到过（有缓存就不再重复打请求）
let _booksFailed = false   // 上次读取书籍失败；连接状态另由 _backendAlive 判断
let _booksLoading = false  // 正在拉取（首屏没缓存时显示「加载中…」）
let _nbShown = false       // 无书界面上一轮是否可见：只在「隐藏 → 显示」那一刻拉一次
let _nbRenderKey = null    // 上次渲染的书单指纹：没变就不重建 DOM（见 renderNoBookList）
// ── 找书（2026-12）：无书页里的独立入口，打开后占据 #no-book-view 那一格 ──
let _bookFinderOpen = false
let _bookFinderStatus = 'idle'      // idle | loading | done | error
let _bookFinderData = null          // { query, source:'multi', total, sources, books:[{ id, source, title, formats, size, downloads, pageUrl }] }
let _bookFinderError = ''
let _bookFinderSeq = 0             // 请求代号：换一次搜索/关闭后，旧响应不能覆盖新界面
// 直接导入（2026-12）：正在导入的书 id、导入结果提示（id 指向哪张卡片）。
let _bookFinderImportingId = ''
let _bookFinderImportMessage = null          // null | { id, text, kind: '' | 'ok' | 'err' }
// 分页（2026-12 用户定调）：按 1 2 3… 页码翻页，界面每页固定只放 10 本（后端一次可能返回一批，这里再切页）。
const BOOK_FINDER_PAGE_SIZE = 10
let _bookFinderPool = []          // 已从后端取回的全部书，按批次顺序排好
let _bookFinderNextCursor = ''    // 后端下一批的游标（空 = 没有更多批次）
let _bookFinderBatches = []       // 后端返回的批次（保留 sources/query 等信息）
let _bookFinderPage = 1
let _bookFinderPageLoading = false
let _bookFinderPageError = ''
let _bookFinderPageTarget = 0      // 正在加载的目标页（用于提示「正在加载第 N 页…」）

// ── 无书默认界面 ──────────────────────────────────────────────────────────────
// 显示/隐藏 + 同步禁用聊天输入（无书时发消息没有归属书，历史回放无从展示，
// 直接禁用输入让行为规范）
// 书单和视频页也会在请求返回时单独刷新底部，断线时不能把输入框重新露出来。
function renderBottomSlot(noBook) {
  const readerBar = document.getElementById('nb-reader-bar')
  const footer = document.getElementById('footer')
  const disconnected = !_backendAlive
  const showReadingShortcut = !!noBook && _nbTab === 'video'
  const finderOpen = !!noBook && _bookFinderOpen
  const showReaderBar = !!noBook && !disconnected && !showReadingShortcut && !_booksFailed && !finderOpen
  if (readerBar) readerBar.hidden = !showReaderBar
  if (footer) footer.hidden = disconnected || showReaderBar || showReadingShortcut || finderOpen
}

function renderNoBookView() {
  const view = document.getElementById('no-book-view')
  const msgs = document.getElementById('msgs')
  // 连接提示、内容列表、对话三选一。保留书和草稿，不把离线当作退出对话。
  const noBook = !_freeMode && !effectiveBookBase()
  const showList = !!_backendAlive && noBook
  const showChat = !!_backendAlive && !noBook
  const noFreeConversation = _freeMode && !_freeKey
  // 找书面板只属于无书界面。离开无书（有书/自由模式/断线）就收起，下次进来不自动弹回。
  if (!showList) _bookFinderOpen = false
  const finderOpen = showList && _bookFinderOpen
  if (view) view.hidden = !showList || finderOpen
  const finder = document.getElementById('book-finder')
  if (finder) finder.hidden = !finderOpen
  const connection = document.getElementById('nb-connection')
  // 首轮检查还没返回（null）时也先显示连接提示，别让整个侧栏只剩顶栏。
  if (connection) connection.hidden = _backendAlive === true
  if (msgs) msgs.style.display = showChat ? '' : 'none'
  // 开场卡归消息区：无书（读书模式下没检测到书）时整格由「无书默认界面」接管，
  // 卡也跟着收起——否则它会在书单下面留着半张，看着像"上一本书的残影"。
  // 只置 hidden、不清内容：切回有书时 syncIntro 会按新上下文整张重画。
  if (noBook) {
    const card = document.getElementById('intro')
    if (card) card.hidden = true
  }
  // 无书时把所有消息置为隐藏并刷新提问浮窗：applyBookFilter(book='') 全隐藏，
  // 提问浮窗（jump-fab）随之收起，不残留上一本书的跳转条
  if (noBook) applyBookFilter()
  const input = document.getElementById('input')
  const sendBtn = document.getElementById('send-btn')
  const attachBtn = document.getElementById('attach-btn')
  const disabled = !showChat || noFreeConversation
  if (input) {
    input.disabled = disabled
    input.placeholder = noBook
      ? '未检测到书籍：请打开微信读书中的书'
      : noFreeConversation ? '先新建或打开一场对话' : '输入你的问题…'
  }
  if (sendBtn) sendBtn.disabled = disabled
  if (attachBtn) attachBtn.disabled = disabled
  // 页签和连接状态都影响底部入口，每次同步。
  renderBottomSlot(noBook)
  // 内联书单：进无书界面那一刻刷新一次（本函数被 applyBookContext 频繁调用——
  // 切 tab / 切上下文都会走——所以只在「隐藏 → 显示」时打请求，其余时候用缓存渲染）
  if (showList && !_nbShown) refreshNoBookBooks()
  _nbShown = showList
  if (!_backendAlive) return
  renderNoBookList()
  /**
   * 开场卡就在这一格：**上下文定下来的那一刻**重画一次。
   *
   * 为什么放这里（2026-11 实测踩到）：这个函数是所有"上下文换了"的必经之路
   * （切书 / 手动选书 / 检测到在读 / 进出自由模式 / 启动定上下文），而开场卡要讲的是
   * "你现在在哪个场合、从哪句话起头"——没有比这里更合适的会合点。原先只把它挂在
   * loadHistory 收尾和启动链末尾，于是**启动早期那两次调用 base 还是空的**（书还没认出来），
   * 等 pickBook / refreshCurrentBook 真的把书认下来时，已经没有任何一处再叫它画了：
   * 用户看到的就是"还是啥也没有"。
   *
   * 放在 renderNoBookList 之后：无书时本函数先把卡置 hidden，这里再算一次，
   * 无书状态下 renderIntro 会走 base 为空那一支，不会把卡又画回来。
   */
  syncIntro()
  refreshWebBindEntry()  // AI-021：无书状态时按活动 tab 显示/隐藏网页绑定入口
  refreshVideoEntry()    // 2026-12：视频页时在「视频」页签露出代读入口（没亲手点过页签还会自动切过去）
}

// 拉取已读书籍列表（GET /books → { books: [{ base, bookTitle, wereadBookId, updatedAt }] }）。
// force=false 且已成功拉过 → 直接用缓存，不打请求。
// 失败时**保留上一次的书单**：本机服务短暂没应声，不该把界面上已有的书清空。
async function loadBooks(force) {
  if (!force && _booksLoaded) return true
  _booksLoading = true
  try {
    const r = await fetch(`${RECEIVER}/books`)
    if (!r.ok) throw new Error(`读取书单失败：HTTP ${r.status}`)
    const d = await r.json()
    if (!Array.isArray(d?.books)) throw new Error('书单返回格式不正确')
    _bookPickerList = d.books
    _booksLoaded = true
    _booksFailed = false
  } catch {
    _booksFailed = true   // _booksLoaded 保持 false → 下次调用自动重试
  }
  _booksLoading = false
  return !_booksFailed
}

// 无书界面书单的刷新：先按缓存渲染（避免闪一下空白），拉完再渲染一次
async function refreshNoBookBooks() {
  if (_booksLoading) return
  const p = loadBooks(true)   // 内部同步置 _booksLoading，下面这次渲染就能显示「加载中…」
  renderNoBookList()
  await p
  renderNoBookList()
  // 拉完才知道本机服务通不通 → 底部那一格跟着重算一次（见 renderBottomSlot）
  renderBottomSlot(!_freeMode && !effectiveBookBase())
}

// 书单里的时间：越近说得越口语（今天 / 昨天 / 3 天前），远了才报日期。一排
// "2026/10/8" 既占地方又不好扫；这样一眼能看出"哪几本是最近在读的"。
function fmtBookDate(ts) {
  const t = Number(ts) || 0
  if (!t) return ''
  const d = new Date(t)
  if (Number.isNaN(d.getTime())) return ''
  const midnight = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((midnight(new Date()) - midnight(d)) / 86400000)
  if (days <= 0) return '今天'
  if (days === 1) return '昨天'
  if (days < 30) return `${days} 天前`
  const md = `${d.getMonth() + 1}月${d.getDate()}日`
  return d.getFullYear() === new Date().getFullYear() ? md : `${d.getFullYear()}年${md}`
}

// 书脊色块：一长串书名看着是一堵墙，给每本配一枚"首字色块"就有颜色和辨识度了。
// 颜色按**书 ID**取（改名不会变色），固定六色，只做区分、不承载任何含义。
const SPINE_COLORS = ['#4f8f74', '#5f7ea6', '#9a7550', '#836791', '#6f8055', '#9c6363']
function spineOf(b) {
  const key = String((b && b.base) || (b && b.bookTitle) || '')
  let h = 0
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) | 0
  const title = String((b && b.bookTitle) || '').trim()
  return {
    color: SPINE_COLORS[Math.abs(h) % SPINE_COLORS.length],
    // 中文取首字；西文取头两个字母（一个字母认不出来是哪本）
    text: /^[A-Za-z]/.test(title) ? title.slice(0, 2) : (title.slice(0, 1) || '书'),
  }
}

/**
 * 这本是不是**我们自己阅读器里的书**（书 ID 形如 `rd_<内容哈希>`，见 reader.js 的 readerBookId）。
 * 用于决定"点这一行"该干什么：阅读器里的书应该去读，微信读书的书只能看记录。
 */
function isReaderBook(b) {
  return /^rd_[a-f0-9]{16,64}$/i.test(String((b && b.base) || ''))
}

/**
 * 在阅读器里打开这本书（2026-11）。
 *
 * 为什么要有它：用户实测"我点击第一次共读对话的时候阅读器并没有自己弹出来"。
 * 原因不是坏了，是**从来没有这条动作**——书单里"点一本"一直只做"手动选书 →
 * 看它的讨论记录"，而 `rd_` 那几本（我们阅读器放进去的书）在侧栏里连一个"去读"的
 * 入口都没有。所以这里补一条：交给后台开/切阅读器标签页，并带上 `?open=<hash>`。
 */
async function openInReader(b) {
  const name = b.bookTitle || b.name || ''
  // 书单点击本身就是重新进入的明确意图，不能依赖标签页激活事件（它可能已在前台）。
  _conversationExited = false
  _manualBook = null
  closeBookPicker()
  saveState()
  applyBookContext({ bookId: b.base, bookTitle: name }, 'book-list:主动打开书籍会话', { authoritative: true })
  try {
    const r = await chrome.runtime.sendMessage({ action: 'openReaderBook', base: b.base, name })
    if (r && r.ok) {
      showToast(r.reused ? '已切到阅读器打开这本书' : '已打开阅读器')
      return true
    }
    showToast((r && r.error && r.error.message) || '打不开阅读器页面')
  } catch (e) {
    showToast('打不开阅读器页面：' + String((e && e.message) || e))
  }
  return false
}

// 一条已读书籍（无书界面书单与弹窗共用同一套结构）：
// 整行点击 = 手动查看它的历史记录（pickBook），右侧垃圾桶 = 删掉它的全部存档。
// 版式是**单行**：色块 + 书名（占满）+ 最近更新的时间 —— 两行式在窄侧栏里一行只能
// 装一本书，扫起来太慢。类名沿用弹窗那套 .bp-item / .bi-*（样式在 sidebar.html）。
function buildBookItem(b) {
  const item = document.createElement('div')
  item.className = 'bp-item'
  const spine = spineOf(b)
  const time = fmtBookDate(b.updatedAt)
  const exact = b.updatedAt ? new Date(b.updatedAt).toLocaleDateString() : ''
  const readerBook = isReaderBook(b)
  item.innerHTML =
    `<span class="book-spine" style="background:${spine.color}">${esc(spine.text)}</span>` +
    `<div class="bi-main">` +
      `<div class="bi-title">${esc(b.bookTitle || '（书名未知）')}</div>` +
    `</div>` +
    (time ? `<span class="bi-meta" title="最近更新 ${exact}">${time}</span>` : '') +
    // 阅读器里的书多一枚「去读」：它是点得动的（有原件、能打开），
    // 与微信读书那类"只能看记录"的书在这里分开
    (readerBook ? `<button class="bi-open" title="用 CoRead 阅读器打开">读</button>` : '') +
    // 垃圾桶删的是**记录**，不是那个 PDF 文件——这一点对所有书都成立，所以说明统一。
    // 阅读器里的书要删原件得去阅读器「书库」（见 deleteBook 的注释：两个界面各代表一样东西）
    `<button class="bi-del" title="删除这本书的讨论记录（原件留在阅读器书库里）">${ICON_TRASH}</button>`
  // 阅读器里的书：整行点击 = 去读（那才是用户点它时想干的事）；
  // 微信读书的书：整行点击仍然是看讨论记录（那些书在微读里打开，这里没有原文可读）
  item.addEventListener('click', () => { readerBook ? openInReader(b) : pickBook(b) })
  const openBtn = item.querySelector('.bi-open')
  if (openBtn) openBtn.addEventListener('click', (e) => { e.stopPropagation(); openInReader(b) })
  item.querySelector('.bi-del').addEventListener('click', (e) => {
    e.stopPropagation()  // 不触发行点击的选书
    deleteBook(b)
  })
  return item
}

// 无书界面的已读书籍书单（内联渲染，不用点按钮）：加载中 / 服务未启动 / 空 /
// 无匹配 / 正常书单，五种面貌都在这里定。
// ── 书籍 / 视频两个页签（2026-12）─────────────────────────────────────────
// 视频一天可能几十个，和"读三周的一本书"不是同一种东西，混在一个列表里会被冲垮。
// 现在只把页签立起来：视频列表等代读结果落库后再填，这里先给空态。
let _nbTab = 'books'

/**
 * 视频代读支持哪些站点 —— **界面文案里一律不写站名**，能出现站名的地方只有这里。
 *
 * 为什么：以后新增视频站（如 YouTube）时，只往这张表里加一条，空态、
 * "当前支持"那一行、视频列表右端的来源标签就一起变了；写死在文案里的话得满文件找，
 * 必然漏掉一两处，于是界面上写着"支持 B站"、实际还支持别的，或者反过来。
 *
 * keyTag：对话 key（videoConversationKey）里的站点标记，用来**从历史记录反推站点**。
 * 小红书是 video_xhs_<noteId>，所以 xhs；抖音是 video_dy_<id>，所以 dy；B 站是历史存量的
 * video_<bvid>、没有标记，留空表示"认不出标记时归它"。
 * articleTag：整篇图文用的站点标记（B 站图文是 video_bili_<opus|cv>_<id>），与视频 key 分开，
 * 这样同一站点既能认视频也能认图文，列表右端仍只显示一个站名。
 *
 * 现在三项（B站 / 小红书 / 抖音），所以还没做成下拉 / 站点列表页。
 */
const VIDEO_SITES = [
  { id: 'douyin', name: '抖音', keyTag: 'dy' },
  { id: 'bilibili', name: 'B站', keyTag: '', articleTag: 'bili' },
  { id: 'xiaohongshu', name: '小红书', keyTag: 'xhs' },
]

/** 「当前支持 B站」那一行：站点名全部来自 VIDEO_SITES，站点多了自然排成一片 chip */
function renderVideoSites() {
  const chips = VIDEO_SITES.map(s => '<span class="nb-site">' + esc(s.name) + '</span>').join('')
  return '<div class="nb-sites"><span class="nb-sites-k">当前支持</span>' + chips + '</div>'
}

let _nbTabPinned = false   // 手动选择只对当前视频生效

function setNbTab(tab, { auto = false } = {}) {
  if (tab !== 'books' && tab !== 'video') return
  // 只有用户亲手点的才算"钉住"：自动切换不能覆盖他的选择
  if (!auto) _nbTabPinned = true
  if (_nbTab === tab) return
  _nbTab = tab
  _nbRenderKey = null   // 换页签必须重画，不能让上一个页签的指纹挡住
  for (const el of document.querySelectorAll('.nb-tab')) {
    const on = el.dataset.tab === tab
    el.classList.toggle('on', on)
    el.setAttribute('aria-selected', on ? 'true' : 'false')
  }
  renderNoBookList()
  renderBottomSlot(!_freeMode && !effectiveBookBase())
  // 切回书籍要按当前标签页重新判断要不要显示网页阅读源卡。
  if (tab === 'books') {
    refreshWebBindEntry()
  } else {
    // 切到视频页签：按活动标签页决定视频源卡要不要出现（allowSwitch=false：别反过来再切）
    refreshVideoEntry({ allowSwitch: false })
  }
}

/**
 * 视频页签的界面状态：收起网页阅读源卡，
 * 视频空态由书单区那张居中的卡说明。页签行固定在 DOM 最前，内容增减不影响它的位置。
 */
function applyNbTabState() {
  const video = _nbTab === 'video'
  const favoriteShortcut = document.getElementById('nb-favorite-shortcut')
  if (favoriteShortcut) favoriteShortcut.hidden = !video
  const finderRow = document.getElementById('nb-finder-row')
  if (finderRow) finderRow.hidden = video
  if (video) {
    const webCard = document.getElementById('nb-web-card')
    if (webCard) webCard.hidden = true
  } else {
    // 视频源卡 + 视频列表 + 视频搜索框只属于视频页签。2026-12 实报：切回书籍页签时
    // 列表没藏，那行视频就留在了书籍列表上方（看着像"视频被归到书籍里"）。
    const videoCard = document.getElementById('nb-video-card')
    const videoList = document.getElementById('nb-video-list')
    const videoSearch = document.getElementById('nb-video-search')
    if (videoCard) videoCard.hidden = true
    if (videoList) videoList.hidden = true
    if (videoSearch) videoSearch.hidden = true
  }
}

function ensureNbTabs() {
  const bar = document.getElementById('nb-tabs')
  if (!bar || bar.dataset.bound) return
  bar.dataset.bound = '1'
  bar.addEventListener('click', event => {
    const btn = event.target.closest('.nb-tab')
    if (btn) setNbTab(btn.dataset.tab)
  })
}

let _videoHistory = null      // GET /video-conversations 的结果（null = 还没拉过）
const _videoSending = new Map() // 刚点下的代读，在主程序列表接手之前先显示在侧栏
const _videoRecommendationExpanded = new Set() // 视频列表重绘时保留用户已经展开的评语
let _videoHistoryLoading = false
let _videoHistoryRefreshQueued = false
let _videoHistoryFailed = false   // 上一次拉取失败（服务没起来/断线）：空态要说明"在重试"，不能装成"没有"
let _videoHistoryRetryTimer = 0
let _videoPollTimer = 0       // 有视频在代读时的轮询句柄（进度要一直看得到）

/**
 * 视频代读跑得比较久（几分钟），界面必须一直答得出"它在不在工作"——
 * 用户实报：点完只看到一句 toast，过一会儿就不知道有没有在跑。
 * 状态以**服务端为准**（/video-conversations 的 pending 字段），这样切标签页、
 * 关掉再开侧栏都还在；有 pending 时每 4 秒拉一次直到结束。
 */
function videoPendingInfo(key) {
  const local = _videoSending.get(key)
  return (local?.pending && local) || (_videoHistory || []).find((v) => v.key === key) || null
}
function scheduleVideoPoll() {
  clearTimeout(_videoPollTimer)
  if (!(_videoHistory || []).some((v) => v.pending) && ![..._videoSending.values()].some(v => v.pending)) return
  _videoPollTimer = setTimeout(() => { refreshVideoHistory() }, 4000)
}

/**
 * 视频的封面/时长/UP 主缓存（chrome.storage.local）。
 *
 * 浏览器只留一份显示用副本；本机数据库保存长期资料，重装后从本机恢复。
 * 旧扩展已有的封面和已读标记也会补存；缺失的图片地址仍需从视频页重新获取。
 */
const VIDEO_META_KEY = 'videoMetaCache'
const VIDEO_META_LIMIT = 120
let _videoMetaCache = null
let _videoMetaDirty = {}
let _videoStateSync = Promise.resolve()
let _videoStateTimer = 0
function syncVideoState() {
  _videoStateSync = _videoStateSync.then(async () => {
    await loadVideoMetaCache()
    const viewed = []
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i)
        if (/^coread-video-viewed:\d+$/.test(key) && localStorage.getItem(key) === '1') viewed.push(Number(key.split(':')[1]))
      }
    } catch {}
    const send = async (entries, onlyMissing) => {
      const response = await fetch(`${RECEIVER}/video-meta`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entries, onlyMissing, viewed }),
      })
      if (!response.ok) throw Error('video state save failed')
      const data = await response.json()
      if (!data.entries || !Array.isArray(data.viewed)) throw Error('invalid video state')
      return data
    }
    // 旧浏览器副本只补空值，避免覆盖本机已经更新的地址。
    let data = await send(_videoMetaCache || {}, true)
    const dirty = { ..._videoMetaDirty }
    if (Object.keys(dirty).length) data = await send(dirty, false)
    for (const [key, value] of Object.entries(dirty)) if (_videoMetaDirty[key] === value) delete _videoMetaDirty[key]
    _videoMetaCache = { ...data.entries, ..._videoMetaDirty }
    try {
      for (const id of data.viewed) localStorage.setItem('coread-video-viewed:' + id, '1')
      await chrome.storage.local.set({ [VIDEO_META_KEY]: _videoMetaCache })
    } catch {}
    if (_nbTab === 'video') paintVideoHistory()
  }).catch(() => {
    // 服务未启动时保留本地资料，稍后重试，不把视频列表误报为空。
    clearTimeout(_videoStateTimer)
    _videoStateTimer = setTimeout(() => { syncVideoState() }, 5000)
  })
  return _videoStateSync
}
async function loadVideoMetaCache() {
  if (_videoMetaCache) return
  try {
    const data = await chrome.storage.local.get(VIDEO_META_KEY)
    _videoMetaCache = data?.[VIDEO_META_KEY] || {}
  } catch { _videoMetaCache = {} }
}
function rememberVideoMeta(bvid, meta) {
  if (!bvid || !meta) return
  if (!_videoMetaCache) _videoMetaCache = {}
  const prev = _videoMetaCache[bvid] || {}
  const next = { ...prev }
  for (const k of ['cover', 'duration', 'owner']) if (meta[k]) next[k] = meta[k]
  next.ts = Date.now()
  if (JSON.stringify(prev) === JSON.stringify(next)) return
  _videoMetaCache[bvid] = next
  _videoMetaDirty[bvid] = next
  clearTimeout(_videoStateTimer)
  _videoStateTimer = setTimeout(() => { syncVideoState() }, 250)
  const keys = Object.keys(_videoMetaCache)
  if (keys.length > VIDEO_META_LIMIT) {
    keys.sort((a, b) => (Number(_videoMetaCache[a].ts) || 0) - (Number(_videoMetaCache[b].ts) || 0))
    for (const old of keys.slice(0, keys.length - VIDEO_META_LIMIT)) delete _videoMetaCache[old]
  }
  try { chrome.storage.local.set({ [VIDEO_META_KEY]: _videoMetaCache }) } catch {}
}

/** 从对话 key 反推 bvid：video_BV1xx / video_BV1xx_p2（只用于 B 站补封面） */
function videoBvidOfKey(key) {
  return String(key || '').match(/^video_(BV[0-9A-Za-z]+)/)?.[1] || ''
}

/**
 * 视频元信息缓存的 key：B 站用 bvid（沿用旧缓存，不失效），小红书用 xhs_<noteId>，
 * 抖音用 dy_<作品编号>（没有编号的推荐流用 dy_feed_<媒体摘要>）。
 * 历史记录 key 形如 video_BV1xx / video_xhs_<24hex> / video_dy_<…>，两个方向都要能对上：
 * 画列表时从 key 反推，刚取完字幕时从结果对象取。
 */
function videoMetaKeyOfKey(key) {
  const k = String(key || '')
  const bvid = k.match(/^video_(BV[0-9A-Za-z]+)/)?.[1]
  if (bvid) return bvid
  const dy = k.match(/^video_dy_(\d{15,25})$/)?.[1]
  if (dy) return 'dy_' + dy
  const dyFeed = k.match(/^video_dy_(feed_[a-f0-9]{24})$/)?.[1]
  if (dyFeed) return 'dy_' + dyFeed
  const noteId = k.match(/^video_xhs_([0-9a-f]{24})$/i)?.[1]
  return noteId ? 'xhs_' + noteId.toLowerCase() : ''
}

function videoMetaKeyOfSource(src) {
  if (!src) return ''
  const bvid = String(src.bvid || '').trim()
  if (/^BV[0-9A-Za-z]+$/.test(bvid)) return bvid
  const noteId = String(src.noteId || '').trim().toLowerCase()
  if (src.site === 'xiaohongshu' && /^[0-9a-f]{24}$/.test(noteId)) return 'xhs_' + noteId
  const douyinId = String(src.douyinId || src.id || '').trim()
  if (src.site === 'douyin' && /^\d{15,25}$/.test(douyinId)) return 'dy_' + douyinId
  const feedKey = String(src.feedKey || '').trim()
  if (src.site === 'douyin' && /^feed_[a-f0-9]{24}$/.test(feedKey)) return 'dy_' + feedKey
  return ''
}

async function rememberVideoSourceMeta(src) {
  if (!src) return
  const metaKey = videoMetaKeyOfSource(src)
  if (!metaKey || !(src.cover || src.duration || src.owner)) return
  await loadVideoMetaCache()
  rememberVideoMeta(metaKey, { cover: src.cover, duration: src.duration, owner: src.owner })
  if (_nbTab === 'video') paintVideoHistory()
}

/**
 * 从对话 key 反推来源站点（列表右端要标"这条来自哪个站"）。key 由 videoConversationKey 生成：
 * video_<bvid>[_pN]（B站，历史存量没有站点标记）/ video_bili_<opus|cv>_<id>（B站图文）/
 * video_xhs_<noteId>（小红书）/ video_dy_<…>（抖音）。
 * 标记来自 VIDEO_SITES.keyTag —— 以后加站只改那张表，这里不用动。
 * 认不出返回 null（不标），**不要默认成 B站**：标错了比不标更误导。
 */
function videoSiteOfKey(key) {
  const k = String(key || '')
  for (const s of VIDEO_SITES) {
    if (s.articleTag) {
      const articlePrefix = 'video_' + s.articleTag + '_'
      if (k.length > articlePrefix.length && k.startsWith(articlePrefix)) return s
    }
    if (!s.keyTag) continue
    const prefix = 'video_' + s.keyTag + '_'
    // 前缀后面必须还有 id（video_xhs_ 这种空壳不算，正常流程也产生不出来）
    if (k.length > prefix.length && k.startsWith(prefix)) return s
  }
  // 没有站点标记 = B站（videoConversationKey 给 B站用的是 video_<bvid>，历史记录都是这个形状）
  if (/^video_BV[0-9A-Za-z]+(_p\d+)?$/.test(k)) return VIDEO_SITES.find((s) => !s.keyTag) || null
  return null
}

/** 代读列表里一条记录的来源类型；只按 key 判，不碰页面上下文。 */
function videoKindOfKey(key) {
  const k = String(key || '')
  if (/^video_bili_(?:opus|cv)_\d{1,25}$/.test(k)) return 'article'
  if (/^video_xhs_[0-9a-f]{24}$/i.test(k)) return 'note'
  return 'video'
}

/** 列表和删除确认里的类型词；让图文/笔记不再被说成"视频"。 */
function videoKindWords(key) {
  const kind = videoKindOfKey(key)
  if (kind === 'article') return { noun: '图文', measure: '篇', page: '图文页', action: '代读这篇图文', fallback: '图文代读' }
  if (kind === 'note') return { noun: '笔记', measure: '条', page: '笔记页', action: '代读整条笔记', fallback: '笔记代读' }
  return { noun: '视频', measure: '支', page: '视频页', action: '代读整个视频', fallback: '视频代读' }
}

function videoRetryHint(key) {
  const kind = videoKindOfKey(key)
  if (kind === 'article') return '回到图文页重新点「代读这篇图文」可以重试。'
  if (kind === 'note') return '回到笔记页重新点「代读整条笔记」可以重试。'
  return '在视频页重新点「代读整个视频」可以重试。'
}

/** 列表里的字数：过千用"千字"，别让 3609 这种数字占满一行 */
function fmtChars(n) {
  const v = Math.round(Number(n) || 0)
  if (!v) return ''
  return v < 1000 ? v + ' 字' : (v / 1000).toFixed(1).replace(/\.0$/, '') + ' 千字'
}
/** 时长角标：mm:ss（超过一小时 h:mm:ss） */
function fmtDuration(sec) {
  const s0 = Math.max(0, Math.floor(Number(sec) || 0))
  if (!s0) return ''
  const h = Math.floor(s0 / 3600)
  const m = Math.floor((s0 % 3600) / 60)
  const s = s0 % 60
  const pad = (x) => String(x).padStart(2, '0')
  return h ? h + ':' + pad(m) + ':' + pad(s) : m + ':' + pad(s)
}

/**
 * 视频列表拉取失败（本机服务重启中/断线）时**不能**把结果当成"没有代读过视频"缓存下来：
 * 2026-12-09 用户实报——重启 CoRead 后先打开侧栏，第一拉刚好赶在接收端起来之前失败，
 * 列表就一直空着，直到重新发起一次代读才恢复。现在记失败态、按 3 秒重试，空态文案也分开写。
 */
function scheduleVideoHistoryRetry() {
  clearTimeout(_videoHistoryRetryTimer)
  if (!_videoHistoryFailed || _nbTab !== 'video') return
  _videoHistoryRetryTimer = setTimeout(() => { refreshVideoHistory() }, 3000)
}

/**
 * 「代读过的视频」列表（2026-12）。视频代读的对话按 video_<bvid> / video_xhs_<noteId> / video_dy_<…> 存，
 * **不是书**——混进书籍列表会让用户以为刚读的视频是一本书（用户实报）。它有自己的入口。
 * 空列表时退回原来那张居中空态。
 */
async function refreshVideoHistory() {
  if (_videoHistoryLoading) {
    _videoHistoryRefreshQueued = true
    return
  }
  _videoHistoryLoading = true
  try {
    await loadVideoMetaCache()
    await syncVideoState()
    // 只有提交确认之后发出的列表请求，才可以接手侧栏里的新任务。
    const submitted = [..._videoSending.values()].filter(v => v.pending)
    const resp = await fetch(`${RECEIVER}/video-conversations`)
    const data = await resp.json()
    if (!resp.ok) throw Error(`HTTP ${resp.status}`)
    _videoHistory = Array.isArray(data?.videos) ? data.videos : []
    const keys = new Set(_videoHistory.map(v => v.key))
    for (const row of submitted) {
      if (keys.has(row.key) && _videoSending.get(row.key) === row) _videoSending.delete(row.key)
    }
    _videoHistoryFailed = false
    await ensureVideoCovers(_videoHistory)
    await syncVideoState()
  } catch {
    _videoHistoryFailed = true   // 保留旧列表（如果有）：不能用一次失败抹掉已经显示出来的记录
    if (_videoHistory === null) _videoHistory = []
  } finally {
    _videoHistoryLoading = false
    paintVideoHistory()
    paintVideoCard()
    scheduleVideoPoll()
    scheduleVideoHistoryRetry()
    if (_videoHistoryRefreshQueued) {
      _videoHistoryRefreshQueued = false
      void refreshVideoHistory()
    }
  }
}

/**
 * 补封面：列表里缺封面/时长的视频，找任意一个 B 站标签页让页面脚本去查。
 * 侧栏页直接 fetch api.bilibili.com 会被 CORS 拦（manifest 只授了 www.bilibili.com），
 * 而页面上下文带登录态、同源，查询不受限。查不到就保持占位块，不影响列表本身。
 */
async function ensureVideoCovers(items) {
  const missing = [...new Set((items || []).map((v) => videoBvidOfKey(v.key))
    .filter((bvid) => bvid && !((_videoMetaCache || {})[bvid] || {}).cover))].slice(0, 12)
  if (!missing.length) return
  let tabs = []
  try { tabs = await chrome.tabs.query({ url: 'https://www.bilibili.com/*' }) } catch { return }
  const tab = tabs.find((t) => t && t.id)
  if (!tab) return
  const ans = await chrome.tabs.sendMessage(tab.id, { action: 'coreadVideoCovers', bvids: missing }).catch(() => null)
  if (!ans || !ans.ok || !ans.covers) return
  for (const [bvid, meta] of Object.entries(ans.covers)) rememberVideoMeta(bvid, meta)
}

/** 抖音页面的作品详情里带着封面；分栏或列表里的画面不能保证每次都有，这里向页面要一次。 */
async function fetchDouyinCover(tabId, url, id, src) {
  if (!/^\d{15,25}$/.test(String(id || ''))) return
  let answer
  try {
    answer = await chrome.tabs.sendMessage(tabId, { action: 'coreadDouyinCover', id })
  } catch {
    if (!await ensureVideoScript(tabId, url)) return
    answer = await chrome.tabs.sendMessage(tabId, { action: 'coreadDouyinCover', id }).catch(() => null)
  }
  const cover = String(answer?.cover || '')
  const duration = Number(answer?.duration) || 0
  if (_videoSource !== src) return
  let changed = false
  if (/^https:\/\//.test(cover) && !src.cover) { src.cover = cover; changed = true }
  if (duration > 0 && duration !== Number(src.duration)) { src.duration = duration; changed = true }
  if (!changed) return
  await rememberVideoSourceMeta(src)
}

function videoResultIsUnread(id) {
  if (!(Number(id) > 0)) return false
  try { return localStorage.getItem('coread-video-viewed:' + id) !== '1' } catch { return false }
}

let _videoReplyObserver
function observeVideoReply(el) {
  if (!el.dataset.book?.startsWith('video_') || !videoResultIsUnread(el.dataset.messageId)) return
  _videoReplyObserver ??= new IntersectionObserver(entries => {
    if (document.visibilityState !== 'visible') return
    let changed = false
    for (const { target, intersectionRect } of entries) {
      if (intersectionRect.height <= 0 || !target.isConnected || !msgInCurrentContext(target)) continue
      _videoReplyObserver.unobserve(target)
      const id = target.dataset.messageId
      if (!videoResultIsUnread(id)) continue
      try {
        localStorage.setItem('coread-video-viewed:' + id, '1')
        changed = true
      } catch {}
    }
    if (changed) void syncVideoState()
  }, { root: document.getElementById('msgs') })
  _videoReplyObserver.observe(el)
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !_videoReplyObserver) return
  // 侧栏隐藏时出现的回复，回来后重新判断是否进入可见区域。
  for (const el of nodesInContext()) {
    _videoReplyObserver.unobserve(el)
    observeVideoReply(el)
  }
})

window.addEventListener('storage', event => {
  if (event.key?.startsWith('coread-video-viewed:')) {
    syncVideoState()
    if (_nbTab === 'video') paintVideoHistory()
  }
})

function videoListRows(history, localRows, queue) {
  const pending = history.filter(v => v.pending)
  const pendingKeys = new Set(pending.map(v => v.key))
  const sending = [...localRows].reverse().filter(v => !pendingKeys.has(v.key))
  const sendingKeys = new Set(sending.map(v => v.key))
  const waiting = queue.filter(v => !sendingKeys.has(v.key))
  const shown = new Set([...pending, ...sending, ...waiting].map(v => v.key))
  return [...sending, ...pending, ...waiting, ...history.filter(v => !shown.has(v.key))]
}

// 点击时立即按视频记住开合状态。评语和深读按钮的点击都不应触发整行的打开操作。
function videoRecommendationPanel(v, failed) {
  const { score, recommended, comment, qualityComment, personalComment, qualityScore, personalScore } = v.recommendation
  const rec = document.createElement('div')
  rec.className = 'nv-recommendation' + (recommended ? ' is-positive' : '')
  rec.title = '' // 不继承整行“打开代读结果”的提示
  rec.addEventListener('click', event => event.stopPropagation())

  const qualityLabel = v.recommendation.scope === 'note' ? '内容质量' : '视频质量'
  const parts = [[qualityLabel, qualityComment], ['对你而言', personalComment]]
    .filter(([, body]) => body?.trim())
  const hasComment = parts.length > 0 || !!comment?.trim()
  const summary = document.createElement(hasComment ? 'button' : 'span')
  summary.className = 'nv-recommendation-summary'
  // 折叠行只留结论：推荐 / 不推荐。分数、分项和评语都收进展开里，
  // 列表负责扫；强调色留给右侧唯一的动作。
  const verdict = document.createElement('span')
  verdict.className = 'nv-recommendation-verdict' + (recommended ? ' is-positive' : '')
  const mark = document.createElement('span')
  mark.className = 'nv-recommendation-mark'
  mark.setAttribute('aria-hidden', 'true')
  mark.innerHTML = recommended
    ? '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="m2.2 6.2 2.3 2.3 5.3-5.2"/></svg>'
    : '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M2.2 6h7.6"/></svg>'
  const word = document.createElement('span')
  word.textContent = recommended ? '推荐' : '不推荐'
  verdict.append(mark, word)
  // 结论和箭头同属一组：换行时箭头不会掉到下一行单独站着。
  const advice = document.createElement('span')
  advice.className = 'nv-recommendation-advice'
  advice.append(verdict)
  summary.append(advice)
  rec.append(summary)

  if (hasComment) {
    const arrow = document.createElement('span')
    arrow.className = 'nv-recommendation-chevron'
    arrow.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>'
    advice.append(arrow)
    // 展开 / 收起做连续的高度与透明度过渡：外层 0fr↔1fr，内层 overflow:hidden。
    // hidden 仍由这里逐帧切换（收起时 aria-hidden 同步为 true），测试与无障碍树看到的都是真实状态。
    const body = document.createElement('div')
    body.id = 'nv-comment-' + v.key
    body.className = 'nv-recommendation-body'
    const clip = document.createElement('div')
    clip.className = 'nv-recommendation-clip'
    const text = document.createElement(parts.length ? 'dl' : 'p')
    text.className = 'nv-recommendation-comment'
    if (!parts.length) text.textContent = comment
    for (const [label, bodyText] of parts) {
      const title = document.createElement('dt')
      title.textContent = label
      const detail = document.createElement('dd')
      detail.textContent = bodyText
      // 分项分放在对应小标题的右边（「视频质量 70 分」），不等到整段评语说完。
      const dimensionScore = label === qualityLabel ? qualityScore : personalScore
      if (Number.isInteger(dimensionScore)) {
        const points = document.createElement('span')
        points.className = 'nv-recommendation-part-score'
        points.textContent = `${dimensionScore} 分`
        points.title = `${label}评分：${dimensionScore}`
        title.append(points)
      }
      text.append(title, detail)
    }
    // 综合推荐度仍放在评语之后，给整段判断收尾；分项分跟着各自的小标题。
    const total = document.createElement('p')
    total.className = 'nv-recommendation-total'
    total.textContent = `推荐度 ${score} / 100`
    clip.append(text, total)
    if (Number(v.recommendationId) > 0) {
      const source = document.createElement('button')
      source.type = 'button'
      source.className = 'nv-source'
      source.textContent = v.recommendation.scope === 'note' ? '查看原文' : '查看字幕原文'
      source.title = v.recommendation.scope === 'note' ? '打开这条笔记的原文' : '打开这份推荐依据的字幕原文'
      source.addEventListener('click', event => {
        event.stopPropagation()
        void openVideoReadingResult(v.recommendationId, v.title)
      })
      clip.append(source)
    }
    body.append(clip)
    rec.append(body)
    summary.type = 'button'
    summary.setAttribute('aria-controls', body.id)
    summary.setAttribute('aria-label', `推荐度 ${score} / 100，建议：${recommended ? '推荐' : '不推荐'}，评语`)
    const sync = () => {
      const open = _videoRecommendationExpanded.has(v.key)
      body.hidden = !open
      body.setAttribute('aria-hidden', String(!open))
      summary.setAttribute('aria-expanded', String(open))
      summary.title = open ? '收起评语' : '展开评语'
    }
    sync()
    summary.addEventListener('click', () => {
      if (body.hidden) _videoRecommendationExpanded.add(v.key)
      else _videoRecommendationExpanded.delete(v.key)
      sync()
      // 只在用户亲手展开时露出被底边挡住的文字，后台刷新不滚动列表。
      if (!body.hidden) rec.scrollIntoView({ block: 'nearest' })
    })
  }
  if (!failed) {
    const deep = document.createElement('button')
    deep.type = 'button'
    deep.className = 'nv-deep'
    deep.textContent = v.pending ? '代读中…' : v.latestId > v.recommendationId ? '查看代读' : '深度代读'
    deep.disabled = !!v.pending
    deep.addEventListener('click', () => { void startDeepVideoReading(v) })
    rec.append(deep)
  }
  return rec
}

function paintVideoHistory({ revealNewReading = false } = {}) {
  const listEl = document.getElementById('nb-video-list')
  const msgEl = document.getElementById('nb-empty')
  const searchEl = document.getElementById('nb-video-search')
  if (!listEl) return
  // 这只属于视频页签：书籍页签下什么都不画（否则会漏到书单上方，2026-12 实报）
  if (_nbTab !== 'video') {
    listEl.hidden = true
    if (searchEl) searchEl.hidden = true
    return
  }
  const history = _videoHistory || []
  const queue = window.coreadFavoriteQueue?.(history) || []
  const all = videoListRows(history, _videoSending.values(), queue)
  // 页签行右端的计数：书籍页签显示本数，视频页签显示支数（同一个元素，2026-12 用户要求）。
  // 搜索时也显示总数（和书籍页签一致：计数说的是"有多少"，不是"筛出了多少"）。
  const countEl = document.getElementById('nb-books-count')
  if (countEl) {
    countEl.textContent = all.length ? String(all.length) : ''
    countEl.hidden = !all.length
  }
  // 视频页签也始终显示搜索框（2026-12 用户要求）：没有记录时也保留入口，不按数量隐藏。
  if (searchEl) searchEl.hidden = false
  const q = (searchEl ? searchEl.value : '').trim().toLowerCase()
  const items = q ? all.filter(v => v.preparing || v.pending || String(v.title || '').toLowerCase().includes(q)) : all
  if (!all.length) {
    listEl.hidden = true
    listEl.innerHTML = ''
    if (msgEl) {
      // 空态占满书单区居中：一片空白比一行字更让人以为坏了
      msgEl.className = 'nb-msg'
      msgEl.innerHTML = _videoHistoryFailed
        // 拉取失败 ≠ 没有记录：重启主程序后第一拉经常赶在接收端起来之前，不能骗用户说"没读过"
        ? '<span class="nb-badge lg"><svg><use href="#nb-video-glyph"></use></svg></span>' +
          '<div class="nb-msg-title">还没连上本机服务</div>' +
          '<div class="nb-msg-sub">已代读的记录会在连接恢复后显示。正在重试…</div>'
        : '<span class="nb-badge lg"><svg><use href="#nb-video-glyph"></use></svg></span>' +
          '<div class="nb-msg-title">还没有代读记录</div>' +
          '<div class="nb-msg-sub">打开视频、笔记或图文发起代读，也可以绑定收藏夹</div>' +
          renderVideoSites()
      msgEl.hidden = false
      syncVideoEmptyCopy()
    }
    return
  }
  // 有视频、但没有一条命中搜索词：要说"没有匹配"，不能说"还没有代读过视频"
  if (!items.length) {
    listEl.hidden = true
    listEl.innerHTML = ''
    if (msgEl) {
      msgEl.className = 'nb-msg'
      msgEl.innerHTML =
        '<span class="nb-badge lg"><svg><use href="#nb-video-glyph"></use></svg></span>' +
        '<div class="nb-msg-title">没有匹配的记录</div>' +
        '<div class="nb-msg-sub">换个词试试</div>'
      msgEl.hidden = false
      syncVideoEmptyCopy()
    }
    return
  }
  if (msgEl) msgEl.hidden = true
  listEl.hidden = false
  let index = 0
  for (const v of items) {
    const words = videoKindWords(v.key)
    const metaKey = videoMetaKeyOfKey(v.key)
    const cached = (metaKey && _videoMetaCache && _videoMetaCache[metaKey]) || {}
    // 当前正在看的这支视频，content script 刚取回过封面，比缓存还新
    const liveKey = videoMetaKeyOfSource(_videoSource)
    const live = metaKey && liveKey === metaKey && _videoSource && !_videoSource.error ? _videoSource : null
    const cover = cached.cover || v.cover || (live && live.cover) || ''
    const duration = Number(cached.duration || (live && live.duration) || 0)
    const owner = String(cached.owner || (live && live.owner) || '')
    const row = document.createElement('div')
    row.className = 'nv-item'
    // 失败态：这场代读一次成功的结果都没有（服务端 failed 字段，见 receiver 的 /video-conversations）。
    // 判定收在这里，画行、鼠标提示、点击三处共用同一个结论，不各算一遍。
    const failed = !!v.failed && !v.pending && !v.latestId
    const unreadResult = !v.pending && videoResultIsUnread(v.latestId)
    const unreadReply = videoResultIsUnread(v.latestReplyId)
    // 推荐结果本身也能点开：打开时按推荐结果编号读回当时的字幕 / 笔记原文。
    // 已经做过深度代读的项仍优先打开最新的代读结果。
    const recommendationSourceId = !v.pending && Number(v.recommendationId) > 0 ? Number(v.recommendationId) : 0
    const sourceLabel = v.recommendation?.scope === 'note' ? '原文' : '字幕原文'
    row.classList.toggle('nv-unread', unreadResult || unreadReply)
    row.dataset.id = v.pending ? '' : String(v.latestId || recommendationSourceId || '')
    row.dataset.key = String(v.key || '')
    // 点开结果页时把标题带过去：新标签页一出现就能显示是哪支视频，而不是笼统的“代读”
    row.dataset.title = String(v.title || '')
    row.dataset.pending = v.pending ? '1' : ''
    row.dataset.failed = failed ? '1' : ''
    // 服务端确认这条失败还能重试（提问停在 failed、失败回复带 reply_to）才给按钮；
    // 老数据/异常中断没法重试的行仍然只给「回原页面」的提示。
    const canRetry = failed && Number(v.failedReplyId) > 0
    if (canRetry) row.dataset.replyId = String(v.failedReplyId)
    if (failed) row.dataset.error = String(v.lastError || '')
    if (failed) row.dataset.failedKind = v.recommendationFailed
      ? (v.recommendationErrorKind === 'balance' ? 'balance' : 'recommendation') : 'reading'
    // 失败态必须有自己的措辞：这时候既没有上次结果、也不是在跑，说"还没有结果"会让人
    // 以为再等等就有（2026-12 用户实报"这一项点不开"，就是这么被误读的）。
    row.title = v.preparing || v.pending ? '' : unreadReply
      ? '这条视频有新的 AI 回复，打开后可在侧栏对话查看'
      : v.favoritePhase
      ? [v.favoritePhase, v.error].filter(Boolean).join(' · ')
      : failed
        ? (v.recommendationFailed && v.recommendationErrorKind === 'balance'
          ? '模型 API 余额不足（402 Insufficient Balance），充值后点「重试」重新获取推荐度'
          : '这次代读失败了' + (String(v.lastError || '').trim() ? '：' + String(v.lastError).trim().slice(0, 80) : '')
            + '（打开原页面可重新发起代读）')
        : (unreadResult ? '代读结果尚未浏览' : v.latestId ? '打开最近一次代读结果' : v.recommendation ? '打开' + sourceLabel + '（点右侧「深度代读」可继续代读）' : '这份代读还没有结果')
    // 缩略图（4:3）：有封面用封面；没有（或加载失败）**直接写"暂无封面"**——
    // 用户明确否掉了"看起来像正在加载"的两版（色块+首字、渐变+播放键）。
    const thumb = document.createElement('span')
    thumb.className = 'nv-thumb'
    const thumbWrap = document.createElement('span')
    thumbWrap.className = 'nv-thumb-wrap'
    thumbWrap.appendChild(thumb)
    const drawFallback = () => {
      thumb.classList.add('no-cover')
      const box = document.createElement('span')
      box.className = 'nv-fallback'
      box.innerHTML = '<svg class="nv-fallback-icon" viewBox="0 0 24 24" aria-hidden="true">'
        + '<rect x="3" y="5.6" width="18" height="12.8" rx="2.6" fill="none" stroke="currentColor" stroke-width="2"/>'
        + '<path d="M10.4 9.3 15.2 12l-4.8 2.7z" fill="currentColor"/></svg>'
        + '<span class="nv-fallback-text">暂无封面</span>'
      thumb.insertBefore(box, thumb.firstChild)   // 插在时长角标前面（角标是绝对定位，不影响布局）
    }
    if (cover) {
      const img = document.createElement('img')
      img.alt = ''
      img.loading = 'lazy'
      // 封面来自 B 站 / 小红书 / 抖音的图床。小红书图床对跨站来源更挑剔，统一不带 Referer，
      // 免得侧栏（chrome-extension://）的 Referer 被 CDN 当成盗链拒掉，白丢一张封面。
      img.referrerPolicy = 'no-referrer'
      img.src = cover
      img.addEventListener('error', () => { img.remove(); drawFallback() })
      thumb.appendChild(img)
    } else drawFallback()
    if (duration) {
      const badge = document.createElement('span')
      badge.className = 'nv-dur'
      badge.textContent = fmtDuration(duration)
      thumb.appendChild(badge)
    }
    const main = document.createElement('span')
    main.className = 'nv-main'
    const titleText = String(v.title || words.fallback)
    // 整行点击只是鼠标捷径；有结果可打开（失败时可说明原因）才把标题做成真按钮，
    // 键盘 Tab 能到、Enter/Space 能开。没动作的行保持普通文字，不塞一个按了没反应的按钮。
    const titleCanAct = !v.pending && !_videoSending.has(v.key) && (Number(v.latestId) > 0 || recommendationSourceId > 0 || failed)
    const title = document.createElement(titleCanAct ? 'button' : 'div')
    title.className = 'nv-title'
    title.textContent = titleText
    if (titleCanAct) {
      title.type = 'button'
      title.setAttribute('aria-label', Number(v.latestId) > 0
        ? `打开「${titleText}」的代读结果`
        : recommendationSourceId > 0 ? `打开「${titleText}」的${sourceLabel}`
          : `查看「${titleText}」这次代读失败的原因`)
    }
    // 元信息一行：作者·字数·日期（或代读进度）在左，**来源站点在右**，删除按钮钉在最右端。
    //
    // 来源站是"元信息"，不是标题的一部分。第一版把它放在标题那一行右端（2026-12 用户否掉
    // "不太好看"）：380px 下标题少了 44px、300px 下少了 77px，标题的省略号还会顶到站名旁边，
    // 像两列硬挤在一起；元信息行也被挤得换行，行高从 92px 涨到 95~116px 不等。
    // 现在放回元信息这一行（HIG：层级靠"这一行是什么"决定，动作/标注不侵占内容宽度），
    // 标题拿回整行宽度，元信息固定一行、长了省略，行高回到统一。
    const meta = document.createElement('span')
    meta.className = 'nv-meta'
    const metaText = document.createElement('span')
    metaText.className = 'nv-meta-text'
    if (v.preparing) {
      meta.classList.add('pending')
      metaText.textContent = v.preparing
    } else if (v.favoritePhase) {
      if (v.fetching) meta.classList.add('pending')
      metaText.textContent = v.favoritePhase
    } else if (v.pending) {
      // 正在代读：用运行态替换日期。有逐段进度就显示"5/19 · 段标题"（2026-12-09），
      // 还没开始分段/旧主程序没有进度通道时退回已跑时长 —— 用户要能一直看见"它在工作"。
      meta.classList.add('pending')
      const sec = Math.max(0, Math.round((Date.now() - Number(v.pendingSince || Date.now())) / 1000))
      const progress = v.progress && Number(v.progress.total) > 0 ? v.progress : null
      metaText.textContent = v.recommendationPending
        ? '● 正在获取推荐度…' + (sec >= 3 ? ` 已 ${sec} 秒` : '')
        : progress
          ? '● ' + readingProgressLabel(progress) + (sec >= 60 ? `（${Math.floor(sec / 60)} 分钟）` : '')
          : '● 正在代读…' + (sec >= 3 ? ` 已 ${sec} 秒` : '')
    } else if (failed) {
      // 一次都没成功的行（2026-12）：和运行态一样用"●"占住元信息行，但换成失败的字和色。
      // 不写作者/字数——那是"读完了"的信息，摆在失败旁边会让人以为只是打不开内容。
      meta.classList.add('failed')
      const failedLabel = v.recommendationFailed
        ? (v.recommendationErrorKind === 'balance' ? '● 余额不足' : '● 推荐失败')
        : '● 代读失败'
      if (v.recommendationFailed && v.recommendationErrorKind === 'balance') {
        metaText.title = '模型 API 余额不足，充值后点「重试」重新获取推荐度'
      }
      metaText.textContent = failedLabel + (fmtBookDate(v.failedAt || v.updatedAt) ? ' · ' + fmtBookDate(v.failedAt || v.updatedAt) : '')
    } else {
      metaText.textContent = [
        owner,
        fmtChars(v.chars) ? '约 ' + fmtChars(v.chars) : '',
        Number(v.count) > 1 ? v.count + ' 次代读' : '',
        fmtBookDate(v.updatedAt),
      ].filter(Boolean).join(' · ')
    }
    // 来源站点：站名只来自 VIDEO_SITES；认不出就整串不渲染 —— 别瞎猜成 B站，标错比不标更误导。
    // 样式上不分站（2026-12 用户定调：只用灰色，不做站点品牌色），所以这里不挂 data-site。
    const site = videoSiteOfKey(v.key)
    const siteEl = document.createElement('span')
    siteEl.className = 'nv-site'
    if (site) siteEl.textContent = site.name
    else siteEl.hidden = true
    // 删除：连带这场对话里的代读结果一起删（每行一个，平时隐形）。
    // 它和来源站共用元信息行右端那一格：平时显示站名，悬停/键盘聚焦时淡出站名、淡入垃圾桶，
    // 不额外占宽、也不让布局跳动（苹果列表行处理"尾部元信息 ⇄ 尾部动作"的常见做法）。
    const del = document.createElement('button')
    del.type = 'button'
    del.className = 'nv-del'
    del.title = `删除这${words.measure}${words.noun}的全部记录`
    del.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg>'
    del.addEventListener('click', (e) => { e.stopPropagation(); deleteVideoConversation(v) })
    meta.append(metaText)
    if (v.transcription || (v.fetching && v.favoriteSite)) {
      const stop = document.createElement('button')
      stop.type = 'button'
      stop.className = 'nv-retry'
      stop.textContent = '停止'
      stop.title = '停止这次代读，保留已经转写的片段'
      stop.disabled = !!v.transcription?.signal.aborted
      stop.addEventListener('click', async event => {
        event.stopPropagation()
        if (!v.favoriteSite) return stopVideoTranscription(v)
        stop.disabled = true
        try {
          const result = await chrome.runtime.sendMessage({ action: 'coreadFavoriteBinding',
            operation: 'stop', site: v.favoriteSite, id: v.favoriteId })
          if (!result?.ok) throw Error(result?.error || '停止失败，请重试')
          showToast('已停止这条收藏的代读')
        } catch (error) {
          stop.disabled = false
          showToast(error.message, true)
        }
      })
      meta.append(stop)
    }
    if (canRetry) {
      const retryBtn = document.createElement('button')
      retryBtn.type = 'button'
      retryBtn.className = 'nv-retry'
      retryBtn.textContent = '重试'
      retryBtn.title = v.recommendationFailed
        ? (v.recommendationErrorKind === 'balance'
          ? '模型 API 余额不足，充值后用已保存的字幕重试获取推荐度'
          : '使用已保存的字幕重新获取推荐度')
        : '用已保存的正文重新代读，不用回原页面'
      retryBtn.addEventListener('click', (e) => { e.stopPropagation(); retryVideoReading(v, retryBtn) })
      meta.append(retryBtn)
    }
    meta.append(siteEl)
    if (!v.favoritePhase && !_videoSending.has(v.key)) {
      meta.append(del)
      row.classList.add('nv-has-del') // 粗指针下给常显的删除按钮让出 44px
    }
    main.append(title, meta)
    row.append(thumbWrap, main)
    const current = listEl.children[index++]
    if (Number.isFinite(v.recommendation?.score)) {
      row.dataset.recommendationId = String(v.recommendationId)
      // 结论按钮留在标题列原来的位置；展开后的评语由面板自己向左铺满整行
      // （样式见 .nv-recommendation-body），不移动「推荐 / 不推荐」标签。
      main.append(videoRecommendationPanel(v, failed))
      // 同一任务只更新秒数或进度时，保留评语上的选区和键盘焦点。
      // pendingSince 也是删除按钮要停止的任务编号，换了任务就要换掉旧按钮。
      if (v.pending) {
        row.dataset.pendingSince = String(v.pendingSince)
        if (current?.dataset.key === v.key && current.dataset.pendingSince === row.dataset.pendingSince) {
          const progress = current.querySelector('.nv-meta-text')
          if (progress && progress.textContent !== metaText.textContent) progress.textContent = metaText.textContent
        }
      }
      if (current?.isEqualNode(row)) continue
    }
    if (current) current.replaceWith(row)
    else listEl.appendChild(row)
  }
  while (listEl.children.length > items.length) listEl.lastElementChild.remove()
  if (revealNewReading) listEl.scrollTop = 0
}

/**
 * 删除列表里的一个视频项（2026-12 用户定调；2026-12-26 按“先推荐、可选深度代读”重新划清）：
 * 这里是**删整项**，推荐结论、深度代读和这场对话一起删。只删深度代读的入口在结果页的
 * 「删除代读」，那条路会保留推荐结论，列表项回到“只有推荐”的状态（见 receiver /guided-reading）。
 *
 * 整项删除要连带该对话里所有用户可见内容，所以删整个对话就够；
 * 不逐个删结果——那种"删了列表项、结果页还在"的半删法更容易把人绕晕。
 *
 * 正在代读时删除 = **先停止，再删除**（2026-12 用户定调）：删除动作本身只是删库，
 * 不会打断 agent 那头已经跑起来的任务；不先发停止信号的话，结果会在删完之后照常写回、
 * 并可能自动弹出一个"已删项"的结果页。停止是异步的（agent 走到下一个检查点才生效），
 * 晚到的结果由接收端的删除墓碑兜住（见 receiver/index.js 的 markDeletedVideo）。
 */
async function deleteVideoConversation(item) {
  const words = videoKindWords(item?.key)
  const title = String(item?.title || `这${words.measure}${words.noun}`)
  const pending = !!item?.pending
  const hasDeepRead = Number(item?.latestId) > 0
  const ok = await showConfirm(
    pending ? `停止处理并删除这${words.measure}${words.noun}的全部记录？` : `删除这${words.measure}${words.noun}的全部记录？`,
    pending
      ? `${words.noun}「${title}」正在处理。删除会先停止当前任务；已有的推荐结论、深度代读和这场对话都会删除，不能恢复。`
      : hasDeepRead
        ? `${words.noun}「${title}」的推荐结论、深度代读和这场对话会一起删除，不能恢复。`
        : `${words.noun}「${title}」的推荐结论、原文和这场对话会一起删除，不能恢复。`,
    { okText: pending ? '停止并删除' : '删除全部' })
  if (!ok) return
  // 先发停止信号：只删库不会打断 agent 正在跑的任务（停止在 agent 的下一个检查点生效）。
  // targetTs 用 pendingSince——它就是这轮提问落库的 timestamp，agent 只消费发给这一轮的信号
  //（见 agent/lib/session-stop.js）；拿不到就不发，宁可让它跑完（结果由墓碑丢弃），
  // 也不能发一条没有目标的信号——那会误停下一轮。
  const stopTs = Number(item?.pendingSince) || 0
  if (pending && item?.key && stopTs) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 3000) : 0
    try {
      await fetch(`${RECEIVER}/session-stop`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conv: item.key, targetTs: stopTs }),
        ...(ctrl ? { signal: ctrl.signal } : {}),
      })
    } catch {
      // 停止请求没送到也不要卡住删除：墓碑会把晚到的结果丢掉（见 receiver 的 markDeletedVideo）
    } finally { if (timer) clearTimeout(timer) }
  }
  try {
    const resp = await fetch(`${RECEIVER}/video-conversations`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'delete', key: item.key }),
    })
    const data = await resp.json().catch(() => null)
    if (!resp.ok || !data?.ok) throw Error(data?.error || `删除失败（HTTP ${resp.status}）`)
    _videoRecommendationExpanded.delete(item.key)
    _videoHistory = (_videoHistory || []).filter((x) => x.key !== item.key)
    paintVideoHistory()
    showToast(pending ? '已停止处理并删除全部记录' : `已删除这${words.measure}${words.noun}的全部记录`)
  } catch (e) {
    showToast(String((e && e.message) || '删除失败，请重试'), true)
  } finally {
    // 视频代读没有提问气泡、没有流式气泡，「停止」的收尾事件认不出这一轮
    //（isCurrentTurn 要求 _awaitUserEl/_streamEl，而视频两样都没有）；
    // 既然后台已经不再跑它了，等待态在本地清掉，别让发送按钮一直停在「停止」。
    if (pending) finishWaiting()
  }
}

function renderNoVideoList() {
  const listEl = document.getElementById('nb-list')
  const msgEl = document.getElementById('nb-empty')
  const searchEl = document.getElementById('nb-search')
  if (searchEl) searchEl.hidden = true
  if (listEl) { listEl.hidden = true; listEl.innerHTML = '' }
  if (!msgEl) return
  paintVideoHistory()                 // 先按缓存画（打开页签不闪空白）
  // 没拉过、或上次拉取失败（主程序刚重启还没起来）：重新拉一次，别让空态永久停在那儿
  if (_videoHistory === null || _videoHistoryFailed) refreshVideoHistory()
}

// ── 视频源入口（2026-12）──────────────────────────────────────────────────
/**
 * 活动标签页是支持的视频站时，「视频」页签顶部出现一张卡：标题 + 「代读整个视频」。
 *
 * 为什么放在页签里、不放顶栏：用户 2026-12 明确要求去掉顶栏那个常驻的「文章代读」按钮
 * ——顶栏只留全局的东西（模式开关 / 会意图 / 更多设置）。代读入口改成**跟着当前页面出现**，
 * 和「网页阅读源」那张卡同一个思路：页面上有什么，才出现对应的入口。
 *
 * 字幕由 content script 去取：B 站是 video-source.js（页面上下文才带得到登录 cookie），
 * 小红书是 video-source-xhs.js（页面数据 + xhscdn 上的字幕文件）；抖音没有可直接读取的
 * 逐句字幕，走语音转写。侧栏只负责发一条消息把结果要过来。
 *
 * 支持两种视频页地址：
 *   - B 站：/video/BV…，以及稍后再看/收藏夹这类连播页（/list/…?bvid=…）。地址规则
 *     统一在 video-url.js —— 2026-12 实报：原先只认 /video/，稍后再看页面上胶囊和
 *     这张卡都不出现（连播页的 bvid 只在查询串里）。
 *   - 小红书：/explore/<笔记id>、/discovery/item/<笔记id>、/user/profile/<uid>/<笔记id>
 */
const xhsNoteId = window.CoReadVideoUrl.xhsId
const douyinKindOfUrl = url => window.CoReadVideoUrl?.douyinKind?.(url) || ''
const isDouyinNoteUrl = url => douyinKindOfUrl(url) === 'note'
const biliArticle = url => window.CoReadVideoUrl?.biliArticle?.(url) || null
function isVideoPageUrl(url) {
  const s = String(url || '')
  return !!(window.CoReadVideoUrl?.isVideoUrl(s) || window.CoReadVideoUrl?.douyinId(s) || xhsNoteId(s))
}
// 「代读」页签认识的上下文入口：视频、小红书笔记、抖音视频，以及 B 站整篇图文。
function isGuidedEntryUrl(url) {
  return isVideoPageUrl(url) || !!biliArticle(url)
}
let _videoPageUrl = ''    // 卡片对应的页面地址：换了视频就得重取字幕
let _videoSource = null   // 取回的字幕结果，或 { error, code, transient }
let _videoLoading = false
let _videoTabId = null
let _videoRevision = 0
let _videoAt = 0          // 上一次真正去取字幕的时间：瞬态失败要能自动重来，又不能一秒内反复打接口
let _videoInjectedFor = '' // 已经补注入过内容脚本的页面（tabId|url）：同一页面只补一次
const VIDEO_MSG_TRIES = 8 // 等内容脚本就绪：8 次、间隔 700ms（加上前面两次探问，最坏约 5.6 秒）
function videoSleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

/** 视频在界面上的名字：标题 [+ P2]。分 P 必须带上，否则同一支视频的几集看起来一样。 */
function videoLabel(src) {
  return [String(src?.title || '').trim(), Number(src?.p) > 1 ? 'P' + src.p : ''].filter(Boolean).join(' · ')
    || (src?.kind === 'article' ? 'B站图文' : src?.kind === 'note' && src?.site === 'douyin' ? '抖音图文'
      : src?.site === 'xiaohongshu' ? '小红书笔记' : '当前视频')
}

function cleanBiliArticleTitle(value) {
  return String(value || '').replace(/\s*[-_]\s*哔哩哔哩(?:_bilibili)?\s*$/i, '').trim()
}

/** 还没有正文、需要先在本机做语音转写的视频：抖音视频，以及 B 站字幕走不通的视频。 */
function videoNeedsAsr(src) {
  if (!src || src.text) return false
  if (src.site === 'douyin') return src.kind !== 'note'
  return src.site === 'bilibili' && src.asrFallback === true
}

/** 卡片按状态换面貌：取字幕中 / 有字幕 / 没取到 / 提交中 */
function paintVideoCard() {
  const card = document.getElementById('nb-video-card')
  const titleEl = document.getElementById('nb-video-title')
  const eyebrow = card?.querySelector('.nb-video-eyebrow')
  const metaEl = document.getElementById('nb-video-meta')
  const act = document.getElementById('nb-video-act')
  const hintEl = document.getElementById('nb-video-hint')
  if (!card || !titleEl || !metaEl || !act) return
  // 只有「视频页签 + 无书」这一种场合才该看见它：提交途中用户可能切走页签/进自由模式，
  // 那时 paintVideoCard 还在被 finally 调着，不能把卡画回书单上。
  if (!_videoPageUrl || _nbTab !== 'video' || _freeMode || effectiveBookBase()) {
    card.hidden = true
    syncVideoEmptyCopy()
    return
  }
  const src = _videoSource
  const isArticle = src?.kind === 'article' || !!biliArticle(_videoPageUrl)
  const douyinNote = isDouyinNoteUrl(_videoPageUrl)
  const purpose = document.getElementById('nb-video-purpose')
  if (purpose && (!src || src.error || isArticle || src.kind === 'note')) purpose.hidden = true
  card.hidden = false
  if (eyebrow) eyebrow.textContent = isArticle || douyinNote ? '当前图文'
    : xhsNoteId(_videoPageUrl) && src?.kind !== 'video' ? '当前笔记' : '当前视频'
  syncVideoEmptyCopy()
  // 提示行：取不到字幕时说明下一步（红色标题只放短句，怎么自查放这一行），
  // B 站转写完成后说明字幕来自语音转写。
  if (hintEl) {
    const hint = String((src && src.hint) || '')
    hintEl.textContent = hint
    hintEl.hidden = !hint
  }
  if (!src) {
    titleEl.className = 'nb-video-title'
    titleEl.textContent = isArticle || douyinNote ? '正在打开图文…'
      : xhsNoteId(_videoPageUrl) ? '正在读取笔记…' : '正在取字幕…'
    metaEl.textContent = ''
    act.hidden = true
    return
  }
  if (src.error) {
    titleEl.className = 'nb-video-title err'
    titleEl.textContent = src.error
    metaEl.textContent = ''
    act.hidden = false
    act.textContent = '重试'
    act.disabled = _videoLoading
    return
  }
  titleEl.className = 'nb-video-title'
  titleEl.textContent = videoLabel(src)
  // 元信息只放"要不要现在读"用得上的两个数：多久、多少字
  const mins = Math.round((Number(src.duration) || 0) / 60)
  const chars = Math.round(Number(src.chars) || 0)
  metaEl.textContent = src.kind === 'article'
    ? '整篇图文'
    : [mins ? mins + ' 分钟' : '', chars ? '约 ' + chars + ' 字' : ''].filter(Boolean).join(' · ')
  // 这支视频正在代读（服务端 pending）→ 按钮变成"正在代读…"且不可点：
  // 用户实报"点完不知道有没有在工作"，所以运行态要一直挂在入口上。
  const key = videoConversationKey(src)
  const pendingInfo = key && videoPendingInfo(key)
  const running = !!pendingInfo?.pending
  const recommendationPending = !!pendingInfo?.recommendationPending
  const recommendation = pendingInfo?.recommendation
  const preparing = _videoSending.get(key)?.preparing
  if (purpose && !isArticle && src.kind !== 'note') {
    // 同一视频的进度刷新不动正在输入的文字；换视频或换分集不带走上次的问题。
    if (purpose.dataset.key !== key) {
      purpose.dataset.key = key
      purpose.value = ''
    }
    purpose.hidden = !key || !!preparing || running || !!recommendation
  }
  act.hidden = false
  act.textContent = preparing || (recommendationPending ? '正在获取推荐度…' : running ? '正在代读…'
      : recommendation ? (pendingInfo.failed ? '重试深度代读' : pendingInfo.latestId > pendingInfo.recommendationId ? '查看代读' : '深度代读')
      : src.kind === 'article' ? '代读这篇图文'
        : src.kind === 'note' ? (src.site === 'douyin' ? '代读这篇图文' : '代读整条笔记') : '代读整个视频')
  const transcription = _videoSending.get(key)?.transcription
  if (transcription) {
    act.textContent = transcription.signal.aborted ? '正在停止…' : '停止转写'
    if (hintEl) {
      hintEl.textContent = preparing
      hintEl.hidden = false
    }
  }
  act.disabled = transcription ? transcription.signal.aborted : !!preparing || running
}

/**
 * 视频卡出现时，下面那张居中空态里「在视频页发起代读」这句就多余了——入口已经在顶上，
 * 再讲一遍"去视频页发起"等于让用户去找一个就在眼前的东西。只留标题和「当前支持」。
 */
function syncVideoEmptyCopy() {
  const card = document.getElementById('nb-video-card')
  const msg = document.getElementById('nb-empty')
  if (!card || !msg) return
  msg.classList.toggle('has-video', !card.hidden)
}

/**
 * 向页面里的内容脚本要字幕。
 *
 * 内容脚本可能还没就绪：B 站视频页要加载很久（脚本在 document_idle 才注入），侧栏却可能
 * 在 tabs.onUpdated 刚拿到 URL 时就问了；另一种情况是扩展刚更新过，用户开着的旧标签页里
 * 还是旧脚本（甚至没有脚本）——chrome.tabs.sendMessage 会直接失败。
 * 这种「还没接上」不能当成「这支视频没字幕」缓存下来：以前只问一次，页面加载完卡片还挂着
 * 错误，正是 2026-12 实报的「明明已经在视频页，却说读取不到字幕」。
 *
 * 后一种（更新前就开着的旧页面）**不会自己好起来**：Chrome 只在页面加载时注入内容脚本，
 * 不会回头往已加载的页面里补。所以"页面已经加载完却没人应答"时先补注入一次再问
 * （见 ensureVideoScript）；只有"页面还在慢慢加载"这种情况才继续等 document_idle。
 * 现在取字幕改发带 V2 的消息名：旧内容脚本只认老名字，收到 V2 不会应答，正好走这条
 * "没人应答 → 补注入当前脚本"的路；否则旧监听器会先回一个过期错误，永远轮不到新脚本。
 */
async function askTranscript(tab, url) {
  const tabId = Number(tab && tab.id) || 0
  if (!tabId) return null
  // 先问两次（间隔 700ms）：正常页面第一次就答；刚加载完的页面 document_idle 可能还差一拍
  let ans = await askTranscriptUntil(tabId, url, 2)
  if (ans) return ans
  // 问的途中用户可能已经换了一支视频：地址对不上就别再往那个页面里注入脚本
  if (_videoPageUrl !== url) return null
  // 加载完还没有监听器 → 这个页面里没有可用的内容脚本（典型：扩展更新前就开着的旧标签页）
  if (await ensureVideoScript(tabId, url)) return askTranscriptUntil(tabId, url, 3)
  if (_videoPageUrl !== url) return null
  // 页面还没加载完：内容脚本会在 document_idle 自己进来，继续等
  return askTranscriptUntil(tabId, url, VIDEO_MSG_TRIES)
}

/** 连问 count 次（失败间隔 700ms）；页面地址中途换了就作废，返回 null。 */
async function askTranscriptUntil(tabId, url, count) {
  for (let i = 0; i < count; i++) {
    if (_videoPageUrl !== url) return null
    // V2 是给「扩展重载后仍开着旧标签页」留的自愈口：旧内容脚本只认老名字，收到 V2 不会应答，
    // askTranscript 就会走 ensureVideoScript 把当前脚本补注入进来；新脚本同时认老名字和 V2。
    // 以后改动视频/笔记读取逻辑时如果必须保证页面用新脚本，就继续换成 V3。
    const action = xhsNoteId(url) ? 'coreadXhsNoteV2' : isDouyinNoteUrl(url) ? 'coreadDouyinNoteV2' : 'coreadVideoTranscriptV2'
    const message = action === 'coreadDouyinNoteV2'
      ? { action, id: window.CoReadVideoUrl.douyinId(url) }
      : { action }
    const ans = await chrome.tabs.sendMessage(tabId, message).catch(() => null)
    if (ans && !ans.loading) return ans
    if (i + 1 < count) await videoSleep(700)
  }
  return null
}

/** 这个视频页要补注入哪些脚本：main = 页面世界（小红书的页面数据桥），isolated = 隔离世界。 */
function videoInjectionFilesOf(url) {
  const s = String(url || '')
  if (window.CoReadVideoUrl && window.CoReadVideoUrl.isVideoUrl(s)) {
    return { main: [], isolated: ['reader-appearance.js', 'video-url.js', 'video-source.js'] }
  }
  if (s.startsWith('https://www.douyin.com/')) {
    return { main: ['douyin-media-page.js'], isolated: ['video-url.js', 'douyin-media.js', 'reader-appearance.js', 'social-video-entry.js'] }
  }
  if (xhsNoteId(s)) {
    // 小红书的字幕轨地址藏在页面自己的 __INITIAL_STATE__ 里，隔离世界看不见，得把 MAIN world 的桥一起注入
    return { main: ['xiaohongshu-page-state.js'], isolated: ['video-url.js', 'reader-appearance.js', 'social-video-entry.js', 'video-source-xhs.js'] }
  }
  return null
}

/**
 * 往已经加载完的页面里补注入视频内容脚本。
 *
 * 为什么需要：内容脚本由 manifest 声明、Chrome 只在**页面加载**时注入一次；扩展更新或
 * 「重新加载」之后，已经开着的标签页里还是旧脚本（甚至没有脚本），Chrome 不会回头补。
 * 代读卡片早就是这么做的（translate-background.js 里 sendMessage 失败就 executeScript
 * 补 reading-deck-host.js），视频这条之前只让用户刷新。
 *
 * 为什么要求 tab.status === 'complete'：页面还在加载时补注入，会和 document_idle 的自动
 * 注入撞成两个监听器 → 同一句话问两次、两次字幕请求；B 站字幕接口对频率敏感
 * （video-source.js 开头记过 412 与"返回别支视频"）。
 *
 * @returns {Promise<boolean>} 真的注入了才 true；页面没加载完 / 不是视频页 / 注入失败都 false
 */
async function ensureVideoScript(tabId, url) {
  const files = videoInjectionFilesOf(url)
  if (!files) return false
  let tab = null
  try { tab = await chrome.tabs.get(tabId) } catch { return false }
  if (!tab || tab.status !== 'complete' || String(tab.url || '') !== url) return false
  const key = tabId + '|' + url
  if (_videoInjectedFor === key) return false   // 同一页面只补一次
  _videoInjectedFor = key
  try {
    for (const file of files.main) {
      await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: [file], world: 'MAIN' })
    }
  } catch (e) {
    // 老 Chrome 不认 executeScript 的 world 时退回只注入隔离世界脚本；小红书会自己报
    // "读取页面数据超时"，不会假装成功。
    postSidebarDebug({ stage: 'video-inject-main-failed', error: String((e && e.message) || e) })
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: files.isolated })
    return true
  } catch (e) {
    postSidebarDebug({ stage: 'video-inject-failed', error: String((e && e.message) || e) })
    return false
  }
}

/** 页面右下角那颗胶囊的文案：刷新后它有没有出现，是"内容脚本有没有进来"的自查信号。 */
function videoPillLabelOf(url) {
  const s = String(url || '')
  return xhsNoteId(s) ? '▶ 代读这条笔记' : isDouyinNoteUrl(s) ? '▶ 代读这篇图文' : '▶ 代读当前视频'
}

/**
 * 看活动标签页是不是视频页；是就让卡片跟着出来。
 * allowSwitch：允许"发现视频页就把页签切到视频"（只在用户没亲手点过页签时）。
 */
function resetVideoEntry(url = '', tabId = null) {
  _videoRevision++
  _videoPageUrl = url
  _videoTabId = tabId
  _videoSource = null
  _videoLoading = false
}

async function refreshVideoEntry({ allowSwitch = true } = {}) {
  const card = document.getElementById('nb-video-card')
  if (!card) return
  if (_freeMode || effectiveBookBase()) { card.hidden = true; syncVideoEmptyCopy(); resetVideoEntry(); return }
  let tab = null
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    tab = (tabs && tabs[0]) || null
  } catch { return }
  const url = String(tab?.url || '')
  let feed = null
  if (tab?.id && url.startsWith('https://www.douyin.com/')) {
    const query = () => chrome.tabs.sendMessage(tab.id, { action: 'coreadFeedCurrent' })
    try { feed = await query() } catch {
      if (await ensureVideoScript(tab.id, url)) feed = await query().catch(() => null)
    }
    if (window.CoReadVideoUrl.douyinId(url)) feed = null
    const live = await chrome.tabs.get(tab.id).catch(() => null)
    if (!live?.active || live.url !== url) return
  }
  if (!tab?.id || (!isGuidedEntryUrl(url) && !feed?.id && !feed?.key)) {
    card.hidden = true
    syncVideoEmptyCopy()
    resetVideoEntry()
    return
  }
  // 换了视频（或换了分 P）：上一支的字幕作废，重新取
  if (_videoPageUrl !== url || _videoTabId !== tab.id || _videoSource?.feedKey !== (feed?.id || feed?.key)) {
    resetVideoEntry(url, tab.id)
    _nbTabPinned = false
  }
  const revision = _videoRevision
  if (allowSwitch && !_nbTabPinned && _nbTab !== 'video') setNbTab('video', { auto: true })
  if (_nbTab !== 'video') return   // 用户正看着书单：卡片不出现，也不去取字幕
  const article = biliArticle(url)
  if (article) {
    if (!_videoSource) {
      _videoSource = { site: 'bilibili', kind: 'article', articleId: article.articleId,
        tabId: tab.id, url: article.url, title: cleanBiliArticleTitle(tab.title) || 'B站图文' }
    } else if (_videoSource.kind === 'article') {
      const title = cleanBiliArticleTitle(tab.title)
      if (title && _videoSource.title !== title) _videoSource.title = title
    }
    paintVideoCard()
    return
  }
  const douyinId = window.CoReadVideoUrl?.douyinId(url) || feed?.id
  // 抖音图文没有音轨：走下面"向页面要正文"的同一条路，卡片拿到描述/图片地址后再交给代读。
  if ((douyinId || feed?.key) && !isDouyinNoteUrl(url)) {
    if (!_videoSource) {
      _videoSource = { site: 'douyin', douyinId, tabId: tab.id, url, feedKey: feed?.id || feed?.key, duration: feed?.duration,
        title: String(feed?.title || tab.title || '').replace(/\s*-\s*抖音\s*$/, '') }
      await rememberVideoSourceMeta(_videoSource)
    }
    // 页面还在加载时先不给封面发请求；等加载完成后由 onUpdated 再触发一次。
    if (douyinId && !_videoSource.cover && !_videoSource.coverAttempted && tab.status === 'complete') {
      _videoSource.coverAttempted = true
      void fetchDouyinCover(tab.id, url, douyinId, _videoSource)
    }
    paintVideoCard()
    return
  }
  // 上一次是「页面还没接上 / 网络 / 风控」这类瞬态失败：这次事件（页面加载完成、切回标签页）
  // 到了就重试；4 秒内不重复打，免得 onUpdated 连发几次把接口打成筛子。
  if (_videoSource && _videoSource.transient && Date.now() - _videoAt > 4000) _videoSource = null
  paintVideoCard()
  if (_videoSource || _videoLoading) return
  _videoLoading = true
  _videoAt = Date.now()
  paintVideoCard()
  try {
    const ans = await askTranscript(tab, url)
    // 期间可能换了视频：结果要认地址，不能把上一支的字幕贴到这一支上
    if (_videoRevision !== revision) return
    if (!ans) {
      _videoSource = {
        error: '页面还没接上 CoRead',
        // 别把"一种原因"写成结论：背后有三种真实来源——更新前就开着的旧页面（上面已自动补注入）、
        // 页面还没加载完（继续等）、扩展没有本站访问权限（只有用户能改）。所以提示里给一个
        // 一眼能自查的信号：刷新后右下角有没有那颗胶囊。
        hint: '刷新本页再试；右下角一直不出现「' + videoPillLabelOf(url) + '」，说明扩展缺少这个网站的访问权限（扩展页 → CoRead → 详情 → 网站访问权限）。',
        code: 'not-ready',
        transient: true,
      }
    } else if (ans.ok && (ans.text || (ans.kind === 'note' && Array.isArray(ans.images) && ans.images.length))) {
      // 图文笔记：正文可能在图片里（ans.text 为空但给了图片地址），入口保留，点「代读整条笔记」时再做图片文字识别
      _videoSource = { ...ans, url }
    } else if (ans.fallback && ans.bvid) {
      // B 站字幕走不通（没登录 / UP 主没传 / AI 字幕还在生成 / 字幕文件为空或取不到）：
      // 卡片照常显示标题和时长，点「代读整个视频」时改用语音转写，不把这一页当成失败。
      _videoSource = {
        site: 'bilibili', bvid: ans.bvid, p: ans.p, cid: ans.cid,
        title: ans.title || '', owner: ans.owner || '', cover: ans.cover || '', desc: ans.desc || '',
        pages: Array.isArray(ans.pages) ? ans.pages : [], part: ans.part || '', duration: Number(ans.duration) || 0,
        tabId: tab.id, url, asrFallback: true, text: '', hint: '没有可用字幕，将用语音转写',
      }
      await rememberVideoSourceMeta(_videoSource)
    } else {
      const code = String(ans.code || 'error')
      _videoSource = {
        error: String(ans.error || '没取到内容：请点「重试」'),
        code,
        // 网络/风控这类过一会儿可能自己好；没字幕、没登录重试也没用，不自动打。
        transient: code === 'network' || code === 'player-http' || code === 'player-json' || code === 'http',
      }
    }
    // 顺手把封面/时长/UP 主（小红书是作者）记下来：「代读过的视频」列表用它画缩略图
    const metaKey = videoMetaKeyOfSource(ans)
    if (ans && ans.ok && metaKey) {
      await loadVideoMetaCache()   // 先把已有缓存读进来，别让这次保存把别人的条目冲掉
      rememberVideoMeta(metaKey, { cover: ans.cover, duration: ans.duration, owner: ans.owner })
      if (_nbTab === 'video') paintVideoHistory()
    }
  } catch (e) {
    if (_videoRevision !== revision) return
    _videoSource = { error: '没取到内容：' + String((e && e.message) || e), code: 'exception', transient: true }
  } finally {
    if (revision === _videoRevision) {
      _videoLoading = false
      paintVideoCard()
    }
  }
}

/** 代读对话的 key：一支视频/一篇图文/一条笔记一场对话（B 站分 P 各算一场；抖音推荐流没有编号时按媒体摘要一场）。 */
function videoConversationKey(src) {
  if (src?.kind === 'article' && /^(?:opus|cv)_\d{1,25}$/.test(String(src.articleId || ''))) return 'video_bili_' + src.articleId
  if (src?.site === 'douyin' && /^feed_[a-f0-9]{24}$/.test(src.feedKey)) return 'video_dy_' + src.feedKey
  if (src?.site === 'douyin' && /^\d{15,25}$/.test(src.douyinId)) return 'video_dy_' + src.douyinId
  const bvid = String(src?.bvid || '').trim()
  if (/^BV[0-9A-Za-z]+$/.test(bvid)) {
    const p = Number(src?.p) || 1
    return 'video_' + bvid + (p > 1 ? '_p' + p : '')
  }
  const noteId = String(src?.noteId || '').trim().toLowerCase()
  if (src?.site === 'xiaohongshu' && /^[0-9a-f]{24}$/.test(noteId)) return 'video_xhs_' + noteId
  return ''
}

/**
 * 提交视频代读：把整段字幕交给主程序，**不进自由模式**（2026-12 用户明确）。
 *
 * 为什么不用自由模式：自由模式是"临时讨论、不留痕"的上下文；视频代读是一次正经的
 * 代读动作，用户看到模式开关跳到"自由"会以为自己在开一场闲聊。也不能每点一次就新建
 * 一场自由对话（用户实测：点几次就多几场空对话）——所以用**按视频固定的 bookKey**
 * （video_<bvid>[_p<n>] / video_xhs_<noteId> / video_dy_<…>），同一支视频反复代读都落在同一场对话里。
 *
 * 完成后由托盘提示，点击视频列表才打开结果页。
 */
async function startVideoReading() {
  const src = _videoSource
  // 记住这次点击对应的源标签页：识别/转写可能要几十秒，用户中途切到别的标签页不代表这次点击作废。
  // 后面补读页面数据要按这个标签页问，不能按"当前活动标签页"问（2026-12-19 实报：切走后就不读了）。
  const sourceTabId = src?.tabId || _videoTabId
  // 上次没取到字幕（卡片正显示原因 + 「重试」）：这一下就是重取，别把它当成提交。
  // 例外：图文笔记 desc 为空但有图片地址 → 还能做图片文字识别，别在入口就退回；
  // 抖音视频和 B 站字幕走不通的视频 → 点这一下先在本机做语音转写。
  const needsAsr = videoNeedsAsr(src)
  if (!src || src.error
    || (!src.text && !needsAsr && src.kind !== 'article'
      && !(src.kind === 'note' && Array.isArray(src.images) && src.images.length))) {
    _videoSource = null
    refreshVideoEntry({ allowSwitch: false })
    return
  }
  const key = videoConversationKey(src)
  if (!key) { showToast('认不出这是什么内容，请刷新页面后重试。', true); return }
  if (_videoSending.has(key) || videoPendingInfo(key)?.pending) return
  if (!_backendAlive) { showToast('CoRead 本机服务未运行，请双击 Start-CoRead.vbs 启动后重试。', true); pingOnce(); return }
  // 提交、转写都可能跨标签页。只带走点击时属于本视频的要求。
  const purposeField = globalThis.document?.getElementById('nb-video-purpose')
  const intent = src.kind !== 'note' && src.kind !== 'article' && purposeField?.dataset.key === key
    ? purposeField.value.trim().slice(0, 500) : ''
  const row = { key, title: videoLabel(src), cover: src.cover, preparing: '正在准备内容…' }
  if (needsAsr && typeof AbortController === 'function') row.transcription = new AbortController()
  const signal = row.transcription?.signal
  _videoSending.set(key, row)
  paintVideoHistory({ revealNewReading: true })
  paintVideoCard()
  try {
    const isNote = src.kind === 'note'
    const isArticle = src.kind === 'article'
    const isDouyinNote = isNote && src.site === 'douyin'
    if (!_guidedReadingSupported || (isNote && !_noteReadingSupported)) await pingOnce()
    if (!_guidedReadingSupported || (isNote && !_noteReadingSupported)) {
      throw Error('请先从托盘退出 CoRead，再双击 Start-CoRead.vbs 重启主程序，以启用代读。')
    }
    // 视频与图文笔记都先交给推荐逻辑判断：小红书、抖音的笔记不再绕过评分直接深度代读。
    // B 站图文没有字幕 / 笔记正文那条范围，仍走原来的整篇代读。
    const recommendationMode = !isArticle
    if (recommendationMode && !_videoRecommendationSupported) {
      throw Error('当前主程序还不支持视频推荐，请更新并重启 CoRead 后重试。')
    }
    if (needsAsr) {
      row.preparing = '正在转写视频声音…'
      paintVideoHistory()
      paintVideoCard()
      const result = await localSpeech.videoText(src.tabId || sourceTabId, src.url, key, {
        signal,
        confirmCloud: seconds => showConfirm('转写这段长视频？',
          '约 ' + Math.ceil(seconds / 60) + ' 分钟的音频将分段发送给云端服务，按时长计费。' +
          '可在「模型配置 → 语音识别」改用本地模型。', { okText: '继续转写' }),
        progress(done, total) {
          if (signal?.aborted) return
          row.preparing = '已转写 ' + fmtDuration(done) + (total ? ' / ' + fmtDuration(total) : '')
          paintVideoHistory()
          paintVideoCard()
        },
      })
      // 这里只认转写结果还在不在，不认侧栏当前展示的是不是这条源：切走标签页时
      // refreshVideoEntry 会把 _videoSource 清成 null / 换成新对象，但这次转写仍然有效。
      if (signal?.aborted || !result) return
      src.text = result.text
      src.segments = result.segments
      if (result.title) src.title = result.title
      if (result.cover) src.cover = result.cover
      if (Number(result.duration) > 0) src.duration = Number(result.duration)
      src.chars = result.text.length
      if (src.asrFallback) src.hint = '字幕来自语音转写，可能有错字'
      await rememberVideoSourceMeta(src)
    }
    // 小红书笔记：从信息流点开时，页面状态会先落一份"只有封面、没有描述"的占位数据，
    // 详情稍后才补齐。侧栏在那一刻读到的半截数据会被一直记住，等到用户点"代读整条笔记"时
    // 就只识别了第一张图（2026-12-19 实报：16 张图的笔记只读出第一张的 254 字）。
    // 所以提交前按当前页面重新读一次；读不到新数据就沿用原来的，不拦用户。
    if (isNote && src.site === 'xiaohongshu' && src.url && sourceTabId) {
      // 按发起代读时的源标签页取，不用"当前活动标签页"：切到别的标签页后，原笔记标签页仍在后台，
      // 内容脚本还能回答；若原标签页已经导航到别处，就不再补读，沿用点击时拿到的数据。
      const sourceTab = await chrome.tabs.get(sourceTabId).catch(() => null)
      if (sourceTab?.id && String(sourceTab.url || '') === src.url) {
        const fresh = await chrome.tabs.sendMessage(sourceTab.id, { action: 'coreadXhsNoteV2' }).catch(() => null)
        if (fresh?.ok && fresh.kind === 'note' && fresh.noteId === src.noteId) {
          // 只在这次真读到图片时覆盖：读不到新图片就沿用旧的，别把已有地址清空。
          if (Array.isArray(fresh.images) && fresh.images.length) {
            src.images = fresh.images
            src.needsImageText = true
          }
          if (typeof fresh.text === 'string') src.text = fresh.text
          if (fresh.title) src.title = fresh.title
          if (fresh.cover) src.cover = fresh.cover
          if (fresh.owner) src.owner = fresh.owner
          src.chars = String(src.text || '').length
        }
      }
    }
    // 正文画在图片里的图文笔记：页面只给了图片地址，先让后台把图片文字识别出来再提交。
    // 描述很短（needsImageText）或为空都要识别；识别可能十几秒到几十秒。
    if (isNote && src.needsImageText && Array.isArray(src.images) && src.images.length) {
      Object.assign(row, { title: videoLabel(src), cover: src.cover, preparing: '正在识别图片文字…' })
      paintVideoHistory()
      paintVideoCard()
      const reply = await chrome.runtime.sendMessage({ action: 'noteOcr', urls: src.images })
      // 识别期间用户切到别的标签页时，refreshVideoEntry 会替换/清空 _videoSource；
      // 这只影响侧栏当前展示哪张卡片，不影响这次已经拿到识别结果的提交。不要在这里 return。
      if (!reply?.ok) throw Error(reply?.error || '图片文字识别失败')
      const failed = Array.isArray(reply.images) ? reply.images.filter(image => !image.ok) : []
      // 有图没识别成功时不能用"剩下的那几张"冒充整条笔记：16 张里只读出 1 张，代读就会
      // 把第一张图当成全文（2026-12-19 用户实报）。在写回 src.text 之前停下来，把原因
      // 说清楚让用户重试；此时 src 还保持提交前的样子，重试不会把半截结果再拼一遍。
      if (failed.length) {
        throw Error('有 ' + failed.length + ' 张图片没识别成功（'
          + failed.map(image => '第 ' + image.index + ' 张：' + image.error).join('；')
          + '）。为避免把半篇内容当成全文，这次没有提交代读，请稍后重试')
      }
      const desc = String(src.text || '').trim()
      const merged = [desc, String(reply.text || '').trim()].filter(Boolean).join('\n\n')
      if (!merged) throw Error('图片里没有识别出文字（可能不是文字图）')
      src.text = merged
      src.chars = merged.length
      src.ocrImages = reply.images
      src.textSource = 'image-ocr'
      if (Number(reply.found) > Number(reply.total)) {
        showToast('这篇笔记有 ' + reply.found + ' 张图片，本次只识别前 ' + reply.total + ' 张。')
      }
    }
    const title = videoLabel(src)
    if (signal?.aborted) return
    delete row.transcription
    Object.assign(row, { title, cover: src.cover, preparing: recommendationMode ? '正在获取推荐度…' : '正在提交代读…' })
    paintVideoHistory()
    paintVideoCard()
    const resp = await fetch(`${RECEIVER}/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: (recommendationMode ? (isNote ? '笔记推荐' : '视频推荐') : (isArticle || isDouyinNote ? '图文代读' : isNote ? '笔记代读' : '视频代读')) + '\n\n' + title,
        bookId: key,
        bookTitle: title,
        [recommendationMode ? 'videoRecommendation' : 'guidedReading']: isArticle
          ? { version: 1, input: src.url, scope: 'article', sourceUrl: src.url }
          : {
            version: 1, input: '', scope: isNote ? 'note' : 'video',
            ...(intent ? { intent } : {}),
            text: src.text, title,
            sourceUrl: src.douyinId
              ? 'https://www.douyin.com/' + (isNote ? 'note/' : 'video/') + src.douyinId
              : src.url,
          },
      }),
    })
    const receipt = await resp.json().catch(() => null)
    if (!resp.ok) throw Error(receipt?.error || `请求失败（HTTP ${resp.status}）`)
    if (intent && purposeField.dataset.key === key && purposeField.value.trim() === intent) purposeField.value = ''
    Object.assign(row, { preparing: '', pending: true, recommendationPending: recommendationMode, pendingSince: receipt?.timestamp || Date.now() })
    refreshVideoHistory()
  } catch (e) {
    if (signal?.aborted) return
    showToast(String((e && e.message) || '代读未能提交，请重试。'), true)
  } finally {
    if (signal?.aborted) showToast('已停止视频代读')
    if (!row.pending) _videoSending.delete(key)
    paintVideoHistory()
    paintVideoCard()
  }
}
function stopVideoTranscription(row) {
  if (!row?.transcription || row.transcription.signal.aborted || _videoSending.get(row.key) !== row) return
  row.transcription.abort()
  row.preparing = '正在停止…'
  paintVideoCard()
  paintVideoHistory()
}
/**
 * 失败行上的「重试」：不需要回视频页。代读发起时整段字幕已经随提问落库
 * （receiver 的 /chat 存进 payload.guidedReading.text），这里只请接收端把原提问
 * 重新排队（/chat-retry），主程序会用库里那份正文再跑一遍。
 * 成功后这一行当场切成运行态，之后以 /video-conversations 的 pending 为准。
 */
async function retryVideoReading(item, button) {
  const key = String(item?.key || '')
  const replyId = Number(item?.failedReplyId) || 0
  if (!key || !replyId) { showToast(videoRetryHint(key), true); return }
  if (item.pending || _videoSending.has(key)) return
  if (!_backendAlive) { showToast('CoRead 本机服务未运行，请双击 Start-CoRead.vbs 启动后重试。', true); pingOnce(); return }
  if (button) { button.disabled = true; button.textContent = '正在重试…' }
  try {
    const response = await fetch(RECEIVER + '/chat-retry', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ replyId }),
    })
    const result = await response.json().catch(() => null)
    if (!response.ok || !result?.ok) throw Error(result?.error || `重试未提交（HTTP ${response.status}）`)
    Object.assign(item, {
      pending: true,
      pendingSince: Number(result.timestamp) || Date.now(),
      recommendationPending: !!item.recommendationFailed,
      failed: false,
      lastError: '',
    })
    paintVideoHistory()
    paintVideoCard()
    void refreshVideoHistory()
  } catch (e) {
    if (button) { button.disabled = false; button.textContent = '重试' }
    showToast(String((e && e.message) || '重试未提交，请稍后再试。'), true)
  }
}

async function startDeepVideoReading(item) {
  const { key, recommendationId, latestId } = item
  if (!key || item.pending || _videoSending.has(key) || videoPendingInfo(key)?.pending) return
  if (latestId > recommendationId) return openVideoReadingResult(latestId, item.title)
  if (item.failed) return retryVideoReading(item)
  const row = { ...item, preparing: '正在提交深度代读…' }
  _videoSending.set(key, row)
  try {
    paintVideoHistory()
    paintVideoCard()
    const response = await fetch(RECEIVER + '/video-conversations', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'deep-read', key, recommendationId }),
    })
    const result = await response.json().catch(() => null)
    if (!response.ok || !result?.ok) throw Error(result?.error || '深度代读未提交，请稍后重试。')
    // 主程序判定当前推荐已有一份完成的代读（去重）：不重复提交，直接打开已有结果。
    if (result.existingId) { openVideoReadingResult(Number(result.existingId), item.title); return }
    Object.assign(row, { preparing: '', pending: true, pendingSince: result.timestamp })
  } catch (e) {
    showToast(String(e.message || '深度代读未提交，请稍后重试。'), true)
  } finally {
    if (!row.pending) _videoSending.delete(key)
    void refreshVideoHistory()
  }
}
document.getElementById('nb-video-act')?.addEventListener('click', () => {
  const key = videoConversationKey(_videoSource)
  const row = _videoSending.get(key)
  if (row?.transcription) return stopVideoTranscription(row)
  const item = key && videoPendingInfo(key)
  if (item?.recommendation) void startDeepVideoReading(item)
  else void startVideoReading()
})
document.getElementById('speech-mic')?.addEventListener('click', event => {
  startVoiceInput()
})
// 「代读过的视频」搜索框：和书籍页签那个一样，边打边过滤
document.getElementById('nb-video-search')?.addEventListener('input', () => paintVideoHistory())
// 「代读过的视频」点一行 → 打开那份结果的独立页（不再塞回侧栏当气泡）
document.getElementById('nb-video-list')?.addEventListener('click', (event) => {
  const row = event.target.closest?.('.nv-item')
  const id = Number(row?.dataset?.id) || 0
  const running = row?.dataset?.pending === '1'
  if (running || _videoSending.has(row?.dataset?.key)) return
  if (!id) {
    // 一次都没成功（2026-12 用户实报"这一项点不开"）：这里原来是**静默 return** ——
    // 点了什么都不发生，唯一的提示是鼠标悬停才看得到的那行 title。现在把服务端给的失败原因
    // 说出来，并给出下一步：重试入口只能在原页面那张卡上（字幕/正文要页面上下文才取得到，
    // 侧栏自己发起不了代读）。
    if (row?.dataset?.failed === '1') {
      // 只取第一句：库里存的 error 是程序话术（"……结果尚未展示。选段已保留……"），
      // 整段塞进 toast 会挤成两行还听不清重点。第一句已经说明了"失败了"这个事实，
      // 后半句该讲的是下一步（重试入口在哪），不是复述程序内部流程。
      const why = String(row.dataset.error || '').trim().split(/[。；]/)[0]
      if (row.dataset.failedKind === 'balance') {
        showToast('推荐度获取失败：模型 API 余额不足（402 Insufficient Balance），充值后点「重试」。', true)
        return
      }
      if (row.dataset.failedKind === 'recommendation') {
        showToast((why ? '这次推荐失败了：' + why + '。' : '这次推荐失败了，还没有推荐度。')
          + (row.dataset.replyId ? '点这一行上的「重试」可以重新获取推荐度。' : videoRetryHint(row.dataset.key)), true)
        return
      }
      showToast((why ? '这次代读失败了：' + why + '。' : '这次代读失败了，没有结果可打开。')
        + (row.dataset.replyId ? '点这一行上的「重试」可以重新代读。' : videoRetryHint(row.dataset.key)), true)
    }
    return
  }
  void openVideoReadingResult(id, row?.dataset?.title || '')
})

async function openVideoReadingResult(id, title = '') {
  try {
    const result = await chrome.runtime.sendMessage({ action: 'openReadingResultPage', messageId: id, title })
    if (result?.ok) {
      _conversationExited = false
      await refreshCurrentBook()
      return true
    }
  } catch {}
  showToast('打不开代读结果页，请重载扩展后重试。', true)
  return false
}



function renderNoBookList() {
  ensureNbTabs()
  applyNbTabState()
  if (_nbTab === 'video') return renderNoVideoList()
  const listEl = document.getElementById('nb-list')
  if (!listEl) return
  const msgEl = document.getElementById('nb-empty')
  const searchEl = document.getElementById('nb-search')
  const countEl = document.getElementById('nb-books-count')
  const total = _bookPickerList.length
  // 书籍页始终显示搜索框（2026-12 用户实报"搜索框没了"）：不再按书籍数量隐藏。
  if (searchEl) searchEl.hidden = false
  if (countEl) { countEl.textContent = total ? String(total) : ''; countEl.hidden = !total }
  const q = (searchEl ? searchEl.value : '').trim().toLowerCase()
  const list = q
    ? _bookPickerList.filter(b => String(b.bookTitle || '').toLowerCase().includes(q))
    : _bookPickerList

  // 指纹没变就直接返回：本函数会被 renderNoBookView 频繁带着跑（切 tab 就会走一遍
  // applyBookContext），重建 DOM 会把用户滚到一半的书单弹回顶部
  const key = [total, q, _booksLoading ? 'L' : '', _booksFailed ? 'F' : '',
    list.map(b => b.base + '\u0001' + (b.bookTitle || '') + '\u0001' + (b.updatedAt || 0)).join('\u0002')].join('|')
  if (key === _nbRenderKey) return
  _nbRenderKey = key

  // 状态消息统一版式：一枚图标 + 一句话 + 可选的一行小字（都比纯文字居中好看）
  const showMsg = (title, sub, opts) => {
    listEl.hidden = true
    if (!msgEl) return
    msgEl.className = 'nb-msg' + (opts && opts.err ? ' err' : '')
    msgEl.innerHTML =
      `<span class="nb-badge lg"><svg><use href="#nb-book-glyph"></use></svg></span>` +
      `<div class="nb-msg-title">${title}</div>` +
      (sub ? `<div class="nb-msg-sub">${sub}</div>` : '') +
      (opts && opts.retry ? '<button class="nb-retry">重试</button>' : '')
    msgEl.hidden = false
    if (opts && opts.retry) {
      msgEl.querySelector('.nb-retry')?.addEventListener('click', () => refreshNoBookBooks())
    }
  }

  if (!total && _booksLoading) return showMsg('正在读取已读书籍…')
  if (!total && _booksFailed) {
    return showMsg('暂时无法读取书籍', '请稍后重试',
      { err: true, retry: true })
  }
  if (!list.length) {
    return showMsg(q ? '没有匹配的书名' : '还没有已读书籍',
      q ? '换个词试试' : '在微信读书里划过线、提过问的书，会出现在这里')
  }
  listEl.hidden = false
  if (msgEl) msgEl.hidden = true
  listEl.innerHTML = ''   // 元素随节点一起丢弃，事件监听不会残留
  for (const b of list) listEl.appendChild(buildBookItem(b))
}

// ── 找书（2026-12 用户定调：只保留苦瓜书盘 + Z-Library；苹果式克制）──────────────
// 面板只有导航、搜索框、结果。结果不再玩「主卡片 + 副列表互相顶替」：所有书目同一张卡片，
// 每张卡片自带操作按钮。初始空态给图标 + 一句短指引（不堆段落），搜索框带清除按钮。
const BF_ICON_DOWNLOAD = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11"/><path d="m7.5 10.5 4.5 4.5 4.5-4.5"/><path d="M5 20h14"/></svg>'
const BF_ICON_EXTERNAL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6"/><path d="M20 4 11 13"/><path d="M19 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4"/></svg>'
const BF_ICON_BOOK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4.5h11.5A2.5 2.5 0 0 1 19 7v12.5H7.5A2.5 2.5 0 0 1 5 17z"/><path d="M5 17a2.5 2.5 0 0 1 2.5-2.5H19"/><path d="M9 8h6"/></svg>'
const BF_ICON_SEARCH_EMPTY = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.3"/><path d="m15.6 15.6 4.2 4.2"/><path d="M8.5 10.8h4.6"/></svg>'
const BF_ICON_ALERT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5"/><path d="M12 16.5h.01"/></svg>'
const BF_ICON_PAGE_PREV = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m14.5 6-6 6 6 6"/></svg>'
const BF_ICON_PAGE_NEXT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9.5 6 6 6-6 6"/></svg>'

function bfSafeBookUrl(raw) {
  try {
    const url = new URL(String(raw || ''))
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : ''
  } catch { return '' }
}

function bfSourceLabel(book) {
  return String((book && (book.sourceLabel || book.source)) || '书源')
}

function bfBookCardHtml(book) {
  const id = String(book.id || '')
  const formats = (Array.isArray(book.formats) ? book.formats : []).map(String).filter(Boolean)
  const metaParts = []
  if (formats.length) metaParts.push(formats.join('、'))
  if (book.size) metaParts.push('文件 ' + book.size)
  const metaLine = metaParts.join(' · ')
  const links = []
  const downloads = Array.isArray(book.downloads) ? book.downloads : []
  const importing = !!_bookFinderImportingId && String(_bookFinderImportingId) === id
  if (book.importable) {
    links.push('<button type="button" class="bf-download" data-bf-import="' + escAttr(id) + '"' + (_bookFinderImportingId ? ' disabled' : '') + '>' + BF_ICON_DOWNLOAD + (importing ? '正在导入…' : '直接导入阅读器') + '</button>')
  } else {
    let index = 0
    for (const download of downloads) {
      const href = bfSafeBookUrl(download && download.url)
      if (!href) continue
      links.push('<a class="bf-download' + (index ? ' bf-download-secondary' : '') + '" href="' + escAttr(href) + '" target="_blank" rel="noopener noreferrer">' + BF_ICON_DOWNLOAD + esc(String((download && download.label) || '打开下载页')) + '</a>')
      index++
    }
  }
  const pageUrl = bfSafeBookUrl(book.pageUrl)
  if (pageUrl) links.push('<a class="bf-download bf-download-secondary" href="' + escAttr(pageUrl) + '" target="_blank" rel="noopener noreferrer">' + BF_ICON_EXTERNAL + '原页面</a>')
  const message = _bookFinderImportMessage && String(_bookFinderImportMessage.id) === id ? _bookFinderImportMessage : null
  return '<article class="bf-card" role="listitem">' +
    '<h3 class="bf-title">' + esc(book.title || '未命名中文书') + '</h3>' +
    '<div class="bf-byline">' + esc(bfSourceLabel(book) + (book.author ? ' · ' + book.author : '')) + '</div>' +
    (metaLine ? '<div class="bf-meta">' + esc(metaLine) + '</div>' : '') +
    (links.length ? '<div class="bf-links">' + links.join('') + '</div>' : '') +
    (message ? '<p class="bf-message' + (message.kind ? ' ' + message.kind : '') + '" role="status">' + esc(message.text) + '</p>' : '') +
  '</article>'
}

/** 结果分组键：Z-Library 按命中的镜像源分（book.mirror），其他书源按书源分。 */
function bfGroupOf(book) {
  if (book && book.source === 'zlib' && book.mirror) {
    return { key: 'zlib:' + book.mirror, label: 'Z-Library · 镜像 ' + book.mirror }
  }
  return { key: 'source:' + String((book && book.source) || ''), label: bfSourceLabel(book) }
}

/** 结果列表：带镜像源信息时按镜像源分组（组内保持原顺序）；没有镜像信息时保持原来的平铺卡片。 */
function bfListHtml(books) {
  const hasMirror = books.some(book => book && book.source === 'zlib' && book.mirror)
  if (!hasMirror) return '<div class="bf-list" role="list">' + books.map(bfBookCardHtml).join('') + '</div>'
  const groups = []
  const byKey = new Map()
  for (const book of books) {
    const g = bfGroupOf(book)
    let group = byKey.get(g.key)
    if (!group) { group = { label: g.label, books: [] }; byKey.set(g.key, group); groups.push(group) }
    group.books.push(book)
  }
  return '<div class="bf-list bf-list-grouped">' + groups.map(group =>
    '<section class="bf-group" aria-label="' + escAttr(group.label) + '">' +
      '<h4 class="bf-group-title">' + esc(group.label) + '</h4>' +
      '<div class="bf-group-list" role="list">' + group.books.map(bfBookCardHtml).join('') + '</div>' +
    '</section>'
  ).join('') + '</div>'
}

function bfPageItems(current, total) {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1)
  const items = [1]
  const start = Math.max(2, current - 1)
  const end = Math.min(total - 1, current + 1)
  if (start > 2) items.push('gap')
  for (let i = start; i <= end; i++) items.push(i)
  if (end < total - 1) items.push('gap')
  items.push(total)
  return items
}

function bfVisiblePageCount() {
  const loadedPages = Math.ceil(_bookFinderPool.length / BOOK_FINDER_PAGE_SIZE)
  const total = loadedPages + (_bookFinderNextCursor ? 1 : 0)
  return Math.max(1, total, _bookFinderPage)
}

function bfPagerHtml() {
  const total = bfVisiblePageCount()
  if (total <= 1) return ''
  const current = _bookFinderPage
  const busy = _bookFinderPageLoading
  const disabled = busy ? ' disabled' : ''
  const items = bfPageItems(current, total).map(item => {
    if (item === 'gap') return '<span class="bf-page-gap" aria-hidden="true">…</span>'
    const currentAttr = item === current ? ' aria-current="page"' : ''
    return '<button type="button" class="bf-page-btn" data-bf-page="' + item + '"' + currentAttr + disabled + '>' + item + '</button>'
  }).join('')
  const target = _bookFinderPageTarget > 0 ? _bookFinderPageTarget : current
  const loadingHtml = busy ? '<p class="bf-page-loading" role="status"><span class="bf-spinner" aria-hidden="true"></span>正在加载第 ' + target + ' 页…</p>' : ''
  const errorHtml = _bookFinderPageError ? '<p class="bf-page-error" role="alert">' + esc(_bookFinderPageError) + '</p>' : ''
  return '<div class="bf-pager-wrap">' +
    '<nav class="bf-pager" aria-label="搜索结果分页">' +
      '<button type="button" class="bf-page-edge" id="bf-page-prev" aria-label="上一页"' + ((current <= 1 || busy) ? ' disabled' : '') + '>' + BF_ICON_PAGE_PREV + '</button>' +
      items +
      '<button type="button" class="bf-page-edge" id="bf-page-next" aria-label="下一页"' + ((current >= total || busy) ? ' disabled' : '') + '>' + BF_ICON_PAGE_NEXT + '</button>' +
    '</nav>' + loadingHtml + errorHtml +
  '</div>'
}

function renderBookFinderResults() {
  const root = document.getElementById('bf-results')
  if (!root) return
  if (_bookFinderStatus === 'loading') {
    root.innerHTML = '<div class="bf-empty" role="status"><span class="bf-loading"><span class="bf-spinner" aria-hidden="true"></span>正在搜索…</span></div>'
    return
  }
  if (_bookFinderStatus === 'error') {
    root.innerHTML = '<div class="bf-empty" role="alert">' + BF_ICON_ALERT + '<strong>这次没有搜成</strong><span class="bf-empty-note">' + esc(_bookFinderError || '书源没有响应，请稍后再试。') + '</span><button type="button" class="bf-retry" id="bf-retry">再试一次</button></div>'
    return
  }
  if (_bookFinderStatus !== 'done' || !_bookFinderData) {
    root.innerHTML = '<div class="bf-empty">' + BF_ICON_BOOK + '<strong>找一本中文书</strong><span class="bf-empty-note">输入书名或作者，搜索苦瓜书盘和 Z-Library</span></div>'
    return
  }
  const books = Array.isArray(_bookFinderData.books) ? _bookFinderData.books : []
  const pagerHtml = bfPagerHtml()
  if (!books.length) {
    if (_bookFinderPage > 1) {
      root.innerHTML = '<div class="bf-empty"><strong>这一页没有结果</strong><span class="bf-empty-note">看看上一页，或者换本书名试试</span></div>' + pagerHtml
      return
    }
    const query = String(_bookFinderData.query || '').trim()
    root.innerHTML = '<div class="bf-empty">' + BF_ICON_SEARCH_EMPTY + '<strong>' + (query ? '没有找到“' + esc(query) + '”' : '没有找到') + '</strong><span class="bf-empty-note">换本书名或作者试试</span></div>'
    return
  }
  const totalPages = bfVisiblePageCount()
  const countText = totalPages > 1
    ? '第 ' + _bookFinderPage + ' 页 · 本页 ' + books.length + ' 本'
    : books.length + ' 本'
  root.innerHTML = '<p class="bf-count" role="status">' + countText + '</p>' +
    bfListHtml(books) + pagerHtml
}

function renderBookFinderScreen() {
  const button = document.getElementById('bf-search-go')
  if (button) {
    const busy = _bookFinderStatus === 'loading'
    button.disabled = busy
    button.setAttribute('aria-busy', busy ? 'true' : 'false')
  }
  renderBookFinderResults()
}

function bfReadableError(error, fallback) {
  const raw = String((error && error.message) || error || '')
  if (/Failed to fetch|NetworkError|Load failed|fetch failed/i.test(raw)) return '连接不到本机找书服务，请确认 CoRead 仍在运行，然后重试。'
  return raw || fallback
}

async function searchBookFinder() {
  const input = document.getElementById('bf-query')
  const query = String((input && input.value) || '').trim()
  if (!query) { input?.focus(); return }
  if (!_bookFinderSupported) {
    await pingOnce()
    if (!_bookFinderSupported) { showToast('找书接口换了新版，请重新加载 CoRead 扩展后再试。', true); return }
  }
  const seq = ++_bookFinderSeq
  _bookFinderStatus = 'loading'
  _bookFinderError = ''
  _bookFinderData = null
  // 正在导入的那本可能还在后台下载：别清导入状态（清了按钮会重新可点、回来也看不到进度）
  if (!_bookFinderImportingId) _bookFinderImportMessage = null
  _bookFinderPool = []
  _bookFinderNextCursor = ''
  _bookFinderBatches = []
  _bookFinderPage = 1
  _bookFinderPageLoading = false
  _bookFinderPageError = ''
  _bookFinderPageTarget = 0
  renderBookFinderScreen()
  try {
    const response = await fetch(RECEIVER + '/book-finder/search', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query, limit: 20 }),
    })
    const data = await response.json().catch(() => null)
    if (seq !== _bookFinderSeq) return
    if (!response.ok || !data || data.ok === false) throw Error((data && data.error) || '搜索没有完成，请稍后再试。')
    const batch = data && typeof data === 'object' ? data : {}
    _bookFinderPool = Array.isArray(batch.books) ? batch.books.filter(Boolean) : []
    _bookFinderNextCursor = String(batch.nextCursor || '')
    _bookFinderBatches = [batch]
    _bookFinderData = Object.assign({}, batch, { books: bfBookPageSlice(1) })
    _bookFinderStatus = 'done'
    renderBookFinderScreen()
  } catch (error) {
    if (seq !== _bookFinderSeq) return
    _bookFinderStatus = 'error'
    _bookFinderData = null
    _bookFinderError = bfReadableError(error, '搜索没有完成，请稍后再试。')
    renderBookFinderScreen()
  }
}

function bfBookPageSlice(pageNo) {
  const start = (Math.max(1, Math.trunc(Number(pageNo) || 1)) - 1) * BOOK_FINDER_PAGE_SIZE
  return _bookFinderPool.slice(start, start + BOOK_FINDER_PAGE_SIZE)
}

/** 再向后端要一批书，拼进池子；界面每页仍只切 10 本。 */
async function bfFetchNextBatch(seq) {
  const cursor = _bookFinderNextCursor
  if (!cursor) return false
  const last = _bookFinderBatches[_bookFinderBatches.length - 1]
  const query = String((last && last.query) || (_bookFinderData && _bookFinderData.query) || '')
  const response = await fetch(RECEIVER + '/book-finder/search', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, limit: 20, cursor }),
  })
  const data = await response.json().catch(() => null)
  if (seq !== _bookFinderSeq) return false
  if (!response.ok || !data || data.ok === false) throw Error((data && data.error) || '这一页没有加载出来，请再试一次。')
  const seen = new Set(_bookFinderPool.map(book => String(book.id)))
  const incoming = (Array.isArray(data.books) ? data.books : []).filter(book => book && !seen.has(String(book.id)))
  _bookFinderPool = _bookFinderPool.concat(incoming)
  _bookFinderNextCursor = String(data.nextCursor || '')
  _bookFinderBatches.push(data)
  return true
}

function bfScrollToResultsStart() {
  const root = document.getElementById('bf-results')
  try { root?.scrollIntoView?.({ block: 'start', behavior: 'auto' }) } catch {}
}

async function goBookFinderPage(pageNo) {
  if (_bookFinderStatus !== 'done' || !_bookFinderData) return false
  const total = bfVisiblePageCount()
  const target = Math.min(total, Math.max(1, Math.trunc(Number(pageNo) || 1)))
  if (_bookFinderPageLoading || target === _bookFinderPage) return false
  const need = target * BOOK_FINDER_PAGE_SIZE
  const sliceReady = _bookFinderPool.length >= need || !_bookFinderNextCursor
  if (sliceReady) {
    const slice = bfBookPageSlice(target)
    if (!slice.length) return false
    _bookFinderPage = target
    _bookFinderData = Object.assign({}, _bookFinderData, { books: slice })
    _bookFinderPageError = ''
    renderBookFinderResults()
    bfScrollToResultsStart()
    return true
  }
  const seq = _bookFinderSeq
  _bookFinderPageLoading = true
  _bookFinderPageTarget = target
  _bookFinderPageError = ''
  renderBookFinderResults()
  try {
    // 目标页不够 10 本就先向后端多取一批，确保非最后一页都是满 10 本
    while (_bookFinderPool.length < need && _bookFinderNextCursor) {
      const before = _bookFinderNextCursor
      const fetched = await bfFetchNextBatch(seq)
      if (seq !== _bookFinderSeq) return false
      if (!fetched || _bookFinderNextCursor === before) break
    }
    const slice = bfBookPageSlice(target)
    if (!slice.length) throw Error('这一页没有结果了。')
    _bookFinderPageLoading = false
    _bookFinderPageError = ''
    _bookFinderPage = target
    _bookFinderData = Object.assign({}, _bookFinderData, { books: slice })
    renderBookFinderResults()
    bfScrollToResultsStart()
    return true
  } catch (error) {
    if (seq !== _bookFinderSeq) return false
    _bookFinderPageLoading = false
    _bookFinderPageError = bfReadableError(error, '这一页没有加载出来，请再试一次。')
    renderBookFinderResults()
    return false
  }
}

function bfSyncClearButton() {
  const input = document.getElementById('bf-query')
  const clear = document.getElementById('bf-clear')
  if (clear) clear.hidden = !(input && input.value)
}

function bfClearSearch() {
  const input = document.getElementById('bf-query')
  if (input) input.value = ''
  _bookFinderSeq++
  _bookFinderStatus = 'idle'
  _bookFinderError = ''
  _bookFinderData = null
  // 导入是后台任务：正在导入时清搜索词不清导入状态（否则同一本再出现会被当成没导过）
  if (!_bookFinderImportingId) _bookFinderImportMessage = null
  _bookFinderPool = []
  _bookFinderNextCursor = ''
  _bookFinderBatches = []
  _bookFinderPage = 1
  _bookFinderPageLoading = false
  _bookFinderPageError = ''
  _bookFinderPageTarget = 0
  bfSyncClearButton()
  renderBookFinderScreen()
  input?.focus()
}

async function openBookFinder() {
  if (!_backendAlive) { showToast('CoRead 还没连上，等连上后再找书。', true); return }
  if (!_bookFinderSupported) await pingOnce()
  if (!_bookFinderSupported) { showToast('找书接口升级了，请重新加载 CoRead 扩展后再试。', true); return }
  const nbSearch = document.getElementById('nb-search')
  const input = document.getElementById('bf-query')
  if (input && !input.value.trim() && nbSearch && nbSearch.value.trim()) input.value = nbSearch.value.trim()
  bfSyncClearButton()
  _bookFinderOpen = true
  renderNoBookView()
  renderBookFinderScreen()
  setTimeout(() => document.getElementById('bf-query')?.focus(), 0)
}

function closeBookFinder() {
  if (!_bookFinderOpen) return
  _bookFinderOpen = false
  _bookFinderSeq++
  if (_bookFinderStatus === 'loading') _bookFinderStatus = 'idle'
  // 返回只收起面板，不取消导入：后台的下载/入库请求照常跑完，进度与结果留在卡片上，
  // 下次打开找书还能看到（用户实报：返回再回来，"正在导入"不见了）。
  _bookFinderPageLoading = false
  _bookFinderPageError = ''
  _bookFinderPageTarget = 0
  renderNoBookView()
  document.getElementById('nb-find-btn')?.focus()
}

// Z-Library 登录态：浏览器在某个 Z-Library 站点登录后，把账号 Cookie 交给后端（后端会记住）。
// 这里只负责「去哪些域名找登录 Cookie」，所以范围比下载用的 6 个镜像宽（用户可能在官方主站登录）；
// 对应的 host_permissions 在 manifest.json 里。只取账号相关的 4 个 Cookie 名，不把整站 Cookie 交出去。
const BF_ZLIB_AUTH_DOMAINS = [
  'fuckanthropic.ru', 'z-lib.by', 'zlib.ch', 'zlib.re', 'z-lib.rest', 'intl.su',
  'z-library.sk', 'z-lib.sk', '1lib.sk', 'z-lib.fm', 'z-lib.gd', 'z-library.qa',
  'z-library.im', 'z-library.gy', 'z-library.website', 'zlib.li', '101su.ru',
  'z-lib.gl', 'go-to-library.sk', 'welib.gl', 'library-access.sk',
]
const BF_ZLIB_AUTH_COOKIE_RE = /^(remix_userid|remix_userkey|zlibrary_session|remind_me)$/
async function bfReadZlibAuthCookies() {
  const api = (typeof chrome !== 'undefined' && chrome && chrome.cookies && typeof chrome.cookies.getAll === 'function') ? chrome.cookies : null
  if (!api) return []
  // 按 cookie 的域分组：同一个名字在不同域上可能一组是新的、一组是旧的，不能混在一起覆盖。
  const groups = new Map()
  for (const domain of BF_ZLIB_AUTH_DOMAINS) {
    let list = []
    try { list = await api.getAll({ domain }) } catch { list = [] }
    for (const cookie of (Array.isArray(list) ? list : [])) {
      const name = String((cookie && cookie.name) || '')
      const value = String((cookie && cookie.value) || '')
      if (!BF_ZLIB_AUTH_COOKIE_RE.test(name) || !value) continue
      const scope = String((cookie && cookie.domain) || domain).replace(/^\./, '').toLowerCase()
      if (!scope) continue
      if (!groups.has(scope)) groups.set(scope, {})
      groups.get(scope)[name] = value
    }
  }
  return [...groups].map(([domain, cookies]) => ({ domain, cookies }))
}

async function importBookFinderBook(bookId) {
  const books = (_bookFinderData && Array.isArray(_bookFinderData.books)) ? _bookFinderData.books : []
  const book = books.find(item => String(item.id) === String(bookId || ''))
  if (!book || !book.importable || _bookFinderImportingId) return false
  _bookFinderImportingId = String(book.id)
  _bookFinderImportMessage = { id: String(book.id), text: '正在下载并存入书库，文件大的话要等一会儿…', kind: '' }
  renderBookFinderResults()
  try {
    const downloads = Array.isArray(book.downloads) ? book.downloads : []
    const download = downloads.find(item => item && item.url)
    const zlibAuth = book.source === 'zlib' ? await bfReadZlibAuthCookies() : []
    const payload = { source: book.source, id: book.id, title: book.title || '', downloadUrl: (download && download.url) || '' }
    // Z-Library 的导入总是带 zlibAuth（没有就是空数组）：后端据此区分「新版扩展查过但没找到」和「旧版扩展没查」。
    if (book.source === 'zlib') payload.zlibAuth = zlibAuth
    const response = await fetch(RECEIVER + '/book-finder/import', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const data = await response.json().catch(() => null)
    if (!response.ok || !data || data.ok === false) throw Error((data && data.error) || '导入没有完成，请稍后再试。')
    _bookFinderImportingId = ''
    _bookFinderImportMessage = { id: String(book.id), text: '已导入《' + (data.name || book.title || '这本书') + '》，正在阅读器里打开…', kind: 'ok' }
    renderBookFinderResults()
    try {
      await chrome.runtime.sendMessage({ action: 'openReaderBook', base: data.bookId || ('rd_' + data.hash), name: data.name || book.title || '' })
    } catch {}
    return true
  } catch (error) {
    _bookFinderImportingId = ''
    _bookFinderImportMessage = { id: String(book.id), text: bfReadableError(error, '导入没有完成，请稍后再试。'), kind: 'err' }
    renderBookFinderResults()
    return false
  }
}


function initBookFinderUi() {
  document.getElementById('nb-find-btn')?.addEventListener('click', openBookFinder)
  document.getElementById('bf-back')?.addEventListener('click', closeBookFinder)
  document.getElementById('bf-form')?.addEventListener('submit', event => { event.preventDefault(); searchBookFinder() })
  document.getElementById('bf-query')?.addEventListener('input', bfSyncClearButton)
  document.getElementById('bf-clear')?.addEventListener('click', bfClearSearch)
  document.getElementById('bf-results')?.addEventListener('click', event => {
    const target = event.target
    const importBtn = target?.closest?.('[data-bf-import]')
    if (importBtn) { importBookFinderBook(importBtn.dataset.bfImport); return }
    const pageBtn = target?.closest?.('[data-bf-page]')
    if (pageBtn) { goBookFinderPage(Number(pageBtn.dataset.bfPage)); return }
    if (target?.closest?.('#bf-page-prev')) { goBookFinderPage(_bookFinderPage - 1); return }
    if (target?.closest?.('#bf-page-next')) { goBookFinderPage(_bookFinderPage + 1); return }
    if (target?.closest?.('#bf-retry')) searchBookFinder()
  })
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && _bookFinderOpen) { event.preventDefault(); closeBookFinder() }
  })
  renderBookFinderResults()
}

initBookFinderUi()

// ── AI-021 网页阅读源：无书视图的『绑定当前网页页面』入口 ────────────────
// 仅当：处于无书状态（本函数由 renderNoBookView 调用）+ 活动 tab 是文库网页
// + 该页尚未绑定（向页面适配器查询）。绑定由页面上的对话框完成，绑定后
// storage 变更（miaBindings）触发本函数刷新，入口消失，页面右下角胶囊常驻。
// B 站图文现在整篇进「代读」，不再走加入书籍这条；文库源只剩中文马克思主义文库。
const WEB_PAGE_RE = /^https:\/\/www\.marxists\.org\/chinese\//

/**
 * 这个 URL 是不是网页阅读源页面。保留 B 站只是为了旧引用仍能跳回原网页；
 * B 站图文已不能再加入书籍，新入口是「代读」。
 *
 * 与 `WEB_PAGE_RE` 分工不同：那条只回答"侧栏要不要给绑定入口"，必须严格对齐
 * manifest 的注入范围；这条回答"一条引用是不是从网页上划出来的"——网页可以绑定到
 * 微信读书的书或阅读器里的书（2026-11 放开），所以跳转时不能只看 bookId 前缀。
 */
function isPageSourceUrl(url) {
  return /^https?:\/\/(?:[A-Za-z0-9-]+\.)*(?:marxists\.org|bilibili\.com)\//i.test(String(url || ''))
}
async function refreshWebBindEntry() {
  const card = document.getElementById('nb-web-card')
  const urlEl = document.getElementById('nb-web-url')
  if (!card) return
  card.hidden = true
  // 视频页签下这张卡不归它管（applyNbTabState 会藏）。这里必须自己再挡一次：
  // renderNoBookView 是先 renderNoBookList（藏卡）再 refreshWebBindEntry（算完可能又显卡），
  // 顺序上本函数在后，不挡就会在视频页签里把"网页阅读源"又摆出来。
  if (_nbTab === 'video') return
  if (_freeMode || effectiveBookBase()) return
  let tab = null
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    tab = tabs && tabs[0]
  } catch (e) { return }
  if (!tab || !tab.id || !WEB_PAGE_RE.test(String(tab.url || ''))) return
  // 视频页不是网页阅读源（2026-12 用户明确）：同一个页面上已经有视频代读入口，
  // 再摆一张「加入一本书」会让人不知道该点哪个。页面里的适配器（source-mia.js）
  // 在视频页也整段退出了，这里再挡一次，防止扩展刚更新时页面里还留着旧的内容脚本。
  if (isGuidedEntryUrl(String(tab.url || ''))) return
  let ans = null
  try { ans = await chrome.tabs.sendMessage(tab.id, { action: 'coreadBindingQuery' }, { frameId: 0 }).catch(() => null) } catch (e) {}
  if (!(ans && ans.ok)) {
    try {
      const resps = await chrome.tabs.sendMessage(tab.id, { action: 'coreadBindingQuery' })
      const arr = Array.isArray(resps) ? resps : []
      ans = arr.find(function (x) { return x && x.ok }) || null
    } catch (e) {}
  }
  if (!ans || ans.bound) return
  // 路径独占一行 chip：取末尾两段并做中间省略，长路径也不会撑破布局
  const full = String(ans.pageUrl || tab.url || '')
  const path = full.replace(/^https?:\/\/[^/]+/, '')
  const segs = path.split('/').filter(Boolean)
  let show = '…/' + (segs.length > 2 ? segs.slice(-2).join('/') : segs.join('/') || path.replace(/^\//, ''))
  if (show.length > 46) show = show.slice(0, 20) + '…' + show.slice(-20)
  if (urlEl) { urlEl.textContent = show; urlEl.title = full }
  card.hidden = false
}

// 手动选书横幅：手动查看期间显示在消息区上方，提供「切换书籍 / 退出手动」入口
function renderManualBanner() {
  const banner = document.getElementById('manual-banner')
  const exitItem = document.getElementById('mm-exit-manual')
  const show = !!_manualBook && !_freeMode
  if (banner) banner.hidden = !show
  if (exitItem) exitItem.hidden = !show
  if (show && _manualBook) {
    const nameEl = document.getElementById('manual-book-name')
    if (nameEl) nameEl.textContent = _manualBook.bookTitle || ''
  }
}

// 打开已读书籍选择弹窗（入口：⋯ 菜单 / 手动选书横幅的「切换书籍」；无书界面不再
// 用它——那边直接把书单列出来了）。每次打开强制拉一次：书读着的时候进来的，图的就是「最新」。
async function openBookPicker() {
  const overlay = document.getElementById('book-picker')
  if (!overlay) return
  overlay.classList.add('on')
  const listEl = document.getElementById('bp-list')
  const emptyEl = document.getElementById('bp-empty')
  if (listEl) listEl.innerHTML = '<div class="bp-msg">加载中…</div>'
  if (emptyEl) emptyEl.hidden = true
  await loadBooks(true)
  const search = document.getElementById('bp-search')
  if (search) search.value = ''   // 每次打开都从全量书单开始（旧关键词不该接着过滤）
  renderBookList()
  if (search) setTimeout(() => search.focus(), 100)
}

// 弹窗里的书单（与无书界面书单共用 _bookPickerList / buildBookItem，只是有自己的搜索词）
function renderBookList() {
  const listEl = document.getElementById('bp-list')
  const emptyEl = document.getElementById('bp-empty')
  if (!listEl) return
  if (_booksFailed && !_bookPickerList.length) {
    listEl.innerHTML = '<div class="bp-msg bp-err">CoRead 本机服务未启动，无法读取已读书籍</div>'
    return
  }
  const searchEl = document.getElementById('bp-search')
  const q = (searchEl ? searchEl.value : '').trim().toLowerCase()
  const list = _bookPickerList.filter(b => !q || (b.bookTitle || '').toLowerCase().includes(q))
  listEl.innerHTML = ''
  if (!list.length) {
    if (emptyEl) {
      emptyEl.hidden = false
      emptyEl.textContent = q ? '无匹配的书籍' : '暂无已读书籍记录'
    }
    return
  }
  if (emptyEl) emptyEl.hidden = true
  for (const b of list) listEl.appendChild(buildBookItem(b))
}

// 删除一本书的记录。**只清共读侧**：划线、章节缓存、聊天、「已读书籍」记录。
//
// ⚠️ 模型的边界（2026-11 用户定调，别再来回改）：
//   侧栏这一栏里的每一项 = **这本书的讨论记录**，不是那个 PDF 文件；
//   阅读器「书库」里的每一项 = **那个 PDF 原件**。
//   两个界面各自只删自己那一样，**不做"二选一"弹窗**——那等于把两件东西塞进一次选择里，
//   用户得先想清楚"我现在站的这个列表代表什么"，而这件事本来就该由界面替他定好。
//   所以这里永远只打 /book-delete；原件在阅读器书库里删（见 reader.js 的 deleteReaderBook）。
//   历史（别再走回去）：这里曾经会让阅读器的书二选一（记录 / 连原件一起删），
//   用户当场否掉——"书库里的项应该只是指的原件，而会话里的项才对应这些记录"。
async function deleteBook(b) {
  if (!b || !b.base) return
  const title = b.bookTitle || '这本书'
  const readerBook = isReaderBook(b)
  const ok = await showConfirm(`删除《${title}》的讨论记录？`,
    '将删除这本书的划线、章节缓存与聊天记录（含「已读书籍」列表），此操作不可恢复。'
    + (readerBook ? '\n原件不在这里删：它留在阅读器「书库」里，要删那份文件请去那里。' : ''))
  if (!ok) return
  try {
    const resp = await fetch(`${RECEIVER}/book-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ base: b.base }),
    })
    if (!resp.ok) throw new Error('bad status')
  } catch {
    showToast('删除失败：CoRead 本机服务无响应', true)
    return
  }
  // 删除的是当前有效上下文（正在阅读/手动查看的书）→ 重置为无书状态，
  // 避免残留上下文继续绑定已删除的书（消息区/引用/命中都按书隔离）
  if (effectiveBookBase() === b.base) {
    if (_manualBook && _manualBook.base === b.base) _manualBook = null
    if (_currentBook && _currentBook.base === b.base) _currentBook = null
    saveState()
  }
  // 本地引用列表清理（removeAnns 统一处理"移除的是当前选中引用 → 清空选中态"）
  removeAnns(a => baseBookId(a.bookId) === b.base)
  // 移除消息区残留的该书气泡：loadHistory 回放出的 DOM 还在，书已删不可再展示。
  // 用 all:true 拿全量——**要删的正是当前不可见的那批**（书已删、已不是当前上下文），
  // 走默认过滤会一条都拿不到。
  for (const el of nodesInContext({ all: true })) {
    if ((el.dataset.book || '') === b.base) el.remove()
  }
  saveState()
  onEffectiveContextChange()
  renderCurrentBook()
  renderNoBookView()
  renderManualBanner()
  // 刷新已读书籍列表（弹窗 + 无书界面的内联书单是同一份数据）
  _bookPickerList = _bookPickerList.filter(x => x.base !== b.base)
  renderBookList()
  renderNoBookList()
  // AI-021：广播删除事件，网页适配器（source-mia.js）据此清理本地页面→书绑定，
  // 避免残留绑定下次访问页面时把已删的书重新建出来
  try { chrome.runtime.sendMessage({ action: 'coreadBookDeleted', base: b.base }) } catch {}
  showToast(`已删除《${title}》`)
}

function closeBookPicker() {
  document.getElementById('book-picker')?.classList.remove('on')
}

// 手动选一本书：进入「手动查看该书历史记录」状态。_manualBook 优先于实时检测
//（effectiveBook），实时上下文照常记录在 _currentBook；检测到真实阅读后自动退出。
function pickBook(book) {
  if (!book || !book.base) return
  _conversationExited = false
  closeBookPicker()
  const same = _manualBook && _manualBook.base === book.base
  _manualBook = { base: book.base, bookTitle: String(book.bookTitle || '').trim() }
  saveState()
  if (!same) {
    // 手动选书是一次明确的上下文切换：引用/消息/命中/滚动全部按新书重算。
    // 不写 _currentBook（它只记录实时检测），后续实时上下文照常覆盖
    onEffectiveContextChange()
    showToast(`已切换到《${_manualBook.bookTitle || '…'}》的历史记录`)
  }
  renderCurrentBook()
  renderNoBookView()
  renderManualBanner()
  // 手动选书切换同样在消息区恢复可见后再滚到底部（无书状态进入时 #msgs 是隐藏的）
  if (!same) scrollMsgsToBottom()
}

// 停止手动选书：恢复自动跟随（实时检测到哪本书就显示哪本）
function exitManualBook() {
  if (!_manualBook) return
  const was = _manualBook
  _manualBook = null
  saveState()
  onEffectiveContextChange()
  renderCurrentBook()
  renderNoBookView()
  renderManualBanner()
  scrollMsgsToBottom()
  // 退出后立即向活动 tab 查询真实阅读上下文（可能正在读书）
  refreshCurrentBook()
  showToast(`已退出《${was.bookTitle || '…'}》的手动查看`)
}
// ── 轻提示 toast ──────────────────────────────────────────────────────────
function showToast(text, isErr) {
  const el = document.getElementById('toast')
  if (!el) return
  el.textContent = text
  el.classList.toggle('err', !!isErr)
  el.classList.add('on')
  clearTimeout(_toastTimer)
  _toastTimer = setTimeout(() => el.classList.remove('on'), 2600)
}

// ── 遮罩点击关闭（弹窗/抽屉通用）───────────────────────────────────────────
// 必须「按在遮罩上、也在遮罩上松开」才算点遮罩。只看 click 的 e.target 是不够的：
// 在面板内按下、拖到遮罩上松开时，click 的目标是 press/release 两者的**最近公共祖先**
// ——正是遮罩本身，于是弹窗被误关（在输入框里选中文字往外拖、按下后手滑出面板都会踩到）。
// 因此记下 mousedown 目标并校验 mouseup 目标，两者都落在遮罩上才关闭。
// 松开点落在遮罩外（含拖出浏览器窗口）一律不关。
function bindMaskClose(overlay, close) {
  if (!overlay) return
  let downOnMask = false
  overlay.addEventListener('mousedown', (e) => { downOnMask = e.target === overlay })
  overlay.addEventListener('mouseup', (e) => {
    const onMask = downOnMask && e.target === overlay
    downOnMask = false
    if (onMask) close()
  })
}

// ── 事件绑定 ──────────────────────────────────────────────────────────────

// 打开引用列表（卡片上的切换引用按钮）
document.getElementById('rc-switch-btn').addEventListener('click', () => {
  openDrawer()
  postSidebarDebug({ stage: 'drawer-open' })
})

// 卡片折叠/展开
document.getElementById('rc-collapse-btn').addEventListener('click', () => {
  const card = document.getElementById('ref-current')
  const btn = document.getElementById('rc-collapse-btn')
  card.classList.toggle('collapsed')
  btn.textContent = card.classList.contains('collapsed') ? '▸' : '▾'
})

// AI-018：点击折叠态概览直接展开卡片（看完整引用不用先点表头折叠按钮）
document.getElementById('rc-preview')?.addEventListener('click', () => {
  const card = document.getElementById('ref-current')
  card.classList.remove('collapsed')
  document.getElementById('rc-collapse-btn').textContent = '▾'
})

// 跳转到原文位置（微信读书原生章节 URL）
document.getElementById('rc-jump-btn').addEventListener('click', () => {
  if (!_freeMode && selectedAnn) globalThis.CoreadUsage?.emit('back_to_source', { mode: 'question' })
  if (selectedAnn) jumpToAnnotation(selectedAnn)
})

/**
 * 引用卡上「切换引用 ▸」被点到了。
 *
 * 除了记一笔，还要**采一串快照**（2026-11）：
 * 用户报"点切换引用之后底层界面回到选书界面"，而日志里**没有任何导航记录**——
 * 也就是说"跳"不是扩展发起的，或者发生在别的地方。分不清就不能再修。
 * 从点开抽屉那一刻起，连续几秒记录**阅读器**（URL / 书 / 是否显示书库）与
 * **侧栏**（抽屉开着没 / 书单开着没 / 当前书）的状态，最后一次性上报。
 * 这样"哪一层、在第几秒跳的"直接可读。
 */
function snapshotAroundSwitch() {
  const shots = []
  const sideState = () => ({
    drawer: !!(document.getElementById('ref-drawer') || {}).classList?.contains?.('on'),
    picker: !!(document.getElementById('book-picker') || {}).classList?.contains?.('on'),
    book: effectiveBookBase().slice(0, 14) || '(空)',
    ref: String(((document.getElementById('rc-text') || {}).textContent) || '').slice(0, 16),
  })
  const tick = async (tag) => {
    let reader = null
    try {
      // 与 refreshCurrentBook 用同一条**只给后台**的查询（带 req）：快照要反映的是
      // "后台认为该认哪本"，不是"阅读器页面自己开着哪本"。
      const req = 'snap-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)
      const r = await chrome.runtime.sendMessage({ action: 'readerContextQuery', req })
      reader = r && r.req === req && r.ok
        ? (r.book ? { book: String(r.book.bookTitle || '').slice(0, 12) } : { book: '(无书→书库)' })
        : { error: 'r.failed' }
      // `activeKind` 取代了原来的 `via`（2026-11 二次改版）：现在后台只报"活动标签页是
      // 哪一类页面"，不再有"后台挂着的阅读器"那一路。快照里带着它，一眼可读
      // "那一刻侧栏认的是哪本书、凭的是什么"。
      if (r && r.req === req && r.ok) reader.activeKind = String(r.activeKind || '')
    } catch (e) { reader = { error: '消息失败' } }
    shots.push(Object.assign({ tag, t: Date.now() % 100000 }, sideState(), { reader: JSON.stringify(reader) }))
  }
  ;(async () => {
    await tick('0s')
    for (const [ms, tag] of [[400, '0.4s'], [1200, '1.2s'], [3000, '3s'], [6000, '6s']]) {
      await new Promise((r) => setTimeout(r, ms === 400 ? 400 : 800))
      await tick(tag)
    }
    postSidebarDebug({ stage: 'switch-snapshots', shots })
  })().catch(() => {})
}

document.getElementById('rc-switch-btn')?.addEventListener('click', () => {
  postSidebarDebug({ stage: 'btn-switch-ref', hasRef: !!selectedAnn, text: String((selectedAnn && selectedAnn.selectedText) || '').slice(0, 20) })
  snapshotAroundSwitch()
})

// 返回跳转前的位置（AI-006）
document.getElementById('rc-jump-back-btn').addEventListener('click', () => {
  jumpBack()
})

// 删除当前引用
document.getElementById('rc-del-btn').addEventListener('click', () => {
  if (selectedAnn) deleteRef(selectedAnn)
})

// 取消当前引用
document.getElementById('rc-deselect-btn').addEventListener('click', () => {
  selectedAnn = null
  clearPendingSelect()  // 显式取消：待办意图被取代
  saveState()
  renderRefUI()
})

// 关闭抽屉
document.getElementById('drawer-close-btn').addEventListener('click', closeDrawer)
bindMaskClose(document.getElementById('ref-drawer'), closeDrawer)

// 搜索引用（输入框同样是"输入框引号镜像"的受害面：净化后再取词，与检索口径一致）
document.getElementById('drawer-search').addEventListener('input', (e) => {
  cleanInputBidi(e.target)
  drawerSearchQuery = e.target.value
  renderDrawer()
})

// ── 字号调节（AI-002）────────────────────────────────────────────────────
try {
  document.getElementById('fs-up').addEventListener('click', () => setFontSize(_fontSize + 1))
  document.getElementById('fs-down').addEventListener('click', () => setFontSize(_fontSize - 1))
  applyFontSize()
} catch {}

// ── 消息 ────────────────────────────────────────────────────────────────────
let thinkingEl = null
// 「正在…」文案按 agent 处理步骤更新（2026-10）：agent 经 receiver 推 SSE
// type=agent-state（step: resolve=引用解析 / answer=生成回复 / reader-index=补读者向量），气泡文案跟着换；
// 状态迟迟未到（agent 正在处理上一条/排队）则按等待时长走兜底文案。
const THINKING_COPY = {
  init: '正在理解你的提问',
  resolve: '正在准备并查找此前讨论过的内容',
  answer: '正在组织回答',
  readerIndex: '正在更新索引',
  fallback1: '正在结合上下文思考',
  fallback2: '内容较多，仍在思考',
}
const _thinkingFallbacks = []  // 兜底文案定时器（hideThinking / 步骤到达时清除）
let _thinkingStepArrived = false  // 是否已收到 agent 步骤（收到后兜底不再覆盖）

function setThinkingLabel(text) {
  if (!thinkingEl) return
  const label = thinkingEl.querySelector('.bubble > span:first-child')
  if (label) label.textContent = text
}
/**
 * 代读逐段进度文案（2026-12-09 用户定）：agent 每写完一段写一行 step=reading 的状态，
 * 侧栏思考气泡直接显示"正在代读 5/19 · 段标题"，长视频几分钟的等待一直有事可看。
 * 分段刚完成时 done=0，先告诉读者一共几段。
 */
function readingProgressLabel(progress) {
  const total = Math.max(0, Number(progress?.total) || 0)
  const done = Math.min(total, Math.max(0, Number(progress?.done) || 0))
  if (!total) return '正在代读…'
  if (!done) return `正在代读 · 共 ${total} 段`
  const title = String(progress?.title || '').trim()
  return `正在代读 ${done}/${total}` + (title ? ` · ${title.slice(0, 24)}` : '')
}
function clearThinkingFallbacks() {
  for (const t of _thinkingFallbacks) clearTimeout(t)
  _thinkingFallbacks.length = 0
}
function scheduleThinkingFallback(delay, text) {
  const t = setTimeout(() => {
    if (thinkingEl && !_thinkingStepArrived) setThinkingLabel(text)
  }, delay)
  _thinkingFallbacks.push(t)
}

function showThinking(bookId) {
  hideThinking()
  _recoverAnswerSeen = false  // 新一轮提问：允许在需要时重新弹思考气泡
  // AI-001：记录本次回复归属的书，后续 assistant 流式气泡继承此书签
  _thinkingBook = baseBookId(bookId) || ''
  const msgs = document.getElementById('msgs')
  thinkingEl = document.createElement('div')
  thinkingEl.className = 'msg-thinking'
  thinkingEl.dataset.book = _thinkingBook  // AI-001：跟随本次回复的书
  thinkingEl.innerHTML = `<div class="bubble"><span>${THINKING_COPY.init}</span><span class="dot"></span><span class="dot"></span><span class="dot"></span></div>`
  msgs.appendChild(thinkingEl)
  msgsRecord('thinking', thinkingEl)
  applyBookFilter()
  maybeAutoScroll(msgs)
  // 兜底文案：agent 状态未在预期时间内到达（排队/长思考）时逐步换文案
  _thinkingStepArrived = false
  scheduleThinkingFallback(5000, THINKING_COPY.fallback1)
  scheduleThinkingFallback(15000, THINKING_COPY.fallback2)
}

function hideThinking() {
  // 有回复开始渲染（流式分片 / 完整记录 / 历史补渲染）→ 本打开会话里不再由
  // 「未回复提问恢复」逻辑重新弹思考气泡（否则已出现的回复旁会再挂一个思考中）
  _recoverAnswerSeen = true
  clearThinkingFallbacks()
  if (thinkingEl) { thinkingEl.remove(); thinkingEl = null }
  // 2026-11 拆开：**撤思考气泡 ≠ 这一轮结束**。流式第一片到达时也会撤它，而那一刻回答才
  // 刚开始打字 —— 按钮必须继续是「停止」（用户定调：整条回答写完之前都能停）。
  // 所以这里只负责气泡，"按钮该是什么"交给 syncSendBtn() 按实际进度算；
  // "本轮结束"由各处显式调 finishWaiting()（答案落库 / 停止 / 失败 / 放弃等待）。
}

// 去重：跟踪已显示的 assistant 消息（前 200 字指纹）
const _seenFingerprints = new Set()
const _seenReplyIds = new Set()
function rememberReplyIdentity(el, messageId) {
  if (!el || !Number(messageId)) return
  _seenReplyIds.add(Number(messageId))
  el.dataset.messageId = String(messageId)
  observeVideoReply(el)
  if (!isVideoConvKey(el.dataset.book) && !isFreeConvKey(el.dataset.book)) globalThis.CoreadUsage?.view(el, messageId, 'answer')
  window.CoreadReplyComments?.bindReply?.(el, messageId)
}

// 系统提示气泡（2026-09）：/收口 等系统反馈——区别于普通消息的小号灰字样式。
// 2026-11：可传 bookId 显式归属（自由模式的多对话提示要挂在当前那场对话下，
// 否则按默认归属回落到哨兵 key，切到别的对话时这条提示会串场）。
function renderSystemBubble(content, bookId) {
  const msgs = document.getElementById('msgs')
  if (!msgs) return
  const el = document.createElement('div')
  // 含换行的回执（/相处 的清单、/归档 的产物说明）多带一个 multi：CSS 据此改左对齐，
  // 单行短提示（/收口 等）仍居中。2026-10
  el.className = /\n/.test(String(content || '')) ? 'msg-system multi' : 'msg-system'
  const book = bookId || effectiveBookBase()
  if (book) el.dataset.book = baseBookId(book)
  el.innerHTML = `<div class="bubble">${esc(content)}</div>`
  msgs.appendChild(el)
  msgsRecord('system', el)
  applyBookFilter()
  maybeAutoScroll(msgs)
}

// ── 会话开场（2026-11）────────────────────────────────────────────────────────
// 新建一场对话 / 刚要跟一本书开聊时，消息区是空的。"空"本身不难看，难的是用户
// 站在那里不知道下一步点哪儿：原先自由模式只落一条灰字提示（讲的是现象），读书
// 模式则**什么都没有**。
//
// 形态（2026-11 用户定调，第一版被否掉过，别再走回去）：
//   第一版是**一张卡**——白底描边 + 标题行「这场共读还没开始」+ 引文块 + 两颗占满
//   整宽的按钮 + 末行小字。用户的评价是"太重、太像说明书"：那一格的信息量是界面
//   别处的三倍，读起来像一张表单，不像对话的开场。
//   现在只剩两行，居中：
//     · 一句话回答"我在哪"（引文走**行内引子**：一道绿竖线 + 原文，不再套第二个框）
//     · 一行小胶囊回答"能做什么"（不占满整宽，所以读起来是"提议"不是"表单"）
//
// 三条设计规矩（后续改这里时别丢）：
//   ① 胶囊必须真的能点出结果。凡是写"点上方某某"的文案都不算设计——用户刚进来，
//      不该先去找控件；
//   ② 引文必须来自用户自己的划线（RECENT_ANNS），不写"例如…"这种占位口水话。
//      这条是这个产品的立身之本：它只聊你真正读到的地方；
//   ③ 产品规则（"它知道你读到哪"这类）只挂在悬停提示上，**不占屏幕**——第一版把它
//      做成末行小字，正是"说明书感"的来源之一。
//
// 归属：整块 data-book = 当前书 / 当前对话 key。
// applyBookFilter 按 data-book 过滤消息区的子元素，所以切书 / 切对话 / 进出自由模式
// 时这一块会跟着上下文一起走；loadHistory 末尾的 syncIntro 负责补内容。

// 判定的判定留痕：结果**变了**才上报一次（见 renderIntro 里的说明）。
// 为什么要细到 base / loaded / real：这几种原因在界面上长得一模一样——都是"什么都没有"
// ——没有这条留痕就只能靠猜，2026-11 已经因此白跑了一轮。
let _introTraceLast = ''
function introTracePost(rec) {
  const sig = `${rec.base}|${rec.real}|${rec.loaded}|${rec.free}`
  if (sig === _introTraceLast) return
  _introTraceLast = sig
  if (window.__coreadIntroTrace) window.__coreadIntroTrace.push(rec)   // DOM 层自测读它
  postSidebarDebug({
    stage: 'intro',
    base: String(rec.base || '').slice(0, 20),
    real: rec.real,          // 消息区是否已有真实内容（气泡/思考中/系统通报）
    loaded: rec.loaded,      // /history 是否已回放完（没跑完就不许画，避免闪一下）
    free: rec.free,          // 自由模式 / 读书模式
    before: rec.before,      // 本次判定前卡是不是藏着的
    len: rec.contentLen,
    msgs: msgsDigest(),      // 消息区里到底坐着谁 —— "real=true 却没有消息"那类问题全靠它
    log: Array.isArray(_msgsLog) ? _msgsLog.slice(-12) : [],   // 最近 12 笔追加（只记类名/归属/长度）
  })
}

/**
 * 这一格对**当前上下文**来说，还有没有真实内容？
 *
 * 判据就一句：nodesInContext() 里有没有东西（它已经按归属 + 可见性过滤过了）。
 * 这里不再自己遍历——2026-11 就是因为在这里裸写遍历、撞上别的书的隐藏气泡，
 * 开场卡整整两轮没露面。
 *
 * 注意：**思考中气泡不算内容**（正在等回答，会话本身还是空的）。它本来带的是当前
 * 书的标、会被 nodesInContext() 收进来，所以在这里单独剔除。
 */
function hasRealMsg() {
  for (const el of nodesInContext()) {
    if (el.classList && el.classList.contains('msg-thinking')) continue
    return true
  }
  return false
}

// 真实消息落库 → 开场卡让位。只对**当前上下文**的消息生效（见 msgInCurrentContext）：
// 别的书/别的对话来消息，不该把当前这场空对话的开场卡顺手摘了。
function dropIntroIfReal(el) {
  if (msgInCurrentContext(el)) dropIntro()
}

/**
 * 黑匣子（2026-11）：消息区里每一次追加都记一笔，只记**结构**不记内容
 *（id / class / data-book / 长度），滚动保留最近 30 笔。
 *
 * 为什么需要它：开场卡的判据是"消息区空不空"，而"消息区里到底有什么"这件事在
 * 用户机器上一直是黑的——实测出现过 `real=true` 但库里一条消息都没有的情况
 *（卡因此按设计不画，看起来就是"还是什么都没有"），光看日志分不出那个占位的是
 * 思考气泡、系统通报还是别的书留下的残影。DOM 层自测里有 `document` 替身可以随便查，
 * 真实侧栏里没有 DevTools 就只能靠这个。
 */
// ⚠️ 用 var 不用 const/let：introTracePost 可能在本文件后面那段声明执行之前就被调用
//（函数声明提升、顶层链又跑得早），换成 const 会撞上暂时性死区、把整个侧栏脚本打断。
var _msgsLog = []
function msgsRecord(what, el, extra) {
  if (isIncognitoFreeKey(el?.dataset?.book)) return
  try {
    _msgsLog.push({
      t: Date.now() % 100000,
      what,
      cls: (el && el.className) || '',
      id: (el && el.id) || '',
      // doc=归属哪本书/哪场对话：""=没打标的（历史/哨兵），"none"=元素上没有 dataset
      doc: el && el.dataset ? String(el.dataset.book || '') : 'none',
      len: el && el.innerHTML ? String(el.innerHTML).length : 0,
      ...(extra || {}),
    })
    if (_msgsLog.length > 30) _msgsLog.shift()
  } catch {}
}

// 消息区当前的"内容地图"（给上报用）：**只列可见的**，其余按归属归成一句统计。
// 为什么要这么写：消息区是所有书共用一个容器，里面有几百条别的书的隐藏气泡是常态
//（2026-11 实测：一次上报打出 400+ 个节点，日志直接没法看，真正有用的那句被淹了）。
function msgsDigest() {
  const vis = []
  let hidden = 0
  const byBook = {}
  // msgs-walk-ok: 诊断专用——它要的恰恰是**全部**节点（含隐藏的），才能报出
  // "隐藏了多少、分别是哪些会话"。走 nodesInContext({all:true}) 拿到原始列表。
  for (const el of nodesInContext({ all: true })) {
    const hiddenNow = el.style && el.style.display === 'none'
    if (hiddenNow) {
      hidden++
      const b = (el.dataset && el.dataset.book) || '(无归属)'
      byBook[b] = (byBook[b] || 0) + 1
      continue
    }
    if (vis.length < 12) vis.push(`${el.id || el.className || el.tagName}${el.dataset && el.dataset.book ? '@' + String(el.dataset.book).slice(0, 8) : ''}`)
  }
  const tail = hidden ? `  [+隐藏 ${hidden} 条：${Object.entries(byBook).map(([b, n]) => `${b.slice(0, 8)}×${n}`).join(' ')}]` : ''
  return (vis.join(',') || '(可见区为空)') + tail
}

// 摘掉开场。真实消息一到就调用（新会话开张那一刻，这几行就该消失）。
// 留着节点的壳、只清内容并置 hidden：下次切到一场空对话时 syncIntro 直接复用。
function dropIntro() {
  const el = document.getElementById('intro')
  if (!el) return
  el.hidden = true
  el.innerHTML = ''
  // 居中是给"空态"用的：有内容了必须撤掉，否则消息会从中间开始排
  const msgs = document.getElementById('msgs')
  if (msgs) msgs.classList.remove('intro-on')
}

// 开场文案。刻意只有两行（第一版是"标题 + 副文案 + 末行小字"三层，用户嫌像说明书）：
//   title = 一句话回答"我在哪"，ann = 可选的行内引子（你的划线）
//   acts  = 可选的一行小胶囊
// 产品规则那两句（原末行小字）没删，收进 PROD_RULES，渲染时挂到 title 的悬停提示上。
//
// ⚠️ **按钮资格**（2026-11 用户定调，别再往回加）：
//   这是"新建会话、还没有任何气泡"的状态。此处**凡是用户自己打字就能做到的事，都不该有按钮**——
//   「提个问题」只是把光标挪进输入框、输入框就在下面，属于多余；
//   「选一条已有的划线」更糟：这场对话**还没有引用**，让空会话去"选引用"是自相矛盾。
//   有资格留下的只有"光靠打字拿不到"的东西：
//     · 先说我的看法   → 替你选中那条划线 + 填好话头（划线是现成的，替你挂上）
//     · 接着「上一场」聊 → 切到指定那场对话（对话在别处，替你切过去）
//     · 从会意图里选个知识点 → 打开图并选为引用（图在别处，替你打开）
//   没有划线时这场共读本来就开不了张：**不出按钮**，把话说明白即可。
//   （有划线时也只留「先说我的看法」一颗：另一颗"提个问题"同样只是把光标挪进输入框。）
// ⚠️ **开场不出任何按钮**（2026-11 用户定调，这是最终版，别再往回加）：
//   走到这一版之前挂过五颗，全被否掉，理由归成一句：**空会话里不该有能点的东西**。
//     ·「提个问题」「说点什么」——只是把光标挪进输入框（输入框就在下面）
//     ·「选一条已有的划线」——这场对话还没有引用，让空会话去选引用是自相矛盾
//     ·「接着说某场对话」——用户是新建一场进来的，劝他聊别的等于说"你建的这个多余"
//     ·「先说我的看法」/「从会意图里选个知识点」——**用户原话：多余的**
//   产品在这一格要做的只有一件事：把状态说清楚 + 一句箴言填空。动作入口有两处已经够了——
//   输入框（想说什么直接打）和下方引用卡/书里的划线（起点）。
//   所以 introPlan 只返回 title（主句），不再有 acts。
const INTRO_TITLE = '和这本书聊起来'
const PROD_RULES = '它知道你读到哪，只聊你已经读到的地方'

/**
 * 开场箴言（2026-11 用户定调）。
 *
 * 为什么要有它：空态真正的问题**不是排版，是内容**——中间什么都没有，怎么摆都显得空旷。
 * 曾经把内容推到底部、"用位置去救空旷"，那是治错了病。这里放一句有分量的话，
 * 让它站在中间当重心；"这本书还一句话没聊过"退到下面当一句状态说明。
 *
 * 选的是马克思《〈政治经济学批判〉序言》（1859）里那句：
 *   在科学的入口处，正像在地狱的入口处一样，必须提出这样的要求：
 *   **这里必须根绝一切犹豫；这里任何怯懦都无济于事。**
 * 上句本身是马克思转引但丁《神曲·地狱篇》第三歌的铭文——他把"入口处"从地狱挪到了
 * 科学上。只把下半句刻在开场是因为半句就够重，整句太长会压平重心。
 *
 * ⚠️ 出处别写错：《资本论》第一卷序言里**没有**这一句（那里是"在科学上没有平坦的大道"，
 * 出自《资本论》法文版序与跋）。这里是《政治经济学批判》序言。
 *
 * 换箴言只改这一处（文案 + 出处一起改）。
 */
const MOTTO = {
  text: '这里必须根绝一切犹豫',
  // 署名只留人名（2026-11 用户定调）：空态里写"《〈政治经济学批判〉序言》"这种一串
  // 书名号太重，也把一句用来填空的话抬成了学术引注。要查出处的人自己去查。
  from: '卡尔·马克思',
}

function introPlan(base) {
  if (_freeMode) {
    if (!base) return { title: '新建或打开一场自由对话' }
    if (isIncognitoFreeKey(base)) return { title: '这是一场无痕对话', rules: '关闭侧栏后内容消失' }
    return {
      // 固定一句，**不写"第几场"**（2026-11 用户定调）：场次是个跟用户当下的意图
      // 无关的计数器——他刚新建了一场，关心的是"这场能干什么"，不是编号。
      title: '这是一场自由对话',
      rules: '普通对话会保留原文，闲置后自动整理进知识库',
    }
  }
  // 视频代读的对话（2026-12 用户实报：在视频结果页旁边，侧栏写着"这本书还没有对话"）。
  // 它不是一个"书"：主句换成视频；说明也别说"读到哪"——视频是代读替你看完了。
  if (isVideoConvKey(base)) {
    const kind = videoKindOfKey(base)
    if (kind === 'article') {
      return {
        title: '这篇图文还没有对话',
        rules: '图文已经代读过了，结果在独立结果页里；想追问图文内容，直接在这里问',
      }
    }
    if (kind === 'note') {
      return {
        title: '这条笔记还没有对话',
        rules: '笔记已经代读过了，结果在独立结果页里；想追问笔记内容，直接在这里问',
      }
    }
    return {
      title: '这个视频还没有对话',
      rules: '视频已经代读过了，结果在独立结果页里；想追问视频内容，直接在这里问',
    }
  }
  // 读书模式：**固定一句**（2026-11 用户定调）。
  // 不按"有没有划线"分两种文案——加那个判断是我自己多出来的复杂度，用户明确否掉：
  // "不要再加这个 hasAnn 的判断了，都用'这本书还没有对话'"。
  // 也**不再写书名**：顶栏已经写着《…》了（这就是当初"和《…》聊起来"那句话的问题之一，
  // 另一个问题是搭配——书是被聊的对象，不是跟你聊天的对方）。
  // 主句短还带来一个好处：不会再出现"长书名把这句话顶成两行"那种事故（实测过）。
  return {
    title: '这本书还没有对话',
    rules: PROD_RULES,
  }
}

// 重画开场。只有"当前上下文一条内容都没有、且历史已回放完"时才画——
// 后者是为了避掉启动那一小段空窗：历史还没回来就先画，回来一看有消息再摘掉，
// 用户看到的是闪一下（loadHistory 会把 _histLoaded 置真）。
function renderIntro() {
  const el = document.getElementById('intro')
  if (!el) return
  const base = effectiveBookBase()
  const real = hasRealMsg()
  // 留痕（2026-11 排查用）："该出现却没出现"时，唯一能区分"没轮到画 / 判据不满足 /
  // 画了又被清掉"的证据就是这一条。判定结果变了才上报一次 —— 每次上下文变化都刷屏的话，
  // 这份日志就没法读了；而"变了才报"恰好把用户看得见的每一次状态切换都记下来。
  if (!isIncognitoFreeKey(base)) introTracePost({ base, real, loaded: _histLoaded, free: _freeMode, before: el.hidden, contentLen: el.innerHTML.length })
  // 无有效上下文（书架/首页，读书模式）→ 由「无书默认界面」接管，这里不画
  if ((!base && !_freeMode) || real || (!_histLoaded && !_freeMode)) { dropIntro(); return }
  const plan = introPlan(base)
  if (!plan || !plan.title) { dropIntro(); return }   // 兜底：连一句话都给不出就别占地方
  // ── 结构：**永远三行**（2026-11 用户定调）────────────────────────────────
  //   主句（我在哪）→ 箴言（填空、给分量）→ 署名
  // 层次：主句 15px/最深（语用：先知道这是什么场合），箴言 13px/浅（审美），署名 11px/最浅。
  // 划线**不在这里显示**（用户明确："开场里不该显示那行划线"）：它是内容，不是提示；
  // 下方引用卡已经显示它了。所以这里不再拼任何引文块。
  // 主句文案由 introPlan 按"有没有划线"给（有 → 聊起来；没有 → 还没开张），
  // 但**显示的行数永远一样**——这一点很关键：开场不该因有没有划线而变形。
  const capHtml = `<div class="it-cap" title="${escAttr(plan.rules || PROD_RULES)}">${esc(plan.title)}</div>`
  el.dataset.book = base
  el.hidden = false
  // 也不绑任何点击事件：开场里没有按钮（见文件头的按钮说明）。
  el.innerHTML =
    capHtml +
    `<div class="it-motto">${esc(MOTTO.text)}</div>` +
    `<div class="it-from">${esc(MOTTO.from)}</div>`
}

/**
 * 当前上下文该不该有开场——每次上下文变化 / 历史回放完 / 消息落库后调一次。
 * 置 hidden 之后不 return：applyBookFilter 要照常跑（它决定这一块在当前书下显示与否）。
 *
 * `#msgs.intro-on` 是配套的：空态整块居中（上下留白），有消息时去掉这个类，
 * 消息照旧从顶部往下排。两件事必须同生同灭，所以放在这一个函数里。
 */
function syncIntro() {
  renderIntro()
  const el = document.getElementById('intro')
  const msgs = document.getElementById('msgs')
  if (msgs) msgs.classList.toggle('intro-on', !!(el && !el.hidden))
  if (el) applyBookFilter()
}

/**
 * 追加一个气泡。
 * @returns {HTMLElement|null} 新建的气泡（被去重/就地升级吸收时返回 null）——
 *   调用方（submit）要靠它记住"本轮提问的气泡"，停止时才能精确删掉那一颗。
 */
function addBubble(role, content, extra, note, bookId, sources, messageId) {
  // assistant 消息去重
  const incognito = isIncognitoFreeKey(bookId)
  if (role === 'assistant' && !incognito) {
    const fp = (content || '').slice(0, 200)
    if (messageId ? _seenReplyIds.has(Number(messageId)) : _seenFingerprints.has(fp)) return null
    _seenFingerprints.add(fp)
    if (_seenFingerprints.size > 200) _seenFingerprints.clear()  // 防止无限增长
  }

  const msgs = document.getElementById('msgs')
  const el = document.createElement('div')

  // AI-001：书签标记，供按书隔离消息区（引用回复走 _renderRefReply，其内单独打标）
  if (bookId) el.dataset.book = baseBookId(bookId)
  if (messageId != null) el.dataset.messageId = String(messageId)

  if (role === 'user') {
    el.className = 'msg-user'
    // 带引用的提问 → 上方横幅（引用原文）+ 正文；普通提问照旧整段纯文本
    renderQuoteBubble(el, content)
  } else if (role === 'user-popup') {
    // 来自共读弹窗的用户消息：显示引用 + 用户问题，并启动思考动画。
    // 引用同样走**上方横幅**（2026-11）：弹窗只给 selectedText 字段、正文里没有前缀，
    // 由 quotedQuestionText 拼成库里那套形态再交给同一个渲染——不拼的话气泡里会是一行
    // 生文本 `> "原文"`（绿底上多一个尖括号）。
    showThinking(bookId)
    el.className = 'msg-user'
    const popupRef = extra || {}
    renderQuoteBubble(el, quotedQuestionText({
      content, selectedText: note, bookTitle: popupRef.bookTitle, chapter: popupRef.chapter,
    }))
  } else {
    if (!incognito && (_pendingRefs.length || _streamEl)) {
      if (_streamEl) {
        // 流式已显示但最终记录走了兜底路径（-1 标记丢失等）：就地升级/补齐，
        // 避免在已显示的气泡旁再渲染一个重复气泡
        const entry = _pendingRefs.shift()
        if (entry && entry.ref) upgradeStreamToRefReply(_streamEl, entry.ref, content, sources, messageId)
        else patchStreamedComplete(_streamEl, content, sources, messageId)
        _streamEl = null
        finishWaiting()   // 答案补齐进已显示的气泡 = 这一轮结束，按钮回「发送」
        revealTurnHits()  // 本轮命中攒到最后一次性亮出（不弹了又收）
        return null
      }
      // 非流式的完整渲染（历史回放 / 兜底）：直接渲染
      _renderRefReply(content, sources, bookId, messageId)
      return null
    }
    hideThinking()
    el.className = 'msg-assistant'
    // `l3 both`：同一问题的第二份答案（新路径 B）单独一条气泡，左边加一道色边区分。
    // 标记只认正文第一行那个前缀——落库时就写在里面，历史回放也认得出。
    if (String(content || '').startsWith('〔B · 新路径〕')) el.classList.add('alt-b')
    el.innerHTML = mdBubble(content, sources)
  }

  if (role === 'assistant' && !incognito) {
    rememberReplyIdentity(el, messageId)
    ensureReplySpeakButton(el)
  }
  msgs.appendChild(el)
  msgsRecord('bubble:' + role, el)
  dropIntroIfReal(el)   // 会话开张了：这场对话的开场卡（若有）到此为止
  applyBookFilter()
  maybeAutoScroll(msgs)
  // 懒人模式：语音发出那一轮的完整回复渲染完 → 自动朗读（历史回放不走这条）。
  if (role === 'assistant') maybeAutoSpeakReply(el)
  return el
}

// ── 消息去重 ──────────────────────────────────────────────────────────────
// 去重只依赖 _seenMsgs：SSE 断点续传只重放客户端没收到的（lastId 分支），
// 已显示过的消息 key 都在 _seenMsgs 里；首次连接不再回放（见 receiver），
// 所以不再需要 _historyMaxTs 这类「跳过早于 history」的守卫。
// 例外：annotation-select（设为当前引用）幂等且不产生气泡，在 connect() 里
// 走到这里之前单独处理，不参与去重（它的 key 是常量，去重会误伤第 2 次起）。
const _seenMsgs = new Set()

function _msgKey(d) {
  if (d.role === 'assistant' && d.id) return 'assistant|id:' + d.id
  // 标注事件无 timestamp，content 是《书名》章节——同章节两条标注 content 相同，
  // 若沿用统一 key 会被去重误杀第 2 条起。改用原文+批注区分（AI-006）。
  if (d.role === 'annotation') {
    return `annotation|${String(d.selectedText || '').slice(0, 80)}|${String(d.userNote || '').slice(0, 80)}`
  }
  return `${d.role || ''}|${d.timestamp || 0}|${(d.content || '').slice(0, 40)}`
}

function _isDuplicate(d) {
  const key = _msgKey(d)
  if (_seenMsgs.has(key)) return true
  _seenMsgs.add(key)
  return false
}

// ── 历史渲染幂等 + 未回复提问的恢复 ──────────────────────────────────────
// 面板在 AI 回复期间被关闭再打开（2026-11 用户反馈）：
// 关闭侧栏会销毁文档，重开是新会话——loadHistory 只看到"提问"看不到"回复"，
// 既不显示思考状态，还可能漏掉恰在「loadHistory 抓取」与「SSE 注册」之间落库的
// 回复（SSE 新连接 lastId=0 不回放缓冲、/history 又已抓过）——只能靠再次重载
// 才看到答案。这里做三件事：
//  1) loadHistory 幂等：_histKeys 记录已渲染条目，重复执行只补渲染增量；
//  2) 打开时检测「最新提问无回复」→ 恢复思考气泡（该提问的回复在实时流 /
//     轮询补渲染到达时按既有流程正常显示；历史回放只在单趟内部做 [引用] 配对，
//     绝不向实时队列 _pendingRefs 入队——历史里永无回复的旧提问若占着队位，
//     会把之后实时到达的回复劫持成旧书的引用气泡，按书过滤后直接消失）；
//  3) 挂轻量轮询（2s/趟）补渲染间隙里落库的回复，直到回复落库或超上限。
//     实时流（SSE）照常推送，轮询只是兜底，二者都经 _histKeys / 指纹去重互斥。
// ⚠️ 2) 要真的能触发，前提是 receiver 把**在途提问**（status=pending）也回放出来：
// 2026-11 之前 /history 把它滤掉了，于是"思考中关掉面板、再打开"既没有提问气泡、
// 也没有思考气泡（见 receiver/index.js 的 /history 分支）。
const _histKeys = new Set()   // 已渲染的历史条目 key（role|ts|内容前40字）
/**
 * 历史回放过至少一趟（含失败那趟）。
 *
 * 为什么要有这个标志（2026-11）：开场卡不能抢在历史前面画。启动时 applyBookContext →
 * renderNoBookView 会在 loadHistory 之前跑一遍，那时 _histKeys 还是空的，于是"这本书
 * 早就聊过几百轮"也会被当成空会话：先画一张开场卡，历史回来再摘掉——用户看到的是闪一下。
 * 置真之后开场卡才允许出现（见 renderIntro）。
 */
let _histLoaded = false
/**
 * 已经按书补拉过完整历史的书（base）。给 maybeLoadBookHistory 用。
 *
 * 背景（2026-10-25）：首屏 /history 只回**全库最近 500 条**，旧书会被新消息挤出
 * 窗口（实测两本 9 月的书 214 / 107 条全在窗口外，点开就是开场卡）。点开一本书时
 * 按书补拉一趟；拉过就记在这里，切来切去不重复请求。
 * `_bookHistLoading` 防同一本书的并发重复请求（上下文切换会连着触发好几次）。
 */
const _bookHistLoaded = new Set()
let _bookHistLoading = ''
let _recoverTimer = 0         // 未回复提问的恢复轮询定时器
let _recoverTicks = 0         // 已轮询趟数（上限保护）
let _recoverTs = 0            // 这 60 趟是在等哪一条提问（落库时间戳；换了新一轮就重置预算）
const RECOVER_MAX_TICKS = 60  // ≈2 分钟；正常几趟内结束
let _recoverAnswerSeen = false  // 本会话是否已有回复开始渲染（此后恢复逻辑不再重弹思考气泡）

// 历史条目 key：与 /history 条目（role/_ts）及 SSE 最终记录（timestamp）对齐，
// 让「历史增量渲染」与「实时流收尾渲染」对同一条记录互斥。
function msgHistKey(role, ts, content, messageId) {
  if (role === 'assistant' && messageId) return role + '|id:' + messageId
  return `${role}|${ts || 0}|${String(content || '').slice(0, 40)}`
}

// 完整回复指纹登记（口径与 addBubble 的 assistant 去重一致：前 200 字）。
// 流式收尾渲染时登记，历史增量渲染就不会再渲染同一条回复。
function rememberAssistant(content) {
  _seenFingerprints.add(String(content || '').slice(0, 200))
  if (_seenFingerprints.size > 200) _seenFingerprints.clear()
}

// ── 流式渲染 ──────────────────────────────────────────────────────────────
// 不变量：一条回复只产生一个气泡。chunk 合并进同一个 _streamEl；-1 标记只置
// 完成标志（保留 _streamEl 供最终记录升级/补齐）；最终记录处理后置空 _streamEl。
// 引用回复也流式实时显示，引用条在最终记录到达时就地补上——绝不走 addBubble 再建一个。
let _streamEl = null
let _streamDone = false

function _handleStream(d) {
  // 已弃那一轮的残片（2026-11）：整条丢掉——不画气泡、不置 _streamDone。
  // 认领依据是分片自带的 replyToTs（= 那一轮提问落库的 timestamp），与「停止」收尾登记的
  // _discardedTurnTs 同一个口径。没有它就只能靠"此刻在不在等回答"猜，而实测最糟的情形
  // 恰恰是"用户已经改口问了下一题、旧那轮的分片此刻才到"——猜不出，就画出一颗无主小气泡。
  // 注意 _discardedTurnTs **不随新提问清空**：清空的时机就是旧分片可能到达的时机（见上）。
  if (_discardedTurnTs && Number(d.replyToTs || 0) === _discardedTurnTs) return
  if (d._stream === -1) {
    // 没有开头的结束标记不认（2026-12 实报：视频代读完打开结果页，发送按钮显示「停止」）。
    // 固定范围代读没有流式分片，主程序以前却仍写一条只有 -1 的结束标记；照单全收会把
    // _streamDone 置真，按钮因此停在「停止」（视频代读结果分支又不复位它，见下面的
    // guidedReading 分支）。合法的结束标记只属于两种情况：本地正在等这一轮（_awaitingStop），
    // 或屏幕上已经有流式气泡（_streamEl）。主程序也已不再给代读写这个标记。
    if (!_streamEl && !_awaitingStop) return
    // 流结束标记：置完成标志等最终完整记录。_streamEl 不置空——最终记录要
    // 用它就地升级出引用条（引用回复）或补齐完整文本（普通回复缺尾）。
    _streamDone = true
    _thinkingBook = ''  // AI-001：本条回复的书签使命结束
    syncSendBtn()       // 字吐完了、但答案还没落库 → 仍算进行中（按钮继续「停止」）
    return
  }
  // 上一条流已 -1 但最终记录缺失（异常断开/回放跳变）：放弃旧气泡，新流开新气泡
  if (_streamDone) { _streamDone = false; _streamEl = null }

  // 打字机，合并渲染进同一个气泡（引用回复也实时显示）
  hideThinking()
  if (!_streamEl) {
    const msgs = document.getElementById('msgs')
    _streamEl = document.createElement('div')
    _streamEl.className = 'msg-assistant'
    // AI-001：继承本次回复归属的书。优先用回复自带的 bookKey（agent 落库即打标，
    // 与提问书一致），面板重开恢复的提问若历史记录缺 bookId，也能正确归属
    _streamEl.dataset.book = baseBookId(d.bookKey) || _thinkingBook
    _streamEl.innerHTML = `<div class="bubble md"></div>`
    msgs.appendChild(_streamEl)
    msgsRecord('stream', _streamEl)
    applyBookFilter()
  }
  // 流式分片的 content 是**累计全文**（agent 侧约定），所以每片都整段重渲染 markdown：
  // 加粗/列表在标记闭合的那一刻成形，用户看到的就是边流边排版的效果
  _streamEl.querySelector('.bubble').innerHTML = mdToHtml(d.content || '')
  syncSendBtn()   // 回答开始打字 → 按钮必须是「停止」（这一轮还没走完）
  // AI-004：流式时不强制拉滚动条到底部，仅用户接近底部时跟随
  maybeAutoScroll(_streamEl.parentElement)
}

/**
 * 引用气泡里显示的书名：优先用当前这本书的完整书名（阅读器从 PDF 元数据里取的），
 * 这样旧消息重开面板后也能显示完整书名；当前书对不上时退回消息里存的那个。
 */
function refDisplayBookTitle(ref) {
  const base = baseBookId(ref && ref.bookId)
  const cur = effectiveBook()
  if (base && cur && baseBookId(cur.base) === base && cur.bookTitle) return String(cur.bookTitle)
  return String((ref && ref.bookTitle) || '')
}

// 引用回复气泡的完整 HTML（引用条 + 引用原文预览 + 回复正文）
function refReplyHTML(ref, content, sources) {
  const bookFull = refDisplayBookTitle(ref)
  // 书名不在 JS 里截短：竖排条改成贴着气泡高度（绝对定位），标题能显示多少显示多少，
  // 放不下时由 CSS 在末尾补省略号。完整书名仍在本条悬停提示里。
  const book = esc(bookFull)
  const chapter = esc((ref.chapter || '').slice(0, 2))
  const num = ref.refNum || findRefNum(ref.bookTitle, ref.chapter, ref.selectedText, ref.bookId)
  // 找不到序号时不再写一个 #? 占位——那看起来像坏掉了
  const numHtml = num ? '<span class="ref-num">#' + num + '</span>' : ''
  const snippet = esc((ref.selectedText || '').slice(0, 80))
  // 注意：不要用带前导空白的模板字符串——生成 HTML 里的换行/缩进会进气泡排版；
  // 正文走 markdown 渲染，引用预览行保持半角引号包住的纯文本（它整行是一句被引用的原文）。
  return (
    `<div class="ref-bar" data-ref-num="${num}">` +
      `<span class="ref-book" title="${escAttr(bookFull)}">${book}</span>` +
      (chapter ? `<span class="ref-chapter"><span class="rc-label">章节</span><span class="rc-val">${chapter}</span></span>` : '') +
      numHtml +
    `</div>` +
    `<div class="bubble md">` +
      `<div class="ref-quote-preview" data-ref-num="${num}">"${snippet}${(ref.selectedText || '').length > 80 ? '…' : ''}"</div>` +
      `${mdToHtml(content, sources)}` +
    `</div>`
  )
}

function bindRefReplyClicks(el, ref) {
  // 点击引用条或预览 → 切换当前引用
  el.querySelector('.ref-bar')?.addEventListener('click', () => selectRefByPending(ref))
  el.querySelector('.ref-quote-preview')?.addEventListener('click', () => selectRefByPending(ref))
}

// 渲染一条队列条目对应的完整气泡（非流式路径 / 流式气泡缺失时的兜底）。
// 队列条目统一为 { ref: 引用信息|null }；ref 非空渲染引用条气泡，null（自由提问）渲染普通气泡。
function _renderEntry(entry, content, sources, bookId, messageId) {
  if (!entry) return
  hideThinking()
  const msgs = document.getElementById('msgs')
  const el = document.createElement('div')
  const ref = entry.ref
  const book = baseBookId(bookId || ref?.bookId)
  if (book) el.dataset.book = book
  if (ref) {
    el.className = 'msg-assistant ref-reply'
    el.innerHTML = refReplyHTML(ref, content, sources)
    bindRefReplyClicks(el, ref)
  } else {
    el.className = 'msg-assistant'
    el.innerHTML = mdBubble(content, sources)
  }
  rememberReplyIdentity(el, messageId)
  ensureReplySpeakButton(el)
  msgs.appendChild(el)
  msgsRecord('entry:' + (ref ? 'quoted' : 'plain'), el)
  applyBookFilter()
  maybeAutoScroll(msgs)
  maybeAutoSpeakReply(el)
}

function _renderRefReply(content, sources, bookId, messageId) {
  _renderEntry(_pendingRefs.shift(), content, sources, bookId, messageId)  // AI-006：按提交顺序 shift，避免串槽
}

// 流式路径收尾：引用回复把流式普通气泡就地升级成带引用条的气泡（引用条此时才显示）
function upgradeStreamToRefReply(el, ref, content, sources, messageId) {
  if (!el) return
  hideThinking()
  el.classList.add('ref-reply')
  el.innerHTML = refReplyHTML(ref, content, sources)
  bindRefReplyClicks(el, ref)
  rememberReplyIdentity(el, messageId)
  ensureReplySpeakButton(el)
  maybeAutoSpeakReply(el)
}

// 流式路径收尾：普通回复用最终完整记录补齐气泡（修复流式节流可能丢尾）
function patchStreamedComplete(el, content, sources, messageId) {
  if (!el) return
  const b = el.querySelector('.bubble')
  if (!b) return
  b.classList.add('md')  // 上游若建的是纯文本气泡，这里一并升级成 markdown 排版
  b.innerHTML = mdToHtml(content, sources)
  rememberReplyIdentity(el, messageId)
  ensureReplySpeakButton(el)
  maybeAutoSpeakReply(el)
}

// ── SSE ──────────────────────────────────────────────────────────────────────
function connect() {
  if (sseConn) return
  // 断线重连时带 lastId 续传：只重放上次断开后没收到的事件（AI-006）。
  // 首次连接 _lastEventId=0 → 不带参数 → receiver 不回放（历史由 /history 加载）。
  const q = _lastEventId > 0 ? `?lastId=${_lastEventId}` : ''
  postSidebarDebug({ stage: 'sse-connecting', lastId: _lastEventId })
  sseConn = new EventSource(`${RECEIVER}/events${q}`)
  sseConn.onopen = () => {
    postSidebarDebug({ stage: 'sse-open' })
    setSseOpen(true)
    // 接收端此刻才起来时，把菜单里的「接收端未连接」刷成真实配置状态（只刷新不弹窗）
    refreshApiStatus()
    // AI-012：重连成功后自愈——补上断连期间漏掉的标注，无需重开面板。
    // 初始连接时 _currentBook 可能尚未就绪（refreshCurrentBook 在其后执行），
    // 此时 syncAnnsFromReceiver 内守卫直接返回，由首次 loadHistory 兜底。
    syncAnnsFromReceiver().then(changed => { if (changed) { renderRefUI(); renderDrawer() } })
  }
  sseConn.onmessage = (e) => {
    try {
      const d = JSON.parse(e.data)
      if (d._seq) _lastEventId = Math.max(_lastEventId, d._seq)  // 记录进度，供续传
      if (d.type === 'connected') { setSseOpen(true); return }
      if (d.type === 'readings-changed' && String(d.bookKey || '').startsWith('video_')) {
        const key = String(d.bookKey)
        // 列表垃圾桶删整项（推荐、深度代读和这场对话一起走归档）才发 deletedConversation。
        // 本地先同步摘掉、不等后台收口完；归档完成后主程序会再推 refresh，列表以服务端为准。
        if (d.deletedConversation) {
          _videoSending.delete(key)
          if (_videoHistory) {
            _videoHistory = _videoHistory.filter((x) => x.key !== key)
            paintVideoHistory()
          }
          return
        }
        // 结果页只删了深度代读：推荐结论和原文还在，列表项不能消失，也不能按“旧稿被替换”
        // 误画成「正在代读」。直接按服务端事实重拉，项会回到“只有推荐”的状态。
        if (d.resultDeleted) {
          void refreshVideoHistory()
          return
        }
        if (d.refresh) {
          // 后台收口归档做完了（agent 已删库）：按服务端事实重拉——归档期间用户又对同一视频
          // 发起新代读时，这一项此刻以「正在代读…」重新出现。
          void refreshVideoHistory()
          return
        }
        if (d.deletedIds?.length) {
          // 重新生成 / 重新发起：旧结果被替换，这一项当场变成不可点的「正在代读…」。
          const old = videoPendingInfo(key)
          if (old && d.deletedIds.includes(Number(old.latestId))) {
            Object.assign(old, { latestId: 0, pending: true, pendingSince: Date.now(), progress: null })
            paintVideoHistory()
          }
          // 以服务端 pending 为准重拉一次：切到别的页签时列表也要已经换成运行态，
          // 并且在它跑完之前保持轮询，跑完这一项才会重新可点。
          void refreshVideoHistory()
        }
        return
      }
      // 会意图刷新：关着也预排，打开时直接使用完整布局。
      if (d.type === 'graph-updated') {
        graphView?.reload()
        return
      }
      // 2026-09：实时栈变化 → 重拉 /stack-hits，恢复/清除"当前讨论命中"高亮
      if (d.type === 'stack-updated') { refreshStackHits(); return }
      // 停止当前回答（2026-02）：接收端已受理停止请求 → 本地收尾。
      // 幂等：点按钮时本地已经收过一次尾，这里再走一次不会出错（气泡已无、高亮已清）。
      // 为什么还要这一条：agent 被强杀 / 接收端自己判定停止（如答案已到）时，
      // 屏幕要靠这条事件才收得干净。
      if (d.type === 'message-stopped') {
        // 只认事件自带的 timestamp（它就是"哪一轮"的身份证）。**不要**回退到 _awaitTs——
        // 那会让一条过期事件被误当成当前轮。对不上就是重放的旧事件，不动屏幕（见 isCurrentTurn）。
        finishStoppedTurn({ content: _awaitContent, bookKey: d.bookKey || _awaitBook, timestamp: d.timestamp })
        return
      }
      if (d.type === 'free-conversations-updated') {
        void loadFreeConversations()
        return
      }
      // agent 处理步骤（2026-10）：思考气泡按步骤换文案（resolve / answer）。
      // 无气泡（回复已开始渲染/历史回放）时忽略；按书匹配防串上下文（命中按书隔离同款）。
      if (d.type === 'agent-state') {
        const stateBook = baseBookId(d.bookKey) || ''
        const turnMatches = !d.turnTs || (Number(_awaitTs) === Number(d.turnTs))
        if (turnMatches && thinkingEl && (!stateBook || !thinkingEl.dataset.book || stateBook === thinkingEl.dataset.book)) {
          const label = d.step === 'resolve' ? THINKING_COPY.resolve
            : d.step === 'answer' ? THINKING_COPY.answer
            : d.step === 'reading' ? readingProgressLabel(d)
            : d.step === 'reader-index' ? THINKING_COPY.readerIndex : ''
          if (label) {
            _thinkingStepArrived = true
            clearThinkingFallbacks()
            setThinkingLabel(label)
          }
        }
        return
      }
      if (d.type !== 'message') return

      // 会意图命中（AI-020）：2026-10-27 起口径改成**只亮这一轮真读过、交了料的节点**
      // （agent 的命题递归判完才发；判「用不上」/交付被拒的不在里面），图视图不再自己展开上游。
      // 2026-12 用户定：这里只把命中攒进 graphView（onHit 不弹图、不画），回答结束时
      // revealTurnHits() 调 finishTurnHits() 把这一轮全部命中一次性亮出；停 2.5 秒后渐隐关闭（用户动手则取消）。
      // 命中按书隔离（2026-09）：graph-hit 带 bookKey（命中所属书），只显示与当前
      // 上下文匹配的命中——自由模式只收 FREE_KEY 的命中（并入引用窗体），读书模式
      // 只收当前书的命中；其他书的命中忽略，避免串上下文
      if (d.role === 'graph-hit' && Array.isArray(d.hits)) {
        const hitBook = baseBookId(d.bookKey) || ''
        // 2026-10：命中按有效上下文隔离（手动选书时按手动选中的书）
        const ctxBook = effectiveBookBase()
        console.log('[CoRead] graph-hit', d.hits.length, 'hitBook=', hitBook, 'ctxBook=', ctxBook, 'open=', !!graphView && graphView.isOpen())
        if (hitBook !== ctxBook) return
        // 已弃那一轮的命中（2026-11）：用户完全可能在流水线跑的过程中点停止 —— 事件这时才到，
        // 一来就把图点亮，而那一轮已经没有提问、也不在栈里（收口不会碰到它）。
        // 认出来源就整条丢掉，与流式分片同一套身份证。
        if (_discardedTurnTs && Number(d.replyToTs || 0) === _discardedTurnTs) return
        graphView?.onHit(d.hits, d.reason || '', 'turn', d.replyToTs || 0)
        _hitBook = hitBook
        // 自由模式：语义命中自动并入引用窗体（可悬浮取消），随消息提交为 cites。
        // 2026-10-27：只并 cites（其中属于引用命中的）：hits 里还可能有 L3 往下追读到的父节点，
        // 那是模型自己读的、不是用户指认的，进了窗体就会变成下一轮的引用。
        if (_freeMode) {
          const refIds = Array.isArray(d.cites) ? d.cites : d.hits
          for (const id of refIds) addFreeRef(id, '', true)   // auto：停止时要收回去
        }
        return
      }

      // 流式记录（chunk / -1 结束标记）
      if (d._stream !== undefined) {
        _handleStream(d)
        return
      }

      if (d.role === 'assistant' && d.id && !d.failed && !d.guidedReading && String(d.bookKey || '').startsWith('video_')) {
        void refreshVideoHistory()
      }
      if (d.role === 'assistant' && d.guidedReading && d.id) {
        lazySpeakPending = false   // 代读结果有自己的展示页，不走对话气泡朗读
        if (d.guidedReading.scope === '整个视频') {
          if (_seenReplyIds.has(Number(d.id))) return
          renderReadingCard(d.id, d.bookKey, d.guidedReading, d.content, true)
          return
        }
        if (_streamEl) { _streamEl.remove(); _streamEl = null }
        _streamDone = false
        if (!_seenReplyIds.has(Number(d.id))) _pendingRefs.shift()
        _histKeys.add(msgHistKey('assistant', d.timestamp, d.content, d.id))
        renderReadingCard(d.id, d.bookKey, d.guidedReading, d.content, true)
        finishWaiting()
        revealTurnHits()
        return
      }

      if (d.readingTask) {
        if (d.role === 'assistant') {
          lazySpeakPending = false
          if (_streamEl) { _streamEl.remove(); _streamEl = null }
          _streamDone = false; hideThinking(); finishWaiting()
          _pendingRefs.shift()
          if (d.id) _seenReplyIds.add(Number(d.id))
          if (d.failed) showToast(String(d.content || '代读未完成').replace(/^⚠️\s*/, ''), true)
        }
        return
      }
      if (d.role === 'assistant' && d.failed && d.retryReplyId) {
        lazySpeakPending = false
        const key = msgHistKey('assistant', d.timestamp, d.content, d.id)
        if (_histKeys.has(key)) return
        _histKeys.add(key)
        if (_streamEl) { _streamEl.remove(); _streamEl = null }
        _streamDone = false
        _pendingRefs.shift()
        renderCompleteAssistant(d.content, d.bookKey, null, d.sources, d.retryReplyId, d.id, d.guidedReading, d.replyTo)
        finishWaiting()
        return
      }

      // 流结束后的最终完整记录：引用回复把流式气泡就地升级出引用条；
      // 普通回复用完整内容补齐（修复流式节流可能丢尾）。
      if (_streamDone && d.role === 'assistant') {
        // 这条提问已经答出来了：把屏幕上残留的失败气泡（⚠️ … + 重试）撤掉，
        // 否则自动恢复/重试成功后还挂着旧的报错，看起来像“充值没用”。
        if (d.replyTo && !d.failed) removeFailedRepliesFor(d.replyTo)
        _streamDone = false
        _seenMsgs.add(_msgKey(d))  // 登记，防 SSE 回放重复
        // 指纹去重检查必须在 rememberAssistant 登记之前：若这条回复已由
        // 「未回复提问恢复轮询」的历史增量渲染过（完整气泡已在屏），这里只丢弃
        // 流式占位气泡即可——不得再 shift 队列（配对条目已被增量渲染消费）
        const dupAlreadyRendered = d.id ? _seenReplyIds.has(Number(d.id)) : _seenFingerprints.has(String(d.content || '').slice(0, 200))
        // 登记历史/指纹：恢复轮询的增量历史重拉不会把这条回复再渲染一遍
        _histKeys.add(msgHistKey('assistant', d.timestamp, d.content, d.id))
        rememberAssistant(d.content)
        if (dupAlreadyRendered) {
          if (_streamEl) { _streamEl.remove(); _streamEl = null }
          maybeAutoSpeakReply(null)   // 回复已由恢复轮询渲染：懒人模式仍然补读最后一条
          finishWaiting()   // 答案已由恢复轮询渲染过：这一轮同样结束了
          if (!d.failed) revealTurnHits()
          return
        }
        const queuedEntry = _pendingRefs.shift()
        // 服务端回推的 replyRef 只有书 ID/书名/原文，没有侧栏分配的引用序号。
        // 队列里还留着提交那一刻的 refNum：同一条就把序号带过去——即使用户中途删了
        // 这条引用、或者书名换了来源，答案气泡上的 #序号 也不会变成 #?。
        let replyRef = d.replyRef ? { ...d.replyRef } : null
        const queuedRef = queuedEntry && queuedEntry.ref
        if (replyRef && queuedRef && queuedRef.refNum && sameRef(replyRef, queuedRef)) {
          replyRef.refNum = queuedRef.refNum
        }
        const entry = replyRef ? { ref: replyRef } : queuedEntry
        if (entry && entry.ref) {
          if (_streamEl) upgradeStreamToRefReply(_streamEl, entry.ref, d.content, d.sources, d.id)
          else _renderEntry(entry, d.content, d.sources, d.bookKey, d.id)  // 空回复等无流式气泡时兜底
        } else if (_streamEl) {
          patchStreamedComplete(_streamEl, d.content, d.sources, d.id)
        } else {
          // 流式分片全部错过（面板关闭期间落库 / loadHistory↔SSE 间隙）、只收到
          // -1 + 最终记录：没有气泡可补齐，直接按完整回复渲染，避免本次打开漏答案
          addBubble('assistant', d.content, null, null, d.bookKey, d.sources, d.id)
        }
        _streamEl = null
        finishWaiting()   // 最终完整记录到齐 = 这一轮结束，按钮回「发送」
        if (!d.failed) revealTurnHits()   // 回答写完 = 本轮全部命中一次性亮出（停 2.5 秒后渐隐）
        return
      }

      // 「设为当前引用」不产生气泡、applySetRef 幂等，不参与消息去重：
      // 该事件无 timestamp/content，去重 key 恒为常量，会误伤第 2 次起的设置。
      if (d.role === 'annotation-select') {
        applySetRef({ bookId: d.bookId, bookTitle: d.bookTitle, chapter: d.chapter,
          chapterUid: d.chapterUid, chapterUidInt: d.chapterUidInt || 0, selectedText: d.selectedText,
          // 译文（2026-11）：PDF 阅读器「设为引用」那条路带它。丢了它就等于这条引用
          // 没有译文可显示（引用卡与对话横幅双双回落原文）。
          ...(d.translation ? { translation: d.translation } : {}),
          sourceUrl: d.sourceUrl || '' })
        return
      }

      // 微信读书划线同步：划线立即成为引用并设为当前引用（可见的"反应"）。
      // 复用 applySetRef 的选中逻辑（当前书之外不强制选中），不弹气泡。
      if (d.role === 'annotation-sync') {
        if (d.bookId && d.selectedText) {
          applySetRef({ bookId: d.bookId, bookTitle: d.bookTitle, chapter: d.chapter || '',
            chapterUid: '', chapterUidInt: d.chapterUidInt || 0,
            bookmarkRange: d.bookmarkRange || '', bookmarkId: d.bookmarkId || '',
            // 微读划线没有译文（这个字段恒缺失）——透传只为形状统一，不改变行为
            ...(d.translation ? { translation: d.translation } : {}),
            selectedText: d.selectedText, sourceUrl: d.sourceUrl || '' })
        }
        return
      }

      // 划线在微信读书里被删除（用户点「删除划线」）：同步移除引用列表 + 刷新书页共读标记。
      // AI-018：走 removeAnns 统一入口——被删的是当前选中引用时一并清空选中态，
      // 否则卡片会继续显示已删划线的陈旧内容（此前只 splice 不碰 selectedAnn）。
      if (d.role === 'annotation-removed') {
        const removed = d.removed || []
        if (removed.length) {
          removeAnns(a => removed.some(r => refMatches(a, r)))  // AI-007：精确匹配，避免连坐
          saveState()
          renderRefUI()
          renderDrawer()  // 若抽屉开着，让被删引用从列表消失
          try { chrome.runtime.sendMessage({ action: 'refreshCoReadMarks' }) } catch {}
        }
        return
      }

      if (_isDuplicate(d)) return
      // 系统提示（2026-09）：/收口 等指令反馈——toast + 系统样式气泡。
      // 消费掉对应消息的 pending 配对条目（该条指令消息在发送时入过队），不参与
      // 引用回复配对；历史回放时 _isDuplicate 已去重，不会重复弹 toast。
      if (d.role === 'system') {
        lazySpeakPending = false   // 斜杠命令的回执是 toast/系统气泡，不是可朗读的回答
        _pendingRefs.shift()
        hideThinking()
        finishWaiting()   // 指令的回执到了 = 这一轮结束
        showToast(d.content, false)
        renderSystemBubble(d.content)
        return
      }
      if (d.role === 'assistant') {
        // 没有流式标记、完整记录直接到达时：成功回答要撤掉同一提问残留的失败气泡。
        if (d.replyTo && !d.failed) removeFailedRepliesFor(d.replyTo)
        // 必须带上这本书的标记：applyBookFilter 的规则是"没有 dataset.book 就 display:none"，
        // 不传 bookId 的气泡在读书模式下会被整条藏起来（`l3 both` 的第二份答案正是走这条路，
        // 2026-10-26 实测：库里写进去了、屏上没有）。
        // sources：终稿正文里 [编号] 点开要看的那几条（2026-10-27，跟着消息从 receiver 来）
        addBubble('assistant', d.content, null, null, d.bookKey, d.sources, d.id)
        finishWaiting()   // 没有流式气泡可补、答案直接落库到了 = 这一轮结束
        if (!d.failed) revealTurnHits()
      } else if (d.role === 'user-popup') {
        // 来自共读弹窗的用户消息（AI-001：引用回复绑定该书）
        _pendingRefs.push({ ref: { bookId: d.bookId, bookTitle: d.bookTitle, chapter: d.chapter, selectedText: d.selectedText } })
        addBubble('user-popup', d.content,
          { bookTitle: d.bookTitle, chapter: d.chapter }, d.selectedText, d.bookId)
        // 弹窗发送的标注要实时加入引用列表（标注走 annotation-select 事件，不产生消息气泡）
        if (d.bookId && d.selectedText) {
          addRecentAnn({ bookId: d.bookId, bookTitle: d.bookTitle, chapter: d.chapter,
            chapterUid: d.chapterUid, selectedText: d.selectedText, sourceUrl: d.sourceUrl || '' })
        }
      }
      // AI-010：不再处理 role='annotation'——标注一律是引用（走 annotation-select/annotation-sync），
      // receiver 不推 annotation 消息气泡，消息区不再渲染"只显示引用"的气泡。
    } catch {}
  }
  sseConn.onerror = () => {
    // 记下 readyState：0=CONNECTING（还在重试）1=OPEN（罕见：open 之后又报错）
    // 2=CLOSED（**致命**：浏览器已经放弃，必须自己重建，否则永远是灰的）
    postSidebarDebug({ stage: 'sse-error', readyState: sseConn ? sseConn.readyState : -1 })
    setSseOpen(false)
    // 推送断开可能只是通道重连，立即确认本机服务是否仍在，别等下一轮五秒检查。
    if (_backendAlive) void pingOnce()
    sseConn.close()
    sseConn = null
    setTimeout(connect, 5000)
  }
}

// ── 当前讨论命中（2026-09 用户定调；2026-10-27 第二次改口径）───────────────
// 图上的命中高亮 = **当前这一轮真读到、交了料**的节点（用户 2026-10-27 定）：
//   · 回答期间：graph-hit 事件里那份清单（_turnHits）；
//   · 回答结束后 / 刷新 / 切书回来：/stack-hits 返回的 `used`（agent 记在最近一轮 user 条目上）。
// `hits`（实时栈累积的 cites）只用于**自由模式引用窗体的锁定条目**，不再拿来画图——
// 用它画会把前面几轮累积的引用一起堆上来（实测一轮用了 2 个，累积 5 个）。
// 图视图亮的就是这几个节点本身，不沿 user 边展开上游（见 graph-view.js computeExactSet）。
// 栈收口清空后没有可画的 → 图视图清除 hit 态高亮（栈结束即命中结束）。
async function refreshStackHits({ revert = false } = {}) {
  const ctxBook = effectiveBookBase()
  if (!ctxBook || isIncognitoFreeKey(ctxBook)) return
  // 图视图不可用时：读书模式不拉；自由模式仍拉——窗体锁定条目（栈命中并入）不依赖图
  if (!graphView && !_freeMode) return
  let hits = null
  let used = null
  try {
    const r = await fetch(RECEIVER + '/stack-hits?book=' + encodeURIComponent(ctxBook))
    const d = await r.json()
    hits = Array.isArray(d.hits) ? d.hits : []
    used = Array.isArray(d.used) ? d.used : null
  } catch {}
  // 自由模式（2026-10 用户定调）：同一份栈命中并入窗体为锁定条目（历史消息已提交的
  // 引用，不可删，随栈自动更新）。
  // 栈收口/清空后 hits 为空 → 锁定条目清空、图按 applyStackHits 的空结果规则清除。
  if (_freeMode && hits) setFreeStackCites(hits)
  if (!graphView || !hits) return
  // 停止收尾（2026-10-27）：**回退**到停之前的命中，不是清空。
  // 这一轮没入栈，栈里的命中原样还在；把本轮命中作废、按栈重画即可。
  if (revert) { graphView.revertToStackHits(hits, used); return }
  // 「本轮还在进行」交给图视图判空结果（2026-11）：这一轮还没走完（在等回答 / 正在流式
  // 渲染 / 等答案落库，见 isAnswerInFlight）时，本轮提问的 cites 还没由 agent 写进实时栈，
  // /stack-hits 必然是空的 —— 那不是"命中结束"，不能据此清高亮（用户报："命中动画一结束就
  // 打开会意图，刚命中的节点没被高亮，要等回答完成才补上"）。
  // used：最近一轮"真用上"的节点（null = 没有这份数据 → 图视图退回按 hits 画）。
  graphView.applyStackHits(hits, { pending: isAnswerInFlight(), used })
}

// 回答结束（最终记录到齐）：把这一轮攒下的命中节点**一次性**亮出来（2026-12 用户定）。
// 命中的图只在"当前上下文就是命中所属书"时自动亮；自动打开的停 2.5 秒后渐隐（用户动手则取消）。
function revealTurnHits() {
  if (!graphView || !_hitBook || _hitBook !== effectiveBookBase()) return
  if (typeof graphView.hasTurnHits !== 'function' || !graphView.hasTurnHits()) return
  if (typeof graphView.finishTurnHits === 'function') graphView.finishTurnHits()
}

// ── 停止当前回答（2026-02 用户定调）─────────────────────────────────────────
// 回答生成期间，发送按钮**就地**变「停止」（不并排加第二个按钮）。
// 点停止 → 通知接收端写一个信号文件（agent 在另一个进程里，只能这样告诉它）→
// 本地立刻收尾：删掉提问与半截回答两颗气泡、清命中高亮、原文回填输入框。
//
// 为什么按钮态以"本地是否在等回答"为准、不等 agent 回执：agent 被强杀时回执永不到达，
// 按钮会永远卡在「停止」，用户既停不了也发不出。
let _awaitingStop = false    // 本轮提问还没走完：从发送起，到答案落库 / 被停掉 / 失败为止
let _awaitUserEl = null      // 本轮提问的气泡（停止时要连它一起删）
let _awaitBook = ''          // 本轮提问归属的对话（命中按对话隔离，防串场）
let _awaitTs = 0             // 本轮提问的落库 timestamp（停止请求要带上它做目标标识）
// 已经被「停止」弃掉那一轮的身份证（= 提问落库 timestamp，2026-11）。
// 为什么留着它：停止是**本地先收尾**的（提问与半截回答两颗气泡当场删掉），而 agent 那一头
// 可能还在生成 —— 实测模型第一个 token 能晚到 8.6 秒（点停止 19:58:08.982，第一片
// 19:58:17.611）。那片分片带着 `replyToTs` 回来时，侧栏手里已经没有"本轮"了（气泡删了、
// 也不在等回答），只能新建一颗气泡把那半句画上；而被弃那一轮**永远不会再落一条完整回答**
// 来补它 → 屏幕上就留下一颗没有提问的小气泡（用户报的「小气泡里写着'这句话'」）。
// 所以这里记下身份证，_handleStream 认出来源的残片一律不画。
let _discardedTurnTs = 0
// "停止比 /chat 的回执先到"（2026-11 的窄缝）：连点两下按钮就可能发生 —— 发送的请求还在飞，
// 停止已经点了，这时还不知道这条提问的 timestamp（身份证没到手）。先记一笔，等回执到了再补
// 认领；否则那一轮的迟到分片会因为"认不出来源"又画出一颗无主气泡。
let _stopBeforeTs = false
const STOP_LABEL = '停止'
const SEND_LABEL = '发送'

function setSendBtnMode(stopping) {
  const btn = document.getElementById('send-btn')
  if (!btn) return
  btn.textContent = stopping ? STOP_LABEL : SEND_LABEL
  btn.classList.toggle('stopping', !!stopping)
}

/**
 * 还有一条回答没走完吗？下面三种情形都算「进行中」，按钮都该是「停止」：
 *   · 在等回答（模型还没吐第一个字，`_awaitingStop`）
 *   · 屏幕上正有流式气泡在长（`_streamEl`）
 *   · 流吐完了、最终完整记录还没到（`_streamDone`）
 *
 * 2026-11 修（用户定调复盘）：**整条回答写完之前都能停**。原先按钮态只跟着「思考气泡」走，
 * 而流式第一片到达时正好会撤思考气泡（见 _handleStream）→「停止」活不过回答的第一个字：
 * 回答一开始打字，按钮就变回「发送」，那条长回答再也停不掉（想停只能等它写完）。
 */
function isAnswerInFlight() {
  return !!_awaitingStop || !!_streamEl || !!_streamDone
}
/** 把上面那个事实投影到按钮上。**凡是改动这三个状态的地方都要调它一次**，否则按钮卡在旧样子。 */
function syncSendBtn() { setSendBtnMode(isAnswerInFlight()) }

/** 开始等这一条的回答：按钮变「停止」。userEl = 这条提问的气泡 */
function startWaiting(userEl, book, content) {
  _awaitingStop = true
  _awaitUserEl = userEl || null
  _awaitBook = book || ''
  _awaitTs = 0
  _awaitContent = content || ''
  _stopBeforeTs = false   // 新的一轮：上一轮的"停止赶在回执前"作废
  syncSendBtn()
}
/** 这一轮结束了（答案落库 / 已停止 / 失败 / 放弃等待）：清等待标记，按钮按实际状态回落。
 *  不清 _awaitTs 与 _awaitUserEl——停止收尾（SSE 可能比 POST 响应先到）还要用它们。 */
function finishWaiting() {
  _awaitingStop = false
  syncSendBtn()
}
let _awaitContent = ''   // 本轮提问原文（停止后回填输入框）

/** 点「停止」：告知接收端 + 本地收尾（不等回执）。 */
async function requestStop() {
  // 只认事实：没有在飞的一轮（此刻按钮是「发送」）就忽略。
  // 回答已经开始打字时 _awaitingStop 仍是 true（见 isAnswerInFlight），所以这一条也放过。
  if (!isAnswerInFlight()) return
  if (incognitoRequest && isIncognitoFreeKey(_awaitBook)) { incognitoRequest.abort(); return }
  const content = _awaitContent
  const ts = _awaitTs
  const book = _awaitBook
  // 回执还没回来（ts=0）就点了停止：先记一笔，等 POST 回执到了再把身份证补登记
  // （见 submit 里处理 /chat 响应的那一段），否则这一轮的迟到分片认不出来源、又会画成气泡。
  _stopBeforeTs = !ts
  // 本地先收尾：用户点下去就该看到反应，不等 agent。SSE message-stopped 到达时会再走一次
  // 同一个收尾函数（幂等），那时 _awaitTs 已填好，可登记历史 key。
  // force：本地这一次是"确认要停"，此刻 ts 可能还没从 POST 响应回来，不能拿它当门槛。
  finishWaiting()
  finishStoppedTurn({ content, bookKey: book, timestamp: ts, force: true })
  try {
    await fetch(`${RECEIVER}/session-stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conv: book, targetTs: ts }),
    })
  } catch (e) {
    console.warn('[CoRead] session-stop POST failed:', e.message)
  }
}

/**
 * 这条停止事件是不是"当前这一轮"的（2026-02）。
 *
 * 为什么必须判：message-stopped 是按**对话**隔离的，而删除是**不认轮次**的——
 * 只要同一场对话里收到这个事件就会删掉"当前那颗提问气泡"。而 SSE 断线重连会
 * **补发最近 100 条事件**（接收端 recentEvents 缓冲），于是一次停止的旧事件
 * 完全可能在下一轮提问时被重放，把新气泡连带删掉（现象：正常提问的气泡也没了）。
 *
 * 所以：能对 timestamp 就一定对（提问落库时间戳是这一轮的身份证）；
 * 对不上就是过期的重放事件，一律不动屏幕。force = 本地刚点的停止（此刻 ts 可能还没回来）。
 */
function isCurrentTurn({ bookKey, timestamp, force } = {}) {
  const evBook = baseBookId(bookKey) || ''
  const ctxBook = effectiveBookBase()
  if (evBook && ctxBook && evBook !== ctxBook) return false
  if (force) return true
  if (!_awaitUserEl && !_streamEl) return false     // 屏幕上没有"本轮"可删
  const ts = Number(timestamp || 0)
  return !!ts && ts === Number(_awaitTs || 0)
}

/**
 * 停止收尾（幂等）：撤思考气泡、删提问与半截回答两颗气泡、清命中高亮与自动弹出的图窗口、
 * 原文回填输入框（**覆盖**框内内容，2026-02 用户定调）。
 */
function finishStoppedTurn({ content, bookKey, timestamp, force = false } = {}) {
  // 排查留痕（2026-02）：这条路径只在"停止"时该被走到。若正常提问也被走到，
  // debug.jsonl 里会留下 source=sidebar / kind=stop-turn 的记录，可直接定位是谁触发的。
  postSidebarDebug({
    kind: 'stop-turn', bookKey, timestamp: timestamp || 0, force,
    awaitTs: _awaitTs, hasUserEl: !!_awaitUserEl, hasStreamEl: !!_streamEl,
  })
  if (!isCurrentTurn({ bookKey, timestamp, force })) return    // 过期事件 / 别的对话：不动屏幕
  // 记下这一轮的身份证（提问落库 timestamp），供 _handleStream 认领"之后才到的残片"。
  // 只在这一轮真的被收尾时登记：上面那道闸挡掉的过期重放事件不该被记成"已弃"。
  _discardedTurnTs = Number(timestamp || _awaitTs || 0)

  hideThinking()
  // 半截回答气泡（流式那条）
  if (_streamEl) {
    try { _streamEl.remove() } catch {}
    _streamEl = null
  }
  _streamDone = false
  finishWaiting()   // 这一轮已被弃掉：清等待标记，按钮回「发送」
  lazySpeakPending = false   // 被停掉的那一轮不该再自动朗读
  // 提问气泡
  if (_awaitUserEl) {
    try { _awaitUserEl.remove() } catch {}
    _awaitUserEl = null
  }
  // 命中高亮：**回退**到停之前的样子（2026-10-27 用户定），不是一键清空。
  // 这一轮没入栈，会意栈还停在上一轮——前面几轮挂过的命中该原样亮着，
  // 只有本轮那几条要作废。图的窗口是这一轮自动弹出的才关；用户自己开着的不关。
  try {
    const gv = graphView
    if (gv) {
      gv._cancelAutoDismiss()          // 先取消挂起的渐隐/轮播定时器
      gv._turnHits = null              // 本轮命中作废（栈层由下面的重拉恢复）
      if (gv._autoOpened) {
        gv.close()
        gv._autoOpened = false
      } else {
        // 用户自己开着图：按栈重画（空栈就清，绝不因为"刚闪过 4 秒"而留着本轮的命中）
        void refreshStackHits({ revert: true })
      }
    }
  } catch {}
  // 引用配对队列：本次请求那个占位条目出队，否则下一条真实回复的配对会挤偏一格。
  // 2026-11 修：出队要按**提交顺序**（shift）而不是弹末尾（pop）—— 用户可以在一条回答
  // 还没写完时再按回车问下一题，那时队列里排着两条，pop 会把**下一条**的占位挤掉，
  // 于是后一条的引用回复配对整体偏一格（引用条挂错消息）。正在生成的就是队首那一条。
  try { if (_pendingRefs.length) _pendingRefs.shift() } catch {}
  // 自由模式：把"这一轮语义命中自动并入"的待提交引用收回（人工选的与已进栈的锁定组不动）
  try { dropAutoFreeRefs() } catch {}
  // 登记历史 key：面板重开时的增量历史不会把这条提问再渲染一遍
  try { if (timestamp) _histKeys.add(msgHistKey('user', timestamp, content || '')) } catch {}
  // 原文回填（覆盖框内内容），光标置末尾并保持聚焦——改题目重发是本功能的主要用途。
  // 没有原文可回填时（接收端自己判定停止、本地没参与）不清空用户正在打的字。
  try {
    const inp = document.getElementById('input')
    if (inp) {
      const restoredText = window.CoreadReplyComments?.restoreStopped(content)
      if (restoredText != null) inp.value = restoredText
      else if (content) inp.value = content
      _inputPrevValue = inp.value
      inp.style.height = 'auto'
      inp.style.height = Math.min(inp.scrollHeight, 120) + 'px'
      inp.focus()
      inp.setSelectionRange(inp.value.length, inp.value.length)
    }
  } catch {}
  // 收尾是一次性的：清掉"本轮"引用，之后任何重放的旧事件都不会再命中这一轮（见 isCurrentTurn）
  _awaitUserEl = null
  _awaitTs = 0
  _awaitContent = ''
  // 停掉的若是这场对话的**第一条**提问，消息区此刻又空了（提问气泡与半截回答都被摘掉）。
  // 这时把开场卡放回来，而不是留一块白板——用户按「停止」多半就是想换个问法再来一次，
  // 卡上的按钮正好接住这一步。里面有内容时 hasRealMsg 会拦住，不会凭空多出一张卡。
  syncIntro()
}

// ── 发送 ─────────────────────────────────────────────────────────────────────
// 两个可见入口共用范围确认。保留打开时的原文快照，后续切书或选中别处不能偷换范围。
let _readingDialogRef = null
let _readingSending = false
let _readingArticleDraft = ''
/**
 * 「这次想拿到什么」的草稿（2026-12 用户实报：没说目的时 AI 把经济细节几乎全标成亲读）。
 * 它只在这一轮弹窗里有效：成功提交后清空，免得上一次的“只要结论”被带到下一本书；
 * 取消/提交失败则保留，用户改了范围不用重写。
 */
let _readingPurposeDraft = ''
let _readingDialogConversation = ''
let _readingReturnFocus = null
const _readingRequestIds = new Set()

function openReadingDialog(ref = null) {
  if (_readingSending) return
  _readingReturnFocus = document.activeElement
  _readingDialogConversation = ''
  _readingDialogRef = ref ? { ...ref, selectedText: String(ref.selectedText || '').trim() } : null
  const selected = !!_readingDialogRef
  document.getElementById('reading-title').textContent = selected ? '选段代读' : '文章代读'
  document.getElementById('reading-selection').hidden = !selected
  document.getElementById('reading-article').hidden = selected
  document.getElementById('reading-origin').textContent = [ref?.bookTitle, ref?.chapter].filter(Boolean).join(' · ')
  document.getElementById('reading-preview').textContent = ref?.selectedText || ''
  const onwardBox = document.getElementById('reading-onward')
  const canReadOnward = !!(ref?.bookId && (ref.chapterUid || ref.chapter || (String(ref.bookId).startsWith('rd_') && ref.anchors?.length)))
  onwardBox.hidden = !selected
  document.getElementById('reading-mode').hidden = !selected
  document.getElementById('reading-onward-unavailable').hidden = canReadOnward
  document.getElementById('reading-onward-start').disabled = !canReadOnward
  const scopeLabel = document.getElementById('reading-chapter-label')
  const purposeBlock = document.getElementById('reading-purpose-block')
  const note = document.getElementById('reading-note')
  const startButton = document.getElementById('reading-start')
  const fixedNote = note.textContent
  if (!note.dataset.fixedText) note.dataset.fixedText = fixedNote
  const showReadingMode = () => {
    const onward = !onwardBox.hidden && onwardBox.open
    scopeLabel.hidden = !(ref?.bookId && (ref.chapterUid || ref.chapter)) || onward
    // 「从这里替我读」自己有一个“希望怎样代读”（reading-intent），不再重复问这次的目的
    purposeBlock.hidden = onward
    startButton.hidden = onward
    document.getElementById('reading-onward-start').hidden = !onward
    document.getElementById('reading-mode-fixed').setAttribute('aria-pressed', String(!onward))
    document.getElementById('reading-mode-onward').setAttribute('aria-pressed', String(onward))
    document.getElementById('reading-title').textContent = selected ? 'AI 代读' : '文章代读'
    // 「从这里替我读」的起点不需要把整段选中正文铺出来：只要一个字 + 省略号，
    // 说明"从这儿往后"。选段代读仍显示全文——那种模式要看清选了哪段。
    // 2026-12-08 用户要求。
    const picked = String(ref?.selectedText || '').trim()
    document.getElementById('reading-preview').textContent = onward
      ? (picked ? picked.slice(0, 1) + '…' : '')
      : picked
    note.textContent = onward
      ? '从选中处往后读，优先按你这次的要求，也会参考你在这本书里问过的相关问题。停下时告诉你，接着看哪里、能弄清什么。'
      : note.dataset.fixedText
  }
  onwardBox.open = false
  onwardBox.ontoggle = showReadingMode
  document.getElementById('reading-mode').onclick = event => {
    if (ref?.bookId && event.target.closest('button')) globalThis.CoreadUsage?.emit('mode_selected',
      { mode: onwardBox.open ? 'onward' : 'selection' })
  }
  document.getElementById('reading-mode-fixed').onclick = () => { onwardBox.open = false; showReadingMode() }
  document.getElementById('reading-mode-onward').onclick = () => { onwardBox.open = true; showReadingMode() }
  showReadingMode()
  document.getElementById('reading-intent').value = ''
  document.getElementById('reading-onward-start').onclick = () => startReadingFromDialog(true)
  document.getElementById('reading-chapter').checked = false
  document.getElementById('reading-chapter-label').hidden = !(ref?.bookId && (ref.chapterUid || ref.chapter))
  document.getElementById('reading-context-note').textContent = ref?.bookId
    ? '本次代读保存在原文所属书籍的对话中。' : '本次代读会新建独立对话，无需先加入书籍。'
  document.getElementById('reading-error').textContent = ''
  if (!selected) document.getElementById('reading-input').value = _readingArticleDraft
  document.getElementById('reading-purpose').value = _readingPurposeDraft
  document.getElementById('reading-overlay').hidden = false
  if (ref?.bookId) globalThis.CoreadUsage?.modes(document.getElementById('reading-mode-fixed'),
    canReadOnward && document.getElementById('reading-mode-onward'), !scopeLabel.hidden && scopeLabel)
  refreshSavedReadings(ref?.bookId || effectiveBookBase())
  document.getElementById(selected ? 'reading-preview' : 'reading-input').focus()
}

async function refreshSavedReadings(bookId) {
  const group = document.getElementById('reading-saved'), list = document.getElementById('reading-saved-list')
  group.hidden = true; list.replaceChildren()
  group.dataset.book = String(bookId || '')
  if (!bookId) return
  try {
    const response = await fetch(`${RECEIVER}/guided-readings?bookId=${encodeURIComponent(baseBookId(bookId))}`)
    if (!response.ok) return
    const data = await response.json()
    if (group.dataset.book !== String(bookId)) return
    for (const reading of (data.readings || []).reverse()) {
      const button = document.createElement('button')
      button.type = 'button'; button.textContent = reading.title || '代读结果'
      button.addEventListener('click', async () => {
        button.disabled = true
        try {
          const result = await chrome.runtime.sendMessage({ action: 'openGuidedReadingInPlace', messageId: reading.id, bookId: baseBookId(bookId),
            ...(reading.scope === 'onward' ? { handoff: { content: reading.content, resume: reading.resume, mapping: reading.handoff } } : {}) })
          if (!result?.ok) throw Error(result?.error || '请刷新原阅读页面后重试。')
          closeReadingDialog(true)
        } catch (e) { showToast(e.message, true) }
        finally { button.disabled = false }
      })
      list.appendChild(button)
    }
    group.hidden = !list.children.length
  } catch {}
}

function closeReadingDialog(force = false) {
  if (_readingSending && !force) return
  if (!force && _readingDialogRef?.bookId && !document.getElementById('reading-overlay').hidden) {
    globalThis.CoreadUsage?.emit('dialog_cancel', { mode: document.getElementById('reading-onward').open ? 'onward' : 'selection' })
  }
  if (!_readingDialogRef) _readingArticleDraft = document.getElementById('reading-input').value
  _readingPurposeDraft = document.getElementById('reading-purpose').value
  document.getElementById('reading-overlay').hidden = true
  _readingReturnFocus?.focus?.()
}

async function receiveReadingSelection(request) {
  if (!request?.id || _readingRequestIds.has(request.id)) return
  if (!Number.isFinite(request.timestamp) || Math.abs(Date.now() - request.timestamp) > 10 * 60 * 1000) return
  if (!request.ref?.selectedText || _readingSending) return
  _readingRequestIds.add(request.id)
  openReadingDialog(request.ref)
  try {
    const saved = await chrome.storage.local.get('pendingGuidedReading')
    if (saved.pendingGuidedReading?.id === request.id) await chrome.storage.local.remove('pendingGuidedReading')
  } catch {}
}

async function applyPendingGuidedReading() {
  if (_readingEmbedContext) return
  try {
    const data = await chrome.storage.local.get('pendingGuidedReading')
    if (data.pendingGuidedReading) await receiveReadingSelection(data.pendingGuidedReading)
  } catch {}
}

async function startReadingFromDialog(mode) {
  const onward = mode === true
  if (_readingSending) return false
  const errorEl = document.getElementById('reading-error')
  const ref = _readingDialogRef ? { ..._readingDialogRef } : null
  const chapter = !onward && !!ref && document.getElementById('reading-chapter').checked
  const input = chapter ? '本章' : String(ref ? ref.selectedText : document.getElementById('reading-input').value).trim()
  // 这次想拿到什么：写进请求，让片区取舍按它走（只影响正常代读；从这里替我读有自己的 intent）
  const purpose = onward ? '' : String(document.getElementById('reading-purpose').value || '').trim().slice(0, 500)
  errorEl.textContent = ''
  if (!input || input.length > 80000) { errorEl.textContent = '请提供 80,000 个字符以内的文章链接或正文。'; return false }
  if (isAnswerInFlight()) { errorEl.textContent = '请等待当前回答完成，或先停止当前回答。代读范围已保留。'; return false }
  if (!_backendAlive) { errorEl.textContent = 'CoRead 本机服务未运行，请双击 Start-CoRead.vbs 启动后重试。'; pingOnce(); return false }
  const usage = ref?.bookId && globalThis.CoreadUsage?.submit(onward ? 'onward' : chapter ? 'chapter' : 'selection')
  _readingSending = true
  const start = document.getElementById('reading-start')
  start.disabled = true
  document.getElementById('reading-cancel').disabled = true
  let userEl = null
  let pending = null
  try {
    if (onward && !_onwardSupported) await pingOnce()
    if (onward && !_onwardSupported) throw Error('请重启 CoRead 主程序后使用自主代读。')
    if (!_guidedReadingSupported) await pingOnce()
    if (!_guidedReadingSupported) throw Error('请先从托盘退出 CoRead，再双击 Start-CoRead.vbs 重启主程序，以启用代读。范围已保留。')
    if (ref?.bookId) {
      if (_freeMode) await toggleFreeMode()
      _manualBook = { base: baseBookId(ref.bookId), bookTitle: ref.bookTitle || '' }
      saveState()
      onEffectiveContextChange()
      renderCurrentBook()
      renderNoBookView()
      renderManualBanner()
    } else {
      // 独立文章走已有的独立对话机制，不伪造书籍、不串入当前书的历史。
      if (!_freeMode) await toggleFreeMode()
      const key = _readingDialogConversation || await createFreeConversation({ silent: true })
      if (!key) throw Error('无法新建文章对话，请检查 CoRead 本机服务后重试。')
      _readingDialogConversation = key
      await switchFreeConversation(key)
    }
    const book = effectiveBook()
    const intent = onward ? document.getElementById('reading-intent').value.trim() : ''
    const label = onward ? '从这里替我读' + (intent ? ' · ' + intent : '') : ref ? (chapter ? '章节代读' : '选段代读') : '文章代读'
    const content = ref ? buildQuotedQuestion(ref.bookTitle || '网页选段', ref.chapter || '', ref.selectedText, label) : label + '\n\n' + input
    const body = { content, bookId: book.base, bookTitle: book.bookTitle || '', guidedReading: {
      version: 1, ...(onward ? { chapterUidInt: Number(ref.chapterUidInt) || 0 } : {}), input: onward ? intent : input, scope: onward ? 'onward' : chapter ? 'chapter' : ref ? 'selection' : 'article', sourceUrl: ref?.sourceUrl || '',
      // 读者这次的目的：成稿时决定哪些带过、哪些亲读；空着就不传，AI 按内容本身判断。
      ...(purpose ? { intent: purpose } : {}),
      // PDF 阅读器送来的覆盖范围：随提问走，结果存下后阅读器才能在原书页上把那段标出来。
      // 选段用作覆盖范围，自主代读用作起点；自主代读的接读位置由实际取文重新生成。
      ...(ref && !chapter && Array.isArray(ref.anchors) && ref.anchors.length ? { anchors: ref.anchors } : {}),    } }
    if (ref) Object.assign(body, { selectedText: ref.selectedText, chapter: ref.chapter || '', chapterUid: ref.chapterUid || '', sourceUrl: ref.sourceUrl || '' })
    userEl = null
    pending = { ref: ref?.bookId ? ref : null }
    _pendingRefs.push(pending)
    // 代读进度与结果在原文页面显示。
    // 代读弹窗独立于聊天草稿。停止时不把“文章代读”塞进用户原来的草稿。
    startWaiting(userEl, book.base, document.getElementById('input').value)
    // 代读不生成提问气泡（结果页另开），但等待期间要有一个思考气泡承载逐段进度：
    // agent 每写完一段会推 step=reading，气泡上显示"正在代读 5/19 · 段标题"。
    // 结果到达时 renderReadingCard 会把它收掉（2026-12-09 用户定：进度要一直看得见）。
    showThinking(book.base)
    if (usage) body.usage = usage
    const resp = await fetch(`${RECEIVER}/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const receipt = await resp.json().catch(() => null)
    if (!resp.ok) throw Error(receipt?.error || `请求失败（HTTP ${resp.status}）`)
    if (receipt?.timestamp) {
      _histKeys.add(msgHistKey('user', receipt.timestamp, body.content))
      if (_awaitingStop) _awaitTs = receipt.timestamp
      else if (_stopBeforeTs) { _discardedTurnTs = receipt.timestamp; _stopBeforeTs = false }
    }
    // 提交成功只代表"收到了"，主程序还要先判一次栈（会意栈，也是一次模型调用）才轮到代读。
    // 那几秒里页面上一点动静都没有，用户以为没点上（2026-12-08 实报）。
    // 起点此刻就已经知道，先按它把「正在读」推给阅读器；主程序真正的进度带着更晚的
    // startedAt，一回来就会顶掉这一份（判栈没判出结果的空档因此也一并盖住了）。
    // 只对 PDF 起点这么做：进度通道只认 rd_ 书。
    const startAnchor = ref?.anchors?.[0]
    if (onward && startAnchor && String(ref?.bookId || '').startsWith('rd_')) {
      fetch(RECEIVER + '/onward-progress', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bookId: ref.bookId, runId: 'pending:' + Date.now(), startedAt: Date.now(),
          phase: 'reading', current: [startAnchor] }),
      }).catch(() => {})
    }
    closeReadingDialog(true)
    // 这一轮的目的已经用掉了：清空草稿，别把“只要结论”带到下一本书
    _readingPurposeDraft = ''
    document.getElementById('reading-purpose').value = ''
    return true
  } catch (e) {
    if (usage) globalThis.CoreadUsage?.emit('submit_failed', usage)
    if (pending) {
      const idx = _pendingRefs.indexOf(pending)
      if (idx >= 0) _pendingRefs.splice(idx, 1)
      userEl?.remove()
      _awaitUserEl = null
      hideThinking()
      finishWaiting()
    }    errorEl.textContent = e.message || '代读未能提交，请重试。范围已保留。'
    return false
  } finally {
    _readingSending = false
    start.disabled = false
    document.getElementById('reading-cancel').disabled = false
  }
}

document.getElementById('reading-cancel').addEventListener('click', () => closeReadingDialog())
document.getElementById('reading-start').addEventListener('click', startReadingFromDialog)
document.getElementById('reading-input').addEventListener('input', e => { _readingArticleDraft = e.target.value })
document.getElementById('reading-purpose').addEventListener('input', e => { _readingPurposeDraft = e.target.value })
for (const id of ['reading-purpose-conclusion', 'reading-purpose-argument']) {
  const preset = document.getElementById(id)
  preset?.addEventListener('click', () => {
    const text = preset.dataset.purpose || ''
    document.getElementById('reading-purpose').value = text
    _readingPurposeDraft = text
    document.getElementById('reading-purpose').focus()
  })
}
document.getElementById('reading-overlay').addEventListener('keydown', e => {
  if (e.key === 'Escape') { e.preventDefault(); closeReadingDialog(); return }
  if (e.key !== 'Tab') return
  const box = document.getElementById('reading-overlay')
  const focusable = [...box.querySelectorAll('button, textarea, input, [tabindex="0"]')].filter(el => !el.disabled && el.getClientRects().length)
  const first = focusable[0], last = focusable[focusable.length - 1]
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus() }
  if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus() }
})

async function submit(options) {
  // 懒人模式：由语音自动发送的那一轮，回答完成后要自动朗读（见 maybeAutoSpeakReply）。
  // 正常打字 / 点发送发出的消息把标记清掉，避免「上一轮没读」串到这一轮。
  const autoSpeak = !!(options && typeof options === 'object' && options.autoSpeak)
  if (!autoSpeak) lazySpeakPending = false
  if (window.CoreadReplyComments?.ready) await window.CoreadReplyComments.ready
  const input = document.getElementById('input')
  const typed = stripInvisibleBidi(input.value).trim()  // 双向控制字符不进正文（见 esc 注释）
  // 框里挂着命令块时，把它拼在正文前面（形如「/相处 以后别老用比喻」）；
  // 用户自己手打了斜杠命令（正文以 / 开头）就忽略块——以他手打的为准
  const useCmd = _pendingCmd && !typed.startsWith('/')
  const plainContent = useCmd ? (_pendingCmd + (typed ? ' ' + typed : '')) : typed
  const replyComments = window.CoreadReplyComments?.snapshot()
  const content = plainContent
  const fixedReading = content.match(/^\/代读(?:\s+([\s\S]*))?$/u)
  const attach = _pendingAttachment
  // 允许只有附件、没有正文；也允许只有命令块（「/相处」单独回车 = 只列清单）
  if (!content && !attach && !replyComments?.entries.length) return
  if (_freeMode && !_freeKey) return
  if (_freeMode && content === '/归档' && !isIncognitoFreeKey(_freeKey)) {
    showToast('普通自由对话会保留原文，并在闲置后自动整理。')
    return
  }
  // 本机程序没在运行 → 不发，弹窗告知（2026-10）。
  // 拦在清空输入框之前：原文字样留着，用户启动 CoRead 后直接再按一次发送即可。
  if (!_backendAlive) {
    showSendFailedNotice('CoRead 本机服务未运行，消息未发送。\n双击 Start-CoRead.vbs 启动后重试。')
    pingOnce()   // 立刻复探一次，把灯刷成真实状态
    return
  }
  if (_freeMode && isIncognitoFreeKey(_freeKey)) {
    if (content || attach) await submitIncognito({ content, attach, input })
    return
  }
  if (replyComments?.entries.length && !_replyAnnotationsSupported) {
    await pingOnce()
    if (!_replyAnnotationsSupported) {
      showSendFailedNotice('请先从托盘退出 CoRead，再双击 Start-CoRead.vbs 重启主程序，以启用回复注释。正文和注释已保留。')
      return
    }
  }
  if (fixedReading && !_guidedReadingSupported) {
    await pingOnce()
    if (!_guidedReadingSupported) {
      showSendFailedNotice('请先从托盘退出 CoRead，再双击 Start-CoRead.vbs 重启主程序，以启用固定范围代读。输入内容已保留。')
      return
    }
  }
  resetConversationInput()
  // AI-001：消息归属有效上下文——有选中引用归引用书；否则归正在阅读的书 /
  // 手动选中的书（2026-10），自由消息也带上"在哪本书里聊起来的"标记，切书后不显示
  const msgBook = selectedAnn ? selectedAnn.bookId : effectiveBookBase()
  // 斜杠命令（/收口 等，2026-09）不绑定引用——否则 [引用] 前缀会破坏命令匹配
  const _isCmd = /^\//.test(content) && !fixedReading
  // 本次提问是否绑定引用：自由模式强制不带（测试对话不绑定引用），斜杠命令也不带
  const isQuoted = !!(selectedAnn && !_freeMode && !_isCmd)
  // 气泡文本与**落库文本同格式**（`[引用]《书名》章节` + `> "引用文本"` + 空行 + 正文）：addBubble
  // 会把这段前缀渲染成上方横幅。以前气泡只喂正文，于是同一条提问"刚发出去"是干净提问、
  // "重开面板后从历史回放"却多出一段 `[引用]…> "…"` 原文（2026-11 用户报的"气泡长出前缀"）。
  //
  // 2026-11：引用文本走 refDisplayText（**译文优先**）——PDF 那条引用带译文时，
  // 横幅显示用户读到的那句；原文仍是引用的身份（body.selectedText 不动），
  // 只是不上横幅（在引用卡里可查，那里点「原文」就看得到）。
  const quoteHead = isQuoted
    ? buildQuotedQuestion(selectedAnn.bookTitle, selectedAnn.chapter, refDisplayText(selectedAnn), '') + '\n'
    : ''   // 末尾这个换行 = 引用块与正文之间那个空行（正文由 bubbleText 接在后面）
  // 气泡预览：附件用「📎 文件名」占位 + 正文（附件正文不整段贴进气泡，只进 agent 上下文）
  const attachText = attach
    ? ('📎 ' + attach.fileName + (content ? '\n\n' + content : ''))
    : content
  const bubbleText = quoteHead + attachText
  const userEl = addBubble('user', bubbleText, null, null, msgBook)
  window.CoreadReplyComments?.attachToQuestion?.(userEl, replyComments?.entries || [])
  showThinking(msgBook)
  // 发送成功即进入"等回答"态：按钮变「停止」，并记住这颗提问气泡（停止时连它一起删）
  if (replyComments) window.CoreadReplyComments.stageTurn(replyComments, plainContent, content)
  startWaiting(userEl, msgBook, content)

  // 附件块：作为本次讨论上下文喂给 AI；用后即弃，不落盘、不生成文档书、不建已上传列表
  const attachBlock = attach ? ('[附件]《' + attach.fileName + '》\n' + attach.text) : ''
  const body = {}
  if (fixedReading) body.guidedReading = { version: 1, input: attach ? attach.text : (fixedReading[1] || '') }
  if (replyComments?.entries.length) body.replyAnnotations = window.CoreadReplyComments.serialize(replyComments)

  // 自由模式强制走自由消息路径（测试对话不绑定引用；进入自由模式时已清空选中引用，
  // 这里双保险：即使 selectedAnn 残留也不让消息带 [引用] 前缀/划线上下文）。
  // 判据与气泡文本共用 isQuoted，避免"气泡有横幅、落库没有前缀"这类不一致。
  if (isQuoted) {
    // AI-001：引用回复气泡按 bookId 打书签隔离；入队等最终记录配对（AI-006）
    _pendingRefs.push({ ref: { bookId: selectedAnn.bookId, bookTitle: selectedAnn.bookTitle, chapter: selectedAnn.chapter, selectedText: selectedAnn.selectedText, refNum: selectedAnn.refNum } })
    body.bookId = selectedAnn.bookId
    body.bookTitle = selectedAnn.bookTitle
    body.chapter = selectedAnn.chapter || ''
    body.chapterUid = selectedAnn.chapterUid || ''
    body.selectedText = selectedAnn.selectedText
    // 为什么**不**把译文也塞进聊天库：那样要给 messages 表加一列，而它只服务一件事
    // ——回放时把横幅重建成译文。而译文本来就躺在标注存档里（/annotation 落的那个
    // `translation`），/history 会按消息的 bookId + selectedText 把它带回来，
    // 见 quotedQuestionText。能不加列就不加列。
    // 落库文本 = 前缀 + 正文；前缀与气泡文本（quoteHead）同源，不再各写一份（两处各写
    // 一份字符串，改一处忘一处就会出现"气泡有横幅、重开后没了"这类不一致）
    body.content = quoteHead + content
  } else {
    // AI-006：自由提问也入队一个 ref:null 条目，保证最终记录按提交顺序配对。
    // 之前自由消息不入队，若「自由回复流式中途又发引用」，自由回复的最终记录
    // 会错配到新入队的引用（引用条错标）；现在每条消息都有占位，配对不乱。
    _pendingRefs.push({ ref: null })
    // 自由消息也把当前书标记传给 receiver，落库后历史回放能按书归属（AI-001）；
    // 2026-10：手动选书时按手动选中的书归属
    const effBook = effectiveBook()
    if (effBook && effBook.base) {
      body.bookId = effBook.base
      body.bookTitle = effBook.bookTitle || ''
    }
    // 自由模式：携带引用窗体清单（语义命中 + 手动选取，用户可取消），agent 收口
    // 以它为 cites 建 user 边（2026-09）
    if (_freeMode && _freeRefs.length) {
      body.refs = _freeRefs.map((r) => r.id)
    }
    body.content = content
  }
  // 附件块前置到发给 agent 的内容（叠加到文本/引用之上）
  if (attachBlock) {
    body.content = attachBlock + (body.content ? '\n\n' + body.content : '')
  }

  // 真正要发出去了才立起「这一轮读完自动朗读」的标记（前面任何一个提前 return 都不会留下它）。
  if (!_freeMode && msgBook && !_isCmd && !fixedReading) {
    body.usage = globalThis.CoreadUsage?.submit(isVideoConvKey(msgBook) ? 'followup' : 'question')
  }
  lazySpeakPending = autoSpeak
  try {
    const resp = await fetch(`${RECEIVER}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!resp.ok) {
      const error = await resp.json().catch(() => null)
      throw new Error(error?.error || `请求失败（HTTP ${resp.status}）`)
    }
    // 用接收端落库的时间戳给气泡去重，并让停止请求能指向这一轮。
    if (replyComments) window.CoreadReplyComments.commit(replyComments)
    const receipt = await resp.json().catch(() => null)
    if (receipt?.timestamp) {
      _histKeys.add(msgHistKey('user', receipt.timestamp, body.content))
      if (_awaitingStop) _awaitTs = receipt.timestamp
      // 停止比回执先到，用时间戳识别这轮的流式残片。
      else if (_stopBeforeTs) { _discardedTurnTs = receipt.timestamp; _stopBeforeTs = false }
    }
    // 本地提问气泡补上落库编号：此后任何一次历史重排都靠它把提问留在原位
    //（没有编号的气泡只能按“前一条有编号的消息”定位，见 orderHistoryNodes）。
    if (userEl && receipt?.id) userEl.dataset.messageId = String(receipt.id)
  } catch (e) {
    if (body.usage) globalThis.CoreadUsage?.emit('submit_failed', body.usage)
    console.warn('[CoRead] chat POST failed:', e.message)
    // 兜底（2026-10）：轮询最多滞后 5 秒，"刚好在断掉那一瞬间"发送仍会走到这里。
    // 必须说一句 —— 否则屏幕上就是"我的话在、思考闪了一下、然后什么都没有"。
    // 原文放回输入框：用户启动 CoRead 后可以直接重发，不用重打一遍。
    try {
      const inp = document.getElementById('input')
      if (effectiveBookBase() === msgBook) {
        if (inp && !inp.value) { inp.value = plainContent; inp.style.height = 'auto' }
        if (fixedReading && attach && !_pendingAttachment) { _pendingAttachment = attach; renderAttachChip() }
      }
    } catch {}
    const reason = e instanceof TypeError ? 'CoRead 本机服务未响应。' : e.message
    showSendFailedNotice(`${reason}\n原文已保留在输入框，可再次发送。`)
    pingOnce()
    // 发送失败：这条消息没到 receiver、agent 不会回复。弹掉刚入队的自己的条目，
    // 避免它的最终记录永远不来、把后续真实回复的配对挤偏。不整队清空——前一条
    // 仍在流式的回复还需要自己的队项配对。
    _pendingRefs.pop()
    userEl?.remove()
    _awaitUserEl = null   // 这条没发出去，没有"本轮提问气泡"可留
    hideThinking()
    finishWaiting()       // 没发出去 = 没有这一轮，按钮回「发送」
    lazySpeakPending = false
  }
}

// 输入框净化（2026-10）：粘贴进来的不可见双向控制字符会就地改写整段文字的方向，
// 让全角引号 “ ” 镜像成 ” “ —— 用户看到的就是"双引号顺序反了"，但字符本身看不见、
// 也说不清哪里不对。这里在输入时直接剥掉，并保持光标位置不跳（见 stripInvisibleBidi）。
function cleanInputBidi(el) {
  const before = el.value
  const after = stripInvisibleBidi(before)
  if (after === before) return
  const caret = el.selectionStart
  el.value = after
  const pos = Math.max(0, (caret || 0) - (before.length - after.length))
  try { el.setSelectionRange(pos, pos) } catch {}
}

// ── 全角双引号方向校正（2026-10）─────────────────────────────────────────────
// 现象（用户实测 + 落库码点确认）：在侧栏输入框里按引号键，**第一下出 ”、第二下才出 “**，
// 即"双引号顺序反了"；粘贴一段正确的 “……” 进来显示却完全正常，换到别的输入框也正常。
//
// 成因：中文输入法的引号键是「按次数奇偶交替输出 “ / ”」。这个奇偶状态一旦在一个输入框里
// 停在被错开的一侧（先按过一次、或删掉重打、或发送后 JS 清空 value 而输入法计数没回位），
// 该框内的引号就会**一直**反着出；焦点换到别的程序/输入框会重置，所以别处看着正常。
// 输入法内部状态插件改不了，但可以在字符插入的瞬间把方向纠正回来：
//   · 只有"本框第一次全角双引号打出来是 ”（且它前面没有未配对的 “）"才判定奇偶被错开；
//   · 判定后，本框内之后每次插入的全角双引号一律取反 → 用户看到的就是正确的 “ ” “ ”；
//   · 正常输入（第一下就是 “）**完全不干预**——粘贴的正确文本、输入法正常时的嵌套引号
//     “a“b”c” 都不会被动；
//   · 框里引号清空（发送后 / 全删）→ 重新判定。
// 只处理全角双引号：半角 " 与单引号 ‘’ 不动（英文撇号 don’t 会被误伤）。
let _quoteParityFlipped = false

// s 里未配对的 “ 个数（多出来的 ” 不产生负数）
function unmatchedOpenQuotes(s) {
  let depth = 0
  for (const c of s) {
    if (c === '\u201c') depth++
    else if (c === '\u201d') depth = Math.max(0, depth - 1)
  }
  return depth
}

// 打字纠正：只在 value 恰好新增 1 个字符（＝敲进一个字符）时判定；粘贴/不增反减不参与。
// prevValue 是上一次 input 事件后的值（调用方维护）。
function fixTypedQuoteDirection(el, prevValue) {
  if (!el || el.isComposing) return  // 输入法组字中（拼音串）不动
  const v = el.value
  const caret = el.selectionStart
  if (v.length === prevValue.length + 1 && caret != null && caret > 0) {
    const pos = caret - 1
    const ch = v[pos]
    if (ch === '\u201c' || ch === '\u201d') {
      if (!_quoteParityFlipped && ch === '\u201d' && unmatchedOpenQuotes(v.slice(0, pos)) === 0) {
        _quoteParityFlipped = true  // 第一次引号就是闭合引号 → 输入法奇偶被错开了
        postSidebarDebug({ source: 'input', stage: 'quote-parity-flip', at: pos })
      }
      if (_quoteParityFlipped) {
        const want = ch === '\u201c' ? '\u201d' : '\u201c'
        el.value = v.slice(0, pos) + want + v.slice(pos + 1)
        try { el.setSelectionRange(caret, caret) } catch {}  // 1:1 换字，光标位置不变
      }
    }
  }
  if (el.value.indexOf('\u201c') === -1 && el.value.indexOf('\u201d') === -1) _quoteParityFlipped = false
}
let _inputPrevValue = ''  // 输入框上一次的 value（打字纠正要判断"新增了哪个字符"）

// 待提交的命令（点斜杠菜单里需要补内容的项后出现）。它**不是输入框里的文本**，而是贴在框内
// 左侧的一个整体块：接着打的要求与它是一个整体，框里为空时按退格、或点块上的 ✕，一起移除；
// 提交时由 submit() 拼成「/相处 你的要求」。
let _pendingCmd = ''
function renderCmdChip() {
  const chip = document.getElementById('cmd-chip')
  const input = document.getElementById('input')
  if (!chip || !input) return
  if (_pendingCmd) {
    const name = document.getElementById('cmd-chip-name')
    if (name) name.textContent = _pendingCmd
    chip.hidden = false
    // chip 是绝对定位（不占文档流），所以要把输入框左内距推到它右边，文字才不会被压住
    input.style.paddingLeft = (chip.offsetWidth + 14) + 'px'
  } else {
    chip.hidden = true
    input.style.paddingLeft = ''   // 回落到 CSS 默认值
  }
}
document.getElementById('cmd-chip-remove').addEventListener('click', () => {
  _pendingCmd = ''
  renderCmdChip()
  document.getElementById('input').focus()
})

document.getElementById('send-btn').addEventListener('click', () => {
  // 回答生成中（含已经开始打字）→ 同一个按钮是「停止」（2026-02 用户定调：就地变，不并排加第二个）
  // 判据必须与按钮文案同源（isAnswerInFlight），否则会出现"显示停止、点下去却变成发送"
  if (isAnswerInFlight()) { requestStop(); return }
  submit()
})

// 回车直接发送：默认开（保持原有手感）；关掉后回车只换行，发送按钮仍然可用。
const ENTER_SEND_KEY = 'enterToSend'
let enterToSend = true
function renderEnterToSend(on) {
  const sw = document.getElementById('enter-send')
  if (!sw) return
  sw.classList.toggle('on', on)
  sw.setAttribute('aria-checked', String(on))
  document.getElementById('enter-send-on')?.classList.toggle('act', on)
  document.getElementById('enter-send-off')?.classList.toggle('act', !on)
}
async function loadEnterToSend() {
  let on = true
  try {
    const store = await chrome.storage.local.get(ENTER_SEND_KEY)
    on = store?.[ENTER_SEND_KEY] !== false
  } catch {}
  enterToSend = on
  renderEnterToSend(on)
}
async function setEnterToSend(on) {
  enterToSend = !!on
  renderEnterToSend(enterToSend)
  try { await chrome.storage.local.set({ [ENTER_SEND_KEY]: enterToSend }) } catch {}
}
document.getElementById('enter-send')?.addEventListener('click', () => { void setEnterToSend(!enterToSend) })

document.getElementById('input').addEventListener('keydown', e => {
  if (e.isComposing) return  // 输入法组字中：这枚回车属于拼音，不属于发送
  const menu = document.getElementById('cmd-menu')
  const menuOpen = !!menu && !menu.hidden
  // 菜单开着时这四个键归菜单（轮不到"发送"）：↑↓ 移动选中、Enter 确认、Esc 关掉
  if (menuOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    e.preventDefault()
    moveCmdHighlight(e.key === 'ArrowDown' ? 1 : -1)
    return
  }
  if (menuOpen && e.key === 'Escape') {
    e.preventDefault()
    menu.hidden = true
    clearCmdHighlight()
    return
  }
  // Tab = 补全（不执行）：把当前选中项放进输入框，焦点留在输入框等用户接着打字。
  // 与 Enter 的分工——Enter 是"确认执行"，Tab 是"先把它填进来，我还想补点别的"（类 shell 补全）。
  // 菜单没开时不拦 Tab，浏览器默认的焦点移动照旧（2026-10）。
  if (menuOpen && e.key === 'Tab') {
    e.preventDefault()
    const items = visibleCmdItems()
    const cur = items.find((it) => it.classList.contains('on')) || items[0]
    const el = document.getElementById('input')
    if (cur) {
      const cmd = cur.dataset.cmd || ''
      menu.hidden = true
      clearCmdHighlight()
      clearTypedCommandStub(el)   // 清掉唤起菜单的那半截（Tab 路径原先漏了 → chip 旁边多一个 /）
      if (cur.dataset.prefill) {
        _pendingCmd = cmd      // 需要补内容的命令（/相处）→ 落成 chip，接着打要求
        renderCmdChip()
      } else {
        el.value = cmd         // 无参命令（/收口）→ 补全成文本、不执行（想发再回车）
        _inputPrevValue = cmd
        el.style.height = 'auto'
      }
    }
    el.focus()
    return
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    if (!menuOpen && !enterToSend) return  // 关掉“回车发送”后，回车交回文本框换行
    e.preventDefault()
    if (menuOpen) {
      const typed = document.getElementById('input').value.trim()
      // 已经手打完整条命令（/收口、/相处…）→ 直接发它，不要替他选菜单第一项
      const exact = visibleCmdItems().find((it) => (it.dataset.cmd || '') === typed)
      if (exact) {
        menu.hidden = true
        clearCmdHighlight()
        submit()
        return
      }
      // 还只是半截（"/"、"/相"）→ Enter 确认当前选中项（复用点击处理：chip / 直接执行都在那）
      const items = visibleCmdItems()
      const cur = items.find((it) => it.classList.contains('on')) || items[0]
      if (cur) cur.click()
      return
    }
    if (document.getElementById('input').value.trim() === '/') return  // 纯 "/" 不发送（斜杠菜单占位）
    submit()
    return
  }
  // 框里已经空了还按退格 → 删掉待提交的命令块（要删就一起删，不留半个命令）
  if (e.key === 'Backspace' && _pendingCmd && !document.getElementById('input').value) {
    e.preventDefault()
    _pendingCmd = ''
    renderCmdChip()
  }
})

// 全局回车发送：焦点不在输入框、页面也没有任何弹窗/菜单时，回车照样发送。
// 但不是无脑抢回车：输入框、按钮、选项等有自己回车语义的元素交还给它；
// 评论框、确认框、阅读弹层、工具箱等开着时一律不发，避免误发送。
const ENTER_OWNER_SELECTOR = 'input, textarea, select, button, a[href], summary, [contenteditable]:not([contenteditable="false"]), [role="button"], [role="menuitem"], [role="option"], [role="tab"], [role="checkbox"], [role="switch"], [role="radio"], [role="textbox"], [role="combobox"], [role="slider"], [role="link"]'
const SIDEBAR_OVERLAY_IDS = ['confirm-overlay', 'prompt-overlay', 'free-conv-overlay',
  'reading-overlay', 'book-picker', 'toolbox', 'api-config', 'agreement-overlay', 'ref-drawer', 'reply-comment-editor',
  'reply-comment-list', 'reply-comment-popover', 'graph-overlay']

function sidebarLayerVisible(el) {
  if (!el || el.hidden || el.closest?.('[hidden]')) return false
  const style = getComputedStyle(el)
  if (style.display === 'none' || style.visibility === 'hidden') return false
  return el.getClientRects().length > 0
}

/** 有没有盖在对话上面的弹窗/菜单。开着时回车归它，不能越过它去发主输入框。 */
function sidebarPopupOpen() {
  if (document.querySelector('dialog[open]')) return true
  for (const el of document.querySelectorAll('[aria-modal="true"], [role="dialog"]')) {
    if (sidebarLayerVisible(el)) return true
  }
  for (const id of SIDEBAR_OVERLAY_IDS) {
    if (sidebarLayerVisible(document.getElementById(id))) return true
  }
  const menu = document.getElementById('cmd-menu')
  return !!menu && !menu.hidden && sidebarLayerVisible(menu)
}

function tryGlobalEnterSend(target) {
  if (!enterToSend) return false
  const el = target instanceof Element ? target : null
  if (el && el.closest(ENTER_OWNER_SELECTOR)) return false
  const input = document.getElementById('input')
  if (!input || !sidebarLayerVisible(input)) return false
  if (sidebarPopupOpen()) return false
  if (input.value.trim() === '/') return false
  submit()
  return true
}

document.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing || event.defaultPrevented) return
  if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
  if (tryGlobalEnterSend(event.target)) event.preventDefault()
})

// 焦点在阅读器页面里时，回车事件到不了侧栏这份文档：由阅读器发一条消息，
// 让侧栏按同一套「无弹窗才发送」的规则处理。
try {
  const readerPageUrl = chrome.runtime.getURL('reader.html')
  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (msg?.action !== 'coreadSidebarSend') return
    if (!String(sender?.url || '').startsWith(readerPageUrl)) return
    tryGlobalEnterSend(null)
  })
} catch {}
document.getElementById('input').addEventListener('input', function () {
  // 顺序要紧：先按"原始值"判断打字纠正（它靠 +1 字符定位），再做双向控制字符净化，
  // 最后把净化后的值记成基准，供下一次判断
  fixTypedQuoteDirection(this, _inputPrevValue)
  cleanInputBidi(this)
  _inputPrevValue = this.value
  this.style.height = 'auto'
  this.style.height = Math.min(this.scrollHeight, 120) + 'px'
})
// 输入法组字结束（拼音上屏）时补一次判定，并同步基准值
document.getElementById('input').addEventListener('compositionend', function () {
  _inputPrevValue = this.value
})
// 粘贴走同一套净化：paste 后 value 才更新，所以在下一个事件循环里补一次（输入法上屏同理）
document.getElementById('input').addEventListener('paste', function () {
  const el = this
  setTimeout(() => {
    cleanInputBidi(el)
    _inputPrevValue = el.value
  }, 0)
})

// ── 斜杠命令菜单（2026-09）：输入 / 弹出可用操作，点击即执行 ──
// /收口只在读书模式出现，无痕对话只发送普通消息。
const cmdMenu = document.getElementById('cmd-menu')
function syncCmdMenuItems() {
  if (!cmdMenu) return
  for (const item of cmdMenu.querySelectorAll('.cmd-item')) {
    const when = item.dataset.when || 'reading'
    // 'both' = 两种模式都显示（相处规则与读书/自由模式无关，2026-10）
    item.hidden = (_freeMode && isIncognitoFreeKey(_freeKey)) || (when !== 'both' && (when === 'free') !== !!_freeMode)
  }
}
/**
 * 菜单里**当前可见**的项。按模式隐藏的项（hidden）不参与上下键——
 * 否则键盘会停在一个看不见的项上（2026-10）。
 */
function visibleCmdItems() {
  if (!cmdMenu) return []
  return [...cmdMenu.querySelectorAll('.cmd-item')].filter((it) => !it.hidden)
}
/** 选中第 idx 项（越界绕回，所以一直按 ↓ 会循环）。焦点仍在输入框，这是"高亮"不是 DOM focus */
function setCmdHighlight(idx) {
  const items = visibleCmdItems()
  for (const it of items) it.classList.remove('on')
  if (!items.length) return
  const i = ((idx % items.length) + items.length) % items.length
  items[i].classList.add('on')
}
/** ↑↓ 移动选中态；当前没有选中时，↓ 落第一项、↑ 落最后一项 */
function moveCmdHighlight(delta) {
  const items = visibleCmdItems()
  if (!items.length) return
  const cur = items.findIndex((it) => it.classList.contains('on'))
  setCmdHighlight(cur < 0 ? (delta > 0 ? 0 : items.length - 1) : cur + delta)
}
function clearCmdHighlight() {
  if (!cmdMenu) return
  for (const it of cmdMenu.querySelectorAll('.cmd-item.on')) it.classList.remove('on')
}
/**
 * 选完菜单项之后，清掉"唤起菜单时敲的那半截命令"（"/" 或 "/相"）——它不是内容，只是占位符；
 * 留着会跟 chip（或补全/写回的文本）拼成「//相处」这种双斜杠。
 * 只清"以 / 开头且不含空白"的半截：带空格的是用户已经写完的话，不动。
 * 三条选择路径（鼠标点击、Enter、Tab）共用这一个函数——2026-10 修 Tab 路径漏清。
 * @returns {boolean} 是否清掉了
 */
function clearTypedCommandStub(el) {
  if (!el || !/^\/\S*$/.test(String(el.value || '').trim())) return false
  el.value = ''
  _inputPrevValue = ''
  el.style.height = 'auto'
  return true
}
if (cmdMenu) {
  document.getElementById('input').addEventListener('input', () => {
    const v = document.getElementById('input').value || ''
    // 只在"正在敲命令"时开菜单：以 / 开头**且还没出现空白**。
    // 一旦打了空格（如「/相处 别老用比喻」），说明命令段结束、后面是正文——菜单必须让开，
    // 否则按回车会被当成"选中菜单项"，而不是发送这条消息（2026-10 修）。
    const show = /^\/\S*$/.test(v)
    if (show) syncCmdMenuItems()
    cmdMenu.hidden = !show
    // 第一个字符是 / → 选中态自动落到第一项，接着就能 ↑↓ 选、Enter 确认
    if (show) setCmdHighlight(0)
    else clearCmdHighlight()
  })
  // 鼠标划过哪一项，选中态就跟到哪一项（键盘与鼠标共用同一个高亮，不会两处同时亮）
  cmdMenu.addEventListener('mouseover', (e) => {
    const item = e.target.closest('.cmd-item')
    if (!item || item.hidden) return
    const i = visibleCmdItems().indexOf(item)
    if (i >= 0) setCmdHighlight(i)
  })
  cmdMenu.addEventListener('click', (e) => {
    const item = e.target.closest('.cmd-item')
    // 按模式隐藏的项：正常情况下它 display:none、根本点不到（见 .cmd-item[hidden]），这行是防御
    if (!item || item.hidden) return
    const el = document.getElementById('input')
    const cmd = item.dataset.cmd || ''
    cmdMenu.hidden = true
    clearCmdHighlight()
    clearTypedCommandStub(el)   // 清掉唤起菜单的那半截（见函数注释）
    if (item.dataset.prefill) {
      // 需要补内容的命令（/相处）：命令做成输入框内的一个整体块，用户接着打自己的要求，
      // 提交时自动拼成「/相处 你的要求」。**不直接发**——点它的人本意是要接着说话。
      _pendingCmd = cmd
      renderCmdChip()
      cmdMenu.hidden = true
      el.focus()
      return
    }
    // 无参命令（/收口、/归档）：直接执行；若框里还挂着上一个命令块，先摘掉（用户换意图了）
    if (_pendingCmd) { _pendingCmd = ''; renderCmdChip() }
    el.value = cmd
    _inputPrevValue = el.value
    submit()
  })
  document.addEventListener('click', (e) => {
    if (!cmdMenu.contains(e.target) && e.target !== document.getElementById('input')) {
      cmdMenu.hidden = true
      clearCmdHighlight()
    }
  })
}

// ── 上传文本附件（读取进本次讨论，不落盘保存原文件）──────────────────────────
// 只接受 .md/.txt，读到的正文暂存 _pendingAttachment，随下一条消息作为讨论上下文
// 发给 agent；用后即弃——不写盘、不生成文档书、不建"已放入的文件"列表。
const ATTACH_MAX_CHARS = 50000  // 单次附件正文上限（防撑爆讨论上下文）
function renderAttachChip() {
  const chip = document.getElementById('attach-chip')
  const nameEl = document.getElementById('attach-chip-name')
  if (!chip || !nameEl) return
  if (_pendingAttachment) {
    nameEl.textContent = _pendingAttachment.fileName
    chip.hidden = false
  } else {
    chip.hidden = true
    nameEl.textContent = ''
  }
}

async function pickAttachment(file) {
  if (!file) return
  const ext = (file.name.split('.').pop() || '').toLowerCase()
  if (!['md', 'markdown', 'txt', 'text'].includes(ext)) {
    showToast('仅支持 .md / .txt 文本附件', true)
    return
  }
  if (file.size > 2 * 1024 * 1024) {
    showToast('附件超过 2MB，无法添加', true)
    return
  }
  let text
  try { text = await file.text() } catch { showToast('读取附件失败', true); return }
  if (!text.trim()) { showToast('附件内容为空', true); return }
  // 只截取前 ATTACH_MAX_CHARS（带省略说明），避免超大文本直接撑爆讨论上下文
  if (text.length > ATTACH_MAX_CHARS) {
    text = text.slice(0, ATTACH_MAX_CHARS) + '\n…[前 ' + ATTACH_MAX_CHARS + ' 字之外已省略]'
  }
  _pendingAttachment = { fileName: file.name, text }
  renderAttachChip()
  showToast('已添加文本附件：' + file.name)
}

document.getElementById('attach-btn')?.addEventListener('click', () => {
  document.getElementById('file-input')?.click()
})
document.getElementById('file-input')?.addEventListener('change', (e) => {
  const f = e.target.files && e.target.files[0]
  if (f) pickAttachment(f)
  e.target.value = ''  // 清空选择，允许重复选择同一文件
})
document.getElementById('attach-chip-remove')?.addEventListener('click', () => {
  _pendingAttachment = null
  renderAttachChip()
})

// 从完整 bookId 提取基础 bookId（去掉末尾 k 会话后缀），用于归一化比较
function baseBookId(bookId) {
  return String(bookId || '').replace(/k[0-9a-f]{16,}$/i, '')
}

// ── 跳转到微信读书原文（用 WeRead 原生章节 URL，不依赖 DOM） ──────────────
// 微信读书阅读器按 {bookId}k{chapterUid} 定位章节，k 后缀是内部编码。
// 已从阅读器 JS 逆向出 encode()/decode() 并用真实数据验证（2026-08-05）：
//   encode("CB_5mV8e38bN3LX70d71Y1rh59U") = "ee442b8364...f24"（书 ID 路径段）
//   encode(158) = "06432b4029e064096632ab8"（静静顿河 URL k 后缀，getProgress chapterUid 一致）
// 编码规则：MD5 前缀3 + 类型位('3'数字/'4'字符) + '2' + MD5 尾2 + 十六进制长度
//   + 内容（数字按9位分组转hex / 字符按 charCode）+ 长度不足20补 MD5 前几位 + MD5 校验3位。
// MD5 用纯 JS 实现（blueimp，已验证与 node crypto 对 ASCII 输入一致；encode 的
// 输入全是 ASCII——整数 chapterUid 与 bookId）。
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

// 「返回跳转前位置」状态：跳转时记住原阅读位置，点击 ↩ 恢复（AI-006）。
// 持久化到 storage（面板重开也能恢复返回能力）；带 TTL 防陈旧导航。
// 字段：url 原 tab URL、tabId 跳转的 tab、bookId 原书、chapterUidInt 原章节、
// anchorText 原阅读视口顶部的可见文本锚点（DOM 书）、canvas 是否画布书、
// crossChapter 前向跳转是否跨章（画布书跳回选 history.back() vs URL 导航）、
// canvasFrac 画布书滚动比例（尽力，AI-012）、ts 跳转时间。
let jumpBackPos = null
const JUMP_BACK_TTL = 60 * 60 * 1000  // 返回记录 1 小时内有效

async function persistJumpBack() {
  try { if (jumpBackPos) await chrome.storage.local.set({ jumpBackPos }) } catch {}
}

async function clearJumpBack() {
  try { await chrome.storage.local.remove('jumpBackPos') } catch {}
}

async function loadJumpBack() {
  try {
    const { jumpBackPos: saved } = await chrome.storage.local.get('jumpBackPos')
    if (!saved || !saved.url) return
    if (saved.ts && Date.now() - saved.ts > JUMP_BACK_TTL) {
      await clearJumpBack()
      return
    }
    jumpBackPos = saved
    renderJumpBack()
  } catch {}
}

// 从微信读书 reader URL 提取书 ID（路径段可能带 k 后缀，先归一）
function bookIdFromReaderUrl(url) {
  const m = /^https:\/\/weread\.qq\.com\/web\/reader\/([^/?#]+)/.exec(String(url || ''))
  return m ? baseBookId(m[1]) : ''
}

// 从存储的 chapterUid 提取 WeRead 认识的原生 hash 槽位（e_0 / t_1）
// 兼容两种存储格式：原始槽位 "e_0"，或拼接名 "中文版前言_e_0"
function toWereadHashSlot(chapterUid) {
  const s = String(chapterUid || '')
  if (/^[te]_\d+$/.test(s)) return s
  const m = s.match(/(?:^|_)([te]_\d+)$/)
  return m ? m[1] : ''
}

// 微信读书 reader URL 编码（逆向自阅读器 JS，已用真实数据验证）
function weReadEncode(input) {
  if (typeof input === 'number') input = String(input)
  if (typeof input !== 'string') return ''
  const h = md5(input)
  let out = h.substr(0, 3)
  const body = (() => {
    if (/^\d*$/.test(input)) {
      const arr = []
      for (let i = 0; i < input.length; i += 9) {
        arr.push(parseInt(input.substr(i, Math.min(i + 9, input.length))).toString(16))
      }
      return ['3', arr]
    }
    let s = ''
    for (let i = 0; i < input.length; i++) s += input.charCodeAt(i).toString(16)
    return ['4', [s]]
  })()
  out += body[0]
  out += '2' + h.substr(h.length - 2, 2)
  for (let j = 0; j < body[1].length; j++) {
    let lenHex = body[1][j].length.toString(16)
    if (lenHex.length === 1) lenHex = '0' + lenHex
    out += lenHex
    out += body[1][j]
    if (j < body[1].length - 1) out += 'g'
  }
  if (out.length < 20) out += h.substr(0, 20 - out.length)
  out += md5(out).substr(0, 3)
  return out
}

// 跳转：URL 导航到微信读书章节。
// {baseBookId}k{encode(chapterUidInt)} 是微信读书原生章节 URL，跳到正确章节；
// 旧标注缺 chapterUidInt 时用 hash 槽位 / /find-chapter 兜底；导航后内容脚本
// 靠 pendingJump（storage）在书页里滚动高亮引用的句子（AI-006）。
async function jumpToAnnotation(ann) {
  try {
    const base = baseBookId(ann.bookId)
    if (!base) { console.warn('[CoRead] jump: missing bookId'); return }
    // 网页上划出来的引用：不管它归到哪本书（网页书 / 微读正式书 / 阅读器 PDF），
    // 跳转目标都是那个网页。判据是 sourceUrl 的站点，不是 bookId 前缀。
    const fromWebPage = isPageSourceUrl(ann.sourceUrl)

    // ---- 诊断（2026-11）：把"当时到底拿到了什么"写下来 ----------------------------
    // 为什么要这一条：用户报"点切换引用回到选书界面"，而我加的那条 `rd_` 分支**没进**——
    // 但我是靠"日志里没有 jump-rd"**推断**出来的，没有直接证据说明 `ann.bookId` 长什么样。
    // 这类"分支为什么没进"的问题，唯一可靠的办法是把入参原样打出来。
    postSidebarDebug({
      stage: 'jump-begin',
      annBookId: String(ann.bookId || '').slice(0, 32),
      base: String(base || '').slice(0, 32),
      isRd: base.indexOf('rd_') === 0,
      fromWebPage,
      text: String(ann.selectedText || '').slice(0, 24),
      chapterNum: ann.chapterNum === undefined ? '(无)' : ann.chapterNum,
    })

    // 我们自己阅读器里的书（`rd_`，含扩展自带的教程书）——**必须在这里拦下来**。
    // 2026-11 用户实测：在教程书里点「切换引用」，界面回到了**选书界面**。
    // 原因是这条路漏了：下面全是"去微信读书跳转"的逻辑，`rd_` 书既不在 weread tab 里、
    // 也没有章节槽位，于是被当成"找不到的书"处理，用户看到的就是选书界面。
    //
    // 修法要点（用户第二次反馈后定稿）：
    //   ① 优先走**同页定位**：`readerCommand` 的 `locate(text)`——阅读器不重载、
    //      直接在正文里找到这段原文并滚过去、加一圈高亮。用户点"跳到原文"要的是
    //      "让我看见那句话在哪"，不是"把整本书重新打开一遍"。
    //   ② 定位不到再退回"按章打开"（深链带 `&chapter=`）。
    //   ③ **不要依赖引用里的章号**：教程书的引用是我们自己造的，它**没有** chapterNum，
    //      于是 `Number(undefined) || 0` = 0，深链缺了 `&chapter=`，阅读器只能从头打开——
    //      这正是用户看到的"回到主界面"。
    if (base.indexOf('rd_') === 0 && !fromWebPage) {
      try {
        const r = await chrome.runtime.sendMessage({
          action: 'readerCommand', type: 'locate', bookId: base, text: String(ann.selectedText || ''), anchors: ann.anchors,
        }).catch(() => null)
        postSidebarDebug({
          stage: 'jump-rd', located: !!(r && r.ok && r.found), text: String(ann.selectedText || '').slice(0, 20),
        })
        if (r && r.ok && r.found) return
        if (r && r.reason === 'cancelled') return
        if (r && r.ok && !['no-book', 'wrong-book'].includes(r.reason)) {
          showToast(r.reason === 'ambiguous' ? '原文在书中出现多次，无法确定这条旧引用的位置' : '未找到引用原文，已保留当前阅读位置', true)
          return
        }
      } catch (e) {}
      // 同页定位没成（阅读器没开、或者这段不在这一本里）：退回按章打开
      try {
        await chrome.runtime.sendMessage({
          action: 'openReaderBook',
          base,
          name: ann.bookTitle || '',
          chapter: Number(ann.chapterNum) || 0,
        })
      } catch (e) {
        showToast('打不开阅读器：' + String((e && e.message) || e), true)
      }
      return
    }

    // 网页阅读源（AI-021）：跳转 = 打开标注所在网页并滚动到原文。
    // 目标 URL 带 #coread=<encodeURIComponent(selectedText)>，source-mia.js 加载后定位滚动；
    // 已在同一页则直接发 coread-scroll 消息，不重载。↩ 返回记录原 tab（URL 级恢复）。
    //
    // 旧条件只认 `mia_` 书。网页现在也能绑定到正式书籍（微信读书 / 阅读器），
    // 那些引用同样带着网页 sourceUrl，必须走这条路；`mia_` 仍保留在条件里，
    // 是为了让缺 sourceUrl 的旧网页引用仍能报出"缺少页面地址"，而不是掉进微读跳转。
    if (fromWebPage || base.indexOf('mia_') === 0) {
      const srcUrl = String(ann.sourceUrl || '')
      if (!srcUrl || !ann.selectedText) {
        showToast('该引用缺少页面地址，无法跳转', true)
        return
      }
      const baseUrl = srcUrl.split('#')[0]
      const [cur] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
      const onSamePage = !!(cur && cur.url && cur.url.split('#')[0] === baseUrl)
      if (onSamePage && cur.id) {
        try {
          await chrome.tabs.sendMessage(cur.id, { action: 'coread-scroll', text: ann.selectedText })
        } catch {}
        return
      }
      // 记住当前位置供「↩ 返回」（URL 级）
      if (cur && cur.id && cur.url) {
        jumpBackPos = { url: cur.url, tabId: cur.id, ts: Date.now() }
        await persistJumpBack()
        renderJumpBack()
      }
      const target = baseUrl + '#coread=' + encodeURIComponent(ann.selectedText)
      // 复用同作品的已开 tab（按目录前缀），否则新开 tab（不劫持其他书页面）
      const dirPrefix = new URL(baseUrl).pathname.replace(/[^/]*$/, '')
      const mTabs = await chrome.tabs.query({ url: 'https://www.marxists.org/chinese/*' })
      const mtab = mTabs.find(function (t) {
        try { return t.url && new URL(t.url).pathname.indexOf(dirPrefix) === 0 } catch (e) { return false }
      })
      if (mtab) {
        await chrome.tabs.update(mtab.id, { url: target, active: true })
      } else {
        await chrome.tabs.create({ url: target, active: true })
      }
      return
    }

    // 多 tab 时跳到正确的那一个：优先正打开该书（或处于活动状态）的 weread tab，
    // 其次任意 weread tab，再无则新建。避免跳进多个 tab 里错误的那一个。
    let [tab] = await chrome.tabs.query({ url: `https://weread.qq.com/web/reader/${base}*` })
    if (!tab) [tab] = await chrome.tabs.query({ url: 'https://weread.qq.com/*', active: true, lastFocusedWindow: true })
    if (!tab) [tab] = await chrome.tabs.query({ url: 'https://weread.qq.com/*' })

    // 记住当前位置供「↩ 返回」（AI-006）：向当前阅读 tab 捕获视口顶部可见文本作
    // 锚点 + 原章节整数 id，返回时导航回原章节并精确恢复阅读位置（不只回章节）。
    let anchor = null
    if (tab && tab.id) {
      try {
        anchor = await chrome.tabs.sendMessage(tab.id, { action: 'getReadingAnchor' }, { frameId: 0 }).catch(() => null)
      } catch {}
    }
    const uid = Number(ann.chapterUidInt) || 0
    const currentUid = (anchor && Number(anchor.chapterUidInt)) || 0
    if (tab && tab.url) {
      const isCanvas = !!(anchor && anchor.canvas)
      const crossChapter = isCanvas ? (currentUid > 0 && currentUid !== uid) : undefined
      // AI-012：画布书「确认同章」跳转，WeRead 无任何返回逻辑（用户实测），不提供 ↩；
      // 只有跨章（浏览器 back 可恢复）或章未知（保守提供，跳回走 URL 导航）才记返回状态。
      const sameChapterCanvas = isCanvas && currentUid > 0 && currentUid === uid
      if (sameChapterCanvas) {
        jumpBackPos = null
        try { await clearJumpBack() } catch {}
      } else {
        jumpBackPos = {
          url: tab.url,
          tabId: tab.id || 0,
          bookId: (anchor && anchor.bookId) || bookIdFromReaderUrl(tab.url),
          chapterUidInt: currentUid,
          // 画布书锚点是工具栏/书名垃圾（AI-012），不存——跨章跳回靠浏览器 back 原生恢复
          anchorText: isCanvas ? '' : ((anchor && anchor.anchorText) || ''),
          canvas: isCanvas || undefined,
          crossChapter,
          canvasFrac: (anchor && Number.isFinite(anchor.canvasFrac)) ? anchor.canvasFrac : null,
          ts: Date.now(),
        }
        await persistJumpBack()
      }
      renderJumpBack()
    }

    // 章节定位优先级：chapterUidInt → k-suffix URL（精确，保证章节正确）；
    //   缺失时复用注解 bookId 自身带的 k-suffix——那是注解被捕获那一刻的 reader URL
    //   章节，比 chapterUid 槽位可靠（SPA 章节切换时 URL 槽位/DOM 标题常滞后记错，
    //   例如学做工注解真实槽位 e_0 被记成 e_1，直接 #slot 会跳错章）；
    //   再缺失用 chapterUid 原生 hash 槽位（e_0/t_1）→ #slot；
    //   最后用引用文字在本地正文缓存反查（/find-chapter）→ chapterUid 或 slot。
    //   canvas 书（chapterUidInt + bookmarkRange 齐全）额外带 ?crj=uid:start：page_hook
    //   改写 getProgress 让微信读书自己也定位到引文（尽力辅助，见下）。
    const crjStart = parseInt(String(ann.bookmarkRange || '').split('-')[0], 10)
    const useCrj = uid > 0 && Number.isFinite(crjStart) && crjStart >= 0
    // 微信读书自己的跳转约定（用户实测 + AI-011）：跨章带 k、同章不带 k；它的精确定位是
    // 阅读器内部函数（笔记面板条目点击 = 它自己精确到句），URL 的 k 后缀只是章节导航记账。
    // 所以 canvas 书：同章不导航（当前页点笔记面板定位，避免 reload 打乱阅读位置），
    // 跨章带 k 落章后目标页 content script 点笔记面板条目完成精确到句（不再带 crj——
    // getProgress 改写五轮实测不生效）。
    // canvas 书定位全交给笔记面板（AI-011）：笔记面板点击自己会导航到目标章（跨章自愈），
    // 侧栏导航是多余的、只会造成"reload→getProgress 恢复阅读区→再定位"的两步走。
    // AI-012：captureReadingAnchor 加了共享章节兜底后 currentUid 可能已可靠，但画布书仍
    // 一律 noNav（跨章也交给笔记面板自导航，零 reload）——只在 DOM 书才按「同章 or 未知」
    // 判 noNav、已知跨章走 URL 导航。
    const isCanvasAnchor = !!(anchor && anchor.canvas)
    const sameChapter = useCrj && uid > 0 && (isCanvasAnchor ? true : (currentUid === uid || currentUid === 0))
    let url = `https://weread.qq.com/web/reader/${base}`
    let located = false
    let noNav = false
    if (useCrj && sameChapter) {
      // 同章（canvas）：不改 URL、不导航。写 pendingJump，当前页 content script（onChanged）
      // 点笔记面板条目定位；再 ping 一次兜底 storage 事件漏触发。
      noNav = true
    } else if (useCrj) {
      // 跨章（canvas）：带 k 落到目标章，不带 crj。
      const k = weReadEncode(uid)
      if (k) { url += 'k' + k; located = true }
    } else {
      located = uid > 0
      if (uid > 0) {
        try {
          const k = weReadEncode(uid)
          if (k) { url += 'k' + k } else { located = false }
        } catch { located = false }
      }
      if (!located) {
        // bookId 形如 {base}k{suffix}：后缀就是捕获时的真实章节编码，原样拼回即可，
        // 不需要再 weReadEncode（base 已由 baseBookId 剥离后缀）。
        const m = String(ann.bookId || '').match(/k([0-9a-f]{16,})$/i)
        if (m) { url += 'k' + m[1]; located = true }
      }
      if (!located) {
        const slot = toWereadHashSlot(ann.chapterUid || '')
        if (slot) {
          url += '#' + slot
        } else if (ann.selectedText) {
          try {
            const r = await fetch(`${RECEIVER}/find-chapter?bookId=${encodeURIComponent(ann.bookId)}` +
              `&text=${encodeURIComponent(ann.selectedText.slice(0, 60))}`)
            const j = await r.json()
            if (j && Number(j.chapterUid) > 0) {
              const k = weReadEncode(Number(j.chapterUid))
              if (k) url += 'k' + k
            } else if (j && j.slot) {
              url += '#' + j.slot
            }
          } catch {}
        }
      }
    }

    // 先把待定位的引用原文写进 storage，内容脚本在目标页加载后用它在书页里
    // 滚动高亮（AI-006，恢复跳转后定位引用的句子；storage 交给帧内自行消费）。
    // canvasCrj 跳转标记 canvasScroll：内容脚本用"只滚动不改 DOM"的方式定位（见 content.js
    // findAndHighlight 的 noDom 模式），避免修改隐藏文本层触发微信读书重渲染。
    if (ann.selectedText) {
      try {
        await chrome.storage.local.set({
          pendingJump: {
            bookId: ann.bookId, selectedText: ann.selectedText, ts: Date.now(),
            canvasScroll: useCrj || undefined,
          },
        })
      } catch {}
    }

    console.log(`[CoRead] jumpToAnnotation url=${url} useCrj=${useCrj} noNav=${noNav} sameChapter=${sameChapter}`)
    postSidebarDebug({
      stage: 'jump-decision', url, useCrj, noNav, sameChapter,
      uid, crjStart, currentUid, anchorUid: (anchor && anchor.chapterUidInt) || 0,
      hasAnchor: !!anchor, base,
    })
    if (noNav && tab && tab.id) {
      // 同章（canvas）：不导航。pendingJump 已写入，onChanged 会触发当前页消费；再 ping
      // 一次兜底（content script 挂监听前 storage 变更可能漏事件）。ping 失败（content
      // script 不在）则什么都不做——不倒退：同章不导航本就是最安全的落点。
      try {
        await chrome.tabs.sendMessage(tab.id, { action: 'checkPendingJump' }, { frameId: 0 }).catch(() => {})
        await chrome.tabs.update(tab.id, { active: true })
      } catch {}
    } else if (tab) {
      await chrome.tabs.update(tab.id, { url, active: true })
    } else {
      await chrome.tabs.create({ url, active: true })
    }
  } catch (e) {
    console.warn('[CoRead] jump failed:', e.message)
  }
}

// 返回跳转前的位置（AI-006）
async function jumpBack() {
  try {
    if (!jumpBackPos || !jumpBackPos.url) return
    const isCanvas = !!jumpBackPos.canvas
    // 恢复 URL：有捕获的章节时用 k{encode(uid)} 精确导航回原章节——不依赖微信读书
    // 的进度恢复（同书内跳转时进度已被目标章节覆盖），无章节信息才回退保存的原 URL。
    // 画布书章节在跳转瞬间常捕获为 0（AI-012，URL 无 k 后缀），已由 content.js 用共享
    // 章节兜底；这里若仍为 0 则退回原 URL（可能被微信读书进度带偏，尽力而为）。
    let url = jumpBackPos.url
    const uid = Number(jumpBackPos.chapterUidInt) || 0
    const bookId = jumpBackPos.bookId || bookIdFromReaderUrl(jumpBackPos.url)
    if (uid > 0 && bookId) {
      try {
        const k = weReadEncode(uid)
        if (k) url = `https://weread.qq.com/web/reader/${baseBookId(bookId)}k${k}`
      } catch {}
    }
    // 待恢复目标写进 pendingJump（仅在 URL 导航回退时写）：
    // - DOM 书：锚点文本 + position:'start'，findAndHighlight 按锚点滚动回原阅读位置；
    // - 画布书：canvasScroll + canvasFrac（滚动比例尽力，canvasRestoreLoop 设回 scrollTop）。
    // 画布书不写垃圾锚点（工具栏/书名）——避免 findAndHighlight 把 span 插进隐藏文本层
    // 触发微信读书重渲染、把位置重置回章首（AI-006）。
    // 优先回跳转时那个 tab（tabId），tab 已关则回退任意 weread tab
    let tab = null
    if (jumpBackPos.tabId) {
      try { tab = await chrome.tabs.get(jumpBackPos.tabId) } catch {}
    }
    if (!tab) [tab] = await chrome.tabs.query({ url: 'https://weread.qq.com/*' })
    if (!tab) {
      // 没有可回跳的 tab：DOM 书锚点目标先写入 pendingJump，等下次打开该书时消费
      if (!isCanvas && jumpBackPos.anchorText && bookId) {
        await chrome.storage.local.set({
          pendingJump: { bookId, selectedText: jumpBackPos.anchorText, position: 'start', ts: Date.now() },
        })
      }
      postSidebarDebug({ stage: 'jump-back', action: 'no-tab', isCanvas, uid, hasFrac: jumpBackPos.canvasFrac != null })
      jumpBackPos = null
      await clearJumpBack()
      renderJumpBack()
      return
    }
    // AI-012 画布书跳回（用户实测 WeRead 行为）：
    // - 跨章：WeRead 自身无返回逻辑，但浏览器 back 能原生恢复——直接 history.back() 并信任，
    //   不做二次导航覆盖（上版轮询校验 + URL 兜底会竞态把 back 的效果冲掉）。
    // - 同章/章未知：WeRead 无任何返回逻辑（同章无 back），画布书也无 DOM 滚动容器——
    //   只保证章对（URL 导航），章内位置无法恢复。
    let didBack = false
    if (isCanvas && jumpBackPos.crossChapter && tab.id) {
      try {
        const r = await chrome.tabs.sendMessage(tab.id, { action: 'historyBackToReading', targetUrl: jumpBackPos.url }, { frameId: 0 }).catch(() => null)
        didBack = !!(r && r.ok)
      } catch {}
    }
    if (didBack) {
      // 浏览器 back 已触发，WeRead 原生恢复阅读位置；清掉旧 pendingJump 防被恢复页消费干扰
      try { await chrome.storage.local.remove('pendingJump') } catch {}
    } else {
      // back 守卫拒绝 / 非跨章画布书 / DOM 书 → URL 导航回原章（reload 后由恢复机制定位）
      const ts = Date.now()
      if (!isCanvas && jumpBackPos.anchorText && bookId) {
        await chrome.storage.local.set({
          pendingJump: { bookId, selectedText: jumpBackPos.anchorText, position: 'start', ts },
        })
      } else if (isCanvas && jumpBackPos.canvasFrac != null && bookId) {
        await chrome.storage.local.set({
          pendingJump: { bookId, canvasScroll: true, canvasFrac: jumpBackPos.canvasFrac, ts },
        })
      } else {
        try { await chrome.storage.local.remove('pendingJump') } catch {}
      }
      if (tab) await chrome.tabs.update(tab.id, { url, active: true })
    }
    postSidebarDebug({
      stage: 'jump-back', action: didBack ? 'history-back' : 'navigate',
      isCanvas, uid, crossChapter: jumpBackPos.crossChapter, didBack, url: url.slice(0, 90),
      hasFrac: jumpBackPos.canvasFrac != null,
    })
    jumpBackPos = null
    await clearJumpBack()
    renderJumpBack()
  } catch (e) {
    console.warn('[CoRead] jump back failed:', e.message)
  }
}

function renderJumpBack() {
  const btn = document.getElementById('rc-jump-back-btn')
  if (!btn) return
  btn.style.display = jumpBackPos ? 'inline-block' : 'none'
}

// ── 删除引用 ────────────────────────────────────────────────────────────────
// 从侧栏列表 + chrome.storage.local 移除，并尽力同步删除 receiver 存档 + 书页共读标记。
// 本地列表是 UI 的唯一事实来源：乱码 / 仅存在于 storage 的引用在 annotations.jsonl 里
// 没有对应行，receiver 会返回 deleted:0。若依赖它的确认才移除，这类引用将永远删不掉，
// 所以本地移除不依赖 receiver 结果（receiver 同步是 best-effort）。
// 自绘确认弹窗：扩展页面不能用原生 confirm()（Chrome 压制并恒返回假），
// 这里用侧栏内的 overlay + 确认/取消按钮替代，返回 Promise<boolean>。
/**
 * 自绘确认弹窗：扩展页面不能用原生 confirm()（Chrome 压制并恒返回假），
 * 这里用侧栏内的 overlay + 确认/取消按钮替代，返回 Promise<boolean>。
 *
 * ⚠️ 只有"确定 / 取消"两个答案。曾经为"PDF 记录还是原件"加过第三个按钮，
 * 用户否掉了那个模型（两个界面各自代表一样东西，不该让人在一次删除里选），
 * 于是按钮与 altText 参数一并撤掉——少一个参数、少一种组合，别再加回来。
 */
function showConfirm(title, message, { okOnly = false, okText = '确认删除' } = {}) {
  return new Promise((resolve) => {
    const overlay = document.getElementById('confirm-overlay')
    document.getElementById('confirm-title').textContent = title
    document.getElementById('confirm-msg').textContent = message
    overlay.classList.add('on')
    const okBtn = document.getElementById('confirm-ok-btn')
    const cancelBtn = document.getElementById('confirm-cancel-btn')
    // okOnly（2026-10）：只留一个确定按钮，用于"只告知、不需要用户做选择"的场景
    // （例：本机程序没在运行时按了发送）。此时遮罩点击与 Esc 都按"知道了"处理；
    // 另挂 .notice 走一套"通知型"排版（正文两行、按钮紧凑且绿色，见 sidebar.html）。
    okBtn.textContent = okText
    cancelBtn.hidden = okOnly
    if (okOnly) overlay.classList.add('notice')
    let keyTimer = null   // 下面"延后注册 Enter 监听"用的句柄（见函数末尾那段注释）
    const cleanup = () => {
      if (keyTimer) clearTimeout(keyTimer)  // 若弹窗在监听挂上之前就关了（见下方注册那段）
      overlay.classList.remove('on')
      overlay.classList.remove('notice')   // 通知型的排版不能留给下一次普通确认框
      okBtn.removeEventListener('click', onOk)
      cancelBtn.removeEventListener('click', onCancel)
      overlay.removeEventListener('mousedown', onDown)
      overlay.removeEventListener('mouseup', onUp)
      document.removeEventListener('keydown', onKey)
    }
    const onOk = () => { cleanup(); resolve(true) }
    const onCancel = () => { cleanup(); resolve(false) }
    // 点遮罩＝取消：与 bindMaskClose 同款判定——按和松都落在遮罩上才算，
    // 避免在确认框里按下、拖到遮罩上松开时被误当取消（详情见 bindMaskClose 注释）
    let downOnMask = false
    const onDown = (e) => { downOnMask = e.target === overlay }
    const onUp = (e) => {
      const onMask = downOnMask && e.target === overlay
      downOnMask = false
      if (onMask) { if (okOnly) onOk(); else onCancel() }
    }
    const onKey = (e) => {
      if (e.key === 'Escape') { if (okOnly) onOk(); else onCancel() }
      else if (e.key === 'Enter') onOk()
    }
    okBtn.addEventListener('click', onOk)
    cancelBtn.addEventListener('click', onCancel)
    overlay.addEventListener('mousedown', onDown)
    overlay.addEventListener('mouseup', onUp)
    // Esc / Enter 的全局监听**延到下一个事件循环**再挂（2026-10 修一个真 bug）：
    // 弹窗有可能正是被一次"回车"打开的（本机程序没在运行时按回车发送），而**同一次
    // keydown 还会继续冒泡到 document** —— 监听若当场挂上，这个回车会立刻命中 onKey
    // → onOk，弹窗开了又瞬间关掉，用户完全看不见（实机现象：按回车毫无反应，
    // 只有点发送按钮才弹得出来）。
    keyTimer = setTimeout(() => document.addEventListener('keydown', onKey), 0)
    if (!okOnly) cancelBtn.focus()  // 默认聚焦「取消」，防止误触回车直接删除
  })
}

// 发送失败提示（2026-10）：本机程序没在运行（或发送途中断开）时告知用户。
// 为什么用自绘弹窗而不是原生 alert()：扩展页面里原生对话框被 Chrome 压制
//   （见 showConfirm 上方的注释），而且自绘的与侧栏视觉一致。
// 为什么不 await：不必等用户点掉弹窗才结束 submit()，调用即返回。
function showSendFailedNotice(message) {
  return showConfirm('无法发送', message, { okOnly: true, okText: '知道了' })
}

// 自绘输入弹窗（2026-11：自由对话重命名）。与 showConfirm 同款 overlay，返回
// Promise<string|null>（取消/关闭返回 null）。不用原生 prompt()——扩展页面里 Chrome 压制它。
function showPrompt({ title, message = '', value = '', placeholder = '', maxLength = 40 }) {
  return new Promise((resolve) => {
    const overlay = document.getElementById('prompt-overlay')
    const input = document.getElementById('prompt-input')
    if (!overlay || !input) { resolve(null); return }
    document.getElementById('prompt-title').textContent = title
    const msgEl = document.getElementById('prompt-msg')
    msgEl.textContent = message
    msgEl.hidden = !message
    input.value = value
    input.placeholder = placeholder
    input.maxLength = maxLength
    overlay.classList.add('on')
    const okBtn = document.getElementById('prompt-ok-btn')
    const cancelBtn = document.getElementById('prompt-cancel-btn')
    const cleanup = () => {
      overlay.classList.remove('on')
      okBtn.removeEventListener('click', onOk)
      cancelBtn.removeEventListener('click', onCancel)
      input.removeEventListener('keydown', onKey)
      overlay.removeEventListener('mousedown', onDown)
      overlay.removeEventListener('mouseup', onUp)
    }
    const onOk = () => { const v = input.value; cleanup(); resolve(v) }
    const onCancel = () => { cleanup(); resolve(null) }
    const onKey = (e) => {
      // 输入框里的 Enter 提交、Escape 取消；stopPropagation 防止冒泡触发全局快捷键
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); e.stopPropagation(); onOk() }
      else if (e.key === 'Escape') { e.stopPropagation(); onCancel() }
    }
    let downOnMask = false
    const onDown = (e) => { downOnMask = e.target === overlay }
    const onUp = (e) => {
      const onMask = downOnMask && e.target === overlay
      downOnMask = false
      if (onMask) onCancel()
    }
    okBtn.addEventListener('click', onOk)
    cancelBtn.addEventListener('click', onCancel)
    input.addEventListener('keydown', onKey)
    overlay.addEventListener('mousedown', onDown)
    overlay.addEventListener('mouseup', onUp)
    setTimeout(() => { input.focus(); input.select() }, 30)
  })
}

async function deleteRef(ann) {
  if (!ann?.bookId || !ann?.selectedText) return false
  const ok = await showConfirm('删除这条引用？', '删除后书页中的共读标记也会移除。')
  if (!ok) return false

  // 先从本地移除匹配项（AI-007：按 bookmarkId/章节位置精确匹配，避免同文本连坐删除）。
  // removeAnns 统一处理"移除的是当前选中引用 → 一并清空选中态"（AI-018）
  removeAnns(a => refMatches(a, ann))
  saveState()
  renderRefUI()
  renderDrawer()  // 若抽屉开着，刷新列表让删除项消失

  // 尽力同步删除 receiver 的 annotations.jsonl 存档（失败不影响本地移除）。
  // 带上 bookmarkId/章节位置让 receiver 走精确匹配，同文本的其他引用不被误删（AI-007）。
  try {
    const r = await fetch(`${RECEIVER}/annotation-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bookId: ann.bookId, selectedText: ann.selectedText, chapter: ann.chapter || '',
        bookmarkId: ann.bookmarkId || '', chapterUidInt: ann.chapterUidInt || 0,
        bookmarkRange: ann.bookmarkRange || '',
      }),
    })
    const j = await r.json()
    if (!j || !j.deleted) console.warn('[CoRead] delete: no archived record to remove', j)
  } catch (e) {
    console.warn('[CoRead] delete receiver sync failed:', e.message)
  }
  // 通知 content script 刷新共读标记（删掉的段落不再高亮）。
  // 必须在 receiver 删除完成之后发，否则重新拉取的 /annotations 仍含已删引用，
  // 绿色共读标记会被重新画回来（删了又出现）。
  try { chrome.runtime.sendMessage({ action: 'refreshCoReadMarks' }) } catch {}

  /**
   * 同一件事也要告诉**阅读器**（2026-11）：它在书页上画的"已引用"绿线（rd-ref）
   * 同样以这份存档为准，而删除不一定经过译文面板——引用卡、抽屉里都能删。
   * 不通知的话，用户会看到"侧栏里已经删了，书页上还留着一道线"，要等下一次
   * refreshRefs（切回标签页 / 打开译文面板）才消失。
   *
   * 带上 bookId：侧栏存着所有书的引用，不带的话在 A 书删一条会把 B 书阅读器里
   * 同文的标记一起抹掉（同文不同书，肉眼几乎发现不了）。
   */
  try {
    chrome.runtime.sendMessage({
      action: 'readerCommand', type: 'forgetRef',
      text: ann.selectedText, bookId: ann.bookId,
    })
  } catch {}

  // 若是微信读书划线同步来的引用，同步删除微信读书里的划线。
  // 有持久化 bookmarkId 就直传（content script 直接可用，绕开内存映射/frame 差异）；
  // 没有则传章节+range，由 content script 按映射/构造/bookmarklist 兜底解析。
  if (ann.bookmarkId || (ann.bookmarkRange && Number(ann.chapterUidInt) > 0)) {
    try {
      const [tab] = await chrome.tabs.query({ url: 'https://weread.qq.com/*' })
      if (tab?.id) {
        await chrome.tabs.sendMessage(tab.id, {
          action: 'removeWeReadUnderline', bookId: ann.bookId,
          chapterUidInt: ann.chapterUidInt || 0, range: ann.bookmarkRange || '',
          bookmarkId: ann.bookmarkId || '',
        }, { frameId: 0 }).catch(() => {})
      }
    } catch {}
  }
  // 返回"确实删了"：调用方（译文面板的动作条）据此决定要不要提示成功、
  // 要不要把下划线抹掉。用户取消 / 参数不全都走上面的 false，不能当成删了。
  return true
}

// ── 未回复提问的恢复轮询 ──────────────────────────────────────────────
// loadHistory 末尾发现最新提问无回复时开启：每 2s 重拉一次 /history（loadHistory
// 幂等，只补增量渲染）。目的：覆盖"回复恰在 loadHistory 抓取与 SSE 注册之间落库"
// 的漏网窗口——那次回复既不在历史快照里、SSE 新连接（lastId=0）也不回放，不轮询
// 就只能等下次重载才看到答案。回复落库（下一次扫描不再是 pending）即停。
function scheduleRecoverPoll() {
  clearTimeout(_recoverTimer)
  if (_recoverTicks >= RECOVER_MAX_TICKS) return
  _recoverTimer = setTimeout(async () => {
    _recoverTicks++
    await loadHistory()  // loadHistory 尾部会再次调用本函数决定续期或停止
  }, 2000)
}
function stopRecoverPoll() {
  clearTimeout(_recoverTimer)
  _recoverTicks = 0
  _recoverTs = 0
}

// 完整 assistant 记录的直接渲染（历史增量 / 轮询补渲染专用）。与 addBubble 的
// 区别：绝不触碰正在进行的实时流气泡（_streamEl）与实时提交队列（_pendingRefs）——
// 历史增量渲染可能发生在实时流中间（未回复提问的恢复轮询期间 AI 正在流式输出），
// 若走 addBubble / _renderRefReply 会把历史里较早的回复错补到当前流式气泡上、
// 或把实时队列里新提问的配对条目错误消费掉。引用条配对只接受本趟历史遍历内部
// 的局部条目（histRef），绝不从全局队列取。指纹与实时流收尾渲染互斥。
// 失败回复的快捷重试：服务端重新处理原问题，不依赖当前输入框和引用选择。
function addRetryButton(el, replyId) {
  if (!el || !replyId) return
  const button = document.createElement('button')
  button.className = 'retry-answer'
  button.textContent = '重试'
  button.addEventListener('click', async () => {
    if (isAnswerInFlight()) { button.title = '请等待当前回答结束后重试'; return }
    button.disabled = true
    button.textContent = '正在重试…'
    try {
      const response = await fetch(RECEIVER + '/chat-retry', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ replyId }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || '重试未提交，请稍后再试')
      // 重试 = **替换**这一轮的失败显示，不是再排一条：服务端在 /chat-retry 里已经删掉
      // 旧的失败记录（见 chat-store 的 retryFailedReply），这边同步把屏幕上的旧 ⚠️ 气泡撤掉。
      // 放在所有后续状态更新之前：服务端已经接受了重试，就不能因为后面某步出错让旧失败
      // 气泡留到新回答旁边。之后无论来的是正常回答还是一条新的失败提示，都只有一条结果。
      el.remove()
      _pendingRefs.push({ ref: result.ref || parseRefFromContent(result.content) || null })
      globalThis.CoreadReplyComments?.importHistory?.([{ ...result, role: 'user', pending: true }])
      startWaiting(null, result.bookKey, result.content)
      _awaitTs = result.timestamp
      _recoverAnswerSeen = false
      showThinking(result.bookKey)
      button.textContent = '已提交重试'
    } catch (e) {
      button.disabled = false
      button.textContent = '重试'
      button.title = e.message
    }
  })
  ;(el.querySelector('.bubble') || el).appendChild(button)
}

/** PDF 的结果由原文阅读器接收与恢复；侧栏只负责提交任务。 */
function readingBelongsInReader(bookId, reading) {
  return String(baseBookId(bookId) || '').startsWith('rd_')
}

function renderReadingCard(messageId, bookId, reading, content, live = false) {
  if (reading?.scope !== '整个视频') hideThinking()
  if (messageId) _seenReplyIds.add(Number(messageId))
  // 视频结果只在用户点提示或列表时打开，这里只更新视频列表。
  if (live && messageId && reading && reading.scope === '整个视频') {
    // 让「视频」页签的列表把这一份排进去：缓存作废；人正停在视频页签就当场重拉
    _videoHistory = null
    if (_nbTab === 'video') refreshVideoHistory()
    return
  }
  // PDF 阅读器自己接收完成事件；网页来源沿已有的同页展示通道交还。
  if (live && reading.scope === 'onward' && !String(baseBookId(bookId) || '').startsWith('rd_')) {
    Promise.resolve(chrome.runtime.sendMessage({ action: 'openGuidedReadingInPlace', messageId, bookId,
      handoff: { content, resume: reading.resume, mapping: reading.handoff } })).catch(() => {})
  }
}

function removeFailedRepliesFor(replyTo) {
  if (!replyTo) return
  const msgs = document.getElementById('msgs')
  if (!msgs || typeof msgs.querySelectorAll !== 'function') return
  for (const el of msgs.querySelectorAll('.msg-assistant[data-failed-reply]')) {
    if (el.dataset.replyTo === String(replyTo)) el.remove()
  }
}
function renderCompleteAssistant(content, bookId, histRef, sources, retryReplyId, messageId, guidedReading, replyTo) {
  if (guidedReading && messageId && !retryReplyId) { renderReadingCard(messageId, bookId, guidedReading, content); return }
  const fp = String(content || '').slice(0, 200)
  if (messageId ? _seenReplyIds.has(Number(messageId)) : (!retryReplyId && _seenFingerprints.has(fp))) return  // 失败按消息身份去重，不能吞掉其他轮的同文错误
  _seenFingerprints.add(fp)
  if (_seenFingerprints.size > 200) _seenFingerprints.clear()
  if (histRef && !retryReplyId) {
    _renderEntry({ ref: histRef }, content, sources, bookId, messageId)  // 本趟局部配对：历史里的引用回复带引用条
    return
  }
  hideThinking()
  const msgs = document.getElementById('msgs')
  const el = document.createElement('div')
  el.className = 'msg-assistant'
  if (retryReplyId) {
    el.dataset.failedReply = '1'
    if (replyTo) el.dataset.replyTo = String(replyTo)
  } else if (replyTo) {
    removeFailedRepliesFor(replyTo)
  }
  if (bookId) el.dataset.book = baseBookId(bookId)
  if (messageId != null) el.dataset.messageId = String(messageId)
  el.innerHTML = mdBubble(content, sources)
  rememberReplyIdentity(el, messageId)
  msgs.appendChild(el)
  addRetryButton(el, retryReplyId)
  if (!retryReplyId) ensureReplySpeakButton(el)
  msgsRecord('assistant:complete', el, { via: histRef ? 'hist' : 'direct' })
  dropIntroIfReal(el)   // 历史/轮询补渲染出第一条回复 → 开场卡该摘了（限当前上下文）
  applyBookFilter()
  maybeAutoScroll(msgs)
}

/**
 * 按落库消息编号（messages.id）把历史补拉进来的气泡排回真实对话顺序。
 *
 * 不能只筛有 messageId 的节点排序后 append：本地刚发出的提问在 POST /chat 回执
 * 到达前没有编号；只重排有编号的节点会把无编号的本地气泡留在最前面，而其余气泡
 * 被 append 到它后面——对话中途任何一次 loadHistory（阅读器推书 / 恢复轮询）之后，
 * 用户刚问的话就从回答旁跳到消息区顶部，看起来就是“提问气泡不见了”
 *（2026-12-24 实测：8 条本地提问全部跑到最前面）。
 *
 * 规则：有编号的按编号升序；无编号的（思考中、流式回答、回执未到的本地提问）
 * 留在它原来的前一条有编号消息之后——它们只属于当前最新一轮。
 */
function orderHistoryNodes() {
  const msgs = document.getElementById('msgs')
  if (!msgs) return
  const persisted = []
  const trailing = new Map()   // 锚点（前一条有编号的消息 id，0 = 最前）→ 跟在它后面的无编号节点
  let anchor = 0
  for (const el of [...msgs.children]) {
    const id = Number(el.dataset && el.dataset.messageId) || 0
    if (id > 0) { persisted.push(el); anchor = id }
    else {
      if (!trailing.has(anchor)) trailing.set(anchor, [])
      trailing.get(anchor).push(el)
    }
  }
  if (!persisted.length) return
  persisted.sort((a, b) => Number(a.dataset.messageId) - Number(b.dataset.messageId))
  const ordered = [...(trailing.get(0) || [])]
  for (const el of persisted) {
    ordered.push(el)
    const attached = trailing.get(Number(el.dataset.messageId))
    if (attached) { ordered.push(...attached); trailing.delete(Number(el.dataset.messageId)) }
  }
  // 兜底：锚点 id 找不到对应节点（已被删除/没渲染）时别把无编号节点丢掉
  for (const rest of trailing.values()) ordered.push(...rest)
  for (const el of ordered) msgs.appendChild(el)
}

async function loadHistory(opts) {
  /**
   * 按书补拉（opts.book）：这一趟只要这一本书的历史。
   * 启动链里 `.then(loadHistory)` 会把上一步的返回值当参数传进来（loadState 返回
   * undefined），所以先认形状再取值——别把任意对象都当成 opts。
   * 为什么需要它：见 maybeLoadBookHistory 的注释（首屏 500 条窗口会把旧书挤出去）。
   */
  const scopedBook = (opts && typeof opts === 'object' && typeof opts.book === 'string') ? opts.book : ''
  // 遍历结束时若 pendingUser 仍非空 = 最新一条提问还没有回复落库（AI 仍在回复中，
  // 或回复恰在「loadHistory 抓取」与「SSE 注册」之间落库、本趟没抓到）——据此恢复
  // "思考中"状态并挂轮询补渲染（见函数尾部）。
  // 标志先置：本趟（含失败那趟）跑完，开场卡才有资格出现（见 _histLoaded 的注释）。
  _histLoaded = true
  let pendingUser = null
  let loadFailed = false  // /history 抓取失败（接收端暂不可用）：轮询不能停，等恢复
  try {
    // 单本补拉只取这一本（receiver 侧不截全局窗口，见 receiver/index.js 的 /history）
    if (window.CoreadReplyComments?.ready) await window.CoreadReplyComments.ready
    let url = scopedBook
      ? `${RECEIVER}/history?book=${encodeURIComponent(scopedBook)}`
      : `${RECEIVER}/history`
    const replySources = window.CoreadReplyComments?.sourceIds?.() || []
    if (replySources.length) url += (url.includes('?') ? '&' : '?') + 'replySources=' + replySources.join(',')
    const items = await fetch(url).then(r => r.json())
    window.CoreadReplyComments?.importHistory?.(items)
    // 引用列表已由 loadState() 从本地恢复；这里把历史里尚未加入的标注补进来
    // （例如侧栏关闭期间新增的标注）。addRecentAnn 内部按 bookId+selectedText 去重，
    // 已存在的引用不会重排/重新编号，select:false 也不会覆盖恢复的选中状态。
    // 本函数幂等：_histKeys 记录已渲染条目，重复执行（恢复轮询）只补渲染增量。
    let histBook = ''  // AI-001：历史游走中当前的书上下文，assistant 回复继承
    let histPendingRef = null  // 本趟局部单槽配对（[引用] 提问 → 本趟内到达的回复）
    for (const d of items) {
      if (d.readingTask) { if (d.bookId || d.bookKey) histBook = baseBookId(d.bookId || d.bookKey); continue }
      if (d.role === 'graph-hit') continue  // AI-020：会意图命中事件不渲染为消息
      if (d.role === 'annotation') {
        if (d.bookId) histBook = baseBookId(d.bookId)
        // AI-010：标注一律是"引用"（设为引用 / 划线同步），不触发讨论也不产生消息气泡，
        // 历史回放只把它们并入引用列表（addRecentAnn）+ 参与对账清理（histAnnKeys）。
        // 已在本地的引用不重复添加；侧栏关闭期间新增的标注补进来
        // （select:false 避免覆盖恢复的选中/取消选中状态）
        const exists = RECENT_ANNS.some(a => sameRef(a, d))
        if (!exists) {
          addRecentAnn({ bookId: d.bookId, bookTitle: d.bookTitle, chapter: d.chapter,
            chapterUid: d.chapterUid, chapterUidInt: d.chapterUidInt || 0,
            bookmarkRange: d.bookmarkRange || '', bookmarkId: d.bookmarkId || '',
            sourceUrl: d.sourceUrl || '',
            // 译文（2026-11）：面板重开/本地引用被对账清理后靠这趟重建，
            // 漏掉它就是"重开一次译文变回原文"
            ...(d.translation ? { translation: d.translation } : {}),
            selectedText: d.selectedText }, { select: false })
        }
      }
      else if (d.role === 'user') {
        // 旧书籍消息有时只保存会话归属 `bookKey`，没有重复保存 `bookId`。
        // 这里必须用同一条消息的 bookKey 给用户气泡打书标记，否则气泡虽然创建了，
        // applyBookFilter 会把它当成无归属消息隐藏，历史里就只剩回答气泡。
        const userBook = d.bookId || (d.bookKey && d.bookKey !== '_common' ? d.bookKey : histBook)
        if (userBook) histBook = baseBookId(userBook)
        // 幂等：已渲染过的提问（本会话发送/上一趟已渲染）直接跳过，不重复渲染。
        // 提问气泡元素要留着：等在回答的那条提问，恢复「停止」按钮时得知道删哪颗气泡。
        let userEl = null
        const key = msgHistKey('user', d._ts, d.content)
        if (!_histKeys.has(key)) {
          _histKeys.add(key)
          // 无 bookId 的旧自由消息：沿用当前书上下文做最佳归属（AI-001），
          // 不切断书签链——它是在该书讨论期间发出的
          // 文本走 quotedQuestionText：弹窗来的提问引用在 selectedText 字段里，
          // 不拼回来气泡就只剩提问、横幅不见了（2026-11）
          userEl = addBubble('user', quotedQuestionText(d), null, null, userBook, null, d.id)
          window.CoreadReplyComments?.attachToQuestion?.(userEl, d.replyAnnotations || [])
        }
        // 在途提问（receiver 标了 pending = 回复还没落库，agent 还在回答）。
        // 2026-11 用户报的 bug：这种提问原先被 receiver 整个滤掉，于是"思考中关掉面板、
        // 再打开"时提问气泡与思考气泡双双不见。标记照旧记在 pendingUser 上，供本函数
        // 尾部恢复思考气泡 + 「停止」按钮（见那里的注释）。
        pendingUser = { bookId: userBook, content: d.content, el: userEl, ts: Number(d._ts) || 0, inFlight: !!d.pending }
        // 在途提问 = **本轮回答还没开始渲染**：历史里排在它之前的那些回复属于更早的回合，
        // 不能拿它们当"本轮答案已在屏上"（渲染历史回复会经 hideThinking 把这个标志置真，
        // 不重置的话重开面板时思考气泡又被吞掉——正是这一条让本测试第一版红过）。
        // 有实时流气泡时不重置：那才是真的"本轮答案正在打字"，此时不许再弹思考气泡。
        if (d.pending && !_streamEl) _recoverAnswerSeen = false
        // 本趟局部配对（histPendingRef，单槽、仅 [引用] 提问）：它的回复在本趟
        // 遍历里到达时带引用条渲染。绝不入 _pendingRefs（实时提交队列）——
        // 历史里"永远没被回复"的旧提问（如被截断/agent 漏答）若占着实时队位，
        // 会劫持之后实时到达的回复（把新回复渲染成旧书的引用气泡，按书过滤后
        // 直接消失；自由模式提问的回复就是这么丢的）。
        if (userEl) {
          const ref = parseRefFromContent(d.content)
          if (ref) {
            histPendingRef = ref
            if (d.bookId) histPendingRef.bookId = d.bookId
          }
        }
      }
      else if (d.role === 'assistant') {
        // 重试沿用原提问：旧失败回复不代表这次已经答完。
        if (!(d.failed && pendingUser?.inFlight)) pendingUser = null
        const key = msgHistKey('assistant', d._ts, d.content, d.id)
        if (_histKeys.has(key)) continue
        _histKeys.add(key)
        // 归属（2026-10-02）：优先用回复自带的 bookKey（receiver 按库里 conv 打标）——
        // 旧数据 / 哨兵上下文（_common）才退回"最近前序提问的书"（histBook）。
        // 不加这条会把跨书回复算到当前书上：2026-09-28 重放的 74 条《静静的顿河》回复
        // 因此堆在《大国大城》末尾（那段时间没有 user 消息，histBook 停在大国大城）。
        const replyBook = (d.bookKey && d.bookKey !== '_common') ? baseBookId(d.bookKey) : histBook
        // 走 renderCompleteAssistant：历史渲染不碰实时流气泡与实时队列（见上），
        // 引用条配对只用本趟局部 histPendingRef；指纹与实时流收尾渲染互斥
        renderCompleteAssistant(d.content, replyBook, d.replyRef || histPendingRef, d.sources, d.retryReplyId, d.id, d.guidedReading, d.replyTo)
        histPendingRef = null
      }
    }
    // 历史可能先回全局窗口、再按书补拉。补拉不能只 append，否则较新的消息会被插到旧段落前后错位。
    // SQLite 的自增 id 是消息到达顺序，按它重排当前容器可恢复真实对话顺序。
    // 无编号的节点（本地刚发的提问、流式回答）必须留在原位，见 orderHistoryNodes。
    orderHistoryNodes()
    // 对账清理：划线同步来的引用（带 bookmarkRange）必然存在于 annotations.jsonl，
    // 会在 /history 里返回。若微信读书里删了划线（可能发生在侧栏关闭期间），对应标注
    // 已从存档移除、/history 不再返回，这里把本地列表里的幽灵引用清掉，避免重开侧栏又冒出来。
    // AI-018：走 removeAnns——被清掉的若是当前选中引用，一并清空选中态（此前只 splice，
    // 恢复的选中引用被清理后卡片仍显示陈旧内容直到下次重开）。
    // ⚠️ 单本补拉（scopedBook）**不能**做这件事：它只带回这一本书的标注，拿它当全集
    // 会把别的书的引用全当幽灵删掉。全局那趟永远带回全部标注，所以对账只在那边跑。
    if (!scopedBook) {
      const histAnnKeys = new Set()
      for (const d of items) {
        if (d.role === 'annotation') {
          histAnnKeys.add(baseBookId(d.bookId) + '::' + String(d.selectedText || '').replace(/\s+/g, ''))
        }
      }
      removeAnns(a => {
        if (!a.bookmarkRange) return false  // 手动弹窗引用不在这套数据里，不误删
        const key = baseBookId(a.bookId) + '::' + String(a.selectedText || '').replace(/\s+/g, '')
        return !histAnnKeys.has(key)
      })
    }
    // 首次启动（本地从未保存选中状态）：默认选中最新的一条标注，但**只限当前这本书**。
    // 这里原来直接取 RECENT_ANNS[0]（全库最新）——刚导入并打开一本新书时，历史回放会把
    // 上一本书的引用自动选成新书的"当前引用"（用户实报）。
    const fallbackBase = effectiveBookBase()
    if (!_selectionStateRestored && !selectedAnn && fallbackBase) {
      const first = RECENT_ANNS.find(a => baseBookId(a.bookId) === fallbackBase)
      if (first) {
        selectedAnn = first
        saveState()
      }
    }
  } catch { loadFailed = true }
  // 划线共读"设为当前引用"：无论 /history 是否成功都尝试应用待选引用。
  // 引用列表已由 loadState() 从本地恢复，待选引用若就在本地引用里可直接选中；
  // /history 失败（receiver 未启动）或标注尚未入库时保留待选标记，下次加载再试。
  applyPendingSelect()
  // 恢复的引用列表可能没有触发 addRecentAnn 的渲染，这里统一刷新一次
  renderRefUI()
  // AI-011：/history 刷新了 RECENT_ANNS 后，若引用抽屉已开着（划线内容搜索可能
  // 在面板加载期间由实时消息提前打开），重渲染一次让搜索结果显示最新数据
  renderDrawer()

  // ── 未回复提问的恢复（面板在 AI 回复期间被关闭再打开）────────────────
  // 历史里最新一条是提问且无回复落库：恢复"思考中"气泡 + 挂恢复轮询，
  // 补渲染间隙里落库的回复。该提问的实时回复到达时按既有流程渲染（流式分片
  // 直接建气泡、最终记录走收尾分支；无配对条目时渲染普通气泡，绝不会因本趟
  // 历史没有入队而丢回复）；回复落库 / 回复已实时渲染后轮询即停。
  //
  // 2026-11 补齐两件事（用户报"思考中关掉面板、再打开两颗气泡都不见了"）：
  //   ① 在途提问现在由 receiver 回放（带 pending 标记），所以这里真的会走到
  //      "有提问没回复"这一支——此前 receiver 把 pending 行滤掉了，这一支只在
  //      "提问存在但回复永远不来"的罕见情况下才触发；
  //   ② 除了思考气泡，把「停止」按钮一起恢复：重开后状态与关掉前一致，这条还在
  //      生成的回答能直接停掉（原先只有一颗思考气泡、按钮却是「发送」，自相矛盾）。
  // 单本补拉不参与"在途提问恢复"：那套轮询与按钮态只属于首屏那一趟，
  // 在这里跑会把旧书里一条早已答完的提问当成"在途"、弹出思考气泡并挂上轮询。
  // 拉成功才记账；失败留在账外，下次切上下文会重试。
  if (scopedBook) {
    if (!loadFailed) _bookHistLoaded.add(scopedBook)
  } else if (loadFailed) {
    // 抓取失败：接收端暂不可用，回答无法送达，保住轮询等它恢复
    scheduleRecoverPoll()
  } else if (pendingUser) {
    // 轮询预算按**这一条提问**算（用落库时间戳当身份证）：换了新一轮提问就把预算重置，
    // 否则上一轮攒满的趟数会让新一轮刚开就"放弃"。
    if (pendingUser.ts && pendingUser.ts !== _recoverTs) { _recoverTicks = 0; _recoverTs = pendingUser.ts }
    if (_recoverTicks >= RECOVER_MAX_TICKS) {
      // 轮询预算（≈2 分钟）用尽还是没等到回答：撤掉思考气泡并说清原因。
      // 不撤的话这颗气泡会一直转下去——本机服务没跑、模型不可用、agent 被强杀
      // 都会落在这一支（回复真到了仍会正常渲染，只是不再占着一颗转圈的球）。
      // 提示只在"库说这条还在处理中"时给：那种情况"一直没等到"的判断才站得住。
      if (thinkingEl) {
        hideThinking()
        finishWaiting()   // 放弃等待 = 这一轮到此为止，按钮回「发送」（答案真到了仍会渲染）
        if (pendingUser.inFlight) {
          showToast('这条提问一直没等到回答：CoRead 本机服务或模型可能没在运行。回答到达时会自动显示。', true)
        }
      }
    } else {
      // 只有当思考气泡已被清掉、且本会话还没有回复开始渲染时才恢复它——
      // 回复已在流式渲染中（气泡正打字）时不再弹一个"思考中"在它后面
      if (!thinkingEl && !_recoverAnswerSeen) {
        showThinking(pendingUser.bookId)
        // 提问正文（剥掉 [引用] 头与 > 原文行）做停止收尾的"原文回填"，
        // 否则库里那串前缀会被灌进输入框
        window.CoreadReplyComments?.prepareStop?.(pendingUser.content, questionTextFrom(pendingUser.content))
        startWaiting(pendingUser.el || _awaitUserEl, pendingUser.bookId, questionTextFrom(pendingUser.content))
        // startWaiting 会把 _awaitTs 清 0（实时那条要等 POST /chat 的响应才填），
        // 但恢复的这条**现在就知道** ts：它是"哪一轮"的身份证，停止请求与
        // message-stopped 事件的配对都用它，不补上的话停止会以 ts=0 收尾
        //（气泡删了、历史 key 却登记错，面板重开时这条提问又会从历史里长回来）。
        _awaitTs = pendingUser.ts || 0
      }
      scheduleRecoverPoll()
    }
  } else {
    stopRecoverPoll()
    // 没有"在途提问"了 = 这一轮结束了（答案已落库并被本趟历史渲染，或提问已被停掉）。
    // 面板在回答期间关掉再打开时，答案是从历史补渲染的、不走 SSE 的最终记录分支，
    // 所以按钮要靠这里复位——不然「停止」会一直挂着（2026-11 与按钮态解耦一起补的）。
    finishWaiting()
  }
  // 最后一步：这场对话一条内容都没有 → 落开场卡（有内容则它已经被 addBubble /
  // renderCompleteAssistant 摘掉了，这里再兜一次）。放在函数尾部是因为卡上的引文
  // 要等本趟回放把 RECENT_ANNS 补齐、把"最新一条划线"选出来才算得准。
  syncIntro()
  if (scopedBook) {
    // 补拉回来的气泡按当前书过滤，并停在最新一条（打开一本书的默认位置）
    applyBookFilter()
    if (effectiveBookBase() === scopedBook) scrollMsgsToBottom()
  } else {
    // 首屏那趟跑完，才谈得上"当前这本书在不在窗口里"——不在就按书补拉。
    // 旧书（以及被窗口切掉一半的书）就是靠这一步把记录拿回来的。
    maybeLoadBookHistory()
  }
}

/**
 * 当前这本书的完整历史还没拿到 → 按书补拉一趟。
 *
 * ── 为什么需要（2026-10-25 实测）─────────────────────────────────────────────
 * 首屏 /history 只回**全库最近 500 条**（见 receiver/index.js 的 HISTORY_RECENT_LIMIT）。
 * 这个窗口会随新消息往前滑：10/17–10/25 八天新增 500 条后，9 月的两本书（214 / 107 条）
 * 整本滑出窗口。侧栏拿到后按书过滤，一条不剩 → 画开场卡，用户看到的是"记录全没了"，
 * 而库里 1623 条一条没少。
 *
 * ── 怎么补 ────────────────────────────────────────────────────────────────
 * 点开一本书（上下文切换）时向 receiver 要 `?book=<base>`，只取这一本、不截全局窗口。
 * `_bookHistLoaded` 记住拉过的书，切来切去不重复请求；`_bookHistLoading` 防并发重复。
 * 只在首屏历史回放完成（_histLoaded）之后才允许——否则会在启动早期抢跑，
 * 与首屏那趟撞车。
 */
function maybeLoadBookHistory() {
  const base = effectiveBookBase()
  if (!base || !_histLoaded || isIncognitoFreeKey(base)) return
  if (_bookHistLoaded.has(base) || _bookHistLoading === base) return
  _bookHistLoading = base
  loadHistory({ book: base })
    .catch(() => {})   // 失败已由 loadHistory 内部置 loadFailed；这里只负责复位 loading
    .finally(() => { if (_bookHistLoading === base) _bookHistLoading = '' })
}

/**
 * 一条历史提问的正文：剥掉 `[引用]《书名》章节` 头与 `> "原文"` 行。
 *
 * 为什么要它：库里 user 消息的 content 对引用提问是带前缀的（`[引用]…\n> "…"\n\n提问`），
 * 而「停止」收尾会把 `_awaitContent` **覆盖**回输入框。直接拿 content 回填的话，
 * 用户会看到 `[引用]《大国大城》\n> "划线原文"` 被灌进输入框里。
 */
function questionTextFrom(content) {
  const body = String(content || '').split('\n')
    .map((l) => l.trim())
    .filter((t) => t && !t.startsWith('>') && !t.startsWith('[引用]'))
  return body.join('\n').trim() || String(content || '').trim()
}

// ── 提问位置浮窗（AI-005）───────────────────────────────────────────────────
// 仿 DeepSeek 网页版：右侧小浮窗列出本会话里的提问，点击条目直接滚动到对应
// 消息并高亮，不用在长聊天记录里翻找。
const jumpFab = document.getElementById('jump-fab')
const jumpListEl = document.getElementById('jump-list')
let _jumpTargets = []  // 与浮窗列表条目一一对应的用户消息元素
let _jumpBarWinStart = 0  // AI-015：折叠横杠窗口在 _jumpTargets 里的起始序号（= 面板列表视口顶部）

// 提取一条用户消息的提问摘要：跳过引用行（> 开头）和 [引用] 头部，取首行正文
function questionSnippet(el) {
  const bubble = el.querySelector('.bubble')
  if (!bubble) return ''
  // 带引用的提问：正文在 .uq-body，横幅 .uq-quote 也在 textContent 里且不以 `>` 开头
  //（渲染后前缀已变成横幅），不先把正文挑出来，浮窗列表会把引用原文当成提问摘要
  const bodyEl = bubble.querySelector('.uq-body')
  if (bodyEl) {
    for (const l of String(bodyEl.textContent || '').split('\n')) {
      const t = l.trim()
      if (t) return t
    }
    return ''
  }
  const lines = String(bubble.textContent || '').split('\n')
  for (const l of lines) {
    const t = l.trim()
    if (t && !t.startsWith('>') && !t.startsWith('[引用]')) return t
  }
  return (lines[0] || '').trim()
}

// 收集当前可见区（按书过滤后）的用户提问消息
function collectQuestions() {
  const out = []
  for (const el of nodesInContext()) {   // 归属 + 可见性由入口统一处理（提问浮窗只列本会话）
    if (!el.classList.contains('msg-user')) continue
    out.push(el)
  }
  return out
}

// 折叠态（面板收起）右缘把手横杠 = 面板列表视口的缩影（约 10 条窗口）：
// 窗口起点 = 面板列表视口顶部（listWindowStart），条 i = 提问 winStart+i（1:1），
// 高亮 = 当前提问所在条（active - winStart，按它实际在窗口内的位置，不强制置为最后一条）。
// 展开态（面板打开）时把手列隐藏，每根横杠内嵌到对应列表项的右侧、随列表一起滚动
// （见 renderJumpList / sidebar.html）。0 条提问时整个浮窗隐藏。
// 计算当前视口所在的「提问+回答」域对应的提问序号：提问 i 与其回答构成一个域，
// 顶部已滚过、且最靠下的那个提问即为当前域。视口落在哪个域，就高亮哪根横杠。
function computeJumpActive() {
  const msgs = document.getElementById('msgs')
  if (!msgs) return -1
  const n = _jumpTargets.length
  if (n === 0) return -1
  const msgsRect = msgs.getBoundingClientRect()
  let active = -1
  for (let i = 0; i < n; i++) {
    // 消息相对可视区顶部的偏移（已滚出顶部为负）；用 getBoundingClientRect 而非
    // offsetTop，避免依赖 offsetParent 不是 #msgs 时的相对基准偏差
    const relTop = _jumpTargets[i].getBoundingClientRect().top - msgsRect.top
    if (relTop <= 8) { active = i; continue }
    break  // 之后的提问还没滚到顶部，仍在上一个域内
  }
  if (active === -1) active = 0  // 最上方还没到第一个提问时高亮第一条
  // 兜底：滚到最底部时，若最后一条提问仍在视口内（末尾内容太短推不到顶），
  // 直接选中最后一条，避免聊天末尾高亮停在倒数第二条
  if (active < n - 1 && msgs.scrollTop + msgs.clientHeight >= msgs.scrollHeight - 2) {
    const lastRelTop = _jumpTargets[n - 1].getBoundingClientRect().top - msgsRect.top
    if (lastRelTop < msgs.clientHeight) active = n - 1
  }
  return active
}

// 面板列表当前视口顶部的提问序号 = 折叠横杠窗口的起点（列表滚动时用它让折叠列镜像视口）。
// 与 computeJumpActive 同理：取"顶部已滚过、且最靠下"的那个，即视口顶部那条。
// 滚到底部只剩不足 10 条时返回视口第一条，窗口起点由调用方 clamp 到 n-10。
function listWindowStart() {
  const list = jumpListEl
  if (!list) return 0
  const items = list.querySelectorAll('.jump-item')
  const n = items.length
  if (n === 0) return 0
  const listRect = list.getBoundingClientRect()
  let start = -1
  for (let i = 0; i < n; i++) {
    const relTop = items[i].getBoundingClientRect().top - listRect.top
    if (relTop <= 8) { start = i; continue }
    break
  }
  if (start === -1) start = 0
  return start
}

// 把选中态落到折叠横杠上：active 映射到窗口内条号（active - 窗口起点）
function applyJumpBarActive(active) {
  const btn = document.getElementById('jump-fab-btn')
  if (!btn) return
  const idx = active - _jumpBarWinStart
  btn.querySelectorAll('.jbar').forEach((b, i) => b.classList.toggle('sel', i === idx))
}

// 当前提问变化时统一入口（聊天滚动、消息增删都走这里）。
// AI-015：折叠横杠窗口 = 面板列表视口的缩影，选中态只标在当前提问实际所在的那一格
// （active - winStart），不再把窗口终点硬锚到当前提问——否则面板里选中第 7 条、关回后
// 横杠却永远是最后一个（此前 bug）。面板展开时窗口完全镜像列表视口（列表滚动由下方
// 监听维护）；面板收起时窗口是上次镜像的视口，仅在当前提问滑出窗口时才被拉回：
// 从窗口顶部滑出 → 窗口贴它（第 1 格），从底部滑出 → 窗口贴它（最后 1 格）。
// 前 9 条提问时窗口贴顶、高亮随序号前移；≤10 问时窗口恒为 [0..n-1]，条 i ↔ 提问 i。
function syncJumpBar(active) {
  if (active === undefined) active = computeJumpActive()
  const n = _jumpTargets.length
  if (n === 0) { _jumpBarWinStart = 0; return }
  const maxStart = Math.max(0, n - 10)
  if (jumpFab.classList.contains('open')) {
    // 面板展开：折叠列隐藏，窗口 = 列表视口的实时镜像（起点取视口顶部那条）
    _jumpBarWinStart = Math.min(listWindowStart(), maxStart)
    applyJumpBarActive(active)
    return
  }
  // 面板收起：保留镜像到的视口；当前提问滑出窗口才按最靠近的一侧拉回
  if (active < _jumpBarWinStart) _jumpBarWinStart = active
  else if (active >= _jumpBarWinStart + 10) _jumpBarWinStart = active - 9
  _jumpBarWinStart = Math.min(_jumpBarWinStart, maxStart)
  applyJumpBarActive(active)
}

function renderJumpBars() {
  if (!jumpFab) return
  _jumpTargets = collectQuestions()  // 折叠态也能算当前域
  const btn = document.getElementById('jump-fab-btn')
  if (!btn) return
  const n = _jumpTargets.length
  btn.innerHTML = ''
  if (n === 0) {
    _jumpBarWinStart = 0
    jumpFab.style.display = 'none'
    return
  }
  const w = Math.min(n, 10)  // 收起时只显示当前视口窗口的横杠（最多 10 条）
  const wrap = document.createElement('div')
  wrap.className = 'jbar-wrap'
  for (let i = 0; i < w; i++) {
    const bar = document.createElement('span')
    bar.className = 'jbar'
    wrap.appendChild(bar)
  }
  btn.appendChild(wrap)
  jumpFab.style.display = ''
  syncJumpBar()
}

// 完整内容 tooltip（AI-031：显示在卡片左侧、垂直对齐条目中心，不再堆在上方）
function showJumpTip(item, text) {
  const tip = document.getElementById('jump-tip')
  if (!tip) return
  tip.textContent = text
  tip.classList.add('on')
  const fab = document.getElementById('jump-fab')
  if (fab) {
    const fabRect = fab.getBoundingClientRect()
    const itemRect = item.getBoundingClientRect()
    const vw = window.innerWidth || document.documentElement.clientWidth || 0
    const vh = window.innerHeight || document.documentElement.clientHeight || 0
    // 右缘紧贴卡片左缘 - 10，垂直对齐条目中心
    const right = Math.max(12, vw - fabRect.left + 10)
    tip.style.right = Math.round(right) + 'px'
    let top = itemRect.top + itemRect.height / 2 - tip.offsetHeight / 2
    top = Math.max(12, Math.min(top, vh - tip.offsetHeight - 12))
    tip.style.top = Math.round(top) + 'px'
  }
}

function hideJumpTip() {
  const tip = document.getElementById('jump-tip')
  if (tip) tip.classList.remove('on')
}

// 把 #msgs 滚到指定内容坐标（块顶部对齐容器顶部）。
// 不用 scrollIntoView / rAF 动画：面板展开时 #msgs 的滚动监听会干扰前者，后者在
// 部分环境（无头浏览器）下帧回调不稳定。直接赋值 scrollTop 在各类环境都可靠。
function scrollMsgsTo(target) {
  const msgs = document.getElementById('msgs')
  if (!msgs) return
  msgs.scrollTop = target
  updateJumpActive()  // 立即刷新"当前提问"高亮
}

function jumpToQuestion(el) {
  // 先准备好高亮（强制回流）再滚动，避免滚动期间被样式变更干扰
  el.classList.remove('jump-flash')
  void el.offsetWidth
  el.classList.add('jump-flash')
  setTimeout(() => el.classList.remove('jump-flash'), 1500)
  const msgs = document.getElementById('msgs')
  if (!msgs) return
  // 计算该提问在内容坐标系里的位置（块顶部对齐容器顶部 = scrollIntoView block:start）
  const target = el.getBoundingClientRect().top - msgs.getBoundingClientRect().top + msgs.scrollTop
  scrollMsgsTo(target)
}

// 高亮当前视口正在看的提问（仿 DeepSeek 滚动导航：列表随聊天滚动实时定位）。
// 取"顶部已滚过、且最靠下的那个提问"作为当前项——聊天滚到哪一段，就高亮哪一问。
function updateJumpActive() {
  if (!jumpListEl || !jumpFab.classList.contains('open')) return
  const msgs = document.getElementById('msgs')
  if (!msgs) return
  const active = computeJumpActive()
  const items = jumpListEl.querySelectorAll('.jump-item')
  items.forEach((it, i) => it.classList.toggle('active', i === active))
  // 让高亮项在面板内保持可见：手动算 scrollTop，不用 scrollIntoView——
  // scrollIntoView 在 #msgs 的滚动事件里调用，会取消正在进行的平滑滚动。
  // AI-015：keep-in-view——当前项已在面板视口内就不滚动（保留用户正在浏览的位置，
  // 折叠列也能按它实际在视口里的位置高亮）；只有滑出视口才从边缘拉回。此前强制置顶
  // 会打断浏览，且让选中格永远顶到视口第 1 格（用户报告折叠列永远是最后/第 1 格的根因之一）。
  if (items[active] && jumpListEl) {
    const listRect = jumpListEl.getBoundingClientRect()
    const r = items[active].getBoundingClientRect()
    if (r.top < listRect.top) {
      jumpListEl.scrollTop += r.top - listRect.top - 2
    } else if (r.bottom > listRect.bottom) {
      jumpListEl.scrollTop += r.bottom - listRect.bottom + 2
    }
  }
  syncJumpBar(active)  // AI-015：同步折叠横杠（窗口镜像列表视口 + 选中格按实际位置高亮）
}

function renderJumpList() {
  if (!jumpListEl) return
  const qs = collectQuestions()
  _jumpTargets = qs
  jumpListEl.innerHTML = ''
  if (qs.length === 0) {
    jumpListEl.innerHTML = '<div class="jump-empty">暂无提问</div>'
    updateJumpActive()
    return
  }
  qs.forEach((el, i) => {
    const item = document.createElement('div')
    item.className = 'jump-item'
    item.dataset.idx = i
    const text = questionSnippet(el) || '（无内容）'
    const span = document.createElement('span')
    span.className = 'jump-text'
    span.textContent = text
    item.appendChild(span)
    const bar = document.createElement('span')  // AI-014：每项右侧横杠，随列表一起滚动
    bar.className = 'jbar'
    item.appendChild(bar)
    item.addEventListener('click', () => {
      // 跳转后保持面板打开（仿 DeepSeek 滚动导航），高亮随滚动定位到目标提问，
      // 便于连续跳转；移出卡片自动收起
      jumpToQuestion(el)
    })
    // 文本被省略（超宽）时，悬停用 tooltip 显示完整内容（横杠 hover 由 CSS :hover 处理）
    item.addEventListener('mouseenter', () => {
      if (span.scrollWidth > span.clientWidth + 1) showJumpTip(item, text)
    })
    item.addEventListener('mouseleave', hideJumpTip)
    jumpListEl.appendChild(item)
  })
  updateJumpActive()
}

function openJumpPanel() {
  const wasOpen = jumpFab.classList.contains('open')
  jumpFab.classList.add('open')
  // AI-014：已展开时再次移入（fab mouseenter 每进一次都触发）不再重建列表，
  // 避免项内横杠的 transition 被重置造成闪烁；消息增删由 MutationObserver 负责刷新
  if (!wasOpen) renderJumpList()
}

function closeJumpPanel() {
  jumpFab.classList.remove('open')
  hideJumpTip()
  // AI-015：关回后折叠列 = 面板最后视口的缩影；若用户浏览列表时把当前提问滑出了
  // 该视口，这里把窗口拉回选中项周围（保持在窗口内、按最近一侧显示）
  syncJumpBar()
}

// 仿 DeepSeek：悬停小横杠自动展开提问列表，移出（含面板区域）延迟收起。
// mouseenter/mouseleave 覆盖所有子孙元素——鼠标移到展开的面板上时不会误收起。
let _jumpHoverTimer = null
jumpFab.addEventListener('mouseenter', () => {
  clearTimeout(_jumpHoverTimer)
  _jumpHoverTimer = setTimeout(() => openJumpPanel(), 100)
})
jumpFab.addEventListener('mouseleave', () => {
  clearTimeout(_jumpHoverTimer)
  _jumpHoverTimer = setTimeout(() => closeJumpPanel(), 250)
})

// 监听消息区增删：面板展开时实时刷新提问列表（发送、SSE 收消息都会触发）
function setupJumpObserver() {
  const msgs = document.getElementById('msgs')
  if (!msgs || typeof MutationObserver === 'undefined') return
  const obs = new MutationObserver(() => {
    // 消息增删时始终刷新折叠横杠数量；面板展开时再重建列表
    renderJumpBars()
    if (jumpFab.classList.contains('open')) renderJumpList()
  })
  obs.observe(msgs, { childList: true })
}
setupJumpObserver()
renderJumpBars()  // 初始渲染横杠（无提问时隐藏浮窗）

// 滚动消息区时同步更新"当前提问"高亮（面板展开时）
const _jumpMsgsEl = document.getElementById('msgs')
if (_jumpMsgsEl) {
  _jumpMsgsEl.addEventListener('scroll', () => {
    if (jumpFab.classList.contains('open')) {
      updateJumpActive()
    } else {
      syncJumpBar()  // AI-015：折叠态滚动聊天时同步当前域高亮（窗口仅在选中项滑出时移动）
    }
  }, { passive: true })
}
// AI-015：面板列表滚动只把折叠横杠窗口同步到列表视口（listWindowStart），改的是窗口
// 起点、不动选中态——选中态只由聊天当前提问（computeJumpActive）决定。此前版本在列表
// 滚动时把列表位置当选中项去驱动折叠横杠，导致面板关回后折叠列显示的是列表位置而非
// 被选中提问（用户报告的 bug）。面板展开时折叠列隐藏，此同步是为关回后"折叠列 = 面板
// 最后视口的缩影"：选中项落在该视口内就按实际位置高亮（第 7 条→第 7 格），落在外则由
// closeJumpPanel 里的 syncJumpBar 把窗口拉回选中项周围。
if (jumpListEl) {
  jumpListEl.addEventListener('scroll', () => {
    if (!jumpFab.classList.contains('open')) return
    _jumpBarWinStart = Math.min(listWindowStart(), Math.max(0, _jumpTargets.length - 10))
    applyJumpBarActive(computeJumpActive())
  }, { passive: true })
}

// 普通自由对话沿用按书隔离的消息、历史和引用。自动整理会保留消息原文。
// 无痕问答只在当前侧栏内保存，关闭侧栏时清空。
//
// 引用窗体（2026-09）：本次讨论的引用节点清单——语义命中（graph-hit）自动并入 +
// 手动从拓扑图选取（双击）；条目悬浮可取消；随消息提交（body.refs），agent 收口
// 以窗体清单为 cites 建 user 边。
// 2026-10 用户定调：窗体 = 待提交（可删）+ 锁定（栈命中并入，不可删）——
// 实时栈命中（/stack-hits，历史消息已提交的 cites）同时进图高亮（第二层）与窗体锁定条目，
// 二者同源保持一致；锁定条目只作显示，不随消息提交（agent 以 body.refs 为 cites，
// 历史 cites 已由各自消息提交过，重复提交无意义）。
let _freeRefs = []          // [{ id, point }]：待提交引用清单（手动选取 + 语义命中并入，可删）
let _stackCiteIds = []      // 锁定引用 id[]：实时栈命中（历史消息已提交的 cites），随 /stack-hits 自动更新、不可删
let _hitBook = ''           // 当前图视图命中显示的来源书（''=无）：按书隔离——切书/切换模式时清理
let _graphPointCache = null // Map(id → point)：正式图节点缓存（窗体显示 / 命中并入取 point）
async function ensureGraphPointCache() {
  if (_graphPointCache) return _graphPointCache
  const map = new Map()
  try {
    const r = await fetch(`${RECEIVER}/graph`)
    const g = await r.json()
    if (Array.isArray(g.nodes)) {
      for (const n of g.nodes) if (n && n.id) map.set(n.id, String(n.point || n.id))
    }
  } catch {}
  _graphPointCache = map
  return map
}
function pointOf(id) {
  return (_graphPointCache && _graphPointCache.get(id)) || String(id || '')
}
// 窗体全集 id（显示与图高亮共用）：待提交在前，锁定栈命中去重在后
function freeDisplayIds() {
  const pendIds = _freeRefs.map((r) => r.id)
  return [...pendIds, ..._stackCiteIds.filter((id) => !pendIds.includes(id))]
}
// 手动选取高亮同步：窗体全集（待提交 + 锁定）→ 图视图高亮**这几个节点本身**（横幅 +
// 隐藏/显示按钮，2026-09；2026-10-27 起不再沿 user 边展开上游）。取消完待提交项后锁定命中
// 仍高亮——窗体与图一致。
function syncPickHighlight() {
  if (!graphView) return
  graphView._cancelAutoDismiss()   // 用户手动操作：取消挂起的自动渐隐/轮播（图保持打开）
  const ids = freeDisplayIds()
  if (!ids.length) { graphView.clearHighlight(); return }
  // 图未加载（如刚打开）时 noFit：物理收敛后由 _pendingChainFit 落位，避免对未稳定
  // 的初始坐标播聚焦动画（与 applyStackHits 同一保护）
  const needLoad = !graphView.graph
  if (needLoad) graphView._pendingChainFit = true
  graphView.applyHit(ids, '', 'picked', needLoad)
}
// 加入引用（语义命中 / 手动选取共用；id 去重）
// auto=true = 语义命中自动并入（用户没点过），停止时要收回（见 dropAutoFreeRefs）
async function addFreeRef(id, point, auto = false) {
  if (!id) return
  if (_freeRefs.some((r) => r.id === id)) return
  _freeRefs.push({ id, point: point || pointOf(id), auto: !!auto })
  await ensureGraphPointCache()   // 补 point（命中并入时可能只有 id）
  const r = _freeRefs.find((x) => x.id === id)
  if (r) r.point = point || pointOf(id)
  renderFreeRefs()
}
/**
 * 收回"语义命中自动并入"的待提交引用（2026-11）。
 *
 * 为什么停止时要收：自动并入是替**这一轮提问**找的讨论线索，随消息一起作为 cites 提交。
 * 而这一轮被用户停掉了——它从没进过讨论栈，也不会被收口。那些线索留着的话，下一条提问
 * 会把它们一起提交上去（`body.refs`），等于把"被弃那一轮"的命中挂到新提问名下，
 * 收口时还会变成图的 user 边。已提交进栈的（锁定组，`_stackCiteIds`）不动。
 */
function dropAutoFreeRefs() {
  if (!_freeRefs.some((r) => r.auto)) return
  _freeRefs = _freeRefs.filter((r) => !r.auto)
  renderFreeRefs()
}
function removeFreeRef(id) {
  _freeRefs = _freeRefs.filter((r) => r.id !== id)
  renderFreeRefs()
  syncPickHighlight()   // 剩余引用重新高亮（或清空）
}
function clearFreeRefs() {
  _freeRefs = []
  _stackCiteIds = []   // 锁定命中只在自由模式会话内显示；退出时一并清空
  renderFreeRefs()
  syncPickHighlight()
}
// 栈命中并入窗体（锁定）：/stack-hits 返回当前实时栈里历史 user 消息已提交的 cites。
// 调用点：refreshStackHits（自由模式；打开图 / 收到 stack-updated / 模式切换都会走到）。
function setFreeStackCites(hits) {
  if (!_freeMode) return   // fetch 异步返回时可能已退出自由模式
  const ids = []
  for (const id of hits || []) if (id && !ids.includes(id)) ids.push(id)
  _stackCiteIds = ids
  // 已提交进栈的待提交项升为锁定（从待提交移除，避免重复提交与重复显示）
  if (ids.length) _freeRefs = _freeRefs.filter((r) => !ids.includes(r.id))
  ensureGraphPointCache()
    .then(() => { if (_freeMode) renderFreeRefs() })
    .catch(() => { if (_freeMode) renderFreeRefs() })
}
// 渲染自由模式引用窗体（仅自由模式激活时可见）。结构：
//   [锁定组]  📌 讨论命中（已提交，不可删）→ 🔒 条目（无 ✕，随栈自动更新）
//   [待提交组] #n 条目（语义命中 / 手动选取，可 ✕ 取消，随消息提交 body.refs）
function renderFreeRefs() {
  const box = document.getElementById('free-refs')
  if (!box) return
  // 记住这一次渲染之前窗体是不是藏着的：**刚切进自由模式**那一下要特殊处理
  //（显示时直接给到最新一条，见函数尾部）——藏着的元素量不出高度，那时算出来的
  // 滚动位置是没有意义的。
  const wasHidden = box.hidden
  box.hidden = !_freeMode || !_freeKey || isIncognitoFreeKey(_freeKey)
  const list = document.getElementById('fr-list')
  const empty = document.getElementById('fr-empty')
  if (!list || !empty) return
  const label = document.getElementById('fr-label')
  const pendIds = _freeRefs.map((r) => r.id)
  // 显示去重：同一节点既是锁定又是待提交时按待提交渲染（可取消本次重新引用）
  const locked = _stackCiteIds.filter((id) => !pendIds.includes(id))
  const total = _freeRefs.length + locked.length
  if (label) label.textContent = '🔗 本次引用' + (total ? '（' + total + '）' : '')
  // 折叠态同步（2026-11）：与读书模式「当前引用」卡片同款——折叠后表头下方留一行
  // 缩略概览（条数 + 节点名），不用展开就能看清引用了什么。两条边界：
  //   · 空清单没东西可折：按钮隐藏并强制展开，否则折叠态下只剩表头，
  //     连"暂无引用"的提示都看不见；
  //   · 清单被清空（取消/换对话/退出自由模式）时同样自动展开。
  const cbtn = document.getElementById('fr-collapse-btn')
  const cprev = document.getElementById('fr-preview')
  if (!total) box.classList.remove('collapsed')
  if (cbtn) {
    cbtn.style.display = total ? '' : 'none'
    cbtn.textContent = box.classList.contains('collapsed') ? '▸' : '▾'
  }
  if (cprev) {
    // 编号与清单一致（待提交 #1..#n），锁定命中用 🔒 前缀区分
    const names = _freeRefs.map((r, i) => `${i + 1}. ${r.point}`)
      .concat(locked.map((id) => '🔒 ' + pointOf(id)))
    const brief = names.join('　')
    // 概览首行报**两组各几条**而不报总数：总数表头已经写了，重复没意义；
    // 折叠时真正看不见的是"哪几条能取消、哪几条是锁定的"，顺带提示可点开
    const split = []
    if (_freeRefs.length) split.push('待提交 ' + _freeRefs.length)
    if (locked.length) split.push('讨论命中 ' + locked.length)
    cprev.innerHTML = names.length
      ? `<div class="frp-count">${split.join(' · ')}（点此展开）</div>` +
        `<div class="frp-items" title="${escAttr(brief)}">${esc(brief)}</div>`
      : ''
  }
  let html = ''
  if (locked.length) {
    html += '<div class="fr-locked-hd" title="实时讨论栈命中的节点（历史消息已提交的引用），随讨论自动更新，不可删除">' +
      '📌 讨论命中（已提交 · 不可删）</div>'
    for (const id of locked) {
      const point = pointOf(id)
      html += '<div class="fr-item fr-locked" title="' + esc(point) + '">' +
        '<span class="fr-idx">🔒</span>' +
        '<span class="fr-point">' + esc(point.length > 40 ? point.slice(0, 40) + '…' : point) + '</span>' +
      '</div>'
    }
  }
  html += _freeRefs.map((r, i) =>
    '<div class="fr-item" title="' + esc(r.point) + '">' +
      '<span class="fr-idx">#' + (i + 1) + '</span>' +
      '<span class="fr-point">' + esc(r.point.length > 40 ? r.point.slice(0, 40) + '…' : r.point) + '</span>' +
      '<button class="fr-x" data-idx="' + i + '" title="取消引用">✕</button>' +
    '</div>').join('')
  list.innerHTML = html
  for (const b of list.querySelectorAll('.fr-x')) {
    b.addEventListener('click', () => {
      const r = _freeRefs[Number(b.dataset.idx)]
      if (r) removeFreeRef(r.id)
    })
  }
  empty.style.display = total ? 'none' : ''
  // 新引用要能看见（2026-11 用户反馈）：限高之后清单自己会滚，而新加的条目是**追加在
  // 末尾**的 —— 不跟随的话，用户刚在会意图里双击选的那条就落在可视区外，看起来像"没选上"。
  // 规则直接用读书模式消息区那一套（AI-004 的 maybeAutoScroll）：接近底部才跟随，
  // 手动往上翻看旧引用时不被强行拽下去。与消息区同一个函数、同一条规则，两处手感一致。
  //
  // 例外：**刚切进自由模式**（藏 → 显）时无条件给到最新一条。切换模式是用户明确的
  // "我要看这个上下文"动作，与消息区切上下文就滚到底部同一条道理；而此刻清单本来就在
  // 最上面（藏着的元素没有高度，之前那次渲染算不出位置），不强制的话每次进来都要手动滚。
  if (wasHidden && !box.hidden) list.scrollTop = list.scrollHeight
  else maybeAutoScroll(list)
}
// 打开拓扑图进入选取模式（手动选取引用）：正式图 + 单击看详情/双击选取
function openPickMode() {
  if (!graphView) return
  graphView.setMode('formal')
  graphView.open()
  refreshStackHits()
  graphView.setPickMode(true)
}

function freeConvTitle(key = _freeKey) {
  if (!key) return '选择对话'
  if (isIncognitoFreeKey(key)) return '无痕对话'
  return _freeConvs.find((c) => c.key === key)?.title || '新对话'
}

async function loadFreeConversations() {
  const keyAtRequest = _freeKey
  try {
    const r = await fetch(RECEIVER + '/free-conversations')
    if (!r.ok) return _freeConvs
    const d = await r.json()
    _freeConvs = (d.active || []).filter((c) => c.key !== FREE_KEY)
    _freeArchived = (d.archived || []).filter((c) => c.key !== FREE_KEY)
    if (_freeKey && _freeKey === keyAtRequest && !isIncognitoFreeKey(_freeKey) && !_freeConvs.some((c) => c.key === _freeKey)) {
      const next = _freeConvs.find((c) => c.key === d.lastActive)?.key || _freeConvs[0]?.key || ''
      if (_freeMode) {
        resetConversationInput()
        await switchFreeConversation(next)
      }
      else { _freeKey = next; saveFreeState() }
    }
  } catch {}
  renderFreeConvBar()
  renderFreeConvList()
  return _freeConvs
}

function resetConversationInput() {
  const input = document.getElementById('input')
  if (input) input.value = ''
  _inputPrevValue = ''
  _pendingCmd = ''
  renderCmdChip()
  _quoteParityFlipped = false  // 新消息重新判定输入法引号奇偶（下次第一下就错会立刻再纠正）
  if (input) input.style.height = 'auto'
  _pendingAttachment = null
  renderAttachChip()
  const menu = document.getElementById('cmd-menu')
  if (menu) menu.hidden = true
}

async function createFreeConversation({ silent = false, incognito = false } = {}) {
  try {
    let key
    if (incognito) {
      key = '__coread_free_incognito_' + crypto.randomUUID()
      incognitoConversations.set(key, [])
    } else {
      const r = await fetch(RECEIVER + '/free-conversations', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'create' }),
      })
      const d = await r.json()
      if (!r.ok || !d.key) throw new Error('create failed')
      key = d.key
      if (d.conversation && !_freeConvs.some((c) => c.key === key)) _freeConvs.unshift(d.conversation)
    }
    if (!silent) resetConversationInput()
    await switchFreeConversation(key)
    return key
  } catch {
    if (!silent) showToast('新建对话失败，请检查 CoRead 本机服务。', true)
    return null
  }
}

async function submitIncognito({ content, attach, input }) {
  if (incognitoRequest) return
  const key = _freeKey
  const messages = incognitoConversations.get(key)
  if (!messages) return
  const request = new AbortController()
  incognitoRequest = request
  const display = attach ? '📎 ' + attach.fileName + (content ? '\n\n' + content : '') : content
  const user = { role: 'user', content: attach ? '[附件] ' + attach.fileName + '\n' + attach.text + '\n\n' + content : content, display }
  resetConversationInput()
  const bubble = addBubble('user', display, null, null, key)
  showThinking(key)
  startWaiting(bubble, key, content)
  try {
    // 前文不再按条数截断（40 条对长聊天仍会丢上下文）；全量交给接收端按 token 预算取最近前文。
    const context = [...messages, user].map(({ role, content }) => ({ role, content }))
    const response = await fetch(RECEIVER + '/free-incognito', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: context }), signal: request.signal, cache: 'no-store',
    })
    const result = await response.json()
    if (request.signal.aborted) throw request.signal.reason
    if (!response.ok || !result.reply) throw new Error(result.error || '没有收到回答，请重试。')
    messages.push(user, { role: 'assistant', content: result.reply })
    if (_freeMode && _freeKey === key) addBubble('assistant', result.reply, null, null, key)
  } catch (error) {
    bubble?.remove()
    if (incognitoRequest === request && _freeMode && _freeKey === key) {
      if (!input.value) input.value = content
      if (!_pendingAttachment && attach) { _pendingAttachment = attach; renderAttachChip() }
      if (!request.signal.aborted) showSendFailedNotice(error.message)
      syncIntro()
    }
  } finally {
    if (incognitoRequest === request) {
      incognitoRequest = null
      _awaitContent = ''
      _awaitUserEl = null
      hideThinking()
      finishWaiting()
    }
  }
}

function openFreeCreateDialog() {
  const dialog = document.getElementById('free-create-dialog')
  document.getElementById('free-create-incognito').checked = false
  dialog.showModal()
}
// 切换自由对话：换上下文（消息区/引用窗体/讨论栈/命中全按新 key 隔离）
async function switchFreeConversation(key, { toast = '' } = {}) {
  const next = String(key || '')
  if (next && (!isFreeConvKey(next) || next === FREE_KEY)) return
  const prev = _freeKey
  if (next === prev) { renderFreeConvBar(); renderFreeConvList(); return }
  if (isIncognitoFreeKey(prev)) leaveIncognitoView()
  _freeKey = next
  saveFreeState()
  // 普通对话保留已画的消息，由消息过滤器隐藏。回到旧对话时去重器还能找到这些消息。
  _streamEl?.remove()
  _streamEl = null
  _streamDone = false
  finishWaiting()   // 上一场对话的"进行中"不该带到新对话上（按钮回「发送」）
  clearFreeRefs()   // 引用窗体属于上一场对话：待提交 + 锁定栈命中一并清空
  hideThinking()    // 上一场对话的"思考中"不该挂在新对话上
  onEffectiveContextChange()   // 消息过滤 / 引用卡片 / 命中高亮整链刷新
  renderCurrentBook()
  renderFreeConvBar()
  renderFreeConvList()
  refreshStackHits()   // 新对话的实时栈命中（"讨论命中"锁定条目）
  if (isIncognitoFreeKey(next)) renderIncognitoMessages(next)
  else if (next && !_histLoaded) void loadHistory()
  syncIntro()      // 切到一场还没说过话的对话 → 补回开场卡（loadHistory 里也会兜一次）
  renderNoBookView()
  scrollMsgsToBottom()
  if (toast) showToast(toast)
}

function renderIncognitoMessages(key) {
  for (const message of incognitoConversations.get(key) || []) {
    addBubble(message.role, message.display || message.content, null, null, key)
  }
}

function leaveIncognitoView() {
  incognitoRequest?.abort()
  incognitoRequest = null
  if (isIncognitoFreeKey(_awaitBook)) {
    _awaitContent = ''
    _awaitUserEl = null
    finishWaiting()
    hideThinking()
  }
  removeConversationBubbles(_freeKey)
  resetConversationInput()
}

// 摘掉某场对话的消息气泡（切对话用）。只摘该 key 的，别的对话不动。
function removeConversationBubbles(key) {
  // all:true —— 摘的正是"已不是当前对话"的那批（当前 key 刚被切掉），
  // 走默认过滤会一条都拿不到，气泡就永远留在 DOM 里跟着下一次切换串场。
  for (const el of nodesInContext({ all: true })) {
    if ((el.dataset.book || '') === key) el.remove()
  }
}

// 渲染对话列表入口和新建按钮，进入自由模式时立即显示。
function renderFreeConvBar() {
  const bar = document.getElementById('free-conv-bar')
  if (!bar) return
  bar.hidden = !_freeMode
  if (!_freeMode) return
  const titleEl = document.getElementById('fc-title')
  const countEl = document.getElementById('fc-count')
  const cur = document.getElementById('fc-cur')
  const total = _freeConvs.length + incognitoConversations.size
  const title = freeConvTitle(_freeKey)
  const msgs = incognitoConversations.get(_freeKey)?.length || _freeConvs.find((c) => c.key === _freeKey)?.messages || 0
  if (titleEl) titleEl.textContent = title
  // 对话总数徽标：只有一场时也显示（"1"本身就在说"这是一场对话，可以再有第二场"）
  if (countEl) {
    countEl.hidden = !total
    countEl.textContent = total ? String(total) : ''
    countEl.title = total ? `自由模式共有 ${total} 场对话（点左侧标题切换）` : ''
  }
  if (cur && _freeKey) {
    cur.title = `当前自由对话：${title}（${msgs ? msgs + ' 条消息' : '暂无消息'}）` +
      (total > 1 ? `\n自由模式共 ${total} 场对话，点击切换或新建` : '\n点击切换 / 新建对话')
  } else if (cur) cur.title = '打开自由对话列表'
}

function renderFreeConvList() {
  const overlay = document.getElementById('free-conv-overlay')
  if (!overlay) return
  const list = document.getElementById('fcv-list')
  const empty = document.getElementById('fcv-empty')
  if (!list) return
  const fmtTime = (ts) => {
    if (!ts) return ''
    const d = new Date(ts)
    const today = new Date()
    const sameDay = d.toDateString() === today.toDateString()
    const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
    return sameDay ? `今天 ${hm}` : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`
  }
  list.innerHTML = ''
  const conversations = [..._freeConvs, ...[...incognitoConversations].map(([key, messages]) => ({ key, title: '无痕对话', messages: messages.length, incognito: true }))]
  for (const c of conversations) {
    const item = document.createElement('div')
    item.className = 'fcv-item' + (c.key === _freeKey ? ' cur' : '')
    const bits = [c.messages ? c.messages + ' 条消息' : '暂无消息']
    if (c.lastAt) bits.push('最近 ' + fmtTime(c.lastAt))
    item.innerHTML =
      `<div class="fci-main">` +
        `<div class="fci-title">${esc(c.title || '新对话')}</div>` +
        `<div class="fci-meta">${esc(bits.join(' · '))}</div>` +
      `</div>` +
      (c.key === _freeKey ? '<span class="fci-badge">当前</span>' : '') +
      (c.incognito ? '' : `<button class="fci-act" data-act="rename" title="重命名本对话">✎</button>` +
        // QQ 专用对话（服务端标 deletable:false）不给删除按钮——它在列表里永远保留。
        (c.deletable === false ? '' : `<button type="button" class="fci-act fci-del" data-act="delete" title="删除对话" aria-label="删除对话">🗑</button>`))
    item.addEventListener('click', (e) => {
      const btn = e.target.closest('.fci-act')
      if (btn) {
        e.stopPropagation()
        if (btn.dataset.act === 'delete') void deleteFreeConversation(c.key, c.title)
        else void renameFreeConversation(c.key, c.title)
        return
      }
      switchFreeConversation(c.key)
      closeFreeConvList()
    })
    list.appendChild(item)
  }
  if (empty) empty.hidden = conversations.length > 0
  // 旧版的整理记录仍可查看。
  const wrap = document.getElementById('fcv-arch-wrap')
  const archList = document.getElementById('fcv-arch-list')
  if (!wrap || !archList) return
  wrap.hidden = !_freeArchived.length
  archList.innerHTML = ''
  for (const c of _freeArchived) {
    const item = document.createElement('div')
    item.className = 'fcv-arch-item'
    const note = (c.archive && c.archive.note) || '已归档（未保存记忆、未收口）'
    item.innerHTML =
      `<div class="fca-main">` +
        `<div class="fca-title">${esc(c.title || '（无标题对话）')}</div>` +
        `<div class="fca-meta">${esc(fmtTime(c.archivedAt))}${note ? ' · ' + esc(note) : ''}</div>` +
      `</div>`
    archList.appendChild(item)
  }
}

async function deleteFreeConversation(key, title) {
  if (_freeConvs.find((c) => c.key === key)?.deletable === false) {
    showToast('QQ 专用对话不能删除。', true)
    return
  }
  const confirmed = await showConfirm('删除自由对话',
    `删除「${title || freeConvTitle(key)}」及其聊天记录？删除后无法从侧栏找回。已整理进知识库的内容会保留。`)
  if (!confirmed) return
  try {
    const response = await fetch(`${RECEIVER}/free-conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'delete', key }),
    })
    const result = await response.json()
    if (!response.ok || !result.ok) throw new Error(result.error || '删除失败，请稍后再试。')
  } catch (error) {
    showToast(error instanceof TypeError ? '无法连接 CoRead 本机服务，删除失败。' : error.message, true)
    return
  }
  removeConversationBubbles(key)
  await loadFreeConversations()
  showToast('已删除对话')
}

function openFreeConvList() {
  const overlay = document.getElementById('free-conv-overlay')
  if (!overlay) return
  overlay.classList.add('on')
  loadFreeConversations()
  renderFreeConvList()
}
function closeFreeConvList() {
  document.getElementById('free-conv-overlay')?.classList.remove('on')
}

// 重命名自由对话（对话列表里的 ✎）：标题只用于显示与识别，不影响隔离
async function renameFreeConversation(key, current) {
  const label = current || freeConvTitle(key)
  const next = await showPrompt({
    title: '重命名对话',
    value: label,
    placeholder: '输入对话名称…',
    maxLength: 40,
  })
  if (next === null) return          // 取消
  const title = next.trim()
  if (title === (current || '')) return
  try {
    const r = await fetch(`${RECEIVER}/free-conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'rename', key, title }),
    })
    if (!r.ok) throw new Error('HTTP ' + r.status)
  } catch {
    showToast('重命名失败：CoRead 本机服务未启动', true)
    return
  }
  await loadFreeConversations()
  if (key === _freeKey) renderCurrentBook()
  showToast('已重命名为「' + (title || '新对话') + '」')
}

function toggleFreeMode({ refreshReading = true } = {}) {
  _conversationExited = false
  let loading = Promise.resolve()
  _freeMode = !_freeMode
  const consolidate = document.getElementById('mm-consolidate')
  if (consolidate) consolidate.hidden = _freeMode
  // iPhone 风格滑动开关：滑块状态 / 轨道颜色 / 两侧文案高亮随模式切换
  const sw = document.getElementById('free-switch')
  if (sw) {
    sw.classList.toggle('on', _freeMode)
    sw.setAttribute('aria-checked', _freeMode ? 'true' : 'false')
    const states = sw.querySelectorAll('.ms-state')
    if (states.length === 2) {
      states[0].classList.toggle('act', !_freeMode)  // 读书
      states[1].classList.toggle('act', _freeMode)   // 自由
    }
  }
  if (_freeMode) {
    // 暂存读书模式的选中引用：进入自由模式会被当作"切书"取消选中，退出时原样恢复
    _savedReadingAnn = selectedAnn
    // 快照进入前的实时检测上下文（_currentBook）：applyBookContext(自由对话 key) 会
    // 把它覆写成自由对话，退出自由模式时靠这份快照恢复，不依赖可能陈旧/为空的
    // _lastWereadContext（手动选书期间它常常不是"进入前正在读的书"）
    _savedExitCtx = _currentBook ? { ..._currentBook } : null
    // 恢复上次所在的对话（storage）；清单异步拉到后再校正（key 失效则落到最近活跃的一场）
    applyBookContext({ bookId: _freeKey, bookTitle: freeConvTitle(_freeKey) })
    // _freeMode 已先置位，applyBookContext 里 ctxChanged 判定失效（进出前后
    // effectiveBookBase 都是 FREE_KEY），onEffectiveContextChange 被跳过——读书模式
    // 的「当前引用」卡片残留 .on 不隐藏，与「本次引用」窗体叠成两栏（2026-10 修复）。
    // 这里与切书/手动选书一致，强制整链刷新：隐藏当前引用卡片、消息区/引用抽屉按
    // 对话 key 隔离、清掉跨上下文命中高亮并取消选中（已暂存，退出时恢复）。
    onEffectiveContextChange()
    renderFreeRefs()
    if (isIncognitoFreeKey(_freeKey)) renderIncognitoMessages(_freeKey)
    renderFreeConvBar()   // 对话条在进入自由模式的那一刻就出现（含 ＋ 新对话）
    // 开场卡立刻跟上：这一刻"场合"已经变了（读书 → 自由），不该等 loadFreeConversations
    // 那一趟网络回来才换说法。清单回来后还会再刷一次（那时候"第 N 场"才准）。
    syncIntro()
    // 进入自由模式同样要滚到底部看最新消息（2026-11 用户反馈：切过来时滚动条停在最上面）。
    // 为什么 applyBookContext 尾部那句没兜住它：_freeMode 在本函数开头就置位了，
    // 进/出前后 effectiveBookBase() 都是 FREE_KEY → 那边 ctxChanged = false →
    // scrollMsgsToBottom() 不执行（与上面显式补调 onEffectiveContextChange() 同一个原因，
    // 2026-10 只补了不隐藏「当前引用」卡片那一半，滚动这一半漏了）。
    // 位置放在 renderFreeConvBar() 之后：对话条会占掉消息区高度，等它就位再滚，
    // 落的才是真正的底部。
    scrollMsgsToBottom()
    if (_backendAlive) loading = loadFreeConversations().then(() => {
      // 清单回来后再刷一次：标题/总数徽标/开场卡都要等清单才准
      //（卡上的「这是第 N 场」「接着上一场」都取自清单）
      renderFreeConvBar()
      syncIntro()
    })
    if (_backendAlive) showToast('已进入自由模式')
  } else {
    if (isIncognitoFreeKey(_freeKey)) leaveIncognitoView()
    // 退出自由模式：恢复到进入前的上下文。不用 applyBookContext 恢复——它带
    // 「检测到真实阅读即退出手动选书」规则，而 _lastWereadContext 只是历史快照
    //（手动选书期间常常不是"进入前正在读的书"），用它恢复会把手动选书悄悄清掉；
    // 且恢复目标与退出前有效上下文相同时（手动书 M → 自由 → M，进出前后
    // effectiveBookBase 都是 M）applyBookContext 的 ctxChanged 判定为 false，
    // 不会重刷消息过滤——消息区停留在自由模式内容上（2026-11 用户反馈）。
    // 实时阅读检测由随后的 refreshCurrentBook 重做：真的在读书才自动退手动选书。
    _currentBook = _savedExitCtx || null  // 进入自由模式前的实时检测快照
    _savedExitCtx = null
    onEffectiveContextChange()  // 无条件整链刷新：过滤切回手动书/快照书、清跨上下文命中
    renderCurrentBook()
    renderNoBookView()
    renderManualBanner()
    // 消息区由 renderNoBookView 恢复可见后滚到底部（无有效上下文时 #msgs 隐藏，跳过）
    if (effectiveBookBase()) scrollMsgsToBottom()
    // 恢复后立即向活动 tab 查询真实阅读上下文：快照是进入自由模式前的，期间可能
    // 已切书/离开阅读页，会过期（2026-09 修复）
    if (refreshReading) refreshCurrentBook()
    // 恢复进入自由模式前暂存的选中引用（引用仍在列表里才重新选中）
    if (_savedReadingAnn) {
      const found = RECENT_ANNS.find(a => sameRef(a, _savedReadingAnn))
      if (found) { selectedAnn = found; saveState() }
      _savedReadingAnn = null
    }
    renderRefUI()
    // 清除本次引用窗体与图视图已选标记（自由对话上下文独立，下次重新开始）
    clearFreeRefs()
    renderFreeConvBar()
    if (_backendAlive) showToast('已退出自由模式')
  }
  // 进出自由模式都是"换了个场合"：开场卡跟着换一套说法（读书模式讲书、自由模式讲
  // 这场对话怎么独立）。放在末尾、两个分支都走，避免只在一边补而另一边留着旧卡。
  syncIntro()
  if (graphView) graphView.setMode(_freeMode ? 'free' : 'formal')
  return loading
}

// ── 会意图拓扑视图（AI-020）─────────────────────────────────────────────
// 图视图（extension/graph-view.js）：Obsidian 式话题拓扑图。常态浏览（缩放/平移/
// 悬停邻接/点选详情/搜索）；SSE graph-hit 命中只攒清单（不弹图、不画），
// 回答结束时 revealTurnHits() 把这一轮全部命中一次性亮出，停 2.5 秒后渐隐关闭。
// 数据：GET {receiver}/graph（agent/data/knowledge-graph.json，图空时可 ?demo=1 预览；
// 自由模式激活时 ?free=1 看沙盒图）。
const graphView = typeof CoReadGraphView !== 'undefined'
  ? new CoReadGraphView.GraphView({
      receiver: RECEIVER,
      container: document.getElementById('graph-overlay'),
      // 选择模式双击节点：手动选取为引用（自由模式，2026-09）
      onPick: (node) => {
        if (!_freeMode || !node || !node.id) return
        addFreeRef(node.id, node.point || '')
        syncPickHighlight()   // 图视图立即高亮已选节点（横幅 + 隐藏/显示按钮；不展开上游）
      },
    })
  : null
const graphBtn = document.getElementById('graph-btn')
if (graphBtn && graphView) {
  graphBtn.addEventListener('click', () => {
    postSidebarDebug({ stage: 'graph-open', book: effectiveBookBase().slice(0, 16) })
    graphView.open()
    refreshStackHits()
  })
}
// ── 调试入口 ──────────────────────────────────────────────────────────────────
// 侧栏右键 → 检查 → __coreadDebug.video.state()：排查"明明在视频页却取不到字幕"时看当前进度。
window.__coreadDebug = {
  video: {
    state: () => ({
      url: _videoPageUrl,
      loading: _videoLoading,
      at: _videoAt,
      tab: _nbTab,
      title: document.getElementById('nb-video-title')?.textContent || '',
      // 只回这几个字段：source 里带着整段字幕与分段时间轴，序列化出去能有几 MB。
      source: _videoSource ? {
        ok: !!_videoSource.ok,
        title: _videoSource.title || '',
        error: _videoSource.error || '',
        code: _videoSource.code || '',
        transient: !!_videoSource.transient,
        chars: _videoSource.chars || 0,
      } : null,
    }),
    refresh: () => refreshVideoEntry({ allowSwitch: false }),
  },
  state() {
    return {
      freeMode: _freeMode,
      book: effectiveBookBase(),
    }
  },
}


const pickBtn = document.getElementById('fr-pick-btn')
if (pickBtn) pickBtn.addEventListener('click', openPickMode)
// 本次引用窗体折叠/展开（2026-11）：表头 ▾ 切换；折叠态点概览直接展开（同 AI-018 的
// rc-preview 手感）。折叠态只存在 DOM class 上，与读书模式卡片一样不落盘。
document.getElementById('fr-collapse-btn')?.addEventListener('click', () => {
  const box = document.getElementById('free-refs')
  const btn = document.getElementById('fr-collapse-btn')
  if (!box) return
  box.classList.toggle('collapsed')
  if (btn) btn.textContent = box.classList.contains('collapsed') ? '▸' : '▾'
})
document.getElementById('fr-preview')?.addEventListener('click', () => {
  const box = document.getElementById('free-refs')
  if (!box) return
  box.classList.remove('collapsed')
  const btn = document.getElementById('fr-collapse-btn')
  if (btn) btn.textContent = '▾'
})
const freeSwitch = document.getElementById('free-switch')
if (freeSwitch) {
  freeSwitch.addEventListener('click', toggleFreeMode)
  // 初始同步：默认读书模式（关态），与 _freeMode = false 一致
  freeSwitch.classList.toggle('on', _freeMode)
  freeSwitch.setAttribute('aria-checked', _freeMode ? 'true' : 'false')
  const st = freeSwitch.querySelectorAll('.ms-state')
  if (st.length === 2) {
    st[0].classList.toggle('act', !_freeMode)
    st[1].classList.toggle('act', _freeMode)
  }
}

document.getElementById('fc-cur')?.addEventListener('click', openFreeConvList)
document.getElementById('fc-new')?.addEventListener('click', openFreeCreateDialog)
document.getElementById('fcv-close-btn')?.addEventListener('click', closeFreeConvList)
document.getElementById('fcv-new-btn')?.addEventListener('click', () => { closeFreeConvList(); openFreeCreateDialog() })
bindMaskClose(document.getElementById('free-conv-overlay'), closeFreeConvList)
document.getElementById('free-create-cancel')?.addEventListener('click', () => document.getElementById('free-create-dialog').close())
document.getElementById('free-create-dialog')?.addEventListener('cancel', (event) => {
  if (document.getElementById('free-create-ok').disabled) event.preventDefault()
})
document.getElementById('free-create-form')?.addEventListener('submit', async (event) => {
  event.preventDefault()
  const button = document.getElementById('free-create-ok')
  const cancel = document.getElementById('free-create-cancel')
  if (button.disabled) return
  button.disabled = true
  cancel.disabled = true
  try {
    const key = await createFreeConversation({ incognito: document.getElementById('free-create-incognito').checked })
    if (key) { document.getElementById('free-create-dialog').close(); document.getElementById('input')?.focus() }
  } finally {
    button.disabled = false
    cancel.disabled = false
  }
})
// 数据源：receiver GET /idle-conversations（自由对话 + 读书模式还在栈里的讨论）。
const IDLE_DAY_MS = 24 * 60 * 60 * 1000
const IDLE_REMIND_AFTER_MS = 7 * IDLE_DAY_MS
const IDLE_AUTO_AFTER_MS = 14 * IDLE_DAY_MS
const IDLE_REMIND_GAP_MS = 7 * IDLE_DAY_MS
const IDLE_SNOOZE_MS = 3 * IDLE_DAY_MS
const IDLE_PREF_KEY = 'idleConsolidateReminder'
let _idleItems = []
let _idleShown = []
let _idlePref = { lastReminderAt: 0, snoozeUntil: 0 }
let _idlePrefLoaded = false
let _idleRefreshing = false

async function loadIdlePrefOnce() {
  if (_idlePrefLoaded) return _idlePref
  try {
    const d = await chrome.storage.local.get([IDLE_PREF_KEY])
    const v = d && d[IDLE_PREF_KEY]
    if (v && typeof v === 'object') {
      _idlePref = {
        lastReminderAt: Number(v.lastReminderAt) || 0,
        snoozeUntil: Number(v.snoozeUntil) || 0,
      }
    }
  } catch {}
  _idlePrefLoaded = true
  return _idlePref
}
function saveIdlePref() {
  try { chrome.storage.local.set({ [IDLE_PREF_KEY]: { lastReminderAt: _idlePref.lastReminderAt || 0, snoozeUntil: _idlePref.snoozeUntil || 0 } }) } catch {}
}
/** 弹窗里用的短标题：长文件名只留「第一段」，别把整串出版信息铺一行。 */
function idleShortTitle(raw) {
  let t = String(raw || '').replace(/\s+/g, ' ').trim()
  if (!t) return ''
  t = t.replace(/\.(pdf|epub|mobi|azw3|txt|docx?)$/i, '').trim()
  if (t.length > 40 && t.includes(' -- ')) t = t.split(' -- ')[0].trim()
  return t.length > 48 ? t.slice(0, 47).trimEnd() + '…' : t
}
function idleItemTitle(it) {
  const title = idleShortTitle(it.title)
  if (it.kind === 'free') return title || '未命名自由对话'
  return title ? '《' + title + '》的讨论' : '未命名书籍的讨论'
}
function idleDaysOf(it, now = Date.now()) {
  return Math.max(0, Math.floor((now - (Number(it.lastAt) || now)) / IDLE_DAY_MS))
}
/** 正在聊的那场自由对话不在自动范围里（与 refreshIdleReminders 的自动筛选同一条口径）。 */
function idleAutoEligible(it) {
  return !(it.kind === 'free' && !!_freeMode && it.key === _freeKey)
}
/** 距离 14 天自动整理还剩几天（向上取整：只要还没到点，就至少显示 1 天）。 */
function idleRemainingDays(it, now = Date.now()) {
  const end = Number(it.lastAt || now) + IDLE_AUTO_AFTER_MS
  return Math.max(0, Math.ceil((end - now) / IDLE_DAY_MS))
}

async function fetchIdleItems() {
  try {
    const r = await fetch(`${RECEIVER}/idle-conversations`)
    const d = await r.json()
    _idleItems = Array.isArray(d.items) ? d.items : []
  } catch { _idleItems = [] }
  return _idleItems
}

let _idleOverlayMode = 'due'
function idleRowMeta(it, now) {
  const age = idleDaysOf(it, now)
  const kind = it.kind === 'free' ? '自由对话' : '读书讨论'
  const base = `${kind} · 已 ${age} 天没继续`
  if (!idleAutoEligible(it)) return `${base} · 正在聊，不自动整理`
  const left = idleRemainingDays(it, now)
  if (left <= 0) return `${base} · 已到 14 天，会自动整理`
  if (age >= 7) return `${base} · 已提醒，还剩 ${left} 天自动整理`
  const remindIn = Math.max(0, Math.ceil(((Number(it.lastAt) || now) + IDLE_REMIND_AFTER_MS - now) / IDLE_DAY_MS))
  return `${base} · ${remindIn} 天后提醒，还剩 ${left} 天自动整理`
}
function renderIdleOverlayList() {
  const list = document.getElementById('idle-list')
  if (!list) return
  const now = Date.now()
  const ageOf = (it) => now - (Number(it.lastAt) || now)
  // 手动清单 = 所有还没收口的对话（自由对话 + 读书讨论，QQ/视频由后台排除）；
  // 到期提醒 = 已经过了 7 天的自动候选（含自由对话，但不含正在聊的当前场）。
  _idleShown = _idleOverlayMode === 'manual'
    ? _idleItems.slice().sort((a, b) => (Number(a.lastAt) || 0) - (Number(b.lastAt) || 0))
    : _idleItems
      .filter((it) => idleAutoEligible(it) && ageOf(it) >= IDLE_REMIND_AFTER_MS)
      .sort((a, b) => (Number(a.lastAt) || 0) - (Number(b.lastAt) || 0))
  if (!_idleShown.length && _idleOverlayMode === 'manual') {
    list.innerHTML = '<div class="idle-row-meta">现在没有还没收口的对话。</div>'
    return
  }
  list.innerHTML = _idleShown.map((it, i) => {
    const checked = _idleOverlayMode === 'manual'
      ? ''
      : ' checked'
    return `<label class="idle-row" for="idle-cb-${i}">` +
      `<input type="checkbox" id="idle-cb-${i}" data-idx="${i}"${checked}>` +
      `<span class="idle-row-main">` +
        `<span class="idle-row-title" title="${esc(idleItemTitle(it))}">${esc(idleItemTitle(it))}</span>` +
        `<span class="idle-row-meta">${esc(idleRowMeta(it, now))}</span>` +
      `</span>` +
    `</label>`
  }).join('')
}
function openIdleOverlay(mode = 'due') {
  const ov = document.getElementById('idle-overlay')
  if (!ov) return
  _idleOverlayMode = mode === 'manual' ? 'manual' : 'due'
  const manual = _idleOverlayMode === 'manual'
  const titleEl = document.getElementById('idle-title')
  const descEl = document.getElementById('idle-desc')
  const noteEl = document.getElementById('idle-note')
  const okEl = document.getElementById('idle-ok')
  // 短文案原则（2026-12 用户打回）：一段话不超过一行；标题就是重点，下面是唯一的
  // 结果句；"会自动 / 不会动"这类兜底只留一句小字。机制细节交给每一行自己的状态。
  if (descEl) descEl.textContent = manual
    ? '系统只挑值得留下的内容整理成知识点，不一定每场都有。'
    : '整理成知识点存进知识库，以后提问时能用上。'
  if (noteEl) noteEl.textContent = manual
    ? '7 天没继续会提醒，满 14 天自动整理；正在聊的不会动。'
    : '正在聊的不会动。'
  if (okEl) okEl.textContent = manual ? '整理所选' : '现在整理'
  const laterEl = document.getElementById('idle-later')
  if (laterEl) laterEl.textContent = manual ? '取消' : '先放着'
  renderIdleOverlayList()
  if (titleEl) {
    if (manual) titleEl.textContent = `还没收口的对话（${_idleShown.length} 场）`
    else if (_idleShown.length === 1) titleEl.textContent = `${idleItemTitle(_idleShown[0])}已经 ${idleDaysOf(_idleShown[0])} 天没继续`
    else titleEl.textContent = `有 ${_idleShown.length} 场对话很久没继续了`
  }
  ov.classList.add('on')
}
function closeIdleOverlay() {
  document.getElementById('idle-overlay')?.classList.remove('on')
}

// 自由对话自动整理时保留原文；
// 读书模式的讨论栈走 /chat 的 /收口 指令（agent 侧同一条固化链路）。
// opts.manual：用户在清单里勾选后点下的动作，后台据此跳过「14 天闲置」这一道；
// 自动整理不传，仍按 14 天闸门执行。
async function consolidateIdleItem(it, opts = {}) {
  if (it.kind === 'free') {
    const body = { key: it.key, through: it.lastAt }
    if (opts && opts.manual) body.manual = true
    const response = await fetch(`${RECEIVER}/free-consolidate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return response.ok
  }
  const response = await fetch(`${RECEIVER}/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: '/收口', bookId: it.key, bookTitle: it.title || '' }),
  })
  return response.ok
}

async function confirmIdleConsolidate() {
  const checked = [...document.querySelectorAll('#idle-list input[type=checkbox]:checked')]
  const items = checked.map((cb) => _idleShown[Number(cb.dataset.idx)]).filter(Boolean)
  if (!items.length) { closeIdleOverlay(); return }
  closeIdleOverlay()
  showToast('正在整理进知识库…')
  for (const it of items) {
    try { await consolidateIdleItem(it, { manual: true }) } catch {}
  }
  await new Promise((r) => setTimeout(r, 900))
  await refreshIdleReminders()
}

function snoozeIdleReminder() {
  _idlePref.snoozeUntil = Date.now() + IDLE_SNOOZE_MS
  saveIdlePref()
  closeIdleOverlay()
  showToast('以后想收口，在对话右上角的「⋯」菜单里。')
}

async function refreshIdleReminders() {
  if (_idleRefreshing) return
  _idleRefreshing = true
  try {
    await loadIdlePrefOnce()
    await fetchIdleItems()
    const now = Date.now()
    const ageOf = (it) => now - (Number(it.lastAt) || now)
    const candidates = _idleItems.filter(idleAutoEligible)
    const due = candidates.filter((it) => ageOf(it) >= IDLE_REMIND_AFTER_MS)
    // 再拖够了（14 天没动）→ 自动收口，不问。正在聊的当前自由对话不在自动范围里。
    const autos = due.filter((it) => ageOf(it) >= IDLE_AUTO_AFTER_MS)
    if (autos.length) {
      let queued = 0
      for (const it of autos) { try { if (await consolidateIdleItem(it)) queued++ } catch {} }
      if (queued) showToast(`正在自动整理 ${queued} 场很久没动的对话`)
      await new Promise((r) => setTimeout(r, 1200))
      await fetchIdleItems()
    }
    const still = _idleItems.filter((it) => {
      const age = ageOf(it)
      return idleAutoEligible(it) && age >= IDLE_REMIND_AFTER_MS && age < IDLE_AUTO_AFTER_MS
    })
    const canRemind = now >= (_idlePref.snoozeUntil || 0) && (now - (_idlePref.lastReminderAt || 0)) >= IDLE_REMIND_GAP_MS
    if (still.length && canRemind) {
      _idlePref.lastReminderAt = now
      _idlePref.snoozeUntil = 0
      saveIdlePref()
      openIdleOverlay()
    }
  } catch {} finally { _idleRefreshing = false }
}

// 接线：弹窗按钮 / 横幅按钮 / 菜单项
document.getElementById('idle-ok')?.addEventListener('click', confirmIdleConsolidate)
// 主动打开的清单里，第二个按钮是"取消"（只关窗，不动提醒节奏）；
// 到期提醒里它才是"先放着"（3 天后再问）。
function dismissOrSnoozeIdleOverlay() {
  if (_idleOverlayMode === 'manual') closeIdleOverlay()
  else snoozeIdleReminder()
}
document.getElementById('idle-later')?.addEventListener('click', dismissOrSnoozeIdleOverlay)
{
  const ov = document.getElementById('idle-overlay')
  if (ov) {
    // 点遮罩 = 先放着（不当作"已整理"）
    let downOnMask = false
    ov.addEventListener('mousedown', (e) => { downOnMask = e.target === ov })
    ov.addEventListener('mouseup', (e) => { if (downOnMask && e.target === ov) dismissOrSnoozeIdleOverlay(); downOnMask = false })
  }
}
// 菜单项「收口进知识库」= 主动打开待收口清单（列出所有还没收口的对话，标出各自
// 还剩几天到期 / 已到期，由用户勾选要收哪几场）——不是直接收当前这一场。
document.getElementById('mm-consolidate')?.addEventListener('click', async () => {
  document.getElementById('more-menu')?.classList.remove('on')
  await loadIdlePrefOnce()
  await fetchIdleItems()
  openIdleOverlay('manual')
})

// 启动后一会儿探一次；此后每 30 分钟 + 面板重新可见时再看（弹窗已被限频，不会天天烦）
setTimeout(() => { refreshIdleReminders() }, 5000)
setInterval(() => { if (!document.hidden) refreshIdleReminders() }, 30 * 60 * 1000)
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshIdleReminders() })

// ── 头部「⋯」更多设置菜单（字号）─────────────────────────────────────
const moreBtn = document.getElementById('more-btn')
const moreMenu = document.getElementById('more-menu')
if (moreBtn && moreMenu) {
  // HIG 体检（2026-12）：菜单要有开合状态、Esc 可退出、↑↓ 可在项间移动、Enter 触发。
  // 原来只有"点按钮开、点外面关"，键盘用户进得去出不来。
  moreBtn.setAttribute('aria-haspopup', 'menu')
  moreBtn.setAttribute('aria-controls', 'more-menu')
  moreBtn.setAttribute('aria-expanded', 'false')
  const setMenu = (open) => {
    moreMenu.classList.toggle('on', open)
    moreBtn.setAttribute('aria-expanded', String(open))
  }
  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation()  // 避免被下面的 document 点击立即关闭
    setMenu(!moreMenu.classList.contains('on'))
  })
  // 点击菜单外区域关闭
  document.addEventListener('click', (e) => {
    if (moreMenu.classList.contains('on') && !moreMenu.contains(e.target) && e.target.id !== 'more-btn') {
      setMenu(false)
    }
  })
  document.addEventListener('keydown', (e) => {
    if (!moreMenu.classList.contains('on')) return
    if (e.key === 'Escape') { setMenu(false); moreBtn.focus(); return }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const items = [...moreMenu.querySelectorAll('.mm-item:not([hidden]), .fs-btn:not(:disabled)')]
    if (!items.length) return
    const at = items.indexOf(document.activeElement)
    const next = e.key === 'ArrowDown' ? (at + 1) % items.length : (at <= 0 ? items.length - 1 : at - 1)
    items[next]?.focus()
  })
  moreMenu.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return
    const el = document.activeElement
    if (!el || !el.classList.contains('mm-item')) return
    e.preventDefault()
    el.click()
  })
}

// ── 模型配置（2026-10）─────────────────────────────────────────────
// 入口 = 头部「⋯」菜单的「🔑 模型配置」；当前未配置 API 时打开插件自动弹出。
// 真源是 agent/api-config.json（后端 GET/POST /api-config，.env 为回退）：插件不自己
// 存一份，避免"界面显示"与"agent 实际取值"两套状态漂移。接收端没起来时**不**自动
// 弹窗——那时"未配置"是误判，连接状态交给头部指示点。
const apiOverlay = document.getElementById('api-config')
const apiTabs = document.getElementById('api-tabs')
const apiTabButtons = [...(apiTabs?.querySelectorAll('[role="tab"]') || [])]
let voiceStatusTimer = 0
let voiceStatus = null
let voiceSpeechPending = false
let speechDraftProvider = null
let speechFormLoaded = false
let voiceTtsPending = false
let voiceTtsAudio = null
let voiceTtsUrl = ''

// ── 对话模型多模态能力检测（2026-12）────────────────────────────────────────
// 结果挂在「跟随 / 使用对话模型」那个单选框的 dataset 上（state: supported / unsupported / unknown），
// 不用另存一份内存状态：renderModelSource 也能直接读，界面重画不会丢。
let capabilityLabels = { vision: '图片输入', asr: '语音识别', tts: '语音朗读' }

function capabilityInput(modality) {
  if (modality === 'vision') return document.getElementById('vision-follow')
  if (modality === 'tts') return document.getElementById('tts-follow')
  return document.querySelector('#speech-provider-choice input[value="deepseek"]')
}

function paintCapabilityNote(modality) {
  const input = capabilityInput(modality)
  const note = document.getElementById((modality === 'asr' ? 'speech-follow' : modality) + '-capability')
  if (!input || !note) return
  const state = input.dataset.capability || ''
  note.dataset.state = state
  if (state === 'checking') note.textContent = '正在检测当前对话模型是否支持' + capabilityLabels[modality] + '…'
  else note.textContent = input.dataset.capabilityMessage || ('尚未检测当前对话模型是否支持' + capabilityLabels[modality] + '。')
}

function resetCapability(modality) {
  const input = capabilityInput(modality)
  if (!input) return
  input.dataset.capability = ''
  input.dataset.capabilityMessage = ''
  paintCapabilityNote(modality)
  if (modality === 'asr') { if (voiceStatus) renderSpeechSettings(voiceStatus) }
  else renderModelSource(modality)
}

function resetCapabilities() {
  for (const modality of ['vision', 'asr', 'tts']) {
    const input = capabilityInput(modality)
    if (!input) continue
    input.dataset.capability = ''
    input.dataset.capabilityMessage = ''
  }
  paintCapabilityNote('asr')
  if (voiceStatus) renderSpeechSettings(voiceStatus)
  for (const id of ['vision', 'tts']) renderModelSource(id)
}

async function checkModelCapability(modality, { refresh = false } = {}) {
  const input = capabilityInput(modality)
  if (!input) return
  input.dataset.capability = 'checking'
  input.dataset.capabilityMessage = ''
  paintCapabilityNote(modality)
  if (modality === 'asr') { if (voiceStatus) renderSpeechSettings(voiceStatus) }
  else renderModelSource(modality)
  try {
    const r = await fetch(RECEIVER + '/api-config/capability', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modality, refresh }),
    })
    const d = await r.json().catch(() => null)
    if (!r.ok || !d?.ok) throw Error(d?.error || (r.status === 404 ? '本机程序尚未支持能力检测，请更新并重启 CoRead。' : '检测失败'))
    input.dataset.capability = d.state || 'unknown'
    input.dataset.capabilityMessage = d.message || ''
  } catch (error) {
    input.dataset.capability = 'unknown'
    input.dataset.capabilityMessage = String(error?.message || error || '能力检测失败')
  }
  paintCapabilityNote(modality)
  if (modality === 'asr') { if (voiceStatus) renderSpeechSettings(voiceStatus) }
  else renderModelSource(modality)
}

function ensureCapability(modality, options = {}) {
  const input = capabilityInput(modality)
  if (!input) return
  const state = input.dataset.capability || ''
  if (!options.refresh && ['supported', 'unsupported', 'checking'].includes(state)) return
  return checkModelCapability(modality, options)
}

globalThis.CoreadCapabilities = { ensure: ensureCapability, reset: resetCapabilities }

/** 让当前页签在横向滚动条里露出来（从工具箱直接打开「识图」时尤其需要）。 */
function ensureApiTabVisible(button) {
  if (!apiTabs || !button || !apiTabs.clientWidth) return
  const bar = apiTabs.getBoundingClientRect()
  const rect = button.getBoundingClientRect()
  if (rect.left < bar.left) apiTabs.scrollLeft -= bar.left - rect.left
  else if (rect.right > bar.right) apiTabs.scrollLeft += rect.right - bar.right
}

async function selectApiTab(tab) {
  apiPresets?.closeMenus()
  for (const button of apiTabButtons) {
    const selected = button === tab
    button.setAttribute('aria-selected', String(selected))
    button.tabIndex = selected ? 0 : -1
    document.getElementById(button.getAttribute('aria-controls')).hidden = !selected
  }
  clearTimeout(voiceStatusTimer)
  stopTtsPreview()
  if (tab.id === 'api-speech-tab' && !voiceStatus) {
    const apiStatus = document.getElementById('speech-api-status')
    const localStatus = document.getElementById('speech-local-status')
    if (apiStatus) { apiStatus.dataset.error = 'false'; apiStatus.textContent = '正在读取模型 API 状态…' }
    if (localStatus) { localStatus.dataset.error = 'false'; localStatus.textContent = '正在检测本地模型…' }
  }
  if (tab.id === 'api-embedding-tab') refreshEmbeddingStatus()
  if (tab.id === 'api-speech-tab') {
    refreshVoiceSettings()
    void ensureCapability('asr')
  }
  if (tab.id === 'api-vision-tab') {
    document.getElementById('vision-err').textContent = ''
    if (document.getElementById('vision-follow')?.checked) void ensureCapability('vision')
  }
  voicePreviewGeneration++
  if (tab.id === 'api-tts-tab') {
    document.getElementById('tts-err').textContent = ''
    void loadTtsSpeed()
    refreshVoiceSettings()
    scheduleVoices()
    if (document.getElementById('tts-follow')?.checked) void ensureCapability('tts')
  }
  const reveal = () => ensureApiTabVisible(tab)
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(reveal)
  else reveal()
}

async function refreshEmbeddingStatus() {
  const refresh = document.getElementById('api-embedding-refresh')
  if (!refresh || refresh.disabled) return
  const status = document.getElementById('api-embedding-status')
  const note = document.getElementById('api-embedding-note')
  const details = document.getElementById('api-embedding-details')
  refresh.disabled = true
  status.dataset.state = 'loading'
  status.textContent = '正在检查安装状态…'
  note.hidden = true
  details.hidden = true
  try {
    const response = await fetch(`${RECEIVER}/local-embedding-status`, { signal: AbortSignal.timeout(3000) })
    if (!response.ok) throw new Error('读取失败')
    const info = await response.json()
    const installed = info.modelFiles && info.runtimeFiles
    status.dataset.state = installed ? 'installed' : 'missing'
    status.textContent = installed ? '已安装' : (!info.modelFiles && !info.runtimeFiles ? '未安装' : '安装不完整')
    if (!installed) {
      const missing = !info.modelFiles && !info.runtimeFiles ? '模型文件和运行组件'
        : info.modelFiles ? '运行组件' : '模型文件'
      note.textContent = `未检测到${missing}。如果使用便携包，请重新解压完整的 CoRead 安装包。`
      note.hidden = false
    }
    document.getElementById('api-embedding-model').textContent = info.model
    document.getElementById('api-embedding-size-row').hidden = info.modelBytes == null
    document.getElementById('api-embedding-size').textContent = info.modelBytes == null ? '' : `约 ${Math.round(info.modelBytes / 1e6)} MB`
    document.getElementById('api-embedding-rule').textContent = `按相似度取前 ${info.maxCandidates} 个节点，不设分数门槛；再由大模型判断相关性`
    details.hidden = false
  } catch {
    status.dataset.state = 'unavailable'
    status.textContent = '无法读取安装状态'
    note.textContent = '请确认 CoRead 本机服务已启动，再刷新状态。'
    note.hidden = false
  } finally {
    refresh.disabled = false
  }
}

// ── 语音识别设置与朗读偏好 ─────────────────────────────────────────────
async function voiceRequest(route, body) {
  let response
  try {
    response = await fetch(`${RECEIVER}/speech/${route}`, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
  } catch {
    throw Error('CoRead 本机服务未连接，请先启动 CoRead。')
  }
  const data = await response.json().catch(() => null)
  if (!response.ok) throw Error(data?.error || '语音设置失败，请重试。')
  return data
}

function renderTtsSpeedChoice(speed) {
  const choice = document.getElementById('tts-speed-choice')
  if (!choice) return
  const checked = choice.querySelector(`input[value="${speed}"]`)
  if (checked) checked.checked = true
}

async function loadTtsSpeed() {
  let speed = 1
  try {
    const stored = await chrome.storage.local.get(TTS_SPEED_KEY)
    speed = normalizeTtsSpeed(stored?.[TTS_SPEED_KEY])
  } catch {}
  ttsSpeed = speed
  renderTtsSpeedChoice(speed)
  return speed
}

async function saveTtsSpeed(value) {
  const speed = normalizeTtsSpeed(value)
  const previous = ttsSpeed
  ttsSpeed = speed
  renderTtsSpeedChoice(speed)
  stopTtsPreview()
  stopReplySpeech()
  const testStatus = document.getElementById('tts-test-status')
  if (testStatus) { testStatus.dataset.error = 'false'; testStatus.textContent = '' }
  try {
    await chrome.storage.local.set({ [TTS_SPEED_KEY]: speed })
  } catch {
    ttsSpeed = previous
    renderTtsSpeedChoice(previous)
    showToast('语速保存失败，请重新加载 CoRead 扩展后再试。', true)
  }
}

function normalizedVoiceStatus(status) {
  const legacy = status?.provider === undefined
  return {
    ...status,
    provider: legacy ? 'local' : ['local', 'custom'].includes(status.provider) ? status.provider : 'deepseek',
    legacy,
    localReady: legacy ? !!status?.ready : !!status?.localReady,
    apiConfigured: status?.apiConfigured === true,
    asrConfigured: status?.asrConfigured === true,
    asrMissing: status?.asrMissing || '',
    speechProtocol: ['auto', 'deepseek', 'openai', 'custom'].includes(status?.speechProtocol) ? status.speechProtocol : 'auto',
    speechModel: status?.speechModel || '',
    speechTemplate: status?.speechTemplate || '',
    custom: {
      apiBase: status?.custom?.apiBase || '',
      hasApiKey: status?.custom?.hasApiKey === true,
      apiKeyMasked: status?.custom?.apiKeyMasked || '',
    },
    ttsConfigured: status?.ttsConfigured === true,
    ttsApiBase: status?.ttsApiBase || '',
    runtime: status?.runtime !== false,
    modelPresent: status?.modelPresent === true || (status?.modelPresent === undefined && status?.localReady === true),
    ttsVoice: status?.ttsVoice === 'tide' ? 'tide' : 'stella',
    modelSource: status?.modelSource === 'downloaded' || status?.modelSource === 'existing'
      ? status.modelSource : 'none',
  }
}

function voiceHost(apiBase) {
  try { return new URL(apiBase).host } catch { return String(apiBase || '') }
}

function setVoiceBusy(busy) {
  for (const id of ['speech-provider-choice']) {
    const group = document.getElementById(id)
    if (!group) continue
    for (const input of group.querySelectorAll('input')) input.disabled = busy
  }
  for (const id of ['speech-open-chat', 'speech-download', 'speech-remove', 'speech-local-recheck', 'tts-test']) {
    const element = document.getElementById(id)
    if (element) element.disabled = busy
  }
}

const SPEECH_PROTOCOL_HINTS = {
  auto: '自动：DeepSeek 官方地址用其语音接口，其余按 OpenAI 兼容尝试。',
  deepseek: '走服务商自己的 DeepSeek 语音接口（/v1/tools/asr），不需要识别模型。',
  openai: '走 OpenAI 兼容的 /audio/transcriptions 接口，需要填写识别模型（如 whisper-1）。',
  custom: '按自定义请求模板发送，body 里用 {{audio}} 带音频（base64 WAV）。',
}

function syncSpeechProtocolFields() {
  const protocol = document.getElementById('speech-protocol')?.value || 'auto'
  const row = document.getElementById('speech-template-row')
  if (row) row.hidden = protocol !== 'custom'
  const hint = document.getElementById('speech-protocol-hint')
  if (hint) hint.textContent = SPEECH_PROTOCOL_HINTS[protocol] || SPEECH_PROTOCOL_HINTS.auto
  const modelRow = document.getElementById('speech-model-row')
  if (modelRow) modelRow.hidden = protocol === 'deepseek'
}

function fillSpeechForm(status) {
  const set = (id, value) => {
    const el = document.getElementById(id)
    if (el && document.activeElement !== el) el.value = value ?? ''
  }
  set('speech-protocol', status.speechProtocol || 'auto')
  document.getElementById('speech-protocol')?.syncMenu?.()
  set('speech-model', status.speechModel || '')
  set('speech-template', status.speechTemplate || '')
  const custom = status.custom || {}
  set('speech-custom-base', custom.apiBase || '')
  renderKeyField('speech-custom-key', 'speech-custom-key-clear-wrap', 'speech-custom-key-clear', {
    saved: !!custom.hasApiKey, masked: custom.apiKeyMasked, placeholderWhenEmpty: '该服务的 API Key',
  })
  speechFormLoaded = true
  syncSpeechProtocolFields()
}

function renderSpeechSettings(status) {
  status = status || {}
  const choice = document.getElementById('speech-provider-choice')
  const provider = speechDraftProvider || status.provider || 'deepseek'
  if (choice) {
    const checked = choice.querySelector(`input[value="${provider}"]`)
    if (checked) checked.checked = true
    for (const input of choice.querySelectorAll('input')) {
      input.disabled = voiceSpeechPending || (input.value === 'deepseek' && input.dataset.capability === 'unsupported')
    }
  }
  const remote = document.getElementById('speech-remote-settings')
  const chatMissing = provider === 'deepseek' && !status.apiConfigured
  if (remote) remote.hidden = provider === 'local' || chatMissing
  const followPanel = document.getElementById('speech-follow-panel')
  if (followPanel) followPanel.hidden = provider !== 'deepseek'
  const localPanel = document.getElementById('speech-local-panel')
  if (localPanel) localPanel.hidden = provider !== 'local'
  const customFields = document.getElementById('speech-custom-fields')
  if (customFields) customFields.hidden = provider !== 'custom'
  syncSpeechProtocolFields()
  const followRow = document.getElementById('speech-follow-status-row')
  if (followRow) followRow.hidden = provider !== 'deepseek' || chatMissing
  if (provider === 'deepseek') paintCapabilityNote('asr')
  const apiStatus = document.getElementById('speech-api-status')
  const apiSummary = document.getElementById('speech-api-summary')
  const apiHost = voiceHost(status.apiBase)
  const savedProvider = status.provider || 'deepseek'
  if (apiStatus) {
    apiStatus.dataset.error = 'false'
    apiStatus.hidden = provider === 'local' || (provider === 'deepseek' && status.apiConfigured)
    if (provider === 'local') {
      apiStatus.textContent = ''
    } else if (provider === 'custom') {
      if (provider === savedProvider && status.asrConfigured) {
        apiStatus.textContent = '当前使用其他 API · ' + (voiceHost(status.custom?.apiBase) || '自填服务')
      } else if (provider === savedProvider && status.asrMissing) {
        apiStatus.textContent = status.asrMissing
        apiStatus.dataset.error = 'true'
      } else {
        apiStatus.textContent = '保存后按这里填写的地址、Key、模型和接口类型调用。'
      }
    } else if (chatMissing) {
      apiStatus.textContent = '尚未配置对话模型，请先填写 API 地址和 Key。'
    } else {
      apiStatus.textContent = ''
    }
  }
  if (apiSummary) {
    apiSummary.hidden = chatMissing
    apiSummary.textContent = `沿用对话模型（${apiHost || '对话模型 API'}）的地址和 Key；音频交给该服务商识别并计费。`
  }
  const apiLink = document.getElementById('speech-open-chat')
  if (apiLink) {
    apiLink.hidden = provider !== 'deepseek' || status.apiConfigured
    apiLink.disabled = voiceSpeechPending
  }
  const localStatus = document.getElementById('speech-local-status')
  if (localStatus) {
    localStatus.dataset.error = 'false'
    if (status.downloading) {
      localStatus.textContent = '正在下载 ' + Math.round((status.progress || 0) / 1e6)
        + ' / ' + Math.round((status.total || 0) / 1e6) + ' MB'
    } else if (!status.runtime) {
      localStatus.textContent = '未检测到语音运行组件，请更新 CoRead'
      localStatus.dataset.error = 'true'
    } else if (status.localReady) {
      localStatus.textContent = status.modelSource === 'existing'
        ? '已检测到本机已有的模型，可直接使用；它不归 CoRead 下载，不会在这里卸载。'
        : '模型已就绪。保存后开始离线识别，音频留在本机。'
    } else if (status.error) {
      localStatus.textContent = status.error
      localStatus.dataset.error = 'true'
    } else {
      localStatus.textContent = '下载完成后可选用本机离线识别，音频不会上传。'
    }
  }
  const progress = document.getElementById('speech-download-progress')
  if (progress) {
    progress.hidden = !status.downloading
    progress.max = status.total || 1
    progress.value = status.progress || 0
  }
  const download = document.getElementById('speech-download')
  if (download) {
    // 模型文件还没到位就必须让用户看到下载入口；运行组件缺失只影响识别，不挡下载。
    download.hidden = status.downloading || status.localReady || status.modelPresent
    download.disabled = voiceSpeechPending
    download.textContent = status.error ? '重试下载' : '下载模型 · 241 MB'
  }
  const remove = document.getElementById('speech-remove')
  if (remove) {
    remove.hidden = status.downloading || status.modelSource !== 'downloaded'
    remove.disabled = voiceSpeechPending
  }
  const recheck = document.getElementById('speech-local-recheck')
  if (recheck) recheck.disabled = voiceSpeechPending || status.downloading
  const followRadio = capabilityInput('asr')
  const save = document.getElementById('speech-save-btn')
  if (save) save.disabled = voiceSpeechPending || chatMissing || (provider === 'local' && !status.localReady)
    || (provider === 'deepseek' && followRadio?.dataset.capability === 'unsupported')
  const capabilityRecheck = document.getElementById('speech-capability-recheck')
  if (capabilityRecheck) capabilityRecheck.disabled = voiceSpeechPending
}

function renderTtsSettings() {
  const test = document.getElementById('tts-test')
  if (!test) return
  const follow = document.getElementById('tts-follow')
  const unsupported = !!(follow?.checked && (follow.dataset.supported === 'false' || follow.dataset.capability === 'unsupported'))
  test.disabled = voiceTtsPending || unsupported
}

function renderVoiceSettings(status) {
  renderSpeechSettings(status)
  renderTtsSettings(status)
}

function setVoiceStatusError(message) {
  for (const id of ['speech-api-status', 'speech-local-status']) {
    const element = document.getElementById(id)
    if (!element) continue
    element.dataset.error = 'true'
    element.textContent = message
  }
}

function scheduleVoiceStatusRefresh(status) {
  clearTimeout(voiceStatusTimer)
  const modalOpen = apiOverlay?.classList.contains('on')
  const speechVisible = modalOpen && !document.getElementById('api-speech-page')?.hidden
  if (status.downloading && speechVisible) {
    voiceStatusTimer = setTimeout(() => { void refreshVoiceSettings() }, 600)
  }
}

async function refreshVoiceSettings() {
  try {
    const status = normalizedVoiceStatus(await voiceRequest('status'))
    voiceStatus = status
    if (speechDraftProvider === null) speechDraftProvider = status.provider
    if (!speechFormLoaded) fillSpeechForm(status)
    renderVoiceSettings(status)
    scheduleVoiceStatusRefresh(status)
  } catch (error) {
    clearTimeout(voiceStatusTimer)
    setVoiceStatusError(String(error?.message || '无法读取语音设置'))
  }
}

async function downloadSpeechModel() {
  if (voiceSpeechPending) return
  voiceSpeechPending = true
  setVoiceBusy(true)
  try {
    const status = normalizedVoiceStatus(await voiceRequest('download', {}))
    voiceStatus = status
    renderVoiceSettings(status)
    scheduleVoiceStatusRefresh(status)
  } catch (error) {
    showToast(String(error?.message || '模型下载失败，请重试。'), true)
  } finally {
    voiceSpeechPending = false
    if (voiceStatus) renderVoiceSettings(voiceStatus)
    else setVoiceBusy(false)
  }
}

async function removeSpeechModel() {
  if (voiceSpeechPending) return
  voiceSpeechPending = true
  setVoiceBusy(true)
  try {
    const status = normalizedVoiceStatus(await voiceRequest('remove', {}))
    voiceStatus = status
    if (speechDraftProvider === 'local' && status.provider !== 'local') speechDraftProvider = null
    renderVoiceSettings(status)
    scheduleVoiceStatusRefresh(status)
    showToast(status.switchedToCloud
      ? '已卸载 CoRead 下载的语音模型，识别方式已切回云端'
      : '已卸载 CoRead 下载的语音模型')
  } catch (error) {
    showToast(String(error?.message || '卸载模型失败，请重试。'), true)
  } finally {
    voiceSpeechPending = false
    if (voiceStatus) renderVoiceSettings(voiceStatus)
    else setVoiceBusy(false)
  }
}

async function recheckLocalSpeech() {
  if (voiceSpeechPending) return
  voiceSpeechPending = true
  setVoiceBusy(true)
  const localStatus = document.getElementById('speech-local-status')
  if (localStatus) {
    localStatus.dataset.error = 'false'
    localStatus.textContent = '正在检测本地模型…'
  }
  let failure = ''
  try {
    const status = normalizedVoiceStatus(await voiceRequest('status'))
    voiceStatus = status
    renderVoiceSettings(status)
    scheduleVoiceStatusRefresh(status)
  } catch (error) {
    failure = String(error?.message || '检测本地模型失败，请重试。')
  } finally {
    voiceSpeechPending = false
    if (voiceStatus) renderVoiceSettings(voiceStatus)
    else setVoiceBusy(false)
    if (failure) {
      if (localStatus) {
        localStatus.dataset.error = 'true'
        localStatus.textContent = failure
      }
      showToast(failure, true)
    }
  }
}

function stopTtsPreview() {
  if (voiceTtsAudio) {
    voiceTtsAudio.onended = null
    voiceTtsAudio.onerror = null
    voiceTtsAudio.pause()
    voiceTtsAudio.src = ''
    voiceTtsAudio = null
  }
  if (voiceTtsUrl) {
    URL.revokeObjectURL(voiceTtsUrl)
    voiceTtsUrl = ''
  }
}

async function playTtsBlob(blob, speed = 1) {
  stopTtsPreview()
  voiceTtsUrl = URL.createObjectURL(blob)
  const audio = new Audio(voiceTtsUrl)
  voiceTtsAudio = audio
  audio.preservesPitch = true
  audio.playbackRate = normalizeTtsSpeed(speed)
  audio.onended = () => {
    const status = document.getElementById('tts-test-status')
    if (status) { status.dataset.error = 'false'; status.textContent = '已播放' }
    stopTtsPreview()
  }
  audio.onerror = () => {
    const status = document.getElementById('tts-test-status')
    if (status) { status.dataset.error = 'true'; status.textContent = '音频无法播放。' }
    stopTtsPreview()
  }
  try {
    await audio.play()
  } catch {
    stopTtsPreview()
    throw Error('音频无法播放。')
  }
}

async function testTts() {
  if (voiceTtsPending) return
  const speed = normalizeTtsSpeed(document.querySelector('#tts-speed-choice input:checked')?.value)
  const testStatus = document.getElementById('tts-test-status')
  voiceTtsPending = true
  setVoiceBusy(true)
  stopTtsPreview()
  stopReplySpeech()
  if (testStatus) { testStatus.dataset.error = 'false'; testStatus.textContent = '正在合成…' }
  try {
    // 试听只播放，不保存：把当前表单里还没保存的地址 / Key / 模型 / 音色直接交给预览接口。
    const response = await fetch(`${RECEIVER}/speech/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ttsFormPayload()),
    })
    if (!response.ok) {
      const data = await response.json().catch(() => null)
      throw Error(data?.error || '语音合成失败，请重试。')
    }
    const blob = await response.blob()
    if (!blob.size) throw Error('语音合成没有返回音频。')
    await playTtsBlob(blob, speed)
    if (testStatus) testStatus.textContent = '正在播放…'
  } catch (error) {
    if (testStatus) {
      testStatus.dataset.error = 'true'
      testStatus.textContent = String(error?.message || '语音合成失败')
    }
  } finally {
    voiceTtsPending = false
    if (voiceStatus) renderVoiceSettings(voiceStatus)
    else setVoiceBusy(false)
  }
}

function openApiConfig(tabId = 'api-chat-tab') {
  returnVoicePicker()
  if (moreMenu) moreMenu.classList.remove('on')
  if (!apiOverlay) return
  speechDraftProvider = null
  speechFormLoaded = false
  const target = apiTabButtons.find(button => button.id === tabId) || apiTabButtons[0]
  if (target) selectApiTab(target)
  apiOverlay.classList.add('on')
  const errEl = document.getElementById('api-err')
  if (errEl) errEl.textContent = ''
  const visionErr = document.getElementById('vision-err')
  if (visionErr) visionErr.textContent = ''
}

function closeApiConfig() {
  voicePreviewGeneration++
  apiPresets?.closeMenus()   // 下拉还开着就把弹窗关了时，别让它留到下一次打开
  clearTimeout(voiceStatusTimer)
  stopTtsPreview()
  speechDraftProvider = null
  speechFormLoaded = false
  apiOverlay?.classList.remove('on')
}

// 语音输入 / 视频转写在识别方式未就绪时，直接把设置开到「语音识别」页签。
window.CoreadOpenSpeechRecognition = () => openApiConfig('api-speech-tab')

// 拉当前生效配置；接收端未响应返回 null（与"确认未配置"区分开）
async function fetchApiConfig() {
  try {
    const r = await fetch(`${RECEIVER}/api-config`)
    if (!r.ok) throw new Error('bad status')
    const cfg = await r.json()
    return cfg && typeof cfg === 'object' ? cfg : null
  } catch { return null }
}

// Key 输入框只显示掩码占位，绝不把 Key 填进 value（2026-12：接口已不再返回明文 Key）。
// 已保存时显示“清除”复选框；输入框留空 = 不改动已保存的 Key。
function renderKeyField(inputId, clearWrapId, clearId, { saved, masked, placeholderWhenEmpty }) {
  const input = document.getElementById(inputId)
  const wrap = document.getElementById(clearWrapId)
  const clear = document.getElementById(clearId)
  if (input) {
    input.value = ''
    input.dataset.hasKey = saved ? '1' : '0'
    input.placeholder = saved ? '已保存 ' + (masked || '••••') + '；留空不修改' : placeholderWhenEmpty
  }
  if (clear) clear.checked = false
  if (wrap) wrap.hidden = !saved
}

function fillApiForm(cfg) {
  const base = document.getElementById('api-base')
  const model = document.getElementById('api-model')
  if (base) base.value = (cfg && cfg.apiBase) || ''
  if (model) model.value = (cfg && cfg.model) || ''
  renderKeyField('api-key', 'api-key-clear-wrap', 'api-key-clear', {
    saved: !!(cfg && cfg.hasApiKey),
    masked: cfg && cfg.apiKeyMasked,
    placeholderWhenEmpty: 'sk-…',
  })
}

// 用现有选项作为数据源，菜单和地址预设共用视觉样式。
function installSpeechMenu(select, label) {
  const box = document.createElement('div')
  box.className = 'speech-menu'
  const trigger = document.createElement('button')
  trigger.type = 'button'
  trigger.id = select.id + '-trigger'
  trigger.setAttribute('aria-haspopup','listbox')
  trigger.setAttribute('aria-expanded','false')
  const pop = document.createElement('div')
  pop.id = select.id + '-options'
  pop.className = 'api-combo-pop'
  pop.setAttribute('role','listbox')
  pop.setAttribute('aria-label',label)
  trigger.setAttribute('aria-controls',pop.id)
  pop.hidden = true
  select.before(box)
  box.append(trigger,pop)
  select.labels[0]?.setAttribute('for',trigger.id)
  select.classList.add('speech-menu-source')
  function sync() {
    box.hidden = select.hidden
    trigger.textContent = select.selectedOptions[0]?.textContent || ''
    trigger.setAttribute('aria-label',label+'，'+trigger.textContent)
  }
  function close() {
    pop.hidden = true
    trigger.setAttribute('aria-expanded','false')
  }
  function open() {
    pop.replaceChildren()
    for (const option of select.options) {
      const item = document.createElement('button')
      item.type = 'button'
      item.className = 'api-combo-item' + (option.selected ? ' on' : '')
      item.setAttribute('role','option')
      item.setAttribute('aria-selected',String(option.selected))
      item.textContent = option.textContent
      item.onclick = () => {
        close()
        trigger.focus()
        if (select.value === option.value) return
        select.value = option.value
        sync()
        for (const event of ['input','change']) select.dispatchEvent(new Event(event,{bubbles:true}))
      }
      pop.append(item)
    }
    pop.hidden = false
    trigger.setAttribute('aria-expanded','true')
    const bounds = box.getBoundingClientRect()
    const panel = box.closest('.api-panel').getBoundingClientRect()
    const below = panel.bottom - bounds.bottom - (box.closest('#api-tts-page') ? 66 : 8)
    const above = bounds.top - panel.top - 8
    const up = below < pop.scrollHeight + 8 && above > below
    pop.classList.toggle('up',up)
    pop.style.maxHeight = Math.max(64,up ? above : below) + 'px'
    pop.querySelector('.on')?.focus({preventScroll:true})
  }
  trigger.onclick = () => pop.hidden ? open() : close()
  box.addEventListener('keydown',event=>{
    const key = event.key
    if (key === 'Escape' && !pop.hidden) {
      event.preventDefault()
      event.stopPropagation()
      close()
      trigger.focus()
    } else if (['ArrowUp','ArrowDown','Home','End'].includes(key)) {
      event.preventDefault()
      if (pop.hidden) return open()
      const items = [...pop.children]
      const next = items.indexOf(document.activeElement) + (key === 'ArrowUp' ? -1 : 1)
      items[key === 'Home' ? 0 : key === 'End' ? items.length-1 : (next+items.length)%items.length].focus()
    }
  })
  box.addEventListener('focusout',e=>{ if (!box.contains(e.relatedTarget)) close() })
  document.addEventListener('pointerdown',e=>{ if (!box.contains(e.target)) close() })
  select.addEventListener('change',sync)
  new MutationObserver(sync).observe(select,{childList:true,subtree:true,attributes:true,attributeFilter:['hidden']})
  select.syncMenu = sync
  sync()
}
installSpeechMenu(document.getElementById('tts-type'),'服务')
installSpeechMenu(document.getElementById('tts-filter'),'筛选音色')
installSpeechMenu(document.getElementById('speech-protocol'),'接口类型')


function renderModelSource(id) {
  const input = document.getElementById(id+'-follow')
  const follow = input.checked
  document.getElementById(id+'-linked').hidden = !follow
  document.getElementById(id+'-separate').hidden = follow
  const row = document.getElementById(id+'-capability-row')
  const note = document.getElementById(id+'-capability')
  if (row) row.hidden = !follow
  if (note && follow) {
    const label = id === 'tts' ? '语音朗读' : '图片输入'
    const state = input.dataset.capability || ''
    note.dataset.state = state
    note.textContent = state === 'checking' ? '正在检测当前对话模型是否支持' + label + '…'
      : (input.dataset.capabilityMessage || ('尚未检测当前对话模型是否支持' + label + '。'))
  }
  const unsupported = follow && (input.dataset.supported === 'false' || input.dataset.capability === 'unsupported')
  document.getElementById(id+'-save-btn').disabled = unsupported
  if (id === 'tts') {
    voiceField('advanced').hidden = follow
    voiceField('model-picker').hidden = unsupported
    renderTtsSettings()
  }
}
function fillModelSource(id,cfg) {
  const follow = document.getElementById(id+'-follow')
  const enabled = typeof cfg?.[id]?.followChat === 'boolean'
  follow.dataset.supported = String(enabled)
  document.getElementById(id+'-source-note').hidden = enabled
  document.getElementById(id+'-independent').checked = !cfg?.[id]?.followChat
  follow.checked = !!cfg?.[id]?.followChat
  document.getElementById(id+'-linked-host').textContent = voiceHost(cfg?.apiBase) || '尚未配置'
  document.getElementById(id+'-linked-model').textContent = cfg?.model || '尚未配置'
  renderModelSource(id)
}
for (const id of ['tts','vision']) {
  document.getElementById(id+'-source')?.addEventListener('change',()=>{
    renderModelSource(id)
    const input = document.getElementById(id+'-follow')
    if (input.checked) globalThis.CoreadCapabilities?.ensure(id)
    if (input.checked && input.dataset.supported === 'false') {
      fetchApiConfig().then(cfg=>{
        if (typeof cfg?.[id]?.followChat !== 'boolean' || !input.checked) return
        input.dataset.supported = 'true'
        document.getElementById(id+'-source-note').hidden = true
        renderModelSource(id)
        if (id === 'tts') scheduleVoices()
      })
    }
    if (id !== 'tts') return
    const field = voiceField('speaker')
    const follow = voiceField('follow').checked
    field.dataset[follow ? 'independent' : 'follow'] = field.value
    field.value = field.dataset[follow ? 'follow' : 'independent'] || ''
    voiceField('picker').open = false
    voiceField('search').value = ''
    if (!voiceField('model-picker').hidden) scheduleVoices()
  })
}
function fillVisionForm(cfg) {
  fillModelSource('vision',cfg)
  const custom = cfg?.vision?.custom || {}
  const set = (id, value) => {
    const el = document.getElementById(id)
    if (el && document.activeElement !== el) el.value = value || ''
  }
  set('vision-base', custom.apiBase)
  set('vision-model', custom.model)
  const base = document.getElementById('vision-base')
  const model = document.getElementById('vision-model')
  if (base) base.placeholder = cfg?.apiBase ? '沿用对话模型：' + cfg.apiBase : '沿用对话模型的地址'
  if (model) model.placeholder = cfg?.model ? '沿用对话模型：' + cfg.model : '沿用对话模型（需支持图片输入）'
  renderKeyField('vision-key', 'vision-key-clear-wrap', 'vision-key-clear', {
    saved: !!custom.hasApiKey,
    masked: custom.apiKeyMasked,
    placeholderWhenEmpty: cfg?.hasApiKey ? '沿用对话模型的 Key（对话页已填写）' : '沿用对话模型的 Key',
  })
}
function fillTtsForm(cfg) {
  fillModelSource('tts',cfg)
  const custom = cfg?.tts?.custom || {}
  const set = (id, value) => {
    const el = document.getElementById(id)
    if (el && document.activeElement !== el) el.value = value || ''
  }
  set('tts-base', custom.apiBase)
  set('tts-model', custom.model)
  const speech = custom.speech || {}
  set('tts-type', speech.type || 'auto')
  voiceField('type').syncMenu?.()
  voiceField('speaker').dataset.independent = speech.voice || ''
  voiceField('speaker').dataset.follow = cfg?.tts?.followVoice || ''
  set('tts-speaker', cfg?.tts?.followChat ? cfg.tts.followVoice : speech.voice)
  set('tts-resource', speech.resource)
  set('tts-template', speech.template || JSON.stringify({
    headers: { Authorization: 'Bearer {{key}}' },
    body: { model: '{{model}}', input: '{{text}}', voice: '{{voice}}', response_format: 'pcm' },
    response: 'pcm'
  }, null, 2))
  const advanced = document.getElementById('tts-advanced')
  if (advanced) advanced.open = speech.type === 'custom'
  voiceField('custom-fields').hidden = speech.type !== 'custom'
  voiceField('picker').open = false
  voiceField('filter').value = ''
  voiceField('search').value = ''
  voiceField('sample-status').textContent = ''
  if (!document.getElementById('api-tts-page').hidden) scheduleVoices()
  const base = document.getElementById('tts-base')
  const model = document.getElementById('tts-model')
  if (base) base.placeholder = cfg?.apiBase ? '沿用对话模型：' + cfg.apiBase : '沿用对话模型的地址'
  if (model) model.placeholder = cfg?.model ? '沿用对话模型：' + cfg.model : '沿用对话模型'
  renderKeyField('tts-key', 'tts-key-clear-wrap', 'tts-key-clear', {
    saved: !!custom.hasApiKey,
    masked: custom.apiKeyMasked,
    placeholderWhenEmpty: cfg?.hasApiKey ? '沿用对话模型的 Key（对话页已填写）' : '沿用对话模型的 Key',
  })
}

// Key 输入框与“清除”复选框互斥：勾了清除就把输入框清空；开始输入新 Key 就取消清除。
function bindKeyField(inputId, clearId) {
  const input = document.getElementById(inputId)
  const clear = document.getElementById(clearId)
  input?.addEventListener('input', () => { if (clear && clear.checked && input.value.trim()) clear.checked = false })
  clear?.addEventListener('change', () => { if (clear.checked && input) input.value = '' })
}
for (const [inputId, clearId] of [['api-key', 'api-key-clear'], ['vision-key', 'vision-key-clear'], ['tts-key', 'tts-key-clear'], ['speech-custom-key', 'speech-custom-key-clear']]) {
  bindKeyField(inputId, clearId)
}

// ── 预设地址 / 模型（2026-10-21）──────────────────────────────────────────────
// 候选值写在 sidebar.html 的两条 <datalist> 里，联动逻辑在 extension/api-presets.js
// （单独文件，理由见那边的注释）。这里只做转发：
//   · 预设是加速项，不是必需项 —— 那个文件没加载成功就退化为"不补默认值、不联动"，
//     弹窗照常能开、能存（否则一个可选文件会把整个配置入口带塌）。
const apiPresets = window.CoreadApiPresets || null
apiPresets?.install()          // 地址 ↔ 模型联动（接线在 api-presets.js 里，只有一处）
function applyApiPresetDefaults() { apiPresets?.applyDefaults() }

// 菜单项状态文案：已配置=绿（带模型名）/ 未配置=灰 / 接收端未连=灰
function renderApiStatus(cfg) {
  if (typeof cfg?.configured === 'boolean') globalThis.CoreadUsage?.modelStatus(cfg.configured)
  const desc = document.getElementById('mm-api-desc')
  if (!desc) return
  if (!cfg) { desc.textContent = '本机服务未连接'; desc.classList.remove('ok'); return }
  if (cfg.configured) { desc.textContent = '已配置 · ' + (cfg.model || ''); desc.classList.add('ok'); return }
  desc.textContent = '未配置，点这里填写'
  desc.classList.remove('ok')
}

async function refreshApiStatus() {
  renderApiStatus(await fetchApiConfig())
}

// 打开配置弹窗：firstRun = 未配置时的引导态（多一行说明）
function showApiConfigModal(cfg, firstRun, tabId) {
  /**
   * ⚠️ source === 'none' 表示**什么都没配过**。这时后端返回的 model 不是用户填的，
   * 而是 lib/api-config.js 的兜底默认值（以前是 gpt-4o，2026-10-21 用户报"还有那个
   * gpt 的默认文字"就是它）。照抄进输入框会造出两个错：
   *   ① 看起来"已经配了模型"，其实一个字节都没存过；
   *   ② 它非空 → 下面的预设预填以为用户填过，于是 DeepSeek 那两行填不进来。
   * 所以这种状态下先清空，再让预设预填。
   */
  if (cfg) {
    const chatView = cfg.source === 'none' ? { ...cfg, apiBase: '', model: '', hasApiKey: false, apiKeyMasked: '' } : cfg
    fillApiForm(chatView)
  } else {
    fillApiForm(null)
  }
  fillVisionForm(cfg)
  fillTtsForm(cfg)
  applyApiPresetDefaults()   // 空着的字段补预设（已有值一律不动）
  const first = document.getElementById('api-first')
  if (first) first.hidden = !firstRun
  const src = document.getElementById('api-src')
  if (src) src.hidden = !(cfg && cfg.source === 'env')
  openApiConfig(tabId || 'api-chat-tab')
}

// 打开插件时检查一次：确认"未配置"才自动弹窗，并把已填的部分配置预填进输入框
async function checkApiConfigOnOpen() {
  const cfg = await fetchApiConfig()
  renderApiStatus(cfg)
  if (cfg && !cfg.configured) showApiConfigModal(cfg, true)
}

async function saveApiConfig() {
  const btn = document.getElementById('api-save-btn')
  const errEl = document.getElementById('api-err')
  const keyInput = (document.getElementById('api-key')?.value || '').trim()
  const clearKey = document.getElementById('api-key-clear')?.checked === true
  const hasSavedKey = document.getElementById('api-key')?.dataset.hasKey === '1'
  const payload = {
    apiBase: (document.getElementById('api-base')?.value || '').trim(),
    model: (document.getElementById('api-model')?.value || '').trim(),
  }
  // 留空 = 不改已保存的 Key；填了才发新值；勾选清除才显式要求写空。
  if (keyInput) payload.apiKey = keyInput
  else if (clearKey) payload.clearApiKey = true
  const fail = (msg) => { if (errEl) errEl.textContent = msg }
  fail('')
  // 前端只拦"空值"，URL 合法性等以后端校验为准（单一真源在 lib/api-config.js）
  if (!payload.apiBase || !payload.model || !(keyInput || (!clearKey && hasSavedKey))) {
    fail('请填写 API 地址、API Key 和模型名')
    return
  }
  if (btn) btn.disabled = true
  try {
    const r = await fetch(`${RECEIVER}/api-config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const d = await r.json().catch(() => null)
    if (!r.ok || !d || !d.ok) throw new Error((d && d.error) || '保存失败')
    renderApiStatus({ configured: d.configured === true, model: d.model || payload.model })
    resetCapabilities()
    closeApiConfig()
    showToast('模型 API 已保存，立即生效')
  } catch (e) {
    const msg = (e && e.message) ? e.message : '保存失败'
    fail(/fetch|network/i.test(msg) ? 'CoRead 本机服务未连接，保存失败。请先启动 CoRead。' : msg)
  } finally {
    if (btn) btn.disabled = false
  }
}

async function saveVisionConfig() {
  const btn = document.getElementById('vision-save-btn')
  const errEl = document.getElementById('vision-err')
  const keyInput = (document.getElementById('vision-key')?.value || '').trim()
  const clearKey = document.getElementById('vision-key-clear')?.checked === true
  const payload = {
    visionBase: (document.getElementById('vision-base')?.value || '').trim(),
    visionModel: (document.getElementById('vision-model')?.value || '').trim(),
  }
  payload.followChat = document.getElementById('vision-follow')?.checked === true
  if (keyInput) payload.visionKey = keyInput
  else if (clearKey) payload.clearVisionKey = true
  const fail = (msg) => { if (errEl) errEl.textContent = msg }
  fail('')
  // 三项都允许留空（= 沿用对话模型）；URL 合法性由后端统一校验。
  if (btn) btn.disabled = true
  try {
    const r = await fetch(`${RECEIVER}/api-config/vision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload.followChat ? {followChat:true} : payload),
    })
    const d = await r.json().catch(() => null)
    if (!r.ok || !d || !d.ok) throw new Error((d && d.error) || '保存失败')
    closeApiConfig()
    showToast('识图设置已保存，立即生效')
  } catch (e) {
    const msg = (e && e.message) ? e.message : '保存失败'
    fail(/fetch|network/i.test(msg) ? 'CoRead 本机服务未连接，保存失败。请先启动 CoRead。' : msg)
  } finally {
    if (btn) btn.disabled = false
  }
}

document.getElementById('mm-api-config')?.addEventListener('click', async () => {
  if (moreMenu) moreMenu.classList.remove('on')
  const cfg = await fetchApiConfig()
  showApiConfigModal(cfg, false)
  if (!cfg) {
    const errEl = document.getElementById('api-err')
    if (errEl) errEl.textContent = 'CoRead 本机服务未连接，无法读取或保存配置。请先启动 CoRead。'
  }
})
document.getElementById('api-save-btn')?.addEventListener('click', saveApiConfig)
document.getElementById('vision-save-btn')?.addEventListener('click', saveVisionConfig)
async function saveSpeechSettings() {
  const provider = speechDraftProvider || voiceStatus?.provider || 'deepseek'
  if (voiceSpeechPending) return
  if (provider === 'local' && !voiceStatus?.localReady) return
  const followRadio = capabilityInput('asr')
  if (provider === 'deepseek' && followRadio?.dataset.capability === 'unsupported') return
  voiceSpeechPending = true
  renderSpeechSettings(voiceStatus)
  try {
    const payload = {
      provider,
      protocol: document.getElementById('speech-protocol')?.value || 'auto',
      model: (document.getElementById('speech-model')?.value || '').trim(),
      template: document.getElementById('speech-template')?.value || '',
      customBase: (document.getElementById('speech-custom-base')?.value || '').trim(),
    }
    const keyInput = (document.getElementById('speech-custom-key')?.value || '').trim()
    if (keyInput) payload.customKey = keyInput
    if (document.getElementById('speech-custom-key-clear')?.checked === true) payload.clearCustomKey = true
    const status = normalizedVoiceStatus(await voiceRequest('settings', payload))
    voiceStatus = status
    resetCapability('asr')
    closeApiConfig()
    showToast(provider === 'local' ? '已切换为本机语音识别'
      : provider === 'custom' ? '已保存其他 API 的语音识别设置' : '语音识别已使用对话模型')
  } catch (error) {
    showToast(String(error?.message || '保存语音识别设置失败'), true)
  } finally {
    voiceSpeechPending = false
    if (voiceStatus && apiOverlay?.classList.contains('on')) renderVoiceSettings(voiceStatus)
  }
}
document.getElementById('tts-type')?.addEventListener('change', event => {
  voiceField('custom-fields').hidden = event.target.value !== 'custom'
  if (event.target.value === 'custom') document.getElementById('tts-advanced').open = true
})
let toolboxVoiceConfig = null
let toolboxVoiceSaving = false

function returnVoicePicker() {
  if (!voiceField('tool-picker') || !voiceField('tool-picker').contains(voiceField('picker'))) return
  voicePreviewGeneration++
  voiceListGeneration++
  clearTimeout(voiceListTimer)
  stopTtsPreview()
  voiceField('model-picker').append(voiceField('picker'))
  toolboxVoiceConfig = null
}

async function loadToolboxVoices() {
  const host = voiceField('tool-picker')
  host.append(voiceField('picker'))
  voiceField('picker').open = false
  voiceField('picker-title').textContent = '读取中…'
  voiceField('list').replaceChildren()
  const generation = ++voiceListGeneration
  const cfg = await fetchApiConfig()
  if (generation !== voiceListGeneration) return
  if (!cfg?.tts) {
    voiceField('picker-title').textContent = '暂时无法读取'
    voiceField('catalog').textContent = '请检查本机程序。'
    return
  }
  toolboxVoiceConfig = cfg.tts
  fillTtsForm(cfg)
  scheduleVoices()
}

async function applyToolboxVoice(id) {
  if (toolboxVoiceSaving || !toolboxVoiceConfig) return
  toolboxVoiceSaving = true
  const saved = toolboxVoiceConfig
  const provider = voiceListType
  const note = voiceField('sample-status')
  try {
    const current = await fetchApiConfig()
    if (saved !== toolboxVoiceConfig) return
    if (JSON.stringify(current?.tts) !== JSON.stringify(saved)) {
      showToast('朗读设置已变化，请重新选择音色。')
      return loadToolboxVoices()
    }
    if (provider === 'deepseek') {
      await voiceRequest('tts-voice',{voice:id})
    } else {
      const c = saved.custom
      const speech = {...(c.speech || {type:'auto'}),voice:id}
      const r = await fetch(RECEIVER + '/api-config/tts',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify(saved.followChat ? {followChat:true,speech:{type:'auto',voice:id}} : {ttsBase:c.apiBase,ttsModel:c.model,speech})})
      const data = await r.json()
      if (!r.ok || !data.ok || (!saved.followChat && data.tts?.custom?.speech?.voice !== id)) throw Error(data.error || '请更新本机程序后再试。')
      if (saved.followChat) saved.followVoice = id
      else saved.custom = data.tts.custom
    }
    if (saved !== toolboxVoiceConfig) return
    stopReplySpeech()
    voicePreviewGeneration++
    stopTtsPreview()
    voiceField('speaker').value = id
    voiceField('picker').open = false
    voiceField('test-status').textContent = ''
    note.textContent = ''
    renderVoiceList()
  } catch (e) {
    if (saved === toolboxVoiceConfig) note.textContent = e.message
  } finally { toolboxVoiceSaving = false }
}

let voiceListGeneration = 0
let voicePreviewGeneration = 0
let voiceListTimer
let availableVoices = []
let voiceListType = ''
const voiceField = id => document.getElementById('tts-' + id)

function matchesVoice(v, query, filter) {
  return (!filter || (filter === '方言' ? v.dialect : v.gender === filter)) &&
    [v.name,v.id,v.language,v.scene].join(' ').toLowerCase().includes(query.trim().toLowerCase())
}

function renderVoiceList() {
  const list = voiceField('list')
  const speaker = voiceField('speaker')
  const defaultId = {doubao:'multi_female_tuanzi_v3_uranus_bigtts',openai:'alloy',deepseek:'stella'}[voiceListType]
  const selected = availableVoices.find(v=>v.id === (speaker.value || defaultId))
  voiceField('picker-title').textContent = selected ? selected.name : speaker.value || '默认'
  list.replaceChildren()
  for (const v of availableVoices) {
    if (!matchesVoice(v,voiceField('search').value,voiceField('filter').value)) continue
    const row = document.createElement('div')
    const choose = document.createElement('button')
    choose.type = 'button'
    choose.title = v.id
    choose.setAttribute('aria-pressed',String(selected === v))
    choose.textContent = (selected === v ? '✓ ' : '') + [v.name,v.language].filter(Boolean).join(' · ')
    choose.onclick = () => {
      if (voiceField('picker').parentElement === voiceField('tool-picker')) return applyToolboxVoice(v.id)
      speaker.value = v.id
      renderVoiceList()
      voiceField('picker').open = false
    }
    const play = document.createElement('button')
    play.type = 'button'
    play.textContent = v.sample ? '试听' : '合成试听'
    play.setAttribute('aria-label',play.textContent + ' ' + v.name)
    play.onclick = () => previewVoice(v)
    row.append(choose,play)
    list.append(row)
  }
  if (!list.childElementCount) list.textContent = '没有匹配的音色，可手填编号。'
}

async function previewVoice(v) {
  const generation = ++voicePreviewGeneration
  stopTtsPreview()
  stopReplySpeech()
  const status = voiceField('sample-status')
  status.textContent = '加载中…'
  try {
    if (v.sample) {
      if (new URL(v.sample).origin !== 'https://portal.volccdn.com') throw Error('样例来源无效')
      const audio = new Audio(v.sample)
      voiceTtsAudio = audio
      audio.onended = () => { status.textContent = ''; stopTtsPreview() }
      audio.onerror = () => { status.textContent = '样例不可用，可选中后点「试听」。' }
      await audio.play()
    } else {
      const payload = ttsFormPayload()
      payload.speech.voice = v.id
      const r = await fetch(RECEIVER + '/speech/preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)})
      if (!r.ok) throw Error((await r.json()).error || '试听失败')
      const blob = await r.blob()
      if (generation !== voicePreviewGeneration) return
      await playTtsBlob(blob)
    }
    if (generation === voicePreviewGeneration) status.textContent = '已试听 · ' + v.name
  } catch (e) {
    if (generation === voicePreviewGeneration) status.textContent = v.sample ? '样例无法播放，可选中后点「试听」。' : e.message
  }
}

function scheduleVoices(refresh = false) {
  const generation = ++voiceListGeneration
  voicePreviewGeneration++
  stopTtsPreview()
  voiceField('sample-status').textContent = ''
  voiceField('filter').value = ''
  voiceField('filter').syncMenu?.()
  clearTimeout(voiceListTimer)
  availableVoices = []
  voiceListType = ''
  renderVoiceList()
  const note = voiceField('catalog')
  const auto = voiceField('type').querySelector?.('option[value="auto"]')
  if (auto) auto.textContent = '自动识别'
  note.textContent = '正在获取音色…'
  voiceListTimer = setTimeout(async () => {
    try {
      const payload = ttsFormPayload()
      if (payload.speech.type !== 'custom') delete payload.ttsKey
      const r = await fetch(RECEIVER + '/speech/voices',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...payload,refresh})})
      const data = await r.json()
      if (generation !== voiceListGeneration) return
      if (!r.ok) throw Error(data.error || '请更新并重启本机程序。')
      voiceListType = data.type
      availableVoices = data.voices
      if (data.type === 'deepseek' && !voiceField('speaker').matches(':focus')) {
        const current = await voiceRequest('status').catch(()=>null)
        if (generation !== voiceListGeneration) return
        if (current?.ttsVoice && voiceField('speaker').value === payload.speech.voice) voiceField('speaker').value = current.ttsVoice
      }
      const name = {doubao:'豆包 3.0',openai:'OpenAI',deepseek:'DeepSeek',custom:'自定义'}[data.type]
      const auto = voiceField('type').querySelector?.('option[value="auto"]')
      if (auto && payload.speech.type === 'auto') auto.textContent = '自动识别 · ' + name
      note.textContent = name + ' · ' + data.source + ' · ' + data.voices.length + ' 个。' +
        (data.type === 'doubao' ? '官方样例不代表账号权限。' : '合成试听可能计费。')
      voiceField('filter').hidden = !availableVoices.some(v=>v.gender)
      if (voiceField('filter').hidden) voiceField('filter').value = ''
      renderVoiceList()
    } catch(e) {
      if (generation === voiceListGeneration) note.textContent = '可手填音色编号。' + e.message
    }
  },refresh ? 0 : 350)
}
for (const id of ['base','type','model','template']) voiceField(id)?.addEventListener('input',()=>scheduleVoices())
voiceField('key')?.addEventListener('change',()=>{
  if (voiceField('type').value === 'custom') scheduleVoices()
})
for (const id of ['search','filter','speaker']) voiceField(id)?.addEventListener('input',renderVoiceList)
voiceField('picker')?.addEventListener('toggle',()=>{
  if (!voiceField('picker').open) {
    voicePreviewGeneration++
    stopTtsPreview()
    voiceField('sample-status').textContent = ''
  } else voiceField('picker').scrollIntoView({block:'nearest'})
})
voiceField('refresh')?.addEventListener('click',()=>scheduleVoices(true))
voiceField('stop')?.addEventListener('click',()=>{voicePreviewGeneration++; stopTtsPreview(); voiceField('sample-status').textContent = ''})

function ttsFormPayload() {
  if (document.getElementById('tts-follow')?.checked) {
    return {followChat:true,speech:{type:'auto',voice:document.getElementById('tts-speaker').value.trim()}}
  }
  const keyInput = (document.getElementById('tts-key')?.value || '').trim()
  const clearKey = document.getElementById('tts-key-clear')?.checked === true
  const payload = { ttsBase: document.getElementById('tts-base')?.value.trim() || '', ttsModel: document.getElementById('tts-model')?.value.trim() || '' }
  const field = id => document.getElementById(id)?.value.trim() || ''
  payload.speech = {
    type: field('tts-type') || 'auto', voice: field('tts-speaker'),
    resource: field('tts-resource'), template: field('tts-template')
  }
  payload.followChat = false
  if (keyInput) payload.ttsKey = keyInput
  else if (clearKey) payload.clearTtsKey = true
  return payload
}

async function saveTtsConfig() {
  const err = document.getElementById('tts-err')
  if (err) err.textContent = ''
  const payload = ttsFormPayload()
  const savedType = voiceListType
  try {
    const r = await fetch(`${RECEIVER}/api-config/tts`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
    const d = await r.json().catch(() => null)
    if (!r.ok || !d?.ok) throw Error(d?.error || '保存失败')
    if ((savedType === 'deepseek' || payload.speech.type === 'deepseek') && (!payload.followChat || payload.speech.voice) && ['','stella','tide'].includes(payload.speech.voice)) {
      await voiceRequest('tts-voice',{voice:payload.speech.voice || 'stella'})
    }
    closeApiConfig()
    showToast('语音合成模型已保存，立即生效')
  } catch (e) { if (err) err.textContent = e.message || '保存失败' }
}
document.getElementById('tts-save-btn')?.addEventListener('click', () => saveTtsConfig())
document.getElementById('tts-cancel-btn')?.addEventListener('click', closeApiConfig)
document.getElementById('api-cancel-btn')?.addEventListener('click', closeApiConfig)
document.getElementById('vision-cancel-btn')?.addEventListener('click', closeApiConfig)
document.getElementById('api-close-btn')?.addEventListener('click', closeApiConfig)
document.getElementById('api-embedding-refresh')?.addEventListener('click', refreshEmbeddingStatus)
document.getElementById('speech-provider-choice')?.addEventListener('change', (event) => {
  const input = event.target.closest('input[name="speech-provider"]')
  if (!input || voiceSpeechPending) return
  speechDraftProvider = input.value
  if (voiceStatus) renderSpeechSettings(voiceStatus)
  if (input.value === 'deepseek') void ensureCapability('asr')
})
document.getElementById('speech-protocol')?.addEventListener('change', () => {
  const template = document.getElementById('speech-template')
  if (document.getElementById('speech-protocol')?.value === 'custom' && template && !template.value.trim()) {
    template.value = JSON.stringify({
      path: '/audio/transcriptions',
      headers: { Authorization: 'Bearer {{key}}' },
      body: { model: '{{model}}', audio: '{{audio}}', format: 'wav' },
      field: 'text',
    }, null, 2)
  }
  syncSpeechProtocolFields()
  resetCapability('asr')
  const provider = speechDraftProvider || voiceStatus?.provider
  if (provider === 'deepseek') void ensureCapability('asr')
  if (voiceStatus) renderSpeechSettings(voiceStatus)
})
document.getElementById('speech-model')?.addEventListener('input', () => {
  if (!['supported', 'unsupported'].includes(capabilityInput('asr')?.dataset.capability || '')) return
  resetCapability('asr')
})
document.getElementById('speech-model')?.addEventListener('change', () => {
  const provider = speechDraftProvider || voiceStatus?.provider
  if (provider === 'deepseek') void ensureCapability('asr')
})
document.getElementById('speech-capability-recheck')?.addEventListener('click', (event) => {
  event.preventDefault()
  void checkModelCapability('asr', { refresh: true })
})
for (const id of ['vision', 'tts']) {
  document.getElementById(id+'-capability-recheck')?.addEventListener('click', (event) => {
    event.preventDefault()
    void checkModelCapability(id, { refresh: true })
  })
}
document.getElementById('speech-save-btn')?.addEventListener('click', saveSpeechSettings)
document.getElementById('speech-cancel-btn')?.addEventListener('click', closeApiConfig)
document.getElementById('speech-open-chat')?.addEventListener('click', () => {
  const chatTab = apiTabButtons[0]
  if (chatTab) selectApiTab(chatTab)
  document.getElementById('api-base')?.focus()
})
document.getElementById('speech-download')?.addEventListener('click', () => { void downloadSpeechModel() })
document.getElementById('speech-remove')?.addEventListener('click', () => { void removeSpeechModel() })
document.getElementById('speech-local-recheck')?.addEventListener('click', () => { void recheckLocalSpeech() })
document.getElementById('tts-speed-choice')?.addEventListener('change', (event) => {
  const input = event.target.closest('input[name="tts-speed"]')
  if (input) void saveTtsSpeed(input.value)
})
document.getElementById('tts-test')?.addEventListener('click', () => { void testTts() })
apiTabs?.addEventListener('click', (event) => {
  const tab = event.target.closest('[role="tab"]')
  if (tab) selectApiTab(tab)
})
apiTabs?.addEventListener('keydown', (event) => {
  const index = apiTabButtons.indexOf(event.target)
  if (index < 0) return
  const last = apiTabButtons.length - 1
  const next = { Home: 0, End: last, ArrowLeft: index === 0 ? last : index - 1, ArrowRight: index === last ? 0 : index + 1 }[event.key]
  if (!Number.isInteger(next)) return
  event.preventDefault()
  selectApiTab(apiTabButtons[next])
  apiTabButtons[next].focus()
})
// 页签放不下时，鼠标滚轮上下滚 → 横向滚动（不转的话滚轮只会滚弹窗正文）。
apiTabs?.addEventListener('wheel', (event) => {
  if (!event.deltaY || apiTabs.scrollWidth <= apiTabs.clientWidth) return
  if (Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return
  event.preventDefault()
  apiTabs.scrollLeft += event.deltaY
}, { passive: false })
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !event.defaultPrevented && apiOverlay?.classList.contains('on')) closeApiConfig()
})
bindMaskClose(apiOverlay, closeApiConfig)
// 三个输入框回车即保存（Esc 关闭）
for (const id of ['api-base', 'api-key', 'api-model']) {
  document.getElementById(id)?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveApiConfig() }
  })
}
for (const id of ['vision-base', 'vision-key', 'vision-model']) {
  document.getElementById(id)?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveVisionConfig() }
  })
}
// 地址 ↔ 模型互相对齐由 api-presets.js 的 install() 接线（见上面那几行），这里不再重复绑。

// 「没有 API Key？去 DeepSeek 申请」：新标签页打开，侧栏停在原地不跳走。
// 地址从 <a href> 里取 —— 页面上写的那一个就是唯一真源，这里不再存一份副本。
document.getElementById('api-key-help')?.addEventListener('click', (e) => {
  e.preventDefault()
  const url = e.currentTarget.href
  if (!url) return
  if (typeof chrome !== 'undefined' && chrome.tabs?.create) {
    chrome.tabs.create({ url, active: true }).catch(() => window.open(url, '_blank', 'noopener'))
  } else {
    window.open(url, '_blank', 'noopener')   // 自测页（没有 chrome.tabs）走这条
  }
})

// ── 无书默认界面 / 已读书籍的事件绑定（2026-10；2026-11 改版）──────────────
// 无书界面已无「从已读书籍中选择」按钮：书单直接列在那里（renderNoBookList），
// 搜索框只在书多时出现，输入即过滤
document.getElementById('nb-search')?.addEventListener('input', renderNoBookList)

/**
 * 阅读器入口（2026-11 从工具箱提上来；2026-12 起是主要的阅读入口，支持 PDF / EPUB / MOBI）。
 *
 * 入口：
 *   · 无书界面底部那条的按钮（`#nb-reader-btn`）——想读书，就从这里打开一本电子书
 *   · 托盘图标双击（tray.ps1）；「⋯」菜单里的阅读器入口 2026-12 已移除。
 *
 * 两个都传 `pick: true`（= 落地后自动拉起选文件框），因为从这两处点进来的人
 *手里**已经有文件了**，让他再自己找一次「打开电子书」是白要一步。
 * 走 `?pick=1` 而不是发消息：阅读器可能还没开，消息没有收件人（与 `?open=` 同一个理由）。
 */
async function openReaderFrom(where) {
  if (moreMenu) moreMenu.classList.remove('on')
  try {
    await openReader({ pick: true })
  } catch (e) {
    showToast('打不开阅读器：' + String((e && e.message) || e))
  }
  postSidebarDebug({ stage: 'open-reader', where })
}

document.getElementById('nb-reader-btn')?.addEventListener('click', () => openReaderFrom('no-book'))

document.getElementById('exit-conversation')?.addEventListener('click', () => {
  _conversationExited = true
  _manualBook = null
  saveState()
  onEffectiveContextChange()
  renderCurrentBook()
  renderNoBookView()
  renderManualBanner()
})

document.getElementById('mm-exit-manual')?.addEventListener('click', () => {
  if (moreMenu) moreMenu.classList.remove('on')
  exitManualBook()
})
// 使用教程（2026-12-27）：打开托管在官网的帮助页，新标签页弹出，侧栏停在原地。
document.getElementById('mm-help')?.addEventListener('click', () => {
  if (moreMenu) moreMenu.classList.remove('on')
  const url = HELP_PAGE_URL
  if (typeof chrome !== 'undefined' && chrome.tabs?.create) {
    chrome.tabs.create({ url, active: true }).catch(() => window.open(url, '_blank', 'noopener'))
  } else {
    window.open(url, '_blank', 'noopener')   // 自测页（没有 chrome.tabs）走这条
  }
})
document.getElementById('mb-switch-btn')?.addEventListener('click', openBookPicker)
document.getElementById('mb-exit-btn')?.addEventListener('click', exitManualBook)
document.getElementById('bp-close-btn')?.addEventListener('click', closeBookPicker)
bindMaskClose(document.getElementById('book-picker'), closeBookPicker)  // 点击遮罩关闭（按+松都在遮罩上才算）
document.getElementById('bp-search')?.addEventListener('input', renderBookList)

/**
 * 侧栏每次打开就上报自己的**构建指纹**（2026-11）。
 *
 * ── 为什么必须有它 ────────────────────────────────────────────────────────────
 * 用户报过两次"还是不行"，而真相是**他机器上跑的还是旧代码**：
 * 扩展要手动重新加载才生效，但没有任何地方能一眼看出"当前跑的是哪一版"。
 * 于是每一轮都变成"我改 → 他试 → 呈现旧行为 → 我再猜"，白烧两轮。
 *
 * 修复办法不是让用户更小心，而是**让版本变成可观测的**：打开侧栏就往日志里写一串文件指纹，
 * 与仓库里的源文件一比就知道差在哪几个文件上（算法与 extension/selfcheck.js 的
 * fingerprint() 一致，都是 SHA-256 前 6 字节）。
 */
async function reportBuildStamp() {
  const files = [
    'sidebar.js', 'sidebar.html', 'translate-background.js', 'service_worker.js',
    'reader.js', 'graph-view.js', 'graph-orbit.js', 'graph-orbit.css', 'api-presets.js',
  ]
  const out = {}
  for (const f of files) {
    try {
      const buf = await (await fetch(chrome.runtime.getURL(f))).arrayBuffer()
      const d = await crypto.subtle.digest('SHA-256', buf)
      out[f] = [...new Uint8Array(d)].slice(0, 6).map((b) => b.toString(16).padStart(2, '0')).join('')
    } catch (e) { out[f] = 'ERR' }
  }
  postSidebarDebug({ stage: 'build-stamp', files: out })
}

// 启动后查询当前阅读书籍（AI-001）：覆盖「切书后重开侧栏」的场景。
// applyPendingRefSearch 放在 loadHistory 之后：引用列表就绪后再打开抽屉搜索，
// 否则搜索框填了词但列表还是空的（AI-011）。
checkApiConfigOnOpen()  // 打开插件即检查模型 API：确认未配置就自动弹出配置弹窗（用户定调）
void migrateLegacyTranslateOverrides()  // 旧版工具箱的自定义模型配置 → 模型配置「识图」
void loadTtsSpeed()     // 先读出本机保存的朗读语速；没有就用正常语速
void loadEnterToSend()  // 回车发送偏好：默认开，和用户原来的手感一致
startPingLoop()         // 存活轮询：驱动连接指示灯 + 决定能不能发送（见 setDot 上方说明）
reportBuildStamp()      // 上报构建指纹：一眼看出当前跑的是哪一版（见函数注释）
loadState()
  .then(loadHistory)
  .then(applyPendingRefSearch)
  .then(connect)
  .then(() => refreshCurrentBook())
  .then(applyPendingGuidedReading)
  .then(() => {
    renderNoBookView()
    renderManualBanner()
    // 初始化加载完对话后滚到底部：loadHistory 历史回放期间 maybeAutoScroll 只在
    // 接近底部时跟随，长对话会停在最上方；此前靠 refreshCurrentBook 的上下文切换
    // 触发滚动，但手动选书恢复等「上下文未变化」场景不会触发。初始化是明确的
    // 「打开对话」动作，直接滚到最新消息（横幅渲染后再滚，避免其高度挤压错位）。
    const msgs = document.getElementById('msgs')
    if (msgs) msgs.scrollTop = msgs.scrollHeight
    // 启动链跑到这里，上下文（当前书 / 当前自由对话）终于定了，开场卡要按**定下来的**
    // 上下文画。前面几处 renderNoBookView 可能跑在 /history 还没回来、refreshCurrentBook
    // 还没答复的时候，那时 _histLoaded 还是假、书也还没认出来，卡被有意压着不发。
    // loadHistory 里已经调过一次，这里是兜底（幂等）。
    syncIntro()
    // 若快捷键按下时侧栏还没打开：等当前书 / 对话与输入框都就绪后再开始录音，
    // 免得录音期间上下文才加载完、转写结果被当成「对话已切换」丢掉。
    void consumePendingVoiceCommand()
  })
  /**
   * ⚠️ **这条链断在哪一步，都不许把 SSE 一起带走**（2026-10-20 用户实测：接收端明明
   * 在跑，指示灯一直是灰的）。
   *
   * 指示灯要绿，得同时满足"问得出去"（/ping 轮询，它在链外，一直正常）和"答得回来"
   * （SSE `/events` 连着）。而 SSE 原先**只挂在这条 promise 链的第三步**：
   * `loadState → loadHistory → applyPendingRefSearch → connect`。
   * 链上任何一步 reject（历史拉取失败、引用恢复抛错…），`connect()` 就**永远不跑**，
   * 而链尾也没有 catch —— 于是面板安静地停在"灯是灰的、但轮询是通的"这个状态：
   * 用户在界面上看到的正是"接收端明明在跑、插件却显示灰的"。
   *
   * 现在：链上失败只记一条日志；`connect()` 另外**无条件**调一次（它内部幂等：
   * `if (sseConn) return`），链跑完再补一次。SSE 不再依赖历史加载成功。
   */
  .catch((e) => postSidebarDebug({ stage: 'init-chain-failed', error: String((e && e.message) || e) }))
connect()               // 事件流单独起，不等历史（幂等）
loadJumpBack()  // AI-006：面板重开后恢复「↩ 返回」能力（有未过期的跳转记录时）

// 活动 tab 变化时刷新当前书（AI-001）：用户在多本书 / 多个微信读书 tab 间切换
try {
  chrome.tabs.onActivated.addListener(function () { _conversationExited = false; refreshCurrentBook(); refreshWebBindEntry(); refreshVideoEntry(); void refreshShortcutLabels() })
  /**
   * 阅读器标签页**被关掉**时，撤掉"阅读器报着书"那道防线（2026-11）。
   *
   * 为什么必须撤：那道防线是黏性的（见 rememberReaderBook），它挡住的是"误清空"；
   * 但如果阅读器已经关了、它还原样留着，侧栏就会一直认着那本不在的书，
   * 并且**拒绝**回到无书界面——把一种坏换成另一种坏。关掉标签页就是"这本书没了"
   * 的确定信号，此时解除防线、重新算一次当前书。
   */
  chrome.tabs.onRemoved.addListener(function () {
    setTimeout(function () {
      chrome.tabs.query({ url: chrome.runtime.getURL('reader.html') + '*' })
        .then(function (list) {
          if (!list || !list.length) { rememberReaderBook(false); refreshCurrentBook() }
        })
        .catch(function () {})
    }, 400)
  })
  // 同一 tab 内导航（文库章节间跳转 / B 站换视频）也刷新两个上下文入口
  chrome.tabs.onUpdated.addListener(function (tabId, info) {
    if (info.url || info.status === 'complete') {
      if (info.url && isGuidedEntryUrl(info.url)) refreshCurrentBook()
      refreshWebBindEntry()
      refreshVideoEntry()
    }
    /**
     * 活动标签页**加载完成**时重算一次当前书（2026-11 二次改版）。
     *
     * 为什么需要：切到一个还在加载（或刚被浏览器丢弃、正在恢复）的阅读器标签页时，
     * 它一时答不上来 —— 侧栏按"保持上一次已知的书"处理（这条必须保留，见
     * refreshCurrentBook 的注释），于是那几秒里显示的是**另一个标签页里**那本书的会话。
     * 页面加载完就是"它答得上来了"的信号，这里补一次重算。
     *
     * 只看活动标签页：别的标签页加载完跟"用户在看什么"无关。
     */
    if (info.status === 'complete') {
      activeTabId().then(function (id) {
        if (id !== null && id === tabId) refreshCurrentBook()
      }).catch(function () {})
    }
  })
} catch {}

// AI-021：『绑定当前网页页面到书…』按钮 —— 唤起页面上的绑定对话框
document.getElementById('nb-bind-btn')?.addEventListener('click', async () => {
  let tab = null
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    tab = tabs && tabs[0]
  } catch (e) {}
  if (!tab || !tab.id) return
  let ok = false
  try {
    const r = await chrome.tabs.sendMessage(tab.id, { action: 'coreadOpenBindDialog' }, { frameId: 0 }).catch(() => null)
    if (r && r.ok) ok = true
  } catch (e) {}
  if (!ok) {
    try {
      const resps = await chrome.tabs.sendMessage(tab.id, { action: 'coreadOpenBindDialog' })
      const arr = Array.isArray(resps) ? resps : []
      ok = arr.some(function (x) { return x && x.ok })
    } catch (e) {}
  }
  if (!ok) showToast('无法打开绑定窗口，请刷新页面后重试', true)
})

// AI-021：绑定/解除后（页面或其它上下文写入 miaBindings）刷新入口
try {
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== 'local' || !changes || !changes.miaBindings) return
    refreshWebBindEntry()
    /**
     * 绑定状态变了，**当前书也要跟着重算**。
     *
     * 只在绑定的那一瞬发 `coreadManualBook` 是不够的：页面上的「解除绑定」不会发那条消息，
     * 侧栏就会一直挂着刚解除的书；反过来，别的标签页/旧会话写入绑定时侧栏也可能还停在无书界面。
     * `refreshCurrentBook` 对文库页会问页面自己（kind='page'），已绑定认书、解除后回无书，
     * 正好把两头都收口。写 `miaBindings` 不会触发它再写绑定，不存在自环。
     */
    refreshCurrentBook().catch(function () {})
  })
} catch {}

const TR_LEGACY_OVERRIDE_KEYS = ['stApiBaseOverride', 'stApiKeyOverride', 'stModelOverride', 'stVisionModel']
const toolbox = document.getElementById('toolbox')
/**
 * 把旧版工具箱里填的「自定义模型配置」搬到模型配置的「识图」页签。
 * receiver 没起来、或新页签已经填过东西时不动旧键（下次还能再来）；迁移成功才删旧键，
 * 保证同一个覆盖项不会被悄悄丢掉。
 */
async function migrateLegacyTranslateOverrides() {
  let store = {}
  try { store = await chrome.storage.local.get(TR_LEGACY_OVERRIDE_KEYS) } catch { return }
  const visionBase = String(store.stApiBaseOverride || '').trim()
  const visionKey = String(store.stApiKeyOverride || '').trim()
  const visionModel = String(store.stModelOverride || store.stVisionModel || '').trim()
  if (!visionBase && !visionKey && !visionModel) return
  const cfg = await fetchApiConfig()
  if (!cfg) return
  const custom = cfg.vision?.custom || {}
  if (custom.apiBase || custom.hasApiKey || custom.model) {
    // 新页签已经有配置：旧键只清掉，不能反过来覆盖用户现在的选择
    try { await chrome.storage.local.remove(TR_LEGACY_OVERRIDE_KEYS) } catch {}
    return
  }
  try {
    const r = await fetch(`${RECEIVER}/api-config/vision`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ visionBase, visionKey, visionModel }),
    })
    if (!r.ok) return
    await chrome.storage.local.remove(TR_LEGACY_OVERRIDE_KEYS)
    showToast('旧的自定义模型配置已搬到「模型配置 → 识图」')
  } catch {}
}

/** 快捷键按 chrome.commands 的实际绑定显示：改过键、或与别的扩展冲突时这里会露出真相。 */
async function refreshShortcutLabels() {
  let cmds = []
  try { cmds = await chrome.commands.getAll() } catch (e) {}
  const pick = (name) => {
    const c = cmds.find((x) => x.name === name)
    return c && c.shortcut ? c.shortcut : '未设置'
  }
  const labels = {
    'tr-key-region': 'translate-region',
    'tr-key-selection': 'translate-selection',
    'sc-open': '_execute_action',
    'sc-region': 'translate-region',
    'sc-selection': 'translate-selection',
    'sc-voice': 'voice-input',
  }
  for (const [id, command] of Object.entries(labels)) {
    const el = document.getElementById(id)
    if (el) el.textContent = pick(command)
  }
  // 语音命令最容易出现「浏览器还留着旧绑定 / 根本没注册上」的情况，直接把排查结果写出来。
  const voiceWarn = document.getElementById('sc-voice-warn')
  if (voiceWarn) {
    const voice = cmds.find((x) => x.name === 'voice-input')
    if (!voice) {
      voiceWarn.hidden = false
      voiceWarn.textContent = '未加载语音快捷键，请重新加载 CoRead 扩展。'
    } else if (String(voice.shortcut || '').toLowerCase() === 'alt+v') {
      voiceWarn.hidden = false
      voiceWarn.textContent = 'Alt+V 被浏览器占用，请在下方改用其他组合。'
    } else if (!voice.shortcut) {
      voiceWarn.hidden = false
      voiceWarn.textContent = '尚未设置语音快捷键，请点下方按钮设置。'
    } else {
      voiceWarn.hidden = true
      voiceWarn.textContent = ''
    }
  }
}

// 快捷键是在 Chrome 的 chrome://extensions/shortcuts 页里改的，Chrome 没有“绑定已变化”事件。
// 所以侧栏每次重新拿到焦点、重新可见、切换回浏览器标签页时都重新问一遍，
// 保证这里显示的是此刻真正的绑定，而不是打开侧栏那一刻的旧值。
window.addEventListener('focus', () => { void refreshShortcutLabels() })
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void refreshShortcutLabels()
})

// 打开工具箱并切到指定 tab。tab 切换是通用的：按钮的 data-tab 与页面的 data-page 同名即可，
// 以后加工具只要在 sidebar.html 里加一个按钮 + 一个 .tb-page，这里不用改。
let toolboxOpener = null
function openToolbox(tab, opener = null) {
  if (moreMenu) moreMenu.classList.remove('on')
  if (!toolbox) return
  toolboxOpener = opener
  if (tab) selectToolboxTab(tab)
  void refreshShortcutLabels()
  toolbox.classList.add('on')
  if (tab === 'reading') globalThis.CoreadUsage?.emit('settings_open', { mode: 'favorite', surface: opener?.id === 'nb-favorite-shortcut' ? 'shortcut' : 'toolbox' })
  toolbox.querySelector('.tb-tab.on')?.focus()
}

function closeToolbox() {
  if (!toolbox?.classList.contains('on')) return
  stopQqPolling()
  returnVoicePicker()
  toolbox.classList.remove('on')
  toolboxOpener?.focus()
  toolboxOpener = null
}

function selectToolboxTab(name) {
  stopQqPolling()
  const tabs = document.querySelectorAll('#tb-tabs .tb-tab')
  const pages = document.querySelectorAll('#toolbox .tb-page')
  for (const t of tabs) {
    const selected = t.dataset.tab === name
    t.classList.toggle('on', selected)
    t.setAttribute('aria-pressed', String(selected))
  }
  for (const p of pages) p.hidden = p.dataset.page !== name
  if (name === 'shortcuts') { void loadEnterToSend(); refreshShortcutLabels() }
  if (name === 'qq') { void refreshQqPanel({ fillForm: !qqFormLoaded }); startQqPolling() }
}

// ── 工具箱：QQ 接入（NapCat 直连）────────────────────────────────────────────
// 开关与连接设置都走本机 receiver 的 /qq/*：保存后 receiver 立即启停/重连，
// 不用手改 qq.json，也不用重启 CoRead。令牌输入框始终不回显，留空表示保持原令牌。
let qqStatus = null
let qqBusy = false
let qqFormLoaded = false
let qqPollTimer = null
let qqActionError = ''
let qqSearchBusy = false
let qqSearchResults = null
let qqSearchMessage = ''
let qqSearchTone = ''
let qqSavedSig = ''
let qqSearchSig = ''
let qqLogin = null
let qqShareOpen = false
let qqSwitching = false
let qqQrKickAt = 0
let qqQrKicking = false
let qqDialogReturnFocus = null
let qqRefreshInFlight = false
let qqLoginWasActive = false
let qqOnlineNoticeAt = 0
let qqOnlineDialogReturnFocus = null
let qqOnlineModeKnown = false
let qqOnlineModeEnabled = false

function stopQqPolling() {
  if (qqPollTimer) { clearInterval(qqPollTimer); qqPollTimer = null }
}

function startQqPolling() {
  stopQqPolling()
  const page = document.querySelector('#toolbox .tb-page[data-page="qq"]')
  if (!toolbox?.classList.contains('on') || !page || page.hidden) return
  qqPollTimer = setInterval(function () { void refreshQqPanel() }, 2000)
}

function setQqErr(msg) {
  const el = document.getElementById('qq-err')
  if (!el) return
  const text = String(msg || '')
  el.hidden = !text
  el.textContent = text
}

function fillQqForm(st) {
  const ws = document.getElementById('qq-ws-url')
  const token = document.getElementById('qq-token')
  const wait = document.getElementById('qq-wait')
  if (ws) ws.value = String(st.wsUrl || 'ws://127.0.0.1:3001')
  if (token) {
    token.value = ''
    token.placeholder = st.hasAccessToken ? '已设置（留空保持不变）' : '未设置'
  }
  if (wait) wait.value = String(st.waitSeconds || 300)
}

function qqRecipientList(st) {
  return st && Array.isArray(st.autoShareRecipients) ? st.autoShareRecipients : []
}
function qqRecipientName(item) {
  return String((item && (item.remark || item.nickname || item.qq)) || '')
}
function qqRecipientMeta(item) {
  const qq = String((item && item.qq) || '')
  const nickname = String((item && item.nickname) || '').trim()
  const remark = String((item && item.remark) || '').trim()
  if (!nickname && !remark) return '昵称待核对'
  return remark && nickname && remark !== nickname ? qq + ' · ' + nickname : qq
}
function qqRecipientActive(st) {
  return st && st.autoShareEnabled && st.autoShareQq ? String(st.autoShareQq) : ''
}
function qqRecipientLocked(st) {
  return qqBusy || !!(st && (st._offline || st.loadError))
}
function qqAvatarText(name) {
  return Array.from(String(name || '').trim())[0] || '?'
}
/** 接收账号行全部用 DOM 文本节点拼出来：QQ 昵称、备注都属于外部输入，不能当 HTML 塞进侧栏。 */
function buildQqPersonRow(item, opts) {
  const o = opts || {}
  const row = document.createElement('div')
  row.className = 'qq-person'
  const name = qqRecipientName(item)
  const avatar = document.createElement('span')
  avatar.className = 'qq-person-avatar'
  avatar.setAttribute('aria-hidden', 'true')
  avatar.textContent = qqAvatarText(name)
  const main = document.createElement('div')
  main.className = 'qq-person-main'
  const nameLine = document.createElement('div')
  nameLine.className = 'qq-person-name'
  const nameText = document.createElement('span')
  nameText.className = 'qq-person-name-text'
  nameText.textContent = name
  nameText.title = name
  nameLine.append(nameText)
  let statusTag = null
  if (o.tag) {
    statusTag = document.createElement('span')
    statusTag.className = 'qq-person-tag'
    if (o.tagTone) statusTag.dataset.tone = o.tagTone
    statusTag.textContent = o.tag
    if (!o.tagWithMeta) nameLine.append(statusTag)
  }
  const meta = document.createElement('div')
  meta.className = 'qq-person-meta'
  const metaText = document.createElement('span')
  metaText.className = 'qq-person-meta-text'
  metaText.textContent = qqRecipientMeta(item)
  meta.append(metaText)
  if (statusTag && o.tagWithMeta) meta.append(statusTag)
  main.append(nameLine, meta)
  row.append(avatar, main)
  if (o.onSelect || o.onRemove) {
    const actions = document.createElement('div')
    actions.className = 'qq-person-actions'
    if (o.onSelect) {
      const selectBtn = document.createElement('button')
      selectBtn.type = 'button'
      selectBtn.className = 'qq-mini'
      selectBtn.textContent = o.selectLabel || '设为接收'
      selectBtn.disabled = !!o.selectDisabled
      selectBtn.addEventListener('click', o.onSelect)
      actions.append(selectBtn)
    }
    if (o.onRemove) {
      const removeBtn = document.createElement('button')
      removeBtn.type = 'button'
      removeBtn.className = 'qq-mini'
      removeBtn.dataset.tone = 'quiet'
      removeBtn.textContent = '移除'
      removeBtn.setAttribute('aria-label', '移除 ' + name)
      removeBtn.disabled = !!o.removeDisabled
      removeBtn.addEventListener('click', o.onRemove)
      actions.append(removeBtn)
    }
    row.append(actions)
  }
  return row
}
function renderQqSaved(st) {
  const wrap = document.getElementById('qq-saved')
  const list = document.getElementById('qq-share-list')
  if (!wrap || !list) return
  const saved = qqRecipientList(st)
  const bound = st && st.autoShareQq ? String(st.autoShareQq) : ''
  const autoOn = !!(st && st.autoShareEnabled)
  const locked = qqRecipientLocked(st)
  wrap.hidden = saved.length === 0
  const sig = JSON.stringify(saved) + '|' + bound + '|' + autoOn + '|' + locked
  if (sig === qqSavedSig) return
  qqSavedSig = sig
  const count = document.getElementById('qq-saved-count')
  if (count) count.textContent = saved.length ? saved.length + ' 位' : ''
  list.replaceChildren()
  for (const item of saved) {
    const isBound = String(item.qq) === bound
    list.append(buildQqPersonRow(item, {
      tag: isBound ? (autoOn ? '正在自动发送' : '已选为接收人') : '',
      tagWithMeta: true,
      onSelect: isBound ? null : function () { void qqRecipientAction('use', item) },
      selectLabel: '改用这位',
      selectDisabled: locked,
      onRemove: function () { void qqRecipientAction('remove', item) },
      removeDisabled: locked,
    }))
  }
}
function renderQqSearch(st) {
  const box = document.getElementById('qq-search-results')
  if (!box) return
  const results = Array.isArray(qqSearchResults) ? qqSearchResults : null
  if (!results || qqSearchBusy || (st && st._offline)) {
    box.hidden = true
    if (qqSearchSig !== '') { box.replaceChildren(); qqSearchSig = '' }
    return
  }
  const saved = qqRecipientList(st)
  const active = qqRecipientActive(st)
  const locked = qqRecipientLocked(st)
  const sig = JSON.stringify(results) + '|' + saved.map(function (x) { return x.qq }).join(',') + '|' + active + '|' + locked
  if (sig === qqSearchSig) return
  qqSearchSig = sig
  box.hidden = false
  box.replaceChildren()
  const head = document.createElement('div')
  head.className = 'qq-subhead'
  const title = document.createElement('span')
  title.textContent = '搜索结果'
  const count = document.createElement('span')
  count.textContent = results.length ? results.length + ' 位' : ''
  head.append(title, count)
  box.append(head)
  if (!results.length) {
    const empty = document.createElement('p')
    empty.className = 'qq-empty'
    empty.textContent = '没有找到匹配的好友。'
    box.append(empty)
    return
  }
  const list = document.createElement('div')
  list.className = 'qq-recipient-list'
  for (const item of results) {
    const isSaved = saved.some(function (x) { return String(x.qq) === String(item.qq) })
    const isActive = String(item.qq) === active
    list.append(buildQqPersonRow(item, {
      tag: isSaved && !isActive ? '已保存' : '',
      tagTone: isSaved && !isActive ? 'quiet' : '',
      onSelect: function () { void qqRecipientAction('save', item) },
      selectLabel: isActive ? '接收中' : (isSaved ? '设为接收' : '保存并接收'),
      selectDisabled: locked || isActive,
    }))
  }
  box.append(list)
}
/** 只决定“现在该看到哪一层”：关着只见总开关；登录并连上以后才露出接收代读的摘要。 */
function renderQqLayout() {
  const st = qqStatus || {}
  const login = qqLogin || {}
  const enabled = st.enabled === true
  const loggedIn = login.available === true && login.isLogin === true
  const content = document.getElementById('qq-enabled-content')
  if (content) content.hidden = !enabled
  // 登录成功就先露出入口，不再等聊天服务握手完。否则退避重试时用户会觉得这个功能消失了。
  const showShare = enabled && loggedIn
  const shareReady = showShare && st.connected === true
  const shareCard = document.getElementById('qq-share-card')
  if (shareCard) shareCard.hidden = !showShare

  const recipients = qqRecipientList(st)
  const boundQq = String(st.autoShareQq || '')
  const boundItem = boundQq ? recipients.find(function (x) { return String(x.qq) === boundQq }) : null
  const boundName = boundItem ? qqRecipientName(boundItem) : boundQq
  const fmt = st.autoShareFormat === 'html' ? '网页版' : 'PDF'
  let summary = '先选择接收人，再开启自动发送。'
  if (showShare && !shareReady) summary = '正在连接 QQ 聊天服务…'
  else if (boundQq) summary = st.autoShareEnabled ? '下一份新完成的视频代读会自动发送。' : '自动发送已关闭，接收人仍保留。'

  const shareSummary = document.getElementById('qq-share-summary')
  if (shareSummary) shareSummary.textContent = summary
  // 自动发送的开关始终放在卡片第一行；不再用“暂停/核对”暗示一个没有控件的状态。
  const autoToggle = document.getElementById('qq-autosend-toggle')
  const autoOn = shareReady && st.autoShareEnabled === true
  if (autoToggle) {
    autoToggle.classList.toggle('on', autoOn)
    autoToggle.setAttribute('aria-checked', autoOn ? 'true' : 'false')
    autoToggle.disabled = !shareReady || qqBusy || (!boundQq && !autoOn)
  }
  document.getElementById('qq-autosend-on')?.classList.toggle('act', autoOn)
  document.getElementById('qq-autosend-off')?.classList.toggle('act', !autoOn)

  const toggle = document.getElementById('qq-share-toggle')
  if (toggle) {
    toggle.setAttribute('aria-expanded', shareReady && qqShareOpen ? 'true' : 'false')
    toggle.disabled = !shareReady || qqBusy
  }
  const moreText = document.getElementById('qq-share-more-text')
  if (moreText) {
    let more = '选择接收人和发送格式'
    if (showShare && !shareReady) more = '连接成功后即可设置'
    else if (boundQq) more = boundName + ' · ' + fmt
    else if (recipients.length) more = '已保存 ' + recipients.length + ' 个账号，还没有选定接收人'
    moreText.textContent = more
  }
  const toggleLabel = document.getElementById('qq-share-toggle-label')
  if (toggleLabel) toggleLabel.textContent = !shareReady ? '稍候' : (qqShareOpen ? '收起' : (boundQq ? '更改' : '设置'))
  const panel = document.getElementById('qq-share-panel')
  if (panel) panel.hidden = !(shareReady && qqShareOpen)
  const formatBlock = document.getElementById('qq-format-block')
  if (formatBlock) formatBlock.hidden = !boundQq

  const switchBtn = document.getElementById('qq-switch-account')
  if (switchBtn) {
    switchBtn.hidden = !(enabled && loggedIn)
    switchBtn.disabled = qqBusy || qqSwitching
    switchBtn.textContent = qqSwitching ? '正在切换…' : '切换账号'
  }
}

function renderQqStatus(st) {
  const s = st || {}
  const enabled = s.enabled === true
  const sw = document.getElementById('qq-enable')
  if (sw) {
    sw.classList.toggle('on', enabled)
    sw.setAttribute('aria-checked', enabled ? 'true' : 'false')
    sw.disabled = qqBusy || !!s.loadError || !!s._offline
  }
  document.getElementById('qq-enable-on')?.classList.toggle('act', enabled)
  document.getElementById('qq-enable-off')?.classList.toggle('act', !enabled)

  let state = s.loadError ? 'error' : (s.state || (enabled ? 'connecting' : 'stopped'))
  if (!enabled && !s.loadError) state = 'stopped'
  const labels = { stopped: '未开启', connecting: '正在连接…', connected: '已连接', error: '暂不可用' }
  const dot = document.getElementById('qq-dot')
  if (dot) dot.dataset.state = state
  const stateEl = document.getElementById('qq-state')
  if (stateEl) stateEl.textContent = s._offline ? '未连接 CoRead' : (s.loadError ? '需要检查设置' : (labels[state] || state))
  const startSummary = document.getElementById('qq-start-summary')
  if (startSummary) {
    let summary = ''
    let tone = ''
    if (!enabled) summary = '开启后，在手机 QQ 里继续和 CoRead 对话。'
    else if (s._offline) { summary = '暂时连不上 CoRead，请确认本机服务正在运行。'; tone = 'warn' }
    else if (s.loadError || state === 'error') { summary = '连接需要检查，展开下方高级连接设置看看。'; tone = 'warn' }
    else if (state === 'connected') summary = '已连接' + (s.selfId ? ' · 机器人 ' + s.selfId : '')
    else if (qqSwitching) summary = '正在切换到新的机器人 QQ…'
    else if (qqLogin && qqLogin.otherQqOpen) summary = '电脑上的 QQ 占用了登录。'
    else if (qqLogin && qqLogin.available === true && qqLogin.isLogin === true) summary = '机器人 QQ 已登录，正在连接聊天服务…'
    else summary = '正在准备 QQ，连上后就能继续。'
    startSummary.textContent = summary
    if (tone) startSummary.dataset.tone = tone
    else delete startSummary.dataset.tone
  }

  const selfEl = document.getElementById('qq-self')
  if (selfEl) selfEl.textContent = s.selfId ? String(s.selfId) : '—'
  const convEl = document.getElementById('qq-conv')
  if (convEl) convEl.textContent = s.conversationKey ? '已就绪' : '待创建'

  const recipients = qqRecipientList(s)
  const boundQq = String(s.autoShareQq || '')
  const shareFormat = s.autoShareFormat === 'html' ? 'html' : 'pdf'
  const shareFormatLabel = shareFormat === 'html' ? '网页版 HTML' : 'PDF'
  const boundItem = boundQq ? recipients.find(function (x) { return String(x.qq) === boundQq }) : null
  const boundName = boundItem ? qqRecipientName(boundItem) : boundQq
  const who = boundName && boundName !== boundQq ? boundName + '（' + boundQq + '）' : boundQq
  const shareInput = document.getElementById('qq-share-qq')
  if (shareInput) shareInput.disabled = !!s.loadError || !!s._offline || qqSearchBusy
  const shareHint = document.getElementById('qq-share-hint')
  if (shareHint) {
    let hint = ''
    let tone = ''
    if (qqSearchBusy) hint = '正在查找机器人好友…'
    else if (s._offline) hint = '暂时连不上 CoRead，稍后会自动重试。'
    else if (s.loadError) hint = '需要先检查高级连接设置。'
    else if (!enabled) hint = '开启随身共读后，才能查找机器人 QQ 的好友。'
    else if (!s.connected) hint = '机器人 QQ 登录并连上后，就能在这里查找它的好友。'
    else if (qqSearchMessage) { hint = qqSearchMessage; tone = qqSearchTone }
    shareHint.textContent = hint
    shareHint.hidden = !hint
    if (tone) shareHint.dataset.tone = tone
    else delete shareHint.dataset.tone
  }
  const shareBtn = document.getElementById('qq-share-save')
  if (shareBtn) shareBtn.disabled = qqBusy || qqSearchBusy || !!s.loadError || !!s._offline || !enabled || !s.connected
  document.querySelectorAll('[data-qq-format]').forEach(function (btn) {
    const on = btn.dataset.qqFormat === shareFormat
    btn.setAttribute('aria-pressed', on ? 'true' : 'false')
    btn.disabled = qqBusy || !!s.loadError || !!s._offline
  })
  const formatNote = document.getElementById('qq-format-note')
  if (formatNote) {
    formatNote.textContent = shareFormat === 'html'
      ? '网页版可看原文、换外观，离线也能用。'
      : '手机 QQ 里通常可以直接打开。'
  }

  // 内部错误原文只进日志，不丢到设置页；这里只给能看懂、能行动的说明。
  let notice = qqActionError
  if (!notice) {
    if (s._offline) notice = '暂时连不上 CoRead，请确认 CoRead 正在运行。'
    else if (s.loadError) notice = '接入设置读取失败。请展开「高级连接设置」重新保存，或查看本机日志。'
    else if (state === 'error') notice = '聊天服务暂时没能启动。展开「高级连接设置」检查后重试。'
  }
  setQqErr(notice)
  renderQqSaved(s)
  renderQqSearch(s)
  renderQqLayout()
}

async function fetchQqStatus() {
  const r = await fetch(RECEIVER + '/qq/status', { cache: 'no-store' })
  const d = await r.json().catch(function () { return null })
  if (!r.ok || !d || !d.ok) throw new Error((d && d.error) || ('HTTP ' + r.status))
  return d
}

let qqQrRendered = ''
function renderQqLogin(d) {
  const s = d || {}
  const labelEl = document.getElementById('qq-login-state')
  const titleEl = document.getElementById('qq-account-title')
  const descEl = document.getElementById('qq-login-desc')
  const qrEl = document.getElementById('qq-qr')
  const shellEl = document.getElementById('qq-qr-shell')
  const tipEl = document.getElementById('qq-qr-tip')
  const actionsEl = document.getElementById('qq-qr-actions')
  if (!labelEl || !qrEl) return
  const enabledNow = !!(qqStatus && qqStatus.enabled === true)
  const phases = {
    generating_qrcode: '正在准备二维码', waiting_qrcode: '等待扫码',
    qrcode_scanned: '等待手机确认', initializing: '正在登录', ready: '已登录',
    offline: '已离线', reconnecting: '正在重连',
  }
  let label = ''
  let title = ''
  let tone = ''
  if (s.otherQqOpen && !s.isLogin) {
    label = '需退出'
    tone = 'warn'
    title = '先退出电脑上的 QQ'
  } else if (!s.available) {
    label = enabledNow ? '正在启动' : '未开启'
    title = enabledNow ? (qqSwitching ? '正在切换机器人 QQ…' : '正在启动 QQ…') : '扫码登录机器人 QQ'
  } else if (s.isLogin) {
    label = '已登录'
    tone = 'ok'
    title = String(s.uin || (qqStatus && qqStatus.selfId) || '已登录')
  } else {
    label = phases[s.phase] || (s.error ? '登录未完成' : '等待扫码')
    if (s.isOffline || s.error) tone = 'warn'
    title = qqSwitching ? '扫码登录新机器人 QQ' : '扫码登录机器人 QQ'
  }
  labelEl.textContent = label
  labelEl.title = ''
  labelEl.dataset.tone = tone
  labelEl.hidden = !!(s.available && s.isLogin)
  if (titleEl) titleEl.textContent = title

  const waitingAccept = s.qrAccepted === true || s.phase === 'qrcode_scanned' || s.phase === 'initializing'
  const showQr = s.available && !s.isLogin && !s.isOffline && !s.otherQqOpen && !waitingAccept && typeof s.qrcode === 'string' && s.qrcode.length > 0
  if (showQr) {
    if (qqQrRendered !== s.qrcode) {
      try {
        const qr = qrcode(0, 'M')
        qr.addData(s.qrcode)
        qr.make()
        qrEl.innerHTML = qr.createSvgTag(4, 8, '登录二维码', '登录二维码')
        qqQrRendered = s.qrcode
      } catch (e) {
        qrEl.innerHTML = ''
        qqQrRendered = ''
        labelEl.textContent = '二维码显示失败'
        labelEl.hidden = false
      }
    }
    qrEl.hidden = false
  } else {
    qrEl.hidden = true
  }
  const canRefresh = !!( !s.isLogin && (s.otherQqOpen || (s.available && !s.isOffline && !waitingAccept)) )
  const refreshBtn = document.getElementById('qq-qr-refresh')
  if (refreshBtn) refreshBtn.textContent = s.otherQqOpen ? '重新检查' : '刷新二维码'
  if (shellEl) shellEl.hidden = !showQr && !canRefresh
  if (tipEl) {
    tipEl.hidden = !showQr
    tipEl.textContent = qqSwitching ? '打开手机 QQ 扫一扫，用要作为机器人的另一个 QQ 登录。' : '打开手机 QQ 扫一扫，登录这个机器人专用账号。'
  }
  if (actionsEl) actionsEl.hidden = !canRefresh

  if (descEl) {
    if (s.otherQqOpen && !s.isLogin) descEl.dataset.tone = 'conflict'
    else delete descEl.dataset.tone
    if (!enabledNow && !s.isLogin) descEl.textContent = '开启后，用机器人专用 QQ 扫码登录。'
    else if (s.otherQqOpen && !s.isLogin) descEl.textContent = '电脑上的 QQ 和随身共读共用本机登录入口，即使登录的是其他账号，也会冲突。'
    else if (!s.available) descEl.textContent = qqSwitching
      ? '正在切换到新的机器人 QQ，稍等片刻会自动出现二维码。'
      : '正在启动本机的 QQ 组件，稍等片刻会自动出现二维码。'
    else if (s.isLogin) descEl.textContent = s.autoLoginSaved
      ? '已在这台电脑上登录，已记住账号；下次打开会自动尝试登录，凭据失效时再扫码。'
      : '已在这台电脑上登录，可以在手机 QQ 里继续和 CoRead 聊天。'
    else if (s.isOffline) descEl.textContent = '机器人 QQ 暂时离线，正在等待它恢复；也可以点「刷新二维码」重新登录。'
    else if (waitingAccept) descEl.textContent = '请在手机上确认登录。'
    else if (showQr) descEl.textContent = qqSwitching
      ? '用要作为机器人的另一个 QQ，打开手机 QQ 扫一扫。'
      : '登录后，在手机 QQ 里继续和 CoRead 对话。'
    else if (s.error) descEl.textContent = '登录没有完成，可以点「刷新二维码」重试；仍失败时再检查高级连接设置。'
    else descEl.textContent = '正在准备登录二维码，稍等片刻。'
  }
  const ruleEl = document.getElementById('qq-account-rule')
  let rule = ''
  if (enabledNow && !s.isLogin) {
    if (s.otherQqOpen) rule = '退出电脑 QQ 后会自动继续，手机 QQ 不受影响。'
    else rule = '电脑上的 QQ 要先退出，登录其他账号也会冲突。'
  }
  if (ruleEl) {
    ruleEl.textContent = rule
    ruleEl.hidden = !rule
  }
  if (descEl) descEl.dataset.hasNote = rule ? 'true' : 'false'
}

async function requestQqLogin() {
  const r = await fetch(RECEIVER + '/qq/login', { cache: 'no-store' })
  const d = await r.json().catch(function () { return null })
  if (!r.ok || !d || !d.ok) throw new Error((d && d.error) || ('HTTP ' + r.status))
  return d
}

function renderQqOnlineModeStatus() {
  const chip = document.getElementById('qq-online-status')
  if (!chip) return
  const text = document.getElementById('qq-online-status-text')
  if (!qqOnlineModeKnown) {
    chip.dataset.state = 'unknown'
    if (text) text.textContent = '在线模式检测中'
    chip.title = '查看在线模式说明'
    return
  }
  chip.dataset.state = qqOnlineModeEnabled ? 'on' : 'off'
  if (text) text.textContent = qqOnlineModeEnabled ? '在线模式已开启' : '在线模式未开启'
  chip.title = qqOnlineModeEnabled ? '在线模式已开启，点击查看说明' : '在线模式未开启，点击查看开启方法'
}

function applyQqOnlineModeStatus(mode) {
  if (!mode || typeof mode !== 'object') return
  qqOnlineModeKnown = true
  qqOnlineModeEnabled = mode.enabled === true
  renderQqOnlineModeStatus()
}

async function refreshQqLogin() {
  let d
  try {
    d = await requestQqLogin()
  } catch (e) {
    qqLogin = { available: false, isLogin: false, qrcode: '', uin: '', error: (e && e.message) || String(e) }
    qqLoginWasActive = false
    qqOnlineModeKnown = false
    renderQqOnlineModeStatus()
    renderQqLogin(qqLogin)
    renderQqLayout()
    return
  }
  if (d.available && d.isLogin && qqSwitching) {
    qqSwitching = false
    qqQrRendered = ''
    showToast('新机器人 QQ 已登录')
  }
  qqLogin = d
  applyQqOnlineModeStatus(d.onlineMode)
  const loggedInNow = !!(d.available && d.isLogin)
  if (loggedInNow && !qqLoginWasActive && !qqSwitching) {
    const onlineOn = !!(d.onlineMode && d.onlineMode.enabled === true)
    if (!onlineOn && Date.now() - qqOnlineNoticeAt > 60000) {
      qqOnlineNoticeAt = Date.now()
      openQqOnlineModeNotice()
    }
  }
  qqLoginWasActive = loggedInNow
  renderQqLogin(d)
  if (qqStatus) renderQqStatus(qqStatus)
  else renderQqLayout()
  // 刚清掉旧号的“自动登录账号”后，NapCat 可能停在“未登录但没有二维码”。页面替用户点一次刷新，不让它卡在等码上。
  const needQrKick = d.available && !d.isLogin && !d.isOffline && !d.otherQqOpen && !d.qrcode && !d.qrAccepted
    && !['generating_qrcode', 'initializing', 'reconnecting'].includes(d.phase)
  if (!needQrKick || qqQrKicking || Date.now() - qqQrKickAt < 4000) return
  qqQrKickAt = Date.now()
  qqQrKicking = true
  try {
    const r = await fetch(RECEIVER + '/qq/refresh-qr', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    const j = await r.json().catch(function () { return null })
    if (r.ok && j && j.ok) {
      if (j.qrcode) d = { ...d, qrcode: j.qrcode, phase: 'waiting_qrcode', qrAccepted: false, error: '' }
      else if (j.restarting) d = { ...d, qrcode: '', phase: 'reconnecting' }
      qqLogin = d
      renderQqLogin(d)
      renderQqLayout()
    }
  } catch (e) {
    // 下一轮轮询再试；这里不用报错打断正在启动的登录页。
  } finally {
    qqQrKicking = false
  }
}

async function refreshQqPanel(opts) {
  if (qqRefreshInFlight) return
  qqRefreshInFlight = true
  const options = opts || {}
  try {
    try {
      const d = await fetchQqStatus()
      qqStatus = d
      renderQqStatus(d)
      if (options.fillForm || !qqFormLoaded) { fillQqForm(d); qqFormLoaded = true }
      await refreshQqLogin()
    } catch (e) {
      renderQqStatus({ enabled: false, state: 'stopped', selfId: '', conversationKey: '', _offline: true })
      renderQqLogin({ available: false, isLogin: false, qrcode: '', error: '连不上 CoRead 本机服务' })
      renderQqLayout()
      setQqErr('暂时连不上 CoRead，请确认 CoRead 正在运行。')
    }
  } finally {
    qqRefreshInFlight = false
  }
}

async function postQqConfig(body) {
  const r = await fetch(RECEIVER + '/qq/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const d = await r.json().catch(function () { return null })
  if (!r.ok || !d || !d.ok) throw new Error((d && d.error) || ('HTTP ' + r.status))
  return d
}

async function handleQqToggle() {
  if (qqBusy) return
  const sw = document.getElementById('qq-enable')
  if (!sw) return
  const turnOn = sw.getAttribute('aria-checked') !== 'true'
  qqBusy = true
  renderQqStatus(qqStatus || { enabled: !turnOn })
  let failure = ''
  try {
    const d = await postQqConfig({ enabled: turnOn })
    qqStatus = d
    if (!turnOn) { qqShareOpen = false; qqSwitching = false }
    showToast(turnOn ? '随身共读已开启' : '随身共读已关闭')
  } catch (e) {
    failure = '切换失败：' + ((e && e.message) || e)
  } finally {
    qqBusy = false
    if (qqStatus) renderQqStatus(qqStatus)
    if (failure) setQqErr(failure)
    void refreshQqLogin()
  }
}

async function saveQqSettings() {
  if (qqBusy) return
  const wsUrl = String(document.getElementById('qq-ws-url')?.value || '').trim()
  const token = String(document.getElementById('qq-token')?.value || '').trim()
  const wait = Number(document.getElementById('qq-wait')?.value)
  if (!wsUrl) { setQqErr('请填写本地地址，例如 ws://127.0.0.1:3001'); return }
  if (!Number.isFinite(wait) || wait < 30 || wait > 1800) { setQqErr('最长等待请填 30 到 1800 之间的秒数'); return }
  const body = { wsUrl, waitSeconds: wait }
  if (token) body.accessToken = token
  qqBusy = true
  let failure = ''
  let saved = null
  try {
    saved = await postQqConfig(body)
    qqStatus = saved
    qqFormLoaded = true
    showToast('连接设置已保存')
  } catch (e) {
    failure = '保存失败：' + ((e && e.message) || e)
  } finally {
    qqBusy = false
    if (saved) { fillQqForm(saved); renderQqStatus(saved) }
    else if (qqStatus) renderQqStatus(qqStatus)
    if (failure) setQqErr(failure)
  }
}

async function postQqRecipient(action, body) {
  const r = await fetch(RECEIVER + '/qq/recipient', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...(body || {}) }),
  })
  const d = await r.json().catch(function () { return null })
  if (!r.ok || !d || !d.ok) throw new Error((d && d.error) || ('HTTP ' + r.status))
  return d
}

/** 搜索的是「当前登录的机器人 QQ 的好友」，不是全 QQ。输入可以精确 QQ，也可以是昵称或备注。 */
async function searchQqRecipient() {
  if (qqSearchBusy) return
  const input = document.getElementById('qq-share-qq')
  const query = String((input && input.value) || '').trim()
  if (!query) {
    qqSearchResults = null
    qqSearchMessage = '请输入 QQ 号、昵称或备注。'
    qqSearchTone = 'warn'
    if (qqStatus) renderQqStatus(qqStatus)
    if (input) input.focus()
    return
  }
  qqSearchBusy = true
  qqSearchResults = null
  qqSearchMessage = '正在查找机器人好友…'
  qqSearchTone = ''
  qqActionError = ''
  if (qqStatus) renderQqStatus(qqStatus)
  try {
    const r = await fetch(RECEIVER + '/qq/recipient/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    })
    const d = await r.json().catch(function () { return null })
    if (!r.ok || !d || !d.ok) throw new Error((d && d.error) || ('HTTP ' + r.status))
    qqSearchResults = Array.isArray(d.friends) ? d.friends : []
    if (qqSearchResults.length) {
      qqSearchMessage = '找到 ' + qqSearchResults.length + ' 位好友，选一位作为接收人。'
      qqSearchTone = ''
    } else {
      qqSearchMessage = '没有找到匹配的机器人好友。请核对输入，或先用机器人 QQ 添加对方。'
      qqSearchTone = 'warn'
    }
  } catch (e) {
    qqSearchResults = null
    qqSearchMessage = (e && e.message) || '搜索没有成功，请稍后再试。'
    qqSearchTone = 'warn'
  } finally {
    qqSearchBusy = false
    if (qqStatus) renderQqStatus(qqStatus)
  }
}

/** save = 搜索结果写进已保存账号并绑定；use/remove = 操作已保存账号；unbind = 停发但保留列表。 */
async function qqRecipientAction(action, item) {
  if (qqBusy) return
  qqBusy = true
  qqActionError = ''
  if (qqStatus) renderQqStatus(qqStatus)
  let saved = null
  let failure = ''
  try {
    const body = {}
    if (action === 'save') { body.qq = item.qq; body.nickname = item.nickname || ''; body.remark = item.remark || '' }
    else if (action === 'use' || action === 'remove') body.qq = item && item.qq
    saved = await postQqRecipient(action, body)
    qqStatus = { ...(qqStatus || {}), ...saved }
    if (action === 'save') {
      const input = document.getElementById('qq-share-qq')
      if (input) input.value = ''
      qqSearchResults = null
      qqSearchMessage = ''
      qqSearchTone = ''
      showToast('已保存，并设为接收人')
    } else if (action === 'use') showToast('已改用这位接收人')
    else if (action === 'remove') showToast('已移除接收人')
    else if (action === 'unbind') showToast('已停止自动发送，接收人仍保留')
  } catch (e) {
    failure = '操作失败：' + ((e && e.message) || e)
    qqActionError = failure
  } finally {
    qqBusy = false
    if (saved) renderQqStatus(saved)
    else if (qqStatus) renderQqStatus(qqStatus)
  }
}

/** 直接开关“自动发送新完成的代读”。关闭只停发送，不改接收人；重新打开时从下一份新完成的结果开始。 */
async function setQqAutoShareEnabled(on) {
  if (qqBusy) return
  const want = on === true
  const st = qqStatus || {}
  if (want && !st.autoShareQq) {
    qqShareOpen = true
    renderQqLayout()
    showToast('请先选择接收人')
    return
  }
  if (!!st.autoShareEnabled === want) return
  qqBusy = true
  qqActionError = ''
  if (qqStatus) renderQqStatus(qqStatus)
  let saved = null
  let failure = ''
  try {
    saved = await postQqConfig({ autoShareEnabled: want })
    qqStatus = { ...(qqStatus || {}), ...saved }
    showToast(want ? '已开启自动发送，下一份新完成的视频代读会自动发出' : '已关闭自动发送，接收人仍保留')
  } catch (e) {
    failure = (want ? '开启' : '关闭') + '自动发送没有成功：' + ((e && e.message) || e)
    qqActionError = failure
  } finally {
    qqBusy = false
    if (saved) renderQqStatus(saved)
    else if (qqStatus) renderQqStatus(qqStatus)
    if (failure) setQqErr(failure)
  }
}

/** 切换自动发送格式。只改设置、不重建 QQ 连接；已绑定账号时由自动发送器从下一份新完成的代读起生效。 */
async function setQqAutoShareFormat(format) {
  if (qqBusy || (format !== 'pdf' && format !== 'html')) return
  const current = qqStatus && qqStatus.autoShareFormat === 'html' ? 'html' : 'pdf'
  if (current === format) return
  qqBusy = true
  qqActionError = ''
  if (qqStatus) renderQqStatus(qqStatus)
  let saved = null
  let failure = ''
  try {
    saved = await postQqConfig({ autoShareFormat: format })
    qqStatus = { ...(qqStatus || {}), ...saved }
    showToast(format === 'html' ? '已切换为网页版 HTML，从下一份新完成的代读开始' : '已切换为 PDF，从下一份新完成的代读开始')
  } catch (e) {
    failure = '切换发送格式失败：' + ((e && e.message) || e)
    qqActionError = failure
  } finally {
    qqBusy = false
    if (saved) renderQqStatus(saved)
    else if (qqStatus) renderQqStatus(qqStatus)
  }
}

function openQqSwitchConfirm() {
  if (qqBusy || qqSwitching) return
  const dialog = document.getElementById('qq-switch-dialog')
  if (!dialog) return
  const current = String((qqLogin && qqLogin.uin) || (qqStatus && qqStatus.selfId) || '')
  const curEl = document.getElementById('qq-switch-current')
  if (curEl) curEl.textContent = current || '这个账号'
  qqDialogReturnFocus = document.activeElement
  dialog.hidden = false
  const cancel = document.getElementById('qq-switch-cancel')
  if (cancel) cancel.focus()
}
function closeQqSwitchConfirm(restoreFocus) {
  const dialog = document.getElementById('qq-switch-dialog')
  if (dialog) dialog.hidden = true
  if (restoreFocus !== false) {
    const target = qqDialogReturnFocus || document.getElementById('qq-switch-account')
    if (target && typeof target.focus === 'function' && !target.disabled) target.focus()
  }
  qqDialogReturnFocus = null
}
function openQqOnlineModeNotice() {
  const dialog = document.getElementById('qq-online-dialog')
  if (!dialog || !dialog.hidden) return
  const onlineOn = qqOnlineModeKnown && qqOnlineModeEnabled
  const titleEl = document.getElementById('qq-online-title')
  const descEl = document.getElementById('qq-online-desc')
  const hintEl = dialog.querySelector('.qq-online-hint')
  const guideEl = document.getElementById('qq-online-guide')
  if (titleEl) titleEl.textContent = onlineOn ? '在线模式已开启' : '在线模式未开启'
  if (descEl) descEl.textContent = onlineOn
    ? '插电时电脑不会自动睡眠，QQ 和自动代读会继续运行。'
    : '电脑睡眠或合盖后，QQ 和自动代读都会暂停。'
  if (hintEl) hintEl.textContent = onlineOn
    ? '右键托盘 CoRead 图标可关闭在线模式'
    : '右键托盘 CoRead 图标，打开「在线模式」'
  if (guideEl) guideEl.hidden = onlineOn
  qqOnlineDialogReturnFocus = document.activeElement
  dialog.hidden = false
  document.getElementById('qq-online-dismiss')?.focus()
}
function closeQqOnlineModeNotice(restoreFocus) {
  const dialog = document.getElementById('qq-online-dialog')
  if (dialog) dialog.hidden = true
  if (restoreFocus !== false) {
    const target = qqOnlineDialogReturnFocus
    if (target && typeof target.focus === 'function' && !target.disabled) target.focus()
  }
  qqOnlineDialogReturnFocus = null
}
async function confirmQqSwitchAccount() {
  if (qqBusy || qqSwitching) return
  const confirmBtn = document.getElementById('qq-switch-confirm')
  const cancelBtn = document.getElementById('qq-switch-cancel')
  qqActionError = ''
  qqBusy = true
  qqSwitching = true
  qqShareOpen = false
  if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = '正在退出…' }
  if (cancelBtn) cancelBtn.disabled = true
  if (qqStatus) renderQqStatus(qqStatus)
  let failure = ''
  try {
    const r = await fetch(RECEIVER + '/qq/account/switch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })
    const d = await r.json().catch(function () { return null })
    if (!r.ok || !d || !d.ok) throw new Error((d && d.error) || ('HTTP ' + r.status))
    qqStatus = { ...(qqStatus || {}), ...d, connected: false, state: 'connecting', selfId: '' }
    qqLogin = { available: false, isLogin: false, phase: '', qrcode: '', autoLoginSaved: false, uin: '' }
    qqQrRendered = ''
    closeQqSwitchConfirm(false)
    showToast('原机器人已退出，请用另一个 QQ 扫码登录')
    renderQqStatus(qqStatus)
    void refreshQqPanel({ fillForm: false })
  } catch (e) {
    qqSwitching = false
    qqActionError = '切换没有完成：' + ((e && e.message) || e)
    closeQqSwitchConfirm(false)
    if (qqStatus) renderQqStatus(qqStatus)
    failure = qqActionError
  } finally {
    qqBusy = false
    if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.textContent = '退出并切换' }
    if (cancelBtn) cancelBtn.disabled = false
    renderQqLayout()
    if (failure) setQqErr(failure)
  }
}

document.getElementById('qq-enable')?.addEventListener('click', function () { void handleQqToggle() })
document.querySelectorAll('[data-qq-format]').forEach(function (btn) {
  btn.addEventListener('click', function () { void setQqAutoShareFormat(btn.dataset.qqFormat) })
})
document.getElementById('qq-save-btn')?.addEventListener('click', function () { void saveQqSettings() })
document.getElementById('qq-refresh-btn')?.addEventListener('click', function () { void refreshQqPanel({ fillForm: false }) })
document.getElementById('qq-share-qq')?.addEventListener('input', function () {
  // 改了关键词就把上一次结果收起来，避免按旧结果保存一个和输入框看起来不相关的人。
  if (qqSearchBusy) return
  qqSearchResults = null
  qqSearchMessage = ''
  qqSearchTone = ''
  qqActionError = ''
  if (qqStatus) renderQqStatus(qqStatus)
})
document.getElementById('qq-share-qq')?.addEventListener('keydown', function (e) {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); void searchQqRecipient() }
})
document.getElementById('qq-share-save')?.addEventListener('click', function () { void searchQqRecipient() })
document.getElementById('qq-qr-refresh')?.addEventListener('click', async function () {
  const btn = this
  if (btn.disabled) return
  btn.disabled = true
  try {
    const r = await fetch(RECEIVER + '/qq/refresh-qr', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    const d = await r.json().catch(function () { return null })
    if (!r.ok || !d || !d.ok) {
      const msg = d && d.code === 'OTHER_QQ_OPEN'
        ? '电脑上的 QQ 还在运行。先退出它，再点「重新检查」；手机 QQ 不用退。'
        : '刷新二维码没有成功，请稍后再试。'
      setQqErr(msg)
      await refreshQqLogin()
      return
    }
    await refreshQqLogin()
  } catch (e) {
    setQqErr('刷新二维码没有成功，请稍后再试。')
  } finally { btn.disabled = false }
})

document.getElementById('qq-switch-account')?.addEventListener('click', openQqSwitchConfirm)
document.getElementById('qq-switch-cancel')?.addEventListener('click', function () { closeQqSwitchConfirm() })
document.getElementById('qq-switch-scrim')?.addEventListener('click', function () { if (!qqBusy) closeQqSwitchConfirm() })
document.getElementById('qq-switch-confirm')?.addEventListener('click', function () { void confirmQqSwitchAccount() })
document.getElementById('qq-online-dismiss')?.addEventListener('click', function () { closeQqOnlineModeNotice() })
document.getElementById('qq-online-scrim')?.addEventListener('click', function () { closeQqOnlineModeNotice() })
document.getElementById('qq-online-status')?.addEventListener('click', function () { openQqOnlineModeNotice() })
document.getElementById('qq-online-dialog')?.addEventListener('keydown', function (e) {
  if (e.key === 'Escape') { e.preventDefault(); closeQqOnlineModeNotice(); return }
  if (e.key === 'Tab') { e.preventDefault(); document.getElementById('qq-online-dismiss')?.focus() }
})
document.getElementById('qq-switch-dialog')?.addEventListener('keydown', function (e) {
  if (e.key === 'Escape' && !qqBusy) { e.preventDefault(); closeQqSwitchConfirm(); return }
  if (e.key !== 'Tab') return
  const cancel = document.getElementById('qq-switch-cancel')
  const confirm = document.getElementById('qq-switch-confirm')
  const list = [cancel, confirm].filter(function (el) { return el && !el.disabled && !el.hidden })
  if (!list.length) return
  const first = list[0]
  const last = list[list.length - 1]
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
})
document.getElementById('qq-autosend-toggle')?.addEventListener('click', function () {
  const want = this.getAttribute('aria-checked') !== 'true'
  void setQqAutoShareEnabled(want)
})
document.getElementById('qq-share-toggle')?.addEventListener('click', function () {
  if (this.disabled) return
  qqShareOpen = !qqShareOpen
  renderQqLayout()
})

// ── 语音输入快捷键与懒人模式（2026-12）──────────────────────────────────────
// 懒人模式 = 语音输入后自动发送，AI 回复完成后自动朗读。开关存在扩展本地；
// 识别方式、朗读音色和语速都在模型配置；这里只留旧版已保存的懒人模式状态。
const VOICE_LAZY_KEY = 'voiceLazyMode'
// 后台收到语音快捷键时，侧栏可能还没打开：先记下这枚待办，面板加载后补读（见 consumePendingVoiceCommand）。
const VOICE_PENDING_KEY = 'coreadPendingVoice'
let voiceLazyMode = false
let lastVoiceTriggerAt = 0

async function loadVoiceLazyMode() {
  let on = false
  try {
    const store = await chrome.storage.local.get(VOICE_LAZY_KEY)
    on = store?.[VOICE_LAZY_KEY] === true
  } catch {}
  voiceLazyMode = on
  return on
}

function startLocalVoiceInput() {
  const button = document.getElementById('speech-mic')
  if (!button) return
  // 语音只服务对话输入框和「添加到对话」这类弹窗里的文本框；搜索框、API 配置等一律不接。
  const target = CoreadVoiceFocus.pick(() => document.getElementById('input'), {
    allowed: el => typeof el.matches === 'function'
      && el.matches('#input, #reading-input, #reading-purpose, #reading-intent, #nb-video-purpose, #reply-comment-editor textarea'),
  })
  if (target.barrier) {
    showToast(target.reason === 'not-allowed'
      ? '这个输入框不支持语音；语音只用于对话输入框和「添加到对话」弹窗。'
      : '这里没有可输入文字的地方：先关闭这个窗口，或回到对话输入框再按一次。', true)
    return
  }
  const input = target.input
  void localSpeech.microphone(input, button, {
    autoSend: voiceLazyMode,
    // 转写完成后才决定要不要自动发：以那一刻的开关为准。
    onTranscribed: (text) => { if (voiceLazyMode) void submitLazyVoice(text, input.id === 'input') },
  })
}

/**
 * 语音的落点优先级：本页最上层弹窗 → 活动标签页里打开着的弹窗（阅读器/代读页的评论框）
 * → 侧栏输入框。弹窗可能在别的文档里，侧栏自己看不见，所以要问后台一句。
 * 输入框旁的话筒按钮和全局快捷键走同一条规则；不是只有快捷键才先看弹窗。
 */
function startVoiceInput() {
  const focusPicker = typeof CoreadVoiceFocus !== 'undefined' ? CoreadVoiceFocus : null
  const localModal = focusPicker?.hasModal?.() === true
  if (localModal) { startLocalVoiceInput(); return }
  chrome.runtime.sendMessage({ action: 'coreadVoiceModalStart' }).then(res => {
    if (!res?.handled) startLocalVoiceInput()
  }).catch(() => startLocalVoiceInput())
}
async function submitLazyVoice(transcript, mainInput) {
  if (!voiceLazyMode) return
  await submit({ autoSpeak: true })
}

/** 同一次快捷键可能从「消息」与「启动时读待办」两条路各到一次；只认第一条。 */
function requestVoiceToggle() {
  const now = Date.now()
  if (now - lastVoiceTriggerAt < 600) return
  lastVoiceTriggerAt = now
  startVoiceInput()
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.action !== 'coreadVoiceInput') return
  // 台前的代读弹窗已经接住这次语音时，后台仍在广播同一条消息：侧栏不能也跟着录音。
  if (msg.targetTabId) return
  try { chrome.storage.session.remove(VOICE_PENDING_KEY) } catch {}
  requestVoiceToggle()
  sendResponse({ ok: true })
  return true
})

async function consumePendingVoiceCommand() {
  let pending = 0
  try {
    const store = await chrome.storage.session.get(VOICE_PENDING_KEY)
    pending = Number(store?.[VOICE_PENDING_KEY]) || 0
  } catch {}
  if (!pending) return
  try { await chrome.storage.session.remove(VOICE_PENDING_KEY) } catch {}
  if (Date.now() - pending > 15000) return
  await loadVoiceLazyMode()
  requestVoiceToggle()
}

// 懒人模式开关（语音快捷键行为据此决定）。放在声明之后调用，避免脚本求值期间读到未初始化的 let。
void loadVoiceLazyMode()


// 从「⋯」打开「拓展功能与快捷键」时落在第一项「随身共读」。
document.getElementById('mm-toolbox')?.addEventListener('click', function () { openToolbox('qq') })
// ── 相处规则弹窗（2026-12）───────────────────────────────────────────────────
// 入口只有「⋯ → 相处规则」。规则是全局的，不需要先打开书或进入对话。
// 数据来自本机接收端：GET /agreement、POST /agreement/{organize,update,delete}。
// 新规则只能走 AI 整理（避免与现有条目重复/冲突/说不清），已整理好的条目可编辑、删除。
const agreementOverlay = document.getElementById('agreement-overlay')
let agreementRules = []
let agreementMax = 25
let agreementBusy = false
let agreementDirty = false      // 本次打开后规则真的改过 → 退出时才提醒
let agreementReminded = false   // 同一次打开里只提醒一次，不反复拦
// 效果预览（2026-12）：每次规则变动自动用同一句固定提问让 AI 按当前规则重答一遍。
// token 是「显示代次」——新请求或关闭面板都会 +1，在途的旧结果回来对不上就丢弃；
// 同一时刻只留一个 fetch 在途（active），中途又改了规则就等它回来后补跑最新一次（pending）。
let agreementPreviewToken = 0
let agreementPreviewPending = false
let agreementPreviewActive = false
// 预览披露区：打开面板默认收起；规则一改自动弹出；也可点标题行手动展开/收起。
let agreementPreviewExpanded = false
let agreementPreviewReady = false      // 当前显示的回复是否是「当前规则」的有效结果
// 与 receiver/lib 的 AGREEMENT_PREVIEW_QUESTION 保持同一句。放在前端是为了预览还没返回
// （或返回 404 这类错误）时，气泡里也显示真正要问的问题，而不是「正在准备…」。
const AG_PREVIEW_QUESTION = '我明知道该开始做事了，还是刷了一晚上手机。你觉得我这是懒吗？'

function agSetErr(text) {
  const el = document.getElementById('ag-err')
  if (el) el.textContent = text || ''
}

/** 底部输入框随内容长高（最高 120px，再多就框内滚），像聊天输入框一样不占死两行。 */
function agAutoGrow() {
  const ta = document.getElementById('ag-input')
  if (!ta) return
  ta.style.height = 'auto'
  ta.style.height = Math.min(ta.scrollHeight + 2, 120) + 'px'
}

function agSetBusy(busy) {
  agreementBusy = !!busy
  const submit = document.getElementById('ag-submit-btn')
  if (submit) { submit.disabled = agreementBusy; submit.textContent = agreementBusy ? '整理中…' : '添加' }
}

function setAgreementPreviewState(text, kind) {
  const el = document.getElementById('ag-preview-state')
  if (!el) return
  el.textContent = text || ''
  if (kind) el.dataset.kind = kind
  else delete el.dataset.kind
  // 只有失败时才出现「重试」，成功时不占位置、不添噪音。
  const retry = document.getElementById('ag-preview-retry')
  if (retry) retry.hidden = kind !== 'error'
}

function setAgreementPreviewReply(text, kind) {
  const el = document.getElementById('ag-preview-reply')
  if (!el) return
  el.textContent = text || ''
  el.classList.toggle('is-empty', kind === 'empty' || !text)
  el.classList.toggle('is-busy', kind === 'busy')
  el.classList.toggle('is-error', kind === 'error')
}

/** 展开/收起效果预览披露区：只动一层，不弹第二个面板。 */
function agSetPreviewExpanded(expanded) {
  agreementPreviewExpanded = !!expanded
  const preview = document.getElementById('ag-preview')
  const toggle = document.getElementById('ag-preview-toggle')
  const body = document.getElementById('ag-preview-panel')
  if (preview) preview.classList.toggle('is-open', agreementPreviewExpanded)
  if (toggle) toggle.setAttribute('aria-expanded', agreementPreviewExpanded ? 'true' : 'false')
  if (body) body.hidden = !agreementPreviewExpanded
  // 每次展开从对话顶部看起。
  if (agreementPreviewExpanded) { const dlg = agreementOverlay?.querySelector('.ag-pv-dialog'); if (dlg) dlg.scrollTop = 0 }
}

/** 规则清单前后是否真的变了（顺序或内容）；没变就不必再花一次模型调用。 */
function agRulesChanged(before, after) {
  if (!Array.isArray(after)) return false
  if (!Array.isArray(before) || before.length !== after.length) return true
  for (let i = 0; i < before.length; i++) if (before[i] !== after[i]) return true
  return false
}

/** 按当前规则试答一次固定提问，把结果画进预览框；只展示，不写任何对话。 */
async function drainAgreementPreview() {
  agreementPreviewActive = true
  try {
    while (agreementPreviewPending && agreementOverlay?.classList.contains('on')) {
      agreementPreviewPending = false
      const token = agreementPreviewToken
      agreementPreviewReady = false
      setAgreementPreviewState('正在试答…', 'busy')
      setAgreementPreviewReply('正在按正式流程试答…', 'busy')
      { const dlg = agreementOverlay?.querySelector('.ag-pv-dialog'); if (dlg) dlg.scrollTop = 0 }
      try {
        const r = await fetch(`${RECEIVER}/agreement/preview`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
        let data = null
        try { data = await r.json() } catch {}
        // 等结果的这段时间里规则又被改了（或有更新的一次请求）→ 这次结果作废，循环去跑最新一次。
        if (token !== agreementPreviewToken) continue
        if (data && data.question) {
          const qEl = document.getElementById('ag-preview-question')
          if (qEl) qEl.textContent = String(data.question)
        }
        if (!r.ok || !data || data.ok === false) {
          // 404/405 = 本机接收端还是旧进程（没有 /agreement/preview 这条新路由），不是模型或规则的问题。
          if (r.status === 404 || r.status === 405) {
            throw new Error('本机服务还是旧版本：请从托盘退出 CoRead，再双击 Start-CoRead.vbs 重启后重试')
          }
          throw new Error((data && data.error) || `试答失败（${r.status}）`)
        }
        agreementPreviewReady = true
        setAgreementPreviewReply(String(data.reply || ''), '')
        setAgreementPreviewState('已更新', 'ok')
      } catch (e) {
        if (token !== agreementPreviewToken) continue
        agreementPreviewReady = false
        setAgreementPreviewReply(`预览失败：${(e && e.message) || '试答失败'}`, 'error')
        setAgreementPreviewState('试答失败', 'error')
      }
    }
  } finally {
    agreementPreviewActive = false
  }
}

/**
 * 打开面板时像 macOS 的设置面板那样保持安静：预览默认收起，只有一行状态。
 * 先看后台有没有「当前这份规则」的试答状态：
 *   · 有成功结果 → 只写「上次结果」到收起行里，点开直接看，不重新调模型；
 *   · 上次规则改了、没等到结果就退出（pending）→ 这次自动展开并继续生成/等待；
 *   · 从没试过或规则改过但没请求过 → 保持收起「未试答」，不主动调模型；用户点开时再试答。
 * 老版本后台没有缓存接口（GET 404）→ 临时退回旧行为自动试答，避免旧后台下完全不可用。
 */
async function loadAgreementPreviewOnOpen() {
  if (!agreementOverlay?.classList.contains('on')) return
  agreementPreviewReady = false
  agSetPreviewExpanded(false)
  const token = ++agreementPreviewToken
  setAgreementPreviewState('未试答', '')
  setAgreementPreviewReply('按正式流程试答后，这里会显示回答。', 'empty')
  let data = null
  let legacyBackend = false
  try {
    const r = await fetch(`${RECEIVER}/agreement/preview-cache`, { cache: 'no-store' })
    if (!r.ok) legacyBackend = true
    else { try { data = await r.json() } catch {} }
  } catch { legacyBackend = true }
  // 等缓存结果的这段时间里规则被改了（或面板关了/又发起了新请求）→ 这次读取作废。
  if (token !== agreementPreviewToken || !agreementOverlay?.classList.contains('on')) return
  if (data && data.ok && String(data.reply || '').trim()) {
    const q = String(data.question || AG_PREVIEW_QUESTION)
    const qEl = document.getElementById('ag-preview-question')
    if (qEl) qEl.textContent = q
    agreementPreviewReady = true
    setAgreementPreviewReply(String(data.reply), '')
    setAgreementPreviewState('上次结果', 'ok')
    return
  }
  // 上次改完没等到结果就退出：这次打开自动弹出、接着生成（有在途任务时后台会合并）。
  if ((data && data.pending) || legacyBackend) requestAgreementPreview()
}

/** 请求一次「用当前规则试答」并自动弹出预览：规则改了、点开却还没结果、或点重试时走这里。
 * 面板已关就不发；已有请求在途则只记下待跑，回来后自动补一次最新的。 */
function requestAgreementPreview() {
  if (!agreementOverlay?.classList.contains('on')) return
  agSetPreviewExpanded(true)
  agreementPreviewReady = false
  agreementPreviewToken++
  agreementPreviewPending = true
  if (agreementPreviewActive) return
  void drainAgreementPreview()
}

function renderAgreement(rules, max) {
  agreementRules = rules || []
  agreementMax = max || 25
  const list = document.getElementById('ag-list')
  const empty = document.getElementById('ag-empty')
  if (!list) return
  list.textContent = ''
  for (let i = 0; i < agreementRules.length; i++) {
    const rule = agreementRules[i]
    const item = document.createElement('div')
    item.className = 'ag-item'
    item.setAttribute('role', 'listitem')

    const num = document.createElement('span')
    num.className = 'ag-num'
    num.textContent = String(i + 1)
    const text = document.createElement('span')
    text.className = 'ag-text'
    text.textContent = rule
    const del = document.createElement('button')
    del.type = 'button'
    del.className = 'ag-del'
    del.textContent = '删除'
    del.title = '删除这一条'
    del.addEventListener('click', () => { void deleteAgreementRule(rule) })
    const edit = document.createElement('button')
    edit.type = 'button'
    edit.className = 'ag-edit'
    edit.textContent = '编辑'
    edit.title = '修改这一条的写法'
    edit.addEventListener('click', () => startAgreementEdit(rule, item))
    item.append(num, text, edit, del)
    list.append(item)
  }
  if (empty) empty.hidden = agreementRules.length > 0
  const count = document.getElementById('ag-count')
  if (count) count.textContent = `${agreementRules.length} / ${max || 25} 条`
}

async function loadAgreement() {
  agSetErr('')
  const empty = document.getElementById('ag-empty')
  if (empty) { empty.textContent = '读取中…'; empty.hidden = false }
  try {
    const r = await fetch(`${RECEIVER}/agreement`, { cache: 'no-store' })
    let data = null
    try { data = await r.json() } catch {}
    if (!r.ok) {
      // 404/405 多半是接收端还是旧版本（没有 /agreement 接口）：直接告诉用户怎么让它读到新代码。
      if (r.status === 404 || r.status === 405) {
        throw new Error('本机服务还是旧版本：请从托盘退出 CoRead，再双击 Start-CoRead.vbs 重启后重试')
      }
      throw new Error((data && data.error) || `读取相处规则失败（${r.status}）`)
    }
    if (empty) empty.textContent = '还没有相处规则。在下面说一条开始。'
    renderAgreement((data && data.rules) || [], data && data.max)
    if (data && data.invalid) {
      agSetErr('现有 agreement.md 不是条目清单（旧版散文格式），先清洗成清单才能在这里增删。')
    }
  } catch (e) {
    agSetErr((e && e.message) || '读取相处规则失败')
    // 读失败时不要显示「还没有相处规则」——那会把故障说成规则为空。
    if (empty) { empty.textContent = '读取失败，请看下方提示。'; empty.hidden = false }
  }
}

async function submitAgreement() {
  if (agreementBusy) return
  const input = document.getElementById('ag-input')
  const text = String(input?.value || '').trim()
  if (!text) { agSetErr('请先输入你的要求'); input?.focus(); return }
  const before = agreementRules.slice()
  let addedNew = false
  agSetErr('')
  agSetBusy(true)
  try {
    const r = await fetch(`${RECEIVER}/agreement/organize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    })
    let data = null
    try { data = await r.json() } catch {}
    if (!r.ok) throw new Error((data && data.error) || `保存失败（${r.status}）`)
    if (data && Array.isArray(data.rules)) {
      renderAgreement(data.rules, data.max)
      // 用户每改一次规则，就自动用固定提问让 AI 按新规则重答一遍给他看效果。
      if (agRulesChanged(before, data.rules)) {
        agreementDirty = true
        requestAgreementPreview()
        addedNew = data.rules.length > before.length
      }
    }
    if (input) { input.value = ''; agAutoGrow() }
    const receipt = document.getElementById('ag-receipt')
    const reply = String((data && data.reply) || '')
    if (/^⚠️/.test(reply)) {
      agSetErr(reply)
      if (receipt) receipt.hidden = true
    } else {
      if (receipt) { receipt.textContent = reply || '已更新'; receipt.hidden = !reply }
    }
    // 新增的条目在清单末尾：等回执也显示出来后再把规则区滚到底，让刚加的那条立刻可见。
    if (addedNew) {
      const box = agreementOverlay?.querySelector('.ag-rules')
      // 等回执与新增行都完成布局后再滚，否则读到的还是回执出现前的高度。
      if (box) setTimeout(() => { box.scrollTop = box.scrollHeight }, 0)
    }
    if (input) input.focus()
  } catch (e) {
    agSetErr((e && e.message) || '保存失败')
  } finally {
    agSetBusy(false)
  }
}

/** 把某一条切成编辑态：保存走 /agreement/update，取消则重画回只读列表。 */
function startAgreementEdit(rule, item) {
  if (agreementBusy) return
  const num = item.querySelector('.ag-num')
  const area = document.createElement('div')
  area.className = 'ag-edit-area'
  const ta = document.createElement('textarea')
  ta.className = 'ag-edit-input'
  ta.rows = 2
  ta.value = rule
  ta.setAttribute('aria-label', '编辑相处规则')
  const actions = document.createElement('div')
  actions.className = 'ag-edit-actions'
  const save = document.createElement('button')
  save.type = 'button'
  save.className = 'ag-edit-save'
  save.textContent = '保存'
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.className = 'ag-edit-cancel'
  cancel.textContent = '取消'
  actions.append(save, cancel)
  area.append(ta, actions)
  item.textContent = ''
  if (num) item.append(num)
  item.append(area)
  ta.focus()
  ta.setSelectionRange(ta.value.length, ta.value.length)
  cancel.addEventListener('click', () => renderAgreement(agreementRules, agreementMax))
  save.addEventListener('click', () => { void updateAgreementRule(rule, ta.value) })
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); renderAgreement(agreementRules, agreementMax) }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void updateAgreementRule(rule, ta.value) }
  })
}

async function updateAgreementRule(from, to) {
  if (agreementBusy) return
  const nextText = String(to || '').trim()
  if (!nextText) { agSetErr('内容不能为空'); return }
  if (nextText === from) { renderAgreement(agreementRules, agreementMax); return }
  const before = agreementRules.slice()
  agSetErr('')
  agSetBusy(true)
  try {
    const r = await fetch(`${RECEIVER}/agreement/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: nextText }),
    })
    let data = null
    try { data = await r.json() } catch {}
    if (!r.ok) throw new Error((data && data.error) || `保存失败（${r.status}）`)
    if (data && Array.isArray(data.rules)) {
      renderAgreement(data.rules, data.max)
      if (agRulesChanged(before, data.rules)) { agreementDirty = true; requestAgreementPreview() }
    }
    const receipt = document.getElementById('ag-receipt')
    if (receipt) receipt.hidden = true
    showToast('已修改')
  } catch (e) {
    agSetErr((e && e.message) || '保存失败')
  } finally {
    agSetBusy(false)
  }
}

async function deleteAgreementRule(rule) {
  if (agreementBusy) return
  const before = agreementRules.slice()
  agSetErr('')
  agSetBusy(true)
  try {
    const r = await fetch(`${RECEIVER}/agreement/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: rule }),
    })
    let data = null
    try { data = await r.json() } catch {}
    if (!r.ok) throw new Error((data && data.error) || `删除失败（${r.status}）`)
    if (data && Array.isArray(data.rules)) {
      renderAgreement(data.rules, data.max)
      if (agRulesChanged(before, data.rules)) { agreementDirty = true; requestAgreementPreview() }
    }
    const receipt = document.getElementById('ag-receipt')
    if (receipt) receipt.hidden = true
    showToast('已删除')
  } catch (e) {
    agSetErr((e && e.message) || '删除失败')
  } finally {
    agSetBusy(false)
  }
}

function openAgreementPanel() {
  if (moreMenu) moreMenu.classList.remove('on')
  if (!agreementOverlay) return
  agreementDirty = false
  agreementReminded = false
  const receipt = document.getElementById('ag-receipt')
  if (receipt) receipt.hidden = true
  const remind = document.getElementById('ag-exit-remind')
  if (remind) remind.hidden = true
  agreementOverlay.classList.remove('is-reminding')
  agSetErr('')
  agreementOverlay.classList.add('on')
  { const box = agreementOverlay.querySelector('.ag-rules'); if (box) box.scrollTop = 0 }
  { const qEl = document.getElementById('ag-preview-question'); if (qEl) qEl.textContent = AG_PREVIEW_QUESTION }
  void loadAgreement()
  document.getElementById('ag-input')?.focus()
  // 打开时预览默认收起，只读后台有没有当前规则的上次结果/未完成请求（有结果不重跑，未完成才自动接着生成）。
  // 之后每改一次规则仍走 requestAgreementPreview()：自动展开预览并按正式流程试答。
  void loadAgreementPreviewOnOpen()
  agAutoGrow()
}

/** 真正收起面板：作废在途预览，清掉提醒态。 */
function hideAgreementPanel() {
  agreementOverlay?.classList.remove('on')
  agreementOverlay?.classList.remove('is-reminding')
  const remind = document.getElementById('ag-exit-remind')
  if (remind) remind.hidden = true
  agreementPreviewToken++
  agreementPreviewPending = false
  agreementDirty = false
  agreementReminded = false
}

/** 退出：本次真的改过规则才提醒一次；纯查看、或已经提醒过，直接收起，不反复拦人。 */
function closeAgreementPanel() {
  if (!agreementOverlay?.classList.contains('on')) return
  if (agreementOverlay.classList.contains('is-reminding')) { hideAgreementPanel(); return }
  if (!agreementDirty || agreementReminded) { hideAgreementPanel(); return }
  agreementReminded = true
  const remind = document.getElementById('ag-exit-remind')
  if (!remind) { hideAgreementPanel(); return }
  agreementOverlay.classList.add('is-reminding')
  remind.hidden = false
  document.getElementById('ag-remind-ok')?.focus()
}

/** 提醒里的「继续修改」：回到编辑面板，正在编辑的草稿原样还在。 */
function resumeAgreementPanel() {
  agreementOverlay?.classList.remove('is-reminding')
  const remind = document.getElementById('ag-exit-remind')
  if (remind) remind.hidden = true
  const edit = agreementOverlay?.querySelector('.ag-edit-input')
  if (edit) edit.focus()
  else document.getElementById('ag-input')?.focus()
}

document.getElementById('mm-agreement')?.addEventListener('click', openAgreementPanel)
document.getElementById('ag-close-btn')?.addEventListener('click', closeAgreementPanel)
document.getElementById('ag-remind-back')?.addEventListener('click', resumeAgreementPanel)
document.getElementById('ag-remind-ok')?.addEventListener('click', hideAgreementPanel)
document.getElementById('ag-preview-retry')?.addEventListener('click', () => { requestAgreementPreview() })
document.getElementById('ag-preview-toggle')?.addEventListener('click', () => {
  if (agreementPreviewExpanded) { agSetPreviewExpanded(false); return }
  agSetPreviewExpanded(true)
  // 点开时若还没有当前规则的有效结果，也没有请求在跑/排队，就现场试答一次（有上次结果则只是展开看）。
  if (!agreementPreviewReady && !agreementPreviewActive && !agreementPreviewPending) requestAgreementPreview()
})
bindMaskClose(agreementOverlay, closeAgreementPanel)
document.getElementById('ag-submit-btn')?.addEventListener('click', () => { void submitAgreement() })
document.getElementById('ag-input')?.addEventListener('input', agAutoGrow)
document.getElementById('ag-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void submitAgreement() }
})
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || event.defaultPrevented || !agreementOverlay?.classList.contains('on')) return
  // 提醒态按 Esc = 回到编辑（「我再改改」），不顺手把整个面板关掉。
  if (agreementOverlay.classList.contains('is-reminding')) { event.preventDefault(); resumeAgreementPanel(); return }
  closeAgreementPanel()
})
document.getElementById('nb-favorite-shortcut')?.addEventListener('click', event => openToolbox('reading', event.currentTarget))
document.getElementById('tb-close-btn')?.addEventListener('click', closeToolbox)
bindMaskClose(toolbox, closeToolbox)
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.defaultPrevented || !toolbox?.classList.contains('on')) return
  // 「运行说明」浮层开着时，Esc 先关浮层（浏览器自带的轻关闭），不要把整个工具箱一起关掉。
  if (document.getElementById('nb-favorite-help-panel')?.matches(':popover-open')) return
  event.preventDefault()
  closeToolbox()
})
document.getElementById('tb-tabs')?.addEventListener('click', function (e) {
  const tab = e.target.closest('.tb-tab')
  if (tab && tab.dataset.tab) selectToolboxTab(tab.dataset.tab)
})
// 页签栏很窄时允许横向滚动：鼠标滚轮竖着滚也换成横向滚，不要求用户去抓底部的细条。
document.getElementById('tb-tabs')?.addEventListener('wheel', function (e) {
  const bar = e.currentTarget
  if (!bar || bar.scrollWidth <= bar.clientWidth) return
  if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return
  bar.scrollLeft += e.deltaY
  e.preventDefault()
}, { passive: false })

/**
 * 阅读器：扩展自己的页面，不是注入到网站里的脚本，所以直接开一个标签页即可。
 * 侧栏太窄，长时间阅读还是在标签页里舒服。
 *
 * @param {{pick?: boolean}} [opts] `pick` = 打开后自动拉起"选电子书文件"那个系统窗口。
 *   只有**用户点了明确要打开本地文件的入口**（无书界面那条）才传它；从别处（比如
 *   「去读」某一本）不传 —— 那里用户要的是"接着读上次那本"，弹选择框是打扰。
 */
// 连续点击「打开电子书」时排队，避免两次查询都看到“没有阅读器标签页”而各开一个。
let _openReaderQueue = Promise.resolve()

function openReader(opts) {
  const url = chrome.runtime.getURL('reader.html') + (opts && opts.pick ? '?pick=1' : '')
  const run = async () => {
    let reused = false
    try {
      const opened = await chrome.tabs.query({ url: chrome.runtime.getURL('reader.html') + '*' })
      if (opened && opened.length) {
        // 已经开过多个时，选最近用过的那个，别把用户正在看的那一页顶掉。
        const tab = opened.reduce((a, b) => (Number(b.lastAccessed) || 0) > (Number(a.lastAccessed) || 0) ? b : a)
        // pick 的新意图必须随网址带过去：阅读器只有收到 ?pick=1 才会拉起选文件框。
        await chrome.tabs.update(tab.id, opts && opts.pick ? { active: true, url } : { active: true })
        reused = true
        try { await chrome.windows.update(tab.windowId, { focused: true }) } catch (e) {}
      }
    } catch (e) {}
    if (!reused) await chrome.tabs.create({ url, active: true })
    closeToolbox()
  }
  const next = _openReaderQueue.then(run, run)
  _openReaderQueue = next.catch(() => {})
  return next
}

/**
 * 译文面板里点了「删除引用」→ 走侧栏自己那条删除流程（deleteRef）。
 *
 * 面板传来的是**它画面上下划线对应的那条引用**（selectedText 是引用身份；
 * bookId / bookmarkId / 章节位置用于精确匹配，见 refreshRefs 的映射）。
 * 这里必须先在本地的 RECENT_ANNS 里找到同一条 —— deleteRef 要的是带 bookmarkId
 * 等字段的完整记录，只拿一个 selectedText 无法区分"同一段文字的两次引用"。
 *
 * @param {{selectedText?:string, bookId?:string, bookmarkId?:string}} ref
 * @returns {Promise<boolean>} 真的删掉了才 true（用户取消 → false，面板不会动下划线）
 */
async function deleteRefFromNotes(ref) {
  const want = String((ref && ref.selectedText) || '').trim()
  if (!want) return false

  /**
   * 三级匹配，从精确到宽松：
   *   ① refMatches：bookmarkId 或 章节位置——能区分同文不同处
   *   ② 书 + 原文（sameRef）：bookId 在两边都做过 baseBookId 归一化
   *   ③ 只比原文：面板那份快照可能没带 bookId（老快照 / 接收端没给）
   * 前两级都要求书对得上；只有第三级才退化成"全书范围找同文"。
   */
  const byId = ref && ref.bookmarkId
    ? RECENT_ANNS.find((a) => refMatches(a, ref))
    : null
  const hit = byId
    || RECENT_ANNS.find((a) => sameRef(a, { bookId: (ref && ref.bookId) || '', selectedText: want }))
    || RECENT_ANNS.find((a) => String(a.selectedText || '').trim() === want)
  if (!hit) {
    // 常见成因：面板里那份清单比侧栏新/旧（刚删过、或接收端还没同步）。
    // 如实说，不假装删成功——假装的话下划线会消失但引用还在。
    showToast('侧栏里已没有这条引用（可能已被删除）', true)
    return false
  }

  const gone = await deleteRef(hit)
  if (!gone) return false

  /**
   * 通知阅读器这件事现在统一在 `deleteRef()` 里做（2026-11）：
   * 卡片 / 抽屉 / 译文面板三条删除路径都走它，只在这里再发一遍会重复。
   * 面板这边拿到 true 就够了——它据此收起动作条、抹掉卡片里的下划线。
   */
  return true
}

// ── 译文对照（阅读器翻过的段落）──────────────────────────────────────────────
// 面板挂在本侧栏里（reader-notes.js 渲染），阅读器通过后台中继同步条目过来。
let notesPanel = null

// 译文对照面板：**菜单里的入口已删**（2026-11 用户定调）。它现在只有两个来源：
//   ① 阅读器顶栏的「译文」→ 经后台广播 notesOpen 到这里（openNotes）
//   ② 划词翻译完成时阅读器自己 requestNotesOpen
// 所以下面不再有 mm-notes 的点击绑定——别再加回菜单项，两个入口两套说法只会让人猜。
function openNotes() {
  const box = document.getElementById('reader-notes')
  if (!box) return
  if (!notesPanel && window.CoReadNotes) {
    notesPanel = window.CoReadNotes.mount(document.getElementById('rn-body'), {
      send: (msg) => chrome.runtime.sendMessage(msg),
      onClose: closeNotes,
      toast: (t, err) => showToast(t, err),
      // 点译文里那道"已引用"的下划线 → 动作条上的「删除引用」走这里（见 deleteRefFromNotes）
      onDeleteRef: deleteRefFromNotes,
    })
    // 打开时先拉一次当前快照（阅读器可能已经翻过几段了）
    chrome.runtime.sendMessage({ action: 'readerGet' })
      .then((r) => { if (r && r.snapshot) notesPanel.update(r.snapshot) })
      .catch(() => {})
  }
  box.classList.add('on')
  // 面板收着时可能已经收到"书页上点了某条译文"（滚动要等看得见才量得出位置，
  // 见 reader-notes.js 的 pendingJump / onShown）。显示出来以后补上这一跳。
  if (notesPanel && notesPanel.onShown) notesPanel.onShown()
}

function closeNotes() {
  document.getElementById('reader-notes')?.classList.remove('on')
}

// 阅读器那边翻译完 / 双击空白处，都会经后台广播过来
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || !msg.action) return
  if (msg.action === 'readerUpdate') {
    /**
     * 译文对照只认"当前这本书"的快照（2026-10-24 用户报"卡片一会消失一会出现"）。
     *
     * 根因：面板原先**谁推都收**（下面那行无条件 update）。而阅读器一变成可见就推一份
     * 快照（refreshRefs('visible') → scheduleSync），所以只要开着**两个阅读器标签页**
     * ——一个空白 reader.html、一个黑格尔——面板就会在"有卡片"和"0 条"之间来回跳。
     *
     * 过滤规则（不放宽）：
     *   · notify（换书/关书）照收 —— 那是"切到另一本/关掉"的唯一可靠信号；
     *   · 其余只收书 ID 相同（或任一方还没有书）的快照；
     *   · 书对不上就忽略，并留一条诊断，下次一看日志就知道是谁在推。
     *
     * ⚠️ **不能**再按 `fromActive` 过滤（2026-10-24 踩到）：用户是"阅读器标签页 +
     * 侧栏"一起用的，但也会切到别的标签页（比如聊天）再回来点侧栏上的按钮。那时
     * 阅读器不是活动标签页，它的 pending/完成快照会被整个丢掉 —— 面板就卡在旧状态：
     * 精译按钮一直显示"精译中…"、切换点了没反应。书 ID 已经足够挡住"另一个标签页
     * 在推别的书/空白页"这一种情况了。
     */
    if (notesPanel && msg.snapshot) {
      const cur = notesPanel.getSnapshot ? notesPanel.getSnapshot() : null
      const curBook = String((cur && cur.book && cur.book.bookId) || '')
      const next = msg.snapshot
      const nextBook = String((next.book && next.book.bookId) || '')
      const sameBook = !curBook || !nextBook || nextBook === curBook
      if (next.notify || sameBook) {
        notesPanel.update(next)
      } else {
        postSidebarDebug({
          stage: 'reader-update-ignored',
          curBook: curBook.slice(0, 20),
          nextBook: nextBook.slice(0, 20),
          entries: Array.isArray(next.entries) ? next.entries.length : -1,
          fromActive: msg.fromActive,
          why: '不是当前这本书推上来的（另一个阅读器标签页）',
        })
      }
    }
    // 2026-11：换书（打开/切换/关掉 PDF）时阅读器会把 notify 置真 —— 那是"把侧栏切到
    // 这本书"的可靠信号，直接用，不再反过来问"哪个 tab 是活动的"。
    // 翻页 / 新译文这类同步不带 notify：不打扰用户当前翻看的书。
    //
    // ⚠️ 2026-11 二次改版：**只认从活动标签页推上来的那一份**（后台随附 `fromActive`）。
    // 为什么必须过滤：阅读器页面**加载时**会自己打开 URL 里指定的那本书并推一份 notify，
    // 而扩展重载 / 浏览器恢复会话时，几个后台阅读器标签页会同时加载、各推一份 ——
    // 采纳它们等于让"用户根本没在看的标签页"改掉侧栏的当前书，与"侧栏只跟随活动标签页"
    // 直接冲突。`fromActive` 判不出来（null/undefined）时**照旧采纳**：
    // 宁可放过一份可疑的快照，也不要把"我问不出来"变成"侧栏不跟了"。
    if (msg.snapshot && msg.snapshot.notify) {
      if (msg.fromActive === false) {
        postSidebarDebug({
          stage: 'reader-push-ignored',
          book: String((msg.snapshot.book && msg.snapshot.book.bookId) || '(无书)').slice(0, 20),
          why: '这份快照不是活动标签页推上来的（后台挂着的阅读器不许改当前书）',
        })
      } else {
        applyReaderBookFromSnapshot(msg.snapshot)
      }
    }
    return
  }
  if (msg.action === 'notesOpen') { openNotes(); return }
  if (msg.action === 'notesClose') { closeNotes(); return }
})
function shortcutSettingsUrl() {
  const ua = globalThis.navigator?.userAgent || ''
  return /Edg\//.test(ua) ? 'edge://extensions/shortcuts' : 'chrome://extensions/shortcuts'
}
function openShortcutSettingsPage() {
  try { chrome.tabs.create({ url: shortcutSettingsUrl() }) }
  catch (e) { showToast('请在浏览器的扩展快捷键页面中修改快捷键', true) }
}
document.getElementById('sc-shortcuts-btn')?.addEventListener('click', openShortcutSettingsPage)

// 回复评论按当前书或自由对话隔离；选字不改变书中原有划线。
window.CoreadReplyComments?.configure(() => _freeMode ? _freeKey : ('book:' + (effectiveBookBase() || '')), conv => isFreeConvKey(conv) ? conv : ('book:' + baseBookId(conv === '_common' ? '' : conv)))
