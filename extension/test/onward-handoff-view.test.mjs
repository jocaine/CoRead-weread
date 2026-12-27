import test from 'node:test'
import assert from 'node:assert/strict'
import { buildOnwardHandoff } from '../shared/onward-handoff-model.js'
import { renderOnwardHandoff, selectionWithinOnwardSource } from '../onward-handoff-view.js'

// 只实现渲染与选区读取用到的 DOM 表面，足以验证「浮层里的原文选区 → 保存结果里的位置」。
class FakeNode {
  constructor(nodeType) { this.nodeType = nodeType; this.parentNode = null }
  get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null }
  get root() { let node = this; while (node.parentNode) node = node.parentNode; return node }
}
class FakeText extends FakeNode {
  constructor(data) { super(3); this.data = String(data) }
  get textContent() { return this.data }
  set textContent(value) { this.data = String(value) }
}
class FakeRange {
  constructor(doc) { this.doc = doc; this.startContainer = null; this.startOffset = 0; this.endContainer = null; this.endOffset = 0 }
  selectNodeContents(node) { this.startContainer = this.endContainer = node; this.startOffset = 0; this.endOffset = node.textContent.length }
  setEnd(node, offset) { this.endContainer = node; this.endOffset = offset }
  toString() {
    const start = this.startContainer
    const text = String(start.textContent || '')
    return text.slice(0, this.endOffset - 0)
  }
}
class FakeElement extends FakeNode {
  constructor(tag, doc) {
    super(1); this.tagName = tag.toUpperCase(); this.ownerDocument = doc; this.childNodes = []
    this.attributes = {}; this.dataset = {}; this.style = {}; this.hidden = false; this.listeners = {}
    this.classList = { add: () => {}, remove: () => {}, contains: () => false, toggle: () => {} }
  }
  get textContent() { return this.childNodes.map(n => n.textContent).join('') }
  set textContent(value) { this.replaceChildren(new FakeText(value ?? '')) }
  append(...nodes) {
    for (const node of nodes) {
      const value = node?.nodeType ? node : new FakeText(node)
      if (value.parentNode) value.parentNode.childNodes = value.parentNode.childNodes.filter(n => n !== value)
      value.parentNode = this; this.childNodes.push(value)
    }
  }
  appendChild(node) { this.append(node); return node }
  querySelector(selector) {
    assert.equal(selector, 'mark')
    for (const child of this.childNodes) {
      if (child.tagName === 'MARK') return child
      const match = child.querySelector?.(selector)
      if (match) return match
    }
    return null
  }
  replaceChildren(...nodes) { for (const node of this.childNodes) node.parentNode = null; this.childNodes = []; this.append(...nodes) }
  before(node) {
    const parent = this.parentNode
    if (!parent) return
    const at = parent.childNodes.indexOf(this)
    node.parentNode = parent
    parent.childNodes.splice(at < 0 ? 0 : at, 0, node)
  }
  remove() { if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter(n => n !== this) }
  contains(node) { for (let n = node; n; n = n.parentNode) if (n === this) return true; return false }
  getRootNode() { return this.root }
  setAttribute(name, value) { this.attributes[name] = String(value) }
  matches() { return false }
  closest(selector) {
    if (selector !== 'mark[data-source-unit-id]') return null
    for (let n = this; n?.nodeType === 1; n = n.parentElement) if (n.tagName === 'MARK' && n.dataset.sourceUnitId) return n
    return null
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) }
  getClientRects() { return [{ top: 10, bottom: 20, left: 10, right: 100, width: 90, height: 10 }] }
  getBoundingClientRect() { return { top: 0, left: 0, width: 400, height: 200, right: 400, bottom: 200 } }
}

