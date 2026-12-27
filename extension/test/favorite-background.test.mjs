import test from 'node:test'
import assert from 'node:assert/strict'
import { installFavoriteBackground, parseFavoriteId } from '../favorite-background.js'
import { parseXhsBoard, xhsNoteUrl } from '../favorite-xhs.js'

test('只接受收藏夹编号和 B 站收藏夹链接', () => {
  assert.equal(parseFavoriteId('123456'), '123456')
  assert.equal(parseFavoriteId('https://space.bilibili.com/42/favlist?fid=123'), '123')
  assert.equal(parseFavoriteId('https://www.bilibili.com/list/ml456?bvid=BVtest'), '456')
  for (const input of ['https://evil.com/?fid=123', 'https://bilibili.com.evil.com/?fid=123', '0', 'BV123', 'https://www.bilibili.com/video/BV123']) assert.equal(parseFavoriteId(input), null)
})

test('小红书专辑只接受专辑链接，保留打开参数', () => {
  const url = 'https://www.xiaohongshu.com/board/board-123?xsec_token=test'
  assert.deepEqual(parseXhsBoard(url + '#notes'), { id: 'board-123', url })
  for (const value of ['123', 'https://www.xiaohongshu.com/explore/board-123', url.replace('.com', '.com.test')]) {
    assert.equal(parseXhsBoard(value), null)
  }
})

test('小红书笔记地址必须带签名参数（裸 /explore 会被平台拦）', () => {
  const id = 'a'.repeat(24)
  assert.equal(xhsNoteUrl(id, ''), '')
  assert.equal(xhsNoteUrl('not-a-note', 'tk'), '')
  const url = new URL(xhsNoteUrl(id, 'tk+/='))
  assert.equal(url.origin, 'https://www.xiaohongshu.com')
  assert.equal(url.pathname, '/discovery/item/' + id)
  assert.equal(url.searchParams.get('xsec_token'), 'tk+/=')
  assert.equal(url.searchParams.get('xsec_source'), 'pc_share')
  assert.equal(url.searchParams.get('source'), 'webshare')
})

