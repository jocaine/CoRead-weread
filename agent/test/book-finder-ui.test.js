import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

// 找书界面（2026-12 用户定调）：只保留苦瓜书盘 + Z-Library；苹果式克制 + 统一的卡片列表交互。
// 初始空态有短指引；结果全部是同一级卡片、各自带操作按钮；搜索框带清除按钮。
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

function loadSidebar({ fetchImpl, sendMessage, cookies } = {}) {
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
  const fetchStub = fetchImpl || (async url => {
    const u = String(url)
    if (u.endsWith('/ping')) return json({ ok: true, bookFinderVersion: 3 })
    if (u.includes('/books')) return json({ books: [] })
    if (u.includes('/api-config')) return json({ configured: true })
    if (u.includes('/free-conversations')) return json({ active: [], archived: [] })
    return json({})
  })
  const windowStub = {
    addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }),
    CoReadVideoUrl: { xhsId: () => null, isVideoUrl: () => false, douyinId: () => '', douyinKind: () => '', biliArticle: () => null },
  }
  const ctx = {
    document: doc, window: windowStub, fetch: fetchStub, EventSource: class { close() {} }, AbortController, URL, URLSearchParams,
    chrome: {
      cookies: cookies || { getAll: async () => [] },
      storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} }, onChanged: { addListener() {} } },
      tabs: { query: async () => [], sendMessage: async () => null, onActivated: { addListener() {} }, onUpdated: { addListener() {} } },
      runtime: { sendMessage: sendMessage || (async () => ({ ok: true, notReader: true })), onMessage: { addListener() {} }, getURL: p => 'chrome-extension://test/' + p, id: 'test' },
    },
    console: { log() {}, warn() {}, error() {} }, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    MutationObserver: class { observe() {} disconnect() {} },
    location: { href: 'chrome-extension://test/sidebar.html' }, navigator: { userAgent: 'node' }, CoReadGraphView: undefined,
  }
  ctx.globalThis = ctx
  ctx.self = ctx
  const expose = [
    ';globalThis.__X = {',
    '  setAlive(v) { _backendAlive = v },',
    '  setSupported(v) { _bookFinderSupported = v },',
    '  openBookFinder, closeBookFinder, searchBookFinder, renderNoBookView,',
    '  importBookFinderBook, goBookFinderPage,',
    '  getState: () => ({ open: _bookFinderOpen, status: _bookFinderStatus, data: _bookFinderData, importingId: _bookFinderImportingId, importMessage: _bookFinderImportMessage, pool: _bookFinderPool.length, nextCursor: _bookFinderNextCursor, batches: _bookFinderBatches.length, page: _bookFinderPage, pageLoading: _bookFinderPageLoading, pageError: _bookFinderPageError }),',
    '};',
  ].join('\n')
  vm.createContext(ctx)
  vm.runInContext(fs.readFileSync(JS, 'utf8') + expose, ctx, { filename: 'sidebar.js' })
  return { X: ctx.__X, getById }
}

const BOOKS = [
  {
    id: 'kgbook:513', source: 'kgbook', sourceLabel: '苦瓜书盘', title: '三体', author: '刘慈欣',
    formats: ['EPUB', 'MOBI'], size: '2.1MB',
    downloads: [{ url: 'https://kgbook.com/e/DownSys/GetDown?classid=5&id=513&pathid=2', label: '下载 EPUB' }],
    pageUrl: 'https://kgbook.com/kehuanxuanhuan/513.html', importable: true,
  },
  {
    id: 'zlib:TOKEN1', source: 'zlib', sourceLabel: 'Z-Library', title: '三体全集', author: '刘慈欣',
    formats: ['PDF'], size: '8.5MB',
    downloads: [{ url: 'https://zh.fuckanthropic.ru/dl/TOKEN1', label: '下载 PDF' }],
    pageUrl: 'https://zh.fuckanthropic.ru/book/abc/x.html', importable: true,
  },
  {
    id: 'zlib:AZW3', source: 'zlib', sourceLabel: 'Z-Library', title: '三体（AZW3）', author: '刘慈欣',
    formats: ['AZW3'], size: '3.2MB',
    downloads: [{ url: 'https://zh.fuckanthropic.ru/dl/AZW3', label: '下载 AZW3' }],
    pageUrl: 'https://zh.fuckanthropic.ru/book/azw3/x.html', importable: false,
  },
]

