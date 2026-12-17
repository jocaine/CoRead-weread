#!/usr/bin/env node
/**
 * 「思考中关掉面板、再打开 → 提问气泡与思考气泡都要回来」DOM 层冒烟自测（2026-11 用户报）
 *
 * 用户原话：「插件正在思考的时候，关闭插件，然后再打开，最新提问的气泡和正在思考回答的
 * 气泡都不见了，只能等到思考完成后，再重新打开插件才能看到气泡回来」。
 *
 * 这条链路横跨两个文件，两边各错一半，所以这里两半都锁：
 *   · receiver 半边（源码级守卫）：`/history` 原先不管角色一律把 `status==='pending'` 的行
 *     滤掉——在途提问压根没进历史，侧栏就算想画也无从画起；
 *   · 侧栏半边（跑真 sidebar.js）：拿到带 `pending` 标记的提问行时，要画出提问气泡、
 *     恢复「思考中」气泡，并让发送按钮回到「停止」（重开后状态与关掉前一致）。
 *
 * 跑法：node --test agent/test/sidebar-pending-question.test.js
 * 与真浏览器的差距：DOM 是替身（不跑层叠、不排版），只验证"该出现的元素出现了、按钮该变
 * 的态变了"；SSE 实时流那半条路由 sidebar-free-conv / sidebar-stop 等测试覆盖。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..', '..')
const HTML = path.join(ROOT, 'extension', 'sidebar.html')
const JS = path.join(ROOT, 'extension', 'sidebar.js')
const RECEIVER_SRC = path.join(ROOT, 'receiver', 'index.js')

/**
 * sidebar.js 顶层的 `loadTutorial()` 是**没有 catch** 的动态 import（教程引导那两个
 * ES module）。vm 沙箱里跑不了动态 import（要 `--experimental-vm-modules`），于是它
 * 必然留下一个未处理的拒绝；node:test 会把这个拒绝算到**当时正在跑的测试**头上，
 * 于是与它毫无关系的断言被一起判红（实测：本文件 6 条里 5 条报
 * `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING`，而真正的原因是装载脚本时就欠了这一笔）。
 *
 * 这里只吞掉这一种（按 error.code 认），别的一律原样抛出——不拿它当"让测试变绿"的挡箭牌。
 */
const VM_IMPORT_ERR = 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING'
process.on('unhandledRejection', (e) => {
  if (e && e.code === VM_IMPORT_ERR) return
  throw e
})

// ── DOM 替身（与 sidebar-free-conv.test.js 同一套；改动请两边同步）────────────
function makeEl(id = '') {
  return {
    id,
    children: [],
    dataset: {},
    style: {},
    classList: {
      _s: new Set(),
      add(c) { this._s.add(c) },
      remove(c) { this._s.delete(c) },
      toggle(c, on) { if (on === undefined ? !this._s.has(c) : on) this._s.add(c); else this._s.delete(c) },
      contains(c) { return this._s.has(c) },
    },
    hidden: false,
    disabled: false,
    value: '',
    textContent: '',
    _html: '',
    get innerHTML() { return this._html },
    set innerHTML(v) { this._html = String(v); this.children = [] },
    title: '',
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    className: '',
    _h: {},
    addEventListener(t, fn) { (this._h[t] = this._h[t] || []).push(fn) },
    removeEventListener(t, fn) { this._h[t] = (this._h[t] || []).filter((f) => f !== fn) },
    dispatch(t, ev) { for (const f of (this._h[t] || []).slice()) f(ev) },
    appendChild(c) { this.children.push(c); c.parent = this; return c },
    replaceChildren(...children) { this.children = []; children.forEach(c => this.appendChild(c)) },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); return c },
    // 真脱钩：hideThinking / finishStoppedTurn 都是靠 remove() 撤气泡的，
    // 替身里若写成空函数，"气泡还在不在"就永远断言不出来（本测试第一版就栽在这）
    remove() { const p = this.parent; if (p && p.children) p.children = p.children.filter((x) => x !== this) },
    querySelector() { return makeEl() },
    querySelectorAll() { return [] },
    setAttribute() {},
    getAttribute() { return null },
    focus() {},
    select() {},
    setSelectionRange() {},
    getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 100 } },
    closest() { return null },
    contains() { return false },
  }
}

