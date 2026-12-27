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
    quota: { dueIn: () => 0 }, running: new Map(), replying: new Set(), embeddingUserBusy: false,
    embeddingTraining: { notifyIdle() {} }, scanAgreementPreviewQueue() {},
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
    _videoSending: new Map(), _videoSource: { bvid: 'BVAAA', text: '字幕' }, _videoTabId: null,
    _backendAlive: true, _guidedReadingSupported: true, _videoRecommendationSupported: true, RECEIVER: 'http://localhost',
    paintVideoCard() {}, paintVideoHistory() {}, showToast() {}, refreshVideoHistory() {},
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
    _videoSending: new Map(),
    _videoSource: { site: 'bilibili', kind: 'article', articleId: 'opus_966723264948731941', url: articleUrl, title: '怎么发图文', tabId: 1 },
    _backendAlive: true, _guidedReadingSupported: true, RECEIVER: 'http://localhost',
    paintVideoCard() {}, paintVideoHistory() {}, showToast() {}, refreshVideoHistory() {},
    videoPendingInfo() { return null }, videoLabel: src => src.title,
    fetch: (_url, options) => new Promise(resolve => queued.push({ ...JSON.parse(options.body), resolve })),
  })
  const start = vm.runInContext(code + '\nstartVideoReading', ctx)
  const submitted = start()
  assert.equal(ctx._videoSending.get('video_bili_opus_966723264948731941')?.preparing, '正在提交代读…')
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

