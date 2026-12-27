#!/usr/bin/env node
/**
 * 侧栏自由模式多对话 · DOM 层冒烟自测（2026-11 用户定调）
 *
 * 为什么需要它：extension/sidebar.js 是注入到扩展页的经典脚本，改完之后
 *   ① 语法对不对、② 有没有引用到不存在的 DOM id、③ 多对话状态机
 *   （新建 / 切换 / 归档确认 / 列表渲染）会不会在真实元素上炸掉
 * —— 这三件事在没有浏览器的环境里没人替你验证。本脚本用一份**按 sidebar.html
 * 真实 id 集**构造的 DOM 替身把脚本跑起来，然后直接调用那几个函数，断言行为。
 *
 * 与真实浏览器的差距：canvas / SSE / fetch 都是替身，只验证"结构、状态、DOM 读写路径"，
 * 不验证视觉与真实网络。跑法：node test/sidebar-free-conv.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const HTML = path.join(__dirname, '..', '..', 'extension', 'sidebar.html')
const JS = path.join(__dirname, '..', '..', 'extension', 'sidebar.js')

// ── DOM 替身 ────────────────────────────────────────────────────────────────
function makeEl(id = '') {
  const el = {
    id,
    children: [],
    dataset: {},
    style: {},
    classList: { _s: new Set(), add(c) { this._s.add(c) }, remove(c) { this._s.delete(c) }, toggle(c, on) { if (on === undefined ? !this._s.has(c) : on) this._s.add(c); else this._s.delete(c) }, contains(c) { return this._s.has(c) } },
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    textContent: '',
    _html: '',
    // innerHTML 赋值必须清空子节点——渲染函数都是「先清空再逐行 append」
    // （不清空的话重复渲染会在测试里叠加出不存在的行）
    get innerHTML() { return this._html },
    set innerHTML(v) { this._html = String(v); this.children = [] },
    title: '',
    placeholder: '',
    scrollTop: 0,
    scrollHeight: 0,
    isComposing: false,
    // 事件：记录处理器，测试可按需 dispatch（默认不自动触发，保持既有测试的同步语义）。
    // 有了它才能测"同一次 keydown 继续冒泡到 document"这类真实浏览器行为。
    _h: {},
    addEventListener(t, fn) { (this._h[t] = this._h[t] || []).push(fn) },
    removeEventListener(t, fn) { this._h[t] = (this._h[t] || []).filter((f) => f !== fn) },
    dispatch(t, ev) { for (const f of (this._h[t] || []).slice()) f(ev) },
    appendChild(c) { this.children.push(c); c.parent = this; return c },
    append(...cs) { for (const c of cs) this.appendChild(c) },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); return c },
    replaceChildren(...cs) { this.children = []; for (const c of cs) this.appendChild(c) },
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((x) => x !== this) },
    // 行内按钮查询：把 data-act 也当成"能找到"，让 renderFreeConvList 的绑定代码真的跑起来
    querySelector(sel) {
      if (typeof sel === 'string' && sel.startsWith('[data-act=')) {
        const act = sel.slice(10, -2)
        if (this.innerHTML.includes('data-act="' + act + '"')) return makeEl()
        return null
      }
      return makeEl()
    },
    querySelectorAll() { return [] },
    setAttribute() {},
    getAttribute() { return null },
    before() {}, after() {}, replaceWith() {}, labels: [], selectedOptions: [], options: [],
    focus() {},
    select() {},
    setSelectionRange() {},
    getClientRects() { return this.hidden ? [] : [this.getBoundingClientRect()] },
    getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 100 } },
    closest() { return null },
    contains() { return false },
  }
  return el
}

// 按 sidebar.html 里真实存在的 id 建元素：脚本引用到 html 里没有的 id 时拿到 null，
// 真实浏览器里同样会 null —— 于是"拼错的 id"会在本测试里暴露成 TypeError。
// 元素的初始 hidden 也照 html 里的 hidden 属性还原（否则替身一律 false，
// 会把"读书模式下对话条本该初始隐藏"这类断言测反）。
function buildDom() {
  const html = fs.readFileSync(HTML, 'utf8')
  const ids = new Set([...html.matchAll(/id="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]))
  const cache = new Map()
  // 该 id 所在标签是否带 hidden 属性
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
  // 自由对话列表里的行在测试里由 renderFreeConvList 生成，用独立的元素工厂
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

// 一次装载：跑完 sidebar.js 的顶层代码 + 把要断言的对象暴露出来
function loadSidebar({ convList = [], rememberedKey = convList[0]?.key || '', createOk = true, pingOk = true, idleItems = [] } = {}) {
  const { doc, ids, getById } = buildDom()
  const calls = []   // 记录 fetch 调用 [{url, method, body}]
  const storage = { freeConvKey: rememberedKey }
  const convs = convList.map((c) => ({ ...c }))   // 可变的清单替身（create/rename/delete 后 GET 能看到变化）

  const fetchStub = async (url, opts = {}) => {
    const u = String(url)
    const method = opts.method || 'GET'
    const body = opts.body ? JSON.parse(opts.body) : null
    calls.push({ url: u, method, body })
    const json = (obj, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => obj })

    // 存活探测（2026-10）：默认成功。传 pingOk:false 模拟"本机程序没在运行"
    // —— 连接灯、离线横幅、发送按钮置灰都挂在它上面。
    if (u.endsWith('/ping')) return json({ ok: true }, pingOk)

    if (u.endsWith('/free-conversations') && method === 'GET') {
      const active = convs.filter((c) => c.status !== 'archived')
      return json({ current: active[0] ? active[0].key : null, lastActive: active[0] ? active[0].key : null, active, archived: [] })
    }
    if (u.endsWith('/free-conversations') && body && body.action === 'create') {
      if (!createOk) return json({}, false)
      const c = { key: '__coread_free_ffffffff__', title: '', messages: 0, createdAt: 900, updatedAt: 900, lastAt: 0, status: 'active' }
      convs.unshift(c)
      return json({ ok: true, key: c.key, conversation: c })
    }
    if (u.endsWith('/free-conversations') && body?.action === 'delete') {
      const index = convs.findIndex(c => c.key === body.key)
      if (index === -1) return json({ error: '这场自由对话已关闭。' }, false)
      convs.splice(index, 1)
      return json({ ok: true })
    }
    if (u.endsWith('/free-conversations')) return json({ ok: true })
    if (u.endsWith('/idle-conversations')) return json({ ok: true, now: Date.now(), items: idleItems })
    if (u.endsWith('/free-consolidate')) return json({ ok: true })
    if (u.endsWith('/free-incognito')) return json({ reply: '无痕回答' })
    if (u.includes('/stack-hits')) return json({ hits: [] })
    if (u.endsWith('/graph')) return json({ nodes: [], edges: [] })
    return json({})
  }

  const chromeStub = {
    storage: {
      local: {
        get: async (keys) => { const o = {}; for (const k of (Array.isArray(keys) ? keys : [keys])) if (k in storage) o[k] = storage[k]; return o },
        set: async (obj) => { Object.assign(storage, obj) },
        remove: async () => {},
      },
    },
    tabs: { query: async () => [], sendMessage: async () => null, onActivated: { addListener() {} }, onUpdated: { addListener() {} } },
    runtime: { sendMessage() {}, onMessage: { addListener() {} } },
  }

  class EventSourceStub { constructor() { this.onopen = null; this.onmessage = null; this.onerror = null } close() {} }

  const ctx = {
    document: doc,
    window: { CoReadVideoUrl: { xhsId: () => '', isVideoUrl: () => false }, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) },
    chrome: chromeStub,
    fetch: fetchStub,
    EventSource: EventSourceStub,
    // 轮询的超时中断（2026-10：连接状态改「轮询当唯一真源」，见 sidebar.js 的 pingOnce）。
    // 浏览器里必然有，沙箱得显式给 —— 否则顶层那句 startPingLoop() 会抛
    // ReferenceError: AbortController is not defined，整份 sidebar.js 都装不进来
    // （实测：14 个测试一起失败，报错都指向 loadSidebar）。
    AbortController,
    Element: class {},
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return [] } },
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    CSS: { escape: (s) => String(s) },
    getComputedStyle: (el) => el.style,
    crypto: globalThis.crypto,
    console: { log() {}, warn() {}, error() {} },
    // 定时器**不执行回调**：扩展页里的恢复轮询/防抖都是 setTimeout 驱动，同步执行会让
    // loadHistory ↔ scheduleRecoverPoll 互相递归到爆栈。测试只关心显式调用路径。
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    location: { href: 'chrome-extension://test/sidebar.html' },
    navigator: { userAgent: 'node' },
    CoReadGraphView: undefined,
  }
  ctx.globalThis = ctx
  ctx.self = ctx

  const src = fs.readFileSync(JS, 'utf8')
  const expose = '\n;globalThis.__X = { toggleFreeMode, renderFreeConvBar, renderFreeConvList, openFreeConvList, closeFreeConvList, switchFreeConversation, submit, createFreeConversation, loadFreeConversations, freeConvTitle, syncIntro, renderNoBookView, effectiveBookBase, effectiveBook, isFreeConvKey, consolidateIdleItem, refreshIdleReminders, openIdleOverlay, idleItemTitle, idleRowMeta, idleRemainingDays, removeConversationBubbles, renderCurrentBook, applyBookFilter, setBackendRaw: (v) => { _backendAlive = v }, getState: () => ({ privateCount: incognitoConversations.size, freeMode: _freeMode, freeKey: _freeKey, freeConvs: _freeConvs, archived: _freeArchived, idleItems: _idleItems, idleShown: _idleShown, idleOverlayMode: _idleOverlayMode }) };'
  vm.createContext(ctx)
  vm.runInContext(src + expose + '\n_freeKey = ' + JSON.stringify(rememberedKey), ctx, { filename: 'sidebar.js' })
  // 首轮 /ping 在浏览器里很快就会返回；同步装载的测试替身等不到它，先按 pingOk 落定状态。
  ctx.setBackendAlive(!!pingOk)

  return { X: ctx.__X, calls, storage, doc, ids, getById, convs, ctx }
}

// 等若干轮微任务（脚本里全是 await fetch 链）
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)) }

const CONV_A = { key: '__coread_free_aaaaaaaa__', title: '哥萨克问题', messages: 6, createdAt: 100, updatedAt: 200, lastAt: 200, status: 'active' }
const CONV_B = { key: '__coread_free_bbbbbbbb__', title: '', messages: 0, createdAt: 300, updatedAt: 300, lastAt: 0, status: 'active' }

// ── 载入与初始态 ────────────────────────────────────────────────────────────
test('侧栏脚本可在扩展页 DOM 上装载（顶层代码不抛错，无未定义 id 崩溃）', () => {
  const { X } = loadSidebar({ convList: [CONV_A, CONV_B], rememberedKey: '' })
  assert.ok(X, '上下文里的函数已暴露 = 顶层代码执行完毕')
  assert.equal(X.getState().freeMode, false, '默认读书模式')
  assert.equal(X.getState().freeKey, '', '未选择自由对话')
})

test('sidebar.js 引用的 DOM id 全部存在于 sidebar.html', () => {
  // 这里原先有一张"由别的文件运行时注入"的豁免表，唯一条目是教程浮标
  // tut-guide-tip → tutorial-guide.js。2026-12 教程整套删掉（a757fe8）后，那条豁免
  // 指向一个不存在的文件，测试自己先红了 —— 于是整张表撤掉。
  // ⚠️ 真要再登记豁免，规则不变：登记的文件里必须真能找到那个 id（反查），
  //    别让这张表慢慢变成"缺失一律放过"，那等于把这条测试删了。
  const { ids } = loadSidebar({ convList: [] })
  const js = fs.readFileSync(JS, 'utf8')
  const refs = new Set([...js.matchAll(/getElementById\('([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1]))
  const missing = [...refs].filter((r) => !ids.has(r))
  assert.deepEqual(missing, [], '缺失的 id: ' + missing.join(', '))
})

// ── 进入自由模式：拉清单、建对话条 ──────────────────────────────────────────
test('进入自由模式：拉到对话清单、当前对话标题正确、对话条显示', async () => {
  const { X, getById } = loadSidebar({ convList: [CONV_A, CONV_B] })
  X.toggleFreeMode()
  await flush()
  const st = X.getState()
  assert.equal(st.freeMode, true)
  assert.equal(st.freeConvs.length, 2, '清单已拉回')
  assert.equal(X.freeConvTitle(st.freeKey), '哥萨克问题', '标题取自清单')
  assert.equal(getById('fc-title').textContent, '哥萨克问题', '对话条标题已渲染')
  assert.equal(getById('free-conv-bar').hidden, false, '对话条可见')
  // 有效上下文 = 当前对话 key（消息过滤/发送归属都按它）
  assert.equal(X.effectiveBookBase(), st.freeKey)
})

test('空清单和旧版默认对话都不会触发自动创建', async () => {
  for (const convList of [[], [{ key: '__coread_free_mode__', title: '默认对话' }]]) {
    const { X, calls, getById } = loadSidebar({ convList, rememberedKey: '' })
    await X.toggleFreeMode()
    assert.equal(calls.some((c) => c.body?.action === 'create'), false)
    assert.equal(X.effectiveBookBase(), '')
    assert.equal(X.getState().freeConvs.length, 0)
    assert.equal(getById('input').disabled, true)
  }
})
test('当前 key 不在活动清单里（被归档/删除）→ 落到清单里最近活跃的一场', async () => {
  const { X } = loadSidebar({ convList: [CONV_A, CONV_B], rememberedKey: '__coread_free_00000000__' })
  X.toggleFreeMode()
  await flush()
  assert.equal(X.getState().freeKey, CONV_A.key)
  assert.equal(X.effectiveBookBase(), CONV_A.key)
})

// ── 切换对话：隔离 ──────────────────────────────────────────────────────────
test('切到自由模式的那一刻：对话条与「＋ 新对话」就已就位（不等清单返回）', () => {
  const { X, getById } = loadSidebar({ convList: [CONV_A, CONV_B] })
  X.toggleFreeMode()   // 不 flush：模拟"刚点开关"的那一帧
  assert.equal(getById('free-conv-bar').hidden, false, '对话条立刻可见')
  assert.equal(getById('fc-new').hidden, false, '＋ 新对话立刻可用')
  // 2026-12：常驻的「⤓ 归档」按钮已撤掉（一场只用一次的动作收进「⋯」菜单）
  assert.equal(getById('fc-archive'), null, '⤓ 归档不再常驻对话条')
  assert.equal(getById('mm-consolidate').hidden, true, '自由模式隐藏手动整理入口')
  assert.equal(getById('fc-title').textContent, '新对话', '清单还没回来时标题先占位')
})

test('对话条显示对话总数', async () => {
  const { X, getById } = loadSidebar({ convList: [CONV_A, CONV_B] })
  await X.toggleFreeMode()
  assert.equal(getById('fc-count').textContent, '2')
  assert.equal(getById('fc-count').hidden, false)
})
test('会话开场：空对话显示、归属当前对话、有消息的对话不显示（2026-11 取代原来的指路气泡）', async () => {
  const { X, getById } = loadSidebar({ convList: [CONV_A, CONV_B] })
  X.toggleFreeMode()
  await flush()
  await X.switchFreeConversation(CONV_B.key)
  // 2026-11 改版两次：① 原先落的是灰字系统气泡（maybeFreeConvHint），改由"会话开场"接管
  //（文案 + 引文 + 动作都在里面，见 sidebar.js 的 renderIntro）；② 同月又按用户定调把
  // "卡片"形态去掉（嫌像说明书），所以断言的是"一句话 + 一行小胶囊"。
  // ⚠️ 断言走 getElementById('intro')（与脚本同一条路）：它在 sidebar.html 里是一个
  // **固定节点**，不是每次 createElement 新建的元素——本替身的 createElement 每次都造
  // 新对象，跟着 msgs.children 断言会走岔（真实 DOM 里两者是同一个节点）。
  X.syncIntro()
  const el = getById('intro')
  assert.equal(el.hidden, false, '空对话显示会话开场')
  assert.equal(el.dataset.book, CONV_B.key, '归属当前对话（切走时按 data-book 过滤）')
  assert.match(el.innerHTML, /自由对话/, '自由模式的说法（不是读书模式那句）')
  // 2026-11 用户定调（最终版）：**开场里一个按钮都不许有**。曾经挂过五颗，全被否掉：
  //   「说点什么」= 只是把光标挪进输入框；「接着上一场」= 新建一场却劝人聊别的，莫名其妙；
  //   「从会意图里选个知识点」= 用户原话"多余的"。
  // 动作入口有两处已经够：输入框（想说什么直接打）+ 引用卡/书里的划线（起点）。
  assert.equal(/<button/.test(el.innerHTML), false, '开场里不许有按钮')
  assert.equal(/data-act=/.test(el.innerHTML), false, '连动作标记都不该有')
  assert.equal(/第 \d+ 场/.test(el.innerHTML), false, '不写场次编号（固定一句"这是一场自由对话"）')
  const first = el.innerHTML
  X.syncIntro()   // 同一场再调（幂等）
  assert.equal(el.innerHTML, first, '重复调用不会叠出第二份 / 不会改写文案')
  // 切到有 6 条消息的对话（替身里把那 6 条的 DOM 也摆上）：开场收起
  const msgs = getById('msgs')
  const a1 = makeEl(); a1.dataset.book = CONV_A.key; msgs.appendChild(a1)
  await X.switchFreeConversation(CONV_A.key)
  X.syncIntro()
  assert.equal(el.hidden, true, '已经有消息的对话不显示会话开场')
  // 切回空对话：它回来（此刻归属已换成 B）
  await X.switchFreeConversation(CONV_B.key)
  assert.equal(el.hidden, false, '切回空对话补回会话开场')
  assert.equal(el.dataset.book, CONV_B.key, '归属跟着上下文换')
})

test('切换对话：上下文 key 换掉、标题跟着换', async () => {
  const { X, getById } = loadSidebar({ convList: [CONV_A, CONV_B] })
  X.toggleFreeMode()
  await flush()
  await X.switchFreeConversation(CONV_B.key)
  const st = X.getState()
  assert.equal(st.freeKey, CONV_B.key, '当前对话已切换')
  assert.equal(X.effectiveBookBase(), CONV_B.key, '有效上下文跟着换（消息过滤/发送归属都按新 key）')
  assert.equal(X.freeConvTitle(CONV_B.key), '新对话', '无标题时显示新对话')
  assert.equal(getById('fc-title').textContent, '新对话')
})

test('切换对话 = 切 key：新对话的消息气泡与旧对话不共用 dataset.book', async () => {
  const { X, getById } = loadSidebar({ convList: [CONV_A, CONV_B] })
  X.toggleFreeMode()
  await flush()
  const msgs = getById('msgs')
  const mk = (book) => { const el = makeEl(); el.dataset.book = book; msgs.appendChild(el); return el }
  const a1 = mk(CONV_A.key)
  const a2 = mk(CONV_A.key)
  const b1 = mk(CONV_B.key)
  // 当前是 CONV_A：A 的两条可见、B 的隐藏
  X.applyBookFilter()
  assert.equal(a1.style.display, '', 'A 的消息可见')
  assert.equal(b1.style.display, 'none', 'B 的消息隐藏')
  // 切到 B：A 的气泡被摘下（不用等下一条消息就切干净），B 的显示
  await X.switchFreeConversation(CONV_B.key)
  assert.equal(a1.style.display, 'none', 'A 的气泡在另一场对话中隐藏')
  assert.equal(a2.style.display, 'none')
  assert.equal(msgs.children.includes(b1), true, 'B 的气泡保留')
  assert.equal(b1.style.display, '', 'B 的消息可见')
})

test('对话列表渲染：当前对话打「当前」标记，行内可重命名和删除', async () => {
  const { X, getById } = loadSidebar({ convList: [CONV_A, CONV_B] })
  X.toggleFreeMode()
  await flush()
  const list = getById('fcv-list')
  X.renderFreeConvList()
  assert.equal(list.children.length, 2, '两场对话两行')
  const html = list.children.map((c) => c.innerHTML).join('\n')
  assert.match(html, /哥萨克问题/)
  assert.match(html, /data-act="rename"/)
  assert.doesNotMatch(html, /data-act="archive"/)
  assert.match(html, /data-act="delete"/)
  assert.match(html, /当前/, '当前对话有「当前」标记')
})

test('QQ 专用对话在列表里不可删除：deletable:false → 不画删除按钮，普通对话照旧可删', async () => {
  const CONV_QQ = { key: '__coread_free_cccccccc__', title: 'QQ', messages: 3, createdAt: 100, updatedAt: 200, lastAt: 200, status: 'active', deletable: false }
  const { X, getById } = loadSidebar({ convList: [CONV_QQ, CONV_A] })
  X.toggleFreeMode()
  await flush()
  const list = getById('fcv-list')
  X.renderFreeConvList()
  const html = list.children.map((c) => c.innerHTML)
  const qqHtml = html.find((h) => h.includes('data-act="rename"') && h.includes('>QQ<'))
  const normalHtml = html.find((h) => h.includes('哥萨克问题'))
  assert.ok(qqHtml, 'QQ 这一行在列表里')
  assert.match(qqHtml, /data-act="rename"/, 'QQ 这一行仍可重命名')
  assert.doesNotMatch(qqHtml, /data-act="delete"/, 'QQ 这一行没有删除按钮')
  assert.match(normalHtml, /data-act="delete"/, '普通自由对话仍可删除')
})

test('删除最后一场普通对话要确认，删除后不自动新建', async () => {
  const { X, calls, getById } = loadSidebar({ convList: [CONV_A] })
  X.toggleFreeMode()
  await flush()
  const clickDelete = () => {
    const row = getById('fcv-list').children[0]
    row.dispatch('click', { target: { closest: () => ({ dataset: { act: 'delete' } }) }, stopPropagation() {} })
  }
  clickDelete()
  getById('confirm-cancel-btn').dispatch('click')
  await flush()
  assert.equal(calls.some(c => c.body?.action === 'delete'), false)
  assert.equal(X.getState().freeKey, CONV_A.key)
  clickDelete()
  getById('confirm-ok-btn').dispatch('click')
  await flush()
  assert.equal(calls.find(c => c.body?.action === 'delete')?.body.key, CONV_A.key)
  assert.equal(X.getState().freeConvs.length, 0)
  assert.equal(X.getState().freeKey, '')
  assert.equal(calls.some(c => c.body?.action === 'create'), false)
})

test('保留原文的自动整理走专用入口', async () => {
  const { X, calls } = loadSidebar({ convList: [CONV_A] })
  assert.equal(await X.consolidateIdleItem({ kind: 'free', key: CONV_A.key, lastAt: 200 }), true)
  const request = calls.find((c) => c.url.endsWith('/free-consolidate'))
  assert.deepEqual(request.body, { key: CONV_A.key, through: 200 })
  assert.equal(calls.some((c) => c.url.endsWith('/free-archive')), false)
})

test('无痕对话只在本侧栏创建和显示，问答走独立入口', async () => {
  const { X, calls, getById, storage } = loadSidebar({ convList: [CONV_A] })
  await X.toggleFreeMode()
  const input = getById('input')
  input.value = '普通对话草稿'
  const key = await X.createFreeConversation({ incognito: true })
  assert.match(key, /^__coread_free_incognito_/)
  assert.equal(input.value, '')
  assert.equal(X.getState().privateCount, 1)
  assert.equal(storage.freeConvKey, CONV_A.key)
  input.value = '无痕第一问'
  await X.submit()
  input.value = '无痕第二问'
  await X.submit()
  const requests = calls.filter((c) => c.url.endsWith('/free-incognito'))
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[1].body.messages.map((m) => m.content), ['无痕第一问', '无痕回答', '无痕第二问'])
  assert.equal(calls.some((c) => c.url.endsWith('/chat') || c.body?.action === 'create'), false)
  assert.equal(calls.some((c) => c.url.includes(key)), false)
  assert.doesNotMatch(JSON.stringify(storage), /无痕第一问|无痕回答/)
})

test('新建失败保留现有对话的草稿', async () => {
  const { X, getById } = loadSidebar({ convList: [CONV_A], createOk: false })
  await X.toggleFreeMode()
  getById('input').value = '草稿'
  assert.equal(await X.createFreeConversation(), null)
  assert.equal(getById('input').value, '草稿')
  assert.equal(X.effectiveBookBase(), CONV_A.key)
})
// ── 新建对话 ────────────────────────────────────────────────────────────────
test('新建对话成功后切换并清空草稿', async () => {
  const { X, calls, getById } = loadSidebar({ convList: [CONV_A, CONV_B] })
  X.toggleFreeMode()
  await flush()
  getById('input').value = '草稿'
  await X.createFreeConversation()
  assert.equal(getById('input').value, '')
  const created = calls.find((c) => c.method === 'POST' && c.body && c.body.action === 'create')
  assert.ok(created, 'create 请求已发出')
  assert.equal(X.getState().freeKey, '__coread_free_ffffffff__')
})

test('isFreeConvKey：只认自由对话 key（真实书 ID / 其它哨兵都不认）', () => {
  const { X } = loadSidebar({ convList: [] })
  assert.equal(X.isFreeConvKey('__coread_free_mode__'), true)
  assert.equal(X.isFreeConvKey('__coread_free_0123abcd__'), true)
  assert.equal(X.isFreeConvKey('ee442b83643425f356d563865'), false)
  assert.equal(X.isFreeConvKey('_common'), false)
  assert.equal(X.isFreeConvKey(''), false)
})

// ── 读书模式不得出现自由模式专属 UI（2026-11 用户反馈）──────────────────────
// 回归的是真实踩过的坑：对话条用 `#free-conv-bar { display: flex }` 定义，而 UA 的
// `[hidden] { display: none }` 优先级更低 —— 于是 JS 明明置了 hidden，读书模式下
// 这条自由模式的条子照样挂在消息区上方。本文件既有约定是"display 覆盖 hidden 的元素
// 必须补一条 [hidden] 强制规则"（见 sidebar.html 里 .gv-* 那段 AI-021 注释）。
function htmlSource() {
  return fs.readFileSync(HTML, 'utf8')
}
// 取某条选择器规则体（第一个匹配到的），用于断言它是否设了 display
// ── 本机程序没在运行：灯变灰（文字说明原因）+ 按发送时弹窗拦住 ────────────────
// 注：灯的"绿"需要 SSE 也连上，而测试里的 EventSourceStub 不会触发 onopen，
//     所以这里只断言"离线时变灰"，不断言在线时变绿。
test('本机程序没在运行时：灯变灰，提示文字直说"未运行"', async () => {
  const { getById } = loadSidebar({ convList: [], pingOk: false })
  await flush()
  assert.equal(getById('dot').style.background, '#ddd', '连接灯变灰')
  assert.equal(getById('dot').title, 'CoRead 本机服务未运行', '提示文字直接说明是哪种断连')
  assert.doesNotMatch(getById('dot').title, /重连/, '不能把"程序没运行"说成"正在重连"')
})

test('本机程序在运行时：灯的文字不说"未运行"', async () => {
  const { getById } = loadSidebar({ convList: [] })   // 默认 /ping 成功
  await flush()
  assert.doesNotMatch(getById('dot').title, /未运行/, '在线时不提"未运行"')
})

test('本机程序没在运行时按发送：不发出、弹出提示、原文留在输入框', async () => {
  const { X, getById, calls } = loadSidebar({ convList: [], pingOk: false })
  await flush()
  getById('input').value = '这句话应该发不出去'
  await X.submit()
  await flush()
  assert.equal(calls.filter((c) => c.url.endsWith('/chat')).length, 0, '没有发出任何消息')
  assert.equal(getById('confirm-overlay').classList.contains('on'), true, '弹出了提示框')
  assert.equal(getById('confirm-title').textContent, '无法发送', '弹窗标题')
  assert.match(getById('confirm-msg').textContent, /未运行/, '弹窗说明了原因')
  assert.equal(getById('confirm-cancel-btn').hidden, true, '只留确定按钮（不需要用户做选择）')
  assert.equal(getById('confirm-overlay').classList.contains('notice'), true, '走通知型排版（标题正文左对齐 + 紧凑绿色按钮）')
  assert.equal(getById('input').value, '这句话应该发不出去', '原文原样留在输入框')
})

// 回车发送被拦下时，弹窗不能被"同一次回车"关掉（2026-10 实机 bug）：
// 弹窗是被 keydown 打开的，而这一次 keydown 还会继续冒泡到 document —— 若监听是当场
// 挂上的，它会立刻命中 onKey → onOk → cleanup，弹窗开了又瞬间关掉，用户什么都看不见。
// 注：沙箱的 setTimeout 不执行回调，所以"延后注册"的那条监听在这里永远不会挂上；
//     本测试正是靠这一点工作的 —— 修好之后 document 上没有 keydown 处理器，弹窗留得住。
//     如果哪天改回当场注册，doc.dispatch 就会把它关掉，这条断言立刻失败。
test('回车发送被拦下时：弹窗不会被同一次回车立刻关掉', async () => {
  const { X, getById, doc, calls } = loadSidebar({ convList: [], pingOk: false })
  await flush()
  const input = getById('input')
  input.value = '回车发一句'
  const ev = { key: 'Enter', shiftKey: false, preventDefault() {} }
  input.dispatch('keydown', ev)   // 输入框的回车处理 → submit() → 弹窗打开
  await flush()
  doc.dispatch('keydown', ev)     // 同一次事件继续冒泡到 document
  assert.equal(calls.filter((c) => c.url.endsWith('/chat')).length, 0, '没有发出任何消息')
  assert.equal(getById('confirm-overlay').classList.contains('on'), true, '弹窗仍然开着（没被同一个回车关掉）')
})

function cssRuleBody(html, selector) {
  const esc2 = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = new RegExp('(?:^|[},])\\s*' + esc2 + '\\s*(?:,[^{}]*)?\\{([^}]*)\\}', 'm').exec(html)
  return m ? m[1] : ''
}

test('读书模式：对话条与「本次引用」窗体都不可见（CSS 层强制 hidden 生效）', () => {
  const html = htmlSource()
  // 对话条是 display:flex，必须自带 [hidden] 强制规则；同时确认它真的设了 display
  // （若哪天 display 去掉了，这条断言会失败并提醒可以删掉多余的强制规则）
  assert.match(cssRuleBody(html, '#free-conv-bar'), /display\s*:\s*flex/,
    '#free-conv-bar 仍是 display:flex')
  assert.match(html, /#free-conv-bar\[hidden\][^{]*\{\s*display:\s*none\s*!important/,
    '#free-conv-bar[hidden] 必须强制 display:none（否则读书模式下常显）')
  // 徽标 / 提示行也走 hidden，同款兜底
  assert.match(html, /#free-conv-bar \.fc-count\[hidden\]/, 'fc-count[hidden] 兜底规则在')
  assert.match(html, /#free-conv-bar \.fc-hint\[hidden\]/, 'fc-hint[hidden] 兜底规则在')
  // 「本次引用」窗体（也是自由模式专属）：不能设 display，否则 [hidden] 失效
  assert.doesNotMatch(cssRuleBody(html, '#free-refs'), /display\s*:/,
    '#free-refs 不得设 display（设了就必须补 [hidden] 强制规则）')
})

test('读书模式：对话框/开关切换后对话条保持隐藏，进自由模式才显示', async () => {
  const { X, getById } = loadSidebar({ convList: [CONV_A, CONV_B] })
  assert.equal(getById('free-conv-bar').hidden, true, '初始（读书模式）隐藏')
  X.toggleFreeMode()                       // 进自由
  assert.equal(getById('free-conv-bar').hidden, false, '进自由模式显示')
  X.toggleFreeMode()                       // 回读书
  assert.equal(getById('free-conv-bar').hidden, true, '退出后隐藏')
  await flush()
  assert.equal(getById('free-conv-bar').hidden, true, '退出后异步链也不会把它翻出来')
})

// ── 本机服务离线时的界面优先级 ──────────────────────────────────────────────
// 2026-12 用户实测：后台不在线时切到自由对话没有任何离线提示；开着阅读器标签页时
// 切过去侧栏直接跳进那本书的对话。连接提示必须压过内容（列表/对话/阅读器入口），
// 但不改上下文、不清草稿，服务恢复后回到原处。
test('本机服务离线时切到自由对话：连接提示优先显示，对话条与输入区让位', async () => {
  const { X, getById, calls } = loadSidebar({ convList: [CONV_A], rememberedKey: CONV_A.key, pingOk: false })
  X.toggleFreeMode()
  await flush()
  assert.equal(X.getState().freeMode, true, '自由模式状态照常切换，退出时能恢复')
  assert.equal(getById('nb-connection').hidden, false, '要显示「尚未连接 CoRead」')
  assert.equal(getById('no-book-view').hidden, true, '书单让位给连接提示')
  assert.equal(getById('msgs').style.display, 'none', '消息区让位')
  assert.equal(getById('footer').hidden, true, '输入区让位')
  assert.equal(getById('input').disabled, true, '输入框禁用')
  assert.equal(calls.some((c) => c.url.endsWith('/free-conversations')), false, '离线时不去拉对话清单')

  const html = fs.readFileSync(HTML, 'utf8')
  assert.equal((html.match(/id="nb-connection"/g) || []).length, 1, '连接提示只有一份')
  const panelAt = html.indexOf('<div id="nb-connection"')
  const viewAt = html.indexOf('<div id="no-book-view"')
  assert.ok(panelAt > -1 && panelAt < viewAt, '连接提示要挂在 body 下，不能再藏进 #no-book-view')
  // 读屏顺序和视觉都靠它：连接提示可见时，对话的附属区域（标题/返回/引用栏/对话条/浮窗）
  // 即便被迟到的异步重画成显示，也必须一起隐藏。
  const hideRule = /body:has\(> #nb-connection:not\(\[hidden\]\)\) :is\(([\s\S]*?)\)\s*\{[^}]*display:\s*none\s*!important/
  const m = hideRule.exec(html)
  assert.ok(m, '需要「连接提示可见 → 隐藏对话附属区域」的 CSS 规则')
  for (const id of ['#exit-conversation', '#manual-banner', '#free-conv-bar', '#ref-current', '#free-refs', '#jump-fab']) {
    assert.ok(m[1].includes(id), id + ' 应受离线隐藏规则约束')
  }
  assert.ok(!m[1].includes('#current-book'), '顶部那行标题（书名 / 自由模式 / 格言）不能藏，离线也要显示')
})

test('本机服务离线时阅读器报来一本书：仍停在连接提示，不跳进那本书的对话', async () => {
  const { ctx, getById } = loadSidebar({ convList: [CONV_A], pingOk: false })
  ctx.applyBookContext({ bookId: 'rd_0123456789abcdef', bookTitle: '离线测试书' }, 'test:reader-tab', { authoritative: true })
  await flush()
  assert.equal(ctx.effectiveBookBase(), 'rd_0123456789abcdef', '上下文照实记下，供恢复后接着用')
  assert.equal(getById('nb-connection').hidden, false, '连接提示仍在')
  assert.equal(getById('no-book-view').hidden, true, '书单不露出来')
  assert.equal(getById('msgs').style.display, 'none', '对话内容不露出来')
  assert.equal(getById('footer').hidden, true, '输入区不露出来')
  assert.match(getById('current-book').innerHTML, /离线测试书/, '顶部仍显示书名那行字，只是对话内容不露出来')
})

test('本机服务恢复后：补拉自由对话清单，连接提示收起，对话条与输入区回来', async () => {
  const { X, ctx, getById, calls } = loadSidebar({ convList: [CONV_A, CONV_B], rememberedKey: CONV_A.key, pingOk: false })
  X.toggleFreeMode()
  await flush()
  assert.equal(getById('nb-connection').hidden, false, '离线时显示连接提示')
  const before = calls.filter((c) => c.url.endsWith('/free-conversations')).length
  ctx.setBackendAlive(true)
  await flush(12)
  assert.equal(getById('nb-connection').hidden, true, '恢复后连接提示收起')
  assert.equal(X.getState().freeMode, true, '仍在自由模式')
  assert.equal(X.getState().freeKey, CONV_A.key, '当前对话保留')
  assert.equal(getById('msgs').style.display, '', '消息区回来')
  assert.equal(getById('footer').hidden, false, '输入区回来')
  assert.equal(getById('input').disabled, false, '输入框可用')
  assert.ok(calls.filter((c) => c.url.endsWith('/free-conversations')).length > before, '恢复后补拉自由对话清单')
  assert.equal(getById('fc-title').textContent, CONV_A.title, '对话标题已重画')
})

test('首轮连接检查还没返回：先显示连接提示，不留空白；很矮的侧栏也不把提示挤出画面', () => {
  const { X, getById } = loadSidebar({ convList: [CONV_A], pingOk: false })
  X.setBackendRaw(null)
  X.renderNoBookView()
  assert.equal(getById('nb-connection').hidden, false, '检查中也要有内容')
  assert.equal(getById('no-book-view').hidden, true, '书单让位')
  assert.equal(getById('msgs').style.display, 'none', '消息区让位')
  assert.equal(getById('footer').hidden, true, '输入区让位')

  const html = fs.readFileSync(HTML, 'utf8')
  const rule = /#nb-connection \{([^}]*)\}/.exec(html)
  assert.ok(rule, '#nb-connection 的样式规则在')
  assert.match(rule[1], /min-height:\s*0/, '可收缩到可视区高度，不能按内容撑出画面')
  assert.match(rule[1], /overflow-y:\s*auto/, '放不下时能滚动看完整')
  assert.match(rule[1], /justify-content:\s*safe center/, '放得下才垂直居中，放不下退成顶部对齐')
})

// ── 闲置整理：提醒要指名到会话，清单要写清还剩几天 ─────────────────────────
test('闲置提醒：标题指名到具体会话，行里写明还剩几天自动整理', async () => {
  const now = Date.now()
  const day = 24 * 60 * 60 * 1000
  const reading = { kind: 'reading', key: 'book123456789012', title: '置身事内', lastAt: now - 9 * day, rounds: 4 }
  const fresh = { kind: 'free', key: CONV_B.key, title: '刚聊过', lastAt: now - 2 * day, messages: 3 }
  const { X, getById } = loadSidebar({ idleItems: [reading, fresh] })
  await X.refreshIdleReminders()
  assert.match(getById('idle-title').textContent, /《置身事内》的讨论/, '标题直接点名是哪一场')
  const html = getById('idle-list').innerHTML
  assert.match(html, /《置身事内》的讨论/, '行里也有会话标题')
  assert.match(html, /还剩 5 天自动整理/, '写清还剩几天到 14 天自动整理')
  assert.doesNotMatch(html, /刚聊过/, '还没满 7 天的不跟到期提醒一起弹')
  assert.equal(X.getState().idleOverlayMode, 'due')
})

test('手动清单：自由对话和读书讨论都列出，各自标明还剩几天', async () => {
  const now = Date.now()
  const day = 24 * 60 * 60 * 1000
  const freeOld = { kind: 'free', key: '__coread_free_cccccccc__', title: '聊找工作', lastAt: now - 10 * day, messages: 4 }
  const reading = { kind: 'reading', key: 'book123456789012', title: '置身事内', lastAt: now - 3 * day, rounds: 4 }
  const { X, getById } = loadSidebar({ idleItems: [freeOld, reading] })
  await X.refreshIdleReminders()
  X.openIdleOverlay('manual')
  const html = getById('idle-list').innerHTML
  assert.match(html, /聊找工作/)
  assert.match(html, /自由对话 · 已 10 天没继续 · 已提醒，还剩 4 天自动整理/)
  assert.match(html, /《置身事内》的讨论/)
  assert.match(html, /读书讨论 · 已 3 天没继续 · 4 天后提醒，还剩 11 天自动整理/)
  assert.equal(getById('idle-title').textContent, '还没收口的对话（2 场）')
  assert.equal(X.getState().idleShown.length, 2)
})

test('正在聊的当前自由对话：即使满 14 天也不自动整理，手动清单里标出不会自动整理', async () => {
  const now = Date.now()
  const day = 24 * 60 * 60 * 1000
  const current = { kind: 'free', key: CONV_A.key, title: '当前对话', lastAt: now - 15 * day, messages: 2 }
  const { X, getById, calls } = loadSidebar({ convList: [CONV_A], rememberedKey: CONV_A.key, idleItems: [current] })
  await X.toggleFreeMode()
  await X.refreshIdleReminders()
  assert.equal(calls.some((c) => c.url.endsWith('/free-consolidate')), false, '不自动整理' + '当前对话')
  X.openIdleOverlay('manual')
  assert.match(getById('idle-list').innerHTML, /正在聊，不自动整理/)
})

test('手动整理自由对话：请求带 manual；自动整理不带', async () => {
  const { X, calls } = loadSidebar()
  await X.consolidateIdleItem({ kind: 'free', key: CONV_A.key, lastAt: 200 }, { manual: true })
  let req = calls.filter((c) => c.url.endsWith('/free-consolidate')).at(-1)
  assert.deepEqual(req.body, { key: CONV_A.key, through: 200, manual: true })
  await X.consolidateIdleItem({ kind: 'free', key: CONV_A.key, lastAt: 200 })
  req = calls.filter((c) => c.url.endsWith('/free-consolidate')).at(-1)
  assert.deepEqual(req.body, { key: CONV_A.key, through: 200 })
})
