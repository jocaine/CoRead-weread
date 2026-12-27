import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

// 当前引用必须按书隔离（2026-12 用户实报）：导入新书自动打开后，
// 「当前引用」卡片上显示的却是另一本书的引用。
// 这里锁住三条写入路径都不许跨书选中：历史回放兜底、设为引用事件、存储恢复；
// 以及渲染层最后一道兜底。
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const HTML = path.join(__dirname, '..', '..', 'extension', 'sidebar.html')
const JS = path.join(__dirname, '..', '..', 'extension', 'sidebar.js')

function makeEl(id = '') {
  return {
    id, children: [], dataset: {}, style: {}, _html: '', _h: {}, _attrs: {},
    classList: { _s: new Set(), add(c) { this._s.add(c) }, remove(c) { this._s.delete(c) }, toggle(c, on) { if (on === undefined ? !this._s.has(c) : on) this._s.add(c); else this._s.delete(c) }, contains(c) { return this._s.has(c) } },
    hidden: false, disabled: false, checked: false, value: '', textContent: '', title: '', placeholder: '',
    scrollTop: 0, scrollHeight: 0, isComposing: false, labels: [], selectedOptions: [], options: [], className: '',
    before() {}, dispatchEvent() {}, focus() {},
    get innerHTML() { return this._html },
    set innerHTML(v) { this._html = String(v); this.children = [] },
    addEventListener(t, fn) { (this._h[t] = this._h[t] || []).push(fn) },
    removeEventListener(t, fn) { this._h[t] = (this._h[t] || []).filter(f => f !== fn) },
    dispatch(t, ev) { for (const f of (this._h[t] || []).slice()) f(ev) },
    appendChild(c) { this.children.push(c); c.parent = this; return c },
    append(...cs) { for (const c of cs) this.appendChild(c) },
    removeChild(c) { this.children = this.children.filter(x => x !== c); return c },
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this) },
    replaceChildren() { this.children = [] },
    querySelector() { return makeEl() }, querySelectorAll() { return [] },
    setAttribute(k, v) { this._attrs[k] = String(v) }, getAttribute(k) { return this._attrs[k] ?? null },
    select() {}, setSelectionRange() {},
    getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 100 } },
    closest() { return null }, contains() { return false },
  }
}
const json = (value, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => value })
const flush = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)) }

const OLD_BOOK = 'rd_' + 'a'.repeat(32)
const NEW_BOOK = 'rd_' + 'b'.repeat(32)
const OLD_TEXT = '这是上一本书里的引用'

function loadSidebar({ storage = {}, history = [], historyGate = null, manualBook = null } = {}) {
  const html = fs.readFileSync(HTML, 'utf8')
  const ids = new Set([...html.matchAll(/id="([A-Za-z0-9_-]+)"/g)].map(m => m[1]))
  const cache = new Map()
  const hiddenInHtml = id => {
    const m = new RegExp('<(\\w+)([^>]*\\bid="' + id + '"[^>]*)>').exec(html)
    return !!(m && /(^|\s)hidden(\s|=|$)/.test(m[2]))
  }
  const getById = id => {
    if (!ids.has(id)) return null
    if (!cache.has(id)) { const el = makeEl(id); el.hidden = hiddenInHtml(id); cache.set(id, el) }
    return cache.get(id)
  }
  const doc = {
    body: makeEl('body'), getElementById: getById, createElement: () => makeEl(),
    querySelector: () => makeEl(), querySelectorAll: () => [], _h: {},
    addEventListener(t, fn) { (this._h[t] = this._h[t] || []).push(fn) },
    removeEventListener() {}, dispatch(t, ev) { for (const f of (this._h[t] || []).slice()) f(ev) },
  }
  const store = { ...storage }
  if (manualBook) store.manualBook = manualBook
  const fetchStub = async (url, init) => {
    const u = String(url)
    if (u.includes('/history')) {
      if (historyGate) await historyGate
      return json(history)
    }
    if (u.includes('/ping')) return json({ ok: true })
    if (u.includes('/api-config')) return json({ configured: true })
    if (u.includes('/books')) return json({ books: [] })
    if (u.includes('/annotations')) return json([])
    if (u.endsWith('/stack-hits')) return json({ hits: [] })
    if (u.endsWith('/graph')) return json({ nodes: [], edges: [] })
    if (u.includes('/free-conversations')) return json({ active: [], archived: [] })
    return json({})
  }
  const windowStub = {
    addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }),
    CoReadVideoUrl: { xhsId: () => null, isVideoUrl: () => false, douyinId: () => '', douyinKind: () => '', biliArticle: () => null },
  }
  const ctx = {
    document: doc, window: windowStub, fetch: fetchStub, EventSource: class { close() {} }, AbortController, URL, URLSearchParams,
    chrome: {
      storage: {
        local: {
          get: async keys => { const o = {}; for (const k of (Array.isArray(keys) ? keys : [keys])) if (k in store) o[k] = store[k]; return o },
          set: async o => { Object.assign(store, o) }, remove: async k => { delete store[k] },
        },
        onChanged: { addListener() {} },
      },
      tabs: { query: async () => [], sendMessage: async () => null, onActivated: { addListener() {} }, onUpdated: { addListener() {} }, onRemoved: { addListener() {} } },
      runtime: { sendMessage: async () => ({ ok: true, notReader: true }), onMessage: { addListener() {} }, getURL: p => 'chrome-extension://test/' + p, id: 'test' },
    },
    console: { log() {}, warn() {}, error() {} }, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    MutationObserver: class { observe() {} disconnect() {} }, crypto: globalThis.crypto,
    location: { href: 'chrome-extension://test/sidebar.html' }, navigator: { userAgent: 'node' }, CoReadGraphView: undefined,
  }
  ctx.globalThis = ctx; ctx.self = ctx
  const expose = [
    ';globalThis.__X = {',
    '  applyReaderBookFromSnapshot, applySetRef, renderCurrentRef, loadHistory,',
    '  setSelected(a) { selectedAnn = a },',
    '  state: () => ({',
    '    book: effectiveBookBase(),',
    '    selected: selectedAnn ? { bookId: selectedAnn.bookId, text: selectedAnn.selectedText } : null,',
    '    recents: RECENT_ANNS.map(a => ({ bookId: a.bookId, text: a.selectedText })),',
    '    cardEmpty: !!document.getElementById("ref-current") && document.getElementById("ref-current").classList.contains("empty"),',
    '  }),',
    '};',
  ].join('\n')
  vm.createContext(ctx)
  vm.runInContext(fs.readFileSync(JS, 'utf8') + expose, ctx, { filename: 'sidebar.js' })
  return { X: ctx.__X, store, getById }
}