test('同一个小红书专辑的图文、视频分别送入代读，与 B 站绑定共存', async () => {
  const oldChrome = globalThis.chrome, oldFetch = globalThis.fetch
  const listeners = [], tabs = new Map(), history = [], requests = [], metadata = {}
  const store = { coreadFavoriteBinding: { id: '123', jobs: {} } }
  const ids = ['a'.repeat(24), 'b'.repeat(24)]
  const token = id => 'tk-' + id.slice(0, 8)
  // 真实的专辑列表返回带签名的地址；裸 /explore 地址会被平台 302 到 404
  const noteUrl = id => xhsNoteUrl(id, token(id))
  let items = [], nextTab = 0, noteVersion = 0, complete = true
  globalThis.chrome = {
    storage: { local: {
      get: async key => structuredClone({ [key]: store[key] }),
      set: async value => Object.assign(store, structuredClone(value)),
      remove: async key => { delete store[key] },
    } },
    tabs: {
      create: async ({ url, active }) => {
        assert.equal(active, false)
        const id = ++nextTab
        tabs.set(id, { url, status: 'complete' })
        return { id }
      },
      get: async id => tabs.get(id),
      remove: async id => tabs.delete(id),
      sendMessage: async (id, msg) => {
        if (msg.action === 'coreadXhsFavoritePage') return { ok: true, title: '待读专辑', items, complete, ordered: complete }
        assert.equal(msg.action, 'coreadXhsNote')
        const [noteId] = tabs.get(id).url.match(/[a-f0-9]{24}/)
        assert.equal(tabs.get(id).url, noteUrl(noteId))
        const kind = noteId === ids[0] ? 'note' : 'video'
        return { ok: true, kind, noteId, text: kind === 'note' ? '图文正文' : '视频字幕',
          cover: 'https://example.test/' + noteId + '.jpg' }
      },
    },
    runtime: { getURL: () => 'chrome-extension://test/', onMessage: { addListener: fn => listeners.push(fn) },
      onStartup: { addListener() {} }, onInstalled: { addListener() {} } },
    alarms: { get: async () => ({}), create: async () => {}, clear: async () => {}, onAlarm: { addListener() {} } },
  }
  const ok = data => ({ ok: true, json: async () => data })
  globalThis.fetch = async (url, init) => {
    if (url.endsWith('/video-conversations')) return ok({ videos: history })
    if (url.endsWith('/ping')) return ok({ noteReadingVersion: noteVersion, videoRecommendationVersion: 1 })
    const body = JSON.parse(init.body)
    if (url.endsWith('/video-meta')) {
      for (const [key, entry] of Object.entries(body.entries)) {
        if (entry.cover) metadata[key] = entry
      }
      return ok({ entries: metadata })
    }
    assert.ok(metadata[body.bookId.slice(6)]?.cover)
    requests.push(body)
    history.push({ key: body.bookId, pending: true })
    return ok({})
  }
  const command = (operation, input) => new Promise(resolve => {
    for (const listener of listeners) {
      listener({ action: 'coreadFavoriteBinding', site: 'xiaohongshu', operation, input },
        { url: 'chrome-extension://test/sidebar.html' }, resolve)
    }
  })
  try {
    installFavoriteBackground()
    installFavoriteBackground('xiaohongshu')
    assert.equal((await command('bind', 'https://www.xiaohongshu.com/board/abc')).ok, true)
    items = ids.map(id => ({ url: noteUrl(id), token: token(id), title: id }))
    await command('check')
    assert.equal(requests.length, 1, '旧主程序不支持图文，不阻塞同轮发现的视频')
    assert.equal(requests[0].bookId, 'video_xhs_' + ids[1])
    assert.match(store.coreadXhsFavoriteBinding.jobs[ids[0]].error, /重启主程序/)
    noteVersion = 1
    await command('check')
    assert.equal(requests.length, 2, '同一次发现的两项都先交主程序获取推荐度，不等下一次检查')
    assert.ok(requests.every(r => !r.guidedReading && r.videoRecommendation?.version === 1), '自动检出不能绕过推荐度直接提交深度代读')
    const byBook = new Map(requests.map(r => [r.bookId, r]))
    assert.deepEqual([ids[0], ids[1]].map((id, i) => {
      const r = byBook.get('video_xhs_' + id)
      return [r.bookId, r.videoRecommendation.scope, r.videoRecommendation.text, r.videoRecommendation.sourceUrl]
    }), [
      ['video_xhs_' + ids[0], 'note', '图文正文', noteUrl(ids[0])],
      ['video_xhs_' + ids[1], 'video', '视频字幕', noteUrl(ids[1])],
    ])
    await command('check')
    assert.equal(requests.length, 2, '已提交项不重复投递')
    const [first, second] = items
    const job = () => store.coreadXhsFavoriteBinding.jobs[ids[0]]
    complete = false
    items = [second]
    await command('check')
    items = [first, second]
    await command('check')
    assert.equal(job().status, 'submitted', '只读到部分列表时，没看到的笔记不能算移出')
    complete = true
    items = [second]
    await command('check')
    assert.equal(job().status, 'removed')
    items = [first, second]
    await command('check')
    assert.equal(job().status, 'submitted', '重新加入的笔记当场提交，不等下一次发现轮询')
    assert.equal(requests.length, 3)
    assert.equal(requests[2].bookId, 'video_xhs_' + ids[0], '重新代读仍保存在原对话里')
    for (const v of history) v.pending = false
    await command('check')
    assert.equal(requests.length, 3, '同一次加入只提交一遍')
    // 两次检查都能看到这篇笔记，但它加回时被挪到了上次尾项之后。
    complete = false
    items = [second, first]
    await command('check')
    assert.equal(requests.length, 3, '部分清单即使顺序有变化，也不能触发重读')
    complete = true
    assert.match((await command('check')).outcome, /已提交/)
    assert.equal(requests.length, 4)
    assert.equal(requests[3].bookId, 'video_xhs_' + ids[0])
    for (const v of history) v.pending = false
    await command('check')
    assert.equal(requests.length, 4, '上次尾项随完整检查更新，下一轮不再重读')
    assert.equal(tabs.size, 0, '关闭扩展自动打开的标签页')
    assert.equal((await command('unbind')).state, null)
    assert.equal(store.coreadFavoriteBinding.id, '123')
  } finally { globalThis.chrome = oldChrome; globalThis.fetch = oldFetch }
})