function buildDom() {
  const html = fs.readFileSync(HTML, 'utf8')
  const ids = new Set([...html.matchAll(/id="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]))
  const cache = new Map()
  const hiddenInHtml = (id) => {
    const m = new RegExp('<(\\w+)([^>]*\\bid="' + id + '"[^>]*)>').exec(html)
    return !!(m && /(^|\s)hidden(\s|=|$)/.test(m[2]))
  }
  const getById = (id) => {
    if (!ids.has(id)) return null
    if (!cache.has(id)) {
      const el = makeEl(id)
      el.hidden = hiddenInHtml(id)
      cache.set(id, el)
    }
    return cache.get(id)
  }
  const doc = {
    body: makeEl('body'),
    getElementById: getById,
    createElement: () => makeEl(),
    querySelector: () => makeEl(),
    querySelectorAll: () => [],
    _h: {},
    addEventListener(t, fn) { (this._h[t] = this._h[t] || []).push(fn) },
    removeEventListener(t, fn) { this._h[t] = (this._h[t] || []).filter((f) => f !== fn) },
    dispatch(t, ev) { for (const f of (this._h[t] || []).slice()) f(ev) },
  }
  return { doc, ids, getById }
}

/**
 * 装载真 sidebar.js。
 * @param {Array} history GET /history 的返回（就是本测试要喂的"库里那份历史"）
 */
function loadSidebar({ history = [], guidedReadingVersion = 1, chatStatus = 200, initialStorage = {}, embeddedConversation = '' } = {}) {
  const { doc, ids, getById } = buildDom()
  const calls = []
  const runtimeMessages = []
  const storage = { ...initialStorage }
  const freeConversations = []
  let activeGuidedConversation = ''
  const fetchStub = async (url, opts = {}) => {
    const u = String(url)
    calls.push({ url: u, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null })
    const json = (obj) => ({ ok: true, status: 200, json: async () => obj })
    if (u.includes('/guided-reading?')) return json({ conversation: activeGuidedConversation, title: '当前代读' })
    if (u.endsWith('/history')) return json(history)
    if (u.includes('/annotations')) return json([])
    if (u.includes('/stack-hits')) return json({ hits: [] })
    if (u.endsWith('/graph')) return json({ nodes: [], edges: [] })
    if (u.endsWith('/ping')) return json({ ok: true, guidedReadingVersion })
    if (u.endsWith('/free-conversations')) {
      if (opts.method === 'POST') {
        const key = '__coread_free_12345678__'
        freeConversations.push({ key, title: '', messages: 0 })
        return json({ key })
      }
      return json({ active: freeConversations, archived: [] })
    }
    if (u.endsWith('/chat')) return { ok: chatStatus === 200, status: chatStatus, json: async () => chatStatus === 200 ? { timestamp: 12345 } : { error: '写入失败，范围未提交' } }
    return json({})
  }
  const chromeStub = {
    storage: {
      local: {
        get: async (keys) => { const o = {}; for (const k of (Array.isArray(keys) ? keys : [keys])) if (k in storage) o[k] = storage[k]; return o },
        set: async (obj) => { Object.assign(storage, obj) },
        remove: async (keys) => { for (const key of Array.isArray(keys) ? keys : [keys]) delete storage[key] },
      },
    },
    tabs: { query: async () => activeGuidedConversation ? [{ id: 7, url: 'chrome-extension://test/guided-reading.html?id=2009' }] : [], sendMessage: async () => null, onActivated: { addListener() {} }, onUpdated: { addListener() {} }, onRemoved: { addListener() {} } },
    runtime: { sendMessage: async message => { runtimeMessages.push(message); if (message.action === 'openGuidedReadingInPlace') return { ok: true, openedInPlace: true } }, onMessage: { addListener() {} }, getURL: (p) => 'chrome-extension://test/' + p },
  }
  class EventSourceStub { constructor() { this.onopen = null; this.onmessage = null; this.onerror = null } close() {} }
  const ctx = {
    document: doc,
    window: {
      addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }),
      // sidebar.js 顶层会从页面脚本读视频地址规则（video-url.js）；测试里给一条空规则即可
      CoReadVideoUrl: { xhsId: () => '', isVideoUrl: () => false },
    },
    chrome: chromeStub,
    fetch: fetchStub,
    EventSource: EventSourceStub,
    AbortController,
    AbortSignal,
    URL,
    crypto: globalThis.crypto,
    console: { log() {}, warn() {}, error() {} },
    // 定时器不执行回调：恢复轮询是 setTimeout 驱动的，同步执行会让
    // loadHistory ↔ scheduleRecoverPoll 递归到爆栈（与 sidebar-free-conv.test.js 同款）
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    location: { href: 'chrome-extension://test/sidebar.html' + (embeddedConversation ? '?readingConversation=' + encodeURIComponent(embeddedConversation) : '') },
    navigator: { userAgent: 'node' },
    CoReadGraphView: undefined,
  }
  ctx.globalThis = ctx
  ctx.self = ctx

  const expose = `
;globalThis.__X = {
  loadHistory,
  submit,
  openReadingDialog,
  closeReadingDialog,
  startReadingFromDialog,
  receiveReadingSelection,
  refreshCurrentBook,
  effectiveBookBase,
  renderReadingCard,
  setReading: (ref, supported = true) => { _backendAlive = true; _guidedReadingSupported = supported; _onwardSupported = supported; _freeMode = false; selectedAnn = ref },
  // 面板打开时会检测到"正在读的书"（refreshCurrentBook → applyBookContext）。
  // 测试里直接给一个，免得按书过滤把所有气泡都隐藏了（那会让断言看不出真假）。
  setBook: (base) => { _currentBook = base ? { base, bookTitle: '测试书' } : null; applyBookFilter() },
  setTicks: (n) => { _recoverTicks = n },
  state: () => {
    const msgs = document.getElementById('msgs')
    const cls = (c) => msgs.children.filter((el) => String(el.className).split(/\\s+/).includes(c))
    return {
      bubbles: msgs.children.length,
      users: cls('msg-user').length,
      thinkings: cls('msg-thinking').length,
      userText: cls('msg-user').map((el) => el.innerHTML).join(' | '),
      visibleUsers: cls('msg-user').filter((el) => el.style.display !== 'none').length,
      awaiting: _awaitingStop,
      awaitTs: _awaitTs,
      awaitBook: _awaitBook,
      awaitContent: _awaitContent,
      hasAwaitEl: !!_awaitUserEl,
      sendLabel: (document.getElementById('send-btn') || {}).textContent,
      recoverTicks: _recoverTicks,
      recoverTs: _recoverTs,
    }
  },
};`
  vm.createContext(ctx)
  vm.runInContext(fs.readFileSync(JS, 'utf8') + expose, ctx, { filename: 'sidebar.js' })
  ctx.__X.setGuidedConversation = key => { activeGuidedConversation = key }
  return { X: ctx.__X, calls, storage, doc, ids, getById, runtimeMessages }
}

// 等若干轮微任务（脚本里全是 await fetch 链）
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)) }

