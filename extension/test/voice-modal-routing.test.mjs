import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const workerSource = fs.readFileSync(new URL('../service_worker.js', import.meta.url), 'utf8')
const sidebarSource = fs.readFileSync(new URL('../sidebar.js', import.meta.url), 'utf8')
const readerSource = fs.readFileSync(new URL('../reader.js', import.meta.url), 'utf8')
const guidedSource = fs.readFileSync(new URL('../guided-reading-page.js', import.meta.url), 'utf8')
const focusSource = fs.readFileSync(new URL('../voice-focus.js', import.meta.url), 'utf8')
const readerHtml = fs.readFileSync(new URL('../reader.html', import.meta.url), 'utf8')
const readerCss = fs.readFileSync(new URL('../reader.css', import.meta.url), 'utf8')
const localSpeechSource = fs.readFileSync(new URL('../local-speech.js', import.meta.url), 'utf8')

function loadVoiceRouting() {
  const start = workerSource.indexOf('const voiceModalPorts = new Map()')
  const end = workerSource.indexOf('// 来自 content.js / sidebar 的消息')
  assert.ok(start >= 0 && end > start, '找不到后台的语音弹窗路由段')
  const code = workerSource.slice(start, end)
  const listeners = { connect: [], command: [] }
  const sent = [], sidePanels = [], session = {}
  let activeTabs = []
  const chrome = {
    runtime: {
      onConnect: { addListener: fn => listeners.connect.push(fn) },
      sendMessage: async msg => { sent.push(msg); return { ok: true } },
    },
    commands: { onCommand: { addListener: fn => listeners.command.push(fn) } },
    windows: { update: async () => {} },
    tabs: { query: async () => activeTabs },
    storage: { session: {
      set: async obj => Object.assign(session, obj),
      remove: async key => { delete session[key] },
    } },
  }
  const ctx = {
    chrome,
    openSidePanelForTab: id => sidePanels.push(id),
    setTimeout, clearTimeout, console,
  }
  vm.createContext(ctx)
  vm.runInContext(code, ctx)
  return {
    connect: port => listeners.connect[0](port),
    command: (command, tab) => listeners.command[0](command, tab),
    setActiveTabs: tabs => { activeTabs = tabs },
    sent, sidePanels, session, ctx,
  }
}

function fakePort(senderTabId) {
  const messageHandlers = [], disconnectHandlers = [], messages = []
  const port = {
    name: 'coread-voice-modal',
    sender: senderTabId ? { tab: { id: senderTabId } } : {},
    onMessage: { addListener: fn => messageHandlers.push(fn) },
    onDisconnect: { addListener: fn => disconnectHandlers.push(fn) },
    postMessage: msg => messages.push(msg),
    emit(msg) { for (const fn of messageHandlers) fn(msg) },
    disconnect() { for (const fn of disconnectHandlers) fn() },
  }
  return { port, messages }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

test('弹窗登记用端口自带的 sender.tab，不信内嵌 iframe 里可能为空的 tabId', () => {
  const w = loadVoiceRouting()
  const p = fakePort(7)
  w.connect(p.port)
  p.port.emit({ tabId: null, hasField: true })
  w.command('voice-input', { id: 7, windowId: 1 })
  assert.equal(p.messages.at(-1).action, 'start')
  assert.equal(w.sidePanels.length, 0, '有弹窗时不能去开侧栏')
  assert.equal(w.sent.length, 0, '有弹窗时不能再通知侧栏录音')
})

test('同一标签页有两个弹窗时取最后打开的；关掉它退回前一个，心跳不抢顺序', () => {
  const w = loadVoiceRouting()
  const a = fakePort(7), b = fakePort(7)
  w.connect(a.port); a.port.emit({ hasField: true })
  w.connect(b.port); b.port.emit({ hasField: false })
  w.command('voice-input', { id: 7 })
  assert.equal(b.messages.at(-1).action, 'blocked', '后打开的弹窗即使没有文本框也要挡住')
  a.port.emit({ hasField: true })
  w.command('voice-input', { id: 7 })
  assert.equal(b.messages.at(-1).action, 'blocked', '前一个弹窗的心跳不能抢走路由')
  b.port.disconnect()
  w.command('voice-input', { id: 7 })
  assert.equal(a.messages.at(-1).action, 'start', '关掉最后一个弹窗后要退回还开着的那个')
})

test('全局快捷键拿不到 tab 参数时，按活动标签页找弹窗', async () => {
  const w = loadVoiceRouting()
  const p = fakePort(9)
  w.connect(p.port); p.port.emit({ hasField: true })
  w.setActiveTabs([{ id: 9 }])
  w.command('voice-input', undefined)
  await tick()
  assert.equal(p.messages.at(-1).action, 'start')
  assert.equal(w.sent.length, 0)
})

test('没有弹窗时才开侧栏并通知它录音；侧栏点话筒也先问后台有没有弹窗', async () => {
  const w = loadVoiceRouting()
  w.command('voice-input', { id: 3, windowId: 1 })
  await tick()
  assert.deepEqual(w.sidePanels, [3])
  assert.equal(w.sent[0].action, 'coreadVoiceInput')
  assert.match(workerSource, /action === 'coreadVoiceModalStart'/)
  assert.match(workerSource, /handled = routeVoiceToModal\(active\?\.id\)/)
})

test('侧栏话筒先问后台有没有外部弹窗；弹窗长连接断开后心跳会重新登记', () => {
  assert.match(focusSource, /return \{ pick, hasModal \}/)
  assert.match(sidebarSource, /function startLocalVoiceInput\(\)/)
  assert.match(sidebarSource, /action: 'coreadVoiceModalStart'/)
  assert.match(sidebarSource, /if \(!res\?\.handled\) startLocalVoiceInput\(\)/)
  assert.match(readerSource, /remarkVoiceHeartbeat = setInterval\(syncRemarkVoiceModal, 20000\)/)
  assert.match(readerSource, /if \(!remarkVoicePort\) \{[\s\S]{0,400}chrome\.runtime\.connect/)
  assert.match(guidedSource, /voiceHeartbeat = setInterval\(syncVoiceModal, 20000\)/)
  assert.match(guidedSource, /if \(!voicePort\) \{[\s\S]{0,400}chrome\.runtime\.connect/)
  assert.match(sidebarSource, /typeof CoreadVoiceFocus !== 'undefined'/)
})

test('阅读器选段「AI 代读」确认框也接语音：浮窗标记、自己的状态条、单独登记', () => {
  assert.match(readerHtml, /id="rd-reading-pop"[^>]*data-voice-modal/)
  assert.match(readerHtml, /id="rd-reading-pop-mic"/)
  assert.match(readerHtml, /id="rd-reading-pop-voice-status"/)
  assert.match(readerCss, /#rd-reading-pop-mic/)
  assert.match(focusSource, /\[data-voice-modal\]/)
  assert.match(readerSource, /function syncReadingVoiceModal\(\)/)
  assert.match(readerSource, /readingVoicePort = chrome\.runtime\.connect\(\{ name: 'coread-voice-modal' \}\)/)
  assert.match(readerSource, /statusId: 'rd-reading-pop-voice-status'/)
  assert.match(localSpeechSource, /options\.statusId/)
})
