import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../../extension/sidebar.js', import.meta.url), 'utf8')
const helper = source.slice(source.indexOf('function addRetryButton('), source.indexOf('function renderCompleteAssistant('))

test('失败回复按钮：复用问题身份，提交成功撤掉旧失败气泡；提交失败可以再次点击', async () => {
  let click, request, waiting, shown, removed = 0, reject = true
  const pendingRefs = []
  const ref = { bookId: 'bookA', bookTitle: '原书', chapter: '原章', selectedText: '原引用' }
  const button = { addEventListener: (_, fn) => { click = fn } }
  const box = { appendChild: el => assert.equal(el, button) }
  const context = vm.createContext({
    document: { createElement: () => button }, RECEIVER: 'http://localhost',
    _pendingRefs: pendingRefs,
    parseRefFromContent: () => null,
    isAnswerInFlight: () => false,
    fetch: async (url, opts) => {
      request = { url, body: JSON.parse(opts.body) }
      if (reject) throw Error('服务未启动')
      return { ok: true, json: async () => ({ timestamp: 123, bookKey: 'bookA', content: '原问题', ref }) }
    },
    startWaiting: (...args) => { waiting = args },
    showThinking: book => { shown = book },
  })
  vm.runInContext(helper + '\naddRetryButton', context)({ querySelector: () => box, remove: () => { removed++ } }, 42)
  await click()
  assert.equal(button.disabled, false)
  assert.equal(button.title, '服务未启动')
  assert.equal(removed, 0, '提交失败：旧失败气泡保留，按钮还能再点')
  reject = false
  await click()
  assert.deepEqual(request, { url: 'http://localhost/chat-retry', body: { replyId: 42 } })
  assert.deepEqual(waiting, [null, 'bookA', '原问题'])
  assert.equal(shown, 'bookA')
  assert.equal(pendingRefs.length, 1, '失败提交不入队，成功提交只入队一次')
  assert.equal(pendingRefs[0].ref, ref, '重试的引用进入回复显示队列')
  assert.equal(context._awaitTs, 123)
  assert.equal(button.disabled, true)
  assert.equal(removed, 1, '提交成功：旧失败气泡当场撤掉（重试结果回来时不会和回答并存、越点越多）')
})
