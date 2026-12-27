import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const worker = readFileSync(new URL('../service_worker.js', import.meta.url), 'utf8')
const sidebar = readFileSync(new URL('../sidebar.js', import.meta.url), 'utf8')
const background = readFileSync(new URL('../translate-background.js', import.meta.url), 'utf8')

function declaration(source, name) {
  const start = source.indexOf(`function ${name}(`)
  const end = source.indexOf('\n}', start) + 2
  assert.ok(start >= 0 && end > start, `找不到函数 ${name}`)
  return source.slice(source.slice(start - 6, start) === 'async ' ? start - 6 : start, end)
}

function workerContext({ tabs, conversations = {} }) {
  const context = {
    URL, AbortSignal, setTimeout, clearTimeout,
    RECEIVER: 'http://127.0.0.1:7239',
    fetch: async url => {
      const id = Number(new URL(url).searchParams.get('id'))
      const conversation = conversations[id]
      return { ok: !!conversation, json: async () => ({ conversation }) }
    },
    chrome: {
      runtime: { getURL: path => 'chrome-extension://test/' + path },
      tabs,
      windows: { update: async () => {} },
    },
  }
  vm.createContext(context)
  for (const name of ['guidedReadingTabInfo', 'guidedReadingConversation', 'openReadingResultPageNow']) {
    vm.runInContext(declaration(worker, name), context)
  }
  return context
}

test('点开同一份视频代读结果时切回已有标签页，不再新建也不重载', async () => {
  const updates = [], focuses = []
  const tabs = {
    query: async () => [{ id: 7, windowId: 1, url: 'chrome-extension://test/guided-reading.html?id=42&title=x' }],
    update: async (id, options) => updates.push({ id, ...options }),
    create: async () => assert.fail('同一份结果不应再开标签页'),
  }
  const context = workerContext({ tabs })
  context.chrome.windows.update = async (id, options) => focuses.push({ id, ...options })
  const result = await context.openReadingResultPageNow({ messageId: 42, title: '同一个视频' })
  assert.equal(result.ok, true)
  assert.equal(result.tabId, 7)
  assert.equal(result.reused, true)
  assert.deepEqual(updates, [{ id: 7, active: true }])
  assert.deepEqual(focuses, [{ id: 1, focused: true }])
})

test('同一视频换一份代读结果时复用它的标签页，只把页面换成新结果', async () => {
  const updates = []
  const tabs = {
    query: async () => [{ id: 41, windowId: 2, url: 'chrome-extension://test/guided-reading.html?id=41&title=old' }],
    update: async (id, options) => updates.push({ id, ...options }),
    create: async () => assert.fail('同一个视频不应开第二个标签页'),
  }
  const context = workerContext({ tabs, conversations: { 41: 'video_BV1', 99: 'video_BV1' } })
  const result = await context.openReadingResultPageNow({ messageId: 99, title: '视频标题' })
  assert.equal(result.ok, true)
  assert.equal(result.reused, true)
  assert.equal(result.tabId, 41)
  assert.equal(updates.length, 1)
  assert.equal(updates[0].id, 41)
  assert.equal(updates[0].active, true)
  assert.match(updates[0].url, /^chrome-extension:\/\/test\/guided-reading\.html\?id=99&title=/)
})

test('不同视频的结果各自打开，不复用别人的标签页', async () => {
  const created = []
  const tabs = {
    query: async () => [{ id: 41, windowId: 2, url: 'chrome-extension://test/guided-reading.html?id=41' }],
    update: async () => assert.fail('不同视频不应改写已有标签页'),
    create: async options => { created.push(options); return { id: 55, ...options } },
  }
  const context = workerContext({ tabs, conversations: { 41: 'video_BV1', 99: 'video_BV2' } })
  const result = await context.openReadingResultPageNow({ messageId: 99, title: '另一个视频' })
  assert.equal(result.ok, true)
  assert.equal(result.tabId, 55)
  assert.equal(created.length, 1)
  assert.match(created[0].url, /guided-reading\.html\?id=99/)
})

test('「打开 PDF」已经开着阅读器标签页时复用它并带上选文件意图，不再新建', async () => {
  const updates = [], focuses = []
  let closed = 0
  const context = {
    URL, setTimeout, clearTimeout,
    _openReaderQueue: Promise.resolve(),
    closeToolbox: () => { closed++ },
    chrome: {
      runtime: { getURL: path => 'chrome-extension://test/' + path },
      tabs: {
        query: async () => [{ id: 5, windowId: 2, lastAccessed: 10, url: 'chrome-extension://test/reader.html?open=abcdef' }],
        update: async (id, options) => updates.push({ id, ...options }),
        create: async () => assert.fail('已经开着阅读器不应再新建标签页'),
      },
      windows: { update: async (id, options) => focuses.push({ id, ...options }) },
    },
  }
  vm.createContext(context)
  vm.runInContext(declaration(sidebar, 'openReader'), context)
  await context.openReader({ pick: true })
  assert.deepEqual(updates, [{ id: 5, active: true, url: 'chrome-extension://test/reader.html?pick=1' }])
  assert.deepEqual(focuses, [{ id: 2, focused: true }])
  assert.equal(closed, 1)
})

test('没有阅读器标签页时「打开 PDF」仍然新建一个', async () => {
  const created = []
  const context = {
    URL, setTimeout, clearTimeout,
    _openReaderQueue: Promise.resolve(),
    closeToolbox() {},
    chrome: {
      runtime: { getURL: path => 'chrome-extension://test/' + path },
      tabs: {
        query: async () => [],
        update: async () => assert.fail('没有标签页可更新'),
        create: async options => created.push(options),
      },
      windows: { update: async () => {} },
    },
  }
  vm.createContext(context)
  vm.runInContext(declaration(sidebar, 'openReader'), context)
  await context.openReader({ pick: true })
  assert.equal(created.length, 1)
  assert.deepEqual({ ...created[0] }, { url: 'chrome-extension://test/reader.html?pick=1', active: true })
})

test('已开着多个阅读器标签页时，打开书中优先找已经在读这一本的那个', async () => {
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
        query: async () => [
          { id: 7, windowId: 1, url: 'chrome-extension://test/reader.html' },
          { id: 8, windowId: 1, url: 'chrome-extension://test/reader.html' },
        ],
        sendMessage: async id => ({ ok: true, book: { bookId: id === 8 ? base : 'rd_ffffffffffffffff' } }),
        update: async (id, options) => updates.push({ id, ...options }),
        create: async () => assert.fail('不应创建第二个阅读器'),
      },
    },
  })
  vm.runInContext(declaration(background, 'openReaderBook'), context)
  const result = await context.openReaderBook({ base })
  assert.equal(result.ok, true)
  assert.deepEqual(updates, [{ id: 8, active: true }])
})