function setup() {
  const selection = { isCollapsed: true, rangeCount: 0, range: null,
    getRangeAt() { return this.range } }
  const doc = { nodeType: 9, body: null, head: null, listeners: {}, addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
    createElement: tag => new FakeElement(tag, doc),
    createTextNode: text => new FakeText(text), getSelection: () => selection,
    createRange: () => new FakeRange() }
  doc.body = new FakeElement('body', doc); doc.head = new FakeElement('head', doc)
  doc.defaultView = { innerWidth: 800, innerHeight: 600, addEventListener: () => {} }
  const element = new FakeElement('p', doc)
  doc.body.append(element)
  const units = [{ id: 1, text: '第一段原文。', kind: 'covered' }, { id: 2, text: '第二段原文。', kind: 'covered' }]
  const { content, handoff } = buildOnwardHandoff(JSON.stringify({ parts: [
    { text: '前情只有这一句。', kind: 'covered', sourceIds: [1, 2] },
  ] }), units)
  const dispose = renderOnwardHandoff(element, content, handoff)
  const marks = () => {
    const out = []
    const walk = node => { for (const child of node.childNodes || []) { if (child.tagName === 'MARK' && child.dataset.sourceUnitId) out.push(child); walk(child) } }
    walk(doc.body); return out
  }
  return { doc, element, selection, dispose, marks }
}

test('浮层里选中的书中原文按保存片段返回位置，跨片段选择明确拒绝', () => {
  const { element, selection, dispose, marks } = setup()
  try {
    const span = element.childNodes.find(n => String(n.className).includes('onward-source-mark'))
    assert.ok(span, '交代里应有可悬停查看原文的片段')
    span.listeners.pointerenter[0]()
    const mark = marks().find(m => m.dataset.sourceUnitId === '2')
    assert.ok(mark, '浮层应展示第二段原文')
    const textNode = mark.childNodes[0]
    const range = element.ownerDocument.createRange()
    range.startContainer = textNode; range.startOffset = 2; range.endContainer = textNode; range.endOffset = 4
    selection.isCollapsed = false; selection.rangeCount = 1; selection.range = range
    const picked = selectionWithinOnwardSource(element)
    assert.deepEqual(picked, {
      text: '段原', sourceText: '第二段原文。', startOffset: 2, endOffset: 4,
      sourceUnitId: 2, sourceFormat: 'onward-source-v1',
    })
    // 选区跨了两段原文：不能把它当成某一段里连续的文字。
    const first = marks().find(m => m.dataset.sourceUnitId === '1')
    range.startContainer = first.childNodes[0]; range.startOffset = 2
    assert.deepEqual(selectionWithinOnwardSource(element), { invalid: true })
    // 没有选到浮层文字（比如只选了卡片里的交代）：不返回原文选区，交给交代选区处理。
    selection.isCollapsed = true
    assert.equal(selectionWithinOnwardSource(element), null)
  } finally { dispose() }
})

test('正在交代里选文字时，悬停带原文的句子不会弹出原文浮层；开始选字会收起已弹出的浮层', () => {
  const { doc, element, selection, dispose, marks } = setup()
  const span = element.childNodes.find(n => String(n.className).includes('onward-source-mark'))
  const textNode = span.childNodes[0]
  const tip = doc.body.childNodes.find(n => String(n.className).includes('onward-source-preview'))
  assert.ok(span && tip)
  const range = element.ownerDocument.createRange()
  try {
    // 先没有选区：悬停能正常显示原文。
    span.listeners.pointerenter[0]()
    assert.equal(tip.hidden, false, '没有选区时悬停仍能看原文')
    // 开始在交代里划选：浮层立刻收起，后续悬停也不再弹出来。
    range.startContainer = textNode; range.startOffset = 1
    range.endContainer = textNode; range.endOffset = 3
    selection.isCollapsed = false; selection.rangeCount = 1; selection.range = range
    doc.listeners.selectionchange?.forEach(fn => fn())
    assert.equal(tip.hidden, true, '交代里一开始选字，原文浮层就收起')
    span.listeners.pointerenter[0]()
    assert.equal(tip.hidden, true, '选区还在时，鼠标扫过标记句子不能再弹出原文')
  } finally { dispose() }
})