test('专辑列表没给签名时，退回点卡片拿签名地址再代读', async () => {
  const oldChrome = globalThis.chrome, oldFetch = globalThis.fetch
  const listeners = [], tabs = new Map(), history = [], requests = [], metadata = {}
  const store = {}
  const id = 'c'.repeat(24)
  const token = 'tk-' + id.slice(0, 8)
  const signed = xhsNoteUrl(id, token)
  const bare = 'https://www.xiaohongshu.com/explore/' + id
  let items = [], nextTab = 0
  globalThis.chrome = {
    storage: { local: {
      get: async key => structuredClone({ [key]: store[key] }),
      set: async value => Object.assign(store, structuredClone(value)),
      remove: async key => { delete store[key] },
    } },
    tabs: {
      query: async () => [...tabs.entries()].map(([tabId, tab]) => ({ id: tabId, url: tab.url })),
      create: async ({ url, active }) => {
        assert.equal(active, false)
        const tabId = ++nextTab
        tabs.set(tabId, { url, status: 'complete' })
        return { id: tabId }
      },
      get: async tabId => tabs.get(tabId),
      remove: async tabId => tabs.delete(tabId),
      sendMessage: async (tabId, msg) => {
        if (msg.action === 'coreadXhsFavoritePage') return { ok: true, title: '待读专辑', items }
        if (msg.action === 'coreadXhsOpenNote') {
          // 模拟小红书自己的点击逻辑：点完地址栏里出现带签名的地址
          assert.equal(msg.noteId, id)
          tabs.get(tabId).url = signed
          return { ok: true }
        }
        assert.equal(msg.action, 'coreadXhsNote')
        // 裸地址在真实平台上会落到 404 页；只有带签名地址才读得到内容
        if (!tabs.get(tabId).url.includes('xsec_token=')) return { ok: false, error: '小红书未能打开目标页面' }
        assert.equal(tabs.get(tabId).url, signed)
        return { ok: true, kind: 'note', noteId: id, text: '图文正文', cover: 'https://example.test/x.jpg' }
      },
    },
    runtime: { getURL: () => 'chrome-extension://test/', onMessage: { addListener: fn => listeners.push(fn) },
      onStartup: { addListener() {} }, onInstalled: { addListener() {} } },
    alarms: { get: async () => ({}), create: async () => {}, clear: async () => {}, onAlarm: { addListener() {} } },
  }
  const ok = data => ({ ok: true, json: async () => data })
  globalThis.fetch = async (url, init) => {
    if (url.endsWith('/video-conversations')) return ok({ videos: history })
    if (url.endsWith('/ping')) return ok({ noteReadingVersion: 1, videoRecommendationVersion: 1 })
    const body = JSON.parse(init.body)
    if (url.endsWith('/video-meta')) {
      for (const [key, entry] of Object.entries(body.entries)) if (entry.cover) metadata[key] = entry
      return ok({ entries: metadata })
    }
    requests.push(body)
    history.push({ key: body.bookId, pending: true })
    return ok({})
  }
  const command = (operation, input) => new Promise(resolve => {
    for (const listener of listeners) {
      listener({ action: 'coreadFavoriteBinding', site: 'xiaohongshu', operation, input },
        { url: 'chrome-extension://test/sidebar.html' }, resolve)
    }
  })
  try {
    installFavoriteBackground('xiaohongshu')
    assert.equal((await command('bind', 'https://www.xiaohongshu.com/board/abc')).ok, true)
    items = [{ id, url: bare, title: '没有签名的笔记' }]
    await command('check')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].videoRecommendation.text, '图文正文')
    assert.equal(requests[0].videoRecommendation.sourceUrl, signed, '提交的出处要用带签名的地址')
    assert.equal(store.coreadXhsFavoriteBinding.jobs[id].noteUrl, signed, '把点出来的签名地址缓存下来，下次不用再点')
    assert.equal(tabs.size, 0, '点卡片打开的标签页要关掉')
  } finally { globalThis.chrome = oldChrome; globalThis.fetch = oldFetch }
})

test('抖音绑定跳过存量、新增视频转写后仅提交一次并关闭后台页', async () => {
  const oldChrome = globalThis.chrome, oldFetch = globalThis.fetch
  const store = {}, posts = [], tabs = new Map()
  let listener, nextId = 0, offscreen = false, complete = false
  const item = id => ({ id, title: '抖音收藏视频', url: 'https://www.douyin.com/video/' + id })
  const items = [item('7520239167684250943')]
  const event = { addListener() {}, removeListener() {} }
  globalThis.chrome = {
    storage: { local: {
      get: async key => structuredClone({ [key]: store[key] }),
      set: async data => Object.assign(store, structuredClone(data)),
    } },
    tabs: {
      create: async options => {
        const tab = { ...options, id: ++nextId, status: 'complete' }
        tabs.set(tab.id, tab)
        return tab
      },
      get: async id => tabs.get(id),
      update: async (id, changes) => Object.assign(tabs.get(id), changes),
      remove: async id => tabs.delete(id),
      onActivated: event,
    },
    scripting: { executeScript: async ({ target, args }) => {
      const page = tabs.get(target.tabId)
      assert.equal(page.active, false)
      if (page.url.includes('showTab=favorite_collection')) {
        assert.deepEqual(args, ['全部收藏'])
        return [{ result: { title: '全部收藏', items, complete, ordered: complete } }]
      }
      assert.ok(items.some(item => page.url === item.url))
      assert.equal(page.muted, true)
      return [{ result: { address: 'https://test.douyinvod.com/clip.mp4', duration: 12 } }]
    } },
    offscreen: {
      hasDocument: async () => offscreen,
      createDocument: async () => { offscreen = true },
      closeDocument: async () => { offscreen = false },
    },
    runtime: {
      getURL: () => 'chrome-extension://test/', onMessage: { addListener: fn => { listener = fn } },
      onStartup: event, onInstalled: event,
      sendMessage: async msg => {
        assert.ok(offscreen)
        assert.equal(msg.action, 'coreadTranscribeFavorite')
        assert.ok(items.some(item => msg.key === 'video_dy_' + item.id))
        return { text: '转写正文' }
      },
    },
    alarms: { get: async () => null, create: async () => {}, onAlarm: event },
  }
  globalThis.fetch = async (url, init) => {
    if (url.endsWith('/ping')) return { ok: true, json: async () => ({ noteReadingVersion: 1, videoRecommendationVersion: 1 }) }
    if (url.includes('/video-transcript?')) return { ok: true, json: async () => ({ transcript: null }) }
    if (url.endsWith('/chat')) posts.push(JSON.parse(init.body))
    return { ok: true, json: async () => ({ videos: posts.map(p => ({ key: p.bookId })), entries: {} }) }
  }
  try {
    installFavoriteBackground('douyin')
    const command = operation => new Promise(resolve => listener({
      action: 'coreadFavoriteBinding', site: 'douyin', operation, input: '全部收藏',
    }, { url: 'chrome-extension://test/sidebar.html' }, resolve))
    assert.equal((await command('bind')).ok, true)
    items.push(item('7697619165984855396'))
    await command('check')
    await command('check')
    assert.equal(posts.length, 1)
    assert.equal(posts[0].bookId, 'video_dy_' + items[1].id)
    assert.equal(posts[0].videoRecommendation.text, '转写正文')
    assert.equal(posts[0].videoRecommendation.sourceUrl, items[1].url)
    const [second] = items.splice(1)
    await command('check')
    items.push(second)
    await command('check')
    assert.equal(posts.length, 1, '短暂没加载到该作品时保留原状态')
    complete = true
    items.pop()
    await command('check')
    items.push(second)
    await command('check')
    assert.equal(posts.length, 2, '读全后观察到移出和加回，提交一次')
    await command('check')
    assert.equal(posts.length, 2)
    items.reverse()
    assert.match((await command('check')).outcome, /已提交/)
    assert.equal(posts.length, 3, '两轮都看到了同一作品，但移到上次尾项后会重新代读')
    assert.equal(posts.at(-1).bookId, 'video_dy_' + items.at(-1).id)
    await command('check')
    assert.equal(posts.length, 3)
    assert.equal(tabs.size, 0)
    assert.equal(offscreen, false)
  } finally { globalThis.chrome = oldChrome; globalThis.fetch = oldFetch }
})