test('找书面板保持极简：只有导航、搜索框（带清除按钮）、结果；没有说明文字/书源管理/外链购买', () => {
  const html = fs.readFileSync(HTML, 'utf8')
  assert.match(html, /id="book-finder" hidden/)
  assert.match(html, /id="bf-title"[^>]*>找书<\/h2>/)
  assert.match(html, /id="bf-form"[^>]*role="search"/)
  assert.match(html, /id="bf-query"[^>]*placeholder="书名或作者"/)
  assert.match(html, /id="bf-clear"[^>]*hidden/)
  assert.match(html, /id="bf-search-go">搜索<\/button>/)
  assert.match(html, /id="bf-results"[^>]*role="region"/)
  for (const forbidden of ['bf-sub', 'bf-search-note', 'bf-sources-toggle', 'bf-sources-editor', 'bf-scope', 'bf-legal', '自定义书源', '正版借阅', '内置书源']) {
    assert.ok(!html.includes(forbidden), '不应再有：' + forbidden)
  }
})

test('打开找书：初始空态给图标 + 一句短指引，不再是空白一片；关闭后回到书籍页', async () => {
  const app = loadSidebar()
  app.X.setAlive(true); app.X.setSupported(true)
  await app.X.openBookFinder()
  assert.equal(app.X.getState().open, true)
  assert.equal(app.getById('book-finder').hidden, false)
  assert.equal(app.getById('no-book-view').hidden, true)
  const initial = app.getById('bf-results').innerHTML
  assert.ok(initial.includes('<svg'), '空态有图标')
  assert.match(initial, /<strong>找一本中文书<\/strong>/)
  assert.match(initial, /输入书名或作者，搜索苦瓜书盘和 Z-Library/)
  assert.equal(app.getById('bf-clear').hidden, true)
  app.X.closeBookFinder()
  assert.equal(app.X.getState().open, false)
  assert.equal(app.getById('book-finder').hidden, true)
  assert.equal(app.getById('no-book-view').hidden, false)
})

test('搜索结果：统一卡片列表，每张卡自带操作按钮；不再有主卡片被替换/来源说明/购买外链', async () => {
  const calls = []
  const app = loadSidebar({ fetchImpl: async (url, init) => {
    const u = String(url)
    if (u.endsWith('/book-finder/search')) {
      calls.push({ url: u, body: JSON.parse(init.body) })
      return json({
        ok: true, source: 'multi', query: '三体', total: 3,
        sources: [{ id: 'kgbook', label: '苦瓜书盘', ok: true, count: 1 }, { id: 'zlib', label: 'Z-Library', ok: true, count: 2 }],
        books: BOOKS,
      })
    }
    return json({})
  } })
  app.X.setSupported(true)
  app.getById('bf-query').value = '  三体  '
  await app.X.searchBookFinder()
  assert.deepEqual(calls[0].body, { query: '三体', limit: 20 })
  assert.equal(app.X.getState().status, 'done')
  const out = app.getById('bf-results').innerHTML
  assert.match(out, /<p class="bf-count" role="status">3 本<\/p>/)
  assert.equal((out.match(/<article class="bf-card" role="listitem">/g) || []).length, 3, '三本书都是同级卡片')
  assert.match(out, /<h3 class="bf-title">三体<\/h3>/)
  assert.match(out, /<h3 class="bf-title">三体全集<\/h3>/)
  assert.match(out, /<h3 class="bf-title">三体（AZW3）<\/h3>/)
  assert.match(out, /苦瓜书盘 · 刘慈欣/)
  assert.match(out, /Z-Library · 刘慈欣/)
  assert.match(out, /EPUB、MOBI · 文件 2\.1MB/)
  assert.match(out, /PDF · 文件 8\.5MB/)
  assert.match(out, /AZW3 · 文件 3\.2MB/)
  // 可导入的书：一个主按钮（错开各自的 id）+ 原页面次要入口，不再重复给下载链接
  assert.match(out, /data-bf-import="kgbook:513"[^>]*>.*?直接导入阅读器/)
  assert.match(out, /data-bf-import="zlib:TOKEN1"[^>]*>.*?直接导入阅读器/)
  assert.match(out, /href="https:\/\/kgbook\.com\/kehuanxuanhuan\/513\.html"[^>]*>.*?原页面/)
  assert.match(out, /href="https:\/\/zh\.fuckanthropic\.ru\/book\/abc\/x\.html"[^>]*>.*?原页面/)
  assert.ok(!out.includes('DownSys/GetDown'), '可导入的书不再重复列下载外链')
  assert.ok(!out.includes('href="https://zh.fuckanthropic.ru/dl/TOKEN1"'), '可导入的书不再重复列下载外链')
  // 不可导入的书（AZW3）：给外部下载按钮，没有导入按钮
  assert.match(out, /href="https:\/\/zh\.fuckanthropic\.ru\/dl\/AZW3"[^>]*>.*?下载 AZW3/)
  assert.ok(!out.includes('data-bf-import="zlib:AZW3"'))
  assert.ok(!out.includes('data-bf-pick'), '旧的「点列表换主卡片」交互已移除')
  for (const forbidden of ['来源：', '找到 ', '最匹配', '其他相关结果', '正版借阅', '打开书格', '打开古腾堡']) {
    assert.ok(!out.includes(forbidden), '不应再出现：' + forbidden)
  }
})

