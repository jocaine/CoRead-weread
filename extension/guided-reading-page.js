import { placeSourcePopover, revealSourceHighlight } from './shared/source-popover-position.js'
import { sentenceSourceAnchors, sourcePreviewParts, sourceReferenceCopy } from './reading-source-preview.js'
import { confirmReadingDelete } from './reading-delete.js'
import { noteInBlock, notesInReadingOrder, emphasisHtml, tocEntries } from './guided-reading-model.js'

const $ = id => document.getElementById(id)
const pageParams = new URL(location.href).searchParams
const id = Number(pageParams.get('id'))
const embedded = pageParams.get('embedded') === '1'
if (embedded) document.body.classList.add('in-place-result')
const endpoint = `http://127.0.0.1:7239/guided-reading?id=${id}`

/**
 * 浏览器标签标题：显示这份代读对应的书 / 视频标题，而不是笼统的“代读”。
 * 标题能先由列表页经 URL 带进来（打开瞬间就写对），结果取回后再用 result.title 校准。
 */
function setReadingTabTitle(title) {
  const name = String(title || '').replace(/\s+/g, ' ').trim()
  document.title = name ? name + ' · 代读 · CoRead' : '代读 · CoRead'
}
if (!embedded) {
  const initialTitle = pageParams.get('title') || ''
  if (initialTitle.trim()) setReadingTabTitle(initialTitle)
}

const stateKey = `guided-reading-view:${id}`
let result, notes = [], pendingNote = null, selection = null, saving = false, view = {}
try { view = JSON.parse(localStorage.getItem(stateKey) || '{}') } catch {}
const blockViews = new Map()
// 目录：entries 来自 guided-reading-model.js 的 tocEntries，buttons 与之一一对应；
// open 记的是面板是否打开（面板在 DOM 里只有一份，独立页与嵌入页共用）。
const toc = { entries: [], buttons: [], open: false }
// 核查资料编号 → 资料（render 时按 result.sources 建）：文内 [n] 只有对得上的才做成角标。
let sourceByN = new Map()
// 角标跳走前的位置：{ scrollTop, marker }。左下角的「回到刚才的位置」据此滚回去。
let jumpBack = null
const make = (tag, className = '', text = '') => { const el = document.createElement(tag); el.className = className; el.textContent = text; return el }
// 注释角标浮层：和侧栏 AI 回复气泡里的蓝色角标一样，固定在选区最后一个字的右上方。
// 它是独立于正文的按钮层，不写进文字节点，所以不会改变备注/选区依赖的字符偏移。
const noteBadgeLayer = make('div', 'note-badges')
noteBadgeLayer.id = 'reading-note-badges'; noteBadgeLayer.hidden = true
document.body.append(noteBadgeLayer)
let noteBadgeNotes = [], noteBadgeFrame = 0
const safeUrl = value => { try { const u = new URL(value); return /^https?:$/.test(u.protocol) ? u.href : '' } catch { return '' } }
function persistView() { try { localStorage.setItem(stateKey, JSON.stringify(view)) } catch {} }
function notice(text) { $('page-notice').textContent = text; $('page-notice').hidden = false; setTimeout(() => { $('page-notice').hidden = true }, 4000) }


// ── 弹窗里的语音输入（2026-12）──────────────────────────────────────────────
// 后台的语音快捷键先问本页有没有打开着的弹窗：有就把语音直接交给弹窗里的输入框，
// 侧栏不再抢；弹窗挡着却没有文本框时只提示，不往后面写。
let voiceTabId = null
let voicePort = null
let voiceSyncScheduled = false
let voiceHeartbeat = null

function startDialogVoice() {
  if (saving) return
  // 代读页只允许「添加到对话」弹窗里的评论文本框接语音。
  const target = CoreadVoiceFocus.pick(() => null, { allowed: el => el.id === 'note-comment' })
  if (target.barrier || !target.input) {
    notice(target.reason === 'not-allowed'
      ? '这个输入框不支持语音；语音只用于「添加到对话」里的评论文本框。'
      : '这里没有可输入文字的地方：先关闭这个窗口，或回到侧栏对话再按一次。')
    return
  }
  if (!target.modal) return
  const button = $('note-mic')
  if (!button) return
  void localSpeech.microphone(target.input, button)
}

function syncVoiceModal() {
  const target = CoreadVoiceFocus.pick(() => null, { allowed: el => el.id === 'note-comment' })
  if (!target.modal) {
    if (voicePort) { try { voicePort.disconnect() } catch {} voicePort = null }
    if (voiceHeartbeat) { clearInterval(voiceHeartbeat); voiceHeartbeat = null }
    return
  }
  // 心跳跟「弹窗还开着」绑定，不跟连接绑定：后台休眠/重载会掐断长连接，
  // 只有连着的时候才发消息，弹窗开久后快捷键就再也不会落到这里（退回侧栏输入框）。
  if (!voiceHeartbeat) voiceHeartbeat = setInterval(syncVoiceModal, 20000)
  if (!voicePort) {
    try {
      voicePort = chrome.runtime.connect({ name: 'coread-voice-modal' })
      voicePort.onMessage.addListener(msg => {
        if (msg?.action === 'start') startDialogVoice()
        else if (msg?.action === 'blocked') notice('这里没有可输入文字的地方：先关闭这个窗口，或回到侧栏对话再按一次。')
      })
      voicePort.onDisconnect.addListener(() => { voicePort = null })
    } catch { voicePort = null }
  }
  // tabId 只是备用线索：内嵌 iframe 里 chrome.tabs.getCurrent() 可能拿不到编号，
  // 后台优先用端口自带的 sender.tab，所以这里拿不到也照样登记。
  try { voicePort?.postMessage({ tabId: voiceTabId, hasField: !target.barrier }) } catch {}
}
try { chrome.tabs.getCurrent()?.then?.(tab => { voiceTabId = tab?.id ?? null; syncVoiceModal() })?.catch?.(() => {}) } catch {}
new MutationObserver(() => {
  if (voiceSyncScheduled) return
  voiceSyncScheduled = true
  requestAnimationFrame(() => { voiceSyncScheduled = false; syncVoiceModal() })
}).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open', 'aria-modal', 'hidden'] })

$('note-mic').addEventListener('click', startDialogVoice)
$('note-dialog').addEventListener('close', () => {
  if ($('note-mic')?.dataset.state === 'recording') localSpeech.cancel()
  syncActiveNoteBadge()
})

let pinnedPage = !embedded && view.page === 'reader' ? 'reader' : 'result', hoverTimer, leaveTimer, tabRestoreTimer, readerUrl = ''
/** 阅读进度条：只在这份长文的结果视图里显示（阅读器 iframe 里没意义） */
function paintProgress() {
  const bar = $('read-progress'), scroll = $('reading-scroll')
  if (!bar || !scroll) return
  const max = scroll.scrollHeight - scroll.clientHeight
  const ratio = max > 0 ? Math.min(1, Math.max(0, scroll.scrollTop / max)) : 0
  bar.style.width = (ratio * 100).toFixed(2) + '%'
}
/**
 * 顶栏的 scroll edge effect（HIG › Layout：控件不要靠一块常驻底色区分，让内容滚到
 * 它下面时再浮起来）。页面在顶部时顶栏是透明的；任何视图开始滚动就加上 .scrolled
 *（磨砂 + 发丝线）。结果页和原文页各有一条滚动容器，都要接。
 */
function syncTopbar() {
  const topbar = document.querySelector('.topbar')
  if (!topbar) return
  const front = $('workspace')?.dataset.front === 'reader' ? $('source-reader-scroll') : $('reading-scroll')
  topbar.classList.toggle('scrolled', (front?.scrollTop || 0) > 2)
}
function showPage(page, pin = false) {
  if (page === 'reader' && !result) return
  if (page === 'reader' && readerUrl && !$('reader-frame').getAttribute('src')) $('reader-frame').src = readerUrl
  $('workspace').dataset.front = page
  for (const name of ['reader', 'result']) {
    const active = page === name, sheet = $(name + '-sheet'), tab = $(name + '-tab')
    sheet.classList.toggle('front-sheet', active); sheet.classList.toggle('back-sheet', !active)
    sheet.inert = !active
    tab.setAttribute('aria-selected', String(active)); tab.tabIndex = active ? 0 : -1
  }
  const progress = $('read-progress')
  if (progress) progress.hidden = page !== 'result'
  if (page === 'result') paintProgress()
  if (page !== 'result') closeToc()
  if (page !== 'result') { hideJumpBack(); noteBadgeLayer.hidden = true } else queueNoteBadges()
  syncTopbar()
  $('selection-note').hidden = true
  selection = null
  if (pin) { pinnedPage = page; view.page = page; persistView() }
}
for (const [index, page] of ['reader', 'result'].entries()) {
  const tab = $(page + '-tab')
  tab.addEventListener('pointerenter', e => {
    clearTimeout(hoverTimer); clearTimeout(leaveTimer); clearTimeout(tabRestoreTimer)
    if (e.pointerType !== 'mouse' || $('note-dialog').open || String(document.getSelection() || '').trim()) return
    hoverTimer = setTimeout(() => showPage(page), 180)
  })
  tab.addEventListener('pointerleave', () => {
    // 悬停预览只发生在"鼠标停在切换器上"的时候；指针一离开切换器就回落到已固定的视图，
    // 否则点过别的页签再回来看这份结果，会被一次无意的悬停换走且回不来（实测）。
    // 用独立定时器：指针从切换器移进正文区会触发 workspace 的 pointerenter，
    // 那个监听会清掉 leaveTimer——共用定时器的话回落就永远不执行。
    clearTimeout(hoverTimer)
    clearTimeout(tabRestoreTimer)
    tabRestoreTimer = setTimeout(() => { if (!$('note-dialog').open) showPage(pinnedPage) }, 220)
  })
  tab.addEventListener('click', () => { clearTimeout(hoverTimer); showPage(page, true) })
  tab.addEventListener('keydown', e => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    const next = e.key === 'Home' ? 'reader' : e.key === 'End' ? 'result' : index ? 'reader' : 'result'
    showPage(next, true); $(next + '-tab').focus()
  })
}
$('workspace').addEventListener('pointerenter', () => clearTimeout(leaveTimer))
$('workspace').addEventListener('pointerleave', e => {
  if (e.relatedTarget && $('workspace').contains(e.relatedTarget)) return
  clearTimeout(hoverTimer)
  leaveTimer = setTimeout(() => { if (!$('note-dialog').open) showPage(pinnedPage) }, 350)
})
for (const page of ['reader', 'result']) $(page + '-sheet').addEventListener('pointerdown', () => { if ($('workspace').dataset.front === page) showPage(page, true) }, { capture: true })
for (const page of ['reader', 'result']) $(page + '-sheet').addEventListener('wheel', () => { if ($('workspace').dataset.front === page && pinnedPage !== page) showPage(page, true) }, { passive: true })
$('reader-frame').addEventListener('pointerenter', () => { if ($('workspace').dataset.front === 'reader') showPage('reader', true) })