test('B 站收藏视频没有字幕时取独立音轨转写后提交', async () => {
  const oldChrome = globalThis.chrome, oldFetch = globalThis.fetch
  const store = {}, posts = [], metadata = {}
  const usageEvents = []
  let listener, offscreen = false, items = []
  const event = { addListener() {}, removeListener() {} }
  const item = { bvid: 'BVfallback', title: '无字幕视频' }
  globalThis.chrome = {
    storage: { local: {
      get: async key => structuredClone({ [key]: store[key] }),
      set: async data => Object.assign(store, structuredClone(data)),
    } },
    tabs: {
      query: async () => [{ id: 1, url: 'https://www.bilibili.com/' }],
      sendMessage: async (tabId, msg) => {
        assert.equal(tabId, 1)
        if (msg.action === 'coreadFavoritePage') return { ok: true, title: 'B 站收藏夹', more: false, items }
        if (msg.action === 'coreadVideoTranscript') {
          assert.deepEqual(msg.video, { bvid: item.bvid, p: 1 })
          return { ok: false, fallback: true, code: 'no-tracks', error: '没有字幕', bvid: item.bvid, p: 1 }
        }
        if (msg.action === 'coreadVideoAudio') {
          assert.deepEqual(msg.video, { bvid: item.bvid, p: 1 })
          return { ok: true, addresses: ['https://upos-sz-mirrorcoso1.bilivideo.com/a.m4s'], duration: 12,
            title: '无字幕视频', cover: 'https://example.test/cover.jpg', owner: 'UP 主' }
        }
        assert.fail('未预期消息：' + msg.action)
      },
    },
    offscreen: {
      hasDocument: async () => offscreen,
      createDocument: async options => { assert.equal(options.url, 'speech-background.html'); offscreen = true },
      closeDocument: async () => { offscreen = false },
    },
    runtime: {
      getURL: () => 'chrome-extension://test/', onMessage: { addListener: fn => { listener = fn } },
      onStartup: event, onInstalled: event,
      sendMessage: async msg => {
        assert.ok(offscreen)
        assert.equal(msg.action, 'coreadTranscribeFavorite')
        assert.equal(msg.key, 'video_BVfallback')
        assert.deepEqual(msg.media.addresses, ['https://upos-sz-mirrorcoso1.bilivideo.com/a.m4s'])
        return { text: '转写正文', segments: [{ start: 0, end: 1, text: '转写正文' }] }
      },
    },
    alarms: { get: async () => null, create: async () => {}, clear: async () => {}, onAlarm: event },
  }
  globalThis.fetch = async (url, init) => {
    if (url.endsWith('/ping')) return { ok: true, json: async () => ({ noteReadingVersion: 1, videoRecommendationVersion: 1 }) }
    if (url.endsWith('/video-conversations')) return { ok: true, json: async () => ({ videos: [], usageEpoch: 'test' }) }
    if (url.endsWith('/usage')) {
      usageEvents.push(...JSON.parse(init.body))
      return { ok: true, json: async () => ({}) }
    }
    if (url.includes('/video-transcript?')) return { ok: true, json: async () => ({ transcript: null }) }
    if (url.endsWith('/video-meta')) {
      const body = JSON.parse(init.body)
      for (const [key, entry] of Object.entries(body.entries)) {
        metadata[key] = { ...(metadata[key] || {}), ...entry }
      }
      return { ok: true, json: async () => ({ entries: metadata, viewed: [] }) }
    }
    if (url.endsWith('/chat')) {
      posts.push(JSON.parse(init.body))
      return { ok: true, json: async () => ({ ok: true }) }
    }
    throw Error('未预期请求：' + url)
  }
  try {
    installFavoriteBackground()
    const command = message => new Promise(resolve => listener({ action: 'coreadFavoriteBinding', ...message },
      { url: 'chrome-extension://test/sidebar.html', tab: { id: 99 } }, resolve))
    assert.equal((await command({ operation: 'bind', input: '123' })).ok, true)
    items = [item]
    await command({ operation: 'check' })
    assert.equal(posts.length, 1, store.coreadFavoriteBinding.jobs[item.bvid]?.error || '应当提交代读')
    assert.equal(posts[0].bookId, 'video_BVfallback')
    assert.deepEqual(usageEvents.map(e => e.name), ['discovered', 'eligible'])
    assert.equal(usageEvents[0].flow, posts[0].usage.flow)
    assert.equal(posts[0].usage.trigger, 'manual')
    assert.doesNotMatch(JSON.stringify(usageEvents), /BVfallback|无字幕视频|转写正文/)
    assert.equal(posts[0].videoRecommendation.scope, 'video')
    assert.equal(posts[0].videoRecommendation.text, '转写正文')
    assert.equal(posts[0].videoRecommendation.sourceUrl, 'https://www.bilibili.com/video/BVfallback')
    assert.equal(metadata.BVfallback.cover, 'https://example.test/cover.jpg')
    assert.equal(metadata.BVfallback.duration, 12)
    assert.equal(metadata.BVfallback.owner, 'UP 主')
    assert.equal(offscreen, false)
    assert.equal(store.coreadFavoriteBinding.paused, undefined)
  } finally { globalThis.chrome = oldChrome; globalThis.fetch = oldFetch }
})