const REF_Q = '[引用]《大国大城》欧洲正经历大考\n> "在应对全球经济危机的过程中"\n\n为什么统一市场对工人更重要？'
const PENDING = { role: 'user', content: '为什么统一市场对工人更重要？', _ts: 1791700000000, bookId: 'b1', pending: true }
const DONE_Q = { role: 'user', content: '上一轮的问题', _ts: 1791690000000, bookId: 'b1' }
const ANSWER = { role: 'assistant', content: '因为……', _ts: 1791690001000, bookKey: 'b1' }

// ── receiver 半边：在途提问必须回放 ─────────────────────────────────────────
test('守卫：/history 不许把在途提问（pending 的 user 行）一起滤掉', () => {
  const src = fs.readFileSync(RECEIVER_SRC, 'utf8')
  // 条件可能是 `req.url === '/history'` 或带参数的 `req.url.split('?')[0] === '/history'`
  // （2026-10-25 加了 ?book= 单本补拉），两种形状都要能定位到这一段。
  const at = src.search(/req\.method === 'GET' && req\.url(?:\.split\('\?'\)\[0\])? === '\/history'/)
  assert.ok(at > 0, '找不到 /history 分支')
  const block = src.slice(at, at + 8000)
  const line = block.split('\n').find((l) => l.includes("status === 'pending'"))
  assert.ok(line, '/history 里应该有对 pending 行的处理（本轮修复的核心）')
  assert.ok(/m\.role !== 'user'/.test(line),
    'pending 行只能跳过非 user 的（回答落库即 ok/failed）；user 的在途提问必须回放，'
    + '否则"思考中关掉面板再打开"既没有提问气泡也没有思考气泡。实际那行是：' + line.trim())
  assert.ok(/item\.pending = true/.test(block), '回放时必须带上 pending 标记，侧栏据此恢复「停止」态')
})

