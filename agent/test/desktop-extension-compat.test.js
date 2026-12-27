// 开发和打包都测仍接收更新的旧扩展。发版时还要验证包内的程序和页面。
// 只替代浏览器外壳、网络和模型，保存到内存，不读取用户的聊天记录。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import extensionSource from '../../installer/extension-source.cjs'

const repo = path.resolve(import.meta.dirname, '../..')
const stage = process.env.COREAD_STAGE_DIR
const programs = stage ? path.resolve(stage, 'internal') : repo
const receiver = path.join(programs, 'receiver')
const receiverCode = fs.readFileSync(path.join(receiver, 'index.js'), 'utf8')
const backend = path.join(programs, 'agent/lib')
const load = (dir, name) => import(pathToFileURL(path.join(dir, name + '.js')).href)

// 在独立测试进程中，后台从上架版读取共用文件，不覆盖工作区或启动用户的程序。
function useReleasedModules(browser) {
  const source = pathToFileURL(path.join(repo, 'extension') + path.sep).href
  const target = pathToFileURL(browser + path.sep).href
  return registerHooks({
    resolve(name, context, next) {
      if (name.startsWith('.') && context.parentURL?.startsWith('file:')) {
        const url = new URL(name, context.parentURL).href
        // 后台共用模块的唯一真源是 extension/shared/（由打包复制进包），不随旧扩展快照替换。
        if (url.startsWith(source) && !url.startsWith(source + 'shared/')) return next(target + url.slice(source.length), context)
      }
      return next(name, context)
    },
  })
}

function checkCopy(expected, actual, file) {
  const original = fs.readFileSync(path.join(expected, file))
  assert.ok(original.equals(fs.readFileSync(path.join(actual, file))), '随包扩展被改动 ' + file)
}

