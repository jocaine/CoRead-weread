import test from 'node:test'
import assert from 'node:assert/strict'
import { installFavoriteBackground, parseFavoriteId } from '../favorite-background.js'

test('只接受收藏夹编号和 B 站收藏夹链接', () => {
  assert.equal(parseFavoriteId('123456'), '123456')
  assert.equal(parseFavoriteId('https://space.bilibili.com/42/favlist?fid=123'), '123')
  assert.equal(parseFavoriteId('https://www.bilibili.com/list/ml456?bvid=BVtest'), '456')
  for (const input of ['https://evil.com/?fid=123', 'https://bilibili.com.evil.com/?fid=123', '0', 'BV123', 'https://www.bilibili.com/video/BV123']) assert.equal(parseFavoriteId(input), null)
})

test('绑定、增量发现、关侧栏后自动提交、失败重试和重启去重', async () => {
  const oldChrome = globalThis.chrome, oldFetch = globalThis.fetch
  let stored = {}, listener, alarmListener, history = [], posts = [], failure = false
  let items = [{ bvid: 'BVold', title: '旧视频' }]
  let alarms = new Map(), alarmCreates = 0
  globalThis.chrome = {
    storage: { local: {
      get: async key => structuredClone({ [key]: stored[key] }),
      set: async value => { Object.assign(stored, structuredClone(value)) },
      remove: async key => { delete stored[key] },
    } },
    tabs: { query: async () => [{ id: 1 }], sendMessage: async (_, msg) => {
      if (msg.action === 'coreadFavoritePage') return { ok: true, title: '待读', more: false, items }
      if (failure) return { ok: false, error: '字幕还没生成' }
      return { ok: true, text: '真实字幕', title: '新视频' }
    } },
    runtime: { getURL: () => 'chrome-extension://test/',
      onMessage: { addListener: fn => { listener = fn } }, onStartup: { addListener() {} }, onInstalled: { addListener() {} } },
    alarms: { create: async (name, value) => { alarmCreates++; alarms.set(name, value) },
      get: async name => alarms.get(name), clear: async name => alarms.delete(name),
      onAlarm: { addListener: fn => { alarmListener = fn } } },
  }
  globalThis.fetch = async (url, init) => {
    if (url.endsWith('/video-conversations')) return { ok: true, json: async () => ({ videos: history }) }
    const body = JSON.parse(init.body)
    posts.push(body)
    history.push({ key: body.bookId, pending: false })
    return { ok: true, json: async () => ({ ok: true }) }
  }
  const command = message => new Promise(resolve => listener({ action: 'coreadFavoriteBinding', ...message }, { url: 'chrome-extension://test/sidebar.html', tab: { id: 99 } }, resolve))
  try {
    installFavoriteBackground()
    assert.equal(listener({ action: 'coreadFavoriteBinding', operation: 'bind', input: '123' }, { url: 'https://www.bilibili.com/', tab: { id: 1 } }, () => assert.fail('网页不能修改绑定')), undefined)
    assert.equal((await command({ operation: 'bind', input: '123' })).ok, true)
    assert.equal(stored.coreadFavoriteBinding.jobs.BVold.status, 'ignored')
    items.push({ bvid: 'BVnew', title: '新视频' })
    await command({ operation: 'check' })
    assert.equal(posts.length, 1)
    assert.equal(posts[0].bookId, 'video_BVnew')
    assert.equal(posts[0].guidedReading.text, '真实字幕')
    assert.equal(posts[0].guidedReading.sourceUrl, 'https://www.bilibili.com/video/BVnew')
    await command({ operation: 'check' })
    assert.equal(posts.length, 1)
    items.push({ bvid: 'BVretry', title: '待字幕视频' })
    failure = true
    await command({ operation: 'check' })
    assert.match(stored.coreadFavoriteBinding.jobs.BVretry.error, /字幕/)
    assert.equal(stored.coreadFavoriteBinding.jobs.BVretry.status, 'waiting')
    failure = false
    await command({ operation: 'check' })
    assert.equal(posts.length, 2)
    // 模拟远端已经接收，但浏览器还没来得及保存 submitted 就被关闭。
    stored.coreadFavoriteBinding.jobs.BVretry.status = 'waiting'
    installFavoriteBackground()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(alarmCreates, 1, '后台唤醒不能不断重设闹钟形成六秒循环')
    await command({ operation: 'check' })
    assert.equal(posts.length, 2, '远端已有记录时不能重复提交')
    history.push({ key: 'video_busy', pending: true })
    items.push({ bvid: 'BVlater', title: '排队视频' })
    await command({ operation: 'check' })
    assert.equal(posts.length, 2, '已有视频在代读时等待')
    history = history.filter(v => !v.pending)
    alarmListener({ name: 'coreadFavoritePoll' })
    for (let i = 0; i < 20 && posts.length < 3; i++) await new Promise(resolve => setTimeout(resolve, 1))
    assert.equal(posts.length, 3, '无需侧栏，通过定时检查也能提交')
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal((await command({ operation: 'unbind' })).state, null)
    assert.equal(alarms.size, 0)
    assert.equal((await command({ operation: 'bind', input: '123', includeExisting: true })).ok, true)
    assert.equal(stored.coreadFavoriteBinding.jobs.BVold.status, 'waiting', '用户勾选后才补读已有收藏')
    assert.equal((await command({ operation: 'bind', input: 'https://evil.com/?fid=123' })).ok, false)
    assert.equal(stored.coreadFavoriteBinding.id, '123', '绑定失败保留原绑定')
  } finally { globalThis.chrome = oldChrome; globalThis.fetch = oldFetch }
})
