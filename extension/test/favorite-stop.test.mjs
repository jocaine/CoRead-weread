import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { installFavoriteBackground } from '../favorite-background.js'
import { transcribeOffscreen } from '../offscreen-transcribe.js'

function hiddenPage(t, transcribeVideo) {
  const previous = globalThis.chrome
  t.after(() => { globalThis.chrome = previous })
  let receive, open = false
  const event = { addListener() {} }
  const runtime = {
    id: 'test', getURL: () => 'chrome-extension://test/',
    onStartup: event, onInstalled: event,
    onMessage: { addListener: fn => { receive = fn } },
    async sendMessage(msg) {
      if (msg.action === 'coreadFavoritePreparing') return
      assert.ok(open)
      return new Promise(resolve => receive(msg, { id: runtime.id }, resolve))
    },
  }
  globalThis.chrome = {
    runtime,
    offscreen: {
      hasDocument: async () => open,
      async createDocument() { assert.equal(open, false); open = true },
      async closeDocument() { open = false },
    },
  }
  vm.runInNewContext(readFileSync(new URL('../speech-background.js', import.meta.url), 'utf8'),
    { chrome, AbortController, localSpeech: { transcribeVideo } })
}

test('收藏停止只中断指定视频，其他平台继续使用隐藏页', { timeout: 3000 }, async t => {
  const pending = new Map()
  const ready = Promise.withResolvers()
  hiddenPage(t, async (_, key, signal) => {
    const result = Promise.withResolvers()
    pending.set(key, { signal, ...result })
    signal.addEventListener('abort', () => result.reject(signal.reason), { once: true })
    if (pending.size === 2) ready.resolve()
    return result.promise
  })
  const first = new AbortController(), second = new AbortController()
  const a = transcribeOffscreen({}, 'video_BVfirst', '失败', first.signal)
  const b = transcribeOffscreen({}, 'video_dy_7699690218581364965', '失败', second.signal)
  await ready.promise
  first.abort()
  await assert.rejects(a, { name: 'AbortError' })
  assert.equal(pending.get('video_BVfirst').signal.aborted, true)
  const other = pending.get('video_dy_7699690218581364965')
  assert.equal(other.signal.aborted, false)
  assert.equal(await chrome.offscreen.hasDocument(), true)
  other.resolve({ text: '第二条成功' })
  assert.equal((await b).text, '第二条成功')
  assert.equal(await chrome.offscreen.hasDocument(), false)
})

test('收藏主动停止被保存，晚到的识别结果不提交，下一次检查不再重试', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers(), late = Promise.withResolvers()
  let runs = 0, posts = 0, items = [], listener
  hiddenPage(t, async (_, key, signal) => {
    runs++
    started.resolve(signal)
    return late.promise
  })
  const store = {}
  chrome.runtime.onMessage = { addListener(fn) { listener = fn } }
  chrome.storage = { local: {
    get: async key => structuredClone({ [key]: store[key] }),
    set: async data => Object.assign(store, structuredClone(data)),
  } }
  chrome.alarms = { get: async () => null, create: async () => {}, clear: async () => {}, onAlarm: { addListener() {} } }
  chrome.tabs = {
    query: async () => [{ id: 1, url: 'https://www.bilibili.com/' }],
    async sendMessage(id, msg) {
      if (msg.action === 'coreadFavoritePage') return { ok: true, title: '收藏夹', more: false, items }
      if (msg.action === 'coreadVideoTranscript') return { ok: false, fallback: true }
      if (msg.action === 'coreadVideoAudio') return { ok: true, addresses: ['https://a.bilivideo.com/test'] }
      assert.fail(msg.action)
    },
  }
  const previous = globalThis.fetch
  t.after(() => { globalThis.fetch = previous })
  globalThis.fetch = async url => {
    if (url.endsWith('/chat')) posts++
    return Response.json({ videos: [], transcript: null, ok: true })
  }
  installFavoriteBackground()
  const command = (operation, id) => new Promise(resolve => listener({
    action: 'coreadFavoriteBinding', operation, input: '123', id,
  }, { url: 'chrome-extension://test/sidebar.html' }, resolve))
  assert.ok((await command('bind')).ok)
  items = [{ bvid: 'BVstop', title: '停止测试' }]
  const checking = command('check')
  const signal = await started.promise
  assert.equal((await command('stop', 'BVunrelated')).ok, false)
  assert.equal(signal.aborted, false)
  assert.ok((await command('stop', 'BVstop')).ok)
  assert.equal(signal.aborted, true)
  assert.equal(store.coreadFavoriteBinding.jobs.BVstop.status, 'stopped')
  late.resolve({ text: '用户已停止' })
  await checking
  assert.ok((await command('check')).ok)
  assert.equal(posts, 0)
  assert.equal(runs, 1)
  assert.equal(store.coreadFavoriteBinding.jobs.BVstop.status, 'stopped')
})
