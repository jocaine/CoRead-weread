/**
 * CoRead service worker
 * 拦截 /web/book/chapter/e_{N} 请求，提取章节正文，转发到本地接收端。
 *
 * 实测结论（2026-06-12）：
 * - 章节内容走标准 HTTP fetch，接口为 /web/book/chapter/e_{chapterIdx}
 * - DOM textContent 返回正确汉字，无字体混淆
 * - 无 WebSocket
 */

import { installTranslateBackground } from './translate-background.js'
import { reportExtensionToHost } from './translate-protocol.js'
import { installFavoriteBackground } from './favorite-background.js'
import { readDouyinMedia } from './favorite-douyin.js'
import { installVideoDownload } from './video-download.js'
import { installNoteOcrBackground } from './note-ocr-background.js'
import { installPlatformAccounts } from './platform-accounts.js'
import { checkDesktopConnection } from './desktop-connection.js'
installVideoDownload()

installPlatformAccounts({
  bilibili: installFavoriteBackground(),
  douyin: installFavoriteBackground('douyin'),
  xiaohongshu: installFavoriteBackground('xiaohongshu'),
})

const RECEIVER = 'http://127.0.0.1:7239'

// AI-012：放开 chrome.storage.session 给 content script 用。默认访问级别是
// TRUSTED_CONTEXTS（仅扩展页面/后台），content script 属于 untrusted context——
// 此前 content.js 里的 readSharedChapter/persistSharedChapter 一直在静默失败，
// 跨帧共享章节（coreadChapter）从未真正生效，画布书跳回章节捕获为 0。
chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' }).catch(() => {})

self.addEventListener('fetch', event => {
  const url = event.request.url
  if (!url.includes('weread.qq.com/web/book/chapter/e_')) return

  event.respondWith(
    fetch(event.request.clone()).then(async response => {
      try {
        const cloned = response.clone()
        const raw = await cloned.text()
        await extractAndForward(url, raw)
      } catch (e) {
        console.warn('[CoRead SW] extract error', e)
      }
      return response
    })
  )
})

async function extractAndForward(url, rawText) {
  // URL 格式：https://weread.qq.com/web/book/chapter/e_{chapterIdx}
  // 查询参数可能带 bookId, chapterUid 等
  const urlObj = new URL(url)
  const bookId = urlObj.searchParams.get('bookId') || ''
  const chapterUid = urlObj.searchParams.get('chapterUid') || urlObj.pathname.split('/').pop()

  let text = ''
  try {
    const json = JSON.parse(rawText)
    // 尝试常见字段：content / chapterContent / data.content
    text = json.content
      || json.chapterContent
      || (json.data && json.data.content)
      || ''
    // 如果是数组（段落数组），拼接
    if (Array.isArray(text)) text = text.join('\n\n')
    // 还没拿到就 fallback 到 raw
    if (!text && rawText.length > 200) text = rawText
  } catch {
    // 非 JSON（纯文本），直接用
    if (rawText.length > 200) text = rawText
  }

  if (!text || text.length < 100) return

  // 去掉 HTML 标签（如果有）
  text = text.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim()

  try {
    await fetch(`${RECEIVER}/content`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bookId, chapterUid, text, sourceUrl: url }),
    })
    console.log(`[CoRead SW] content saved: bookId=${bookId} uid=${chapterUid} (${text.length} chars)`)
  } catch {
    // 接收端未启动时静默失败
  }
}

// ── 来自 content.js 的 DOM 提取内容（补充路线） ────────────────────────────
self.addEventListener('message', event => {
  if (event.data?.type !== 'COREAD_DOM_CONTENT') return
  const { bookId, chapterUid, text } = event.data
  if (!text || text.length < 100) return
  fetch(`${RECEIVER}/content`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bookId, chapterUid, text, source: 'dom' }),
  }).catch(() => {})
})

// ── Side Panel ────────────────────────────────────────────────────────────────
// 点击扩展图标直接打开 side panel
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {})