test('绑定、增量发现、关侧栏后自动提交、失败重试和重启去重', async () => {
  const oldChrome = globalThis.chrome, oldFetch = globalThis.fetch
  let stored = {}, listener, alarmListener, history = [{ key: 'video_BVlegacy', pending: false }], posts = [], failure = false
  const metadata = {}, coverRequests = []
  let items = [{ bvid: 'BVold', title: '旧视频', cover: 'https://example.test/old.jpg' }]
  let alarms = new Map(), alarmCreates = 0, risk = false
  globalThis.chrome = {
    storage: { local: {
      get: async key => structuredClone({ [key]: stored[key] }),
      set: async value => { Object.assign(stored, structuredClone(value)) },
      remove: async key => { delete stored[key] },
    } },
    tabs: { query: async () => [{ id: 1 }], sendMessage: async (_, msg) => {
      if (msg.action === 'coreadFavoritePage') {
        if (risk && msg.folderId === '123') return { ok: false, error: '请求被拦截', code: -412 }
        return { ok: true, title: '待读', more: false, items }
      }
      if (msg.action === 'coreadVideoCovers') {
        coverRequests.push(msg.bvids)
        return { ok: true, covers: Object.fromEntries(msg.bvids.map(id => [id, { cover: 'https://example.test/' + id + '.jpg' }])) }
      }
      if (failure) return { ok: false, error: '字幕还没生成' }
      return { ok: true, text: '真实字幕', title: '新视频', cover: 'https://example.test/new.jpg', owner: '作者', duration: 120 }
    } },
    runtime: { getURL: () => 'chrome-extension://test/',
      onMessage: { addListener: fn => { listener = fn } }, onStartup: { addListener() {} }, onInstalled: { addListener() {} } },
    alarms: { create: async (name, value) => { alarmCreates++; alarms.set(name, value) },
      get: async name => alarms.get(name), clear: async name => alarms.delete(name),
      onAlarm: { addListener: fn => { alarmListener = fn } } },
  }
  globalThis.fetch = async (url, init) => {
    if (url.endsWith('/ping')) return { ok: true, json: async () => ({ noteReadingVersion: 1, videoRecommendationVersion: 1 }) }
    if (url.endsWith('/video-conversations')) return { ok: true, json: async () => ({ videos: history }) }
    const body = JSON.parse(init.body)
    if (url.endsWith('/video-meta')) {
      for (const [key, item] of Object.entries(body.entries)) {
        metadata[key] ||= {}
        for (const [field, value] of Object.entries(item)) if (value && (!body.onlyMissing || !metadata[key][field])) metadata[key][field] = value
      }
      return { ok: true, json: async () => ({ entries: structuredClone(metadata), viewed: [] }) }
    }
    assert.ok(metadata[body.bookId.slice(6)]?.cover, '提交代读前必须保存封面')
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
    assert.match((await command({ operation: 'check' })).outcome, /已提交/)
    assert.equal(posts.length, 1)
    assert.equal(metadata.BVnew.cover, 'https://example.test/new.jpg')
    assert.equal(metadata.BVnew.owner, '作者')
    assert.equal(metadata.BVnew.duration, 120)
    assert.equal(metadata.BVold.cover, 'https://example.test/old.jpg', '收藏夹自带的封面也应保存')
    assert.equal(metadata.BVlegacy.cover, 'https://example.test/BVlegacy.jpg', '已代读且已移出收藏夹的视频也补封面')
    assert.equal(coverRequests.length, 1)
    assert.equal(posts[0].bookId, 'video_BVnew')
    assert.equal(posts[0].videoRecommendation.text, '真实字幕')
    assert.equal(posts[0].videoRecommendation.sourceUrl, 'https://www.bilibili.com/video/BVnew')
    await command({ operation: 'check' })
    assert.equal(posts.length, 1)
    assert.equal(coverRequests.length, 1, '封面已有时不重复查询')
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
    const alarmCreatesBeforeRestart = alarmCreates
    installFavoriteBackground()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(alarmCreates, alarmCreatesBeforeRestart, '后台唤醒不能重新排一次检查')
    await command({ operation: 'check' })
    assert.equal(posts.length, 2, '远端已有记录时不能重复提交')
    history.push({ key: 'video_busy', pending: true })
    items.push({ bvid: 'BVlater', title: '排队视频' })
    assert.match((await command({ operation: 'check' })).outcome, /已提交/)
    assert.equal(posts.length, 3, '已有别项在代读时仍直接并行提交，不用等它结束')
    assert.equal(stored.coreadFavoriteBinding.jobs.BVlater.status, 'submitted')
    history = history.filter(v => !v.pending)
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal((await command({ operation: 'unbind' })).state, null)
    assert.equal(alarms.size, 0)
    assert.equal((await command({ operation: 'bind', input: '123', includeExisting: true })).ok, true)
    assert.equal(stored.coreadFavoriteBinding.jobs.BVold.status, 'submitted', '勾选补读后当场开始，不等到下一次发现轮询')
    assert.equal((await command({ operation: 'bind', input: 'https://evil.com/?fid=123' })).ok, false)
    assert.equal(stored.coreadFavoriteBinding.id, '123', '绑定失败保留原绑定')
    // B 站接口返回风控/登录类错误时，停掉自动检查，等用户点「立即检查」。
    risk = true
    await command({ operation: 'check' })
    assert.equal(stored.coreadFavoriteBinding.paused.reason, '请求被拦截')
    assert.equal(alarms.has('coreadFavoritePoll'), false, '风控后不再排下一次检查')
    risk = false
    await command({ operation: 'check' })
    assert.equal(stored.coreadFavoriteBinding.paused, undefined, '手动检查成功后恢复自动检查')
    assert.ok(alarms.get('coreadFavoritePoll'))
    const beforeReread = posts.length
    const recent = items.find(item => item.bvid === 'BVnew')
    recent.addedAt = 1797400000000
    stored.coreadFavoriteBinding.checkedAt = recent.addedAt + 10000
    await command({ operation: 'check' })
    assert.equal(posts.length, beforeReread, '给旧记录首次补录历史收藏时间时不重新提交')
    recent.addedAt += 1000
    assert.match((await command({ operation: 'check' })).outcome, /已提交/)
    assert.equal(posts.length, beforeReread + 1, '两次清单中都有该视频，较新的收藏时间仍能触发重读')
    assert.equal(posts.at(-1).bookId, 'video_BVnew')
    await command({ operation: 'check' })
    assert.equal(posts.length, beforeReread + 1, '同一收藏时间只触发一次')
  } finally { globalThis.chrome = oldChrome; globalThis.fetch = oldFetch }
})

