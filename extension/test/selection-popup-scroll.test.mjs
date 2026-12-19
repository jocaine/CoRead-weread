import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { createOnwardProgress } from '../reader-onward-progress.js'

const byClass = (root, cls) => {
  for (const el of root.children || []) {
    if (String(el.className).split(' ').includes(cls)) return el
    const found = byClass(el, cls)
    if (found) return found
  }
  return null
}

test('代读页「添加到对话」浮钮在滚动时跟着选区，滚出视野只暂隐、不清掉选区', () => {
  const guided = readFileSync(new URL('../guided-reading-page.js', import.meta.url), 'utf8')
  assert.match(guided, /document\.addEventListener\('scroll', followSelectionNote, true\)/)
  assert.doesNotMatch(guided, /document\.addEventListener\('scroll', \(\) => \{ \$\('selection-note'\)\.hidden = true \}, true\)/)
  const start = guided.indexOf('function followSelectionNote()')
  const end = guided.indexOf("document.addEventListener('selectionchange'", start)
  assert.ok(start >= 0 && end > start, '找得到跟随选区的函数')
  const follow = guided.slice(start, end)
  assert.match(follow, /if \(\$\('note-dialog'\)\.open\) return false/, '弹窗开着时不能再弹按钮')
  assert.match(follow, /range\.getBoundingClientRect\(\)/)
  assert.match(follow, /blockEl\.closest\?\.\('#reading-scroll, #source-reader-scroll'\)/)
  assert.match(follow, /rect\.bottom <= top \|\| rect\.top >= bottom\) \{ button\.hidden = true; return false \}/)
  assert.match(follow, /button\.hidden = false\n\s+positionSelectionNote\(rect\.left, rect\.top\)/)
  assert.doesNotMatch(follow, /selection = null/, '滚出视野只藏按钮，保留待添加的选区')
  assert.match(follow, /const range = selection\?\.range/, '滚动时用保存的选区锚点，不重新读取可能被收起的实时选区')
  assert.doesNotMatch(follow, /getSelection/, '实时选区丢失时也要能找回浮钮')
  assert.match(guided, /range: range\.cloneRange\(\)/, '划选完成时保存可跟随排版的选区副本')
  assert.doesNotMatch(guided, /positionSelectionNote\(event\.clientX, event\.clientY\)/, '松手坐标不能替换选区锚点')
  assert.doesNotMatch(guided, /above >= 8 \? above : y \+ 8/, '滚动途中不能把按钮翻到锚点另一侧')
})

test('代读页浮钮在真实事件顺序下同向移动、选区被收起后滚回仍重现、点别处才消失', () => {
  const guided = readFileSync(new URL('../guided-reading-page.js', import.meta.url), 'utf8')
  const start = guided.indexOf('function positionSelectionNote')
  const end = guided.indexOf('async function saveNote', start)
  assert.ok(start >= 0 && end > start, '截取代读页选区定位代码')

  const state = { top: 300 }
  const button = {
    hidden: true, offsetWidth: 88, offsetHeight: 36, style: {},
    addEventListener() {},
  }
  const dialog = { open: false, addEventListener() {}, close() {} }
  const inert = { addEventListener() {} }
  const scroller = { getBoundingClientRect() { return { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 } } }
  const block = {
    dataset: { block: 'b1' },
    closest(selector) {
      if (selector === '[data-block]') return block
      if (selector === '#reading-scroll, #source-reader-scroll') return scroller
      return null
    },
  }
  const endpoint = { nodeType: 3, isConnected: true, parentElement: block }
  const makeRange = () => ({
    startContainer: endpoint, endContainer: endpoint, startOffset: 0, endOffset: 5,
    cloneRange() { return makeRange() },
    selectNodeContents() {}, setEnd() {}, toString() { return '选中的文字' },
    getBoundingClientRect() { return { left: 40, right: 120, width: 80, top: state.top, bottom: state.top + 80, height: 80 } },
  })
  let liveRange = makeRange()
  const docListeners = {}
  const document = {
    getElementById(id) { return id === 'selection-note' ? button : id === 'note-dialog' ? dialog : inert },
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn) },
    getSelection() { return liveRange ? { rangeCount: 1, getRangeAt: () => liveRange } : { rangeCount: 0, isCollapsed: true } },
  }
  const context = vm.createContext({
    document, window: { addEventListener() {} }, innerWidth: 800, innerHeight: 600,
    result: { blocks: [{ id: 'b1', kind: 'explain', start: 0 }] }, selection: null, saving: false,
    paintProgress() {}, $: id => document.getElementById(id),
  })
  vm.runInContext(guided.slice(start, end), context)
  const fire = (type, event = {}) => { for (const fn of docListeners[type] || []) fn(event) }
  const read = () => ({ hidden: button.hidden, top: button.style.top, left: button.style.left, selected: vm.runInContext('selection', context) })

  fire('selectionchange')
  let seen = read()
  assert.equal(seen.hidden, false)
  assert.equal(seen.top, '256px', '按钮贴在选区上方')
  fire('mouseup', { button: 0, clientX: 90, clientY: 378, target: { closest: () => null } })
  assert.equal(read().top, '256px', '松手点落在多行选区末行，也不能改用鼠标坐标作为下一次滚动的锚点')

  state.top = 380
  fire('scroll')
  seen = read()
  assert.equal(seen.hidden, false)
  assert.equal(seen.top, '336px', '文字向下移动 80px，按钮也向下移动 80px，方向一致')

  state.top = 20
  fire('scroll')
  assert.equal(read().top, '8px', '选区靠近顶边时仍保持在上方，不翻到下方造成反向跳位')

  state.top = -100
  fire('scroll')
  seen = read()
  assert.equal(seen.hidden, true, '选区完全滚出上沿，按钮暂时藏起')
  assert.ok(seen.selected, '暂时藏起不能清掉待添加的选区')

  liveRange = null
  fire('selectionchange')
  state.top = 300
  fire('scroll')
  seen = read()
  assert.equal(seen.hidden, false, '就算浏览器在滚动中收起了实时选区，保存的锚点滚回可见范围也要让按钮重现')
  assert.equal(seen.top, '256px')

  fire('pointerdown', { target: { closest: () => null } })
  seen = read()
  assert.equal(seen.hidden, true)
  assert.equal(seen.selected, null, '点页面别处才明确放弃这次选区')
  state.top = 380
  fire('scroll')
  assert.equal(read().hidden, true, '用户主动点别处后，滚回来不能再弹出旧选区按钮')
})

