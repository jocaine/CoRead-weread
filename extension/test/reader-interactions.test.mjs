import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const reader = readFileSync(new URL('../reader.js', import.meta.url), 'utf8')
const sidebar = readFileSync(new URL('../sidebar.js', import.meta.url), 'utf8')
const background = readFileSync(new URL('../translate-background.js', import.meta.url), 'utf8')
function declaration(source, name) {
  const start = source.indexOf(`function ${name}(`)
  const end = source.indexOf('\n}', start) + 2
  assert.ok(start >= 0 && end > start)
  return source.slice(source.slice(start - 6, start) === 'async ' ? start - 6 : start, end)
}

test('书中插图保留图片内容，但不能用鼠标拖出页面', () => {
  const ebook = readFileSync(new URL('../reader-ebook.js', import.meta.url), 'utf8')
  const document = {
    createElement: tag => ({ tag, children: [], append(child) { this.children.push(child) } }),
  }
  const source = { body: { childNodes: [{
    nodeType: 1, localName: 'img', childNodes: [],
    getAttribute: key => key === 'src' ? 'blob:illustration' : null,
  }] } }
  const [img] = vm.runInNewContext(
    declaration(ebook, 'cleanEbookDocument') + '\ncleanEbookDocument(source).children',
    { document, source, TAGS: new Set(['img']) })
  assert.equal(img.src, 'blob:illustration')
  assert.equal(img.draggable, false)
})

test('松手时图片不能触发换书，拖入电子书仍能打开', () => {
  const handlers = {}, opened = []
  let highlighted = false
  const document = {
    body: { classList: { toggle: (_, on) => { highlighted = on } } },
    addEventListener: (name, fn) => { handlers[name] = fn },
  }
  const start = reader.indexOf('const setDragOver =')
  const end = reader.indexOf('\n})', reader.indexOf("document.addEventListener('drop'", start))
  vm.runInNewContext(reader.slice(start, end + 3), { document, openFile: file => opened.push(file) })
  function drop(file) {
    let prevented = false
    highlighted = true
    handlers.drop({ dataTransfer: { files: [file] }, preventDefault() { prevented = true } })
    assert.equal(prevented, true)
    assert.equal(highlighted, false)
  }
  drop({ name: 'illustration.png', type: 'image/png' })
  assert.deepEqual(opened, [])
  const books = [{ name: 'a.pdf', type: 'application/pdf' }, { name: 'b.epub', type: 'application/epub+zip' }, { name: 'c.mobi', type: '' }]
  books.forEach(drop)
  assert.deepEqual(opened, books)
})

test('引用点击按实际文字矩形命中，空白和其他引用不被连带命中', () => {
  const ref = { selectedText: '第一段', anchors: [{ page: 1 }] }
  const old = { selectedText: '旧引用', anchors: [] }
  const context = vm.createContext({
    refsSeen: () => [ref, old],
    state: { refMarks: [{ text: '旧引用', anchors: [{ page: 2 }] }] },
    compactRefText: s => s,
    resolveAnchor: a => ({ getClientRects: () => [{ left: a.page * 100, right: a.page * 100 + 50, top: 10, bottom: 30 }] }),
  })
  vm.runInContext(declaration(reader, 'referenceAtPoint'), context)
  assert.equal(context.referenceAtPoint(120, 20), ref)
  assert.equal(context.referenceAtPoint(220, 20), old)
  assert.equal(context.referenceAtPoint(175, 20), null)
  assert.equal(context.referenceAtPoint(120, 40), null)
})

test('手动返回后屏蔽会话，后台刷新不得重新写入；恢复跟随后仍使用原会话', () => {
  const book = { base: 'video_BV123456789', bookTitle: '视频' }
  const context = vm.createContext({
    _readingEmbedContext: null, _conversationExited: true, _freeMode: false,
    _manualBook: null, _currentBook: book,
  })
  vm.runInContext(declaration(sidebar, 'effectiveBook'), context)
  vm.runInContext(declaration(sidebar, 'applyBookContext'), context)
  assert.equal(context.effectiveBook(), null)
  // 没有提供 baseBookId：若刷新越过退出守卫，这里会直接报错。
  context.applyBookContext({ bookId: 'another_video' })
  assert.equal(context._currentBook, book)
  context._conversationExited = false
  assert.equal(context.effectiveBook(), book)
})

test('退出后点击 PDF 书单，同一标签页也立即恢复所选会话', async () => {
  const book = { base: 'rd_1234567890abcdef', bookTitle: '当前书' }
  let applied
  const context = vm.createContext({
    _conversationExited: true, _manualBook: { base: 'other' },
    closeBookPicker() {}, saveState() {}, showToast() {},
    applyBookContext(ctx) {
      assert.equal(context._conversationExited, false)
      assert.equal(context._manualBook, null)
      applied = ctx
    },
    chrome: { runtime: { sendMessage: async () => ({ ok: true, reused: true }) } },
  })
  vm.runInContext(declaration(sidebar, 'openInReader'), context)
  assert.equal(await context.openInReader(book), true)
  assert.equal(applied.bookId, book.base)
  assert.equal(applied.bookTitle, book.bookTitle)
})

