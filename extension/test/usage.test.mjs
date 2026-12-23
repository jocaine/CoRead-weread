import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const script = readFileSync(new URL('../usage.js', import.meta.url), 'utf8')
function setup(enabled, installedWithFunnels) {
  const storage = { installedWithFunnels }
  const consents = []
  const controls = new Map()
  function element(id) {
    if (!controls.has(id)) controls.set(id, {
      isConnected: true, dataset: {}, addEventListener(type, cb) { this[type] = cb },
    })
    return controls.get(id)
  }
  const document = { hidden: false, getElementById: element, addEventListener(type, fn) { this[type] = fn } }
  const window = {}
  window.top = window
  const events = []
  let observer
  vm.runInNewContext(script, {
    document, window, crypto, location: { pathname: '/sidebar.html' }, navigator: {}, AbortSignal,
    getComputedStyle: () => ({ visibility: 'visible' }),
    chrome: { runtime: { getManifest: () => ({ version: '1.2.3' }) },
      storage: { onChanged: { addListener() {} }, local: {
        get: async key => ({ [key]: storage[key] }), set: async data => Object.assign(storage, data),
      } } },
    IntersectionObserver: class {
      constructor(fn) { observer = fn }
      observe() {}
      unobserve() {}
    },
    fetch: async (url, options) => {
      assert.equal(url, 'http://127.0.0.1:7239/usage')
      if (options.body) {
        const event = JSON.parse(options.body)
        if (event.name === 'consent') { enabled = event.enabled; consents.push(event) }
        else events.push(event)
      }
      return { ok: true, json: async () => ({ ready: true, enabled, pending: 0 }) }
    },
  })
  const show = id => observer([{ target: element(id), isIntersecting: true, intersectionRect: { width: 100, height: 50 } }])
  return { api: window.CoreadUsage, events, consents, show, element, document }
}

test('仅当天新安装首次授权带新人标记，旧版本、隔天授权和撤回重开均排除', async () => {
  const today = Math.floor((Date.now() + 8 * 3600000) / 86400000)
  for (const marker of [today, today - 1, true, undefined]) {
    const { api, element, consents, events } = setup(false, marker)
    await api.refresh()
    api.modelStatus(false)
    assert.deepEqual(events, [])
    assert.equal(element('usage-intro').hidden, false)
    await element('usage-toggle').click()
    assert.equal(element('usage-intro').hidden, true)
    api.modelStatus(false)
    api.modelStatus(true)
    api.modelStatus(true)
    assert.deepEqual(events.map(e => e.name), ['entry_visible', 'connected', 'model_missing', 'model_ready'])
    const binding = api.submit('favorite', 'douyin')
    assert.equal(events.at(-1).name, 'bind_submit')
    assert.equal(events.at(-1).flow, binding.flow)
    assert.equal(events.at(-1).surface, 'douyin')
    await element('usage-toggle').click()
    await element('usage-toggle').click()
    assert.deepEqual(consents.map(c => c.installedToday), [marker === today, false, false])
  }
})

test('使用统计默认关闭，点同意后才发动作，撤回后不再产生任务编号', async () => {
  const { api, element, events } = setup(false)
  await api.refresh()
  assert.equal(api.submit('question'), undefined)
  assert.deepEqual(events, [])
  await element('usage-toggle').click()
  const meta = api.submit('question')
  assert.equal(meta.mode, 'question')
  assert.equal(meta.flow.length, 36)
  assert.deepEqual(events.map(e => e.name), ['entry_visible', 'connected', 'submitted'])
  await element('usage-toggle').click()
  assert.equal(api.submit('question'), undefined)
  assert.equal(events.length, 3)
})

test('隐藏页面不算查看，同一本书多次渲染和输入不重复计，正文不会被发送', async () => {
  const { api, events, show, element, document } = setup(true)
  await api.refresh()
  for (let n = 0; n < 2; n++) {
    api.book('私密书名')
    show('input')
    element('input').input({ target: { value: '私密问题' } })
  }
  document.hidden = true
  api.view(element('answer'), 7, 'answer')
  show('answer')
  assert.equal(events.filter(e => e.name === 'view').length, 0)
  document.hidden = false
  document.visibilitychange()
  show('answer')
  assert.equal(events.filter(e => e.name === 'view').length, 1)
  assert.equal(events.filter(e => e.name === 'book_ready').length, 1)
  assert.equal(events.filter(e => e.name === 'input_started').length, 1)
  assert.doesNotMatch(JSON.stringify(events), /私密/)
})

test('书籍内三个范围分别记录，换书后重新计算入口', async () => {
  const { api, element, events, show } = setup(true)
  await api.refresh()
  for (const key of ['one','one','two']) {
    api.book(key)
    api.modes(element('fixed'), element('onward'), element('chapter'))
    for (const id of ['fixed','onward','chapter']) show(id)
  }
  assert.deepEqual(events.filter(e => e.name === 'mode_visible').map(e => e.mode),
    ['selection','onward','chapter','selection','onward','chapter'])
})