async function request(options) {
  const response = await fetch(endpoint, options)
  const data = await response.json().catch(() => null)
  if (!response.ok || !data) throw Error(data?.error || '无法读取代读结果，请重启 CoRead 主程序后刷新。')
  return data
}

/* ── 顶栏「⋯」菜单：重新生成 / 删除代读都收在这里，页面上不再放两颗按钮 ────── */
const docMenu = $('doc-menu'), docMenuBtn = $('doc-menu-btn')
let docActionBusy = false
let videoResultRevoked = false
let leavingVideoResult = false

/** 视频 / 笔记 / 图文的结果页：列表一项里通常还有推荐结论，删深度代读不等于删整项。 */
const isVideoResult = () => /^video_/.test(String(result?.conversation || ''))

/**
 * 视频结果被删除或重新生成后直接退出（2026-12 用户定）：
 * 不在这儿留一张“已删除 / 重读中”的空壳——独立标签页关掉自己，嵌在阅读器里的请宿主撤掉结果层。
 * 列表项由主程序的 readings-changed 事件同步：删深度代读 → 推荐还在时该项保留并回到“只有推荐”；
 * 旧版纯代读项没有推荐可留 → 该项消失；重新生成 → 变成不可点的「正在代读…」。
 */
function leaveVideoResult() {
  videoResultRevoked = true
  if (leavingVideoResult) return
  leavingVideoResult = true
  if (embedded) { parent.postMessage({ type: 'coread-reading-deleted', id }, '*'); return }
  try {
    chrome.tabs.getCurrent().then(tab => {
      if (tab?.id) chrome.tabs.remove(tab.id).catch(() => window.close())
      else window.close()
    }).catch(() => window.close())
  } catch { window.close() }
  // 关标签页被拦住（极少见）时退回状态卡：至少不能把旧结果或空菜单留在屏幕上看。
  setTimeout(() => showVideoRegenerating(), 800)
}

function showVideoRegenerating() {
  videoResultRevoked = true
  $('reading-document').replaceChildren(loadCard('这份结果已删除', '重新代读完成后，可在侧栏的代读列表打开新结果。'))
  if (docMenuBtn) docMenuBtn.hidden = true
  buildToc([])
  hideJumpBack()
}

const resultEvents = typeof EventSource === 'function' && !embedded ? new EventSource('http://127.0.0.1:7239/events') : null
if (resultEvents) {
  resultEvents.onmessage = event => {
    try {
      const message = JSON.parse(event.data)
      if (message.type !== 'readings-changed') return
      const gone = message.deletedIds?.includes(id) || (message.deletedConversation && message.bookKey === result?.conversation)
      if (!gone) return
      // 视频：结果页和列表项是一一对应的——别处删了结果 / 删了列表项 / 重新生成，这里直接退出。
      if (isVideoResult()) leaveVideoResult()
      else showVideoRegenerating()
    } catch {}
  }
  window.addEventListener('pagehide', () => resultEvents.close(), { once: true })
}

function closeDocMenu(returnFocus = false) {
  if (!docMenu || docMenu.hidden) return
  docMenu.hidden = true
  docMenuBtn?.setAttribute('aria-expanded', 'false')
  if (returnFocus) docMenuBtn?.focus()
}
function openDocMenu() {
  if (!docMenu || !result) return
  closeToc()
  docMenu.hidden = false
  docMenuBtn?.setAttribute('aria-expanded', 'true')
  docMenu.querySelector('[role="menuitem"]')?.focus()
}
async function runDocAction(action) {
  if (docActionBusy || !result) return
  const deletingVideo = action === 'delete-result' && isVideoResult()
  if (action === 'delete-result' && !await confirmReadingDelete(deletingVideo ? {
    title: '删除这份深度代读？',
    message: '只删除深度代读结果；推荐结论和原文如果还在，会继续保留，之后可以重新发起深度代读。',
  } : {})) return
  docActionBusy = true
  const items = [...(docMenu?.querySelectorAll('button') || [])]
  for (const item of items) item.disabled = true
  try {
    if (action === 'export-pdf' || action === 'send-pdf' || action === 'send-html') {
      const format = action === 'send-html' ? 'html' : 'pdf'
      const label = format === 'html' ? '网页版 HTML' : 'PDF'
      let targetQq = ''
      if (action === 'send-pdf' || action === 'send-html') {
        if (result.reading?.scope !== '整个视频') return
        const input = window.prompt('输入对方的 QQ 号，把这份' + label + '发给对方：', '')
        if (input == null) return
        targetQq = String(input).trim()
        if (!/^[1-9]\d{4,14}$/.test(targetQq)) { notice('请输入正确的 QQ 号。'); return }
      }
      const resp = await fetch('http://127.0.0.1:7239/guided-reading/export-reading', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: result.id, targetQq, format }),
      })
      const data = await resp.json().catch(() => null)
      if (!resp.ok || !data?.ok) throw Error(data?.error || '导出失败，请确认 CoRead 正在运行。')
      if (action === 'send-pdf' || action === 'send-html') notice('已把' + label + '发给 ' + targetQq + '。')
      else {
        notice('已导出 PDF：' + data.fileName)
        if (typeof chrome !== 'undefined' && chrome.tabs?.create) chrome.tabs.create({ url: 'http://127.0.0.1:7239/exported-file?name=' + encodeURIComponent(data.fileName) })
      }
      return
    }
    await request({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) })
    if (action === 'delete-result') {
      if (embedded) parent.postMessage({ type: 'coread-reading-deleted', id: result.id }, '*')
      else if (isVideoResult()) { leaveVideoResult(); return }
      else $('reading-document').replaceChildren(loadCard('这份代读已删除', '可以回到原文页继续读，或从侧栏重新发起代读。'))
      if (docMenuBtn) docMenuBtn.hidden = true
      // 目录也一起撤掉：页面上已经没有可跳的段了。
      buildToc([])
      hideJumpBack()
    } else if (isVideoResult()) {
      // 视频代读重新生成：旧结果作废，直接退出；列表那一项由事件切成不可点的「正在代读…」。
      if (embedded) parent.postMessage({ type: 'coread-reading-deleted', id: result.id }, '*')
      else { leaveVideoResult(); return }
    }
    else notice('已提交重新生成，成功后替换原标签')
  } catch (e) {
    notice(e.message)
  } finally {
    docActionBusy = false
    for (const item of items) item.disabled = false
  }
}
if (docMenuBtn && docMenu) {
  docMenuBtn.addEventListener('click', (event) => {
    event.stopPropagation()
    if (docMenu.hidden) openDocMenu(); else closeDocMenu()
  })
  docMenu.addEventListener('click', (event) => {
    const item = event.target.closest?.('[role="menuitem"]')
    if (!item) return
    closeDocMenu()
    runDocAction(item.dataset.action)
  })
  document.addEventListener('click', (event) => {
    if (!docMenu.hidden && !event.target.closest?.('#doc-menu, #doc-menu-btn')) closeDocMenu()
  })
  document.addEventListener('keydown', (event) => {
    if (docMenu.hidden) return
    if (event.key === 'Escape') { event.preventDefault(); closeDocMenu(true); return }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const items = [...docMenu.querySelectorAll('button')]
    const at = items.indexOf(document.activeElement)
    const next = event.key === 'ArrowDown' ? (at + 1) % items.length : (at <= 0 ? items.length - 1 : at - 1)
    items[next]?.focus()
  })
}
// 嵌入阅读器时顶栏是隐藏的，由宿主（reading-deck-host.js）的「⋯」转发重新生成/删除。
window.addEventListener('message', event => {
  if (event.source !== parent) return
  if (event.data?.type !== 'coread-reading-manage') return
  if (!['regenerate', 'delete-result'].includes(event.data.action)) return
  runDocAction(event.data.action)
})

/* ── 阅读外观：纸面配色，和阅读器共用 ──────────────────────────────────────
 * 结果页的颜色一直跟着阅读器走（reader-appearance.js 把 --rd-* 写到根元素上），
 * 但此前只有阅读器里能改：读者在这页看得难受时，得先回去找阅读器（2026-12 用户报）。
 * 现在两个入口、一份面板：独立页用顶栏「外观」，嵌入页（没有顶栏）用右上角浮钮。
 * 选中的是**同一个全局偏好**（chrome.storage.local 的 readerAppearance），
 * 所以在这里换纸面，PDF 书页也会一起换。
 */
