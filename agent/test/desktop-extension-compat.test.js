// 发版时传 COREAD_STAGE_DIR，直接运行包内的后台和随包扩展。平时用开发目录。
// 只替代浏览器外壳、网络和模型，保存到内存，不读取用户的聊天记录。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { pathToFileURL } from 'node:url'

const stage = process.env.COREAD_STAGE_DIR
const root = path.resolve(stage || path.join(import.meta.dirname, '../..'))
const browser = path.join(root, 'extension')
const backend = path.join(root, stage ? 'internal' : '', 'agent', 'lib')
const load = (dir, name) => import(pathToFileURL(path.join(dir, name + '.js')).href)
const { runGuidedReading } = await load(backend, 'guided-reading')
const { createGuidedReadingRun } = await load(backend, 'guided-reading-graph')
const { runOnwardReading } = await load(backend, 'onward-reading')
const { createOnwardReadingRun } = await load(backend, 'onward-reading-graph')
const { openChatStore } = await load(backend, 'chat-store')
const { getReadingDocument } = await load(backend, 'guided-reading-document')
const { readingBlocks } = await load(browser, 'guided-reading-model')
const { validOnwardHandoff, handoffPartsInSelection } = await load(browser, 'onward-handoff-model')
const { createFunnels } = await load(backend, 'usage-funnels')

test('随包扩展能识别桌面包名，能查到新版且不重复安装同版', async () => {
  const { parseExtensionRelease, selectDesktopUpdate } = await load(browser, 'desktop-update')
  const { version: extensionVersion } = JSON.parse(fs.readFileSync(path.join(browser, 'manifest.json'), 'utf8'))
  const { version } = JSON.parse(fs.readFileSync(path.join(root, stage ? 'internal' : '', 'receiver/package.json'), 'utf8'))
  const file = 'CoRead-' + version + '-portable.zip'
  const desktop = { version, file, size: 100, sha256: 'a'.repeat(64) }
  const current = parseExtensionRelease({ extensionVersion, desktop }, extensionVersion)
  assert.equal(selectDesktopUpdate(current.desktop, { desktopVersion: '0.0.0' }).file, file)
  assert.equal(selectDesktopUpdate(current.desktop, { desktopVersion: version }), null)
})

async function submitVideo() {
  const js = fs.readFileSync(path.join(browser, 'sidebar.js'), 'utf8')
  const script = js.slice(js.indexOf('function videoNeedsAsr('), js.indexOf('function syncVideoEmptyCopy('))
    + js.slice(js.indexOf('function videoConversationKey('), js.indexOf('async function retryVideoReading('))
  const video = { site: 'bilibili', bvid: 'BVtest', title: '备菜', url: 'https://www.bilibili.com/video/BVtest',
    text: '周末提前备菜，平时更快开饭。\n算上周日，整周耗时更长。' }
  const requests = []
  const elements = Object.fromEntries(['card', 'meta', 'title', 'hint', 'act', 'purpose'].map(id =>
    ['nb-video-' + id, { hidden: true, value: '', dataset: {}, querySelector: () => null }]))
  const env = vm.createContext({
    document: { getElementById: id => elements[id] }, _videoPageUrl: video.url, _nbTab: 'video', _freeMode: false,
    _videoLoading: false, _videoSource: video, _videoSending: new Map(), _videoTabId: 10,
    _guidedReadingSupported: true, _noteReadingSupported: true, _backendAlive: true, RECEIVER: '',
    effectiveBookBase() {}, syncVideoEmptyCopy() {}, biliArticle() {}, isDouyinNoteUrl() {}, xhsNoteId() {},
    videoLabel: src => src.title, videoPendingInfo: key => env._videoSending.get(key),
    paintVideoHistory() {}, refreshVideoHistory() {}, rememberVideoSourceMeta() {}, showToast: assert.fail,
    async fetch(url, options) {
      assert.equal(url, '/chat')
      requests.push(JSON.parse(options.body))
      return { ok: true, json: async () => ({ timestamp: 5 }) }
    },
  })
  vm.runInContext(script + '\npaintVideoCard()', env)
  await env.startVideoReading()
  assert.equal(requests.length, 1)
  const [message] = requests
  assert.equal(message.guidedReading.version, 1)
  assert.equal(message.guidedReading.scope, 'video')
  assert.equal(message.guidedReading.text, video.text)
  assert.equal(message.guidedReading.input, '')
  assert.ok(!('intent' in message.guidedReading))
  return message
}

async function read(start, options) {
  let meta
  const run = start({ ...options, onEvent: e => { if (e.type === 'guided-reading') meta = e.meta } })
  let result = await run.next()
  while (!result.done) result = await run.next()
  assert.ok(meta)
  return { content: result.value, meta: JSON.parse(JSON.stringify(meta)) }
}

