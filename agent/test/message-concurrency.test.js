import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { openChatStore } from '../lib/chat-store.js'
import { sessionStopFile } from '../lib/paths.js'

test('两份同书代读和不同会话回复可同时开始，同一会话的后续回复须等前一条', async t => {
  const db = openChatStore(':memory:')
  t.after(() => db.close())
  for (const [conv, content] of [['book', 'read'], ['book', 'reply'], ['book', 'reply'], ['book', 'read'], ['free', 'reply']]) {
    db.insertMessage({ conv, role: 'user', content, status: 'pending', ts: Date.now() })
  }
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const dispatch = source.slice(source.indexOf('  const poller = setInterval(() => {'), source.indexOf('  async function shutdown()'))
  const started = []
  const finish = new Map()
  const log = []
  const tick = vm.runInNewContext(dispatch + '\npoller', {
    setInterval: callback => callback, stopping: false, fs: { existsSync: () => false }, STOP_FILE: '',
    performance, recordConcurrency: event => log.push(event), chatStore: () => db,
    queuePausedUntil: 0, running: new Map(), replying: new Set(), embeddingUserBusy: false,
    embeddingTraining: { notifyIdle() {} },
    readPendingMessages: excludeIds => db.listPending({ limit: -1, excludeIds }),
    readingRequest: msg => msg.content === 'read',
    processMessage: msg => new Promise(resolve => {
      started.push(msg.id)
      finish.set(msg.id, () => { db.updateMessage(msg.id, { status: 'ok' }); resolve() })
    }),
  })
  const flush = () => new Promise(resolve => setImmediate(resolve))
  tick()
  await flush()
  assert.deepEqual(started, [1, 2, 4, 5])
  tick()
  await flush()
  assert.deepEqual(started, [1, 2, 4, 5])
  finish.get(2)()
  await flush()
  tick()
  await flush()
  assert.deepEqual(started, [1, 2, 4, 5, 3])
  assert.deepEqual(log.filter(event => event.type === 'start').map(event => event.questionId), started)
  assert.equal(log.find(event => event.type === 'finish').status, 'ok')
  for (const id of [1, 3, 4, 5]) finish.get(id)()
  await flush()
})

test('同一会话的两次停止操作使用不同信号文件', () => {
  assert.notEqual(sessionStopFile('rd_abcd', 100), sessionStopFile('rd_abcd', 101))
})

test('侧栏提交 A 尚未返回时，同一侧栏可提交 B，重复点 A 不会重发', async () => {
  const sidebar = readFileSync(new URL('../../extension/sidebar.js', import.meta.url), 'utf8')
  const code = sidebar.slice(sidebar.indexOf('function videoNeedsAsr('), sidebar.indexOf('/** 卡片按状态换面貌'))
    + sidebar.slice(sidebar.indexOf('function videoConversationKey('),
      sidebar.indexOf("document.getElementById('nb-video-act')?.addEventListener"))
  const queued = []
  const ctx = vm.createContext({
    _videoSending: new Set(), _videoSource: { bvid: 'BVAAA', text: '字幕' },
    _backendAlive: true, _guidedReadingSupported: true, RECEIVER: 'http://localhost',
    paintVideoCard() {}, showToast() {}, refreshVideoHistory() {},
    videoPendingInfo() { return null }, videoLabel: src => src.bvid,
    fetch: (_url, options) => new Promise(resolve => queued.push({ ...JSON.parse(options.body), resolve })),
  })
  const start = vm.runInContext(code + '\nstartVideoReading', ctx)
  const a = start()
  await start()
  ctx._videoSource = { bvid: 'BVBBB', text: '第二份字幕' }
  const b = start()
  assert.deepEqual(queued.map(request => request.bookId), ['video_BVAAA', 'video_BVBBB'])
  for (const request of queued) request.resolve({ ok: true, json: async () => ({}) })
  await Promise.all([a, b])
})

test('B站图文整篇提交：用图文 key，article scope 只带原链接、不把链接当正文传', async () => {
  const sidebar = readFileSync(new URL('../../extension/sidebar.js', import.meta.url), 'utf8')
  const code = sidebar.slice(sidebar.indexOf('function videoNeedsAsr('), sidebar.indexOf('/** 卡片按状态换面貌'))
    + sidebar.slice(sidebar.indexOf('function videoConversationKey('),
      sidebar.indexOf("document.getElementById('nb-video-act')?.addEventListener"))
  const queued = []
  const articleUrl = 'https://www.bilibili.com/opus/966723264948731941'
  const ctx = vm.createContext({
    _videoSending: new Set(),
    _videoSource: { site: 'bilibili', kind: 'article', articleId: 'opus_966723264948731941', url: articleUrl, title: '怎么发图文', tabId: 1 },
    _backendAlive: true, _guidedReadingSupported: true, RECEIVER: 'http://localhost',
    paintVideoCard() {}, paintVideoHistory() {}, showToast() {}, refreshVideoHistory() {},
    videoPendingInfo() { return null }, videoLabel: src => src.title,
    fetch: (_url, options) => new Promise(resolve => queued.push({ ...JSON.parse(options.body), resolve })),
  })
  const start = vm.runInContext(code + '\nstartVideoReading', ctx)
  const submitted = start()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(queued.length, 1)
  const request = queued[0]
  assert.equal(request.bookId, 'video_bili_opus_966723264948731941')
  assert.equal(request.bookTitle, '怎么发图文')
  assert.match(request.content, /^图文代读\n\n怎么发图文$/u)
  assert.deepEqual({ ...request.guidedReading }, {
    version: 1, input: articleUrl, scope: 'article', sourceUrl: articleUrl,
  })
  assert.equal(Object.hasOwn(request.guidedReading, 'text'), false, '正文应由主程序按链接取，不能把 URL 当正文')
  request.resolve({ ok: true, json: async () => ({}) })
  await submitted
})