// ── 侧栏半边：面板打开（顶层 loadState → loadHistory 链） ────────────────────
test('在途提问：提问气泡 + 思考气泡 + 按钮回「停止」，一次打开就都在', async () => {
  const { X, getById } = loadSidebar({ history: [DONE_Q, ANSWER, PENDING] })
  await flush()
  X.setBook('b1')
  const s = X.state()
  assert.equal(s.users, 2, '两条提问（已完成那条 + 在途这条）都要画出来')
  assert.equal(s.thinkings, 1, '在途提问要恢复「思考中」气泡——这就是原先丢掉的那颗')
  assert.equal(s.awaiting, true, '按钮回「停止」：重开后状态与关掉前一致')
  assert.equal(s.sendLabel, '停止', '发送按钮就地变「停止」')
  assert.equal(s.awaitTs, PENDING._ts, '停止请求要带这条提问的落库时间戳（否则 agent 认不出是哪一轮）')
  assert.equal(s.awaitBook, 'b1', '停止信号按对话隔离，归属不能错')
  assert.equal(s.hasAwaitEl, true, '停止收尾要删掉这颗提问气泡，得记住它')
  assert.equal(s.visibleUsers, 2, '当前书就是这条提问的书 → 气泡可见（不是被按书过滤藏了）')
})

test('幂等：重复 loadHistory（恢复轮询每 2 秒跑一趟）不会长出第二个气泡', async () => {
  const { X } = loadSidebar({ history: [PENDING] })
  await flush()
  const before = X.state()
  await X.loadHistory()
  await X.loadHistory()
  const after = X.state()
  assert.equal(after.users, before.users, '提问气泡不重复')
  assert.equal(after.thinkings, 1, '思考气泡也不重复')
})

test('回复落库后（pending 消失）不再有思考气泡，按钮回「发送」', async () => {
  const { X } = loadSidebar({ history: [PENDING, { ...ANSWER, _ts: PENDING._ts + 1000 }] })
  await flush()
  const s = X.state()
  assert.equal(s.users, 1)
  assert.equal(s.thinkings, 0, '最新一条是回答 → 不在等回答')
  assert.equal(s.awaiting, false, '按钮保持「发送」')
  assert.equal(s.recoverTicks, 0, '没有在途提问就不挂恢复轮询')
})

test('空历史不误报：没有提问就没有思考气泡', async () => {
  const { X } = loadSidebar({ history: [] })
  await flush()
  const s = X.state()
  assert.equal(s.users, 0)
  assert.equal(s.thinkings, 0)
  assert.equal(s.awaiting, false)
})

test('代读提交保留选区和章节身份，不因斜杠命令丢掉固定范围', async () => {
  const { X, getById, calls } = loadSidebar()
  await flush()
  X.setReading({ bookId: 'b1', bookTitle: '测试书', chapter: '第二章', chapterUid: 'c2', selectedText: '明确选中的原文' })
  getById('input').value = '/代读 本章'
  await X.submit()
  const sent = calls.find(c => c.url.endsWith('/chat')).body
  assert.equal(sent.guidedReading.version, 1)
  assert.equal(sent.guidedReading.input, '本章')
  assert.equal(sent.selectedText, '明确选中的原文')
  assert.equal(sent.chapterUid, 'c2')
  assert.match(sent.content, /\[引用\]/)
  assert.match(sent.content, /\/代读 本章/)
})

test('代读面对旧接收端时不发送、不清输入，避免被误当普通问答', async () => {
  const { X, getById, calls } = loadSidebar({ guidedReadingVersion: 0 })
  await flush()
  X.setReading(null, false)
  getById('input').value = '/代读 https://example.com/article'
  await X.submit()
  assert.equal(calls.filter(c => c.url.endsWith('/chat')).length, 0)
  assert.equal(getById('input').value, '/代读 https://example.com/article')
})

const READING_REF = { bookId: 'book1234567890', bookTitle: '测试书', chapter: '第二章', chapterUid: 'c2', selectedText: '明确选中的原文', sourceUrl: 'https://example.com/chapter', anchors: [{ page: 2, start: 0, end: 12 }] }

