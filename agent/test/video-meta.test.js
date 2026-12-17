import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { syncVideoMeta, syncVideoViewed } from '../lib/video-meta.js'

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