test('阅读器网址没有打开参数但实际已在读同一本时，仅激活、不刷新', async () => {
  const base = 'rd_1234567890abcdef'
  const updates = []
  const context = vm.createContext({
    URL, setTimeout, clearTimeout,
    buildReaderBookUrl: () => 'chrome-extension://test/reader.html?open=1234567890abcdef',
    reportDebug() {}, fail: (code, message) => ({ ok: false, code, message }),
    chrome: {
      runtime: { getURL: path => 'chrome-extension://test/' + path },
      windows: { update: async () => {} },
      tabs: {
        query: async () => [{ id: 7, windowId: 1, url: 'chrome-extension://test/reader.html' }],
        sendMessage: async () => ({ ok: true, book: { bookId: base } }),
        update: async (id, options) => updates.push({ id, ...options }),
        create: async () => assert.fail('不应创建第二个阅读器'),
      },
    },
  })
  vm.runInContext(declaration(background, 'openReaderBook'), context)
  const result = await context.openReaderBook({ base })
  assert.equal(result.ok, true)
  assert.deepEqual(updates, [{ id: 7, active: true }])
})

test('阅读器打开书期间必须向外报 loading，不能在加载中把侧栏清回书库', () => {
  // 回归：openFromLibrary 曾写 state.loading，而 readerBookInfo 认的是 state.loadingBook，
  // 于是书还没打开时侧栏问到「没有书」，把当前会话清回书库界面，随后书打开又跳回来。
  assert.match(reader, /async function openFromLibrary[\s\S]*?state\.loadingBook = true/, '打开书库里的书时必须置 loadingBook')
  assert.match(reader, /async function openBytes[\s\S]*?state\.loadingBook = true/, '任何打开书的路径共用同一个 loading 标记')
  const context = vm.createContext({
    state: { loadingBook: true },
    hasBook: () => false,
  })
  vm.runInContext(declaration(reader, 'readerBookInfo'), context)
  assert.equal(context.readerBookInfo().loading, true, '打开书期间必须报 loading')
  context.state.loadingBook = false
  const idle = context.readerBookInfo()
  assert.equal(idle.loading, undefined)
  assert.equal(idle.book, null, '确实没书时才说没书')
})

test('代读结果「添加到对话」先在按钮旁弹备注框，取消不写入，语音脚本随阅读器加载', () => {
  const readerHtml = readFileSync(new URL('../reader.html', import.meta.url), 'utf8')
  assert.match(reader, /function askRemark\(anchor\)/)
  assert.match(reader, /const comment = await askRemark\(anchor\)/)
  assert.match(reader, /id, text, comment,/)
  assert.match(reader, /pop\.setAttribute\('aria-modal', 'true'\)/)
  assert.match(reader, /remarkMic\.addEventListener\('click', startRemarkVoiceButton\)/)
  assert.match(reader, /function startRemarkVoiceButton[\s\S]*?localSpeech\.microphone\(remarkInput, remarkMic\)/)
  // 录音中再点一次必须是「结束并识别」；曾经误写成 localSpeech.cancel()，说了半天什么都没写进去。
  const voiceButtonStart = reader.indexOf('function startRemarkVoiceButton')
  const voiceButtonEnd = reader.indexOf('\n}', voiceButtonStart)
  assert.ok(voiceButtonStart >= 0 && voiceButtonEnd > voiceButtonStart)
  assert.doesNotMatch(reader.slice(voiceButtonStart, voiceButtonEnd), /localSpeech\.cancel\(\)/)
  assert.match(readerHtml, /<script src="voice-focus\.js"><\/script>/)
  assert.match(readerHtml, /<script src="reader-voice\.js"><\/script>/)
  assert.match(readerHtml, /<script src="local-speech\.js"><\/script>/)
  // 焦点在阅读器页面时按回车，应转给侧栏发送（侧栏再按无弹窗规则决定发不发）。
  assert.match(reader, /function readerLayerOpenForEnter\(\)/)
  assert.match(reader, /chrome\.runtime\.sendMessage\(\{ action: 'coreadSidebarSend' \}\)/)
})

test('被材料核对过的句子用 JS 的 .open 展开，不再用 label + 隐藏 checkbox', () => {
  const html = readFileSync(new URL('../sidebar.html', import.meta.url), 'utf8')
  assert.match(sidebar, /class="vt" role="button" tabindex="0" aria-expanded="false"/)
  assert.match(sidebar, /class="cite" role="button" tabindex="0" aria-expanded="false"/)
  assert.doesNotMatch(sidebar, /<input type="checkbox" class="cite-t">/)
  assert.match(html, /\.bubble\.md \.vt\.open \.cite-box/)
  assert.doesNotMatch(html, /input\.cite-t:checked/)
})