test('自主代读从原选区起步，传递偏好和接读所需章节', async () => {
  const { X, getById, calls } = loadSidebar()
  await flush()
  X.setReading(READING_REF)
  X.openReadingDialog({ ...READING_REF, chapterUidInt: 23 })
  getById('reading-intent').value = '略过调查方法'
  assert.equal(await X.startReadingFromDialog(true), true)
  const { guidedReading, selectedText } = calls.find(c => c.url.endsWith('/chat')).body
  assert.equal(guidedReading.scope, 'onward')
  assert.equal(guidedReading.input, '略过调查方法')
  assert.equal(guidedReading.chapterUidInt, 23)
  assert.equal(selectedText, READING_REF.selectedText)
})

test('选段代读以打开时的范围提交，保留章节身份和聊天草稿，不用斜杠', async () => {
  const { X, getById, calls } = loadSidebar()
  await flush()
  X.setReading(READING_REF)
  X.openReadingDialog(READING_REF)
  X.setReading({ ...READING_REF, selectedText: '后来选中的别处' })
  getById('input').value = '原来的聊天草稿'
  // 常用目的预设：点一下填入，仍可改成自己的说法
  getById('reading-purpose-conclusion').dataset.purpose = '我对具体细节不感兴趣，只想得到一个大概的结论。'
  getById('reading-purpose-conclusion').dispatch('click')
  assert.equal(getById('reading-purpose').value, '我对具体细节不感兴趣，只想得到一个大概的结论。')
  getById('reading-purpose').value = '我对经济细节不感兴趣，只想得到一个大概的结论'
  assert.equal(getById('reading-preview').textContent, READING_REF.selectedText)
  assert.equal(await X.startReadingFromDialog(), true)
  const sent = calls.find(c => c.url.endsWith('/chat')).body
  assert.equal(sent.guidedReading.scope, 'selection')
  assert.equal(sent.guidedReading.input, READING_REF.selectedText)
  assert.equal(sent.guidedReading.sourceUrl, READING_REF.sourceUrl)
  assert.equal(sent.guidedReading.intent, '我对经济细节不感兴趣，只想得到一个大概的结论', '读者写的目的要随请求提交，成稿才能按它取舍')
  assert.deepEqual(sent.guidedReading.anchors, READING_REF.anchors, '覆盖锚点要随提问走，结果才能在原书页标回范围')
  assert.equal(sent.selectedText, READING_REF.selectedText)
  assert.equal(sent.bookId, READING_REF.bookId)
  assert.equal(sent.chapterUid, 'c2')
  assert.match(sent.content, /选段代读/)
  assert.doesNotMatch(sent.content, /\/代读/)
  assert.equal(getById('input').value, '原来的聊天草稿')
  assert.equal(getById('reading-overlay').hidden, true)
  assert.equal(getById('reading-purpose').value, '', '成功提交后目的草稿清空，不带到下一本书')
  assert.equal(X.state().awaitTs, 12345)
  assert.equal(calls.filter(c => c.url.endsWith('/free-conversations') && c.method === 'POST').length, 0)
})

test('不写目的时不发空字符串；从这里替我读用自己的意图字段，不重复问目的', async () => {
  const { X, getById, calls } = loadSidebar()
  await flush()
  X.setReading(READING_REF)
  X.openReadingDialog(READING_REF)
  assert.equal(getById('reading-purpose-block').hidden, false)
  X.closeReadingDialog()
  X.openReadingDialog({ ...READING_REF, chapterUidInt: 23 })
  getById('input').value = '/代读'
  getById('reading-onward').open = true
  getById('reading-onward').ontoggle()
  assert.equal(getById('reading-purpose-block').hidden, true, '从这里替我读有自己的“希望怎样代读”，不再重复问目的')
  getById('reading-intent').value = '调查过程带过'
  assert.equal(await X.startReadingFromDialog(true), true)
  const onward = calls.find(c => c.url.endsWith('/chat')).body
  assert.equal(onward.guidedReading.intent, undefined, '自主代读的意图走 input，不混成目的')
  assert.equal(onward.guidedReading.input, '调查过程带过')
})

test('章节必须主动扩大范围，选段默认不扩大', async () => {
  const { X, getById, calls } = loadSidebar()
  await flush()
  X.setReading(READING_REF)
  X.openReadingDialog(READING_REF)
  assert.equal(getById('reading-chapter').checked, false)
  getById('reading-chapter').checked = true
  await X.startReadingFromDialog()
  const sent = calls.find(c => c.url.endsWith('/chat')).body
  assert.equal(sent.guidedReading.scope, 'chapter')
  assert.equal(sent.guidedReading.input, '本章')
  assert.equal(sent.chapterUid, 'c2')
})

