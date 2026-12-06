import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { positionFromBoxes } from '../reader-position.js'

const source = fs.readFileSync(new URL('../reader.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
function fn(name) {
  const start = source.indexOf('function ' + name + '(')
  assert.ok(start >= 0)
  return source.slice(start, source.indexOf('\n}', start) + 2)
}
test('取消跳转提示后，后续页面绘制不会让它重现，引用绿线保留', () => {
  const refs = { saved: true }
  const highlights = new Map([['rd-locate', {}], ['rd-ref', refs]])
  let flashRemoved = false
  const c = vm.createContext({
    state: { locateSeq: 2, locateAnchors: [{ page: 1 }], pendingLocate: { page: 1 },
      pages: [{ wrap: { classList: { remove: name => { flashRemoved = name === 'rd-flash' } } } }] },
    activeLocate: {}, clearTimeout: () => {},
    window: { CSS: { highlights } }, CSS: { highlights },
    resolveAnchor: () => { throw Error('已取消，不能再解析旧范围') },
  })
  vm.runInContext(fn('clearLocateHighlight') + '\n' + fn('refreshLocateHighlights'), c)
  vm.runInContext('clearLocateHighlight(); refreshLocateHighlights()', c)
  assert.equal(highlights.has('rd-locate'), false)
  assert.equal(highlights.get('rd-ref'), refs)
  assert.equal(c.state.pendingLocate, null)
  assert.equal(c.state.locateSeq, 3)
  assert.equal(c.activeLocate, null)
  assert.equal(flashRemoved, true)
  assert.match(source, /if \(e.key === 'Escape'\) \{\s*clearLocateHighlight\(\)/)
})
test('单击正文空白可取消提示，点工具按钮或选中文字时不误取消', () => {
  let cleared = 0
  let selected = false
  const c = vm.createContext({
    state: {}, els: { scroll: { contains: el => el.inReader } },
    window: { getSelection: () => ({ isCollapsed: !selected, toString: () => selected ? '选中文字' : '' }) },
    clearLocateHighlight: () => cleared++, entryAtPoint: () => null,
  })
  vm.runInContext(fn('onReaderClick'), c)
  c.event = { button: 0, target: { inReader: true, closest: () => false } }
  vm.runInContext('onReaderClick(event)', c)
  assert.equal(cleared, 1)
  c.event.target.closest = () => true
  vm.runInContext('onReaderClick(event)', c)
  assert.equal(cleared, 1)
  c.event.target.closest = () => false
  selected = true
  vm.runInContext('onReaderClick(event)', c)
  assert.equal(cleared, 1)
})
test('后续页画好后补齐跳转高亮，不覆盖第一页', () => {
  const anchors = [{ page: 1, start: 10, end: 20 }, { page: 2, start: 0, end: 50 }]
  const ready = new Set([1])
  const highlights = new Map()
  const c = vm.createContext({
    state: { locateAnchors: anchors },
    window: { CSS: { highlights } }, CSS: { highlights },
    Highlight: class { constructor(...ranges) { this.ranges = ranges } },
    resolveAnchor: a => ready.has(a.page) ? a : null,
  })
  vm.runInContext(fn('refreshLocateHighlights'), c)
  vm.runInContext('refreshLocateHighlights()', c)
  assert.equal(highlights.get('rd-locate').ranges.length, 1)
  ready.add(2)
  vm.runInContext('refreshLocateHighlights()', c)
  assert.equal(highlights.get('rd-locate').ranges.length, 2)
  assert.equal(highlights.get('rd-locate').ranges[0], anchors[0])
  c.state.locateAnchors = []
  vm.runInContext('refreshLocateHighlights()', c)
  assert.equal(highlights.has('rd-locate'), false)
})
test('滚动区不在窗口顶端时，保存位置与恢复使用同一基准', () => {
  const c = vm.createContext({
    state: { tutorialOpen: false, pages: [{ num: 1, wrap: { getBoundingClientRect: () => ({ top: -700, height: 1000 }) } }] },
    els: { scroll: { getBoundingClientRect: () => ({ top: 100 }) } },
    SCROLL_REF_PAD: 8, positionFromBoxes,
  })
  vm.runInContext([fn('scrollRefLine'), fn('pageBoxes'), fn('currentPosition')].join('\n'), c)
  assert.equal(vm.runInContext('currentPosition().frac', c), 0.808)
})
function saveContext() {
  const writes = []
  const c = vm.createContext({
    state: { hash: 'book', name: '书', entries: [], refMarks: [], scale: 1, allowEmptySave: true,
      savePending: { key: 'rd:book:book', name: '书', pos: { page: 125, frac: 0.1 } } },
    STORE_PREFIX: 'rd:book:', REFS_SEEN_MAX: 100,
    hasBook: () => true, bookTotal: () => 200, touchLibraryMeta: () => {}, refsSeen: () => [],
    currentPosition: () => ({ page: 1, frac: 0 }), document: { visibilityState: 'hidden' },
    chrome: { storage: { local: { set: async r => writes.push(r) } } },
  })
  vm.runInContext('async ' + fn('saveRecord'), c)
  return { c, writes }
}
test('页面隐藏后保存排队时的位置，不用已变化的第一页覆盖', async () => {
  const { c, writes } = saveContext()
  await vm.runInContext('saveRecord()', c)
  assert.equal(writes[0]['rd:book:book'].page, 125)
})
test('换书后的旧保存任务与恢复中途的位置都不能落盘', async () => {
  for (const change of ["state.hash = 'other'", 'state.restore = { pos: { page: 125 } }']) {
    const { c, writes } = saveContext()
    vm.runInContext(change, c)
    await vm.runInContext('saveRecord()', c)
    assert.equal(writes.length, 0)
  }
})