test('搜索框清除按钮：有字时出现，点击后清空输入并回到初始空态', async () => {
  const app = loadSidebar({ fetchImpl: async url => {
    if (String(url).endsWith('/book-finder/search')) return json({ ok: true, source: 'multi', query: '三体', total: 1, books: [BOOKS[0]] })
    return json({})
  } })
  app.X.setSupported(true)
  app.X.setAlive(true)
  await app.X.openBookFinder()
  const input = app.getById('bf-query')
  const clear = app.getById('bf-clear')
  assert.equal(clear.hidden, true)
  input.value = '三体'
  input.dispatch('input', {})
  assert.equal(clear.hidden, false)
  await app.X.searchBookFinder()
  assert.match(app.getById('bf-results').innerHTML, /<h3 class="bf-title">三体<\/h3>/)
  clear.dispatch('click', {})
  assert.equal(input.value, '')
  assert.equal(clear.hidden, true)
  assert.equal(app.X.getState().status, 'idle')
  assert.match(app.getById('bf-results').innerHTML, /<strong>找一本中文书<\/strong>/)
})

const makeBooks = (prefix, count) => Array.from({ length: count }, (_, i) => ({
  ...BOOKS[i % BOOKS.length],
  id: prefix + ':' + i,
  title: prefix + ' 第' + (i + 1) + '本',
}))