test('没有书籍也能提交文章，恰好新建一个独立对话，不借用原书', async () => {
  const { X, getById, calls } = loadSidebar()
  await flush()
  X.setReading(null)
  X.setBook(null)
  X.openReadingDialog()
  getById('reading-input').value = 'https://example.com/article'
  assert.equal(await X.startReadingFromDialog(), true)
  const sent = calls.find(c => c.url.endsWith('/chat')).body
  assert.equal(sent.guidedReading.scope, 'article')
  assert.equal(sent.guidedReading.input, 'https://example.com/article')
  assert.equal(sent.bookId, '__coread_free_12345678__')
  assert.equal(sent.selectedText, undefined)
  assert.equal(calls.filter(c => c.url.endsWith('/free-conversations') && c.method === 'POST').length, 1)
})

test('未加入书籍的网页选段也能代读，保持所选正文而不抓取整页', async () => {
  const { X, calls } = loadSidebar()
  await flush()
  X.setReading(null)
  X.openReadingDialog({ selectedText: '页面中的一段', sourceUrl: 'https://example.com/page' })
  assert.equal(await X.startReadingFromDialog(), true)
  const sent = calls.find(c => c.url.endsWith('/chat')).body
  assert.equal(sent.guidedReading.scope, 'selection')
  assert.equal(sent.guidedReading.input, '页面中的一段')
  assert.equal(sent.bookId, '__coread_free_12345678__')
})

test('取消文章代读不发送、不创建对话，再打开保留未提交内容', async () => {
  const { X, getById, calls } = loadSidebar()
  await flush()
  X.openReadingDialog()
  getById('reading-input').value = '还没确认的文章'
  X.closeReadingDialog()
  X.openReadingDialog()
  assert.equal(getById('reading-input').value, '还没确认的文章')
  assert.equal(calls.filter(c => c.method === 'POST' && /\/(chat|free-conversations)$/.test(c.url)).length, 0)
})

test('旧主程序和发送失败均保留代读范围，不留下假提问气泡', async () => {
  for (const options of [{ guidedReadingVersion: 0 }, { chatStatus: 503 }]) {
    const { X, getById, calls } = loadSidebar(options)
    await flush()
    X.setReading(READING_REF, options.guidedReadingVersion !== 0)
    X.openReadingDialog(READING_REF)
    assert.equal(await X.startReadingFromDialog(), false)
    assert.equal(getById('reading-overlay').hidden, false)
    assert.equal(getById('reading-preview').textContent, READING_REF.selectedText)
    assert.match(getById('reading-error').textContent, /重启|写入失败/)
    assert.equal(X.state().users, 0)
    assert.equal(X.state().awaiting, false)
    if (options.guidedReadingVersion === 0) assert.equal(calls.filter(c => c.url.endsWith('/chat')).length, 0)
  }
})

test('侧栏刚打开时恢复待确认选段，实时重复消息不会重置范围或重复发送', async () => {
  const request = { id: 'req-1', timestamp: Date.now(), ref: READING_REF }
  const { X, getById, storage, calls } = loadSidebar({ initialStorage: { pendingGuidedReading: request } })
  await flush()
  assert.equal(getById('reading-overlay').hidden, false)
  assert.equal(getById('reading-preview').textContent, READING_REF.selectedText)
  assert.equal(storage.pendingGuidedReading, undefined)
  getById('reading-chapter').checked = true
  await X.receiveReadingSelection(request)
  assert.equal(getById('reading-chapter').checked, true)
  assert.equal(calls.filter(c => c.url.endsWith('/chat')).length, 0)
})

test('文章提交失败后重试复用已创建的独立对话，不反复留下空对话', async () => {
  const { X, getById, calls } = loadSidebar({ chatStatus: 503 })
  await flush()
  X.setReading(null)
  X.openReadingDialog()
  getById('reading-input').value = '这是文章正文'
  assert.equal(await X.startReadingFromDialog(), false)
  assert.equal(await X.startReadingFromDialog(), false)
  assert.equal(calls.filter(c => c.url.endsWith('/free-conversations') && c.method === 'POST').length, 1)
  assert.equal(calls.filter(c => c.url.endsWith('/chat')).length, 2)
  assert.equal(getById('reading-input').value, '这是文章正文')
})