const appearance = window.CoReadReaderAppearance
const appearancePanel = $('appearance-panel')
function syncAppearanceInputs() {
  if (!appearance || !appearancePanel) return
  const current = appearance.get().id
  for (const input of appearancePanel.querySelectorAll('input[name="gd-appearance"]')) input.checked = input.value === current
}
if (appearance && appearancePanel) {
  const options = $('appearance-options')
  for (const preset of appearance.presets) {
    const label = make('label')
    const input = document.createElement('input')
    input.type = 'radio'
    input.name = 'gd-appearance'
    input.value = preset.id
    const preview = make('span', 'appearance-preview', 'Aa')
    preview.style.backgroundColor = preset.background
    preview.style.color = preset.foreground
    preview.setAttribute('aria-hidden', 'true')
    label.append(input, preview, make('span', 'appearance-name', preset.name))
    options.append(label)
  }
  appearancePanel.addEventListener('change', event => {
    const input = event.target.closest?.('input[name="gd-appearance"]')
    if (input) appearance.set(input.value, true)
  })
  window.addEventListener('coread-appearance-change', syncAppearanceInputs)
  syncAppearanceInputs()
}

function openNote(note) {
  pendingNote = { ...note }
  // 已发送的注释只供回看：它已经随提问交给 AI，不能在这里改字或移除（改的是别的消息）。
  const sent = !!note.sent
  $('note-title').textContent = sent ? '已发送的注释' : note.id ? '编辑注释' : '添加到对话'
  $('note-quote').textContent = note.quote
  $('note-comment').readOnly = sent
  $('note-comment').value = note.comment || ''
  $('note-error').textContent = ''
  $('note-delete').hidden = sent || !note.id
  $('note-save').hidden = sent
  $('note-cancel').textContent = sent ? '关闭' : '取消'
  $('selection-note').hidden = true
  $('note-dialog').showModal()
  if (!sent) $('note-comment').focus()
  syncActiveNoteBadge()
}

/** 新版讲解块带 block.markdown，渲染加粗/斜体（规则与纯文本见 guided-reading-model.js）；原文块与旧结果保持纯文本。 */
function renderCopy(copy, block) {
  if (block.kind === 'explanation' && typeof block.markdown === 'string') copy.innerHTML = emphasisHtml(block.markdown)
  else copy.textContent = block.text
  // 原文块里的两种标注：正文没有复述的数据/年份/清单（悬停才亮的高亮）＋作者引述的别人观点。
  // 两者可能落在同一句上，由 decorateSourceAnnotations 先切区间再画，只包文字、不改字符数，
  // 所以备注、选中解读的偏移不受影响（见 guided-reading-model.js 的 sourceHighlights）。
  if (block.kind === 'source') decorateSourceAnnotations(copy, block)
  if (block.kind !== 'explanation') return
  // 顺序有讲究：先包旧讨论原话（可能很长，带上引号），再包角标——角标落在原话里也只会
  // 包在斜体内部，不会出现两段 range 互相切开。
  decorateUserQuotes(copy, block)
  if (String(block.id).startsWith('section-')) decorateCitations(copy)
  // [原文] 是「正文句子 → 原文那一句」的入口，紧跟在定性总结后面（2026-12-09 用户澄清）。
  if (String(block.id).startsWith('section-')) decorateSourceMarks(copy, block)
}
/**
 * 把 root 里每一处 needle 包进 create() 造的空元素。
 * 只处理落在单个文字节点里的匹配（原话与角标都是程序按整段插进来的，不会跨节点）；
 * 从后往前包，包一层不改变文字内容，前面几处的偏移仍然有效（和 wrapNoteRange 同一个办法）。
 */
function wrapTextOccurrences(root, needle, create) {
  if (!needle) return 0
  const hits = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const node = walker.currentNode
    for (let at = node.data.indexOf(needle); at >= 0; at = node.data.indexOf(needle, at + needle.length)) hits.push({ node, at })
  }
  let wrapped = 0
  for (const { node, at } of hits.reverse()) {
    const range = document.createRange()
    range.setStart(node, at); range.setEnd(node, at + needle.length)
    try { range.surroundContents(create()); wrapped++ } catch {}
  }
  return wrapped
}
/** 旧讨论里用户的原话：程序核对后带着中文引号插进来的那一段，页面按文字找出来加斜体。 */
function decorateUserQuotes(root, block) {
  for (const quote of block.userQuotes || []) wrapTextOccurrences(root, `“${quote}”`, () => make('span', 'user-quote'))
}
// 内部标记保留字数供备注定位，但页面隐藏；荧光覆盖完整讲解句，不再只在句尾放按钮。
function decorateSourceMarks(root, block) {
  const source = (result.blocks || []).find(b => b.id === block.id.replace('section-', 'source-'))
  const anchors = sourceSentenceAnchors(block, source?.highlights?.length || 0)
  wrapTextOccurrences(root, '[原文]', () => { const el = make('span', 'source-marker-token'); el.hidden = true; return el })
  for (const anchor of anchors.slice().reverse()) {
    let focusable = false
    wrapTextRange(root, anchor.start, anchor.end, () => {
      const mark = make('span', 'source-mark')
      mark.dataset.hits = anchor.hits.join(',')
      mark.dataset.sourceGroup = anchor.start + ':' + anchor.end
      mark.setAttribute('role', 'button')
      mark.setAttribute('aria-label', '查看这句话对应的原文')
      mark.setAttribute('aria-haspopup', 'dialog')
      mark.setAttribute('aria-describedby', 'reading-source-help')
      // 同一句可能被加粗或备注拆开，只有一处进入键盘顺序。
      mark.tabIndex = focusable ? -1 : 0; focusable = true
      return mark
    })
  }
}
function sourceSentenceAnchors(block, limit) { return sentenceSourceAnchors(block.text, limit) }

const sourceTip = make('div', 'source-preview')
sourceTip.id = 'reading-source-preview'
sourceTip.setAttribute('role', 'dialog'); sourceTip.setAttribute('aria-label', '对应原文')
sourceTip.hidden = true; document.body.append(sourceTip)
// 悬停 100ms 就弹（原来 280ms 体感明显发钝）；离开后留 160ms 让读者能把鼠标移进浮窗里选字/复制。
const SOURCE_SHOW_DELAY = 100, SOURCE_HIDE_DELAY = 160
let sourceTipOwner = null, sourceTipTimer = null, sourceTipShowTimer = null, hoveredSourceMark = null, activeSourceMarks = []
/** 同一句会被加粗/斜体/引号拆成多个 .source-mark 片段；片段之间移动不算换目标。 */
function sameSourceSentence(a, b) {
  return !!a && !!b && a.dataset.sourceGroup === b.dataset.sourceGroup
    && a.closest('.reading-copy') === b.closest('.reading-copy')
}
/** 当前选区是否落在讲解正文里（读者正在划选、准备点「添加到对话」）。 */
function selectionInReadingCopy() {
  const selected = document.getSelection?.()
  if (!selected || selected.isCollapsed || !selected.rangeCount) return false
  const node = selected.getRangeAt(0).commonAncestorContainer
  const element = node.nodeType === 1 ? node : node.parentElement
  return !!element?.closest?.('.reading-copy')
}
function selectionInSourceTip() {
  const selected = document.getSelection?.()
  if (!selected || selected.isCollapsed || !selected.rangeCount) return false
  return sourceTip.contains(selected.getRangeAt(0).commonAncestorContainer)
}
function clearSourceHits() {
  clearTimeout(sourceTipTimer); clearTimeout(sourceTipShowTimer)
  sourceTipTimer = null; sourceTipShowTimer = null
  hoveredSourceMark = null
  sourceTipOwner?.setAttribute('aria-describedby', 'reading-source-help')
  for (const mark of activeSourceMarks) mark.classList.remove('is-source-active')
  activeSourceMarks = []
  sourceTipOwner = null; sourceTip.hidden = true
}
function scheduleSourceHide() {
  clearTimeout(sourceTipShowTimer); sourceTipShowTimer = null
  clearTimeout(sourceTipTimer)
  // 正在原文浮窗里选字/复制时不收：指针离开浮窗（没选区了）才走后面的 160ms 延时。
  if (selectionInSourceTip()) { sourceTipTimer = null; return }
  sourceTipTimer = setTimeout(() => { sourceTipTimer = null; clearSourceHits() }, SOURCE_HIDE_DELAY)
}
/**
 * 悬停标黄句子等极短一小会儿再弹原文浮窗。
 * 读者只是路过这句、要去点段尾的「添加到对话」时，浮窗不能半路弹出来盖住按钮；
 * 停在同一句上才弹（2026-12-17 用户实报：鼠标一靠近按钮，按钮就不见了 / 点不到）。
 * 这里的等待要短：280ms 会被读者感知成延迟/卡。另：重新进入时必须无条件撤掉之前排着的
 * 「160ms 后收起」定时器——否则首次悬停时若指针短暂滑出又滑回，收起定时器会在新的显示
 * 定时器到点前把两者一起清掉，浮窗就再也不出来（2026-12-18 用户实报：有时弹不出来）。
 */