test('分页：界面每页固定放 10 本，只显示当前页；翻页替换整页、失败可重试、回看走缓存', async () => {
  const batch1 = makeBooks('甲', 25)
  const batch2 = makeBooks('乙', 12)
  const requests = []
  let mode = 'ok'
  const app = loadSidebar({ fetchImpl: async (url, init) => {
    if (String(url).endsWith('/book-finder/search')) {
      const body = JSON.parse(init.body)
      requests.push(body)
      if (!body.cursor) return json({ ok: true, query: '三体', books: batch1, nextCursor: 'cur-1', totalPages: 3 })
      if (body.cursor === 'cur-1') {
        if (mode === 'fail') return json({ ok: false, error: '第 3 页加载失败。' }, 502)
        return json({ ok: true, query: '三体', books: batch2, nextCursor: '', totalPages: 3 })
      }
    }
    return json({})
  } })
  app.X.setSupported(true); app.getById('bf-query').value = '三体'
  await app.X.searchBookFinder()
  assert.deepEqual(requests[0], { query: '三体', limit: 20 })
  let html = app.getById('bf-results').innerHTML
  assert.ok(html.includes('第 1 页 · 本页 10 本'), '第一页只放 10 本')
  assert.equal((html.match(/<article class="bf-card"/g) || []).length, 10)
  assert.ok(html.includes('甲 第10本'))
  assert.ok(!html.includes('甲 第11本'), '第 11 本不堆在第一页')
  assert.ok(html.includes('data-bf-page="1"') && html.includes('data-bf-page="2"') && html.includes('data-bf-page="3"') && html.includes('data-bf-page="4"'))
  assert.ok(!html.includes('data-bf-page="5"'), '25 本 + 还有下一批 → 先给 4 个页码')
  assert.match(html, /data-bf-page="1" aria-current="page"/)
  assert.match(html, /id="bf-page-prev"[^>]* disabled/)
  assert.match(html, /id="bf-page-next"/)
  assert.ok(!html.includes('加载更多'), '不再有加载更多追加列表')
  assert.equal(app.X.getState().page, 1)
  assert.equal(app.X.getState().pool, 25)

  // 第 2 页就在已取回的 25 本里：不再请求后端
  assert.equal(await app.X.goBookFinderPage(2), true)
  assert.equal(requests.length, 1)
  html = app.getById('bf-results').innerHTML
  assert.ok(html.includes('第 2 页 · 本页 10 本'))
  assert.ok(html.includes('甲 第11本') && html.includes('甲 第20本'))
  assert.ok(!html.includes('甲 第1本') && !html.includes('甲 第21本'))
  assert.match(html, /data-bf-page="2" aria-current="page"/)
  assert.equal(app.X.getState().page, 2)

  // 第 3 页需要第 30 本，不够 10 本 → 先取下一批；失败时留在第 2 页
  mode = 'fail'
  assert.equal(await app.X.goBookFinderPage(3), false)
  assert.deepEqual(requests[1], { query: '三体', limit: 20, cursor: 'cur-1' })
  html = app.getById('bf-results').innerHTML
  assert.match(html, /class="bf-page-error" role="alert">第 3 页加载失败。/)
  assert.ok(html.includes('第 2 页 · 本页 10 本'), '失败后仍留在第 2 页')
  assert.match(html, /data-bf-page="3"/, '第 3 页按钮还在，可以再点')
  assert.equal(app.X.getState().page, 2)

  mode = 'ok'
  assert.equal(await app.X.goBookFinderPage(3), true)
  assert.deepEqual(requests[2], { query: '三体', limit: 20, cursor: 'cur-1' })
  html = app.getById('bf-results').innerHTML
  assert.ok(html.includes('第 3 页 · 本页 10 本'), '补取后第 3 页仍是满 10 本')
  assert.equal((html.match(/<article class="bf-card"/g) || []).length, 10)
  assert.ok(html.includes('甲 第21本') && html.includes('乙 第5本'))
  assert.ok(!html.includes('乙 第6本'))
  assert.match(html, /data-bf-page="3" aria-current="page"/)
  assert.equal(app.X.getState().page, 3)
  assert.equal(app.X.getState().pool, 37)

  // 回看第 1 页不请求
  const before = requests.length
  assert.equal(await app.X.goBookFinderPage(1), true)
  assert.equal(requests.length, before)
  html = app.getById('bf-results').innerHTML
  assert.ok(html.includes('第 1 页 · 本页 10 本'))
  assert.equal(app.X.getState().page, 1)

  // 最后一页不足 10 本，不给下一页按钮
  assert.equal(await app.X.goBookFinderPage(4), true)
  html = app.getById('bf-results').innerHTML
  assert.ok(html.includes('第 4 页 · 本页 7 本'), '最后剩 7 本就放 7 本')
  assert.equal((html.match(/<article class="bf-card"/g) || []).length, 7)
  assert.match(html, /id="bf-page-next"[^>]* disabled/)
  assert.equal(app.X.getState().page, 4)
})

