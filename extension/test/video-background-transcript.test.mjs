import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

test('停留 B 站首页也能按指定编号取字幕，且不会改用当前页面的视频', async () => {
  let listener
  const calls = []
  const context = {
    location: { hostname: 'www.bilibili.com', href: 'https://www.bilibili.com/' },
    window: { CoReadVideoUrl: { parse: () => null } },
    document: { getElementById: () => null },
    chrome: { runtime: { onMessage: { addListener: fn => { listener = fn } } } },
    console: { info() {}, warn() {}, table() {} }, setInterval() {}, setTimeout, URL, URLSearchParams,
    fetch: async (url, options) => {
      calls.push({ url, options })
      let body
      if (url.includes('/fav/resource/list')) body = url.includes('media_id=999')
        ? { code: -101, message: '账号未登录' }
        : { code: 0, data: { info: { title: '收藏夹' }, has_more: false, medias: [{ type: 2, bvid: 'BVtarget', title: '视频', cover: 'http://example.test/cover.jpg', duration: 90, fav_time: 1797400000, upper: { name: '作者' } }] } }
      else if (url.includes('/web-interface/view')) body = { code: 0, data: { title: '指定视频', pages: [{ cid: 42, page: 1 }] } }
      else if (url.includes('/web-interface/nav')) body = { code: 0, data: {} }
      else if (url.includes('/player/wbi/v2')) body = { code: 0, data: { bvid: 'BVtarget', cid: 42,
        subtitle: { subtitles: [{ lan: 'zh-CN', subtitle_url: 'https://example.test/subtitle' }] } } }
      else if (url === 'https://example.test/subtitle') body = { body: [{ from: 0, to: 5, content: '指定视频的字幕。' }] }
      else throw Error('未预期请求：' + url)
      return { ok: true, json: async () => body }
    },
  }
  vm.runInNewContext(fs.readFileSync(new URL('../video-source.js', import.meta.url), 'utf8'), context)
  const result = await new Promise(resolve => listener({ action: 'coreadVideoTranscript', video: { bvid: 'BVtarget', p: 1 } }, {}, resolve))
  assert.equal(result.ok, true, result.error)
  assert.equal(result.bvid, 'BVtarget')
  assert.equal(result.text, '指定视频的字幕。')
  assert.ok(calls.some(c => c.url.includes('bvid=BVtarget')))
  assert.ok(calls.filter(c => c.url.includes('api.bilibili.com')).every(c => c.options.credentials === 'include'))
  const invalid = await new Promise(resolve => listener({ action: 'coreadVideoTranscript', video: { bvid: '../bad', p: 1 } }, {}, resolve))
  assert.equal(invalid.ok, false)
  const folder = await new Promise(resolve => listener({ action: 'coreadFavoritePage', folderId: '123', page: 1 }, {}, resolve))
  assert.equal(folder.items[0].cover, 'https://example.test/cover.jpg')
  assert.equal(folder.items[0].owner, '作者')
  assert.equal(folder.items[0].duration, 90)
  assert.equal(folder.items[0].addedAt, 1797400000000)
  // 登录失效/风控时把 B 站原始错误码带回去，后台据此停掉自动检查（不再当普通失败反复重试）。
  const denied = await new Promise(resolve => listener({ action: 'coreadFavoritePage', folderId: '999', page: 1 }, {}, resolve))
  assert.equal(denied.ok, false)
  assert.equal(denied.code, -101)
  assert.match(denied.error, /未登录/)
})