function scheduleSourceShow(mark, block, previous = null) {
  clearTimeout(sourceTipTimer); sourceTipTimer = null
  if (selectionInReadingCopy() || selectionInSourceTip()) {
    clearTimeout(sourceTipShowTimer); sourceTipShowTimer = null
    return
  }
  // 这一句的浮窗已经开着：在它的高亮片段之间移动不重排、不重置计时。
  if (!sourceTip.hidden && activeSourceMarks.includes(mark)) {
    clearTimeout(sourceTipShowTimer); sourceTipShowTimer = null
    return
  }
  // 同一句被强调标记拆成多个片段：等待期间跨片段移动保留原来的到点时间，不重新等一遍。
  if (sameSourceSentence(previous, mark) && sourceTipShowTimer !== null) return
  clearTimeout(sourceTipShowTimer)
  sourceTipShowTimer = setTimeout(() => {
    sourceTipShowTimer = null
    const current = hoveredSourceMark
    if (!sameSourceSentence(current, mark)) return
    showSourcePreview(current, block)
  }, SOURCE_SHOW_DELAY)
}
function showSourcePreview(mark, block) {
  clearTimeout(sourceTipTimer); clearTimeout(sourceTipShowTimer)
  sourceTipTimer = null; sourceTipShowTimer = null
  // 正在讲解里划选文字时，悬停标黄句子不能弹原文浮窗：浮层会盖住选区/「添加到对话」。
  if (selectionInReadingCopy() || selectionInSourceTip()) return
  if (activeSourceMarks.includes(mark) && !sourceTip.hidden) return
  const source = result.blocks.find(b => b.id === block.id.replace('section-', 'source-'))
  const ranges = mark.dataset.hits.split(',').map(n => source?.highlights?.[Number(n)]).filter(Boolean)
  if (!source || !ranges.length) return clearSourceHits()
  clearSourceHits(); sourceTipOwner = mark
  activeSourceMarks = [...mark.closest('.reading-copy').querySelectorAll('.source-mark')]
    .filter(other => other.dataset.sourceGroup === mark.dataset.sourceGroup)
  for (const item of activeSourceMarks) item.classList.add('is-source-active')
  const video = result.reading?.scope === '整个视频'
  const excerpts = sourcePreviewParts(source.text, ranges)
  const copy = sourceReferenceCopy({ video, context: excerpts.some(e => e.pieces.some(p => !p.highlighted)) })
  sourceTip.replaceChildren(make('p', 'source-preview-title', copy.title), make('p', 'source-preview-explanation', copy.detail))
  for (const excerpt of excerpts) {
    const paragraph = make('p', 'source-preview-copy')
    if (excerpt.before) paragraph.append(document.createTextNode('…'))
    for (const piece of excerpt.pieces) paragraph.append(piece.highlighted
      ? make('mark', '', piece.text) : document.createTextNode(piece.text))
    if (excerpt.after) paragraph.append(document.createTextNode('…'))
    sourceTip.append(paragraph)
  }
  sourceTip.hidden = false
  mark.setAttribute('aria-describedby', 'reading-source-help ' + sourceTip.id)
  // 本段段尾的「添加到对话」不能被浮窗盖住：浮窗选位时把它让开。
  const tools = mark.closest?.('.annotatable-block')?.querySelectorAll('.sec-tools button') || []
  const avoid = [...tools].map(button => button.getBoundingClientRect()).filter(rect => rect.width > 0 && rect.height > 0)
  if (!placeSourcePopover(sourceTip, activeSourceMarks, { avoid, placement: 'left' })) clearSourceHits()
  else revealSourceHighlight(sourceTip)
}
sourceTip.addEventListener('pointerenter', () => {
  clearTimeout(sourceTipTimer); sourceTipTimer = null
  clearTimeout(sourceTipShowTimer); sourceTipShowTimer = null
})
sourceTip.addEventListener('pointerleave', scheduleSourceHide)
sourceTip.addEventListener('focusin', () => { clearTimeout(sourceTipTimer); sourceTipTimer = null })
document.addEventListener('keydown', e => { if (e.key === 'Escape') clearSourceHits() })
document.addEventListener('pointerdown', e => { if (!sourceTip.contains(e.target) && !e.target.closest?.('.source-mark')) clearSourceHits() })
document.addEventListener('scroll', e => { if (!sourceTip.contains(e.target)) clearSourceHits() }, true)
window.addEventListener('resize', clearSourceHits)
// 一在讲解正文里开始划选，就把可能还开着的原文浮窗收起；后面的悬停也不再弹。
document.addEventListener('selectionchange', () => { if (selectionInReadingCopy()) clearSourceHits() })
/**
 * 文内核查角标 [n]：只认这一份结果里真有的资料编号（validateReadingBite 已保证本段引用的
 * 都是本段核查材料里给的；这里再兜一层，旧数据/坏数据对不上就保持原样文字）。
 */
const CITATION_RE = /\[(\d{1,4})\]/g
function decorateCitations(root) {
  if (!sourceByN.size) return
  const hits = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const node = walker.currentNode
    CITATION_RE.lastIndex = 0
    let match
    while ((match = CITATION_RE.exec(node.data))) {
      const n = Number(match[1])
      if (sourceByN.has(n)) hits.push({ node, at: match.index, end: match.index + match[0].length, n, digits: match[1] })
    }
  }
  for (const hit of hits.reverse()) {
    const range = document.createRange()
    range.setStart(hit.node, hit.at); range.setEnd(hit.node, hit.end)
    const marker = make('button', 'cite')
    marker.type = 'button'
    marker.dataset.n = String(hit.n)
    marker.setAttribute('aria-label', `核查资料 ${hit.n}`)
    const source = sourceByN.get(hit.n)
    marker.title = source?.title ? `核查资料 [${hit.n}] · ${source.title}` : `核查资料 [${hit.n}]`
    try {
      // 空元素交给 surroundContents：原来的文字会被原样装进来，不会少一个字。
      range.surroundContents(marker)
      // [n] 这几个字一个都不能少：备注、选中解读都按字符偏移定位。方括号只留在文字里，
      // 视觉上用 font-size:0 藏掉，只显示上标数字（见 CSS 的 .cite-bracket）。数字用原文的
      // 写法（含 `[01]` 这类前导零），保证包完后的文字与包之前逐字相同。
      marker.replaceChildren(make('span', 'cite-bracket', '['), make('span', 'cite-num', hit.digits), make('span', 'cite-bracket', ']'))
    } catch {}
  }
}
/**
 * 把 [start,end) 这段文字逐节点包进 create() 造的元素。每次按当前 DOM 的文字节点重新定位——
 * 包一层不改变文字长度，所以从后往前逐条包，前面那条的偏移仍然有效（这是为 Markdown 渲染
 * 后仍能标出注释做的：文字节点被 <strong>/<em> 拆开，不能再按整块文字切片重建）。
 * 跨节点的 range 按节点切开分别包，不会出现两段 range 互相切开。
 */
function wrapTextRange(root, start, end, create) {
  if (!(end > start)) return
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes = []
  let pos = 0
  while (walker.nextNode()) {
    const node = walker.currentNode
    const from = Math.max(start, pos), to = Math.min(end, pos + node.data.length)
    if (from < to) nodes.push({ node, from: from - pos, to: to - pos })
    pos += node.data.length
  }
  for (const { node, from, to } of nodes.reverse()) {
    const range = document.createRange()
    range.setStart(node, from); range.setEnd(node, to)
    range.surroundContents(create())
  }
}
/** 注释高亮：包成 <mark data-note>，点它打开对应注释（见 contentBlock 的点击处理）。 */
function wrapNoteRange(root, start, end, noteId) {
  wrapTextRange(root, start, end, () => {
    const mark = document.createElement('mark')
    mark.dataset.note = noteId
    mark.title = '查看备注'
    return mark
  })
}
/**
 * 注释角标：角标固定在选区最后一个字的右上方，不避让、不改变正文宽度（与侧栏同一套位置规则）。
 * 最后一个字离开可读区域时只暂时隐藏角标；文字滚回来角标原位出现。
 */
function placeNoteBadge({ anchor, height, bounds }) {
  if (!anchor || !bounds || anchor.top < bounds.top || anchor.bottom > bounds.bottom) return null
  return { left: anchor.right + 2, top: anchor.top - height + 8 }
}
/** 同一条注释可能跨多个文字节点被拆成好几个 <mark>，角标只跟最后一个。 */
function lastNoteMark(noteId) {
  let last = null
  for (const mark of document.querySelectorAll('.reading-copy mark[data-note]')) if (mark.dataset.note === noteId) last = mark
  return last
}
/** 取最后一个字的位置矩形（跳过空白），拿不到（原文块收起/隐藏）就返回 null。 */
function noteTailRect(mark) {
  if (!mark?.isConnected) return null
  const nodes = []
  const walker = document.createTreeWalker(mark, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) nodes.push(walker.currentNode)
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]
    let end = node.data.length
    while (end > 0 && /\s/.test(node.data[end - 1])) end--
    if (!end) continue
    const range = document.createRange()
    range.setStart(node, end - 1); range.setEnd(node, end)
    const rect = Array.from(range.getClientRects()).find(item => item.width > 0 && item.height > 0)
    if (rect) return rect
  }
  return null
}
function positionNoteBadges() {
  const badges = Array.from(noteBadgeLayer.children)
  if (!badges.length || $('workspace')?.dataset.front !== 'result') { noteBadgeLayer.hidden = true; return }
  const scroll = $('reading-scroll')
  if (!scroll) { noteBadgeLayer.hidden = true; return }
  const outer = scroll.getBoundingClientRect()
  // 独立页的顶栏是浮在正文上的；角标滚到顶栏下面时跟着字一起藏，不画到顶栏上。
  const topbar = document.querySelector('.topbar')
  const topbarBottom = !embedded && topbar?.getClientRects().length ? topbar.getBoundingClientRect().bottom : 0
  const bounds = { left: outer.left, right: outer.left + scroll.clientWidth,
    top: Math.max(0, outer.top, topbarBottom), bottom: Math.min(innerHeight, outer.bottom) }
  noteBadgeLayer.hidden = false
  badges.forEach((badge, i) => {
    const note = noteBadgeNotes[i]
    const anchor = note ? noteTailRect(lastNoteMark(note.id)) : null
    const placed = anchor && placeNoteBadge({ anchor, height: badge.offsetHeight || 26, bounds })
    badge.hidden = !placed
    if (!placed) return
    badge.style.left = placed.left + 'px'; badge.style.top = placed.top + 'px'
  })
}
function queueNoteBadges() {
  if (noteBadgeFrame) return
  noteBadgeFrame = requestAnimationFrame(() => { noteBadgeFrame = 0; positionNoteBadges() })
}
function syncActiveNoteBadge() {
  const open = !!$('note-dialog')?.open
  const active = open && pendingNote?.id ? pendingNote.id : ''
  for (const badge of noteBadgeLayer.children) badge.classList.toggle('is-active', !!active && badge.dataset.noteId === active)
  // 点角标打开注释时，它对应的原文范围亮起蓝色（与侧栏回复气泡里点角标一致）；关闭后熄灭。
  for (const mark of document.querySelectorAll('.reading-copy mark[data-note]')) mark.classList.toggle('is-note-active', !!active && mark.dataset.note === active)
}
/** 重建角标按钮。编号按注释在结果页里的出现顺序，删掉前面一条后自动从 1 连续重排。 */
function paintNoteBadges() {
  noteBadgeNotes = notesInReadingOrder(notes, result?.blocks || [])
  noteBadgeLayer.replaceChildren()
  noteBadgeNotes.forEach((note, i) => {
    const badge = make('button', 'note-badge', String(i + 1))
    badge.type = 'button'
    badge.dataset.noteId = note.id
    badge.title = '查看或编辑这条注释'
    badge.setAttribute('aria-label', (note.sent ? '查看' : '编辑') + '本条代读结果的第 ' + (i + 1) + ' 条评论')
    badge.addEventListener('click', event => {
      event.preventDefault()
      const latest = notes.find(item => item.id === note.id)
      if (latest) openNote({ ...latest, block: latest.block })
    })
    noteBadgeLayer.appendChild(badge)
  })
  noteBadgeLayer.hidden = !noteBadgeNotes.length
  syncActiveNoteBadge()
  positionNoteBadges()
}
/**
 * 原文块的两种标注画在同一次遍历里（2026-12-10 修"一个标识都没有了"）：
 *  - source-hit：正文 [原文] 对应的事实高亮：只在悬停/聚焦时出现；
 *  - source-cite：作者引述/转述的别人观点，浅色底 + 悬停显示谁说的/核查结论。
 * 两者可能落在同一句上：底色这条通道让给引述，那种地方的高亮改画成一条绿色下划线
 * （见 guided-reading.css 的 .source-cite.source-hit.is-active），两层信息不会互相盖掉。
 * 但它们的区间可能交叉，surroundContents 遇到交叉会抛错、整条都画不出来，
 * 所以先按所有边界把原文切成互不重叠的小段，每段该带哪个就带哪个。
 */