test('后台兼容仍接收更新的每一版浏览器扩展', async t => {
  const scratch = path.join(repo, 'test/scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const work = fs.mkdtempSync(path.join(scratch, 'extension-compat-'))
  t.after(() => {
    assert.equal(path.dirname(work), scratch)
    assert.equal(fs.lstatSync(work).isSymbolicLink(), false)
    fs.rmSync(work, { recursive: true, force: true })
  })
  const pages = new Map()
  for (const stable of extensionSource.supportedReleases()) {
    const dir = path.join(work, stable.version)
    extensionSource.stageExtension(repo, dir, { version: stable.version, stable })
    pages.set(stable.version, dir)
  }
  if (stage) {
    const dir = path.resolve(stage, 'extension')
    const { version } = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
    const plan = extensionSource.extensionPlan(repo)
    assert.equal(version, plan.version, '随包扩展版本不符')
    if (plan.stable) {
      // 相同版本必须真正来自已发行代码，不能拿改过的页面替旧版过关。
      const expected = pages.get(version)
      const files = fs.readdirSync(expected, { recursive: true }).sort()
      assert.deepEqual(fs.readdirSync(dir, { recursive: true }).sort(), files, '随包扩展文件清单不符')
      for (const file of files) {
        if (fs.statSync(path.join(expected, file)).isFile()) checkCopy(expected, dir, file)
      }
    }
    pages.set(version, dir)
    const shared = path.join(programs, 'extension', 'shared')
    const repoShared = path.join(repo, 'extension', 'shared')
    for (const file of fs.readdirSync(shared)) checkCopy(repoShared, shared, file)
  } else {
    const hooks = useReleasedModules(pages.values().next().value)
    t.after(() => hooks.deregister())
  }
  for (const [version, browser] of pages) {
    await t.test('扩展 ' + version, sub => checkVersion(sub, browser, version))
  }
})

async function checkVersion(t, browser, extensionVersion) {
  const { runGuidedReading } = await load(backend, 'guided-reading')
  const { createGuidedReadingRun } = await load(backend, 'guided-reading-graph')
  const { runOnwardReading } = await load(backend, 'onward-reading')
  const { createOnwardReadingRun } = await load(backend, 'onward-reading-graph')
  const { openChatStore } = await load(backend, 'chat-store')
  const { getReadingDocument } = await load(backend, 'guided-reading-document')
  // 读块规则只在后台；交代校验在前端（旧版在根目录，拆分后在 shared/）；切片函数在后台。
  const { readingBlocks } = await load(backend, 'guided-reading-blocks')
  const onwardDir = fs.existsSync(path.join(browser, 'onward-handoff-model.js')) ? browser : path.join(browser, 'shared')
  const onward = await load(onwardDir, 'onward-handoff-model')
  const validOnwardHandoff = onward.validOnwardHandoff
  const handoffPartsInSelection = onward.handoffPartsInSelection || (await load(backend, 'reply-annotations')).handoffPartsInSelection
  const { createFunnels } = await load(backend, 'usage-funnels')
  const desktopPackage = JSON.parse(fs.readFileSync(path.join(receiver, 'package.json'), 'utf8'))
  const js = fs.readFileSync(path.join(browser, 'sidebar.js'), 'utf8')

  // 侧栏按后台声明的能力决定哪些按钮能用。直接假设已连接会漏掉“新后台、旧按钮灰掉”。
  const connection = { _backendAlive: false, _guidedReadingSupported: false, _noteReadingSupported: false,
    _replyAnnotationsSupported: false, _onwardSupported: false }
  await t.test('侧栏能连上后台，仍识别代读、从这里替我读、笔记和引用', async () => {
    const start = receiverCode.indexOf("if (req.method === 'GET' && req.url.split('?')[0] === '/ping')")
    const end = receiverCode.indexOf('\n  }', start)
    assert.ok(start >= 0 && end > start)
    let info
    vm.runInNewContext('(() => {' + receiverCode.slice(start, end) + '}})()', {
      desktopPackage, req: { method: 'GET', url: '/ping' },
      res: { writeHead: status => assert.equal(status, 200), end: text => { info = JSON.parse(text) } },
    })
    assert.equal(info.desktopVersion, desktopPackage.version)
    const ping = js.slice(js.indexOf('async function pingOnce('), js.indexOf('function startPingLoop('))
    const env = vm.createContext({
      ...connection, RECEIVER: '', AbortController, setTimeout, clearTimeout,
      setBackendAlive(alive) { env._backendAlive = alive },
      fetch: async url => ({ ok: url === '/ping', json: async () => info }),
    })
    await vm.runInContext(ping + '\npingOnce()', env)
    for (const key of Object.keys(connection)) {
      connection[key] = env[key]
      assert.equal(connection[key], true, key)
    }
  })

  await t.test('扩展能识别桌面包名，能查到新版且不重复安装同版', async () => {
    const { parseExtensionRelease, selectDesktopUpdate } = await load(browser, 'desktop-update')
    const { version } = desktopPackage
    const file = 'CoRead-' + version + '-portable.zip'
    const desktop = { version, file, size: 100, sha256: 'a'.repeat(64) }
    const current = parseExtensionRelease({ extensionVersion, desktop }, extensionVersion)
    assert.equal(selectDesktopUpdate(current.desktop, { desktopVersion: '0.0.0' }).file, file)
    assert.equal(selectDesktopUpdate(current.desktop, { desktopVersion: version }), null)
  })

  async function submitVideo() {
    const script = js.slice(js.indexOf('function videoNeedsAsr('), js.indexOf('function syncVideoEmptyCopy('))
      + js.slice(js.indexOf('function videoConversationKey('), js.indexOf('async function retryVideoReading('))
    const video = { site: 'bilibili', bvid: 'BVtest', title: '备菜', url: 'https://www.bilibili.com/video/BVtest',
      text: '周末提前备菜，平时更快开饭。\n算上周日，整周耗时更长。' }
    const requests = []
    const ids = ['card', 'meta', 'title', 'hint', 'act']
    if (fs.readFileSync(path.join(browser, 'sidebar.html'), 'utf8').includes('id="nb-video-purpose"')) ids.push('purpose')
    const elements = Object.fromEntries(ids.map(id =>
      ['nb-video-' + id, { hidden: true, value: '', dataset: {}, querySelector: () => null }]))
    const env = vm.createContext({
      document: { getElementById: id => elements[id] }, _videoPageUrl: video.url, _nbTab: 'video', _freeMode: false,
      _videoLoading: false, _videoSource: video, _videoSending: new Map(), _videoTabId: 10,
      _videoRecommendationSupported: true,
      ...connection, RECEIVER: '',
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
    let guided
    if (message.videoRecommendation) {
      // 新版扩展先提交推荐度，深度代读由 /video-conversations 的 deep-read 触发；后台仍用同一份字幕。
      const rec = message.videoRecommendation
      assert.equal(rec.version, 1)
      assert.equal(rec.scope, 'video')
      assert.equal(rec.text, video.text)
      assert.equal(rec.input, '')
      guided = { version: 1, input: '', scope: 'video', text: rec.text, title: rec.title, sourceUrl: rec.sourceUrl }
    } else {
      guided = message.guidedReading
      assert.equal(guided.version, 1)
      assert.equal(guided.scope, 'video')
      assert.equal(guided.text, video.text)
      assert.equal(guided.input, '')
      assert.ok(!('intent' in guided))
    }
    const submitted = { ...message, guidedReading: guided }
    // 执行接收端真正保存请求的部分。曾在这里丢过字幕，直接把请求交给代读函数查不出来。
    const start = receiverCode.indexOf('const readingAnchors =', receiverCode.indexOf("url === '/chat'"))
    const end = receiverCode.indexOf('let replyAnnotations', start)
    assert.ok(start >= 0 && end > start)
    const saved = vm.runInNewContext(receiverCode.slice(start, end) + '\nguidedReading', { data: submitted })
    assert.equal(saved?.scope, 'video')
    assert.equal(saved.text, video.text)
    assert.equal(saved.title, video.title)
    assert.equal(saved.input, '')
    return { ...submitted, guidedReading: JSON.parse(JSON.stringify(saved)) }
  }

  async function read(start, options) {
    let meta
    const run = start({ ...options, onEvent: e => { if (e.type === 'guided-reading') meta = e.meta } })
    let result = await run.next()
    while (!result.done) result = await run.next()
    assert.ok(meta)
    return { content: result.value, meta: JSON.parse(JSON.stringify(meta)) }
  }

  await t.test('旧扩展没发使用统计授权，后台按默认开启记录并发送', async () => {
    const message = await submitVideo()
    let saved = 0, sent = 0
    const usage = createFunnels({
      env: { COREAD_ANALYTICS_ENDPOINT: 'https://analytics.example.test/events', COREAD_ANALYTICS_KEY: 'test' },
      load: () => undefined, save: () => { saved++ }, request: async () => { sent++ },
    })
    usage.accepted({ mode: 'favorite', surface: 'bilibili', flow: crypto.randomUUID() }, { id: 5, ts: Date.now() }, 'BVtest')
    await usage.flush()
    assert.equal(usage.status().ready, true)
    assert.equal(usage.status().enabled, true)
    assert.equal(saved, 1)
    assert.equal(sent, 1)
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
      result, sourceOnly: result.sourceOnly === true, embedded: false, isVideo: result.reading.scope === '整个视频', SRC: '字幕',
      $: id => id === 'reader-tab-label' ? label : { append() {} },
      make: () => ({ append() {} }), safeUrl: () => '', contentBlock: block => { subtitle = block },
    })
    assert.equal(label.textContent, '字幕')
    assert.equal(subtitle.text, text)
  }

  for (const graph of [true, false]) {
    const label = graph ? '分步执行' : '直接执行'
    for (const mode of ['report', 'guided']) {
      await t.test(label + (mode === 'report' ? ' · 整篇' : ' · 分段') + ' · 侧栏没填目的也能发视频，重开后可看判断和字幕', async t => {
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
      await t.test(label + ' · 从这里替我读，交还第 ' + at + ' 句时扩展能按交代反查原文', async () => {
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
}
