import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../sidebar.js', import.meta.url), 'utf8')

function setup() {
  const start = source.indexOf('// 全局回车发送')
  const end = source.indexOf("document.getElementById('input').addEventListener('input'", start)
  assert.ok(start >= 0 && end > start, '找不到全局回车发送那段代码')
  class FakeElement {
    constructor(kind = '') { this.kind = kind; this.hidden = false; this.value = '' }
    closest(selector) { return this.kind && selector.includes(this.kind) ? this : null }
    getClientRects() { return [{}] }
  }
  const doc = {
    listeners: {},
    dialogs: [],
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
    getElementById(id) { return id === 'input' ? input : null },
    querySelector() { return null },
    querySelectorAll() { return doc.dialogs },
  }
  const input = new FakeElement('textarea'); input.value = '我要发送'
  const button = new FakeElement('button')
  const body = new FakeElement('body')
  let submits = 0
  const messageListeners = []
  const chrome = { runtime: {
    getURL: path => 'chrome-extension://test/' + path,
    onMessage: { addListener: fn => messageListeners.push(fn) },
  } }
  const context = vm.createContext({
    document: doc, Element: FakeElement, chrome,
    getComputedStyle: () => ({ display: 'flex', visibility: 'visible' }),
    enterToSend: true, submit: () => { submits++ },
  })
  vm.runInContext(source.slice(start, end), context)
  const press = target => {
    const event = { key: 'Enter', target, isComposing: false, defaultPrevented: false,
      shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, prevented: false }
    event.preventDefault = () => { event.prevented = true }
    doc.listeners.keydown.forEach(fn => fn(event))
    return event.prevented
  }
  const tell = (msg, sender) => messageListeners.forEach(fn => fn(msg, sender))
  return { press, tell, context, doc, input, button, body, submits: () => submits }
}

test('焦点不在输入框且没有弹窗时，回车直接发送', () => {
  const s = setup()
  assert.equal(s.press(s.body), true, '回车应被接住（preventDefault）')
  assert.equal(s.submits(), 1)
})

test('按钮、输入框自己保留回车语义，弹窗/评论框开着时不发送', () => {
  const s = setup()
  s.press(s.button)
  s.press(s.input)
  assert.equal(s.submits(), 0, '按钮和输入框的回车不应触发全局发送')
  s.doc.dialogs.push({ hidden: false, closest: () => null, getClientRects: () => [{}] })
  s.press(s.body)
  assert.equal(s.submits(), 0, '有弹窗开着时不发送')
})

test('关闭回车发送、输入框不可见或只有斜杠时不发送', () => {
  const s = setup()
  s.context.enterToSend = false
  s.press(s.body)
  assert.equal(s.submits(), 0)
  s.context.enterToSend = true
  s.input.hidden = true
  s.press(s.body)
  assert.equal(s.submits(), 0)
  s.input.hidden = false
  s.input.value = '/'
  s.press(s.body)
  assert.equal(s.submits(), 0)
})

test('焦点在阅读器页面时，回车由阅读器转发给侧栏发送；其他来源和弹窗都不触发', () => {
  const s = setup()
  s.tell({ action: 'coreadSidebarSend' }, { url: 'chrome-extension://test/reader.html?open=abc' })
  assert.equal(s.submits(), 1, '阅读器发来的回车应触发侧栏发送')
  s.tell({ action: 'coreadSidebarSend' }, { url: 'https://example.com/page' })
  assert.equal(s.submits(), 1, '非阅读器来源不能触发侧栏发送')
  s.doc.dialogs.push({ hidden: false, closest: () => null, getClientRects: () => [{}] })
  s.tell({ action: 'coreadSidebarSend' }, { url: 'chrome-extension://test/reader.html' })
  assert.equal(s.submits(), 1, '侧栏有弹窗时也不能发送')
})