function decorateSourceAnnotations(root, block) {
  const hits = (Array.isArray(block.highlights) ? block.highlights : [])
    .filter(h => Number.isInteger(h.start) && Number.isInteger(h.end) && h.end > h.start)
    .map((hit, index) => ({ ...hit, index }))
  const cites = (Array.isArray(block.citations) ? block.citations : [])
    .filter(c => Number.isInteger(c.start) && Number.isInteger(c.end) && c.end > c.start)
  if (!hits.length && !cites.length) return
  const points = new Set([0, String(block.text || '').length])
  for (const item of [...hits, ...cites]) { points.add(item.start); points.add(item.end) }
  const sorted = [...points].sort((a, b) => a - b)
  const pieces = []
  for (let i = 0; i < sorted.length - 1; i++) {
    const start = sorted[i], end = sorted[i + 1]
    if (end <= start) continue
    const hit = hits.find(item => start >= item.start && end <= item.end)
    const cite = cites.find(item => start >= item.start && end <= item.end)
    if (hit || cite) pieces.push({ start, end, hit, cite })
  }
  for (const piece of pieces.sort((a, b) => b.start - a.start)) {
    wrapTextRange(root, piece.start, piece.end, () => {
      const span = make('span', [piece.hit ? 'source-hit' : '', piece.cite ? 'source-cite' : ''].filter(Boolean).join(' '))
      if (piece.hit) span.dataset.hit = String(piece.hit.index)
      if (piece.cite) {
        span.tabIndex = 0
        span.dataset.cite = `作者${piece.cite.stance}：${piece.cite.speaker}`
        if (piece.cite.check?.status) span.dataset.check = piece.cite.check.status
        if (piece.cite.check?.finding) span.dataset.finding = piece.cite.check.finding
        span.setAttribute('role', 'note')
        span.setAttribute('aria-label', `引述：作者${piece.cite.stance} ${piece.cite.speaker}${piece.cite.check?.status ? `，核定${piece.cite.check.status}` : ''}`)
      }
      return span
    })
  }
}
function paintNotes(block) {
  const ui = blockViews.get(block.id)
  if (!ui) return
  renderCopy(ui.copy, block)
  const offset = block.kind === 'source' ? block.start : 0
  const relevant = notes.filter(n => noteInBlock(n, block)).sort((a, b) => b.start - a.start)
  for (const note of relevant) {
    wrapNoteRange(ui.copy, Math.max(0, note.start - offset), Math.min(block.text.length, note.end - offset), note.id)
  }
  ui.list.replaceChildren()
  for (const note of notes.filter(n => noteInBlock(n, block))) {
    const button = make('button', 'saved-note')
    button.textContent = note.sent ? '注释 · 已发送' : '注释 · 已加入侧栏待发送'
    button.addEventListener('click', () => openNote({ ...note, block: block.id }))
    ui.list.appendChild(button)
  }
}

function contentBlock(block) {
  const wrapper = make('div', 'annotatable-block')
  const copy = make('div', 'reading-copy')
  copy.dataset.block = block.id
  // 讲解块里的注释高亮是 <mark>（见 paintNotes）；点它打开对应注释，正在划词时不抢。
  copy.addEventListener('click', event => {
    const mark = event.target.closest?.('mark[data-note]')
    if (!mark || String(document.getSelection() || '').trim()) return
    const note = notes.find(n => n.id === mark.dataset.note)
    if (note) openNote({ ...note, block: block.id })
  })
  if (String(block.id).startsWith('section-')) {
    copy.addEventListener('pointerover', event => {
      const mark = event.target.closest?.('.source-mark')
      if (!mark) return
      const previous = hoveredSourceMark
      hoveredSourceMark = mark
      scheduleSourceShow(mark, block, previous)
    })
    copy.addEventListener('pointerout', event => {
      const from = event.target.closest?.('.source-mark')
      if (!from) return
      const to = event.relatedTarget?.closest?.('.source-mark')
      // 移到另一个标黄片段（或仍在同一句里）：不当作离开，由随后的 pointerover 接管目标。
      if (to) return
      if (hoveredSourceMark === from) hoveredSourceMark = null
      scheduleSourceHide()
    })
    copy.addEventListener('focusin', event => {
      const mark = event.target.closest?.('.source-mark')
      if (mark) showSourcePreview(mark, block)
    })
    copy.addEventListener('focusout', scheduleSourceHide)
    copy.addEventListener('click', event => {
      const mark = event.target.closest?.('.source-mark')
      if (mark && !String(document.getSelection() || '').trim()) showSourcePreview(mark, block)
    })
    copy.addEventListener('keydown', event => {
      const mark = event.target.closest?.('.source-mark')
      if (mark && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); showSourcePreview(mark, block) }
    })
  }
  // 段尾的「添加到对话」平时隐形（CSS 悬停才出现），不占视觉但功能还在
  const tools = make('div', 'sec-tools')
  const add = make('button', '', '添加到对话')
  add.addEventListener('click', () => {
    if (selection?.block === block.id) openNote(selection)
    else openNote({ kind: block.kind, block: block.id, start: block.start || 0, end: (block.start || 0) + block.text.length, quote: block.text })
  })
  tools.append(add)
  const list = make('div', 'saved-notes')
  wrapper.append(copy, tools, list)
  blockViews.set(block.id, { copy, list }); paintNotes(block)
  return wrapper
}

/** 加载中 / 出错 / 已删除：统一成居中一屏的状态卡，别只留一行小字 */
function loadCard(title, sub, actionLabel, onAction) {
  const card = make('div', 'load-card')
  card.append(make('p', 'load-title', title))
  if (sub) card.append(make('p', 'load-sub', sub))
  if (actionLabel) {
    const button = make('button', '', actionLabel)
    button.addEventListener('click', onAction)
    card.append(button)
  }
  return card
}

