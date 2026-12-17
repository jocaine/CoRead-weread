import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const extension = new URL('../../extension/', import.meta.url)
const source = fs.readFileSync(new URL('guided-reading-entry.js', extension), 'utf8')

function setup({ opened = true, storageFails = false } = {}) {
  const calls = [], saved = {}, notices = []
  const ctx = {
    crypto: { randomUUID: () => 'req-1' }, Date, setTimeout() {},
    document: { createElement: () => ({ style: {}, textContent: '', remove() {} }), body: { appendChild: el => notices.push(el.textContent) } },
    chrome: {
      runtime: { sendMessage: async message => { calls.push(message); if (message.action === 'openPanel') return { opened }; throw Error('侧栏尚未加载') } },
      storage: { local: { set: async data => { if (storageFails) throw Error('扩展失效'); Object.assign(saved, data) } } },
    },
  }
  vm.runInNewContext(source, ctx)
  return { entry: ctx.CoreadGuidedReading, calls, saved, notices }
}

test('侧栏尚未加载时持久保存原文快照；不能自动打开时给出手动打开提示', async () => {
  for (const opened of [true, false]) {
    const { entry, calls, saved, notices } = setup({ opened })
    const ref = { selectedText: '  实际选中的正文  ', bookTitle: '来源标题', sourceUrl: 'https://example.com/a' }
    const result = await entry.openSelection(ref)
    ref.selectedText = '之后换了一段'
    assert.equal(result.ok, true)
    assert.equal(saved.pendingGuidedReading.ref.selectedText, '实际选中的正文')
    assert.equal(saved.pendingGuidedReading.ref.sourceUrl, 'https://example.com/a')
    assert.deepEqual(calls.map(x => x.action), ['openPanel', 'coreadOpenGuidedReading'])
    assert.equal(notices.length, opened ? 0 : 1)
    if (!opened) assert.match(notices[0], /打开 CoRead 侧栏/)
  }
})

test('空选区与过长选区不创建请求，保存失败明确提示', async () => {
  const { entry, calls, notices } = setup()
  assert.equal((await entry.openSelection({ selectedText: '' })).ok, false)
  assert.equal((await entry.openSelection({ selectedText: '字'.repeat(80001) })).ok, false)
  assert.equal(calls.length, 0)
  assert.equal(notices.length, 2)
  const failed = setup({ storageFails: true })
  assert.equal((await failed.entry.openSelection({ selectedText: '原文' })).ok, false)
  assert.match(failed.notices[0], /重新加载/)
})

test('微信读书、网页阅读源与PDF均先加载共用选段通道，再加载各自操作', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('manifest.json', extension), 'utf8'))
  for (const file of ['content.js', 'source-mia.js']) {
    const script = manifest.content_scripts.find(x => x.js.includes(file))
    assert.ok(script.js.indexOf('guided-reading-entry.js') < script.js.indexOf(file))
  }
  const readerHtml = fs.readFileSync(new URL('reader.html', extension), 'utf8')
  assert.match(readerHtml, /id="rd-tip-reading"/)
  assert.ok(readerHtml.indexOf('src="guided-reading-entry.js"') < readerHtml.indexOf('src="reader.js"'))
})

test('B站图文退出网页书籍，但保留选段 AI 代读', () => {
  const sourceMia = fs.readFileSync(new URL('source-mia.js', extension), 'utf8')
  const sidebar = fs.readFileSync(new URL('sidebar.js', extension), 'utf8')
  assert.match(sourceMia, /\{ name: 'bilibili', bookable: false,/, 'B站图文必须标明不可加入书籍')
  assert.match(sourceMia, /const BOOKABLE = SITE\.bookable !== false/, '站点要能按 bookable 关闭书籍动作')
  assert.match(sourceMia, /function resolveBinding\(list\) \{\s*\n\s*if \(!BOOKABLE\) return null/,
    '旧绑定在 B 站也必须失效，不能又从 storage 里认回一本书')
  assert.match(sourceMia, /function refreshPill\(\) \{[\s\S]{0,180}if \(!BOOKABLE\) \{[\s\S]{0,120}removeChild/,
    '页面的绑定胶囊不能在 B 站出现')
  assert.match(sourceMia, /btnGuided = makeEl\('button', 'cm-btn', 'AI 代读'\)/, '选段 AI 代读要保留')
  assert.match(sourceMia, /CoreadGuidedReading\.openSelection\(ref\)/, '选段入口仍然走共用代读通道')
  const webPageLine = sidebar.split(/\r?\n/).find(line => line.startsWith('const WEB_PAGE_RE = ')) || ''
  assert.ok(webPageLine.includes('marxists') && !webPageLine.includes('bilibili'),
    '侧栏「加入一本书」不能再把 B 站页面当网页阅读源')
})

test('PDF 阅读器把覆盖锚点交给侧栏，接收端按书列出结果（2026-12 结果入口搬家）', () => {
  const reader = fs.readFileSync(new URL('reader.js', extension), 'utf8')
  assert.match(reader, /anchors: hit\.anchors/, '划选那一刻的页内锚点必须随请求带走，否则重开书标不回范围')
  assert.match(reader, /\/guided-readings\?bookId=/, '阅读器要能从接收端读回这本书已有的代读')
  const receiver = fs.readFileSync(new URL('../../receiver/index.js', import.meta.url), 'utf8')
  const at = receiver.indexOf("=== '/guided-readings'")
  assert.ok(at > 0, '接收端要提供 /guided-readings')
  assert.match(receiver.slice(at, at + 400), /isExtensionOnly\(origin, req\)/, '结果摘要只给扩展页')
  const sidebar = fs.readFileSync(new URL('sidebar.js', extension), 'utf8')
  assert.match(sidebar, /function readingBelongsInReader/, 'rd_ 书的结果卡要在侧栏让位给书页上的入口')
})