/**
 * 尽力打开侧栏，并**如实回报结果**（2026-11）。
 *
 * 为什么不能只 `open().catch(()=>{})`：请我们开面板的有两条真实链路——书页画完一条
 * 划线、工具栏「查引用」——它们都只想知道"到底开没开"。吞掉错误的话，用户看到的是
 * "划线之后什么都没发生"，而我们这边连一行日志都没有。
 *
 * ⚠️ `chrome.sidePanel.open()` 必须由**用户手势**触发，且手势不穿过 sendMessage
 * 从页面传到后台（实测证据：logs\debug.jsonl 的 open-side-panel-lesson，
 * error=`sidePanel.open()` may only be called in response to a user gesture.）。
 * 所以这里的 `open()` **必须同步发起**——在监听器里 await 过任何东西再调它，
 * 连"理论上可能成功"的那点机会也没了。成功与否都返回，由调用方决定怎么兜底。
 */
function openSidePanelForTab(tabId) {
  if (!tabId) return Promise.resolve({ opened: false, error: 'no-tab' })
  // Chrome 114 之前没有 sidePanel API：老浏览器上如实回报，不要让监听器抛异常
  // （抛出去的话消息通道直接断，调用方只会看到一句"Receiving end does not exist"）
  if (!chrome.sidePanel || !chrome.sidePanel.open) return Promise.resolve({ opened: false, error: 'no-sidePanel-api' })
  const p = chrome.sidePanel.open({ tabId })
  return Promise.resolve(p).then(
    () => ({ opened: true }),
    async (e) => {
      // 失败时要分清"已经被用户开着了"（无害）与"缺手势"（浏览器策略，我们改不了）
      let alreadyOpen = false
      try {
        const ctxs = await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })
        alreadyOpen = !!(ctxs && ctxs.length)
      } catch {}
      return { opened: false, alreadyOpen, error: String((e && e.message) || e) }
    },
  )
}

// ── 语音输入快捷键（2026-12）──────────────────────────────────────────────────
// 快捷键由后台收到；侧栏可能还没开。两步顺序有讲究：
//   ① openSidePanelForTab() 必须在 onCommand 回调的同步段里发起（需要用户手势）；
//   ② 再写待办 + 通知侧栏：已打开的侧栏立刻响应；刚打开还没加载完的，
//      加载后从 storage.session 读这枚待办自动开始录音（见 sidebar.js consumePendingVoiceCommand）。
// 待办写进 session（浏览器关掉即清），带时间戳，侧栏只认 15 秒内的。
// 默认键是 Ctrl+Shift+8（不是 Alt+V：那是 Chrome 自带的查看菜单，扩展收不到）。
// 注意：改完扩展后要把**已经打开的侧栏关掉再重开**，旧侧栏页面里还是旧代码/旧键名，
// 容易让人以为快捷键还是旧的。
// 全局快捷键可能在别的程序有焦点时按下：把 Chrome 窗口提到前台，用户才看得到
// 侧栏里的「正在听你说」提示；这一步不要求手势，也不影响录音本身。
// 代读弹窗用一条长连接告诉后台「现在最上层有弹窗」：弹窗里的文本框优先接语音，
// 侧栏不能抢；弹窗挡着却没有文本框时只给提示。长连接在弹窗关闭时断开。
// 同一个标签页里可能同时有两个文档（阅读器页 + 它内嵌的代读结果页），各自都可能有弹窗，
// 所以按标签页存一列，取最后打开的那个；关掉一个还能退回另一个，而不是整格清空。
const voiceModalPorts = new Map() // tabId -> [{ port, tabId, hasField }]（按弹窗打开先后排列）
function removeVoiceModalEntry(entry) {
  if (!entry) return
  const list = voiceModalPorts.get(entry.tabId)
  if (!list) return
  const next = list.filter(item => item !== entry)
  if (next.length) voiceModalPorts.set(entry.tabId, next)
  else voiceModalPorts.delete(entry.tabId)
}
function voiceModalForTab(tabId) {
  const list = tabId ? voiceModalPorts.get(tabId) : null
  return list && list.length ? list[list.length - 1] : null
}
/** 把这次语音交给弹窗；端口已断就顺手摘掉，返回 false 让调用方继续找别的落点。 */
function startVoiceModal(modal) {
  try {
    modal.port.postMessage({ action: modal.hasField ? 'start' : 'blocked' })
    return true
  } catch {
    removeVoiceModalEntry(modal)
    return false
  }
}