function render() {
  const article = $('reading-document'); article.replaceChildren()
  setReadingTabTitle(result.title)
  sourceByN = new Map((result.sources || []).map(source => [Number(source.n), source]))
  // PDF 阅读器的结果带着覆盖锚点（页号）：把「读的是哪几页」也写进元信息，
  // 与书页上的覆盖段、结果小条对上（微信读书 / 文章页没有锚点，这一段自然为空）。
  const readingPages = Array.isArray(result.reading.anchors) ? result.reading.anchors.map(a => Number(a.page)).filter(Number.isInteger) : []
  const pageRange = readingPages.length ? (Math.min(...readingPages) === Math.max(...readingPages)
    ? `第 ${Math.min(...readingPages)} 页` : `第 ${Math.min(...readingPages)}–${Math.max(...readingPages)} 页`) : ''
  // 视频代读的来源是站点字幕或语音转写（B 站 / 小红书 / 抖音）：页面上所有"原文 / 网页原出处"的说法对它都不对
  //（2026-12 文案体检）。这里按 scope 切两套名词，别在下面逐句写 if。
  const isVideo = String(result.reading.scope || '') === '整个视频'
  const isNote = result.reading.scope === '整条笔记'
  const deepReading = result.reading?.deepReading === true
  // 推荐结果没有讲解，只带回当时的字幕 / 原文：直接落在来源阅读面，不展示空的代读结果页签。
  const sourceOnly = result.sourceOnly === true
  document.body.classList.toggle('source-only', sourceOnly)
  const SRC = isVideo ? '字幕' : '原文'
  // 结果页要从"原文/字幕"跳回原视频：站名跟着来源走，不能写死 B 站（2026-12 接小红书时补）
  const videoLinkText = (url) => {
    try {
      const host = new URL(String(url)).hostname
      if (/(^|\.)xiaohongshu\.com$/i.test(host)) return '去小红书看这条笔记'
      if (/(^|\.)douyin\.com$/i.test(host)) return isNote ? '去抖音看这篇图文' : '去抖音看这个视频'
    } catch {}
    return '去 B 站看这个视频'
  }

  // ── 文头：标题 → 一行元信息（操作都收进顶栏的「⋯」）─────────────────────
  const head = make('header', 'doc-head')
  const metaRow = make('div', 'doc-meta')
  for (const bit of [result.reading.scope, `${result.reading.chars || result.reading.sourceText.length} 个字符`, pageRange,
    new Date(result.createdAt).toLocaleString('zh-CN')].filter(Boolean)) {
    metaRow.append(make('span', '', bit))
  }
  head.append(make('h1', '', result.title), metaRow)
  article.append(head)
  if (docMenuBtn) docMenuBtn.hidden = sourceOnly
  for (const item of docMenu?.querySelectorAll('[data-action="send-pdf"], [data-action="send-html"]') || []) item.hidden = !isVideo

  // ── 说明：目的 / 篇幅 / 覆盖，三行灰字，不做成卡片 ─────────────────────
  const purpose = String(result.reading.intent || '').trim()
  const burden = result.reading.burden
  const coverage = String(result.reading.coverage || '').trim()
  const noticeText = String(result.reading.notice || '').trim()
  const lines = []
  if (purpose) lines.push('本次取舍：' + (purpose.length > 160 ? purpose.slice(0, 160) + '…' : purpose))
  if (burden) {
    const num = (n) => Number(n || 0).toLocaleString('zh-CN')
    lines.push(deepReading
      ? `篇幅：深度带读 ${num(burden.aiChars)} 字，原文 ${num(burden.originalChars)} 字（${Math.round((burden.totalRatio || 0) * 100)}%）`
      : `篇幅：AI 讲解 ${num(burden.aiChars)} 字，建议亲读${SRC} ${num(burden.readChars)} 字（${Math.round(burden.readRatio * 100)}%）`)
  }
  if (coverage) lines.push('覆盖：' + coverage)
  if (noticeText) lines.push('说明：' + noticeText)
  if (lines.length) {
    const box = make('div', 'doc-lines')
    for (const line of lines) box.append(make('p', 'doc-line', line))
    article.append(box)
  }

  if (result.blocks.some(block => block.kind === 'source' && block.highlights?.length)) {
    const help = make('div', 'source-reference-help')
    help.id = 'reading-source-help'
    help.append(make('span', 'source-reference-swatch'), document.createTextNode(sourceReferenceCopy({ video: isVideo }).help))
    help.firstChild.setAttribute('aria-hidden', 'true')
    article.append(help)
  }

  // ── 引入：代读的总起（导语）────────────────────────────────────────────
  if (result.blocks[0]?.kind === 'explanation' && result.blocks[0].text.trim()) {
    const intro = make('section', 'doc-intro'); intro.id = 'intro'
    intro.append(contentBlock(result.blocks[0]))
    article.append(intro)
  }

  // ── 逐段：小标题 +（右上）取舍标签 + 理由 + 判断正文 +（可选）展开原文 ────
  const sectionBlocks = result.blocks.filter(b => b.id.startsWith('section-'))
  for (const explanation of sectionBlocks) {
    const source = result.blocks.find(b => b.id === explanation.id.replace('section-', 'source-'))
    const section = make('section', 'reading-section'); section.dataset.mode = explanation.mode; section.id = explanation.id
    // 离开后略等一瞬，让鼠标能移入浮窗继续阅读和复制。
    section.addEventListener('pointerleave', scheduleSourceHide)
    const secHead = make('div', 'sec-head')
    const mode = make('span', 'mode' + (deepReading || explanation.mode === 'read' ? ' read' : ''), deepReading ? '深度带读' : explanation.mode === 'read' ? '建议亲读' : '概括带过')
    secHead.append(make('h2', '', explanation.title), mode)
    section.append(secHead)
    // 先给判断（读者要读的就是这段），原文细节默认收在下面的 details 里
    if (explanation.text?.trim()) section.append(contentBlock(explanation))
    const details = make('details', 'source-range'); details.id = source.id
    details.open = !!view.openRanges?.includes(source.id)
    details.append(make('summary', '', deepReading ? '查看本段原文' : explanation.mode === 'read' ? '本处亲读' + SRC : '查看带过的' + SRC))
    const original = make('div', 'source-content')
    original.append(make('p', 'range-boundary', `指定${SRC}范围 · 开始`), contentBlock(source), make('p', 'range-boundary end', `指定${SRC}范围 · 结束`))
    if (safeUrl(result.reading.url)) {
      const link = make('a', 'source-link', isVideo || isNote ? videoLinkText(result.reading.url) : '打开原出处，查看上下文'); link.href = safeUrl(result.reading.url); link.target = '_blank'; link.rel = 'noopener noreferrer'; original.append(link)
    }
    details.append(original)
    details.addEventListener('toggle', () => {
      view.openRanges = [...document.querySelectorAll('.source-range[open]')].map(el => el.id); persistView()
    })
    // 亲读段的 summary 本身就是"展开这段原文"的入口（见 CSS 的强调色），
    // 不再额外放一个重复的跳转链接。
    section.append(details)
    article.append(section)
  }

  // ── 核查资料：页尾，收起状态 ────────────────────────────────────────────
  if (result.sources.length) {
    const details = make('details', 'sources'); details.id = 'sources'; details.append(make('summary', '', `核查资料 · ${result.sources.length} 条`))
    const list = make('ol')
    for (const source of result.sources) {
      const item = make('li', '', `[${source.n}] `)
      item.dataset.n = String(source.n)
      const label = source.title || source.url || '资料'
      if (safeUrl(source.url)) { const link = make('a', '', label); link.href = safeUrl(source.url); link.target = '_blank'; link.rel = 'noopener noreferrer'; item.append(link) }
      else item.append(make('span', '', label))
      if (source.shown || source.text) item.append(make('p', '', source.shown || source.text))
      list.append(item)
    }
    details.append(list); article.append(details)
  }
  // 目录在正文全部落位后生成：条目对应的元素 id 就在上面（intro / section-N / sources）。
  buildToc(tocEntries(result.blocks, result.sources.length))
  const hash = /^rd_([a-f0-9]{64})$/i.exec(result.conversation)?.[1]
  if (embedded) {
    // 原阅读器就在父页面；此处只显示结果，绝不再套一个阅读器。
    showPage('result')
  } else if (hash) {
    $('reader-tab-label').textContent = '阅读器'
    readerUrl = `reader.html?open=${hash}&name=${encodeURIComponent(result.title)}`
    $('reader-frame').hidden = false
  } else {
    $('reader-tab-label').textContent = isVideo ? '字幕' : '原文'
    $('source-reader-scroll').hidden = false
    const source = { id: 'source-full', kind: 'source', title: '本次' + SRC, start: 0, end: result.reading.sourceText.length, text: result.reading.sourceText }
    result.blocks.push(source)
    const head = make('header', 'doc-head')
    head.append(make('h1', '', result.title))
    // 出处链接放到标题下（长稿的底部太远，读者想看原视频时找不到）
    if (safeUrl(result.reading.url)) {
      const link = make('a', 'source-link', isVideo || isNote ? videoLinkText(result.reading.url) : '打开网页原出处'); link.href = safeUrl(result.reading.url); link.target = '_blank'; link.rel = 'noopener noreferrer'
      head.append(link)
    }
    $('source-reader-content').append(head, contentBlock(source))
  }
  if (sourceOnly) pinnedPage = 'reader'
  showPage(pinnedPage)
  requestAnimationFrame(() => { $('reading-scroll').scrollTop = view.scrollTop || 0; paintProgress() })
}

/* ── 目录：长文跳转 ──────────────────────────────────────────────────────────
 * 顶栏一颗「目录」（嵌入阅读器时没有顶栏，换成右上角浮钮），点开一张清单，点一条
 * 滚到那一段。清单按 tocEntries() 生成，元素 id 就是条目里的 targetId。
 * 打开时把"现在读到哪一段"标出来——不然目录只能当跳板，看不出位置。
 * 面板只有一份 DOM，两种入口共用；独立页与嵌入页的差别只在入口位置与顶部留白。
 */
function buildToc(entries) {
  toc.entries = Array.isArray(entries) ? entries : []
  toc.buttons = []
  const list = $('toc-list')
  if (!list) return
  list.replaceChildren()
  for (const entry of toc.entries) {
    const item = make('li', 'toc-item')
    const button = make('button')
    button.type = 'button'
    button.append(make('span', 'toc-label', entry.title))
    // 只在"建议亲读"的段上标一个小字：让目录自己说明哪些段值得停下来。
    if (entry.mode === 'read') button.append(make('span', 'toc-mode', '亲读'))
    button.addEventListener('click', () => jumpTocTo(entry.targetId))
    item.append(button); list.append(item); toc.buttons.push(button)
  }
  // 只有一条（比如只有导语或只有一段）时没有"跳"的意义，入口不出现。
  const show = toc.entries.length >= 2
  for (const button of [$('toc-btn'), $('toc-fab')]) if (button) button.hidden = !show
  if (!show) closeToc()
}
function tocToggle() { return embedded ? $('toc-fab') : $('toc-btn') }
/** 跳转后内容要停在顶栏下面（独立页顶栏是浮层，会盖住标题）；嵌入页没有顶栏，留一点空。 */
function revealOffset() {
  if (embedded) return 12
  const topbar = document.querySelector('.topbar')
  return (topbar ? topbar.getBoundingClientRect().height : 0) + 12
}
/** 滚到结果页里的某个元素并把焦点交过去（目录跳段、文内角标跳核查资料共用）。 */
function revealTarget(target, focusSelector = '') {
  const scroll = $('reading-scroll')
  if (!scroll || !target) return
  if ($('workspace')?.dataset.front !== 'result') showPage('result', true)
  const delta = target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - revealOffset()
  scroll.scrollTop = Math.max(0, scroll.scrollTop + delta)
  // 焦点跟着跳过去，键盘/读屏用户不会还留在原地。用 preventScroll：滚动已经开始了。
  const focusTarget = (focusSelector && target.querySelector(focusSelector)) || target
  if (!focusTarget.hasAttribute('tabindex')) focusTarget.tabIndex = -1
  focusTarget.focus({ preventScroll: true })
}
function jumpTocTo(targetId) {
  const target = document.getElementById(targetId)
  closeToc()
  if (!target) return
  // 目录跳段同样要能回来：把当前滚到的地方记下来，原来那条返回记录被新跳转替换。
  showJumpBack(null)
  revealTarget(target, 'h2, summary, .reading-copy')
}
/** 文内角标跳走以后留一条回来的路：记下跳走时的位置，左下角出现「回到刚才的位置」。
 *  跳过去的那一下也会触发滚动事件，先留 300ms 护栏，避免按钮刚出现就被自己收起；
 *  之后手动滚回原处（±24px），它就自己消失，不留一块常驻家具。 */