test('分页：从第 1 页直接点第 3 页会按 10 本/页补齐并只停留在第 3 页', async () => {
  const batch1 = makeBooks('甲', 25)
  const batch2 = makeBooks('乙', 12)
  const requests = []
  const app = loadSidebar({ fetchImpl: async (url, init) => {
    if (String(url).endsWith('/book-finder/search')) {
      const body = JSON.parse(init.body)
      requests.push(body)
      if (!body.cursor) return json({ ok: true, query: '三体', books: batch1, nextCursor: 'cur-1', totalPages: 3 })
      if (body.cursor === 'cur-1') return json({ ok: true, query: '三体', books: batch2, nextCursor: '', totalPages: 3 })
    }
    return json({})
  } })
  app.X.setSupported(true); app.getById('bf-query').value = '三体'
  await app.X.searchBookFinder()
  assert.equal(await app.X.goBookFinderPage(3), true)
  assert.deepEqual(requests.map(body => body.cursor || ''), ['', 'cur-1'])
  const html = app.getById('bf-results').innerHTML
  assert.ok(html.includes('第 3 页 · 本页 10 本'))
  assert.equal((html.match(/<article class="bf-card"/g) || []).length, 10)
  assert.ok(html.includes('甲 第21本') && html.includes('乙 第5本'))
  assert.ok(!html.includes('甲 第20本'), '中间页结果不堆在最终页上')
  assert.equal(app.X.getState().page, 3)
})
test('空结果：显示搜了什么 + 一句换词提示；失败：给原因与「再试一次」', async () => {
  const empty = loadSidebar({ fetchImpl: async url => String(url).endsWith('/book-finder/search') ? json({ ok: true, source: 'multi', query: '没有这本', total: 0, books: [] }) : json({}) })
  empty.X.setSupported(true); empty.getById('bf-query').value = '没有这本'
  await empty.X.searchBookFinder()
  const emptyHtml = empty.getById('bf-results').innerHTML
  assert.match(emptyHtml, /<strong>没有找到“没有这本”<\/strong>/)
  assert.match(emptyHtml, /换本书名或作者试试/)
  assert.ok(!emptyHtml.includes('正版借阅'))

  const broken = loadSidebar({ fetchImpl: async url => {
    if (String(url).endsWith('/book-finder/search')) return json({ ok: false, error: '两个书源都没有响应，请稍后再试。' }, 502)
    return json({})
  } })
  broken.X.setSupported(true); broken.getById('bf-query').value = '三体'
  await broken.X.searchBookFinder()
  const failed = broken.getById('bf-results').innerHTML
  assert.match(failed, /这次没有搜成/)
  assert.match(failed, /两个书源都没有响应/)
  assert.match(failed, /id="bf-retry">再试一次/)
})

test('网页标题会转义', async () => {
  const evil = '三体 <img src=x onerror=alert(1)>'
  const app = loadSidebar({ fetchImpl: async url => {
    if (String(url).endsWith('/book-finder/search')) return json({ ok: true, source: 'multi', query: '三体', total: 1, books: [{ ...BOOKS[0], title: evil }] })
    return json({})
  } })
  app.X.setSupported(true); app.getById('bf-query').value = '三体'
  await app.X.searchBookFinder()
  const out = app.getById('bf-results').innerHTML
  assert.ok(!out.includes('<img src=x'))
  assert.match(out, /&lt;img src=x onerror=alert\(1\)&gt;/)
})

test('结果超过 4 条时全部显示，不再卡在 4 条', async () => {
  const many = Array.from({ length: 6 }, (_, i) => ({ ...BOOKS[0], id: 'kgbook:' + i, title: '三体 ' + (i + 1) }))
  const app = loadSidebar({ fetchImpl: async url => String(url).endsWith('/book-finder/search') ? json({ ok: true, query: '三体', books: many }) : json({}) })
  app.X.setSupported(true); app.getById('bf-query').value = '三体'
  await app.X.searchBookFinder()
  const out = app.getById('bf-results').innerHTML
  assert.match(out, /<p class="bf-count" role="status">6 本<\/p>/)
  assert.equal((out.match(/<article class="bf-card"/g) || []).length, 6)
})