test('旧扩展没发使用统计授权，后台不保存统计记录也不发送', async () => {
  const message = await submitVideo()
  let saved = 0, sent = 0
  const usage = createFunnels({
    env: { COREAD_DATAFINDER_APP_ID: '123', COREAD_DATAFINDER_APP_KEY: 'test' },
    load: () => undefined, save: () => { saved++ }, request: async () => { sent++ },
  })
  usage.accepted(message.usage, { id: 5, ts: Date.now() }, message.bookId)
  await usage.flush()
  assert.equal(usage.status().ready, true)
  assert.equal(usage.status().enabled, false)
  assert.equal(saved, 0)
  assert.equal(sent, 0)
})

// 整篇判断没有分段，完整字幕由结果页单独创建，不能把最后一段讲解当成字幕。
function checkSubtitleTab(result, text) {
  const page = fs.readFileSync(path.join(browser, 'guided-reading-page.js'), 'utf8')
  const start = page.indexOf("const hash = /^rd_", page.indexOf('buildToc(tocEntries('))
  const end = page.indexOf('showPage(pinnedPage)', start)
  assert.ok(start !== -1 && end > start)
  const label = {}
  let subtitle
  vm.runInNewContext(page.slice(start, end), {
    result, embedded: false, isVideo: result.reading.scope === '整个视频', SRC: '字幕',
    $: id => id === 'reader-tab-label' ? label : { append() {} },
    make: () => ({ append() {} }), safeUrl: () => '', contentBlock: block => { subtitle = block },
  })
  assert.equal(label.textContent, '字幕')
  assert.equal(subtitle.text, text)
}

for (const graph of [true, false]) {
  const label = graph ? '分步执行' : '直接执行'
  for (const mode of ['report', 'guided']) {
    test(label + (mode === 'report' ? ' · 整篇' : ' · 分段') + ' · 侧栏没填目的也能发视频，重开后可看判断和字幕', async t => {
      const message = await submitVideo()
      const request = message.guidedReading
      const body = '备菜能让平时早点开饭，算上周日却没有节省总时间。'
      const { content, meta } = await read(graph ? opts => createGuidedReadingRun(opts).run() : runGuidedReading, {
        message, request, prepareDiscussionReports: async () => ({ reports: [], discussions: [] }),
        complete: async ({ kind }) => {
          if (kind.startsWith('视频')) throw Error('保留原字幕')
          if (kind === '代读分段') return JSON.stringify(mode === 'report'
            ? { mode, claim: '备菜', reason: '同一个问题' }
            : { mode, reason: '两处证据', points: [{ cut: 1, claim: '工作日' }, { cut: 2, claim: '整周' }] })
          if (kind === '代读段落观点') {
            return JSON.stringify({ kind: 'read', title: '备菜', reason: '留意统计的时段', body, usedDiscussionIds: [] })
          }
          assert.equal(kind, '代读视频总体判断')
          return JSON.stringify({ body, usedDiscussionIds: [] })
        },
      })
      const store = openChatStore(':memory:')
      t.after(() => store.close())
      const id = store.insertMessage({ conv: message.bookId, role: 'assistant', content, ts: Date.now(),
        status: 'ok', payload: { guidedReading: meta } })
      const doc = getReadingDocument(store, id)
      const blocks = readingBlocks(doc.reading, doc.content)
      assert.deepEqual(blocks, doc.blocks)
      assert.equal(blocks.find(b => b.id === (mode === 'report' ? 'intro' : 'section-0')).text, body)
      assert.equal(doc.reading.sourceText, request.text)
      if (mode === 'guided') {
        assert.deepEqual(blocks.filter(b => b.kind === 'source').map(b => b.text), request.text.split('\n'))
      }
      checkSubtitleTab(doc, request.text)
    })
  }

  for (const at of [1, 2]) {
    test(label + ' · 从这里替我读，交还第 ' + at + ' 句时扩展能按交代反查原文', async () => {
      const lead = '接着看她要做什么。'
      const parts = at === 1 ? [] : [{ text: '她进了房间。', kind: 'covered', sourceIds: [1] }]
      const { content, meta } = await read(graph ? opts => createOnwardReadingRun(opts).run() : runOnwardReading, {
        message: { bookId: 'book', selectedText: '她走进' },
        request: { version: 1, scope: 'onward', input: at === 1 ? '' : '她接下来做了什么？' },
        chapterText: () => '她走进房间。她拉开抽屉。她取出手稿。',
        complete: async ({ kind }) => JSON.stringify(kind === '自主代读判断'
          ? { action: 'stop', at, reason: '读者需要自己读这个动作。' } : { parts, lead }),
      })
      assert.equal(content, (parts[0]?.text || '') + lead)
      const checked = validOnwardHandoff(meta.handoff, content)
      assert.ok(checked)
      assert.equal(checked.version, 1)
      assert.ok(!('lead' in meta.handoff))
      const [last] = handoffPartsInSelection(checked, content.length - lead.length, content.length)
      assert.deepEqual(last.sourceIds, [at])
      assert.equal(checked.units.find(u => u.id === at).text, meta.resume.selectedText)
      assert.equal(meta.resume.selectedText, at === 1 ? '她走进房间。' : '她拉开抽屉。')
    })
  }
}