function showJumpBack(marker) {
  const scroll = $('reading-scroll'), pill = $('jump-back')
  if (!scroll || !pill) return
  jumpBack = { scrollTop: scroll.scrollTop, marker: marker || null, guardUntil: performance.now() + 300 }
  pill.hidden = false
}
function hideJumpBack() {
  jumpBack = null
  const pill = $('jump-back')
  if (pill) pill.hidden = true
}
function returnFromJumpBack() {
  const target = jumpBack
  const scroll = $('reading-scroll')
  hideJumpBack()
  if (!target || !scroll) return
  scroll.scrollTop = Math.max(0, target.scrollTop)
  // 焦点回到刚才点的角标上并闪一下，眼睛和键盘都知道落回了哪一行；
  // 注释刷新等操作可能把角标元素换掉，那就只回滚动位置。
  if (target.marker?.isConnected) {
    target.marker.focus({ preventScroll: true })
    target.marker.classList.add('is-flash')
    setTimeout(() => target.marker.classList.remove('is-flash'), 1600)
  }
}
$('jump-back')?.addEventListener('click', returnFromJumpBack)
// 键盘用户跳过去之后按 Esc 也能回来；弹窗/目录/外观/「⋯」开着时 Esc 优先归它们。
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !jumpBack || event.defaultPrevented) return
  if ($('note-dialog')?.open || toc.open || appearancePanel?.matches(':popover-open') || ($('doc-menu') && !$('doc-menu').hidden)) return
  event.preventDefault()
  returnFromJumpBack()
})
/**
 * 点文内 [n]：展开页尾核查资料，滚到那一条并闪一下（不弹窗、不离开正文）。
 */
function jumpToSource(n, marker) {
  const details = $('sources')
  const item = details?.querySelector(`li[data-n="${n}"]`)
  if (!details || !item) return
  details.open = true
  showJumpBack(marker || null)
  revealTarget(item)
  item.classList.remove('is-flash')
  void item.offsetWidth   // 让同一段高亮能重新触发
  item.classList.add('is-flash')
  clearTimeout(item.flashTimer)
  item.flashTimer = setTimeout(() => item.classList.remove('is-flash'), 1600)
}
$('reading-document').addEventListener('click', event => {
  const cite = event.target.closest?.('button.cite')
  if (cite) jumpToSource(Number(cite.dataset.n), cite)
})
/** 按"容器顶部往下 revealOffset 处"判断当前段，标在目录里；返回下标。 */
function syncTocCurrent() {
  const scroll = $('reading-scroll')
  if (!scroll || !toc.buttons.length) return 0
  const line = scroll.getBoundingClientRect().top + revealOffset()
  let current = 0
  toc.entries.forEach((entry, index) => {
    const target = document.getElementById(entry.targetId)
    if (target && target.getBoundingClientRect().top <= line) current = index
  })
  toc.buttons.forEach((button, index) => {
    if (index === current) button.setAttribute('aria-current', 'location')
    else button.removeAttribute('aria-current')
  })
  return current
}
/** 把面板贴在入口下面（右侧对齐），高度不超过窗口剩下的地方。 */
function placeToc() {
  const panel = $('toc-panel'), toggle = tocToggle()
  if (!panel || !toggle) return
  const rect = toggle.getBoundingClientRect()
  const top = Math.round(rect.bottom + 8)
  panel.style.top = top + 'px'
  panel.style.right = Math.max(12, Math.round(innerWidth - rect.right)) + 'px'
  panel.style.maxHeight = Math.max(180, Math.min(560, innerHeight - top - 16)) + 'px'
}
function openToc() {
  if (toc.open || !toc.entries.length) return
  // 正在看原文/字幕时点目录：先切回结果视图再开，不然面板落在一个隐藏的页上。
  if ($('workspace')?.dataset.front !== 'result') showPage('result', true)
  closeDocMenu()
  const current = syncTocCurrent()
  placeToc()
  const panel = $('toc-panel')
  if (!panel) return
  panel.hidden = false
  toc.open = true
  for (const button of [$('toc-btn'), $('toc-fab')]) if (button) button.setAttribute('aria-expanded', 'true')
  const active = toc.buttons[current] || toc.buttons[0]
  active?.focus({ preventScroll: true })
}
function closeToc(returnFocus = false) {
  const panel = $('toc-panel')
  if (!panel || !toc.open) return
  panel.hidden = true
  toc.open = false
  for (const button of [$('toc-btn'), $('toc-fab')]) if (button) button.setAttribute('aria-expanded', 'false')
  if (returnFocus) tocToggle()?.focus()
}
for (const button of [$('toc-btn'), $('toc-fab')]) {
  if (!button) continue
  button.addEventListener('click', event => {
    event.stopPropagation()
    if (toc.open) closeToc(true); else openToc()
  })
}
document.addEventListener('click', event => {
  if (toc.open && !event.target.closest?.('#toc-panel, #toc-btn, #toc-fab')) closeToc()
})
document.addEventListener('keydown', event => {
  if (!toc.open) return
  if (event.key === 'Escape') { event.preventDefault(); closeToc(true); return }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const at = toc.buttons.indexOf(document.activeElement)
  if (at < 0) return
  event.preventDefault()
  const count = toc.buttons.length
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
    : event.key === 'ArrowDown' ? (at + 1) % count : (at <= 0 ? count - 1 : at - 1)
  toc.buttons[next]?.focus()
})
window.addEventListener('resize', () => closeToc())

function positionSelectionNote(x, y) {
  const button = $('selection-note')
  button.style.left = Math.max(8, Math.min(x, innerWidth - button.offsetWidth - 8)) + 'px'
  // 始终把按钮放在锚点上方；上方空间不够时只贴到视口顶边，不突然翻到锚点下方。
  // 翻面会让滚动经过边界时按钮朝文字移动的反方向跳，读者看到的就不再是「跟着文字走」。
  const top = y - button.offsetHeight - 8
  button.style.top = Math.max(8, Math.min(top, innerHeight - button.offsetHeight - 8)) + 'px'
}
/**
 * 滚轮滚动后把「添加到对话」浮钮重新贴到当前选区。
 * 选区仍在讲解正文的可见范围内就跟着文字走；滚出去只暂时藏起按钮，不清掉待添加的选区，
 * 滚回来仍会原位出现。弹窗开着时不再弹按钮（此时选区归弹窗管理）。
 */
function followSelectionNote() {
  const button = $('selection-note')
  if ($('note-dialog').open) return false
  // 用划完时保存的 Range（浏览器里记录「从哪段文字到哪段文字」的对象），不再反查实时选区。
  // 实时选区可能在滚动中丢掉或收起；只要读者没点别处，选中的原文还在 DOM 里就应该能找回按钮。
  const range = selection?.range
  if (!range || !range.startContainer?.isConnected || !range.endContainer?.isConnected) { button.hidden = true; return false }
  const start = range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer
  const blockEl = start?.closest?.('[data-block]')
  if (!blockEl || selection.block !== blockEl.dataset.block) { button.hidden = true; return false }
  const rect = range.getBoundingClientRect()
  const scroller = blockEl.closest?.('#reading-scroll, #source-reader-scroll')
  if (!scroller || rect.width <= 0 || rect.height <= 0) { button.hidden = true; return false }
  const outer = scroller.getBoundingClientRect()
  const left = Math.max(0, outer.left), right = Math.min(innerWidth, outer.right)
  const top = Math.max(0, outer.top), bottom = Math.min(innerHeight, outer.bottom)
  if (rect.right <= left || rect.left >= right || rect.bottom <= top || rect.top >= bottom) { button.hidden = true; return false }
  button.hidden = false
  positionSelectionNote(rect.left, rect.top)
  return true
}