test('抖音收藏夹新增图文：通过独立图文页读描述，不查视频字幕，先提交图文推荐', async () => {
  const oldChrome = globalThis.chrome, oldFetch = globalThis.fetch
  const store = {}, posts = [], tabs = new Map(), metadata = {}, transcriptCalls = []
  let listener, nextId = 0
  const id = '7704197667865267519'
  const noteUrl = 'https://www.douyin.com/note/' + id
  const noteText = '这是收藏夹里一条新增的抖音图文，描述本身已经足够长，' + '可以直接交给代读而不必再识别图片里的字。'.repeat(3)
  let items = []
  const event = { addListener() {}, removeListener() {} }
  globalThis.chrome = {
    storage: { local: {
      get: async key => structuredClone({ [key]: store[key] }),
      set: async data => Object.assign(store, structuredClone(data)),
    } },
    tabs: {
      create: async options => {
        const tab = { ...options, id: ++nextId, status: 'complete', active: false, muted: false }
        tabs.set(tab.id, tab)
        return tab
      },
      get: async tabId => tabs.get(tabId),
      update: async (tabId, changes) => Object.assign(tabs.get(tabId), changes),
      remove: async tabId => tabs.delete(tabId),
      onActivated: event,
    },
    scripting: { executeScript: async ({ target, args }) => {
      const page = tabs.get(target.tabId)
      assert.equal(page.active, false)
      if (page.url.includes('showTab=favorite_collection')) {
        assert.deepEqual(args, ['全部收藏'])
        return [{ result: { title: '全部收藏', items } }]
      }
      assert.equal(page.url, noteUrl)
      assert.deepEqual(args, [id, 'note'])
      return [{ result: { kind: 'note', id, title: '图文标题', text: noteText,
        images: ['https://p3-pc-sign.douyinpic.com/a.jpeg', 'https://p3-pc-sign.douyinpic.com/b.jpeg'],
        cover: 'https://p3-pc-sign.douyinpic.com/a.jpeg', owner: '作者' } }]
    } },
    runtime: {
      getURL: () => 'chrome-extension://test/', onMessage: { addListener: fn => { listener = fn } },
      onStartup: event, onInstalled: event,
    },
    alarms: { get: async () => null, create: async () => {}, onAlarm: event },
  }
  const ok = data => ({ ok: true, json: async () => data })
  globalThis.fetch = async (url, init) => {
    if (url.includes('/video-transcript?')) { transcriptCalls.push(url); return ok({ transcript: null }) }
    if (url.endsWith('/video-conversations')) return ok({ videos: [] })
    if (url.endsWith('/ping')) return ok({ noteReadingVersion: 1, videoRecommendationVersion: 1 })
    const body = JSON.parse(init.body)
    if (url.endsWith('/video-meta')) {
      for (const [key, entry] of Object.entries(body.entries)) metadata[key] = { ...(metadata[key] || {}), ...entry }
      return ok({ entries: structuredClone(metadata) })
    }
    posts.push(body)
    return ok({ ok: true })
  }
  try {
    installFavoriteBackground('douyin')
    const command = operation => new Promise(resolve => listener({
      action: 'coreadFavoriteBinding', site: 'douyin', operation, input: '全部收藏',
    }, { url: 'chrome-extension://test/sidebar.html' }, resolve))
    assert.equal((await command('bind')).ok, true)
    items = [{ id, kind: 'note', url: noteUrl, title: '收藏夹里的图文',
      cover: 'https://p3-pc-sign.douyinpic.com/cover.jpeg' }]
    await command('check')
    assert.equal(posts.length, 1, store.coreadDouyinFavoriteBinding.jobs[id]?.error || '新增图文应当提交代读')
    assert.equal(posts[0].bookId, 'video_dy_' + id)
    assert.equal(posts[0].videoRecommendation.scope, 'note')
    assert.equal(posts[0].videoRecommendation.text, noteText)
    assert.equal(posts[0].videoRecommendation.sourceUrl, noteUrl)
    assert.equal(posts[0].content, '笔记推荐\n\n图文标题')
    assert.equal(metadata['dy_' + id].cover, 'https://p3-pc-sign.douyinpic.com/a.jpeg')
    assert.equal(transcriptCalls.length, 0, '图文不查视频字幕')
    assert.equal(tabs.size, 0, '关闭扩展自动打开的标签页')
  } finally { globalThis.chrome = oldChrome; globalThis.fetch = oldFetch }
})