const OLD_ANN = {
  role: 'annotation', content: '《旧书》', selectedText: OLD_TEXT, bookId: OLD_BOOK, bookTitle: '旧书',
  chapter: '', chapterUid: '', chapterUidInt: 0, bookmarkRange: '', bookmarkId: '', sourceUrl: '', _ts: 1798370000000,
}

test('历史回放兜底只选当前书：刚打开新书时，不会把上一本书的引用自动选成当前引用', async () => {
  let releaseHistory
  const historyGate = new Promise(resolve => { releaseHistory = resolve })
  const app = loadSidebar({ history: [OLD_ANN], historyGate })
  await flush()
  // 新书打开（阅读器推送）发生在历史回放还没结束的窗口里
  app.X.applyReaderBookFromSnapshot({ book: { bookId: NEW_BOOK, bookTitle: '新书' } })
  releaseHistory()
  await flush(30)
  const s = app.X.state()
  assert.equal(s.book, NEW_BOOK)
  assert.equal(s.selected, null, '新书没有自己的引用时，当前引用必须是空的')
  assert.ok(s.recents.some(a => a.bookId === OLD_BOOK), '上一本书的引用仍留在引用列表里')
})

test('设为引用事件不跨书：另一本书的引用进来时，不清掉当前书已有的当前引用', async () => {
  const app = loadSidebar({ history: [] })
  await flush(30)
  app.X.applyReaderBookFromSnapshot({ book: { bookId: NEW_BOOK, bookTitle: '新书' } })
  await flush()
  app.X.applySetRef({ bookId: OLD_BOOK, bookTitle: '旧书', selectedText: OLD_TEXT, chapter: '' })
  assert.equal(app.X.state().selected, null, '当前书还没选引用时，旧书的引用不许被自动选中')
  app.X.applySetRef({ bookId: NEW_BOOK, bookTitle: '新书', selectedText: '新书里的引用', chapter: '' })
  assert.equal(app.X.state().selected?.text, '新书里的引用')
  app.X.applySetRef({ bookId: OLD_BOOK, bookTitle: '旧书', selectedText: '旧书的另一条引用', chapter: '' })
  assert.equal(app.X.state().selected?.text, '新书里的引用', '旧书事件不能把当前书的当前引用清空')
})

test('存储恢复的选中引用属于别的书时，不挂到当前书上', async () => {
  const oldRef = { bookId: OLD_BOOK, bookTitle: '旧书', selectedText: OLD_TEXT, chapter: '', refNum: 1 }
  const app = loadSidebar({
    storage: { refs: [oldRef], refNumCounter: 1, selectedRef: oldRef },
    manualBook: { base: NEW_BOOK, bookTitle: '新书' },
    history: [OLD_ANN],
  })
  await flush(30)
  assert.equal(app.X.state().book, NEW_BOOK)
  assert.equal(app.X.state().selected, null, '新书不继承旧书的 selectedRef')
})

test('渲染兜底：残留的别书选中引用不会显示在当前书里', async () => {
  const app = loadSidebar({ history: [OLD_ANN] })
  await flush(30)
  app.X.applyReaderBookFromSnapshot({ book: { bookId: NEW_BOOK, bookTitle: '新书' } })
  await flush()
  app.X.setSelected(OLD_ANN)
  app.X.renderCurrentRef()
  const s = app.X.state()
  assert.equal(s.selected, null, '渲染时发现不属于当前书 → 清掉，不显示')
  assert.equal(s.cardEmpty, true, '卡片回到空态')
})

test('首次启动仍会选中当前书自己的最新标注', async () => {
  const newAnn = { ...OLD_ANN, selectedText: '新书自己的引用', bookId: NEW_BOOK, bookTitle: '新书' }
  const app = loadSidebar({ manualBook: { base: NEW_BOOK, bookTitle: '新书' }, history: [OLD_ANN, newAnn] })
  await flush(30)
  assert.equal(app.X.state().selected?.text, '新书自己的引用')
})