test('已有回答在进行时不抢占对话，范围和当前等待状态均保留', async () => {
  const { X, getById, calls } = loadSidebar({ history: [PENDING] })
  await flush()
  X.openReadingDialog()
  getById('reading-input').value = '新的文章'
  assert.equal(await X.startReadingFromDialog(), false)
  assert.match(getById('reading-error').textContent, /当前回答/)
  assert.equal(X.state().awaiting, true)
  assert.equal(calls.filter(c => c.method === 'POST' && /\/(chat|free-conversations)$/.test(c.url)).length, 0)
})

test('代读入口不再放顶栏：会意图旁边不许有「文章代读」这种常驻按钮', () => {
  const html = fs.readFileSync(HTML, 'utf8')
  // 2026-12 用户明确要求去掉：代读入口跟着当前页面出现（视频页给视频卡、网页/PDF 走选段入口），
  // 顶栏只留全局控件。这条测试是把"去掉"钉住，防止以后又被加回来。
  assert.doesNotMatch(html, /id="article-reading-btn"/)
  assert.doesNotMatch(html, /<div id="header">[\s\S]*?文章代读<\/button>/, '顶栏不许再出现「文章代读」按钮')
  assert.doesNotMatch(html, /data-cmd="\/代读"/)
  // 视频入口的容器在无书界面里（视频页签顶部那张卡）
  assert.match(html, /id="nb-video-card"/)
})

test('代读结果不再在侧栏显示结果卡，重开也不出现', async () => {
  const { X, getById, runtimeMessages } = loadSidebar({ history: [{ ...ANSWER, id: 999, content: '不应显示在聊天中的完整讲解', guidedReading: { title: '代读标题', scope: '选中范围', chars: 100 } }] })
  await flush()
  const cards = () => getById('msgs').children.filter(el => el.className.includes('reading-result-card'))
  assert.equal(cards().length, 0)
  await X.loadHistory()
  assert.equal(cards().length, 0)
})

test('代读请求与失败、成功回执在侧栏历史中均不产生气泡', async () => {
  const { X, getById } = loadSidebar({ history: [{ ...PENDING, readingTask: true }, { ...ANSWER, id: 999, readingTask: true }] })
  await flush()
  assert.equal(X.state().users, 0)
  assert.equal(getById('msgs').children.filter(el => el.className.includes('msg-assistant')).length, 0)
})

test('PDF 阅读器（rd_）的代读结果不在侧栏重复入口卡，结果只在书页上', async () => {
  const rd = 'rd_' + 'a'.repeat(64)
  const { X, getById } = loadSidebar({ history: [{ ...ANSWER, id: 1001, bookKey: rd, guidedReading: { title: '一本书', scope: '选中范围', chars: 100 } }] })
  await flush()
  const cards = () => getById('msgs').children.filter(el => el.className.includes('reading-result-card'))
  assert.equal(cards().length, 0, '书页上已经有了覆盖段和结果小条，侧栏不该再出一张')
  // 实时那一路（SSE 到达时直接调 renderReadingCard）也不画；只把这一轮收尾
  X.renderReadingCard(1003, rd, { title: '实时结果', scope: '选中范围', chars: 100 }, '讲解')
  assert.equal(cards().length, 0, '实时结果同样只在书页上出现')
  // 自主代读的交还也在原文旁显示，历史回放不能再把它塞回侧栏。
  const onward = loadSidebar({ history: [{ ...ANSWER, id: 1002, bookKey: rd, content: '接着读这里', guidedReading: { scope: 'onward', resume: { selectedText: '下一句' } } }] })
  await flush()
  assert.equal(onward.getById('msgs').children.filter(el => el.className.includes('msg-assistant')).length, 0)
})

test('专页内对话固定归属代读所在书，切到其他书后也不串对话，不改普通侧栏选书', async () => {
  const key = 'book1234567890'
  const { X, getById, calls, storage } = loadSidebar({ embeddedConversation: key })
  await flush()
  assert.equal(X.effectiveBookBase(), key)
  X.setBook('other1234567890')
  await X.refreshCurrentBook()
  assert.equal(X.effectiveBookBase(), key)
  getById('input').value = '继续讨论这段内容'
  await X.submit()
  assert.equal(calls.find(c => c.url.endsWith('/chat')).body.bookId, key)
  assert.equal(storage.manualBook, undefined)
})