test('重新打开设置页时，本机服务已恢复就清掉上次的“未响应”旧错误', async () => {
  const oldChrome = globalThis.chrome, oldFetch = globalThis.fetch
  const downError = 'CoRead 本机服务未响应，请双击 Start-CoRead.vbs 启动后重试'
  const store = { coreadFavoriteBinding: { id: '123', title: '待读收藏夹', jobs: {}, error: downError, lastAttemptAt: 1 } }
  const event = { addListener() {} }
  let listener, pings = 0, reachable = true
  globalThis.chrome = {
    storage: { local: {
      get: async key => structuredClone({ [key]: store[key] }),
      set: async data => Object.assign(store, structuredClone(data)),
    } },
    runtime: { getURL: () => 'chrome-extension://test/', onMessage: { addListener: fn => { listener = fn } },
      onStartup: event, onInstalled: event },
    alarms: { get: async () => null, create: async () => {}, clear: async () => {}, onAlarm: event },
  }
  globalThis.fetch = async url => {
    assert.ok(url.endsWith('/ping'), '只查本机 /ping，不访问平台：' + url)
    pings++
    if (!reachable) throw TypeError('fetch failed')
    return { ok: true, json: async () => ({ ok: true }) }
  }
  const command = operation => new Promise(resolve => listener({
    action: 'coreadFavoriteBinding', site: 'bilibili', operation,
  }, { url: 'chrome-extension://test/sidebar.html' }, resolve))
  try {
    installFavoriteBackground()
    const alive = await command('status')
    assert.equal(pings, 1)
    assert.equal(alive.state.error, '', '服务恢复后旧错误应被清掉')
    assert.equal(store.coreadFavoriteBinding.error, '')
    store.coreadFavoriteBinding.error = downError
    reachable = false
    const down = await command('status')
    assert.equal(pings, 2)
    assert.equal(down.state.error, downError, '服务真的没起来时错误要保留')
  } finally { globalThis.chrome = oldChrome; globalThis.fetch = oldFetch }
})

