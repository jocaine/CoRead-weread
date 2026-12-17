import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

test('从推荐响应按作品编号选独立音轨，预加载其他作品不会串音', async () => {
  const ids = ['7710926072979721482', '7697619165984855396']
  const listeners = {}, replies = []
  const item = (id, hasAudio, cover = {}) => ({ aweme_id: id, desc: id, video: { duration: 377023, ...cover, bit_rate_audio: hasAudio ? [
    { audio_meta: { media_type: 'audio', bitrate: 64000, url_list: { main_url: 'https://v26-web.douyinvod.com/' + id + '/media-audio-und-mp4a/' } } },
  ] : null, play_addr_h264: { url_list: ['https://v26-web.douyinvod.com/' + id + '/video/'] } } })
  const window = {
    fetch: async () => ({ url: 'https://www.douyin.com/aweme/v2/web/module/feed/',
      headers: { get: () => 'text/plain' }, clone: () => ({ json: async () => ({ aweme_list: [
        item(ids[0], true, { cover: { url_list: ['https://p3-pc-sign.douyinpic.com/cover-first'] } }),
        item(ids[1], false, { origin_cover: { url_list: ['https://p3-pc-sign.douyinpic.com/cover-second'] } }),
      ] }) }) }),
    addEventListener: (name, fn) => { listeners[name] = fn },
    postMessage: value => replies.push(value),
  }
  function XHR() {}
  XHR.prototype.open = () => {}
  const context = { window, XMLHttpRequest: XHR, URL, AbortSignal,
    document: { getElementById: () => null }, performance: { getEntriesByType: () => [] },
    location: { origin: 'https://www.douyin.com' } }
  vm.runInNewContext(fs.readFileSync(new URL('../douyin-media-page.js', import.meta.url), 'utf8'), context)
  await window.fetch()
  await new Promise(resolve => setImmediate(resolve))
  await listeners.message({ source: window, data: { type: 'coread-douyin-media-request', token: 'test', id: ids[0] } })
  assert.equal(replies[0].media.id, ids[0])
  assert.ok(replies[0].media.addresses[0].includes(ids[0]))
  assert.ok(replies[0].media.addresses[0].includes('/media-audio-und-mp4a/'))
  assert.equal(replies[0].media.cover, 'https://p3-pc-sign.douyinpic.com/cover-first')
  assert.equal(replies[0].media.duration, 377.023)
  await listeners.message({ source: window, data: { type: 'coread-douyin-media-request', token: 'test', id: '7710926072979721483' } })
  assert.equal(replies[1].media, null)
  await listeners.message({ source: window, data: { type: 'coread-douyin-media-request', token: 'fallback', id: ids[1] } })
  assert.deepEqual(Array.from(replies[2].media.addresses), ['https://v26-web.douyinvod.com/' + ids[1] + '/video/'])
  assert.equal(replies[2].media.cover, 'https://p3-pc-sign.douyinpic.com/cover-second')
})

test('图文明细从页面响应收下描述和图片；每张图只留一个地址，回传类型和作者', async () => {
  const ids = ['7704197667865267519', '7704197667865267520']
  const listeners = {}, replies = []
  const items = [
    {
      aweme_id: ids[0], aweme_type: 68, desc: '流量上来又掉了，先看这两张图\n#直播运营 #直播干货',
      author: { nickname: '景诚聊实体直播' },
      images: [
        // 同一个图给了多个规格；应该只取最后一张（原图），不能当成两张图去 OCR。
        { url_list: ['https://p3-pc-sign.douyinpic.com/a-small.webp', 'https://p3-pc-sign.douyinpic.com/a-origin.jpeg'] },
        { url_list: [] },
      ],
      image_post_info: { images: [
        { url_list: ['https://p3-pc-sign.douyinpic.com/b-origin.jpeg'] },
      ] },
    },
    {
      aweme_id: ids[1], aweme_type: 0, desc: '平台没标 68，但只有图片、没有可播视频',
      images: [{ url_list: ['https://p3-pc-sign.douyinpic.com/c.jpeg'] }],
      video: { duration: 0, play_addr: { url_list: [] } },
    },
  ]
  const window = {
    fetch: async () => ({ url: 'https://www.douyin.com/aweme/v1/web/aweme/detail/',
      headers: { get: () => 'application/json' }, clone: () => ({ json: async () => ({ aweme_list: items }) }) }),
    addEventListener: (name, fn) => { listeners[name] = fn },
    postMessage: value => replies.push(value),
  }
  function XHR() {}
  XHR.prototype.open = () => {}
  const context = { window, XMLHttpRequest: XHR, URL, AbortSignal,
    document: { getElementById: () => null }, performance: { getEntriesByType: () => [] },
    location: { origin: 'https://www.douyin.com' } }
  vm.runInNewContext(fs.readFileSync(new URL('../douyin-media-page.js', import.meta.url), 'utf8'), context)
  await window.fetch()
  await new Promise(resolve => setImmediate(resolve))
  await listeners.message({ source: window, data: { type: 'coread-douyin-media-request', token: 'note', id: ids[0] } })
  const first = replies[0].media
  assert.equal(first.kind, 'note')
  assert.equal(first.title, '流量上来又掉了，先看这两张图')
  assert.match(first.text, /#直播运营/)
  assert.equal(first.owner, '景诚聊实体直播')
  assert.deepEqual(Array.from(first.images), [
    'https://p3-pc-sign.douyinpic.com/a-origin.jpeg',
    'https://p3-pc-sign.douyinpic.com/b-origin.jpeg',
  ])
  assert.equal(first.cover, 'https://p3-pc-sign.douyinpic.com/a-origin.jpeg')
  assert.equal(first.duration, 0)
  assert.deepEqual(Array.from(first.addresses), [])
  await listeners.message({ source: window, data: { type: 'coread-douyin-media-request', token: 'note2', id: ids[1] } })
  assert.equal(replies[1].media.kind, 'note')
  assert.equal(replies[1].media.cover, 'https://p3-pc-sign.douyinpic.com/c.jpeg')
})