test('导入成功：消息贴在对应卡片里，带 hash 在阅读器打开；其它卡片不受影响', async () => {
  const calls = []
  const sent = []
  const HASH = 'a'.repeat(64)
  const app = loadSidebar({
    sendMessage: async message => { sent.push(message); return { ok: true } },
    fetchImpl: async (url, init) => {
      const u = String(url)
      if (u.endsWith('/book-finder/search')) return json({ ok: true, source: 'multi', query: '三体', total: 2, books: BOOKS.slice(0, 2) })
      if (u.endsWith('/book-finder/import')) {
        calls.push({ url: u, body: JSON.parse(init.body) })
        return json({ ok: true, hash: HASH, bookId: 'rd_' + HASH, name: '三体全集.epub', format: 'epub', size: 123456 })
      }
      return json({})
    },
  })
  app.X.setSupported(true); app.getById('bf-query').value = '三体'
  await app.X.searchBookFinder()
  const ok = await app.X.importBookFinderBook('zlib:TOKEN1')
  assert.equal(ok, true)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].body, { source: 'zlib', id: 'zlib:TOKEN1', title: '三体全集', downloadUrl: 'https://zh.fuckanthropic.ru/dl/TOKEN1', zlibAuth: [] })
  const opens = sent.filter(message => message && message.action === 'openReaderBook')
  assert.equal(opens.length, 1)
  assert.equal(opens[0].base, 'rd_' + HASH)
  assert.equal(opens[0].name, '三体全集.epub')
  const after = app.getById('bf-results').innerHTML
  assert.match(after, /bf-message ok/)
  assert.match(after, /已导入《三体全集\.epub》/)
  assert.equal((after.match(/已导入/g) || []).length, 1, '导入提示只出现在被导入的那张卡片里')
  assert.equal(app.X.getState().importingId, '')
  assert.match(app.X.getState().importMessage.text, /已导入/)
  assert.equal(app.X.getState().importMessage.id, 'zlib:TOKEN1')
})

test('导入中返回找书：请求不中止，再进来仍显示正在导入，完成后照常打开阅读器', async () => {
  let releaseImport
  const importGate = new Promise(resolve => { releaseImport = resolve })
  const sent = []
  const app = loadSidebar({
    sendMessage: async message => { sent.push(message); return { ok: true } },
    fetchImpl: async (url, init) => {
      const u = String(url)
      if (u.endsWith('/book-finder/search')) return json({ ok: true, source: 'multi', query: '三体', total: 2, books: BOOKS.slice(0, 2) })
      if (u.endsWith('/book-finder/import')) {
        await importGate
        return json({ ok: true, hash: 'b'.repeat(64), bookId: 'rd_' + 'b'.repeat(64), name: '三体全集.epub' })
      }
      return json({})
    },
  })
  app.X.setSupported(true); app.X.setAlive(true)
  app.getById('bf-query').value = '三体'
  await app.X.searchBookFinder()
  const pending = app.X.importBookFinderBook('zlib:TOKEN1')
  await new Promise(r => setImmediate(r))
  assert.equal(app.X.getState().importingId, 'zlib:TOKEN1', '导入已经开始')
  app.X.closeBookFinder()
  assert.equal(app.X.getState().importingId, 'zlib:TOKEN1', '点返回不清掉进行中的导入')
  await app.X.openBookFinder()
  let out = app.getById('bf-results').innerHTML
  assert.match(out, /正在导入…/, '再进来卡片仍显示正在导入')
  assert.match(out, /正在下载并存入书库/, '进度说明还在')
  assert.match(out, /data-bf-import="zlib:TOKEN1" disabled/, '导入中按钮保持禁用，不能重复点')
  releaseImport()
  assert.equal(await pending, true)
  out = app.getById('bf-results').innerHTML
  assert.match(out, /bf-message ok/)
  assert.match(out, /已导入《三体全集\.epub》/)
  assert.equal(sent.filter(m => m && m.action === 'openReaderBook').length, 1, '完成后只打开一次阅读器')
  assert.equal(app.X.getState().importingId, '')
})