test('收藏执行队列：直接并行投递到上限，空出名额自动续跑，不等下一次发现轮询', async () => {
  const oldChrome = globalThis.chrome, oldFetch = globalThis.fetch
  const ids = ['BVqueue1', 'BVqueue2', 'BVqueue3', 'BVqueue4', 'BVqueue5']
  const items = ids.map(bvid => ({ bvid, title: '排队视频' + bvid.slice(-1), addedAt: 1 }))
  const store = {}, history = [], posts = [], alarms = new Map()
  let listener
  globalThis.chrome = {
    storage: { local: {
      get: async key => structuredClone({ [key]: store[key] }),
      set: async value => { Object.assign(store, structuredClone(value)) },
    } },
    tabs: {
      query: async () => [{ id: 1, url: 'https://www.bilibili.com/' }],
      sendMessage: async (_, msg) => {
        if (msg.action === 'coreadFavoritePage') {
          if (msg.folderId === '0') return { ok: true, items: [] }
          return { ok: true, title: '待读', more: false, items }
        }
        if (msg.action === 'coreadVideoCovers') return { ok: true, covers: {} }
        assert.equal(msg.action, 'coreadVideoTranscript')
        return { ok: true, text: '字幕正文', title: items.find(item => item.bvid === msg.video.bvid).title }
      },
    },
    runtime: { getURL: () => 'chrome-extension://test/',
      onMessage: { addListener: fn => { listener = fn } }, onStartup: { addListener() {} }, onInstalled: { addListener() {} } },
    alarms: { get: async name => alarms.get(name), create: async (name, value) => alarms.set(name, value),
      clear: async name => alarms.delete(name), onAlarm: { addListener() {} } },
  }
  globalThis.fetch = async (url, init) => {
    if (url.endsWith('/ping')) return { ok: true, json: async () => ({ noteReadingVersion: 1, videoRecommendationVersion: 1 }) }
    if (url.endsWith('/video-conversations')) return { ok: true, json: async () => ({ videos: structuredClone(history) }) }
    const body = JSON.parse(init.body)
    if (url.endsWith('/video-meta')) return { ok: true, json: async () => ({ entries: {}, viewed: [] }) }
    assert.ok(url.endsWith('/chat'))
    posts.push(body)
    history.push({ key: body.bookId, pending: true, pendingSince: Date.now(), updatedAt: Date.now() })
    return { ok: true, json: async () => ({ ok: true }) }
  }
  const command = message => new Promise(resolve => listener({ action: 'coreadFavoriteBinding', ...message },
    { url: 'chrome-extension://test/sidebar.html' }, resolve))
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const waitUntil = async (check, label) => {
    for (let i = 0; i < 200; i++) { if (check()) return; await sleep(5) }
    assert.fail(label)
  }
  try {
    installFavoriteBackground('bilibili', { drainTickMs: 15 })
    const bound = await command({ operation: 'bind', input: '123', includeExisting: true })
    assert.equal(bound.ok, true)
    assert.equal(posts.length, 3, '绑定补读时已检出的 5 项直接并行提交 3 项，达到上限')
    assert.deepEqual(ids.map(id => store.coreadFavoriteBinding.jobs[id].status), ['submitted', 'submitted', 'submitted', 'waiting', 'waiting'])
    await sleep(50)
    assert.equal(posts.length, 3, '三项都在途时不能超投')
    history.find(v => v.key === 'video_BVqueue2').pending = false
    await waitUntil(() => posts.length === 4, '一项完成后应自动补位下一项')
    assert.equal(store.coreadFavoriteBinding.jobs.BVqueue4.status, 'submitted')
    assert.equal(history.filter(v => v.pending).length, 3, '同一时刻最多三项在途')
    history.find(v => v.key === 'video_BVqueue1').pending = false
    await waitUntil(() => posts.length === 5, '每空出一个名额就续跑一项')
    assert.equal(store.coreadFavoriteBinding.jobs.BVqueue5.status, 'submitted')
    await sleep(40)
    assert.equal(posts.length, 5, '全部提交后不再重复')
    assert.equal(alarms.has('coreadFavoritePollDrain'), false, '没有排队项后撤掉续跑闹钟')
  } finally {
    await sleep(30)
    globalThis.chrome = oldChrome; globalThis.fetch = oldFetch
  }
})