/** 逐个试当前标签页上登记着的弹窗（最后打开的最先试）；端口已断的摘掉后继续试下一个。 */
function routeVoiceToModal(tabId) {
  let modal = voiceModalForTab(tabId)
  while (modal) {
    if (startVoiceModal(modal)) return true
    modal = voiceModalForTab(tabId)
  }
  return false
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'coread-voice-modal') return
  let entry = null
  port.onMessage.addListener(msg => {
    if (!msg || typeof msg.hasField !== 'boolean') return
    // 端口自带的 sender.tab 最可信：内嵌 iframe 里 chrome.tabs.getCurrent() 可能拿不到编号，
    // 不能只信页面报来的 tabId。
    const tabId = Number(port.sender?.tab?.id) || Number(msg.tabId) || 0
    if (!tabId) return
    if (entry) {
      if (entry.tabId === tabId) { entry.hasField = msg.hasField; return }
      removeVoiceModalEntry(entry)
    }
    entry = { port, tabId, hasField: msg.hasField }
    const list = voiceModalPorts.get(tabId) || []
    list.push(entry)
    voiceModalPorts.set(tabId, list)
  })
  port.onDisconnect.addListener(() => {
    if (entry) removeVoiceModalEntry(entry)
  })
})

function notifySidebarVoice() {
  return (async () => {
    try { await chrome.storage.session.set({ coreadPendingVoice: Date.now() }) } catch {}
    let handled = false
    try {
      const res = await chrome.runtime.sendMessage({ action: 'coreadVoiceInput' })
      handled = !!(res && res.ok)
    } catch {}
    if (handled) {
      try { await chrome.storage.session.remove('coreadPendingVoice') } catch {}
    }
  })()
}

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'voice-input') return
  if (tab?.windowId !== undefined) {
    try { chrome.windows.update(tab.windowId, { focused: true }).catch(() => {}) } catch {}
  }
  if (tab?.id) {
    if (routeVoiceToModal(tab.id)) return
    // 必须在用户手势的同步段里发起（见上方注释）；有弹窗时已经在上面提前返回。
    openSidePanelForTab(tab.id)
    void notifySidebarVoice()
    return
  }
  // 全局快捷键在 Chrome 窗口失焦或焦点在侧栏时，tab 参数可能是空的（文档里它是可选的）。
  // 这时先向最近聚焦的窗口问活动标签页，有弹窗仍优先给它；拿不到弹窗才回侧栏。
  void (async () => {
    let active = null
    try { const [found] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }); active = found || null } catch {}
    if (active?.id) {
      if (routeVoiceToModal(active.id)) return
      openSidePanelForTab(active.id)
    }
    await notifySidebarVoice()
  })()
})
// ── 打开代读结果页：同一份结果（同一视频 / 同一本书）只保留一个标签页 ──────────
/**
 * 从标签页网址里认出一份代读结果。只认扩展自己的 guided-reading.html，
 * 其它页面（微读、B 站、阅读器）一律不算。认不出返回 null。
 */
function guidedReadingTabInfo(tab) {
  try {
    const u = new URL(String(tab?.url || ''))
    const own = new URL(chrome.runtime.getURL('guided-reading.html'))
    if (u.protocol !== own.protocol || u.host !== own.host || u.pathname !== own.pathname) return null
    const id = Number(u.searchParams.get('id'))
    if (!Number.isSafeInteger(id) || id <= 0) return null
    return { id }
  } catch { return null }
}

