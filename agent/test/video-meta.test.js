import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { syncVideoMeta, syncVideoViewed } from '../lib/video-meta.js'

test('视频追问完成后独立于代读结果标记未读，侧栏真正显示回复后才清除', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`CREATE TABLE messages (id INTEGER PRIMARY KEY, conv TEXT, role TEXT, status TEXT, reply_to INTEGER, payload TEXT);
      INSERT INTO messages VALUES
        (1, 'video_BV1', 'assistant', 'ok', 10, '{"guidedReading":{}}'),
        (2, 'video_BV1', 'assistant', 'ok', 11, NULL),
        (3, 'video_BV1', 'assistant', 'failed', 12, NULL),
        (4, 'video_BV1', 'assistant', 'ok', 13, '{"guidedReading":{}}'),
        (5, 'video_BV2', 'assistant', 'ok', 14, NULL);`)
    const receiver = fs.readFileSync(new URL('../../receiver/index.js', import.meta.url), 'utf8')
    const replyQuery = receiver.match(/const latestReply = store\.db\.prepare\(\s*"([^"]+)"/)?.[1]
    assert.ok(replyQuery)
    const replyId = db.prepare(replyQuery).get('video_BV1').id
    assert.equal(replyId, 2)

    const source = fs.readFileSync(new URL('../../extension/sidebar.js', import.meta.url), 'utf8')
    const block = source.slice(source.indexOf('function videoResultIsUnread('), source.indexOf("window.addEventListener('storage',", source.indexOf('function videoResultIsUnread(')))
    const local = new Map([['coread-video-viewed:1', '1']])
    const document = { visibilityState: 'hidden', addEventListener() {}, getElementById() {} }
    const target = { dataset: { book: 'video_BV1', messageId: String(replyId) }, isConnected: true }
    let onIntersection, currentBook = 'video_BV1'
    const context = vm.createContext({
      localStorage: { getItem: k => local.get(k), setItem: (k, v) => local.set(k, v) },
      document, target, msgInCurrentContext: el => el.dataset.book === currentBook,
      IntersectionObserver: class {
        constructor(fn) { onIntersection = fn }
        observe() {}
        unobserve() {}
      },
      syncVideoState: () => syncVideoViewed(db, [...local.keys()].map(k => Number(k.split(':')[1]))),
    })
    vm.runInContext(block, context)
    vm.runInContext('observeVideoReply(target)', context)
    const unread = () => vm.runInContext('videoResultIsUnread(target.dataset.messageId)', context)
    const intersect = height => onIntersection([{ target, intersectionRect: { height } }])
    intersect(20)
    assert.equal(unread(), true, '隐藏时回复完成仍未读，即使代读结果已看过')
    document.visibilityState = 'visible'
    intersect(0)
    currentBook = 'video_BV2'
    intersect(20)
    assert.equal(unread(), true, '回复在可见区域以外或切到另一场对话时保持未读')
    currentBook = 'video_BV1'
    intersect(20)
    assert.equal(unread(), false)
    assert.deepEqual(syncVideoViewed(db), [1, 2], '继续复用原有的本机已读记录')
  } finally { db.close() }
})

test('封面与已读状态在清空浏览器副本后仍从本机恢复，旧副本不会盖掉新地址', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY, conv TEXT, role TEXT)')
  db.exec("INSERT INTO messages VALUES (7, 'video_BV123', 'assistant'), (8, 'bookA', 'assistant'), (9, 'video_BV123', 'assistant')")
  const source = fs.readFileSync(new URL('../../extension/sidebar.js', import.meta.url), 'utf8')
  const block = source.slice(source.indexOf('const VIDEO_META_KEY ='), source.indexOf('async function loadVideoMetaCache()'))
  const createBrowser = () => {
    const local = new Map()
    const context = vm.createContext({
      RECEIVER: 'http://localhost', setTimeout: () => 0, clearTimeout() {},
      loadVideoMetaCache: async () => {}, _nbTab: 'book',
      localStorage: { get length() { return local.size }, key: i => [...local.keys()][i], getItem: k => local.get(k), setItem: (k, v) => local.set(k, v) },
      chrome: { storage: { local: { set: async () => {} } } },
      fetch: async (url, options) => {
        const body = JSON.parse(options.body)
        const entries = syncVideoMeta(db, body.entries, body)
        const viewed = syncVideoViewed(db, body.viewed)
        return { ok: true, json: async () => ({ entries, viewed }) }
      },
    })
    vm.runInContext(block, context)
    return context
  }
  try {
    const first = createBrowser()
    vm.runInContext("_videoMetaCache = { BV123: { cover: 'https://example.com/old.jpg', duration: 12, owner: '作者' } }; localStorage.setItem('coread-video-viewed:7', '1')", first)
    await vm.runInContext('syncVideoState()', first)
    syncVideoMeta(db, { BV123: { cover: 'https://example.com/new.jpg' } })
    await vm.runInContext('syncVideoState()', first)
    assert.equal(syncVideoMeta(db).BV123.cover, 'https://example.com/new.jpg')
    const reinstalled = createBrowser()
    await vm.runInContext('syncVideoState()', reinstalled)
    assert.equal(vm.runInContext('_videoMetaCache.BV123.cover', reinstalled), 'https://example.com/new.jpg')
    assert.equal(vm.runInContext("localStorage.getItem('coread-video-viewed:7')", reinstalled), '1')
    assert.equal(vm.runInContext("localStorage.getItem('coread-video-viewed:9')", reinstalled), undefined, '新代读结果仍然未读')
    assert.deepEqual(syncVideoViewed(db, [8, -1, 'bad']), [7], '不能把书籍结果误标成视频已读')
    const xhs = 'xhs_' + 'a'.repeat(24)
    assert.equal(syncVideoMeta(db, { [xhs]: { cover: 'https://example.com/xhs.jpg' } })[xhs].cover, 'https://example.com/xhs.jpg')
    const dy = 'dy_7711364305454730530'
    const dyFeed = 'dy_feed_' + 'b'.repeat(24)
    assert.equal(syncVideoMeta(db, { [dy]: { cover: 'https://example.com/dy.jpg' } })[dy].cover, 'https://example.com/dy.jpg')
    assert.equal(syncVideoMeta(db, { [dyFeed]: { cover: 'https://example.com/dy-feed.jpg' } })[dyFeed].cover,
      'https://example.com/dy-feed.jpg')
    assert.equal(syncVideoMeta(db, { BV123: { cover: '', owner: '' } }).BV123.owner, '作者')
  } finally { db.close() }
})

test('关闭并重新打开本机数据库后，封面和已读状态保留', () => {
  const scratch = fileURLToPath(new URL('../../test/scratch/', import.meta.url))
  fs.mkdirSync(scratch, { recursive: true })
  const dir = fs.mkdtempSync(path.join(scratch, 'video-meta-'))
  const file = path.join(dir, 'chat.db')
  let db = new DatabaseSync(file)
  try {
    db.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY, conv TEXT, role TEXT)')
    db.exec("INSERT INTO messages VALUES (1, 'video_BV123', 'assistant')")
    syncVideoMeta(db, { BV123: { cover: 'https://example.com/cover.jpg' } })
    syncVideoViewed(db, [1])
    db.close()
    db = new DatabaseSync(file)
    assert.equal(syncVideoMeta(db).BV123.cover, 'https://example.com/cover.jpg')
    assert.deepEqual(syncVideoViewed(db), [1])
  } finally {
    db.close()
    fs.unlinkSync(file)
    fs.rmdirSync(dir)
  }
})