test('自主代读结果卡里的浮动「添加到对话」随滚轮重新落位，滚出窗口暂隐、滚回重现', async () => {
  class Element {
    children = []; style = {}; dataset = {}; className = ''; hidden = false; textContent = ''; ownerDocument = null
    classList = { toggle() {}, add() {}, remove() {} }
    append(...nodes) { for (const node of nodes) { node.remove(); node.parent = this; this.children.push(node) } }
    appendChild(node) { this.append(node) }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(n => n !== this) }
    setAttribute() {}
    get parentElement() { return this.parent }
    get firstChild() { return this.children[0] }
    get lastChild() { return this.children.at(-1) }
    getBoundingClientRect() { return { top: 0, left: 0 } }
  }
  const oldDocument = globalThis.document, oldWindow = globalThis.window
  const doc = { createElement: () => new Element(), listeners: {}, addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) } }
  globalThis.document = doc
  try {
    const body = new Element()
    const win = { innerWidth: 800, innerHeight: 600, getSelection: () => null }
    globalThis.window = win
    const view = createOnwardProgress({
      container: body, getBookId: () => 'book', getPage: () => null, resolveAnchor: () => null,
      onAddToConversation: async () => {}, onResize: () => {},
    })
    view.openSaved({ id: 77, createdAt: Date.now(), runId: 'saved:77', content: '前情只有这一句。', anchors: [] })
    const chip = body.firstChild
    const summary = byClass(chip, 'rd-onward-summary')
    byClass(chip, 'rd-onward-toggle').onclick()
    assert.equal(summary.hidden, false)
    summary.ownerDocument = { createRange: () => ({ selectNodeContents() {}, setEnd(node, offset) { this.offset = offset }, toString() { return 'x'.repeat(this.offset || 0) } }) }
    summary.contains = () => true
    summary.isConnected = true
    let top = 300
    const rect = { left: 40, right: 120, width: 80, height: 18, get top() { return top }, get bottom() { return top + 18 } }
    const range = { startContainer: summary, endContainer: summary, startOffset: 2, endOffset: 4, getBoundingClientRect: () => rect, cloneRange() { return this } }
    win.getSelection = () => ({ isCollapsed: false, rangeCount: 1, getRangeAt: () => range })
    const scroll = () => doc.listeners.scroll?.forEach(fn => fn({ target: summary }))
    const select = () => doc.listeners.selectionchange?.forEach(fn => fn())
    select()
    const button = byClass(body, 'rd-onward-selection-add')
    assert.ok(button, '选中结果卡文字后出现浮动按钮')
    assert.equal(button.hidden, false)
    assert.equal(button.style.left, '40px'); assert.equal(button.style.top, '260px')
    top = 100; scroll()
    assert.equal(button.hidden, false, '滚轮小幅滚动后按钮仍在')
    assert.equal(button.style.top, '60px', '按钮跟着选上的文字上移')
    top = -50; scroll()
    assert.equal(button.hidden, true, '选区完全滚出窗口上沿才暂时隐藏')
    top = 20; scroll()
    assert.equal(button.hidden, false, '滚回可见范围后按钮重新出现')
    assert.equal(button.style.top, '8px', '上方放不下时贴住顶边，不跳到选区下方')
    top = 47; scroll()
    const beforeCrossing = button.style.top
    top = 49; scroll()
    assert.equal(beforeCrossing, '8px')
    assert.equal(button.style.top, '9px', '滚轮向上让文字向下越过顶边时，按钮也只能同向小幅下移，不能反向跳')
    top = 650; scroll()
    assert.equal(button.hidden, true, '滚出窗口下沿也暂时隐藏')
    top = 200; scroll()
    assert.equal(button.hidden, false)
    assert.equal(button.style.top, '160px')
    // 浏览器在滚动中把实时选区收起：保存的 Range 仍在，滚回来仍要出现。
    win.getSelection = () => null
    select()
    top = 300; scroll()
    assert.equal(button.hidden, false, '实时选区被收起后，滚回原处仍能按保存的选区恢复浮钮')
    assert.equal(button.style.top, '260px')
    // 点页面别处才算放弃这次选区，之后再滚回来不能弹旧按钮。
    doc.listeners.pointerdown?.forEach(fn => fn({ target: body }))
    assert.equal(button.hidden, true)
    top = 380; scroll()
    assert.equal(button.hidden, true, '主动点别处后不再恢复旧选区按钮')
  } finally {
    globalThis.document = oldDocument
    globalThis.window = oldWindow
  }
})