/** 结果编号 → 它所属的会话（视频是 video_…，书是 rd_…）。拿不到就返回空串。 */
async function guidedReadingConversation(id) {
  try {
    const response = await fetch(RECEIVER + '/guided-reading?id=' + encodeURIComponent(id), { signal: AbortSignal.timeout(3000) })
    if (!response.ok) return ''
    const data = await response.json()
    return String(data?.conversation || '')
  } catch { return '' }
}

async function openReadingResultPageNow(msg) {
  const id = Number(msg?.messageId) || 0
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, error: '代读结果编号无效。' }
  // 列表页已知这本书 / 这支视频的标题：随 URL 带到结果页，标签栏不用等接口返回就能写对。
  const title = typeof msg?.title === 'string' ? msg.title.trim().slice(0, 300) : ''
  let url = chrome.runtime.getURL('guided-reading.html') + '?id=' + id
  if (title) url += '&title=' + encodeURIComponent(title)
  let reused = false
  let target = null
  try {
    const opened = await chrome.tabs.query({ url: chrome.runtime.getURL('guided-reading.html') + '*' })
    const candidates = (opened || [])
      .map(tab => ({ tab, ...(guidedReadingTabInfo(tab) || {}) }))
      .filter(item => item.id > 0)
    // ① 同一份结果已经开着：只切过去，不重载，保留页内阅读位置。
    let match = candidates.find(item => item.id === id) || null
    // ② 同一视频 / 同一本书的另一份结果：复用它那一个标签页并换成新结果。
    if (!match && candidates.length) {
      const wanted = await guidedReadingConversation(id)
      if (wanted) {
        for (const item of candidates) {
          const conversation = await guidedReadingConversation(item.id)
          if (conversation && conversation === wanted) { match = item; break }
        }
      }
    }
    if (match) {
      if (match.id === id) await chrome.tabs.update(match.tab.id, { active: true })
      else await chrome.tabs.update(match.tab.id, { active: true, url })
      target = match.tab
      reused = true
      try { await chrome.windows.update(match.tab.windowId, { focused: true }) } catch {}
    }
  } catch (e) {}
  try {
    if (!reused) {
      const tab = await chrome.tabs.create({ url })
      return { ok: true, tabId: tab && tab.id }
    }
    return { ok: true, tabId: target.id, reused: true }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
}

// 连点两下 / 两个入口同时打开时排队：后一次等前一次把标签页建出来再查，才不会各开一个。
let readingPageOpenQueue = Promise.resolve()
function openReadingResultPage(msg) {
  const run = () => openReadingResultPageNow(msg)
  const next = readingPageOpenQueue.then(run, run)
  readingPageOpenQueue = next.catch(() => {})
  return next
}

// 来自 content.js / sidebar 的消息
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.action === 'coreadHandoffVisible') {
    if (!Number.isSafeInteger(msg.result) || sender.id !== chrome.runtime.id) return
    fetch(RECEIVER + '/usage', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'view', kind: 'reading', result: msg.result }),
    }).then(() => sendResponse(true), () => sendResponse(false))
    return true
  }
  if (msg?.action === 'coreadDouyinMediaFallback') {
    if (sender.url !== chrome.runtime.getURL('sidebar.html')) return
    Promise.resolve().then(() => readDouyinMedia(msg.id)).then(
      media => sendResponse({ media }),
      error => sendResponse({ error: error.message }),
    )
    return true
  }
  // 侧栏自己点话筒时，也先问一句活动标签页上有没有打开着的弹窗（阅读器/代读页里的评论框）；
  // 有就交给弹窗接，别把话写进侧栏输入框。
  if (msg?.action === 'coreadVoiceModalStart') {
    void (async () => {
      let handled = false
      try {
        const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
        handled = routeVoiceToModal(active?.id)
      } catch {}
      sendResponse({ handled })
    })()
    return true
  }
  if (msg.action === 'openPanel') {
    openSidePanelForTab(sender.tab?.id).then(sendResponse)
    return true   // 异步回报（调用方要把结果写进日志）
  }

  // 视频代读没有原页面可以挂结果 → 开一个独立结果页（2026-12）。
  // 与「阅读原文/代读结果」那套同一个页面（guided-reading.html?id=<消息号>），只是不带
  // embedded=1：它自己就是一个整页，不塞进原文页的 deck 里。
  if (msg.action === 'openReadingResultPage') {
    openReadingResultPage(msg).then(sendResponse)
    return true   // 异步回报
  }

  // 引用删除后 → 通知微信读书 tab 刷新共读标记
  if (msg.action === 'refreshCoReadMarks') {
    chrome.tabs.query({ url: 'https://weread.qq.com/*' }).then(([tab]) => {
      if (!tab?.id) return
      chrome.tabs.sendMessage(tab.id, { action: 'refreshCoReadMarks' }).catch(() => {})
    })
    return false
  }
  // getReadingContext 已改为侧栏直接定向查询活动 tab（AI-008），不再走 SW 转发，
  // 此前的转发分支已删除。
})