test('导入失败：提示后端原因，不打开阅读器', async () => {
  const sent = []
  const app = loadSidebar({
    sendMessage: async message => { sent.push(message); return { ok: true } },
    fetchImpl: async url => {
      const u = String(url)
      if (u.endsWith('/book-finder/search')) return json({ ok: true, source: 'multi', query: '三体', total: 2, books: BOOKS.slice(0, 2) })
      if (u.endsWith('/book-finder/import')) return json({ ok: false, error: 'Z-Library 这次没有给出电子书文件：可能今日匿名下载额度已用完，请明天再试或登录 Z-Library 账号。' }, 400)
      return json({})
    },
  })
  app.X.setSupported(true); app.getById('bf-query').value = '三体'
  await app.X.searchBookFinder()
  const ok = await app.X.importBookFinderBook('zlib:TOKEN1')
  assert.equal(ok, false)
  assert.equal(sent.filter(message => message && message.action === 'openReaderBook').length, 0, '导入失败不打开阅读器')
  const out = app.getById('bf-results').innerHTML
  assert.match(out, /bf-message err/)
  assert.match(out, /匿名下载额度已用完/)
  assert.equal(app.X.getState().importingId, '')
  assert.equal(app.X.getState().importMessage.id, 'zlib:TOKEN1')
})

test('搜索结果按镜像源分类：Z-Library 结果按命中的镜像域名分组显示', async () => {
  const books = [
    { ...BOOKS[1], id: 'zlib:T1', mirror: 'z-lib.by' },
    { ...BOOKS[1], id: 'zlib:T2', title: '三体 第二本', mirror: 'zlib.ch' },
    { ...BOOKS[1], id: 'zlib:T3', title: '三体 第三本', mirror: 'z-lib.by' },
  ]
  const app = loadSidebar({ fetchImpl: async url => String(url).endsWith('/book-finder/search')
    ? json({ ok: true, source: 'multi', query: '三体', total: 3, books })
    : json({}) })
  app.X.setSupported(true)
  app.getById('bf-query').value = '三体'
  await app.X.searchBookFinder()
  const out = app.getById('bf-results').innerHTML
  assert.match(out, /class="bf-group-title">Z-Library · 镜像 z-lib\.by</)
  assert.match(out, /class="bf-group-title">Z-Library · 镜像 zlib\.ch</)
  assert.equal((out.match(/class="bf-group"/g) || []).length, 2, '两个镜像各一组')
  assert.ok(out.indexOf('镜像 z-lib.by') < out.indexOf('镜像 zlib.ch'), '组顺序按首次出现')
  assert.equal((out.match(/<article class="bf-card" role="listitem">/g) || []).length, 3, '书一本不少')
})

test('导入 Z-Library 书时把浏览器里已登录的账号 Cookie 交给后端', async () => {
  const calls = []
  const app = loadSidebar({
    cookies: { getAll: async ({ domain }) => String(domain).includes('z-lib.by') ? [
      { name: 'remix_userid', value: '42', domain: '.z-lib.by' },
      { name: 'remix_userkey', value: 'secret-key', domain: '.z-lib.by' },
      { name: '_ga', value: 'x', domain: '.z-lib.by' },
    ] : [] },
    fetchImpl: async (url, init) => {
      const u = String(url)
      if (u.endsWith('/book-finder/search')) return json({ ok: true, source: 'multi', query: '三体', total: 1, books: [BOOKS[1]] })
      if (u.endsWith('/book-finder/import')) {
        calls.push(JSON.parse(init.body))
        return json({ ok: true, hash: 'c'.repeat(64), bookId: 'rd_' + 'c'.repeat(64), name: '三体全集.epub' })
      }
      return json({})
    },
  })
  app.X.setSupported(true)
  app.getById('bf-query').value = '三体'
  await app.X.searchBookFinder()
  const ok = await app.X.importBookFinderBook('zlib:TOKEN1')
  assert.equal(ok, true)
  assert.deepEqual(calls[0].zlibAuth, [
    { domain: 'z-lib.by', cookies: { remix_userid: '42', remix_userkey: 'secret-key' } },
  ])
  assert.ok(!JSON.stringify(calls[0]).includes('_ga'), '无关 Cookie 不交出去')
})