document.addEventListener('selectionchange', () => {
  if ($('note-dialog').open) return
  const selected = document.getSelection()
  const range = selected?.rangeCount ? selected.getRangeAt(0) : null
  const start = range?.startContainer.nodeType === 3 ? range.startContainer.parentElement : range?.startContainer
  const end = range?.endContainer.nodeType === 3 ? range.endContainer.parentElement : range?.endContainer
  const blockEl = start?.closest?.('[data-block]')
  // 滚动时浏览器偶尔会收起实时选区；不能因此丢掉读者已经划好的内容。
  // 真正放弃选区走显式的 pointerdown（点别处）/ Escape / 切页，不靠这个可能被滚动触发的事件。
  if (!range || range.collapsed || !blockEl || blockEl !== end?.closest?.('[data-block]')) {
    if (!selection) $('selection-note').hidden = true
    return
  }
  const block = result?.blocks.find(b => b.id === blockEl.dataset.block)
  if (!block) return
  const before = range.cloneRange(); before.selectNodeContents(blockEl); before.setEnd(range.startContainer, range.startOffset)
  const localStart = before.toString().length, quote = range.toString()
  const offset = block.start || 0
  selection = { kind: block.kind, block: block.id, start: offset + localStart, end: offset + localStart + quote.length, quote, range: range.cloneRange() }
  $('selection-note').hidden = !quote.trim()
  if (quote.trim()) {
    const rect = range.getBoundingClientRect()
    positionSelectionNote(rect.left, rect.top)
  }
})
document.addEventListener('mouseup', event => {
  // 松手后仍以选区自身为锚点。旧实现用鼠标松手坐标重新放按钮，跨行划选时鼠标在末行、
  // 下一次滚动却按首行定位，首帧就会反向跳一大截；统一用同一个 Range 锚点即可避免。
  if (event.button === 0 && selection && !$('selection-note').hidden && !event.target.closest?.('#selection-note')) followSelectionNote()
})
// 点页面其它地方才算放弃这次选中文案；点浮钮本身不能清掉选区。
document.addEventListener('pointerdown', event => {
  if (event.target.closest?.('#selection-note')) return
  selection = null
  $('selection-note').hidden = true
}, true)
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || $('note-dialog').open || !selection) return
  selection = null
  $('selection-note').hidden = true
})
// 滚动不再直接取消：让浮钮跟着被选文字重新落位，离开可见范围才暂时隐藏。
document.addEventListener('scroll', followSelectionNote, true)
window.addEventListener('resize', () => { $('selection-note').hidden = true; paintProgress(); queueNoteBadges() })
// 展开「对应原文」、改字号或字体加载完成都会让文字换行，角标要跟着最后一个字重新落位。
if (globalThis.ResizeObserver) new ResizeObserver(queueNoteBadges).observe($('reading-document'))
$('selection-note').addEventListener('mousedown', e => e.preventDefault())
$('selection-note').addEventListener('click', () => { if (selection) openNote(selection) })
$('note-cancel').addEventListener('click', () => { if (!saving) $('note-dialog').close() })
$('note-dialog').addEventListener('cancel', e => { if (saving) e.preventDefault() })
async function saveNote(action) {
  if (saving || !pendingNote || pendingNote.sent) return
  saving = true; $('note-error').textContent = ''
  for (const button of $('note-dialog').querySelectorAll('button')) button.disabled = true
  try {
    let annotation
    if (action === 'delete') annotation = pendingNote.annotation
    else {
      const response = await request({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...pendingNote, comment: $('note-comment').value, action: 'comment' }) })
      annotation = response.annotation
      if (pendingNote.id) annotation.id = pendingNote.id
    }
    await chrome.storage.local.set({ ['readingComment:' + annotation.id]: { conversation: result.conversation, annotation, ...(action === 'delete' ? { remove: true } : {}) } })
    await refreshConversationNotes()
    $('note-dialog').close(); document.getSelection()?.removeAllRanges(); selection = null; $('selection-note').hidden = true
    notice(action === 'delete' ? '已移除待发送注释' : '已添加到侧栏待发送注释')
  } catch (e) { $('note-error').textContent = e.message }
  finally { saving = false; for (const button of $('note-dialog').querySelectorAll('button')) button.disabled = false }
}
$('note-form').addEventListener('submit', e => { e.preventDefault(); saveNote('save') })
$('note-delete').addEventListener('click', () => saveNote('delete'))
let scrollTimer
$('reading-scroll').addEventListener('scroll', () => {
  paintProgress()
  syncTopbar()
  queueNoteBadges()
  // 目录开着时跟着滚动标"现在读到哪一段"；关着就不算，省掉每帧的布局读取。
  if (toc.open) syncTocCurrent()
  // 手动滚回刚才的位置就把「回到刚才的位置」收起来（护栏期内是程序自己在滚，不算）。
  const scrollTop = $('reading-scroll').scrollTop
  if (jumpBack && performance.now() > jumpBack.guardUntil && Math.abs(scrollTop - jumpBack.scrollTop) <= 24) hideJumpBack()
  clearTimeout(scrollTimer); scrollTimer = setTimeout(() => { view.scrollTop = scrollTop; persistView() }, 150)
})
window.addEventListener('pagehide', () => { view.scrollTop = $('reading-scroll').scrollTop; persistView() })
$('source-reader-scroll').addEventListener('scroll', () => {
  syncTopbar()
  view.sourceScrollTop = $('source-reader-scroll').scrollTop; persistView()
})

async function refreshConversationNotes() {
  if (!result) return
  const all = await chrome.storage.local.get(null)
  const scope = result.conversation.startsWith('__coread_free_') ? result.conversation : 'book:' + result.conversation
  const entries = new Map((all.replyCommentDraftsV1?.[scope] || []).map(a => [a.id, a]))
  for (const [key, value] of Object.entries(all)) {
    if (key.startsWith('readingComment:') && value.conversation === result.conversation) {
      if (value.remove) entries.delete(value.annotation.id)
      else entries.set(value.annotation.id, value.annotation)
    } else if (key.startsWith('replyCommentSent:') && value?.source?.messageId === result.id && value.source.format === 'guided-reading-text-v1') {
      // 已发送的代读注释：侧栏发走后草稿里就没有了，但结果页上的角标应当和侧栏一样留在原处。
      if (!entries.has(value.id)) entries.set(value.id, value)
    }
  }
  notes = [...entries.values()].filter(a => a.source?.messageId === result.id && a.source.format === 'guided-reading-text-v1').map(a => {
    const block = result.blocks.find(b => b.id === a.source.blockId)
    // 结果被重新生成/改动后，旧偏移不再对应当前文字：宁可不画，也不把角标高亮到别处。
    if (!block || a.source.text !== block.text) return null
    const kind = a.source.blockId.startsWith('source-') ? 'source' : 'explanation'
    const offset = kind === 'source' ? block?.start || 0 : 0
    return { id: a.id, annotation: a, kind, block: a.source.blockId, start: offset + a.source.startOffset, end: offset + a.source.endOffset, quote: a.text, comment: a.comment, sent: !!a.sent }
  }).filter(Boolean)
  for (const block of result.blocks) paintNotes(block)
  paintNoteBadges()
}
chrome.storage.onChanged?.addListener((changes, area) => { if (area === 'local' && Object.keys(changes).some(k => k === 'replyCommentDraftsV1' || k.startsWith('readingComment:'))) refreshConversationNotes().catch(() => {}) })
// ── 引述标注的小浮层：鼠标停上去（或 Tab 聚焦）才出现，离开/滚动就收起。
// 第一行"谁的观点"，第二行是这句话本身的核查结论（有没有原文、是否断章取义）。
const citeTip = make('div', 'cite-tip'); citeTip.hidden = true; document.body.append(citeTip)
function placeCiteTip(anchor) {
  const status = anchor.dataset.check || ''
  citeTip.replaceChildren()
  citeTip.append(make('p', 'cite-head', (anchor.dataset.cite || '') + (status ? ` · ${status}` : '')))
  if (anchor.dataset.finding) citeTip.append(make('p', 'cite-finding', anchor.dataset.finding))
  citeTip.hidden = false
  const box = anchor.getBoundingClientRect()
  const tip = citeTip.getBoundingClientRect()
  const left = Math.max(12, Math.min(window.innerWidth - tip.width - 12, box.left + box.width / 2 - tip.width / 2))
  const above = box.top - tip.height - 8
  citeTip.style.left = left + 'px'
  citeTip.style.top = (above >= 8 ? above : box.bottom + 8) + 'px'
}
function hideCiteTip() { citeTip.hidden = true }
document.addEventListener('pointerover', event => {
  const anchor = event.target.closest?.('.source-cite')
  if (anchor) placeCiteTip(anchor)
})
document.addEventListener('pointerout', event => {
  if (event.target.closest?.('.source-cite') && !event.relatedTarget?.closest?.('.source-cite')) hideCiteTip()
})
document.addEventListener('focusin', event => {
  const anchor = event.target.closest?.('.source-cite')
  if (anchor) placeCiteTip(anchor)
})
document.addEventListener('focusout', event => {
  if (event.target.closest?.('.source-cite')) hideCiteTip()
})
document.addEventListener('mousedown', hideCiteTip, true)
document.addEventListener('scroll', hideCiteTip, true)

try {
  result = await request(); notes = []
  if (!videoResultRevoked) {
    render()
    globalThis.CoreadUsage?.view($('reading-document').querySelector('.doc-intro, .reading-section'), result.id)
  }
  if (!videoResultRevoked && String(result.conversation || '').startsWith('video_')) {
    const markViewed = () => {
      if (document.visibilityState !== 'visible') return
      try { localStorage.setItem('coread-video-viewed:' + result.id, '1') } catch {}
      // 独立结果页也直接保存：侧栏关闭时，已读标记仍然能落到本机。
      const viewedId = result.id
      const saveViewed = async () => {
        try {
          const response = await fetch('http://127.0.0.1:7239/video-meta', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ viewed: [viewedId] }),
          })
          if (!response.ok) throw Error('video viewed save failed')
        } catch { setTimeout(saveViewed, 5000) }
      }
      saveViewed()
      document.removeEventListener('visibilitychange', markViewed)
    }
    document.addEventListener('visibilitychange', markViewed)
    markViewed()
  }
  if (!videoResultRevoked) {
    await refreshConversationNotes(); $('source-reader-scroll').scrollTop = view.sourceScrollTop || 0
  }
} catch (e) {
  // 注意：render() 成功时会把 #load-status 一起替换掉，所以这里不能再假设它还在。
  $('reading-document').replaceChildren(loadCard('打不开这份代读结果', e.message || '请确认 CoRead 主程序在运行，然后重试。', '重新加载', () => location.reload()))
  $('reader-tab').disabled = true
}