// ── 向本机服务报到（托盘「打开 CoRead 阅读器」要用）──────────────────────────
// 扩展 ID 只有浏览器知道，托盘那个独立进程问不到；这里每次启动报一次，接收端落成
// data\runtime\extension-id。三个入口各报一次，覆盖全部"浏览器重新认识这个插件"的时机：
//   · 浏览器刚启动 → onStartup（SW 被拉起）
//   · 插件刚装上 / 刚更新 / 被重新加载 → onInstalled
//   · SW 因空闲被回收后又被唤醒 → 顶层这一行
// 重复报到无害：接收端覆盖写同一个文件，ID 没变就不打日志。
reportExtensionToHost()
chrome.runtime.onStartup.addListener(() => reportExtensionToHost())
chrome.runtime.onInstalled.addListener(async ({ reason, previousVersion }) => {
  if (reason === 'install') {
    // 仅本地保留安装的北京时间自然日，授权后清掉。升级不重置安装日期。
    const installDay = Math.floor((Date.now() + 8 * 3600000) / 86400000)
    await chrome.storage.local.set({ installedWithFunnels: installDay }).catch(() => {})
    const { os } = await chrome.runtime.getPlatformInfo()
    if (os !== 'win' || !(await checkDesktopConnection())) {
      await chrome.tabs.create({ url: chrome.runtime.getURL('setup.html') })
    }
  } else if (reason === 'update' && previousVersion !== chrome.runtime.getManifest().version) {
    const url = new URL(chrome.runtime.getURL('setup.html'))
    if (previousVersion) url.searchParams.set('since', previousVersion)
    await chrome.tabs.create({ url: url.href })
  }
  await reportExtensionToHost()
})

// ── 教程状态迁移（2026-10-20）───────────────────────────────────────────────
// 内置的《第一次共读》连同它的课程引导已经**整套删掉**，改成一本真的 PDF
//（用户放进书库的《CoRead 使用教程》）。这里只做一件事：把老版本留在 storage 里的
// `tutorialRun` 清掉——不清的话它永远躺在那儿没人读，属于"看不见的垃圾"。
// 只需要跑一次，所以不再挂 onStartup / onInstalled（那两条是为旧功能的生命周期服务的）。
;(async () => {
  try {
    const st = await chrome.storage.local.get('tutorialRun')
    if (st && st.tutorialRun) await chrome.storage.local.remove('tutorialRun')
  } catch (e) {}
})()

// ── 翻译能力（框选截图 / 划词）────────────────────────────────────────────────
// 逻辑都在 translate-background.js 里，只在这里装配，避免和共读的 SW 逻辑混在一起。
// 它自带一个 chrome.runtime.onMessage 监听，只接管自己认识的那些 action。
installTranslateBackground()

// ── 图文笔记的图片文字识别（小红书正文画在图片里的情况）──────────────────────
// 自己一个监听，只认 action=noteOcr；模型通道沿用上面翻译那套配置。
installNoteOcrBackground()