test('笔记代读在补读和识图之前立即出现在视频列表，提交后同一行显示正在代读', async () => {
  const sidebar = readFileSync(new URL('../../extension/sidebar.js', import.meta.url), 'utf8')
  const code = sidebar.slice(sidebar.indexOf('function videoListRows('), sidebar.indexOf('function paintVideoHistory('))
    + sidebar.slice(sidebar.indexOf('function videoNeedsAsr('), sidebar.indexOf('/** 卡片按状态换面貌'))
    + sidebar.slice(sidebar.indexOf('function videoConversationKey('),
      sidebar.indexOf("document.getElementById('nb-video-act')?.addEventListener"))
  const noteId = 'a'.repeat(24)
  const url = 'https://www.xiaohongshu.com/explore/' + noteId
  const key = 'video_xhs_' + noteId
  const painted = [], notices = []
  const history = [{ key, title: '旧结果', latestId: 1 }]
  const queue = [{ key, title: '排队项', favoritePhase: '排队待代读' }]
  let openTab, recognize, receive
  const ctx = vm.createContext({
    _videoSending: new Map(), _videoSource: { site: 'xiaohongshu', kind: 'note',
      noteId, url, tabId: 2, title: '测试笔记', images: ['cover'] },
    _backendAlive: true, _guidedReadingSupported: true, _noteReadingSupported: true, _videoRecommendationSupported: true,
    RECEIVER: 'http://localhost',
    chrome: {
      tabs: {
        get: () => new Promise(resolve => { openTab = resolve }),
        sendMessage: async () => ({ ok: true, kind: 'note', noteId, images: ['cover', 'body'] }),
      },
      runtime: { sendMessage: () => new Promise(resolve => { recognize = resolve }) },
    },
    paintVideoCard() {}, refreshVideoHistory() {}, showToast: (message, error) => notices.push({ message, error }),
    paintVideoHistory() {
      painted.push(rows(history, ctx._videoSending.values(), queue).map(row => ({ ...row })))
    },
    videoPendingInfo() { return null }, videoLabel: src => src.title,
    fetch: () => new Promise(resolve => { receive = resolve }),
  })
  const [start, rows] = vm.runInContext(code + '\n[startVideoReading, videoListRows]', ctx)
  const submission = start()
  assert.equal(painted.at(-1).length, 1, '新状态应替换同一篇的旧行和收藏队列行')
  assert.equal(painted.at(-1)[0].preparing, '正在准备内容…')
  openTab({ id: 2, url })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(painted.at(-1)[0].preparing, '正在识别图片文字…')
  recognize({ ok: true, text: '图片正文' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(painted.at(-1)[0].preparing, '正在获取推荐度…')
  receive({ ok: true, json: async () => ({ timestamp: 123 }) })
  await submission
  assert.equal(painted.at(-1)[0].pendingSince, 123)
  assert.equal(painted.at(-1)[0].pending, true)
  assert.equal(painted.at(-1)[0].recommendationPending, true, '笔记先求推荐度，再等读者选择是否深度代读')
  assert.equal(notices.length, 0, '准备与提交进度直接写进列表行')
  assert.equal(rows(history, ctx._videoSending.values(), queue)[0].pendingSince, 123, '旧列表返回时仍保留新任务')
  const running = rows([{ key, pending: true, progress: { total: 3 } }], ctx._videoSending.values(), [])
  assert.equal(running.length, 1)
  assert.equal(running[0].progress.total, 3, '主程序的分段进度出现后接手同一行')

  ctx._videoSending.clear()
  const retry = start()
  openTab({ id: 2, url })
  await new Promise(resolve => setImmediate(resolve))
  recognize({ ok: false, error: '图片读取失败' })
  await retry
  assert.equal(ctx._videoSending.has(key), false)
  assert.equal(notices.at(-1).message, '图片读取失败')
  assert.equal(notices.at(-1).error, true)
})

test('已有搜索词和滚动位置时，代读任务仍以普通列表行出现在顶部', () => {
  const sidebar = readFileSync(new URL('../../extension/sidebar.js', import.meta.url), 'utf8')
  const source = sidebar.slice(sidebar.indexOf('function videoListRows('), sidebar.indexOf('async function deleteVideoConversation('))
  const element = () => ({
    dataset: {}, children: [], classList: { add() {}, toggle() {} },
    append(...nodes) { this.children.push(...nodes) },
    appendChild(node) { this.append(node) },
    addEventListener() {},
  })
  const list = { ...element(), scrollTop: 150 }
  const search = { value: '早前收藏' }
  const key = 'video_BVtarget'
  const ctx = vm.createContext({
    document: {
      getElementById: id => ({ 'nb-video-list': list, 'nb-video-search': search }[id]),
      createElement: element,
    },
    window: {}, _nbTab: 'video', _videoHistory: [], _videoMetaCache: {}, _videoSource: null,
    _videoSending: new Map([[key, { key, title: '当前视频', preparing: '正在转写视频声音…', cover: 'cover.jpg' }]]),
    videoMetaKeyOfKey: () => '', videoMetaKeyOfSource: () => '',
    videoKindWords: () => ({ noun: '视频', measure: '支' }),
    videoSiteOfKey: () => ({ name: 'B 站' }), videoResultIsUnread: () => false,
  })
  vm.runInContext(source + '\npaintVideoHistory({ revealNewReading: true })', ctx)
  assert.equal(list.hidden, false)
  assert.equal(list.scrollTop, 0)
  assert.equal(list.children.length, 1)
  const [row] = list.children
  assert.equal(row.className, 'nv-item')
  assert.equal(row.dataset.title, '当前视频')
  assert.equal(row.children[1].children[1].children[0].textContent, '正在转写视频声音…')
  assert.equal(row.title, '')
  assert.equal(search.value, '早前收藏')
})

test('视频页签没有任何代读记录时也显示搜索框', () => {
  const sidebar = readFileSync(new URL('../../extension/sidebar.js', import.meta.url), 'utf8')
  const source = sidebar.slice(sidebar.indexOf('function videoListRows('), sidebar.indexOf('async function deleteVideoConversation('))
  const list = { hidden: false, innerHTML: '', scrollTop: 0 }
  const search = { value: '', hidden: true }
  const msg = { hidden: true, className: '', innerHTML: '' }
  const count = { hidden: false, textContent: '' }
  const ctx = vm.createContext({
    document: {
      getElementById: id => ({ 'nb-video-list': list, 'nb-video-search': search, 'nb-empty': msg, 'nb-books-count': count }[id]),
      createElement: () => ({}),
    },
    window: {}, _nbTab: 'video', _videoHistory: [], _videoSending: new Map(), _videoSource: null,
    _videoHistoryFailed: false, _videoHistoryLoading: false,
    syncVideoEmptyCopy() {}, renderVideoSites() { return '' },
  })
  vm.runInContext(source + '\npaintVideoHistory()', ctx)
  assert.equal(search.hidden, false, '一条记录都没有时搜索框也要显示')
  assert.equal(list.hidden, true, '列表仍让位给空态')
  assert.match(msg.innerHTML, /还没有代读记录/)
})


test('抖音和 B 站视频在语音转写完成前就显示代读进度', async () => {
  const sidebar = readFileSync(new URL('../../extension/sidebar.js', import.meta.url), 'utf8')
  const code = sidebar.slice(sidebar.indexOf('function videoListRows('), sidebar.indexOf('function paintVideoHistory('))
    + sidebar.slice(sidebar.indexOf('function videoNeedsAsr('), sidebar.indexOf('/** 卡片按状态换面貌'))
    + sidebar.slice(sidebar.indexOf('function videoConversationKey('),
      sidebar.indexOf("document.getElementById('nb-video-act')?.addEventListener"))
  const douyinId = '7697619165984855396'
  for (const [source, key] of [
    [{ site: 'douyin', douyinId, url: 'https://www.douyin.com/video/' + douyinId }, 'video_dy_' + douyinId],
    [{ site: 'bilibili', bvid: 'BVtarget', p: 2, asrFallback: true, url: 'https://www.bilibili.com/video/BVtarget?p=2' },
      'video_BVtarget_p2'],
  ]) {
    const painted = []
    let transcribed, request
    const ctx = vm.createContext({
      _videoSending: new Map(), _videoSource: { ...source, tabId: 2, title: '测试视频' },
      _backendAlive: true, _guidedReadingSupported: true, _videoRecommendationSupported: true, RECEIVER: 'http://localhost',
      localSpeech: { videoText: () => new Promise(resolve => { transcribed = resolve }) },
      async rememberVideoSourceMeta() {},
      paintVideoCard() {}, showToast() {}, refreshVideoHistory() {},
      paintVideoHistory() { painted.push(rows([], ctx._videoSending.values(), []).map(row => ({ ...row }))) },
      videoPendingInfo() { return null }, videoLabel: src => src.title,
      fetch: async (_url, options) => {
        request = JSON.parse(options.body)
        return { ok: true, json: async () => ({ timestamp: 123 }) }
      },
    })
    const [start, rows] = vm.runInContext(code + '\n[startVideoReading, videoListRows]', ctx)
    const task = start()
    assert.equal(painted.at(-1).length, 1)
    assert.equal(painted.at(-1)[0].key, key)
    assert.equal(painted.at(-1)[0].preparing, '正在转写视频声音…')
    assert.equal(request, undefined)
    transcribed({ text: '转写字幕' })
    await task
    assert.equal(request.bookId, key)
    assert.equal((request.videoRecommendation || request.guidedReading).text, '转写字幕')
    assert.equal(painted.at(-1)[0].pending, true)
  }
})