test('浏览器原有侧栏跟随叠页归属，书籍与独立文章互切不新建空对话', async () => {
  const { X, calls, getById } = loadSidebar()
  await flush()
  getById('input').value = '保留我的草稿'
  for (const key of ['book1234567890', '__coread_free_12345678__', 'other1234567890']) {
    X.setGuidedConversation(key)
    await X.refreshCurrentBook()
    assert.equal(X.effectiveBookBase(), key)
    assert.equal(getById('input').value, '保留我的草稿')
  }
  assert.equal(calls.filter(c => c.url.endsWith('/free-conversations') && c.method === 'POST').length, 0)
})

// ── 停止收尾：回填输入框的正文不能带 [引用] 前缀 ────────────────────────────
test('在途的引用提问：恢复的「停止」用的是提问正文，不是库里的 [引用] 前缀那一串', async () => {
  const { X, getById } = loadSidebar({
    history: [{ role: 'user', content: REF_Q, _ts: 1791700000123, bookId: 'b1', pending: true }],
  })
  await flush()
  const s = X.state()
  assert.equal(s.thinkings, 1)
  assert.equal(s.awaitContent, '为什么统一市场对工人更重要？',
    '停止会把 _awaitContent 覆盖回输入框——带上前缀就等于把 [引用]《书名》灌进输入框')
  // 气泡本身按"带引用的提问"渲染：前缀已成上方横幅（只有原文），正文另起一块
  //（2026-11 用户定调；详见 sidebar-quote-banner.test.js）
  assert.match(s.userText, /uq-quote/, '引用原文走上方横幅')
  assert.match(s.userText, /uqq-text">"在应对全球经济危机的过程中"/, '横幅里是原文')
  assert.doesNotMatch(s.userText, /\[引用\]/, '库里的前缀不该再原样显示在气泡里')
  assert.equal(getById('send-btn').textContent, '停止')
})

// ── 兜底：等了 2 分钟还没回答，不能永远转圈 ─────────────────────────────────
test('轮询预算用尽仍无回答：撤掉思考气泡 + 提示，按钮回「发送」', async () => {
  const { X, getById } = loadSidebar({ history: [PENDING] })
  await flush()
  assert.equal(X.state().thinkings, 1, '前置：一开始恢复了思考气泡')
  X.setTicks(60)            // RECOVER_MAX_TICKS：≈2 分钟
  await X.loadHistory()
  const s = X.state()
  assert.equal(s.thinkings, 0, '不能永远挂着"思考中"（本机服务没跑 / agent 被强杀都会走到这里）')
  assert.equal(s.awaiting, false, '按钮回「发送」，用户能继续用')
  assert.equal(getById('toast').classList.contains('on'), true, '要说明为什么不等了')
  assert.match(getById('toast').textContent, /没在运行|没等到/, 'toast 文案要说清原因')
})

test('PDF 只有页内位置也能自主代读，原样提交起点坐标', async () => {
  const { X, getById, calls } = loadSidebar()
  await flush()
  const ref = { bookId: 'rd_abcdef', bookTitle: '测试.pdf', selectedText: '起点',
    anchors: [{ page: 4, start: 17, end: 19 }], sourceUrl: 'reader://abcdef' }
  X.setReading(ref)
  X.openReadingDialog(ref)
  assert.equal(getById('reading-onward-start').disabled, false)
  assert.equal(getById('reading-onward-unavailable').hidden, true)
  getById('reading-mode-onward').onclick()
  assert.equal(getById('reading-chapter-label').hidden, true)
  assert.equal(await X.startReadingFromDialog(true), true)
  const sent = calls.find(c => c.url.endsWith('/chat')).body
  assert.equal(sent.guidedReading.scope, 'onward')
  assert.deepEqual(JSON.parse(JSON.stringify(sent.guidedReading.anchors)), ref.anchors)
  // 提交成功到主程序推出第一份进度之间还要判一次栈，那几秒不能让页面空着：
  // 先按已知起点推一份「正在读」，主程序真正的进度会覆盖它（2026-12-08 实报）。
  const pending = calls.find(c => c.url.includes('/onward-progress'))
  assert.equal(pending?.method, 'POST')
  assert.equal(pending.body.bookId, 'rd_abcdef')
  assert.equal(pending.body.phase, 'reading')
  assert.deepEqual(pending.body.current, ref.anchors.slice(0, 1))
  assert.ok(pending.body.startedAt <= Date.now())
})
